import type { PlanStepInput, StoredProjectPolicyState } from "../policy/types.js";
import { isColabLongJobStep } from "../policy/types.js";
import {
  EXECUTION_CHANNEL_KIND_LABELS,
  HUB_ERROR_CODES,
  PLAN_EXECUTION_OVERALL_MODE_LABELS,
  type AiStudioBillingStatus,
  type ExecutionChannelKind,
  type HubErrorCode,
  type JobExecutionMode,
  type PlanExecutionOverallMode,
  type PlanExecutionTruthSummary,
  type StepExecutionChannelInfo,
} from "../shared/index.js";
import type { StepSimulationOverride } from "./types.js";

export interface StepChannelInspectContext {
  projectId: string;
  step: PlanStepInput;
  policy?: StoredProjectPolicyState | null;
  simulationOverride?: StepSimulationOverride;
  billingStatus?: AiStudioBillingStatus;
  checkedAt?: string;
}

export interface StepChannelInspector {
  inspectStepChannel(ctx: StepChannelInspectContext): StepExecutionChannelInfo;
}

export interface ChannelReverificationResult {
  ok: true;
}

export interface ChannelReverificationFailure {
  ok: false;
  code: HubErrorCode;
  reason: string;
  nextAction: string;
}

export type ChannelComparisonOutcome =
  | ChannelReverificationResult
  | ChannelReverificationFailure;

const DRIVER_LABELS: Record<string, string> = {
  simulated_driver: "本地模拟驱动",
  readonly_adapter: "只读适配器",
  local_draft_only: "本地草稿保存",
  aistudio_handoff: "AI Studio 网页人工接手",
  aistudio_playground_auto: "AI Studio 自动 Playground 桥接",
  colab_cli: "Colab 官方 CLI",
  flow_gflow_cli: "Flow gflow-cli",
};

export function formatExecutionDriverLabel(driverId: string): string {
  return DRIVER_LABELS[driverId] ?? driverId;
}

export function formatChannelTruthBadge(info: StepExecutionChannelInfo): string {
  const chargeTag = info.possibleCharge ? "可能扣用" : "零真实扣用";
  if (info.blockingCode) {
    return `${info.channelLabel} · 已阻塞(${info.blockingCode})`;
  }
  return `${info.channelLabel} · ${chargeTag}`;
}

export function buildDefaultStepExecutionChannel(
  ctx: StepChannelInspectContext,
): StepExecutionChannelInfo {
  const { step, policy, billingStatus } = ctx;
  const checkedAt = ctx.checkedAt ?? new Date().toISOString();
  const hasAccount = Boolean(policy?.accountAlias);

  // 1. Explicit simulated isolation: ALWAYS simulated, zero real charge.
  if (step.executionChannel === "simulated") {
    return {
      stepId: step.stepId,
      platform: step.platform,
      action: step.action,
      channelKind: "simulated",
      channelLabel: EXECUTION_CHANNEL_KIND_LABELS.simulated,
      driverId: "simulated_driver",
      possibleCharge: false,
      chargeSummary: "模拟演示，零真实外部调用、零真实扣费（即使已配置真实驱动也严格隔离）。",
      channelVerified: true,
      identityVerified: true,
      billingVerified: true,
      checkedAt,
    };
  }

  // 2. Explicit readonly or colab:inspect
  if (step.executionChannel === "readonly" || step.action === "colab:inspect") {
    return {
      stepId: step.stepId,
      platform: step.platform,
      action: step.action,
      channelKind: "readonly",
      channelLabel: EXECUTION_CHANNEL_KIND_LABELS.readonly,
      driverId: "readonly_adapter",
      possibleCharge: false,
      chargeSummary: "仅执行只读检查，零上传、零提交、零真实扣费。",
      channelVerified: true,
      identityVerified: hasAccount || !policy,
      billingVerified: true,
      checkedAt,
    };
  }

  // 3. Explicit draft-only mode
  if (step.executionChannel === "draft_only") {
    return {
      stepId: step.stepId,
      platform: step.platform,
      action: step.action,
      channelKind: "draft_only",
      channelLabel: EXECUTION_CHANNEL_KIND_LABELS.draft_only,
      driverId: "local_draft_only",
      possibleCharge: false,
      chargeSummary: "仅保存本地草稿与附件清单，零外发上传、零提交、零真实扣费。",
      channelVerified: true,
      identityVerified: true,
      billingVerified: true,
      checkedAt,
    };
  }

  // 4. Colab execution step
  // V10 (#30): Standalone script-less runtime provisioning channel truth
  if (step.platform === "colab" && step.action === "colab:provision_runtime") {
    const winVerified = Boolean(policy?.colab.windowsExecutionVerified);
    if (!winVerified) {
      return {
        stepId: step.stepId,
        platform: step.platform,
        action: step.action,
        channelKind: "real_exec",
        channelLabel: EXECUTION_CHANNEL_KIND_LABELS.real_exec,
        driverId: "colab_cli",
        possibleCharge: true,
        chargeSummary: "独立启动 Colab 运行时可能消耗账号 CU；当前 Windows 执行渠道未核验，已阻塞。",
        channelVerified: false,
        identityVerified: hasAccount,
        billingVerified: false,
        blockingCode: HUB_ERROR_CODES.READ_ONLY_BLOCKED,
        blockingReason:
          "Windows 执行渠道尚未核验（windowsExecutionVerified=false），拒绝独立开机或静默降级为模拟。",
        checkedAt,
      };
    }
    if (step.hardware === "v100") {
      return {
        stepId: step.stepId,
        platform: step.platform,
        action: step.action,
        channelKind: "real_exec",
        channelLabel: EXECUTION_CHANNEL_KIND_LABELS.real_exec,
        driverId: "colab_cli",
        possibleCharge: false,
        chargeSummary: "当前 google-colab-cli 不支持 V100 参数，拒绝静默回退至 A100。",
        channelVerified: false,
        identityVerified: hasAccount,
        billingVerified: false,
        blockingCode: HUB_ERROR_CODES.CHANNEL_UNAVAILABLE,
        blockingReason: "当前 CLI 不支持 V100 硬件参数。",
        checkedAt,
      };
    }
    return {
      stepId: step.stepId,
      platform: step.platform,
      action: step.action,
      channelKind: "real_exec",
      channelLabel: EXECUTION_CHANNEL_KIND_LABELS.real_exec,
      driverId: "colab_cli",
      possibleCharge: true,
      chargeSummary: "将通过本机 Colab CLI 真实创建独立运行时，按时长消耗账号 CU。",
      channelVerified: true,
      identityVerified: hasAccount,
      billingVerified: true,
      checkedAt,
    };
  }

  if (step.platform === "colab" && step.action === "colab:run_script") {
    const isLong = isColabLongJobStep(step);
    const wantsRealCli =
      step.executionChannel === "colab_cli" ||
      isLong ||
      Boolean(policy?.colab.windowsExecutionVerified);

    if (!wantsRealCli) {
      return {
        stepId: step.stepId,
        platform: step.platform,
        action: step.action,
        channelKind: "simulated",
        channelLabel: EXECUTION_CHANNEL_KIND_LABELS.simulated,
        driverId: "simulated_driver",
        possibleCharge: false,
        chargeSummary: "未启用真实 Colab CLI 通道，当前为模拟演示，零真实 CU 扣费。",
        channelVerified: true,
        identityVerified: true,
        billingVerified: true,
        checkedAt,
      };
    }

    const winVerified = Boolean(policy?.colab.windowsExecutionVerified);
    if (!winVerified) {
      return {
        stepId: step.stepId,
        platform: step.platform,
        action: step.action,
        channelKind: "real_exec",
        channelLabel: EXECUTION_CHANNEL_KIND_LABELS.real_exec,
        driverId: "colab_cli",
        possibleCharge: true,
        chargeSummary: "真实 Colab 执行可能消耗账号 CU；当前 Windows 执行渠道未核验，已阻塞派发。",
        channelVerified: false,
        identityVerified: hasAccount,
        billingVerified: false,
        blockingCode: HUB_ERROR_CODES.READ_ONLY_BLOCKED,
        blockingReason:
          "当前项目尚未完成 Colab Windows 执行渠道核验（windowsExecutionVerified=false），拒绝创建云端实例或静默降级为模拟。",
        checkedAt,
      };
    }

    return {
      stepId: step.stepId,
      platform: step.platform,
      action: step.action,
      channelKind: "real_exec",
      channelLabel: EXECUTION_CHANNEL_KIND_LABELS.real_exec,
      driverId: "colab_cli",
      possibleCharge: true,
      chargeSummary: "真实通过本机 Colab CLI 申请云端算力，可能消耗账号 CU（受预算与停机回收门禁约束）。",
      channelVerified: true,
      identityVerified: hasAccount,
      billingVerified: true,
      checkedAt,
    };
  }

  // 5. AI Studio step
  if (step.platform === "aistudio") {
    const effectiveBilling = billingStatus ?? step.billingStatus;
    if (step.executionChannel === "web_handoff" || step.handoffMode === "manual_handoff") {
      return {
        stepId: step.stepId,
        platform: step.platform,
        action: step.action,
        channelKind: "web_handoff",
        channelLabel: EXECUTION_CHANNEL_KIND_LABELS.web_handoff,
        driverId: "aistudio_handoff",
        possibleCharge: false,
        chargeSummary: "人工在普通网页端完成并导入结果；本机零自动上传/提交，按本机计数（不代表平台扣费）。",
        channelVerified: true,
        identityVerified: hasAccount,
        billingVerified: effectiveBilling === "free_playground_verified",
        checkedAt,
      };
    }

    if (step.executionChannel === "playground_auto") {
      if (effectiveBilling === "paid_key") {
        return {
          stepId: step.stepId,
          platform: step.platform,
          action: step.action,
          channelKind: "real_exec",
          channelLabel: EXECUTION_CHANNEL_KIND_LABELS.real_exec,
          driverId: "aistudio_playground_auto",
          possibleCharge: true,
          chargeSummary: "检测到付费 API Key 风险，已禁止自动外发或回退至付费 API。",
          channelVerified: false,
          identityVerified: hasAccount,
          billingVerified: false,
          blockingCode: HUB_ERROR_CODES.BILLING_RISK_BLOCKED,
          blockingReason: "检测到付费 API Key / 绑定结算项目风险，已拦截自动执行。",
          checkedAt,
        };
      }
      if (step.handoffMode === "auto_or_handoff") {
        return {
          stepId: step.stepId,
          platform: step.platform,
          action: step.action,
          channelKind: "web_handoff",
          channelLabel: EXECUTION_CHANNEL_KIND_LABELS.web_handoff,
          driverId: "aistudio_handoff",
          possibleCharge: false,
          chargeSummary: "未接入已核实的 Playground 自动桥接，安全转为网页人工接手（零自动外发/扣费）。",
          channelVerified: true,
          identityVerified: hasAccount,
          billingVerified: effectiveBilling === "free_playground_verified",
          checkedAt,
        };
      }
      return {
        stepId: step.stepId,
        platform: step.platform,
        action: step.action,
        channelKind: "real_exec",
        channelLabel: EXECUTION_CHANNEL_KIND_LABELS.real_exec,
        driverId: "aistudio_playground_auto",
        possibleCharge: false,
        chargeSummary: "未接入已核实的 Playground 自动桥接，已阻止派发（禁止静默回退至模拟）。",
        channelVerified: false,
        identityVerified: hasAccount,
        billingVerified: effectiveBilling === "free_playground_verified",
        blockingCode: HUB_ERROR_CODES.CHANNEL_UNAVAILABLE,
        blockingReason: "AI Studio 自动 Playground 桥接当前不可用，拒绝静默回退至模拟或其他平台。",
        checkedAt,
      };
    }

    if (step.handoffMode === "auto_or_handoff") {
      return {
        stepId: step.stepId,
        platform: step.platform,
        action: step.action,
        channelKind: "web_handoff",
        channelLabel: EXECUTION_CHANNEL_KIND_LABELS.web_handoff,
        driverId: "aistudio_handoff",
        possibleCharge: false,
        chargeSummary: "自动桥接未启用，安全转为网页人工接手（零自动外发、零真实扣费）。",
        channelVerified: true,
        identityVerified: hasAccount,
        billingVerified: effectiveBilling === "free_playground_verified",
        checkedAt,
      };
    }

    if (step.draftId || step.promptText) {
      return {
        stepId: step.stepId,
        platform: step.platform,
        action: step.action,
        channelKind: "draft_only",
        channelLabel: EXECUTION_CHANNEL_KIND_LABELS.draft_only,
        driverId: "local_draft_only",
        possibleCharge: false,
        chargeSummary: "仅保留本地草稿与预检清单，零外发上传、零提交、零真实扣费。",
        channelVerified: true,
        identityVerified: hasAccount,
        billingVerified: effectiveBilling === "free_playground_verified",
        checkedAt,
      };
    }

    return {
      stepId: step.stepId,
      platform: step.platform,
      action: step.action,
      channelKind: "simulated",
      channelLabel: EXECUTION_CHANNEL_KIND_LABELS.simulated,
      driverId: "simulated_driver",
      possibleCharge: false,
      chargeSummary: "模拟演示，零真实网页提交、零真实扣费。",
      channelVerified: true,
      identityVerified: true,
      billingVerified: effectiveBilling !== "paid_key" && effectiveBilling !== "unknown",
      checkedAt,
    };
  }

  // 6. Flow default (no real gflow-cli driver wired)
  return {
    stepId: step.stepId,
    platform: step.platform,
    action: step.action,
    channelKind: "simulated",
    channelLabel: EXECUTION_CHANNEL_KIND_LABELS.simulated,
    driverId: "simulated_driver",
    possibleCharge: false,
    chargeSummary: "未配置真实 Flow gflow-cli 驱动，当前为模拟演示，零真实积分扣费。",
    channelVerified: true,
    identityVerified: true,
    billingVerified: true,
    checkedAt,
  };
}

export function summarizePlanExecutionTruth(
  stepChannelsList: readonly StepExecutionChannelInfo[],
): PlanExecutionTruthSummary {
  const stepChannels: Record<string, StepExecutionChannelInfo> = {};
  const warnings: string[] = [];
  const kindSet = new Set<ExecutionChannelKind>();

  let realExecStepCount = 0;
  let handoffStepCount = 0;
  let simulatedStepCount = 0;
  let readonlyStepCount = 0;
  let draftOnlyStepCount = 0;
  let blockedStepCount = 0;
  let mayIncurRealCharge = false;

  for (const info of stepChannelsList) {
    stepChannels[info.stepId] = info;
    kindSet.add(info.channelKind);
    if (info.possibleCharge) {
      mayIncurRealCharge = true;
    }
    switch (info.channelKind) {
      case "real_exec":
        realExecStepCount += 1;
        break;
      case "web_handoff":
        handoffStepCount += 1;
        break;
      case "simulated":
        simulatedStepCount += 1;
        break;
      case "readonly":
        readonlyStepCount += 1;
        break;
      case "draft_only":
        draftOnlyStepCount += 1;
        break;
    }
    if (info.blockingCode) {
      blockedStepCount += 1;
      warnings.push(
        `步骤「${info.stepId}」渠道阻塞 [${info.blockingCode}]：${info.blockingReason ?? "当前渠道不可安全提交。"}`,
      );
    }
  }

  let overallMode: PlanExecutionOverallMode;
  if (blockedStepCount > 0) {
    overallMode = "blocked";
  } else if (stepChannelsList.length === 0) {
    overallMode = "simulated_only";
  } else if (kindSet.size > 1) {
    overallMode = "mixed";
  } else {
    const onlyKind = [...kindSet][0]!;
    overallMode =
      onlyKind === "simulated"
        ? "simulated_only"
        : onlyKind === "readonly"
          ? "readonly_only"
          : onlyKind === "draft_only"
            ? "draft_only"
            : onlyKind === "web_handoff"
              ? "web_handoff"
              : "real_exec";
  }

  if (overallMode === "mixed" && realExecStepCount > 0) {
    warnings.push(
      `本计划为混合渠道（含真实执行 ${realExecStepCount} 步、模拟 ${simulatedStepCount} 步、人工接手 ${handoffStepCount} 步），不可视为纯模拟任务，部分步骤可能产生真实扣用。`,
    );
  } else if (overallMode === "real_exec" && mayIncurRealCharge) {
    warnings.push("本计划将通过真实渠道执行，提交后可能消耗真实平台额度/积分/CU。");
  }

  return {
    overallMode,
    overallLabel: PLAN_EXECUTION_OVERALL_MODE_LABELS[overallMode],
    mayIncurRealCharge,
    realExecStepCount,
    handoffStepCount,
    simulatedStepCount,
    readonlyStepCount,
    draftOnlyStepCount,
    blockedStepCount,
    stepChannels,
    warnings,
  };
}

export function deriveJobExecutionMode(
  summary: PlanExecutionTruthSummary,
): JobExecutionMode {
  const nonRealCount =
    summary.simulatedStepCount +
    summary.handoffStepCount +
    summary.readonlyStepCount +
    summary.draftOnlyStepCount;
  if (summary.realExecStepCount > 0 && nonRealCount > 0) {
    return "mixed";
  }
  if (
    summary.handoffStepCount > 0 &&
    (summary.simulatedStepCount > 0 || summary.readonlyStepCount > 0 || summary.draftOnlyStepCount > 0)
  ) {
    return "mixed";
  }
  if (summary.realExecStepCount > 0) {
    return "real";
  }
  if (summary.handoffStepCount > 0) {
    return "handoff";
  }
  return "simulated";
}

export function comparePlannedAndLiveChannel(
  planned: StepExecutionChannelInfo,
  live: StepExecutionChannelInfo,
): ChannelComparisonOutcome {
  if (planned.platform !== live.platform || planned.action !== live.action) {
    return {
      ok: false,
      code: HUB_ERROR_CODES.CHANNEL_CHANGED,
      reason: `步骤「${planned.stepId}」的目标平台或动作已变化（原 ${planned.platform}/${planned.action} -> 当前 ${live.platform}/${live.action}），已硬性拦截，禁止隐式切换平台。`,
      nextAction: "请重新执行 hub_plan 核对实际平台与动作后再提交。",
    };
  }

  if (
    live.blockingCode === HUB_ERROR_CODES.ACCOUNT_MISMATCH ||
    (planned.identityVerified && !live.identityVerified)
  ) {
    return {
      ok: false,
      code: HUB_ERROR_CODES.ACCOUNT_MISMATCH,
      reason:
        live.blockingReason ??
        `步骤「${planned.stepId}」提交前账号身份校验不符或未核实（原已核验），已硬性拦截，禁止外发或扣用。`,
      nextAction: "请核对当前绑定账号与网页/CLI 登录身份一致后重新预检。",
    };
  }

  if (live.blockingCode === HUB_ERROR_CODES.BILLING_RISK_BLOCKED) {
    return {
      ok: false,
      code: HUB_ERROR_CODES.BILLING_RISK_BLOCKED,
      reason:
        live.blockingReason ??
        `步骤「${planned.stepId}」提交前检测到付费 API Key / 结算风险，已硬性拦截（付费 API 回退 = 0）。`,
      nextAction: "请切回非付费会员入口或改用人工接手/本地草稿，禁止回退开发者付费 API。",
    };
  }

  if (
    live.blockingCode === HUB_ERROR_CODES.COST_UNKNOWN ||
    (planned.billingVerified && !live.billingVerified && planned.channelKind === "real_exec")
  ) {
    return {
      ok: false,
      code: HUB_ERROR_CODES.COST_UNKNOWN,
      reason:
        live.blockingReason ??
        `步骤「${planned.stepId}」提交前计费状态变为未知或未核实，已硬性拦截，禁止按未知费用自动提交。`,
      nextAction: "请重新核实该步骤计费/报价状态后再执行 hub_plan 预检。",
    };
  }

  if (planned.channelKind === "simulated" && live.channelKind !== "simulated") {
    return {
      ok: false,
      code: HUB_ERROR_CODES.CHANNEL_CHANGED,
      reason: `步骤「${planned.stepId}」原预估为模拟演示，但当前渠道变为「${live.channelLabel}」，已阻止模拟计划误提交至真实渠道。`,
      nextAction: "如需真实执行请重新发起明确目标渠道的 hub_plan 预检。",
    };
  }

  if (planned.channelKind === "real_exec") {
    if (
      live.blockingCode === HUB_ERROR_CODES.CHANNEL_UNAVAILABLE ||
      live.blockingCode === HUB_ERROR_CODES.ADAPTER_UNAVAILABLE
    ) {
      return {
        ok: false,
        code: HUB_ERROR_CODES.CHANNEL_UNAVAILABLE,
        reason:
          live.blockingReason ??
          `步骤「${planned.stepId}」原定真实执行渠道（${formatExecutionDriverLabel(planned.driverId)}）当前不可用，已硬性拦截（禁止静默回退至模拟、其他平台或付费 API）。`,
        nextAction: "请修复原真实渠道驱动状态，或由用户明确重新规划并执行 hub_plan。",
      };
    }

    if (live.blockingCode) {
      return {
        ok: false,
        code: live.blockingCode,
        reason:
          live.blockingReason ??
          `步骤「${planned.stepId}」真实执行渠道当前被阻塞 [${live.blockingCode}]，已停止提交。`,
        nextAction: "请解决渠道阻塞原因后重新执行 hub_plan 预检。",
      };
    }

    if (live.channelKind !== "real_exec") {
      return {
        ok: false,
        code: HUB_ERROR_CODES.CHANNEL_CHANGED,
        reason: `步骤「${planned.stepId}」原预估为真实执行（${formatExecutionDriverLabel(planned.driverId)}），提交前变为「${live.channelLabel}」（${formatExecutionDriverLabel(live.driverId)}），已硬性拦截，拒绝静默降级或更换渠道。`,
        nextAction: "请检查驱动配置与授权状态，或重新执行 hub_plan 确认新渠道后再提交。",
      };
    }

    if (planned.driverId !== live.driverId) {
      return {
        ok: false,
        code: HUB_ERROR_CODES.CHANNEL_CHANGED,
        reason: `步骤「${planned.stepId}」执行驱动已发生变化（原 ${formatExecutionDriverLabel(planned.driverId)} -> 当前 ${formatExecutionDriverLabel(live.driverId)}），已硬性拦截。`,
        nextAction: "请重新执行 hub_plan 确认最新执行驱动与报价后再提交。",
      };
    }

    if (!live.channelVerified) {
      return {
        ok: false,
        code: HUB_ERROR_CODES.CHANNEL_UNAVAILABLE,
        reason: `步骤「${planned.stepId}」真实执行渠道（${formatExecutionDriverLabel(live.driverId)}）当前未通过就绪核验，已硬性拦截。`,
        nextAction: "请检查本机依赖与渠道核验状态后重试，禁止静默降级为模拟。",
      };
    }
  }

  if (planned.channelKind === "web_handoff") {
    if (live.channelKind === "real_exec" || live.channelKind === "simulated") {
      return {
        ok: false,
        code: HUB_ERROR_CODES.CHANNEL_CHANGED,
        reason: `步骤「${planned.stepId}」原预估为网页人工接手，提交前变为「${live.channelLabel}」，已硬性拦截，禁止隐式升级为自动真实提交或假装为模拟结果。`,
        nextAction: "请重新执行 hub_plan 核对执行方式后再提交。",
      };
    }
    if (live.blockingCode) {
      return {
        ok: false,
        code: live.blockingCode,
        reason:
          live.blockingReason ??
          `步骤「${planned.stepId}」网页人工接手渠道当前受阻 [${live.blockingCode}]，已停止提交。`,
        nextAction: "请核对当前账号与网页状态后重试。",
      };
    }
  }

  if (
    (planned.channelKind === "readonly" || planned.channelKind === "draft_only") &&
    (live.channelKind === "real_exec" || live.channelKind === "web_handoff")
  ) {
    return {
      ok: false,
      code: HUB_ERROR_CODES.CHANNEL_CHANGED,
      reason: `步骤「${planned.stepId}」原预估为「${planned.channelLabel}」，提交前变为「${live.channelLabel}」，已硬性拦截，禁止非预期外发或扣用。`,
      nextAction: "请重新执行 hub_plan 确认渠道后再提交。",
    };
  }

  if (live.blockingCode) {
    return {
      ok: false,
      code: live.blockingCode,
      reason:
        live.blockingReason ??
        `步骤「${planned.stepId}」当前执行渠道受阻 [${live.blockingCode}]，已阻止提交。`,
      nextAction: "请处理阻塞项后重新预检。",
    };
  }

  return { ok: true };
}
