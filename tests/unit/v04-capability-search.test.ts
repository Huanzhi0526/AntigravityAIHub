import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CAPABILITY_CATALOG_DESCRIPTORS,
  evaluateCapabilityCatalog,
  findSameNameConflicts,
  searchCapabilities,
} from "../../src/capabilities/index.js";
import type {
  AiStudioOverviewDetail,
  CapabilityDescriptor,
  PlatformStatusSummary,
  PolicyOverviewSummary,
} from "../../src/shared/index.js";

function makePlatform(
  id: "colab" | "flow" | "aistudio",
  overrides: Partial<PlatformStatusSummary> = {},
): PlatformStatusSummary {
  const names = {
    colab: "Google Colab",
    flow: "Google Flow",
    aistudio: "Google AI Studio",
  };
  return {
    id,
    displayName: names[id],
    connectionStatus: "connected",
    connectionStatusLabel: "已连接",
    capabilityLevel: "readonly",
    capabilityLevelLabel: "仅只读",
    accountAlias: "acct_test",
    sampledAt: "2026-12-29T07:00:00.000Z",
    dataSourceLabel: "test_fixture",
    freshness: "verified",
    dependency: {
      toolName: id === "flow" ? "gflow-cli" : id === "colab" ? "colab" : "playwright",
      installed: true,
      version: "1.0.0",
      locationLabel: "isolated",
    },
    metrics: [],
    missingPreconditions: [],
    nextStep: "查看详情",
    officialUrl: "https://example.invalid",
    ...overrides,
  };
}

function makeAiStudioDetail(
  overrides: Partial<AiStudioOverviewDetail> = {},
): AiStudioOverviewDetail {
  return {
    accountAlias: "acct_test",
    expectedAccountAlias: "acct_test",
    accountChanged: false,
    billingState: "unknown",
    billingStateLabel: "计费待核实",
    pageMode: "playground_normal",
    pageModeLabel: "普通 Playground",
    purePlaygroundUrl: "https://aistudio.google.com/prompts/new_chat",
    selectedModel: "gemini-2.5-pro",
    selectedModelDisplay: "gemini-2.5-pro",
    sampledAt: "2026-12-29T07:00:00.000Z",
    dataSourceLabel: "local_fixture",
    pageStructureVerified: true,
    loginChallengeDetected: false,
    sessionExpired: false,
    riskBlocks: [],
    webVisibleLimit: {
      dailyLimit: null,
      remaining: null,
      displayText: "未知",
      source: "unknown",
    },
    localDailyCountForModel: {
      model: "gemini-2.5-pro",
      dateKey: "2026-12-29",
      count: 0,
      source: "local_counter",
      note: "本机计数",
    },
    draftCount: 0,
    activeDraftId: null,
    drafts: [],
    counters: {
      externalUploadCount: 0,
      webRunCount: 0,
      paidApiFallbackCount: 0,
      blockedAttemptCount: 0,
      draftSavedCount: 0,
    },
    ...overrides,
  } as AiStudioOverviewDetail;
}

function makePolicy(overrides: Partial<PolicyOverviewSummary> = {}): PolicyOverviewSummary {
  return {
    policyVersion: 1,
    budgetConfigured: true,
    autonomousModeLabel: "受控模拟",
    extraBillingDisabled: true,
    paidApiFallbackBlocked: true,
    unauthorizedAiCreditsBlocked: true,
    notice: "test policy",
    slots: [],
    accountAlias: "acct_test",
    timeZone: "UTC",
    cycleType: "daily",
    cycleKey: "2026-12-29",
    outputDirScope: "AIHub/outputs",
    allowedPlatforms: ["colab", "flow", "aistudio"],
    allowedActions: ["colab:inspect", "flow:generate_image", "flow:generate_video", "aistudio:analyze"],
    colabMaxConcurrentRuntimes: 1,
    colabAllowedHardware: ["cpu"],
    colabWindowsExecutionVerified: false,
    flowAllowedCreditPools: ["daily_flow_credits"],
    budgets: [],
    allowedInputDirs: [],
    approvedScripts: [],
    pendingProposals: [],
    history: [],
    recentPlans: [],
    ...overrides,
  } as PolicyOverviewSummary;
}

describe("V04 (#24) unified three-platform capability catalog & purpose search", () => {
  it("registers all required Colab (4), Flow (5), and AI Studio (9) capabilities with complete metadata", () => {
    const ids = new Set(CAPABILITY_CATALOG_DESCRIPTORS.map((d) => d.id));
    const expectedIds = [
      "colab:usage",
      "colab:runtime",
      "colab:script",
      "colab:files",
      "flow:image",
      "flow:image_edit",
      "flow:video",
      "flow:video_edit",
      "flow:assets",
      "aistudio:chat",
      "aistudio:image",
      "aistudio:reasoning",
      "aistudio:speech",
      "aistudio:audio",
      "aistudio:music",
      "aistudio:video",
      "aistudio:tools",
      "aistudio:experiments",
    ];
    for (const id of expectedIds) {
      assert.ok(ids.has(id), `Missing capability descriptor: ${id}`);
    }

    const catalog = evaluateCapabilityCatalog({
      platforms: [makePlatform("colab"), makePlatform("flow"), makePlatform("aistudio")],
      aistudio: makeAiStudioDetail(),
      policy: makePolicy(),
    });
    assert.equal(catalog.summary.byPlatform.colab, 4);
    assert.equal(catalog.summary.byPlatform.flow, 5);
    assert.equal(catalog.summary.byPlatform.aistudio, 9);
    assert.equal(catalog.summary.total, 18);

    for (const entry of catalog.entries) {
      assert.ok(entry.title.length > 0);
      assert.ok(entry.subtitle.length > 0);
      assert.ok(entry.purposeTags.length > 0);
      assert.ok(entry.modelAliases.length > 0);
      assert.ok(entry.models.length > 0);
      assert.ok(entry.inputs.length > 0);
      assert.ok(entry.outputs.length > 0);
      assert.ok(entry.accountRequirement.length > 0);
      assert.ok(entry.unitKey.length > 0);
      assert.ok(entry.unitLabel.length > 0);
      assert.equal(typeof entry.platformOffers, "boolean");
      assert.ok(["yes", "no", "unknown"].includes(entry.accountAvailable));
      assert.ok(
        ["direct", "web_handoff", "draft_only", "repair_required", "unavailable"].includes(
          entry.manualExecutable,
        ),
      );
      assert.ok(
        ["direct", "web_handoff", "draft_only", "repair_required", "unavailable"].includes(
          entry.agentExecutable,
        ),
      );
      assert.ok(entry.nextAction.length > 0);
      // Anti-fake-Run invariant: canRunDirect is true ONLY when actionKind === run_direct && manual === direct && account === yes
      if (entry.canRunDirect) {
        assert.equal(entry.actionKind, "run_direct");
        assert.equal(entry.manualExecutable, "direct");
        assert.equal(entry.accountAvailable, "yes");
      }
    }
  });

  it("returns both AI Studio and Flow side-by-side for same-name image queries without auto-switching", () => {
    const catalog = evaluateCapabilityCatalog({
      platforms: [makePlatform("colab"), makePlatform("flow"), makePlatform("aistudio")],
      aistudio: makeAiStudioDetail(),
      policy: makePolicy(),
    });

    for (const query of ["生图", "Nano Banana", "Nano Banana Pro", "壁纸"]) {
      const results = searchCapabilities(catalog, query).map((m) => m.entry);
      const ids = results.map((r) => r.id);
      assert.ok(ids.includes("aistudio:image"), `Query "${query}" must include aistudio:image`);
      assert.ok(ids.includes("flow:image"), `Query "${query}" must include flow:image`);
      const conflicts = findSameNameConflicts(catalog, results);
      assert.ok(
        conflicts.some((c) => c.alias === "Nano Banana"),
        `Query "${query}" must surface same-name conflict notice`,
      );
    }

    // Explicit platform filter narrows cleanly without affecting cross-platform default
    const flowOnly = searchCapabilities(catalog, "Nano Banana", { platform: "flow" }).map(
      (m) => m.entry,
    );
    assert.ok(flowOnly.some((r) => r.id === "flow:image"));
    assert.ok(flowOnly.every((r) => r.platform === "flow"));
  });

  it("finds purpose & model alias matches across all 3 platforms and separates general reasoning vs Gemini Decision", () => {
    const catalog = evaluateCapabilityCatalog({
      platforms: [makePlatform("colab"), makePlatform("flow"), makePlatform("aistudio")],
      aistudio: makeAiStudioDetail(),
      policy: makePolicy(),
    });

    const cases: Array<[string, string]> = [
      ["配音", "aistudio:speech"],
      ["TTS", "aistudio:speech"],
      ["推理", "aistudio:reasoning"],
      ["Gemini Decision", "aistudio:reasoning"],
      ["算力", "colab:usage"],
      ["Notebook", "colab:script"],
      ["首尾帧", "flow:video"],
      ["Veo", "flow:video"],
      ["Veo", "aistudio:video"],
      ["Lyria", "aistudio:music"],
      ["录音", "aistudio:audio"],
      ["转写", "aistudio:audio"],
      ["JSON", "aistudio:tools"],
      ["Live", "aistudio:experiments"],
      ["Build", "aistudio:experiments"],
      ["Agents", "aistudio:experiments"],
    ];

    for (const [query, expectedId] of cases) {
      const ids = searchCapabilities(catalog, query).map((m) => m.entry.id);
      assert.ok(ids.includes(expectedId), `Query "${query}" expected ${expectedId}, got ${ids.join(",")}`);
    }

    const reasoning = catalog.entries.find((e) => e.id === "aistudio:reasoning")!;
    assert.ok(reasoning.channelDisclaimer?.includes("Gemini Decision"));
    assert.ok(reasoning.channelDisclaimer?.includes("分开标识"));
  });

  it("degrades each platform independently for stale data, missing CLI, disabled video, DOM drift, and paid key risk", () => {
    // 1) Missing gflow-cli degrades ONLY Flow
    const missingFlowCatalog = evaluateCapabilityCatalog({
      platforms: [
        makePlatform("colab"),
        makePlatform("flow", {
          connectionStatus: "unconfigured",
          connectionStatusLabel: "未连接",
          dependency: { toolName: "gflow-cli", installed: false, locationLabel: "missing" },
        }),
        makePlatform("aistudio"),
      ],
      aistudio: makeAiStudioDetail(),
      policy: makePolicy(),
    });
    const flowImgMissing = missingFlowCatalog.entries.find((e) => e.id === "flow:image")!;
    assert.equal(flowImgMissing.manualExecutable, "repair_required");
    assert.equal(flowImgMissing.actionKind, "repair_connection");
    assert.equal(flowImgMissing.canRunDirect, false);
    assert.ok(flowImgMissing.blockedReason && flowImgMissing.retestCondition);
    assert.equal(
      missingFlowCatalog.entries.find((e) => e.id === "colab:usage")!.manualExecutable,
      "direct",
    );
    assert.equal(
      missingFlowCatalog.entries.find((e) => e.id === "aistudio:speech")!.degraded,
      false,
    );

    // 2) Flow video disabled degrades ONLY flow:video & flow:video_edit, leaving flow:image usable
    const videoDisabledCatalog = evaluateCapabilityCatalog({
      platforms: [
        makePlatform("colab"),
        makePlatform("flow", {
          flowVideoDisabled: true,
          flowVideoDisabledReason: "视频维护中",
        }),
        makePlatform("aistudio"),
      ],
      aistudio: makeAiStudioDetail(),
      policy: makePolicy(),
    });
    assert.equal(
      videoDisabledCatalog.entries.find((e) => e.id === "flow:video")!.manualExecutable,
      "unavailable",
    );
    assert.equal(
      videoDisabledCatalog.entries.find((e) => e.id === "flow:video")!.canRunDirect,
      false,
    );
    assert.equal(
      videoDisabledCatalog.entries.find((e) => e.id === "flow:image")!.canRunDirect,
      true,
    );

    // 3) Stale Colab degrades Colab write entries while keeping colab:usage viewable & Flow unaffected
    const staleColabCatalog = evaluateCapabilityCatalog({
      platforms: [
        makePlatform("colab", {
          freshness: "stale",
          guardState: "stale_snapshot",
          staleReason: "快照已超过 30 分钟",
        }),
        makePlatform("flow"),
        makePlatform("aistudio"),
      ],
      aistudio: makeAiStudioDetail(),
      policy: makePolicy({ colabWindowsExecutionVerified: true, allowedActions: ["colab:run_script"] }),
    });
    const colabUsageStale = staleColabCatalog.entries.find((e) => e.id === "colab:usage")!;
    const colabScriptStale = staleColabCatalog.entries.find((e) => e.id === "colab:script")!;
    assert.equal(colabUsageStale.degraded, true);
    assert.equal(colabUsageStale.manualExecutable, "direct");
    assert.equal(colabScriptStale.degraded, true);
    assert.equal(colabScriptStale.canRunDirect, false);
    assert.equal(colabScriptStale.actionKind, "repair_connection");
    assert.equal(
      staleColabCatalog.entries.find((e) => e.id === "flow:image")!.canRunDirect,
      true,
    );

    // 4) AI Studio DOM drift degrades AI Studio to web_handoff with Agent unavailable
    const domDriftCatalog = evaluateCapabilityCatalog({
      platforms: [makePlatform("colab"), makePlatform("flow"), makePlatform("aistudio")],
      aistudio: makeAiStudioDetail({ pageMode: "dom_changed" }),
      policy: makePolicy(),
    });
    const aiChatDrift = domDriftCatalog.entries.find((e) => e.id === "aistudio:chat")!;
    assert.equal(aiChatDrift.degraded, true);
    assert.equal(aiChatDrift.manualExecutable, "web_handoff");
    assert.equal(aiChatDrift.agentExecutable, "unavailable");
    assert.equal(aiChatDrift.canRunDirect, false);
    assert.ok(aiChatDrift.blockedReason?.includes("DOM"));
    assert.equal(domDriftCatalog.entries.find((e) => e.id === "flow:image")!.canRunDirect, true);

    // 5) AI Studio paid API key blocks auto-submit strictly (draft_only, no paid fallback)
    const paidKeyCatalog = evaluateCapabilityCatalog({
      platforms: [makePlatform("colab"), makePlatform("flow"), makePlatform("aistudio")],
      aistudio: makeAiStudioDetail({ billingState: "paid_key_detected" }),
      policy: makePolicy(),
    });
    const aiImagePaid = paidKeyCatalog.entries.find((e) => e.id === "aistudio:image")!;
    assert.equal(aiImagePaid.accountAvailable, "no");
    assert.equal(aiImagePaid.manualExecutable, "draft_only");
    assert.equal(aiImagePaid.agentExecutable, "unavailable");
    assert.equal(aiImagePaid.canRunDirect, false);
    assert.ok(aiImagePaid.blockedReason?.includes("付费 API Key"));
  });

  it("supports extensible capability descriptors for future review without hardcoded limits", () => {
    const extra: CapabilityDescriptor = {
      id: "aistudio:future_review_item",
      platform: "aistudio",
      title: "未来评审新工具",
      subtitle: "扩展清单复核示例",
      purposeTags: ["评审扩展", "未来能力"],
      modelAliases: ["FutureModel-X"],
      models: ["future-model-x"],
      inputs: ["文本"],
      outputs: ["报告"],
      accountRequirement: "待账号核实",
      unitKey: "model:future-model-x",
      unitLabel: "待核实",
      verifiedAt: null,
      platformOffers: true,
      panelRoute: { tab: "aistudio", toolId: "chat" },
      defaultBlockedReason: "尚未核实新功能可用性。",
      defaultRetestCondition: "完成平台目录复核后开放。",
      defaultNextAction: "记录评审结论。",
    };
    const catalog = evaluateCapabilityCatalog({
      platforms: [makePlatform("colab"), makePlatform("flow"), makePlatform("aistudio")],
      aistudio: makeAiStudioDetail(),
      policy: makePolicy(),
      extraDescriptors: [extra],
    });
    assert.equal(catalog.summary.total, 19);
    const hits = searchCapabilities(catalog, "FutureModel-X").map((m) => m.entry);
    assert.equal(hits.length, 1);
    assert.equal(hits[0]!.id, "aistudio:future_review_item");
    assert.equal(hits[0]!.canRunDirect, false);
  });
});
