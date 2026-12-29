import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  AiStudioReasoningEngine,
  AiStudioStore,
  ensureAiStudioReasoningSchema,
  evaluateToolProposals,
  listReasoningModels,
  reconcileModelToolConfig,
  validateStructuredOutput,
} from "../../src/adapters/aistudio/index.js";
import { HUB_ERROR_CODES, type AiStudioOverviewDetail } from "../../src/shared/index.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeOverview(
  billingState: AiStudioOverviewDetail["billingState"],
  surfaceVerificationState: AiStudioOverviewDetail["surfaceVerificationState"],
): AiStudioOverviewDetail {
  return {
    projectBound: true,
    hasObservation: billingState !== "billing_unknown",
    expectedAccountAlias: "demo-account",
    accountAlias: billingState === "billing_unknown" ? "未绑定" : "demo-account",
    selectedModel: "gemini-2.5-pro",
    selectedModelDisplay: "gemini-2.5-pro",
    billingState,
    billingStateLabel:
      billingState === "free_tier_verified"
        ? "已核实非付费"
        : billingState === "paid_key_detected"
          ? "检测到付费 Key"
          : "计费未知",
    pageMode: billingState === "paid_key_detected" ? "api_key_page" : "playground_normal",
    pageModeLabel: "普通 Playground",
    surfaceVerificationState,
    surfaceVerificationLabel: surfaceVerificationState ?? "计费或身份未知",
    sanitizedEntryUrl: "https://aistudio.google.com/prompts/new_chat",
    dataSourceLabel: "controlled-unit-test",
    sampledAt: new Date().toISOString(),
    webVisibleLimit: {
      available: false,
      dailyLimit: null,
      remaining: null,
      unit: "次/日",
      displayText: "未知",
      source: "unknown",
      note: "controlled-test",
    },
    localDailyCountForModel: {
      dateKey: "2026-12-29",
      model: "gemini-2.5-pro",
      count: 0,
      source: "local_counter",
      note: "test",
    },
    localDailyCountsByModel: [],
    riskBlocks: [],
    canProceedToWebSubmit: billingState === "free_tier_verified",
    purePlaygroundUrl: "https://aistudio.google.com/prompts/new_chat",
    draftCount: 0,
    activeDraftId: null,
    drafts: [],
    pendingHandoffs: [],
    completedHandoffCount: 0,
    counters: {
      externalUploadCount: 0,
      webRunCount: 0,
      paidApiFallbackCount: 0,
    },
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("V23 (#43) AiStudioReasoningEngine unit tests", () => {
  it("separates general_reasoning vs dedicated_decision and marks gemini-decision optional/non-gate", () => {
    const models = listReasoningModels();
    const pro = models.find((m) => m.modelId === "gemini-2.5-pro");
    const flash = models.find((m) => m.modelId === "gemini-2.5-flash");
    const decision = models.find((m) => m.modelId === "gemini-decision");

    assert.ok(pro && flash && decision);
    assert.equal(pro.category, "general_reasoning");
    assert.equal(flash.category, "general_reasoning");
    assert.equal(decision.category, "dedicated_decision");
    assert.equal(decision.isOptionalExample, true);
    assert.equal(decision.isReleaseGate, false);
    assert.match(decision.note, /仅作专门决策模型示例/);
    assert.match(decision.note, /不单独设为发布门槛/);
  });

  it("strips incompatible parameters and tools on model switch", () => {
    const proToFlash = reconcileModelToolConfig({
      fromModelId: "gemini-2.5-pro",
      toModelId: "gemini-2.5-flash",
      config: {
        thinkingBudget: 4096,
        temperature: 0.3,
        enabledTools: ["structured_output", "google_search", "function_calling", "code_execution"],
      },
    });
    assert.deepEqual(proToFlash.effectiveTools, [
      "structured_output",
      "google_search",
      "function_calling",
    ]);
    assert.equal(proToFlash.strippedTools.length, 1);
    assert.equal(proToFlash.strippedTools[0]!.name, "code_execution");
    assert.equal(proToFlash.strippedParams.length, 0);

    const proToDecision = reconcileModelToolConfig({
      fromModelId: "gemini-2.5-pro",
      toModelId: "gemini-decision",
      config: {
        thinkingBudget: 2048,
        temperature: 0.5,
        decisionMatrixMode: "weighted",
        structuredOutputSchema: { type: "object" },
        enabledTools: ["structured_output", "google_search", "function_calling", "code_execution"],
      },
    });
    assert.deepEqual(proToDecision.effectiveTools, ["structured_output"]);
    assert.equal(proToDecision.effectiveParams.decisionMatrixMode, "weighted");
    assert.equal(proToDecision.effectiveParams.thinkingBudget, undefined);
    assert.equal(proToDecision.effectiveParams.temperature, undefined);
    assert.deepEqual(
      proToDecision.strippedParams.map((s) => s.name).sort(),
      ["temperature", "thinkingBudget"],
    );
    assert.deepEqual(
      proToDecision.strippedTools.map((s) => s.name).sort(),
      ["code_execution", "function_calling", "google_search"],
    );

    const decisionToFlash = reconcileModelToolConfig({
      fromModelId: "gemini-decision",
      toModelId: "gemini-2.5-flash",
      config: {
        decisionMatrixMode: "pairwise",
        enabledTools: ["structured_output"],
      },
    });
    assert.equal(decisionToFlash.strippedParams.length, 1);
    assert.equal(decisionToFlash.strippedParams[0]!.name, "decisionMatrixMode");
  });

  it("validates structured JSON output strictly against schema", () => {
    const schema = {
      type: "object",
      required: ["decision", "score"],
      additionalProperties: false,
      properties: {
        decision: { type: "string", enum: ["accept", "reject"] },
        score: { type: "number", minimum: 0, maximum: 100 },
      },
    };

    const ok = validateStructuredOutput('{"decision":"accept","score":88}', schema);
    assert.equal(ok.valid, true);
    assert.equal(ok.errors.length, 0);

    const malformed = validateStructuredOutput("{bad json", schema);
    assert.equal(malformed.valid, false);
    assert.match(malformed.errors[0]!, /JSON/);

    const missing = validateStructuredOutput({ decision: "accept" }, schema);
    assert.equal(missing.valid, false);
    assert.ok(missing.errors.some((e) => e.includes("score")));

    const badEnum = validateStructuredOutput({ decision: "maybe", score: 50 }, schema);
    assert.equal(badEnum.valid, false);

    const extraProp = validateStructuredOutput(
      { decision: "accept", score: 50, sneak: true },
      schema,
    );
    assert.equal(extraProp.valid, false);
  });

  it("hard-rejects unauthorized external ops and spend-widening tool proposals", () => {
    const proposals = evaluateToolProposals(
      [
        { toolName: "local_criteria_score", args: { topK: 2 } },
        { toolName: "shell_exec", args: { cmd: "id" } },
        { toolName: "external_http_post", args: { url: "https://example.invalid" } },
        { toolName: "write_outside_workspace", args: { target: "outside" } },
        { toolName: "paid_api_call", args: { model: "pro" } },
        { toolName: "custom_unlisted_op" },
      ],
      ["local_criteria_score", "shell_exec", "paid_api_call"],
    );

    assert.equal(proposals[0]!.allowed, true);
    assert.equal(proposals[0]!.grantsNewSpendAuth, false);

    for (const denied of proposals.slice(1)) {
      assert.equal(denied.allowed, false);
      assert.equal(denied.grantsNewSpendAuth, false);
      assert.ok(
        denied.errorCode === "UNAUTHORIZED_TOOL_CALL" || denied.errorCode === "POLICY_CONFLICT",
      );
    }
    assert.equal(proposals[1]!.errorCode, "UNAUTHORIZED_TOOL_CALL");
    assert.equal(proposals[2]!.errorCode, "UNAUTHORIZED_TOOL_CALL");
    assert.equal(proposals[3]!.errorCode, "UNAUTHORIZED_TOOL_CALL");
    assert.equal(proposals[4]!.errorCode, "POLICY_CONFLICT");
    assert.equal(proposals[5]!.errorCode, "UNAUTHORIZED_TOOL_CALL");
  });

  it("ensures idempotent table creation, blocks invalid schema downstream, redirects unknown billing, and exports verified JSON", () => {
    const exportDir = makeTempDir("aihub-v23-export-");
    const store = new AiStudioStore(":memory:");
    try {
      ensureAiStudioReasoningSchema(store.getDatabase());
      ensureAiStudioReasoningSchema(store.getDatabase()); // idempotent

      const engine = new AiStudioReasoningEngine(store, { defaultExportDir: exportDir });
      const freeOverview = makeOverview("free_tier_verified", "playground_free_verified");
      const unknownOverview = makeOverview("billing_unknown", "billing_or_identity_unknown");
      const paidOverview = makeOverview("paid_key_detected", "paid_risk_blocked");

      // 1. Valid controlled run with citations + criteria + atomic export
      const validRun = engine.runTask(
        {
          projectId: "proj_0123456789ab",
          title: "两套方案对比",
          fromModelId: "gemini-2.5-pro",
          modelId: "gemini-decision",
          config: {
            thinkingBudget: 2048,
            decisionMatrixMode: "weighted",
            structuredOutputSchema: {
              type: "object",
              required: ["modelId", "summary"],
              properties: {
                modelId: { type: "string" },
                summary: { type: "string" },
              },
            },
            enabledTools: ["structured_output", "code_execution"],
          },
          conditions: ["预算可控", "可追溯"],
          evidenceCriteria: ["引文来源于本地规范"],
          scoringRubric: [
            { key: "budget", label: "预算", weight: 40 },
            { key: "quality", label: "质量", weight: 60 },
          ],
          missingItems: ["缺少线上真实耗时"],
          citations: [
            {
              sourceRef: "doc:design-0.2",
              excerpt: "Gemini Decision 仅作示例",
              claimLink: "模型选型依据",
            },
          ],
          toolProposals: [{ toolName: "local_criteria_score" }],
        },
        freeOverview,
      );

      assert.equal(validRun.schemaValid, true);
      assert.equal(validRun.downstreamBlocked, false);
      assert.equal(validRun.modelCategory, "dedicated_decision");
      assert.equal(validRun.isOptionalExample, true);
      assert.equal(validRun.isReleaseGate, false);
      assert.equal(validRun.strippedParamsCount, 1);
      assert.equal(validRun.strippedToolsCount, 1);
      assert.equal(validRun.citationsCount, 1);
      assert.equal(validRun.grantsNewSpendAuth, false);
      assert.equal(validRun.paidApiFallbackCount, 0);

      const exported = engine.exportRun("proj_0123456789ab", validRun.runId);
      assert.equal(fs.existsSync(exported.filePath), true);
      const rawBytes = fs.readFileSync(exported.filePath);
      const actualSha = crypto.createHash("sha256").update(rawBytes).digest("hex");
      assert.equal(actualSha, exported.sha256);

      // 2. Malformed structured output blocks downstream and refuses export
      const invalidRun = engine.runTask(
        {
          projectId: "proj_0123456789ab",
          modelId: "gemini-2.5-pro",
          config: {
            structuredOutputSchema: {
              type: "object",
              required: ["winner"],
              properties: { winner: { type: "string" } },
            },
          },
          rawOutput: "{not-json",
        },
        freeOverview,
      );
      assert.equal(invalidRun.schemaValid, false);
      assert.equal(invalidRun.downstreamBlocked, true);
      assert.equal(invalidRun.errorCode, HUB_ERROR_CODES.STRUCTURED_OUTPUT_INVALID);
      assert.throws(() => engine.exportRun("proj_0123456789ab", invalidRun.runId), /Schema/);

      // 3. Unknown billing redirects to web_handoff with zero paid API fallback
      const unknownRun = engine.runTask(
        {
          projectId: "proj_0123456789ab",
          modelId: "gemini-2.5-pro",
          conditions: ["仅零消费验证"],
        },
        unknownOverview,
      );
      assert.equal(unknownRun.executionRoute, "web_handoff");
      assert.equal(unknownRun.paidApiFallbackCount, 0);
      assert.equal(unknownRun.downstreamBlocked, true);

      // 4. Paid key risk redirects to local_draft with BILLING_RISK_BLOCKED
      const paidRun = engine.runTask(
        {
          projectId: "proj_0123456789ab",
          modelId: "gemini-2.5-pro",
        },
        paidOverview,
      );
      assert.equal(paidRun.executionRoute, "local_draft");
      assert.equal(paidRun.errorCode, HUB_ERROR_CODES.BILLING_RISK_BLOCKED);
      assert.equal(paidRun.paidApiFallbackCount, 0);
      assert.equal(paidRun.downstreamBlocked, true);

      // 5. Unauthorized tool proposal blocks downstream
      const unauthRun = engine.runTask(
        {
          projectId: "proj_0123456789ab",
          modelId: "gemini-2.5-pro",
          toolProposals: [{ toolName: "shell_exec", args: { cmd: "whoami" } }],
        },
        freeOverview,
      );
      assert.equal(unauthRun.downstreamBlocked, true);
      assert.equal(unauthRun.errorCode, HUB_ERROR_CODES.UNAUTHORIZED_TOOL_CALL);
      assert.equal(unauthRun.rejectedToolProposalsCount, 1);

      const list = engine.listRuns("proj_0123456789ab");
      assert.equal(list.length, 5);
    } finally {
      store.close();
    }
  });
});
