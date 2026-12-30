import {
  CAPABILITY_READINESS_LABELS,
  type AiStudioOverviewDetail,
  type CapabilityEntryView,
  type CapabilityNextStepKind,
  type CapabilityReadinessState,
  type NextStepAction,
  type PlatformId,
  type PlatformStatusSummary,
  type PolicyOverviewSummary,
} from "../shared/types.js";
import { evaluatePlatformReadiness } from "./readiness.js";

export { evaluatePlatformReadiness, evaluateAllPlatformReadiness } from "./readiness.js";

export interface ReadinessClassificationContext {
  platform?: PlatformStatusSummary;
  aistudio?: AiStudioOverviewDetail;
  policy?: PolicyOverviewSummary;
}

export interface ReadinessClassificationResult {
  readinessState: CapabilityReadinessState;
  readinessLabel: string;
  primaryNextStep: NextStepAction;
}

const DIAGNOSTICS_REDIRECT_PATTERN =
  /诊断页|设置页|前往设置|在设置中|设置\s*→|打开设置|diagnostics/i;

const PLATFORM_DISPLAY: Record<PlatformId, string> = {
  colab: "Colab",
  flow: "Flow",
  aistudio: "AI Studio",
};

/**
 * Strip dead-end instructions that tell users to visit a diagnostics/settings page
 * so every capability keeps its single valid next step in place.
 */
export function hasDiagnosticsRedirectCopy(text: string | null | undefined): boolean {
  if (!text) return false;
  return DIAGNOSTICS_REDIRECT_PATTERN.test(text);
}

function makeResult(
  entry: Pick<CapabilityEntryView, "id" | "platform">,
  readinessState: CapabilityReadinessState,
  kind: CapabilityNextStepKind,
  label: string,
  reason: string,
  inPlaceSupported: boolean,
): ReadinessClassificationResult {
  return {
    readinessState,
    readinessLabel: CAPABILITY_READINESS_LABELS[readinessState],
    primaryNextStep: {
      kind,
      label,
      reason,
      inPlaceSupported,
      targetPlatform: entry.platform,
      capabilityId: entry.id,
    },
  };
}

function isAuthErrorCode(plat: PlatformStatusSummary | undefined): boolean {
  const code = plat?.error?.code;
  if (!code) return false;
  return (
    code === "AUTH_REQUIRED" ||
    code === "ACCOUNT_MISMATCH" ||
    code === "VERIFICATION_REQUIRED"
  );
}

function hasProductionAiStudioBridge(ai: AiStudioOverviewDetail | undefined): boolean {
  const cap = ai?.automationCapability;
  if (!cap) return false;
  // In 0.2/0.3-R01, liveOnlinePlaygroundVerified is strictly false and local_mock_chromium/test_double
  // are offline test bridges only — never treat them as a production bridge.
  return Boolean(
    cap.liveOnlinePlaygroundVerified &&
      cap.bridgeConnected &&
      cap.bridgeKind === "host_browser_adapter" &&
      cap.autoRunEnabled &&
      cap.permitBindingReliable &&
      cap.antiDuplicateGuardAvailable,
  );
}

function classifyColabReadiness(
  entry: CapabilityEntryView,
  ctx: ReadinessClassificationContext,
): ReadinessClassificationResult {
  const plat = ctx.platform;
  const policy = ctx.policy;

  if (!plat) {
    return makeResult(
      entry,
      "blocked",
      "recheck",
      "重新检查",
      "未获取到 Colab 状态摘要，请在当前页重新检查。",
      true,
    );
  }

  if (plat.disabled || plat.guardState === "disabled") {
    return makeResult(
      entry,
      "blocked",
      "blocked_explain",
      "查看阻塞原因",
      plat.error?.message ?? "Colab 接入已禁用，当前无法执行。",
      true,
    );
  }

  if (plat.dependency?.installed === false) {
    const assessment = evaluatePlatformReadiness({ platform: "colab", status: plat });
    return makeResult(
      entry,
      "not_installed",
      assessment.recommendedActionKind,
      assessment.recommendedActionLabel,
      assessment.reason,
      true,
    );
  }

  if (isAuthErrorCode(plat)) {
    return makeResult(
      entry,
      "login_required",
      "login",
      "登录账号",
      plat.error?.message ?? "Colab 登录状态失效或尚未登录，请在当前任务原处完成登录。",
      true,
    );
  }

  if (plat.connectionStatus === "unconfigured") {
    return makeResult(
      entry,
      "login_required",
      "login",
      "登录账号",
      "已定位 Colab 环境，但尚未完成账号登录与只读连接确认。",
      true,
    );
  }

  if (plat.connectionStatus === "disconnected") {
    return makeResult(
      entry,
      "blocked",
      "repair",
      "修复连接",
      plat.error?.message ?? "Colab 连接已断开，请在当前任务原处修复并重新检查。",
      true,
    );
  }

  if (plat.guardState === "rate_limited" || plat.guardState === "verification_halted") {
    return makeResult(
      entry,
      "blocked",
      "blocked_explain",
      "查看阻塞原因",
      plat.error?.message ??
        (plat.guardState === "rate_limited"
          ? "Colab 当前受限流保护，暂缓新操作。"
          : "Colab 当前处于核验暂停状态，暂缓新操作。"),
      true,
    );
  }

  const hasReleasePending = Boolean(
    plat.colabReleasePendingAlerts && plat.colabReleasePendingAlerts.length > 0,
  );
  if (hasReleasePending) {
    if (entry.id === "colab:usage") {
      return makeResult(
        entry,
        "readonly_only",
        "recheck",
        "重新检查",
        "存在尚未确认释放的自建实例，当前仅提供只读用量查看，请核对停机状态。",
        true,
      );
    }
    return makeResult(
      entry,
      "blocked",
      "blocked_explain",
      "查看阻塞原因",
      "存在尚未确认释放的自建实例（RELEASE_PENDING），暂缓新增开机或脚本运行。",
      true,
    );
  }

  const isStale = plat.freshness === "stale" || plat.guardState === "stale_snapshot";
  if (isStale) {
    return makeResult(
      entry,
      "readonly_only",
      "recheck",
      "重新检查",
      plat.staleReason ?? "当前仅保留上次只读采样缓存，请重新检查最新用量后再执行。",
      true,
    );
  }

  // Healthy connected Colab
  if (entry.id === "colab:usage") {
    return makeResult(
      entry,
      "ready",
      "open_tool",
      "直接开始",
      "Colab 只读用量与会话查看已就绪，可直接查看。",
      true,
    );
  }

  const evidenceReady = plat.colabStartEligibility
    ? plat.colabStartEligibility.evidenceValid
    : plat.colabSupervisedVerify
      ? plat.colabSupervisedVerify.evidenceSatisfiedForExecution
      : Boolean(policy?.colabWindowsExecutionVerified);
  const eligibilityReady = plat.colabStartEligibility
    ? plat.colabStartEligibility.canLaunchNormal
    : evidenceReady;
  const allowRunScript = Boolean(policy?.allowedActions.includes("colab:run_script"));

  if (plat.colabStartEligibility?.releasePendingBlocked) {
    return makeResult(
      entry,
      "blocked",
      "repair",
      "核对未释放实例",
      plat.colabStartEligibility.blockingReason ??
        "存在尚未经服务端确认释放的 Colab 自建实例（RELEASE_PENDING），已暂停新建开机。",
      true,
    );
  }

  if (entry.id === "colab:script" && eligibilityReady && allowRunScript && entry.canRunDirect) {
    return makeResult(
      entry,
      "ready",
      "run_direct",
      "直接开始",
      "已具备统一 Colab 开机资格且策略已允许，可直接提交已核准脚本。",
      true,
    );
  }

  if (entry.id === "colab:script" && evidenceReady && (!allowRunScript || !eligibilityReady)) {
    return makeResult(
      entry,
      "readonly_only",
      "open_tool",
      "配置脚本授权",
      "已完成首次受监督开停验证，但当前策略尚未授予脚本运行权限（colab:run_script）与预算上限，仅保持只读。",
      true,
    );
  }

  if (entry.id === "colab:files") {
    return makeResult(
      entry,
      "readonly_only",
      "recheck",
      "重新检查",
      evidenceReady
        ? "Windows 文件列表与传输契约待核验，当前仅保持只读。"
        : "Colab 当前为只读状态，Windows 文件浏览与收发尚未完成核验。",
      true,
    );
  }

  if (!evidenceReady) {
    return makeResult(
      entry,
      "readonly_only",
      "verify_first_launch",
      "首次受监督开停验证",
      "Colab 当前仅只读可用；执行真实开机或脚本前需完成首次受监督开停验证。",
      true,
    );
  }

  if (!eligibilityReady) {
    return makeResult(
      entry,
      "readonly_only",
      "open_tool",
      "配置开机授权",
      plat.colabStartEligibility?.blockingReason ??
        "已完成首次受监督开停验证，但当前策略尚未授予 Colab 开机权限或预算上限。",
      true,
    );
  }

  // colab:runtime with evidenceReady=true & eligibilityReady=true
  return makeResult(
    entry,
    "readonly_only",
    "open_tool",
    "直接开始",
    "已具备基础只读查看与校准状态，可在 Colab 页核对规格与受监督短任务。",
    true,
  );
}

function classifyFlowReadiness(
  entry: CapabilityEntryView,
  ctx: ReadinessClassificationContext,
): ReadinessClassificationResult {
  const plat = ctx.platform;

  if (!plat) {
    return makeResult(
      entry,
      "blocked",
      "recheck",
      "重新检查",
      "未获取到 Flow 状态摘要，请在当前页重新检查。",
      true,
    );
  }

  if (plat.disabled || plat.guardState === "disabled") {
    return makeResult(
      entry,
      "blocked",
      "blocked_explain",
      "查看阻塞原因",
      plat.error?.message ?? "Flow 接入已禁用，当前无法执行。",
      true,
    );
  }

  const hasLocalAssets = Boolean(
    (plat.flowImageItems && plat.flowImageItems.length > 0) ||
      (plat.flowVideoItems && plat.flowVideoItems.length > 0),
  );

  if (plat.dependency?.installed === false) {
    if (entry.id === "flow:assets" && hasLocalAssets) {
      return makeResult(
        entry,
        "readonly_only",
        "open_tool",
        "查看本地素材",
        "未安装隔离版 gflow-cli，当前仅可只读查看已有本地产物；补下载需先安装并连接 Flow。",
        true,
      );
    }
    const assessment = evaluatePlatformReadiness({ platform: "flow", status: plat });
    return makeResult(
      entry,
      "not_installed",
      assessment.recommendedActionKind,
      assessment.recommendedActionLabel,
      assessment.reason,
      true,
    );
  }

  if (plat.flowCommandContract?.status === "drifted") {
    if (entry.id === "flow:assets" && hasLocalAssets) {
      return makeResult(
        entry,
        "readonly_only",
        "open_tool",
        "查看本地素材",
        "Flow 命令契约与基线 0.124.0 存在漂移，当前仅可只读查看已有本地产物；生成与补下载已阻止。",
        true,
      );
    }
    const assessment = evaluatePlatformReadiness({ platform: "flow", status: plat });
    return makeResult(
      entry,
      "blocked",
      assessment.recommendedActionKind,
      assessment.recommendedActionLabel,
      assessment.reason,
      true,
    );
  }

  if (isAuthErrorCode(plat)) {
    const assessment = evaluatePlatformReadiness({ platform: "flow", status: plat });
    return makeResult(
      entry,
      "login_required",
      assessment.recommendedActionKind,
      assessment.recommendedActionLabel,
      assessment.reason,
      true,
    );
  }

  if (plat.connectionStatus === "unconfigured") {
    if (entry.id === "flow:assets" && hasLocalAssets) {
      return makeResult(
        entry,
        "readonly_only",
        "open_tool",
        "查看本地素材",
        "Flow 尚未完成账号登录，当前仅可查看本地素材；同步或补下载需先登录。",
        true,
      );
    }
    return makeResult(
      entry,
      "login_required",
      "login",
      "登录账号",
      "已检测到 Flow 组件，但尚未登录账号或完成只读用量确认。",
      true,
    );
  }

  if (plat.connectionStatus === "disconnected") {
    if (entry.id === "flow:assets" && hasLocalAssets) {
      return makeResult(
        entry,
        "readonly_only",
        "open_tool",
        "查看本地素材",
        "Flow 当前断开，仅可只读查看已有本地产物；补下载需先修复连接。",
        true,
      );
    }
    return makeResult(
      entry,
      "blocked",
      "repair",
      "修复连接",
      plat.error?.message ?? "Flow 连接已断开，请在当前任务原处修复并重新检查。",
      true,
    );
  }

  if (plat.guardState === "rate_limited" || plat.guardState === "verification_halted") {
    return makeResult(
      entry,
      "blocked",
      "blocked_explain",
      "查看阻塞原因",
      plat.error?.message ??
        (plat.guardState === "rate_limited"
          ? "Flow 当前受限流保护，暂缓新生成。"
          : "Flow 当前处于核验暂停状态，暂缓新生成。"),
      true,
    );
  }

  const isVideoEntry = entry.id === "flow:video" || entry.id === "flow:video_edit";
  if (isVideoEntry && plat.flowVideoDisabled) {
    return makeResult(
      entry,
      "blocked",
      "blocked_explain",
      "查看阻塞原因",
      plat.flowVideoDisabledReason ?? "Flow 视频功能已单独关闭；图片与素材查看不受影响。",
      true,
    );
  }

  const isStale = plat.freshness === "stale" || plat.guardState === "stale_snapshot";
  if (isStale) {
    return makeResult(
      entry,
      "readonly_only",
      "recheck",
      "重新检查",
      plat.staleReason ?? "Flow 额度与报价数据已过期，当前仅保持只读，请重新检查。",
      true,
    );
  }

  if (entry.id === "flow:image" || entry.id === "flow:video") {
    return makeResult(
      entry,
      "ready",
      "run_direct",
      "直接开始",
      entry.id === "flow:video"
        ? "Flow 视频通道已就绪，请按型号、时长与分辨率核价后生成。"
        : "Flow 图片通道已就绪，可直接输入描述并确认限额后生成。",
      true,
    );
  }

  if (entry.id === "flow:assets") {
    return makeResult(
      entry,
      "ready",
      "open_tool",
      "直接开始",
      "Flow 素材管理与补下载已就绪，可直接查看。",
      true,
    );
  }

  // flow:image_edit / flow:video_edit (not yet wired to verified automated CLI)
  return makeResult(
    entry,
    "blocked",
    "blocked_explain",
    "查看阻塞原因",
    entry.blockedReason ?? "当前编辑能力尚未完成自动化核验，不会展示虚假发送按钮。",
    true,
  );
}

function classifyAiStudioReadiness(
  entry: CapabilityEntryView,
  ctx: ReadinessClassificationContext,
): ReadinessClassificationResult {
  const plat = ctx.platform;
  const ai = ctx.aistudio;

  if (plat?.disabled || plat?.guardState === "disabled") {
    return makeResult(
      entry,
      "blocked",
      "blocked_explain",
      "查看阻塞原因",
      plat.error?.message ?? "AI Studio 外部连接已禁用，当前仅可保存与恢复本地草稿。",
      true,
    );
  }

  if (plat?.dependency?.installed === false) {
    return makeResult(
      entry,
      "not_installed",
      "install_and_connect",
      "安装并连接 AI Studio",
      "尚未安装 AI Studio 连接组件，请在当前任务原处查看准备步骤并保留本地草稿。",
      true,
    );
  }

  if (ai?.pageMode === "login_challenge" || isAuthErrorCode(plat)) {
    return makeResult(
      entry,
      "login_required",
      "login",
      "登录账号",
      ai?.pageMode === "login_challenge"
        ? "检测到 AI Studio 登录或二次验证页，请在原处完成账号登录确认。"
        : "AI Studio 需要完成账号登录或身份确认后才能继续核验。",
      true,
    );
  }

  if (ai?.billingState === "paid_key_detected") {
    return makeResult(
      entry,
      "blocked",
      "blocked_explain",
      "查看阻塞原因",
      "检测到关联付费 API Key，已严格阻止自动外发与付费回退；仅保留本地草稿。",
      true,
    );
  }

  if (ai?.pageMode === "dom_changed") {
    return makeResult(
      entry,
      "blocked",
      "recheck",
      "重新检查",
      "检测到 AI Studio 网页结构变更，自动通道已停用；请保留草稿并等待适配后重新检查。",
      true,
    );
  }

  if (plat?.connectionStatus === "disconnected") {
    return makeResult(
      entry,
      "blocked",
      "repair",
      "修复连接",
      plat.error?.message ?? "AI Studio 连接已断开，当前仅可编辑与恢复本地草稿。",
      true,
    );
  }

  if (plat?.guardState === "rate_limited" || plat?.guardState === "verification_halted") {
    return makeResult(
      entry,
      "blocked",
      "blocked_explain",
      "查看阻塞原因",
      plat.error?.message ??
        (plat.guardState === "rate_limited"
          ? "AI Studio 当前受限流保护，暂缓自动提交。"
          : "AI Studio 当前处于核验暂停状态，仅保留本地草稿。"),
      true,
    );
  }

  if (plat?.freshness === "stale" || plat?.guardState === "stale_snapshot") {
    return makeResult(
      entry,
      "readonly_only",
      "recheck",
      "重新检查",
      plat.staleReason ?? "AI Studio 核验数据已过期，当前仅可编辑本地草稿并重新检查。",
      true,
    );
  }

  const hasRiskBlocks = Boolean(ai && ai.riskBlocks.length > 0);
  if (hasRiskBlocks) {
    const firstBlock = ai!.riskBlocks[0]!;
    return makeResult(
      entry,
      "blocked",
      "blocked_explain",
      "查看阻塞原因",
      `${firstBlock.title}：${firstBlock.reason}`,
      true,
    );
  }

  // Real constraint #3: No verified production bridge (only loopback test bridge or none)
  if (!hasProductionAiStudioBridge(ai)) {
    const cap = ai?.automationCapability;
    const isTestBridgeOnly = Boolean(
      cap &&
        (cap.bridgeKind === "local_mock_chromium" ||
          cap.bridgeKind === "test_double" ||
          (cap.bridgeConnected && !cap.liveOnlinePlaygroundVerified)),
    );
    const reason = isTestBridgeOnly
      ? "当前仅存在离线测试桥，未接入 AI Studio 生产桥；不提供虚假发送按钮，可保存与恢复本地草稿。"
      : "当前无可用的 AI Studio 生产连接桥；不提供虚假发送按钮，也不切换到付费 API，可保存与恢复本地草稿。";
    return makeResult(
      entry,
      "blocked",
      "blocked_explain",
      "查看阻塞原因",
      reason,
      true,
    );
  }

  const isExperimentalOrSpecialized =
    entry.id === "aistudio:music" ||
    entry.id === "aistudio:video" ||
    entry.id === "aistudio:experiments";

  if (ai?.billingState === "free_tier_verified" && !isExperimentalOrSpecialized) {
    return makeResult(
      entry,
      "ready",
      "run_direct",
      "直接开始",
      "已核实非付费会话与生产连接桥，可直接开始。",
      true,
    );
  }

  return makeResult(
    entry,
    "blocked",
    "blocked_explain",
    "查看阻塞原因",
    entry.blockedReason ?? "当前工具的账号权益与生产直连尚待核实，仅保留本地草稿。",
    true,
  );
}

/**
 * Unified 0.3 five-state readiness & single valid next-step classifier.
 * Shared verbatim by right-sidebar panel UI and Agent MCP `hub_open` / `hub_status`.
 */
export function classifyCapabilityReadiness(
  entry: CapabilityEntryView,
  ctx: ReadinessClassificationContext,
): ReadinessClassificationResult {
  if (entry.platform === "colab") {
    return classifyColabReadiness(entry, ctx);
  }
  if (entry.platform === "flow") {
    return classifyFlowReadiness(entry, ctx);
  }
  return classifyAiStudioReadiness(entry, ctx);
}

export function summarizeReadinessStates(
  entries: readonly CapabilityEntryView[],
): Record<CapabilityReadinessState, number> {
  const counts: Record<CapabilityReadinessState, number> = {
    not_installed: 0,
    login_required: 0,
    readonly_only: 0,
    ready: 0,
    blocked: 0,
  };
  for (const entry of entries) {
    if (entry.readinessState && entry.readinessState in counts) {
      counts[entry.readinessState] += 1;
    } else {
      counts.blocked += 1;
    }
  }
  return counts;
}

/**
 * Pick one representative readiness & next step for a platform summary card in overview.
 * Priority: not_installed > login_required > ready (if core tools ready) > readonly_only > blocked.
 */
export function resolvePlatformOverviewReadiness(
  platformId: PlatformId,
  entries: readonly CapabilityEntryView[],
): {
  platformLabel: string;
  readinessState: CapabilityReadinessState;
  readinessLabel: string;
  primaryNextStep: NextStepAction;
} | null {
  const group = entries.filter((e) => e.platform === platformId);
  if (group.length === 0) return null;

  const pickByPriority = (): CapabilityEntryView => {
    const coreId =
      platformId === "colab"
        ? "colab:runtime"
        : platformId === "flow"
          ? "flow:image"
          : "aistudio:chat";
    const core = group.find((e) => e.id === coreId);
    if (core?.readinessState && core.primaryNextStep) {
      return core;
    }
    return group.find((e) => e.readinessState && e.primaryNextStep) ?? group[0]!;
  };

  const chosen = pickByPriority();
  const state = chosen.readinessState ?? "blocked";
  return {
    platformLabel: PLATFORM_DISPLAY[platformId],
    readinessState: state,
    readinessLabel: chosen.readinessLabel ?? CAPABILITY_READINESS_LABELS[state],
    primaryNextStep: chosen.primaryNextStep ?? {
      kind: "recheck",
      label: "重新检查",
      reason: "请在当前平台页重新检查状态。",
      inPlaceSupported: true,
      targetPlatform: platformId,
      capabilityId: chosen.id,
    },
  };
}
