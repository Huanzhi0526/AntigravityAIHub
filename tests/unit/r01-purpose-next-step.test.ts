import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { AiStudioStore } from "../../src/adapters/aistudio/store.js";
import {
  CAPABILITY_CATALOG_DESCRIPTORS,
  evaluateCapabilityCatalog,
  findSameNameConflicts,
  hasDiagnosticsRedirectCopy,
  resolvePlatformOverviewReadiness,
  searchCapabilities,
} from "../../src/capabilities/index.js";
import {
  CAPABILITY_READINESS_LABELS,
  GLOBAL_TOOLBOX_PROJECT_ID,
  type AiStudioOverviewDetail,
  type CapabilityReadinessState,
  type PlatformStatusSummary,
  type PolicyOverviewSummary,
} from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";
import {
  copyArtifactToTarget,
  ensureWorkspaceSchema,
  persistTaskWorkspaceBinding,
  validateTaskWorkspaceBindingInput,
} from "../../src/workspace/index.js";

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
    accountAlias: "acct_alpha",
    sampledAt: "2026-12-30T01:00:00.000Z",
    dataSourceLabel: "unit_fixture",
    freshness: "verified",
    dependency: {
      toolName: id === "flow" ? "gflow-cli" : id === "colab" ? "colab" : "bridge",
      installed: true,
      version: id === "colab" ? "0.8.1" : "1.0.0",
      locationLabel: "isolated",
    },
    metrics: [],
    missingPreconditions: [],
    nextStep: "查看当前任务",
    officialUrl: "https://example.invalid",
    ...overrides,
  };
}

function makeAiStudio(overrides: Partial<AiStudioOverviewDetail> = {}): AiStudioOverviewDetail {
  return {
    projectBound: true,
    hasObservation: true,
    expectedAccountAlias: "acct_alpha",
    accountAlias: "acct_alpha",
    selectedModel: "gemini-2.5-pro",
    selectedModelDisplay: "gemini-2.5-pro",
    billingState: "unknown",
    billingStateLabel: "计费待核实",
    pageMode: "playground_normal",
    pageModeLabel: "普通 Playground 对话页",
    purePlaygroundUrl: "https://aistudio.google.com/prompts/new_chat",
    sampledAt: "2026-12-30T01:00:00.000Z",
    dataSourceLabel: "unit_fixture",
    pageStructureVerified: true,
    riskBlocks: [],
    webVisibleLimit: {
      dailyLimit: null,
      remaining: null,
      displayText: "未知",
      source: "unknown",
    },
    localDailyCountForModel: {
      model: "gemini-2.5-pro",
      dateKey: "2026-12-30",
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
    budgetConfigured: false,
    autonomousModeLabel: "仅只读",
    extraBillingDisabled: true,
    paidApiFallbackBlocked: true,
    unauthorizedAiCreditsBlocked: true,
    notice: "unit fixture",
    slots: [],
    accountAlias: "acct_alpha",
    timeZone: "UTC",
    cycleType: "daily",
    cycleKey: "2026-12-30",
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

describe("R01 (#49) 五态就绪判断、唯一有效下一步与草稿隔离", () => {
  it("覆盖全部 18 项能力并给出五态、唯一有效下一步且无诊断/设置页跳板文案", () => {
    const catalog = evaluateCapabilityCatalog({
      platforms: [
        makePlatform("colab"),
        makePlatform("flow", {
          connectionStatus: "unconfigured",
          connectionStatusLabel: "未连接",
          dependency: { toolName: "gflow-cli", installed: false, locationLabel: "missing" },
        }),
        makePlatform("aistudio"),
      ],
      aistudio: makeAiStudio({
        automationCapability: {
          autoRunEnabled: true,
          bridgeConnected: true,
          bridgeKind: "local_mock_chromium",
          permitBindingReliable: true,
          antiDuplicateGuardAvailable: true,
          liveOnlinePlaygroundVerified: false,
          capabilityStatusLabel: "仅离线测试桥",
          disabledReason: null,
          activePermitsCount: 0,
          reconcilingPermitsCount: 0,
          fallbackToHandoffCount: 0,
          completedAutoCount: 0,
          recentPermits: [],
        },
      }),
      policy: makePolicy({ colabWindowsExecutionVerified: false }),
    });

    assert.equal(CAPABILITY_CATALOG_DESCRIPTORS.length, 18);
    assert.equal(catalog.summary.total, 18);
    assert.ok(catalog.summary.byReadiness);

    const validStates = new Set<CapabilityReadinessState>([
      "not_installed",
      "login_required",
      "readonly_only",
      "ready",
      "blocked",
    ]);
    for (const entry of catalog.entries) {
      assert.ok(entry.readinessState && validStates.has(entry.readinessState), `${entry.id} 缺少五态`);
      assert.equal(entry.readinessLabel, CAPABILITY_READINESS_LABELS[entry.readinessState!]);
      assert.ok(entry.primaryNextStep, `${entry.id} 缺少唯一有效下一步`);
      assert.equal(entry.primaryNextStep!.capabilityId, entry.id);
      assert.equal(entry.primaryNextStep!.targetPlatform, entry.platform);
      assert.ok(entry.primaryNextStep!.label.length > 0);
      assert.ok(entry.primaryNextStep!.reason.length > 0);
      assert.equal(entry.primaryNextStep!.inPlaceSupported, true);
      assert.equal(
        hasDiagnosticsRedirectCopy(entry.primaryNextStep!.label),
        false,
        `${entry.id} 的下一步标签不应跳转诊断/设置页: ${entry.primaryNextStep!.label}`,
      );
      assert.equal(
        hasDiagnosticsRedirectCopy(entry.primaryNextStep!.reason),
        false,
        `${entry.id} 的下一步说明不应引导去诊断/设置页: ${entry.primaryNextStep!.reason}`,
      );
    }

    const r = catalog.summary.byReadiness!;
    const sum = r.not_installed + r.login_required + r.readonly_only + r.ready + r.blocked;
    assert.equal(sum, 18);
  });

  it("精准验证三种真实限制：未装 Flow、Colab 只读、AI Studio 无生产桥", () => {
    const catalog = evaluateCapabilityCatalog({
      platforms: [
        makePlatform("colab", {
          connectionStatus: "connected",
          capabilityLevel: "readonly",
          freshness: "verified",
        }),
        makePlatform("flow", {
          connectionStatus: "unconfigured",
          dependency: { toolName: "gflow-cli", installed: false, locationLabel: "missing" },
        }),
        makePlatform("aistudio", {
          connectionStatus: "connected",
          capabilityLevel: "handoff_required",
        }),
      ],
      aistudio: makeAiStudio({
        billingState: "free_tier_verified",
        automationCapability: {
          autoRunEnabled: true,
          bridgeConnected: true,
          bridgeKind: "local_mock_chromium",
          permitBindingReliable: true,
          antiDuplicateGuardAvailable: true,
          liveOnlinePlaygroundVerified: false,
          capabilityStatusLabel: "仅离线测试桥",
          disabledReason: null,
          activePermitsCount: 0,
          reconcilingPermitsCount: 0,
          fallbackToHandoffCount: 0,
          completedAutoCount: 0,
          recentPermits: [],
        },
      }),
      policy: makePolicy({ colabWindowsExecutionVerified: false }),
    });

    // 1. 未装 Flow
    const flowImg = catalog.entries.find((e) => e.id === "flow:image")!;
    assert.equal(flowImg.readinessState, "not_installed");
    assert.equal(flowImg.readinessLabel, "未装");
    assert.equal(flowImg.primaryNextStep?.kind, "install_and_connect");
    assert.equal(flowImg.primaryNextStep?.label, "安装并连接 Flow");
    assert.equal(flowImg.canRunDirect, false);

    // 2. Colab 只读
    const colabUsage = catalog.entries.find((e) => e.id === "colab:usage")!;
    const colabRuntime = catalog.entries.find((e) => e.id === "colab:runtime")!;
    const colabScript = catalog.entries.find((e) => e.id === "colab:script")!;
    const colabFiles = catalog.entries.find((e) => e.id === "colab:files")!;
    assert.equal(colabUsage.readinessState, "ready");
    assert.equal(colabRuntime.readinessState, "readonly_only");
    assert.equal(colabRuntime.primaryNextStep?.kind, "verify_first_launch");
    assert.equal(colabRuntime.primaryNextStep?.label, "首次受监督开停验证");
    assert.equal(colabScript.readinessState, "readonly_only");
    assert.equal(colabScript.primaryNextStep?.kind, "verify_first_launch");
    assert.equal(colabFiles.readinessState, "readonly_only");
    assert.equal(colabFiles.primaryNextStep?.kind, "recheck");

    // 3. AI Studio 无生产桥（即使 billingState === free_tier_verified 且存在离线测试桥，仍必须 blocked）
    const aiChat = catalog.entries.find((e) => e.id === "aistudio:chat")!;
    assert.equal(aiChat.readinessState, "blocked");
    assert.equal(aiChat.readinessLabel, "明确受阻");
    assert.equal(aiChat.primaryNextStep?.kind, "blocked_explain");
    assert.ok(aiChat.primaryNextStep?.reason.includes("离线测试桥"));
    assert.equal(aiChat.canRunDirect, false);

    // 平台摘要卡片选择结果与核心条目一致
    assert.equal(resolvePlatformOverviewReadiness("flow", catalog.entries)?.readinessState, "not_installed");
    assert.equal(resolvePlatformOverviewReadiness("colab", catalog.entries)?.readinessState, "readonly_only");
    assert.equal(resolvePlatformOverviewReadiness("aistudio", catalog.entries)?.readinessState, "blocked");
  });

  it("完整区分五态中的 login_required 与 ready（且同名模型 Nano Banana / Veo 严格分列）", () => {
    const loginAndReadyCatalog = evaluateCapabilityCatalog({
      platforms: [
        makePlatform("colab"),
        makePlatform("flow", {
          connectionStatus: "unconfigured",
          dependency: { toolName: "gflow-cli", installed: true, version: "0.124.0", locationLabel: "isolated" },
        }),
        makePlatform("aistudio"),
      ],
      aistudio: makeAiStudio({ pageMode: "login_challenge" }),
      policy: makePolicy({ colabWindowsExecutionVerified: true, allowedActions: ["colab:run_script"] }),
    });

    assert.equal(loginAndReadyCatalog.entries.find((e) => e.id === "flow:image")?.readinessState, "login_required");
    assert.equal(loginAndReadyCatalog.entries.find((e) => e.id === "flow:image")?.primaryNextStep?.kind, "login");
    assert.equal(loginAndReadyCatalog.entries.find((e) => e.id === "aistudio:chat")?.readinessState, "login_required");
    assert.equal(loginAndReadyCatalog.entries.find((e) => e.id === "colab:script")?.readinessState, "ready");
    assert.equal(loginAndReadyCatalog.entries.find((e) => e.id === "colab:script")?.primaryNextStep?.kind, "run_direct");

    // 按五态过滤
    const loginOnly = searchCapabilities(loginAndReadyCatalog, "", { readinessState: "login_required" });
    assert.ok(loginOnly.length >= 2);
    assert.ok(loginOnly.every((m) => m.entry.readinessState === "login_required"));

    // 同名模型严格分列
    const nanoHits = searchCapabilities(loginAndReadyCatalog, "Nano Banana").map((m) => m.entry);
    assert.ok(nanoHits.some((e) => e.id === "aistudio:image"));
    assert.ok(nanoHits.some((e) => e.id === "flow:image"));
    assert.ok(findSameNameConflicts(loginAndReadyCatalog, nanoHits).some((c) => c.alias === "Nano Banana"));

    const veoHits = searchCapabilities(loginAndReadyCatalog, "Veo").map((m) => m.entry);
    assert.ok(veoHits.some((e) => e.id === "aistudio:video"));
    assert.ok(veoHits.some((e) => e.id === "flow:video"));
    assert.ok(findSameNameConflicts(loginAndReadyCatalog, veoHits).some((c) => c.alias === "Veo"));
  });

  it("全局草稿与 AI Studio 草稿均支持换号严格隔离，切回原账号可完整恢复", () => {
    const db = new HubDatabase(":memory:");
    const aiStore = new AiStudioStore(":memory:");
    try {
      // global_drafts 换号隔离
      const draftA = db.saveGlobalDraft({
        sessionId: "sess_1",
        callerRole: "panel",
        accountAlias: "acct_alpha",
        platform: "flow",
        toolId: "image",
        title: "Alpha 海报草稿",
        promptText: "城市夜景水彩海报",
        sharedWithAgent: true,
      });
      assert.equal(draftA.accountAlias, "acct_alpha");

      const draftB = db.saveGlobalDraft({
        sessionId: "sess_1",
        callerRole: "panel",
        accountAlias: "acct_beta",
        platform: "flow",
        toolId: "image",
        title: "Beta 海报草稿",
        promptText: "极简几何山川",
        sharedWithAgent: true,
      });
      assert.equal(draftB.accountAlias, "acct_beta");

      const listAlpha = db.listGlobalDrafts({ sessionId: "sess_1", callerRole: "panel", accountAlias: "acct_alpha" });
      const listBeta = db.listGlobalDrafts({ sessionId: "sess_1", callerRole: "panel", accountAlias: "acct_beta" });
      assert.deepEqual(listAlpha.map((d) => d.draftId), [draftA.draftId]);
      assert.deepEqual(listBeta.map((d) => d.draftId), [draftB.draftId]);

      // 跨账号 get / close / update 全部拒绝
      assert.equal(
        db.getGlobalDraft({ draftId: draftA.draftId, sessionId: "sess_1", callerRole: "panel", accountAlias: "acct_beta" }),
        null,
      );
      assert.equal(
        db.closeGlobalDraft({ draftId: draftA.draftId, sessionId: "sess_1", callerRole: "panel", accountAlias: "acct_beta" }),
        null,
      );
      assert.throws(() =>
        db.saveGlobalDraft({
          draftId: draftA.draftId,
          sessionId: "sess_1",
          callerRole: "panel",
          accountAlias: "acct_beta",
          title: "越权修改",
          promptText: "不应成功",
        }),
      );

      // aistudio_drafts 换号隔离
      const aiA = aiStore.saveDraft(GLOBAL_TOOLBOX_PROJECT_ID, {
        accountAlias: "acct_alpha",
        toolId: "chat",
        title: "Alpha 对话草稿",
        promptText: "整理技术方案要点",
        attachments: [],
      });
      const aiB = aiStore.saveDraft(GLOBAL_TOOLBOX_PROJECT_ID, {
        accountAlias: "acct_beta",
        toolId: "chat",
        title: "Beta 对话草稿",
        promptText: "总结会议行动项",
        attachments: [],
      });
      assert.deepEqual(
        aiStore.listDrafts(GLOBAL_TOOLBOX_PROJECT_ID, { accountAlias: "acct_alpha" }).map((d) => d.draftId),
        [aiA.draftId],
      );
      assert.deepEqual(
        aiStore.listDrafts(GLOBAL_TOOLBOX_PROJECT_ID, { accountAlias: "acct_beta" }).map((d) => d.draftId),
        [aiB.draftId],
      );
      assert.equal(
        aiStore.getDraft(GLOBAL_TOOLBOX_PROJECT_ID, aiA.draftId, { accountAlias: "acct_beta" }),
        null,
      );
      assert.equal(
        aiStore.getDraft(GLOBAL_TOOLBOX_PROJECT_ID, aiA.draftId, { accountAlias: "acct_alpha" })?.promptText,
        "整理技术方案要点",
      );
    } finally {
      aiStore.close();
      db.close();
    }
  });

  it("默认全局保存、单次复制及按任务关联互不改变", () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r01-scope-"));
    const dbDir = path.join(tmpRoot, "db");
    const artifactDir = path.join(dbDir, "artifacts", GLOBAL_TOOLBOX_PROJECT_ID);
    const targetDir = path.join(tmpRoot, "one-time-copy");
    const workspaceDir = path.join(tmpRoot, "ws-demo");
    fs.mkdirSync(artifactDir, { recursive: true });
    fs.mkdirSync(targetDir, { recursive: true });
    fs.mkdirSync(workspaceDir, { recursive: true });
    const sourceFile = path.join(artifactDir, "sample.txt");
    fs.writeFileSync(sourceFile, "r01-test-content", "utf-8");

    const db = new HubDatabase(dbDir);
    try {
      ensureWorkspaceSchema(db);
      const defaultSaveDirBefore = db.getMetaValue("default_save_dir");

      // 1. 单次复制产物到指定目录，不改变默认全局保存位置
      const copied = copyArtifactToTarget({
        db,
        projectId: GLOBAL_TOOLBOX_PROJECT_ID,
        artifact: {
          artifactId: "art_r01_demo_01",
          jobId: "job_r01_demo_01",
          stepId: "step_r01_demo_01",
          projectId: GLOBAL_TOOLBOX_PROJECT_ID,
          platform: "flow",
          kind: "image",
          title: "sample.txt",
          relativePath: "sample.txt",
          mimeType: "text/plain",
          sizeBytes: Buffer.byteLength("r01-test-content", "utf-8"),
          sha256: "",
          verificationStatus: "verified",
          verificationNote: "unit test fixture",
          remoteRef: null,
          isSimulated: true,
          createdAt: "2026-12-30T01:00:00.000Z",
        },
        copyKind: "copy_to_workspace",
        targetDir,
        conflictStrategy: "rename",
      });
      assert.equal(copied.globalDefaultDirUnchanged, true);
      assert.equal(db.getMetaValue("default_save_dir"), defaultSaveDirBefore);

      // 2. 按任务关联工作区，不改变默认全局草稿归属
      const bindingDraft = validateTaskWorkspaceBindingInput({
        input: {
          workspacePath: workspaceDir,
          allowedInputPaths: [],
          targetAccountAlias: "acct_alpha",
          targetPlatform: "flow",
        },
      });
      const binding = persistTaskWorkspaceBinding({
        db,
        projectId: GLOBAL_TOOLBOX_PROJECT_ID,
        planId: "plan_r01_000001",
        draft: bindingDraft,
      });
      assert.equal(binding.status, "active");

      const draft = db.saveGlobalDraft({
        sessionId: "sess_r01",
        callerRole: "panel",
        accountAlias: "acct_alpha",
        platform: "flow",
        toolId: "image",
        title: "全局默认归属草稿",
        promptText: "验证关联任务不改全局保存归属",
      });
      assert.equal(draft.scopeId, GLOBAL_TOOLBOX_PROJECT_ID);
      assert.equal(db.getMetaValue("default_save_dir"), defaultSaveDirBefore);
    } finally {
      db.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
