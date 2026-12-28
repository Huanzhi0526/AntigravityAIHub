import { formatMinorUnits, UNIT_SCALES } from "../../policy/index.js";
import {
  COLAB_LONG_JOB_STATE_LABELS,
  COLAB_SHORT_JOB_PHASE_LABELS,
  COLAB_TRAINING_REPORT_KIND_LABELS,
  sanitizeDisplayText,
  type ColabCheckpointArchiveStatus,
  type ColabCheckpointView,
  type ColabLongJobMonitorView,
  type ColabLongJobStopReason,
  type ColabLongJobSupervisionState,
  type ColabReleaseEvidenceView,
  type ColabReleasePendingAlertView,
  type ColabShortJobPhaseEventView,
  type ColabShortJobPhaseName,
  type ColabShortJobStepSummary,
  type ColabTemplateKind,
  type ColabTrainingReportKind,
} from "../../shared/index.js";
import type { HubDatabase } from "../../storage/index.js";
import { COLAB_OFFICIAL_URL } from "./adapter.js";
import { getTrainingReportDisclaimer } from "./checkpoint-inspector.js";
import type {
  KnownOwnedRuntimeLookup,
  KnownOwnedRuntimeQuery,
  KnownOwnedRuntimeRecord,
} from "./types.js";

export type ColabOwnedRuntimeStatus =
  | "creating"
  | "active"
  | "stopping"
  | "released_verified"
  | "release_pending"
  | "not_created";

export interface StoredColabOwnedRuntimeRow {
  runtime_id: string;
  session_name: string;
  endpoint: string | null;
  project_id: string;
  job_id: string;
  step_id: string;
  attempt_id: string;
  account_alias: string;
  hardware: string;
  phase: string;
  status: ColabOwnedRuntimeStatus;
  origin: "hub_owned";
  reserved_cu_minor: number;
  settled_cu_minor: number | null;
  exec_count: number;
  exec_completed_at: string | null;
  remote_output_manifest_json: string;
  release_evidence_json: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

export interface StoredColabPhaseRow {
  id: number;
  runtime_id: string;
  job_id: string;
  step_id: string;
  attempt_id: string;
  phase: ColabShortJobPhaseName;
  status: "pending" | "running" | "completed" | "failed" | "warning";
  summary: string;
  created_at: string;
}

export interface StoredColabLongJobMonitorRow {
  runtime_id: string;
  session_name: string;
  endpoint: string | null;
  project_id: string;
  job_id: string;
  step_id: string;
  attempt_id: string;
  hardware: string;
  template_kind: ColabTemplateKind;
  template_label: string;
  template_sha256: string;
  job_mode: "long_smoke_trial" | "long_full_training";
  supervision_state: ColabLongJobSupervisionState;
  progress_percent: number;
  current_stage: string;
  current_epoch: number;
  total_epochs: number | null;
  current_train_step: number;
  latest_log_summary: string;
  recent_logs_json: string;
  started_at: string;
  elapsed_seconds: number;
  stop_deadline_at: string;
  proactive_stop_at: string;
  provision_margin_minutes: number;
  download_margin_minutes: number;
  reclaim_margin_minutes: number;
  reserved_cu_minor: number;
  estimated_remaining_cu_minor: number;
  last_heartbeat_at: string | null;
  heartbeat_missed_count: number;
  clock_jump_detected: number;
  download_failure_bounded_teardown: number;
  pause_preserves_supervision_note: string | null;
  unsaved_progress_summary: string;
  training_report_kind: ColabTrainingReportKind | null;
  stop_trigger_reason: ColabLongJobStopReason | null;
  created_at: string;
  updated_at: string;
}

export interface StoredColabCheckpointRow {
  checkpoint_id: string;
  runtime_id: string;
  project_id: string;
  job_id: string;
  step_id: string;
  file_name: string;
  remote_path: string;
  relative_path: string | null;
  staging_file_path: string | null;
  epoch: number | null;
  train_step: number | null;
  size_bytes: number;
  remote_sha256: string | null;
  local_sha256: string | null;
  digest_matched: number;
  archive_status: ColabCheckpointArchiveStatus;
  note: string;
  saved_at: string;
}

export interface ColabRemoteOutputRecord {
  remotePath: string;
  localFileName: string;
  relativePath: string;
  remoteArtifactRef: string;
  kind: "training_report" | "checkpoint" | "manifest";
  title: string;
  mimeType: string;
  expectedSizeBytes: number | null;
  expectedSha256: string | null;
  stagingFilePath?: string | null;
}

const PHASE_ORDER: readonly ColabShortJobPhaseName[] = [
  "prepare",
  "provision",
  "upload",
  "exec",
  "download",
  "release_verify",
];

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

/**
 * Idempotent schema bootstrap for Colab Hub-owned runtime ledger & short-job phases.
 * Deliberately uses CREATE TABLE IF NOT EXISTS outside `src/storage/migrations.ts`
 * to maintain zero migration version conflicts with parallel Wave 4 branches!
 */
export function ensureColabRuntimeLedgerSchema(db: HubDatabase): void {
  const conn = db.getConnection();
  conn.exec(`
    CREATE TABLE IF NOT EXISTS colab_owned_runtimes (
      runtime_id TEXT PRIMARY KEY,
      session_name TEXT NOT NULL UNIQUE,
      endpoint TEXT NULL,
      project_id TEXT NOT NULL,
      job_id TEXT NOT NULL,
      step_id TEXT NOT NULL,
      attempt_id TEXT NOT NULL,
      account_alias TEXT NOT NULL,
      hardware TEXT NOT NULL,
      phase TEXT NOT NULL,
      status TEXT NOT NULL,
      origin TEXT NOT NULL DEFAULT 'hub_owned',
      reserved_cu_minor INTEGER NOT NULL DEFAULT 0,
      settled_cu_minor INTEGER NULL,
      exec_count INTEGER NOT NULL DEFAULT 0,
      exec_completed_at TEXT NULL,
      remote_output_manifest_json TEXT NOT NULL DEFAULT '[]',
      release_evidence_json TEXT NULL,
      last_error TEXT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_colab_owned_runtimes_project
      ON colab_owned_runtimes (project_id, updated_at DESC);

    CREATE INDEX IF NOT EXISTS idx_colab_owned_runtimes_job_step
      ON colab_owned_runtimes (job_id, step_id, attempt_id);

    CREATE INDEX IF NOT EXISTS idx_colab_owned_runtimes_endpoint
      ON colab_owned_runtimes (endpoint);

    CREATE TABLE IF NOT EXISTS colab_short_job_phases (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      runtime_id TEXT NOT NULL REFERENCES colab_owned_runtimes(runtime_id) ON DELETE CASCADE,
      job_id TEXT NOT NULL,
      step_id TEXT NOT NULL,
      attempt_id TEXT NOT NULL,
      phase TEXT NOT NULL,
      status TEXT NOT NULL,
      summary TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_colab_short_job_phases_runtime
      ON colab_short_job_phases (runtime_id, id ASC);

    CREATE INDEX IF NOT EXISTS idx_colab_short_job_phases_job
      ON colab_short_job_phases (job_id, step_id, id ASC);

    CREATE TABLE IF NOT EXISTS colab_long_job_monitors (
      runtime_id TEXT PRIMARY KEY REFERENCES colab_owned_runtimes(runtime_id) ON DELETE CASCADE,
      session_name TEXT NOT NULL,
      endpoint TEXT NULL,
      project_id TEXT NOT NULL,
      job_id TEXT NOT NULL,
      step_id TEXT NOT NULL,
      attempt_id TEXT NOT NULL,
      hardware TEXT NOT NULL,
      template_kind TEXT NOT NULL,
      template_label TEXT NOT NULL,
      template_sha256 TEXT NOT NULL,
      job_mode TEXT NOT NULL,
      supervision_state TEXT NOT NULL,
      progress_percent INTEGER NOT NULL DEFAULT 0,
      current_stage TEXT NOT NULL DEFAULT '准备与门禁核验',
      current_epoch INTEGER NOT NULL DEFAULT 0,
      total_epochs INTEGER NULL,
      current_train_step INTEGER NOT NULL DEFAULT 0,
      latest_log_summary TEXT NOT NULL DEFAULT '',
      recent_logs_json TEXT NOT NULL DEFAULT '[]',
      started_at TEXT NOT NULL,
      elapsed_seconds INTEGER NOT NULL DEFAULT 0,
      stop_deadline_at TEXT NOT NULL,
      proactive_stop_at TEXT NOT NULL,
      provision_margin_minutes INTEGER NOT NULL DEFAULT 1,
      download_margin_minutes INTEGER NOT NULL DEFAULT 1,
      reclaim_margin_minutes INTEGER NOT NULL DEFAULT 2,
      reserved_cu_minor INTEGER NOT NULL DEFAULT 0,
      estimated_remaining_cu_minor INTEGER NOT NULL DEFAULT 0,
      last_heartbeat_at TEXT NULL,
      heartbeat_missed_count INTEGER NOT NULL DEFAULT 0,
      clock_jump_detected INTEGER NOT NULL DEFAULT 0,
      download_failure_bounded_teardown INTEGER NOT NULL DEFAULT 0,
      pause_preserves_supervision_note TEXT NULL,
      unsaved_progress_summary TEXT NOT NULL DEFAULT '',
      training_report_kind TEXT NULL,
      stop_trigger_reason TEXT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_colab_long_job_monitors_project
      ON colab_long_job_monitors (project_id, updated_at DESC);

    CREATE INDEX IF NOT EXISTS idx_colab_long_job_monitors_job_step
      ON colab_long_job_monitors (job_id, step_id, updated_at DESC);

    CREATE INDEX IF NOT EXISTS idx_colab_long_job_monitors_attempt
      ON colab_long_job_monitors (attempt_id);

    CREATE TABLE IF NOT EXISTS colab_checkpoints (
      checkpoint_id TEXT PRIMARY KEY,
      runtime_id TEXT NOT NULL REFERENCES colab_owned_runtimes(runtime_id) ON DELETE CASCADE,
      project_id TEXT NOT NULL,
      job_id TEXT NOT NULL,
      step_id TEXT NOT NULL,
      file_name TEXT NOT NULL,
      remote_path TEXT NOT NULL,
      relative_path TEXT NULL,
      staging_file_path TEXT NULL,
      epoch INTEGER NULL,
      train_step INTEGER NULL,
      size_bytes INTEGER NOT NULL DEFAULT 0,
      remote_sha256 TEXT NULL,
      local_sha256 TEXT NULL,
      digest_matched INTEGER NOT NULL DEFAULT 0,
      archive_status TEXT NOT NULL,
      note TEXT NOT NULL,
      saved_at TEXT NOT NULL,
      UNIQUE (runtime_id, remote_path)
    );

    CREATE INDEX IF NOT EXISTS idx_colab_checkpoints_runtime
      ON colab_checkpoints (runtime_id, saved_at ASC);

    CREATE INDEX IF NOT EXISTS idx_colab_checkpoints_job_step
      ON colab_checkpoints (job_id, step_id, saved_at ASC);
  `);
}

export class ColabRuntimeLedger {
  private readonly db: HubDatabase;

  constructor(db: HubDatabase) {
    this.db = db;
    ensureColabRuntimeLedgerSchema(db);
  }

  /**
   * Pre-persists a Hub-owned Colab runtime BEFORE issuing `colab new` so that even on
   * timeout, network drop, or crash, read-only status & recovery immediately identify
   * this session as `hub_owned` and never blindly create a second billable VM.
   */
  recordRuntimePreProvision(params: {
    runtimeId: string;
    sessionName: string;
    projectId: string;
    jobId: string;
    stepId: string;
    attemptId: string;
    accountAlias: string;
    hardware: string;
    reservedCuMinor: number;
    nowIso: string;
  }): void {
    this.db.runInTransaction((conn) => {
      conn
        .prepare(
          `INSERT OR REPLACE INTO colab_owned_runtimes (
            runtime_id, session_name, endpoint, project_id, job_id, step_id, attempt_id,
            account_alias, hardware, phase, status, origin, reserved_cu_minor, settled_cu_minor,
            exec_count, exec_completed_at, remote_output_manifest_json, release_evidence_json,
            last_error, created_at, updated_at
          ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, 'provision', 'creating', 'hub_owned', ?, NULL, 0, NULL, '[]', NULL, NULL, ?, ?)`,
        )
        .run(
          params.runtimeId,
          params.sessionName,
          params.projectId,
          params.jobId,
          params.stepId,
          params.attemptId,
          sanitizeDisplayText(params.accountAlias, 80),
          sanitizeDisplayText(params.hardware, 32),
          Math.max(0, Math.round(params.reservedCuMinor)),
          params.nowIso,
          params.nowIso,
        );
      this.db.bumpStateVersionInTx();
    });
  }

  bindRuntimeEndpoint(params: {
    runtimeId: string;
    endpoint: string | null;
    status?: ColabOwnedRuntimeStatus;
    phase?: string;
    nowIso: string;
  }): void {
    this.db.runInTransaction((conn) => {
      conn
        .prepare(
          `UPDATE colab_owned_runtimes
           SET endpoint = COALESCE(?, endpoint),
               status = COALESCE(?, status),
               phase = COALESCE(?, phase),
               updated_at = ?
           WHERE runtime_id = ?`,
        )
        .run(
          params.endpoint ? sanitizeDisplayText(params.endpoint, 96) : null,
          params.status ?? "active",
          params.phase ?? "provision",
          params.nowIso,
          params.runtimeId,
        );
      this.db.bumpStateVersionInTx();
    });
  }

  recordPhaseEvent(params: {
    runtimeId: string;
    jobId: string;
    stepId: string;
    attemptId: string;
    phase: ColabShortJobPhaseName;
    status: "pending" | "running" | "completed" | "failed" | "warning";
    summary: string;
    nowIso: string;
  }): void {
    this.db.runInTransaction((conn) => {
      conn
        .prepare(
          `INSERT INTO colab_short_job_phases (
            runtime_id, job_id, step_id, attempt_id, phase, status, summary, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          params.runtimeId,
          params.jobId,
          params.stepId,
          params.attemptId,
          params.phase,
          params.status,
          sanitizeDisplayText(params.summary, 240),
          params.nowIso,
        );
      conn
        .prepare(`UPDATE colab_owned_runtimes SET phase = ?, updated_at = ? WHERE runtime_id = ?`)
        .run(params.phase, params.nowIso, params.runtimeId);
      this.db.bumpStateVersionInTx();
    });
  }

  incrementExecCount(runtimeId: string, nowIso: string): number {
    return this.db.runInTransaction((conn) => {
      conn
        .prepare(
          `UPDATE colab_owned_runtimes
           SET exec_count = exec_count + 1,
               phase = 'exec',
               updated_at = ?
           WHERE runtime_id = ?`,
        )
        .run(nowIso, runtimeId);
      const row = conn
        .prepare("SELECT exec_count FROM colab_owned_runtimes WHERE runtime_id = ?")
        .get(runtimeId) as { exec_count: number } | undefined;
      this.db.bumpStateVersionInTx();
      return Number(row?.exec_count ?? 1);
    });
  }

  recordExecCompleted(params: {
    runtimeId: string;
    outputs: ColabRemoteOutputRecord[];
    nowIso: string;
  }): void {
    this.db.runInTransaction((conn) => {
      conn
        .prepare(
          `UPDATE colab_owned_runtimes
           SET exec_completed_at = ?,
               remote_output_manifest_json = ?,
               updated_at = ?
           WHERE runtime_id = ?`,
        )
        .run(params.nowIso, JSON.stringify(params.outputs), params.nowIso, params.runtimeId);
      this.db.bumpStateVersionInTx();
    });
  }

  updateRemoteOutputs(runtimeId: string, outputs: ColabRemoteOutputRecord[], nowIso: string): void {
    this.db.runInTransaction((conn) => {
      conn
        .prepare(
          `UPDATE colab_owned_runtimes
           SET remote_output_manifest_json = ?,
               updated_at = ?
           WHERE runtime_id = ?`,
        )
        .run(JSON.stringify(outputs), nowIso, runtimeId);
      this.db.bumpStateVersionInTx();
    });
  }

  recordSettledCu(runtimeId: string, settledCuMinor: number, nowIso: string): void {
    this.db.runInTransaction((conn) => {
      conn
        .prepare(
          `UPDATE colab_owned_runtimes
           SET settled_cu_minor = ?,
               updated_at = ?
           WHERE runtime_id = ?`,
        )
        .run(Math.max(0, Math.round(settledCuMinor)), nowIso, runtimeId);
      this.db.bumpStateVersionInTx();
    });
  }

  recordReleaseVerified(params: {
    runtimeId: string;
    evidence: ColabReleaseEvidenceView;
    settledCuMinor?: number | null;
    nowIso: string;
  }): void {
    this.db.runInTransaction((conn) => {
      conn
        .prepare(
          `UPDATE colab_owned_runtimes
           SET status = 'released_verified',
               phase = 'release_verify',
               release_evidence_json = ?,
               settled_cu_minor = COALESCE(?, settled_cu_minor),
               last_error = NULL,
               updated_at = ?
           WHERE runtime_id = ?`,
        )
        .run(
          JSON.stringify(params.evidence),
          params.settledCuMinor !== undefined && params.settledCuMinor !== null
            ? Math.max(0, Math.round(params.settledCuMinor))
            : null,
          params.nowIso,
          params.runtimeId,
        );
      this.db.bumpStateVersionInTx();
    });
  }

  recordReleasePending(params: {
    runtimeId: string;
    evidence: ColabReleaseEvidenceView;
    errorMessage: string;
    nowIso: string;
  }): void {
    this.db.runInTransaction((conn) => {
      conn
        .prepare(
          `UPDATE colab_owned_runtimes
           SET status = 'release_pending',
               phase = 'release_verify',
               release_evidence_json = ?,
               last_error = ?,
               updated_at = ?
           WHERE runtime_id = ?`,
        )
        .run(
          JSON.stringify(params.evidence),
          sanitizeDisplayText(params.errorMessage, 240),
          params.nowIso,
          params.runtimeId,
        );
      this.db.bumpStateVersionInTx();
    });
  }

  recordNotCreated(params: {
    runtimeId: string;
    reason: string;
    nowIso: string;
  }): void {
    this.db.runInTransaction((conn) => {
      conn
        .prepare(
          `UPDATE colab_owned_runtimes
           SET status = 'not_created',
               phase = 'prepare',
               last_error = ?,
               updated_at = ?
           WHERE runtime_id = ?`,
        )
        .run(sanitizeDisplayText(params.reason, 240), params.nowIso, params.runtimeId);
      this.db.bumpStateVersionInTx();
    });
  }

  getByRuntimeId(runtimeId: string): StoredColabOwnedRuntimeRow | null {
    const row = this.db
      .getConnection()
      .prepare("SELECT * FROM colab_owned_runtimes WHERE runtime_id = ?")
      .get(runtimeId) as StoredColabOwnedRuntimeRow | undefined;
    return row ?? null;
  }

  getByAttemptId(attemptId: string): StoredColabOwnedRuntimeRow | null {
    const row = this.db
      .getConnection()
      .prepare(
        "SELECT * FROM colab_owned_runtimes WHERE attempt_id = ? ORDER BY created_at DESC LIMIT 1",
      )
      .get(attemptId) as StoredColabOwnedRuntimeRow | undefined;
    return row ?? null;
  }

  getByJobAndStep(jobId: string, stepId: string): StoredColabOwnedRuntimeRow | null {
    const row = this.db
      .getConnection()
      .prepare(
        `SELECT * FROM colab_owned_runtimes
         WHERE job_id = ? AND step_id = ?
         ORDER BY created_at DESC
         LIMIT 1`,
      )
      .get(jobId, stepId) as StoredColabOwnedRuntimeRow | undefined;
    return row ?? null;
  }

  getBySessionOrEndpoint(query: {
    endpoint?: string;
    sessionName?: string;
  }): StoredColabOwnedRuntimeRow | null {
    const conn = this.db.getConnection();
    if (query.endpoint) {
      const byEp = conn
        .prepare(
          "SELECT * FROM colab_owned_runtimes WHERE endpoint = ? ORDER BY created_at DESC LIMIT 1",
        )
        .get(query.endpoint) as StoredColabOwnedRuntimeRow | undefined;
      if (byEp) {
        return byEp;
      }
    }
    if (query.sessionName && query.sessionName !== "?") {
      const bySess = conn
        .prepare(
          "SELECT * FROM colab_owned_runtimes WHERE session_name = ? ORDER BY created_at DESC LIMIT 1",
        )
        .get(query.sessionName) as StoredColabOwnedRuntimeRow | undefined;
      if (bySess) {
        return bySess;
      }
    }
    return null;
  }

  isHubOwnedForJob(params: {
    runtimeId: string;
    projectId: string;
    jobId?: string;
    sessionName?: string;
  }): StoredColabOwnedRuntimeRow | null {
    const row = this.getByRuntimeId(params.runtimeId);
    if (!row) {
      return null;
    }
    if (row.origin !== "hub_owned" || row.project_id !== params.projectId) {
      return null;
    }
    if (params.jobId && row.job_id !== params.jobId) {
      return null;
    }
    if (params.sessionName && row.session_name !== params.sessionName) {
      return null;
    }
    return row;
  }

  getRemoteOutputs(row: StoredColabOwnedRuntimeRow): ColabRemoteOutputRecord[] {
    return safeJsonParse<ColabRemoteOutputRecord[]>(row.remote_output_manifest_json, []);
  }

  getReleaseEvidence(row: StoredColabOwnedRuntimeRow): ColabReleaseEvidenceView | null {
    return safeJsonParse<ColabReleaseEvidenceView | null>(row.release_evidence_json, null);
  }

  listPhaseEvents(runtimeId: string): ColabShortJobPhaseEventView[] {
    const rows = this.db
      .getConnection()
      .prepare(
        `SELECT * FROM colab_short_job_phases
         WHERE runtime_id = ?
         ORDER BY id ASC`,
      )
      .all(runtimeId) as unknown as StoredColabPhaseRow[];

    // Keep latest status per phase in canonical 6-step order
    const latestByPhase = new Map<ColabShortJobPhaseName, StoredColabPhaseRow>();
    for (const row of rows) {
      latestByPhase.set(row.phase, row);
    }

    const views: ColabShortJobPhaseEventView[] = [];
    for (const phase of PHASE_ORDER) {
      const found = latestByPhase.get(phase);
      if (found) {
        views.push({
          phase,
          phaseLabel: COLAB_SHORT_JOB_PHASE_LABELS[phase],
          status: found.status,
          summary: found.summary,
          updatedAt: found.created_at,
        });
      } else {
        views.push({
          phase,
          phaseLabel: COLAB_SHORT_JOB_PHASE_LABELS[phase],
          status: "pending",
          summary: "尚未进入该阶段",
          updatedAt: "",
        });
      }
    }
    return views;
  }

  toStepSummary(row: StoredColabOwnedRuntimeRow): ColabShortJobStepSummary {
    const evidence = this.getReleaseEvidence(row);
    const phases = this.listPhaseEvents(row.runtime_id);
    return {
      runtimeId: row.runtime_id,
      sessionName: row.session_name,
      endpoint: row.endpoint,
      hardware: row.hardware,
      status: row.status,
      reservedCuDisplay: formatMinorUnits(
        Number(row.reserved_cu_minor),
        UNIT_SCALES.colabCu,
        "CU",
      ),
      settledCuDisplay:
        row.settled_cu_minor !== null
          ? formatMinorUnits(Number(row.settled_cu_minor), UNIT_SCALES.colabCu, "CU")
          : null,
      execCount: Number(row.exec_count),
      phases,
      releaseEvidence: evidence,
    };
  }

  getLatestForProject(projectId: string): ColabShortJobStepSummary | null {
    const row = this.db
      .getConnection()
      .prepare(
        `SELECT * FROM colab_owned_runtimes
         WHERE project_id = ?
         ORDER BY updated_at DESC, created_at DESC
         LIMIT 1`,
      )
      .get(projectId) as StoredColabOwnedRuntimeRow | undefined;
    return row ? this.toStepSummary(row) : null;
  }

  listReleasePendingForProject(projectId: string): ColabReleasePendingAlertView[] {
    const rows = this.db
      .getConnection()
      .prepare(
        `SELECT * FROM colab_owned_runtimes
         WHERE project_id = ? AND status = 'release_pending'
         ORDER BY updated_at DESC`,
      )
      .all(projectId) as unknown as StoredColabOwnedRuntimeRow[];

    return rows.map((row) => {
      const evidence = this.getReleaseEvidence(row);
      return {
        runtimeId: row.runtime_id,
        jobId: row.job_id,
        stepId: row.step_id,
        sessionName: row.session_name,
        endpoint: row.endpoint,
        hardware: row.hardware,
        message:
          evidence?.summary ??
          row.last_error ??
          `自建 Colab 实例 [${row.session_name}] 停机尚未经后端 sessions 证实，仍可能持续消耗 CU，请立即人工核对并终止！`,
        officialManageUrl: evidence?.officialManageUrl ?? COLAB_OFFICIAL_URL,
        manualVerifySteps:
          evidence?.manualVerifySteps && evidence.manualVerifySteps.length > 0
            ? evidence.manualVerifySteps
            : buildDefaultManualVerifySteps(row.session_name, row.endpoint),
        detectedAt: row.updated_at,
      };
    });
  }

  upsertLongJobMonitor(params: {
    runtimeId: string;
    sessionName: string;
    endpoint: string | null;
    projectId: string;
    jobId: string;
    stepId: string;
    attemptId: string;
    hardware: string;
    templateKind: ColabTemplateKind;
    templateLabel: string;
    templateSha256: string;
    jobMode: "long_smoke_trial" | "long_full_training";
    supervisionState: ColabLongJobSupervisionState;
    progressPercent: number;
    currentStage: string;
    currentEpoch: number;
    totalEpochs: number | null;
    currentTrainStep: number;
    latestLogSummary: string;
    recentLogs: string[];
    startedAt: string;
    elapsedSeconds: number;
    stopDeadlineAt: string;
    proactiveStopAt: string;
    provisionMarginMinutes: number;
    downloadMarginMinutes: number;
    reclaimMarginMinutes: number;
    reservedCuMinor: number;
    estimatedRemainingCuMinor: number;
    lastHeartbeatAt: string | null;
    heartbeatMissedCount: number;
    clockJumpDetected: boolean;
    downloadFailureBoundedTeardown: boolean;
    pausePreservesSupervisionNote: string | null;
    unsavedProgressSummary: string;
    trainingReportKind: ColabTrainingReportKind | null;
    stopTriggerReason: ColabLongJobStopReason | null;
    nowIso: string;
  }): void {
    const safeLogs = params.recentLogs.slice(-12).map((l) => sanitizeDisplayText(l, 220));
    this.db.runInTransaction((conn) => {
      conn
        .prepare(
          `INSERT INTO colab_long_job_monitors (
            runtime_id, session_name, endpoint, project_id, job_id, step_id, attempt_id,
            hardware, template_kind, template_label, template_sha256, job_mode,
            supervision_state, progress_percent, current_stage, current_epoch, total_epochs,
            current_train_step, latest_log_summary, recent_logs_json, started_at,
            elapsed_seconds, stop_deadline_at, proactive_stop_at,
            provision_margin_minutes, download_margin_minutes, reclaim_margin_minutes,
            reserved_cu_minor, estimated_remaining_cu_minor, last_heartbeat_at,
            heartbeat_missed_count, clock_jump_detected, download_failure_bounded_teardown,
            pause_preserves_supervision_note, unsaved_progress_summary,
            training_report_kind, stop_trigger_reason, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(runtime_id) DO UPDATE SET
            endpoint = COALESCE(excluded.endpoint, colab_long_job_monitors.endpoint),
            supervision_state = excluded.supervision_state,
            progress_percent = excluded.progress_percent,
            current_stage = excluded.current_stage,
            current_epoch = excluded.current_epoch,
            total_epochs = COALESCE(excluded.total_epochs, colab_long_job_monitors.total_epochs),
            current_train_step = excluded.current_train_step,
            latest_log_summary = excluded.latest_log_summary,
            recent_logs_json = excluded.recent_logs_json,
            elapsed_seconds = excluded.elapsed_seconds,
            estimated_remaining_cu_minor = excluded.estimated_remaining_cu_minor,
            last_heartbeat_at = COALESCE(excluded.last_heartbeat_at, colab_long_job_monitors.last_heartbeat_at),
            heartbeat_missed_count = excluded.heartbeat_missed_count,
            clock_jump_detected = excluded.clock_jump_detected,
            download_failure_bounded_teardown = excluded.download_failure_bounded_teardown,
            pause_preserves_supervision_note = excluded.pause_preserves_supervision_note,
            unsaved_progress_summary = excluded.unsaved_progress_summary,
            training_report_kind = COALESCE(excluded.training_report_kind, colab_long_job_monitors.training_report_kind),
            stop_trigger_reason = COALESCE(excluded.stop_trigger_reason, colab_long_job_monitors.stop_trigger_reason),
            updated_at = excluded.updated_at`,
        )
        .run(
          params.runtimeId,
          params.sessionName,
          params.endpoint ? sanitizeDisplayText(params.endpoint, 96) : null,
          params.projectId,
          params.jobId,
          params.stepId,
          params.attemptId,
          sanitizeDisplayText(params.hardware, 32),
          params.templateKind,
          sanitizeDisplayText(params.templateLabel, 120),
          params.templateSha256,
          params.jobMode,
          params.supervisionState,
          Math.max(0, Math.min(100, Math.round(params.progressPercent))),
          sanitizeDisplayText(params.currentStage, 120),
          Math.max(0, Math.floor(params.currentEpoch)),
          params.totalEpochs !== null ? Math.max(1, Math.floor(params.totalEpochs)) : null,
          Math.max(0, Math.floor(params.currentTrainStep)),
          sanitizeDisplayText(params.latestLogSummary, 240),
          JSON.stringify(safeLogs),
          params.startedAt,
          Math.max(0, Math.round(params.elapsedSeconds)),
          params.stopDeadlineAt,
          params.proactiveStopAt,
          Math.max(0, Math.round(params.provisionMarginMinutes)),
          Math.max(0, Math.round(params.downloadMarginMinutes)),
          Math.max(0, Math.round(params.reclaimMarginMinutes)),
          Math.max(0, Math.round(params.reservedCuMinor)),
          Math.max(0, Math.round(params.estimatedRemainingCuMinor)),
          params.lastHeartbeatAt,
          Math.max(0, Math.floor(params.heartbeatMissedCount)),
          params.clockJumpDetected ? 1 : 0,
          params.downloadFailureBoundedTeardown ? 1 : 0,
          params.pausePreservesSupervisionNote
            ? sanitizeDisplayText(params.pausePreservesSupervisionNote, 220)
            : null,
          sanitizeDisplayText(params.unsavedProgressSummary, 240),
          params.trainingReportKind,
          params.stopTriggerReason,
          params.nowIso,
          params.nowIso,
        );
      this.db.bumpStateVersionInTx();
    });
  }

  recordCheckpoint(params: {
    checkpointId: string;
    runtimeId: string;
    projectId: string;
    jobId: string;
    stepId: string;
    fileName: string;
    remotePath: string;
    relativePath: string | null;
    stagingFilePath: string | null;
    epoch: number | null;
    trainStep: number | null;
    sizeBytes: number;
    remoteSha256: string | null;
    localSha256: string | null;
    digestMatched: boolean;
    archiveStatus: ColabCheckpointArchiveStatus;
    note: string;
    savedAt: string;
  }): void {
    this.db.runInTransaction((conn) => {
      conn
        .prepare(
          `INSERT INTO colab_checkpoints (
            checkpoint_id, runtime_id, project_id, job_id, step_id,
            file_name, remote_path, relative_path, staging_file_path,
            epoch, train_step, size_bytes, remote_sha256, local_sha256,
            digest_matched, archive_status, note, saved_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(runtime_id, remote_path) DO UPDATE SET
            relative_path = COALESCE(excluded.relative_path, colab_checkpoints.relative_path),
            staging_file_path = COALESCE(excluded.staging_file_path, colab_checkpoints.staging_file_path),
            epoch = COALESCE(excluded.epoch, colab_checkpoints.epoch),
            train_step = COALESCE(excluded.train_step, colab_checkpoints.train_step),
            size_bytes = CASE WHEN excluded.size_bytes > 0 THEN excluded.size_bytes ELSE colab_checkpoints.size_bytes END,
            remote_sha256 = COALESCE(excluded.remote_sha256, colab_checkpoints.remote_sha256),
            local_sha256 = COALESCE(excluded.local_sha256, colab_checkpoints.local_sha256),
            digest_matched = excluded.digest_matched,
            archive_status = excluded.archive_status,
            note = excluded.note,
            saved_at = excluded.saved_at`,
        )
        .run(
          params.checkpointId,
          params.runtimeId,
          params.projectId,
          params.jobId,
          params.stepId,
          sanitizeDisplayText(params.fileName, 120),
          sanitizeDisplayText(params.remotePath, 240),
          params.relativePath ? sanitizeDisplayText(params.relativePath, 240) : null,
          params.stagingFilePath,
          params.epoch,
          params.trainStep,
          Math.max(0, Math.floor(params.sizeBytes)),
          params.remoteSha256,
          params.localSha256,
          params.digestMatched ? 1 : 0,
          params.archiveStatus,
          sanitizeDisplayText(params.note, 240),
          params.savedAt,
        );
      this.db.bumpStateVersionInTx();
    });
  }

  listCheckpointsForRuntime(runtimeId: string): ColabCheckpointView[] {
    const rows = this.db
      .getConnection()
      .prepare(
        `SELECT * FROM colab_checkpoints
         WHERE runtime_id = ?
         ORDER BY saved_at ASC, checkpoint_id ASC`,
      )
      .all(runtimeId) as unknown as StoredColabCheckpointRow[];

    return rows.map((r) => {
      const sha = r.local_sha256 ?? r.remote_sha256 ?? "";
      return {
        checkpointId: r.checkpoint_id,
        runtimeId: r.runtime_id,
        jobId: r.job_id,
        stepId: r.step_id,
        fileName: r.file_name,
        remotePath: r.remote_path,
        relativePath: r.relative_path,
        epoch: r.epoch !== null ? Number(r.epoch) : null,
        trainStep: r.train_step !== null ? Number(r.train_step) : null,
        sizeBytes: Number(r.size_bytes),
        remoteSha256: r.remote_sha256,
        localSha256: r.local_sha256,
        shortSha256: sha ? sha.slice(0, 12) : "未校验",
        digestMatched: Boolean(r.digest_matched),
        archiveStatus: r.archive_status,
        note: r.note,
        savedAt: r.saved_at,
      };
    });
  }

  listStoredCheckpointRowsForRuntime(runtimeId: string): StoredColabCheckpointRow[] {
    return this.db
      .getConnection()
      .prepare(
        `SELECT * FROM colab_checkpoints
         WHERE runtime_id = ?
         ORDER BY saved_at ASC, checkpoint_id ASC`,
      )
      .all(runtimeId) as unknown as StoredColabCheckpointRow[];
  }

  getLongJobMonitorRowByRuntimeId(runtimeId: string): StoredColabLongJobMonitorRow | null {
    const row = this.db
      .getConnection()
      .prepare("SELECT * FROM colab_long_job_monitors WHERE runtime_id = ?")
      .get(runtimeId) as StoredColabLongJobMonitorRow | undefined;
    return row ?? null;
  }

  getLongJobMonitorRowByAttemptId(attemptId: string): StoredColabLongJobMonitorRow | null {
    const row = this.db
      .getConnection()
      .prepare(
        "SELECT * FROM colab_long_job_monitors WHERE attempt_id = ? ORDER BY updated_at DESC LIMIT 1",
      )
      .get(attemptId) as StoredColabLongJobMonitorRow | undefined;
    return row ?? null;
  }

  getLongJobMonitorRowByJobAndStep(
    jobId: string,
    stepId: string,
  ): StoredColabLongJobMonitorRow | null {
    const row = this.db
      .getConnection()
      .prepare(
        `SELECT * FROM colab_long_job_monitors
         WHERE job_id = ? AND step_id = ?
         ORDER BY updated_at DESC
         LIMIT 1`,
      )
      .get(jobId, stepId) as StoredColabLongJobMonitorRow | undefined;
    return row ?? null;
  }

  toLongJobMonitorView(row: StoredColabLongJobMonitorRow): ColabLongJobMonitorView {
    const owned = this.getByRuntimeId(row.runtime_id);
    const checkpoints = this.listCheckpointsForRuntime(row.runtime_id);
    const verifiedCheckpoints = checkpoints.filter((c) => c.archiveStatus === "archived_verified");
    const latestCheckpoint =
      verifiedCheckpoints.length > 0
        ? verifiedCheckpoints[verifiedCheckpoints.length - 1]!
        : checkpoints.length > 0
          ? checkpoints[checkpoints.length - 1]!
          : null;
    const elapsedSec = Math.max(0, Number(row.elapsed_seconds));
    const mins = Math.floor(elapsedSec / 60);
    const secs = elapsedSec % 60;
    const elapsedDisplay = mins > 0 ? `${mins} 分 ${secs} 秒` : `${secs} 秒`;

    return {
      runtimeId: row.runtime_id,
      sessionName: row.session_name,
      endpoint: owned?.endpoint ?? row.endpoint,
      jobId: row.job_id,
      stepId: row.step_id,
      hardware: row.hardware,
      templateKind: row.template_kind,
      templateLabel: row.template_label,
      jobMode: row.job_mode,
      supervisionState: row.supervision_state,
      supervisionStateLabel: COLAB_LONG_JOB_STATE_LABELS[row.supervision_state],
      progressPercent: Number(row.progress_percent),
      currentStage: row.current_stage,
      currentEpoch: Number(row.current_epoch),
      totalEpochs: row.total_epochs !== null ? Number(row.total_epochs) : null,
      currentTrainStep: Number(row.current_train_step),
      latestLogSummary: row.latest_log_summary,
      recentLogs: safeJsonParse<string[]>(row.recent_logs_json, []),
      startedAt: row.started_at,
      elapsedSeconds: elapsedSec,
      elapsedDisplay,
      stopDeadlineAt: row.stop_deadline_at,
      proactiveStopAt: row.proactive_stop_at,
      provisionMarginMinutes: Number(row.provision_margin_minutes),
      downloadMarginMinutes: Number(row.download_margin_minutes),
      reclaimMarginMinutes: Number(row.reclaim_margin_minutes),
      reservedCuDisplay: formatMinorUnits(
        Number(row.reserved_cu_minor),
        UNIT_SCALES.colabCu,
        "CU",
      ),
      estimatedRemainingCuDisplay: formatMinorUnits(
        Number(row.estimated_remaining_cu_minor),
        UNIT_SCALES.colabCu,
        "CU",
      ),
      lastHeartbeatAt: row.last_heartbeat_at,
      heartbeatMissedCount: Number(row.heartbeat_missed_count),
      clockJumpDetected: Boolean(row.clock_jump_detected),
      downloadFailureBoundedTeardown: Boolean(row.download_failure_bounded_teardown),
      pausePreservesSupervisionNote: row.pause_preserves_supervision_note,
      latestCheckpoint,
      checkpoints,
      unsavedProgressSummary: row.unsaved_progress_summary,
      trainingReportKind: row.training_report_kind,
      trainingReportKindLabel: row.training_report_kind
        ? COLAB_TRAINING_REPORT_KIND_LABELS[row.training_report_kind]
        : null,
      trainingReportDisclaimer: row.training_report_kind
        ? getTrainingReportDisclaimer(row.training_report_kind)
        : null,
      stopTriggerReason: row.stop_trigger_reason,
      releaseEvidence: owned ? this.getReleaseEvidence(owned) : null,
      updatedAt: row.updated_at,
    };
  }

  getLongJobMonitorByJobAndStep(jobId: string, stepId: string): ColabLongJobMonitorView | null {
    const row = this.getLongJobMonitorRowByJobAndStep(jobId, stepId);
    return row ? this.toLongJobMonitorView(row) : null;
  }

  getLatestLongJobForProject(projectId: string): ColabLongJobMonitorView | null {
    const row = this.db
      .getConnection()
      .prepare(
        `SELECT * FROM colab_long_job_monitors
         WHERE project_id = ?
         ORDER BY
           CASE
             WHEN supervision_state IN ('running', 'saving_checkpoint', 'stopping', 'release_pending') THEN 0
             ELSE 1
           END ASC,
           updated_at DESC,
           created_at DESC
         LIMIT 1`,
      )
      .get(projectId) as StoredColabLongJobMonitorRow | undefined;
    return row ? this.toLongJobMonitorView(row) : null;
  }

  /**
   * Returns a `KnownOwnedRuntimeLookup` adapter injected into `ColabReadOnlyAdapter` so
   * Hub-created runtimes persisted in `colab_owned_runtimes` automatically classify as
   * `hub_owned` (`本任务自建`) for the owning project and `external_owned` for other projects.
   */
  asOwnedRuntimeLookup(): KnownOwnedRuntimeLookup {
    return {
      lookup: (query: KnownOwnedRuntimeQuery): KnownOwnedRuntimeRecord | null => {
        const matched = this.getBySessionOrEndpoint({
          endpoint: query.endpoint,
          sessionName: query.sessionName,
        });
        if (!matched) {
          return null;
        }
        const statusDesc =
          matched.status === "release_pending"
            ? "（待释放核实 RELEASE_PENDING — 请立即核对官方管理页）"
            : matched.status === "released_verified"
              ? "（原记录已释放核验，但后端仍出现请立即核查）"
              : "（受控短任务自建实例，允许受控回收）";
        return {
          endpoint: matched.endpoint ?? undefined,
          sessionName: matched.session_name,
          projectId: matched.project_id,
          jobId: matched.job_id,
          origin: "hub_owned",
          reason: `已匹配当前项目 Hub 自建运行时台账（任务 ${matched.job_id} / 步骤 ${matched.step_id} / 实例 ${matched.runtime_id}）${statusDesc}`,
        };
      },
    };
  }
}

export function buildDefaultManualVerifySteps(
  sessionName: string,
  endpoint: string | null,
): string[] {
  const idLabel = endpoint ? `[${sessionName}]（${endpoint}）` : `[${sessionName}]`;
  return [
    `打开 Colab 官方管理页（${COLAB_OFFICIAL_URL}）→ 点击右上角「资源 / 管理会话」，核对实例 ${idLabel} 是否仍在活动列表中。`,
    "在本机终端执行只读命令 `colab sessions` 与 `colab usage`，核实活动实例与消耗速率（CU/h）是否已归零。",
    "若该自建实例仍在运行，请在 Colab 官方管理页手动终止后，回到 AI Hub 点击「刷新状态」与「核对原任务」确认释放并消除告警。",
  ];
}
