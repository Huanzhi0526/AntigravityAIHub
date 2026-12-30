import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { unzipSync, zipSync } from "fflate";
import {
  AiStudioMemberConnector,
  AiStudioStore,
  COLAB_PINNED_RELEASE,
  ColabManagedInstaller,
  FlowManagedSetupManager,
  type ColabInstallerTransport,
  type ColabNativeRecognitionReport,
  type FlowSetupTransport,
} from "../../src/adapters/index.js";
import { registerRemoteResourceOwnership, markRemoteResourceReleased } from "../../src/diagnostics/schema.js";
import { exportSanitizedComponentDiagnostics } from "../../src/diagnostics/index.js";
import {
  assertManagedSubdirContained,
  buildUnifiedComponentInventory,
  getMigrationLockdownState,
  getPostRollbackReconcileState,
  inspectResourceAndSettlementGuard,
  installPluginIsolated,
  prepareUpgrade,
  recheckAfterAccountSwitch,
  removeManagedComponentOnly,
  repairManagedComponent,
  rollbackAfterFailedUpgrade,
  runUpgrade,
} from "../../src/lifecycle/index.js";
import { PolicyEngine } from "../../src/policy/index.js";
import {
  GLOBAL_TOOLBOX_PROJECT_ID,
  HUB_ERROR_CODES,
  HubError,
  detectSensitivePatterns,
} from "../../src/shared/index.js";
import { HubDatabase, type Migration } from "../../src/storage/index.js";
import { WorkerEngine } from "../../src/worker/index.js";
import { ensureReconcileSchema } from "../../src/worker/reconcile.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const distZipPath = path.join(repoRoot, "dist", "ai-hub-0.3.0.zip");

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `ai-hub-r30-unit-${prefix}-`));
}

function buildTargetZip(baseZip: string, outZip: string, version: string): string {
  const entries = unzipSync(new Uint8Array(fs.readFileSync(baseZip)));
  const manifest = JSON.parse(Buffer.from(entries["plugin.json"]!).toString("utf-8")) as Record<string, unknown>;
  manifest.version = version;
  entries["plugin.json"] = new Uint8Array(Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf-8"));
  fs.writeFileSync(outZip, zipSync(entries, { level: 6, mtime: new Date("2026-01-01T00:00:00.000Z") }));
  return outZip;
}

function makeColabRecognitionReport(
  status: "not_found" | "readonly_only" | "not_logged_in",
  version: string | null = "0.8.1",
): ColabNativeRecognitionReport {
  return {
    recognition: {
      status,
      statusLabel:
        status === "not_found"
          ? "未找到本机 colab CLI"
          : status === "readonly_only"
            ? "已识别本机 colab CLI（仅只读）"
            : "已识别本机 colab CLI（未登录）",
      source: status === "not_found" ? "none" : "system_path",
      detectedVersion: status === "not_found" ? null : version,
      targetVersion: "0.8.1",
      compatibility: status === "not_found" ? "unknown" : "exact_match",
      compatibilityLabel: status === "not_found" ? "未知" : "版本精确匹配",
      executableLabel: status === "not_found" ? "未发现" : "PATH/colab.exe",
      upstreamSupportWarning: "Windows 不在上游支持承诺内",
      capabilityChecks: {
        version: status !== "not_found",
        whoami: status === "readonly_only",
        usage: status === "readonly_only",
        sessions: status === "readonly_only",
      },
      permissionScope: {
        readOnlyReady: status === "readonly_only",
        accountVerified: status === "readonly_only",
        executionUnlocked: false,
      },
      nextAction: status === "readonly_only" ? "继续只读检查" : "按需准备受管环境",
      checkedAt: "2026-12-30T00:00:00.000Z",
    },
    located: {
      found: status !== "not_found",
      executablePath: status === "not_found" ? null : "colab.exe",
      source: status === "not_found" ? "none" : "system_path",
      locationLabel: status === "not_found" ? "未发现" : "PATH/colab.exe",
    },
    usage: null,
    whoami: status === "readonly_only" ? { loggedIn: true, accountAlias: "Colab 用户（脱敏）" } : null,
    runtimes: [],
    runtimeListStatus: "unknown",
    sampledAt: status === "readonly_only" ? "2026-12-30T00:00:00.000Z" : null,
    warnings: [],
  } as unknown as ColabNativeRecognitionReport;
}

function seedJobGraph(
  db: HubDatabase,
  params: {
    jobId: string;
    planId: string;
    stepId: string;
    attemptId: string;
    requestKey: string;
    goal: string;
    status: string;
    platform?: string;
    remoteRef?: string | null;
    nowIso?: string;
  },
): void {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const conn = db.getConnection();
  conn
    .prepare(
      `INSERT INTO task_plans (
         plan_id, project_id, policy_version, goal, output_dir, can_dispatch, plan_json, created_at
       ) VALUES (?, ?, 1, ?, 'AIHub/outputs', 1, '{}', ?)`,
    )
    .run(params.planId, GLOBAL_TOOLBOX_PROJECT_ID, params.goal, nowIso);
  conn
    .prepare(
      `INSERT INTO jobs (
         job_id, project_id, plan_id, request_key, payload_fingerprint, account_alias,
         submitted_policy_version, effective_policy_version, goal, output_dir, status,
         execution_mode, total_steps, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, 'alias-r30', 1, 1, ?, 'AIHub/outputs', ?, 'simulated', 1, ?, ?)`,
    )
    .run(
      params.jobId,
      GLOBAL_TOOLBOX_PROJECT_ID,
      params.planId,
      params.requestKey,
      `fp-${params.jobId}`,
      params.goal,
      params.status,
      nowIso,
      nowIso,
    );
  conn
    .prepare(
      `INSERT INTO job_steps (
         job_id, step_id, step_order, title, platform, action, depends_on_json,
         step_spec_json, planned_costs_json, latest_quoted_costs_json, actual_costs_json,
         status, attempt_count, remote_ref, updated_at
       ) VALUES (?, ?, 1, ?, ?, 'simulated_step', '[]', '{}', '[]', '[]', '[]', ?, 1, ?, ?)`,
    )
    .run(
      params.jobId,
      params.stepId,
      params.goal,
      params.platform ?? "colab",
      params.status,
      params.remoteRef ?? null,
      nowIso,
    );
  conn
    .prepare(
      `INSERT INTO step_attempts (
         attempt_id, job_id, step_id, attempt_no, idempotency_token, status,
         submission_state, remote_ref, quoted_costs_json, actual_costs_json, started_at
       ) VALUES (?, ?, ?, 1, ?, ?, 'submitted', ?, '[]', '[]', ?)`,
    )
    .run(
      params.attemptId,
      params.jobId,
      params.stepId,
      `idem-${params.attemptId}`,
      params.status,
      params.remoteRef ?? null,
      nowIso,
    );
}

function safeRmTmp(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Windows SQLite WAL 文件句柄异步释放时忽略临时清理 EPERM
  }
}

const FAKE_WHEEL_BYTES = Buffer.from("fake-colab-0.8.1-wheel-payload");
const FAKE_WHEEL_SHA256 = crypto.createHash("sha256").update(FAKE_WHEEL_BYTES).digest("hex");

function createFakeColabTransport(): ColabInstallerTransport {
  return {
    async prepareStagingArtifacts(ctx) {
      fs.mkdirSync(ctx.stagingDir, { recursive: true });
      const exePath = path.join(ctx.stagingDir, "colab.cmd");
      fs.writeFileSync(exePath, "@echo google-colab-cli 0.8.1\r\n", "utf-8");
      return {
        wheelBytes: FAKE_WHEEL_BYTES,
        dependencyLockVerified: true,
        resolvedPackageCount: 68,
        executablePath: exePath,
      };
    },
    async verifyStagedExecutable(ctx) {
      return {
        ok: fs.existsSync(ctx.executablePath),
        detectedVersion: "0.8.1",
        message: "只读自检通过（0.8.1）",
      };
    },
  };
}

function createFakeFlowTransport(options: {
  existingDetected?: boolean;
  accountIdentity?: string;
} = {}): FlowSetupTransport & { setNextAccount: (next: string) => void } {
  let accountIdentity = options.accountIdentity ?? "acct-alpha-test";
  return {
    async detectCompatibleExisting() {
      return {
        detected: Boolean(options.existingDetected),
        sourceLabel: options.existingDetected ? "本机自装 gflow-cli 0.124.0" : null,
        detectedVersion: options.existingDetected ? "0.124.0" : null,
        executablePath: options.existingDetected ? "gflow.exe" : null,
      };
    },
    async installManaged(ctx) {
      fs.mkdirSync(ctx.managedRootDir, { recursive: true });
      const exePath = path.join(ctx.managedRootDir, "gflow-managed.cmd");
      fs.writeFileSync(exePath, "@echo gflow 0.124.0\r\n", "utf-8");
      return { ok: true, executablePath: exePath, detail: "隔离受管安装完成" };
    },
    async inspectContract() {
      return {
        status: "matched",
        statusLabel: "契约匹配（0.124.0）",
        toolName: "gflow-cli",
        expectedVersion: "0.124.0",
        detectedVersion: "0.124.0",
        helpDigest: "sha256:r30-flow-contract-ok",
        driftDetails: [],
      } as unknown as Awaited<ReturnType<FlowSetupTransport["inspectContract"]>>;
    },
    async launchDedicatedLogin() {
      return {
        ok: true,
        commandArgv: ["auth", "login", "--browser", "chrome"],
        detail: "已请求在专用窗口登录",
      };
    },
    async checkAuthStatus() {
      return {
        commandResult: {
          command: "auth status",
          exitCode: 0,
          stdout: `Authenticated: ${accountIdentity}\n`,
          stderr: "",
          timedOut: false,
          durationMs: 12,
        },
        rawAccountIdentity: accountIdentity,
      };
    },
    async queryCreditsUser() {
      return {
        command: "credits user --json",
        exitCode: 0,
        stdout: JSON.stringify({ total_credits: 120 }),
        stderr: "",
        timedOut: false,
        durationMs: 10,
      };
    },
    async removeManaged(ctx) {
      if (fs.existsSync(ctx.managedRootDir)) {
        fs.rmSync(ctx.managedRootDir, { recursive: true, force: true });
      }
      return { removed: true, detail: "已仅移除 managed-tools/flow/。" };
    },
    setNextAccount(next: string) {
      accountIdentity = next;
    },
  };
}

describe("R30 (#78) 组件维护、隔离清理与升级回退单元测试", () => {
  it("统一盘点三平台受管/自装组件、锁定版本、AI Studio R04 阻塞状态及脱敏诊断零泄露", async () => {
    const tmp = createTempDir("inventory");
    const dataDir = path.join(tmp, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    const db = new HubDatabase(dataDir);
    const aiStore = new AiStudioStore(dataDir);

    try {
      const colabInstaller = new ColabManagedInstaller({
        dataDir,
        db,
        pinnedRelease: { ...COLAB_PINNED_RELEASE, wheelSha256: FAKE_WHEEL_SHA256 },
        transport: createFakeColabTransport(),
        recognizeFn: async () => makeColabRecognitionReport("not_found"),
      });

      // Install managed Colab 0.8.1 via plan -> confirm
      const planRes = await colabInstaller.buildColabInstallPlan({
        recognitionReport: makeColabRecognitionReport("not_found"),
      });
      assert.equal(planRes.ok, true);
      const plan = planRes.summary.pendingPlan!;
      const installRes = await colabInstaller.confirmAndInstall({
        callerRole: "panel",
        userConfirmed: true,
        planId: plan.planId,
        confirmationToken: plan.confirmationToken,
      });
      assert.equal(installRes.ok, true);

      // Flow detected as user_installed (NOT overwritten)
      const flowSetup = new FlowManagedSetupManager({
        db,
        managedRootDir: path.join(dataDir, "managed-tools", "flow"),
        transport: createFakeFlowTransport({ existingDetected: true }),
      });
      await flowSetup.performAction({ action: "inspect" }, "panel");

      // AI Studio stays R04 blocked
      const memberConnector = new AiStudioMemberConnector({
        store: aiStore,
        executionMode: "production",
      });

      const inventory = buildUnifiedComponentInventory({
        db,
        dataDir,
        projectId: GLOBAL_TOOLBOX_PROJECT_ID,
        colabInstaller,
        flowSetup,
        memberConnector,
      });

      assert.equal(inventory.components.length, 3);
      assert.equal(inventory.mainConfigUntouched, true);
      assert.equal(inventory.userInstallsPreserved, true);
      assert.equal(inventory.sensitiveHits, 0);
      assert.equal(inventory.verificationTier.liveOnlineAndDesktop, "NOT_RUN");

      const colab = inventory.components.find((c) => c.platform === "colab")!;
      assert.equal(colab.source, "managed");
      assert.equal(colab.pinnedVersion, "0.8.1");
      assert.equal(colab.detectedVersion, "0.8.1");
      assert.equal(colab.isolationBoundary.touchesMainConfig, false);
      assert.equal(colab.isolationBoundary.preservesUserInstalls, true);

      const flow = inventory.components.find((c) => c.platform === "flow")!;
      assert.equal(flow.source, "user_installed");
      assert.equal(flow.pinnedVersion, "0.124.0");
      assert.equal(flow.userInstallDetected, true);
      assert.equal(flow.userInstallPreserved, true);

      const aistudio = inventory.components.find((c) => c.platform === "aistudio")!;
      assert.equal(aistudio.r04Blocked, true);
      assert.equal(aistudio.source, "not_installed");
      assert.equal(aistudio.isolationBoundary.touchesMainConfig, false);

      // Export sanitized diagnostics bundle & verify 0 sensitive leaks
      const diag = exportSanitizedComponentDiagnostics({
        db,
        dataDir,
        projectId: GLOBAL_TOOLBOX_PROJECT_ID,
        colabInstaller,
        flowSetup,
        memberConnector,
      });
      assert.equal(diag.sensitiveHits, 0);
      assert.deepEqual(detectSensitivePatterns(diag.serializedJson), []);
    } finally {
      aiStore.close();
      db.close();
      safeRmTmp(tmp);
    }
  });

  it("支持非破坏性修复核查与换号复查（Flow 换号拦截、Colab 保持只读、AI Studio 保持 R04 阻塞）", async () => {
    const tmp = createTempDir("repair-recheck");
    const dataDir = path.join(tmp, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    const db = new HubDatabase(dataDir);
    const aiStore = new AiStudioStore(dataDir);

    try {
      const colabInstaller = new ColabManagedInstaller({
        dataDir,
        db,
        transport: createFakeColabTransport(),
        recognizeFn: async () => makeColabRecognitionReport("readonly_only", "0.8.1"),
      });

      const flowTransport = createFakeFlowTransport({
        existingDetected: false,
        accountIdentity: "acct-alpha-test",
      });
      const flowSetup = new FlowManagedSetupManager({
        db,
        managedRootDir: path.join(dataDir, "managed-tools", "flow"),
        transport: flowTransport,
      });
      await flowSetup.performAction({ action: "disclose" }, "panel");
      await flowSetup.performAction({ action: "install", disclosureAcknowledged: true }, "panel");
      const firstRecheck = await flowSetup.performAction({ action: "recheck" }, "panel");
      assert.equal(firstRecheck.ok, true);
      assert.equal(firstRecheck.summary.authVerified, true);

      // Simulate account switch on Flow
      flowTransport.setNextAccount("acct-beta-test");

      const memberConnector = new AiStudioMemberConnector({
        store: aiStore,
        executionMode: "production",
      });

      // Repair checks are non-destructive and keep executionUnlocked=false
      const repairColab = await repairManagedComponent({
        db,
        dataDir,
        projectId: GLOBAL_TOOLBOX_PROJECT_ID,
        platform: "colab",
        callerRole: "agent",
        colabInstaller,
        colabRecognitionOverride: makeColabRecognitionReport("readonly_only", "0.8.1"),
      });
      assert.equal(repairColab.executionUnlocked, false);
      assert.equal(repairColab.userInstallsUntouched, true);

      const repairAi = await repairManagedComponent({
        db,
        dataDir,
        projectId: GLOBAL_TOOLBOX_PROJECT_ID,
        platform: "aistudio",
        callerRole: "agent",
        memberConnector,
      });
      assert.equal(repairAi.errorCode, "R04_GATE_BLOCKED");
      assert.equal(repairAi.executionUnlocked, false);

      // Account switch recheck on Flow MUST trigger mandatory confirmation guard!
      const switchFlow = await recheckAfterAccountSwitch({
        db,
        dataDir,
        projectId: GLOBAL_TOOLBOX_PROJECT_ID,
        platform: "flow",
        callerRole: "panel",
        flowSetup,
      });
      assert.equal(switchFlow.executionUnlocked, false);
      const flowAfter = switchFlow.inventory.components.find((c) => c.platform === "flow")!;
      assert.equal(flowAfter.status, "account_switch_confirm_required");
      assert.equal(switchFlow.inventory.sensitiveHits, 0);

      // Colab account switch recheck stays read-only
      const switchColab = await recheckAfterAccountSwitch({
        db,
        dataDir,
        projectId: GLOBAL_TOOLBOX_PROJECT_ID,
        platform: "colab",
        callerRole: "agent",
        colabInstaller,
        colabRecognitionOverride: makeColabRecognitionReport("readonly_only", "0.8.1"),
      });
      assert.equal(switchColab.ok, true);
      assert.equal(switchColab.executionUnlocked, false);

      // AI Studio account switch recheck under production stays R04 blocked
      const switchAi = await recheckAfterAccountSwitch({
        db,
        dataDir,
        projectId: GLOBAL_TOOLBOX_PROJECT_ID,
        platform: "aistudio",
        callerRole: "agent",
        memberConnector,
      });
      assert.equal(switchAi.executionUnlocked, false);
      assert.equal(switchAi.inventory.components.find((c) => c.platform === "aistudio")!.r04Blocked, true);
    } finally {
      aiStore.close();
      db.close();
      safeRmTmp(tmp);
    }
  });

  it("活动资源/未释放实例/未结算预留/待对账任务未核清时硬性禁止破坏性移除（RESOURCE_OR_SETTLEMENT_IN_USE）", async () => {
    const tmp = createTempDir("guard-block");
    const dataDir = path.join(tmp, "data");
    const flowDir = path.join(dataDir, "managed-tools", "flow");
    fs.mkdirSync(flowDir, { recursive: true });
    const markerPath = path.join(flowDir, "keep-me.txt");
    fs.writeFileSync(markerPath, "managed-flow-file", "utf-8");

    const db = new HubDatabase(dataDir);
    try {
      const flowSetup = new FlowManagedSetupManager({
        db,
        managedRootDir: flowDir,
        transport: createFakeFlowTransport({ existingDetected: false }),
      });

      // Register an unreleased remote runtime (RELEASE_PENDING)
      registerRemoteResourceOwnership(db, {
        projectId: GLOBAL_TOOLBOX_PROJECT_ID,
        resourceId: "rt_r30_pending_01",
        jobId: "job_r30_pending_01",
        platform: "colab",
        remoteRef: "colab-sess-r30-01",
        sessionName: "sess-r30",
        hardware: "T4",
        ownership: "hub_owned",
        releaseState: "release_pending",
        officialVerifyUrl: "https://colab.research.google.com/",
      });

      // Seed an unsettled reservation & reconciling job
      const nowIso = new Date().toISOString();
      seedJobGraph(db, {
        jobId: "job_r30_pending_01",
        planId: "plan_r30_pending_01",
        stepId: "step_r30_pending_01",
        attemptId: "att_r30_pending_01",
        requestKey: "rk-r30-pending-01",
        goal: "未核清任务",
        status: "reconciling",
        platform: "colab",
        nowIso,
      });
      db.getConnection()
        .prepare(
          `INSERT INTO budget_ledger_entries (
             entry_id, idempotency_key, job_id, step_id, attempt_id, project_id, account_alias,
             platform, unit_key, unit_label, scale, cycle_key, entry_type, amount_minor,
             reserved_delta_minor, used_delta_minor, basis, note, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, 'alias-r30', 'colab', 'cu', 'CU', 100, '2026-12', 'reserve', 500, 500, 0, 'not_settled', '预留待结算', ?)`,
        )
        .run("led_r30_01", "idem-led-r30-01", "job_r30_pending_01", "step_r30_pending_01", "att_r30_pending_01", GLOBAL_TOOLBOX_PROJECT_ID, nowIso);

      const guard = inspectResourceAndSettlementGuard(db, { dataDir });
      assert.equal(guard.blocked, true);
      assert.equal(guard.blockingCode, "RESOURCE_OR_SETTLEMENT_IN_USE");
      assert.ok(guard.activeOrPendingRuntimesCount >= 1);
      assert.equal(guard.unsettledReservationsCount, 1);
      assert.equal(guard.pendingOrReconcilingJobsCount, 1);

      // Even panel-confirmed removal MUST be hard-blocked!
      const blockedRes = await removeManagedComponentOnly({
        db,
        dataDir,
        projectId: GLOBAL_TOOLBOX_PROJECT_ID,
        platform: "flow",
        callerRole: "panel",
        userConfirmed: true,
        flowSetup,
      });
      assert.equal(blockedRes.ok, false);
      assert.equal(blockedRes.errorCode, HUB_ERROR_CODES.RESOURCE_OR_SETTLEMENT_IN_USE);
      assert.equal(fs.existsSync(markerPath), true, "阻塞期间绝不可删除受管目录文件");

      // Agent removal without panel confirmation MUST be rejected with CONFIRMATION_REQUIRED
      const agentRes = await removeManagedComponentOnly({
        db,
        dataDir,
        projectId: GLOBAL_TOOLBOX_PROJECT_ID,
        platform: "flow",
        callerRole: "agent",
        userConfirmed: true,
        flowSetup,
      });
      assert.equal(agentRes.ok, false);
      assert.equal(agentRes.errorCode, HUB_ERROR_CODES.CONFIRMATION_REQUIRED);
      assert.equal(fs.existsSync(markerPath), true);

      // Resolve runtime + settle reservation + complete job -> removal now succeeds
      markRemoteResourceReleased(db, {
        projectId: GLOBAL_TOOLBOX_PROJECT_ID,
        resourceId: "rt_r30_pending_01",
        releaseState: "released_verified",
      });
      db.getConnection()
        .prepare(
          `INSERT INTO budget_ledger_entries (
             entry_id, idempotency_key, job_id, step_id, attempt_id, project_id, account_alias,
             platform, unit_key, unit_label, scale, cycle_key, entry_type, amount_minor,
             reserved_delta_minor, used_delta_minor, basis, note, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, 'alias-r30', 'colab', 'cu', 'CU', 100, '2026-12', 'release', 500, -500, 0, 'platform_verified', '已结算释放', ?)`,
        )
        .run("led_r30_02", "idem-led-r30-02", "job_r30_pending_01", "step_r30_pending_01", "att_r30_pending_01", GLOBAL_TOOLBOX_PROJECT_ID, nowIso);
      db.getConnection()
        .prepare("UPDATE jobs SET status = 'completed' WHERE job_id = ?")
        .run("job_r30_pending_01");

      const okRes = await removeManagedComponentOnly({
        db,
        dataDir,
        projectId: GLOBAL_TOOLBOX_PROJECT_ID,
        platform: "flow",
        callerRole: "panel",
        userConfirmed: true,
        flowSetup,
      });
      assert.equal(okRes.ok, true);
      assert.equal(fs.existsSync(markerPath), false);
    } finally {
      db.close();
      safeRmTmp(tmp);
    }
  });

  it("仅移除受管目录：完整保留用户自装 CLI、日常 Chrome、授权历史、用户产物与零触碰主配置", async () => {
    const tmp = createTempDir("managed-only-remove");
    const dataDir = path.join(tmp, "data");
    const userColabDir = path.join(tmp, "user-bin", "colab-cli");
    const userGflowDir = path.join(tmp, "user-bin", "gflow-cli");
    const dailyChromeDir = path.join(tmp, "daily-chrome-profile");
    const workspaceDir = path.join(tmp, "my-workspace");
    const outputsDir = path.join(workspaceDir, "AIHub", "outputs");

    fs.mkdirSync(userColabDir, { recursive: true });
    fs.mkdirSync(userGflowDir, { recursive: true });
    fs.mkdirSync(dailyChromeDir, { recursive: true });
    fs.mkdirSync(outputsDir, { recursive: true });

    const userColabBin = path.join(userColabDir, "colab.exe");
    const userGflowBin = path.join(userGflowDir, "gflow.exe");
    const userChromeCookie = path.join(dailyChromeDir, "Bookmarks");
    const userArtifactFile = path.join(outputsDir, "keep-artifact.txt");

    fs.writeFileSync(userColabBin, "USER_COLAB_BINARY", "utf-8");
    fs.writeFileSync(userGflowBin, "USER_GFLOW_BINARY", "utf-8");
    fs.writeFileSync(userChromeCookie, "USER_DAILY_CHROME", "utf-8");
    fs.writeFileSync(userArtifactFile, "USER_DELIVERED_ARTIFACT", "utf-8");

    // Seed managed AI Studio host dir
    const managedAiStudioDir = path.join(dataDir, "managed-tools", "aistudio");
    fs.mkdirSync(managedAiStudioDir, { recursive: true });
    const managedHostFile = path.join(managedAiStudioDir, "aistudio-nm-host.exe");
    fs.writeFileSync(managedHostFile, "MANAGED_NM_HOST", "utf-8");

    const db = new HubDatabase(dataDir);
    try {
      const nowIso = new Date().toISOString();
      // Seed authorization history & user artifact record
      db.getConnection()
        .prepare(
          `INSERT INTO policy_change_history (
             project_id, policy_version, change_kind, actor, proposal_id, summary, diff_json, created_at
           ) VALUES (?, 1, 'tightened', 'user', NULL, '测试保留授权历史', '[]', ?)`,
        )
        .run(GLOBAL_TOOLBOX_PROJECT_ID, nowIso);
      seedJobGraph(db, {
        jobId: "job_r30_art_01",
        planId: "plan_r30_art_01",
        stepId: "step_r30_art_01",
        attemptId: "att_r30_art_01",
        requestKey: "rk-r30-art-01",
        goal: "已完成产物任务",
        status: "completed",
        platform: "flow",
        nowIso,
      });
      db.getConnection()
        .prepare(
          `INSERT INTO job_artifacts (
             artifact_id, job_id, step_id, project_id, platform, kind, title,
             relative_path, mime_type, size_bytes, sha256, verification_status,
             verification_note, remote_ref, is_simulated, created_at
           ) VALUES (?, ?, ?, ?, 'flow', 'text', '保留测试产物', ?, 'text/plain', 23, ?, 'verified', 'ok', NULL, 1, ?)`,
        )
        .run(
          "art_r30_01",
          "job_r30_art_01",
          "step_r30_art_01",
          GLOBAL_TOOLBOX_PROJECT_ID,
          "AIHub/outputs/keep-artifact.txt",
          crypto.createHash("sha256").update("USER_DELIVERED_ARTIFACT").digest("hex"),
          nowIso,
        );

      // Path containment guard blocks touching ~/.gemini/config & config.json
      const fakeMainConfig = path.join(os.homedir(), ".gemini", "config", "config.json");
      assert.throws(
        () => assertManagedSubdirContained(fakeMainConfig, "colab"),
        (err: unknown) => err instanceof HubError && err.code === HUB_ERROR_CODES.PATH_FORBIDDEN,
      );

      // Managed-only removal for AI Studio
      const res = await removeManagedComponentOnly({
        db,
        dataDir,
        projectId: GLOBAL_TOOLBOX_PROJECT_ID,
        platform: "aistudio",
        callerRole: "panel",
        userConfirmed: true,
        projectWorkspacePaths: [workspaceDir],
        externalToolDirs: [userColabDir, userGflowDir, dailyChromeDir],
      });

      assert.equal(res.ok, true);
      assert.equal(res.userInstallsUntouched, true);
      assert.equal(res.mainConfigUntouched, true);
      assert.equal(fs.existsSync(managedHostFile), false, "受管目录内文件应被清理");

      // 100% preserved
      assert.equal(fs.existsSync(userColabBin), true);
      assert.equal(fs.existsSync(userGflowBin), true);
      assert.equal(fs.existsSync(userChromeCookie), true);
      assert.equal(fs.existsSync(userArtifactFile), true);
      assert.equal(res.preservedAuthHistoryCount, 1);
      assert.equal(res.preservedUserArtifactsCount, 1);
    } finally {
      db.close();
      safeRmTmp(tmp);
    }
  });

  it("迁移失败触发 MIGRATION_LOCKDOWN、严禁旧备份盲覆盖、安全回退并重开自动对账（零重投）", async () => {
    assert.equal(fs.existsSync(distZipPath), true, "必须先运行 npm run build 生成 dist/ai-hub-0.3.0.zip");
    const tmp = createTempDir("migration-rollback");
    const pluginsDir = path.join(tmp, "plugins");
    const dataDir = path.join(tmp, "data");
    const backupRootDir = path.join(tmp, "backups");
    const targetZip = buildTargetZip(distZipPath, path.join(tmp, "ai-hub-0.3.0-sim.zip"), "0.3.0");

    try {
      installPluginIsolated({ zipPath: distZipPath, pluginsDir });

      // Seed a pending reconciling attempt before upgrade
      const dbInit = new HubDatabase(dataDir);
      ensureReconcileSchema(dbInit);
      const nowIso = new Date().toISOString();
      seedJobGraph(dbInit, {
        jobId: "job_r30_mig_01",
        planId: "plan_r30_mig_01",
        stepId: "step_r30_mig_01",
        attemptId: "att_r30_mig_01",
        requestKey: "rk-r30-mig-01",
        goal: "迁移前未决任务",
        status: "reconciling",
        platform: "flow",
        remoteRef: "flow-remote-r30-01",
        nowIso,
      });
      dbInit.close();

      // 1. Prepare upgrade (pauses dispatch + creates verified backup)
      const prep = await prepareUpgrade({
        pluginsDir,
        dataDir,
        backupRootDir,
        compatibleZipPath: distZipPath,
      });
      assert.equal(prep.pendingJobs.length, 1);

      // 2. Simulate 0.3 schema v6 migration failure -> MIGRATION_LOCKDOWN
      const failingMigration: Migration = {
        version: 6,
        name: "r30_simulated_v6_failure",
        sql: "SELECT * FROM __non_existent_table_for_r30_rollback_test__;",
      };
      const upgradeRes = runUpgrade({
        pluginsDir,
        dataDir,
        backupDir: prep.backupDir,
        targetZipPath: targetZip,
        targetVersionLabel: "0.3.0",
        extraMigrations: [failingMigration],
      });
      assert.equal(upgradeRes.ok, false);
      assert.equal(upgradeRes.errorCode, "MIGRATION_LOCKDOWN");
      assert.equal(upgradeRes.newSubmissionsDisabled, true);
      assert.equal(upgradeRes.schemaVersionAfter, 5);

      // 3. Verify lockdown blocks new WorkerEngine.submitPlan()
      const dbLocked = new HubDatabase(dataDir);
      try {
        const lockState = getMigrationLockdownState(dbLocked);
        assert.equal(lockState?.active, true);
        const policy = new PolicyEngine({ db: dbLocked });
        const worker = new WorkerEngine({
          db: dbLocked,
          policyEngine: policy,
        });
        await assert.rejects(
          () =>
            worker.submitPlan({
              projectId: GLOBAL_TOOLBOX_PROJECT_ID,
              planId: "plan_blocked",
              policyVersion: 1,
              requestKey: "rk-blocked-by-lockdown",
            }),
          (err: unknown) => err instanceof HubError && err.code === HUB_ERROR_CODES.MIGRATION_LOCKDOWN,
        );
      } finally {
        dbLocked.close();
      }

      // 4. Reject blind overwrite rollback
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

      // 5. Safe rollback preserving pending attempt & remoteRef
      const rollbackRes = rollbackAfterFailedUpgrade({
        pluginsDir,
        dataDir,
        backupDir: prep.backupDir,
        compatibleZipPath: distZipPath,
      });
      assert.equal(rollbackRes.ok, true);
      assert.equal(rollbackRes.blindOverwriteAvoided, true);
      assert.ok(rollbackRes.preservedAttemptIds.includes("att_r30_mig_01"));
      assert.ok(rollbackRes.preservedRemoteRefs.includes("flow-remote-r30-01"));
      assert.equal(rollbackRes.dispatchRemainsPaused, true);

      // 6. Reopen triggers startup reconciliation flag cleared while dispatch remains paused
      const dbReopen = new HubDatabase(dataDir);
      try {
        assert.equal(getPostRollbackReconcileState(dbReopen)?.pending, true);
        const policy = new PolicyEngine({ db: dbReopen });
        const worker = new WorkerEngine({
          db: dbReopen,
          policyEngine: policy,
        });
        await worker.reconcileOnStartup();
        assert.equal(getPostRollbackReconcileState(dbReopen)?.pending, false);
        assert.equal(getMigrationLockdownState(dbReopen), null);
      } finally {
        dbReopen.close();
      }
    } finally {
      safeRmTmp(tmp);
    }
  });
});
