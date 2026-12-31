import type { ProjectAuditEvent, TaskOverviewSummary } from "../shared/index.js";
import { createDefaultProjectControlView } from "./control.js";
import type { WorkerStatusProvider } from "./types.js";

export class DefaultReadOnlyWorkerProvider implements WorkerStatusProvider {
  getOverview(projectId: string | null, recentEvents: ProjectAuditEvent[]): TaskOverviewSummary {
    return {
      activeCount: 0,
      pausedCount: 0,
      cancelledCount: 0,
      completedCount: 0,
      blockedCount: 0,
      waitingHandoffCount: 0,
      reconcilingCount: 0,
      inFlightStepCount: 0,
      externalSubmissionCount: 0,
      simulatedStepExecutionCount: 0,
      projectControl: createDefaultProjectControlView(projectId),
      supervision: {
        reliableSupervisionAvailable: true,
        supervisionReason: "当前处于只读模式，对外提交次数为 0。",
        hostExiting: false,
        longTaskDurationThresholdMinutes: 60,
      },
      notice: projectId
        ? "当前处于只读模式，对外提交次数为 0。"
        : "尚未确认当前项目。为防止跨项目数据泄露，选择具体项目前不会加载或展示任何项目的任务历史。",
      recentJobs: [],
      recentEvents: projectId ? recentEvents : [],
    };
  }
}

export * from "./types.js";
export * from "./execution-channel.js";
export * from "./reconcile.js";
export * from "./simulated-driver.js";
export * from "./composite-driver.js";
export * from "./control.js";
export * from "./submission-guard.js";
export * from "./scoped-task-ledger.js";
export * from "./engine.js";
