import {
  CAPABILITY_LEVEL_LABELS,
  CONNECTION_STATUS_LABELS,
  type PlatformStatusSummary,
} from "../../shared/index.js";
import type { AdapterReadOnlyContext, PlatformAdapter } from "../types.js";

export class UnconfiguredFlowAdapter implements PlatformAdapter {
  readonly id = "flow" as const;
  readonly displayName = "Google Flow";
  readonly officialUrl = "https://labs.google/fx/tools/flow";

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
      dataSourceLabel: "未接入隔离版 gflow-cli",
      metrics: [
        {
          key: "flow_credits",
          label: "Flow 积分",
          value: null,
          displayValue: "未知",
          unit: "积分",
          source: "unknown",
          freshness: "unverified",
        },
        {
          key: "image_quota",
          label: "图片可用次数",
          value: null,
          displayValue: "未知",
          unit: "次",
          source: "unknown",
          freshness: "unverified",
        },
        {
          key: "video_quota",
          label: "视频可用次数",
          value: null,
          displayValue: "未知",
          unit: "条",
          source: "unknown",
          freshness: "unverified",
        },
      ],
      missingPreconditions: [
        "尚未安装并接入隔离版 gflow-cli 只读查询模块（计划于 T03 / Issue #4 接入）",
        "尚未核对 Flow 登录会话与官方积分池来源",
        "尚未设定 Flow 积分与图片/视频生成数量预算上限",
      ],
      nextStep: "当前处于 T01 右侧栏基础验证阶段，未调用 Flow 接口，也未发起任何图片或视频生成。",
      officialUrl: this.officialUrl,
    };
  }
}

export function createFlowAdapter(): PlatformAdapter {
  return new UnconfiguredFlowAdapter();
}
