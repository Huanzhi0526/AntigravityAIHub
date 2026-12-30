import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  AiStudioStore,
  ColabRuntimeLedger,
  ColabShortJobDriver,
  ColabStartEligibilityEvaluator,
  FlowImageStepDriver,
  ProcessColabExecRunner,
  derivePolicyBindableAccountAlias,
  encodeValidPng,
  inspectFlowImageBytes,
  recordControlledVerificationEvidenceForTest,
  type FlowImageCommandExecutor,
  type FlowImageCommandRequest,
} from "../../src/adapters/index.js";
import type { FlowCommandResult } from "../../src/adapters/flow/types.js";
import { PolicyEngine } from "../../src/policy/index.js";
import {
  HUB_ERROR_CODES,
  detectSensitivePatterns,
  type WorkflowDeliveryManifest,
} from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";
import {
  CompositeStepDriver,
  SimulatedStepDriver,
  WorkerEngine,
} from "../../src/worker/index.js";
import { evaluateAndPrepareColabUpstreamGate } from "../../src/workflow/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const fakeColabCliPath = path.join(repoRoot, "tests", "fixtures", "fake-colab-cli.mjs");

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sha256File(filePath: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function getFlag(argv: readonly string[], flag: string): string | null {
  const idx = argv.indexOf(flag);
  return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1]! : null;
}

interface ControlledFlowMockOptions {
  creditsPerItem?: number;
  creditsOverrideByItem?: Record<number, number>;
  disconnectOnItem?: number;
  duplicateItemAs?: Record<number, number>;
  mediaStatusState?: "succeeded" | "running" | "unknown";
  seedBase?: number;
}

class ControlledFlowImageExecutor implements FlowImageCommandExecutor {
  readonly calls: Array<{ action: string; argv: string[]; prompt: string | null }> = [];
  readonly generatedItemIndices: number[] = [];
  readonly downloadedRefs: string[] = [];
  options: ControlledFlowMockOptions;

  constructor(options: ControlledFlowMockOptions = {}) {
    this.options = options;
  }

  async run(request: FlowImageCommandRequest): Promise<FlowCommandResult> {
    const prompt = getFlag(request.argv, "--prompt");
    this.calls.push({ action: request.action, argv: [...request.argv], prompt });

    const seedBase = this.options.seedBase ?? 500;
    const itemIdx = Number(getFlag(request.argv, "--item-index") ?? "1");

    if (request.action === "image_quote") {
      // Determine item index from quote order if not explicit
      const quoteIndex = this.calls.filter((c) => c.action === "image_quote").length;
      const credits =
        this.options.creditsOverrideByItem?.[quoteIndex] ??
        this.options.creditsPerItem ??
        2;
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          provider: "flow",
          credit_pool: "daily_flow_credits",
          credit_pool_verified: true,
          credits_per_item: credits,
          available_credits: 50,
        }),
        stderr: "",
        timedOut: false,
      };
    }

    if (request.action === "image_generate") {
      this.generatedItemIndices.push(itemIdx);
      const outPath = getFlag(request.argv, "--output")!;
      const credits =
        this.options.creditsOverrideByItem?.[itemIdx] ??
        this.options.creditsPerItem ??
        2;

      if (this.options.disconnectOnItem === itemIdx) {
        return {
          exitCode: 1,
          stdout: JSON.stringify({
            status: "disconnected",
            receipt_lost: true,
            remote_id: `unit_flow_remote_${itemIdx}`,
          }),
          stderr: "ECONNRESET connection lost after submit",
          timedOut: false,
        };
      }

      const dupTarget = this.options.duplicateItemAs?.[itemIdx];
      const pngSeed = dupTarget !== undefined ? seedBase + dupTarget : seedBase + itemIdx;
      const bytes = encodeValidPng(96, 128, pngSeed);
      fs.writeFileSync(outPath, bytes);

      return {
        exitCode: 0,
        stdout: JSON.stringify({
          provider: "flow",
          remote_id: `unit_flow_remote_${itemIdx}`,
          remote_artifact_ref: `unit_flow_remote_${itemIdx}#png`,
          credit_pool: "daily_flow_credits",
          actual_credits: credits,
          settlement_source: "platform_verified",
        }),
        stderr: "",
        timedOut: false,
      };
    }

    if (request.action === "media_status") {
      const remoteId = getFlag(request.argv, "--id") ?? "unit_flow_remote_3";
      const credits = this.options.creditsPerItem ?? 2;
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          provider: "flow",
          state: this.options.mediaStatusState ?? "succeeded",
          remote_id: remoteId,
          remote_artifact_ref: `${remoteId}#png`,
          credit_pool: "daily_flow_credits",
          actual_credits: credits,
          settlement_source: "platform_verified",
        }),
        stderr: "",
        timedOut: false,
      };
    }

    if (request.action === "media_download") {
      const ref = getFlag(request.argv, "--id") ?? "unit_flow_remote_3#png";
      this.downloadedRefs.push(ref);
      const outPath = getFlag(request.argv, "--output")!;
      const m = /_(\d+)#/.exec(ref);
      const idx = m ? Number(m[1]) : 3;
      const bytes = encodeValidPng(96, 128, seedBase + idx);
      fs.writeFileSync(outPath, bytes);
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          provider: "flow",
          remote_artifact_ref: ref,
          expected_sha256: crypto.createHash("sha256").update(bytes).digest("hex"),
        }),
        stderr: "",
        timedOut: false,
      };
    }

    return { exitCode: 2, stdout: "", stderr: "unsupported", timedOut: false };
  }
}

interface HarnessOptions {
  flowCreditsLimit?: number;
  flowOptions?: ControlledFlowMockOptions;
  colabBehaviors?: Record<string, unknown>;
}

function createThreePlatformHarness(opts: HarnessOptions = {}) {
  const tmpRoot = createTempDir("ai-hub-t15-unit-");
  const dataDir = path.join(tmpRoot, "hub-data");
  const wsDir = path.join(tmpRoot, "workspace");
  const refDir = path.join(wsDir, "refs");
  const scriptsDir = path.join(wsDir, "scripts");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(refDir, { recursive: true });
  fs.mkdirSync(scriptsDir, { recursive: true });

  const heroRefPath = path.join(refDir, "character-sheet.png");
  fs.writeFileSync(heroRefPath, encodeValidPng(64, 64, 19));

  const trialScriptPath = path.join(scriptsDir, "train_smoke_check.py");
  fs.writeFileSync(
    trialScriptPath,
    'print("checking 4 reference images and running smoke trial")\n',
    "utf-8",
  );

  // Isolated fake Colab state with 2 pre-existing unrelated sessions!
  const fakeColabStatePath = path.join(tmpRoot, "fake-colab-state.json");
  const syntheticEmail = "synthetic.t15@example.com";
  const emailTag = crypto
    .createHash("sha256")
    .update(syntheticEmail.toLowerCase())
    .digest("hex")
    .slice(0, 4);
  const policyAccountAlias = derivePolicyBindableAccountAlias(
    `sy***@e***（#${emailTag} · oauth2）`,
    "三平台测试主号",
  );

  const initialColabState = {
    version: "0.8.1",
    email: syntheticEmail,
    authProvider: "oauth2",
    authError: null,
    balanceCu: 48.0,
    burnRatePerActive: 0.4,
    execCuDeduction: 0.12,
    nextEndpointSeq: 1,
    sessions: [
      {
        sessionName: "other-user-notebook",
        endpoint: "m-s-ext-1001",
        hardware: "T4",
        machineShape: "Standard",
        variant: "GPU",
        hasLocalRecord: true,
        isUnrelated: true,
        statusText: "IDLE",
      },
      {
        sessionName: "unknown-web-session",
        endpoint: "m-s-unk-2002",
        hardware: "CPU",
        machineShape: "Standard",
        variant: "DEFAULT",
        hasLocalRecord: false,
        isUnrelated: true,
        statusText: "IDLE",
      },
    ],
    remoteFiles: {},
    uploadedFiles: [],
    invocations: [],
    execCountBySession: {},
    stoppedSessions: [],
    unrelatedSessionsStopped: 0,
    downloadAttempts: 0,
    behaviors: opts.colabBehaviors ?? {},
  };
  fs.writeFileSync(fakeColabStatePath, JSON.stringify(initialColabState, null, 2), "utf-8");

  const db = new HubDatabase(dataDir);
  const project = db.upsertWorkspaceProject({
    workspacePath: wsDir,
    projectAlias: "角色四图试跑项目",
  });

  const colabRuntimeLedger = new ColabRuntimeLedger(db);
  const policyEngine = new PolicyEngine({ db });
  const aiStudioStore = new AiStudioStore(dataDir);

  const prevFakeStateEnv = process.env.FAKE_COLAB_STATE_FILE;
  process.env.FAKE_COLAB_STATE_FILE = fakeColabStatePath;

  const colabRunner = new ProcessColabExecRunner({
    locateOptions: { explicitExecutablePath: fakeColabCliPath },
    readOnlyStrict: false,
  });

  const eligibilityEvaluator = new ColabStartEligibilityEvaluator({
    db,
    policyEngine,
    runner: colabRunner,
    allowControlledTestEvidence: true,
  });

  const colabDriver = new ColabShortJobDriver({
    db,
    policyEngine,
    runtimeLedger: colabRuntimeLedger,
    eligibilityEvaluator,
    runner: colabRunner,
    stagingRootDir: path.join(dataDir, "colab-staging"),
    targetPlatform: "win32",
    controlTimeoutMs: 5000,
    provisionTimeoutMs: 5000,
    transferTimeoutMs: 5000,
    execTimeoutMsOverride: 5000,
    stopTimeoutMs: 5000,
  });

  const flowExecutor = new ControlledFlowImageExecutor(opts.flowOptions);
  const flowDriver = new FlowImageStepDriver({
    db,
    policyEngine,
    executor: flowExecutor,
    contractMode: "legacy_0_2",
    mode: "real",
  });

  const compositeDriver = new CompositeStepDriver({
    fallback: new SimulatedStepDriver(),
    drivers: {
      colab: colabDriver,
      flow: flowDriver,
    },
    shouldRoute: ({ platform, step }) => {
      if (platform === "colab") return !step || step.action === "colab:run_script";
      if (platform === "flow") return !step || step.action === "flow:generate_image";
      return false;
    },
  });

  const workerEngine = new WorkerEngine({
    db,
    policyEngine,
    driver: compositeDriver,
    colabRuntimeLedger,
    aiStudioStore,
  });

  // Configure and approve 3-platform policy
  const prop = policyEngine.handlePolicyRequest(
    {
      action: "propose",
      projectId: project.projectId,
      reason: "授权 T15 三平台串联测试预算（AI Studio + Flow 4 图 + Colab CPU 试跑）",
      changes: {
        accountAlias: policyAccountAlias,
        outputDirScope: "AIHub/outputs",
        allowedPlatforms: ["aistudio", "flow", "colab"],
        allowedActions: ["aistudio:analyze", "flow:generate_image", "colab:run_script"],
        addAllowedInputDirs: [{ path: refDir, label: "角色参考素材目录" }],
        addApprovedScripts: [
          { path: trialScriptPath, label: "训练集检查与试跑脚本", platform: "colab" },
        ],
        aistudio: {
          modelLimits: {
            "gemini-2.5-pro": {
              accountCycleLimit: 10,
              projectLimit: 10,
              taskLimit: 5,
            },
          },
        },
        flow: {
          flowCredits: {
            accountCycleLimit: opts.flowCreditsLimit ?? 20,
            projectLimit: opts.flowCreditsLimit ?? 20,
            taskLimit: opts.flowCreditsLimit ?? 20,
          },
          imageCount: {
            accountCycleLimit: 10,
            projectLimit: 10,
            taskLimit: 6,
          },
          allowedCreditPools: ["daily_flow_credits"],
        },
        colab: {
          cu: {
            accountCycleLimit: 5,
            projectLimit: 5,
            taskLimit: 2,
            safetyMargin: 0.2,
          },
          durationMinutes: {
            accountCycleLimit: 60,
            projectLimit: 60,
            taskLimit: 15,
          },
          maxConcurrentRuntimes: 1,
          allowMixedBalancePool: true,
          allowedHardware: ["cpu"],
          windowsExecutionVerified: true,
          minReclaimMarginMinutes: 2,
        },
      },
    },
    "agent",
  );
  assert.ok(prop.proposal);
  const confirmed = policyEngine.confirmPolicyProposal({
    projectId: project.projectId,
    proposalId: prop.proposal.proposalId,
    basePolicyVersion: prop.proposal.basePolicyVersion,
    challengeToken: prop.proposal.challengeToken,
    decision: "approve",
  });
  recordControlledVerificationEvidenceForTest(db, {
    projectId: project.projectId,
    accountAlias: policyAccountAlias,
    executablePath: fakeColabCliPath,
    cliVersion: "0.8.1",
    verificationMode: "controlled_fake_cli",
  });
  const approvedScriptId = confirmed.policy.approvedScripts[0]!.scriptId;

  const readColabState = () => JSON.parse(fs.readFileSync(fakeColabStatePath, "utf-8"));
  const writeColabState = (next: unknown) =>
    fs.writeFileSync(fakeColabStatePath, JSON.stringify(next, null, 2), "utf-8");

  const cleanup = () => {
    if (prevFakeStateEnv === undefined) {
      delete process.env.FAKE_COLAB_STATE_FILE;
    } else {
      process.env.FAKE_COLAB_STATE_FILE = prevFakeStateEnv;
    }
    aiStudioStore.close();
    db.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  };

  return {
    tmpRoot,
    wsDir,
    heroRefPath,
    trialScriptPath,
    approvedScriptId,
    policyVersion: confirmed.policyVersion,
    project,
    db,
    policyEngine,
    aiStudioStore,
    colabRuntimeLedger,
    colabDriver,
    flowDriver,
    flowExecutor,
    workerEngine,
    readColabState,
    writeColabState,
    cleanup,
  };
}

function makeStandardFourVariationsJson(jobId: string, stepId: string): string {
  return JSON.stringify(
    {
      jobId,
      stepId,
      characterFeatures: {
        summary: "银发战术风衣探险家角色，强调衣领金属扣与披肩剪裁",
        outfit: "藏蓝高领风衣、金色肩扣、深灰战术腰带与短靴",
        palette: ["#1E3A5F", "#D9A441", "#333842", "#ECEFF4"],
        distinctiveTraits: ["右耳银色耳扣", "左袖徽章"],
      },
      basePrompt: "Consistent character turnaround reference sheet, clean anime cel shading",
      variations: [
        {
          index: 1,
          title: "正面全身站姿",
          compositionPrompt: "Front full-body neutral standing pose, even studio lighting",
          cameraOrFraming: "full-body front",
          lightingOrMood: "neutral studio",
        },
        {
          index: 2,
          title: "四分之三侧面半身",
          compositionPrompt: "Three-quarter side upper-body view highlighting collar buckle",
          cameraOrFraming: "medium close-up",
          lightingOrMood: "soft rim light",
        },
        {
          index: 3,
          title: "背面服饰细节",
          compositionPrompt: "Back full-body view showing cloak hem and belt pouch layout",
          cameraOrFraming: "full-body back",
          lightingOrMood: "flat reference light",
        },
        {
          index: 4,
          title: "动态奔跑视角",
          compositionPrompt: "Dynamic low-angle action stride showing coat motion",
          cameraOrFraming: "low-angle dynamic",
          lightingOrMood: "crisp daylight",
        },
      ],
    },
    null,
    2,
  );
}

function buildStandardThreePlatformSteps(params: {
  heroRefPath: string;
  approvedScriptId: string;
}) {
  return [
    {
      stepId: "analyze_char",
      title: "AI Studio 提取角色服装配色与 4 条构图差异",
      platform: "aistudio" as const,
      action: "aistudio:analyze" as const,
      modelId: "gemini-2.5-pro",
      inputs: [params.heroRefPath],
      submissionCount: 1,
      handoffMode: "manual_handoff" as const,
      expectedVariationCount: 4,
    },
    {
      stepId: "gen_refs",
      title: "Flow 逐张生成 4 张角色参考图",
      platform: "flow" as const,
      action: "flow:generate_image" as const,
      dependsOn: ["analyze_char"],
      modelId: "imagen-4",
      aspectRatio: "3:4",
      outputWidth: 96,
      outputHeight: 128,
      count: 4,
      inputs: [params.heroRefPath],
      creditPool: "daily_flow_credits" as const,
      creditsPerItemUpperBound: 2,
      provider: "flow",
    },
    {
      stepId: "colab_trial",
      title: "Colab 检查训练集并执行训练试跑",
      platform: "colab" as const,
      action: "colab:run_script" as const,
      dependsOn: ["gen_refs"],
      scriptId: params.approvedScriptId,
      hardware: "cpu" as const,
      maxDurationMinutes: 6,
      reclaimMarginMinutes: 2,
      scriptTimeoutMinutes: 3,
      cuRateUpperBound: 1.0,
      executionChannel: "colab_cli" as const,
    },
  ];
}

describe("T15 Three-Platform Pipeline, 4-Image Colab Gate, Partial Stop, and Delivery Manifest (Unit)", () => {
  it("AC1 + AC2 + AC4: previews 3-platform DAG/unit budgets/stop conditions, propagates AI Studio 4 variations to Flow, handles 3rd-image disconnect with 0 resubmit & 0 Colab starts, then gates into Colab trial and writes verified delivery-manifest.json", async () => {
    const h = createThreePlatformHarness({
      flowOptions: {
        creditsPerItem: 2,
        disconnectOnItem: 3,
        mediaStatusState: "succeeded",
      },
    });
    try {
      // Schema version is now v5 (Global Toolbox migration)
      assert.equal(h.db.schemaVersion, 5);

      const plan = await h.policyEngine.previewPlan({
        projectId: h.project.projectId,
        goal: "提取角色服装和配色特征，生成 4 张参考图，并用 Colab 检查训练集试跑",
        steps: buildStandardThreePlatformSteps({
          heroRefPath: h.heroRefPath,
          approvedScriptId: h.approvedScriptId,
        }),
      });

      // AC1 assertions: DAG order, per-platform real-unit budgets, stop conditions, zero spend
      assert.equal(plan.canDispatch, true, JSON.stringify(plan.blockers));
      assert.deepEqual(plan.topologicalOrder, ["analyze_char", "gen_refs", "colab_trial"]);
      assert.ok(plan.workflowSummary?.isThreePlatformPipeline);
      assert.equal(plan.workflowSummary?.integrationLevel, "handoff_assisted_three_platform");
      assert.equal(plan.workflowSummary?.integrationLevelLabel, "允许人工接手的三平台集成验收");
      assert.equal(plan.workflowSummary?.requiredReferenceImageCount, 4);
      assert.equal(plan.zeroSpendAudit.jobCreated, false);
      assert.equal(plan.zeroSpendAudit.reservedDelta, 0);
      assert.equal(plan.zeroSpendAudit.externalRuntimeCreateCalls, 0);

      // Independent units across 3 platforms
      assert.ok(plan.costSummaryByUnit.some((u) => u.platform === "aistudio" && u.unitKey === "model:gemini-2.5-pro"));
      assert.ok(plan.costSummaryByUnit.some((u) => u.platform === "flow" && u.unitKey === "flow_credits" && u.estimatedUpperBoundMinor === 8));
      assert.ok(plan.costSummaryByUnit.some((u) => u.platform === "flow" && u.unitKey === "image_count" && u.estimatedUpperBoundMinor === 4));
      assert.ok(plan.costSummaryByUnit.some((u) => u.platform === "colab" && u.unitKey === "cu"));
      assert.ok(plan.costSummaryByUnit.some((u) => u.platform === "colab" && u.unitKey === "duration_minutes"));
      assert.ok(plan.stopConditions.some((c) => c.includes("4 图齐备硬门禁") && c.includes("恒为 0")));

      // Submit workflow -> Step 1 pauses safely at waiting_handoff, Colab new === 0!
      const submitted = await h.workerEngine.submitPlan({
        projectId: h.project.projectId,
        planId: plan.planId,
        policyVersion: h.policyVersion,
        requestKey: "t15-unit-e2e-req-1",
      });
      const jobId = submitted.job.jobId;
      assert.equal(submitted.job.status, "waiting_handoff");
      assert.equal(h.colabDriver.stats.newCalls, 0);
      assert.equal(submitted.job.workflowContext?.colabInstanceCreateCount, 0);
      assert.equal(submitted.job.workflowContext?.colabGatePassed, false);
      assert.equal(submitted.job.steps.length, 6); // 1 AI Studio + 4 per-image Flow + 1 Colab

      // Import validated 4-variation AI Studio result -> injects 4 prompts into Flow #1..#4
      // Flow #1, #2 succeed -> #3 disconnects after submit -> #4 held -> Colab new STILL === 0!
      const importRes = await h.workerEngine.importAiStudioHandoffResult({
        projectId: h.project.projectId,
        jobId,
        stepId: "analyze_char",
        rawResultText: makeStandardFourVariationsJson(jobId, "analyze_char"),
      });
      assert.equal(importRes.idempotent, false);
      assert.equal(importRes.downstreamTriggered, true);
      assert.equal(importRes.job.status, "reconciling");
      assert.equal(h.colabDriver.stats.newCalls, 0, "Colab new MUST be 0 while image #3 is reconciling!");

      // Verify images #1 & #2 completed and received distinct injected variation prompts!
      const genCallsBeforeReconcile = h.flowExecutor.calls.filter(
        (c) => c.action === "image_generate",
      );
      assert.equal(genCallsBeforeReconcile.length, 3);
      assert.ok(genCallsBeforeReconcile[0]!.prompt?.includes("正面全身站姿"));
      assert.ok(genCallsBeforeReconcile[1]!.prompt?.includes("四分之三侧面半身"));
      assert.ok(genCallsBeforeReconcile[2]!.prompt?.includes("背面服饰细节"));
      assert.equal(importRes.job.steps.find((s) => s.stepId === "gen_refs#1")?.status, "completed");
      assert.equal(importRes.job.steps.find((s) => s.stepId === "gen_refs#2")?.status, "completed");
      assert.equal(importRes.job.steps.find((s) => s.stepId === "gen_refs#3")?.status, "reconciling");
      assert.equal(importRes.job.steps.find((s) => s.stepId === "gen_refs#4")?.status, "queued");
      assert.equal(importRes.job.steps.find((s) => s.stepId === "colab_trial")?.status, "queued");

      // Reconcile image #3 -> recovers original #3 via media status + media download (0 resubmit!),
      // resumes ONLY missing #4 (with variation #4 prompt!), passes 4-image gate, runs Colab trial & verifies release!
      const recRes = await h.workerEngine.controlJob({
        action: "reconcile",
        projectId: h.project.projectId,
        jobId,
        continueDownstream: true,
      });
      assert.equal(recRes.resubmitCount, 0);
      assert.equal(recRes.regenerateCount, 0);

      const finalJob = h.workerEngine.loadJobDetail(h.project.projectId, jobId)!;
      assert.equal(finalJob.status, "completed");
      assert.equal(finalJob.completedSteps, 6);

      // Verify Flow generated each image EXACTLY once (#1,#2,#3,#4 — NO resubmit of #3!)
      assert.deepEqual(h.flowExecutor.generatedItemIndices, [1, 2, 3, 4]);
      const img4Call = h.flowExecutor.calls.filter((c) => c.action === "image_generate")[3]!;
      assert.ok(img4Call.prompt?.includes("动态奔跑视角"));

      // Verify Colab ran EXACTLY once, uploaded 4 PNGs + analysis JSON + dataset manifest, and released!
      assert.equal(h.colabDriver.stats.newCalls, 1);
      assert.equal(h.colabDriver.stats.stopCalls, 1);
      const colabState = h.readColabState();
      assert.equal(colabState.unrelatedSessionsStopped, 0);
      assert.equal(colabState.sessions.length, 2, "2 unrelated sessions must remain untouched");
      assert.equal(
        colabState.uploadedFiles.filter((u: { fileName: string }) => u.fileName.endsWith(".png")).length,
        4,
        "Colab must receive all 4 verified unique reference PNGs!",
      );
      assert.ok(
        colabState.uploadedFiles.some(
          (u: { fileName: string }) => u.fileName === "analysis-handoff-result.json",
        ),
      );
      assert.ok(
        colabState.uploadedFiles.some(
          (u: { fileName: string }) => u.fileName === "workflow-dataset-manifest.json",
        ),
      );

      // AC4: Verify delivery-manifest.json on disk & all required fields!
      const manifest = finalJob.deliveryManifest!;
      assert.ok(manifest, "deliveryManifest must be generated on completion");
      assert.equal(manifest.integrationLevel, "handoff_assisted_three_platform");
      assert.equal(manifest.integrationLevelLabel, "允许人工接手的三平台集成验收");
      assert.equal(manifest.trialConclusion.status, "smoke_trial_passed");
      assert.equal(manifest.trialConclusion.label, "训练试跑通过");
      assert.ok(manifest.trialConclusion.honestBoundaryDisclaimer.includes("不推断完整训练"));
      assert.equal(manifest.stepExecutionBreakdown.manualStepsCount, 1);
      assert.equal(manifest.stepExecutionBreakdown.automatedStepsCount, 5);
      assert.equal(manifest.gateAudit.verifiedUniqueReferenceImages, 4);
      assert.equal(manifest.gateAudit.colabGatePassed, true);
      assert.equal(manifest.gateAudit.colabInstanceCreateCount, 1);
      assert.equal(manifest.gateAudit.flowResubmitCount, 0);
      assert.equal(manifest.resourceReleaseEvidence.allOwnedRuntimesReleasedVerified, true);
      assert.equal(manifest.resourceReleaseEvidence.hasReleasePending, false);
      assert.equal(manifest.resourceReleaseEvidence.entries[0]?.unrelatedSessionsPreservedCount, 2);
      assert.equal(manifest.pendingVerificationItems.length, 0);

      // Open actual disk manifest file and verify exact SHA-256 + zero sensitive leaks
      const diskManifestPath = path.join(h.wsDir, ...manifest.manifestRelativePath.split("/"));
      assert.ok(fs.existsSync(diskManifestPath));
      const diskManifestRaw = fs.readFileSync(diskManifestPath, "utf-8");
      assert.equal(detectSensitivePatterns(diskManifestRaw).length, 0);
      assert.equal(sha256File(diskManifestPath), manifest.manifestSha256);

      const diskManifestParsed = JSON.parse(diskManifestRaw) as WorkflowDeliveryManifest;
      assert.equal(diskManifestParsed.integrationLevel, "handoff_assisted_three_platform");
      assert.equal(diskManifestParsed.trialConclusion.label, "训练试跑通过");
      assert.equal(diskManifestParsed.artifacts.every((a) => a.diskReadable), true);

      // Verify all 4 PNGs on disk are real decodable unique PNGs
      const imageArts = manifest.artifacts.filter((a) => a.platform === "flow" && a.kind === "image");
      assert.equal(imageArts.length, 4);
      const uniqueHashes = new Set<string>();
      for (const art of imageArts) {
        const absImg = path.join(h.wsDir, ...art.relativePath.split("/"));
        const bytes = fs.readFileSync(absImg);
        const insp = inspectFlowImageBytes(bytes, { expectedSha256: art.sha256 });
        assert.equal(insp.ok, true, insp.summary);
        assert.equal(insp.width, 96);
        assert.equal(insp.height, 128);
        uniqueHashes.add(insp.sha256);
      }
      assert.equal(uniqueHashes.size, 4);
    } finally {
      h.cleanup();
    }
  });

  it("AC2 hard gate: blocks Colab with 0 starts when image #4 is an exact SHA-256 duplicate OR when an image on disk is corrupted before Colab dispatch", async () => {
    // Sub-case A: Flow produces duplicate image #4 identical to image #1
    const hDup = createThreePlatformHarness({
      flowOptions: {
        creditsPerItem: 2,
        duplicateItemAs: { 4: 1 },
      },
    });
    try {
      const plan = await hDup.policyEngine.previewPlan({
        projectId: hDup.project.projectId,
        goal: "验证重复第 4 张图拦截 Colab 开机为 0",
        steps: buildStandardThreePlatformSteps({
          heroRefPath: hDup.heroRefPath,
          approvedScriptId: hDup.approvedScriptId,
        }),
      });
      const sub = await hDup.workerEngine.submitPlan({
        projectId: hDup.project.projectId,
        planId: plan.planId,
        policyVersion: hDup.policyVersion,
        requestKey: "t15-unit-dup-req",
      });
      const imp = await hDup.workerEngine.importAiStudioHandoffResult({
        projectId: hDup.project.projectId,
        jobId: sub.job.jobId,
        stepId: "analyze_char",
        rawResultText: makeStandardFourVariationsJson(sub.job.jobId, "analyze_char"),
      });
      assert.equal(imp.job.status, "reconciling");
      assert.equal(hDup.colabDriver.stats.newCalls, 0, "Colab new MUST be 0 on duplicate image #4!");
      const dupItem = imp.job.flowImageItems?.find((i) => i.itemIndex === 4);
      assert.equal(dupItem?.duplicateDetected, true);
      assert.equal(dupItem?.status, "duplicate_alert");
    } finally {
      hDup.cleanup();
    }

    // Sub-case B: Direct gate defense-in-depth — even if 4 steps are marked completed in DB,
    // replacing image #4 on disk with a duplicate copy of image #1 MUST block Colab with 0 starts!
    const hTamper = createThreePlatformHarness({
      flowOptions: { creditsPerItem: 2 },
    });
    try {
      const plan = await hTamper.policyEngine.previewPlan({
        projectId: hTamper.project.projectId,
        goal: "验证磁盘重复图与损坏图实时硬门禁",
        steps: buildStandardThreePlatformSteps({
          heroRefPath: hTamper.heroRefPath,
          approvedScriptId: hTamper.approvedScriptId,
        }),
      });
      const sub = await hTamper.workerEngine.submitPlan({
        projectId: hTamper.project.projectId,
        planId: plan.planId,
        policyVersion: hTamper.policyVersion,
        requestKey: "t15-unit-tamper-req",
      });
      // Pause job after AI Studio import finishes Flow #1..#4? Even simpler: let Flow finish with continueDownstream after we inspect gate directly!
      await hTamper.workerEngine.importAiStudioHandoffResult({
        projectId: hTamper.project.projectId,
        jobId: sub.job.jobId,
        stepId: "analyze_char",
        rawResultText: makeStandardFourVariationsJson(sub.job.jobId, "analyze_char"),
      });
      const detail = hTamper.workerEngine.loadJobDetail(hTamper.project.projectId, sub.job.jobId)!;
      const img1Art = detail.artifacts.find((a) => a.stepId === "gen_refs#1")!;
      const img4Art = detail.artifacts.find((a) => a.stepId === "gen_refs#4")!;
      const absImg1 = path.join(hTamper.wsDir, ...img1Art.relativePath.split("/"));
      const absImg4 = path.join(hTamper.wsDir, ...img4Art.relativePath.split("/"));

      // Overwrite img4 on disk with exact duplicate bytes of img1 AND update DB sha to simulate bypass
      const img1Bytes = fs.readFileSync(absImg1);
      fs.writeFileSync(absImg4, img1Bytes);
      hTamper.db
        .getConnection()
        .prepare("UPDATE job_artifacts SET sha256 = ? WHERE artifact_id = ?")
        .run(img1Art.sha256, img4Art.artifactId);

      const policy = hTamper.policyEngine.getStoredPolicyState(hTamper.project.projectId);
      const gateRes = evaluateAndPrepareColabUpstreamGate({
        db: hTamper.db,
        projectId: hTamper.project.projectId,
        jobId: sub.job.jobId,
        colabStepId: "colab_trial",
        colabSpec: {
          stepId: "colab_trial",
          title: "Colab 试跑",
          platform: "colab",
          action: "colab:run_script",
          scriptId: hTamper.approvedScriptId,
        },
        outputDir: detail.outputDir,
        policy,
        nowIso: new Date().toISOString(),
      });
      assert.equal(gateRes.gated, true);
      assert.equal(gateRes.passed, false);
      assert.equal(gateRes.duplicateDetected, true);
      assert.equal(gateRes.verifiedUniqueImageCount, 3);
      assert.ok(gateRes.reason.includes("完全重复"));

      // Now corrupt img4 on disk -> gate MUST also reject undecodable PNG!
      fs.writeFileSync(absImg4, Buffer.from("not-a-valid-png", "utf-8"));
      const corruptGate = evaluateAndPrepareColabUpstreamGate({
        db: hTamper.db,
        projectId: hTamper.project.projectId,
        jobId: sub.job.jobId,
        colabStepId: "colab_trial",
        colabSpec: {
          stepId: "colab_trial",
          title: "Colab 试跑",
          platform: "colab",
          action: "colab:run_script",
          scriptId: hTamper.approvedScriptId,
        },
        outputDir: detail.outputDir,
        policy,
        nowIso: new Date().toISOString(),
      });
      assert.equal(corruptGate.passed, false);
      assert.equal(corruptGate.verifiedUniqueImageCount, 3);
    } finally {
      hTamper.cleanup();
    }
  });

  it("AC3: mid-run Flow price spike on image #4 stops only affected steps with 0 Colab starts, preserving AI Studio analysis and 3 PNGs; mid-Colab cancel preserves analysis + 4 PNGs and verifies Colab release", async () => {
    // Part A: Mid-run budget spike on image #4 (quotes jump 2 -> 6, exceeding task/planned upper bound!)
    const hBudget = createThreePlatformHarness({
      flowCreditsLimit: 8,
      flowOptions: {
        creditsPerItem: 2,
        creditsOverrideByItem: { 4: 6 },
      },
    });
    try {
      const plan = await hBudget.policyEngine.previewPlan({
        projectId: hBudget.project.projectId,
        goal: "验证第 4 张涨价拦截止损并保留前序成果",
        steps: buildStandardThreePlatformSteps({
          heroRefPath: hBudget.heroRefPath,
          approvedScriptId: hBudget.approvedScriptId,
        }),
      });
      const sub = await hBudget.workerEngine.submitPlan({
        projectId: hBudget.project.projectId,
        planId: plan.planId,
        policyVersion: hBudget.policyVersion,
        requestKey: "t15-unit-budget-spike-req",
      });
      const imp = await hBudget.workerEngine.importAiStudioHandoffResult({
        projectId: hBudget.project.projectId,
        jobId: sub.job.jobId,
        stepId: "analyze_char",
        rawResultText: makeStandardFourVariationsJson(sub.job.jobId, "analyze_char"),
      });

      assert.equal(imp.job.status, "blocked");
      assert.equal(imp.job.blockedStepId, "gen_refs#4");
      assert.equal(imp.job.blockedCode, HUB_ERROR_CODES.BUDGET_BLOCKED);
      assert.equal(hBudget.colabDriver.stats.newCalls, 0, "Colab new MUST be 0 when image #4 is budget-blocked!");

      // Preserved upstream artifacts: 1 AI Studio JSON + 3 valid Flow PNGs!
      const manifest = imp.job.deliveryManifest!;
      assert.ok(manifest);
      assert.equal(manifest.jobStatus, "blocked");
      assert.equal(manifest.trialConclusion.status, "not_started_gated");
      assert.notEqual(manifest.trialConclusion.label, "训练试跑通过");
      assert.equal(manifest.resourceReleaseEvidence.colabInstancesCreatedCount, 0);
      assert.equal(
        manifest.artifacts.filter((a) => a.platform === "aistudio" && a.diskReadable).length,
        1,
      );
      assert.equal(
        manifest.artifacts.filter((a) => a.platform === "flow" && a.kind === "image" && a.diskReadable).length,
        3,
      );
    } finally {
      hBudget.cleanup();
    }

    // Part B: Mid-Colab cancellation preserves analysis + 4 PNGs AND strictly performs stop + sessions verification!
    const hCancel = createThreePlatformHarness({
      flowOptions: { creditsPerItem: 2 },
      colabBehaviors: { execDelayMs: 1200 },
    });
    try {
      const plan = await hCancel.policyEngine.previewPlan({
        projectId: hCancel.project.projectId,
        goal: "验证 Colab 运行中途取消保留前序成果并强制回收释放",
        steps: buildStandardThreePlatformSteps({
          heroRefPath: hCancel.heroRefPath,
          approvedScriptId: hCancel.approvedScriptId,
        }),
      });
      const sub = await hCancel.workerEngine.submitPlan({
        projectId: hCancel.project.projectId,
        planId: plan.planId,
        policyVersion: hCancel.policyVersion,
        requestKey: "t15-unit-cancel-colab-req",
      });
      const jobId = sub.job.jobId;

      // Import asynchronously so Flow 4 images finish and Colab enters running state
      await hCancel.workerEngine.importAiStudioHandoffResult({
        projectId: hCancel.project.projectId,
        jobId,
        stepId: "analyze_char",
        rawResultText: makeStandardFourVariationsJson(jobId, "analyze_char"),
        dispatchMode: "async",
      });

      // Wait until Colab step is actively running on its Hub-owned session
      const deadline = Date.now() + 8000;
      let runningColab = false;
      while (Date.now() < deadline) {
        const cur = hCancel.workerEngine.loadJobDetail(hCancel.project.projectId, jobId)!;
        if (
          cur.steps.find((s) => s.stepId === "colab_trial")?.status === "running" &&
          cur.runtimes.length > 0
        ) {
          runningColab = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.equal(runningColab, true, "Colab step should enter active running state before cancel");

      const preCancelJob = hCancel.workerEngine.loadJobDetail(hCancel.project.projectId, jobId)!;
      const cancelRes = await hCancel.workerEngine.handleControl(
        {
          action: "cancel_job",
          projectId: hCancel.project.projectId,
          jobId,
          expectedVersion: preCancelJob.controlVersion,
          reason: "用户在 Colab 试跑中途取消任务",
        },
        "panel",
      );
      await hCancel.workerEngine.awaitJobIdle(jobId, 6000);

      assert.equal(cancelRes.applied, true);
      const afterCancel = hCancel.workerEngine.loadJobDetail(hCancel.project.projectId, jobId)!;
      assert.equal(afterCancel.status, "cancelled");

      // Colab stop + backend sessions verify MUST have executed and preserved unrelated sessions!
      assert.equal(hCancel.colabDriver.stats.newCalls, 1);
      assert.equal(hCancel.colabDriver.stats.stopCalls, 1);
      const colabState = hCancel.readColabState();
      assert.equal(colabState.unrelatedSessionsStopped, 0);
      assert.equal(colabState.sessions.length, 2, "Hub-owned session must be gone; 2 unrelated kept");

      // Manifest preserves AI Studio analysis + all 4 PNGs and records verified backend release!
      const manifest = afterCancel.deliveryManifest!;
      assert.ok(manifest);
      assert.equal(manifest.jobStatus, "cancelled");
      assert.equal(manifest.trialConclusion.status, "stopped_budget_or_cancelled");
      assert.notEqual(manifest.trialConclusion.label, "训练试跑通过");
      assert.equal(manifest.resourceReleaseEvidence.colabInstancesCreatedCount, 1);
      assert.equal(manifest.resourceReleaseEvidence.allOwnedRuntimesReleasedVerified, true);
      assert.equal(manifest.resourceReleaseEvidence.hasReleasePending, false);
      assert.equal(
        manifest.artifacts.filter((a) => a.platform === "aistudio" && a.diskReadable).length,
        1,
      );
      assert.equal(
        manifest.artifacts.filter((a) => a.platform === "flow" && a.kind === "image" && a.diskReadable).length,
        4,
      );
    } finally {
      hCancel.cleanup();
    }
  });

  it("AC4 honest guard: NEVER marks trial as passed when Colab stop leaves runtime RELEASE_PENDING", async () => {
    const h = createThreePlatformHarness({
      flowOptions: { creditsPerItem: 2 },
      colabBehaviors: { stopLeavesRuntimeAlive: true },
    });
    try {
      const plan = await h.policyEngine.previewPlan({
        projectId: h.project.projectId,
        goal: "验证停机未证实时绝不记为训练试跑通过",
        steps: buildStandardThreePlatformSteps({
          heroRefPath: h.heroRefPath,
          approvedScriptId: h.approvedScriptId,
        }),
      });
      const sub = await h.workerEngine.submitPlan({
        projectId: h.project.projectId,
        planId: plan.planId,
        policyVersion: h.policyVersion,
        requestKey: "t15-unit-release-pending-req",
      });
      const imp = await h.workerEngine.importAiStudioHandoffResult({
        projectId: h.project.projectId,
        jobId: sub.job.jobId,
        stepId: "analyze_char",
        rawResultText: makeStandardFourVariationsJson(sub.job.jobId, "analyze_char"),
      });

      assert.equal(imp.job.status, "reconciling");
      assert.equal(imp.job.blockedCode, HUB_ERROR_CODES.RELEASE_PENDING);

      const manifest = imp.job.deliveryManifest!;
      assert.ok(manifest, "RELEASE_PENDING checkpoint must still emit honest manifest");
      assert.equal(manifest.trialConclusion.status, "release_pending_unverified");
      assert.notEqual(manifest.trialConclusion.label, "训练试跑通过");
      assert.equal(manifest.resourceReleaseEvidence.hasReleasePending, true);
      assert.equal(manifest.resourceReleaseEvidence.allOwnedRuntimesReleasedVerified, false);
      assert.ok(
        manifest.pendingVerificationItems.some((item) => item.code === "RELEASE_PENDING"),
      );
    } finally {
      h.cleanup();
    }
  });
});
