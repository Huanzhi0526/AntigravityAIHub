import {
  CAPABILITY_LEVEL_LABELS,
  CONNECTION_STATUS_LABELS,
  type PlatformStatusSummary,
} from "../../shared/index.js";
import type { AdapterReadOnlyContext, PlatformAdapter } from "../types.js";

export class UnconfiguredColabAdapter implements PlatformAdapter {
  readonly id = "colab" as const;
  readonly displayName = "Google Colab";
  readonly officialUrl = "https://colab.research.google.com/";

  async getStatus(_context: AdapterReadOnlyContext): Promise<PlatformStatusSummary> {
    return {
      id: this.id,
      displayName: this.displayName,
      connectionStatus: "unconfigured",
      connectionStatusLabel: CONNECTION_STATUS_LABELS.unconfigured,
      capabilityLevel: "unconfigured",
      capabilityLevelLabel: CAPABILITY_LEVEL_LABELS.unconfigured,
      accountAlias: "未绑定",
      sampledAt: null,
      dataSourceLabel: "未接入本机 Colab CLI",
      metrics: [
        {
          key: "total_cu",
          label: "账户总 CU",
          value: null,
          displayValue: "未知",
          unit: "CU",
          source: "unknown",
          freshness: "unverified",
        },
        {
          key: "burn_rate",
          label: "总消耗速率",
          value: null,
          displayValue: "未知",
          unit: "CU/h",
          source: "unknown",
          freshness: "unverified",
        },
        {
          key: "active_runtimes",
          label: "活动实例",
          value: null,
          displayValue: "未知",
          unit: "个",
          source: "unknown",
          freshness: "unverified",
        },
      ],
      missingPreconditions: [
        "尚未启用本机 Colab CLI 只读查询模块（计划于 T02 / Issue #3 接入）",
        "尚未绑定当前项目允许使用的 Google 账号别名",
        "尚未设定 Colab 算力 CU 与最长运行时间预算上限",
      ],
      nextStep: "当前处于 T01 右侧栏基础验证阶段，未调用任何 Colab 命令，也未创建或停止任何云端实例。",
      officialUrl: this.officialUrl,
    };
  }
}

export function createColabAdapter(): PlatformAdapter {
  return new UnconfiguredColabAdapter();
}
