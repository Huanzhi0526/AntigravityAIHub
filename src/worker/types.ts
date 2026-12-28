import type { ProjectAuditEvent, TaskOverviewSummary } from "../shared/index.js";

export interface WorkerStatusProvider {
  getOverview(projectId: string | null, recentEvents: ProjectAuditEvent[]): TaskOverviewSummary;
}
