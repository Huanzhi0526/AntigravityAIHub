import type { PlanQuoteProvider, StepQuoteRequest, StepQuoteResult } from "./types.js";

export class DefaultReadOnlyQuoteProvider implements PlanQuoteProvider {
  async getStepQuote(request: StepQuoteRequest): Promise<StepQuoteResult> {
    if (request.platform === "aistudio") {
      return {
        known: true,
        note: "AI Studio 按本机次数上限计次；非付费状态须显式核实。",
      };
    }

    return {
      known: false,
      colabCuPerHourMinor: null,
      flowCreditsPerItem: null,
      platformVerifiedAvailableMinor: null,
      note: `当前未连接 ${request.platform} 实时报价源；若步骤未提供保守费率上界，将标记为 COST_UNKNOWN 并拦截派发。`,
    };
  }
}
