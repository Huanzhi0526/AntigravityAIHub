import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { isColabLongJobStep, type PlanStepInput } from "../policy/index.js";
import {
  GLOBAL_TOOLBOX_PROJECT_ID,
  HUB_ERROR_CODES,
  HubError,
  JOB_RUNTIME_STATUS_LABELS,
  RUNTIME_OWNERSHIP_LABELS,
  sanitizeDisplayText,
  validateProjectId,
  type ActiveProjectSummary,
  type EarlyStopConfirmationDetails,
  type HubControlAction,
  type HubControlResult,
  type HubErrorCode,
  type HubScopeMode,
  type InFlightControlNotice,
  type JobDetailView,
  type JobLogCategory,
  type JobLogEntryView,
  type JobLogLevel,
  type JobRuntimeStatus,
  type JobRuntimeView,
  type JobStatus,
  type JobStepStatus,
  type JobTriggerSource,
  type JobUsageSummaryItem,
  type PlatformId,
  type ProjectDispatchControlView,
  type RuntimeOwnership,
  type StepUnitCostView,
  type SubmissionState,
  type SupervisionStatusSummary,
} from "../shared/index.js";
import type { HubDatabase } from "../storage/index.js";
import { transitionSubmissionLifecycleInTx } from "./submission-guard.js";
import type {
  DispatchMode,
  HostExitRecoverySummary,
  HubControlActor,
  HubControlInput,
  ReservedControlActionHandler,
  SimulatedArtifactDraft,
  SimulatedRuntimeSpawnInfo,
  StepExecutionDriver,
  StepSimulationOverride,
  SubmitSimulationOptions,
  SupervisionConfig,
} from "./types.js";

const DEFAULT_LONG_TASK_THRESHOLD_MINUTES = 60;
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;

interface StoredProjectControlRow {
  project_id: string;
  control_version: number;
  dispatch_paused: number;
  pause_reason: string | null;
  paused_by: string | null;
  paused_at: string | null;
  resumed_at: string | null;
  updated_at: string;
}

interface StoredJobLogRow {
  id: number;
  job_id: string;
  project_id: string;
  step_id: string | null;
  level: JobLogLevel;
  category: JobLogCategory;
  message: string;
  created_at: string;
}

interface StoredJobRuntimeRow {
  runtime_id: string;
  job_id: string;
  step_id: string;
  attempt_id: string;
  project_id: string;
  platform: PlatformId;
  session_name: string;
  hardware: string;
  ownership: RuntimeOwnership;
  ownership_reason: string;
  status: JobRuntimeStatus;
  control_version: number;
  unsaved_files_json: string;
  checkpoint_note: string;
  scheduled_stop_at: string | null;
  stopped_at: string | null;
  stop_reason: string | null;
  stop_confirmed: number;
  created_at: string;
  updated_at: string;
}

interface StoredControlCommandRow {
  command_id: string;
  project_id: string;
  target_type: "project" | "job" | "runtime";
  target_id: string;
  action: HubControlAction;
  actor: HubControlActor;
  expected_version: number | null;
  resulting_version: number;
  reason: string | null;
  outcome_json: string;
  created_at: string;
}

interface StoredJobControlRow {
  job_id: string;
  project_id: string;
  status: JobStatus;
  control_version: number;
  pause_requested_at: string | null;
  pause_source: "job" | "project" | "host_exiting" | null;
  pause_reason: string | null;
  cancel_requested_at: string | null;
  cancel_reason: string | null;
  unattended_long_task: number;
  simulation_options_json: string | null;
}

interface StoredStepForControlRow {
  step_id: string;
  title: string;
  platform: PlatformId;
  status: JobStepStatus;
  step_spec_json: string;
  remote_ref: string | null;
}

interface StoredAttemptForControlRow {
  attempt_id: string;
  step_id: string;
  status: string;
  submission_state: SubmissionState;
  remote_ref: string | null;
  quoted_costs_json: string;
}

export interface ActiveStepAbortHandle {
  jobId: string;
  stepId: string;
  attemptId: string;
  controller: AbortController;
  runtimeId?: string;
}

export interface JobControlEngineCallbacks {
  loadJobDetail: (projectId: string, jobId: string) => JobDetailView | null;
  releaseUnsubmittedAttempt: (params: {
    attemptId: string;
    reason: string;
    errorCode?: typeof HUB_ERROR_CODES.POLICY_CONFLICT;
    nextAction?: string;
  }) => void;
  settleAttemptOnce: (params: {
    attemptId: string;
    actualCosts: Array<{
      platform: PlatformId;
      unitKey: string;
      actualMinor: number | null;
      basis?:
        | "actual_simulated"
        | "actual_verified"
        | "estimated_conservative_settle"
        | "manual_handoff_local_counter"
        | "playground_auto_local_counter";
    }>;
    remoteRef?: string | null;
    summary?: string;
    settlementSource?: "platform_verified" | "estimated";
    markStepStatus?: JobStepStatus;
    markAttemptStatus?: "succeeded" | "failed_after_submit";
    errorCode?: HubErrorCode | null;
    errorMessage?: string | null;
    nextAction?: string | null;
    skipArtifactInsert?: boolean;
  }) => void;
  persistAndMaterializeStepArtifacts?: (params: {
    jobId: string;
    stepId: string;
    attemptId: string;
    projectId: string;
    platform: PlatformId;
    remoteRef: string;
    artifacts: SimulatedArtifactDraft[];
    nowIso: string;
  }) => { allVerified: boolean; firstError: string | null };
  onHandoffStepCancelled?: (projectId: string, jobId: string, stepId: string, reason: string) => void;
  onJobFinalized?: (projectId: string, jobId: string) => void;
  startOrResumeJobLoop: (jobId: string, dispatchMode: DispatchMode) => Promise<void>;
  hasActiveJobLoop: (jobId: string) => boolean;
  getActiveStepHandle: (jobId: string) => ActiveStepAbortHandle | undefined;
  awaitAllActiveLoops: (graceTimeoutMs: number) => Promise<void>;
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) {
    return fallback;
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function resolveSupervisionConfigFromEnv(
  override?: Partial<SupervisionConfig>,
): SupervisionConfig {
  const envReliableRaw = process.env.AI_HUB_RELIABLE_SUPERVISION?.trim().toLowerCase();
  const envReliable =
    envReliableRaw === "false" || envReliableRaw === "0" || envReliableRaw === "off"
      ? false
      : true;
  const envReason = process.env.AI_HUB_SUPERVISION_REASON?.trim() || undefined;
  const envThresholdRaw = process.env.AI_HUB_UNATTENDED_DURATION_THRESHOLD_MINUTES?.trim();
  const envThresholdParsed = envThresholdRaw ? Number.parseInt(envThresholdRaw, 10) : NaN;
  const envThreshold =
    Number.isFinite(envThresholdParsed) && envThresholdParsed > 0
      ? envThresholdParsed
      : DEFAULT_LONG_TASK_THRESHOLD_MINUTES;

  return {
    reliableSupervisionAvailable: override?.reliableSupervisionAvailable ?? envReliable,
    supervisionReason: override?.supervisionReason ?? envReason,
    longTaskDurationThresholdMinutes:
      override?.longTaskDurationThresholdMinutes ?? envThreshold,
  };
}

export function mapJobRuntimeRow(row: StoredJobRuntimeRow): JobRuntimeView {
  const unsavedFiles = safeJsonParse<string[]>(row.unsaved_files_json, []);
  return {
    runtimeId: row.runtime_id,
    jobId: row.job_id,
    stepId: row.step_id,
    attemptId: row.attempt_id,
    platform: row.platform,
    sessionName: row.session_name,
    hardware: row.hardware,
    ownership: row.ownership,
    ownershipLabel: RUNTIME_OWNERSHIP_LABELS[row.ownership],
    ownershipReason: row.ownership_reason,
    status: row.status,
    statusLabel: JOB_RUNTIME_STATUS_LABELS[row.status],
    controlVersion: Number(row.control_version),
    canManualEarlyStop: row.status === "running" && row.ownership === "hub_owned",
    unsavedFiles,
    checkpointNote: row.checkpoint_note,
    scheduledStopAt: row.scheduled_stop_at,
    stoppedAt: row.stopped_at,
    stopReason: row.stop_reason,
    stopConfirmed: Boolean(row.stop_confirmed),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function mapJobLogRow(row: StoredJobLogRow): JobLogEntryView {
  return {
    id: Number(row.id),
    jobId: row.job_id,
    stepId: row.step_id,
    level: row.level,
    category: row.category,
    message: row.message,
    createdAt: row.created_at,
  };
}

export function buildJobInFlightWarning(params: {
  pauseRequested: boolean;
  cancelRequested: boolean;
  inFlightStepIds: string[];
  runtimes: JobRuntimeView[];
}): string | null {
  const releasePending = params.runtimes.filter((r) => r.status === "release_pending");
  if (releasePending.length > 0) {
    return `存在 ${releasePending.length} 个未获远端确认停机的自建实例（${releasePending
      .map((r) => r.sessionName)
      .join("、")}），已标为「待释放核实」，仍可能持续计费，请核对官方管理页。`;
  }
  const runningRuntimes = params.runtimes.filter((r) => r.status === "running");
  if (params.cancelRequested && params.inFlightStepIds.length > 0) {
    return `已阻止所有后续依赖步骤；当前仍有 ${params.inFlightStepIds.length} 个已提交在途步骤（${params.inFlightStepIds.join(
      "、",
    )}）无法中断或正在核对终止，仍可能产生消耗，将继续监管直至结算。`;
  }
  if (params.cancelRequested && runningRuntimes.length > 0) {
    return `已阻止所有后续依赖步骤；但仍有 ${runningRuntimes.length} 个运行中实例（${runningRuntimes
      .map((r) => r.sessionName)
      .join("、")}）未停机，仍可能持续计费，请确认释放状态。`;
  }
  if (params.pauseRequested && (params.inFlightStepIds.length > 0 || runningRuntimes.length > 0)) {
    const parts: string[] = [];
    if (params.inFlightStepIds.length > 0) {
      parts.push(`${params.inFlightStepIds.length} 个已在途步骤（${params.inFlightStepIds.join("、")}）`);
    }
    if (runningRuntimes.length > 0) {
      parts.push(`${runningRuntimes.length} 个运行中实例（${runningRuntimes.map((r) => r.sessionName).join("、")}）未停机`);
    }
    return `已停止新派发（暂停不会中断运行中步骤或停机）；当前${parts.join("、")}仍可能产生消耗并继续受监管回收与结算。`;
  }
  return null;
}

// V07 (#27) Idempotent job origin metadata table (no core HUB_MIGRATIONS bump)
export function ensureJobOriginMetaSchema(conn: DatabaseSync): void {
  conn.exec(`
    CREATE TABLE IF NOT EXISTS job_origin_meta (
      job_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      trigger_source TEXT NOT NULL DEFAULT 'agent' CHECK(trigger_source IN ('manual', 'agent')),
      scope_mode TEXT NOT NULL DEFAULT 'legacy_project' CHECK(scope_mode IN ('global', 'workspace_bound', 'legacy_project')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_job_origin_meta_project ON job_origin_meta(project_id);
    CREATE INDEX IF NOT EXISTS idx_job_origin_meta_source ON job_origin_meta(trigger_source);
  `);
}

export function resolveProjectScopeMode(
  project: Pick<ActiveProjectSummary, "projectId" | "scopeKind"> | null | undefined,
  projectId: string,
): HubScopeMode {
  if (projectId === GLOBAL_TOOLBOX_PROJECT_ID || project?.scopeKind === "global") {
    return "global";
  }
  if (project?.scopeKind === "workspace") {
    return "workspace_bound";
  }
  return "legacy_project";
}

export function upsertJobOriginMetaInTx(
  conn: DatabaseSync,
  params: {
    jobId: string;
    projectId: string;
    triggerSource: JobTriggerSource;
    scopeMode: HubScopeMode;
    nowIso: string;
  },
): void {
  ensureJobOriginMetaSchema(conn);
  conn
    .prepare(
      `INSERT INTO job_origin_meta (job_id, project_id, trigger_source, scope_mode, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(job_id) DO UPDATE SET
         trigger_source = excluded.trigger_source,
         scope_mode = excluded.scope_mode,
         updated_at = excluded.updated_at`,
    )
    .run(
      params.jobId,
      params.projectId,
      params.triggerSource,
      params.scopeMode,
      params.nowIso,
      params.nowIso,
    );
}

export function getJobOriginMeta(
  conn: DatabaseSync,
  jobId: string,
): { triggerSource: JobTriggerSource; scopeMode: HubScopeMode } | null {
  ensureJobOriginMetaSchema(conn);
  const row = conn
    .prepare("SELECT trigger_source, scope_mode FROM job_origin_meta WHERE job_id = ?")
    .get(jobId) as { trigger_source: JobTriggerSource; scope_mode: HubScopeMode } | undefined;
  if (!row) {
    return null;
  }
  return {
    triggerSource: row.trigger_source,
    scopeMode: row.scope_mode,
  };
}

export function buildOngoingChargeWarning(params: {
  status: JobStatus;
  pauseRequested: boolean;
  cancelRequested: boolean;
  inFlightWarning: string | null;
  runtimes: JobRuntimeView[];
  usageSummary: JobUsageSummaryItem[];
}): string | null {
  if (params.inFlightWarning) {
    return params.inFlightWarning;
  }
  const unsettled = params.usageSummary.filter((u) => u.outstandingMinor > 0);
  if (
    unsettled.length > 0 &&
    (params.cancelRequested ||
      params.status === "cancelled" ||
      params.status === "reconciling" ||
      params.pauseRequested ||
      params.status === "paused")
  ) {
    const details = unsettled.map((u) => `${u.unitLabel} ${u.outstandingDisplay}`).join("、");
    return `仍有未结算/待核对预留用量（${details}）；${
      params.cancelRequested || params.status === "cancelled"
        ? "取消不会自动假设已退款，"
        : "暂停不会停止已在途消耗，"
    }请继续核对原任务与账本。`;
  }
  const runningRuntimes = params.runtimes.filter((r) => r.status === "running");
  if (
    runningRuntimes.length > 0 &&
    (params.pauseRequested ||
      params.status === "paused" ||
      params.cancelRequested ||
      params.status === "cancelled")
  ) {
    return `仍有 ${runningRuntimes.length} 个运行中实例（${runningRuntimes
      .map((r) => r.sessionName)
      .join("、")}）未停机，仍可能持续计费。`;
  }
  return null;
}

export function createDefaultProjectControlView(
  projectId: string | null,
): ProjectDispatchControlView {
  return {
    projectId,
    controlVersion: 1,
    dispatchPaused: false,
    pauseReason: null,
    pausedBy: null,
    pausedAt: null,
    resumedAt: null,
    updatedAt: null,
  };
}

export class SupervisionGuard {
  private config: SupervisionConfig;
  private hostExiting = false;
  private hostExitReason: string | null = null;

  constructor(config?: Partial<SupervisionConfig>) {
    this.config = resolveSupervisionConfigFromEnv(config);
  }

  setConfig(partial: Partial<SupervisionConfig>): void {
    this.config = {
      ...this.config,
      ...partial,
    };
  }

  isHostExiting(): boolean {
    return this.hostExiting;
  }

  getHostExitReason(): string | null {
    return this.hostExitReason;
  }

  markHostExiting(reason: string): void {
    this.hostExiting = true;
    this.hostExitReason = sanitizeDisplayText(reason, 200);
  }

  getStatus(): SupervisionStatusSummary {
    return {
      reliableSupervisionAvailable: this.config.reliableSupervisionAvailable && !this.hostExiting,
      supervisionReason: this.hostExiting
        ? this.hostExitReason ?? "宿主正在退出，已立即停止一切新步骤派发并优先完成在途回收。"
        : this.config.reliableSupervisionAvailable
          ? "当前本地任务监管就绪：面板关闭不影响已接受任务的监管、回收与结算。"
          : sanitizeDisplayText(
              this.config.supervisionReason ??
                "当前运行环境缺少可靠的常驻后台监管保证，无法确保宿主休眠或断开后及时回收算力及执行硬上限保护，已禁止启动或恢复无人值守长任务。",
              240,
            ),
      hostExiting: this.hostExiting,
      longTaskDurationThresholdMinutes: this.config.longTaskDurationThresholdMinutes,
    };
  }

  isUnattendedLongTask(steps: readonly PlanStepInput[], explicitFlag?: boolean): boolean {
    if (explicitFlag === true) {
      return true;
    }
    return steps.some(
      (s) =>
        isColabLongJobStep(s) ||
        (s.maxDurationMinutes !== undefined &&
          s.maxDurationMinutes > this.config.longTaskDurationThresholdMinutes),
    );
  }

  assertCanDispatch(params: {
    steps?: readonly PlanStepInput[];
    explicitUnattendedLongTask?: boolean;
    actionLabel: string;
  }): void {
    if (this.hostExiting) {
      throw new HubError({
        code: HUB_ERROR_CODES.POLICY_CONFLICT,
        message: `宿主正在退出（${
          this.hostExitReason ?? "收到退出/断开信号"
        }），已立即停止一切新任务与新步骤派发（禁止执行「${params.actionLabel}」）。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "等待在途步骤完成回收结算并在宿主重新稳定启动后再继续。",
      });
    }

    const isUnattended =
      params.explicitUnattendedLongTask === true ||
      (params.steps ? this.isUnattendedLongTask(params.steps, false) : false);

    if (isUnattended && !this.config.reliableSupervisionAvailable) {
      const reason = sanitizeDisplayText(
        this.config.supervisionReason ??
          `当前运行环境缺少可靠的后台监管保证（无常驻独立监管进程），拒绝${params.actionLabel}无人值守长任务（标记为无人值守或单步时长超过 ${this.config.longTaskDurationThresholdMinutes} 分钟）。`,
        260,
      );
      throw new HubError({
        code: HUB_ERROR_CODES.SUPERVISION_UNAVAILABLE,
        message: reason,
        retryable: false,
        possibleCharge: false,
        nextAction:
          "请将任务拆分为短时受监督步骤，或在确认具备可靠后台监管的环境中启用后再提交。",
      });
    }
  }
}

export class JobControlController {
  private readonly db: HubDatabase;
  private readonly driver: StepExecutionDriver;
  private readonly clock: () => Date;
  readonly supervision: SupervisionGuard;
  private readonly callbacks: JobControlEngineCallbacks;
  private readonly reservedHandlers = new Map<HubControlAction, ReservedControlActionHandler>();

  constructor(options: {
    db: HubDatabase;
    driver: StepExecutionDriver;
    clock: () => Date;
    supervision: SupervisionGuard;
    callbacks: JobControlEngineCallbacks;
  }) {
    this.db = options.db;
    this.driver = options.driver;
    this.clock = options.clock;
    this.supervision = options.supervision;
    this.callbacks = options.callbacks;
  }

  /**
   * Extensibility hook allowing T08 (#9) to register handlers for reserved actions
   * (`reconcile`, `retry_unsubmitted`, `redownload_artifact`) without modifying T07 core logic.
   */
  registerReservedActionHandler(
    action: "reconcile" | "retry_unsubmitted" | "redownload_artifact",
    handler: ReservedControlActionHandler,
  ): void {
    this.reservedHandlers.set(action, handler);
  }

  ensureProjectControlRowInTx(
    conn: DatabaseSync,
    projectId: string,
    nowIso: string,
  ): StoredProjectControlRow {
    const existing = conn
      .prepare("SELECT * FROM project_dispatch_controls WHERE project_id = ?")
      .get(projectId) as StoredProjectControlRow | undefined;
    if (existing) {
      return existing;
    }
    conn
      .prepare(
        `INSERT INTO project_dispatch_controls (
          project_id, control_version, dispatch_paused, pause_reason, paused_by,
          paused_at, resumed_at, updated_at
        ) VALUES (?, 1, 0, NULL, NULL, NULL, NULL, ?)`,
      )
      .run(projectId, nowIso);
    return {
      project_id: projectId,
      control_version: 1,
      dispatch_paused: 0,
      pause_reason: null,
      paused_by: null,
      paused_at: null,
      resumed_at: null,
      updated_at: nowIso,
    };
  }

  getProjectControl(projectId: string | null): ProjectDispatchControlView {
    if (!projectId) {
      return createDefaultProjectControlView(null);
    }
    const validId = validateProjectId(projectId);
    const row = this.db
      .getConnection()
      .prepare("SELECT * FROM project_dispatch_controls WHERE project_id = ?")
      .get(validId) as StoredProjectControlRow | undefined;
    if (!row) {
      return createDefaultProjectControlView(validId);
    }
    return this.mapProjectControlRow(row);
  }

  private mapProjectControlRow(row: StoredProjectControlRow): ProjectDispatchControlView {
    return {
      projectId: row.project_id,
      controlVersion: Number(row.control_version),
      dispatchPaused: Boolean(row.dispatch_paused),
      pauseReason: row.pause_reason,
      pausedBy: row.paused_by,
      pausedAt: row.paused_at,
      resumedAt: row.resumed_at,
      updatedAt: row.updated_at,
    };
  }

  appendJobLogInTx(
    conn: DatabaseSync,
    params: {
      jobId: string;
      projectId: string;
      stepId?: string | null;
      level?: JobLogLevel;
      category: JobLogCategory;
      message: string;
      createdAt?: string;
    },
  ): void {
    const createdAt = params.createdAt ?? this.clock().toISOString();
    conn
      .prepare(
        `INSERT INTO job_logs (job_id, project_id, step_id, level, category, message, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        params.jobId,
        params.projectId,
        params.stepId ?? null,
        params.level ?? "info",
        params.category,
        sanitizeDisplayText(params.message, 260),
        createdAt,
      );
  }

  loadJobLogs(jobId: string, limit = 60): JobLogEntryView[] {
    const rows = this.db
      .getConnection()
      .prepare(
        `SELECT * FROM job_logs WHERE job_id = ? ORDER BY id ASC LIMIT ?`,
      )
      .all(jobId, Math.max(1, Math.min(200, limit))) as unknown as StoredJobLogRow[];
    return rows.map(mapJobLogRow);
  }

  registerJobRuntimeInTx(
    conn: DatabaseSync,
    params: {
      jobId: string;
      projectId: string;
      stepId: string;
      attemptId: string;
      platform: PlatformId;
      info: SimulatedRuntimeSpawnInfo;
      nowIso: string;
    },
  ): JobRuntimeView {
    const safeFiles = params.info.unsavedFiles.map((f) => sanitizeDisplayText(f, 80));
    conn
      .prepare(
        `INSERT OR REPLACE INTO job_runtimes (
          runtime_id, job_id, step_id, attempt_id, project_id, platform,
          session_name, hardware, ownership, ownership_reason, status,
          control_version, unsaved_files_json, checkpoint_note,
          scheduled_stop_at, stopped_at, stop_reason, stop_confirmed,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', 1, ?, ?, ?, NULL, NULL, 0, ?, ?)`,
      )
      .run(
        params.info.runtimeId,
        params.jobId,
        params.stepId,
        params.attemptId,
        params.projectId,
        params.platform,
        sanitizeDisplayText(params.info.sessionName, 64),
        sanitizeDisplayText(params.info.hardware, 32),
        params.info.ownership,
        sanitizeDisplayText(params.info.ownershipReason, 220),
        JSON.stringify(safeFiles),
        sanitizeDisplayText(params.info.checkpointNote, 180),
        params.info.scheduledStopAt,
        params.nowIso,
        params.nowIso,
      );

    this.appendJobLogInTx(conn, {
      jobId: params.jobId,
      projectId: params.projectId,
      stepId: params.stepId,
      level: "info",
      category: "runtime",
      message: `已登记模拟实例 ${params.info.sessionName}（${params.info.runtimeId} · ${
        params.info.hardware
      } · 归属：${RUNTIME_OWNERSHIP_LABELS[params.info.ownership]}）。`,
      createdAt: params.nowIso,
    });

    const inserted = conn
      .prepare("SELECT * FROM job_runtimes WHERE runtime_id = ?")
      .get(params.info.runtimeId) as unknown as StoredJobRuntimeRow;
    return mapJobRuntimeRow(inserted);
  }

  loadJobRuntimes(jobId: string): JobRuntimeView[] {
    const rows = this.db
      .getConnection()
      .prepare("SELECT * FROM job_runtimes WHERE job_id = ? ORDER BY created_at ASC, runtime_id ASC")
      .all(jobId) as unknown as StoredJobRuntimeRow[];
    return rows.map(mapJobRuntimeRow);
  }

  async completeScheduledRuntimeStop(params: {
    jobId: string;
    projectId: string;
    stepId: string;
    attemptId: string;
    mode: "scheduled" | "host_exiting";
    reason: string;
    simulationOverride?: StepSimulationOverride;
  }): Promise<{ stoppedCount: number; pendingReleaseIds: string[] }> {
    const runningRuntimes = (
      this.db
        .getConnection()
        .prepare(
          `SELECT * FROM job_runtimes
           WHERE job_id = ? AND step_id = ? AND attempt_id = ? AND status = 'running'`,
        )
        .all(params.jobId, params.stepId, params.attemptId) as unknown as StoredJobRuntimeRow[]
    ).filter((r) => r.ownership === "hub_owned");

    let stoppedCount = 0;
    const pendingReleaseIds: string[] = [];

    for (const rt of runningRuntimes) {
      const stopRes = this.driver.stopRuntime
        ? await this.driver.stopRuntime({
            jobId: params.jobId,
            projectId: params.projectId,
            stepId: params.stepId,
            attemptId: params.attemptId,
            runtimeId: rt.runtime_id,
            sessionName: rt.session_name,
            hardware: rt.hardware,
            reason: params.reason,
            mode: params.mode,
            simulationOverride: params.simulationOverride,
          })
        : {
            confirmed: true,
            possibleCharge: false,
            stoppedAt: this.clock().toISOString(),
            message: `自建模拟实例 ${rt.session_name} 已按计划自动到期回收（无需人工二次确认）。`,
          };

      const nowIso = this.clock().toISOString();
      this.db.runInTransaction((conn) => {
        if (stopRes.confirmed) {
          stoppedCount += 1;
          conn
            .prepare(
              `UPDATE job_runtimes
               SET status = 'stopped_scheduled',
                   stop_confirmed = 1,
                   stopped_at = ?,
                   stop_reason = ?,
                   control_version = control_version + 1,
                   updated_at = ?
               WHERE runtime_id = ? AND status = 'running'`,
            )
            .run(
              stopRes.stoppedAt ?? nowIso,
              sanitizeDisplayText(params.reason, 200),
              nowIso,
              rt.runtime_id,
            );
          this.appendJobLogInTx(conn, {
            jobId: params.jobId,
            projectId: params.projectId,
            stepId: params.stepId,
            level: "info",
            category: "runtime",
            message: stopRes.message,
            createdAt: nowIso,
          });
          transitionSubmissionLifecycleInTx(conn, {
            jobId: params.jobId,
            stepId: params.stepId,
            attemptId: params.attemptId,
            resourceState: "released_verified",
            evidenceSummary: `实例 ${rt.session_name} 已按计划到期回收并获确认（released_verified）。`,
            updatedAt: nowIso,
          });
        } else {
          pendingReleaseIds.push(rt.runtime_id);
          conn
            .prepare(
              `UPDATE job_runtimes
               SET status = 'release_pending',
                   stop_confirmed = 0,
                   stop_reason = ?,
                   control_version = control_version + 1,
                   updated_at = ?
               WHERE runtime_id = ? AND status = 'running'`,
            )
            .run(sanitizeDisplayText(stopRes.message, 200), nowIso, rt.runtime_id);
          this.appendJobLogInTx(conn, {
            jobId: params.jobId,
            projectId: params.projectId,
            stepId: params.stepId,
            level: "warn",
            category: "runtime",
            message: `[RELEASE_PENDING] ${stopRes.message}`,
            createdAt: nowIso,
          });
          transitionSubmissionLifecycleInTx(conn, {
            jobId: params.jobId,
            stepId: params.stepId,
            attemptId: params.attemptId,
            submissionPhase: "outcome_unknown",
            resourceState: "release_pending",
            evidenceSummary: `实例 ${rt.session_name} 停机未证实（release_pending），仍可能计费，禁止盲目重投或标为完成。`,
            updatedAt: nowIso,
          });
        }
        this.db.bumpStateVersionInTx();
      });
    }

    return { stoppedCount, pendingReleaseIds };
  }

  async executeControl(
    rawInput: HubControlInput,
    actor: HubControlActor,
  ): Promise<HubControlResult> {
    const projectId = validateProjectId(rawInput.projectId);
    const project = this.db.getProjectById(projectId);
    if (!project) {
      throw new HubError({
        code: HUB_ERROR_CODES.PROJECT_NOT_FOUND,
        message: "指定的项目不存在或尚未登记。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请先在右侧栏选择或登记有效项目。",
      });
    }

    // Reserved actions for T08 (#9) seamless merge
    if (
      rawInput.action === "reconcile" ||
      rawInput.action === "retry_unsubmitted" ||
      rawInput.action === "redownload_artifact"
    ) {
      const handler = this.reservedHandlers.get(rawInput.action);
      if (handler) {
        // V17 (#37): Idempotent commandId replay guard across restarts & double-clicks
        const reservedCommandId = this.validateOptionalCommandId(rawInput.commandId);
        const targetType = rawInput.jobId?.trim() ? "job" : "project";
        const targetId = rawInput.jobId?.trim() || projectId;
        if (reservedCommandId) {
          const replay = this.lookupCommandReplayInTx(this.db.getConnection(), {
            commandId: reservedCommandId,
            projectId,
            targetType,
            targetId,
            action: rawInput.action,
          });
          if (replay) {
            const refreshedJob =
              targetType === "job"
                ? this.callbacks.loadJobDetail(projectId, targetId) ?? undefined
                : undefined;
            return {
              ...replay,
              idempotent: true,
              ...(refreshedJob ? { job: refreshedJob, jobs: [refreshedJob] } : {}),
              ...(refreshedJob?.flowRecoverySummary
                ? { flowRecoverySummary: refreshedJob.flowRecoverySummary }
                : replay.flowRecoverySummary
                  ? { flowRecoverySummary: replay.flowRecoverySummary }
                  : {}),
              message: `[幂等重放 · commandId=${sanitizeDisplayText(reservedCommandId, 48)}] ${replay.message}`,
            };
          }
        }
        const res = await handler({ ...rawInput, projectId }, actor);
        // Only persist replay tombstones for applied outcomes (or non-redownload checks) so
        // a failed transient redownload can be cleanly retried later by the user.
        if (reservedCommandId && (rawInput.action !== "redownload_artifact" || res.applied)) {
          this.db.runInTransaction((tx) => {
            this.recordControlCommandInTx(tx, {
              commandId: reservedCommandId,
              projectId,
              targetType,
              targetId,
              action: rawInput.action,
              actor,
              expectedVersion: res.previousVersion,
              resultingVersion: res.currentVersion,
              reason: rawInput.reason ?? `执行 ${rawInput.action}`,
              outcome: {
                ...res,
                jobs: undefined,
              },
              createdAt: this.clock().toISOString(),
            });
          });
        }
        return res;
      }
      throw new HubError({
        code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        message: `控制动作「${rawInput.action}」已为 T08（Issue #9 提交失联对账与中断恢复）预留扩展位，当前尚未启用。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "当前可执行 pause_project、resume_project、pause_job、resume_job、cancel_job、early_stop_runtime。",
      });
    }

    const commandId = this.validateOptionalCommandId(rawInput.commandId);
    const expectedVersion = this.resolveExpectedVersion(rawInput);

    switch (rawInput.action) {
      case "pause_project":
        return this.handlePauseProject({
          projectId,
          projectAlias: project.alias,
          expectedVersion,
          commandId,
          reason: rawInput.reason,
          actor,
        });
      case "resume_project":
        return await this.handleResumeProject({
          projectId,
          projectAlias: project.alias,
          expectedVersion,
          commandId,
          reason: rawInput.reason,
          dispatchMode: rawInput.dispatchMode ?? "sync",
          simulation: rawInput.simulation,
          actor,
        });
      case "pause_job":
        return this.handlePauseJob({
          projectId,
          projectAlias: project.alias,
          jobId: this.requireJobId(rawInput.jobId, "pause_job"),
          expectedVersion,
          commandId,
          reason: rawInput.reason,
          actor,
        });
      case "resume_job":
        return await this.handleResumeJob({
          projectId,
          projectAlias: project.alias,
          jobId: this.requireJobId(rawInput.jobId, "resume_job"),
          expectedVersion,
          commandId,
          reason: rawInput.reason,
          dispatchMode: rawInput.dispatchMode ?? "sync",
          simulation: rawInput.simulation,
          actor,
        });
      case "cancel_job":
        return await this.handleCancelJob({
          projectId,
          projectAlias: project.alias,
          jobId: this.requireJobId(rawInput.jobId, "cancel_job"),
          expectedVersion,
          commandId,
          reason: rawInput.reason,
          actor,
        });
      case "early_stop_runtime":
        return await this.handleEarlyStopRuntime({
          projectId,
          projectAlias: project.alias,
          jobId: rawInput.jobId?.trim(),
          runtimeId: this.requireRuntimeId(rawInput.runtimeId),
          expectedVersion,
          commandId,
          reason: rawInput.reason,
          confirmedTargetRuntimeId: rawInput.confirmedTargetRuntimeId?.trim(),
          confirmUnsavedDataLoss: rawInput.confirmUnsavedDataLoss === true,
          actor,
        });
      // V10 (#30): Handled at HubService level where ColabStandaloneRuntimeDriver is mounted
      case "verify_release":
        throw new HubError({
          code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
          message: "核实释放结果（verify_release）需通过 HubService 入口调用。",
          retryable: false,
          possibleCharge: true,
          nextAction: "请通过 hub_control 工具调用 verify_release。",
        });
      // V12 (#32): Handled at HubService level where ColabRuntimeReuseDriver is mounted
      case "interrupt_job":
      case "restart_kernel":
        throw new HubError({
          code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
          message: `控制动作「${rawInput.action}」需通过 HubService 入口调用以核实 CLI 能力与实例归属。`,
          retryable: false,
          possibleCharge: true,
          nextAction: `请通过 hub_control 工具调用 ${rawInput.action}。`,
        });
    }
  }

  async handleHostExiting(
    rawReason = "宿主退出或 stdio 连接关闭",
    graceTimeoutMs = 5000,
  ): Promise<HostExitRecoverySummary> {
    const safeReason = sanitizeDisplayText(rawReason, 200);
    this.supervision.markHostExiting(safeReason);
    const nowIso = this.clock().toISOString();

    const pausedJobIds: string[] = [];

    // 1. Immediately halt ALL new step dispatch across all active jobs in DB
    this.db.runInTransaction((conn) => {
      const activeJobs = conn
        .prepare(
          `SELECT job_id, project_id, status FROM jobs WHERE status IN ('queued', 'running')`,
        )
        .all() as Array<{ job_id: string; project_id: string; status: JobStatus }>;

      for (const job of activeJobs) {
        pausedJobIds.push(job.job_id);
        const inFlightRow = conn
          .prepare(
            `SELECT COUNT(*) AS cnt FROM job_steps
             WHERE job_id = ? AND status IN ('submitting', 'running')`,
          )
          .get(job.job_id) as { cnt: number };
        const hasInFlight = Number(inFlightRow.cnt) > 0;

        conn
          .prepare(
            `UPDATE jobs
             SET pause_requested_at = COALESCE(pause_requested_at, ?),
                 pause_source = 'host_exiting',
                 pause_reason = ?,
                 status = CASE WHEN ? = 0 THEN 'paused' ELSE status END,
                 control_version = control_version + 1,
                 updated_at = ?
             WHERE job_id = ?`,
          )
          .run(nowIso, `宿主退出保护：${safeReason}`, hasInFlight ? 1 : 0, nowIso, job.job_id);

        if (!hasInFlight) {
          conn
            .prepare(
              `UPDATE job_steps
               SET status = 'paused',
                   blocked_reason = ?,
                   updated_at = ?
               WHERE job_id = ? AND status = 'queued'`,
            )
            .run(`宿主退出保护：已停止新步骤派发（${safeReason}）。`, nowIso, job.job_id);
        }

        this.appendJobLogInTx(conn, {
          jobId: job.job_id,
          projectId: job.project_id,
          level: "warn",
          category: "supervision",
          message: hasInFlight
            ? `收到宿主退出信号（${safeReason}）：已立即停止新步骤派发，优先等待在途步骤完成回收与结算。`
            : `收到宿主退出信号（${safeReason}）：已立即停止新步骤派发并将待执行步骤转入暂停。`,
          createdAt: nowIso,
        });
        this.db.appendProjectEventInTx(
          job.project_id,
          "host_exit_guard",
          `宿主退出保护触发：任务 ${job.job_id} 已停止新派发并优先执行在途回收。`,
          nowIso,
        );
      }

      if (activeJobs.length > 0) {
        this.db.bumpStateVersionInTx();
      }
    });

    // 2. Allow currently running in-flight loops to complete reclamation & settlement within bounded grace window
    await this.callbacks.awaitAllActiveLoops(graceTimeoutMs);

    // 3. Reclaim any still-running hub_owned runtimes explicitly if grace window expired
    let stoppedRuntimes = 0;
    const pendingReleaseRuntimeIds: string[] = [];

    const remainingRunningRuntimes = this.db
      .getConnection()
      .prepare(`SELECT * FROM job_runtimes WHERE status = 'running' AND ownership = 'hub_owned'`)
      .all() as unknown as StoredJobRuntimeRow[];

    for (const rt of remainingRunningRuntimes) {
      const stopOutcome = await this.completeScheduledRuntimeStop({
        jobId: rt.job_id,
        projectId: rt.project_id,
        stepId: rt.step_id,
        attemptId: rt.attempt_id,
        mode: "host_exiting",
        reason: `宿主退出优先回收（${safeReason}）`,
      });
      stoppedRuntimes += stopOutcome.stoppedCount;
      pendingReleaseRuntimeIds.push(...stopOutcome.pendingReleaseIds);
    }

    const statsRow = this.db
      .getConnection()
      .prepare(
        `SELECT COUNT(*) AS cnt FROM job_runtimes
         WHERE status IN ('stopped_scheduled', 'stopped_early') AND updated_at >= ?`,
      )
      .get(nowIso) as { cnt: number };
    const totalStopped = Math.max(stoppedRuntimes, Number(statsRow.cnt));

    const settledRow = this.db
      .getConnection()
      .prepare(
        `SELECT COUNT(*) AS cnt FROM step_attempts
         WHERE finished_at IS NOT NULL AND finished_at >= ?`,
      )
      .get(nowIso) as { cnt: number };

    return {
      hostExiting: true,
      newDispatchBlocked: true,
      reason: safeReason,
      reclaimedInFlightSteps: Number(settledRow.cnt),
      stoppedRuntimes: totalStopped,
      pausedJobIds,
      pendingReleaseRuntimeIds,
    };
  }

  private handlePauseProject(params: {
    projectId: string;
    projectAlias: string;
    expectedVersion: number;
    commandId?: string;
    reason?: string;
    actor: HubControlActor;
  }): HubControlResult {
    const nowIso = this.clock().toISOString();
    const safeReason = sanitizeDisplayText(
      params.reason ?? "用户/Agent 暂停本项目新派发（已在途步骤将继续受监管回收与结算）。",
      200,
    );

    return this.db.runInTransaction((conn) => {
      if (params.commandId) {
        const replayed = this.lookupCommandReplayInTx(conn, {
          commandId: params.commandId,
          projectId: params.projectId,
          targetType: "project",
          targetId: params.projectId,
          action: "pause_project",
        });
        if (replayed) {
          return {
            ...replayed,
            idempotent: true,
            applied: false,
            projectControl: this.getProjectControl(params.projectId),
          };
        }
      }

      const row = this.ensureProjectControlRowInTx(conn, params.projectId, nowIso);
      const currentVersion = Number(row.control_version);
      this.assertExpectedVersion(params.expectedVersion, currentVersion, "项目调度控制");

      const inFlightStepIds = this.listProjectInFlightStepIdsInTx(conn, params.projectId);
      // V07 (#27): Also report running runtimes honestly on project pause
      const runningProjectRuntimes = conn
        .prepare(
          `SELECT session_name FROM job_runtimes WHERE project_id = ? AND status = 'running'`,
        )
        .all(params.projectId) as Array<{ session_name: string }>;
      const hasActiveWork = inFlightStepIds.length > 0 || runningProjectRuntimes.length > 0;
      const inFlightNotice: InFlightControlNotice = {
        hasInFlightSteps: hasActiveWork,
        inFlightStepIds,
        possibleCharge: hasActiveWork,
        nonCancellableStepIds: [],
        unconfirmedCancelStepIds: [],
        warningMessage: hasActiveWork
          ? `已停止本项目新派发（不会停机或中断运行中步骤）；当前${
              inFlightStepIds.length > 0
                ? `有 ${inFlightStepIds.length} 个已在途步骤（${inFlightStepIds.join("、")}）`
                : ""
            }${
              inFlightStepIds.length > 0 && runningProjectRuntimes.length > 0 ? "、" : ""
            }${
              runningProjectRuntimes.length > 0
                ? `有 ${runningProjectRuntimes.length} 个运行中实例（${runningProjectRuntimes
                    .map((r) => r.session_name)
                    .join("、")}）未停机`
                : ""
            }仍可能产生消耗并继续受监管回收与结算。`
          : "已停止本项目新派发；当前无在途执行步骤或运行中实例。",
      };

      // Idempotent repeat when already paused at current version
      if (Boolean(row.dispatch_paused)) {
        const result: HubControlResult = {
          action: "pause_project",
          targetType: "project",
          targetId: params.projectId,
          projectId: params.projectId,
          projectAlias: params.projectAlias,
          applied: false,
          idempotent: true,
          previousVersion: currentVersion,
          currentVersion,
          message: `项目「${params.projectAlias}」已处于暂停新派发状态（幂等处理，未重复触发副作用）。${inFlightNotice.warningMessage}`,
          possibleCharge: inFlightNotice.possibleCharge,
          inFlightNotice,
          projectControl: this.mapProjectControlRow(row),
        };
        if (params.commandId) {
          this.recordControlCommandInTx(conn, {
            commandId: params.commandId,
            projectId: params.projectId,
            targetType: "project",
            targetId: params.projectId,
            action: "pause_project",
            actor: params.actor,
            expectedVersion: params.expectedVersion,
            resultingVersion: currentVersion,
            reason: safeReason,
            outcome: result,
            createdAt: nowIso,
          });
        }
        return result;
      }

      const nextVersion = currentVersion + 1;
      conn
        .prepare(
          `UPDATE project_dispatch_controls
           SET control_version = ?,
               dispatch_paused = 1,
               pause_reason = ?,
               paused_by = ?,
               paused_at = ?,
               updated_at = ?
           WHERE project_id = ?`,
        )
        .run(nextVersion, safeReason, params.actor, nowIso, nowIso, params.projectId);

      // Mark active running/queued jobs in this project as project-paused (without aborting in-flight steps!)
      const activeJobs = conn
        .prepare(
          `SELECT job_id, pause_requested_at FROM jobs
           WHERE project_id = ? AND status IN ('queued', 'running')`,
        )
        .all(params.projectId) as Array<{ job_id: string; pause_requested_at: string | null }>;

      for (const job of activeJobs) {
        if (job.pause_requested_at !== null) {
          continue; // Preserve explicit per-job manual pause source
        }
        const jobInFlight = conn
          .prepare(
            `SELECT step_id FROM job_steps
             WHERE job_id = ? AND status IN ('submitting', 'running')`,
          )
          .all(job.job_id) as Array<{ step_id: string }>;

        conn
          .prepare(
            `UPDATE jobs
             SET pause_requested_at = ?,
                 pause_source = 'project',
                 pause_reason = ?,
                 status = CASE WHEN ? = 0 THEN 'paused' ELSE status END,
                 control_version = control_version + 1,
                 updated_at = ?
             WHERE job_id = ?`,
          )
          .run(nowIso, safeReason, jobInFlight.length, nowIso, job.job_id);

        if (jobInFlight.length === 0) {
          conn
            .prepare(
              `UPDATE job_steps
               SET status = 'paused',
                   blocked_reason = ?,
                   updated_at = ?
               WHERE job_id = ? AND status = 'queued'`,
            )
            .run(`项目已暂停新派发：${safeReason}`, nowIso, job.job_id);
        }

        this.appendJobLogInTx(conn, {
          jobId: job.job_id,
          projectId: params.projectId,
          level: "warn",
          category: "control",
          message:
            jobInFlight.length > 0
              ? `项目已暂停新派发：已阻止后续步骤派发；已在途步骤（${jobInFlight
                  .map((s) => s.step_id)
                  .join("、")}）将继续受监管回收与结算。`
              : `项目已暂停新派发：任务已转入暂停状态，未派发后续步骤。`,
          createdAt: nowIso,
        });
      }

      this.db.appendProjectEventInTx(
        params.projectId,
        "project_dispatch_paused",
        `项目「${params.projectAlias}」已暂停新派发（控制 v${nextVersion}；${inFlightNotice.warningMessage}）。`,
        nowIso,
      );
      this.db.bumpStateVersionInTx();

      const updatedControl = this.mapProjectControlRow(
        conn
          .prepare("SELECT * FROM project_dispatch_controls WHERE project_id = ?")
          .get(params.projectId) as unknown as StoredProjectControlRow,
      );

      const result: HubControlResult = {
        action: "pause_project",
        targetType: "project",
        targetId: params.projectId,
        projectId: params.projectId,
        projectAlias: params.projectAlias,
        applied: true,
        idempotent: false,
        previousVersion: currentVersion,
        currentVersion: nextVersion,
        message: `已暂停项目「${params.projectAlias}」的新派发（控制 v${nextVersion}）。${inFlightNotice.warningMessage}`,
        possibleCharge: inFlightNotice.possibleCharge,
        inFlightNotice,
        projectControl: updatedControl,
      };

      if (params.commandId) {
        this.recordControlCommandInTx(conn, {
          commandId: params.commandId,
          projectId: params.projectId,
          targetType: "project",
          targetId: params.projectId,
          action: "pause_project",
          actor: params.actor,
          expectedVersion: params.expectedVersion,
          resultingVersion: nextVersion,
          reason: safeReason,
          outcome: result,
          createdAt: nowIso,
        });
      }

      return result;
    });
  }

  private async handleResumeProject(params: {
    projectId: string;
    projectAlias: string;
    expectedVersion: number;
    commandId?: string;
    reason?: string;
    dispatchMode: DispatchMode;
    simulation?: SubmitSimulationOptions;
    actor: HubControlActor;
  }): Promise<HubControlResult> {
    const nowIso = this.clock().toISOString();
    const safeReason = sanitizeDisplayText(
      params.reason ?? "恢复本项目派发并在继续前重新核验授权、报价与预算。",
      200,
    );

    const txOutcome = this.db.runInTransaction<{
      replayed?: HubControlResult;
      idempotentResult?: HubControlResult;
      previousVersion: number;
      nextVersion: number;
      projectControl: ProjectDispatchControlView;
      jobsToResume: string[];
      stillManuallyPausedJobIds: string[];
    }>((conn) => {
      if (params.commandId) {
        const replayed = this.lookupCommandReplayInTx(conn, {
          commandId: params.commandId,
          projectId: params.projectId,
          targetType: "project",
          targetId: params.projectId,
          action: "resume_project",
        });
        if (replayed) {
          return {
            replayed: {
              ...replayed,
              idempotent: true,
              applied: false,
              projectControl: this.getProjectControl(params.projectId),
            },
            previousVersion: replayed.previousVersion,
            nextVersion: replayed.currentVersion,
            projectControl: this.getProjectControl(params.projectId),
            jobsToResume: [],
            stillManuallyPausedJobIds: [],
          };
        }
      }

      const row = this.ensureProjectControlRowInTx(conn, params.projectId, nowIso);
      const currentVersion = Number(row.control_version);
      this.assertExpectedVersion(params.expectedVersion, currentVersion, "项目调度控制");

      if (!Boolean(row.dispatch_paused)) {
        const mapped = this.mapProjectControlRow(row);
        const idempResult: HubControlResult = {
          action: "resume_project",
          targetType: "project",
          targetId: params.projectId,
          projectId: params.projectId,
          projectAlias: params.projectAlias,
          applied: false,
          idempotent: true,
          previousVersion: currentVersion,
          currentVersion,
          message: `项目「${params.projectAlias}」当前未处于暂停状态（幂等处理，未重复触发副作用）。`,
          possibleCharge: false,
          projectControl: mapped,
          resumedJobIds: [],
          blockedOnResumeJobIds: [],
        };
        if (params.commandId) {
          this.recordControlCommandInTx(conn, {
            commandId: params.commandId,
            projectId: params.projectId,
            targetType: "project",
            targetId: params.projectId,
            action: "resume_project",
            actor: params.actor,
            expectedVersion: params.expectedVersion,
            resultingVersion: currentVersion,
            reason: safeReason,
            outcome: idempResult,
            createdAt: nowIso,
          });
        }
        return {
          idempotentResult: idempResult,
          previousVersion: currentVersion,
          nextVersion: currentVersion,
          projectControl: mapped,
          jobsToResume: [],
          stillManuallyPausedJobIds: [],
        };
      }

      // Host-exit & supervision checks before lifting project pause
      this.supervision.assertCanDispatch({ actionLabel: "恢复项目派发" });

      const projectPausedJobs = conn
        .prepare(
          `SELECT job_id, unattended_long_task, simulation_options_json
           FROM jobs
           WHERE project_id = ?
             AND pause_source = 'project'
             AND status IN ('paused', 'running')
           ORDER BY created_at ASC`,
        )
        .all(params.projectId) as Array<{
        job_id: string;
        unattended_long_task: number;
        simulation_options_json: string | null;
      }>;

      for (const j of projectPausedJobs) {
        if (Boolean(j.unattended_long_task)) {
          this.supervision.assertCanDispatch({
            explicitUnattendedLongTask: true,
            actionLabel: `恢复无人值守长任务 ${j.job_id}`,
          });
        }
      }

      const manuallyPausedJobs = conn
        .prepare(
          `SELECT job_id FROM jobs
           WHERE project_id = ? AND status = 'paused' AND pause_source = 'job'`,
        )
        .all(params.projectId) as Array<{ job_id: string }>;

      const nextVersion = currentVersion + 1;
      conn
        .prepare(
          `UPDATE project_dispatch_controls
           SET control_version = ?,
               dispatch_paused = 0,
               pause_reason = NULL,
               resumed_at = ?,
               updated_at = ?
           WHERE project_id = ?`,
        )
        .run(nextVersion, nowIso, nowIso, params.projectId);

      const jobsToResume: string[] = [];
      for (const j of projectPausedJobs) {
        jobsToResume.push(j.job_id);
        const mergedSim = mergeSimulationOptions(
          safeJsonParse<SubmitSimulationOptions | undefined>(j.simulation_options_json, undefined),
          params.simulation,
        );
        conn
          .prepare(
            `UPDATE jobs
             SET status = 'running',
                 pause_requested_at = NULL,
                 pause_source = NULL,
                 pause_reason = NULL,
                 simulation_options_json = ?,
                 control_version = control_version + 1,
                 updated_at = ?
             WHERE job_id = ?`,
          )
          .run(mergedSim ? JSON.stringify(mergedSim) : null, nowIso, j.job_id);
        conn
          .prepare(
            `UPDATE job_steps
             SET status = 'queued',
                 blocked_reason = NULL,
                 updated_at = ?
             WHERE job_id = ? AND status = 'paused'`,
          )
          .run(nowIso, j.job_id);
        this.appendJobLogInTx(conn, {
          jobId: j.job_id,
          projectId: params.projectId,
          level: "info",
          category: "control",
          message: "项目已恢复派发：即将重新完整核验授权、账号、最新实时报价与预算后继续执行。",
          createdAt: nowIso,
        });
      }

      this.db.appendProjectEventInTx(
        params.projectId,
        "project_dispatch_resumed",
        `项目「${params.projectAlias}」已恢复派发（控制 v${nextVersion}，待重核恢复 ${jobsToResume.length} 项任务）。`,
        nowIso,
      );
      this.db.bumpStateVersionInTx();

      const updatedControl = this.mapProjectControlRow(
        conn
          .prepare("SELECT * FROM project_dispatch_controls WHERE project_id = ?")
          .get(params.projectId) as unknown as StoredProjectControlRow,
      );

      return {
        previousVersion: currentVersion,
        nextVersion,
        projectControl: updatedControl,
        jobsToResume,
        stillManuallyPausedJobIds: manuallyPausedJobs.map((j) => j.job_id),
      };
    });

    if (txOutcome.replayed) {
      return txOutcome.replayed;
    }
    if (txOutcome.idempotentResult) {
      return txOutcome.idempotentResult;
    }

    // Resume project-paused jobs through the full pre-dispatch recheck loop!
    const blockedOnResumeJobIds: string[] = [];
    for (const jobId of txOutcome.jobsToResume) {
      if (!this.callbacks.hasActiveJobLoop(jobId)) {
        await this.callbacks.startOrResumeJobLoop(jobId, params.dispatchMode);
      }
      const latest = this.callbacks.loadJobDetail(params.projectId, jobId);
      if (latest && latest.status === "blocked") {
        blockedOnResumeJobIds.push(jobId);
      }
    }

    const manualPauseNote =
      txOutcome.stillManuallyPausedJobIds.length > 0
        ? `（另有 ${txOutcome.stillManuallyPausedJobIds.length} 项单任务手动暂停任务保持暂停，需单独恢复。）`
        : "";
    const blockedNote =
      blockedOnResumeJobIds.length > 0
        ? `其中 ${blockedOnResumeJobIds.length} 项任务在恢复前重核被阻塞条件拦截（${blockedOnResumeJobIds.join(
            "、",
          )}）。`
        : "";

    const finalResult: HubControlResult = {
      action: "resume_project",
      targetType: "project",
      targetId: params.projectId,
      projectId: params.projectId,
      projectAlias: params.projectAlias,
      applied: true,
      idempotent: false,
      previousVersion: txOutcome.previousVersion,
      currentVersion: txOutcome.nextVersion,
      message: `已恢复项目「${params.projectAlias}」的派发开关（控制 v${txOutcome.nextVersion}），已触发 ${txOutcome.jobsToResume.length} 项任务的恢复前完整核验。${blockedNote}${manualPauseNote}`,
      possibleCharge: false,
      projectControl: this.getProjectControl(params.projectId),
      resumedJobIds: txOutcome.jobsToResume,
      blockedOnResumeJobIds,
    };

    if (params.commandId) {
      this.db.runInTransaction((conn) => {
        this.recordControlCommandInTx(conn, {
          commandId: params.commandId!,
          projectId: params.projectId,
          targetType: "project",
          targetId: params.projectId,
          action: "resume_project",
          actor: params.actor,
          expectedVersion: params.expectedVersion,
          resultingVersion: txOutcome.nextVersion,
          reason: safeReason,
          outcome: finalResult,
          createdAt: this.clock().toISOString(),
        });
      });
    }

    return finalResult;
  }

  private handlePauseJob(params: {
    projectId: string;
    projectAlias: string;
    jobId: string;
    expectedVersion: number;
    commandId?: string;
    reason?: string;
    actor: HubControlActor;
  }): HubControlResult {
    const nowIso = this.clock().toISOString();
    const safeReason = sanitizeDisplayText(
      params.reason ?? "用户/Agent 暂停后续步骤派发（已在途步骤将继续受监管回收与结算）。",
      200,
    );

    return this.db.runInTransaction((conn) => {
      if (params.commandId) {
        const replayed = this.lookupCommandReplayInTx(conn, {
          commandId: params.commandId,
          projectId: params.projectId,
          targetType: "job",
          targetId: params.jobId,
          action: "pause_job",
        });
        if (replayed) {
          return {
            ...replayed,
            idempotent: true,
            applied: false,
            projectControl: this.getProjectControl(params.projectId),
            job: this.callbacks.loadJobDetail(params.projectId, params.jobId) ?? replayed.job,
          };
        }
      }

      const jobRow = this.loadJobControlRowInTx(conn, params.projectId, params.jobId);
      const currentVersion = Number(jobRow.control_version);
      this.assertExpectedVersion(params.expectedVersion, currentVersion, `任务 ${params.jobId}`);

      if (
        jobRow.status === "completed" ||
        jobRow.status === "cancelled" ||
        jobRow.status === "failed"
      ) {
        throw new HubError({
          code: HUB_ERROR_CODES.POLICY_CONFLICT,
          message: `任务 ${params.jobId} 当前已处于终态（${jobRow.status}），无法执行暂停。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请刷新任务列表核对最新状态。",
        });
      }

      const inFlightStepIds = this.listJobInFlightStepIdsInTx(conn, params.jobId);
      // V07 (#27): Also report running runtimes honestly on job pause
      const runningJobRuntimes = conn
        .prepare(
          `SELECT session_name FROM job_runtimes WHERE job_id = ? AND status = 'running'`,
        )
        .all(params.jobId) as Array<{ session_name: string }>;
      const hasActiveWork = inFlightStepIds.length > 0 || runningJobRuntimes.length > 0;
      const inFlightNotice: InFlightControlNotice = {
        hasInFlightSteps: hasActiveWork,
        inFlightStepIds,
        possibleCharge: hasActiveWork,
        nonCancellableStepIds: [],
        unconfirmedCancelStepIds: [],
        warningMessage: hasActiveWork
          ? `已停止新派发（暂停不会中断运行中步骤或停机）；${
              inFlightStepIds.length > 0
                ? `已在途步骤（${inFlightStepIds.join("、")}）`
                : ""
            }${inFlightStepIds.length > 0 && runningJobRuntimes.length > 0 ? "、" : ""}${
              runningJobRuntimes.length > 0
                ? `运行中实例（${runningJobRuntimes.map((r) => r.session_name).join("、")}）未停机`
                : ""
            }仍可能产生消耗并继续受监管回收与结算。`
          : "已停止后续步骤派发；当前无在途步骤或运行中实例。",
      };

      // Idempotent duplicate click when already paused or pause already requested at current version
      if (jobRow.status === "paused" || jobRow.pause_requested_at !== null) {
        const loadedJob = this.callbacks.loadJobDetail(params.projectId, params.jobId)!;
        const idempResult: HubControlResult = {
          action: "pause_job",
          targetType: "job",
          targetId: params.jobId,
          projectId: params.projectId,
          projectAlias: params.projectAlias,
          applied: false,
          idempotent: true,
          previousVersion: currentVersion,
          currentVersion,
          message: `任务 ${params.jobId} 已处于暂停状态（幂等处理，未重复触发副作用）。${inFlightNotice.warningMessage}`,
          possibleCharge: inFlightNotice.possibleCharge,
          inFlightNotice,
          projectControl: this.getProjectControl(params.projectId),
          job: loadedJob,
        };
        if (params.commandId) {
          this.recordControlCommandInTx(conn, {
            commandId: params.commandId,
            projectId: params.projectId,
            targetType: "job",
            targetId: params.jobId,
            action: "pause_job",
            actor: params.actor,
            expectedVersion: params.expectedVersion,
            resultingVersion: currentVersion,
            reason: safeReason,
            outcome: idempResult,
            createdAt: nowIso,
          });
        }
        return idempResult;
      }

      const nextVersion = currentVersion + 1;
      const shouldTransitionPausedImmediately = inFlightStepIds.length === 0;

      conn
        .prepare(
          `UPDATE jobs
           SET pause_requested_at = ?,
               pause_source = 'job',
               pause_reason = ?,
               status = CASE WHEN ? = 1 THEN 'paused' ELSE status END,
               control_version = ?,
               updated_at = ?
           WHERE job_id = ?`,
        )
        .run(
          nowIso,
          safeReason,
          shouldTransitionPausedImmediately ? 1 : 0,
          nextVersion,
          nowIso,
          params.jobId,
        );

      if (shouldTransitionPausedImmediately) {
        conn
          .prepare(
            `UPDATE job_steps
             SET status = 'paused',
                 blocked_reason = ?,
                 updated_at = ?
             WHERE job_id = ? AND status = 'queued'`,
          )
          .run(`任务已暂停：${safeReason}`, nowIso, params.jobId);
      }

      this.appendJobLogInTx(conn, {
        jobId: params.jobId,
        projectId: params.projectId,
        level: inFlightStepIds.length > 0 ? "warn" : "info",
        category: "control",
        message: `收到来自 ${params.actor === "panel" ? "右侧栏" : "对话"} 的暂停指令（控制 v${nextVersion}）：${
          inFlightNotice.warningMessage
        }`,
        createdAt: nowIso,
      });

      this.db.appendProjectEventInTx(
        params.projectId,
        "job_paused",
        `任务 ${params.jobId} 已暂停新派发（控制 v${nextVersion}；${inFlightNotice.warningMessage}）。`,
        nowIso,
      );
      this.db.bumpStateVersionInTx();

      const updatedJob = this.callbacks.loadJobDetail(params.projectId, params.jobId)!;
      const result: HubControlResult = {
        action: "pause_job",
        targetType: "job",
        targetId: params.jobId,
        projectId: params.projectId,
        projectAlias: params.projectAlias,
        applied: true,
        idempotent: false,
        previousVersion: currentVersion,
        currentVersion: nextVersion,
        message: `已暂停任务 ${params.jobId} 的后续步骤派发（控制 v${nextVersion}）。${inFlightNotice.warningMessage}`,
        possibleCharge: inFlightNotice.possibleCharge,
        inFlightNotice,
        projectControl: this.getProjectControl(params.projectId),
        job: updatedJob,
      };

      if (params.commandId) {
        this.recordControlCommandInTx(conn, {
          commandId: params.commandId,
          projectId: params.projectId,
          targetType: "job",
          targetId: params.jobId,
          action: "pause_job",
          actor: params.actor,
          expectedVersion: params.expectedVersion,
          resultingVersion: nextVersion,
          reason: safeReason,
          outcome: result,
          createdAt: nowIso,
        });
      }

      return result;
    });
  }

  private async handleResumeJob(params: {
    projectId: string;
    projectAlias: string;
    jobId: string;
    expectedVersion: number;
    commandId?: string;
    reason?: string;
    dispatchMode: DispatchMode;
    simulation?: SubmitSimulationOptions;
    actor: HubControlActor;
  }): Promise<HubControlResult> {
    const nowIso = this.clock().toISOString();
    const safeReason = sanitizeDisplayText(
      params.reason ?? "用户/Agent 请求恢复任务，并在继续前重新核验授权、报价与预算。",
      200,
    );

    const txOutcome = this.db.runInTransaction<{
      replayed?: HubControlResult;
      idempotentResult?: HubControlResult;
      previousVersion: number;
      nextVersion: number;
      shouldStartLoop: boolean;
    }>((conn) => {
      if (params.commandId) {
        const replayed = this.lookupCommandReplayInTx(conn, {
          commandId: params.commandId,
          projectId: params.projectId,
          targetType: "job",
          targetId: params.jobId,
          action: "resume_job",
        });
        if (replayed) {
          return {
            replayed: {
              ...replayed,
              idempotent: true,
              applied: false,
              projectControl: this.getProjectControl(params.projectId),
              job: this.callbacks.loadJobDetail(params.projectId, params.jobId) ?? replayed.job,
            },
            previousVersion: replayed.previousVersion,
            nextVersion: replayed.currentVersion,
            shouldStartLoop: false,
          };
        }
      }

      const jobRow = this.loadJobControlRowInTx(conn, params.projectId, params.jobId);
      const currentVersion = Number(jobRow.control_version);
      this.assertExpectedVersion(params.expectedVersion, currentVersion, `任务 ${params.jobId}`);

      // Idempotent duplicate click if job is already actively running and not paused
      if (jobRow.status === "running" && jobRow.pause_requested_at === null) {
        const loadedJob = this.callbacks.loadJobDetail(params.projectId, params.jobId)!;
        const idempResult: HubControlResult = {
          action: "resume_job",
          targetType: "job",
          targetId: params.jobId,
          projectId: params.projectId,
          projectAlias: params.projectAlias,
          applied: false,
          idempotent: true,
          previousVersion: currentVersion,
          currentVersion,
          message: `任务 ${params.jobId} 已在运行中（幂等处理，未重复派发）。`,
          possibleCharge: false,
          projectControl: this.getProjectControl(params.projectId),
          job: loadedJob,
        };
        if (params.commandId) {
          this.recordControlCommandInTx(conn, {
            commandId: params.commandId,
            projectId: params.projectId,
            targetType: "job",
            targetId: params.jobId,
            action: "resume_job",
            actor: params.actor,
            expectedVersion: params.expectedVersion,
            resultingVersion: currentVersion,
            reason: safeReason,
            outcome: idempResult,
            createdAt: nowIso,
          });
        }
        return {
          idempotentResult: idempResult,
          previousVersion: currentVersion,
          nextVersion: currentVersion,
          shouldStartLoop: false,
        };
      }

      if (
        jobRow.status === "completed" ||
        jobRow.status === "cancelled" ||
        jobRow.status === "failed"
      ) {
        throw new HubError({
          code: HUB_ERROR_CODES.POLICY_CONFLICT,
          message: `任务 ${params.jobId} 当前已处于终态（${jobRow.status}），无法恢复。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "如需再次执行，请重新通过 hub_plan 预检后提交新任务。",
        });
      }

      if (jobRow.status === "reconciling") {
        throw new HubError({
          code: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
          message: `任务 ${params.jobId} 存在待对账步骤，核清前禁止恢复派发后续步骤。`,
          retryable: false,
          possibleCharge: true,
          nextAction: "请先核对原远端任务与在途预留，确认状态后再继续。",
        });
      }

      if (jobRow.status === "waiting_handoff") {
        throw new HubError({
          code: HUB_ERROR_CODES.POLICY_CONFLICT,
          message: `任务 ${params.jobId} 正处于「等待网页接手」状态，禁止跳过人工步骤或自动提交网页。`,
          retryable: false,
          possibleCharge: false,
          nextAction:
            "请在普通 Playground 完成后通过 hub_handoff(import_result) 导入校验合格的结构化结果以自动触发后续步骤，或取消该任务。",
        });
      }

      // Check OTHER blocking conditions before clearing pause:
      // 1) Host exiting / Reliable supervision check
      this.supervision.assertCanDispatch({
        explicitUnattendedLongTask: Boolean(jobRow.unattended_long_task),
        actionLabel: `恢复任务 ${params.jobId}`,
      });

      // 2) Project-level dispatch pause must NOT be bypassed by single-job resume!
      const projectCtrl = this.ensureProjectControlRowInTx(conn, params.projectId, nowIso);
      if (Boolean(projectCtrl.dispatch_paused)) {
        throw new HubError({
          code: HUB_ERROR_CODES.POLICY_CONFLICT,
          message: `当前项目「${params.projectAlias}」处于「暂停新派发」状态，必须先恢复项目派发（resume_project）后再恢复单任务 ${params.jobId}。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请先在总览页或通过 hub_control(resume_project) 解除项目级暂停。",
        });
      }

      const nextVersion = currentVersion + 1;
      const mergedSim = mergeSimulationOptions(
        safeJsonParse<SubmitSimulationOptions | undefined>(jobRow.simulation_options_json, undefined),
        params.simulation,
      );

      conn
        .prepare(
          `UPDATE jobs
           SET status = 'running',
               pause_requested_at = NULL,
               pause_source = NULL,
               pause_reason = NULL,
               blocked_code = NULL,
               blocked_reason = NULL,
               blocked_step_id = NULL,
               next_action = NULL,
               finished_at = NULL,
               simulation_options_json = ?,
               control_version = ?,
               updated_at = ?
           WHERE job_id = ?`,
        )
        .run(
          mergedSim ? JSON.stringify(mergedSim) : null,
          nextVersion,
          nowIso,
          params.jobId,
        );

      conn
        .prepare(
          `UPDATE job_steps
           SET status = 'queued',
               blocked_code = NULL,
               blocked_reason = NULL,
               next_action = NULL,
               finished_at = NULL,
               updated_at = ?
           WHERE job_id = ? AND status IN ('paused', 'blocked', 'skipped_upstream')`,
        )
        .run(nowIso, params.jobId);

      this.appendJobLogInTx(conn, {
        jobId: params.jobId,
        projectId: params.projectId,
        level: "info",
        category: "control",
        message: `收到来自 ${params.actor === "panel" ? "右侧栏" : "对话"} 的恢复指令（控制 v${nextVersion}）：已解除手动暂停，派发下一步前将重新完整核验授权、账号、最新报价与剩余预算。`,
        createdAt: nowIso,
      });

      this.db.appendProjectEventInTx(
        params.projectId,
        "job_resumed",
        `任务 ${params.jobId} 已解除手动暂停并进入恢复前核验（控制 v${nextVersion}）。`,
        nowIso,
      );
      this.db.bumpStateVersionInTx();

      return {
        previousVersion: currentVersion,
        nextVersion,
        shouldStartLoop: !this.callbacks.hasActiveJobLoop(params.jobId),
      };
    });

    if (txOutcome.replayed) {
      return txOutcome.replayed;
    }
    if (txOutcome.idempotentResult) {
      return txOutcome.idempotentResult;
    }

    if (txOutcome.shouldStartLoop) {
      await this.callbacks.startOrResumeJobLoop(params.jobId, params.dispatchMode);
    }

    const latestJob = this.callbacks.loadJobDetail(params.projectId, params.jobId)!;
    const message =
      latestJob.status === "blocked"
        ? `已解除任务 ${params.jobId} 的手动暂停（控制 v${latestJob.controlVersion}），但恢复前完整核验发现阻塞 [${
            latestJob.blockedCode ?? "BLOCKED"
          }]：${latestJob.blockedReason ?? "未满足放行条件"}，已精准拦截未派发新步骤。`
        : latestJob.status === "completed"
          ? `任务 ${params.jobId} 恢复前完整核验通过，已继续执行并完成全部 ${latestJob.completedSteps}/${latestJob.totalSteps} 个步骤（控制 v${latestJob.controlVersion}）。`
          : `任务 ${params.jobId} 已解除暂停并恢复受监管调度（状态：${latestJob.statusLabel} · 控制 v${latestJob.controlVersion}）。`;

    const result: HubControlResult = {
      action: "resume_job",
      targetType: "job",
      targetId: params.jobId,
      projectId: params.projectId,
      projectAlias: params.projectAlias,
      applied: true,
      idempotent: false,
      previousVersion: txOutcome.previousVersion,
      currentVersion: latestJob.controlVersion,
      message,
      possibleCharge: false,
      projectControl: this.getProjectControl(params.projectId),
      job: latestJob,
      resumedJobIds: latestJob.status === "blocked" ? [] : [params.jobId],
      blockedOnResumeJobIds: latestJob.status === "blocked" ? [params.jobId] : [],
    };

    if (params.commandId) {
      this.db.runInTransaction((conn) => {
        this.recordControlCommandInTx(conn, {
          commandId: params.commandId!,
          projectId: params.projectId,
          targetType: "job",
          targetId: params.jobId,
          action: "resume_job",
          actor: params.actor,
          expectedVersion: params.expectedVersion,
          resultingVersion: latestJob.controlVersion,
          reason: safeReason,
          outcome: result,
          createdAt: this.clock().toISOString(),
        });
      });
    }

    return result;
  }

  private async handleCancelJob(params: {
    projectId: string;
    projectAlias: string;
    jobId: string;
    expectedVersion: number;
    commandId?: string;
    reason?: string;
    actor: HubControlActor;
  }): Promise<HubControlResult> {
    const nowIso = this.clock().toISOString();
    const safeReason = sanitizeDisplayText(
      params.reason ?? "用户/Agent 取消任务，阻止下游步骤并尝试终止可取消的在途操作。",
      200,
    );

    const prep = this.db.runInTransaction<{
      replayed?: HubControlResult;
      idempotentResult?: HubControlResult;
      previousVersion: number;
      nextVersion: number;
      unsubmittedAttemptsToRelease: Array<{ attemptId: string; stepId: string }>;
      inFlightSubmittedSteps: Array<{
        stepId: string;
        attemptId: string;
        remoteRef: string | null;
        spec: PlanStepInput;
        reservedCosts: StepUnitCostView[];
        simOverride?: StepSimulationOverride;
      }>;
    }>((conn) => {
      if (params.commandId) {
        const replayed = this.lookupCommandReplayInTx(conn, {
          commandId: params.commandId,
          projectId: params.projectId,
          targetType: "job",
          targetId: params.jobId,
          action: "cancel_job",
        });
        if (replayed) {
          return {
            replayed: {
              ...replayed,
              idempotent: true,
              applied: false,
              projectControl: this.getProjectControl(params.projectId),
              job: this.callbacks.loadJobDetail(params.projectId, params.jobId) ?? replayed.job,
            },
            previousVersion: replayed.previousVersion,
            nextVersion: replayed.currentVersion,
            unsubmittedAttemptsToRelease: [],
            inFlightSubmittedSteps: [],
          };
        }
      }

      const jobRow = this.loadJobControlRowInTx(conn, params.projectId, params.jobId);
      const currentVersion = Number(jobRow.control_version);
      this.assertExpectedVersion(params.expectedVersion, currentVersion, `任务 ${params.jobId}`);

      if (jobRow.status === "completed") {
        throw new HubError({
          code: HUB_ERROR_CODES.POLICY_CONFLICT,
          message: `任务 ${params.jobId} 已经完成，无法取消。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "已完成产物已归档，可通过 hub_artifacts 查看。",
        });
      }

      // Idempotent duplicate click when already cancelled or cancel already requested at current version
      if (jobRow.status === "cancelled" || jobRow.cancel_requested_at !== null) {
        const loadedJob = this.callbacks.loadJobDetail(params.projectId, params.jobId)!;
        const idempResult: HubControlResult = {
          action: "cancel_job",
          targetType: "job",
          targetId: params.jobId,
          projectId: params.projectId,
          projectAlias: params.projectAlias,
          applied: false,
          idempotent: true,
          previousVersion: currentVersion,
          currentVersion,
          message: `任务 ${params.jobId} 已取消或正在处理取消（幂等处理，未重复触发副作用）。`,
          possibleCharge: loadedJob.inFlightStepCount > 0,
          projectControl: this.getProjectControl(params.projectId),
          job: loadedJob,
        };
        if (params.commandId) {
          this.recordControlCommandInTx(conn, {
            commandId: params.commandId,
            projectId: params.projectId,
            targetType: "job",
            targetId: params.jobId,
            action: "cancel_job",
            actor: params.actor,
            expectedVersion: params.expectedVersion,
            resultingVersion: currentVersion,
            reason: safeReason,
            outcome: idempResult,
            createdAt: nowIso,
          });
        }
        return {
          idempotentResult: idempResult,
          previousVersion: currentVersion,
          nextVersion: currentVersion,
          unsubmittedAttemptsToRelease: [],
          inFlightSubmittedSteps: [],
        };
      }

      const nextVersion = currentVersion + 1;
      const simOptions = safeJsonParse<SubmitSimulationOptions | undefined>(
        jobRow.simulation_options_json,
        undefined,
      );

      conn
        .prepare(
          `UPDATE jobs
           SET cancel_requested_at = ?,
               cancel_reason = ?,
               pause_requested_at = NULL,
               pause_source = NULL,
               control_version = ?,
               updated_at = ?
           WHERE job_id = ?`,
        )
        .run(nowIso, safeReason, nextVersion, nowIso, params.jobId);

      // Immediately block ALL unstarted downstream steps (queued / paused)
      conn
        .prepare(
          `UPDATE job_steps
           SET status = 'cancelled',
               blocked_reason = ?,
               finished_at = ?,
               updated_at = ?
           WHERE job_id = ? AND status IN ('queued', 'paused')`,
        )
        .run(`任务已取消：已阻止下游步骤派发（${safeReason}）。`, nowIso, nowIso, params.jobId);

      const activeStepRows = conn
        .prepare(
          `SELECT step_id, title, platform, status, step_spec_json, remote_ref
           FROM job_steps
           WHERE job_id = ? AND status IN ('waiting_handoff', 'reserved', 'submitting', 'running', 'reconciling')
           ORDER BY step_order ASC`,
        )
        .all(params.jobId) as unknown as StoredStepForControlRow[];

      const unsubmittedAttemptsToRelease: Array<{ attemptId: string; stepId: string }> = [];
      const inFlightSubmittedSteps: Array<{
        stepId: string;
        attemptId: string;
        remoteRef: string | null;
        spec: PlanStepInput;
        reservedCosts: StepUnitCostView[];
        simOverride?: StepSimulationOverride;
      }> = [];

      for (const s of activeStepRows) {
        const latestAttempt = conn
          .prepare(
            `SELECT attempt_id, step_id, status, submission_state, remote_ref, quoted_costs_json
             FROM step_attempts
             WHERE job_id = ? AND step_id = ?
             ORDER BY attempt_no DESC LIMIT 1`,
          )
          .get(params.jobId, s.step_id) as StoredAttemptForControlRow | undefined;

        if (!latestAttempt) {
          conn
            .prepare(
              `UPDATE job_steps SET status = 'cancelled', blocked_reason = ?, finished_at = ?, updated_at = ?
               WHERE job_id = ? AND step_id = ?`,
            )
            .run(`任务已取消：${safeReason}`, nowIso, nowIso, params.jobId, s.step_id);
          continue;
        }

        if (latestAttempt.submission_state === "not_submitted") {
          unsubmittedAttemptsToRelease.push({
            attemptId: latestAttempt.attempt_id,
            stepId: s.step_id,
          });
        } else {
          const spec = safeJsonParse<PlanStepInput>(s.step_spec_json, {
            stepId: s.step_id,
            title: s.title,
            platform: s.platform,
            action: "flow:generate_image",
          });
          inFlightSubmittedSteps.push({
            stepId: s.step_id,
            attemptId: latestAttempt.attempt_id,
            remoteRef: latestAttempt.remote_ref ?? s.remote_ref,
            spec,
            reservedCosts: safeJsonParse<StepUnitCostView[]>(latestAttempt.quoted_costs_json, []),
            simOverride: simOptions?.stepOverrides?.[s.step_id],
          });
        }
      }

      this.appendJobLogInTx(conn, {
        jobId: params.jobId,
        projectId: params.projectId,
        level: "warn",
        category: "control",
        message: `收到来自 ${params.actor === "panel" ? "右侧栏" : "对话"} 的取消指令（控制 v${nextVersion}）：已阻止所有未提交下游步骤。`,
        createdAt: nowIso,
      });
      this.db.bumpStateVersionInTx();

      return {
        previousVersion: currentVersion,
        nextVersion,
        unsubmittedAttemptsToRelease,
        inFlightSubmittedSteps,
      };
    });

    if (prep.replayed) {
      return prep.replayed;
    }
    if (prep.idempotentResult) {
      return prep.idempotentResult;
    }

    // 1. Safely release confirmed-unsubmitted reserved attempts & abort pre-submit waits
    for (const unsub of prep.unsubmittedAttemptsToRelease) {
      const handle = this.callbacks.getActiveStepHandle(params.jobId);
      if (handle && handle.stepId === unsub.stepId && handle.attemptId === unsub.attemptId) {
        handle.controller.abort({ kind: "cancelled", reason: safeReason, confirmed: true, possibleCharge: false });
      }
      try {
        this.callbacks.releaseUnsubmittedAttempt({
          attemptId: unsub.attemptId,
          reason: `任务已取消（确认尚未提交，安全退回预留）：${safeReason}`,
          errorCode: HUB_ERROR_CODES.POLICY_CONFLICT,
          nextAction: "预留已全额退回，未产生任何远端消耗。",
        });
      } catch {
        // Might have already been released by abort handler; ignore idempotently.
      }
      this.callbacks.onHandoffStepCancelled?.(
        params.projectId,
        params.jobId,
        unsub.stepId,
        safeReason,
      );
      this.db.runInTransaction((conn) => {
        conn
          .prepare(
            `UPDATE job_steps
             SET status = 'cancelled',
                 blocked_reason = ?,
                 finished_at = COALESCE(finished_at, ?),
                 updated_at = ?
             WHERE job_id = ? AND step_id = ?`,
          )
          .run(
            `任务已取消（确认未提交，已退回预留）：${safeReason}`,
            nowIso,
            nowIso,
            params.jobId,
            unsub.stepId,
          );
        this.appendJobLogInTx(conn, {
          jobId: params.jobId,
          projectId: params.projectId,
          stepId: unsub.stepId,
          level: "info",
          category: "control",
          message: `步骤 ${unsub.stepId} 确认尚未向远端提交，已取消并全额退回预留。`,
          createdAt: this.clock().toISOString(),
        });
        this.db.bumpStateVersionInTx();
      });
    }

    // 2. For in-flight submitted steps, attempt driver cancellation & handle non-cancellable / unconfirmed cases explicitly
    const nonCancellableStepIds: string[] = [];
    const unconfirmedCancelStepIds: string[] = [];
    const reconcilingStepIds: string[] = [];
    const cancelDetailMessages: string[] = [];
    let anyPossibleCharge = false;

    for (const active of prep.inFlightSubmittedSteps) {
      const cancelRes = this.driver.cancelStep
        ? await this.driver.cancelStep({
            jobId: params.jobId,
            projectId: params.projectId,
            stepId: active.stepId,
            attemptId: active.attemptId,
            remoteRef: active.remoteRef,
            step: active.spec,
            reservedCosts: active.reservedCosts,
            reason: safeReason,
            simulationOverride: active.simOverride,
          })
        : {
            attempted: false,
            cancellable: false,
            confirmed: false,
            possibleCharge: true,
            message: `步骤「${active.spec.title}」已提交且当前驱动不支持中途取消，已阻止后续步骤，但该已提交操作仍可能产生扣用。`,
          };

      if (cancelRes.possibleCharge) {
        anyPossibleCharge = true;
      }
      cancelDetailMessages.push(cancelRes.message);

      if (cancelRes.cancellable && cancelRes.confirmed) {
        // Stop any running hub_owned runtime owned by this step
        await this.completeScheduledRuntimeStop({
          jobId: params.jobId,
          projectId: params.projectId,
          stepId: active.stepId,
          attemptId: active.attemptId,
          mode: "scheduled",
          reason: `随任务取消回收自建实例：${safeReason}`,
          simulationOverride: active.simOverride,
        });

        // Abort in-flight driver wait if running in this process
        const handle = this.callbacks.getActiveStepHandle(params.jobId);
        if (handle && handle.stepId === active.stepId && handle.attemptId === active.attemptId) {
          handle.controller.abort({
            kind: "cancelled",
            reason: cancelRes.message,
            confirmed: true,
            possibleCharge: cancelRes.possibleCharge,
            actualCosts: cancelRes.actualCosts,
          });
        }

        // Settle incurred cost once (idempotent if loop also receives abort)
        if (
          cancelRes.alreadyCompletedRemotely &&
          cancelRes.artifacts &&
          cancelRes.artifacts.length > 0 &&
          this.callbacks.persistAndMaterializeStepArtifacts
        ) {
          const artNowIso = this.clock().toISOString();
          const artResult = this.callbacks.persistAndMaterializeStepArtifacts({
            jobId: params.jobId,
            stepId: active.stepId,
            attemptId: active.attemptId,
            projectId: params.projectId,
            platform: active.spec.platform,
            remoteRef: active.remoteRef ?? `remote_${active.attemptId.slice(-8)}`,
            artifacts: cancelRes.artifacts,
            nowIso: artNowIso,
          });
          if (!artResult.allVerified) {
            reconcilingStepIds.push(active.stepId);
          }
          if (cancelRes.actualCosts && cancelRes.actualCosts.length > 0) {
            try {
              this.callbacks.settleAttemptOnce({
                attemptId: active.attemptId,
                actualCosts: cancelRes.actualCosts,
                remoteRef: active.remoteRef,
                summary: cancelRes.message,
                settlementSource: cancelRes.settlementSource ?? "platform_verified",
                markStepStatus: artResult.allVerified ? "completed" : "reconciling",
                markAttemptStatus: "succeeded",
                errorCode: artResult.allVerified ? null : HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
                errorMessage: artResult.allVerified ? null : artResult.firstError,
                nextAction: artResult.allVerified
                  ? "远端原任务在取消前已完成扣用，已归档原产物并阻止后续步骤。"
                  : "原视频已完成扣用但本地校验失败，请调用 redownload_artifact 仅补下载原视频（重生成 = 0）。",
                skipArtifactInsert: true,
              });
            } catch {
              // Already settled idempotently.
            }
          }
        } else if (cancelRes.actualCosts && cancelRes.actualCosts.length > 0) {
          try {
            this.callbacks.settleAttemptOnce({
              attemptId: active.attemptId,
              actualCosts: cancelRes.actualCosts,
              remoteRef: active.remoteRef,
              summary: cancelRes.message,
              settlementSource: cancelRes.settlementSource,
              markStepStatus: "cancelled",
              markAttemptStatus: "failed_after_submit",
              errorMessage: cancelRes.message,
              nextAction: "已终止可取消远端步骤并核对已发生消耗，后续步骤已阻止。",
            });
          } catch {
            // Already settled idempotently.
          }
        } else {
          this.db.runInTransaction((conn) => {
            conn
              .prepare(
                `UPDATE job_steps
                 SET status = 'cancelled',
                     blocked_reason = ?,
                     finished_at = COALESCE(finished_at, ?),
                     updated_at = ?
                 WHERE job_id = ? AND step_id = ?`,
              )
              .run(
                sanitizeDisplayText(cancelRes.message, 240),
                this.clock().toISOString(),
                this.clock().toISOString(),
                params.jobId,
                active.stepId,
              );
            this.db.bumpStateVersionInTx();
          });
        }

        this.db.runInTransaction((conn) => {
          this.appendJobLogInTx(conn, {
            jobId: params.jobId,
            projectId: params.projectId,
            stepId: active.stepId,
            level: "warn",
            category: "control",
            message: cancelRes.message,
          });
          this.db.bumpStateVersionInTx();
        });
      } else if (!cancelRes.cancellable && cancelRes.requiresReconcile) {
        // Non-refund-assuming cancel: remote is still running or charge/refund status is unverified -> freeze in reconciling!
        nonCancellableStepIds.push(active.stepId);
        reconcilingStepIds.push(active.stepId);
        const handle = this.callbacks.getActiveStepHandle(params.jobId);
        if (handle && handle.stepId === active.stepId && handle.attemptId === active.attemptId) {
          handle.controller.abort({
            kind: "reconciling",
            reason: cancelRes.message,
          });
        }
        const recCode = cancelRes.reconcileCode ?? HUB_ERROR_CODES.SUBMISSION_UNKNOWN;
        const recNow = this.clock().toISOString();
        this.db.runInTransaction((conn) => {
          conn
            .prepare(
              `UPDATE step_attempts
               SET status = 'unknown_submission',
                   error_code = ?,
                   error_message = ?,
                   finished_at = COALESCE(finished_at, ?)
               WHERE attempt_id = ?`,
            )
            .run(recCode, sanitizeDisplayText(cancelRes.message, 220), recNow, active.attemptId);
          conn
            .prepare(
              `UPDATE job_steps
               SET status = 'reconciling',
                   blocked_code = ?,
                   blocked_reason = ?,
                   next_action = ?,
                   updated_at = ?
               WHERE job_id = ? AND step_id = ?`,
            )
            .run(
              recCode,
              sanitizeDisplayText(cancelRes.message, 240),
              "取消后绝不假设已退款：预留已保持冻结，请调用 hub_control(action='reconcile') 核对原任务或访问平台官方活动页。",
              recNow,
              params.jobId,
              active.stepId,
            );
          try {
            conn
              .prepare(
                `UPDATE reconcile_attempt_records
                 SET settlement_source = 'unknown',
                     reconcile_outcome = 'still_unknown',
                     reconcile_note = ?,
                     updated_at = ?
                 WHERE attempt_id = ?`,
              )
              .run(sanitizeDisplayText(cancelRes.message, 260), recNow, active.attemptId);
          } catch {
            // Reconcile table may not have a row in legacy unit tests; safe no-op.
          }
          this.appendJobLogInTx(conn, {
            jobId: params.jobId,
            projectId: params.projectId,
            stepId: active.stepId,
            level: "warn",
            category: "control",
            message: cancelRes.message,
          });
          this.db.bumpStateVersionInTx();
        });
      } else if (!cancelRes.cancellable) {
        nonCancellableStepIds.push(active.stepId);
        this.db.runInTransaction((conn) => {
          this.appendJobLogInTx(conn, {
            jobId: params.jobId,
            projectId: params.projectId,
            stepId: active.stepId,
            level: "warn",
            category: "control",
            message: cancelRes.message,
          });
          conn
            .prepare(
              `UPDATE job_steps
               SET blocked_reason = ?,
                   next_action = ?,
                   updated_at = ?
               WHERE job_id = ? AND step_id = ?`,
            )
            .run(
              sanitizeDisplayText(cancelRes.message, 240),
              "已阻止后续步骤，但该已提交操作无法中断、仍可能扣用；请等待在途监管完成并核对已发生消耗。",
              this.clock().toISOString(),
              params.jobId,
              active.stepId,
            );
          this.db.bumpStateVersionInTx();
        });
      } else {
        // Cancellable attempted, NOT confirmed by remote -> RELEASE_PENDING warning!
        unconfirmedCancelStepIds.push(active.stepId);
        this.db.runInTransaction((conn) => {
          conn
            .prepare(
              `UPDATE job_runtimes
               SET status = 'release_pending',
                   stop_confirmed = 0,
                   stop_reason = ?,
                   control_version = control_version + 1,
                   updated_at = ?
               WHERE job_id = ? AND step_id = ? AND status = 'running'`,
            )
            .run(
              sanitizeDisplayText(cancelRes.message, 200),
              this.clock().toISOString(),
              params.jobId,
              active.stepId,
            );
          conn
            .prepare(
              `UPDATE job_steps
               SET blocked_code = ?,
                   blocked_reason = ?,
                   next_action = ?,
                   updated_at = ?
               WHERE job_id = ? AND step_id = ?`,
            )
            .run(
              HUB_ERROR_CODES.RELEASE_PENDING,
              sanitizeDisplayText(cancelRes.message, 240),
              "取消未获远端确认，已进入待释放/待回收核实状态（仍可能产生扣用），请检查官方管理页。",
              this.clock().toISOString(),
              params.jobId,
              active.stepId,
            );
          this.appendJobLogInTx(conn, {
            jobId: params.jobId,
            projectId: params.projectId,
            stepId: active.stepId,
            level: "warn",
            category: "control",
            message: `[RELEASE_PENDING] ${cancelRes.message}`,
          });
          transitionSubmissionLifecycleInTx(conn, {
            jobId: params.jobId,
            stepId: active.stepId,
            attemptId: active.attemptId,
            submissionPhase: "outcome_unknown",
            resourceState: "release_pending",
            evidenceSummary: "取消请求未获远端确认（取消不代表退款），已标为 release_pending 与结果未明。",
            updatedAt: this.clock().toISOString(),
          });
          this.db.bumpStateVersionInTx();
        });
      }
    }

    // 3. Finalize job status: preserve `reconciling` when any in-flight step has unverified refund/charge!
    const finalNow = this.clock().toISOString();
    const stillSupervisedInFlight =
      nonCancellableStepIds.length > 0 || unconfirmedCancelStepIds.length > 0;

    this.db.runInTransaction((conn) => {
      const stepRows = conn
        .prepare("SELECT status FROM job_steps WHERE job_id = ?")
        .all(params.jobId) as Array<{ status: JobStepStatus }>;
      const completedCount = stepRows.filter((r) => r.status === "completed").length;
      const hasReconciling =
        reconcilingStepIds.length > 0 || stepRows.some((r) => r.status === "reconciling");
      const finalJobStatus: JobStatus = hasReconciling ? "reconciling" : "cancelled";
      const finalBlockedCode =
        unconfirmedCancelStepIds.length > 0
          ? HUB_ERROR_CODES.RELEASE_PENDING
          : hasReconciling
            ? HUB_ERROR_CODES.SUBMISSION_UNKNOWN
            : null;

      conn
        .prepare(
          `UPDATE jobs
           SET status = ?,
               blocked_code = ?,
               blocked_reason = ?,
               next_action = ?,
               completed_steps = ?,
               finished_at = CASE WHEN ? = 1 THEN NULL ELSE COALESCE(finished_at, ?) END,
               updated_at = ?
           WHERE job_id = ?`,
        )
        .run(
          finalJobStatus,
          finalBlockedCode,
          sanitizeDisplayText(
            cancelDetailMessages.length > 0
              ? cancelDetailMessages.join("；")
              : `任务已取消（已阻止后续步骤）：${safeReason}`,
            240,
          ),
          hasReconciling
            ? "取消已阻止后续步骤，但原远端任务状态/退款尚未证实，预留保持冻结；请核对原任务或访问平台官方活动页（绝不假设已退款）。"
            : stillSupervisedInFlight
              ? "已阻止后续步骤，但该已提交操作无法中断或尚未获远端确认、仍可能扣用；将继续监管并核对已发生消耗。"
              : "任务已取消，已保留此前完成步骤的产物与账本记录。",
          completedCount,
          stillSupervisedInFlight || hasReconciling ? 1 : 0,
          finalNow,
          finalNow,
          params.jobId,
        );

      this.db.appendProjectEventInTx(
        params.projectId,
        "job_cancelled",
        `任务 ${params.jobId} 已取消（控制 v${prep.nextVersion}；${
          stillSupervisedInFlight
            ? "已阻止后续步骤，但有在途已提交操作无法中断/未获确认，仍可能扣用"
            : "已安全停止后续步骤与可取消操作"
        }）。`,
        finalNow,
      );
      this.db.bumpStateVersionInTx();
    });

    this.callbacks.onJobFinalized?.(params.projectId, params.jobId);
    const updatedJob = this.callbacks.loadJobDetail(params.projectId, params.jobId)!;
    const preservedCount = updatedJob.artifacts.length;
    const unsettledList = (updatedJob.usageSummary ?? []).filter((u) => u.outstandingMinor > 0);
    const unsettledSummaryNote =
      unsettledList.length > 0
        ? `仍有未结算/冻结预留：${unsettledList.map((u) => `${u.unitLabel} ${u.outstandingDisplay}`).join("、")}。`
        : "";
    const preservedNote =
      preservedCount > 0 ? `已保留完成步骤的 ${preservedCount} 项产物。` : "";

    const warningMessage =
      nonCancellableStepIds.length > 0
        ? `已阻止所有后续依赖步骤，但已提交步骤（${nonCancellableStepIds.join(
            "、",
          )}）无法中途终止、仍可能产生扣用；将继续监管并核对已发生消耗。${unsettledSummaryNote}${preservedNote}`
        : unconfirmedCancelStepIds.length > 0
          ? `已阻止后续步骤，但步骤（${unconfirmedCancelStepIds.join(
              "、",
            )}）取消未获远端确认，已进入待释放/待回收核实状态（仍可能扣用）。${unsettledSummaryNote}${preservedNote}`
          : `已阻止所有后续依赖步骤，并已终止可取消的在途步骤与退回未提交预留。${unsettledSummaryNote}${preservedNote}`;

    const inFlightNotice: InFlightControlNotice = {
      hasInFlightSteps: stillSupervisedInFlight,
      inFlightStepIds: [...nonCancellableStepIds, ...unconfirmedCancelStepIds],
      possibleCharge: anyPossibleCharge || unsettledList.length > 0,
      nonCancellableStepIds,
      unconfirmedCancelStepIds,
      warningMessage,
    };

    const result: HubControlResult = {
      action: "cancel_job",
      targetType: "job",
      targetId: params.jobId,
      projectId: params.projectId,
      projectAlias: params.projectAlias,
      applied: true,
      idempotent: false,
      previousVersion: prep.previousVersion,
      currentVersion: prep.nextVersion,
      message: `已取消任务 ${params.jobId}（控制 v${prep.nextVersion}）。${warningMessage}`,
      possibleCharge: anyPossibleCharge,
      inFlightNotice,
      projectControl: this.getProjectControl(params.projectId),
      job: updatedJob,
    };

    if (params.commandId) {
      this.db.runInTransaction((conn) => {
        this.recordControlCommandInTx(conn, {
          commandId: params.commandId!,
          projectId: params.projectId,
          targetType: "job",
          targetId: params.jobId,
          action: "cancel_job",
          actor: params.actor,
          expectedVersion: params.expectedVersion,
          resultingVersion: prep.nextVersion,
          reason: safeReason,
          outcome: result,
          createdAt: this.clock().toISOString(),
        });
      });
    }

    return result;
  }

  private async handleEarlyStopRuntime(params: {
    projectId: string;
    projectAlias: string;
    jobId?: string;
    runtimeId: string;
    expectedVersion: number;
    commandId?: string;
    reason?: string;
    confirmedTargetRuntimeId?: string;
    confirmUnsavedDataLoss: boolean;
    actor: HubControlActor;
  }): Promise<HubControlResult> {
    const nowIso = this.clock().toISOString();
    const safeReason = sanitizeDisplayText(
      params.reason ?? "用户确认目标实例与未保存数据风险后手动提前停止自建实例。",
      200,
    );

    // 1. Validate existence, ownership, version, and confirmation inside atomic read
    const check = this.db.runInTransaction<{
      replayed?: HubControlResult;
      idempotentResult?: HubControlResult;
      confirmationNeeded?: {
        runtime: JobRuntimeView;
        details: EarlyStopConfirmationDetails;
        job: JobDetailView | null;
      };
      proceed?: {
        runtimeRow: StoredJobRuntimeRow;
        simOverride?: StepSimulationOverride;
      };
    }>((conn) => {
      if (params.commandId) {
        const replayed = this.lookupCommandReplayInTx(conn, {
          commandId: params.commandId,
          projectId: params.projectId,
          targetType: "runtime",
          targetId: params.runtimeId,
          action: "early_stop_runtime",
        });
        if (replayed) {
          const freshRtRow = conn
            .prepare("SELECT * FROM job_runtimes WHERE runtime_id = ? AND project_id = ?")
            .get(params.runtimeId, params.projectId) as StoredJobRuntimeRow | undefined;
          return {
            replayed: {
              ...replayed,
              idempotent: true,
              applied: false,
              projectControl: this.getProjectControl(params.projectId),
              runtime: freshRtRow ? mapJobRuntimeRow(freshRtRow) : replayed.runtime,
              job: freshRtRow
                ? (this.callbacks.loadJobDetail(params.projectId, freshRtRow.job_id) ?? replayed.job)
                : replayed.job,
            },
          };
        }
      }

      const rtRow = conn
        .prepare("SELECT * FROM job_runtimes WHERE runtime_id = ? AND project_id = ?")
        .get(params.runtimeId, params.projectId) as StoredJobRuntimeRow | undefined;

      if (!rtRow || (params.jobId && rtRow.job_id !== params.jobId)) {
        throw new HubError({
          code: HUB_ERROR_CODES.RUNTIME_NOT_FOUND,
          message: `未在当前项目中找到指定的运行实例 ${sanitizeDisplayText(params.runtimeId, 48)}（严格项目隔离）。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请通过 hub_jobs 核对当前任务的自建运行实例编号。",
        });
      }

      // STRICT OWNERSHIP GUARD: NEVER stop external_owned or ownership_unknown runtimes!
      if (rtRow.ownership !== "hub_owned") {
        throw new HubError({
          code: HUB_ERROR_CODES.RUNTIME_OWNERSHIP_FORBIDDEN,
          message: `严禁停止非本任务/Hub 自建实例「${rtRow.session_name}」（${rtRow.runtime_id}，当前归属：${
            RUNTIME_OWNERSHIP_LABELS[rtRow.ownership]
          } — ${rtRow.ownership_reason}）。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "仅允许停止明确归属为「本任务自建（hub_owned）」的实例；其他实例请自行前往官方页面核对。",
        });
      }

      const currentVersion = Number(rtRow.control_version);
      this.assertExpectedVersion(
        params.expectedVersion,
        currentVersion,
        `运行实例 ${rtRow.runtime_id}`,
      );

      // Idempotent duplicate click if already stopped at current version
      if (rtRow.status === "stopped_early" || rtRow.status === "stopped_scheduled") {
        const mapped = mapJobRuntimeRow(rtRow);
        const loadedJob = this.callbacks.loadJobDetail(params.projectId, rtRow.job_id);
        const idempResult: HubControlResult = {
          action: "early_stop_runtime",
          targetType: "runtime",
          targetId: rtRow.runtime_id,
          projectId: params.projectId,
          projectAlias: params.projectAlias,
          applied: false,
          idempotent: true,
          previousVersion: currentVersion,
          currentVersion,
          message: `自建实例 ${rtRow.session_name}（${rtRow.runtime_id}）已处于停止状态（${mapped.statusLabel}，幂等处理，未重复停机）。`,
          possibleCharge: false,
          projectControl: this.getProjectControl(params.projectId),
          runtime: mapped,
          ...(loadedJob ? { job: loadedJob } : {}),
        };
        if (params.commandId) {
          this.recordControlCommandInTx(conn, {
            commandId: params.commandId,
            projectId: params.projectId,
            targetType: "runtime",
            targetId: rtRow.runtime_id,
            action: "early_stop_runtime",
            actor: params.actor,
            expectedVersion: params.expectedVersion,
            resultingVersion: currentVersion,
            reason: safeReason,
            outcome: idempResult,
            createdAt: nowIso,
          });
        }
        return { idempotentResult: idempResult };
      }

      const mapped = mapJobRuntimeRow(rtRow);
      // STRICT MANUAL EARLY-STOP CONFIRMATION GUARD:
      // Must explicitly match target runtimeId AND confirm unsaved data / checkpoint loss risk!
      if (
        !params.confirmUnsavedDataLoss ||
        params.confirmedTargetRuntimeId !== rtRow.runtime_id
      ) {
        const unsavedList =
          mapped.unsavedFiles.length > 0
            ? mapped.unsavedFiles.join("、")
            : "可能存在尚未回传至本地的运行缓冲与临时检查点";
        const details: EarlyStopConfirmationDetails = {
          runtimeId: mapped.runtimeId,
          jobId: mapped.jobId,
          stepId: mapped.stepId,
          sessionName: mapped.sessionName,
          hardware: mapped.hardware,
          ownership: mapped.ownership,
          unsavedFiles: mapped.unsavedFiles,
          checkpointNote: mapped.checkpointNote,
          estimatedImpact: `手动提前停止自建实例「${mapped.sessionName}」（${mapped.runtimeId} · ${mapped.hardware}）将立即中止步骤 ${mapped.stepId} 并可能导致未保存文件（${unsavedList}）及未落盘检查点丢失；已发生算力消耗将按实测或保守规则核对结算。本操作不影响任何其他来源实例。`,
          confirmationPrompt: `如确认执行，请传入 confirmedTargetRuntimeId="${mapped.runtimeId}" 且 confirmUnsavedDataLoss=true。`,
        };
        return {
          confirmationNeeded: {
            runtime: mapped,
            details,
            job: this.callbacks.loadJobDetail(params.projectId, rtRow.job_id),
          },
        };
      }

      const jobRow = conn
        .prepare("SELECT simulation_options_json FROM jobs WHERE job_id = ?")
        .get(rtRow.job_id) as { simulation_options_json: string | null } | undefined;
      const simOptions = safeJsonParse<SubmitSimulationOptions | undefined>(
        jobRow?.simulation_options_json,
        undefined,
      );

      return {
        proceed: {
          runtimeRow: rtRow,
          simOverride: simOptions?.stepOverrides?.[rtRow.step_id],
        },
      };
    });

    if (check.replayed) {
      return check.replayed;
    }
    if (check.idempotentResult) {
      return check.idempotentResult;
    }
    if (check.confirmationNeeded) {
      const { runtime, details } = check.confirmationNeeded;
      // Throw structured HubError? Wait: we want caller AND UI to receive BOTH CONFIRMATION_REQUIRED error AND earlyStopConfirmation!
      // We attach earlyStopConfirmation onto a specialized error subclass or return via HubControlConfirmationError!
      throw new EarlyStopConfirmationRequiredError(
        new HubError({
          code: HUB_ERROR_CODES.CONFIRMATION_REQUIRED,
          message: `手动提前停止自建实例「${runtime.sessionName}」（${runtime.runtimeId}）前必须核对目标实例标识并确认未保存数据丢失风险。${details.estimatedImpact}`,
          retryable: false,
          possibleCharge: false,
          nextAction: details.confirmationPrompt,
        }),
        {
          action: "early_stop_runtime",
          targetType: "runtime",
          targetId: runtime.runtimeId,
          projectId: params.projectId,
          projectAlias: params.projectAlias,
          applied: false,
          idempotent: false,
          previousVersion: runtime.controlVersion,
          currentVersion: runtime.controlVersion,
          message: `等待确认提前停止目标实例 ${runtime.runtimeId}：${details.estimatedImpact}`,
          possibleCharge: false,
          earlyStopConfirmation: details,
          projectControl: this.getProjectControl(params.projectId),
          runtime,
          ...(check.confirmationNeeded.job ? { job: check.confirmationNeeded.job } : {}),
        },
      );
    }

    const { runtimeRow, simOverride } = check.proceed!;
    const prevVersion = Number(runtimeRow.control_version);

    // 2. Invoke driver stopRuntime with mode='manual_early_stop'
    const stopRes = this.driver.stopRuntime
      ? await this.driver.stopRuntime({
          jobId: runtimeRow.job_id,
          projectId: params.projectId,
          stepId: runtimeRow.step_id,
          attemptId: runtimeRow.attempt_id,
          runtimeId: runtimeRow.runtime_id,
          sessionName: runtimeRow.session_name,
          hardware: runtimeRow.hardware,
          reason: safeReason,
          mode: "manual_early_stop",
          simulationOverride: simOverride,
        })
      : {
          confirmed: true,
          possibleCharge: false,
          stoppedAt: this.clock().toISOString(),
          message: `已确认手动提前停止自建模拟实例 ${runtimeRow.session_name}（${runtimeRow.runtime_id}）。`,
        };

    // 3. Abort active step if running in-process
    const handle = this.callbacks.getActiveStepHandle(runtimeRow.job_id);
    if (
      handle &&
      handle.stepId === runtimeRow.step_id &&
      handle.attemptId === runtimeRow.attempt_id
    ) {
      handle.controller.abort({
        kind: "early_stopped",
        reason: stopRes.message,
        confirmed: stopRes.confirmed,
        possibleCharge: true,
      });
    }

    // 4. Persist runtime status, logs, and mark step/downstream steps cancelled
    const finishIso = this.clock().toISOString();
    const nextVersion = prevVersion + 1;
    const unsavedFiles = safeJsonParse<string[]>(runtimeRow.unsaved_files_json, []);

    this.db.runInTransaction((conn) => {
      const nextRuntimeStatus: JobRuntimeStatus = stopRes.confirmed
        ? "stopped_early"
        : "release_pending";

      conn
        .prepare(
          `UPDATE job_runtimes
           SET status = ?,
               stop_confirmed = ?,
               stopped_at = ?,
               stop_reason = ?,
               control_version = ?,
               updated_at = ?
           WHERE runtime_id = ?`,
        )
        .run(
          nextRuntimeStatus,
          stopRes.confirmed ? 1 : 0,
          stopRes.confirmed ? (stopRes.stoppedAt ?? finishIso) : null,
          sanitizeDisplayText(safeReason, 200),
          nextVersion,
          finishIso,
          runtimeRow.runtime_id,
        );

      transitionSubmissionLifecycleInTx(conn, {
        jobId: runtimeRow.job_id,
        stepId: runtimeRow.step_id,
        attemptId: runtimeRow.attempt_id,
        ...(stopRes.confirmed ? {} : { submissionPhase: "outcome_unknown" }),
        resourceState: stopRes.confirmed ? "released_verified" : "release_pending",
        evidenceSummary: stopRes.confirmed
          ? "手动提前停止自建实例已获确认（released_verified）；取消不代表退款。"
          : "手动提前停止自建实例未获确认（release_pending），仍可能计费；取消不代表退款。",
        updatedAt: finishIso,
      });

      // Prevent downstream steps from dispatching after manual early stop
      conn
        .prepare(
          `UPDATE job_steps
           SET status = 'cancelled',
               blocked_code = ?,
               blocked_reason = ?,
               next_action = ?,
               finished_at = COALESCE(finished_at, ?),
               updated_at = ?
           WHERE job_id = ? AND step_id = ? AND status IN ('reserved', 'submitting', 'running')`,
        )
        .run(
          stopRes.confirmed ? null : HUB_ERROR_CODES.RELEASE_PENDING,
          sanitizeDisplayText(
            `${stopRes.message}${
              unsavedFiles.length > 0 ? `（已确认未保存文件可能丢失：${unsavedFiles.join("、")}）` : ""
            }`,
            240,
          ),
          stopRes.confirmed
            ? "自建实例已手动提前停止，已核对消耗并阻止依赖步骤。"
            : "停机尚未获远端确认，请核对官方页面并勿假设计费归零。",
          finishIso,
          finishIso,
          runtimeRow.job_id,
          runtimeRow.step_id,
        );

      conn
        .prepare(
          `UPDATE job_steps
           SET status = 'skipped_upstream',
               blocked_reason = ?,
               finished_at = COALESCE(finished_at, ?),
               updated_at = ?
           WHERE job_id = ? AND status IN ('queued', 'paused')`,
        )
        .run(
          `前置自建实例 ${runtimeRow.session_name} 已手动提前停止，已跳过后续依赖步骤。`,
          finishIso,
          finishIso,
          runtimeRow.job_id,
        );

      conn
        .prepare(
          `UPDATE jobs
           SET status = 'cancelled',
               cancel_requested_at = COALESCE(cancel_requested_at, ?),
               cancel_reason = COALESCE(cancel_reason, ?),
               blocked_code = ?,
               blocked_reason = ?,
               control_version = control_version + 1,
               finished_at = COALESCE(finished_at, ?),
               updated_at = ?
           WHERE job_id = ?`,
        )
        .run(
          finishIso,
          safeReason,
          stopRes.confirmed ? null : HUB_ERROR_CODES.RELEASE_PENDING,
          sanitizeDisplayText(stopRes.message, 240),
          finishIso,
          finishIso,
          runtimeRow.job_id,
        );

      this.appendJobLogInTx(conn, {
        jobId: runtimeRow.job_id,
        projectId: params.projectId,
        stepId: runtimeRow.step_id,
        level: "warn",
        category: "runtime",
        message: `${stopRes.message}${
          unsavedFiles.length > 0 ? `（用户已确认承担未保存数据丢失风险：${unsavedFiles.join("、")}）` : ""
        }`,
        createdAt: finishIso,
      });

      this.db.appendProjectEventInTx(
        params.projectId,
        stopRes.confirmed ? "runtime_early_stopped" : "runtime_release_pending",
        `任务 ${runtimeRow.job_id} 自建实例 ${runtimeRow.session_name}（${runtimeRow.runtime_id}）：${stopRes.message}`,
        finishIso,
      );
      this.db.bumpStateVersionInTx();
    });

    // Settle partial cost for the early-stopped step attempt if not yet settled
    const attemptRow = this.db
      .getConnection()
      .prepare("SELECT quoted_costs_json, remote_ref FROM step_attempts WHERE attempt_id = ?")
      .get(runtimeRow.attempt_id) as
      | { quoted_costs_json: string; remote_ref: string | null }
      | undefined;

    if (attemptRow) {
      const quoted = safeJsonParse<StepUnitCostView[]>(attemptRow.quoted_costs_json, []);
      const partialMultiplier = simOverride?.cancelActualCostMultiplier ?? 0.5;
      const partialCosts = quoted.map((c) => ({
        platform: c.platform,
        unitKey: c.unitKey,
        actualMinor:
          c.minorUnits !== null ? Math.round(c.minorUnits * partialMultiplier) : null,
        basis: "actual_simulated" as const,
      }));
      try {
        this.callbacks.settleAttemptOnce({
          attemptId: runtimeRow.attempt_id,
          actualCosts: partialCosts,
          remoteRef: attemptRow.remote_ref,
          summary: `自建实例 ${runtimeRow.session_name} 已手动提前停止并核对已发生部分结算。`,
          markStepStatus: "cancelled",
          markAttemptStatus: "failed_after_submit",
          errorCode: stopRes.confirmed ? null : HUB_ERROR_CODES.RELEASE_PENDING,
          errorMessage: stopRes.message,
        });
      } catch {
        // Already settled idempotently.
      }
    }

    const updatedRtRow = this.db
      .getConnection()
      .prepare("SELECT * FROM job_runtimes WHERE runtime_id = ?")
      .get(runtimeRow.runtime_id) as unknown as StoredJobRuntimeRow;
    const updatedRuntime = mapJobRuntimeRow(updatedRtRow);
    const updatedJob = this.callbacks.loadJobDetail(params.projectId, runtimeRow.job_id)!;

    const result: HubControlResult = {
      action: "early_stop_runtime",
      targetType: "runtime",
      targetId: runtimeRow.runtime_id,
      projectId: params.projectId,
      projectAlias: params.projectAlias,
      applied: true,
      idempotent: false,
      previousVersion: prevVersion,
      currentVersion: nextVersion,
      message: `${stopRes.message}${
        unsavedFiles.length > 0 ? ` 已记录未保存文件影响：${unsavedFiles.join("、")}。` : ""
      }`,
      possibleCharge: !stopRes.confirmed,
      projectControl: this.getProjectControl(params.projectId),
      runtime: updatedRuntime,
      job: updatedJob,
    };

    if (params.commandId) {
      this.db.runInTransaction((conn) => {
        this.recordControlCommandInTx(conn, {
          commandId: params.commandId!,
          projectId: params.projectId,
          targetType: "runtime",
          targetId: runtimeRow.runtime_id,
          action: "early_stop_runtime",
          actor: params.actor,
          expectedVersion: params.expectedVersion,
          resultingVersion: nextVersion,
          reason: safeReason,
          outcome: result,
          createdAt: this.clock().toISOString(),
        });
      });
    }

    return result;
  }

  private resolveExpectedVersion(input: HubControlInput): number {
    if (
      input.expectedVersion !== undefined &&
      input.expectedJobVersion !== undefined &&
      input.expectedVersion !== input.expectedJobVersion
    ) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "同时传入的 expectedVersion 与 expectedJobVersion 数值不一致。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请仅传入目标当前的控制版本号 expectedVersion（或与 expectedJobVersion 保持一致）。",
      });
    }
    const version = input.expectedVersion ?? input.expectedJobVersion;
    if (version === undefined || !Number.isInteger(version) || version < 1) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: `控制动作「${input.action}」必须传入有效的目标当前控制版本号（expectedVersion >= 1）以防过期指令覆盖新状态。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请先通过 hub_status 或 hub_jobs 读取最新 controlVersion 后再传入 expectedVersion。",
      });
    }
    return version;
  }

  private assertExpectedVersion(
    expectedVersion: number,
    currentVersion: number,
    targetLabel: string,
  ): void {
    if (expectedVersion !== currentVersion) {
      throw new HubError({
        code: HUB_ERROR_CODES.STALE_COMMAND,
        message: `控制指令已过期（${targetLabel}）：请求携带版本 v${expectedVersion}，但当前最新版本为 v${currentVersion}，已拒绝过期指令覆盖新状态。`,
        retryable: true,
        possibleCharge: false,
        nextAction: "请刷新最新状态或调用 hub_jobs / hub_status 获取最新 controlVersion 后重新发起。",
      });
    }
  }

  private validateOptionalCommandId(raw?: string): string | undefined {
    if (raw === undefined) {
      return undefined;
    }
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 128 || CONTROL_CHAR_RE.test(trimmed)) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "控制幂等键 commandId 必须为 1 至 128 个不含控制字符的字符串。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请传入合法的 commandId 或省略该字段。",
      });
    }
    return trimmed;
  }

  private requireJobId(raw: string | undefined, action: string): string {
    const trimmed = raw?.trim();
    if (!trimmed || trimmed.length > 64) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: `控制动作「${action}」必须提供有效的 jobId。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请先通过 hub_jobs 获取当前项目的任务编号 jobId。",
      });
    }
    return trimmed;
  }

  private requireRuntimeId(raw: string | undefined): string {
    const trimmed = raw?.trim();
    if (!trimmed || trimmed.length > 64) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "提前停止实例（early_stop_runtime）必须提供明确的目标实例编号 runtimeId。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请通过 hub_jobs 查看运行中的本任务自建实例 runtimeId 后再调用。",
      });
    }
    return trimmed;
  }

  private loadJobControlRowInTx(
    conn: DatabaseSync,
    projectId: string,
    jobId: string,
  ): StoredJobControlRow {
    const row = conn
      .prepare(
        `SELECT job_id, project_id, status, control_version, pause_requested_at,
                pause_source, pause_reason, cancel_requested_at, cancel_reason,
                unattended_long_task, simulation_options_json
         FROM jobs
         WHERE job_id = ? AND project_id = ?`,
      )
      .get(jobId, projectId) as StoredJobControlRow | undefined;

    if (!row) {
      throw new HubError({
        code: HUB_ERROR_CODES.JOB_NOT_FOUND,
        message: `未在当前项目中找到任务 ${sanitizeDisplayText(jobId, 48)}（严格项目隔离）。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请核对 jobId 是否属于当前已选定项目。",
      });
    }
    return row;
  }

  private listJobInFlightStepIdsInTx(conn: DatabaseSync, jobId: string): string[] {
    const rows = conn
      .prepare(
        `SELECT step_id FROM job_steps
         WHERE job_id = ? AND status IN ('submitting', 'running')
         ORDER BY step_order ASC`,
      )
      .all(jobId) as Array<{ step_id: string }>;
    return rows.map((r) => r.step_id);
  }

  private listProjectInFlightStepIdsInTx(conn: DatabaseSync, projectId: string): string[] {
    const rows = conn
      .prepare(
        `SELECT js.job_id, js.step_id
         FROM job_steps js
         JOIN jobs j ON j.job_id = js.job_id
         WHERE j.project_id = ? AND js.status IN ('submitting', 'running')
         ORDER BY j.created_at ASC, js.step_order ASC`,
      )
      .all(projectId) as Array<{ job_id: string; step_id: string }>;
    return rows.map((r) => `${r.job_id}:${r.step_id}`);
  }

  private lookupCommandReplayInTx(
    conn: DatabaseSync,
    params: {
      commandId: string;
      projectId: string;
      targetType: "project" | "job" | "runtime";
      targetId: string;
      action: HubControlAction;
    },
  ): HubControlResult | null {
    const row = conn
      .prepare("SELECT * FROM control_commands WHERE command_id = ?")
      .get(params.commandId) as StoredControlCommandRow | undefined;
    if (!row) {
      return null;
    }
    if (
      row.project_id !== params.projectId ||
      row.target_type !== params.targetType ||
      row.target_id !== params.targetId ||
      row.action !== params.action
    ) {
      throw new HubError({
        code: HUB_ERROR_CODES.IDEMPOTENCY_CONFLICT,
        message: `控制幂等键 commandId「${sanitizeDisplayText(params.commandId, 48)}」已被其他目标或动作占用，已拒绝冲突请求。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请为新的控制操作使用不同的 commandId。",
      });
    }
    return safeJsonParse<HubControlResult | null>(row.outcome_json, null);
  }

  private recordControlCommandInTx(
    conn: DatabaseSync,
    params: {
      commandId: string;
      projectId: string;
      targetType: "project" | "job" | "runtime";
      targetId: string;
      action: HubControlAction;
      actor: HubControlActor;
      expectedVersion: number;
      resultingVersion: number;
      reason: string;
      outcome: HubControlResult;
      createdAt: string;
    },
  ): void {
    // Store compact replay payload (avoid circular or bloated snapshot)
    const compactOutcome: HubControlResult = {
      ...params.outcome,
      job: undefined,
    };
    conn
      .prepare(
        `INSERT OR IGNORE INTO control_commands (
          command_id, project_id, target_type, target_id, action, actor,
          expected_version, resulting_version, reason, outcome_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        params.commandId,
        params.projectId,
        params.targetType,
        params.targetId,
        params.action,
        params.actor,
        params.expectedVersion,
        params.resultingVersion,
        sanitizeDisplayText(params.reason, 200),
        JSON.stringify(compactOutcome),
        params.createdAt,
      );
  }
}

export class EarlyStopConfirmationRequiredError extends Error {
  readonly hubError: HubError;
  readonly controlResult: HubControlResult;

  constructor(hubError: HubError, controlResult: HubControlResult) {
    super(hubError.message);
    this.name = "EarlyStopConfirmationRequiredError";
    this.hubError = hubError;
    this.controlResult = controlResult;
  }
}

export function isEarlyStopConfirmationRequiredError(
  error: unknown,
): error is EarlyStopConfirmationRequiredError {
  return error instanceof EarlyStopConfirmationRequiredError;
}

export function mergeSimulationOptions(
  existing: SubmitSimulationOptions | undefined,
  incoming: SubmitSimulationOptions | undefined,
): SubmitSimulationOptions | undefined {
  if (!existing && !incoming) {
    return undefined;
  }
  const mergedOverrides: Record<string, StepSimulationOverride> = {
    ...(existing?.stepOverrides ?? {}),
  };
  for (const [stepId, ov] of Object.entries(incoming?.stepOverrides ?? {})) {
    mergedOverrides[stepId] = {
      ...(mergedOverrides[stepId] ?? {}),
      ...ov,
    };
  }
  return Object.keys(mergedOverrides).length > 0 ? { stepOverrides: mergedOverrides } : undefined;
}

export function createRuntimeRecordId(seed?: string): string {
  return `rt_${seed ?? crypto.randomBytes(6).toString("hex")}`;
}
