import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  GLOBAL_TOOLBOX_PROJECT_ID,
  HUB_ERROR_CODES,
  detectSensitivePatterns,
  type HubSnapshot,
} from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const serverEntry = path.join(repoRoot, "build", "plugin", "bin", "ai-hub-server.mjs");

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function getIsolatedEnv(extra?: Record<string, string>): Record<string, string> {
  const emptyDir = createTempDir("ai-hub-v05-empty-");
  const base: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (
      upper === "PATH" ||
      upper === "USERPROFILE" ||
      upper === "HOME" ||
      upper === "LOCALAPPDATA" ||
      upper === "APPDATA" ||
      upper.startsWith("AI_HUB_COLAB_") ||
      upper.startsWith("AI_HUB_GFLOW_") ||
      upper.startsWith("AI_HUB_FLOW_") ||
      upper.startsWith("AI_HUB_TRUSTED_WORKSPACE")
    ) {
      continue;
    }
    base[key] = value;
  }
  base.PATH = path.dirname(process.execPath);
  base.HOME = emptyDir;
  base.USERPROFILE = emptyDir;
  base.LOCALAPPDATA = emptyDir;
  base.APPDATA = emptyDir;
  return { ...base, ...(extra ?? {}) };
}

function seedJobAndArtifact(dataDir: string, projectId: string): { jobId: string; artifactId: string; bytes: Buffer; originalPath: string } {
  const db = new HubDatabase(dataDir);
  const jobId = "job_v05_stdio_01";
  const artifactId = "art_v05_stdio_01";
  const planId = "plan_v05_stdio_01";
  const now = "2026-12-29T08:30:00.000Z";
  const relPath = "AIHub/outputs/job_v05_stdio_01/render.png";
  const bytes = Buffer.from("PACKAGED-STDIO-V05-IMAGE-DATA", "utf8");
  const sha = crypto.createHash("sha256").update(bytes).digest("hex");
  const originalPath = path.join(dataDir, "artifacts", projectId, ...relPath.split("/"));
  fs.mkdirSync(path.dirname(originalPath), { recursive: true });
  fs.writeFileSync(originalPath, bytes);

  db.ensureGlobalToolboxProject();
  db.runInTransaction((conn) => {
    conn
      .prepare(
        `INSERT INTO task_plans (plan_id, project_id, policy_version, goal, output_dir, can_dispatch, plan_json, plan_input_json, created_at)
         VALUES (?, ?, 0, 'V05 stdio artifact test', 'AIHub/outputs', 1, '{}', '{}', ?)`,
      )
      .run(planId, projectId, now);
    conn
      .prepare(
        `INSERT INTO jobs (
          job_id, project_id, plan_id, request_key, payload_fingerprint, account_alias,
          submitted_policy_version, effective_policy_version, goal, output_dir, status,
          total_steps, completed_steps, blocked_steps, failed_steps, execution_mode,
          external_real_calls, paid_api_fallbacks, auto_topups, unauthorized_pool_charges,
          created_at, updated_at
        ) VALUES (?, ?, ?, 'req_v05_stdio_1', 'fp_v05_1', '模拟测试号', 0, 0, 'V05 stdio artifact test', 'AIHub/outputs', 'completed', 1, 1, 0, 0, 'simulated', 0, 0, 0, 0, ?, ?)`,
      )
      .run(jobId, projectId, planId, now, now);
    conn
      .prepare(
        `INSERT INTO job_steps (
          job_id, step_id, step_order, title, platform, action,
          depends_on_json, step_spec_json, planned_costs_json, latest_quoted_costs_json,
          actual_costs_json, status, attempt_count, finished_at, updated_at
        ) VALUES (?, 'step_1', 0, '模拟生图步骤', 'flow', 'flow:generate_image', '[]', '{}', '[]', '[]', '[]', 'completed', 1, ?, ?)`,
      )
      .run(jobId, now, now);
    conn
      .prepare(
        `INSERT INTO job_artifacts (
          artifact_id, job_id, step_id, project_id, platform, kind, title, relative_path,
          mime_type, size_bytes, sha256, verification_status, verification_note,
          is_simulated, created_at
        ) VALUES (?, ?, 'step_1', ?, 'flow', 'image', ' stdio 产物图', ?, 'image/png', ?, ?, 'simulated_verified', '模拟验证通过', 1, ?)`,
      )
      .run(artifactId, jobId, projectId, relPath, bytes.byteLength, sha, now);
  });
  db.close();
  return { jobId, artifactId, bytes, originalPath };
}

describe("V05 (#25) Packaged stdio MCP global storage, copy & task binding", () => {
  it("supports backward-compatible list, global default dir config, collision-safe copy/save_as, and hub_plan taskWorkspaceBinding", async () => {
    const dataDir = createTempDir("ai-hub-v05-stdio-data-");
    const customDefaultDir = createTempDir("ai-hub-v05-stdio-def-");
    const wsDir = createTempDir("ai-hub-v05-stdio-ws-");
    const saveAsDir = createTempDir("ai-hub-v05-stdio-save-");

    const allowedInput = path.join(wsDir, "inputs", "prompt.txt");
    const unauthInput = path.join(wsDir, "secret", "private.txt");
    fs.mkdirSync(path.dirname(allowedInput), { recursive: true });
    fs.mkdirSync(path.dirname(unauthInput), { recursive: true });
    fs.writeFileSync(allowedInput, "safe brief", "utf8");
    fs.writeFileSync(unauthInput, "do not upload", "utf8");

    const seeded = seedJobAndArtifact(dataDir, GLOBAL_TOOLBOX_PROJECT_ID);

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntry, "--data-dir", dataDir],
      cwd: dataDir,
      env: getIsolatedEnv({ AI_HUB_TRUSTED_WORKSPACE: "invalid-workspace-path" }),
      stderr: "pipe",
    });
    const client = new Client({ name: "v05-stdio-agent", version: "0.2.0" });

    try {
      await client.connect(transport);

      // 1. Open Global Toolbox even when AI_HUB_TRUSTED_WORKSPACE is invalid (failed detection)
      const openRes = await client.callTool({ name: "hub_open", arguments: {} });
      assert.equal(openRes.isError, false);
      const openSnap = openRes.structuredContent as unknown as HubSnapshot;
      assert.equal(openSnap.scopeMode, "global");
      assert.equal(openSnap.detectedWorkspace, null);

      // 2. Default hub_artifacts call (no action) stays 100% backward compatible
      const listRes = await client.callTool({
        name: "hub_artifacts",
        arguments: { jobId: seeded.jobId },
      });
      assert.equal(listRes.isError, false);
      const listed = listRes.structuredContent as { artifacts?: Array<{ artifactId: string }>; totalCount?: number };
      assert.equal(listed.totalCount, 1);
      assert.equal(listed.artifacts?.[0]?.artifactId, seeded.artifactId);

      // 3. Agent attempting set_default_dir via hub_artifacts MUST be blocked; Panel hub_app_artifacts succeeds
      const agentSetDef = await client.callTool({
        name: "hub_artifacts",
        arguments: { action: "set_default_dir", defaultDir: customDefaultDir },
      });
      assert.equal(agentSetDef.isError, true);
      assert.equal(
        (agentSetDef.structuredContent as { error?: { code?: string } }).error?.code,
        HUB_ERROR_CODES.CONFIRMATION_REQUIRED,
      );

      const setDefRes = await client.callTool({
        name: "hub_app_artifacts",
        arguments: { action: "set_default_dir", defaultDir: customDefaultDir },
      });
      assert.equal(setDefRes.isError, false);
      const setDefBody = setDefRes.structuredContent as {
        storageConfig?: { configuredCustomDir: boolean; defaultDirFingerprint: string };
      };
      assert.equal(setDefBody.storageConfig?.configuredCustomDir, true);
      const defFp = setDefBody.storageConfig?.defaultDirFingerprint;
      assert.equal(detectSensitivePatterns(JSON.stringify(setDefRes.structuredContent)).length, 0);

      // 4. One-time panel save_as with collision auto-rename preserves original & leaves default dir unchanged
      fs.writeFileSync(path.join(saveAsDir, "render.png"), "KEEP-EXISTING", "utf8");
      const saveAsRes = await client.callTool({
        name: "hub_app_artifacts",
        arguments: {
          action: "save_as",
          jobId: seeded.jobId,
          artifactId: seeded.artifactId,
          targetDir: saveAsDir,
          conflictStrategy: "rename",
        },
      });
      assert.equal(saveAsRes.isError, false);
      const saveAsBody = saveAsRes.structuredContent as {
        copyResult?: {
          originalPreserved: boolean;
          globalDefaultDirUnchanged: boolean;
          copyRecord: { targetFileName: string; renamedOnConflict: boolean };
          storageConfig: { defaultDirFingerprint: string };
        };
      };
      assert.equal(saveAsBody.copyResult?.originalPreserved, true);
      assert.equal(saveAsBody.copyResult?.globalDefaultDirUnchanged, true);
      assert.equal(saveAsBody.copyResult?.copyRecord.renamedOnConflict, true);
      assert.equal(saveAsBody.copyResult?.copyRecord.targetFileName, "render (1).png");
      assert.equal(saveAsBody.copyResult?.storageConfig.defaultDirFingerprint, defFp);
      assert.equal(fs.readFileSync(path.join(saveAsDir, "render.png"), "utf8"), "KEEP-EXISTING");
      assert.deepEqual(fs.readFileSync(path.join(saveAsDir, "render (1).png")), seeded.bytes);
      assert.deepEqual(fs.readFileSync(seeded.originalPath), seeded.bytes);

      // 5. hub_plan with taskWorkspaceBinding blocks unauthorized exfiltration immediately
      const blockedPlan = await client.callTool({
        name: "hub_plan",
        arguments: {
          goal: "Blocked unauthorized file exfiltration",
          taskWorkspaceBinding: {
            workspacePath: wsDir,
            allowedInputPaths: [allowedInput],
            outputSubdir: "AIHub/outputs/task_bound",
          },
          steps: [
            {
              stepId: "s1",
              title: "尝试外发未授权文件",
              platform: "aistudio",
              action: "aistudio:analyze",
              inputs: [unauthInput],
              billingStatus: "free_playground_verified",
            },
          ],
        },
      });
      assert.equal(blockedPlan.isError, true);
      const blockedErr = (blockedPlan.structuredContent as { error?: { code?: string } }).error;
      assert.equal(blockedErr?.code, HUB_ERROR_CODES.PATH_FORBIDDEN);

      // 6. hub_plan with valid taskWorkspaceBinding returns sanitized binding scope in preview
      const okPlan = await client.callTool({
        name: "hub_plan",
        arguments: {
          goal: "Bounded single-task workspace plan",
          taskWorkspaceBinding: {
            workspacePath: wsDir,
            allowedInputPaths: [allowedInput],
            outputSubdir: "AIHub/outputs/task_bound",
            targetAccountAlias: "测试账号A",
            targetPlatform: "aistudio",
          },
          steps: [
            {
              stepId: "s1",
              title: "分析授权文件",
              platform: "aistudio",
              action: "aistudio:analyze",
              inputs: [allowedInput],
              billingStatus: "free_playground_verified",
            },
          ],
        },
      });
      assert.equal(okPlan.isError, false);
      const planBody = okPlan.structuredContent as {
        plan?: {
          taskWorkspaceBinding?: {
            outputSubdir: string;
            targetAccountAlias: string;
            targetPlatform: string;
            allowedInputs: unknown[];
          };
        };
      };
      assert.equal(planBody.plan?.taskWorkspaceBinding?.outputSubdir, "AIHub/outputs/task_bound/");
      assert.equal(planBody.plan?.taskWorkspaceBinding?.targetAccountAlias, "测试账号A");
      assert.equal(planBody.plan?.taskWorkspaceBinding?.targetPlatform, "aistudio");
      assert.equal(planBody.plan?.taskWorkspaceBinding?.allowedInputs.length, 1);
      assert.equal(detectSensitivePatterns(JSON.stringify(okPlan.structuredContent)).length, 0);
    } finally {
      await client.close();
      await transport.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.rmSync(customDefaultDir, { recursive: true, force: true });
      fs.rmSync(wsDir, { recursive: true, force: true });
      fs.rmSync(saveAsDir, { recursive: true, force: true });
    }
  });
});
