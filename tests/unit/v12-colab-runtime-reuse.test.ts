import { execFile } from "node:child_process";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  ColabCombinedStepDriver,
  ColabLongJobDriver,
  ColabRuntimeHandoffLedger,
  ColabRuntimeLedger,
  ColabRuntimeReuseDriver,
  ColabShortJobDriver,
  ColabStandaloneRuntimeDriver,
  ColabStandaloneRuntimeLedger,
  ColabStartEligibilityEvaluator,
  ProcessColabExecRunner,
  probeColabRuntimeControlCapabilities,
  recordControlledVerificationEvidenceForTest,
} from "../../src/adapters/index.js";
import { parseColabWhoamiOutput } from "../../src/adapters/colab/parser.js";
import { PolicyEngine } from "../../src/policy/index.js";
import { HUB_ERROR_CODES } from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const fakeCliPath = path.join(repoRoot, "tests", "fixtures", "fake-colab-cli.mjs");

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeJson(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), "utf-8");
}

function readJson(filePath: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(filePath, "utf-8")) as Record<string, unknown>;
}

function approvePolicyWithScripts(params: {
  policyEngine: PolicyEngine;
  projectId: string;
  alias: string;
  scripts: Array<{ path: string; label: string }>;
}): string[] {
  const res = params.policyEngine.handlePolicyRequest(
    {
      action: "propose",
      projectId: params.projectId,
      reason: "V12 unit test policy approval",
      changes: {
        accountAlias: params.alias,
        allowedPlatforms: ["colab"],
        allowedActions: ["colab:inspect", "colab:provision_runtime", "colab:run_script"],
        addApprovedScripts: params.scripts.map((s) => ({
          path: s.path,
          label: s.label,
          platform: "colab",
        })),
        colab: {
          cu: { accountCycleLimit: 50, projectLimit: 50, taskLimit: 20, safetyMargin: 0.5 },
          durationMinutes: {
            accountCycleLimit: 240,
            projectLimit: 240,
            taskLimit: 60,
            safetyMargin: 0,
          },
          maxConcurrentRuntimes: 2,
          allowedHardware: ["cpu", "t4", "l4"],
          windowsExecutionVerified: true,
          minReclaimMarginMinutes: 2,
        },
      },
    },
    "agent",
  );
  assert.ok(res.proposal, "proposal should be created");
  params.policyEngine.confirmPolicyProposal({
    projectId: params.projectId,
    proposalId: res.proposal.proposalId,
    basePolicyVersion: res.policyVersion,
    decision: "approve",
    challengeToken: res.proposal.challengeToken,
  });
  const stored = params.policyEngine.getStoredPolicyState(params.projectId);
  return params.scripts.map((req) => {
    const found = stored.approvedScripts.find((s) => s.label === req.label);
    assert.ok(found, `expected approved script ${req.label}`);
    return found.scriptId;
  });
}

async function setupEnv(options?: {
  capabilities?: { supportsInterrupt?: boolean; supportsRestartKernel?: boolean };
  behaviors?: Record<string, unknown>;
}) {
  const tmpRoot = createTempDir("ai-hub-v12-unit-");
  const stateFile = path.join(tmpRoot, "fake-colab-state.json");
  const pyScript = path.join(tmpRoot, "analyze.py");
  const ipynbScript = path.join(tmpRoot, "notebook.ipynb");
  fs.writeFileSync(pyScript, "print('hello from v12 py')\n", "utf-8");
  fs.writeFileSync(
    ipynbScript,
    JSON.stringify({
      nbformat: 4,
      nbformat_minor: 5,
      metadata: {},
      cells: [{ cell_type: "code", source: ["print('hello from ipynb')"], metadata: {} }],
    }),
    "utf-8",
  );

  writeJson(stateFile, {
    version: "0.8.1",
    email: "v12.owner@example.test",
    authProvider: "oauth2",
    balanceCu: 80,
    burnRatePerActive: 1.96,
    execCuDeduction: 0.1,
    sessions: [],
    invocations: [],
    behaviors: options?.behaviors ?? {},
  });

  let nowMs = Date.parse("2026-12-29T08:00:00.000Z");
  const clock = () => new Date(nowMs);

  const db = new HubDatabase(path.join(tmpRoot, "data"));
  const proj = db.ensureGlobalToolboxProject();
  const runtimeLedger = new ColabRuntimeLedger(db);
  const standaloneLedger = new ColabStandaloneRuntimeLedger(db);
  const handoffLedger = new ColabRuntimeHandoffLedger(db);
  const policyEngine = new PolicyEngine({ db, clock });

  const runner = new ProcessColabExecRunner({
    locateOptions: { explicitExecutablePath: fakeCliPath },
    env: { ...process.env, FAKE_COLAB_STATE_FILE: stateFile },
  });

  const probeWhoami = await runner.exec(fakeCliPath, ["whoami"], { timeoutMs: 5000 });
  const parsedWhoami = parseColabWhoamiOutput(probeWhoami.stdout);
  assert.ok(parsedWhoami.ok);
  const tag = /#([0-9a-f]{4,6})/i.exec(parsedWhoami.data.maskedAccountAlias)?.[1] ?? "0000";
  const alias = `Colab主号 #${tag}`;

  const [pyScriptId, nbScriptId] = approvePolicyWithScripts({
    policyEngine,
    projectId: proj.projectId,
    alias,
    scripts: [
      { path: pyScript, label: "分析脚本.py" },
      { path: ipynbScript, label: "实验笔记本.ipynb" },
    ],
  });
  recordControlledVerificationEvidenceForTest(db, {
    projectId: proj.projectId,
    accountAlias: alias,
    executablePath: fakeCliPath,
    cliVersion: "0.8.1",
    verificationMode: "controlled_fake_cli",
    verifiedAt: clock().toISOString(),
  });
  const eligibilityEvaluator = new ColabStartEligibilityEvaluator({
    db,
    policyEngine,
    runner,
    allowControlledTestEvidence: true,
    clock,
  });

  const standaloneDriver = new ColabStandaloneRuntimeDriver({
    db,
    policyEngine,
    runtimeLedger,
    standaloneLedger,
    eligibilityEvaluator,
    runner,
    targetPlatform: "win32",
    controlTimeoutMs: 5000,
    provisionTimeoutMs: 5000,
    stopTimeoutMs: 5000,
    clock,
  });

  const reuseDriver = new ColabRuntimeReuseDriver({
    db,
    policyEngine,
    runtimeLedger,
    standaloneDriver,
    standaloneLedger,
    handoffLedger,
    runner,
    targetPlatform: "win32",
    controlTimeoutMs: 5000,
    transferTimeoutMs: 5000,
    execTimeoutMsOverride: 4000,
    capabilities: options?.capabilities,
    ...(options?.capabilities?.supportsRestartKernel
      ? {
          restartKernelExecutor: (exe, args, timeoutMs) =>
            new Promise((resolve) => {
              execFile(
                process.execPath,
                [exe, ...args],
                { env: { ...process.env, FAKE_COLAB_STATE_FILE: stateFile }, timeout: timeoutMs },
                (err, stdout, stderr) => {
                  resolve({
                    args: [...args],
                    stdout: String(stdout ?? ""),
                    stderr: String(stderr ?? ""),
                    exitCode: err ? (typeof (err as { code?: unknown }).code === "number" ? (err as { code: number }).code : 1) : 0,
                    timedOut: Boolean((err as { killed?: boolean } | null)?.killed),
                    durationMs: 10,
                  });
                },
              );
            }),
        }
      : {}),
    clock,
  });

  const launchManualRuntime = async (hardware: "cpu" | "t4" = "t4", maxDurationMinutes = 20) => {
    const res = await standaloneDriver.executeStep({
      jobId: "job_manual_launch",
      stepId: "s_launch",
      attemptId: `att_launch_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`,
      attemptNo: 1,
      idempotencyToken: `idem_launch_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`,
      projectId: proj.projectId,
      accountAlias: alias,
      outputDir: "AIHub/outputs",
      step: {
        stepId: "s_launch",
        title: "手动开机",
        platform: "colab",
        action: "colab:provision_runtime",
        hardware,
        maxDurationMinutes,
        reclaimMarginMinutes: 2,
        cuRateUpperBound: hardware === "t4" ? 1.96 : 0.07,
      },
      reservedCosts: [
        {
          platform: "colab",
          unitKey: "cu",
          unitLabel: "CU",
          scale: 100,
          minorUnits: 66,
          displayValue: "0.66 CU",
        },
        {
          platform: "colab",
          unitKey: "duration_minutes",
          unitLabel: "分钟",
          scale: 1,
          minorUnits: maxDurationMinutes,
          displayValue: `${maxDurationMinutes} 分钟`,
        },
      ],
    });
    assert.equal(res.outcome, "succeeded");
    const runtimes = standaloneLedger.listViewsForProject(proj.projectId, clock());
    const rt = runtimes.find((r) => r.status === "active");
    assert.ok(rt, "standalone runtime should be active");
    return rt;
  };

  return {
    tmpRoot,
    stateFile,
    pyScript,
    ipynbScript,
    pyScriptId: pyScriptId!,
    nbScriptId: nbScriptId!,
    proj,
    alias,
    db,
    policyEngine,
    runtimeLedger,
    standaloneLedger,
    handoffLedger,
    runner,
    standaloneDriver,
    reuseDriver,
    launchManualRuntime,
    advanceTimeMs: (ms: number) => {
      nowMs += ms;
    },
    clock,
    cleanup: () => {
      db.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    },
  };
}

describe("V12 (#32) Manual Colab runtime reuse & 3-verb control", () => {
  it("reuses active manual runtime for .py and .ipynb with zero colab new calls and honors keep_for_user original deadline vs release_after_run", async () => {
    const env = await setupEnv();
    try {
      const rt = await env.launchManualRuntime("t4", 20);
      const originalDeadline = rt.scheduledStopAt;
      const newCallsAfterLaunch = env.standaloneDriver.stats.newCalls;
      assert.equal(newCallsAfterLaunch, 1);

      // 1) Reuse with .py + keep_for_user -> zero new VM, original deadline UNCHANGED!
      const pyRes = await env.reuseDriver.executeStep({
        jobId: "job_reuse_py",
        stepId: "s_py",
        attemptId: "att_reuse_py_001",
        attemptNo: 1,
        idempotencyToken: "idem_reuse_py_001",
        projectId: env.proj.projectId,
        accountAlias: env.alias,
        outputDir: "AIHub/outputs",
        step: {
          stepId: "s_py",
          title: "复用运行 .py",
          platform: "colab",
          action: "colab:run_script",
          scriptId: env.pyScriptId,
          reuseRuntimeId: rt.runtimeId,
          postRunPolicy: "keep_for_user",
          hardware: "t4",
          maxDurationMinutes: 10,
          reclaimMarginMinutes: 2,
          cuRateUpperBound: 1.96,
        },
        reservedCosts: [
          {
            platform: "colab",
            unitKey: "cu",
            unitLabel: "CU",
            scale: 100,
            minorUnits: 33,
            displayValue: "0.33 CU",
          },
        ],
      });

      assert.equal(pyRes.outcome, "succeeded");
      assert.equal(env.reuseDriver.stats.newCalls, 0);
      assert.equal(env.standaloneDriver.stats.newCalls, 1);
      const afterPyRt = env.standaloneLedger.getByRuntimeId(rt.runtimeId)!;
      assert.equal(afterPyRt.status, "active");
      assert.equal(afterPyRt.scheduled_stop_at, originalDeadline);
      const pyHandoff = env.handoffLedger.getByJobAndStep("job_reuse_py", "s_py")!;
      assert.equal(pyHandoff.release_status, "kept_active");
      assert.equal(pyHandoff.task_result_status, "脚本已完成");

      // 2) Reuse with .ipynb + release_after_run -> zero new VM, backend release verified!
      const nbRes = await env.reuseDriver.executeStep({
        jobId: "job_reuse_nb",
        stepId: "s_nb",
        attemptId: "att_reuse_nb_001",
        attemptNo: 1,
        idempotencyToken: "idem_reuse_nb_001",
        projectId: env.proj.projectId,
        accountAlias: env.alias,
        outputDir: "AIHub/outputs",
        step: {
          stepId: "s_nb",
          title: "复用运行 .ipynb",
          platform: "colab",
          action: "colab:run_script",
          scriptId: env.nbScriptId,
          templateKind: "notebook_ipynb",
          reuseRuntimeId: rt.runtimeId,
          postRunPolicy: "release_after_run",
          hardware: "t4",
          maxDurationMinutes: 10,
          reclaimMarginMinutes: 2,
          cuRateUpperBound: 1.96,
        },
        reservedCosts: [
          {
            platform: "colab",
            unitKey: "cu",
            unitLabel: "CU",
            scale: 100,
            minorUnits: 33,
            displayValue: "0.33 CU",
          },
        ],
      });

      assert.equal(nbRes.outcome, "succeeded");
      assert.equal(env.reuseDriver.stats.newCalls, 0);
      assert.equal(env.standaloneDriver.stats.newCalls, 1);
      const afterNbRt = env.standaloneLedger.getByRuntimeId(rt.runtimeId)!;
      assert.equal(afterNbRt.status, "released_verified");
      const nbHandoff = env.handoffLedger.getByJobAndStep("job_reuse_nb", "s_nb")!;
      assert.equal(nbHandoff.template_kind, "notebook_ipynb");
      assert.equal(nbHandoff.release_status, "released_verified");
    } finally {
      env.cleanup();
    }
  });

  it("hard-blocks tampered script, missing runtime, hardware mismatch, and expired deadline with zero colab new calls", async () => {
    const env = await setupEnv();
    try {
      const rt = await env.launchManualRuntime("t4", 10);

      // Missing runtime
      const missingRes = await env.reuseDriver.executeStep({
        jobId: "job_missing",
        stepId: "s_miss",
        attemptId: "att_miss_01",
        attemptNo: 1,
        idempotencyToken: "idem_miss_01",
        projectId: env.proj.projectId,
        accountAlias: env.alias,
        outputDir: "AIHub/outputs",
        step: {
          stepId: "s_miss",
          title: "缺失实例",
          platform: "colab",
          action: "colab:run_script",
          scriptId: env.pyScriptId,
          reuseRuntimeId: "rt_colab_std_does_not_exist",
          postRunPolicy: "release_after_run",
        },
        reservedCosts: [],
      });
      assert.equal(missingRes.outcome, "failed_before_submit");
      assert.equal(missingRes.code, HUB_ERROR_CODES.RUNTIME_NOT_FOUND);

      // Hardware mismatch (requested cpu vs active t4)
      const hwMismatch = await env.reuseDriver.executeStep({
        jobId: "job_hw_mismatch",
        stepId: "s_hw",
        attemptId: "att_hw_01",
        attemptNo: 1,
        idempotencyToken: "idem_hw_01",
        projectId: env.proj.projectId,
        accountAlias: env.alias,
        outputDir: "AIHub/outputs",
        step: {
          stepId: "s_hw",
          title: "硬件不匹配",
          platform: "colab",
          action: "colab:run_script",
          scriptId: env.pyScriptId,
          reuseRuntimeId: rt.runtimeId,
          hardware: "cpu",
          postRunPolicy: "release_after_run",
        },
        reservedCosts: [],
      });
      assert.equal(hwMismatch.outcome, "failed_before_submit");
      assert.equal(hwMismatch.code, HUB_ERROR_CODES.AUTH_REQUIRED);

      // Tampered script -> SCRIPT_CHANGED
      fs.writeFileSync(env.pyScript, "print('tampered content!')\n", "utf-8");
      const tamperedRes = await env.reuseDriver.executeStep({
        jobId: "job_tampered",
        stepId: "s_tamp",
        attemptId: "att_tamp_01",
        attemptNo: 1,
        idempotencyToken: "idem_tamp_01",
        projectId: env.proj.projectId,
        accountAlias: env.alias,
        outputDir: "AIHub/outputs",
        step: {
          stepId: "s_tamp",
          title: "被篡改脚本",
          platform: "colab",
          action: "colab:run_script",
          scriptId: env.pyScriptId,
          reuseRuntimeId: rt.runtimeId,
          hardware: "t4",
          postRunPolicy: "release_after_run",
        },
        reservedCosts: [],
      });
      assert.equal(tamperedRes.outcome, "failed_before_submit");
      assert.equal(tamperedRes.code, HUB_ERROR_CODES.SCRIPT_CHANGED);

      // Expired original deadline -> BUDGET_BLOCKED (never extends!)
      env.advanceTimeMs(9 * 60_000);
      const expiredRes = await env.reuseDriver.executeStep({
        jobId: "job_expired",
        stepId: "s_exp",
        attemptId: "att_exp_01",
        attemptNo: 1,
        idempotencyToken: "idem_exp_01",
        projectId: env.proj.projectId,
        accountAlias: env.alias,
        outputDir: "AIHub/outputs",
        step: {
          stepId: "s_exp",
          title: "超出原期限",
          platform: "colab",
          action: "colab:run_script",
          scriptId: env.nbScriptId,
          reuseRuntimeId: rt.runtimeId,
          hardware: "t4",
          postRunPolicy: "keep_for_user",
        },
        reservedCosts: [],
      });
      assert.equal(expiredRes.outcome, "failed_before_submit");
      assert.equal(expiredRes.code, HUB_ERROR_CODES.BUDGET_BLOCKED);

      assert.equal(env.reuseDriver.stats.newCalls, 0);
      assert.equal(env.reuseDriver.stats.execCalls, 0);
      assert.equal(env.standaloneDriver.stats.newCalls, 1);
    } finally {
      env.cleanup();
    }
  });

  it("keeps task result status independent from RELEASE_PENDING billing risk when stop is unconfirmed", async () => {
    const env = await setupEnv({ behaviors: { stopLeavesRuntimeAlive: true } });
    try {
      const rt = await env.launchManualRuntime("t4", 20);
      const res = await env.reuseDriver.executeStep({
        jobId: "job_rel_pending",
        stepId: "s_rp",
        attemptId: "att_rp_01",
        attemptNo: 1,
        idempotencyToken: "idem_rp_01",
        projectId: env.proj.projectId,
        accountAlias: env.alias,
        outputDir: "AIHub/outputs",
        step: {
          stepId: "s_rp",
          title: "脚本成功但停机未证实",
          platform: "colab",
          action: "colab:run_script",
          scriptId: env.pyScriptId,
          reuseRuntimeId: rt.runtimeId,
          postRunPolicy: "release_after_run",
          hardware: "t4",
        },
        reservedCosts: [],
      });

      assert.equal(res.outcome, "unknown_submission");
      assert.equal(res.code, HUB_ERROR_CODES.RELEASE_PENDING);
      const hof = env.handoffLedger.getByJobAndStep("job_rel_pending", "s_rp")!;
      assert.equal(hof.task_result_status, "脚本已完成");
      assert.equal(hof.release_status, "release_pending");
      assert.equal(env.standaloneLedger.getByRuntimeId(rt.runtimeId)!.status, "release_pending");
    } finally {
      env.cleanup();
    }
  });

  it("honestly reports unsupported interrupt_job & restart_kernel by default, and preserves VM when supported", async () => {
    // Part A: default google-colab-cli 0.8.1 capabilities -> honest unsupported
    const defaultCaps = probeColabRuntimeControlCapabilities({});
    assert.equal(defaultCaps.find((c) => c.action === "interrupt_job")?.supported, false);
    assert.equal(defaultCaps.find((c) => c.action === "restart_kernel")?.supported, false);
    assert.equal(defaultCaps.find((c) => c.action === "early_stop_runtime")?.supported, true);

    const envDefault = await setupEnv();
    try {
      const rt = await envDefault.launchManualRuntime("cpu", 15);
      const intr = await envDefault.reuseDriver.interruptJob({
        projectId: envDefault.proj.projectId,
        runtimeId: rt.runtimeId,
      });
      assert.equal(intr.supported, false);
      assert.equal(intr.applied, false);
      assert.equal(intr.runtimePreserved, true);
      assert.ok(intr.fallbackSuggestion);

      const rst = await envDefault.reuseDriver.restartKernel({
        projectId: envDefault.proj.projectId,
        runtimeId: rt.runtimeId,
      });
      assert.equal(rst.supported, false);
      assert.equal(rst.applied, false);
      assert.equal(rst.runtimePreserved, true);
      assert.equal(envDefault.standaloneLedger.getByRuntimeId(rt.runtimeId)!.status, "active");
    } finally {
      envDefault.cleanup();
    }

    // Part B: opt-in capable runner -> interrupt_job aborts exec without deleting VM; restart_kernel resets kernel without deleting VM!
    const envCap = await setupEnv({
      capabilities: { supportsInterrupt: true, supportsRestartKernel: true },
      behaviors: {
        supportRestartKernel: true,
        longJob: { enabled: true, totalEpochs: 10, epochDelayMs: 500, checkpointEveryEpochs: 1 },
      },
    });
    try {
      const rt = await envCap.launchManualRuntime("t4", 20);
      const rst = await envCap.reuseDriver.restartKernel({
        projectId: envCap.proj.projectId,
        runtimeId: rt.runtimeId,
        reason: "重置实验内核",
      });
      assert.equal(rst.supported, true);
      assert.equal(rst.applied, true);
      assert.equal(rst.runtimePreserved, true);
      assert.equal(envCap.standaloneLedger.getByRuntimeId(rt.runtimeId)!.status, "active");
      const stateAfter = readJson(envCap.stateFile);
      assert.ok(Array.isArray(stateAfter.restartedKernels) && stateAfter.restartedKernels.length === 1);

      // Interrupt active running execution while keeping VM active
      const runPromise = envCap.reuseDriver.executeStep({
        jobId: "job_intr",
        stepId: "s_intr",
        attemptId: "att_intr_01",
        attemptNo: 1,
        idempotencyToken: "idem_intr_01",
        projectId: envCap.proj.projectId,
        accountAlias: envCap.alias,
        outputDir: "AIHub/outputs",
        step: {
          stepId: "s_intr",
          title: "运行中被中断",
          platform: "colab",
          action: "colab:run_script",
          scriptId: envCap.pyScriptId,
          reuseRuntimeId: rt.runtimeId,
          postRunPolicy: "keep_for_user",
        },
        reservedCosts: [],
      });

      // Wait deterministically until exec handoff is actually running before interrupting!
      const waitDeadline = Date.now() + 4000;
      while (Date.now() < waitDeadline) {
        if (envCap.handoffLedger.getActiveByRuntimeId(rt.runtimeId)?.status === "running") {
          break;
        }
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.equal(envCap.handoffLedger.getActiveByRuntimeId(rt.runtimeId)?.status, "running");
      const intr = await envCap.reuseDriver.interruptJob({
        projectId: envCap.proj.projectId,
        runtimeId: rt.runtimeId,
        reason: "中断当前试跑",
      });
      assert.equal(intr.applied, true);
      assert.equal(intr.runtimePreserved, true);

      const runRes = await runPromise;
      assert.equal(runRes.outcome, "cancelled");
      assert.equal(envCap.standaloneLedger.getByRuntimeId(rt.runtimeId)!.status, "active");
    } finally {
      envCap.cleanup();
    }
  });

  it("preserves checkpoints & supervision under timeout, pause, and simulated crash recovery", async () => {
    const env = await setupEnv({
      behaviors: {
        longJob: { enabled: true, totalEpochs: 6, epochDelayMs: 180, checkpointEveryEpochs: 1 },
      },
    });
    try {
      const rt = await env.launchManualRuntime("t4", 20);
      // Run with tight exec timeout so it hits timeout AFTER emitting >=1 checkpoint
      const timeoutRes = await env.reuseDriver.executeStep({
        jobId: "job_timeout",
        stepId: "s_to",
        attemptId: "att_to_01",
        attemptNo: 1,
        idempotencyToken: "idem_to_01",
        projectId: env.proj.projectId,
        accountAlias: env.alias,
        outputDir: "AIHub/outputs",
        step: {
          stepId: "s_to",
          title: "超时保留检查点",
          platform: "colab",
          action: "colab:run_script",
          scriptId: env.nbScriptId,
          templateKind: "notebook_ipynb",
          reuseRuntimeId: rt.runtimeId,
          postRunPolicy: "keep_for_user",
        },
        reservedCosts: [],
      });
      assert.equal(timeoutRes.outcome, "failed_after_submit");
      // Checkpoints persisted & verified recoverable
      const ckpts = env.runtimeLedger.listCheckpointsForRuntime(rt.runtimeId);
      assert.ok(ckpts.length >= 1, "at least one checkpoint should be saved before/at timeout");
      // Pause note preserves supervision
      env.handoffLedger.recordHandoff({
        handoffId: "hof_pause_check",
        projectId: env.proj.projectId,
        runtimeId: rt.runtimeId,
        sessionName: rt.sessionName,
        endpoint: rt.endpoint,
        scriptId: env.nbScriptId,
        scriptLabel: "实验笔记本.ipynb",
        scriptSha256: "0".repeat(64),
        templateKind: "notebook_ipynb",
        postRunPolicy: "keep_for_user",
        originalScheduledStopAt: rt.scheduledStopAt,
        jobId: "job_pause_test",
        stepId: "s_p",
        attemptId: "att_p",
        status: "running",
        taskResultStatus: "运行中",
        releaseStatus: "kept_active",
        logSummary: "running",
        nowIso: env.clock().toISOString(),
      });
      env.reuseDriver.recordPausePreservesSupervision(env.proj.projectId, "job_pause_test", "手动暂停");
      const pausedHof = env.handoffLedger.getByHandoffId("hof_pause_check")!;
      assert.ok(pausedHof.pausePreservesSupervisionNote?.includes("未放弃"));

      // Simulated crash recovery via lookupRemoteAttempt finds recoverable checkpoints & keeps supervision
      const lookup = await env.reuseDriver.lookupRemoteAttempt({
        jobId: "job_timeout",
        stepId: "s_to",
        attemptId: "att_to_01",
        attemptNo: 1,
        projectId: env.proj.projectId,
        accountAlias: env.alias,
        platform: "colab",
        idempotencyToken: "idem_to_01",
        requestFingerprint: "fp_to_01",
        remoteRef: rt.endpoint ?? rt.sessionName,
        expectedRemoteRef: rt.endpoint ?? rt.sessionName,
        submittedAt: env.clock().toISOString(),
        windowStartAt: env.clock().toISOString(),
        windowEndAt: env.clock().toISOString(),
        outputDir: "AIHub/outputs",
        reservedCosts: [],
        step: {
          stepId: "s_to",
          title: "超时保留检查点",
          platform: "colab",
          action: "colab:run_script",
          reuseRuntimeId: rt.runtimeId,
        },
      });
      assert.equal(lookup.state, "found_running");
      assert.ok(lookup.note.includes("监管未放弃"));
      assert.equal(env.reuseDriver.stats.newCalls, 0);
    } finally {
      env.cleanup();
    }
  });
});
