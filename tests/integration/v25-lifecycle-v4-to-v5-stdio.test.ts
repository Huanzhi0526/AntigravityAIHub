import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  installPluginIsolated,
  prepareUpgrade,
  runUpgrade,
  verifyBackupIntegrity,
} from "../../src/lifecycle/index.js";
import {
  GLOBAL_TOOLBOX_PROJECT_ID,
  detectSensitivePatterns,
  type HubSnapshot,
  type LifecyclePreflightResult,
} from "../../src/shared/index.js";
import { HUB_MIGRATIONS } from "../../src/storage/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const distZipPath = path.join(repoRoot, "dist", "ai-hub-0.4.0.zip");

function createTempSandbox(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `ai-hub-v25-stdio-${prefix}-`));
}

function buildMinimalV4Data(dataDir: string, wsDir: string): {
  wsProjectId: string;
  aliasProjectId: string;
  artifactPath: string;
} {
  fs.mkdirSync(dataDir, { recursive: true });
  const outputsDir = path.join(wsDir, "AIHub", "outputs");
  fs.mkdirSync(outputsDir, { recursive: true });
  const artifactPath = path.join(outputsDir, "v4-stdio-artifact.txt");
  const artContent = Buffer.from("legacy-v4-stdio-artifact\n", "utf-8");
  fs.writeFileSync(artifactPath, artContent);
  const sha = crypto.createHash("sha256").update(artContent).digest("hex");

  const conn = new DatabaseSync(path.join(dataDir, "ai-hub.sqlite"));
  conn.exec("PRAGMA journal_mode = WAL;");
  conn.exec("PRAGMA foreign_keys = ON;");
  conn.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);

  const now = "2026-12-20T08:00:00.000Z";
  for (const mig of HUB_MIGRATIONS.filter((m) => m.version <= 4)) {
    conn.exec("BEGIN IMMEDIATE;");
    conn.exec(mig.sql);
    conn
      .prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)")
      .run(mig.version, mig.name, now);
    conn.exec("COMMIT;");
  }

  conn.exec(`
    CREATE TABLE IF NOT EXISTS remote_resource_ownership (
      resource_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
      job_id TEXT NULL,
      step_id TEXT NULL,
      platform TEXT NOT NULL,
      resource_type TEXT NOT NULL DEFAULT 'colab_runtime',
      remote_ref TEXT NOT NULL,
      session_name TEXT NULL,
      hardware TEXT NULL,
      ownership TEXT NOT NULL DEFAULT 'hub_owned',
      release_state TEXT NOT NULL,
      official_verify_url TEXT NULL,
      note TEXT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);

  const wsProjectId = "proj_a1b2c3d4e501";
  const aliasProjectId = "proj_a1b2c3d4e502";
  const fp = crypto.createHash("sha256").update(wsDir).digest("hex").slice(0, 24);

  conn
    .prepare(
      `INSERT INTO projects (project_id, alias, workspace_fingerprint, workspace_real_path, output_dir_label, created_at, updated_at)
       VALUES (?, 'SharedDemo', ?, ?, 'AIHub/outputs/', ?, ?)`,
    )
    .run(wsProjectId, fp, wsDir, now, now);
  conn
    .prepare(
      `INSERT INTO projects (project_id, alias, workspace_fingerprint, workspace_real_path, output_dir_label, created_at, updated_at)
       VALUES (?, 'SharedDemo', NULL, NULL, 'AIHub/outputs/', ?, ?)`,
    )
    .run(aliasProjectId, now, "2026-12-20T09:00:00.000Z");

  // Narrow Flow-only policy on wsProjectId
  conn
    .prepare(
      `INSERT INTO project_policies (
         project_id, policy_version, account_alias, time_zone, cycle_type, output_dir_scope,
         allowed_platforms_json, allowed_actions_json, colab_config_json, flow_config_json, aistudio_config_json,
         revoked_at, updated_at
       ) VALUES (?, 3, 'v4-member', 'Asia/Shanghai', 'daily', 'AIHub/outputs', ?, ?, '{}', '{}', '{}', NULL, ?)`,
    )
    .run(
      wsProjectId,
      JSON.stringify(["flow"]),
      JSON.stringify(["flow:generate_image"]),
      now,
    );

  // Completed job with disk artifact on wsProjectId
  conn
    .prepare(
      `INSERT INTO task_plans (plan_id, project_id, policy_version, goal, output_dir, can_dispatch, plan_json, created_at)
       VALUES ('plan_v4_s1', ?, 3, 'legacy v4 plan', 'AIHub/outputs', 1, '{}', ?)`,
    )
    .run(wsProjectId, now);
  conn
    .prepare(
      `INSERT INTO jobs (
         job_id, project_id, plan_id, request_key, payload_fingerprint, account_alias,
         submitted_policy_version, effective_policy_version, goal, output_dir, status,
         total_steps, completed_steps, created_at, finished_at, updated_at
       ) VALUES ('job_v4_s1', ?, 'plan_v4_s1', 'req-v4-s1', 'fp-s1', 'v4-member', 3, 3, 'legacy goal', 'AIHub/outputs', 'completed', 1, 1, ?, ?, ?)`,
    )
    .run(wsProjectId, now, now, now);
  conn
    .prepare(
      `INSERT INTO job_steps (
         job_id, step_id, step_order, title, platform, action, step_spec_json, status, started_at, updated_at
       ) VALUES ('job_v4_s1', 's1', 1, 'v4 step', 'flow', 'flow:generate_image', '{}', 'completed', ?, ?)`,
    )
    .run(now, now);
  conn
    .prepare(
      `INSERT INTO job_artifacts (
         artifact_id, job_id, step_id, project_id, platform, kind, title, relative_path,
         mime_type, size_bytes, sha256, verification_status, verification_note, is_simulated, created_at
       ) VALUES ('art_v4_s1', 'job_v4_s1', 's1', ?, 'flow', 'report', 'Legacy File', 'AIHub/outputs/v4-stdio-artifact.txt',
         'text/plain', ?, ?, 'verified', 'ok', 0, ?)`,
    )
    .run(wsProjectId, artContent.byteLength, sha, now);

  // Unreleased RELEASE_PENDING runtime on aliasProjectId
  conn
    .prepare(
      `INSERT INTO remote_resource_ownership (
         resource_id, project_id, job_id, platform, remote_ref, session_name, hardware,
         ownership, release_state, official_verify_url, note, created_at, updated_at
       ) VALUES ('rt_v4_s_pend', ?, NULL, 'colab', 'colab-v4-s-pend', 'v4-pend', 't4',
         'hub_owned', 'release_pending', 'https://colab.research.google.com/', 'pending release', ?, ?)`,
    )
    .run(aliasProjectId, now, now);

  conn.close();
  return { wsProjectId, aliasProjectId, artifactPath };
}

describe("V25 (#45) — stdio MCP lifecycle upgrade from genuine v4 to v5 Global Toolbox", () => {
  it("opens Global Toolbox cleanly after v4->v5 upgrade, isolates diagnostics/cleanup across modes, and keeps legacy ownership intact", async () => {
    const sandbox = createTempSandbox("e2e");
    const pluginsDir = path.join(sandbox, "plugins");
    const dataDir = path.join(sandbox, "data");
    const backupRootDir = path.join(sandbox, "backups");
    const wsDir = path.join(sandbox, "workspaces", "SharedDemo");

    const installed = installPluginIsolated({
      zipPath: distZipPath,
      pluginsDir,
      overwriteExisting: true,
    });
    const fixture = buildMinimalV4Data(dataDir, wsDir);

    const prep = await prepareUpgrade({
      pluginsDir,
      dataDir,
      backupRootDir,
      compatibleZipPath: distZipPath,
    });
    assert.equal(prep.manifest.databaseSchemaVersion, 4);
    assert.equal(verifyBackupIntegrity(prep.backupDir).valid, true);

    const upg = runUpgrade({
      pluginsDir,
      dataDir,
      backupDir: prep.backupDir,
      targetZipPath: distZipPath,
    });
    assert.equal(upg.ok, true);
    assert.equal(upg.schemaVersionBefore, 4);
    assert.equal(upg.schemaVersionAfter, 5);

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [installed.serverEntryPath, "--data-dir", dataDir],
      env: {
        ...process.env,
        PATH: "",
        USERPROFILE: sandbox,
        HOME: sandbox,
      } as Record<string, string>,
      stderr: "pipe",
    });
    const client = new Client({ name: "v25-stdio-test", version: "1.0.0" });

    try {
      await client.connect(transport);

      // 1. Empty hub_open enters Global Toolbox WITHOUT merging same-name legacy projects or widening policy
      const openRes = await client.callTool({ name: "hub_open", arguments: {} });
      assert.equal(openRes.isError, false);
      const snap = openRes.structuredContent as unknown as HubSnapshot;
      assert.equal(snap.activeProject?.projectId, GLOBAL_TOOLBOX_PROJECT_ID);
      assert.equal(snap.policy.policyVersion, 0);
      assert.deepEqual(snap.policy.allowedPlatforms, []);

      const legacyList = snap.legacyProjects ?? snap.availableProjects;
      assert.equal(legacyList.length, 2);
      assert.ok(legacyList.some((p) => p.projectId === fixture.wsProjectId && p.scopeKind === "workspace"));
      assert.ok(legacyList.some((p) => p.projectId === fixture.aliasProjectId && p.scopeKind === "legacy_alias"));

      // 2. Save a private global draft & verify diagnostics export NEVER leaks it or legacy IDs
      const secretDraftPrompt = "V25_STDIO_GLOBAL_SECRET_PROMPT_778899";
      const saveDraftRes = await client.callTool({
        name: "hub_app_global_draft",
        arguments: {
          action: "save_global_draft",
          title: "V25_SECRET_DRAFT_TITLE",
          promptText: secretDraftPrompt,
          globalPlatform: "aistudio",
          sharedWithAgent: false,
        },
      });
      assert.equal(saveDraftRes.isError, false);

      const globalDiagRes = await client.callTool({
        name: "hub_diagnostics",
        arguments: { action: "export_diagnostics", writeFile: false },
      });
      assert.equal(globalDiagRes.isError, false);
      const diagText = JSON.stringify(globalDiagRes.structuredContent);
      assert.deepEqual(detectSensitivePatterns(diagText), []);
      assert.equal(diagText.includes(secretDraftPrompt), false);
      assert.equal(diagText.includes("V25_SECRET_DRAFT_TITLE"), false);

      // 3. Preview cleanup works cleanly in Global Toolbox mode
      const globalPreviewRes = await client.callTool({
        name: "hub_diagnostics",
        arguments: { action: "preview_cleanup" },
      });
      assert.equal(globalPreviewRes.isError, false);

      // 4. Lifecycle preflight in Global Toolbox detects RELEASE_PENDING from legacy project
      //    while keeping realDesktopHostLoadStatus & realPlatformSpendStatus honestly NOT_RUN!
      const lcRes = await client.callTool({
        name: "hub_diagnostics",
        arguments: { action: "lifecycle_preflight" },
      });
      assert.equal(lcRes.isError, false);
      const lcPayload = lcRes.structuredContent as unknown as {
        result: LifecyclePreflightResult;
      };
      assert.equal(lcPayload.result.lifecycle.uninstallReadiness.status, "blocked_release_pending");
      assert.equal(lcPayload.result.lifecycle.uninstallReadiness.blockingCode, "RELEASE_PENDING");
      assert.equal(lcPayload.result.lifecycle.packageInfo.realDesktopHostLoadStatus, "NOT_RUN");
      assert.equal(lcPayload.result.lifecycle.packageInfo.realPlatformSpendStatus, "NOT_RUN");

      // 5. Switch explicitly to legacy SharedDemo workspace project -> policy & artifact preserved
      const selectRes = await client.callTool({
        name: "hub_app_select_project",
        arguments: { projectId: fixture.wsProjectId },
      });
      assert.equal(selectRes.isError, false);
      const legacySnap = selectRes.structuredContent as unknown as HubSnapshot;
      assert.equal(legacySnap.activeProject?.projectId, fixture.wsProjectId);
      assert.equal(legacySnap.policy.policyVersion, 3);
      assert.deepEqual(legacySnap.policy.allowedPlatforms, ["flow"]);

      const artRes = await client.callTool({
        name: "hub_artifacts",
        arguments: { projectId: fixture.wsProjectId },
      });
      assert.equal(artRes.isError, false);
      const artPayload = artRes.structuredContent as {
        artifacts: Array<{ artifactId: string }>;
      };
      assert.equal(artPayload.artifacts.length, 1);
      assert.equal(artPayload.artifacts[0]!.artifactId, "art_v4_s1");
      assert.equal(fs.existsSync(fixture.artifactPath), true);

      // 6. Legacy diagnostics export also blocks global draft secrets
      const legacyDiagRes = await client.callTool({
        name: "hub_diagnostics",
        arguments: { action: "export_diagnostics", projectId: fixture.wsProjectId, writeFile: false },
      });
      assert.equal(legacyDiagRes.isError, false);
      const legacyDiagText = JSON.stringify(legacyDiagRes.structuredContent);
      assert.deepEqual(detectSensitivePatterns(legacyDiagText), []);
      assert.equal(legacyDiagText.includes(secretDraftPrompt), false);
    } finally {
      await client.close();
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });
});
