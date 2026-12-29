import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { unzipSync, zipSync } from "fflate";
import {
  AdapterRegistry,
  AiStudioAdapter,
  AiStudioStore,
  createAiStudioAdapter,
  createColabAdapter,
  createFlowAdapter,
  type ColabCliRunner,
} from "../../src/adapters/index.js";
import { DiagnosticsService } from "../../src/diagnostics/index.js";
import {
  registerRemoteResourceOwnership,
  markRemoteResourceReleased,
} from "../../src/diagnostics/schema.js";
import {
  executeIsolatedUninstall,
  installPluginIsolated,
  preflightUninstall,
  prepareUpgrade,
  rollbackAfterFailedUpgrade,
  runUpgrade,
  verifyBackupIntegrity,
} from "../../src/lifecycle/index.js";
import { renderAiStudioView } from "../../src/panel/views/aistudio.js";
import { renderColabView } from "../../src/panel/views/colab.js";
import { renderFlowView } from "../../src/panel/views/flow.js";
import { renderOverviewView } from "../../src/panel/views/overview.js";
import { createInitialViewState } from "../../src/panel/state.js";
import { PolicyEngine } from "../../src/policy/index.js";
import { HubService } from "../../src/server/snapshot.js";
import {
  GLOBAL_TOOLBOX_PROJECT_ID,
  HUB_ERROR_CODES,
  HubError,
  detectSensitivePatterns,
  type HostDiagnostics,
} from "../../src/shared/index.js";
import { HUB_MIGRATIONS, HubDatabase, type Migration } from "../../src/storage/index.js";
import { WorkerEngine } from "../../src/worker/index.js";
import { ensureReconcileSchema } from "../../src/worker/reconcile.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const distZipPath = path.join(repoRoot, "dist", "ai-hub-0.2.0.zip");

function createTempSandbox(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `ai-hub-v25-unit-${prefix}-`));
}

function buildSyntheticTargetZip(baseZipPath: string, outZipPath: string, nextVersion: string): string {
  const entries = unzipSync(new Uint8Array(fs.readFileSync(baseZipPath)));
  const manifest = JSON.parse(Buffer.from(entries["plugin.json"]!).toString("utf-8")) as Record<
    string,
    unknown
  >;
  manifest.version = nextVersion;
  entries["plugin.json"] = new Uint8Array(Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf-8"));
  const zipped = zipSync(entries, { level: 6, mtime: new Date("2026-01-01T00:00:00.000Z") });
  fs.writeFileSync(outZipPath, zipped);
  return outZipPath;
}

interface V4FixtureInfo {
  wsProjectId: string;
  aliasProjectId: string;
  wsDir: string;
  artifactPath: string;
  artifactSha256: string;
  activeJobId: string;
  completedJobId: string;
  runningRuntimeId: string;
  pendingRuntimeId: string;
}

/**
 * Creates a genuine isolated 0.1.0 (schema v4) database BEFORE migration v5:
 * - NO `scope_kind` column
 * - NO `proj_000000000000` Global Toolbox row
 * - NO `global_drafts` table
 */
function createGenuineV4Fixture(dataDir: string, workspaceRoot: string): V4FixtureInfo {
  fs.mkdirSync(dataDir, { recursive: true });
  const wsDir = path.join(workspaceRoot, "SharedDemo");
  const outputsDir = path.join(wsDir, "AIHub", "outputs");
  fs.mkdirSync(outputsDir, { recursive: true });

  const artifactContent = Buffer.from("v0.1.0-delivered-artifact-content\n", "utf-8");
  const artifactPath = path.join(outputsDir, "legacy-report.txt");
  fs.writeFileSync(artifactPath, artifactContent);
  const artifactSha256 = crypto.createHash("sha256").update(artifactContent).digest("hex");

  const dbPath = path.join(dataDir, "ai-hub.sqlite");
  const conn = new DatabaseSync(dbPath);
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

  // Also create diagnostics tables (same bootstrap used by 0.1.0 runtime)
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

  const wsProjectId = "proj_aaaa1111bbbb";
  const aliasProjectId = "proj_cccc2222dddd";
  const wsFingerprint = crypto.createHash("sha256").update(wsDir).digest("hex").slice(0, 24);

  // Two SAME-NAME legacy projects ("SharedDemo"): one workspace, one alias
  conn
    .prepare(
      `INSERT INTO projects (project_id, alias, workspace_fingerprint, workspace_real_path, output_dir_label, created_at, updated_at)
       VALUES (?, 'SharedDemo', ?, ?, 'AIHub/outputs/', ?, ?)`,
    )
    .run(wsProjectId, wsFingerprint, wsDir, now, now);
  conn
    .prepare(
      `INSERT INTO projects (project_id, alias, workspace_fingerprint, workspace_real_path, output_dir_label, created_at, updated_at)
       VALUES (?, 'SharedDemo', NULL, NULL, 'AIHub/outputs/', ?, ?)`,
    )
    .run(aliasProjectId, now, "2026-12-20T09:00:00.000Z");

  // Narrow 0.1.0 policy on wsProjectId ONLY: Flow only, low limit (12 credits)
  conn
    .prepare(
      `INSERT INTO project_policies (
         project_id, policy_version, account_alias, time_zone, cycle_type, output_dir_scope,
         allowed_platforms_json, allowed_actions_json, colab_config_json, flow_config_json, aistudio_config_json,
         revoked_at, updated_at
       ) VALUES (?, 2, 'legacy-member', 'Asia/Shanghai', 'daily', 'AIHub/outputs', ?, ?, '{}', ?, '{}', NULL, ?)`,
    )
    .run(
      wsProjectId,
      JSON.stringify(["flow"]),
      JSON.stringify(["flow:generate_image"]),
      JSON.stringify({
        flowCredits: { accountCycleLimit: 12, projectLimit: 12, taskLimit: 6, safetyMargin: 0 },
        allowedCreditPools: ["daily_flow_credits"],
      }),
      now,
    );

  // Task plan, completed job + artifact, and active job + unsettled reservation + attempt
  const planId = "plan_v4_legacy01";
  const completedJobId = "job_v4done000001";
  const activeJobId = "job_v4live000002";

  conn
    .prepare(
      `INSERT INTO task_plans (plan_id, project_id, policy_version, goal, output_dir, can_dispatch, plan_json, created_at)
       VALUES (?, ?, 2, '0.1.0 旧任务测试计划', 'AIHub/outputs', 1, '{}', ?)`,
    )
    .run(planId, wsProjectId, now);

  conn
    .prepare(
      `INSERT INTO jobs (
         job_id, project_id, plan_id, request_key, payload_fingerprint, account_alias,
         submitted_policy_version, effective_policy_version, goal, output_dir, status,
         total_steps, completed_steps, created_at, finished_at, updated_at
       ) VALUES (?, ?, ?, 'req-v4-done', 'fp-done', 'legacy-member', 2, 2, '旧已完成任务', 'AIHub/outputs', 'completed', 1, 1, ?, ?, ?)`,
    )
    .run(completedJobId, wsProjectId, planId, now, now, now);

  conn
    .prepare(
      `INSERT INTO job_steps (
         job_id, step_id, step_order, title, platform, action, step_spec_json, status, created_at, updated_at
       ) VALUES (?, 's1', 1, '生成交付报告', 'flow', 'flow:generate_image', '{}', 'completed', ?, ?)`.replace(
        "created_at, updated_at",
        "started_at, updated_at",
      ),
    )
    .run(completedJobId, now, now);

  conn
    .prepare(
      `INSERT INTO job_artifacts (
         artifact_id, job_id, step_id, project_id, platform, kind, title, relative_path,
         mime_type, size_bytes, sha256, verification_status, verification_note, is_simulated, created_at
       ) VALUES ('art_v4_001', ?, 's1', ?, 'flow', 'report', 'Legacy Report', 'AIHub/outputs/legacy-report.txt',
         'text/plain', ?, ?, 'verified', 'ok', 0, ?)`,
    )
    .run(completedJobId, wsProjectId, artifactContent.byteLength, artifactSha256, now);

  // Active job on aliasProjectId with unsettled reservation & active Colab runtime
  conn
    .prepare(
      `INSERT INTO jobs (
         job_id, project_id, plan_id, request_key, payload_fingerprint, account_alias,
         submitted_policy_version, effective_policy_version, goal, output_dir, status,
         total_steps, completed_steps, created_at, updated_at
       ) VALUES (?, ?, ?, 'req-v4-active', 'fp-active', 'legacy-member', 1, 1, '旧别名项目活动任务', 'AIHub/outputs', 'running', 1, 0, ?, ?)`,
    )
    .run(activeJobId, aliasProjectId, planId, now, now);

  conn
    .prepare(
      `INSERT INTO job_steps (
         job_id, step_id, step_order, title, platform, action, step_spec_json, status, remote_ref, started_at, updated_at
       ) VALUES (?, 's1', 1, 'Colab 运行中步骤', 'colab', 'colab:run_script', '{}', 'running', 'colab-sess-v4-01', ?, ?)`,
    )
    .run(activeJobId, now, now);

  conn
    .prepare(
      `INSERT INTO step_attempts (
         attempt_id, job_id, step_id, attempt_no, idempotency_token, status, submission_state, remote_ref, started_at
       ) VALUES ('att_v4_active01', ?, 's1', 1, 'tok_v4_active_001', 'running', 'submitted', 'colab-sess-v4-01', ?)`,
    )
    .run(activeJobId, now);

  // Unsettled reservation on activeJobId
  conn
    .prepare(
      `INSERT INTO budget_ledger_entries (
         entry_id, idempotency_key, job_id, step_id, attempt_id, project_id, account_alias,
         platform, unit_key, unit_label, scale, cycle_key, entry_type,
         amount_minor, reserved_delta_minor, used_delta_minor, basis, note, created_at
       ) VALUES (
         'led_v4_res01', 'idem_led_v4_res01', ?, 's1', 'att_v4_active01', ?, 'legacy-member',
         'colab', 'cu', 'CU', 100, '2026-12-20', 'reserve',
         500, 500, 0, 'upper_bound_reserve', '0.1.0 未结算预留', ?
       )`,
    )
    .run(activeJobId, aliasProjectId, now);

  // Active hub-owned runtime AND RELEASE_PENDING runtime
  const runningRuntimeId = "rt_v4_running";
  const pendingRuntimeId = "rt_v4_pending";
  conn
    .prepare(
      `INSERT INTO remote_resource_ownership (
         resource_id, project_id, job_id, platform, remote_ref, session_name, hardware,
         ownership, release_state, official_verify_url, note, created_at, updated_at
       ) VALUES (?, ?, ?, 'colab', 'colab-sess-v4-01', 'v4-live-session', 't4',
         'hub_owned', 'running', 'https://colab.research.google.com/', '0.1.0 活动实例', ?, ?)`,
    )
    .run(runningRuntimeId, aliasProjectId, activeJobId, now, now);

  conn
    .prepare(
      `INSERT INTO remote_resource_ownership (
         resource_id, project_id, job_id, platform, remote_ref, session_name, hardware,
         ownership, release_state, official_verify_url, note, created_at, updated_at
       ) VALUES (?, ?, ?, 'colab', 'colab-sess-v4-pend', 'v4-pending-session', 'l4',
         'hub_owned', 'release_pending', 'https://colab.research.google.com/', '0.1.0 待释放核实实例', ?, ?)`,
    )
    .run(pendingRuntimeId, wsProjectId, completedJobId, now, now);

  conn.close();

  return {
    wsProjectId,
    aliasProjectId,
    wsDir,
    artifactPath,
    artifactSha256,
    activeJobId,
    completedJobId,
    runningRuntimeId,
    pendingRuntimeId,
  };
}

describe("V25 (#45) — 0.1.0 (v4) -> 0.2 (v5) upgrade, rollback, global toolbox guard, diagnostics & clean daily views", () => {
  it("backs up genuine schema v4 BEFORE migrating to v5, keeps same-name projects separate, never widens permissions, and drills lockdown/rollback/uninstall", async () => {
    const sandbox = createTempSandbox("v4-to-v5");
    try {
      const pluginsDir = path.join(sandbox, "plugins");
      const dataDir = path.join(sandbox, "data");
      const backupRootDir = path.join(sandbox, "backups");
      const workspacesDir = path.join(sandbox, "workspaces");
      const externalCredDir = path.join(sandbox, "external-cli-auth");
      fs.mkdirSync(externalCredDir, { recursive: true });
      const externalTokenFile = path.join(externalCredDir, "oauth-sentinel.json");
      fs.writeFileSync(externalTokenFile, '{"sentinel":"do-not-touch"}\n', "utf-8");

      installPluginIsolated({ zipPath: distZipPath, pluginsDir, overwriteExisting: true });
      const fixture = createGenuineV4Fixture(dataDir, workspacesDir);

      // 1. Pre-upgrade prepareUpgrade MUST back up genuine schema v4 BEFORE migrating to v5!
      const prep = await prepareUpgrade({
        pluginsDir,
        dataDir,
        backupRootDir,
        compatibleZipPath: distZipPath,
        nowIso: "2026-12-29T10:00:00.000Z",
      });

      assert.equal(
        prep.manifest.databaseSchemaVersion,
        4,
        "Pre-upgrade backup MUST capture original 0.1.0 schema v4 BEFORE v5 migration runs",
      );
      assert.ok(prep.pausedProjectIds.includes(fixture.wsProjectId));
      assert.ok(prep.pausedProjectIds.includes(fixture.aliasProjectId));
      assert.equal(prep.manifest.unreleasedResourceCount, 2);
      assert.ok(prep.pendingJobs.some((j) => j.jobId === fixture.activeJobId));
      assert.ok(prep.unreleasedResources.some((r) => r.resourceId === fixture.runningRuntimeId));
      assert.ok(prep.unreleasedResources.some((r) => r.resourceId === fixture.pendingRuntimeId));

      const backupCheck = verifyBackupIntegrity(prep.backupDir);
      assert.equal(backupCheck.valid, true);
      assert.equal(backupCheck.manifest.databaseSchemaVersion, 4);

      // Confirm live DB on disk is STILL schema v4 until runUpgrade executes!
      const roBefore = new DatabaseSync(path.join(dataDir, "ai-hub.sqlite"), { readOnly: true });
      try {
        const row = roBefore
          .prepare("SELECT MAX(version) AS v FROM schema_migrations")
          .get() as { v: number };
        assert.equal(Number(row.v), 4);
      } finally {
        roBefore.close();
      }

      // 2. Run actual v4 -> v5 upgrade
      const upgOk = runUpgrade({
        pluginsDir,
        dataDir,
        backupDir: prep.backupDir,
        targetZipPath: distZipPath,
        targetVersionLabel: "0.2.0-test",
        nowIso: "2026-12-29T10:01:00.000Z",
      });
      assert.equal(upgOk.ok, true);
      assert.equal(upgOk.schemaVersionBefore, 4);
      assert.equal(upgOk.schemaVersionAfter, 5);

      // 3. Verify post-upgrade invariants:
      const db = new HubDatabase(dataDir);
      try {
        ensureReconcileSchema(db);
        const policyEngine = new PolicyEngine({ db });

        // (a) Global Toolbox exists cleanly & legacy same-name projects are NOT merged!
        const globalProj = db.getProjectById(GLOBAL_TOOLBOX_PROJECT_ID);
        assert.ok(globalProj);
        assert.equal(globalProj.scopeKind, "global");

        const legacy = db.listLegacyProjects();
        assert.equal(legacy.length, 2, "Same-name legacy projects MUST NOT be merged");
        const wsRow = legacy.find((p) => p.projectId === fixture.wsProjectId);
        const alRow = legacy.find((p) => p.projectId === fixture.aliasProjectId);
        assert.ok(wsRow && alRow);
        assert.equal(wsRow.alias, "SharedDemo");
        assert.equal(alRow.alias, "SharedDemo");
        assert.equal(wsRow.scopeKind, "workspace");
        assert.equal(alRow.scopeKind, "legacy_alias");

        // (b) 0.1.0 narrow permissions did NOT widen to Global Toolbox!
        const globalPolicy = policyEngine.getOverview(GLOBAL_TOOLBOX_PROJECT_ID);
        assert.equal(globalPolicy.policyVersion, 0);
        assert.deepEqual(globalPolicy.allowedPlatforms, []);
        assert.equal(
          globalPolicy.budgets.every((b) => !b.configured),
          true,
          "Global Toolbox MUST have zero configured budget limits inherited from 0.1.0 project",
        );

        const wsPolicy = policyEngine.getOverview(fixture.wsProjectId);
        assert.equal(wsPolicy.policyVersion, 2);
        assert.deepEqual(wsPolicy.allowedPlatforms, ["flow"]);

        // (c) Old tasks, artifacts, unsettled reservations, and runtimes remain 100% intact
        const worker = new WorkerEngine({ db, policyEngine });
        const wsJobs = worker.queryJobs({ projectId: fixture.wsProjectId });
        assert.equal(wsJobs.jobs.length, 1);
        assert.equal(wsJobs.jobs[0]!.jobId, fixture.completedJobId);

        const wsArts = worker.queryArtifacts({ projectId: fixture.wsProjectId });
        assert.equal(wsArts.artifacts.length, 1);
        assert.equal(wsArts.artifacts[0]!.sha256, fixture.artifactSha256);
        assert.equal(fs.existsSync(fixture.artifactPath), true);

        const alJobs = worker.queryJobs({ projectId: fixture.aliasProjectId });
        assert.equal(alJobs.jobs.length, 1);
        assert.equal(alJobs.jobs[0]!.jobId, fixture.activeJobId);

        // Save a global draft so we verify rollback merge preserves global_drafts too
        const savedDraft = db.saveGlobalDraft({
          sessionId: "sess_v25_rollback",
          platform: "aistudio",
          toolId: "chat",
          title: "回退保护草稿",
          promptText: "SECRET_V25_GLOBAL_DRAFT_PROMPT_SHOULD_SURVIVE",
          sharedWithAgent: false,
          callerRole: "panel",
        });
        assert.ok(savedDraft.draftId);
      } finally {
        db.close();
      }

      // 4. Drill failing v6 migration -> MIGRATION_LOCKDOWN -> reject blind overwrite -> safe rollback
      const prepV5 = await prepareUpgrade({
        pluginsDir,
        dataDir,
        backupRootDir,
        compatibleZipPath: distZipPath,
        nowIso: "2026-12-29T10:02:00.000Z",
      });
      assert.equal(prepV5.manifest.databaseSchemaVersion, 5);
      assert.ok(prepV5.pausedProjectIds.includes(GLOBAL_TOOLBOX_PROJECT_ID));

      const targetV6Zip = buildSyntheticTargetZip(
        distZipPath,
        path.join(sandbox, "ai-hub-0.3.0-fail.zip"),
        "0.3.0",
      );
      const failingV6: Migration[] = [
        {
          version: 6,
          name: "006_simulated_failure",
          sql: "CREATE TABLE v6_temp (id TEXT); SELECT invalid_sql_boom();",
        },
      ];
      const failedUpg = runUpgrade({
        pluginsDir,
        dataDir,
        backupDir: prepV5.backupDir,
        targetZipPath: targetV6Zip,
        extraMigrations: failingV6,
        nowIso: "2026-12-29T10:03:00.000Z",
      });
      assert.equal(failedUpg.ok, false);
      assert.equal(failedUpg.errorCode, "MIGRATION_LOCKDOWN");
      assert.equal(failedUpg.schemaVersionAfter, 5);
      assert.equal(failedUpg.newSubmissionsDisabled, true);

      // Blind overwrite MUST be hard-rejected
      assert.throws(
        () =>
          rollbackAfterFailedUpgrade({
            pluginsDir,
            dataDir,
            backupDir: prepV5.backupDir,
            blindOverwritePendingTasks: true,
          }),
        (err: unknown) => err instanceof HubError && err.code === HUB_ERROR_CODES.POLICY_CONFLICT,
      );

      // Worst-case backup-base merge rollback preserves pending attempt, remoteRef & global_drafts!
      const rb = rollbackAfterFailedUpgrade({
        pluginsDir,
        dataDir,
        backupDir: prepV5.backupDir,
        forceBackupBaseMergeForTesting: true,
        nowIso: "2026-12-29T10:04:00.000Z",
      });
      assert.equal(rb.ok, true);
      assert.equal(rb.blindOverwriteAvoided, true);
      assert.equal(rb.dispatchRemainsPaused, true);
      assert.ok(rb.preservedAttemptIds.includes("att_v4_active01"));
      assert.ok(rb.preservedRemoteRefs.includes("colab-sess-v4-01"));

      // Verify startup reconcile clears post-rollback flag without duplicating step dispatch
      const postDb = new HubDatabase(dataDir);
      try {
        const draftsAfter = postDb.listGlobalDrafts({
          sessionId: "sess_v25_rollback",
          callerRole: "panel",
        });
        assert.equal(draftsAfter.length, 1);

        const attempts = postDb
          .getConnection()
          .prepare("SELECT COUNT(*) AS cnt FROM step_attempts WHERE job_id = ?")
          .get(fixture.activeJobId) as { cnt: number };
        assert.equal(Number(attempts.cnt), 1, "Rollback MUST NOT duplicate step attempts");
      } finally {
        postDb.close();
      }

      // 5. Guarded uninstall: add a Global Toolbox RELEASE_PENDING runtime and confirm it BLOCKS uninstall!
      const gtDb = new HubDatabase(dataDir);
      try {
        registerRemoteResourceOwnership(gtDb, {
          resourceId: "rt_global_pending_01",
          projectId: GLOBAL_TOOLBOX_PROJECT_ID,
          jobId: null,
          platform: "colab",
          remoteRef: "colab-global-pending",
          sessionName: "global-unreleased",
          hardware: "t4",
          ownership: "hub_owned",
          releaseState: "release_pending",
        });
      } finally {
        gtDb.close();
      }

      const blockedPreflight = preflightUninstall({ pluginsDir, dataDir });
      assert.equal(blockedPreflight.canUninstallDirectly, false);
      assert.equal(blockedPreflight.blockingCode, "RELEASE_PENDING");
      assert.ok(
        blockedPreflight.unreleasedResources.some((r) => r.resourceId === "rt_global_pending_01"),
        "Uninstall preflight MUST catch RELEASE_PENDING resources owned by Global Toolbox",
      );

      assert.throws(
        () =>
          executeIsolatedUninstall({
            pluginsDir,
            dataDir,
            projectWorkspacePaths: [fixture.wsDir],
            externalToolDirs: [externalCredDir],
          }),
        (err: unknown) => err instanceof HubError && err.code === HUB_ERROR_CODES.RELEASE_PENDING,
      );

      // Once ALL unreleased runtimes are verified released, uninstall succeeds keeping user files & credentials intact!
      const relDb = new HubDatabase(dataDir);
      try {
        markRemoteResourceReleased(relDb, {
          projectId: fixture.aliasProjectId,
          resourceId: fixture.runningRuntimeId,
          releaseState: "released_verified",
        });
        markRemoteResourceReleased(relDb, {
          projectId: fixture.wsProjectId,
          resourceId: fixture.pendingRuntimeId,
          releaseState: "released_verified",
        });
        markRemoteResourceReleased(relDb, {
          projectId: GLOBAL_TOOLBOX_PROJECT_ID,
          resourceId: "rt_global_pending_01",
          releaseState: "released_verified",
        });
      } finally {
        relDb.close();
      }

      const uninstalled = executeIsolatedUninstall({
        pluginsDir,
        dataDir,
        projectWorkspacePaths: [fixture.wsDir],
        externalToolDirs: [externalCredDir],
      });
      assert.equal(uninstalled.uninstalled, true);
      assert.equal(uninstalled.externalCredentialsUntouched, true);
      assert.equal(fs.existsSync(fixture.artifactPath), true, "User artifact MUST remain on disk");
      assert.equal(fs.existsSync(externalTokenFile), true, "External CLI credentials MUST remain untouched");
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it("redacts global_drafts prompts, secrets, emails, tokens, and private paths in diagnostics export", async () => {
    const sandbox = createTempSandbox("diag-redact");
    try {
      const dataDir = path.join(sandbox, "data");
      const db = new HubDatabase(dataDir);
      try {
        const legacy = db.upsertAliasProject({ projectAlias: "LegacySecretProj" });
        const secretGlobalPrompt = "UNIQUE_GLOBAL_DRAFT_SECRET_TEXT_994411";
        const secretGlobalTitle = "GLOBAL_SECRET_TITLE_882211";
        db.saveGlobalDraft({
          sessionId: "sess_diag",
          platform: "aistudio",
          toolId: "chat",
          title: secretGlobalTitle,
          promptText: secretGlobalPrompt,
          sharedWithAgent: false,
          callerRole: "panel",
        });

        // Inject synthetic leaky event containing secret prompt, email, challengeToken, and Windows path
        db.appendProjectEvent(
          GLOBAL_TOOLBOX_PROJECT_ID,
          "test_event",
          `debug user=alice@example.com prompt=${secretGlobalPrompt} title=${secretGlobalTitle} path=C:\\Users\\Alice\\secret\\file.txt challengeToken=tok_super_secret_123456`,
        );

        const offlineRunner: ColabCliRunner = {
          async locate() {
            return { found: false, locationLabel: "offline", checkedHints: ["PATH"] };
          },
          async exec() {
            throw new Error("offline");
          },
        };
        const aiStore = new AiStudioStore(dataDir);
        const aiAdapter = new AiStudioAdapter(aiStore);
        const adapters = new AdapterRegistry([
          createColabAdapter({ runner: offlineRunner }),
          createFlowAdapter({ env: {} }),
          aiAdapter,
        ]);
        const policyEngine = new PolicyEngine({ db });
        const workerEngine = new WorkerEngine({ db, policyEngine });
        const diagService = new DiagnosticsService({
          db,
          adapters,
          aiStudio: aiAdapter,
          policyEngine,
          workerEngine,
          hubVersion: "0.2.0",
        });

        const exported = await diagService.exportDiagnostics({
          projectId: GLOBAL_TOOLBOX_PROJECT_ID,
          writeFile: false,
          host: {
            clientName: "test-host",
            clientVersion: "1.0.0",
            protocolVersion: "2026-01-26",
            supportsMcpUi: true,
            supportsAntigravityAuxPane: true,
            uiRenderMode: "aux_pane_capable",
            uiRenderNote: "ok",
          },
        });

        const serialized = JSON.stringify(exported.diagnostics);
        assert.deepEqual(detectSensitivePatterns(serialized), []);
        assert.equal(serialized.includes(secretGlobalPrompt), false);
        assert.equal(serialized.includes(secretGlobalTitle), false);
        assert.equal(serialized.includes("alice@example.com"), false);
        assert.equal(serialized.includes("tok_super_secret_123456"), false);
        assert.equal(serialized.includes("C:\\Users\\Alice"), false);
        assert.equal(serialized.includes(legacy.projectId), false);
        assert.equal(exported.diagnostics.redactionAudit.sensitiveLeakCount, 0);
        assert.equal(exported.diagnostics.redactionAudit.rawPromptLeakCount, 0);
        assert.equal(exported.diagnostics.redactionAudit.crossProjectLeakCount, 0);
        aiStore.close();
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it("keeps all 4 daily views free of engineering acceptance matrices, NOT_RUN walls, and upgrade/uninstall checklists", async () => {
    const db = new HubDatabase(":memory:");
    const offlineRunner: ColabCliRunner = {
      async locate() {
        return { found: false, locationLabel: "offline", checkedHints: ["PATH"] };
      },
      async exec() {
        throw new Error("offline");
      },
    };
    const adapters = new AdapterRegistry([
      createColabAdapter({ runner: offlineRunner }),
      createFlowAdapter({ env: {} }),
      createAiStudioAdapter(),
    ]);
    const service = new HubService({ db, adapters });
    const host: HostDiagnostics = {
      clientName: "Antigravity",
      clientVersion: "2.43.1",
      protocolVersion: "2026-01-26",
      supportsMcpUi: true,
      supportsAntigravityAuxPane: true,
      uiRenderMode: "aux_pane_capable",
      uiRenderNote: "ok",
    };

    try {
      const opened = await service.openHub({ sessionId: "sess_audit", callerRole: "agent" }, host);
      const snapshot = opened.snapshot;
      const state = createInitialViewState();

      const dailyViews = [
        ["overview", renderOverviewView(state, snapshot)],
        ["colab", renderColabView(state, snapshot)],
        ["flow", renderFlowView(state, snapshot)],
        ["aistudio", renderAiStudioView(state, snapshot)],
      ] as const;

      const forbiddenPatterns = [
        /NOT_RUN/,
        /capability-matrix-/,
        /MIGRATION_LOCKDOWN/,
        /升级与卸载预检/,
        /卸载前检查/,
        /验收矩阵/,
        /validate:plugin/,
      ];

      for (const [name, html] of dailyViews) {
        for (const re of forbiddenPatterns) {
          assert.equal(
            re.test(html),
            false,
            `Daily view "${name}" MUST NOT contain engineering wall pattern ${re}`,
          );
        }
      }
    } finally {
      db.close();
    }
  });
});
