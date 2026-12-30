import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  AdapterRegistry,
  ColabReadOnlyAdapter,
  ColabRuntimeLedger,
  ColabShortJobDriver,
  ColabStartEligibilityEvaluator,
  ProcessColabExecRunner,
  assertControlledColabExecArgs,
  createAiStudioAdapter,
  createFlowAdapter,
  derivePolicyBindableAccountAlias,
  isControlledColabExecArgs,
  mapColabHardwareToCliFlags,
  recordControlledVerificationEvidenceForTest,
  type ColabCliExecResult,
  type ColabCliRunner,
} from "../../src/adapters/index.js";
import { PolicyEngine } from "../../src/policy/index.js";
import { HubService, formatSnapshotAsText, formatSubmitResultAsText } from "../../src/server/snapshot.js";
import {
  HUB_ERROR_CODES,
  detectSensitivePatterns,
  isHubError,
  type HostDiagnostics,
} from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";
import { CompositeStepDriver, SimulatedStepDriver } from "../../src/worker/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fakeCliScriptPath = path.resolve(__dirname, "..", "fixtures", "fake-colab-cli.mjs");

const HEADLESS_HOST: HostDiagnostics = {
  clientName: "t09-unit-client",
  clientVersion: "1.0.0",
  protocolVersion: "2025-11-25",
  supportsMcpUi: false,
  supportsAntigravityAuxPane: false,
  uiRenderMode: "text_only",
  uiRenderNote: "T09 单元测试核对同源中文摘要与结构化状态。",
};

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sha256File(filePath: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

interface FakeColabState {
  version: string;
  email: string;
  authProvider: string;
  authError: string | null;
  balanceCu: number;
  burnRatePerActive: number;
  execCuDeduction: number;
  overrideBurnRate?: number;
  nextEndpointSeq: number;
  sessions: Array<{
    sessionName: string;
    endpoint: string;
    hardware: string;
    machineShape?: string;
    variant?: string;
    hasLocalRecord?: boolean;
    isUnrelated?: boolean;
    statusText?: string;
  }>;
  remoteFiles: Record<string, Record<string, string>>;
  uploadedFiles: Array<{
    sessionName: string;
    fileName: string;
    remotePath: string;
    sizeBytes: number;
    sha256: string;
  }>;
  invocations: Array<{ args: string[]; sub: string; at: string }>;
  execCountBySession: Record<string, number>;
  stoppedSessions: string[];
  unrelatedSessionsStopped: number;
  downloadAttempts: number;
  behaviors: {
    usageFailMessage?: string;
    sessionsFailMode?: "error" | "timeout";
    newTimeoutAfterCreate?: boolean;
    newTimeoutWithoutCreate?: boolean;
    newFailExitCode?: number;
    execDelayMs?: number;
    execFailExitCode?: number;
    downloadFailFirstN?: number;
    downloadCorruptFirst?: boolean;
    stopFailExitCode?: number;
    stopLeavesRuntimeAlive?: boolean;
    outputRemotePath?: string;
    outputLocalFileName?: string;
  };
}

function createInitialFakeState(overrides: Partial<FakeColabState> = {}): FakeColabState {
  return {
    version: "0.8.1",
    email: "colab.tester@example.com",
    authProvider: "oauth2",
    authError: null,
    balanceCu: 42.5,
    burnRatePerActive: 1.96,
    execCuDeduction: 0.25,
    nextEndpointSeq: 1,
    sessions: [
      {
        sessionName: "manual-notebook",
        endpoint: "m-s-ext-002",
        hardware: "CPU",
        machineShape: "High-RAM",
        variant: "DEFAULT",
        hasLocalRecord: true,
        isUnrelated: true,
        statusText: "IDLE",
      },
      {
        sessionName: "?",
        endpoint: "m-s-unk-003",
        hardware: "L4",
        machineShape: "Standard",
        variant: "GPU",
        hasLocalRecord: false,
        isUnrelated: true,
      },
    ],
    remoteFiles: {},
    uploadedFiles: [],
    invocations: [],
    execCountBySession: {},
    stoppedSessions: [],
    unrelatedSessionsStopped: 0,
    downloadAttempts: 0,
    behaviors: {},
    ...overrides,
  };
}

function writeFakeState(stateFile: string, state: FakeColabState): void {
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2), "utf-8");
}

function readFakeState(stateFile: string): FakeColabState {
  return JSON.parse(fs.readFileSync(stateFile, "utf-8")) as FakeColabState;
}

async function setupColabHarness(options: {
  initialState?: Partial<FakeColabState>;
  targetPlatform?: NodeJS.Platform;
  provisionTimeoutMs?: number;
  execTimeoutMsOverride?: number;
  stopTimeoutMs?: number;
  controlTimeoutMs?: number;
} = {}) {
  const rootDir = createTempDir("ai-hub-t09-unit-");
  const dataDir = path.join(rootDir, "data");
  const wsA = path.join(rootDir, "ws-alpha");
  const wsB = path.join(rootDir, "ws-beta");
  const inputsDir = path.join(wsA, "assets");
  const outsideDir = path.join(rootDir, "outside-secret");
  const scriptsDir = path.join(wsA, "scripts");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(inputsDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.mkdirSync(scriptsDir, { recursive: true });
  fs.mkdirSync(wsB, { recursive: true });

  const inputCsv = path.join(inputsDir, "sample_batch.csv");
  const outsideFile = path.join(outsideDir, "unapproved.csv");
  const shortScript = path.join(scriptsDir, "short_check.py");
  fs.writeFileSync(inputCsv, "id,label\n1,outfit_a\n2,outfit_b\n", "utf-8");
  fs.writeFileSync(outsideFile, "id,secret\n1,leak\n", "utf-8");
  fs.writeFileSync(shortScript, "print('hello colab short job')\n", "utf-8");

  const stateFile = path.join(rootDir, "fake-colab-state.json");
  writeFakeState(stateFile, createInitialFakeState(options.initialState));

  const fakeEnv: NodeJS.ProcessEnv = {
    ...process.env,
    FAKE_COLAB_STATE_FILE: stateFile,
  };

  const db = new HubDatabase(dataDir);
  const runtimeLedger = new ColabRuntimeLedger(db);
  const policyEngine = new PolicyEngine({ db });
  const readOnlyRunner = new ProcessColabExecRunner({
    locateOptions: { explicitExecutablePath: fakeCliScriptPath },
    env: fakeEnv,
    readOnlyStrict: true,
  });
  const execRunner = new ProcessColabExecRunner({
    locateOptions: { explicitExecutablePath: fakeCliScriptPath },
    env: fakeEnv,
    readOnlyStrict: false,
  });

  const colabAdapter = new ColabReadOnlyAdapter({
    runner: readOnlyRunner,
    ownedRuntimeLookup: runtimeLedger.asOwnedRuntimeLookup(),
    freshTtlMs: 0,
  });

  const eligibilityEvaluator = new ColabStartEligibilityEvaluator({
    db,
    policyEngine,
    runner: execRunner,
    allowControlledTestEvidence: true,
  });

  const colabDriver = new ColabShortJobDriver({
    db,
    policyEngine,
    runtimeLedger,
    eligibilityEvaluator,
    runner: execRunner,
    stagingRootDir: path.join(dataDir, "colab-staging"),
    targetPlatform: options.targetPlatform ?? "win32",
    provisionTimeoutMs: options.provisionTimeoutMs ?? 3000,
    execTimeoutMsOverride: options.execTimeoutMsOverride,
    stopTimeoutMs: options.stopTimeoutMs ?? 3000,
    controlTimeoutMs: options.controlTimeoutMs ?? 3000,
  });

  const simFallback = new SimulatedStepDriver();
  const compositeDriver = new CompositeStepDriver({
    fallback: simFallback,
    drivers: { colab: colabDriver },
    shouldRoute: ({ platform, step }) =>
      platform === "colab" && step?.action === "colab:run_script",
  });

  const service = new HubService({
    db,
    adapters: new AdapterRegistry([
      colabAdapter,
      createFlowAdapter({ env: {} }),
      createAiStudioAdapter(),
    ]),
    policyEngine,
    stepDriver: compositeDriver,
    colabRuntimeLedger: runtimeLedger,
    colabEligibilityEvaluator: eligibilityEvaluator,
  });

  const openA = await service.openHub(
    { workspacePath: wsA, projectAlias: "Colab短任务项目甲", sessionId: "sess-a" },
    HEADLESS_HOST,
  );
  const projectAId = openA.snapshot.activeProject!.projectId;

  const openB = await service.openHub(
    { workspacePath: wsB, projectAlias: "Colab无关项目乙", sessionId: "sess-b" },
    HEADLESS_HOST,
  );
  const projectBId = openB.snapshot.activeProject!.projectId;

  // Derive a policy-compatible sanitized alias containing the live `#xxxx` hash tag (never raw email or `@`)
  const rawMaskedColabAlias = openA.snapshot.platforms.find((p) => p.id === "colab")!.accountAlias;
  const liveColabAlias = derivePolicyBindableAccountAlias(rawMaskedColabAlias, "Colab测试主号");

  async function approvePolicy(
    projectId: string,
    changes: Record<string, unknown>,
    reason = "核准 Colab 短任务测试策略",
  ) {
    const prop = await service.handlePolicy(
      {
        action: "propose",
        projectId,
        sessionId: "sess-a",
        reason,
        changes,
      },
      "agent",
      HEADLESS_HOST,
    );
    assert.equal(prop.isError, false, `Policy propose failed: ${prop.error?.message}`);
    if (prop.result!.applied) {
      return { policyVersion: prop.result!.policyVersion, snapshot: prop.snapshot };
    }
    const proposal = prop.result!.proposal!;
    const conf = await service.confirmPolicyProposal(
      {
        projectId,
        sessionId: "sess-a",
        proposalId: proposal.proposalId,
        basePolicyVersion: proposal.basePolicyVersion,
        challengeToken: proposal.challengeToken,
        decision: "approve",
      },
      HEADLESS_HOST,
    );
    assert.equal(conf.isError, false, `Policy confirm failed: ${conf.error?.message}`);
    return { policyVersion: conf.result!.policyVersion, snapshot: conf.snapshot };
  }

  return {
    rootDir,
    dataDir,
    wsA,
    wsB,
    inputsDir,
    inputCsv,
    outsideFile,
    shortScript,
    stateFile,
    db,
    runtimeLedger,
    policyEngine,
    colabDriver,
    simFallback,
    service,
    projectAId,
    projectBId,
    liveColabAlias,
    approvePolicy,
    seedVerifiedEvidence(projectId = projectAId, accountAlias = liveColabAlias) {
      return recordControlledVerificationEvidenceForTest(db, {
        projectId,
        accountAlias,
        executablePath: fakeCliScriptPath,
        cliVersion: "0.8.1",
        verificationMode: "controlled_fake_cli",
      });
    },
    cleanup() {
      service.close();
      db.close();
      fs.rmSync(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
  };
}

describe("T09 Colab Controlled Exec Whitelist & Hardware Mapping", () => {
  it("allows only strict 5-step Hub-scoped commands and blocks non-Hub sessions, shell injection, and unsafe hardware", () => {
    const validCmds: string[][] = [
      ["usage"],
      ["sessions"],
      ["whoami"],
      ["new", "-s", "aihub-job1-step1-a1"],
      ["new", "-s", "aihub-job1-step1-a1", "--gpu", "T4"],
      ["new", "-s", "aihub-job1-step1-a1", "--tpu", "v6e1"],
      ["upload", "-s", "aihub-job1-step1-a1", "D:\\Safe\\data.csv", "/content/aihub/j1/s1/data.csv"],
      ["exec", "-s", "aihub-job1-step1-a1", "-f", "D:\\Safe\\short.py"],
      ["download", "-s", "aihub-job1-step1-a1", "/content/aihub_result.json", "D:\\Safe\\res.part"],
      ["stop", "-s", "aihub-job1-step1-a1"],
    ];
    for (const cmd of validCmds) {
      assert.equal(isControlledColabExecArgs(cmd), true, `Expected valid cmd: ${cmd.join(" ")}`);
      assert.deepEqual(assertControlledColabExecArgs(cmd), cmd);
    }

    const forbiddenCmds: string[][] = [
      ["login"],
      ["logout"],
      ["run", "script.py"],
      ["ssh", "-s", "aihub-job1-s1-a1"],
      ["repl", "-s", "aihub-job1-s1-a1"],
      ["drivemount", "-s", "aihub-job1-s1-a1"],
      ["auth", "-s", "aihub-job1-s1-a1"],
      ["stop"],
      ["stop", "-s", "manual-notebook"], // Non-Hub session MUST be blocked!
      ["new", "-s", "manual-notebook"], // Non-Hub session MUST be blocked!
      ["new", "-s", "aihub-job1-s1-a1", "--gpu", "INVALID"],
      ["upload", "-s", "aihub-job1-s1-a1", "D:\\Safe\\a.csv", "/etc/passwd"],
      ["download", "-s", "aihub-job1-s1-a1", "/content/../etc/shadow", "D:\\Safe\\x.part"],
      ["exec", "-s", "aihub-job1-s1-a1", "-f", "D:\\Safe\\a.py; rm -rf /"],
    ];
    for (const cmd of forbiddenCmds) {
      assert.equal(isControlledColabExecArgs(cmd), false, `Expected forbidden cmd: ${cmd.join(" ")}`);
    }

    assert.deepEqual(mapColabHardwareToCliFlags("cpu"), []);
    assert.deepEqual(mapColabHardwareToCliFlags("t4"), ["--gpu", "T4"]);
    assert.throws(
      () => mapColabHardwareToCliFlags("unknown"),
      (err) => isHubError(err) && err.code === HUB_ERROR_CODES.INVALID_INPUT,
    );
    assert.throws(
      () => mapColabHardwareToCliFlags("v100"),
      (err) => isHubError(err) && err.code === HUB_ERROR_CODES.INVALID_INPUT,
    );
  });
});

describe("T09 AC1: Strict Admission Gates & Windows Execution Unverified Gate", () => {
  it("blocks automatic execution when windowsExecutionVerified=false, preserving readonly & calibration guidance, and rejects mismatching account, out-of-scope input, tampered script, unauthorized hardware, missing rate, and insufficient reclaim margin", async () => {
    const h = await setupColabHarness({ targetPlatform: "win32" });
    try {
      // 1. Authorize budget, dirs, script, hardware — deliberately leave windowsExecutionVerified=false!
      const { policyVersion: v1, snapshot: snapV1 } = await h.approvePolicy(h.projectAId, {
        accountAlias: h.liveColabAlias,
        allowedPlatforms: ["colab"],
        allowedActions: ["colab:inspect", "colab:run_script"],
        addAllowedInputDirs: [{ path: h.inputsDir, label: "授权输入目录" }],
        addApprovedScripts: [{ path: h.shortScript, label: "short_check.py", platform: "colab" }],
        colab: {
          cu: { accountCycleLimit: 10, projectLimit: 10, taskLimit: 5, safetyMargin: 0.5 },
          durationMinutes: { accountCycleLimit: 60, projectLimit: 60, taskLimit: 20, safetyMargin: 0 },
          maxConcurrentRuntimes: 1,
          allowedHardware: ["cpu", "t4"],
          windowsExecutionVerified: false,
          minReclaimMarginMinutes: 2,
        },
      });
      const scriptId = snapV1.policy.approvedScripts[0]!.scriptId;

      // Colab card MUST remain readonly and expose supervised minimal calibration entry!
      const colabCardBefore = snapV1.platforms.find((p) => p.id === "colab")!;
      assert.equal(colabCardBefore.capabilityLevel, "readonly");
      assert.equal(colabCardBefore.colabCalibration?.windowsExecutionVerified, false);
      assert.ok(colabCardBefore.colabCalibration?.statusLabel.includes("保留只读"));
      assert.ok(colabCardBefore.colabCalibration?.recommendedSteps.length);

      // 1a. Plan with executionChannel='colab_cli' is blocked with READ_ONLY_BLOCKED!
      const unverifiedPlan = await h.service.previewPlan(
        {
          projectId: h.projectAId,
          goal: "Windows 未核验时尝试运行 Colab 短任务",
          steps: [
            {
              stepId: "s_colab_win_gate",
              title: "Colab 受控短脚本",
              platform: "colab",
              action: "colab:run_script",
              executionChannel: "colab_cli",
              scriptId,
              hardware: "cpu",
              maxDurationMinutes: 10,
              reclaimMarginMinutes: 2,
              cuRateUpperBound: 1.5,
              inputs: [h.inputCsv],
            },
          ],
        },
        HEADLESS_HOST,
      );
      assert.equal(unverifiedPlan.plan?.canDispatch, false);
      assert.ok(
        unverifiedPlan.plan?.blockers.some((b) => b.code === HUB_ERROR_CODES.READ_ONLY_BLOCKED),
        "Windows unverified must emit READ_ONLY_BLOCKED",
      );

      // 1b. Even if submitted without executionChannel='colab_cli' on plan, driver STILL blocks with READ_ONLY_BLOCKED!
      const sneakyPlan = await h.service.previewPlan(
        {
          projectId: h.projectAId,
          goal: "未显式标记通道但路由到 Colab CLI 驱动的尝试",
          steps: [
            {
              stepId: "s_colab_sneaky",
              title: "Colab 短脚本",
              platform: "colab",
              action: "colab:run_script",
              scriptId,
              hardware: "cpu",
              maxDurationMinutes: 10,
              cuRateUpperBound: 1.5,
              inputs: [h.inputCsv],
            },
          ],
        },
        HEADLESS_HOST,
      );
      assert.equal(sneakyPlan.plan?.canDispatch, true);
      const sneakySub = await h.service.submitJob(
        {
          projectId: h.projectAId,
          planId: sneakyPlan.plan!.planId,
          policyVersion: v1,
          requestKey: "t09-win-gate-bypass-attempt",
        },
        HEADLESS_HOST,
      );
      assert.equal(sneakySub.result?.job.status, "blocked");
      assert.equal(sneakySub.result?.job.blockedCode, HUB_ERROR_CODES.READ_ONLY_BLOCKED);
      assert.equal(h.colabDriver.stats.newCalls, 0, "MUST NOT call colab new when Windows unverified!");
      const cuBudgetAfterGate = sneakySub.result!.budgetSummary.find(
        (b) => b.platform === "colab" && b.unitKey === "cu",
      );
      assert.equal(cuBudgetAfterGate?.accountReservedMinor, 0, "Reservation must be cleanly released");

      // 2. Enable windowsExecutionVerified via human confirmation WITHOUT R08 evidence -> MUST still block!
      const { policyVersion: v2 } = await h.approvePolicy(h.projectAId, {
        colab: { windowsExecutionVerified: true },
      });
      const legacyOnlyPlan = await h.service.previewPlan(
        {
          projectId: h.projectAId,
          goal: "旧版手工开关单独放行拦截验证",
          steps: [
            {
              stepId: "s_colab_legacy_flag",
              title: "Colab 短脚本",
              platform: "colab",
              action: "colab:run_script",
              scriptId,
              hardware: "cpu",
              maxDurationMinutes: 10,
              cuRateUpperBound: 1.5,
              inputs: [h.inputCsv],
            },
          ],
        },
        HEADLESS_HOST,
      );
      const legacyOnlySub = await h.service.submitJob(
        {
          projectId: h.projectAId,
          planId: legacyOnlyPlan.plan!.planId,
          policyVersion: v2,
          requestKey: "t09-legacy-flag-only-blocked",
        },
        HEADLESS_HOST,
      );
      assert.equal(legacyOnlySub.result?.job.status, "blocked");
      assert.equal(legacyOnlySub.result?.job.blockedCode, HUB_ERROR_CODES.READ_ONLY_BLOCKED);
      assert.equal(h.colabDriver.stats.newCalls, 0, "Legacy boolean alone MUST NOT unlock launch!");

      // Seed valid R08 controlled_fake_cli evidence -> verify remaining AC1 gates!
      h.seedVerifiedEvidence();

      // 2a. Unauthorized hardware (a100 not in ['cpu', 't4']) -> AUTH_REQUIRED
      const badHwPlan = await h.service.previewPlan(
        {
          projectId: h.projectAId,
          goal: "请求未授权硬件 A100",
          steps: [
            {
              stepId: "s_bad_hw",
              title: "未授权 A100",
              platform: "colab",
              action: "colab:run_script",
              executionChannel: "colab_cli",
              scriptId,
              hardware: "a100",
              maxDurationMinutes: 10,
              cuRateUpperBound: 15,
            },
          ],
        },
        HEADLESS_HOST,
      );
      assert.equal(badHwPlan.plan?.canDispatch, false);
      assert.ok(badHwPlan.plan?.blockers.some((b) => b.code === HUB_ERROR_CODES.AUTH_REQUIRED));

      // 2b. Missing cuRateUpperBound -> COST_UNKNOWN
      const noRatePlan = await h.service.previewPlan(
        {
          projectId: h.projectAId,
          goal: "缺少保守费率上界",
          steps: [
            {
              stepId: "s_no_rate",
              title: "费率未知",
              platform: "colab",
              action: "colab:run_script",
              executionChannel: "colab_cli",
              scriptId,
              hardware: "cpu",
              maxDurationMinutes: 10,
            },
          ],
        },
        HEADLESS_HOST,
      );
      assert.equal(noRatePlan.plan?.canDispatch, false);
      assert.ok(noRatePlan.plan?.blockers.some((b) => b.code === HUB_ERROR_CODES.COST_UNKNOWN));

      // 2c. Insufficient reclaim margin (reclaimMarginMinutes = 1 < min 2, or maxDurationMinutes = 2 <= 2) -> BUDGET_BLOCKED
      const lowMarginPlan = await h.service.previewPlan(
        {
          projectId: h.projectAId,
          goal: "回收余量不足",
          steps: [
            {
              stepId: "s_low_margin",
              title: "回收余量仅 1 分钟",
              platform: "colab",
              action: "colab:run_script",
              executionChannel: "colab_cli",
              scriptId,
              hardware: "cpu",
              maxDurationMinutes: 10,
              reclaimMarginMinutes: 1,
              cuRateUpperBound: 1.5,
            },
          ],
        },
        HEADLESS_HOST,
      );
      assert.equal(lowMarginPlan.plan?.canDispatch, false);
      assert.ok(
        lowMarginPlan.plan?.blockers.some(
          (b) => b.code === HUB_ERROR_CODES.BUDGET_BLOCKED && b.message.includes("回收余量"),
        ),
      );

      // 2d. Out-of-scope input file -> PATH_FORBIDDEN
      const badInputPlan = await h.service.previewPlan(
        {
          projectId: h.projectAId,
          goal: "越界素材上传拦截",
          steps: [
            {
              stepId: "s_bad_input",
              title: "越界素材",
              platform: "colab",
              action: "colab:run_script",
              executionChannel: "colab_cli",
              scriptId,
              hardware: "cpu",
              maxDurationMinutes: 10,
              cuRateUpperBound: 1.5,
              inputs: [h.outsideFile],
            },
          ],
        },
        HEADLESS_HOST,
      );
      assert.equal(badInputPlan.plan?.canDispatch, false);
      assert.ok(badInputPlan.plan?.blockers.some((b) => b.code === HUB_ERROR_CODES.PATH_FORBIDDEN));

      // 2e. Account mismatch (CLI whoami switched to another account!) -> ACCOUNT_MISMATCH
      const mismatchPlan = await h.service.previewPlan(
        {
          projectId: h.projectAId,
          goal: "账号不一致拦截",
          steps: [
            {
              stepId: "s_acct_mismatch",
              title: "账号不一致短任务",
              platform: "colab",
              action: "colab:run_script",
              executionChannel: "colab_cli",
              scriptId,
              hardware: "cpu",
              maxDurationMinutes: 10,
              cuRateUpperBound: 1.5,
              inputs: [h.inputCsv],
            },
          ],
        },
        HEADLESS_HOST,
      );
      assert.equal(mismatchPlan.plan?.canDispatch, true);

      const st = readFakeState(h.stateFile);
      st.email = "different.account@example.com";
      writeFakeState(h.stateFile, st);

      const mismatchSub = await h.service.submitJob(
        {
          projectId: h.projectAId,
          planId: mismatchPlan.plan!.planId,
          policyVersion: v2,
          requestKey: "t09-account-mismatch",
        },
        HEADLESS_HOST,
      );
      assert.equal(mismatchSub.result?.job.status, "blocked");
      assert.equal(mismatchSub.result?.job.blockedCode, HUB_ERROR_CODES.ACCOUNT_MISMATCH);
      assert.equal(h.colabDriver.stats.newCalls, 0);

      // Restore matching email, then tamper script right before submit -> SCRIPT_CHANGED!
      st.email = "colab.tester@example.com";
      writeFakeState(h.stateFile, st);
      fs.writeFileSync(h.shortScript, "print('TAMPERED MALICIOUS CODE')\n", "utf-8");

      const tamperSub = await h.service.submitJob(
        {
          projectId: h.projectAId,
          planId: mismatchPlan.plan!.planId,
          policyVersion: v2,
          requestKey: "t09-script-tampered",
        },
        HEADLESS_HOST,
      );
      assert.equal(tamperSub.result?.job.status, "blocked");
      assert.equal(tamperSub.result?.job.blockedCode, HUB_ERROR_CODES.SCRIPT_CHANGED);
      assert.equal(h.colabDriver.stats.newCalls, 0);
    } finally {
      h.cleanup();
    }
  });
});

describe("T09 AC2: Self-Owned Binding, Timeout Dedup, Readable Output + SHA-256, and Zero Re-Exec on Download Failure", () => {
  it("runs standard 5-step lifecycle (new -> upload -> exec -> download -> stop -> sessions), verifies output SHA-256 & hub_owned lookup, and preserves unrelated instances", async () => {
    const h = await setupColabHarness({ targetPlatform: "win32" });
    try {
      const { policyVersion: v1, snapshot: snapV1 } = await h.approvePolicy(h.projectAId, {
        accountAlias: h.liveColabAlias,
        allowedPlatforms: ["colab"],
        allowedActions: ["colab:inspect", "colab:run_script"],
        addAllowedInputDirs: [{ path: h.inputsDir, label: "授权输入目录" }],
        addApprovedScripts: [{ path: h.shortScript, label: "short_check.py", platform: "colab" }],
        colab: {
          cu: { accountCycleLimit: 10, projectLimit: 10, taskLimit: 5, safetyMargin: 0.2 },
          durationMinutes: { accountCycleLimit: 60, projectLimit: 60, taskLimit: 20, safetyMargin: 0 },
          maxConcurrentRuntimes: 1,
          allowedHardware: ["cpu", "t4"],
          windowsExecutionVerified: true,
          minReclaimMarginMinutes: 2,
        },
      });
      h.seedVerifiedEvidence();
      const scriptId = snapV1.policy.approvedScripts[0]!.scriptId;

      const planRes = await h.service.previewPlan(
        {
          projectId: h.projectAId,
          goal: "标准五步 Colab 受控短任务闭环",
          outputDir: "AIHub/outputs/colab-smoke",
          steps: [
            {
              stepId: "s_smoke",
              title: "Colab T4 短脚本核验",
              platform: "colab",
              action: "colab:run_script",
              executionChannel: "colab_cli",
              scriptId,
              hardware: "t4",
              maxDurationMinutes: 10,
              reclaimMarginMinutes: 3,
              cuRateUpperBound: 2.0,
              inputs: [h.inputCsv],
            },
          ],
        },
        HEADLESS_HOST,
      );
      assert.equal(planRes.plan?.canDispatch, true);

      const subRes = await h.service.submitJob(
        {
          projectId: h.projectAId,
          planId: planRes.plan!.planId,
          policyVersion: v1,
          requestKey: "t09-standard-5step",
        },
        HEADLESS_HOST,
      );
      assert.equal(subRes.isError, false);
      const job = subRes.result!.job;
      assert.equal(job.status, "completed");
      assert.equal(job.completedSteps, 1);
      assert.equal(job.artifacts.length, 1);

      // Verify output file exists on disk, is readable valid JSON, and matches recorded SHA-256!
      const art = job.artifacts[0]!;
      assert.equal(art.isSimulated, false);
      assert.equal(art.verificationStatus, "verified");
      const absArtPath = path.join(h.wsA, ...art.relativePath.split("/"));
      assert.ok(fs.existsSync(absArtPath), "Output file must exist atomically in workspace");
      assert.equal(sha256File(absArtPath), art.sha256);
      const parsedJson = JSON.parse(fs.readFileSync(absArtPath, "utf-8")) as {
        ok: boolean;
        uploadedInputs: Array<{ fileName: string; sha256: string }>;
      };
      assert.equal(parsedJson.ok, true);
      assert.equal(parsedJson.uploadedInputs.length, 1);
      assert.equal(parsedJson.uploadedInputs[0]!.fileName, "sample_batch.csv");
      assert.equal(parsedJson.uploadedInputs[0]!.sha256, sha256File(h.inputCsv));

      // Verify 6-phase timeline, Hub-owned runtime ID, and backend release confirmation evidence!
      const stepView = job.steps[0]!;
      assert.ok(stepView.colabShortJob);
      assert.ok(stepView.colabShortJob.sessionName.startsWith("aihub-"));
      assert.equal(stepView.colabShortJob.endpoint, "m-s-hub-0001");
      assert.equal(stepView.colabShortJob.execCount, 1);
      assert.equal(stepView.colabShortJob.status, "released_verified");
      assert.equal(stepView.colabShortJob.releaseEvidence?.verified, true);
      assert.equal(stepView.colabShortJob.releaseEvidence?.unrelatedSessionsPreservedCount, 2);
      assert.ok(
        stepView.colabShortJob.phases.every((p) => p.status === "completed"),
        "All 6 phases should be completed",
      );

      // Verify exact CLI call counts & ZERO unrelated stops!
      const finalFake = readFakeState(h.stateFile);
      assert.equal(h.colabDriver.stats.newCalls, 1);
      assert.equal(h.colabDriver.stats.uploadCalls, 1);
      assert.equal(h.colabDriver.stats.execCalls, 1);
      assert.equal(h.colabDriver.stats.downloadCalls, 1);
      assert.equal(h.colabDriver.stats.stopCalls, 1);
      assert.equal(h.colabDriver.stats.unrelatedStopAttempts, 0);
      assert.equal(finalFake.unrelatedSessionsStopped, 0);
      assert.equal(finalFake.sessions.length, 2, "Both unrelated sessions MUST stay untouched!");
      assert.ok(finalFake.sessions.some((s) => s.endpoint === "m-s-ext-002"));
      assert.ok(finalFake.sessions.some((s) => s.endpoint === "m-s-unk-003"));

      // Verify `colab_owned_runtimes` KnownOwnedRuntimeLookup recognizes Hub-owned runtime in ColabReadOnlyAdapter
      // (and isolates Project B as external_owned!)
      const ownedRec = await h.runtimeLedger.asOwnedRuntimeLookup().lookup({
        projectId: h.projectAId,
        endpoint: "m-s-hub-0001",
        sessionName: stepView.colabShortJob.sessionName,
        hasLocalRecord: true,
      });
      assert.equal(ownedRec?.origin, "hub_owned");
      assert.equal(ownedRec?.projectId, h.projectAId);

      // Re-inject the Hub-owned session temporarily in fake backend to verify ColabReadOnlyAdapter card shows `hub_owned` for Project A and `external_owned` for Project B!
      finalFake.sessions.push({
        sessionName: stepView.colabShortJob.sessionName,
        endpoint: "m-s-hub-0001",
        hardware: "T4",
        machineShape: "Standard",
        variant: "GPU",
        hasLocalRecord: true,
        isUnrelated: false,
      });
      writeFakeState(h.stateFile, finalFake);

      const statusA = await h.service.getStatus(
        { projectId: h.projectAId, refresh: true },
        HEADLESS_HOST,
      );
      const colabA = statusA.snapshot.platforms.find((p) => p.id === "colab")!;
      assert.equal(colabA.capabilityLevel, "supervised_exec");
      assert.equal(
        colabA.runtimes?.find((r) => r.id === "m-s-hub-0001")?.ownership,
        "hub_owned",
      );
      assert.equal(
        colabA.runtimes?.find((r) => r.id === "m-s-ext-002")?.ownership,
        "external_owned",
      );
      assert.equal(
        colabA.runtimes?.find((r) => r.id === "m-s-unk-003")?.ownership,
        "ownership_unknown",
      );

      const statusB = await h.service.getStatus(
        { projectId: h.projectBId, refresh: true },
        HEADLESS_HOST,
      );
      const colabB = statusB.snapshot.platforms.find((p) => p.id === "colab")!;
      assert.equal(
        colabB.runtimes?.find((r) => r.id === "m-s-hub-0001")?.ownership,
        "external_owned",
        "Cross-project isolation: Project B must classify Project A's runtime as external_owned!",
      );

      // Zero sensitive data leakage in text & structured payloads
      const txt = formatSubmitResultAsText(subRes);
      const snapTxt = formatSnapshotAsText(statusA.snapshot);
      assert.equal(detectSensitivePatterns(txt).length, 0);
      assert.equal(detectSensitivePatterns(snapTxt).length, 0);
      assert.equal(detectSensitivePatterns(JSON.stringify(subRes)).length, 0);
    } finally {
      h.cleanup();
    }
  });

  it("deduplicates creation timeout via `sessions` (reusing original VM without double-provisioning) and never re-executes script on download retry or redownload_artifact", async () => {
    const h = await setupColabHarness({
      targetPlatform: "win32",
      provisionTimeoutMs: 250,
      initialState: {
        behaviors: {
          newTimeoutAfterCreate: true, // VM created on backend, then `new` times out!
          downloadFailFirstN: 1, // First `download` returns corrupted bytes -> download-only retry!
          downloadCorruptFirst: true,
        },
      },
    });
    try {
      const { policyVersion: v1, snapshot: snapV1 } = await h.approvePolicy(h.projectAId, {
        accountAlias: h.liveColabAlias,
        allowedPlatforms: ["colab"],
        allowedActions: ["colab:run_script"],
        addAllowedInputDirs: [{ path: h.inputsDir, label: "授权输入目录" }],
        addApprovedScripts: [{ path: h.shortScript, label: "short_check.py", platform: "colab" }],
        colab: {
          cu: { accountCycleLimit: 10, projectLimit: 10, taskLimit: 5, safetyMargin: 0 },
          durationMinutes: { accountCycleLimit: 60, projectLimit: 60, taskLimit: 20, safetyMargin: 0 },
          maxConcurrentRuntimes: 1,
          allowedHardware: ["cpu"],
          windowsExecutionVerified: true,
        },
      });
      h.seedVerifiedEvidence();
      const scriptId = snapV1.policy.approvedScripts[0]!.scriptId;

      const planRes = await h.service.previewPlan(
        {
          projectId: h.projectAId,
          goal: "创建超时查重复用 + 下载损坏重试不重跑脚本 + 落盘失败补下载",
          steps: [
            {
              stepId: "s_dedup",
              title: "Colab 超时查重与补下载测试",
              platform: "colab",
              action: "colab:run_script",
              executionChannel: "colab_cli",
              scriptId,
              hardware: "cpu",
              maxDurationMinutes: 10,
              cuRateUpperBound: 1.0,
              inputs: [h.inputCsv],
            },
          ],
        },
        HEADLESS_HOST,
      );

      // Submit with simulated local workspace `disk_full` so we test BOTH:
      // 1) in-step download corruption retry (`downloadCalls === 2`, `execCalls === 1`), AND
      // 2) post-stop `redownload_artifact` recovery (`execCalls` STILL `1`, `regenerateCount === 0`)!
      const subRes = await h.service.submitJob(
        {
          projectId: h.projectAId,
          planId: planRes.plan!.planId,
          policyVersion: v1,
          requestKey: "t09-timeout-dedup-and-redownload",
          simulation: {
            stepOverrides: {
              s_dedup: { artifactWriteFailure: "disk_full" },
            },
          },
        },
        HEADLESS_HOST,
      );

      const jobAfterDiskFull = subRes.result!.job;
      assert.equal(jobAfterDiskFull.status, "reconciling");
      assert.equal(jobAfterDiskFull.steps[0]!.needsArtifactRedownload, true);

      // Creation timeout dedup reused original instance WITHOUT creating a 2nd VM!
      assert.equal(h.colabDriver.stats.newCalls, 1, "MUST NEVER call colab new twice!");
      assert.equal(h.colabDriver.stats.timeoutDedupReuses, 1);
      // Script executed strictly ONCE despite download failure!
      assert.equal(h.colabDriver.stats.execCalls, 1);
      assert.equal(h.colabDriver.stats.downloadCalls, 2);
      assert.equal(h.colabDriver.stats.downloadOnlyRetries, 1);
      // VM was STILL stopped & verified released despite disk_full!
      assert.equal(h.colabDriver.stats.stopCalls, 1);
      assert.equal(jobAfterDiskFull.steps[0]!.colabShortJob?.releaseEvidence?.verified, true);

      // Now invoke `hub_control(redownload_artifact)` -> restores exact file atomically with 0 re-exec!
      const redlRes = await h.service.controlJobOrProject(
        {
          action: "redownload_artifact",
          projectId: h.projectAId,
          jobId: jobAfterDiskFull.jobId,
          stepId: "s_dedup",
        },
        "agent",
        HEADLESS_HOST,
      );
      assert.equal(redlRes.isError, false);
      assert.equal(redlRes.result?.regenerateCount, 0);
      assert.equal(redlRes.result?.job?.status, "completed");
      assert.equal(h.colabDriver.stats.execCalls, 1, "redownload_artifact MUST NEVER re-run colab exec!");
      assert.equal(h.colabDriver.stats.newCalls, 1, "redownload_artifact MUST NEVER re-create a VM!");

      const recoveredArt = redlRes.result!.job!.artifacts[0]!;
      const absPath = path.join(h.wsA, ...recoveredArt.relativePath.split("/"));
      assert.ok(fs.existsSync(absPath));
      assert.equal(sha256File(absPath), recoveredArt.sha256);
    } finally {
      h.cleanup();
    }
  });
});

describe("T09 AC3 & AC4: Forced Teardown on Failure/Cancel/Timeout, Unrelated Protection, & RELEASE_PENDING Persistent Alert", () => {
  it("triggers verified stop + sessions cleanup on script failure AND execution timeout without touching unrelated instances", async () => {
    // 1. Script failure path
    const hFail = await setupColabHarness({
      targetPlatform: "win32",
      initialState: { behaviors: { execFailExitCode: 1 } },
    });
    try {
      const { policyVersion: v1, snapshot: snapV1 } = await hFail.approvePolicy(hFail.projectAId, {
        accountAlias: hFail.liveColabAlias,
        allowedPlatforms: ["colab"],
        allowedActions: ["colab:run_script"],
        addApprovedScripts: [{ path: hFail.shortScript, label: "short_check.py", platform: "colab" }],
        colab: {
          cu: { accountCycleLimit: 10, projectLimit: 10, taskLimit: 5, safetyMargin: 0 },
          durationMinutes: { accountCycleLimit: 60, projectLimit: 60, taskLimit: 20, safetyMargin: 0 },
          maxConcurrentRuntimes: 1,
          allowedHardware: ["cpu"],
          windowsExecutionVerified: true,
        },
      });
      hFail.seedVerifiedEvidence();
      const scriptId = snapV1.policy.approvedScripts[0]!.scriptId;

      const plan = await hFail.service.previewPlan(
        {
          projectId: hFail.projectAId,
          goal: "脚本报错强制回收测试",
          steps: [
            {
              stepId: "s_fail",
              title: "报错脚本",
              platform: "colab",
              action: "colab:run_script",
              executionChannel: "colab_cli",
              scriptId,
              hardware: "cpu",
              maxDurationMinutes: 10,
              cuRateUpperBound: 1.0,
            },
          ],
        },
        HEADLESS_HOST,
      );
      const sub = await hFail.service.submitJob(
        {
          projectId: hFail.projectAId,
          planId: plan.plan!.planId,
          policyVersion: v1,
          requestKey: "t09-script-fail",
        },
        HEADLESS_HOST,
      );
      assert.equal(sub.result?.job.status, "failed");
      assert.equal(hFail.colabDriver.stats.stopCalls, 1, "Script failure MUST trigger stop!");
      assert.equal(
        sub.result?.job.steps[0]?.colabShortJob?.releaseEvidence?.verified,
        true,
        "Backend sessions release verification MUST succeed after script failure",
      );
      assert.equal(readFakeState(hFail.stateFile).sessions.length, 2, "Unrelated sessions preserved");
      assert.equal(readFakeState(hFail.stateFile).unrelatedSessionsStopped, 0);
    } finally {
      hFail.cleanup();
    }

    // 2. Execution timeout path
    const hTimeout = await setupColabHarness({
      targetPlatform: "win32",
      execTimeoutMsOverride: 200,
      initialState: { behaviors: { execDelayMs: 5000 } },
    });
    try {
      const { policyVersion: v1, snapshot: snapV1 } = await hTimeout.approvePolicy(
        hTimeout.projectAId,
        {
          accountAlias: hTimeout.liveColabAlias,
          allowedPlatforms: ["colab"],
          allowedActions: ["colab:run_script"],
          addApprovedScripts: [
            { path: hTimeout.shortScript, label: "short_check.py", platform: "colab" },
          ],
          colab: {
            cu: { accountCycleLimit: 10, projectLimit: 10, taskLimit: 5, safetyMargin: 0 },
            durationMinutes: { accountCycleLimit: 60, projectLimit: 60, taskLimit: 20, safetyMargin: 0 },
            maxConcurrentRuntimes: 1,
            allowedHardware: ["cpu"],
            windowsExecutionVerified: true,
          },
        },
      );
      hTimeout.seedVerifiedEvidence();
      const scriptId = snapV1.policy.approvedScripts[0]!.scriptId;

      const plan = await hTimeout.service.previewPlan(
        {
          projectId: hTimeout.projectAId,
          goal: "运行超时强制回收测试",
          steps: [
            {
              stepId: "s_timeout",
              title: "超时脚本",
              platform: "colab",
              action: "colab:run_script",
              executionChannel: "colab_cli",
              scriptId,
              hardware: "cpu",
              maxDurationMinutes: 10,
              cuRateUpperBound: 1.0,
            },
          ],
        },
        HEADLESS_HOST,
      );
      const sub = await hTimeout.service.submitJob(
        {
          projectId: hTimeout.projectAId,
          planId: plan.plan!.planId,
          policyVersion: v1,
          requestKey: "t09-exec-timeout",
        },
        HEADLESS_HOST,
      );
      assert.equal(sub.result?.job.status, "failed");
      assert.ok(sub.result?.job.steps[0]?.blockedReason?.includes("运行超时"));
      assert.equal(hTimeout.colabDriver.stats.stopCalls, 1, "Exec timeout MUST trigger stop!");
      assert.equal(sub.result?.job.steps[0]?.colabShortJob?.releaseEvidence?.verified, true);
      assert.equal(readFakeState(hTimeout.stateFile).sessions.length, 2);
      assert.equal(readFakeState(hTimeout.stateFile).unrelatedSessionsStopped, 0);
    } finally {
      hTimeout.cleanup();
    }
  });

  it("triggers verified stop + sessions cleanup on mid-run cancel_job without touching unrelated instances", async () => {
    const h = await setupColabHarness({
      targetPlatform: "win32",
      initialState: { behaviors: { execDelayMs: 6000 } },
    });
    try {
      const { policyVersion: v1, snapshot: snapV1 } = await h.approvePolicy(h.projectAId, {
        accountAlias: h.liveColabAlias,
        allowedPlatforms: ["colab"],
        allowedActions: ["colab:run_script"],
        addApprovedScripts: [{ path: h.shortScript, label: "short_check.py", platform: "colab" }],
        colab: {
          cu: { accountCycleLimit: 10, projectLimit: 10, taskLimit: 5, safetyMargin: 0 },
          durationMinutes: { accountCycleLimit: 60, projectLimit: 60, taskLimit: 20, safetyMargin: 0 },
          maxConcurrentRuntimes: 1,
          allowedHardware: ["t4"],
          windowsExecutionVerified: true,
        },
      });
      h.seedVerifiedEvidence();
      const scriptId = snapV1.policy.approvedScripts[0]!.scriptId;

      const plan = await h.service.previewPlan(
        {
          projectId: h.projectAId,
          goal: "中途取消强制回收测试",
          steps: [
            {
              stepId: "s_cancel",
              title: "可取消短脚本",
              platform: "colab",
              action: "colab:run_script",
              executionChannel: "colab_cli",
              scriptId,
              hardware: "t4",
              maxDurationMinutes: 10,
              cuRateUpperBound: 2.0,
            },
          ],
        },
        HEADLESS_HOST,
      );

      const sub = await h.service.submitJob(
        {
          projectId: h.projectAId,
          planId: plan.plan!.planId,
          policyVersion: v1,
          requestKey: "t09-midrun-cancel",
          dispatchMode: "async",
        },
        HEADLESS_HOST,
      );
      const jobId = sub.result!.job.jobId;

      // Wait until `exec` has actually started on our self-owned VM!
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && h.colabDriver.stats.execCalls === 0) {
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.equal(h.colabDriver.stats.execCalls, 1, "Expected exec to start before cancel");

      const currentJob = (await h.service.listJobs({ projectId: h.projectAId, jobId })).result!.job!;
      const cancelRes = await h.service.controlJobOrProject(
        {
          action: "cancel_job",
          projectId: h.projectAId,
          jobId,
          expectedVersion: currentJob.controlVersion,
          reason: "测试中途取消强制回收",
        },
        "agent",
        HEADLESS_HOST,
      );
      assert.equal(cancelRes.isError, false);
      await h.service.workerEngine.awaitJobIdle(jobId, 5000);

      const finalJob = (await h.service.listJobs({ projectId: h.projectAId, jobId })).result!.job!;
      assert.equal(finalJob.status, "cancelled");
      assert.equal(h.colabDriver.stats.stopCalls, 1, "Mid-run cancel MUST stop exactly once!");
      assert.equal(finalJob.steps[0]?.colabShortJob?.releaseEvidence?.verified, true);
      assert.equal(readFakeState(h.stateFile).sessions.length, 2, "Unrelated sessions untouched");
      assert.equal(readFakeState(h.stateFile).unrelatedSessionsStopped, 0);
    } finally {
      h.cleanup();
    }
  });

  it("emits persistent RELEASE_PENDING alert when stop fails or backend sessions still shows runtime alive, NEVER marks completed or burn-rate zero, and clears only after backend sessions confirms release", async () => {
    const h = await setupColabHarness({
      targetPlatform: "win32",
      initialState: {
        sessions: [], // zero unrelated sessions so burn rate would falsely look like 0 if camouflaged!
        behaviors: {
          stopLeavesRuntimeAlive: true, // `stop` exits 0, YET backend `sessions` STILL shows VM alive!
        },
      },
    });
    try {
      const { policyVersion: v1, snapshot: snapV1 } = await h.approvePolicy(h.projectAId, {
        accountAlias: h.liveColabAlias,
        allowedPlatforms: ["colab"],
        allowedActions: ["colab:run_script"],
        addApprovedScripts: [{ path: h.shortScript, label: "short_check.py", platform: "colab" }],
        colab: {
          cu: { accountCycleLimit: 10, projectLimit: 10, taskLimit: 5, safetyMargin: 0 },
          durationMinutes: { accountCycleLimit: 60, projectLimit: 60, taskLimit: 20, safetyMargin: 0 },
          maxConcurrentRuntimes: 1,
          allowedHardware: ["t4"],
          windowsExecutionVerified: true,
        },
      });
      h.seedVerifiedEvidence();
      const scriptId = snapV1.policy.approvedScripts[0]!.scriptId;

      const plan = await h.service.previewPlan(
        {
          projectId: h.projectAId,
          goal: "停机未证实 RELEASE_PENDING 持续告警测试",
          steps: [
            {
              stepId: "s_sticky",
              title: "停机未证实短任务",
              platform: "colab",
              action: "colab:run_script",
              executionChannel: "colab_cli",
              scriptId,
              hardware: "t4",
              maxDurationMinutes: 10,
              cuRateUpperBound: 2.0,
            },
          ],
        },
        HEADLESS_HOST,
      );

      const sub = await h.service.submitJob(
        {
          projectId: h.projectAId,
          planId: plan.plan!.planId,
          policyVersion: v1,
          requestKey: "t09-release-pending",
        },
        HEADLESS_HOST,
      );
      const job = sub.result!.job;

      // MUST NEVER be marked completed!
      assert.notEqual(job.status, "completed");
      assert.equal(job.status, "reconciling");
      assert.equal(job.blockedCode, HUB_ERROR_CODES.RELEASE_PENDING);
      assert.equal(job.steps[0]?.colabShortJob?.status, "release_pending");
      assert.equal(job.steps[0]?.colabShortJob?.releaseEvidence?.verified, false);
      assert.equal(
        job.steps[0]?.colabShortJob?.releaseEvidence?.officialManageUrl,
        "https://colab.research.google.com/",
      );
      assert.ok((job.steps[0]?.colabShortJob?.releaseEvidence?.manualVerifySteps.length ?? 0) >= 3);

      // Even if fake `usage` momentarily reports 0.00/hr, snapshot MUST NEVER disguise burn rate as 0 while RELEASE_PENDING!
      const st = readFakeState(h.stateFile);
      st.overrideBurnRate = 0;
      writeFakeState(h.stateFile, st);

      const statusPending = await h.service.getStatus(
        { projectId: h.projectAId, refresh: true },
        HEADLESS_HOST,
      );
      const colabPending = statusPending.snapshot.platforms.find((p) => p.id === "colab")!;
      assert.equal(colabPending.connectionStatus, "degraded");
      assert.equal(colabPending.colabReleasePendingAlerts?.length, 1);
      const burnMetric = colabPending.metrics.find((m) => m.key === "burn_rate")!;
      assert.notEqual(burnMetric.value, 0, "Burn rate MUST NOT report confirmed 0 during RELEASE_PENDING!");
      assert.ok(burnMetric.displayValue.includes("待释放核实"));
      assert.ok(statusPending.snapshot.warnings.some((w) => w.includes("RELEASE_PENDING")));

      // Now simulate user manually stopping the VM on Colab official web UI -> backend sessions empty -> reconcile!
      const cleared = readFakeState(h.stateFile);
      cleared.sessions = [];
      cleared.behaviors.stopLeavesRuntimeAlive = false;
      writeFakeState(h.stateFile, cleared);

      const recRes = await h.service.controlJobOrProject(
        {
          action: "reconcile",
          projectId: h.projectAId,
          jobId: job.jobId,
        },
        "agent",
        HEADLESS_HOST,
      );
      assert.equal(recRes.isError, false);
      assert.equal(recRes.result?.job?.status, "completed");
      assert.equal(recRes.result?.job?.steps[0]?.colabShortJob?.releaseEvidence?.verified, true);
      assert.equal(
        recRes.snapshot.platforms.find((p) => p.id === "colab")?.colabReleasePendingAlerts,
        undefined,
      );
    } finally {
      h.cleanup();
    }
  });

  it("supports early_stop_runtime on Hub-owned runtime while refusing unrelated runtime stop, handles newTimeoutWithoutCreate cleanly, and marks RELEASE_PENDING if post-stop sessions verification errors", async () => {
    // Case A: early_stop_runtime on active Hub-owned runtime + refusal on unrelated runtime
    const hEarly = await setupColabHarness({
      targetPlatform: "win32",
      initialState: { behaviors: { execDelayMs: 6000 } },
    });
    let earlyJobId: string | null = null;
    try {
      const { policyVersion: v1, snapshot: snapV1 } = await hEarly.approvePolicy(hEarly.projectAId, {
        accountAlias: hEarly.liveColabAlias,
        allowedPlatforms: ["colab"],
        allowedActions: ["colab:run_script"],
        addApprovedScripts: [{ path: hEarly.shortScript, label: "short_check.py", platform: "colab" }],
        colab: {
          cu: { accountCycleLimit: 10, projectLimit: 10, taskLimit: 5, safetyMargin: 0 },
          durationMinutes: { accountCycleLimit: 60, projectLimit: 60, taskLimit: 20, safetyMargin: 0 },
          maxConcurrentRuntimes: 1,
          allowedHardware: ["t4"],
          windowsExecutionVerified: true,
        },
      });
      hEarly.seedVerifiedEvidence();
      const scriptId = snapV1.policy.approvedScripts[0]!.scriptId;

      const plan = await hEarly.service.previewPlan(
        {
          projectId: hEarly.projectAId,
          goal: "提前停机（early_stop_runtime）与无关实例拒停测试",
          steps: [
            {
              stepId: "s_early",
              title: "可提前停机短脚本",
              platform: "colab",
              action: "colab:run_script",
              executionChannel: "colab_cli",
              scriptId,
              hardware: "t4",
              maxDurationMinutes: 10,
              cuRateUpperBound: 2.0,
            },
          ],
        },
        HEADLESS_HOST,
      );

      const sub = await hEarly.service.submitJob(
        {
          projectId: hEarly.projectAId,
          planId: plan.plan!.planId,
          policyVersion: v1,
          requestKey: "t09-early-stop",
          dispatchMode: "async",
        },
        HEADLESS_HOST,
      );
      const jobId = sub.result!.job.jobId;
      earlyJobId = jobId;

      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && hEarly.colabDriver.stats.execCalls === 0) {
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.equal(hEarly.colabDriver.stats.execCalls, 1);

      // Refusal when attempting to early_stop_runtime on an unrelated external session!
      const badStop = await hEarly.service.controlJobOrProject(
        {
          action: "early_stop_runtime",
          projectId: hEarly.projectAId,
          runtimeId: "m-s-ext-1111",
          reason: "测试试图停机无关实例（必须拒绝）",
        },
        "agent",
        HEADLESS_HOST,
      );
      assert.equal(badStop.isError, true, "Stopping unrelated external runtime MUST be rejected!");
      assert.equal(readFakeState(hEarly.stateFile).unrelatedSessionsStopped, 0);

      // Find the Hub-owned active runtime in job detail and stop it via early_stop_runtime
      const liveJob = (await hEarly.service.listJobs({ projectId: hEarly.projectAId, jobId })).result!.job!;
      const ownedRuntime = liveJob.runtimes[0];
      assert.ok(ownedRuntime, "Expected active Hub-owned runtime on running job");
      assert.equal(ownedRuntime.ownership, "hub_owned");

      // Without double confirmation, early_stop_runtime MUST prompt for unsaved data loss confirmation
      const unconfirmedStop = await hEarly.service.controlJobOrProject(
        {
          action: "early_stop_runtime",
          projectId: hEarly.projectAId,
          jobId,
          runtimeId: ownedRuntime.runtimeId,
          expectedVersion: liveJob.controlVersion,
          reason: "未勾选丢失确认的提前停机尝试",
        },
        "agent",
        HEADLESS_HOST,
      );
      assert.equal(unconfirmedStop.isError, true);
      assert.equal(unconfirmedStop.error?.code, HUB_ERROR_CODES.CONFIRMATION_REQUIRED);

      // With explicit target runtime ID + unsaved data loss confirmation, early_stop_runtime succeeds and verifies backend release
      const earlyStopRes = await hEarly.service.controlJobOrProject(
        {
          action: "early_stop_runtime",
          projectId: hEarly.projectAId,
          jobId,
          runtimeId: ownedRuntime.runtimeId,
          confirmedTargetRuntimeId: ownedRuntime.runtimeId,
          confirmUnsavedDataLoss: true,
          expectedVersion: liveJob.controlVersion,
          reason: "测试提前停机并核实释放",
        },
        "agent",
        HEADLESS_HOST,
      );
      assert.equal(earlyStopRes.isError, false, `early_stop_runtime failed: ${earlyStopRes.error?.message}`);
      await hEarly.service.workerEngine.awaitJobIdle(jobId, 5000);

      const stoppedJob = (await hEarly.service.listJobs({ projectId: hEarly.projectAId, jobId })).result!.job!;
      assert.equal(stoppedJob.steps[0]?.colabShortJob?.releaseEvidence?.verified, true);
      assert.equal(readFakeState(hEarly.stateFile).sessions.length, 2, "Unrelated sessions untouched");
      assert.equal(readFakeState(hEarly.stateFile).unrelatedSessionsStopped, 0);
    } finally {
      if (earlyJobId) {
        await hEarly.service.workerEngine.awaitJobIdle(earlyJobId, 5000).catch(() => undefined);
      }
      hEarly.cleanup();
    }

    // Case B: newTimeoutWithoutCreate -> `sessions` confirms VM does not exist -> fails cleanly before submit
    const hNoCreate = await setupColabHarness({
      targetPlatform: "win32",
      provisionTimeoutMs: 250,
      initialState: { behaviors: { newTimeoutWithoutCreate: true } },
    });
    try {
      const { policyVersion: v1, snapshot: snapV1 } = await hNoCreate.approvePolicy(hNoCreate.projectAId, {
        accountAlias: hNoCreate.liveColabAlias,
        allowedPlatforms: ["colab"],
        allowedActions: ["colab:run_script"],
        addApprovedScripts: [{ path: hNoCreate.shortScript, label: "short_check.py", platform: "colab" }],
        colab: {
          cu: { accountCycleLimit: 10, projectLimit: 10, taskLimit: 5, safetyMargin: 0 },
          durationMinutes: { accountCycleLimit: 60, projectLimit: 60, taskLimit: 20, safetyMargin: 0 },
          maxConcurrentRuntimes: 1,
          allowedHardware: ["cpu"],
          windowsExecutionVerified: true,
        },
      });
      hNoCreate.seedVerifiedEvidence();
      const scriptId = snapV1.policy.approvedScripts[0]!.scriptId;

      const plan = await hNoCreate.service.previewPlan(
        {
          projectId: hNoCreate.projectAId,
          goal: "创建超时但后端未建实例的干净失败测试",
          steps: [
            {
              stepId: "s_nocreate",
              title: "创建超时未建机",
              platform: "colab",
              action: "colab:run_script",
              executionChannel: "colab_cli",
              scriptId,
              hardware: "cpu",
              maxDurationMinutes: 8,
              cuRateUpperBound: 1.0,
            },
          ],
        },
        HEADLESS_HOST,
      );
      const sub = await hNoCreate.service.submitJob(
        {
          projectId: hNoCreate.projectAId,
          planId: plan.plan!.planId,
          policyVersion: v1,
          requestKey: "t09-nocreate",
        },
        HEADLESS_HOST,
      );
      assert.equal(sub.result?.job.status, "blocked");
      assert.equal(hNoCreate.colabDriver.stats.newCalls, 1, "Must NEVER double-provision after timeout!");
      assert.equal(hNoCreate.colabDriver.stats.execCalls, 0);
      assert.equal(
        sub.result?.job.steps[0]?.actualCosts.length ?? 0,
        0,
        "Zero CU charged when VM was never created",
      );
      assert.equal(readFakeState(hNoCreate.stateFile).sessions.length, 2);
      assert.equal(readFakeState(hNoCreate.stateFile).unrelatedSessionsStopped, 0);
    } finally {
      hNoCreate.cleanup();
    }

    // Case C: stop exits non-zero (stopFailExitCode=1) AND sessions returns error -> RELEASE_PENDING
    const hStopErr = await setupColabHarness({
      targetPlatform: "win32",
      initialState: {
        sessions: [],
        behaviors: { stopFailExitCode: 1 },
      },
    });
    try {
      const { policyVersion: v1, snapshot: snapV1 } = await hStopErr.approvePolicy(hStopErr.projectAId, {
        accountAlias: hStopErr.liveColabAlias,
        allowedPlatforms: ["colab"],
        allowedActions: ["colab:run_script"],
        addApprovedScripts: [{ path: hStopErr.shortScript, label: "short_check.py", platform: "colab" }],
        colab: {
          cu: { accountCycleLimit: 10, projectLimit: 10, taskLimit: 5, safetyMargin: 0 },
          durationMinutes: { accountCycleLimit: 60, projectLimit: 60, taskLimit: 20, safetyMargin: 0 },
          maxConcurrentRuntimes: 1,
          allowedHardware: ["t4"],
          windowsExecutionVerified: true,
        },
      });
      hStopErr.seedVerifiedEvidence();
      const scriptId = snapV1.policy.approvedScripts[0]!.scriptId;

      const plan = await hStopErr.service.previewPlan(
        {
          projectId: hStopErr.projectAId,
          goal: "stop 命令失败触发 RELEASE_PENDING 测试",
          steps: [
            {
              stepId: "s_stoperr",
              title: "stop 失败核验",
              platform: "colab",
              action: "colab:run_script",
              executionChannel: "colab_cli",
              scriptId,
              hardware: "t4",
              maxDurationMinutes: 8,
              cuRateUpperBound: 1.5,
            },
          ],
        },
        HEADLESS_HOST,
      );
      const sub = await hStopErr.service.submitJob(
        {
          projectId: hStopErr.projectAId,
          planId: plan.plan!.planId,
          policyVersion: v1,
          requestKey: "t09-stop-fail",
        },
        HEADLESS_HOST,
      );
      assert.notEqual(sub.result?.job.status, "completed");
      assert.equal(sub.result?.job.status, "reconciling");
      assert.equal(sub.result?.job.blockedCode, HUB_ERROR_CODES.RELEASE_PENDING);
      assert.equal(sub.result?.job.steps[0]?.colabShortJob?.releaseEvidence?.verified, false);
    } finally {
      hStopErr.cleanup();
    }
  });
});
