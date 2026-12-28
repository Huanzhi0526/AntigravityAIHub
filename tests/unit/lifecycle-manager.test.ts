import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { unzipSync, zipSync } from "fflate";
import { AiStudioStore, ColabRuntimeLedger } from "../../src/adapters/index.js";
import { registerRemoteResourceOwnership } from "../../src/diagnostics/schema.js";
import {
  COLAB_OFFICIAL_MANAGE_URL,
  HUB_PACKAGE_CAPABILITY_MATRIX,
  assertIsolatedTargetPath,
  assertSafeUninstallDeletionTarget,
  buildLifecycleSnapshotSummary,
  computeFileSha256,
  executeIsolatedUninstall,
  getMigrationLockdownState,
  installPluginIsolated,
  preflightUninstall,
  prepareUpgrade,
  rollbackAfterFailedUpgrade,
  runUpgrade,
  verifyBackupIntegrity,
  verifyPluginPackageZip,
} from "../../src/lifecycle/index.js";
import { PolicyEngine } from "../../src/policy/index.js";
import {
  HUB_ERROR_CODES,
  HubError,
  detectSensitivePatterns,
} from "../../src/shared/index.js";
import { HubDatabase, type Migration } from "../../src/storage/index.js";
import { SimulatedStepDriver, WorkerEngine } from "../../src/worker/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const distZipPath = path.join(repoRoot, "dist", "ai-hub-0.1.0.zip");

function createTempSandbox(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `ai-hub-t18-unit-${prefix}-`));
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

function approveFlowBudgetPolicy(policyEngine: PolicyEngine, projectId: string): number {
  const prop = policyEngine.handlePolicyRequest(
    {
      action: "propose",
      projectId,
      reason: "T18 单元测试授权模拟预算",
      changes: {
        accountAlias: "t18-member",
        allowedPlatforms: ["flow"],
        allowedActions: ["flow:generate_image"],
        flow: {
          flowCredits: {
            accountCycleLimit: 20,
            projectLimit: 20,
            taskLimit: 10,
            safetyMargin: 0,
          },
          imageCount: {
            accountCycleLimit: 20,
            projectLimit: 20,
            taskLimit: 10,
            safetyMargin: 0,
          },
          allowedCreditPools: ["daily_flow_credits"],
        },
      },
    },
    "agent",
  );
  assert.ok(prop.proposal, "Expected widening policy proposal");
  const confirmed = policyEngine.confirmPolicyProposal({
    projectId,
    proposalId: prop.proposal.proposalId,
    basePolicyVersion: prop.proposal.basePolicyVersion,
    challengeToken: prop.proposal.challengeToken,
    decision: "approve",
  });
  return confirmed.policyVersion;
}

describe("T18 Lifecycle Manager — isolation guards, safe upgrade/rollback, and guarded uninstall", () => {
  it("enforces hard security redlines against user primary ~/.gemini/config, config.json, Zip Slip, workspaces, and external credentials", () => {
    const userPrimaryPlugins = path.join(os.homedir(), ".gemini", "config", "plugins");
    const userPrimaryConfig = path.join(os.homedir(), ".gemini", "config", "config.json");

    assert.throws(
      () => assertIsolatedTargetPath(userPrimaryPlugins, "测试目标"),
      (err: unknown) => err instanceof HubError && err.code === HUB_ERROR_CODES.PATH_FORBIDDEN,
    );
    assert.throws(
      () =>
        assertIsolatedTargetPath(userPrimaryConfig, "配置文件", {
          allowRealUserConfigDir: true,
        }),
      (err: unknown) => err instanceof HubError && err.code === HUB_ERROR_CODES.PATH_FORBIDDEN,
    );

    const sandbox = createTempSandbox("guards");
    try {
      const workspaceDir = path.join(sandbox, "workspace");
      const fakeExternalColabDir = path.join(sandbox, "external", ".config", "colab");
      fs.mkdirSync(workspaceDir, { recursive: true });
      fs.mkdirSync(fakeExternalColabDir, { recursive: true });

      assert.throws(
        () =>
          assertSafeUninstallDeletionTarget({
            deletionPath: path.join(workspaceDir, "AIHub", "outputs"),
            label: "工作区误删测试",
            projectWorkspacePaths: [workspaceDir],
          }),
        (err: unknown) => err instanceof HubError && err.code === HUB_ERROR_CODES.PATH_FORBIDDEN,
      );

      assert.throws(
        () =>
          assertSafeUninstallDeletionTarget({
            deletionPath: fakeExternalColabDir,
            label: "外部凭据误删测试",
            externalToolDirs: [fakeExternalColabDir],
          }),
        (err: unknown) => err instanceof HubError && err.code === HUB_ERROR_CODES.PATH_FORBIDDEN,
      );

      // Zip Slip traversal rejection
      const evilZipPath = path.join(sandbox, "evil-zipslip.zip");
      const evilBytes = zipSync({
        "../escape.txt": new Uint8Array(Buffer.from("escape")),
        "plugin.json": new Uint8Array(Buffer.from('{"name":"ai-hub","version":"0.1.0"}')),
      });
      fs.writeFileSync(evilZipPath, evilBytes);
      const check = verifyPluginPackageZip(evilZipPath);
      assert.equal(check.valid, false);
      assert.throws(
        () =>
          installPluginIsolated({
            zipPath: evilZipPath,
            pluginsDir: path.join(sandbox, "plugins"),
          }),
        (err: unknown) => err instanceof HubError && err.code === HUB_ERROR_CODES.INVALID_INPUT,
      );
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it("pauses all projects, creates verified node:sqlite backup, locks down on failed v5 migration, and refuses blind backup overwrite on rollback", async () => {
    const sandbox = createTempSandbox("upgrade-rollback");
    const pluginsDir = path.join(sandbox, "isolated-plugins");
    const dataDir = path.join(sandbox, "isolated-data");
    const backupRootDir = path.join(sandbox, "isolated-backups");
    const workspaceA = path.join(sandbox, "workspace-a");
    const workspaceB = path.join(sandbox, "workspace-b");
    fs.mkdirSync(workspaceA, { recursive: true });
    fs.mkdirSync(workspaceB, { recursive: true });

    try {
      // 1. Install compatible 0.1.0 package into isolated plugins dir
      const installed = installPluginIsolated({ zipPath: distZipPath, pluginsDir });
      assert.equal(installed.pluginVersion, "0.1.0");
      assert.ok(fs.existsSync(installed.serverEntryPath));
      assert.ok(fs.existsSync(installed.panelHtmlPath));

      // 2. Seed two projects, a completed job (with disk artifact), and a reconciling job (pending attempt + reservation)
      const remoteLedgerPath = path.join(dataDir, "simulated-remote-ledger.json");
      let db = new HubDatabase(dataDir);
      assert.equal(db.schemaVersion, 4, "Production schemaVersion must remain 4");

      const projA = db.upsertWorkspaceProject({ workspacePath: workspaceA, projectAlias: "测试项目A" });
      const projB = db.upsertWorkspaceProject({ workspacePath: workspaceB, projectAlias: "测试项目B" });

      const policyEngine = new PolicyEngine({ db });
      const polVerA = approveFlowBudgetPolicy(policyEngine, projA.projectId);
      const driver = new SimulatedStepDriver({ remoteStorePath: remoteLedgerPath });
      const worker = new WorkerEngine({ db, policyEngine, driver });

      const planDone = await policyEngine.previewPlan({
        projectId: projA.projectId,
        goal: "完成一张参考图作为保留产物样本",
        steps: [
          {
            stepId: "step_done",
            title: "生成已完结参考图",
            platform: "flow",
            action: "flow:generate_image",
            count: 1,
            creditPool: "daily_flow_credits",
            creditsPerItemUpperBound: 2,
          },
        ],
      });
      const subDone = await worker.submitPlan({
        projectId: projA.projectId,
        planId: planDone.planId,
        policyVersion: polVerA,
        requestKey: "t18-done-req-1",
      });
      assert.equal(subDone.job.status, "completed");
      assert.equal(subDone.job.artifacts.length, 1);
      const doneArtPath = path.resolve(workspaceA, ...subDone.job.artifacts[0]!.relativePath.split("/"));
      assert.ok(fs.existsSync(doneArtPath));
      const doneArtShaBefore = computeFileSha256(doneArtPath).sha256;

      // Submit a disconnected job that remains reconciling with unsettled reservation
      const planPending = await policyEngine.previewPlan({
        projectId: projA.projectId,
        goal: "升级前失联待对账任务",
        steps: [
          {
            stepId: "step_pending",
            title: "生成失联参考图",
            platform: "flow",
            action: "flow:generate_image",
            count: 1,
            creditPool: "daily_flow_credits",
            creditsPerItemUpperBound: 3,
          },
        ],
      });
      const subPending = await worker.submitPlan({
        projectId: projA.projectId,
        planId: planPending.planId,
        policyVersion: polVerA,
        requestKey: "t18-pending-req-1",
        simulation: {
          stepOverrides: {
            step_pending: {
              outcome: "unknown_submission",
              remoteStateAfterDisconnect: "succeeded_verified",
              actualCostMultiplier: 1,
            },
          },
        },
      });
      assert.equal(subPending.job.status, "reconciling");
      const pendingJobId = subPending.job.jobId;
      const pendingAttemptId = subPending.job.steps[0]!.attempts[0]!.attemptId;
      db.close();

      // 3. Prepare upgrade: pauses ALL projects & backs up ledger via node:sqlite backup() + archives compatible zip
      const prep = await prepareUpgrade({
        pluginsDir,
        dataDir,
        backupRootDir,
        compatibleZipPath: distZipPath,
      });
      assert.ok(prep.pausedProjectIds.includes(projA.projectId));
      assert.ok(prep.pausedProjectIds.includes(projB.projectId));
      assert.equal(prep.pendingJobs.length, 1);
      assert.equal(prep.pendingJobs[0]!.jobId, pendingJobId);
      assert.ok(prep.compatibleZipArchivedPath && fs.existsSync(prep.compatibleZipArchivedPath));

      const bkpVerify = verifyBackupIntegrity(prep.backupDir);
      assert.equal(bkpVerify.valid, true);
      assert.equal(bkpVerify.errors.length, 0);
      assert.equal(
        detectSensitivePatterns(fs.readFileSync(path.join(prep.backupDir, "backup-manifest.json"), "utf-8")).length,
        0,
      );

      // 4. Simulate a newer pending attempt created AFTER the backup (worst-case upgrade window!)
      db = new HubDatabase(dataDir);
      const peWindow = new PolicyEngine({ db });
      const workerWindow = new WorkerEngine({
        db,
        policyEngine: peWindow,
        driver: new SimulatedStepDriver({ remoteStorePath: remoteLedgerPath }),
      });
      // Unpause momentarily to seed a post-backup pending attempt, then re-pause
      await workerWindow.handleControl(
        { action: "resume_project", projectId: projA.projectId, expectedVersion: 2 },
        "panel",
      );
      const planWindow = await peWindow.previewPlan({
        projectId: projA.projectId,
        goal: "备份后窗口新增未决任务（绝不可被旧备份覆盖！）",
        steps: [
          {
            stepId: "step_window",
            title: "窗口失联图",
            platform: "flow",
            action: "flow:generate_image",
            count: 1,
            creditPool: "daily_flow_credits",
            creditsPerItemUpperBound: 2,
          },
        ],
      });
      const subWindow = await workerWindow.submitPlan({
        projectId: projA.projectId,
        planId: planWindow.planId,
        policyVersion: polVerA,
        requestKey: "t18-window-req-2",
        simulation: {
          stepOverrides: {
            step_window: {
              outcome: "unknown_submission",
              remoteStateAfterDisconnect: "succeeded_verified",
              actualCostMultiplier: 1,
            },
          },
        },
      });
      assert.equal(subWindow.job.status, "reconciling");
      const windowJobId = subWindow.job.jobId;
      const windowAttemptId = subWindow.job.steps[0]!.attempts[0]!.attemptId;
      db.close();

      // 5. Run upgrade with a deliberately failing v5 migration (first statement creates table, second fails)
      const targetZipPath = buildSyntheticTargetZip(
        distZipPath,
        path.join(sandbox, "ai-hub-0.2.0.zip"),
        "0.2.0",
      );
      const failingV5Migration: Migration = {
        version: 5,
        name: "005_simulated_broken_upgrade",
        sql: `
          CREATE TABLE temp_v5_should_rollback (id INTEGER PRIMARY KEY);
          ALTER TABLE non_existent_table_for_v5_failure ADD COLUMN broken TEXT;
        `,
      };

      const upg = runUpgrade({
        pluginsDir,
        dataDir,
        backupDir: prep.backupDir,
        targetZipPath,
        targetVersionLabel: "0.2.0",
        extraMigrations: [failingV5Migration],
      });

      assert.equal(upg.ok, false);
      assert.equal(upg.upgraded, false);
      assert.equal(upg.errorCode, HUB_ERROR_CODES.MIGRATION_LOCKDOWN);
      assert.equal(upg.newSubmissionsDisabled, true);
      assert.equal(upg.requiresReconcileOnRollback, true);
      assert.equal(upg.schemaVersionBefore, 4);
      assert.equal(upg.schemaVersionAfter, 4, "SQLite transaction rollback must keep schema at v4");

      // Verify migration lockdown blocks ALL new hub_submit calls while read-only inspection works
      db = new HubDatabase(dataDir);
      assert.equal(db.schemaVersion, 4);
      const dirtyTable = db
        .getConnection()
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='temp_v5_should_rollback'")
        .get();
      assert.equal(dirtyTable, undefined, "Failed v5 migration DDL must be completely rolled back");
      assert.ok(getMigrationLockdownState(db)?.active, "MIGRATION_LOCKDOWN must be active");

      const peLocked = new PolicyEngine({ db });
      const workerLocked = new WorkerEngine({
        db,
        policyEngine: peLocked,
        driver: new SimulatedStepDriver({ remoteStorePath: remoteLedgerPath }),
      });
      await assert.rejects(
        () =>
          workerLocked.submitPlan({
            projectId: projA.projectId,
            planId: planDone.planId,
            policyVersion: polVerA,
            requestKey: "t18-blocked-during-lockdown",
          }),
        (err: unknown) => err instanceof HubError && err.code === HUB_ERROR_CODES.MIGRATION_LOCKDOWN,
      );
      db.close();

      // 6. Attempt forbidden blind overwrite rollback -> MUST be rejected with POLICY_CONFLICT!
      assert.throws(
        () =>
          rollbackAfterFailedUpgrade({
            pluginsDir,
            dataDir,
            backupDir: prep.backupDir,
            blindOverwritePendingTasks: true,
          }),
        (err: unknown) => err instanceof HubError && err.code === HUB_ERROR_CODES.POLICY_CONFLICT,
      );

      // 7. Execute safe rollback WITH backup-base merge (verifies even worst-case backup-base
      //    recovery preserves post-backup pending attempts without blind overwrite!)
      const rb = rollbackAfterFailedUpgrade({
        pluginsDir,
        dataDir,
        backupDir: prep.backupDir,
        forceBackupBaseMergeForTesting: true,
      });
      assert.equal(rb.ok, true);
      assert.equal(rb.restoredVersion, "0.1.0");
      assert.equal(rb.blindOverwriteAvoided, true);
      assert.equal(rb.restoreStrategy, "backup_base_with_merged_pending_attempts");
      assert.equal(rb.dispatchRemainsPaused, true);
      assert.ok(rb.preservedPendingJobIds.includes(pendingJobId));
      assert.ok(rb.preservedPendingJobIds.includes(windowJobId));
      assert.ok(rb.preservedAttemptIds.includes(pendingAttemptId));
      assert.ok(rb.preservedAttemptIds.includes(windowAttemptId));

      // 8. Restart on compatible 0.1.0 and run startup reconciliation FIRST
      db = new HubDatabase(dataDir);
      assert.equal(getMigrationLockdownState(db), null, "Migration lockdown cleared after rollback");
      const peAfter = new PolicyEngine({ db });
      const workerAfter = new WorkerEngine({
        db,
        policyEngine: peAfter,
        driver: new SimulatedStepDriver({ remoteStorePath: remoteLedgerPath }),
      });
      const recSummary = await workerAfter.reconcileOnStartup();
      assert.equal(recSummary.resubmitCount, 0, "Rollback startup reconcile MUST NEVER re-submit");
      assert.equal(recSummary.recoveredSucceeded, 2, "Both pre-backup and post-backup pending jobs must recover");

      const job1After = workerAfter.loadJobDetail(projA.projectId, pendingJobId);
      const job2After = workerAfter.loadJobDetail(projA.projectId, windowJobId);
      assert.equal(job1After?.status, "completed");
      assert.equal(job1After?.steps[0]?.attemptCount, 1, "Zero re-execution on job 1");
      assert.equal(job2After?.status, "completed");
      assert.equal(job2After?.steps[0]?.attemptCount, 1, "Zero re-execution on post-backup window job 2");

      // Verify total budget used equals exactly 2 + 3 + 2 = 7 (zero double charges!) and reserved = 0
      const budgetState = peAfter.getOverview(projA.projectId);
      const flowCredits = budgetState.budgets.find(
        (b) => b.platform === "flow" && b.unitKey === "flow_credits",
      );
      assert.equal(flowCredits?.accountUsedMinor, 7);
      assert.equal(flowCredits?.accountReservedMinor, 0);

      // Verify pre-existing artifact untouched
      assert.equal(computeFileSha256(doneArtPath).sha256, doneArtShaBefore);
      db.close();
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it("blocks silent uninstall on RELEASE_PENDING resources until verified released or explicitly handed back, while preserving user artifacts and external credentials", async () => {
    const sandbox = createTempSandbox("uninstall");
    const pluginsDir = path.join(sandbox, "isolated-plugins");
    const dataDir = path.join(sandbox, "isolated-data");
    const workspaceDir = path.join(sandbox, "user-workspace");
    const fakeExternalCredsDir = path.join(sandbox, "external-tools-creds");
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(fakeExternalCredsDir, { recursive: true });

    try {
      installPluginIsolated({ zipPath: distZipPath, pluginsDir });

      // Seed fake external tool credentials (must remain 100% untouched after uninstall!)
      const colabCredPath = path.join(fakeExternalCredsDir, "colab-oauth-placeholder.json");
      const gflowCredPath = path.join(fakeExternalCredsDir, "gflow-config-placeholder.json");
      fs.writeFileSync(colabCredPath, '{"kind":"fake-colab-placeholder","v":1}\n', "utf-8");
      fs.writeFileSync(gflowCredPath, '{"kind":"fake-gflow-placeholder","v":1}\n', "utf-8");
      const colabCredShaBefore = computeFileSha256(colabCredPath).sha256;
      const gflowCredShaBefore = computeFileSha256(gflowCredPath).sha256;

      // Seed user artifact + RELEASE_PENDING remote Colab resource
      const db = new HubDatabase(dataDir);
      const proj = db.upsertWorkspaceProject({ workspacePath: workspaceDir, projectAlias: "卸载测试项目" });
      const outDir = path.join(workspaceDir, "AIHub", "outputs", "job_keep");
      fs.mkdirSync(outDir, { recursive: true });
      const userFile = path.join(outDir, "character-sheet.txt");
      fs.writeFileSync(userFile, "用户本地珍贵产物，卸载绝不可删除。\n", "utf-8");
      const userFileShaBefore = computeFileSha256(userFile).sha256;

      registerRemoteResourceOwnership(db, {
        resourceId: "res_colab_unreleased_1",
        projectId: proj.projectId,
        platform: "colab",
        resourceType: "colab_runtime",
        remoteRef: "colab-session-t4-001",
        sessionName: "aihub-short-t4-001",
        hardware: "t4",
        ownership: "hub_owned",
        releaseState: "release_pending",
        officialVerifyUrl: COLAB_OFFICIAL_MANAGE_URL,
        note: "后端 sessions 未证实停止，需卸载前拦截并交还用户核查。",
      });

      const snapshotSummary = buildLifecycleSnapshotSummary({
        db,
        projectId: proj.projectId,
        nowIso: new Date().toISOString(),
      });
      assert.equal(snapshotSummary.uninstallReadiness.status, "blocked_release_pending");
      assert.equal(snapshotSummary.uninstallReadiness.blockingCode, "RELEASE_PENDING");
      assert.equal(snapshotSummary.uninstallReadiness.unreleasedResources.length, 1);
      assert.equal(snapshotSummary.packageInfo.realDesktopHostLoadStatus, "NOT_RUN");
      assert.equal(HUB_PACKAGE_CAPABILITY_MATRIX.length, 4);
      db.close();

      const preflight = preflightUninstall({ pluginsDir, dataDir });
      assert.equal(preflight.canUninstallDirectly, false);
      assert.equal(preflight.blockingCode, "RELEASE_PENDING");
      assert.equal(preflight.unreleasedResources.length, 1);
      assert.ok(preflight.officialManageUrls.includes(COLAB_OFFICIAL_MANAGE_URL));

      // 1. Silent uninstall without confirmation MUST throw RELEASE_PENDING and keep plugin installed
      assert.throws(
        () =>
          executeIsolatedUninstall({
            pluginsDir,
            dataDir,
            projectWorkspacePaths: [workspaceDir],
            externalToolDirs: [fakeExternalCredsDir],
          }),
        (err: unknown) => err instanceof HubError && err.code === HUB_ERROR_CODES.RELEASE_PENDING,
      );
      assert.ok(fs.existsSync(path.join(pluginsDir, "ai-hub", "plugin.json")));

      // 2. Incomplete handback confirmation (missing resource ID) MUST still be rejected
      assert.throws(
        () =>
          executeIsolatedUninstall({
            pluginsDir,
            dataDir,
            handbackConfirmation: {
              confirmedByUser: true,
              acknowledgedResourceIds: ["wrong_id"],
              acknowledgedManualReleaseResponsibility: true,
            },
          }),
        (err: unknown) => err instanceof HubError && err.code === HUB_ERROR_CODES.RELEASE_PENDING,
      );

      // 3. Explicit user handback confirmation succeeds, removes ONLY isolated plugin dir,
      //    preserves user workspace artifact and external credentials 100% intact
      const uninstallRes = executeIsolatedUninstall({
        pluginsDir,
        dataDir,
        projectWorkspacePaths: [workspaceDir],
        externalToolDirs: [fakeExternalCredsDir],
        handbackConfirmation: {
          confirmedByUser: true,
          acknowledgedResourceIds: ["res_colab_unreleased_1"],
          acknowledgedManualReleaseResponsibility: true,
          acknowledgedOfficialUrls: [COLAB_OFFICIAL_MANAGE_URL],
          note: "用户已记录实例 ID 并将前往 Colab 官网核查释放。",
        },
      });

      assert.equal(uninstallRes.uninstalled, true);
      assert.equal(uninstallRes.pluginDataDirPreserved, true);
      assert.equal(uninstallRes.externalCredentialsUntouched, true);
      assert.equal(uninstallRes.handedBackResources.length, 1);
      assert.equal(uninstallRes.handedBackResources[0]!.resourceId, "res_colab_unreleased_1");
      assert.equal(uninstallRes.handedBackResources[0]!.officialVerifyUrl, COLAB_OFFICIAL_MANAGE_URL);
      assert.equal(fs.existsSync(path.join(pluginsDir, "ai-hub")), false);

      // Verify user artifact and fake external tool credentials are 100% preserved
      assert.ok(fs.existsSync(userFile));
      assert.equal(computeFileSha256(userFile).sha256, userFileShaBefore);
      assert.equal(computeFileSha256(colabCredPath).sha256, colabCredShaBefore);
      assert.equal(computeFileSha256(gflowCredPath).sha256, gflowCredShaBefore);

      // Verify post-uninstall preflight now reports 0 unreleased resources
      const postPreflight = preflightUninstall({ pluginsDir, dataDir });
      assert.equal(postPreflight.pluginInstalled, false);
      assert.equal(postPreflight.unreleasedResources.length, 0);
      assert.equal(postPreflight.canUninstallDirectly, true);
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it("Wave 5A+T18 cross-ticket guard: audits T10 colab_long_job_monitors & T14 active aistudio_step_permits across backup, uninstall block, and explicit handback", async () => {
    const sandbox = createTempSandbox("wave5a-guard");
    const pluginsDir = path.join(sandbox, "plugins");
    const dataDir = path.join(sandbox, "data");
    const backupRootDir = path.join(sandbox, "backups");
    const workspaceDir = path.join(sandbox, "ws");
    fs.mkdirSync(workspaceDir, { recursive: true });

    try {
      installPluginIsolated({ zipPath: distZipPath, pluginsDir });

      const db = new HubDatabase(dataDir);
      const colabLedger = new ColabRuntimeLedger(db);
      const aiStore = new AiStudioStore(dataDir);
      let projectId = "";
      let activePermitId = "";

      try {
        const proj = db.upsertWorkspaceProject({
          workspacePath: workspaceDir,
          projectAlias: "Wave5A生命周期联动项目",
        });
        projectId = proj.projectId;
        const nowIso = "2026-12-28T19:20:00.000Z";

        // 1. T10 unreleased Colab long-job monitor (release_pending) — parent runtime row marked not_created
        //    so this assertion specifically proves colab_long_job_monitors blocks uninstall & clears on handback!
        colabLedger.recordRuntimePreProvision({
          runtimeId: "rt_colab_long_t18_guard",
          sessionName: "aihub-long-guard-01",
          projectId,
          jobId: "job_long_guard_01",
          stepId: "s_long_1",
          attemptId: "att_long_guard_01",
          accountAlias: "账号A",
          hardware: "t4",
          reservedCuMinor: 400,
          nowIso,
        });
        colabLedger.recordNotCreated({
          runtimeId: "rt_colab_long_t18_guard",
          reason: "仅由 colab_long_job_monitors 驱动未释放守卫验证",
          nowIso,
        });
        colabLedger.upsertLongJobMonitor({
          runtimeId: "rt_colab_long_t18_guard",
          sessionName: "aihub-long-guard-01",
          endpoint: "m-s-long-guard-01",
          projectId,
          jobId: "job_long_guard_01",
          stepId: "s_long_1",
          attemptId: "att_long_guard_01",
          hardware: "t4",
          templateKind: "notebook_ipynb",
          templateLabel: "train_smoke.ipynb",
          templateSha256: "a".repeat(64),
          jobMode: "long_smoke_trial",
          supervisionState: "release_pending",
          progressPercent: 80,
          currentStage: "release_verify",
          currentEpoch: 2,
          totalEpochs: 2,
          currentTrainStep: 20,
          latestLogSummary: "停机未获后端 sessions 证实（RELEASE_PENDING）",
          recentLogs: ["已抢救最后检查点，等待释放核验"],
          startedAt: nowIso,
          elapsedSeconds: 300,
          stopDeadlineAt: "2026-12-28T19:35:00.000Z",
          proactiveStopAt: "2026-12-28T19:30:00.000Z",
          provisionMarginMinutes: 2,
          downloadMarginMinutes: 2,
          reclaimMarginMinutes: 2,
          reservedCuMinor: 400,
          estimatedRemainingCuMinor: 120,
          lastHeartbeatAt: nowIso,
          heartbeatMissedCount: 0,
          clockJumpDetected: false,
          downloadFailureBoundedTeardown: false,
          pausePreservesSupervisionNote: null,
          unsavedProgressSummary: "最后检查点已落盘",
          trainingReportKind: "interrupted_checkpoint_recovered",
          stopTriggerReason: "time_threshold_proactive_save",
          nowIso,
        });

        // 2. T14 active one-time Playground permit in aistudio-state.sqlite
        const draft = aiStore.saveDraft(projectId, {
          title: "T14 活跃许可草稿",
          targetModel: "gemini-2.5-pro",
          promptText: "仅用于本地测试的提示词正文",
          attachments: [],
        });
        const issued = aiStore.issueStepPermitAtomic({
          projectId,
          jobId: "job_t14_guard_01",
          stepId: "s_ai_auto_1",
          attemptId: "att_t14_guard_01",
          draftId: draft.draftId,
          policyVersion: 1,
          expectedAccountAlias: "账号A",
          expectedAccountFingerprint: "acct_fp_a",
          targetModel: "gemini-2.5-pro",
          boundAttachments: [],
          attachmentsDigestSha256: "b".repeat(64),
          maxSubmissions: 1,
          nowIso,
        });
        activePermitId = issued.permit.permitId;
      } finally {
        aiStore.close();
        db.close();
      }

      // 3. prepareUpgrade consistently backs up BOTH ai-hub.sqlite AND aistudio-state.sqlite
      const prep = await prepareUpgrade({
        pluginsDir,
        dataDir,
        backupRootDir,
        compatibleZipPath: distZipPath,
      });
      const verified = verifyBackupIntegrity(prep.backupDir);
      assert.equal(verified.valid, true);
      assert.ok(
        verified.manifest.artifacts.some((a) => a.kind === "sqlite_main" && a.sqliteIntegrityCheck === "ok"),
      );
      assert.ok(
        verified.manifest.artifacts.some((a) => a.kind === "sqlite_aistudio" && a.sqliteIntegrityCheck === "ok"),
      );
      assert.ok(verified.manifest.unreleasedResourceCount >= 1);
      assert.ok(verified.manifest.waitingHandoffCount >= 1);

      // 4. preflightUninstall detects BOTH T10 colab_long_job_monitors AND T14 active permit!
      const preflight = preflightUninstall({ pluginsDir, dataDir });
      assert.equal(preflight.canUninstallDirectly, false);
      assert.equal(preflight.blockingCode, "RELEASE_PENDING");
      assert.ok(
        preflight.unreleasedResources.some(
          (r) => r.resourceId === "rt_colab_long_t18_guard" && r.releaseState === "release_pending",
        ),
        "T10 colab_long_job_monitors RELEASE_PENDING MUST block silent uninstall!",
      );
      assert.ok(
        preflight.waitingHandoffs.some(
          (h) => h.handoffRef === activePermitId && h.status === "permit:issued",
        ),
        "T14 active aistudio_step_permits MUST be surfaced in uninstall preflight!",
      );

      // 5. Explicit user handback updates colab_long_job_monitors cleanly so post-uninstall preflight shows 0 unreleased!
      const unRes = executeIsolatedUninstall({
        pluginsDir,
        dataDir,
        projectWorkspacePaths: [workspaceDir],
        handbackConfirmation: {
          confirmedByUser: true,
          acknowledgedResourceIds: ["rt_colab_long_t18_guard"],
          acknowledgedManualReleaseResponsibility: true,
          acknowledgedOfficialUrls: [COLAB_OFFICIAL_MANAGE_URL],
          note: "用户已确认接管 T10 长任务自建实例并前往 Colab 官网核实释放。",
        },
      });
      assert.equal(unRes.uninstalled, true);
      assert.equal(unRes.handedBackResources[0]!.resourceId, "rt_colab_long_t18_guard");

      const postPreflight = preflightUninstall({ pluginsDir, dataDir });
      assert.equal(postPreflight.unreleasedResources.length, 0);
      assert.equal(postPreflight.canUninstallDirectly, true);
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });
});
