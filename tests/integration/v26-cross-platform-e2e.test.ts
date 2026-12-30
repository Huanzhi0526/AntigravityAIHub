// V26 (#46): Integration E2E tests covering:
// - Flow A: Reverse Handoff (4 Flow images -> select 2 -> Gemini analysis -> reuse manual Colab VM + V11 upload -> keep_for_user & release_after_run)
// - Flow B: Autonomous Three-Platform Gate (AI Studio auto -> 4 distinct Flow images -> Colab gate closed until 4/4 -> launch or reuse with 0 duplicate VM)
// - Flow C: Multi-Fault Recovery on exact same jobId (AI Studio web handoff, Flow #3 disconnect redownload-only, manual pause/resume, SQLite cold restart!)
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  AiStudioAdapter,
  AiStudioAutoPlaygroundDriver,
  AiStudioStore,
  ColabCombinedStepDriver,
  ColabFileBrowserService,
  ColabLongJobDriver,
  ColabRuntimeHandoffLedger,
  ColabRuntimeLedger,
  ColabRuntimeReuseDriver,
  ColabShortJobDriver,
  ColabStandaloneRuntimeDriver,
  ColabStandaloneRuntimeLedger,
  ColabStartEligibilityEvaluator,
  FlowImageStepDriver,
  GeminiChatEngine,
  ProcessColabExecRunner,
  derivePolicyBindableAccountAlias,
  encodeValidPng,
  inspectFlowImageBytes,
  recordControlledVerificationEvidenceForTest,
  type FlowImageCommandExecutor,
  type FlowImageCommandRequest,
  type PlaygroundAutomationBridge,
  type PlaygroundBridgeCapabilities,
  type PlaygroundDomObservation,
  type PlaygroundFillAndAttachResult,
  type PlaygroundSessionLookupResult,
  type PlaygroundSubmitAndReadbackResult,
} from "../../src/adapters/index.js";
import type { FlowCommandResult } from "../../src/adapters/flow/types.js";
import { PolicyEngine, type PlanStepInput } from "../../src/policy/index.js";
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
import {
  buildCrossPlatformFaultRecoveryReport,
  executeAutonomousThreePlatformFlow,
  executeReverseHandoffFlow,
  generateAndPersistDeliveryManifest,
} from "../../src/workflow/index.js";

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

function readJson(filePath: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(filePath, "utf-8")) as Record<string, unknown>;
}

function makeAnalysisJson(tag: string): string {
  return JSON.stringify(
    {
      characterFeatures: {
        summary: `测试角色特征-${tag}`,
        outfit: "青岚高领斗篷配铜色徽章与深蓝裙装",
        palette: ["#1e7a5c 青岚绿", "#d4af37 铜金", "#f4f6f8 月白"],
      },
      basePrompt: "consistent anime traveler wearing teal cloak and brass brooch clean light",
      variations: [
        { title: "正面全身", compositionPrompt: "front full-body standing pose" },
        { title: "侧面特写", compositionPrompt: "three-quarter portrait close-up" },
        { title: "背面斗篷", compositionPrompt: "back view showing cloak drape" },
        { title: "动态转身", compositionPrompt: "dynamic turning action pose" },
      ],
    },
    null,
    2,
  );
}

class ControlledFlowMock implements FlowImageCommandExecutor {
  readonly generatedItemIndices: number[] = [];
  readonly downloadedRefs: string[] = [];
  disconnectOnceOnItem: number | null;
  disconnectedAlready = false;
  seedBase: number;
  mediaState: "succeeded" | "unknown" = "succeeded";

  constructor(opts?: { disconnectOnceOnItem?: number | null; seedBase?: number }) {
    this.disconnectOnceOnItem = opts?.disconnectOnceOnItem ?? null;
    this.seedBase = opts?.seedBase ?? 700;
  }

  async run(request: FlowImageCommandRequest): Promise<FlowCommandResult> {
    const itemIdx = Number(getFlag(request.argv, "--item-index") ?? "1");
    if (request.action === "image_quote") {
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          provider: "flow",
          credit_pool: "daily_flow_credits",
          credit_pool_verified: true,
          credits_per_item: 2,
          available_credits: 60,
        }),
        stderr: "",
        timedOut: false,
      };
    }
    if (request.action === "image_generate") {
      this.generatedItemIndices.push(itemIdx);
      const outPath = getFlag(request.argv, "--output")!;
      if (this.disconnectOnceOnItem === itemIdx && !this.disconnectedAlready) {
        this.disconnectedAlready = true;
        return {
          exitCode: 1,
          stdout: JSON.stringify({
            status: "disconnected",
            receipt_lost: true,
            remote_id: `v26_flow_rem_${itemIdx}`,
          }),
          stderr: "ECONNRESET receipt lost after submit",
          timedOut: false,
        };
      }
      fs.writeFileSync(outPath, encodeValidPng(96, 128, this.seedBase + itemIdx));
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          provider: "flow",
          remote_id: `v26_flow_rem_${itemIdx}`,
          remote_artifact_ref: `v26_flow_rem_${itemIdx}#png`,
          credit_pool: "daily_flow_credits",
          actual_credits: 2,
          settlement_source: "platform_verified",
        }),
        stderr: "",
        timedOut: false,
      };
    }
    if (request.action === "media_status") {
      const remoteId = getFlag(request.argv, "--id") ?? "v26_flow_rem_3";
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          provider: "flow",
          state: this.mediaState,
          remote_id: remoteId,
          remote_artifact_ref: `${remoteId}#png`,
          credit_pool: "daily_flow_credits",
          actual_credits: 2,
          settlement_source: "platform_verified",
        }),
        stderr: "",
        timedOut: false,
      };
    }
    if (request.action === "media_download") {
      const ref = getFlag(request.argv, "--id") ?? "v26_flow_rem_3#png";
      this.downloadedRefs.push(ref);
      const m = /_(\d+)#/.exec(ref);
      const idx = m ? Number(m[1]) : 3;
      const outPath = getFlag(request.argv, "--output")!;
      fs.writeFileSync(outPath, encodeValidPng(96, 128, this.seedBase + idx));
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          provider: "flow",
          remote_artifact_ref: ref,
          downloaded: true,
        }),
        stderr: "",
        timedOut: false,
      };
    }
    throw new Error(`Unexpected Flow action: ${request.action}`);
  }
}

class ControlledPlaygroundBridge implements PlaygroundAutomationBridge {
  readonly id = "v26-controlled-playground";
  readonly kind = "test_double" as const;
  readonly liveOnlineVerified = false as const;
  readonly accountAlias: string;
  submitClickCount = 0;
  lastSessionRef = "pg_v26_sess_001";
  lastOutputText = "";

  constructor(accountAlias: string) {
    this.accountAlias = accountAlias;
  }

  getCapabilities(): PlaygroundBridgeCapabilities {
    return {
      connected: true,
      permitBindingReliable: true,
      antiDuplicateGuardAvailable: true,
      description: "V26 受控离线 Playground 桥接器",
    };
  }

  async observePage(params: {
    permitId: string;
    permitNonce: string;
    stage: "pre_upload" | "pre_submit" | "reconcile";
  }): Promise<PlaygroundDomObservation> {
    return {
      accountAlias: this.accountAlias,
      expectedAccountAlias: this.accountAlias,
      accountChanged: false,
      selectedModel: "gemini-2.5-pro",
      pageMode: "playground_normal",
      observedPageUrl: "https://aistudio.google.com/prompts/new_chat",
      pageStructureVerified: true,
      loginChallengeDetected: false,
      sessionExpired: false,
      verificationChallengeDetected: false,
      billingIndicator: "free_tier",
      hasPaidApiKey: false,
      hasLinkedBillingProject: false,
      billingBadgeText: "Free Tier",
      permitBindingReliable: true,
      antiDuplicateGuardAvailable: true,
      boundPermitNonce: params.stage === "pre_submit" ? params.permitNonce : null,
      domControlsPresent: {
        promptInput: true,
        modelSelector: true,
        runButton: true,
        billingIndicator: true,
        attachmentInput: true,
      },
      sessionRef: this.lastSessionRef,
    };
  }

  async fillAndAttach(params: {
    permitId: string;
    permitNonce: string;
    targetModel: string;
    promptText: string;
    attachmentRealPaths: string[];
    attachmentSha256List: string[];
  }): Promise<PlaygroundFillAndAttachResult> {
    return {
      filled: true,
      attachedCount: params.attachmentRealPaths.length,
      boundPermitNonce: params.permitNonce,
      sessionRef: this.lastSessionRef,
    };
  }

  async submitAndReadback(params: {
    permitId: string;
    permitNonce: string;
    antiDuplicateLockKey: string;
    targetModel: string;
    expectedVariationCount: number;
    onBeforeClickSubmit: () => Promise<void>;
  }): Promise<PlaygroundSubmitAndReadbackResult> {
    await params.onBeforeClickSubmit();
    this.submitClickCount += 1;
    this.lastOutputText = makeAnalysisJson("auto");
    return {
      status: "completed",
      remoteSessionRef: this.lastSessionRef,
      rawOutputText: this.lastOutputText,
      completedAt: "2026-12-29T09:05:00.000Z",
      submitClickCount: this.submitClickCount,
    };
  }

  async lookupExistingSessionResult(): Promise<PlaygroundSessionLookupResult> {
    if (this.lastOutputText) {
      return {
        state: "found_output",
        remoteSessionRef: this.lastSessionRef,
        rawOutputText: this.lastOutputText,
        completedAt: "2026-12-29T09:05:00.000Z",
      };
    }
    return { state: "unknown", note: "暂无历史输出" };
  }
}

function countColabNewCalls(stateFilePath: string): number {
  if (!fs.existsSync(stateFilePath)) return 0;
  const st = readJson(stateFilePath);
  const inv = Array.isArray(st.invocations) ? st.invocations : [];
  return inv.filter((entry) => {
    const rec = entry as { sub?: unknown; args?: unknown };
    return rec.sub === "new" || (Array.isArray(rec.args) && rec.args[0] === "new");
  }).length;
}

function buildFourFlowImageSteps(refPath: string): PlanStepInput[] {
  return [1, 2, 3, 4].map((idx) => ({
    stepId: `flow_img_${idx}`,
    title: `Flow 参考图 #${idx}`,
    platform: "flow",
    action: "flow:generate_image",
    inputs: [refPath],
    prompt: `consistent character reference pose variation ${idx}`,
    modelId: "imagen-3",
    aspectRatio: "3:4",
    outputWidth: 96,
    outputHeight: 128,
    count: 1,
    flowImageIndex: idx,
    flowTotalImages: 4,
    creditPool: "daily_flow_credits",
    creditsPerItemUpperBound: 2,
  }));
}

function setupHarness(opts?: {
  disconnectOnceOnItem?: number | null;
  autoPlayground?: boolean;
  seedBase?: number;
}) {
  const root = createTempDir("ai-hub-v26-e2e-");
  const dataDir = path.join(root, "data");
  const wsDir = path.join(root, "workspace");
  const refDir = path.join(wsDir, "refs");
  const outDir = path.join(wsDir, "AIHub", "outputs");
  const scriptsDir = path.join(wsDir, "scripts");
  fs.mkdirSync(refDir, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });
  fs.mkdirSync(scriptsDir, { recursive: true });

  const refPath = path.join(refDir, "source-ref.png");
  fs.writeFileSync(refPath, encodeValidPng(96, 128, 101));

  const trialScriptPath = path.join(scriptsDir, "smoke-check.py");
  fs.writeFileSync(
    trialScriptPath,
    "import json\nprint('AIHUB_OUTPUT_JSON:' + json.dumps({'remotePath':'/content/outputs/smoke-report.json','fileName':'smoke-report.json','kind':'training_report','title':'试跑核验报告','mimeType':'application/json'}))\nprint('smoke check ok')\n",
    "utf-8",
  );

  const syntheticEmail = "v26.synthetic@example.test";
  const stateFilePath = path.join(root, "fake-colab-state.json");
  fs.writeFileSync(
    stateFilePath,
    JSON.stringify(
      {
        version: "0.8.1",
        email: syntheticEmail,
        authProvider: "oauth2",
        authError: null,
        balanceCu: 60.0,
        burnRatePerActive: 0.5,
        execCuDeduction: 0.1,
        nextEndpointSeq: 1,
        sessions: [
          {
            sessionName: "unrelated-user-nb",
            endpoint: "m-s-ext-9001",
            hardware: "T4",
            machineShape: "Standard",
            variant: "GPU",
            hasLocalRecord: true,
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
        behaviors: {},
      },
      null,
      2,
    ),
    "utf-8",
  );

  let nowMs = Date.parse("2026-12-29T09:00:00.000Z");
  const clock = () => new Date(nowMs);

  const db = new HubDatabase(dataDir);
  const project = db.upsertWorkspaceProject({
    workspacePath: wsDir,
    projectAlias: "V26跨平台验收项目",
  });
  const policyEngine = new PolicyEngine({ db, clock });
  const aiStudioStore = new AiStudioStore(dataDir);
  const aiStudioAdapter = new AiStudioAdapter(aiStudioStore);
  const geminiChat = new GeminiChatEngine(aiStudioStore, { clock });

  const colabRuntimeLedger = new ColabRuntimeLedger(db);
  const colabStandaloneLedger = new ColabStandaloneRuntimeLedger(db);
  const colabHandoffLedger = new ColabRuntimeHandoffLedger(db);

  const colabRunner = new ProcessColabExecRunner({
    locateOptions: { explicitExecutablePath: fakeColabCliPath },
    readOnlyStrict: false,
    env: { ...process.env, FAKE_COLAB_STATE_FILE: stateFilePath },
  });
  const whoamiHash = crypto
    .createHash("sha256")
    .update(syntheticEmail)
    .digest("hex")
    .slice(0, 4);
  const policyAccountAlias = derivePolicyBindableAccountAlias(
    `v2***@e***（#${whoamiHash} · oauth2）`,
  );
  recordControlledVerificationEvidenceForTest(db, {
    projectId: project.projectId,
    accountAlias: policyAccountAlias,
    executablePath: fakeColabCliPath,
    cliVersion: "0.8.1",
    verificationMode: "controlled_fake_cli",
    verifiedAt: clock().toISOString(),
  });
  const colabEligibilityEvaluator = new ColabStartEligibilityEvaluator({
    db,
    policyEngine,
    runner: colabRunner,
    allowControlledTestEvidence: true,
    clock,
  });

  const colabShortDriver = new ColabShortJobDriver({
    db,
    policyEngine,
    runtimeLedger: colabRuntimeLedger,
    runner: colabRunner,
    eligibilityEvaluator: colabEligibilityEvaluator,
    stagingRootDir: path.join(dataDir, "colab-staging"),
    targetPlatform: "win32",
    controlTimeoutMs: 5000,
    provisionTimeoutMs: 5000,
    transferTimeoutMs: 5000,
    execTimeoutMsOverride: 5000,
    stopTimeoutMs: 5000,
    clock,
  });

  const colabStandaloneDriver = new ColabStandaloneRuntimeDriver({
    db,
    policyEngine,
    runtimeLedger: colabRuntimeLedger,
    standaloneLedger: colabStandaloneLedger,
    runner: colabRunner,
    eligibilityEvaluator: colabEligibilityEvaluator,
    targetPlatform: "win32",
    controlTimeoutMs: 5000,
    provisionTimeoutMs: 5000,
    stopTimeoutMs: 5000,
    clock,
  });

  const colabLongDriver = new ColabLongJobDriver({
    db,
    policyEngine,
    runtimeLedger: colabRuntimeLedger,
    runner: colabRunner,
    eligibilityEvaluator: colabEligibilityEvaluator,
    stagingRootDir: path.join(dataDir, "colab-long-staging"),
    targetPlatform: "win32",
    controlTimeoutMs: 5000,
    provisionTimeoutMs: 5000,
    transferTimeoutMs: 5000,
    stopTimeoutMs: 5000,
    clock,
  });

  const colabReuseDriver = new ColabRuntimeReuseDriver({
    db,
    policyEngine,
    runtimeLedger: colabRuntimeLedger,
    standaloneDriver: colabStandaloneDriver,
    standaloneLedger: colabStandaloneLedger,
    handoffLedger: colabHandoffLedger,
    runner: colabRunner,
    targetPlatform: "win32",
    controlTimeoutMs: 5000,
    transferTimeoutMs: 5000,
    execTimeoutMsOverride: 5000,
    clock,
  });

  const colabCombinedDriver = new ColabCombinedStepDriver({
    shortDriver: colabShortDriver,
    longDriver: colabLongDriver,
    runtimeLedger: colabRuntimeLedger,
    standaloneDriver: colabStandaloneDriver,
    reuseDriver: colabReuseDriver,
  });

  const colabFileBrowser = new ColabFileBrowserService({
    db,
    policyEngine,
    standaloneLedger: colabStandaloneLedger,
    runner: colabRunner,
    controlTimeoutMs: 5000,
    transferTimeoutMs: 5000,
    clock,
  });

  const flowMock = new ControlledFlowMock({
    disconnectOnceOnItem: opts?.disconnectOnceOnItem ?? null,
    seedBase: opts?.seedBase ?? 700,
  });
  const flowDriver = new FlowImageStepDriver({
    db,
    policyEngine,
    executor: flowMock,
    contractMode: "legacy_0_2",
    mode: "real",
  });

  const bridge = opts?.autoPlayground
    ? new ControlledPlaygroundBridge(policyAccountAlias)
    : null;
  const aiAutoDriver = bridge
    ? new AiStudioAutoPlaygroundDriver({
        store: aiStudioStore,
        policyEngine,
        bridge,
        clock,
      })
    : undefined;

  const compositeDriver = new CompositeStepDriver({
    fallback: new SimulatedStepDriver(),
    drivers: {
      colab: colabCombinedDriver,
      flow: flowDriver,
      ...(aiAutoDriver ? { aistudio: aiAutoDriver } : {}),
    },
    shouldRoute: ({ platform, step }) => {
      if (platform === "colab") return true;
      if (platform === "flow") return !step || step.action === "flow:generate_image";
      if (platform === "aistudio" && aiAutoDriver) {
        return Boolean(step && aiAutoDriver.shouldHandleStep(step));
      }
      return false;
    },
  });

  const workerEngine = new WorkerEngine({
    db,
    policyEngine,
    driver: compositeDriver,
    colabRuntimeLedger,
    aiStudioStore,
    clock,
  });

  // Approve policy covering AI Studio + Flow + Colab (including standalone provision & reuse)
  const prop = policyEngine.handlePolicyRequest(
    {
      action: "propose",
      projectId: project.projectId,
      reason: "V26 受控三平台验收预算授权",
      changes: {
        accountAlias: policyAccountAlias,
        outputDirScope: "AIHub/outputs",
        allowedPlatforms: ["aistudio", "flow", "colab"],
        allowedActions: [
          "aistudio:analyze",
          "flow:generate_image",
          "colab:provision_runtime",
          "colab:run_script",
        ],
        addAllowedInputDirs: [
          { path: refDir, label: "参考图目录" },
          { path: outDir, label: "受控输出上传目录" },
        ],
        addApprovedScripts: [
          { path: trialScriptPath, label: "受控试跑脚本", platform: "colab" },
        ],
        aistudio: {
          modelLimits: {
            "gemini-2.5-pro": {
              accountCycleLimit: 10,
              projectLimit: 10,
              taskLimit: 5,
              safetyMargin: 0,
            },
          },
        },
        flow: {
          flowCredits: { accountCycleLimit: 60, projectLimit: 60, taskLimit: 30, safetyMargin: 0 },
          imageCount: { accountCycleLimit: 20, projectLimit: 20, taskLimit: 8, safetyMargin: 0 },
          allowedCreditPools: ["daily_flow_credits"],
        },
        colab: {
          cu: { accountCycleLimit: 40, projectLimit: 40, taskLimit: 20, safetyMargin: 0 },
          durationMinutes: {
            accountCycleLimit: 180,
            projectLimit: 180,
            taskLimit: 60,
            safetyMargin: 0,
          },
          maxConcurrentRuntimes: 2,
          allowedHardware: ["cpu", "t4"],
          windowsExecutionVerified: true,
          minReclaimMarginMinutes: 2,
        },
      },
    },
    "agent",
  );
  assert.ok(prop.proposal);
  policyEngine.confirmPolicyProposal({
    projectId: project.projectId,
    proposalId: prop.proposal.proposalId,
    basePolicyVersion: prop.policyVersion,
    decision: "approve",
    challengeToken: prop.proposal.challengeToken,
  });

  const storedPolicy = policyEngine.getStoredPolicyState(project.projectId);
  const approvedScriptId = storedPolicy.approvedScripts[0]!.scriptId;

  // Record free AI Studio observation matching policy alias
  aiStudioAdapter.syncObservation(project.projectId, {
    accountAlias: policyAccountAlias,
    expectedAccountAlias: policyAccountAlias,
    observedPageUrl: "https://aistudio.google.com/prompts/new_chat",
    selectedModel: "gemini-2.5-pro",
    pageMode: "playground_normal",
    billingIndicator: "free_tier",
    hasPaidApiKey: false,
    hasLinkedBillingProject: false,
    pageStructureVerified: true,
  });

  return {
    root,
    dataDir,
    wsDir,
    refDir,
    refPath,
    trialScriptPath,
    stateFilePath,
    policyAccountAlias,
    approvedScriptId,
    db,
    project,
    policyEngine,
    aiStudioStore,
    aiStudioAdapter,
    geminiChat,
    colabRuntimeLedger,
    colabStandaloneLedger,
    colabStandaloneDriver,
    colabFileBrowser,
    colabRunner,
    flowMock,
    bridge,
    workerEngine,
    clock,
    cleanup: () => {
      try {
        aiStudioStore.close();
      } catch {
        // Ignore if already closed
      }
      try {
        db.close();
      } catch {
        // Ignore double-close after cold restart test
      }
      try {
        fs.rmSync(root, { recursive: true, force: true });
      } catch {
        // Windows SQLite WAL handle release lag — non-fatal temp dir cleanup
      }
    },
  };
}

describe("V26 (#46) Cross-platform end-to-end integration tests", () => {
  it("Flow A: 4 Flow images -> select ONLY 2 -> Gemini analysis -> reuse manual Colab VM + V11 upload (keep_for_user & release_after_run)", async () => {
    const h = setupHarness({ seedBase: 810 });
    try {
      // 1. Produce 4 verified distinct Flow PNG images
      const flowPreview = await h.policyEngine.previewPlan({
        projectId: h.project.projectId,
        goal: "生成 4 张互异 Flow 参考图供反向交接",
        outputDir: "AIHub/outputs",
        steps: buildFourFlowImageSteps(h.refPath),
      });
      assert.equal(flowPreview.canDispatch, true);
      const flowSubmitted = await h.workerEngine.submitPlan(
        {
          projectId: h.project.projectId,
          planId: flowPreview.planId,
          policyVersion: flowPreview.policyVersion,
          requestKey: "v26-flow-a-images",
          dispatchMode: "sync",
          triggerSource: "manual",
        },
        { trustedCallerRole: "panel" },
      );
      assert.equal(
        flowSubmitted.job.status,
        "completed",
        `Flow A image job blocked: ${flowSubmitted.job.blockedCode} / ${flowSubmitted.job.blockedReason}`,
      );
      const flowImages = flowSubmitted.job.artifacts.filter(
        (a) => a.platform === "flow" && a.kind === "image",
      );
      assert.equal(flowImages.length, 4);

      const selectedIds = [flowImages[0]!.artifactId, flowImages[2]!.artifactId];
      const excludedIds = [flowImages[1]!.artifactId, flowImages[3]!.artifactId];
      const excludedFileNames = [
        path.basename(flowImages[1]!.relativePath),
        path.basename(flowImages[3]!.relativePath),
      ];

      // Record exact attachments seen by GeminiChatEngine controlled responder
      const seenAttachmentNames: string[] = [];
      h.geminiChat.setControlledResponder(async (req) => {
        for (const att of req.attachments) {
          seenAttachmentNames.push(att.fileName);
        }
        return {
          replyText: `已仅分析所选 ${req.attachments.length} 张参考图（不含未选图片）。`,
          remoteMessageRef: "gem_v26_rev_01",
        };
      });

      // 2. Launch a manually-owned standalone Colab runtime (1 real fake-CLI `new` call)
      const provPreview = await h.policyEngine.previewPlan({
        projectId: h.project.projectId,
        goal: "用户手动启动 Colab 实例",
        outputDir: "AIHub/outputs",
        steps: [
          {
            stepId: "manual_vm_1",
            title: "启动手动 T4 实例",
            platform: "colab",
            action: "colab:provision_runtime",
            hardware: "cpu",
            maxDurationMinutes: 25,
            reclaimMarginMinutes: 2,
            cuRateUpperBound: 0.5,
            executionChannel: "colab_cli",
          },
        ],
      });
      assert.equal(provPreview.canDispatch, true);
      const provSubmitted = await h.workerEngine.submitPlan(
        {
          projectId: h.project.projectId,
          planId: provPreview.planId,
          policyVersion: provPreview.policyVersion,
          requestKey: "v26-manual-vm-1",
          dispatchMode: "sync",
          triggerSource: "manual",
        },
        { trustedCallerRole: "panel" },
      );
      assert.equal(
        provSubmitted.job.status,
        "completed",
        `Flow A manual VM blocked: ${provSubmitted.job.blockedCode} / ${provSubmitted.job.blockedReason}`,
      );
      const activeRts = h.colabStandaloneLedger.listViewsForProject(h.project.projectId, h.clock());
      assert.equal(activeRts.length, 1);
      const manualRuntime = activeRts[0]!;
      assert.equal(manualRuntime.status, "active");
      assert.equal(countColabNewCalls(h.stateFilePath), 1);

      const aiOverview = h.aiStudioAdapter.getOverviewDetail(h.project.projectId);

      // Subcase A1: keep_for_user -> zero new VM, original scheduledStopAt unextended, active retained
      const resKeep = await executeReverseHandoffFlow({
        db: h.db,
        policyEngine: h.policyEngine,
        workerEngine: h.workerEngine,
        geminiChat: h.geminiChat,
        aiStudioOverview: aiOverview,
        colabFileBrowser: h.colabFileBrowser,
        colabStandaloneLedger: h.colabStandaloneLedger,
        colabRuntimeLedger: h.colabRuntimeLedger,
        getColabNewRuntimeCalls: () => countColabNewCalls(h.stateFilePath),
        projectId: h.project.projectId,
        sourceFlowJobId: flowSubmitted.job.jobId,
        selectedArtifactIds: selectedIds,
        analysisPrompt: "请仅分析我勾选的 2 张参考图并给出构图建议",
        reuseRuntimeId: manualRuntime.runtimeId,
        approvedScriptId: h.approvedScriptId,
        postRunPolicy: "keep_for_user",
        outputDir: "AIHub/outputs",
        requestKey: "v26-rev-keep",
        clock: h.clock,
      });

      assert.equal(resKeep.selectiveHandoffEvidence.totalAvailableArtifacts, 4);
      assert.deepEqual(resKeep.selectiveHandoffEvidence.transferredArtifactIds, selectedIds);
      assert.deepEqual(resKeep.selectiveHandoffEvidence.excludedArtifactIds, excludedIds);
      assert.equal(resKeep.selectiveHandoffEvidence.unselectedExposedCount, 0);
      assert.equal(resKeep.selectiveHandoffEvidence.unselectedTransferredCount, 0);
      assert.equal(resKeep.selectiveHandoffEvidence.grantsNewSpendAuth, false);

      // Verify Gemini saw ONLY the 2 selected images
      assert.equal(seenAttachmentNames.length, 2);
      for (const excName of excludedFileNames) {
        assert.equal(seenAttachmentNames.includes(excName), false);
      }

      // Verify V11 uploaded 2 selected images + 1 analysis JSON with verified SHA-256
      assert.equal(resKeep.uploadedTransfers.length, 3);
      assert.ok(resKeep.uploadedTransfers.every((t) => t.digestMatched));

      // Verify ZERO new Colab VM allocations and original deadline unextended
      assert.equal(resKeep.colabNewRuntimeCallsDelta, 0);
      assert.equal(resKeep.afterScheduledStopAt, resKeep.originalScheduledStopAt);
      assert.equal(resKeep.runtimeReuseEvidence.scheduledStopUnextended, true);
      assert.equal(
        h.colabStandaloneLedger.getByRuntimeId(manualRuntime.runtimeId)?.status,
        "active",
      );
      assert.equal(resKeep.colabJob.status, "completed");
      assert.equal(resKeep.deliveryManifest.resourceReleaseEvidence.hasReleasePending, false);
      assert.equal(resKeep.crossPlatformVerification.activeTier, "controlled_verification");
      assert.equal(resKeep.crossPlatformVerification.realSinglePlatformStatus, "not_run");
      assert.equal(resKeep.crossPlatformVerification.realThreePlatformAutonomousStatus, "not_run");

      // Verify on-disk manifest integrity & zero PII leakage
      const diskManifestPath = path.join(h.wsDir, resKeep.deliveryManifest.manifestRelativePath);
      assert.equal(sha256File(diskManifestPath), resKeep.deliveryManifest.manifestSha256);
      assert.deepEqual(detectSensitivePatterns(fs.readFileSync(diskManifestPath, "utf-8")), []);

      // Subcase A2: release_after_run -> zero new VM, backend sessions release verified!
      const resRelease = await executeReverseHandoffFlow({
        db: h.db,
        policyEngine: h.policyEngine,
        workerEngine: h.workerEngine,
        geminiChat: h.geminiChat,
        aiStudioOverview: aiOverview,
        colabFileBrowser: h.colabFileBrowser,
        colabStandaloneLedger: h.colabStandaloneLedger,
        colabRuntimeLedger: h.colabRuntimeLedger,
        getColabNewRuntimeCalls: () => countColabNewCalls(h.stateFilePath),
        projectId: h.project.projectId,
        sourceFlowJobId: flowSubmitted.job.jobId,
        selectedArtifactIds: selectedIds,
        analysisPrompt: "第二次复用后执行自动释放核验",
        reuseRuntimeId: manualRuntime.runtimeId,
        approvedScriptId: h.approvedScriptId,
        postRunPolicy: "release_after_run",
        outputDir: "AIHub/outputs",
        requestKey: "v26-rev-release",
        clock: h.clock,
      });

      assert.equal(resRelease.colabNewRuntimeCallsDelta, 0);
      assert.equal(resRelease.colabJob.status, "completed");
      assert.equal(resRelease.runtimeReuseEvidence.releaseVerified, true);
      assert.equal(
        h.colabStandaloneLedger.getByRuntimeId(manualRuntime.runtimeId)?.status,
        "released_verified",
      );
      // Total `new` calls across entire Flow A remains strictly 1 (the original manual launch!)
      assert.equal(countColabNewCalls(h.stateFilePath), 1);
    } finally {
      h.cleanup();
    }
  });

  it("Flow B: autonomous AI Studio -> 4 distinct Flow images -> Colab gate -> zero duplicate VM when reusing active runtime", async () => {
    const h = setupHarness({ autoPlayground: true, seedBase: 920 });
    try {
      const steps: PlanStepInput[] = [
        {
          stepId: "s_ai_auto",
          title: "AI Studio 自动分析",
          platform: "aistudio",
          action: "aistudio:analyze",
          inputs: [h.refPath],
          modelId: "gemini-2.5-pro",
          prompt: "分析角色特征并输出 4 条互异构图方案",
          submissionCount: 1,
          handoffMode: "auto_or_handoff",
          expectedVariationCount: 4,
          executionChannel: "playground_auto",
          billingStatus: "free_playground_verified",
        },
        ...buildFourFlowImageSteps(h.refPath).map((s) => ({
          ...s,
          dependsOn: ["s_ai_auto"],
        })),
        {
          stepId: "s_colab_trial",
          title: "Colab 受控试跑",
          platform: "colab",
          action: "colab:run_script",
          dependsOn: ["flow_img_1", "flow_img_2", "flow_img_3", "flow_img_4"],
          scriptId: h.approvedScriptId,
          hardware: "cpu",
          maxDurationMinutes: 15,
          reclaimMarginMinutes: 2,
          cuRateUpperBound: 0.5,
          executionChannel: "colab_cli",
        },
      ];

      // 1) Run with fresh Colab runtime allocation -> exact 1 VM created & released
      const freshRes = await executeAutonomousThreePlatformFlow({
        db: h.db,
        policyEngine: h.policyEngine,
        workerEngine: h.workerEngine,
        colabRuntimeLedger: h.colabRuntimeLedger,
        colabStandaloneLedger: h.colabStandaloneLedger,
        getColabNewRuntimeCalls: () => countColabNewCalls(h.stateFilePath),
        projectId: h.project.projectId,
        goal: "V26 自主三平台闭环（新开单个实例并核实释放）",
        outputDir: "AIHub/outputs",
        steps,
        requestKey: "v26-flow-b-fresh",
        clock: h.clock,
      });

      assert.equal(
        freshRes.job.status,
        "completed",
        `Flow B fresh blocked: ${freshRes.job.blockedCode} / ${freshRes.job.blockedReason}`,
      );
      assert.equal(freshRes.colabGatePassed, true);
      assert.equal(freshRes.verifiedUniqueImages, 4);
      assert.equal(freshRes.colabNewRuntimeCallsDelta, 1);
      assert.equal(freshRes.duplicateRuntimeAvoided, true);
      assert.equal(freshRes.deliveryManifest.trialConclusion.status, "smoke_trial_passed");
      assert.equal(freshRes.crossPlatformVerification.activeTier, "controlled_verification");
      assert.equal(freshRes.crossPlatformVerification.realSinglePlatformStatus, "not_run");
      assert.equal(freshRes.crossPlatformVerification.realThreePlatformAutonomousStatus, "not_run");

      // 2) Pre-launch an active manual Colab runtime -> Flow B reuses it with ZERO duplicate VM allocation!
      const provPreview = await h.policyEngine.previewPlan({
        projectId: h.project.projectId,
        goal: "预留可复用手动实例",
        outputDir: "AIHub/outputs",
        steps: [
          {
            stepId: "s_prov_b",
            title: "启动可复用实例",
            platform: "colab",
            action: "colab:provision_runtime",
            hardware: "cpu",
            maxDurationMinutes: 25,
            reclaimMarginMinutes: 2,
            cuRateUpperBound: 0.5,
            executionChannel: "colab_cli",
          },
        ],
      });
      await h.workerEngine.submitPlan(
        {
          projectId: h.project.projectId,
          planId: provPreview.planId,
          policyVersion: provPreview.policyVersion,
          requestKey: "v26-flow-b-manual-vm",
          dispatchMode: "sync",
          triggerSource: "manual",
        },
        { trustedCallerRole: "panel" },
      );
      const reusableVm = h.colabStandaloneLedger.listViewsForProject(h.project.projectId, h.clock())[0]!;
      assert.equal(reusableVm.status, "active");

      const reuseRes = await executeAutonomousThreePlatformFlow({
        db: h.db,
        policyEngine: h.policyEngine,
        workerEngine: h.workerEngine,
        colabRuntimeLedger: h.colabRuntimeLedger,
        colabStandaloneLedger: h.colabStandaloneLedger,
        getColabNewRuntimeCalls: () => countColabNewCalls(h.stateFilePath),
        projectId: h.project.projectId,
        goal: "V26 自主三平台闭环（复用已有机器不重复申请）",
        outputDir: "AIHub/outputs",
        steps: steps.map((s) =>
          s.platform === "aistudio"
            ? s
            : s.platform === "flow"
              ? { ...s, stepId: `${s.stepId}_r` }
              : {
                  ...s,
                  dependsOn: ["flow_img_1_r", "flow_img_2_r", "flow_img_3_r", "flow_img_4_r"],
                },
        ),
        requestKey: "v26-flow-b-reuse",
        reuseRuntimeId: reusableVm.runtimeId,
        postRunPolicy: "release_after_run",
        clock: h.clock,
      });

      assert.equal(reuseRes.job.status, "completed");
      assert.equal(reuseRes.reusedExistingRuntime, true);
      assert.equal(reuseRes.colabNewRuntimeCallsDelta, 0);
      assert.equal(reuseRes.duplicateRuntimeAvoided, true);
      assert.equal(
        h.colabStandaloneLedger.getByRuntimeId(reusableVm.runtimeId)?.status,
        "released_verified",
      );
    } finally {
      h.cleanup();
    }
  });

  it("Flow C: recovers original jobId across web handoff, Flow #3 disconnect redownload-only, manual pause/resume, and real SQLite cold restart", async () => {
    const h = setupHarness({ disconnectOnceOnItem: 3, seedBase: 1100 });
    const observedJobIds: string[] = [];
    let reopenedDb: HubDatabase | null = null;
    try {
      const steps: PlanStepInput[] = [
        {
          stepId: "s_ai_handoff",
          title: "AI Studio 人工网页接手分析",
          platform: "aistudio",
          action: "aistudio:analyze",
          inputs: [h.refPath],
          modelId: "gemini-2.5-pro",
          prompt: "分析角色特征并返回四条构图差异",
          submissionCount: 1,
          handoffMode: "manual_handoff",
          expectedVariationCount: 4,
          billingStatus: "free_playground_verified",
        },
        ...buildFourFlowImageSteps(h.refPath).map((s, idx) => ({
          ...s,
          dependsOn: idx === 0 ? ["s_ai_handoff"] : [`flow_img_${idx}`],
        })),
        {
          stepId: "s_colab_final",
          title: "Colab 四图门禁后试跑",
          platform: "colab",
          action: "colab:run_script",
          dependsOn: ["flow_img_1", "flow_img_2", "flow_img_3", "flow_img_4"],
          scriptId: h.approvedScriptId,
          hardware: "cpu",
          maxDurationMinutes: 15,
          reclaimMarginMinutes: 2,
          cuRateUpperBound: 0.5,
          executionChannel: "colab_cli",
        },
      ];

      // Submit ONCE within authorized budget -> zero extra approvals needed downstream!
      const preview = await h.policyEngine.previewPlan({
        projectId: h.project.projectId,
        goal: "V26 四类故障原位恢复闭环",
        outputDir: "AIHub/outputs",
        steps,
      });
      assert.equal(preview.canDispatch, true);

      const submitted = await h.workerEngine.submitPlan(
        {
          projectId: h.project.projectId,
          planId: preview.planId,
          policyVersion: preview.policyVersion,
          requestKey: "v26-fault-recovery-job",
          dispatchMode: "sync",
          triggerSource: "agent",
        },
        { trustedCallerRole: "agent" },
      );
      const jobId = submitted.job.jobId;
      observedJobIds.push(jobId);

      // Fault 1: AI Studio pauses at waiting_handoff -> Colab calls MUST be 0!
      assert.equal(
        submitted.job.status,
        "waiting_handoff",
        `Flow C blocked: ${submitted.job.blockedCode} / ${submitted.job.blockedReason}`,
      );
      assert.equal(countColabNewCalls(h.stateFilePath), 0);
      const waitingStep = submitted.job.waitingHandoffSteps?.[0];
      assert.ok(waitingStep);

      const importRes = await h.workerEngine.importAiStudioHandoffResult({
        projectId: h.project.projectId,
        jobId,
        stepId: waitingStep.stepId,
        handoffRef: waitingStep.handoffRef,
        rawResultText: makeAnalysisJson("handoff"),
      });
      assert.ok(importRes.job);
      const webHandoffRecovered = true;

      // Wait briefly for downstream Flow steps to hit Fault 2 (Flow #3 disconnect -> reconciling)
      const waitForJobState = async (
        engine: WorkerEngine,
        predicate: (j: Awaited<ReturnType<WorkerEngine["queryJobs"]>>["jobs"][0]) => boolean,
      ) => {
        for (let i = 0; i < 80; i += 1) {
          const q = engine.queryJobs({ projectId: h.project.projectId, jobId, limit: 1 });
          const j = q.jobs[0]!;
          if (predicate(j)) return j;
          await new Promise((r) => setTimeout(r, 50));
        }
        return engine.queryJobs({ projectId: h.project.projectId, jobId, limit: 1 }).jobs[0]!;
      };

      const afterDisconnect = await waitForJobState(
        h.workerEngine,
        (j) => j.status === "reconciling" || j.steps.find((s) => s.stepId === "flow_img_3")?.status === "reconciling",
      );
      observedJobIds.push(afterDisconnect.jobId);
      assert.equal(afterDisconnect.steps.find((s) => s.stepId === "flow_img_3")?.status, "reconciling");
      // Gate remains strictly closed while image #3 is unsettled!
      assert.equal(countColabNewCalls(h.stateFilePath), 0);

      // Fault 3: User manually pauses the job before reconciling image #3 -> image #4 MUST NOT auto-run while paused!
      const pausedCtrl = await h.workerEngine.handleControl(
        {
          projectId: h.project.projectId,
          jobId,
          action: "pause_job",
          expectedVersion: afterDisconnect.controlVersion,
        },
        "panel",
      );
      assert.equal(pausedCtrl.applied, true);

      // Reconcile image #3 -> remote_succeeded -> redownload_only with 0 regeneration!
      const genCallsBeforeReconcile = h.flowMock.generatedItemIndices.filter((i) => i === 3).length;
      const recRes = await h.workerEngine.handleControl(
        {
          projectId: h.project.projectId,
          jobId,
          stepId: "flow_img_3",
          action: "reconcile",
        },
        "panel",
      );
      assert.equal(recRes.applied, true);
      const afterRec = await waitForJobState(
        h.workerEngine,
        (j) => {
          const s3 = j.steps.find((s) => s.stepId === "flow_img_3");
          return s3?.status === "completed" || Boolean(s3?.needsArtifactRedownload);
        },
      );
      const s3AfterRec = afterRec.steps.find((s) => s.stepId === "flow_img_3");
      if (s3AfterRec?.needsArtifactRedownload) {
        const rd = await h.workerEngine.handleControl(
          {
            projectId: h.project.projectId,
            jobId,
            stepId: "flow_img_3",
            action: "redownload_artifact",
          },
          "panel",
        );
        assert.equal(rd.applied, true);
      }
      assert.equal(
        h.flowMock.generatedItemIndices.filter((i) => i === 3).length,
        genCallsBeforeReconcile,
      );
      // Verify image #4 did NOT auto-submit while job is manually paused!
      assert.equal(h.flowMock.generatedItemIndices.includes(4), false);
      assert.equal(countColabNewCalls(h.stateFilePath), 0);

      // Fault 4: COLD SERVER RESTART — close HubDatabase cleanly and reopen on exact same SQLite file!
      h.db.close();

      reopenedDb = new HubDatabase(h.dataDir);
      const reopenedPolicy = new PolicyEngine({ db: reopenedDb, clock: h.clock });
      const reopenedAiStore = new AiStudioStore(h.dataDir);
      const reopenedLedger = new ColabRuntimeLedger(reopenedDb);
      const reopenedRunner = new ProcessColabExecRunner({
        locateOptions: { explicitExecutablePath: fakeColabCliPath },
        readOnlyStrict: false,
        env: { ...process.env, FAKE_COLAB_STATE_FILE: h.stateFilePath },
      });
      const reopenedEligibilityEvaluator = new ColabStartEligibilityEvaluator({
        db: reopenedDb,
        policyEngine: reopenedPolicy,
        runner: reopenedRunner,
        allowControlledTestEvidence: true,
        clock: h.clock,
      });
      const reopenedColabDriver = new ColabShortJobDriver({
        db: reopenedDb,
        policyEngine: reopenedPolicy,
        runtimeLedger: reopenedLedger,
        runner: reopenedRunner,
        eligibilityEvaluator: reopenedEligibilityEvaluator,
        stagingRootDir: path.join(h.dataDir, "colab-staging"),
        targetPlatform: "win32",
        controlTimeoutMs: 5000,
        provisionTimeoutMs: 5000,
        transferTimeoutMs: 5000,
        execTimeoutMsOverride: 5000,
        stopTimeoutMs: 5000,
        clock: h.clock,
      });
      const reopenedFlowDriver = new FlowImageStepDriver({
        db: reopenedDb,
        policyEngine: reopenedPolicy,
        executor: h.flowMock,
        contractMode: "legacy_0_2",
        mode: "real",
      });
      const reopenedWorker = new WorkerEngine({
        db: reopenedDb,
        policyEngine: reopenedPolicy,
        driver: new CompositeStepDriver({
          fallback: new SimulatedStepDriver(),
          drivers: { colab: reopenedColabDriver, flow: reopenedFlowDriver },
          shouldRoute: ({ platform, step }) => {
            if (platform === "colab") return !step || step.action === "colab:run_script";
            if (platform === "flow") return !step || step.action === "flow:generate_image";
            return false;
          },
        }),
        colabRuntimeLedger: reopenedLedger,
        aiStudioStore: reopenedAiStore,
        clock: h.clock,
      });

      await reopenedWorker.reconcileOnStartup();
      const postRestartJob = reopenedWorker.queryJobs({
        projectId: h.project.projectId,
        jobId,
        limit: 1,
      }).jobs[0]!;
      observedJobIds.push(postRestartJob.jobId);
      assert.equal(postRestartJob.jobId, jobId);

      // Resume manually paused job after cold restart -> runs image #4 + Colab gate + verified release!
      const resumeCtrl = await reopenedWorker.handleControl(
        {
          projectId: h.project.projectId,
          jobId,
          action: "resume_job",
          expectedVersion: postRestartJob.controlVersion,
        },
        "panel",
      );
      assert.equal(resumeCtrl.applied, true);
      const manualPauseResumed = true;

      const finalJob = await waitForJobState(
        reopenedWorker,
        (j) => j.status === "completed" || j.status === "failed" || j.status === "blocked",
      );
      observedJobIds.push(finalJob.jobId);
      assert.equal(
        finalJob.status,
        "completed",
        `Flow C final blocked: ${finalJob.blockedCode} / ${finalJob.blockedReason}`,
      );
      assert.equal(finalJob.jobId, jobId);

      // Ensure all 4 images are openable PNGs with distinct SHA-256
      const flowArts = finalJob.artifacts.filter(
        (a) => a.platform === "flow" && a.kind === "image",
      );
      assert.equal(flowArts.length, 4);
      const uniqueShas = new Set(flowArts.map((a) => a.sha256));
      assert.equal(uniqueShas.size, 4);
      for (const art of flowArts) {
        const bytes = fs.readFileSync(path.join(h.wsDir, art.relativePath));
        const inspected = inspectFlowImageBytes(bytes);
        assert.equal(inspected.decodable, true);
      }

      // Regenerate & verify manifest
      const manifest: WorkflowDeliveryManifest = generateAndPersistDeliveryManifest({
        db: reopenedDb,
        job: finalJob,
        colabRuntimeLedger: reopenedLedger,
        nowIso: h.clock().toISOString(),
      });
      assert.equal(manifest.trialConclusion.status, "smoke_trial_passed");
      assert.equal(manifest.resourceReleaseEvidence.allOwnedRuntimesReleasedVerified, true);
      assert.equal(manifest.crossPlatformVerification?.activeTier, "web_handoff_verification");
      assert.equal(manifest.crossPlatformVerification?.realSinglePlatformStatus, "not_run");
      assert.equal(
        manifest.crossPlatformVerification?.realThreePlatformAutonomousStatus,
        "not_run",
      );
      assert.deepEqual(detectSensitivePatterns(JSON.stringify(manifest)), []);

      // Validate 4-fault recovery summary
      const report = buildCrossPlatformFaultRecoveryReport({
        job: finalJob,
        observedJobIds,
        webHandoffRecovered,
        manualPauseResumed,
        coldRestartRecovered: true,
        extraApprovalPromptsCount: 0,
      });
      assert.equal(report.allFourFaultsRecovered, true);
      assert.equal(report.sameJobIdPreserved, true);
      assert.equal(report.regenerationCount, 0);
      assert.equal(report.unsettledBlindResubmits, 0);
      assert.ok(HUB_ERROR_CODES.SUBMISSION_UNKNOWN);
    } finally {
      try {
        reopenedDb?.close();
      } catch {
        // Already closed
      }
      h.cleanup();
    }
  });
});
