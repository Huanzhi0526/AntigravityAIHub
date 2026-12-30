import {
  CAPABILITY_LEVEL_LABELS,
  CONNECTION_STATUS_LABELS,
  HUB_ERROR_CODES,
  isHubError,
  sanitizeDisplayText,
  type PlatformStatusSummary,
} from "../shared/index.js";
import { createAiStudioAdapter } from "./aistudio/index.js";
import { createColabAdapter } from "./colab/index.js";
import { createFlowAdapter } from "./flow/index.js";
import type { AdapterReadOnlyContext, PlatformAdapter } from "./types.js";

export class AdapterRegistry {
  private readonly adapters: readonly PlatformAdapter[];

  constructor(adapters?: readonly PlatformAdapter[]) {
    this.adapters = adapters ?? [
      createColabAdapter(),
      createFlowAdapter(),
      createAiStudioAdapter(),
    ];
  }

  getAdapter(id: PlatformAdapter["id"]): PlatformAdapter | undefined {
    return this.adapters.find((a) => a.id === id);
  }

  async collectAllStatuses(context: AdapterReadOnlyContext): Promise<PlatformStatusSummary[]> {
    return Promise.all(
      this.adapters.map(async (adapter): Promise<PlatformStatusSummary> => {
        try {
          return await adapter.getStatus(context);
        } catch (error) {
          const payload = isHubError(error)
            ? error.toPayload()
            : {
                code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
                message: sanitizeDisplayText(
                  error instanceof Error ? error.message : "平台适配器读取失败",
                  160,
                ),
                retryable: true,
                possibleCharge: false,
                nextAction: "其余平台仍可正常使用；请稍后重试刷新或检查该平台依赖状态。",
              };

          return {
            id: adapter.id,
            displayName: adapter.displayName,
            connectionStatus: "disconnected",
            connectionStatusLabel: CONNECTION_STATUS_LABELS.disconnected,
            capabilityLevel: "unconfigured",
            capabilityLevelLabel: CAPABILITY_LEVEL_LABELS.unconfigured,
            accountAlias: "未知",
            sampledAt: null,
            dataSourceLabel: "读取异常（已隔离故障）",
            metrics: [
              {
                key: "quota",
                label: "可用额度",
                value: null,
                displayValue: "未知",
                unit: "",
                source: "unknown",
                freshness: "unverified",
              },
            ],
            missingPreconditions: [`当前适配器状态读取异常：${payload.message}`],
            nextStep: payload.nextAction,
            officialUrl: adapter.officialUrl,
            error: payload,
          };
        }
      }),
    );
  }
}
