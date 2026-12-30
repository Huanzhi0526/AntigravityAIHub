import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  AiStudioMemberConnector,
  AiStudioReasoningMemberChannel,
  AiStudioStore,
  CHROME_NM_PROTOCOL_VERSION,
  DECISION_MODEL_ACCESS_DENIED,
  DECISION_MODEL_PAID_REQUIRED,
  DECISION_MODEL_UNAVAILABLE,
  DEDICATED_DECISION_MODEL_SUBSTITUTION_BLOCKED,
  MODEL_READBACK_MISMATCH,
  PerUserIpcClient,
  PerUserIpcServer,
  derivePerUserPipePath,
  evaluateAiStudioFeasibility,
  runMemberReasoningComparison,
  verifyDedicatedDecisionModelEligibility,
  type NativeMessageEnvelope,
} from "../../src/adapters/aistudio/index.js";
import { detectSensitivePatterns } from "../../src/shared/index.js";

function createTestFeasibility(unlocked: boolean) {
  const base = evaluateAiStudioFeasibility();
  if (!unlocked) return base;
  return {
    ...base,
    overallVerdict: "adoptable" as const,
    liveMemberExecutionUnlocked: true,
    r20ProductionGateStatus: "unlocked" as const,
    qualifyingEvidenceSource: "live_member_session_verified" as const,
    complianceAssessment: {
      ...base.complianceAssessment,
      tosAllowsMemberWebAutomation: true,
      chromeWebStorePublished: true,
      fixedExtensionIdVerified: true,
      userExplicitInstallConfirmed: true,
    },
    minimalChecks: base.minimalChecks.map((c) => ({ ...c, liveStatus: "passed" as const })),
  };
}

function seedVerifiedSession(store: AiStudioStore, projectId: string, model = "gemini-2.5-pro") {
  store.upsertMemberConnectionRecord({
    projectId,
    connectorKind: "native_messaging_ipc",
    executionMode: "isolated_protocol_harness",
    state: "verified_bound",
    boundTabId: "tab_r23_01",
    remoteSessionRef: "sess_r23_01",
    accountAlias: "acct_member_r23",
    expectedAccountAlias: "acct_member_r23",
    membershipConfirmed: true,
    billingConfirmed: "member_web_free_verified",
    activeModel: model,
    verifiedPageUrl: "https://aistudio.google.com/prompts/new_chat",
    lastVerifiedAt: new Date().toISOString(),
    pauseReason: null,
    pauseCode: null,
    updatedAt: new Date().toISOString(),
  });
}

const SAMPLE_OPTIONS = [
  { optionId: "opt_a", label: "方案 A（复用现有模块）", summary: "改造量小，风险低" },
  { optionId: "opt_b", label: "方案 B（重构新服务）", summary: "结构全新但周期长" },
];

const SAMPLE_CRITERIA = [
  { key: "cost", label: "改造成本", weight: 40 },
  { key: "safety", label: "安全与隔离", weight: 60 },
];

const SAMPLE_EVALUATIONS = [
  {
    optionId: "opt_a",
    summaryRationale: "复用已验证门禁并降低迁移风险。",
    criterionScores: [
      { criterionKey: "cost", score: 90, rationale: "只需新增适配器模块" },
      { criterionKey: "safety", score: 85, rationale: "沿用 R04/R20/R06 既有防线" },
    ],
  },
  {
    optionId: "opt_b",
    summaryRationale: "重构范围大，回归验证成本高。",
    criterionScores: [
      { criterionKey: "cost", score: 50, rationale: "需重写核心服务" },
      { criterionKey: "safety", score: 80, rationale: "需重新建立边界验证" },
    ],
  },
];

describe("R23 (#71) AI Studio multi-option reasoning & dedicated decision channel", () => {
  it("enforces R04/R20 production gate by default and forbids ordinary Gemini chat substitution", async () => {
    const store = new AiStudioStore(":memory:");
    const projectId = "proj_aabbccdd0001";
    const prodConnector = new AiStudioMemberConnector({
      store,
      executionMode: "production",
    });

    const elig = await verifyDedicatedDecisionModelEligibility({
      projectId,
      requestedModelId: "gemini-decision",
      memberConnector: prodConnector,
    });
    assert.equal(elig.status, "blocked");
    assert.equal(elig.allowed, false);
    assert.equal(elig.productionUnlocked, false);
    assert.equal(elig.fallbackToOrdinaryChatAllowed, false);
    assert.equal(elig.paidApiFallbackCount, 0);
    assert.equal(elig.liveOnlineStatus, "NOT_RUN");

    const substituted = await verifyDedicatedDecisionModelEligibility({
      projectId,
      requestedModelId: "gemini-decision",
      substituteModelId: "gemini-2.5-pro",
      memberConnector: prodConnector,
    });
    assert.equal(substituted.status, "blocked");
    assert.equal(substituted.errorCode, DEDICATED_DECISION_MODEL_SUBSTITUTION_BLOCKED);

    const runBlocked = await runMemberReasoningComparison({
      store,
      memberConnector: prodConnector,
      projectId,
      mode: "standard_reasoning",
      requestedModelId: "gemini-2.5-pro",
      options: SAMPLE_OPTIONS,
      criteria: SAMPLE_CRITERIA,
    });
    assert.equal(runBlocked.status, "blocked");
    assert.equal(runBlocked.actualModelId, null);
    assert.equal(runBlocked.evaluations.length, 0);
    assert.equal(runBlocked.paidApiFallbackCount, 0);
    assert.equal(runBlocked.fallbackToOrdinaryChatUsed, false);

    assert.equal(detectSensitivePatterns(JSON.stringify({ elig, substituted, runBlocked })).length, 0);
    store.close();
  });

  it("executes standard multi-option reasoning comparison over isolated Named Pipe IPC with verifiable rationale", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aihub-r23-unit-"));
    const store = new AiStudioStore(":memory:");
    const projectId = "proj_aabbccdd0002";
    seedVerifiedSession(store, projectId);

    const endpoint = derivePerUserPipePath({ testNamespace: `r23std${process.pid}`, scopeId: String(Date.now()) });
    const ipcServer = new PerUserIpcServer({
      endpoint,
      handler: async (msg): Promise<NativeMessageEnvelope> => {
        if (msg.type === "reasoning_execute") {
          return {
            protocolVersion: CHROME_NM_PROTOCOL_VERSION,
            id: msg.id,
            type: "reasoning_execute_result",
            timestamp: new Date().toISOString(),
            payload: {
              actualModelId: "gemini-2.5-pro",
              remoteRef: "rem_std_001",
              comparisonRationale: "方案 A 在改造成本与安全隔离加权后领先方案 B。",
              evaluations: SAMPLE_EVALUATIONS,
            },
          };
        }
        return {
          protocolVersion: CHROME_NM_PROTOCOL_VERSION,
          id: msg.id,
          type: "error",
          timestamp: new Date().toISOString(),
          payload: { code: "UNSUPPORTED", message: "unsupported" },
        };
      },
    });
    await ipcServer.start();

    try {
      const ipcClient = new PerUserIpcClient({ endpoint });
      const connector = new AiStudioMemberConnector({
        store,
        executionMode: "isolated_protocol_harness",
        ipcClient,
        feasibilityProvider: () => createTestFeasibility(false),
      });
      const channel = new AiStudioReasoningMemberChannel({
        store,
        memberConnector: connector,
        ipcClient,
        defaultExportDir: tmpDir,
      });

      const run = await channel.runComparison({
        projectId,
        mode: "standard_reasoning",
        requestedModelId: "gemini-2.5-pro",
        options: SAMPLE_OPTIONS,
        criteria: SAMPLE_CRITERIA,
      });

      assert.equal(run.status, "succeeded");
      assert.equal(run.actualModelId, "gemini-2.5-pro");
      assert.equal(run.winnerOptionId, "opt_a");
      assert.equal(run.evaluations.length, 2);
      assert.equal(run.evaluations[0]!.rank, 1);
      assert.equal(run.evaluations[0]!.totalWeightedScore, 87);
      assert.equal(run.evaluations[0]!.criterionScores.length, 2);
      assert.equal(run.paidApiFallbackCount, 0);
      assert.equal(run.grantsNewSpendAuth, false);
      assert.equal(run.liveOnlineStatus, "NOT_RUN");

      // Save artifact with SHA-256
      const artifact = channel.saveArtifact(projectId, run.runId);
      assert.ok(fs.existsSync(artifact.filePath));
      assert.match(artifact.sha256, /^[a-f0-9]{64}$/);
      assert.equal(artifact.actualModelId, "gemini-2.5-pro");

      // Selective handoff to Agent (grantsNewSpendAuth=false)
      const handoff = channel.createHandoff(projectId, run.runId, [
        "winnerOptionId",
        "actualModelId",
        "comparisonRationale",
      ]);
      assert.equal(handoff.grantsNewSpendAuth, false);
      assert.equal(handoff.paidApiFallbackCount, 0);
      assert.equal(handoff.fallbackToOrdinaryChatUsed, false);
      assert.equal(handoff.actualModelId, "gemini-2.5-pro");
      assert.equal(handoff.winnerOptionId, "opt_a");
      assert.equal(handoff.evaluations.length, 0);
      assert.equal(detectSensitivePatterns(JSON.stringify({ run, handoff })).length, 0);
    } finally {
      await ipcServer.close();
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("verifies dedicated decision model eligibility, blocks missing/denied/paid/impersonation, and rejects model readback mismatch", async () => {
    const store = new AiStudioStore(":memory:");
    const projectId = "proj_aabbccdd0003";
    seedVerifiedSession(store, projectId, "gemini-decision");

    let probeBehavior: "available" | "missing" | "denied" | "paid" = "missing";
    let returnedModelId = "gemini-decision";

    const endpoint = derivePerUserPipePath({ testNamespace: `r23dec${process.pid}`, scopeId: String(Date.now()) });
    const ipcServer = new PerUserIpcServer({
      endpoint,
      handler: async (msg): Promise<NativeMessageEnvelope> => {
        if (msg.type === "reasoning_probe_model") {
          if (probeBehavior === "missing") {
            return {
              protocolVersion: CHROME_NM_PROTOCOL_VERSION,
              id: msg.id,
              type: "reasoning_probe_model_result",
              timestamp: new Date().toISOString(),
              payload: { available: false, availability: "missing", accountEntitled: false, billingStatus: "unknown" },
            };
          }
          if (probeBehavior === "denied") {
            return {
              protocolVersion: CHROME_NM_PROTOCOL_VERSION,
              id: msg.id,
              type: "reasoning_probe_model_result",
              timestamp: new Date().toISOString(),
              payload: { available: true, availability: "access_denied", accountEntitled: false, billingStatus: "member_web_free_verified" },
            };
          }
          if (probeBehavior === "paid") {
            return {
              protocolVersion: CHROME_NM_PROTOCOL_VERSION,
              id: msg.id,
              type: "reasoning_probe_model_result",
              timestamp: new Date().toISOString(),
              payload: { available: true, availability: "paid_required", accountEntitled: true, paidProjectRequired: true, billingStatus: "paid_required" },
            };
          }
          return {
            protocolVersion: CHROME_NM_PROTOCOL_VERSION,
            id: msg.id,
            type: "reasoning_probe_model_result",
            timestamp: new Date().toISOString(),
            payload: { available: true, availability: "available", accountEntitled: true, billingStatus: "member_web_free_verified" },
          };
        }
        if (msg.type === "reasoning_execute") {
          return {
            protocolVersion: CHROME_NM_PROTOCOL_VERSION,
            id: msg.id,
            type: "reasoning_execute_result",
            timestamp: new Date().toISOString(),
            payload: {
              actualModelId: returnedModelId,
              remoteRef: "rem_dec_001",
              comparisonRationale: "专用决策模型结构化评分完成。",
              evaluations: SAMPLE_EVALUATIONS,
            },
          };
        }
        return {
          protocolVersion: CHROME_NM_PROTOCOL_VERSION,
          id: msg.id,
          type: "error",
          timestamp: new Date().toISOString(),
          payload: { code: "UNSUPPORTED", message: "unsupported" },
        };
      },
    });
    await ipcServer.start();

    try {
      const ipcClient = new PerUserIpcClient({ endpoint });
      const connector = new AiStudioMemberConnector({
        store,
        executionMode: "isolated_protocol_harness",
        ipcClient,
        feasibilityProvider: () => createTestFeasibility(false),
      });
      const channel = new AiStudioReasoningMemberChannel({
        store,
        memberConnector: connector,
        ipcClient,
      });

      // Missing -> blocked
      probeBehavior = "missing";
      const missingRun = await channel.runComparison({
        projectId,
        mode: "dedicated_decision",
        requestedModelId: "gemini-decision",
        options: SAMPLE_OPTIONS,
        criteria: SAMPLE_CRITERIA,
      });
      assert.equal(missingRun.status, "blocked");
      assert.equal(missingRun.errorCode, DECISION_MODEL_UNAVAILABLE);
      assert.equal(missingRun.evaluations.length, 0);

      // Access denied -> blocked
      probeBehavior = "denied";
      const deniedElig = await channel.verifyEligibility({ projectId, requestedModelId: "gemini-decision" });
      assert.equal(deniedElig.status, "blocked");
      assert.equal(deniedElig.errorCode, DECISION_MODEL_ACCESS_DENIED);

      // Paid required -> blocked
      probeBehavior = "paid";
      const paidElig = await channel.verifyEligibility({ projectId, requestedModelId: "gemini-decision" });
      assert.equal(paidElig.status, "blocked");
      assert.equal(paidElig.errorCode, DECISION_MODEL_PAID_REQUIRED);

      // Available, BUT remote tries to impersonate with gemini-2.5-pro -> HARD BLOCKED!
      probeBehavior = "available";
      returnedModelId = "gemini-2.5-pro";
      const impersonated = await channel.runComparison({
        projectId,
        mode: "dedicated_decision",
        requestedModelId: "gemini-decision",
        options: SAMPLE_OPTIONS,
        criteria: SAMPLE_CRITERIA,
      });
      assert.equal(impersonated.status, "blocked");
      assert.equal(impersonated.errorCode, DEDICATED_DECISION_MODEL_SUBSTITUTION_BLOCKED);
      assert.equal(impersonated.evaluations.length, 0);
      assert.throws(() => channel.createHandoff(projectId, impersonated.runId));

      // Standard reasoning with mismatched readback -> MODEL_READBACK_MISMATCH
      returnedModelId = "gemini-2.5-flash";
      const mismatch = await channel.runComparison({
        projectId,
        mode: "standard_reasoning",
        requestedModelId: "gemini-2.5-pro",
        options: SAMPLE_OPTIONS,
        criteria: SAMPLE_CRITERIA,
      });
      assert.equal(mismatch.status, "blocked");
      assert.equal(mismatch.errorCode, MODEL_READBACK_MISMATCH);

      // Available & exact model readback -> SUCCEEDED!
      returnedModelId = "gemini-decision";
      const verified = await channel.runComparison({
        projectId,
        mode: "dedicated_decision",
        requestedModelId: "gemini-decision",
        options: SAMPLE_OPTIONS,
        criteria: SAMPLE_CRITERIA,
      });
      assert.equal(verified.status, "succeeded");
      assert.equal(verified.actualModelId, "gemini-decision");
      assert.equal(verified.evaluations.length, 2);
      assert.equal(verified.fallbackToOrdinaryChatUsed, false);
      const handoff = channel.createHandoff(projectId, verified.runId);
      assert.equal(handoff.grantsNewSpendAuth, false);
      assert.equal(handoff.actualModelId, "gemini-decision");
    } finally {
      await ipcServer.close();
      store.close();
    }
  });

  it("enforces R06 outcome_unknown anti-resubmit and read-only reconcile recovery", async () => {
    const store = new AiStudioStore(":memory:");
    const projectId = "proj_aabbccdd0004";
    seedVerifiedSession(store, projectId);

    let executeCalls = 0;
    let reconcileCalls = 0;

    const endpoint = derivePerUserPipePath({ testNamespace: `r23r06${process.pid}`, scopeId: String(Date.now()) });
    const ipcServer = new PerUserIpcServer({
      endpoint,
      handler: async (msg): Promise<NativeMessageEnvelope> => {
        if (msg.type === "reasoning_execute") {
          executeCalls += 1;
          return {
            protocolVersion: CHROME_NM_PROTOCOL_VERSION,
            id: msg.id,
            type: "error",
            timestamp: new Date().toISOString(),
            payload: { code: "NETWORK_LOST", message: "提交后连接中断", beforeSubmit: false },
          };
        }
        if (msg.type === "reasoning_reconcile") {
          reconcileCalls += 1;
          return {
            protocolVersion: CHROME_NM_PROTOCOL_VERSION,
            id: msg.id,
            type: "reasoning_reconcile_result",
            timestamp: new Date().toISOString(),
            payload: {
              remoteState: "completed",
              actualModelId: "gemini-2.5-pro",
              remoteRef: "rem_reconciled_001",
              comparisonRationale: "只读对账取回已完成结果，零重新提交。",
              evaluations: SAMPLE_EVALUATIONS,
            },
          };
        }
        return {
          protocolVersion: CHROME_NM_PROTOCOL_VERSION,
          id: msg.id,
          type: "error",
          timestamp: new Date().toISOString(),
          payload: { code: "UNSUPPORTED", message: "unsupported" },
        };
      },
    });
    await ipcServer.start();

    try {
      const ipcClient = new PerUserIpcClient({ endpoint });
      const connector = new AiStudioMemberConnector({
        store,
        executionMode: "isolated_protocol_harness",
        ipcClient,
        feasibilityProvider: () => createTestFeasibility(false),
      });
      const channel = new AiStudioReasoningMemberChannel({
        store,
        memberConnector: connector,
        ipcClient,
      });

      const first = await channel.runComparison({
        projectId,
        requestKey: "req_r06_once",
        mode: "standard_reasoning",
        requestedModelId: "gemini-2.5-pro",
        options: SAMPLE_OPTIONS,
        criteria: SAMPLE_CRITERIA,
      });
      assert.equal(first.status, "outcome_unknown");
      assert.equal(first.submissionPhase, "outcome_unknown");
      assert.equal(first.reconcileRequired, true);
      assert.equal(executeCalls, 1);

      // Re-invoking with same requestKey MUST NOT re-submit!
      const dup = await channel.runComparison({
        projectId,
        requestKey: "req_r06_once",
        mode: "standard_reasoning",
        requestedModelId: "gemini-2.5-pro",
        options: SAMPLE_OPTIONS,
        criteria: SAMPLE_CRITERIA,
      });
      assert.equal(dup.deduplicated, true);
      assert.equal(dup.runId, first.runId);
      assert.equal(dup.status, "outcome_unknown");
      assert.equal(executeCalls, 1);

      // Read-only reconcile retrieves result without resubmitting!
      const reconciled = await channel.reconcileRun(projectId, first.runId);
      assert.equal(reconcileCalls, 1);
      assert.equal(executeCalls, 1);
      assert.equal(reconciled.status, "succeeded");
      assert.equal(reconciled.submissionPhase, "saved");
      assert.equal(reconciled.actualModelId, "gemini-2.5-pro");
      assert.equal(reconciled.winnerOptionId, "opt_a");
    } finally {
      await ipcServer.close();
      store.close();
    }
  });
});
