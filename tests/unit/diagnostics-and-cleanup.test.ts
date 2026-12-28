import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  AdapterRegistry,
  AiStudioAdapter,
  AiStudioStore,
  ColabRuntimeLedger,
  type PlatformAdapter,
} from "../../src/adapters/index.js";
import {
  HUB_ERROR_CODES,
  detectSensitivePatterns,
  type HostDiagnostics,
  type PlatformStatusSummary,
} from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";
import { SimulatedStepDriver } from "../../src/worker/index.js";
import { HubService, formatDiagnosticsResultAsText } from "../../src/server/snapshot.js";

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const HOST_AUX_PANE: HostDiagnostics = {
  clientName: "AntigravityDesktop",
  clientVersion: "2.43.1",
  protocolVersion: "2026-01-26",
  supportsMcpUi: true,
  supportsAntigravityAuxPane: true,
  uiRenderMode: "aux_pane_capable",
  uiRenderNote: "支持原生右侧栏 aux_pane。",
};

function createDeterministicAdapters(aiStudio: AiStudioAdapter): AdapterRegistry {
  const colabAdapter: PlatformAdapter = {
    id: "colab",
    displayName: "Google Colab",
    officialUrl: "https://colab.research.google.com/",
    async getStatus(): Promise<PlatformStatusSummary> {
      return {
        id: "colab",
        displayName: "Google Colab",
        connectionStatus: "connected",
        connectionStatusLabel: "已连接",
        capabilityLevel: "readonly",
        capabilityLevelLabel: "仅只读",
        accountAlias: "主测试号#a1b2c3",
        sampledAt: "2026-12-28T15:00:00.000Z",
        dataSourceLabel: "本机 Colab CLI 只读采样",
        freshness: "verified",
        dependency: {
          name: "google-colab-cli",
          installed: true,
          version: "0.8.1",
          locationLabel: "C:\\Users\\alice_secret\\.local\\bin\\colab.exe",
        },
        metrics: [
          {
            key: "total_cu",
            label: "账户总 CU",
            value: 50,
            displayValue: "50.00 CU",
            unit: "CU",
            source: "platform_verified",
            freshness: "verified",
          },
          {
            key: "est_burn",
            label: "任务保守估算",
            value: 1.5,
            displayValue: "1.50 CU",
            unit: "CU",
            source: "estimated",
            freshness: "verified",
          },
        ],
        runtimes: [
          {
            id: "rt-colab-running-01",
            sessionName: "aihub-train-01",
            hardware: "T4",
            machineShape: "standard",
            variant: "GPU",
            status: "运行中（BUSY）",
            ownership: "hub_owned",
            ownershipLabel: "本任务自建",
            ownershipReason: "已匹配当前项目自建运行时登记",
            hasLocalRecord: true,
            stopAllowed: false,
          },
        ],
        runtimeListStatus: "verified",
        missingPreconditions: [],
        nextStep: "保持监控并在完成后回收。",
        officialUrl: "https://colab.research.google.com/",
      };
    },
  };

  const flowAdapter: PlatformAdapter = {
    id: "flow",
    displayName: "Google Flow",
    officialUrl: "https://labs.google/fx/tools/flow",
    async getStatus(): Promise<PlatformStatusSummary> {
      return {
        id: "flow",
        displayName: "Google Flow",
        connectionStatus: "degraded",
        connectionStatusLabel: "部分受限",
        capabilityLevel: "readonly",
        capabilityLevelLabel: "仅只读",
        accountAlias: "主测试号#a1b2c3",
        sampledAt: "2026-12-28T15:00:00.000Z",
        dataSourceLabel: "隔离 gflow-cli 只读采样",
        freshness: "verified",
        metrics: [
          {
            key: "daily_flow_credits",
            label: "每日 Flow 积分",
            value: 10,
            displayValue: "10 积分",
            unit: "积分",
            source: "platform_verified",
            freshness: "verified",
          },
          {
            key: "monthly_flow_credits",
            label: "月度 Flow 积分",
            value: null,
            displayValue: "未知",
            unit: "积分",
            source: "unknown",
            freshness: "unverified",
          },
        ],
        missingPreconditions: ["月度池读数须前往 Flow 官网核对"],
        nextStep: "查看官方活动页核对积分。",
        officialUrl: "https://labs.google/fx/tools/flow",
        error: {
          code: HUB_ERROR_CODES.RATE_LIMITED,
          message:
            "模拟限流携带泄露样本 AIzaSyMockDiagnosticKey1234567890abcd Cookie: SID=secret_sid_val; SAPISID=secret_sapisid C:\\Users\\alice_secret\\token.json",
          retryable: true,
          possibleCharge: false,
          nextAction: "稍后退避重试。",
        },
      };
    },
  };

  return new AdapterRegistry([colabAdapter, flowAdapter, aiStudio]);
}

async function authorizeFlowAndColab(
  service: HubService,
  projectId: string,
  accountAlias: string,
  flowCap = 10,
): Promise<number> {
  const propOut = await service.handlePolicy(
    {
      action: "propose",
      projectId,
      reason: "T16 测试授权预算",
      changes: {
        accountAlias,
        timeZone: "Asia/Shanghai",
        cycleType: "daily",
        allowedPlatforms: ["flow", "colab", "aistudio"],
        allowedActions: ["flow:generate_image", "colab:inspect", "aistudio:analyze"],
        flow: {
          flowCredits: {
            accountCycleLimit: flowCap,
            projectLimit: flowCap,
            taskLimit: flowCap,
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
        aistudio: {
          modelLimits: {
            "gemini-2.5-pro": { accountCycleLimit: 20, projectLimit: 20, taskLimit: 5, safetyMargin: 0 },
          },
        },
      },
    },
    "agent",
    HOST_AUX_PANE,
  );
  assert.equal(propOut.isError, false);
  const proposal = propOut.result!.proposal!;
  const confirmOut = await service.confirmPolicyProposal(
    {
      projectId,
      proposalId: proposal.proposalId,
      basePolicyVersion: proposal.basePolicyVersion,
      challengeToken: proposal.challengeToken,
      decision: "approve",
    },
    HOST_AUX_PANE,
  );
  assert.equal(confirmOut.isError, false);
  return confirmOut.result!.policyVersion;
}

describe("T16 DiagnosticsService: desensitized diagnostics export, cross-project isolation, preview-before-cleanup, 4-pillar protection, and post-cleanup restart recovery", () => {
  it("AC1 & AC3: exports complete project-A diagnostics with versions, stages, host caps, failures, redacted events, and usage sources while keeping secrets, cookies, challengeTokens, raw prompts, paths, and project-B data strictly 0", async () => {
    const dataDir = createTempDir("ai-hub-t16-ac1-data-");
    const wsA = createTempDir("ai-hub-t16-ac1-wsA-");
    const wsB = createTempDir("ai-hub-t16-ac1-wsB-");

    const db = new HubDatabase(dataDir);
    const aiStore = new AiStudioStore(dataDir);
    const aiStudio = new AiStudioAdapter(aiStore);
    const adapters = createDeterministicAdapters(aiStudio);
    const remoteStorePath = path.join(dataDir, "simulated-remote-ledger.json");
    const stepDriver = new SimulatedStepDriver({ remoteStorePath });
    const service = new HubService({
      db,
      adapters,
      aiStudio,
      stepDriver,
      clock: () => new Date("2026-12-28T15:05:00.000Z"),
    });

    try {
      // Confirm merged Wave 4 migration schemaVersion remains 4 (zero migration conflict across #10/#12/#14/#17!)
      assert.equal(db.schemaVersion, 4, "Merged Wave 4 migration schemaVersion MUST remain 4");

      const projA = db.upsertWorkspaceProject({ workspacePath: wsA, projectAlias: "诊断目标项目Alpha" });
      const projB = db.upsertWorkspaceProject({ workspacePath: wsB, projectAlias: "机密竞品项目Beta" });

      const vA = await authorizeFlowAndColab(service, projA.projectId, "账号Alpha", 12);
      const vB = await authorizeFlowAndColab(service, projB.projectId, "账号Beta", 12);

      // Create PENDING proposals in BOTH Project A and Project B (must NEVER leak challengeToken!)
      const pendingA = await service.handlePolicy(
        {
          action: "propose",
          projectId: projA.projectId,
          reason: "待核准提额测试A",
          changes: {
            flow: { flowCredits: { accountCycleLimit: 20 } },
          },
        },
        "agent",
        HOST_AUX_PANE,
      );
      const challengeTokenA = pendingA.result!.proposal!.challengeToken;
      assert.ok(challengeTokenA.length >= 16);

      const pendingB = await service.handlePolicy(
        {
          action: "propose",
          projectId: projB.projectId,
          reason: "待核准提额测试B",
          changes: {
            flow: { flowCredits: { accountCycleLimit: 30 } },
          },
        },
        "agent",
        HOST_AUX_PANE,
      );
      const challengeTokenB = pendingB.result!.proposal!.challengeToken;
      assert.ok(challengeTokenB.length >= 16);

      // Inject AI Studio local drafts with RAW PROMPT TEXT in BOTH Project A and Project B
      const rawPromptA = "SUPER_SECRET_PROMPT_ALPHA_CHARACTER_COSTUME_DETAIL_991188";
      const rawPromptB = "PROJECT_B_CONFIDENTIAL_STORYBOARD_PROMPT_BETA_774422";

      const draftA = aiStore.saveDraft(projA.projectId, {
        title: "Alpha 角色分析草稿",
        targetModel: "gemini-2.5-pro",
        promptText: rawPromptA,
        attachments: [],
      });
      const draftB = aiStore.saveDraft(projB.projectId, {
        title: "Beta 机密草稿",
        targetModel: "gemini-2.5-pro",
        promptText: rawPromptB,
        attachments: [],
      });
      aiStore.incrementLocalCounter(projA.projectId, "gemini-2.5-pro", 2, "2026-12-28");

      // Sync AI Studio observation directly on adapter (mock flowAdapter intentionally returns dirty un-scrubbed error to verify export_diagnostics scrubs it!)
      aiStudio.syncObservation(projA.projectId, {
        accountAlias: "alice.secret@example.com",
        selectedModel: "gemini-2.5-pro",
        pageMode: "playground_normal",
        billingIndicator: "unknown",
        pageStructureVerified: true,
      });

      // Inject raw prompt text inside task_plans.plan_input_json AND create completed + blocked + reconciling jobs in Project A
      const rawPlanPrompt = "RAW_PLAN_INPUT_PROMPT_GAMMA_552211_NEVER_EXPORT";
      const planA = await service.previewPlan(
        {
          projectId: projA.projectId,
          goal: rawPlanPrompt,
          steps: [
            {
              stepId: "s_done",
              title: "步骤一图片生成",
              platform: "flow",
              action: "flow:generate_image",
              count: 1,
              creditPool: "daily_flow_credits",
              creditsPerItemUpperBound: 2,
            },
            {
              stepId: "s_lost",
              title: "步骤二失联待对账",
              platform: "flow",
              action: "flow:generate_image",
              dependsOn: ["s_done"],
              count: 1,
              creditPool: "daily_flow_credits",
              creditsPerItemUpperBound: 2,
            },
          ],
        },
        HOST_AUX_PANE,
      );
      assert.equal(planA.isError, false);
      const planAId = planA.plan!.planId;

      // Also inject custom nested prompt key directly into task_plans.plan_input_json to verify deep inspection
      const customPlanSecret = "DEEP_PLAN_INPUT_SYSTEM_PROMPT_DELTA_663300";
      const conn = db.getConnection();
      const rawPlanInput = conn
        .prepare("SELECT plan_input_json FROM task_plans WHERE plan_id = ?")
        .get(planAId) as { plan_input_json: string };
      const parsedPlanInput = JSON.parse(rawPlanInput.plan_input_json) as Record<string, unknown>;
      parsedPlanInput.systemPrompt = customPlanSecret;
      conn
        .prepare("UPDATE task_plans SET plan_input_json = ? WHERE plan_id = ?")
        .run(JSON.stringify(parsedPlanInput), planAId);

      // Submit Project A job: s_done succeeds (platform_verified), s_lost disconnects (reconciling / SUBMISSION_UNKNOWN)
      const subA = await service.submitJob(
        {
          projectId: projA.projectId,
          planId: planAId,
          policyVersion: vA,
          requestKey: "rk-diag-alpha-1",
          simulation: {
            stepOverrides: {
              s_done: { outcome: "succeed", settlementSource: "platform_verified" },
              s_lost: { outcome: "unknown_submission", remoteStateAfterDisconnect: "unknown" },
            },
          },
        },
        HOST_AUX_PANE,
      );
      assert.equal(subA.isError, false);
      assert.equal(subA.result!.job.status, "reconciling");

      // Submit Project B job so Project B has real jobs, artifacts, and events in the same DB
      const planB = await service.previewPlan(
        {
          projectId: projB.projectId,
          goal: "项目B独立工作流机密目标_BETA_ONLY",
          steps: [
            {
              stepId: "s_b1",
              title: "项目B图片步骤",
              platform: "flow",
              action: "flow:generate_image",
              count: 1,
              creditPool: "daily_flow_credits",
              creditsPerItemUpperBound: 2,
            },
          ],
        },
        HOST_AUX_PANE,
      );
      const subB = await service.submitJob(
        {
          projectId: projB.projectId,
          planId: planB.plan!.planId,
          policyVersion: vB,
          requestKey: "rk-project-beta-secret-key",
        },
        HOST_AUX_PANE,
      );
      assert.equal(subB.isError, false);
      const jobBId = subB.result!.job.jobId;
      const artBId = subB.result!.job.artifacts[0]!.artifactId;

      // Directly inject dirty raw secrets, tokens, cookies, session IDs, personal paths, AND raw prompt echo into Project A's event table to verify exporter scrubs even pre-existing dirty logs!
      const injectedSecrets = [
        "AIzaSyMockDiagnosticKey1234567890abcd",
        "ya29.MockOAuthTokenSecret9876543210",
        "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.sig123456",
        "Bearer SuperSecretBearerToken887766",
        "SID=secret_sid_val",
        "SAPISID=secret_sapisid",
        "__Secure-1PSID=sec1psid_xyz",
        "SIDCC=sec_sidcc_val",
        "JSESSIONID=sess_secret_999",
        "leaked.user@example.com",
        "C:\\Users\\alice_secret\\Documents\\private.txt",
        "/home/bob_secret/.config/token",
      ];
      conn
        .prepare(
          "INSERT INTO project_events (project_id, event_type, summary, created_at) VALUES (?, ?, ?, ?)",
        )
        .run(
          projA.projectId,
          "dirty_debug_sample",
          `故障样本 ${injectedSecrets.join(" | ")} | ${challengeTokenA} | ${rawPromptA} | ${wsA}`,
          "2026-12-28T15:04:00.000Z",
        );

      // Execute diagnostics export for Project A
      const exportOutcome = await service.handleDiagnostics(
        {
          action: "export_diagnostics",
          projectId: projA.projectId,
          writeFile: true,
        },
        HOST_AUX_PANE,
      );
      assert.equal(exportOutcome.isError, false, `Export failed: ${exportOutcome.error?.message}`);
      assert.ok(exportOutcome.exportResult);

      const { diagnostics, exportedFile } = exportOutcome.exportResult!;

      // 1. Verify REQUIRED diagnostic fields
      assert.equal(diagnostics.diagnosticsSchemaVersion, 1);
      assert.equal(diagnostics.hubVersion, "0.1.0");
      assert.equal(diagnostics.snapshotSchemaVersion, 1);
      assert.equal(diagnostics.databaseSchemaVersion, 4);
      assert.equal(diagnostics.project.projectId, projA.projectId);
      assert.equal(diagnostics.project.alias, "诊断目标项目Alpha");
      assert.equal(diagnostics.host.uiRenderMode, "aux_pane_capable");
      assert.equal(diagnostics.platforms.length, 3);
      assert.ok(diagnostics.platforms.some((p) => p.id === "colab" && p.capabilityLevel === "readonly"));
      assert.ok(diagnostics.platforms.some((p) => p.id === "flow" && p.connectionStatus === "degraded"));
      assert.ok(diagnostics.platforms.some((p) => p.id === "aistudio"));

      // Recent failures & blocks with errorCode, possibleCharge, nextAction
      assert.ok(diagnostics.recentFailuresAndBlocks.length >= 2);
      const unknownSubFailure = diagnostics.recentFailuresAndBlocks.find(
        (f) => f.errorCode === HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
      );
      assert.ok(unknownSubFailure, "Must include SUBMISSION_UNKNOWN failure/block entry");
      assert.equal(unknownSubFailure.possibleCharge, true);
      assert.ok(unknownSubFailure.nextAction.length > 0);

      // Usage & settlement sources (all 4 represented: platform_verified, local_counter, estimated, unknown)
      assert.ok(diagnostics.usageSourceCounts.platform_verified > 0);
      assert.ok(diagnostics.usageSourceCounts.local_counter > 0);
      assert.ok(diagnostics.usageSourceCounts.estimated > 0);
      assert.ok(diagnostics.usageSourceCounts.unknown > 0);
      assert.ok(diagnostics.usageByUnit.length > 0);

      // Draft fingerprint present (charCount + sha256) WITHOUT raw prompt text or preview
      assert.equal(diagnostics.aistudio.draftCount, 1);
      assert.equal(diagnostics.aistudio.drafts[0]!.draftId, draftA.draftId);
      assert.equal(diagnostics.aistudio.drafts[0]!.promptCharCount, rawPromptA.length);
      assert.equal(
        diagnostics.aistudio.drafts[0]!.promptSha256,
        crypto.createHash("sha256").update(rawPromptA, "utf-8").digest("hex"),
      );
      assert.equal("promptText" in diagnostics.aistudio.drafts[0]!, false);
      assert.equal("promptPreview" in diagnostics.aistudio.drafts[0]!, false);

      // Exported JSON file exists inside safe relative path under wsA
      assert.ok(exportedFile, "Exported file descriptor must be returned");
      assert.ok(
        exportedFile!.relativePath.startsWith("AIHub/outputs/diagnostics/hub-diagnostics-") &&
          exportedFile!.relativePath.endsWith(".json"),
        `Unexpected relative path: ${exportedFile!.relativePath}`,
      );
      const diskPath = path.resolve(wsA, ...exportedFile!.relativePath.split("/"));
      assert.ok(fs.existsSync(diskPath), "Exported diagnostics JSON file must exist on disk");
      const diskContent = fs.readFileSync(diskPath, "utf-8");
      assert.equal(
        crypto.createHash("sha256").update(diskContent, "utf-8").digest("hex"),
        exportedFile!.sha256,
      );

      // 2. ZERO-TOLERANCE LEAKAGE & CROSS-PROJECT ISOLATION VERIFICATION
      const serializedExport = JSON.stringify(exportOutcome.exportResult);
      const textSummary = formatDiagnosticsResultAsText(exportOutcome);

      for (const [label, payload] of [
        ["structured_export", serializedExport],
        ["disk_json_file", diskContent],
        ["chinese_text_summary", textSummary],
      ] as const) {
        assert.deepEqual(
          detectSensitivePatterns(payload),
          [],
          `${label} failed detectSensitivePatterns`,
        );

        // Zero credentials / tokens / cookies / session IDs / personal paths
        for (const secret of injectedSecrets) {
          assert.equal(payload.includes(secret), false, `${label} leaked secret: ${secret}`);
        }
        assert.equal(payload.includes(wsA), false, `${label} leaked wsA absolute path`);
        assert.equal(payload.includes(wsB), false, `${label} leaked wsB absolute path`);
        assert.equal(/[A-Za-z]:\\/.test(payload), false, `${label} leaked a Windows absolute path`);

        // Zero challengeToken
        assert.equal(payload.includes(challengeTokenA), false, `${label} leaked challengeTokenA`);
        assert.equal(payload.includes(challengeTokenB), false, `${label} leaked challengeTokenB`);

        // Zero prompt raw text (AI Studio drafts & plan_input_json)
        assert.equal(payload.includes(rawPromptA), false, `${label} leaked Project A raw prompt`);
        assert.equal(payload.includes(rawPromptB), false, `${label} leaked Project B raw prompt`);
        assert.equal(payload.includes(rawPlanPrompt), false, `${label} leaked plan goal prompt`);
        assert.equal(
          payload.includes(customPlanSecret),
          false,
          `${label} leaked nested plan_input_json prompt`,
        );

        // Zero Project B data
        for (const projBMarker of [
          projB.projectId,
          "机密竞品项目Beta",
          jobBId,
          planB.plan!.planId,
          draftB.draftId,
          artBId,
          "rk-project-beta-secret-key",
        ]) {
          assert.equal(
            payload.includes(projBMarker),
            false,
            `${label} leaked Project B marker: ${projBMarker}`,
          );
        }
      }
    } finally {
      service.close();
      aiStore.close();
      db.close();
    }
  });

  it("AC2 & AC3: previews exact cleanup scope, protects active/unsettled/reconciling/unreleased/budget/open-draft/disk-materials, survives restart to recover reconciling job with 0 resubmits, and blocks old requestKey replay via tombstone", async () => {
    const dataDir = createTempDir("ai-hub-t16-ac2-data-");
    const ws = createTempDir("ai-hub-t16-ac2-ws-");
    const remoteStorePath = path.join(dataDir, "simulated-remote-ledger.json");

    let db = new HubDatabase(dataDir);
    let aiStore = new AiStudioStore(dataDir);
    let aiStudio = new AiStudioAdapter(aiStore);
    let stepDriver = new SimulatedStepDriver({ remoteStorePath });
    let service = new HubService({
      db,
      adapters: new AdapterRegistry([aiStudio]),
      aiStudio,
      stepDriver,
      clock: () => new Date("2026-12-28T15:10:00.000Z"),
    });

    let projectId = "";
    let completedJobId = "";
    let completedPlanId = "";
    let completedArtifactPath = "";
    let completedArtifactSha = "";
    let completedRequestKey = "rk-completed-cleanable-01";
    let activeJobId = "";
    let reconcilingJobId = "";
    let releasePendingJobId = "";
    let openDraftId = "";
    let closedDraftId = "";
    let policyVersion = 0;

    try {
      const proj = db.upsertWorkspaceProject({ workspacePath: ws, projectAlias: "清理保护项目" });
      projectId = proj.projectId;
      policyVersion = await authorizeFlowAndColab(service, projectId, "清理测试主号", 10);

      // 1. Create COMPLETED settled job (consumes 2 Flow credits) with real disk artifact file
      const planDone = await service.previewPlan(
        {
          projectId,
          goal: "已完成并落盘素材的历史任务",
          steps: [
            {
              stepId: "s_done_1",
              title: "Flow 已完成图片",
              platform: "flow",
              action: "flow:generate_image",
              count: 1,
              creditPool: "daily_flow_credits",
              creditsPerItemUpperBound: 2,
            },
          ],
        },
        HOST_AUX_PANE,
      );
      completedPlanId = planDone.plan!.planId;
      const subDone = await service.submitJob(
        {
          projectId,
          planId: completedPlanId,
          policyVersion,
          requestKey: completedRequestKey,
          simulation: {
            stepOverrides: {
              s_done_1: { outcome: "succeed", settlementSource: "platform_verified" },
            },
          },
        },
        HOST_AUX_PANE,
      );
      assert.equal(subDone.isError, false);
      completedJobId = subDone.result!.job.jobId;
      assert.equal(subDone.result!.job.status, "completed");
      assert.equal(subDone.result!.job.artifacts.length, 1);

      const doneArt = subDone.result!.job.artifacts[0]!;
      completedArtifactPath = path.resolve(ws, ...doneArt.relativePath.split("/"));
      assert.ok(fs.existsSync(completedArtifactPath), "Completed job artifact must exist on disk");
      completedArtifactSha = crypto
        .createHash("sha256")
        .update(fs.readFileSync(completedArtifactPath))
        .digest("hex");
      assert.equal(completedArtifactSha, doneArt.sha256);

      // 2. Create RECONCILING job with unsettled reservation (2 Flow credits) + downstream step
      const planRec = await service.previewPlan(
        {
          projectId,
          goal: "失联待对账且含未结算预留的任务",
          steps: [
            {
              stepId: "s_rec_1",
              title: "Flow 失联步骤",
              platform: "flow",
              action: "flow:generate_image",
              count: 1,
              creditPool: "daily_flow_credits",
              creditsPerItemUpperBound: 2,
            },
            {
              stepId: "s_rec_2",
              title: "Flow 下游等待步骤",
              platform: "flow",
              action: "flow:generate_image",
              dependsOn: ["s_rec_1"],
              count: 1,
              creditPool: "daily_flow_credits",
              creditsPerItemUpperBound: 2,
            },
          ],
        },
        HOST_AUX_PANE,
      );
      const subRec = await service.submitJob(
        {
          projectId,
          planId: planRec.plan!.planId,
          policyVersion,
          requestKey: "rk-reconciling-protected-02",
          simulation: {
            stepOverrides: {
              s_rec_1: {
                outcome: "unknown_submission",
                remoteStateAfterDisconnect: "succeeded_verified",
              },
            },
          },
        },
        HOST_AUX_PANE,
      );
      assert.equal(subRec.isError, false);
      reconcilingJobId = subRec.result!.job.jobId;
      assert.equal(subRec.result!.job.status, "reconciling");

      // 3. Create ACTIVE running job (must be protected!)
      const planAct = await service.previewPlan(
        {
          projectId,
          goal: "仍在运行中的活动任务",
          steps: [
            {
              stepId: "s_act_1",
              title: "运行中步骤",
              platform: "colab",
              action: "colab:inspect",
            },
          ],
        },
        HOST_AUX_PANE,
      );
      const subAct = await service.submitJob(
        {
          projectId,
          planId: planAct.plan!.planId,
          policyVersion,
          requestKey: "rk-active-protected-03",
        },
        HOST_AUX_PANE,
      );
      activeJobId = subAct.result!.job.jobId;
      // Transition to running to simulate live active job in flight
      const conn = db.getConnection();
      conn
        .prepare("UPDATE jobs SET status = 'running', finished_at = NULL WHERE job_id = ?")
        .run(activeJobId);
      conn
        .prepare("UPDATE job_steps SET status = 'running', finished_at = NULL WHERE job_id = ?")
        .run(activeJobId);

      // 4. Create UNRELEASED REMOTE RESOURCE records (running + release_pending linked to a job)
      const planRel = await service.previewPlan(
        {
          projectId,
          goal: "未证实释放的远端算力任务",
          steps: [
            {
              stepId: "s_rel_1",
              title: "Colab 待释放核查步骤",
              platform: "colab",
              action: "colab:inspect",
            },
          ],
        },
        HOST_AUX_PANE,
      );
      const subRel = await service.submitJob(
        {
          projectId,
          planId: planRel.plan!.planId,
          policyVersion,
          requestKey: "rk-release-pending-protected-04",
        },
        HOST_AUX_PANE,
      );
      releasePendingJobId = subRel.result!.job.jobId;
      conn
        .prepare("UPDATE jobs SET status = 'failed', blocked_code = 'RELEASE_PENDING' WHERE job_id = ?")
        .run(releasePendingJobId);

      const resRunning = service.diagnosticsService.registerRemoteResource({
        projectId,
        jobId: activeJobId,
        platform: "colab",
        remoteRef: "colab-runtime-running-xyz",
        sessionName: "aihub-gpu-live",
        hardware: "T4",
        ownership: "hub_owned",
        releaseState: "running",
      });
      const resPending = service.diagnosticsService.registerRemoteResource({
        projectId,
        jobId: releasePendingJobId,
        platform: "colab",
        remoteRef: "colab-runtime-release-pending-abc",
        sessionName: "aihub-gpu-pending",
        hardware: "L4",
        ownership: "hub_owned",
        releaseState: "release_pending",
        note: "后端停机尚未核实，持续告警。",
      });

      // 5. Create Open AI Studio draft (protected) + Closed AI Studio draft (cleanable) + local counter (protected)
      const dClosed = aiStore.saveDraft(projectId, {
        title: "已关闭旧草稿",
        targetModel: "gemini-2.5-pro",
        promptText: "旧草稿提示词内容",
        attachments: [],
      });
      closedDraftId = dClosed.draftId;
      aiStore.closeDraftView(projectId, closedDraftId);

      const dOpen = aiStore.saveDraft(projectId, {
        title: "等待接手的打开中草稿",
        targetModel: "gemini-2.5-pro",
        promptText: "当前打开中待接手提示词",
        attachments: [],
      });
      openDraftId = dOpen.draftId;
      aiStore.incrementLocalCounter(projectId, "gemini-2.5-pro", 3, "2026-12-28");

      // 6. Create a pending policy proposal (must stay protected!)
      await service.handlePolicy(
        {
          action: "propose",
          projectId,
          reason: "待核准提案保护测试",
          changes: { flow: { flowCredits: { accountCycleLimit: 15 } } },
        },
        "agent",
        HOST_AUX_PANE,
      );

      // Guardrail test A: execute_cleanup without previewToken / confirmCleanup MUST be rejected
      const blindAttempt = await service.handleDiagnostics(
        { action: "execute_cleanup", projectId, confirmCleanup: true },
        HOST_AUX_PANE,
      );
      assert.equal(blindAttempt.isError, true);
      assert.equal(blindAttempt.error?.code, HUB_ERROR_CODES.CONFIRMATION_REQUIRED);

      // Step 1: Preview cleanup
      const previewOut = await service.handleDiagnostics(
        { action: "preview_cleanup", projectId },
        HOST_AUX_PANE,
      );
      assert.equal(previewOut.isError, false);
      const preview = previewOut.previewResult!;
      assert.equal(preview.hasCleanableItems, true);
      assert.equal(preview.cleanable.cleanableJobCount, 1);
      assert.equal(preview.cleanable.completedJobs[0]!.jobId, completedJobId);
      assert.equal(preview.cleanable.cleanableClosedDraftCount, 1);
      assert.deepEqual(preview.cleanable.closedDraftIds, [closedDraftId]);
      assert.ok(preview.cleanable.cleanableEventCount > 0);

      // Verify all 4 protection pillars in preview
      assert.ok(preview.protectedItems.activeJobs.some((j) => j.jobId === activeJobId));
      assert.ok(preview.protectedItems.unsettledReservationJobs.some((j) => j.jobId === reconcilingJobId));
      assert.ok(preview.protectedItems.reconcilingJobs.some((j) => j.jobId === reconcilingJobId));
      assert.ok(preview.protectedItems.unreleasedResources.some((r) => r.resourceId === resRunning.resourceId));
      assert.ok(preview.protectedItems.unreleasedResources.some((r) => r.resourceId === resPending.resourceId));
      assert.ok(preview.protectedItems.openDrafts.some((d) => d.draftId === openDraftId));
      assert.equal(preview.protectedItems.pendingProposalsCount, 1);
      assert.ok(
        preview.preservedUserArtifacts.some(
          (a) => a.jobId === completedJobId && a.diskFileExists === true,
        ),
        "Preview must list completed job's local disk artifact as preserved",
      );
      assert.ok(
        preview.protectedItems.preservedBudgetCounters.some(
          (c) => c.platform === "flow" && c.unitKey === "flow_credits" && c.usedMinor === 2 && c.reservedMinor === 2,
        ),
        "Preview must show current-cycle budget counters (used=2, reserved=2) are preserved",
      );

      // Guardrail test B: Stale preview token rejection if stateVersion changes after preview
      db.appendProjectEvent(projectId, "state_changed_test", "模拟预览后新增状态变化");
      const staleAttempt = await service.handleDiagnostics(
        {
          action: "execute_cleanup",
          projectId,
          previewToken: preview.previewToken,
          confirmCleanup: true,
        },
        HOST_AUX_PANE,
      );
      assert.equal(staleAttempt.isError, true);
      assert.equal(staleAttempt.error?.code, HUB_ERROR_CODES.POLICY_CONFLICT);

      // Fresh preview -> Execute cleanup
      const preview2 = (
        await service.handleDiagnostics({ action: "preview_cleanup", projectId }, HOST_AUX_PANE)
      ).previewResult!;

      const execOut = await service.handleDiagnostics(
        {
          action: "execute_cleanup",
          projectId,
          previewToken: preview2.previewToken,
          confirmCleanup: true,
          reason: "T16 安全清理验收",
        },
        HOST_AUX_PANE,
      );
      assert.equal(execOut.isError, false, `Execute cleanup failed: ${execOut.error?.message}`);
      const cleanup = execOut.executeResult!;

      // Verify exact cleaned vs preserved counts
      assert.equal(cleanup.deleted.jobs, 1);
      assert.equal(cleanup.deleted.closedDrafts, 1);
      assert.ok(cleanup.deleted.events > 0);
      assert.equal(cleanup.preserved.diskFilesDeleted, 0);
      assert.equal(cleanup.preserved.budgetCountersIntact, true);
      assert.equal(cleanup.preserved.activeJobsCount, 1);
      assert.equal(cleanup.preserved.unsettledReservationJobsCount, 1);
      assert.equal(cleanup.preserved.reconcilingJobsCount, 1);
      assert.ok(cleanup.preserved.unreleasedResourcesCount >= 2);
      assert.equal(cleanup.preserved.openDraftsCount, 1);
      assert.equal(cleanup.preserved.pendingProposalsCount, 1);
      assert.equal(cleanup.preserved.idempotencyTombstonesCount, 1);

      // Guardrail test C: Replay of already-consumed previewToken MUST fail
      const replayTokenAttempt = await service.handleDiagnostics(
        {
          action: "execute_cleanup",
          projectId,
          previewToken: preview2.previewToken,
          confirmCleanup: true,
        },
        HOST_AUX_PANE,
      );
      assert.equal(replayTokenAttempt.isError, true);
      assert.equal(replayTokenAttempt.error?.code, HUB_ERROR_CODES.POLICY_CONFLICT);

      // Verify disk material file is 100% intact & STILL discoverable via hub_artifacts (both all & by cleaned jobId!)
      assert.ok(fs.existsSync(completedArtifactPath), "Disk material file MUST NOT be deleted!");
      assert.equal(
        crypto.createHash("sha256").update(fs.readFileSync(completedArtifactPath)).digest("hex"),
        completedArtifactSha,
      );
      const artsAll = await service.listArtifacts({ projectId });
      assert.equal(artsAll.isError, false);
      assert.ok(
        artsAll.result!.artifacts.some((a) => a.jobId === completedJobId && a.sha256 === completedArtifactSha),
        "Cleaned job's local material MUST remain discoverable via hub_artifacts",
      );
      const artsByCleanedJob = await service.listArtifacts({ projectId, jobId: completedJobId });
      assert.equal(artsByCleanedJob.isError, false);
      assert.equal(artsByCleanedJob.result!.artifacts.length, 1);

      // Verify surviving jobs & unreleased resources & drafts & budget counters
      const survivingJobs = await service.listJobs({ projectId, limit: 20 });
      const survivingIds = new Set(survivingJobs.result!.jobs.map((j) => j.jobId));
      assert.equal(survivingIds.has(completedJobId), false, "Completed settled job should be cleaned");
      assert.equal(survivingIds.has(activeJobId), true, "Active job MUST be preserved");
      assert.equal(survivingIds.has(reconcilingJobId), true, "Reconciling/unsettled job MUST be preserved");
      assert.equal(survivingIds.has(releasePendingJobId), true, "RELEASE_PENDING job MUST be preserved");

      const survivingResources = service.diagnosticsService.listRemoteResources(projectId, {
        onlyUnreleased: true,
      });
      assert.equal(survivingResources.length, 2);

      assert.ok(aiStore.getDraft(projectId, openDraftId), "Open draft MUST be preserved");
      assert.equal(aiStore.getDraft(projectId, closedDraftId), null, "Closed draft should be cleaned");
      assert.equal(aiStore.getLocalCounter(projectId, "gemini-2.5-pro", "2026-12-28").count, 3);

      // Budget protection: Flow cap=10, used=2 (NOT zeroed!), reserved=2 -> allocatable MUST be 6, NOT 8!
      const flowBudgetAfterCleanup = service.policyEngine
        .getOverview(projectId)
        .budgets.find((b) => b.platform === "flow" && b.unitKey === "flow_credits")!;
      assert.equal(flowBudgetAfterCleanup.accountUsedMinor, 2);
      assert.equal(flowBudgetAfterCleanup.accountReservedMinor, 2);
      assert.equal(flowBudgetAfterCleanup.allocatableMinor, 6);
    } finally {
      service.close();
      aiStore.close();
      db.close();
    }

    // === AC3: RESTART AFTER CLEANUP ===
    // Reopen fresh HubDatabase, AiStudioStore, SimulatedStepDriver, and HubService
    db = new HubDatabase(dataDir);
    aiStore = new AiStudioStore(dataDir);
    aiStudio = new AiStudioAdapter(aiStore);
    stepDriver = new SimulatedStepDriver({ remoteStorePath });
    service = new HubService({
      db,
      adapters: new AdapterRegistry([aiStudio]),
      aiStudio,
      stepDriver,
      clock: () => new Date("2026-12-28T15:15:00.000Z"),
    });

    try {
      // 1. Startup auto-reconciliation MUST recover reconcilingJobId via original remoteRef with 0 resubmits!
      const startupSummary = await service.reconcileOnStartup();
      assert.equal(startupSummary.resubmitCount, 0);
      assert.equal(startupSummary.recoveredSucceeded, 1);
      assert.ok(startupSummary.jobIds.includes(reconcilingJobId));

      const recoveredJob = (
        await service.listJobs({ projectId, jobId: reconcilingJobId })
      ).result!.job!;
      assert.equal(recoveredJob.status, "completed");
      assert.equal(recoveredJob.completedSteps, 2);
      assert.equal(recoveredJob.steps[0]!.attemptCount, 1, "Must NOT resubmit lost step s_rec_1");
      assert.equal(recoveredJob.reconcileSummary?.resubmitCount, 0);

      // Budget after recovery: completedJob (2) + s_rec_1 settled once (2) + s_rec_2 (2) = 6 used, 0 reserved!
      const flowBudgetPostRestart = service.policyEngine
        .getOverview(projectId)
        .budgets.find((b) => b.platform === "flow" && b.unitKey === "flow_credits")!;
      assert.equal(flowBudgetPostRestart.accountUsedMinor, 6);
      assert.equal(flowBudgetPostRestart.accountReservedMinor, 0);
      assert.equal(flowBudgetPostRestart.allocatableMinor, 4);

      // 2. Replay old cleaned job's requestKey with SAME payload -> tombstone idempotent replay, 0 re-exec, 0 charge!
      const replaySame = await service.submitJob(
        {
          projectId,
          planId: completedPlanId,
          policyVersion,
          requestKey: completedRequestKey,
          simulation: {
            stepOverrides: {
              s_done_1: { outcome: "succeed", settlementSource: "platform_verified" },
            },
          },
        },
        HOST_AUX_PANE,
      );
      assert.equal(replaySame.isError, false);
      assert.equal(replaySame.result!.idempotentReplay, true);
      assert.equal(replaySame.result!.job.jobId, completedJobId);
      assert.equal(replaySame.result!.job.safetyAudit.externalRealCalls, 0);
      assert.equal(replaySame.result!.job.artifacts.length, 1);

      const flowBudgetAfterReplay = service.policyEngine
        .getOverview(projectId)
        .budgets.find((b) => b.platform === "flow" && b.unitKey === "flow_credits")!;
      assert.equal(flowBudgetAfterReplay.accountUsedMinor, 6, "Tombstone replay MUST NOT double-charge!");

      // 3. Replay old cleaned job's requestKey with DIFFERENT payload -> IDEMPOTENCY_CONFLICT!
      const replayConflict = await service.submitJob(
        {
          projectId,
          planId: "plan_different_payload",
          policyVersion,
          requestKey: completedRequestKey,
        },
        HOST_AUX_PANE,
      );
      assert.equal(replayConflict.isError, true);
      assert.equal(replayConflict.error?.code, HUB_ERROR_CODES.IDEMPOTENCY_CONFLICT);

      // 4. Preserved disk file is STILL readable & queryable after restart!
      assert.ok(fs.existsSync(completedArtifactPath));
      const postRestartArts = await service.listArtifacts({ projectId, jobId: completedJobId });
      assert.equal(postRestartArts.isError, false);
      assert.equal(postRestartArts.result!.artifacts[0]!.sha256, completedArtifactSha);
    } finally {
      service.close();
      aiStore.close();
      db.close();
    }
  });

  it("Wave 4 cross-ticket guard: protects T09 RELEASE_PENDING colab_owned_runtimes & T13 waiting_handoff jobs during history cleanup", async () => {
    const dir = createTempDir("ai-hub-t16-wave4-guard-");
    const ws = createTempDir("ai-hub-t16-wave4-ws-");
    const db = new HubDatabase(dir);
    const colabRuntimeLedger = new ColabRuntimeLedger(db);
    const aiStore = new AiStudioStore(dir);
    const aiStudio = new AiStudioAdapter(aiStore);
    const adapters = createDeterministicAdapters(aiStudio);
    const stepDriver = new SimulatedStepDriver({
      remoteStorePath: path.join(dir, "sim-ledger.json"),
    });
    const service = new HubService({
      db,
      adapters,
      aiStudio,
      stepDriver,
      colabRuntimeLedger,
      clock: () => new Date("2026-12-28T16:15:00.000Z"),
    });

    try {
      const proj = db.upsertWorkspaceProject({
        workspacePath: ws,
        projectAlias: "Wave4跨票保护验收",
      });
      const projectId = proj.projectId;

      const policyVersion = await authorizeFlowAndColab(service, projectId, "跨票测试账号", 20);

      // Job 1: Completed terminal job whose colab_owned_runtimes record is STILL RELEASE_PENDING!
      const pColab = await service.previewPlan(
        {
          projectId,
          goal: "带未释放Colab记录的任务",
          steps: [
            {
              stepId: "s_colab_rp",
              title: "模拟任务挂接Colab未释放记录",
              platform: "flow",
              action: "flow:generate_image",
              count: 1,
              creditPool: "daily_flow_credits",
              creditsPerItemUpperBound: 2,
            },
          ],
        },
        HOST_AUX_PANE,
      );
      assert.equal(pColab.isError, false);
      const subColab = await service.submitJob(
        {
          projectId,
          planId: pColab.plan!.planId,
          policyVersion,
          requestKey: "req_w4_colab_rp",
          simulation: { stepOverrides: { s_colab_rp: { outcome: "succeed" } } },
        },
        HOST_AUX_PANE,
      );
      assert.equal(subColab.isError, false);
      const colabRpJobId = subColab.result!.job.jobId;
      colabRuntimeLedger.recordRuntimePreProvision({
        runtimeId: "rt_colab_rp_guard_1",
        sessionName: "aihub-rp-guard-01",
        projectId,
        jobId: colabRpJobId,
        stepId: "s_colab_rp",
        attemptId: subColab.result!.job.steps[0]!.attempts[0]!.attemptId,
        accountAlias: "跨票测试账号",
        hardware: "t4",
        reservedCuMinor: 200,
        nowIso: "2026-12-28T16:15:00.000Z",
      });
      colabRuntimeLedger.recordReleasePending({
        runtimeId: "rt_colab_rp_guard_1",
        errorMessage: "模拟后端 sessions 仍可见实例，停机未证实",
        evidence: {
          verified: false,
          status: "release_pending",
          verifiedAt: null,
          runtimeId: "rt_colab_rp_guard_1",
          sessionName: "aihub-rp-guard-01",
          endpoint: "m-s-rp-guard-01",
          hardware: "t4",
          stopExitCode: 1,
          stopTimedOut: false,
          remainingBackendSessionsCount: 2,
          unrelatedSessionsPreservedCount: 1,
          usageBeforeCu: 50,
          usageAfterCu: null,
          usageAfterBurnRateCuPerHour: null,
          summary: "停机未获后端 sessions 证实（RELEASE_PENDING）",
          officialManageUrl: "https://colab.research.google.com/",
          manualVerifySteps: ["前往 Colab 官方页面核实并终止实例"],
        },
        nowIso: "2026-12-28T16:15:05.000Z",
      });

      // Job 2: T13 waiting_handoff job (MUST be protected as active, NOT cleaned!)
      const pHandoff = await service.previewPlan(
        {
          projectId,
          goal: "等待人工网页接手分析",
          steps: [
            {
              stepId: "s_ai_handoff",
              title: "角色分析网页接手",
              platform: "aistudio",
              action: "aistudio:analyze",
              modelId: "gemini-2.5-pro",
              handoffMode: "manual_handoff",
              promptText: "机密跨票测试提示词_SECRET_WAVE4_PROMPT_DO_NOT_LEAK",
              expectedVariationCount: 2,
            },
          ],
        },
        HOST_AUX_PANE,
      );
      assert.equal(pHandoff.isError, false);
      const subHandoff = await service.submitJob(
        {
          projectId,
          planId: pHandoff.plan!.planId,
          policyVersion,
          requestKey: "req_w4_handoff",
        },
        HOST_AUX_PANE,
      );
      assert.equal(subHandoff.isError, false);
      const handoffJobId = subHandoff.result!.job.jobId;
      assert.equal(subHandoff.result!.job.status, "waiting_handoff");

      // Job 3: Cleanable completed Flow job (should be cleaned!)
      const pClean = await service.previewPlan(
        {
          projectId,
          goal: "可安全清理的已完成任务",
          steps: [
            {
              stepId: "s_clean_1",
              title: "正常完成生图",
              platform: "flow",
              action: "flow:generate_image",
              count: 1,
              creditPool: "daily_flow_credits",
              creditsPerItemUpperBound: 2,
            },
          ],
        },
        HOST_AUX_PANE,
      );
      assert.equal(pClean.isError, false);
      const subClean = await service.submitJob(
        {
          projectId,
          planId: pClean.plan!.planId,
          policyVersion,
          requestKey: "req_w4_cleanable",
          simulation: { stepOverrides: { s_clean_1: { outcome: "succeed" } } },
        },
        HOST_AUX_PANE,
      );
      assert.equal(subClean.isError, false);
      const cleanJobId = subClean.result!.job.jobId;

      // Preview cleanup -> ONLY cleanJobId is cleanable; BOTH colabRpJobId and handoffJobId are PROTECTED!
      const previewOut = await service.handleDiagnostics(
        { action: "preview_cleanup", projectId },
        HOST_AUX_PANE,
      );
      assert.equal(previewOut.isError, false);
      const preview = previewOut.previewResult!;
      assert.equal(preview.cleanable.cleanableJobCount, 1);
      assert.equal(preview.cleanable.completedJobs[0]!.jobId, cleanJobId);
      assert.ok(
        preview.protectedItems.unreleasedResources.some(
          (r) => r.resourceId === "rt_colab_rp_guard_1" && r.releaseState === "release_pending",
        ),
        "T09 colab_owned_runtimes RELEASE_PENDING MUST be protected in cleanup preview!",
      );
      assert.ok(
        preview.protectedItems.activeJobs.some(
          (j) => j.jobId === handoffJobId && j.status === "waiting_handoff",
        ),
        "T13 waiting_handoff job MUST be protected in cleanup preview!",
      );

      // Execute cleanup -> cleanJobId removed, colabRpJobId & handoffJobId remain intact!
      const execOut = await service.handleDiagnostics(
        {
          action: "execute_cleanup",
          projectId,
          previewToken: preview.previewToken,
          confirmCleanup: true,
        },
        HOST_AUX_PANE,
      );
      assert.equal(execOut.isError, false);
      assert.equal(execOut.executeResult!.deleted.jobs, 1);
      assert.equal(service.workerEngine.loadJobDetail(projectId, cleanJobId), null);
      assert.ok(service.workerEngine.loadJobDetail(projectId, colabRpJobId));
      assert.ok(service.workerEngine.loadJobDetail(projectId, handoffJobId));

      // Export diagnostics -> includes unreleased Colab runtime & NEVER leaks T13 handoff raw prompt!
      const diagOut = await service.handleDiagnostics(
        { action: "export_diagnostics", projectId, writeFile: false },
        HOST_AUX_PANE,
      );
      assert.equal(diagOut.isError, false);
      const diag = diagOut.exportResult!.diagnostics;
      assert.ok(diag.protectionSummary.unreleasedResourceCount >= 1);
      assert.ok(diag.protectionSummary.activeJobCount >= 1);
      assert.equal(
        JSON.stringify(diag).includes("SECRET_WAVE4_PROMPT_DO_NOT_LEAK"),
        false,
        "Diagnostics export MUST NOT leak T13 handoff raw prompt text!",
      );
    } finally {
      service.close();
      aiStore.close();
      db.close();
    }
  });
});
