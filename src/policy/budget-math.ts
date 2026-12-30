import crypto from "node:crypto";
import {
  BUDGET_BOTTLENECK_LABELS,
  FLOW_CREDIT_POOL_LABELS,
  HUB_ERROR_CODES,
  HubError,
  PLAN_ACTION_LABELS,
  type BudgetBottleneckSource,
  type PolicyDiffItem,
} from "../shared/index.js";
import {
  PLATFORM_LABELS,
  UNIT_SCALES,
  type StoredProjectPolicyState,
  type TierLimitsInput,
  type TierLimitsMinor,
} from "./types.js";

const MAX_LIMIT_VALUE = 1_000_000_000;

export function toLimitMinorUnits(
  rawValue: number,
  scale: number,
  fieldLabel: string,
): number {
  if (!Number.isFinite(rawValue) || rawValue < 0 || rawValue > MAX_LIMIT_VALUE) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: `「${fieldLabel}」必须为 0 至 ${MAX_LIMIT_VALUE} 之间的有限非负数。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请输入合法的非负数值上限。",
    });
  }
  const scaled = rawValue * scale;
  const rounded = Math.round(scaled);
  if (Math.abs(scaled - rounded) > 1e-6) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message:
        scale === 1
          ? `「${fieldLabel}」必须为非负整数。`
          : `「${fieldLabel}」最多支持精确到 ${1 / scale} 最小刻度。`,
      retryable: false,
      possibleCharge: false,
      nextAction:
        scale === 1
          ? "请输入非负整数。"
          : `请调整数值精度为 ${1 / scale} 的整数倍。`,
    });
  }
  return rounded;
}

export function toEstimateMinorCeil(rawValue: number, scale: number): number {
  if (!Number.isFinite(rawValue) || rawValue < 0) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "估算成本必须为有限非负数。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请核查步骤的数量、时长或费率上界参数。",
    });
  }
  // Subtract tiny epsilon to avoid IEEE-754 artifacts like 1.15 * 100 = 114.99999999999999 -> 115 or 2.0 * 100 = 200.00000000000003 -> 201
  const exact = rawValue * scale;
  const nearest = Math.round(exact);
  if (Math.abs(exact - nearest) < 1e-9) {
    return nearest;
  }
  return Math.ceil(exact);
}

export function formatMinorUnits(
  minorUnits: number | null,
  scale: number,
  unitLabel: string,
): string {
  if (minorUnits === null) {
    return "未设定";
  }
  if (scale === 1) {
    return `${minorUnits} ${unitLabel}`.trim();
  }
  const decimals = Math.round(Math.log10(scale));
  const major = minorUnits / scale;
  const formatted = major.toFixed(decimals).replace(/\.?0+$/, "");
  return `${formatted} ${unitLabel}`.trim();
}

export function mergeTierLimits(
  current: TierLimitsMinor,
  patch: TierLimitsInput | undefined,
  scale: number,
  prefixLabel: string,
): TierLimitsMinor {
  if (!patch) {
    return { ...current };
  }
  const next: TierLimitsMinor = { ...current };
  if (patch.accountCycleLimit !== undefined) {
    next.accountCycleLimitMinor =
      patch.accountCycleLimit === null
        ? null
        : toLimitMinorUnits(patch.accountCycleLimit, scale, `${prefixLabel}·账号周期上限`);
  }
  if (patch.projectLimit !== undefined) {
    next.projectLimitMinor =
      patch.projectLimit === null
        ? null
        : toLimitMinorUnits(patch.projectLimit, scale, `${prefixLabel}·项目上限`);
  }
  if (patch.taskLimit !== undefined) {
    next.taskLimitMinor =
      patch.taskLimit === null
        ? null
        : toLimitMinorUnits(patch.taskLimit, scale, `${prefixLabel}·单任务上限`);
  }
  if (patch.safetyMargin !== undefined) {
    next.safetyMarginMinor = toLimitMinorUnits(
      patch.safetyMargin,
      scale,
      `${prefixLabel}·安全余量`,
    );
  }
  return next;
}

export function isTierConfigured(tier: TierLimitsMinor): boolean {
  return (
    tier.accountCycleLimitMinor !== null ||
    tier.projectLimitMinor !== null ||
    tier.taskLimitMinor !== null
  );
}

export interface UnitAvailabilityInput {
  tier: TierLimitsMinor;
  accountUsedMinor: number;
  accountReservedMinor: number;
  projectUsedMinor: number;
  projectReservedMinor: number;
  platformVerifiedAvailableMinor: number | null;
  /**
   * Optional usage on the same `(accountAlias, platform, unitKey)` that settled strictly
   * AFTER `platformVerifiedAvailableMinor` was sampled (so it is neither in
   * `accountReservedMinor` nor reflected in the sampled balance reading).
   */
  platformUnreflectedSettledMinor?: number;
}

export interface UnitAvailabilityResult {
  configured: boolean;
  accountCycleRemainingMinor: number | null;
  projectRemainingMinor: number | null;
  taskLimitMinor: number | null;
  platformVerifiedAvailableMinor: number | null;
  minApplicableRemainingMinor: number;
  effectiveAllocatableMinor: number;
  // V06 (#26): bottleneck attribution for clear user explanation
  effectiveBottleneck: BudgetBottleneckSource;
  effectiveBottleneckLabel: string;
}

// V06 (#26): Format actionable shortfall text (e.g., "还差 3 积分")
export function formatShortfallHintDisplay(
  shortfallMinor: number,
  scale: number,
  unitLabel: string,
): string {
  if (shortfallMinor <= 0) {
    return "0";
  }
  return `还差 ${formatMinorUnits(shortfallMinor, scale, unitLabel)}`;
}

export function computeUnitBudgetAvailability(
  input: UnitAvailabilityInput,
): UnitAvailabilityResult {
  const configured = isTierConfigured(input.tier);

  const accountCycleRemainingMinor =
    input.tier.accountCycleLimitMinor !== null
      ? Math.max(
          0,
          input.tier.accountCycleLimitMinor - input.accountUsedMinor - input.accountReservedMinor,
        )
      : null;

  const projectRemainingMinor =
    input.tier.projectLimitMinor !== null
      ? Math.max(
          0,
          input.tier.projectLimitMinor - input.projectUsedMinor - input.projectReservedMinor,
        )
      : null;

  const taskLimitMinor =
    input.tier.taskLimitMinor !== null ? Math.max(0, input.tier.taskLimitMinor) : null;

  const unreflectedPlatformCommittedMinor =
    Math.max(0, input.accountReservedMinor) +
    Math.max(0, input.platformUnreflectedSettledMinor ?? 0);

  const platformVerifiedAvailableMinor =
    input.platformVerifiedAvailableMinor !== null
      ? Math.max(0, input.platformVerifiedAvailableMinor - unreflectedPlatformCommittedMinor)
      : null;

  if (!configured) {
    return {
      configured: false,
      accountCycleRemainingMinor,
      projectRemainingMinor,
      taskLimitMinor,
      platformVerifiedAvailableMinor,
      minApplicableRemainingMinor: 0,
      effectiveAllocatableMinor: 0,
      effectiveBottleneck: "unconfigured",
      effectiveBottleneckLabel: BUDGET_BOTTLENECK_LABELS.unconfigured,
    };
  }

  const taggedCandidates: Array<{ source: BudgetBottleneckSource; value: number }> = [];
  if (accountCycleRemainingMinor !== null) {
    taggedCandidates.push({ source: "account_cycle", value: accountCycleRemainingMinor });
  }
  if (projectRemainingMinor !== null) {
    taggedCandidates.push({ source: "workspace_project", value: projectRemainingMinor });
  }
  if (taskLimitMinor !== null) {
    taggedCandidates.push({ source: "single_task", value: taskLimitMinor });
  }
  if (platformVerifiedAvailableMinor !== null) {
    taggedCandidates.push({ source: "platform_verified", value: platformVerifiedAvailableMinor });
  }

  let minApplicableRemainingMinor = 0;
  let effectiveBottleneck: BudgetBottleneckSource = "unconfigured";
  if (taggedCandidates.length > 0) {
    let best = taggedCandidates[0]!;
    for (let i = 1; i < taggedCandidates.length; i += 1) {
      const cur = taggedCandidates[i]!;
      if (cur.value < best.value) {
        best = cur;
      }
    }
    minApplicableRemainingMinor = best.value;
    effectiveBottleneck = best.source;
  }

  const effectiveAllocatableMinor = Math.max(
    0,
    minApplicableRemainingMinor - input.tier.safetyMarginMinor,
  );

  // If raw remaining > 0 but safetyMargin eats it all to 0, safety_margin is the active bottleneck
  if (
    input.tier.safetyMarginMinor > 0 &&
    minApplicableRemainingMinor > 0 &&
    effectiveAllocatableMinor === 0
  ) {
    effectiveBottleneck = "safety_margin";
  }

  return {
    configured: true,
    accountCycleRemainingMinor,
    projectRemainingMinor,
    taskLimitMinor,
    platformVerifiedAvailableMinor,
    minApplicableRemainingMinor,
    effectiveAllocatableMinor,
    effectiveBottleneck,
    effectiveBottleneckLabel: BUDGET_BOTTLENECK_LABELS[effectiveBottleneck],
  };
}

function classifyLimitChange(
  before: number | null,
  after: number | null,
): "widening" | "tightening" | null {
  if (before === after) {
    return null;
  }
  // Setting an unset limit for the first time grants budget (widening); clearing an existing limit removes budget (tightening)
  if (before === null && after !== null) {
    return after === 0 ? "tightening" : "widening";
  }
  if (before !== null && after === null) {
    return "tightening";
  }
  return (after as number) > (before as number) ? "widening" : "tightening";
}

function diffTierLimits(
  diffs: PolicyDiffItem[],
  fieldPrefix: string,
  labelPrefix: string,
  before: TierLimitsMinor,
  after: TierLimitsMinor,
  scale: number,
  unitLabel: string,
): void {
  const limitFields: Array<{
    key: "accountCycleLimitMinor" | "projectLimitMinor" | "taskLimitMinor";
    suffix: string;
    label: string;
  }> = [
    { key: "accountCycleLimitMinor", suffix: "accountCycleLimit", label: "账号周期上限" },
    { key: "projectLimitMinor", suffix: "projectLimit", label: "项目上限" },
    { key: "taskLimitMinor", suffix: "taskLimit", label: "单任务上限" },
  ];

  for (const item of limitFields) {
    const risk = classifyLimitChange(before[item.key], after[item.key]);
    if (risk) {
      diffs.push({
        field: `${fieldPrefix}.${item.suffix}`,
        label: `${labelPrefix} · ${item.label}`,
        before: formatMinorUnits(before[item.key], scale, unitLabel),
        after: formatMinorUnits(after[item.key], scale, unitLabel),
        riskLevel: risk,
      });
    }
  }

  if (before.safetyMarginMinor !== after.safetyMarginMinor) {
    // Raising safety margin strictly tightens allocatable budget; lowering it widens budget!
    const risk: "widening" | "tightening" =
      after.safetyMarginMinor < before.safetyMarginMinor ? "widening" : "tightening";
    diffs.push({
      field: `${fieldPrefix}.safetyMargin`,
      label: `${labelPrefix} · 安全余量`,
      before: formatMinorUnits(before.safetyMarginMinor, scale, unitLabel),
      after: formatMinorUnits(after.safetyMarginMinor, scale, unitLabel),
      riskLevel: risk,
    });
  }
}

export interface PolicyDiffResult {
  classification: "no_change" | "tightening" | "widening";
  diffs: PolicyDiffItem[];
  diffHash: string;
}

export function computePolicyDiff(
  before: StoredProjectPolicyState,
  after: StoredProjectPolicyState,
  isRelativeSubpathFn: (child: string, parent: string) => boolean,
): PolicyDiffResult {
  const diffs: PolicyDiffItem[] = [];

  if (before.accountAlias !== after.accountAlias) {
    const risk: "widening" | "tightening" = after.accountAlias === null ? "tightening" : "widening";
    diffs.push({
      field: "accountAlias",
      label: "绑定账号别名",
      before: before.accountAlias ?? "未绑定",
      after: after.accountAlias ?? "未绑定",
      riskLevel: risk,
    });
  }

  if (before.timeZone !== after.timeZone) {
    diffs.push({
      field: "timeZone",
      label: "预算日时区",
      before: before.timeZone,
      after: after.timeZone,
      riskLevel: "widening",
    });
  }

  if (before.cycleType !== after.cycleType) {
    diffs.push({
      field: "cycleType",
      label: "账号预算周期",
      before: before.cycleType === "daily" ? "按日" : "按月",
      after: after.cycleType === "daily" ? "按日" : "按月",
      riskLevel: "widening",
    });
  }

  if (before.outputDirScope !== after.outputDirScope) {
    const strictlyNarrowed = isRelativeSubpathFn(after.outputDirScope, before.outputDirScope);
    diffs.push({
      field: "outputDirScope",
      label: "产物输出目录范围",
      before: before.outputDirScope,
      after: after.outputDirScope,
      riskLevel: strictlyNarrowed ? "tightening" : "widening",
    });
  }

  // Platforms diff
  const beforePlatSet = new Set(before.allowedPlatforms);
  const afterPlatSet = new Set(after.allowedPlatforms);
  const addedPlatforms = after.allowedPlatforms.filter((p) => !beforePlatSet.has(p));
  const removedPlatforms = before.allowedPlatforms.filter((p) => !afterPlatSet.has(p));
  if (addedPlatforms.length > 0) {
    diffs.push({
      field: "allowedPlatforms.add",
      label: "新增启用平台",
      before: before.allowedPlatforms.map((p) => PLATFORM_LABELS[p]).join("、") || "无",
      after: addedPlatforms.map((p) => PLATFORM_LABELS[p]).join("、"),
      riskLevel: "widening",
    });
  }
  if (removedPlatforms.length > 0) {
    diffs.push({
      field: "allowedPlatforms.remove",
      label: "停用平台",
      before: removedPlatforms.map((p) => PLATFORM_LABELS[p]).join("、"),
      after: after.allowedPlatforms.map((p) => PLATFORM_LABELS[p]).join("、") || "无",
      riskLevel: "tightening",
    });
  }

  // Actions diff
  const beforeActSet = new Set(before.allowedActions);
  const afterActSet = new Set(after.allowedActions);
  const addedActions = after.allowedActions.filter((a) => !beforeActSet.has(a));
  const removedActions = before.allowedActions.filter((a) => !afterActSet.has(a));
  if (addedActions.length > 0) {
    diffs.push({
      field: "allowedActions.add",
      label: "新增允许动作",
      before: before.allowedActions.map((a) => PLAN_ACTION_LABELS[a]).join("、") || "无",
      after: addedActions.map((a) => PLAN_ACTION_LABELS[a]).join("、"),
      riskLevel: "widening",
    });
  }
  if (removedActions.length > 0) {
    diffs.push({
      field: "allowedActions.remove",
      label: "移除允许动作",
      before: removedActions.map((a) => PLAN_ACTION_LABELS[a]).join("、"),
      after: after.allowedActions.map((a) => PLAN_ACTION_LABELS[a]).join("、") || "无",
      riskLevel: "tightening",
    });
  }

  // Allowed input dirs diff
  const beforeDirMap = new Map(before.allowedInputDirs.map((d) => [d.dirId, d]));
  const afterDirMap = new Map(after.allowedInputDirs.map((d) => [d.dirId, d]));
  for (const [dirId, dir] of afterDirMap) {
    if (!beforeDirMap.has(dirId)) {
      diffs.push({
        field: `allowedInputDirs.add.${dirId}`,
        label: "新增允许外发目录",
        before: "未授权",
        after: `${dir.label}（指纹 ${dir.pathFingerprint.slice(0, 8)}）`,
        riskLevel: "widening",
      });
    }
  }
  for (const [dirId, dir] of beforeDirMap) {
    if (!afterDirMap.has(dirId)) {
      diffs.push({
        field: `allowedInputDirs.remove.${dirId}`,
        label: "撤销允许外发目录",
        before: `${dir.label}（指纹 ${dir.pathFingerprint.slice(0, 8)}）`,
        after: "已移除",
        riskLevel: "tightening",
      });
    }
  }

  // Approved scripts diff
  const beforeScriptMap = new Map(before.approvedScripts.map((s) => [s.scriptId, s]));
  const afterScriptMap = new Map(after.approvedScripts.map((s) => [s.scriptId, s]));
  for (const [scriptId, script] of afterScriptMap) {
    const prev = beforeScriptMap.get(scriptId);
    if (!prev) {
      diffs.push({
        field: `approvedScripts.add.${scriptId}`,
        label: "新增已核准脚本模板",
        before: "未授权",
        after: `${script.label}（SHA-256 ${script.sha256.slice(0, 12)}）`,
        riskLevel: "widening",
      });
    } else if (prev.sha256 !== script.sha256) {
      diffs.push({
        field: `approvedScripts.update.${scriptId}`,
        label: "更新脚本模板摘要（重新核准）",
        before: `${prev.label}（${prev.sha256.slice(0, 12)}）`,
        after: `${script.label}（${script.sha256.slice(0, 12)}）`,
        riskLevel: "widening",
      });
    }
  }
  for (const [scriptId, script] of beforeScriptMap) {
    if (!afterScriptMap.has(scriptId)) {
      diffs.push({
        field: `approvedScripts.remove.${scriptId}`,
        label: "撤销脚本模板授权",
        before: `${script.label}（${script.sha256.slice(0, 12)}）`,
        after: "已移除",
        riskLevel: "tightening",
      });
    }
  }

  // Colab budgets
  diffTierLimits(
    diffs,
    "colab.cu",
    "Colab 算力单元（CU）",
    before.colab.cu,
    after.colab.cu,
    UNIT_SCALES.colabCu,
    "CU",
  );
  diffTierLimits(
    diffs,
    "colab.durationMinutes",
    "Colab 最长运行分钟",
    before.colab.durationMinutes,
    after.colab.durationMinutes,
    UNIT_SCALES.colabDurationMinutes,
    "分钟",
  );
  const concRisk = classifyLimitChange(
    before.colab.maxConcurrentRuntimes,
    after.colab.maxConcurrentRuntimes,
  );
  if (concRisk) {
    diffs.push({
      field: "colab.maxConcurrentRuntimes",
      label: "Colab 并发实例上限",
      before:
        before.colab.maxConcurrentRuntimes === null
          ? "未设定"
          : `${before.colab.maxConcurrentRuntimes} 个`,
      after:
        after.colab.maxConcurrentRuntimes === null
          ? "未设定"
          : `${after.colab.maxConcurrentRuntimes} 个`,
      riskLevel: concRisk,
    });
  }
  if (before.colab.allowMixedBalancePool !== after.colab.allowMixedBalancePool) {
    diffs.push({
      field: "colab.allowMixedBalancePool",
      label: "Colab 允许支用混合总余额池",
      before: before.colab.allowMixedBalancePool ? "允许" : "禁止",
      after: after.colab.allowMixedBalancePool ? "允许" : "禁止",
      riskLevel: after.colab.allowMixedBalancePool ? "widening" : "tightening",
    });
  }

  const beforeHw = before.colab.allowedHardware ?? [];
  const afterHw = after.colab.allowedHardware ?? [];
  const beforeHwSet = new Set(beforeHw);
  const afterHwSet = new Set(afterHw);
  const addedHw = afterHw.filter((h) => !beforeHwSet.has(h));
  const removedHw = beforeHw.filter((h) => !afterHwSet.has(h));
  if (addedHw.length > 0) {
    diffs.push({
      field: "colab.allowedHardware.add",
      label: "Colab 新增允许硬件类型",
      before: beforeHw.length > 0 ? beforeHw.join("、") : "未授权",
      after: addedHw.join("、"),
      riskLevel: "widening",
    });
  }
  if (removedHw.length > 0) {
    diffs.push({
      field: "colab.allowedHardware.remove",
      label: "Colab 移除允许硬件类型",
      before: removedHw.join("、"),
      after: afterHw.length > 0 ? afterHw.join("、") : "未授权",
      riskLevel: "tightening",
    });
  }

  const beforeWinVerified = Boolean(before.colab.windowsExecutionVerified);
  const afterWinVerified = Boolean(after.colab.windowsExecutionVerified);
  if (beforeWinVerified !== afterWinVerified) {
    diffs.push({
      field: "colab.windowsExecutionVerified",
      label: "Colab Windows 执行渠道核验授权",
      before: beforeWinVerified ? "已核验启用" : "未核验（保留只读）",
      after: afterWinVerified ? "已核验启用（受监督短任务）" : "未核验（保留只读）",
      riskLevel: afterWinVerified ? "widening" : "tightening",
    });
  }

  const beforeReclaimMargin = before.colab.minReclaimMarginMinutes ?? 2;
  const afterReclaimMargin = after.colab.minReclaimMarginMinutes ?? 2;
  if (beforeReclaimMargin !== afterReclaimMargin) {
    diffs.push({
      field: "colab.minReclaimMarginMinutes",
      label: "Colab 最低回收余量（分钟）",
      before: `${beforeReclaimMargin} 分钟`,
      after: `${afterReclaimMargin} 分钟`,
      riskLevel: afterReclaimMargin < beforeReclaimMargin ? "widening" : "tightening",
    });
  }

  // Flow budgets
  diffTierLimits(
    diffs,
    "flow.flowCredits",
    "Flow 积分",
    before.flow.flowCredits,
    after.flow.flowCredits,
    UNIT_SCALES.flowCredits,
    "积分",
  );
  diffTierLimits(
    diffs,
    "flow.imageCount",
    "Flow 图片张数",
    before.flow.imageCount,
    after.flow.imageCount,
    UNIT_SCALES.flowImageCount,
    "张",
  );
  diffTierLimits(
    diffs,
    "flow.videoCount",
    "Flow 视频条数",
    before.flow.videoCount,
    after.flow.videoCount,
    UNIT_SCALES.flowVideoCount,
    "条",
  );

  const beforePoolSet = new Set(before.flow.allowedCreditPools);
  const afterPoolSet = new Set(after.flow.allowedCreditPools);
  const addedPools = after.flow.allowedCreditPools.filter((p) => !beforePoolSet.has(p));
  const removedPools = before.flow.allowedCreditPools.filter((p) => !afterPoolSet.has(p));
  if (addedPools.length > 0) {
    diffs.push({
      field: "flow.allowedCreditPools.add",
      label: "Flow 新增允许积分池",
      before: before.flow.allowedCreditPools.map((p) => FLOW_CREDIT_POOL_LABELS[p]).join("、") || "无",
      after: addedPools.map((p) => FLOW_CREDIT_POOL_LABELS[p]).join("、"),
      riskLevel: "widening",
    });
  }
  if (removedPools.length > 0) {
    diffs.push({
      field: "flow.allowedCreditPools.remove",
      label: "Flow 移除允许积分池",
      before: removedPools.map((p) => FLOW_CREDIT_POOL_LABELS[p]).join("、"),
      after: after.flow.allowedCreditPools.map((p) => FLOW_CREDIT_POOL_LABELS[p]).join("、") || "无",
      riskLevel: "tightening",
    });
  }

  // AI Studio per-model limits
  const allModelIds = Array.from(
    new Set([...Object.keys(before.aistudio.modelLimits), ...Object.keys(after.aistudio.modelLimits)]),
  ).sort();

  for (const modelId of allModelIds) {
    const prevTier = before.aistudio.modelLimits[modelId] ?? {
      accountCycleLimitMinor: null,
      projectLimitMinor: null,
      taskLimitMinor: null,
      safetyMarginMinor: 0,
    };
    const nextTier = after.aistudio.modelLimits[modelId] ?? {
      accountCycleLimitMinor: null,
      projectLimitMinor: null,
      taskLimitMinor: null,
      safetyMarginMinor: 0,
    };
    diffTierLimits(
      diffs,
      `aistudio.modelLimits.${modelId}`,
      `AI Studio 模型「${modelId}」次数`,
      prevTier,
      nextTier,
      UNIT_SCALES.aistudioSubmissions,
      "次",
    );
  }

  const classification: "no_change" | "tightening" | "widening" =
    diffs.length === 0
      ? "no_change"
      : diffs.some((d) => d.riskLevel === "widening")
        ? "widening"
        : "tightening";

  const diffHash = crypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        projectId: before.projectId,
        basePolicyVersion: before.policyVersion,
        diffs,
      }),
    )
    .digest("hex");

  return { classification, diffs, diffHash };
}
