import type { PolicyOverviewSummary } from "../shared/index.js";

export interface PolicyProvider {
  getOverview(projectId: string | null): PolicyOverviewSummary;
}
