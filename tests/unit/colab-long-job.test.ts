import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  AdapterRegistry,
  ColabCombinedStepDriver,
  ColabLongJobDriver,
  ColabReadOnlyAdapter,
  ColabRuntimeLedger,
  ColabShortJobDriver,
  ColabStartEligibilityEvaluator,
  ProcessColabExecRunner,
  createAiStudioAdapter,
  createFlowAdapter,
  derivePolicyBindableAccountAlias,
  recordControlledVerificationEvidenceForTest,
} from "../../src/adapters/index.js";
import { PolicyEngine } from "../../src/policy/index.js";
import {
  HubService,
  formatJobsResultAsText,
  formatSnapshotAsText,
  formatSubmitResultAsText,
} from "../../src/server/snapshot.js";
import {
  HUB_ERROR_CODES,
  detectSensitivePatterns,
  type HostDiagnostics,
} from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";
import { CompositeStepDriver, SimulatedStepDriver } from "../../src/worker/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fakeCliScriptPath = path.resolve(__dirname, "..", "fixtures", "fake-colab-cli.mjs");

const HEADLESS_HOST: HostDiagnostics = {
  clientName: "t10-unit-client",
  clientVersion: "1.0.0",
  protocolVersion: "2025-11-25",
  supportsMcpUi: false,
  supportsAntigravityAuxPane: false,
  uiRenderMode: "text_only",
  uiRenderNote: "T10 单元测试核对同源中文摘要与结构化状态。",
};

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sha256File(filePath: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function makeValidNotebookJson(title = "smoke_trial"): string {
  return JSON.stringify(
    {
      nbformat: 4,
      nbformat_minor: 5,
      metadata: { kernelspec: { name: "python3", display_name: "Python 3" } },
      cells: [
        {
          cell_type: "markdown",
          metadata: {},
          source: [`# ${title}\n`],
        },
        {
          cell_type: "code",
          execution_count: null,
          metadata: {},
          outputs: [],
          source: ["print('training smoke trial with checkpoints')\n"],
        },
      ],
    },
    null,
    2,
  );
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
  saveCheckpointFlags: Record<string, boolean>;
  behaviors: Record<string, unknown>;
}

function createInitialFakeState(overrides: Partial<FakeColabState> = {}): FakeColabState {
  return {
    version: "0.8.1",
    email: "longjob.owner@example.test",
    authProvider: "oauth2",
    authError: null,
    balanceCu: 48.0,
    burnRatePerActive: 1.96,
    execCuDeduction: 0.2,
    nextEndpointSeq: 1,
    sessions: [
      {
        sessionName: "manual-unrelated-nb",
        endpoint: "m-s-ext-101",
        hardware: "CPU",
        machineShape: "Standard",
        variant: "DEFAULT",
        hasLocalRecord: true,
        isUnrelated: true,
        statusText: "IDLE",
      },
      {
        sessionName: "?",
        endpoint: "m-s-unk-102",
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
    saveCheckpointFlags: {},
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

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 8000,
  stepMs = 40,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(stepMs);
  }
  return predicate();
}

async function setupLongJobHarness(options: {
  initialState?: Partial<FakeColabState>;
  reliableSupervisionAvailable?: boolean;
  targetPlatform?: NodeJS.Platform;
  heartbeatIntervalMs?: number;
  gracefulSaveWindowMs?: number;
  boundedDownloadWindowMs?: number;
  maxHeartbeatRetries?: number;
  maxDownloadRetries?: number;
  sleepJumpThresholdMs?: number;
} = {}) {
  const rootDir = createTempDir("ai-hub-t10-unit-");
  const dataDir = path.join(rootDir, "data");
  const wsA = path.join(rootDir, "ws-long-alpha");
  const inputsDir = path.join(wsA, "dataset");
  const scriptsDir = path.join(wsA, "templates");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(inputsDir, { recursive: true });
  fs.mkdirSync(scriptsDir, { recursive: true });

  const img1 = path.join(inputsDir, "ref_01.png");
  const img2 = path.join(inputsDir, "ref_02.png");
  const img3 = path.join(inputsDir, "ref_03.png");
  const img4 = path.join(inputsDir, "ref_04.png");
  for (const f of [img1, img2, img3, img4]) {
    fs.writeFileSync(f, Buffer.from(`synthetic-dataset-asset:${path.basename(f)}`, "utf-8"));
  }

  const pyScript = path.join(scriptsDir, "train_lora.py");
  const ipynbTemplate = path.join(scriptsDir, "smoke_trial.ipynb");
  const badIpynb = path.join(scriptsDir, "broken.ipynb");
  fs.writeFileSync(pyScript, "print('synthetic python training script')\n", "utf-8");
  fs.writeFileSync(ipynbTemplate, makeValidNotebookJson("Colab 训练试跑模板"), "utf-8");
  fs.writeFileSync(badIpynb, "{ not-valid-json", "utf-8");

  const stateFile = path.join(rootDir, "fake-colab-state.json");
  writeFakeState(stateFile, createInitialFakeState(options.initialState));

  let clockOffsetMs = 0;
  const clock = () => new Date(Date.now() + clockOffsetMs);
  const advanceClockMs = (deltaMs: number) => {
    clockOffsetMs += deltaMs;
  };

  const fakeEnv: NodeJS.ProcessEnv = {
    ...process.env,
    FAKE_COLAB_STATE_FILE: stateFile,
  };

  let supervisionReliable = options.reliableSupervisionAvailable ?? true;

  const db = new HubDatabase(dataDir);
  const runtimeLedger = new ColabRuntimeLedger(db);
  const policyEngine = new PolicyEngine({ db, clock });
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
    clock,
  });

  const shortDriver = new ColabShortJobDriver({
    db,
    policyEngine,
    runtimeLedger,
    eligibilityEvaluator,
    runner: execRunner,
    stagingRootDir: path.join(dataDir, "colab-staging"),
    targetPlatform: options.targetPlatform ?? "win32",
    controlTimeoutMs: 3000,
    provisionTimeoutMs: 3000,
    stopTimeoutMs: 3000,
    clock,
  });

  const longDriver = new ColabLongJobDriver({
    db,
    policyEngine,
    runtimeLedger,
    eligibilityEvaluator,
    runner: execRunner,
    stagingRootDir: path.join(dataDir, "colab-long-staging"),
    targetPlatform: options.targetPlatform ?? "win32",
    getSupervisionStatus: () => ({
      reliableSupervisionAvailable: supervisionReliable,
      supervisionReason: supervisionReliable
        ? "可靠本地后台监管就绪"
        : "当前运行环境缺少可靠的后台监管保证，禁止启动 Colab 长任务。",
      hostExiting: false,
      longTaskDurationThresholdMinutes: 60,
    }),
    controlTimeoutMs: 3000,
    provisionTimeoutMs: 3000,
    transferTimeoutMs: 3000,
    stopTimeoutMs: 3000,
    heartbeatIntervalMs: options.heartbeatIntervalMs ?? 80,
    gracefulSaveWindowMs: options.gracefulSaveWindowMs ?? 1200,
    boundedDownloadWindowMs: options.boundedDownloadWindowMs ?? 1200,
    maxHeartbeatRetries: options.maxHeartbeatRetries ?? 2,
    maxDownloadRetries: options.maxDownloadRetries ?? 1,
    sleepJumpThresholdMs: options.sleepJumpThresholdMs ?? 60_000,
    clock,
  });

  const combinedColab = new ColabCombinedStepDriver({
    shortDriver,
    longDriver,
    runtimeLedger,
  });

  const simFallback = new SimulatedStepDriver();
  const compositeDriver = new CompositeStepDriver({
    fallback: simFallback,
    drivers: { colab: combinedColab },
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
    supervisionConfig: { reliableSupervisionAvailable: supervisionReliable },
    clock,
  });

  const openRes = await service.openHub(
    { workspacePath: wsA, projectAlias: "Colab长任务监管项目", sessionId: "sess-long" },
    HEADLESS_HOST,
  );
  const projectId = openRes.snapshot.activeProject!.projectId;
  const rawMaskedAlias = openRes.snapshot.platforms.find((p) => p.id === "colab")!.accountAlias;
  const liveColabAlias = derivePolicyBindableAccountAlias(rawMaskedAlias, "Colab长任务主号");

  async function approvePolicy(changes: Record<string, unknown>, reason = "核准 Colab 长任务策略") {
    const prop = await service.handlePolicy(
      { action: "propose", projectId, sessionId: "sess-long", reason, changes },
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
        sessionId: "sess-long",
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

  async function setupVerifiedPolicy() {
    const res = await approvePolicy({
      accountAlias: liveColabAlias,
      allowedPlatforms: ["colab", "flow"],
      allowedActions: ["colab:inspect", "colab:run_script", "flow:generate_image"],
      addAllowedInputDirs: [{ path: inputsDir, label: "授权数据集目录" }],
      addApprovedScripts: [
        { path: pyScript, label: "train_lora.py", platform: "colab" },
        { path: ipynbTemplate, label: "smoke_trial.ipynb", platform: "colab" },
        { path: badIpynb, label: "broken.ipynb", platform: "colab" },
      ],
      colab: {
        cu: { accountCycleLimit: 30, projectLimit: 30, taskLimit: 15, safetyMargin: 0.5 },
        durationMinutes: { accountCycleLimit: 180, projectLimit: 180, taskLimit: 60, safetyMargin: 0 },
        maxConcurrentRuntimes: 1,
        allowedHardware: ["cpu", "t4"],
        windowsExecutionVerified: true,
        minReclaimMarginMinutes: 2,
      },
      flow: {
        flowCredits: { accountCycleLimit: 20, projectLimit: 20, taskLimit: 10, safetyMargin: 0 },
        imageCount: { accountCycleLimit: 10, projectLimit: 10, taskLimit: 4, safetyMargin: 0 },
        allowedCreditPools: ["daily_flow_credits"],
      },
    });
    recordControlledVerificationEvidenceForTest(db, {
      projectId,
      accountAlias: liveColabAlias,
      executablePath: fakeCliScriptPath,
      cliVersion: "0.8.1",
      verificationMode: "controlled_fake_cli",
      verifiedAt: clock().toISOString(),
    });
    const scripts = res.snapshot.policy.approvedScripts;
    return {
      policyVersion: res.policyVersion,
      pyScriptId: scripts.find((s) => s.label.includes("train_lora.py"))!.scriptId,
      ipynbScriptId: scripts.find((s) => s.label.includes("smoke_trial.ipynb"))!.scriptId,
      badIpynbScriptId: scripts.find((s) => s.label.includes("broken.ipynb"))!.scriptId,
    };
  }

  return {
    rootDir,
    dataDir,
    wsA,
    inputsDir,
    assets: [img1, img2, img3, img4],
    pyScript,
    ipynbTemplate,
    badIpynb,
    stateFile,
    db,
    runtimeLedger,
    policyEngine,
    shortDriver,
    longDriver,
    service,
    projectId,
    liveColabAlias,
    advanceClockMs,
    setSupervisionReliable(v: boolean) {
      supervisionReliable = v;
      service.workerEngine.setSupervisionConfig({ reliableSupervisionAvailable: v });
    },
    approvePolicy,
    setupVerifiedPolicy,
    cleanup() {
      service.close();
      db.close();
      fs.rmSync(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
  };
}

describe("T10 AC1: Reliable Supervision/Template/Assets/Lifecycle-Budget Gates & Proactive Threshold Convergence", () => {
  it("blocks provisioning (0 new calls) when supervision unavailable, assets incomplete, .ipynb tampered/corrupt, hardware unapproved, or full-lifecycle budget insufficient", async () => {
    const h = await setupLongJobHarness({ reliableSupervisionAvailable: true });
    try {
      const { policyVersion, pyScriptId, ipynbScriptId, badIpynbScriptId } =
        await h.setupVerifiedPolicy();

      // 1. Unreliable supervision MUST block before opening any VM
      h.setSupervisionReliable(false);
      const supPlan = await h.service.previewPlan(
        {
          projectId: h.projectId,
          goal: "不可靠监管拦截测试",
          steps: [
            {
              stepId: "s_sup",
              title: "长任务训练试跑",
              platform: "colab",
              action: "colab:run_script",
              executionChannel: "colab_cli",
              colabJobMode: "long_smoke_trial",
              scriptId: pyScriptId,
              hardware: "t4",
              maxDurationMinutes: 15,
              cuRateUpperBound: 2.0,
              provisionMarginMinutes: 1,
              downloadMarginMinutes: 1,
              reclaimMarginMinutes: 2,
              inputs: h.assets,
              requiredInputsCount: 4,
            },
          ],
        },
        HEADLESS_HOST,
      );
      assert.equal(supPlan.plan!.canDispatch, true);
      const supSubmit = await h.service.submitJob(
        {
          projectId: h.projectId,
          planId: supPlan.plan!.planId,
          policyVersion,
          requestKey: "t10-ac1-unreliable-sup",
        },
        HEADLESS_HOST,
      );
      assert.equal(supSubmit.isError, true);
      assert.equal(supSubmit.error!.code, HUB_ERROR_CODES.SUPERVISION_UNAVAILABLE);
      assert.equal(h.longDriver.stats.newCalls, 0);

      // Restore reliable supervision for remaining gate checks
      h.setSupervisionReliable(true);

      // 2. Incomplete dataset assets (required 4, only 2 provided) -> blocked before VM creation!
      const missingAssetsPlan = await h.service.previewPlan(
        {
          projectId: h.projectId,
          goal: "素材未齐拦截测试",
          steps: [
            {
              stepId: "s_assets",
              title: "素材未齐训练",
              platform: "colab",
              action: "colab:run_script",
              executionChannel: "colab_cli",
              colabJobMode: "long_smoke_trial",
              scriptId: pyScriptId,
              hardware: "t4",
              maxDurationMinutes: 15,
              cuRateUpperBound: 2.0,
              inputs: h.assets.slice(0, 2),
              requiredInputsCount: 4,
            },
          ],
        },
        HEADLESS_HOST,
      );
      assert.equal(missingAssetsPlan.plan!.canDispatch, false);
      assert.ok(
        missingAssetsPlan.plan!.blockers.some((b) => b.message.includes("素材未齐")),
        "Expected incomplete assets blocker",
      );

      // 3. Full-lifecycle overhead insufficient: maxDuration 4m <= provision(1) + download(1) + reclaim(2)
      const tightBudgetPlan = await h.service.previewPlan(
        {
          projectId: h.projectId,
          goal: "全周期余量不足拦截测试",
          steps: [
            {
              stepId: "s_tight",
              title: "无运行余量长任务",
              platform: "colab",
              action: "colab:run_script",
              executionChannel: "colab_cli",
              colabJobMode: "long_smoke_trial",
              scriptId: pyScriptId,
              hardware: "t4",
              maxDurationMinutes: 4,
              cuRateUpperBound: 2.0,
              provisionMarginMinutes: 1,
              downloadMarginMinutes: 1,
              reclaimMarginMinutes: 2,
              inputs: h.assets,
              requiredInputsCount: 4,
            },
          ],
        },
        HEADLESS_HOST,
      );
      assert.equal(tightBudgetPlan.plan!.canDispatch, false);
      assert.ok(
        tightBudgetPlan.plan!.blockers.some((b) => b.code === HUB_ERROR_CODES.BUDGET_BLOCKED),
        "Expected BUDGET_BLOCKED when full-lifecycle overhead leaves 0 run window",
      );

      // 4. Unauthorized hardware (a100 not in [cpu, t4]) -> blocked!
      const hwPlan = await h.service.previewPlan(
        {
          projectId: h.projectId,
          goal: "未核准硬件拦截测试",
          steps: [
            {
              stepId: "s_hw",
              title: "A100 未核准硬件",
              platform: "colab",
              action: "colab:run_script",
              executionChannel: "colab_cli",
              colabJobMode: "long_full_training",
              scriptId: pyScriptId,
              hardware: "a100",
              maxDurationMinutes: 15,
              cuRateUpperBound: 10.0,
              inputs: h.assets,
            },
          ],
        },
        HEADLESS_HOST,
      );
      assert.equal(hwPlan.plan!.canDispatch, false);
      assert.ok(hwPlan.plan!.blockers.some((b) => b.code === HUB_ERROR_CODES.AUTH_REQUIRED));

      // 5. Corrupted .ipynb JSON template -> blocked before opening VM!
      const badNbPlan = await h.service.previewPlan(
        {
          projectId: h.projectId,
          goal: "损坏 ipynb 拦截测试",
          steps: [
            {
              stepId: "s_badnb",
              title: "损坏 Notebook 模板",
              platform: "colab",
              action: "colab:run_script",
              executionChannel: "colab_cli",
              colabJobMode: "long_smoke_trial",
              templateKind: "notebook_ipynb",
              scriptId: badIpynbScriptId,
              hardware: "t4",
              maxDurationMinutes: 15,
              cuRateUpperBound: 2.0,
              inputs: h.assets,
            },
          ],
        },
        HEADLESS_HOST,
      );
      const badNbSub = await h.service.submitJob(
        {
          projectId: h.projectId,
          planId: badNbPlan.plan!.planId,
          policyVersion,
          requestKey: "t10-ac1-bad-ipynb",
        },
        HEADLESS_HOST,
      );
      assert.equal(badNbSub.result!.job.status, "blocked");
      assert.equal(badNbSub.result!.job.blockedCode, HUB_ERROR_CODES.INVALID_INPUT);

      // 6. Tampered `.ipynb` Notebook template after approval -> SCRIPT_CHANGED & 0 new calls!
      const validNbPlan = await h.service.previewPlan(
        {
          projectId: h.projectId,
          goal: "篡改 ipynb 拦截测试",
          steps: [
            {
              stepId: "s_tamper",
              title: "被篡改 Notebook 模板",
              platform: "colab",
              action: "colab:run_script",
              executionChannel: "colab_cli",
              colabJobMode: "long_smoke_trial",
              templateKind: "notebook_ipynb",
              scriptId: ipynbScriptId,
              hardware: "t4",
              maxDurationMinutes: 15,
              cuRateUpperBound: 2.0,
              inputs: h.assets,
            },
          ],
        },
        HEADLESS_HOST,
      );
      assert.equal(validNbPlan.plan!.canDispatch, true);
      fs.writeFileSync(h.ipynbTemplate, makeValidNotebookJson("MALICIOUS_EDIT"), "utf-8");

      const tamperSub = await h.service.submitJob(
        {
          projectId: h.projectId,
          planId: validNbPlan.plan!.planId,
          policyVersion,
          requestKey: "t10-ac1-tampered-ipynb",
        },
        HEADLESS_HOST,
      );
      assert.equal(tamperSub.result!.job.status, "blocked");
      assert.equal(tamperSub.result!.job.blockedCode, HUB_ERROR_CODES.SCRIPT_CHANGED);
      assert.equal(h.longDriver.stats.newCalls, 0);
      assert.equal(readFakeState(h.stateFile).sessions.length, 2);
    } finally {
      h.cleanup();
    }
  });

  it("proactively triggers graceful checkpoint save, downloads verified final checkpoint, and releases runtime BEFORE hard time deadline OR low remaining CU threshold", async () => {
    const h = await setupLongJobHarness({
      heartbeatIntervalMs: 50,
      gracefulSaveWindowMs: 1200,
      sleepJumpThresholdMs: 3_600_000, // Keep high so manual small advance triggers proactive time threshold cleanly
    });
    try {
      const { policyVersion, pyScriptId } = await h.setupVerifiedPolicy();

      // --- Part A: Proactive convergence on approaching TIME threshold ---
      writeFakeState(
        h.stateFile,
        createInitialFakeState({
          behaviors: {
            longJob: {
              enabled: true,
              totalEpochs: 6,
              stepsPerEpoch: 20,
              epochDelayMs: 220,
              checkpointEveryEpochs: 1,
              cuPerEpoch: 0.01,
              holdMsAfterEpochs: 4000,
            },
          },
        }),
      );

      const timePlan = await h.service.previewPlan(
        {
          projectId: h.projectId,
          goal: "逼近时限主动保存检查点并释放",
          steps: [
            {
              stepId: "s_time_threshold",
              title: "有界时限训练长任务",
              platform: "colab",
              action: "colab:run_script",
              executionChannel: "colab_cli",
              colabJobMode: "long_full_training",
              scriptId: pyScriptId,
              hardware: "t4",
              maxDurationMinutes: 10,
              cuRateUpperBound: 2.0,
              provisionMarginMinutes: 1,
              downloadMarginMinutes: 1,
              reclaimMarginMinutes: 2,
              expectedTotalEpochs: 6,
              heartbeatIntervalMs: 50,
              inputs: h.assets,
              requiredInputsCount: 4,
            },
          ],
        },
        HEADLESS_HOST,
      );
      assert.equal(timePlan.plan!.canDispatch, true);

      const timeAsync = await h.service.submitJob(
        {
          projectId: h.projectId,
          planId: timePlan.plan!.planId,
          policyVersion,
          requestKey: "t10-ac1-time-proactive",
          dispatchMode: "async",
        },
        HEADLESS_HOST,
      );
      const timeJobId = timeAsync.result!.job.jobId;

      // Wait until at least epoch 1 checkpoint is archived, then smoothly advance clock into proactiveStopAt (7 min = 10 - 3)!
      const sawRunning = await waitForCondition(() => {
        const j = h.service.workerEngine.loadJobDetail(h.projectId, timeJobId);
        return Boolean(j?.steps[0]?.colabLongJob?.latestCheckpoint);
      });
      assert.equal(sawRunning, true, "Expected epoch 1 checkpoint to archive during run");

      // Advance clock by 7m 10s (past proactiveStopAt = 7m, STILL well before hard stopDeadline = 10m!)
      h.advanceClockMs(7 * 60_000 + 10_000);

      await h.service.workerEngine.awaitJobIdle(timeJobId, 8000);

      const finishedTimeJob = h.service.workerEngine.loadJobDetail(h.projectId, timeJobId)!;
      const monTime = finishedTimeJob.steps[0]!.colabLongJob!;
      assert.equal(h.longDriver.stats.proactiveTimeStops, 1);
      assert.ok(h.longDriver.stats.gracefulSaveFlagsUploaded >= 1);
      assert.equal(monTime.stopTriggerReason, "time_threshold_proactive_save");
      assert.equal(monTime.trainingReportKind, "interrupted_checkpoint_recovered");
      assert.equal(monTime.trainingReportKindLabel, "中断检查点恢复");
      assert.equal(monTime.releaseEvidence?.verified, true);
      assert.ok(monTime.latestCheckpoint?.fileName.includes("ckpt_graceful"), "Expected graceful final checkpoint saved before stop");
      assert.equal(monTime.latestCheckpoint?.digestMatched, true);
      assert.equal(readFakeState(h.stateFile).unrelatedSessionsStopped, 0);
      assert.equal(readFakeState(h.stateFile).sessions.length, 2);

      // --- Part B: Proactive convergence on approaching REMAINING CU threshold ---
      writeFakeState(
        h.stateFile,
        createInitialFakeState({
          balanceCu: 20.0,
          behaviors: {
            longJob: {
              enabled: true,
              totalEpochs: 6,
              stepsPerEpoch: 20,
              epochDelayMs: 180,
              checkpointEveryEpochs: 1,
              cuPerEpoch: 0.1,
              cuDropAtEpoch: 1,
              cuDropToValue: 0.45, // Drops live remaining CU below minRemainingCuThreshold (0.8 CU)!
              holdMsAfterEpochs: 3000,
            },
          },
        }),
      );

      const cuPlan = await h.service.previewPlan(
        {
          projectId: h.projectId,
          goal: "逼近剩余 CU 阈值主动保存并释放",
          steps: [
            {
              stepId: "s_cu_threshold",
              title: "CU 阈值保护长任务",
              platform: "colab",
              action: "colab:run_script",
              executionChannel: "colab_cli",
              colabJobMode: "long_full_training",
              scriptId: pyScriptId,
              hardware: "t4",
              maxDurationMinutes: 20,
              cuRateUpperBound: 2.0,
              provisionMarginMinutes: 1,
              downloadMarginMinutes: 1,
              reclaimMarginMinutes: 2,
              minRemainingCuThreshold: 0.8,
              expectedTotalEpochs: 6,
              heartbeatIntervalMs: 50,
              inputs: h.assets,
            },
          ],
        },
        HEADLESS_HOST,
      );
      assert.equal(cuPlan.plan!.canDispatch, true);

      const cuSubmit = await h.service.submitJob(
        {
          projectId: h.projectId,
          planId: cuPlan.plan!.planId,
          policyVersion,
          requestKey: "t10-ac1-cu-proactive",
        },
        HEADLESS_HOST,
      );
      assert.equal(cuSubmit.isError, false);
      const monCu = cuSubmit.result!.job.steps[0]!.colabLongJob!;
      assert.equal(h.longDriver.stats.proactiveCuStops, 1);
      assert.equal(monCu.stopTriggerReason, "cu_threshold_proactive_save");
      assert.equal(monCu.trainingReportKind, "interrupted_checkpoint_recovered");
      assert.equal(monCu.releaseEvidence?.verified, true);
      assert.ok(monCu.latestCheckpoint?.digestMatched, "Expected verified checkpoint saved on CU threshold");
      assert.equal(readFakeState(h.stateFile).unrelatedSessionsStopped, 0);
    } finally {
      h.cleanup();
    }
  });
});

describe("T10 AC2: Real-Time Supervision View, Pause Preserves Running Supervision, & Manual Early-Stop Risk Confirmation", () => {
  it("keeps running Colab long-job supervision & scheduled release active during pause_project/pause_job while blocking downstream step", async () => {
    const h = await setupLongJobHarness({ heartbeatIntervalMs: 60 });
    try {
      const { policyVersion, pyScriptId } = await h.setupVerifiedPolicy();

      writeFakeState(
        h.stateFile,
        createInitialFakeState({
          behaviors: {
            longJob: {
              enabled: true,
              totalEpochs: 4,
              stepsPerEpoch: 15,
              epochDelayMs: 300,
              checkpointEveryEpochs: 1,
              cuPerEpoch: 0.03,
            },
          },
        }),
      );

      const plan = await h.service.previewPlan(
        {
          projectId: h.projectId,
          goal: "暂停不中断已有长任务监管",
          steps: [
            {
              stepId: "s_long_1",
              title: "Colab 长任务试跑",
              platform: "colab",
              action: "colab:run_script",
              executionChannel: "colab_cli",
              colabJobMode: "long_smoke_trial",
              scriptId: pyScriptId,
              hardware: "t4",
              maxDurationMinutes: 15,
              cuRateUpperBound: 2.0,
              expectedTotalEpochs: 3,
              heartbeatIntervalMs: 60,
              inputs: h.assets,
            },
            {
              stepId: "s_downstream_2",
              title: "后续待派发模拟步骤",
              platform: "flow",
              action: "flow:generate_image",
              dependsOn: ["s_long_1"],
              count: 1,
              creditPool: "daily_flow_credits",
              creditsPerItemUpperBound: 1,
            },
          ],
        },
        HEADLESS_HOST,
      );
      assert.equal(plan.plan!.canDispatch, true);

      const sub = await h.service.submitJob(
        {
          projectId: h.projectId,
          planId: plan.plan!.planId,
          policyVersion,
          requestKey: "t10-ac2-pause-preserves-supervision",
          dispatchMode: "async",
        },
        HEADLESS_HOST,
      );
      const jobId = sub.result!.job.jobId;

      // Wait until long job is running and has progress/logs
      const runningNow = await waitForCondition(() => {
        const j = h.service.workerEngine.loadJobDetail(h.projectId, jobId);
        return Boolean(
          j?.steps[0]?.colabLongJob &&
            j.steps[0].colabLongJob.supervisionState === "running" &&
            j.steps[0].colabLongJob.currentEpoch >= 1,
        );
      });
      assert.equal(runningNow, true, "Expected long job to be actively running");

      // Trigger pause_project WHILE step 1 is running!
      const snapBeforePause = await h.service.getStatus({ projectId: h.projectId }, HEADLESS_HOST);
      const pauseRes = await h.service.controlJobOrProject(
        {
          action: "pause_project",
          projectId: h.projectId,
          expectedVersion: snapBeforePause.snapshot.tasks.projectControl.controlVersion,
          reason: "暂停新派发，验证已有长任务继续监管并按时释放",
        },
        "panel",
        HEADLESS_HOST,
      );
      assert.equal(pauseRes.isError, false);

      // Wait for step 1 to finish its full supervision loop & release cleanly!
      await h.service.workerEngine.awaitJobIdle(jobId, 8000);

      const finalJob = h.service.workerEngine.loadJobDetail(h.projectId, jobId)!;
      // Step 1 MUST have completed all 3 epochs, verified checkpoint & verified release!
      assert.equal(finalJob.steps[0]!.status, "completed");
      assert.equal(finalJob.steps[0]!.colabLongJob?.trainingReportKind, "smoke_trial_passed");
      assert.equal(finalJob.steps[0]!.colabLongJob?.releaseEvidence?.verified, true);
      assert.ok(
        finalJob.steps[0]!.colabLongJob?.pausePreservesSupervisionNote?.includes("继续保持心跳监控"),
        "Expected pause-preserves-supervision reassurance note",
      );
      // Step 2 MUST NOT have been dispatched!
      assert.equal(finalJob.steps[1]!.status, "paused");
      assert.equal(finalJob.steps[1]!.attemptCount, 0);
      assert.equal(finalJob.status, "paused");
      assert.equal(readFakeState(h.stateFile).sessions.length, 2);

      // Verify same-source Chinese text output contains progress, log, checkpoint, stopDeadline, and report classification!
      const jobsOut = await h.service.listJobs({ projectId: h.projectId, jobId });
      const text = formatJobsResultAsText(jobsOut);
      assert.ok(text.includes("硬停止时限"));
      assert.ok(text.includes("训练试跑通过"));
    } finally {
      h.cleanup();
    }
  });

  it("prompts target self-owned runtime & unsaved progress risk since last checkpoint on early_stop_runtime, then rescues checkpoint & releases ONLY Hub-owned instance after confirmation", async () => {
    const h = await setupLongJobHarness({ heartbeatIntervalMs: 60, gracefulSaveWindowMs: 1000 });
    try {
      const { policyVersion, pyScriptId } = await h.setupVerifiedPolicy();

      writeFakeState(
        h.stateFile,
        createInitialFakeState({
          behaviors: {
            longJob: {
              enabled: true,
              totalEpochs: 5,
              stepsPerEpoch: 30,
              epochDelayMs: 320,
              checkpointEveryEpochs: 1,
              cuPerEpoch: 0.1,
              holdMsAfterEpochs: 4000,
            },
          },
        }),
      );

      const plan = await h.service.previewPlan(
        {
          projectId: h.projectId,
          goal: "手动提前停止风险提示与检查点抓取",
          steps: [
            {
              stepId: "s_early_stop",
              title: "可手动提前结束训练任务",
              platform: "colab",
              action: "colab:run_script",
              executionChannel: "colab_cli",
              colabJobMode: "long_full_training",
              scriptId: pyScriptId,
              hardware: "t4",
              maxDurationMinutes: 20,
              cuRateUpperBound: 2.0,
              expectedTotalEpochs: 5,
              heartbeatIntervalMs: 60,
              inputs: h.assets,
            },
          ],
        },
        HEADLESS_HOST,
      );

      const sub = await h.service.submitJob(
        {
          projectId: h.projectId,
          planId: plan.plan!.planId,
          policyVersion,
          requestKey: "t10-ac2-early-stop",
          dispatchMode: "async",
        },
        HEADLESS_HOST,
      );
      const jobId = sub.result!.job.jobId;

      // Wait until checkpoint 1 is archived AND epoch 2 has started (so there is concrete unsaved progress since ckpt_epoch_1!)
      const readyForEarlyStop = await waitForCondition(() => {
        const j = h.service.workerEngine.loadJobDetail(h.projectId, jobId);
        const mon = j?.steps[0]?.colabLongJob;
        return Boolean(
          j?.runtimes.length &&
            mon?.latestCheckpoint &&
            mon.currentEpoch >= 2,
        );
      }, 8000);
      assert.equal(readyForEarlyStop, true, "Expected epoch 1 checkpoint archived and epoch 2 in progress");

      const runningJob = h.service.workerEngine.loadJobDetail(h.projectId, jobId)!;
      const rt = runningJob.runtimes[0]!;
      assert.equal(rt.ownership, "hub_owned");

      // Step 1: Call early_stop_runtime WITHOUT confirmation -> MUST return CONFIRMATION_REQUIRED with target & unsaved progress!
      const unconfirmed = await h.service.controlJobOrProject(
        {
          action: "early_stop_runtime",
          projectId: h.projectId,
          jobId,
          runtimeId: rt.runtimeId,
          expectedVersion: rt.controlVersion,
        },
        "panel",
        HEADLESS_HOST,
      );
      assert.equal(unconfirmed.isError, true);
      assert.equal(unconfirmed.error!.code, HUB_ERROR_CODES.CONFIRMATION_REQUIRED);
      const conf = unconfirmed.result!.earlyStopConfirmation!;
      assert.equal(conf.runtimeId, rt.runtimeId);
      assert.equal(conf.sessionName, rt.sessionName);
      assert.ok(
        conf.checkpointNote.includes("ckpt_epoch_1.json") ||
          conf.unsavedFiles.some((f) => f.includes("ckpt_epoch_1.json")),
        `Expected unsaved risk prompt referencing last archived checkpoint, got: ${conf.checkpointNote} / ${conf.unsavedFiles.join("; ")}`,
      );

      // Step 2: Confirm with exact target runtimeId & confirmUnsavedDataLoss=true
      const confirmed = await h.service.controlJobOrProject(
        {
          action: "early_stop_runtime",
          projectId: h.projectId,
          jobId,
          runtimeId: rt.runtimeId,
          expectedVersion: rt.controlVersion,
          confirmedTargetRuntimeId: rt.runtimeId,
          confirmUnsavedDataLoss: true,
          reason: "用户确认提前结束并抓取最后可用检查点",
        },
        "panel",
        HEADLESS_HOST,
      );
      assert.equal(confirmed.isError, false, `Early stop failed: ${confirmed.error?.message}`);
      await h.service.workerEngine.awaitJobIdle(jobId, 8000);

      const afterStop = h.service.workerEngine.loadJobDetail(h.projectId, jobId)!;
      assert.equal(afterStop.status, "cancelled");
      assert.equal(afterStop.runtimes[0]!.status, "stopped_early");
      assert.equal(afterStop.steps[0]!.colabLongJob?.trainingReportKind, "interrupted_checkpoint_recovered");
      assert.equal(afterStop.steps[0]!.colabLongJob?.releaseEvidence?.verified, true);
      assert.ok(afterStop.artifacts.some((a) => a.kind === "checkpoint"));
      assert.ok(afterStop.artifacts.some((a) => a.kind === "training_report"));
      assert.equal(readFakeState(h.stateFile).unrelatedSessionsStopped, 0);
      assert.equal(readFakeState(h.stateFile).sessions.length, 2);
    } finally {
      h.cleanup();
    }
  });
});

describe("T10 AC3: Four-Fault Injection Recovery & Bounded-Teardown Iron Law", () => {
  it("handles transient network drop (reconnects same VM) AND sustained heartbeat loss with persistent RELEASE_PENDING alert & cleanup protection", async () => {
    const h = await setupLongJobHarness({
      heartbeatIntervalMs: 50,
      maxHeartbeatRetries: 2,
    });
    try {
      const { policyVersion, pyScriptId } = await h.setupVerifiedPolicy();

      // Part 1: Transient 1-tick network drop -> reconnects same original VM, completes cleanly!
      writeFakeState(
        h.stateFile,
        createInitialFakeState({
          behaviors: {
            longJob: {
              enabled: true,
              totalEpochs: 3,
              stepsPerEpoch: 10,
              epochDelayMs: 140,
              checkpointEveryEpochs: 1,
              triggerSessionsFailAtEpoch: 1,
              sessionsFailCount: 1,
            },
          },
        }),
      );

      const p1 = await h.service.previewPlan(
        {
          projectId: h.projectId,
          goal: "瞬断重连同一实例",
          steps: [
            {
              stepId: "s_net_recover",
              title: "网络瞬断重连试跑",
              platform: "colab",
              action: "colab:run_script",
              executionChannel: "colab_cli",
              colabJobMode: "long_smoke_trial",
              scriptId: pyScriptId,
              hardware: "t4",
              maxDurationMinutes: 15,
              cuRateUpperBound: 2.0,
              expectedTotalEpochs: 3,
              heartbeatIntervalMs: 50,
              inputs: h.assets,
            },
          ],
        },
        HEADLESS_HOST,
      );
      const r1 = await h.service.submitJob(
        {
          projectId: h.projectId,
          planId: p1.plan!.planId,
          policyVersion,
          requestKey: "t10-ac3-transient-net",
        },
        HEADLESS_HOST,
      );
      assert.equal(r1.result!.job.status, "completed");
      assert.equal(h.longDriver.stats.newCalls, 1);
      assert.ok(h.longDriver.stats.heartbeatReconnects >= 1);
      assert.equal(r1.result!.job.steps[0]!.colabLongJob?.releaseEvidence?.verified, true);

      // Part 2: Sustained network drop + stop/sessions failure -> persistent RELEASE_PENDING & protected from cleanup!
      writeFakeState(
        h.stateFile,
        createInitialFakeState({
          behaviors: {
            stopFailExitCode: 1,
            longJob: {
              enabled: true,
              totalEpochs: 4,
              stepsPerEpoch: 10,
              epochDelayMs: 220,
              checkpointEveryEpochs: 1,
              triggerSessionsFailAtEpoch: 1,
              sessionsFailPermanentOnTrigger: true,
            },
          },
        }),
      );

      const p2 = await h.service.previewPlan(
        {
          projectId: h.projectId,
          goal: "持续失联且停机未证实进入 RELEASE_PENDING",
          steps: [
            {
              stepId: "s_net_lost",
              title: "持续断网长任务",
              platform: "colab",
              action: "colab:run_script",
              executionChannel: "colab_cli",
              colabJobMode: "long_full_training",
              scriptId: pyScriptId,
              hardware: "t4",
              maxDurationMinutes: 15,
              cuRateUpperBound: 2.0,
              expectedTotalEpochs: 4,
              heartbeatIntervalMs: 50,
              inputs: h.assets,
            },
          ],
        },
        HEADLESS_HOST,
      );
      const r2 = await h.service.submitJob(
        {
          projectId: h.projectId,
          planId: p2.plan!.planId,
          policyVersion,
          requestKey: "t10-ac3-sustained-net-drop",
        },
        HEADLESS_HOST,
      );
      const job2 = r2.result!.job;
      assert.equal(job2.status, "reconciling", "MUST NOT mark completed when release unconfirmed!");
      assert.equal(job2.blockedCode, HUB_ERROR_CODES.RELEASE_PENDING);
      assert.equal(job2.steps[0]!.colabLongJob?.supervisionState, "release_pending");
      assert.ok(h.longDriver.stats.heartbeatLossTeardowns >= 1);

      // Verify cleanup preview PROTECTS this RELEASE_PENDING long job!
      const cleanupPrev = await h.service.handleDiagnostics(
        { action: "preview_cleanup", projectId: h.projectId },
        HEADLESS_HOST,
      );
      assert.equal(cleanupPrev.isError, false);
      assert.ok(
        cleanupPrev.previewResult!.protectedItems.unreleasedResources.length >= 1,
        "RELEASE_PENDING long job MUST be protected from history cleanup",
      );
      assert.ok(
        !cleanupPrev.previewResult!.cleanable.completedJobs.some((j) => j.jobId === job2.jobId),
        "RELEASE_PENDING long job MUST NOT appear in cleanable completedJobs",
      );
    } finally {
      h.cleanup();
    }
  });

  it("handles system sleep / wall-clock jump by checking backend sessions FIRST on wake, rescuing checkpoint, and releasing VM without double-provisioning", async () => {
    const h = await setupLongJobHarness({
      heartbeatIntervalMs: 50,
      sleepJumpThresholdMs: 30_000,
    });
    try {
      const { policyVersion, pyScriptId } = await h.setupVerifiedPolicy();

      writeFakeState(
        h.stateFile,
        createInitialFakeState({
          behaviors: {
            longJob: {
              enabled: true,
              totalEpochs: 6,
              stepsPerEpoch: 20,
              epochDelayMs: 260,
              checkpointEveryEpochs: 1,
              cuPerEpoch: 0.01,
              holdMsAfterEpochs: 4000,
            },
          },
        }),
      );

      const plan = await h.service.previewPlan(
        {
          projectId: h.projectId,
          goal: "系统休眠与时钟大幅跳变恢复",
          steps: [
            {
              stepId: "s_sleep_jump",
              title: "休眠时钟跳变测试任务",
              platform: "colab",
              action: "colab:run_script",
              executionChannel: "colab_cli",
              colabJobMode: "long_full_training",
              scriptId: pyScriptId,
              hardware: "t4",
              maxDurationMinutes: 15,
              cuRateUpperBound: 2.0,
              expectedTotalEpochs: 6,
              heartbeatIntervalMs: 50,
              inputs: h.assets,
            },
          ],
        },
        HEADLESS_HOST,
      );

      const sub = await h.service.submitJob(
        {
          projectId: h.projectId,
          planId: plan.plan!.planId,
          policyVersion,
          requestKey: "t10-ac3-sleep-jump",
          dispatchMode: "async",
        },
        HEADLESS_HOST,
      );
      const jobId = sub.result!.job.jobId;

      const sawCkpt1 = await waitForCondition(() => {
        const j = h.service.workerEngine.loadJobDetail(h.projectId, jobId);
        return Boolean(j?.steps[0]?.colabLongJob?.latestCheckpoint);
      });
      assert.equal(sawCkpt1, true);

      // Inject +25 minute Windows sleep / wall-clock jump past stopDeadline (15m)!
      h.advanceClockMs(25 * 60_000);

      await h.service.workerEngine.awaitJobIdle(jobId, 8000);

      const done = h.service.workerEngine.loadJobDetail(h.projectId, jobId)!;
      const mon = done.steps[0]!.colabLongJob!;
      assert.equal(h.longDriver.stats.clockJumpWakeChecks, 1);
      assert.equal(h.longDriver.stats.newCalls, 1, "MUST NEVER create a second VM on sleep wake!");
      assert.equal(mon.clockJumpDetected, true);
      assert.equal(mon.stopTriggerReason, "sleep_clock_jump");
      assert.equal(mon.trainingReportKind, "interrupted_checkpoint_recovered");
      assert.equal(mon.releaseEvidence?.verified, true);
      assert.ok(mon.latestCheckpoint?.digestMatched, "Expected rescued verified checkpoint");
      assert.equal(readFakeState(h.stateFile).sessions.length, 2);
      assert.equal(readFakeState(h.stateFile).unrelatedSessionsStopped, 0);
    } finally {
      h.cleanup();
    }
  });

  it("enforces IRON LAW: disk_full (ENOSPC) and persistent download failure preserve prior valid checkpoint and UNCONDITIONALLY stop & verify runtime within bounded window", async () => {
    const h = await setupLongJobHarness({
      heartbeatIntervalMs: 50,
      boundedDownloadWindowMs: 800,
      maxDownloadRetries: 1,
    });
    try {
      const { policyVersion, pyScriptId } = await h.setupVerifiedPolicy();

      // Case 1: Checkpoint 1 downloads cleanly, Checkpoint 2 hits ENOSPC (disk_full)!
      writeFakeState(
        h.stateFile,
        createInitialFakeState({
          behaviors: {
            downloadDiskFullAfterN: 1,
            longJob: {
              enabled: true,
              totalEpochs: 4,
              stepsPerEpoch: 20,
              epochDelayMs: 140,
              checkpointEveryEpochs: 1,
            },
          },
        }),
      );

      const pDisk = await h.service.previewPlan(
        {
          projectId: h.projectId,
          goal: "磁盘不足受限回收铁律测试",
          steps: [
            {
              stepId: "s_disk_full",
              title: "磁盘不足检查点下载任务",
              platform: "colab",
              action: "colab:run_script",
              executionChannel: "colab_cli",
              colabJobMode: "long_full_training",
              scriptId: pyScriptId,
              hardware: "t4",
              maxDurationMinutes: 15,
              cuRateUpperBound: 2.0,
              expectedTotalEpochs: 4,
              heartbeatIntervalMs: 50,
              allowOptionalDriveArchive: true,
              inputs: h.assets,
            },
          ],
        },
        HEADLESS_HOST,
      );

      const t0 = Date.now();
      const subDisk = await h.service.submitJob(
        {
          projectId: h.projectId,
          planId: pDisk.plan!.planId,
          policyVersion,
          requestKey: "t10-ac3-disk-full-bounded",
        },
        HEADLESS_HOST,
      );
      const elapsedWallMs = Date.now() - t0;

      const diskJob = subDisk.result!.job;
      const mon = diskJob.steps[0]!.colabLongJob!;
      assert.equal(mon.downloadFailureBoundedTeardown, true);
      assert.equal(mon.trainingReportKind, "interrupted_checkpoint_recovered");
      assert.equal(mon.releaseEvidence?.verified, true, "VM MUST be stopped & verified on disk_full!");
      assert.ok(elapsedWallMs < 10_000, `Expected bounded teardown, took ${elapsedWallMs}ms`);
      assert.equal(readFakeState(h.stateFile).sessions.length, 2, "Zero Hub-owned VMs may linger!");
      assert.equal(readFakeState(h.stateFile).unrelatedSessionsStopped, 0);

      // Verify Checkpoint 1 remained archived & verified while Checkpoint 2 recorded disk_full!
      const verifiedCkpts = mon.checkpoints.filter((c) => c.archiveStatus === "archived_verified");
      const diskFullCkpts = mon.checkpoints.filter((c) => c.archiveStatus === "disk_full");
      assert.ok(verifiedCkpts.length >= 1, "Prior valid checkpoint 1 MUST be preserved!");
      assert.ok(diskFullCkpts.length >= 1, "Failed checkpoint 2 MUST record disk_full diagnostics!");
      const ckpt1Art = diskJob.artifacts.find((a) => a.kind === "checkpoint");
      assert.ok(ckpt1Art, "Preserved checkpoint artifact MUST be present in job_artifacts");
      const ckpt1DiskPath = path.join(h.wsA, ...ckpt1Art.relativePath.split("/"));
      assert.ok(fs.existsSync(ckpt1DiskPath), "Preserved checkpoint 1 MUST exist on disk");
      assert.equal(sha256File(ckpt1DiskPath), ckpt1Art.sha256);
    } finally {
      h.cleanup();
    }
  });

  it("handles cold restart reconciliation: queries backend sessions FIRST, stops expired VM or keeps persistent RELEASE_PENDING alert until confirmed released", async () => {
    const h = await setupLongJobHarness({ heartbeatIntervalMs: 50 });
    try {
      const { policyVersion, pyScriptId } = await h.setupVerifiedPolicy();

      // Seed a simulated crashed-in-flight long job directly in DB + fake backend sessions
      // First run a quick normal plan to have a valid plan & job row, OR submit an async job and simulate crash state!
      writeFakeState(
        h.stateFile,
        createInitialFakeState({
          behaviors: {
            stopLeavesRuntimeAlive: true, // Simulate stop failing to release on backend!
            longJob: {
              enabled: true,
              totalEpochs: 2,
              stepsPerEpoch: 10,
              epochDelayMs: 100,
              checkpointEveryEpochs: 1,
            },
          },
        }),
      );

      const plan = await h.service.previewPlan(
        {
          projectId: h.projectId,
          goal: "进程重启对账与待释放持久化",
          steps: [
            {
              stepId: "s_restart",
              title: "重启恢复长任务",
              platform: "colab",
              action: "colab:run_script",
              executionChannel: "colab_cli",
              colabJobMode: "long_smoke_trial",
              scriptId: pyScriptId,
              hardware: "t4",
              maxDurationMinutes: 15,
              cuRateUpperBound: 2.0,
              expectedTotalEpochs: 2,
              heartbeatIntervalMs: 50,
              inputs: h.assets,
            },
          ],
        },
        HEADLESS_HOST,
      );

      const sub = await h.service.submitJob(
        {
          projectId: h.projectId,
          planId: plan.plan!.planId,
          policyVersion,
          requestKey: "t10-ac3-restart-release-pending",
        },
        HEADLESS_HOST,
      );
      const jobId = sub.result!.job.jobId;
      assert.equal(sub.result!.job.status, "reconciling");
      assert.equal(sub.result!.job.blockedCode, HUB_ERROR_CODES.RELEASE_PENDING);

      // Simulate COLD RESTART: close first service & DB, open brand-new instances on SAME dataDir!
      h.service.close();
      h.db.close();

      const fakeEnv = { ...process.env, FAKE_COLAB_STATE_FILE: h.stateFile };
      const db2 = new HubDatabase(h.dataDir);
      const ledger2 = new ColabRuntimeLedger(db2);
      const policy2 = new PolicyEngine({ db: db2 });
      const roRunner2 = new ProcessColabExecRunner({
        locateOptions: { explicitExecutablePath: fakeCliScriptPath },
        env: fakeEnv,
        readOnlyStrict: true,
      });
      const execRunner2 = new ProcessColabExecRunner({
        locateOptions: { explicitExecutablePath: fakeCliScriptPath },
        env: fakeEnv,
        readOnlyStrict: false,
      });
      const longDriver2 = new ColabLongJobDriver({
        db: db2,
        policyEngine: policy2,
        runtimeLedger: ledger2,
        runner: execRunner2,
        stagingRootDir: path.join(h.dataDir, "colab-long-staging"),
        targetPlatform: "win32",
        controlTimeoutMs: 3000,
        stopTimeoutMs: 3000,
      });
      const shortDriver2 = new ColabShortJobDriver({
        db: db2,
        policyEngine: policy2,
        runtimeLedger: ledger2,
        runner: execRunner2,
        stagingRootDir: path.join(h.dataDir, "colab-staging"),
        targetPlatform: "win32",
      });
      const service2 = new HubService({
        db: db2,
        adapters: new AdapterRegistry([
          new ColabReadOnlyAdapter({
            runner: roRunner2,
            ownedRuntimeLookup: ledger2.asOwnedRuntimeLookup(),
            freshTtlMs: 0,
          }),
          createFlowAdapter({ env: {} }),
          createAiStudioAdapter(),
        ]),
        policyEngine: policy2,
        stepDriver: new CompositeStepDriver({
          fallback: new SimulatedStepDriver(),
          drivers: {
            colab: new ColabCombinedStepDriver({
              shortDriver: shortDriver2,
              longDriver: longDriver2,
              runtimeLedger: ledger2,
            }),
          },
          shouldRoute: ({ platform, step }) =>
            platform === "colab" && step?.action === "colab:run_script",
        }),
        colabRuntimeLedger: ledger2,
      });

      try {
        // Restart reconcile #1 while backend STILL shows runtime alive -> MUST keep RELEASE_PENDING!
        const rec1 = await service2.reconcileOnStartup();
        assert.ok(rec1.reconciledAttempts >= 1);
        assert.equal(longDriver2.stats.restartReconcileChecks, 1);
        assert.equal(longDriver2.stats.newCalls, 0, "Restart reconcile MUST NEVER create new VM!");

        const afterRec1 = service2.workerEngine.loadJobDetail(h.projectId, jobId)!;
        assert.equal(afterRec1.status, "reconciling");
        assert.equal(afterRec1.blockedCode, HUB_ERROR_CODES.RELEASE_PENDING);

        const snap1 = await service2.getStatus({ projectId: h.projectId, refresh: true }, HEADLESS_HOST);
        const colabCard1 = snap1.snapshot.platforms.find((p) => p.id === "colab")!;
        assert.ok(colabCard1.colabReleasePendingAlerts && colabCard1.colabReleasePendingAlerts.length === 1);

        // Now allow backend stop to succeed, then call manual reconcile -> clears RELEASE_PENDING & preserves checkpoints!
        const st = readFakeState(h.stateFile);
        st.behaviors.stopLeavesRuntimeAlive = false;
        writeFakeState(h.stateFile, st);

        const rec2 = await service2.controlJobOrProject(
          { action: "reconcile", projectId: h.projectId, jobId },
          "panel",
          HEADLESS_HOST,
        );
        assert.equal(rec2.isError, false);
        const afterRec2 = service2.workerEngine.loadJobDetail(h.projectId, jobId)!;
        assert.equal(afterRec2.status, "completed");
        assert.equal(afterRec2.steps[0]!.colabLongJob?.releaseEvidence?.verified, true);
        assert.equal(readFakeState(h.stateFile).sessions.length, 2);
      } finally {
        service2.close();
        db2.close();
      }
    } finally {
      fs.rmSync(h.rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});

describe("T10 AC4: Three-State Delivery Reports, Checkpoint SHA-256 Comparison & Backend Release Evidence", () => {
  it("clearly distinguishes smoke_trial_passed (.ipynb, with anti-overclaim disclaimer), full_training_completed, and corrupted-digest rejection while verifying disk SHA-256 and backend release evidence", async () => {
    const h = await setupLongJobHarness({ heartbeatIntervalMs: 50 });
    try {
      const { policyVersion, pyScriptId, ipynbScriptId } = await h.setupVerifiedPolicy();

      // 1. Smoke trial with `.ipynb` Notebook template -> `smoke_trial_passed` ("训练试跑通过")
      writeFakeState(
        h.stateFile,
        createInitialFakeState({
          behaviors: {
            longJob: {
              enabled: true,
              totalEpochs: 2,
              stepsPerEpoch: 10,
              epochDelayMs: 90,
              checkpointEveryEpochs: 1,
            },
          },
        }),
      );

      const smokePlan = await h.service.previewPlan(
        {
          projectId: h.projectId,
          goal: "Notebook 模板训练试跑",
          steps: [
            {
              stepId: "s_smoke_nb",
              title: "Notebook 试跑检查",
              platform: "colab",
              action: "colab:run_script",
              executionChannel: "colab_cli",
              colabJobMode: "long_smoke_trial",
              templateKind: "notebook_ipynb",
              scriptId: ipynbScriptId,
              hardware: "t4",
              maxDurationMinutes: 15,
              cuRateUpperBound: 2.0,
              expectedTotalEpochs: 2,
              heartbeatIntervalMs: 50,
              inputs: h.assets,
              requiredInputsCount: 4,
            },
          ],
        },
        HEADLESS_HOST,
      );
      const smokeSub = await h.service.submitJob(
        {
          projectId: h.projectId,
          planId: smokePlan.plan!.planId,
          policyVersion,
          requestKey: "t10-ac4-smoke-nb",
        },
        HEADLESS_HOST,
      );
      assert.equal(smokeSub.isError, false);
      const smokeJob = smokeSub.result!.job;
      const smokeMon = smokeJob.steps[0]!.colabLongJob!;
      assert.equal(smokeMon.templateKind, "notebook_ipynb");
      assert.equal(smokeMon.trainingReportKind, "smoke_trial_passed");
      assert.equal(smokeMon.trainingReportKindLabel, "训练试跑通过");
      assert.ok(
        smokeMon.trainingReportDisclaimer?.includes("绝不据此推断完整训练收敛效果或最终成品质量"),
        "Smoke trial MUST carry explicit anti-overclaim disclaimer!",
      );
      assert.equal(smokeMon.releaseEvidence?.verified, true);
      assert.equal(smokeMon.checkpoints.length, 2);
      assert.ok(smokeMon.checkpoints.every((c) => c.digestMatched && c.remoteSha256 === c.localSha256));

      // Verify actual report JSON on disk!
      const smokeReportArt = smokeJob.artifacts.find((a) => a.kind === "training_report")!;
      const smokeReportDiskPath = path.join(h.wsA, ...smokeReportArt.relativePath.split("/"));
      assert.ok(fs.existsSync(smokeReportDiskPath));
      assert.equal(sha256File(smokeReportDiskPath), smokeReportArt.sha256);
      const smokeReportJson = JSON.parse(fs.readFileSync(smokeReportDiskPath, "utf-8"));
      assert.equal(smokeReportJson.trainingReportKind, "smoke_trial_passed");
      assert.equal(smokeReportJson.trainingReportKindLabel, "训练试跑通过");
      assert.equal(smokeReportJson.releaseEvidence.verified, true);
      assert.equal(smokeReportJson.checkpointDigestSummary.digestMatchedCount, 2);

      // Verify text output desensitization (zero secrets/emails/paths)
      const smokeText = formatSubmitResultAsText(smokeSub);
      const snapText = formatSnapshotAsText(smokeSub.snapshot);
      assert.deepEqual(detectSensitivePatterns(smokeText), []);
      assert.deepEqual(detectSensitivePatterns(snapText), []);
      assert.ok(smokeText.includes("训练试跑通过"));

      // 2. Full training completed -> `full_training_completed` ("完整训练完成")
      const fullPlan = await h.service.previewPlan(
        {
          projectId: h.projectId,
          goal: "完整受控周期训练",
          steps: [
            {
              stepId: "s_full_train",
              title: "完整受控训练任务",
              platform: "colab",
              action: "colab:run_script",
              executionChannel: "colab_cli",
              colabJobMode: "long_full_training",
              scriptId: pyScriptId,
              hardware: "t4",
              maxDurationMinutes: 20,
              cuRateUpperBound: 2.0,
              expectedTotalEpochs: 2,
              heartbeatIntervalMs: 50,
              inputs: h.assets,
            },
          ],
        },
        HEADLESS_HOST,
      );
      const fullSub = await h.service.submitJob(
        {
          projectId: h.projectId,
          planId: fullPlan.plan!.planId,
          policyVersion,
          requestKey: "t10-ac4-full-train",
        },
        HEADLESS_HOST,
      );
      const fullJob = fullSub.result!.job;
      assert.equal(fullJob.steps[0]!.colabLongJob?.trainingReportKind, "full_training_completed");
      assert.equal(fullJob.steps[0]!.colabLongJob?.trainingReportKindLabel, "完整训练完成");
      assert.equal(fullJob.steps[0]!.colabLongJob?.releaseEvidence?.verified, true);

      // 3. Corrupted checkpoint transfer -> SHA-256 mismatch detected (`digestMatched=false`, `archiveStatus=corrupted`) + bounded teardown!
      writeFakeState(
        h.stateFile,
        createInitialFakeState({
          behaviors: {
            downloadCorruptAlways: true,
            longJob: {
              enabled: true,
              totalEpochs: 2,
              stepsPerEpoch: 10,
              epochDelayMs: 90,
              checkpointEveryEpochs: 1,
            },
          },
        }),
      );
      const corruptSub = await h.service.submitJob(
        {
          projectId: h.projectId,
          planId: fullPlan.plan!.planId,
          policyVersion,
          requestKey: "t10-ac4-corrupt-ckpt",
        },
        HEADLESS_HOST,
      );
      const corruptMon = corruptSub.result!.job.steps[0]!.colabLongJob!;
      assert.ok(corruptMon.checkpoints.some((c) => c.archiveStatus === "corrupted" && !c.digestMatched));
      assert.equal(corruptMon.releaseEvidence?.verified, true, "Even on corrupted checkpoint, VM MUST stop & verify!");
      assert.equal(corruptMon.trainingReportKind, "interrupted_checkpoint_recovered");
    } finally {
      h.cleanup();
    }
  });
});
