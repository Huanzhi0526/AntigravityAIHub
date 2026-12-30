import {
  CAPABILITY_READINESS_LABELS,
  type AiStudioOverviewDetail,
  type PlatformId,
  type PlatformReadinessAssessment,
  type PlatformStatusSummary,
} from "../shared/types.js";

/**
 * Issue #81 Stage 04: Single authoritative platform readiness assessment shared across
 * `next-step-router.ts`, capability catalog, Overview/platform views, and Agent tools.
 *
 * Key invariants:
 * - Never emits `install_and_connect` when the transport explicitly lacks download capability.
 * - Never emits `login` when the transport explicitly lacks interactive login capability.
 * - Distinguishes `capability_unavailable` from transient `network_error`.
 * - Preserves zero dead-end "diagnostics/settings page" redirect copy.
 */
export function evaluatePlatformReadiness(params: {
  platform: PlatformId;
  status?: PlatformStatusSummary;
  aistudio?: AiStudioOverviewDetail;
}): PlatformReadinessAssessment {
  const plat = params.status;

  if (params.platform === "colab") {
    const install = plat?.colabManagedInstall;
    const downloadAvailable = install?.transportCapabilities?.downloadAvailable ?? true;
    const isCapabilityMissing =
      !downloadAvailable || install?.lastFailureKind === "capability_unavailable";
    const isTransientNetworkError =
      !isCapabilityMissing && install?.lastFailureKind === "network_error";

    if (!plat || plat.disabled || plat.guardState === "disabled") {
      return {
        platform: "colab",
        readinessState: "blocked",
        readinessLabel: CAPABILITY_READINESS_LABELS.blocked,
        downloadAvailable,
        interactiveLoginAvailable: downloadAvailable,
        capabilityUnavailable: isCapabilityMissing,
        transientNetworkError: false,
        recommendedActionKind: "blocked_explain",
        recommendedActionLabel: "查看阻塞原因",
        reason: plat?.error?.message ?? "Colab 接入已禁用或暂无状态。",
        nextStepHint: "请先确认 Colab 启用状态后再重新检查。",
      };
    }

    if (plat.dependency?.installed === false) {
      if (isCapabilityMissing) {
        return {
          platform: "colab",
          readinessState: "not_installed",
          readinessLabel: CAPABILITY_READINESS_LABELS.not_installed,
          downloadAvailable: false,
          interactiveLoginAvailable: false,
          capabilityUnavailable: true,
          transientNetworkError: false,
          recommendedActionKind: "blocked_explain",
          recommendedActionLabel: "查看本机接入说明",
          reason:
            install?.transportCapabilities?.reason ??
            "未检测到本机兼容 Colab CLI，且当前构建未启用在线受管下载通道。",
          nextStepHint: "请在本机安装兼容版 google-colab-cli 0.8.1 后点击重新检查，原有任务草稿已保留。",
        };
      }
      if (isTransientNetworkError) {
        return {
          platform: "colab",
          readinessState: "not_installed",
          readinessLabel: CAPABILITY_READINESS_LABELS.not_installed,
          downloadAvailable,
          interactiveLoginAvailable: true,
          capabilityUnavailable: false,
          transientNetworkError: true,
          recommendedActionKind: "recheck",
          recommendedActionLabel: "网络恢复后重试",
          reason: install?.lastFailureMessage ?? "下载期间发生临时网络中断，可重试。",
          nextStepHint: "网络恢复后可重新检查或重试受管安装，原草稿已保留。",
        };
      }
      return {
        platform: "colab",
        readinessState: "not_installed",
        readinessLabel: CAPABILITY_READINESS_LABELS.not_installed,
        downloadAvailable,
        interactiveLoginAvailable: true,
        capabilityUnavailable: false,
        transientNetworkError: false,
        recommendedActionKind: "install_and_connect",
        recommendedActionLabel: "安装并连接 Colab",
        reason: "未检测到本机兼容的 Colab CLI，请在当前任务原处安装并连接。",
        nextStepHint: "完成安装并确认连接后可继续当前任务。",
      };
    }

    const canLaunchNormal =
      plat.colabStartEligibility?.canLaunchNormal ??
      Boolean(plat.colabSupervisedVerify?.evidenceSatisfiedForExecution);
    if (plat.connectionStatus === "connected" && canLaunchNormal) {
      return {
        platform: "colab",
        readinessState: "ready",
        readinessLabel: CAPABILITY_READINESS_LABELS.ready,
        downloadAvailable,
        interactiveLoginAvailable: true,
        capabilityUnavailable: false,
        transientNetworkError: false,
        recommendedActionKind: "run_direct",
        recommendedActionLabel: "直接执行",
        reason: "已具备统一 Colab 普通开机与执行资格。",
        nextStepHint: "提交前仍将复核最新账号、预算与实时会话。",
      };
    }

    if (plat.error?.code === "AUTH_REQUIRED" || plat.connectionStatus === "disconnected") {
      return {
        platform: "colab",
        readinessState: "login_required",
        readinessLabel: CAPABILITY_READINESS_LABELS.login_required,
        downloadAvailable,
        interactiveLoginAvailable: true,
        capabilityUnavailable: false,
        transientNetworkError: false,
        recommendedActionKind: "login",
        recommendedActionLabel: "登录账号",
        reason: plat.error?.message ?? "已定位 Colab 环境，但尚未完成账号登录确认。",
        nextStepHint: "请完成 Colab 登录并重新检查。",
      };
    }

    return {
      platform: "colab",
      readinessState: "readonly_only",
      readinessLabel: CAPABILITY_READINESS_LABELS.readonly_only,
      downloadAvailable,
      interactiveLoginAvailable: true,
      capabilityUnavailable: false,
      transientNetworkError: false,
      recommendedActionKind: "verify_first_launch",
      recommendedActionLabel: "首次受监督开停验证",
      reason:
        plat.colabStartEligibility?.blockingReason ??
        "当前 Colab 仅可只读查看；完成首次受监督开停验证并取得释放证据后方可普通开机。",
      nextStepHint: "在 Colab 页发起一次受监督开停验证。",
    };
  }

  if (params.platform === "flow") {
    const setup = plat?.flowManagedSetup;
    const downloadAvailable = setup?.transportCapabilities?.downloadAvailable ?? true;
    const interactiveLoginAvailable =
      setup?.transportCapabilities?.interactiveLoginAvailable ?? true;
    const isTransientNetworkError =
      setup?.phase === "network_retryable" && downloadAvailable;

    if (!plat || plat.disabled || plat.guardState === "disabled") {
      return {
        platform: "flow",
        readinessState: "blocked",
        readinessLabel: CAPABILITY_READINESS_LABELS.blocked,
        downloadAvailable,
        interactiveLoginAvailable,
        capabilityUnavailable: !downloadAvailable,
        transientNetworkError: false,
        recommendedActionKind: "blocked_explain",
        recommendedActionLabel: "查看阻塞原因",
        reason: plat?.error?.message ?? "Flow 接入已禁用或暂无状态。",
        nextStepHint: "确认 Flow 启用状态后重新检查。",
      };
    }

    if (plat.dependency?.installed === false) {
      if (!downloadAvailable) {
        return {
          platform: "flow",
          readinessState: "not_installed",
          readinessLabel: CAPABILITY_READINESS_LABELS.not_installed,
          downloadAvailable: false,
          interactiveLoginAvailable,
          capabilityUnavailable: true,
          transientNetworkError: false,
          recommendedActionKind: "blocked_explain",
          recommendedActionLabel: "查看本机接入说明",
          reason:
            setup?.transportCapabilities?.reason ??
            "未检测到隔离版 gflow-cli，且当前构建未启用在线受管下载通道。",
          nextStepHint: "请在隔离环境安装 gflow-cli==0.124.0 并通过环境变量指定路径后重新检查。",
        };
      }
      if (isTransientNetworkError) {
        return {
          platform: "flow",
          readinessState: "not_installed",
          readinessLabel: CAPABILITY_READINESS_LABELS.not_installed,
          downloadAvailable,
          interactiveLoginAvailable,
          capabilityUnavailable: false,
          transientNetworkError: true,
          recommendedActionKind: "recheck",
          recommendedActionLabel: "网络恢复后重试",
          reason: setup?.lastErrorMessage ?? "Flow 受管安装遇到临时网络中断。",
          nextStepHint: "网络恢复后重试安装，原草稿已完整保留。",
        };
      }
      return {
        platform: "flow",
        readinessState: "not_installed",
        readinessLabel: CAPABILITY_READINESS_LABELS.not_installed,
        downloadAvailable,
        interactiveLoginAvailable,
        capabilityUnavailable: false,
        transientNetworkError: false,
        recommendedActionKind: "install_and_connect",
        recommendedActionLabel: "安装并连接 Flow",
        reason: "未检测到隔离版 gflow-cli，请在当前任务原处完成安装并连接。",
        nextStepHint: "完成受管准备后继续当前草稿。",
      };
    }

    if (plat.flowCommandContract?.status === "drifted") {
      return {
        platform: "flow",
        readinessState: "blocked",
        readinessLabel: CAPABILITY_READINESS_LABELS.blocked,
        downloadAvailable,
        interactiveLoginAvailable,
        capabilityUnavailable: false,
        transientNetworkError: false,
        recommendedActionKind: "repair",
        recommendedActionLabel: "核对命令契约",
        reason: "gflow-cli 帮助契约与基线 0.124.0 存在漂移，已阻止执行。",
        nextStepHint: "请核对隔离版 gflow-cli 版本后重新检查。",
      };
    }

    if (plat.error?.code === "AUTH_REQUIRED" || plat.connectionStatus === "disconnected") {
      if (!interactiveLoginAvailable) {
        return {
          platform: "flow",
          readinessState: "login_required",
          readinessLabel: CAPABILITY_READINESS_LABELS.login_required,
          downloadAvailable,
          interactiveLoginAvailable: false,
          capabilityUnavailable: true,
          transientNetworkError: false,
          recommendedActionKind: "blocked_explain",
          recommendedActionLabel: "查看隔离登录说明",
          reason:
            setup?.transportCapabilities?.reason ??
            "Flow 登录状态未就绪，且当前离线模式未启用交互式专用登录窗口。",
          nextStepHint: "请由本人在受控隔离环境执行 gflow auth login --browser chrome 后重新检查。",
        };
      }
      return {
        platform: "flow",
        readinessState: "login_required",
        readinessLabel: CAPABILITY_READINESS_LABELS.login_required,
        downloadAvailable,
        interactiveLoginAvailable: true,
        capabilityUnavailable: false,
        transientNetworkError: false,
        recommendedActionKind: "login",
        recommendedActionLabel: "登录账号",
        reason: plat.error?.message ?? "Flow 登录状态失效或尚未登录。",
        nextStepHint: "请在专用隔离窗口完成登录后重新检查。",
      };
    }

    return {
      platform: "flow",
      readinessState: plat.capabilityLevel === "readonly" ? "readonly_only" : "ready",
      readinessLabel:
        CAPABILITY_READINESS_LABELS[plat.capabilityLevel === "readonly" ? "readonly_only" : "ready"],
      downloadAvailable,
      interactiveLoginAvailable,
      capabilityUnavailable: false,
      transientNetworkError: false,
      recommendedActionKind: plat.capabilityLevel === "readonly" ? "recheck" : "run_direct",
      recommendedActionLabel: plat.capabilityLevel === "readonly" ? "重新检查" : "直接执行",
      reason:
        plat.capabilityLevel === "readonly"
          ? "已通过 Flow 只读连接；生成前仍需核对契约、限额与预算授权。"
          : "Flow 已就绪。",
      nextStepHint: "可继续在 Flow 页发起预览或受控执行。",
    };
  }

  // AI Studio
  const cap = params.aistudio?.automationCapability;
  const prodBridge = Boolean(
    cap?.liveOnlinePlaygroundVerified &&
      cap.bridgeConnected &&
      cap.bridgeKind === "host_browser_adapter" &&
      cap.autoRunEnabled,
  );
  if (!plat || plat.disabled || plat.guardState === "disabled") {
    return {
      platform: "aistudio",
      readinessState: "blocked",
      readinessLabel: CAPABILITY_READINESS_LABELS.blocked,
      downloadAvailable: false,
      interactiveLoginAvailable: false,
      capabilityUnavailable: true,
      transientNetworkError: false,
      recommendedActionKind: "blocked_explain",
      recommendedActionLabel: "查看阻塞原因",
      reason: plat?.error?.message ?? "AI Studio 当前不可用。",
      nextStepHint: "确认启用状态后重新检查。",
    };
  }
  return {
    platform: "aistudio",
    readinessState: prodBridge ? "ready" : "readonly_only",
    readinessLabel: CAPABILITY_READINESS_LABELS[prodBridge ? "ready" : "readonly_only"],
    downloadAvailable: false,
    interactiveLoginAvailable: false,
    capabilityUnavailable: !prodBridge,
    transientNetworkError: false,
    recommendedActionKind: prodBridge ? "run_direct" : "open_tool",
    recommendedActionLabel: prodBridge ? "直接执行" : "打开 AI Studio 工具",
    reason: prodBridge
      ? "已连接核实的 AI Studio 自动桥接。"
      : "当前无已核实生产自动桥，默认使用本地草稿与人工网页接手（绝不回退付费 API）。",
    nextStepHint: prodBridge ? "可继续执行。" : "可先准备本地草稿并前往官方网页核对。",
  };
}

export function evaluateAllPlatformReadiness(params: {
  platforms: readonly PlatformStatusSummary[];
  aistudio?: AiStudioOverviewDetail;
}): Record<PlatformId, PlatformReadinessAssessment> {
  const byId = new Map<PlatformId, PlatformStatusSummary>();
  for (const p of params.platforms) {
    byId.set(p.id, p);
  }
  return {
    colab: evaluatePlatformReadiness({ platform: "colab", status: byId.get("colab") }),
    flow: evaluatePlatformReadiness({ platform: "flow", status: byId.get("flow") }),
    aistudio: evaluatePlatformReadiness({
      platform: "aistudio",
      status: byId.get("aistudio"),
      aistudio: params.aistudio,
    }),
  };
}
