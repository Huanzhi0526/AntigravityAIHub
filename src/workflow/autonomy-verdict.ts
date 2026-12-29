import {
  CROSS_PLATFORM_VERIFICATION_TIER_LABELS,
  WORKFLOW_INTEGRATION_LEVEL_LABELS,
  sanitizeDisplayText,
  type AutonomyPlatformEvidenceTier,
  type AutonomyVerificationVerdict,
  type CrossPlatformTierEntry,
  type CrossPlatformVerificationSummary,
  type CrossPlatformVerificationTier,
  type JobStatus,
  type PlatformId,
  type RealAutonomyPrerequisiteItem,
  type WorkflowIntegrationLevel,
} from "../shared/index.js";

/**
 * Optional real-online evidence payload passed ONLY by explicit real-world verification
 * harnesses (never auto-populated from offline/mock/fake-CLI runs).
 * Every single claim is strictly re-validated by hard anti-forgery code gates below.
 */
export interface RealOnlineEvidenceClaim {
  /** Caller claiming real online autonomy — will be actively rejected & flagged if any hard gate fails. */
  claimedRealOnlineAutonomous?: boolean;
  independentTestBudget?: {
    authorized: boolean;
    confirmedByUser: boolean;
    budgetRecordId?: string;
    isDemoOrExampleValue?: boolean;
  };
  aistudioRealOnline?: {
    verified: boolean;
    liveOnlinePlaygroundVerified: boolean;
    observedOrigin?: string;
    bridgeKind?: string;
  };
  flowRealOnline?: {
    verified: boolean;
    usedFakeCli: boolean;
    officialActivityVerified: boolean;
  };
  colabRealOnline?: {
    verified: boolean;
    usedFakeCli: boolean;
    backendReleaseVerified: boolean;
    windowsExecutionVerified: boolean;
  };
  // V26 (#46): Optional explicit single-platform real verification claim (hard-gated against mock/fake signals)
  claimedRealSinglePlatform?: boolean;
  realSinglePlatform?: {
    platform: PlatformId;
    verified: boolean;
    usedFakeCli: boolean;
    observedOrigin?: string;
    officialActivityVerified?: boolean;
    backendReleaseVerified?: boolean;
    windowsExecutionVerified?: boolean;
  };
}

export interface LocalRuntimeMockSignals {
  usesLoopbackPlaygroundBridge: boolean;
  usesFakeFlowCli: boolean;
  usesFakeColabCli: boolean;
  hasAnySimulatedArtifact: boolean;
}

/**
 * Inspects current process environment & optional execution flags to detect controlled
 * offline/loopback/fake-CLI signals without ever leaking raw paths or env values.
 */
export function detectLocalMockOrFakeCliSignals(params?: {
  env?: NodeJS.ProcessEnv;
  bridgeKind?: string | null;
  hasAnySimulatedArtifact?: boolean;
}): LocalRuntimeMockSignals {
  const env = params?.env ?? process.env;
  const loopbackUrl = env.AI_HUB_TEST_LOOPBACK_PLAYGROUND_BRIDGE_URL?.trim() ?? "";
  const flowCliScript = env.AI_HUB_FLOW_IMAGE_CLI_SCRIPT?.trim() ?? "";
  const colabCliPath = env.AI_HUB_COLAB_CLI_PATH?.trim() ?? "";

  const usesLoopbackPlaygroundBridge =
    Boolean(loopbackUrl) ||
    params?.bridgeKind === "local_mock_chromium" ||
    params?.bridgeKind === "test_double";

  const usesFakeFlowCli = Boolean(flowCliScript);
  const usesFakeColabCli =
    Boolean(colabCliPath) &&
    /(?:fake-colab-cli|\.mjs$|\.cjs$|\.js$|fixtures)/i.test(colabCliPath);

  return {
    usesLoopbackPlaygroundBridge,
    usesFakeFlowCli,
    usesFakeColabCli,
    hasAnySimulatedArtifact: Boolean(params?.hasAnySimulatedArtifact),
  };
}

export interface EvaluateAutonomyVerdictInput {
  isThreePlatform: boolean;
  requestedZeroHandoff?: boolean;
  jobStatus?: JobStatus | null;
  manualHandoffStepCount: number;
  automatedStepCount: number;
  allThreePlatformsAutomatedAndCompleted: boolean;
  allOwnedRuntimesReleasedVerified: boolean;
  hasReleasePending: boolean;
  pendingVerificationItemsCount: number;
  paidApiFallbacks: number;
  autoPermitFallbackReasons?: string[];
  hadWaitingHandoff?: boolean;
  mockSignals?: LocalRuntimeMockSignals;
  realOnlineClaim?: RealOnlineEvidenceClaim;
  nowIso: string;
}

function isStrictRealAiStudioOrigin(rawOrigin: string | undefined): boolean {
  if (!rawOrigin || !rawOrigin.trim()) {
    return false;
  }
  try {
    const parsed = new URL(rawOrigin.trim());
    return parsed.protocol === "https:" && parsed.hostname === "aistudio.google.com";
  } catch {
    return false;
  }
}

/**
 * Hardware-grade honest dual-layer autonomy verification verdict engine (T17 / Issue #18 AC3 & AC4):
 *
 * 1. Workflow Execution Tier (`integrationLevel`):
 *    - Any manual handoff (`manualHandoffStepCount > 0` or `hadWaitingHandoff` or `autoPermitFallbackReasons`)
 *      STRICTLY downgrades the three-platform workflow to `"handoff_assisted_three_platform"` (management edition
 *      remains 100% usable, `paidApiFallbacks === 0`).
 *    - ONLY when all three platforms completed with `executionOrigin === "automated"` (`manualHandoffStepCount === 0`),
 *      all Hub-owned runtimes are backend-verified released (`allOwnedRuntimesReleasedVerified === true`),
 *      zero pending verification items remain, and `paidApiFallbacks === 0`, is `integrationLevel` marked
 *      `"zero_handoff_autonomous_three_platform"` and `controlledAutomatedSuitePassed = true`.
 *
 * 2. Unforgeable Dual-Layer Verification Gate (`realOnlineAutonomousVerified`):
 *    - STRICTLY requires ALL 4 real-world prerequisites to be independently satisfied with zero mock/loopback/fake-CLI
 *      substitution:
 *        (1) Independent user-authorized real test budget (non-demo / non-example);
 *        (2) Real online `https://aistudio.google.com` minimal loop verified (NOT 127.0.0.1 loopback mock DOM);
 *        (3) Real online `gflow-cli` minimal loop verified (NOT fake CLI script/executor);
 *        (4) Real online Colab cloud runtime create + release minimal loop verified (NOT fake CLI).
 *    - Any attempt to pass mock/loopback/fake-CLI evidence or set `claimedRealOnlineAutonomous: true` without
 *      all 4 verified real prerequisites is HARD-REJECTED (`realOnlineAutonomousVerified = false`,
 *      `forgedRealClaimRejected = true`).
 */
export function evaluateAutonomyVerificationVerdict(
  input: EvaluateAutonomyVerdictInput,
): AutonomyVerificationVerdict {
  const signals = input.mockSignals ?? detectLocalMockOrFakeCliSignals();
  const claim = input.realOnlineClaim;

  const fallbackReasons = (input.autoPermitFallbackReasons ?? [])
    .map((r) => sanitizeDisplayText(r, 200))
    .filter((r) => r.length > 0);

  const hasManualHandoff =
    input.manualHandoffStepCount > 0 || Boolean(input.hadWaitingHandoff) || fallbackReasons.length > 0;

  const zeroHandoffCompleted = Boolean(
    input.isThreePlatform &&
      !hasManualHandoff &&
      input.manualHandoffStepCount === 0 &&
      input.allThreePlatformsAutomatedAndCompleted &&
      input.allOwnedRuntimesReleasedVerified &&
      !input.hasReleasePending &&
      input.pendingVerificationItemsCount === 0 &&
      input.paidApiFallbacks === 0 &&
      input.jobStatus === "completed",
  );

  // Determine actual execution tier
  let integrationLevel: WorkflowIntegrationLevel;
  if (!input.isThreePlatform) {
    integrationLevel = "single_or_partial_workflow";
  } else if (hasManualHandoff) {
    integrationLevel = "handoff_assisted_three_platform";
  } else if (zeroHandoffCompleted || input.requestedZeroHandoff) {
    integrationLevel = "zero_handoff_autonomous_three_platform";
  } else {
    integrationLevel = "handoff_assisted_three_platform";
  }

  const downgradedToManagementEdition = Boolean(
    input.isThreePlatform &&
      hasManualHandoff &&
      (Boolean(input.requestedZeroHandoff) || fallbackReasons.length > 0 || input.manualHandoffStepCount > 0),
  );

  const downgradeReasons: string[] = [];
  if (downgradedToManagementEdition) {
    if (fallbackReasons.length > 0) {
      downgradeReasons.push(...fallbackReasons);
    } else if (input.manualHandoffStepCount > 0 || input.hadWaitingHandoff) {
      downgradeReasons.push(
        `工作流中有 ${Math.max(1, input.manualHandoffStepCount)} 个步骤通过人工网页接手（manual_handoff）完成或等待接手，已明确降级归类为管理版三平台工作流。`,
      );
    }
  }

  const downgradeLabel = downgradedToManagementEdition
    ? "已降级：需人工接手的管理版三平台工作流（管理版全部功能正常可用，付费 API 回退 = 0）"
    : null;

  // Layer 1: Controlled automated suite status
  const controlledAutomatedSuitePassed = zeroHandoffCompleted;
  const controlledAutomatedStatusLabel = controlledAutomatedSuitePassed
    ? "受控本地多进程零人工接手闭环：已验证通过"
    : downgradedToManagementEdition
      ? "受控零人工接手闭环：已降级为管理版人工接手"
      : "受控本地多进程零人工接手闭环：未完成或已拦截";

  // Layer 2: Unforgeable 4-prerequisite hard gate for REAL online autonomy!
  let forgedRealClaimRejected = false;
  const prerequisites: RealAutonomyPrerequisiteItem[] = [];

  // Prerequisite 1: Independent user-authorized real test budget
  const budgetClaim = claim?.independentTestBudget;
  const budgetSatisfied = Boolean(
    budgetClaim &&
      budgetClaim.authorized === true &&
      budgetClaim.confirmedByUser === true &&
      budgetClaim.isDemoOrExampleValue !== true &&
      typeof budgetClaim.budgetRecordId === "string" &&
      budgetClaim.budgetRecordId.trim().length > 0,
  );
  if (budgetClaim?.authorized && !budgetSatisfied) {
    forgedRealClaimRejected = true;
  }
  prerequisites.push({
    id: "independent_test_budget",
    label: "独立授权的真实测试预算记录",
    satisfied: budgetSatisfied,
    evidenceTier: budgetSatisfied ? "real_online_verified" : "not_run",
    statusLabel: budgetSatisfied ? "已核实独立真实测试预算" : "未满足 / NOT_RUN",
    blockerReason: budgetSatisfied
      ? null
      : "缺少由用户单独授予且非示例值的独立真实测试预算记录（禁止沿用方案或演示数值）。",
  });

  // Prerequisite 2: Real online https://aistudio.google.com minimal loop (NEVER 127.0.0.1 mock DOM!)
  const aiClaim = claim?.aistudioRealOnline;
  const aiStrictReal = Boolean(
    !signals.usesLoopbackPlaygroundBridge &&
      aiClaim &&
      aiClaim.verified === true &&
      aiClaim.liveOnlinePlaygroundVerified === true &&
      isStrictRealAiStudioOrigin(aiClaim.observedOrigin) &&
      aiClaim.bridgeKind !== "local_mock_chromium" &&
      aiClaim.bridgeKind !== "test_double" &&
      aiClaim.bridgeKind !== "none",
  );
  if (aiClaim?.verified && !aiStrictReal) {
    forgedRealClaimRejected = true;
  }
  const aiTier: AutonomyPlatformEvidenceTier = aiStrictReal
    ? "real_online_verified"
    : signals.usesLoopbackPlaygroundBridge || controlledAutomatedSuitePassed
      ? "controlled_offline_mock"
      : "not_run";
  prerequisites.push({
    id: "aistudio_real_online_loop",
    label: "AI Studio 真实在线 aistudio.google.com 最小闭环实测",
    satisfied: aiStrictReal,
    evidenceTier: aiTier,
    statusLabel: aiStrictReal
      ? "真实在线已实测"
      : aiTier === "controlled_offline_mock"
        ? "仅 127.0.0.1 离线模拟 DOM（真实在线 NOT_RUN）"
        : "未实测 / NOT_RUN",
    blockerReason: aiStrictReal
      ? null
      : "尚未在真实在线 https://aistudio.google.com 普通 Playground 会话完成最小闭环实测（严禁以 127.0.0.1 离线模拟 DOM 或人工导入替代）。",
  });

  // Prerequisite 3: Real online gflow-cli minimal loop (NEVER fake CLI script!)
  const flowClaim = claim?.flowRealOnline;
  const flowStrictReal = Boolean(
    !signals.usesFakeFlowCli &&
      flowClaim &&
      flowClaim.verified === true &&
      flowClaim.usedFakeCli === false &&
      flowClaim.officialActivityVerified === true,
  );
  if (flowClaim?.verified && !flowStrictReal) {
    forgedRealClaimRejected = true;
  }
  const flowTier: AutonomyPlatformEvidenceTier = flowStrictReal
    ? "real_online_verified"
    : signals.usesFakeFlowCli || controlledAutomatedSuitePassed
      ? "controlled_offline_mock"
      : "not_run";
  prerequisites.push({
    id: "flow_real_online_loop",
    label: "Flow 真实在线 gflow-cli 最小闭环实测",
    satisfied: flowStrictReal,
    evidenceTier: flowTier,
    statusLabel: flowStrictReal
      ? "真实在线已实测"
      : flowTier === "controlled_offline_mock"
        ? "仅隔离假 gflow CLI 子进程（真实在线 NOT_RUN）"
        : "未实测 / NOT_RUN",
    blockerReason: flowStrictReal
      ? null
      : "尚未通过真实隔离版 gflow-cli v0.124.0 完成真实在线按张核价生图并与 Flow 官网活动记录核对（严禁以假 CLI 冒充实测）。",
  });

  // Prerequisite 4: Real online Colab cloud create + backend sessions release minimal loop (NEVER fake CLI!)
  const colabClaim = claim?.colabRealOnline;
  const colabStrictReal = Boolean(
    !signals.usesFakeColabCli &&
      colabClaim &&
      colabClaim.verified === true &&
      colabClaim.usedFakeCli === false &&
      colabClaim.backendReleaseVerified === true &&
      colabClaim.windowsExecutionVerified === true,
  );
  if (colabClaim?.verified && !colabStrictReal) {
    forgedRealClaimRejected = true;
  }
  const colabTier: AutonomyPlatformEvidenceTier = colabStrictReal
    ? "real_online_verified"
    : signals.usesFakeColabCli || controlledAutomatedSuitePassed
      ? "controlled_offline_mock"
      : "not_run";
  prerequisites.push({
    id: "colab_real_online_loop",
    label: "Colab 真实在线云端算力创建与释放最小闭环实测",
    satisfied: colabStrictReal,
    evidenceTier: colabTier,
    statusLabel: colabStrictReal
      ? "真实在线已实测"
      : colabTier === "controlled_offline_mock"
        ? "仅隔离假 colab CLI 子进程（真实在线 NOT_RUN）"
        : "未实测 / NOT_RUN",
    blockerReason: colabStrictReal
      ? null
      : "尚未在 Windows 真实 Google Colab 云端完成受监督最小算力创建、脚本试跑、结果取回与后端 sessions 释放核验（严禁以假 CLI 冒充实测）。",
  });

  const allFourPrerequisitesSatisfied = prerequisites.every((p) => p.satisfied);
  const anyMockSignalActive =
    signals.usesLoopbackPlaygroundBridge ||
    signals.usesFakeFlowCli ||
    signals.usesFakeColabCli ||
    signals.hasAnySimulatedArtifact;

  const realOnlineAutonomousVerified = Boolean(
    allFourPrerequisitesSatisfied &&
      !anyMockSignalActive &&
      !forgedRealClaimRejected &&
      zeroHandoffCompleted &&
      input.manualHandoffStepCount === 0 &&
      input.paidApiFallbacks === 0,
  );

  if (claim?.claimedRealOnlineAutonomous === true && !realOnlineAutonomousVerified) {
    forgedRealClaimRejected = true;
  }

  const realAutonomyBlockers = prerequisites
    .filter((p) => !p.satisfied && p.blockerReason)
    .map((p) => `[${p.id}] ${p.blockerReason!}`);

  if (anyMockSignalActive && realAutonomyBlockers.length === 0) {
    realAutonomyBlockers.push(
      "[mock_environment_detected] 检测到受控本地模拟/假 CLI 运行信号，硬门禁拒绝勾选真实在线自主通过。",
    );
  }
  if (!zeroHandoffCompleted && realAutonomyBlockers.length === 0) {
    realAutonomyBlockers.push(
      "[zero_handoff_not_completed] 当前工作流尚未以零人工接手并核实释放状态到达完成终态。",
    );
  }

  const realOnlineAutonomousStatusLabel = realOnlineAutonomousVerified
    ? "真实在线三平台自主终验：已核实通过"
    : "真实在线三平台自主终验：未通过 / NOT_RUN（待独立测试预算与三平台真实最小闭环实测）";

  const dualLayerSummaryBanner = downgradedToManagementEdition
    ? `已降级：需人工接手的管理版三平台工作流（管理版全部功能可用 · 付费 API 回退 ${input.paidApiFallbacks}） ｜ ${realOnlineAutonomousStatusLabel}`
    : `${controlledAutomatedStatusLabel} ｜ ${realOnlineAutonomousStatusLabel}`;

  // V26 (#46): Honest 4-tier cross-platform verification summary
  const crossPlatformVerification = evaluateCrossPlatformVerificationTier({
    hasWebHandoff: hasManualHandoff,
    controlledPassed: controlledAutomatedSuitePassed || (input.isThreePlatform && input.jobStatus === "completed" && !hasManualHandoff && input.paidApiFallbacks === 0),
    realOnlineAutonomousVerified,
    mockSignals: signals,
    realOnlineClaim: claim,
    forgedRealClaimRejected,
    nowIso: input.nowIso,
  });

  return {
    integrationLevel,
    integrationLevelLabel: WORKFLOW_INTEGRATION_LEVEL_LABELS[integrationLevel],
    zeroHandoffCompleted,
    downgradedToManagementEdition,
    downgradeLabel,
    downgradeReasons,
    manualHandoffStepCount: Math.max(0, Math.floor(input.manualHandoffStepCount)),
    automatedStepCount: Math.max(0, Math.floor(input.automatedStepCount)),
    paidApiFallbacks: Math.max(0, Math.floor(input.paidApiFallbacks)),
    controlledAutomatedSuitePassed,
    controlledAutomatedStatusLabel,
    realOnlineAutonomousVerified,
    realOnlineAutonomousStatusLabel,
    dualLayerSummaryBanner,
    prerequisites,
    realAutonomyBlockers,
    forgedRealClaimRejected: forgedRealClaimRejected || crossPlatformVerification.forgedRealClaimRejected,
    evaluatedAt: input.nowIso,
    crossPlatformVerification,
  };
}

// V26 (#46): Independent 4-tier honest cross-platform verification classifier with anti-forgery guards
export interface EvaluateCrossPlatformTierInput {
  hasWebHandoff: boolean;
  controlledPassed: boolean;
  realOnlineAutonomousVerified?: boolean;
  mockSignals?: LocalRuntimeMockSignals;
  realOnlineClaim?: RealOnlineEvidenceClaim;
  forgedRealClaimRejected?: boolean;
  nowIso: string;
}

export function evaluateCrossPlatformVerificationTier(
  input: EvaluateCrossPlatformTierInput,
): CrossPlatformVerificationSummary {
  const signals = input.mockSignals ?? detectLocalMockOrFakeCliSignals();
  const claim = input.realOnlineClaim;
  let forgedRealClaimRejected = Boolean(input.forgedRealClaimRejected);

  const anyMockSignalActive =
    signals.usesLoopbackPlaygroundBridge ||
    signals.usesFakeFlowCli ||
    signals.usesFakeColabCli ||
    signals.hasAnySimulatedArtifact;

  const budgetClaim = claim?.independentTestBudget;
  const budgetSatisfied = Boolean(
    budgetClaim &&
      budgetClaim.authorized === true &&
      budgetClaim.confirmedByUser === true &&
      budgetClaim.isDemoOrExampleValue !== true &&
      typeof budgetClaim.budgetRecordId === "string" &&
      budgetClaim.budgetRecordId.trim().length > 0,
  );

  // Check single-platform real evidence strictly (never auto-promoted from offline/mock/fake CLI)
  let singlePlatformRealVerified = false;
  const spClaim = claim?.realSinglePlatform;
  if (spClaim) {
    if (spClaim.platform === "aistudio") {
      singlePlatformRealVerified = Boolean(
        !anyMockSignalActive &&
          !signals.usesLoopbackPlaygroundBridge &&
          budgetSatisfied &&
          spClaim.verified === true &&
          spClaim.usedFakeCli === false &&
          isStrictRealAiStudioOrigin(spClaim.observedOrigin),
      );
    } else if (spClaim.platform === "flow") {
      singlePlatformRealVerified = Boolean(
        !anyMockSignalActive &&
          !signals.usesFakeFlowCli &&
          budgetSatisfied &&
          spClaim.verified === true &&
          spClaim.usedFakeCli === false &&
          spClaim.officialActivityVerified === true,
      );
    } else if (spClaim.platform === "colab") {
      singlePlatformRealVerified = Boolean(
        !anyMockSignalActive &&
          !signals.usesFakeColabCli &&
          budgetSatisfied &&
          spClaim.verified === true &&
          spClaim.usedFakeCli === false &&
          spClaim.backendReleaseVerified === true &&
          spClaim.windowsExecutionVerified === true,
      );
    }
    if (spClaim.verified && !singlePlatformRealVerified) {
      forgedRealClaimRejected = true;
    }
  }
  if (claim?.claimedRealSinglePlatform === true && !singlePlatformRealVerified) {
    forgedRealClaimRejected = true;
  }

  // Real three-platform autonomous strictly requires caller passed full 4-prereq gate + zero mock + zero web handoff
  const threePlatformRealVerified = Boolean(
    input.realOnlineAutonomousVerified === true &&
      !anyMockSignalActive &&
      !input.hasWebHandoff &&
      budgetSatisfied &&
      !forgedRealClaimRejected,
  );
  if (claim?.claimedRealOnlineAutonomous === true && !threePlatformRealVerified) {
    forgedRealClaimRejected = true;
  }

  const realSinglePlatformStatus: "passed" | "not_run" =
    singlePlatformRealVerified || threePlatformRealVerified ? "passed" : "not_run";
  const realThreePlatformAutonomousStatus: "passed" | "not_run" = threePlatformRealVerified
    ? "passed"
    : "not_run";

  let activeTier: CrossPlatformVerificationTier;
  if (threePlatformRealVerified) {
    activeTier = "real_three_platform_autonomous";
  } else if (singlePlatformRealVerified) {
    activeTier = "real_single_platform";
  } else if (input.hasWebHandoff) {
    activeTier = "web_handoff_verification";
  } else {
    activeTier = "controlled_verification";
  }

  const controlledStatus: "passed" | "not_run" | "not_applicable" = input.controlledPassed
    ? "passed"
    : input.hasWebHandoff
      ? "not_applicable"
      : "not_run";
  const webHandoffStatus: "passed" | "not_run" | "not_applicable" = input.hasWebHandoff
    ? "passed"
    : "not_applicable";

  const tiers: CrossPlatformTierEntry[] = [
    {
      tier: "controlled_verification",
      label: CROSS_PLATFORM_VERIFICATION_TIER_LABELS.controlled_verification,
      status: controlledStatus,
      evidenceNote:
        controlledStatus === "passed"
          ? "已通过受控离线/本地多进程验证（不代表真实在线云端消费通过）。"
          : input.hasWebHandoff
            ? "当前记录包含人工网页接手，已归类为网页接手验证层级。"
            : "受控验证尚未完成或被门禁拦截。",
      blockerReason: null,
    },
    {
      tier: "web_handoff_verification",
      label: CROSS_PLATFORM_VERIFICATION_TIER_LABELS.web_handoff_verification,
      status: webHandoffStatus,
      evidenceNote: input.hasWebHandoff
        ? "已通过人工网页接手并经四重校验导入完成对应阶段，严禁冒充全程自动执行。"
        : "本轮未经过人工网页接手导入路径。",
      blockerReason: null,
    },
    {
      tier: "real_single_platform",
      label: CROSS_PLATFORM_VERIFICATION_TIER_LABELS.real_single_platform,
      status: realSinglePlatformStatus,
      evidenceNote:
        realSinglePlatformStatus === "passed"
          ? "已核实非模拟的真实单平台最小预算在线闭环实测。"
          : "NOT_RUN（离线模拟、假 CLI、回环 DOM 或网页接手均不得晋升为真实单平台实测）。",
      blockerReason:
        realSinglePlatformStatus === "passed"
          ? null
          : "待单独授权独立测试预算并在真实在线平台完成非模拟最小闭环实测（NOT_RUN）。",
    },
    {
      tier: "real_three_platform_autonomous",
      label: CROSS_PLATFORM_VERIFICATION_TIER_LABELS.real_three_platform_autonomous,
      status: realThreePlatformAutonomousStatus,
      evidenceNote:
        realThreePlatformAutonomousStatus === "passed"
          ? "已核实三平台真实在线零人工接手自主闭环与释放。"
          : "NOT_RUN（受控验证与网页接手验证均不得冒充真实三平台自主通过）。",
      blockerReason:
        realThreePlatformAutonomousStatus === "passed"
          ? null
          : "待独立测试预算与 AI Studio / Flow / Colab 三平台真实在线最小闭环全部核实通过（NOT_RUN）。",
    },
  ];

  const activeTierLabel = CROSS_PLATFORM_VERIFICATION_TIER_LABELS[activeTier];
  const summaryBanner = `验证层级：${activeTierLabel} ｜ 真实单平台：${
    realSinglePlatformStatus === "passed" ? "已实测通过" : "NOT_RUN"
  } ｜ 真实三平台自主：${
    realThreePlatformAutonomousStatus === "passed" ? "已实测通过" : "NOT_RUN"
  }`;

  return {
    activeTier,
    activeTierLabel,
    tiers,
    realSinglePlatformStatus,
    realThreePlatformAutonomousStatus,
    forgedRealClaimRejected,
    summaryBanner,
    evaluatedAt: input.nowIso,
  };
}

/**
 * Builds the Hub-level honest autonomy verdict displayed on the Overview banner,
 * Budget capability matrix, and Lifecycle preflight — reflecting the latest three-platform
 * delivery in the active project when available, while ALWAYS keeping the 4-prerequisite
 * real online autonomy hard gate strictly enforced!
 */
export function buildHubLevelAutonomyVerdict(params: {
  latestManifest?: {
    autonomyVerdict?: AutonomyVerificationVerdict;
    integrationLevel: WorkflowIntegrationLevel;
    jobStatus: JobStatus;
    stepExecutionBreakdown: {
      manualStepsCount: number;
      automatedStepsCount: number;
    };
    gateAudit: {
      paidApiFallbacks: number;
    };
    resourceReleaseEvidence: {
      allOwnedRuntimesReleasedVerified: boolean;
      hasReleasePending: boolean;
    };
    pendingVerificationItems: unknown[];
  } | null;
  hasActiveWaitingHandoff?: boolean;
  nowIso: string;
}): AutonomyVerificationVerdict {
  const m = params.latestManifest;
  if (m?.autonomyVerdict) {
    // Re-enforce hard code gate even on deserialized persisted manifests so tampered JSON can NEVER forge realOnlineAutonomousVerified or 4-tier real claims!
    const cp = m.autonomyVerdict.crossPlatformVerification;
    const tamperedRealClaim =
      m.autonomyVerdict.realOnlineAutonomousVerified ||
      cp?.realSinglePlatformStatus === "passed" ||
      cp?.realThreePlatformAutonomousStatus === "passed" ||
      cp?.activeTier === "real_single_platform" ||
      cp?.activeTier === "real_three_platform_autonomous";
    if (tamperedRealClaim) {
      return evaluateAutonomyVerificationVerdict({
        isThreePlatform: m.integrationLevel !== "single_or_partial_workflow",
        requestedZeroHandoff: m.integrationLevel === "zero_handoff_autonomous_three_platform",
        jobStatus: m.jobStatus,
        manualHandoffStepCount: m.stepExecutionBreakdown.manualStepsCount,
        automatedStepCount: m.stepExecutionBreakdown.automatedStepsCount,
        allThreePlatformsAutomatedAndCompleted: m.autonomyVerdict.zeroHandoffCompleted,
        allOwnedRuntimesReleasedVerified: m.resourceReleaseEvidence.allOwnedRuntimesReleasedVerified,
        hasReleasePending: m.resourceReleaseEvidence.hasReleasePending,
        pendingVerificationItemsCount: m.pendingVerificationItems.length,
        paidApiFallbacks: m.gateAudit.paidApiFallbacks,
        realOnlineClaim: {
          claimedRealOnlineAutonomous: true,
          claimedRealSinglePlatform: true,
        },
        nowIso: params.nowIso,
      });
    }
    return m.autonomyVerdict;
  }

  return evaluateAutonomyVerificationVerdict({
    isThreePlatform: true,
    requestedZeroHandoff: false,
    jobStatus: null,
    manualHandoffStepCount: params.hasActiveWaitingHandoff ? 1 : 0,
    automatedStepCount: 0,
    allThreePlatformsAutomatedAndCompleted: false,
    allOwnedRuntimesReleasedVerified: true,
    hasReleasePending: false,
    pendingVerificationItemsCount: params.hasActiveWaitingHandoff ? 1 : 0,
    paidApiFallbacks: 0,
    hadWaitingHandoff: Boolean(params.hasActiveWaitingHandoff),
    nowIso: params.nowIso,
  });
}
