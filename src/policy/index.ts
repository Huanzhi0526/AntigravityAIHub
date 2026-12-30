import type { PolicyOverviewSummary } from "../shared/index.js";
import { computeBudgetCycleKey } from "./security.js";
import type { PolicyProvider } from "./types.js";

export class DefaultReadOnlyPolicyProvider implements PolicyProvider {
  getOverview(projectId: string | null): PolicyOverviewSummary {
    const cycleKey = computeBudgetCycleKey("Asia/Shanghai", "daily", new Date());
    return {
      policyVersion: 0,
      budgetConfigured: false,
      autonomousModeLabel: "仅只读待接入（零消费）",
      extraBillingDisabled: true,
      paidApiFallbackBlocked: true,
      unauthorizedAiCreditsBlocked: true,
      notice: projectId
        ? "当前项目尚未设定授权范围与预算上限。在未完成本人本地确认前，仅允许只读查询与零消费预检，对外提交次数恒为 0。"
        : "尚未确认当前项目。确认项目后将按项目独立展示授权范围与三平台分项预算。",
      slots: [
        {
          platform: "colab",
          platformLabel: "Google Colab",
          unitSummary: "CU、最长运行分钟与并发实例",
          configured: false,
          limitDisplay: "未设定",
          usedDisplay: "未知",
          reservedDisplay: "0",
          availableDisplay: "未启用派发",
        },
        {
          platform: "flow",
          platformLabel: "Google Flow",
          unitSummary: "对应积分池、图片张数与视频条数",
          configured: false,
          limitDisplay: "未设定",
          usedDisplay: "未知",
          reservedDisplay: "0",
          availableDisplay: "未启用派发",
        },
        {
          platform: "aistudio",
          platformLabel: "Google AI Studio",
          unitSummary: "按模型每日与单任务可提交次数",
          configured: false,
          limitDisplay: "未设定",
          usedDisplay: "未知",
          reservedDisplay: "0",
          availableDisplay: "未启用派发",
        },
      ],
      accountAlias: null,
      timeZone: "Asia/Shanghai",
      cycleType: "daily",
      cycleKey,
      outputDirScope: "AIHub/outputs",
      allowedPlatforms: [],
      allowedActions: [],
      colabMaxConcurrentRuntimes: null,
      colabAllowMixedBalancePool: false,
      flowAllowedCreditPools: [],
      revoked: false,
      budgets: [],
      allowedInputDirs: [],
      approvedScripts: [],
      pendingProposals: [],
      changeHistory: [],
      recentPlans: [],
    };
  }
}

export * from "./types.js";
export * from "./security.js";
export * from "./budget-math.js";
export * from "./quote.js";
export * from "./grant-continuation.js";
export * from "./direct-budget.js";
export * from "./engine.js";
