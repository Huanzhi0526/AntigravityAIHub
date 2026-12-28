import {
  CAPABILITY_LEVEL_LABELS,
  CONNECTION_STATUS_LABELS,
  type PlatformStatusSummary,
} from "../../shared/index.js";
import type { AdapterReadOnlyContext, PlatformAdapter } from "../types.js";

export class UnconfiguredAiStudioAdapter implements PlatformAdapter {
  readonly id = "aistudio" as const;
  readonly displayName = "Google AI Studio";
  readonly officialUrl = "https://aistudio.google.com/";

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
      dataSourceLabel: "未接入普通 Playground 核验",
      metrics: [
        {
          key: "billing_status",
          label: "网页计费核验",
          value: null,
          displayValue: "未知",
          unit: "",
          source: "unknown",
          freshness: "unverified",
        },
        {
          key: "daily_limit",
          label: "网页可见限额",
          value: null,
          displayValue: "未知",
          unit: "次/日",
          source: "unknown",
          freshness: "unverified",
        },
        {
          key: "model_binding",
          label: "已确认模型",
          value: null,
          displayValue: "未知",
          unit: "",
          source: "unknown",
          freshness: "unverified",
        },
      ],
      missingPreconditions: [
        "尚未启用普通 Playground 计费风险核验与本地草稿模块（计划于 T04 / Issue #5 接入）",
        "尚未核实当前网页登录账号与非付费 API Key 状态",
        "尚未设定 AI Studio 按模型每日提交次数上限",
      ],
      nextStep: "当前处于 T01 右侧栏基础验证阶段，未外发任何素材或提示词，并严禁自动回退到开发者付费 API。",
      officialUrl: this.officialUrl,
    };
  }
}

export function createAiStudioAdapter(): PlatformAdapter {
  return new UnconfiguredAiStudioAdapter();
}
