import type { DatabaseSync } from "node:sqlite";
import {
  HUB_ERROR_CODES,
  HubError,
  SUBMISSION_PHASE_LABELS,
  SUBMISSION_RESOURCE_STATE_LABELS,
  isGlobalToolboxId,
  sanitizeDisplayText,
  type JobDetailView,
  type JobStepView,
  type OverviewPriorityAlertItem,
  type OverviewPriorityAlertsView,
  type PlatformId,
  type SubmissionLifecycleRecordView,
  type SubmissionPhase,
  type SubmissionResourceState,
} from "../shared/index.js";
import type { HubDatabase } from "../storage/index.js";

export const R06_INVARIANTS_SUMMARY =
  "取消不代表退款；取回已有文件绝不重新生成；结果未明项严禁盲目重投，须先核对原记录。";

const PLATFORM_OFFICIAL_VERIFY_HINTS: Record<PlatformId, string> = {
  colab: "https://colab.research.google.com/",
  flow: "https://labs.google/fx/tools/flow",
  aistudio: "https://aistudio.google.com/prompts/new_chat",
};

const PHASE_SEVERITY_ORDER: Record<SubmissionPhase, number> = {
  outcome_unknown: 5,
  accepted: 4,
  pending_settlement: 3,
  unsubmitted: 2,
  saved: 1,
};

const RESOURCE_SEVERITY_ORDER: Record<SubmissionResourceState, number> = {
  release_pending: 4,
  active: 3,
  released_verified: 1,
  none: 0,
};

interface StoredSubmissionLifecycleRow {
  job_id: string;
  step_id: string;
  attempt_id: string | null;
  project_id: string;
  request_key: string;
  platform: PlatformId;
  submission_phase: SubmissionPhase;
  resource_state: SubmissionResourceState;
  remote_ref: string | null;
  cancel_does_not_imply_refund: number;
  fetch_only_zero_regeneration: number;
  evidence_summary: string;
  updated_at: string;
}

interface StoredIdempotencyLockRow {
  project_id: string;
  request_key: string;
  payload_fingerprint: string;
  job_id: string;
  created_at: string;
}

export interface AcquireSubmissionParams {
  projectId: string;
  requestKey: string;
  payloadFingerprint: string;
  jobId: string;
  createdAt?: string;
}

export interface AcquireSubmissionResult {
  deduplicated: boolean;
  existingJobId: string | null;
  acquiredJobId: string;
  record: StoredIdempotencyLockRow;
}

export interface PreSubmitCommitmentParams {
  jobId: string;
  stepId: string;
  attemptId?: string | null;
  projectId: string;
  requestKey: string;
  platform: PlatformId;
  submissionPhase?: SubmissionPhase;
  resourceState?: SubmissionResourceState;
  remoteRef?: string | null;
  evidenceSummary?: string;
  updatedAt?: string;
}

export interface LifecycleTransitionParams {
  jobId: string;
  stepId: string;
  attemptId?: string | null;
  submissionPhase?: SubmissionPhase;
  resourceState?: SubmissionResourceState;
  remoteRef?: string | null;
  evidenceSummary?: string;
  /** Only set true when a verified reconciliation or recovery explicitly resets a saved step. */
  allowRegressFromSaved?: boolean;
  updatedAt?: string;
}

export interface UnsubmittedRetryEligibility {
  eligible: boolean;
  phase: SubmissionPhase;
  resourceState: SubmissionResourceState;
  attemptId: string | null;
  evidenceSummary: string;
  blockReason: string | null;
}

export interface OverviewPriorityAlertOptions {
  clock?: () => Date;
  colabReleasePendingAlerts?: Array<{
    runtimeId: string;
    jobId: string;
    stepId: string;
    sessionName: string;
    endpoint?: string | null;
    hardware?: string;
    message?: string;
  }>;
  pendingHandoffs?: Array<{
    handoffRef: string;
    jobId?: string;
    stepId?: string;
    targetModel?: string;
  }>;
  pendingPolicyProposalCount?: number;
  pendingGrantCount?: number;
}

function resolveConnection(dbOrConn: HubDatabase | DatabaseSync): DatabaseSync {
  return "getConnection" in dbOrConn && typeof dbOrConn.getConnection === "function"
    ? dbOrConn.getConnection()
    : (dbOrConn as DatabaseSync);
}

function mapLifecycleRow(row: StoredSubmissionLifecycleRow): SubmissionLifecycleRecordView {
  return {
    jobId: row.job_id,
    stepId: row.step_id,
    attemptId: row.attempt_id,
    projectId: row.project_id,
    requestKey: row.request_key,
    platform: row.platform,
    submissionPhase: row.submission_phase,
    submissionPhaseLabel: SUBMISSION_PHASE_LABELS[row.submission_phase],
    resourceState: row.resource_state,
    resourceStateLabel: SUBMISSION_RESOURCE_STATE_LABELS[row.resource_state],
    remoteRef: row.remote_ref,
    cancelDoesNotImplyRefund: true,
    fetchOnlyZeroRegeneration: true,
    evidenceSummary: row.evidence_summary,
    updatedAt: row.updated_at,
  };
}

function tableExists(conn: DatabaseSync, tableName: string): boolean {
  const row = conn
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName) as { name: string } | undefined;
  return Boolean(row);
}

/**
 * R06 (#54): Idempotent schema bootstrap for durable pre-submit lifecycle persistence
 * and atomic request deduplication locks. Deliberately outside src/storage/migrations.ts
 * to avoid migration version conflicts across parallel feature branches.
 */
export function ensureSubmissionGuardSchema(dbOrConn: HubDatabase | DatabaseSync): void {
  const conn = resolveConnection(dbOrConn);
  conn.exec(`
    CREATE TABLE IF NOT EXISTS submission_lifecycle_records (
      job_id TEXT NOT NULL,
      step_id TEXT NOT NULL,
      attempt_id TEXT NULL,
      project_id TEXT NOT NULL,
      request_key TEXT NOT NULL,
      platform TEXT NOT NULL,
      submission_phase TEXT NOT NULL DEFAULT 'unsubmitted'
        CHECK(submission_phase IN ('unsubmitted', 'outcome_unknown', 'accepted', 'saved', 'pending_settlement')),
      resource_state TEXT NOT NULL DEFAULT 'none'
        CHECK(resource_state IN ('none', 'active', 'release_pending', 'released_verified')),
      remote_ref TEXT NULL,
      cancel_does_not_imply_refund INTEGER NOT NULL DEFAULT 1,
      fetch_only_zero_regeneration INTEGER NOT NULL DEFAULT 1,
      evidence_summary TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL,
      PRIMARY KEY (job_id, step_id)
    );

    CREATE INDEX IF NOT EXISTS idx_submission_lifecycle_project_req
      ON submission_lifecycle_records (project_id, request_key);

    CREATE INDEX IF NOT EXISTS idx_submission_lifecycle_project_phase
      ON submission_lifecycle_records (project_id, submission_phase);

    CREATE INDEX IF NOT EXISTS idx_submission_lifecycle_project_resource
      ON submission_lifecycle_records (project_id, resource_state);

    CREATE TABLE IF NOT EXISTS submission_idempotency_locks (
      project_id TEXT NOT NULL,
      request_key TEXT NOT NULL,
      payload_fingerprint TEXT NOT NULL,
      job_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (project_id, request_key)
    );
  `);
}

/**
 * Atomic idempotency & double-click / Agent-resend deduplication inside an active SQLite
 * BEGIN IMMEDIATE transaction.
 * - Same (projectId, requestKey) + same payloadFingerprint -> { deduplicated: true, existingJobId }
 * - Same (projectId, requestKey) + different payloadFingerprint -> throws IDEMPOTENCY_CONFLICT
 * - New (projectId, requestKey) -> atomically records lock and returns { deduplicated: false }
 */
export function acquireOrDeduplicateSubmissionInTx(
  conn: DatabaseSync,
  params: AcquireSubmissionParams,
): AcquireSubmissionResult {
  ensureSubmissionGuardSchema(conn);
  const nowIso = params.createdAt ?? new Date().toISOString();
  const existingLock = conn
    .prepare(
      `SELECT project_id, request_key, payload_fingerprint, job_id, created_at
       FROM submission_idempotency_locks
       WHERE project_id = ? AND request_key = ?`,
    )
    .get(params.projectId, params.requestKey) as StoredIdempotencyLockRow | undefined;

  if (existingLock) {
    if (existingLock.payload_fingerprint !== params.payloadFingerprint) {
      throw new HubError({
        code: HUB_ERROR_CODES.IDEMPOTENCY_CONFLICT,
        message: `幂等防重锁检测到相同 requestKey（${sanitizeDisplayText(params.requestKey, 48)}）但载荷不一致（既有任务 ${existingLock.job_id}），已阻止重复提交与双倍扣费。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "如确需发起不同内容的新任务，请更换新的 requestKey；如需查看原任务请核对既有 jobId。",
      });
    }
    return {
      deduplicated: true,
      existingJobId: existingLock.job_id,
      acquiredJobId: existingLock.job_id,
      record: existingLock,
    };
  }

  // Also check existing jobs table in case a pre-R06 row exists without a lock row
  if (tableExists(conn, "jobs")) {
    const existingJob = conn
      .prepare(
        `SELECT job_id, payload_fingerprint, created_at
         FROM jobs
         WHERE project_id = ? AND request_key = ?`,
      )
      .get(params.projectId, params.requestKey) as
      | { job_id: string; payload_fingerprint: string; created_at: string }
      | undefined;
    if (existingJob) {
      if (existingJob.payload_fingerprint !== params.payloadFingerprint) {
        throw new HubError({
          code: HUB_ERROR_CODES.IDEMPOTENCY_CONFLICT,
          message: `请求唯一键（${sanitizeDisplayText(params.requestKey, 48)}）已被既有任务 ${existingJob.job_id} 占用，但本次载荷不一致，已拒绝重复提交。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "如确需发起不同内容的新任务，请更换新的 requestKey。",
        });
      }
      const backfilled: StoredIdempotencyLockRow = {
        project_id: params.projectId,
        request_key: params.requestKey,
        payload_fingerprint: existingJob.payload_fingerprint,
        job_id: existingJob.job_id,
        created_at: existingJob.created_at,
      };
      conn
        .prepare(
          `INSERT OR IGNORE INTO submission_idempotency_locks (
            project_id, request_key, payload_fingerprint, job_id, created_at
          ) VALUES (?, ?, ?, ?, ?)`,
        )
        .run(
          backfilled.project_id,
          backfilled.request_key,
          backfilled.payload_fingerprint,
          backfilled.job_id,
          backfilled.created_at,
        );
      return {
        deduplicated: true,
        existingJobId: existingJob.job_id,
        acquiredJobId: existingJob.job_id,
        record: backfilled,
      };
    }
  }

  const inserted: StoredIdempotencyLockRow = {
    project_id: params.projectId,
    request_key: params.requestKey,
    payload_fingerprint: params.payloadFingerprint,
    job_id: params.jobId,
    created_at: nowIso,
  };
  conn
    .prepare(
      `INSERT INTO submission_idempotency_locks (
        project_id, request_key, payload_fingerprint, job_id, created_at
      ) VALUES (?, ?, ?, ?, ?)`,
    )
    .run(
      inserted.project_id,
      inserted.request_key,
      inserted.payload_fingerprint,
      inserted.job_id,
      inserted.created_at,
    );

  return {
    deduplicated: false,
    existingJobId: null,
    acquiredJobId: inserted.job_id,
    record: inserted,
  };
}

/**
 * Standalone transactional wrapper executing `acquireOrDeduplicateSubmissionInTx`
 * inside SQLite `BEGIN IMMEDIATE` (guarantees zero race between panel double-click & Agent resend).
 */
export function acquireOrDeduplicateSubmission(
  db: HubDatabase,
  params: AcquireSubmissionParams,
): AcquireSubmissionResult {
  return db.runInTransaction((conn) => acquireOrDeduplicateSubmissionInTx(conn, params));
}

export function recordPreSubmitCommitmentInTx(
  conn: DatabaseSync,
  params: PreSubmitCommitmentParams,
): SubmissionLifecycleRecordView {
  ensureSubmissionGuardSchema(conn);
  const nowIso = params.updatedAt ?? new Date().toISOString();
  const phase: SubmissionPhase = params.submissionPhase ?? "unsubmitted";
  const resourceState: SubmissionResourceState = params.resourceState ?? "none";
  const evidence = sanitizeDisplayText(
    params.evidenceSummary ??
      "已在发起任何外部提交前持久化固化 jobId 与 requestKey（当前明确未提交）。",
    260,
  );

  conn
    .prepare(
      `INSERT INTO submission_lifecycle_records (
        job_id, step_id, attempt_id, project_id, request_key, platform,
        submission_phase, resource_state, remote_ref,
        cancel_does_not_imply_refund, fetch_only_zero_regeneration,
        evidence_summary, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?)
      ON CONFLICT(job_id, step_id) DO UPDATE SET
        attempt_id = COALESCE(excluded.attempt_id, submission_lifecycle_records.attempt_id),
        request_key = excluded.request_key,
        submission_phase = excluded.submission_phase,
        resource_state = excluded.resource_state,
        remote_ref = COALESCE(excluded.remote_ref, submission_lifecycle_records.remote_ref),
        cancel_does_not_imply_refund = 1,
        fetch_only_zero_regeneration = 1,
        evidence_summary = excluded.evidence_summary,
        updated_at = excluded.updated_at`,
    )
    .run(
      params.jobId,
      params.stepId,
      params.attemptId ?? null,
      params.projectId,
      params.requestKey,
      params.platform,
      phase,
      resourceState,
      params.remoteRef ?? null,
      evidence,
      nowIso,
    );

  const row = conn
    .prepare("SELECT * FROM submission_lifecycle_records WHERE job_id = ? AND step_id = ?")
    .get(params.jobId, params.stepId) as unknown as StoredSubmissionLifecycleRow;
  return mapLifecycleRow(row);
}

export function transitionSubmissionLifecycleInTx(
  conn: DatabaseSync,
  params: LifecycleTransitionParams,
): SubmissionLifecycleRecordView | null {
  ensureSubmissionGuardSchema(conn);
  const existing = conn
    .prepare("SELECT * FROM submission_lifecycle_records WHERE job_id = ? AND step_id = ?")
    .get(params.jobId, params.stepId) as unknown as StoredSubmissionLifecycleRow | undefined;

  const nowIso = params.updatedAt ?? new Date().toISOString();

  if (!existing) {
    // Gracefully backfill from jobs + job_steps if a legacy pre-R06 step transitions now
    if (!tableExists(conn, "jobs") || !tableExists(conn, "job_steps")) {
      return null;
    }
    const jobRow = conn
      .prepare("SELECT project_id, request_key FROM jobs WHERE job_id = ?")
      .get(params.jobId) as { project_id: string; request_key: string } | undefined;
    const stepRow = conn
      .prepare("SELECT platform FROM job_steps WHERE job_id = ? AND step_id = ?")
      .get(params.jobId, params.stepId) as { platform: PlatformId } | undefined;
    if (!jobRow || !stepRow) {
      return null;
    }
    return recordPreSubmitCommitmentInTx(conn, {
      jobId: params.jobId,
      stepId: params.stepId,
      attemptId: params.attemptId ?? null,
      projectId: jobRow.project_id,
      requestKey: jobRow.request_key,
      platform: stepRow.platform,
      submissionPhase: params.submissionPhase ?? "unsubmitted",
      resourceState: params.resourceState ?? "none",
      remoteRef: params.remoteRef ?? null,
      evidenceSummary: params.evidenceSummary,
      updatedAt: nowIso,
    });
  }

  let nextPhase: SubmissionPhase = params.submissionPhase ?? existing.submission_phase;
  if (
    existing.submission_phase === "saved" &&
    params.submissionPhase &&
    params.submissionPhase !== "saved" &&
    !params.allowRegressFromSaved
  ) {
    nextPhase = "saved";
  }

  let nextResourceState: SubmissionResourceState =
    params.resourceState ?? existing.resource_state;
  if (
    existing.resource_state === "released_verified" &&
    params.resourceState === "active" &&
    params.attemptId === existing.attempt_id
  ) {
    nextResourceState = "released_verified";
  }

  const nextEvidence = params.evidenceSummary
    ? sanitizeDisplayText(params.evidenceSummary, 260)
    : existing.evidence_summary;

  conn
    .prepare(
      `UPDATE submission_lifecycle_records
       SET attempt_id = COALESCE(?, attempt_id),
           submission_phase = ?,
           resource_state = ?,
           remote_ref = COALESCE(?, remote_ref),
           cancel_does_not_imply_refund = 1,
           fetch_only_zero_regeneration = 1,
           evidence_summary = ?,
           updated_at = ?
       WHERE job_id = ? AND step_id = ?`,
    )
    .run(
      params.attemptId ?? null,
      nextPhase,
      nextResourceState,
      params.remoteRef ?? null,
      nextEvidence,
      nowIso,
      params.jobId,
      params.stepId,
    );

  const updated = conn
    .prepare("SELECT * FROM submission_lifecycle_records WHERE job_id = ? AND step_id = ?")
    .get(params.jobId, params.stepId) as unknown as StoredSubmissionLifecycleRow;
  return mapLifecycleRow(updated);
}

/**
 * Inspect whether a step is explicitly eligible for `retry_unsubmitted` without throwing.
 */
export function checkUnsubmittedRetryEligibility(
  dbOrConn: HubDatabase | DatabaseSync,
  jobId: string,
  stepId: string,
): UnsubmittedRetryEligibility {
  const conn = resolveConnection(dbOrConn);
  ensureSubmissionGuardSchema(conn);

  const lifecycle = conn
    .prepare("SELECT * FROM submission_lifecycle_records WHERE job_id = ? AND step_id = ?")
    .get(jobId, stepId) as unknown as StoredSubmissionLifecycleRow | undefined;

  let latestAttempt:
    | { attempt_id: string; status: string; submission_state: string }
    | undefined;
  if (tableExists(conn, "step_attempts")) {
    latestAttempt = conn
      .prepare(
        `SELECT attempt_id, status, submission_state
         FROM step_attempts
         WHERE job_id = ? AND step_id = ?
         ORDER BY attempt_no DESC
         LIMIT 1`,
      )
      .get(jobId, stepId) as
      | { attempt_id: string; status: string; submission_state: string }
      | undefined;
  }

  let stepStatus: string | undefined;
  if (tableExists(conn, "job_steps")) {
    const row = conn
      .prepare("SELECT status FROM job_steps WHERE job_id = ? AND step_id = ?")
      .get(jobId, stepId) as { status: string } | undefined;
    stepStatus = row?.status;
  }

  if (lifecycle) {
    if (lifecycle.submission_phase !== "unsubmitted") {
      return {
        eligible: false,
        phase: lifecycle.submission_phase,
        resourceState: lifecycle.resource_state,
        attemptId: lifecycle.attempt_id ?? latestAttempt?.attempt_id ?? null,
        evidenceSummary: lifecycle.evidence_summary,
        blockReason: `当前生命周期为「${SUBMISSION_PHASE_LABELS[lifecycle.submission_phase]}（${lifecycle.submission_phase}）」，仅允许重试已证实为 unsubmitted（明确未提交）的项。`,
      };
    }
    if (
      lifecycle.resource_state === "active" ||
      lifecycle.resource_state === "release_pending"
    ) {
      return {
        eligible: false,
        phase: lifecycle.submission_phase,
        resourceState: lifecycle.resource_state,
        attemptId: lifecycle.attempt_id ?? latestAttempt?.attempt_id ?? null,
        evidenceSummary: lifecycle.evidence_summary,
        blockReason: `当前资源状态为「${SUBMISSION_RESOURCE_STATE_LABELS[lifecycle.resource_state]}（${lifecycle.resource_state}）」，存在未释放资源，禁止重投。`,
      };
    }
  }

  if (latestAttempt) {
    if (
      latestAttempt.submission_state !== "not_submitted" ||
      latestAttempt.status === "unknown_submission" ||
      latestAttempt.status === "submitting" ||
      latestAttempt.status === "running" ||
      stepStatus === "reconciling"
    ) {
      const inferredPhase: SubmissionPhase =
        latestAttempt.status === "succeeded"
          ? "saved"
          : latestAttempt.submission_state === "submitted"
            ? "accepted"
            : "outcome_unknown";
      return {
        eligible: false,
        phase: lifecycle?.submission_phase ?? inferredPhase,
        resourceState: lifecycle?.resource_state ?? "none",
        attemptId: latestAttempt.attempt_id,
        evidenceSummary: lifecycle?.evidence_summary ?? "",
        blockReason: `最近一次尝试状态为 submission_state=${latestAttempt.submission_state} / status=${latestAttempt.status}，严禁盲目重投以防重复消费。`,
      };
    }
    if (latestAttempt.status === "succeeded") {
      return {
        eligible: false,
        phase: "saved",
        resourceState: lifecycle?.resource_state ?? "none",
        attemptId: latestAttempt.attempt_id,
        evidenceSummary: lifecycle?.evidence_summary ?? "",
        blockReason: "该步骤已完成并保存产物，如需找回文件请执行仅补取（fetchOnlyZeroRegeneration）。",
      };
    }
  }

  if (!lifecycle && !latestAttempt) {
    return {
      eligible: false,
      phase: "outcome_unknown",
      resourceState: "none",
      attemptId: null,
      evidenceSummary: "",
      blockReason: `未找到任务 ${jobId} 步骤 ${stepId} 的提交前固化记录，拒绝盲目重试。`,
    };
  }

  return {
    eligible: true,
    phase: "unsubmitted",
    resourceState: lifecycle?.resource_state ?? "none",
    attemptId: lifecycle?.attempt_id ?? latestAttempt?.attempt_id ?? null,
    evidenceSummary:
      lifecycle?.evidence_summary ??
      "已证实原请求明确未提交（unsubmitted），允许安全重试。",
    blockReason: null,
  };
}

/**
 * Strict R06 (#54) retry gate:
 * ONLY returns `{ eligible: true }` when the latest lifecycle phase is explicitly verified `"unsubmitted"`.
 * HARD-BLOCKS `"outcome_unknown"`, `"accepted"`, `"saved"`, `"pending_settlement"` (and active/release_pending resources)
 * with `HUB_ERROR_CODES.SUBMISSION_UNKNOWN`.
 */
export function assertEligibleForUnsubmittedRetry(
  dbOrConn: HubDatabase | DatabaseSync,
  jobId: string,
  stepId: string,
): UnsubmittedRetryEligibility {
  const result = checkUnsubmittedRetryEligibility(dbOrConn, jobId, stepId);
  if (!result.eligible) {
    const conn = resolveConnection(dbOrConn);
    let platform: PlatformId = "flow";
    if (tableExists(conn, "job_steps")) {
      const row = conn
        .prepare("SELECT platform FROM job_steps WHERE job_id = ? AND step_id = ?")
        .get(jobId, stepId) as { platform: PlatformId } | undefined;
      if (row?.platform) {
        platform = row.platform;
      }
    }
    const verifyUrl = PLATFORM_OFFICIAL_VERIFY_HINTS[platform];
    throw new HubError({
      code: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
      message: `${result.blockReason ?? "提交状态未证实为明确未提交，已硬性拦截重试。"}（取消不代表退款；取回已有文件绝不重新生成。）`,
      retryable: false,
      possibleCharge: result.phase !== "saved",
      nextAction:
        result.phase === "saved"
          ? "如本地文件缺失或损坏，请改用 redownload_artifact 仅补取已有文件（零重新生成）。"
          : `请先调用 hub_control(action='reconcile') 核对原记录，或访问官方入口（${verifyUrl}）；仅当远端证实为 unsubmitted 后才可安全重试。`,
    });
  }
  return result;
}

/**
 * Durable pre-submit commitment ledger class used across WorkerEngine, ReconcileCoordinator,
 * JobControlController, and Wave 4 modules (R08, R14, R16, R21–R29).
 */
export class SubmissionGuardLedger {
  private readonly db: HubDatabase;

  constructor(db: HubDatabase) {
    this.db = db;
    ensureSubmissionGuardSchema(db);
  }

  acquireOrDeduplicateSubmission(params: AcquireSubmissionParams): AcquireSubmissionResult {
    return acquireOrDeduplicateSubmission(this.db, params);
  }

  acquireOrDeduplicateSubmissionInTx(
    conn: DatabaseSync,
    params: AcquireSubmissionParams,
  ): AcquireSubmissionResult {
    return acquireOrDeduplicateSubmissionInTx(conn, params);
  }

  recordPreSubmitCommitment(params: PreSubmitCommitmentParams): SubmissionLifecycleRecordView {
    return this.db.runInTransaction((conn) => recordPreSubmitCommitmentInTx(conn, params));
  }

  recordPreSubmitCommitmentInTx(
    conn: DatabaseSync,
    params: PreSubmitCommitmentParams,
  ): SubmissionLifecycleRecordView {
    return recordPreSubmitCommitmentInTx(conn, params);
  }

  transitionLifecycle(params: LifecycleTransitionParams): SubmissionLifecycleRecordView | null {
    return this.db.runInTransaction((conn) => transitionSubmissionLifecycleInTx(conn, params));
  }

  transitionLifecycleInTx(
    conn: DatabaseSync,
    params: LifecycleTransitionParams,
  ): SubmissionLifecycleRecordView | null {
    return transitionSubmissionLifecycleInTx(conn, params);
  }

  getStepLifecycle(
    jobId: string,
    stepId: string,
    expectedProjectId?: string,
  ): SubmissionLifecycleRecordView | null {
    const conn = this.db.getConnection();
    const row = conn
      .prepare("SELECT * FROM submission_lifecycle_records WHERE job_id = ? AND step_id = ?")
      .get(jobId, stepId) as unknown as StoredSubmissionLifecycleRow | undefined;
    if (!row) {
      return null;
    }
    if (expectedProjectId && row.project_id !== expectedProjectId) {
      throw new HubError({
        code: HUB_ERROR_CODES.PROJECT_NOT_FOUND,
        message: "无权在当前项目读取其他项目的任务生命周期记录。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请先切换到该任务所属项目后再查询。",
      });
    }
    return mapLifecycleRow(row);
  }

  listJobLifecycles(jobId: string): SubmissionLifecycleRecordView[] {
    const conn = this.db.getConnection();
    const rows = conn
      .prepare(
        `SELECT * FROM submission_lifecycle_records
         WHERE job_id = ?
         ORDER BY updated_at ASC, step_id ASC`,
      )
      .all(jobId) as unknown as StoredSubmissionLifecycleRow[];
    return rows.map(mapLifecycleRow);
  }

  listProjectLifecycles(projectId: string | null): SubmissionLifecycleRecordView[] {
    const conn = this.db.getConnection();
    if (!projectId) {
      return [];
    }
    const rows = isGlobalToolboxId(projectId)
      ? (conn
          .prepare(
            `SELECT * FROM submission_lifecycle_records
             ORDER BY updated_at DESC`,
          )
          .all() as unknown as StoredSubmissionLifecycleRow[])
      : (conn
          .prepare(
            `SELECT * FROM submission_lifecycle_records
             WHERE project_id = ?
             ORDER BY updated_at DESC`,
          )
          .all(projectId) as unknown as StoredSubmissionLifecycleRow[]);
    return rows.map(mapLifecycleRow);
  }

  assertEligibleForUnsubmittedRetry(jobId: string, stepId: string): UnsubmittedRetryEligibility {
    return assertEligibleForUnsubmittedRetry(this.db, jobId, stepId);
  }

  checkUnsubmittedRetryEligibility(jobId: string, stepId: string): UnsubmittedRetryEligibility {
    return checkUnsubmittedRetryEligibility(this.db, jobId, stepId);
  }

  /**
   * Enrich JobDetailView & every JobStepView with durable R06 lifecycle fields and invariants.
   */
  enrichJobDetailWithSubmissionGuard(detail: JobDetailView): JobDetailView {
    const records = this.listJobLifecycles(detail.jobId);
    const byStep = new Map<string, SubmissionLifecycleRecordView>();
    for (const r of records) {
      byStep.set(r.stepId, r);
    }

    const enrichedSteps: JobStepView[] = detail.steps.map((step) => {
      const rec = byStep.get(step.stepId);
      let phase: SubmissionPhase;
      let resourceState: SubmissionResourceState;

      if (rec) {
        phase = rec.submissionPhase;
        resourceState = rec.resourceState;
      } else {
        // Fallback inference for pre-R06 legacy records
        const latestAtt = step.attempts[step.attempts.length - 1];
        if (step.status === "completed") {
          phase =
            step.settlementSource === "estimated" || step.needsArtifactRedownload
              ? "pending_settlement"
              : "saved";
        } else if (step.status === "reconciling") {
          phase = step.needsArtifactRedownload ? "pending_settlement" : "outcome_unknown";
        } else if (step.status === "running" || step.status === "submitting") {
          phase = latestAtt?.submissionState === "submitted" ? "accepted" : "outcome_unknown";
        } else {
          phase = "unsubmitted";
        }
        const linkedRuntime = detail.runtimes.find((rt) => rt.stepId === step.stepId);
        resourceState = linkedRuntime
          ? linkedRuntime.status === "release_pending"
            ? "release_pending"
            : linkedRuntime.status === "running" || linkedRuntime.status === "stopping"
              ? "active"
              : "released_verified"
          : "none";
      }

      return {
        ...step,
        submissionPhase: phase,
        submissionPhaseLabel: SUBMISSION_PHASE_LABELS[phase],
        resourceState,
        resourceStateLabel: SUBMISSION_RESOURCE_STATE_LABELS[resourceState],
        cancelDoesNotImplyRefund: true,
        fetchOnlyZeroRegeneration: true,
        // Ensure UI retry button strictly matches the R06 unsubmitted gate
        canSafeRetry:
          Boolean(step.canSafeRetry) &&
          phase === "unsubmitted" &&
          resourceState !== "active" &&
          resourceState !== "release_pending",
      };
    });

    // Aggregate job-level worst-severity phase and resource state for concise badges
    let jobPhase: SubmissionPhase = enrichedSteps[0]?.submissionPhase ?? "unsubmitted";
    let jobResourceState: SubmissionResourceState = enrichedSteps[0]?.resourceState ?? "none";
    for (const s of enrichedSteps) {
      if (
        s.submissionPhase &&
        PHASE_SEVERITY_ORDER[s.submissionPhase] > PHASE_SEVERITY_ORDER[jobPhase]
      ) {
        jobPhase = s.submissionPhase;
      }
      if (
        s.resourceState &&
        RESOURCE_SEVERITY_ORDER[s.resourceState] > RESOURCE_SEVERITY_ORDER[jobResourceState]
      ) {
        jobResourceState = s.resourceState;
      }
    }

    return {
      ...detail,
      steps: enrichedSteps,
      submissionPhase: jobPhase,
      submissionPhaseLabel: SUBMISSION_PHASE_LABELS[jobPhase],
      resourceState: jobResourceState,
      resourceStateLabel: SUBMISSION_RESOURCE_STATE_LABELS[jobResourceState],
      cancelDoesNotImplyRefund: true,
      fetchOnlyZeroRegeneration: true,
    };
  }
}

/**
 * R06 (#54): Builds unified high-priority risk alerts in strict priority order:
 *   1. Unreleased resources (active / release_pending runtimes)
 *   2. Possible-charge / pending reconciliation (outcome_unknown / pending_settlement / reconciling)
 *   3. Waiting on human action (waiting_handoff / pending policy proposals / pending authorization grants)
 *
 * Shared identically by Overview panel and Agent `hub_status` / `hub_open`.
 */
export function buildOverviewPriorityAlerts(
  dbOrConn: HubDatabase | DatabaseSync,
  projectId: string | null,
  options: OverviewPriorityAlertOptions = {},
): OverviewPriorityAlertsView {
  const conn = resolveConnection(dbOrConn);
  ensureSubmissionGuardSchema(conn);
  const generatedAt = (options.clock ? options.clock() : new Date()).toISOString();
  const isGlobal = projectId ? isGlobalToolboxId(projectId) : false;

  const items: OverviewPriorityAlertItem[] = [];
  const seenKeys = new Set<string>();

  const pushUnique = (dedupKey: string, item: OverviewPriorityAlertItem): void => {
    if (seenKeys.has(dedupKey)) return;
    seenKeys.add(dedupKey);
    items.push(item);
  };

  // --- PRIORITY 1: Unreleased resources (release_pending / active) ---
  for (const alert of options.colabReleasePendingAlerts ?? []) {
    pushUnique(`rt:${alert.runtimeId}`, {
      id: `alert_rt_${alert.runtimeId}`,
      category: "unreleased_resource",
      severity: "danger",
      priorityRank: 1,
      title: `待释放资源：${sanitizeDisplayText(alert.sessionName, 48)} 尚未确认停机`,
      detail: `${sanitizeDisplayText(
        alert.message || "可能仍在计费，请核对实例释放状态（取消不代表退款）。",
        180,
      )}`,
      actionLabel: "核对实例",
      actionTarget: "colab",
      jobId: alert.jobId,
      stepId: alert.stepId,
      runtimeId: alert.runtimeId,
      resourceState: "release_pending",
      cancelDoesNotImplyRefund: true,
      fetchOnlyZeroRegeneration: true,
    });
  }

  if (projectId && tableExists(conn, "job_runtimes")) {
    const rtRows = isGlobal
      ? (conn
          .prepare(
            `SELECT runtime_id, job_id, step_id, session_name, hardware, status
             FROM job_runtimes
             WHERE status IN ('release_pending', 'running', 'stopping')
             ORDER BY CASE status WHEN 'release_pending' THEN 0 WHEN 'stopping' THEN 1 ELSE 2 END, updated_at DESC
             LIMIT 20`,
          )
          .all() as Array<{
          runtime_id: string;
          job_id: string;
          step_id: string;
          session_name: string;
          hardware: string;
          status: string;
        }>)
      : (conn
          .prepare(
            `SELECT runtime_id, job_id, step_id, session_name, hardware, status
             FROM job_runtimes
             WHERE project_id = ? AND status IN ('release_pending', 'running', 'stopping')
             ORDER BY CASE status WHEN 'release_pending' THEN 0 WHEN 'stopping' THEN 1 ELSE 2 END, updated_at DESC
             LIMIT 20`,
          )
          .all(projectId) as Array<{
          runtime_id: string;
          job_id: string;
          step_id: string;
          session_name: string;
          hardware: string;
          status: string;
        }>);

    for (const rt of rtRows) {
      const isPending = rt.status === "release_pending";
      pushUnique(`rt:${rt.runtime_id}`, {
        id: `alert_rt_${rt.runtime_id}`,
        category: "unreleased_resource",
        severity: isPending ? "danger" : "warn",
        priorityRank: 1,
        title: isPending
          ? `待释放资源：${sanitizeDisplayText(rt.session_name, 48)} 停机未证实`
          : `活动资源运行中：${sanitizeDisplayText(rt.session_name, 48)}（${sanitizeDisplayText(rt.hardware, 24)}）`,
        detail: isPending
          ? "后端尚未证实释放，仍可能持续计费；请前往核对释放状态。"
          : "当前有活跃机器正在占用算力，关栏不会自动停止。",
        actionLabel: "核对实例",
        actionTarget: "colab",
        jobId: rt.job_id,
        stepId: rt.step_id,
        runtimeId: rt.runtime_id,
        resourceState: isPending ? "release_pending" : "active",
        cancelDoesNotImplyRefund: true,
        fetchOnlyZeroRegeneration: true,
      });
    }
  }

  if (projectId) {
    const lifecycleResourceRows = isGlobal
      ? (conn
          .prepare(
            `SELECT job_id, step_id, platform, submission_phase, resource_state, evidence_summary
             FROM submission_lifecycle_records
             WHERE resource_state IN ('release_pending', 'active')
             ORDER BY CASE resource_state WHEN 'release_pending' THEN 0 ELSE 1 END, updated_at DESC
             LIMIT 20`,
          )
          .all() as Array<{
          job_id: string;
          step_id: string;
          platform: PlatformId;
          submission_phase: SubmissionPhase;
          resource_state: SubmissionResourceState;
          evidence_summary: string;
        }>)
      : (conn
          .prepare(
            `SELECT job_id, step_id, platform, submission_phase, resource_state, evidence_summary
             FROM submission_lifecycle_records
             WHERE project_id = ? AND resource_state IN ('release_pending', 'active')
             ORDER BY CASE resource_state WHEN 'release_pending' THEN 0 ELSE 1 END, updated_at DESC
             LIMIT 20`,
          )
          .all(projectId) as Array<{
          job_id: string;
          step_id: string;
          platform: PlatformId;
          submission_phase: SubmissionPhase;
          resource_state: SubmissionResourceState;
          evidence_summary: string;
        }>);

    for (const r of lifecycleResourceRows) {
      const isPending = r.resource_state === "release_pending";
      pushUnique(`lc_res:${r.job_id}:${r.step_id}`, {
        id: `alert_lc_res_${r.job_id}_${r.step_id}`,
        category: "unreleased_resource",
        severity: isPending ? "danger" : "warn",
        priorityRank: 1,
        title: isPending
          ? `待释放资源（${r.platform}）：任务 ${r.job_id} 步骤 ${r.step_id}`
          : `活跃资源（${r.platform}）：任务 ${r.job_id} 步骤 ${r.step_id}`,
        detail: sanitizeDisplayText(
          r.evidence_summary || "存在尚未核实释放的远端资源，请先核对状态。",
          180,
        ),
        actionLabel: "核对资源",
        actionTarget: r.platform === "colab" ? "colab" : "tasks",
        jobId: r.job_id,
        stepId: r.step_id,
        submissionPhase: r.submission_phase,
        resourceState: r.resource_state,
        cancelDoesNotImplyRefund: true,
        fetchOnlyZeroRegeneration: true,
      });
    }
  }

  // --- PRIORITY 2: Possible-charge / outcome_unknown / pending_settlement ---
  if (projectId) {
    const lifecycleChargeRows = isGlobal
      ? (conn
          .prepare(
            `SELECT job_id, step_id, platform, submission_phase, resource_state, evidence_summary
             FROM submission_lifecycle_records
             WHERE submission_phase IN ('outcome_unknown', 'pending_settlement')
             ORDER BY CASE submission_phase WHEN 'outcome_unknown' THEN 0 ELSE 1 END, updated_at DESC
             LIMIT 20`,
          )
          .all() as Array<{
          job_id: string;
          step_id: string;
          platform: PlatformId;
          submission_phase: SubmissionPhase;
          resource_state: SubmissionResourceState;
          evidence_summary: string;
        }>)
      : (conn
          .prepare(
            `SELECT job_id, step_id, platform, submission_phase, resource_state, evidence_summary
             FROM submission_lifecycle_records
             WHERE project_id = ? AND submission_phase IN ('outcome_unknown', 'pending_settlement')
             ORDER BY CASE submission_phase WHEN 'outcome_unknown' THEN 0 ELSE 1 END, updated_at DESC
             LIMIT 20`,
          )
          .all(projectId) as Array<{
          job_id: string;
          step_id: string;
          platform: PlatformId;
          submission_phase: SubmissionPhase;
          resource_state: SubmissionResourceState;
          evidence_summary: string;
        }>);

    for (const r of lifecycleChargeRows) {
      const isUnknown = r.submission_phase === "outcome_unknown";
      pushUnique(`charge:${r.job_id}:${r.step_id}`, {
        id: `alert_charge_${r.job_id}_${r.step_id}`,
        category: "possible_charge_pending",
        severity: isUnknown ? "warn" : "info",
        priorityRank: 2,
        title: isUnknown
          ? `待核对请求（可能已消费）：${r.job_id} · ${r.step_id}`
          : `待结算记录：${r.job_id} · ${r.step_id}`,
        detail: isUnknown
          ? `结果未明，已硬性禁止盲目重投。取消不代表退款；取回已有文件绝不重新生成。${
              r.evidence_summary ? ` ${sanitizeDisplayText(r.evidence_summary, 120)}` : ""
            }`
          : `正在等待结算核验或补取原文件（取回已有文件绝不重新生成）。${
              r.evidence_summary ? ` ${sanitizeDisplayText(r.evidence_summary, 120)}` : ""
            }`,
        actionLabel: "核对原任务",
        actionTarget: "reconcile",
        jobId: r.job_id,
        stepId: r.step_id,
        submissionPhase: r.submission_phase,
        resourceState: r.resource_state,
        cancelDoesNotImplyRefund: true,
        fetchOnlyZeroRegeneration: true,
      });
    }

    if (tableExists(conn, "jobs")) {
      const reconcilingJobs = isGlobal
        ? (conn
            .prepare(
              `SELECT job_id, goal, blocked_reason
               FROM jobs
               WHERE status = 'reconciling'
               ORDER BY updated_at DESC
               LIMIT 20`,
            )
            .all() as Array<{ job_id: string; goal: string; blocked_reason: string | null }>)
        : (conn
            .prepare(
              `SELECT job_id, goal, blocked_reason
               FROM jobs
               WHERE project_id = ? AND status = 'reconciling'
               ORDER BY updated_at DESC
               LIMIT 20`,
            )
            .all(projectId) as Array<{ job_id: string; goal: string; blocked_reason: string | null }>);

      for (const j of reconcilingJobs) {
        // Skip only if we already added a step-level charge alert for this exact jobId
        const alreadyCovered = items.some(
          (item) => item.category === "possible_charge_pending" && item.jobId === j.job_id,
        );
        if (alreadyCovered) continue;
        pushUnique(`charge_job:${j.job_id}`, {
          id: `alert_charge_job_${j.job_id}`,
          category: "possible_charge_pending",
          severity: "warn",
          priorityRank: 2,
          title: `待核对任务（可能已消费）：${sanitizeDisplayText(j.goal || j.job_id, 48)}`,
          detail: sanitizeDisplayText(
            j.blocked_reason ?? "已暂停后续步骤并禁止盲目重投，取消不代表退款，请先核对原记录。",
            180,
          ),
          actionLabel: "核对原任务",
          actionTarget: "reconcile",
          jobId: j.job_id,
          submissionPhase: "outcome_unknown",
          cancelDoesNotImplyRefund: true,
          fetchOnlyZeroRegeneration: true,
        });
      }
    }
  }

  // --- PRIORITY 3: Waiting on human action (handoff / policy / grants) ---
  for (const h of options.pendingHandoffs ?? []) {
    pushUnique(`handoff:${h.handoffRef}`, {
      id: `alert_handoff_${h.handoffRef}`,
      category: "waiting_human",
      severity: "warn",
      priorityRank: 3,
      title: `等待网页接手：待本人处理（${sanitizeDisplayText(h.targetModel || "AI Studio", 32)}）`,
      detail: `凭据 ${h.handoffRef} 等待复制提示词并在校验后导入结果。`,
      actionLabel: "前往接手",
      actionTarget: "handoff",
      ...(h.jobId ? { jobId: h.jobId } : {}),
      ...(h.stepId ? { stepId: h.stepId } : {}),
      handoffRef: h.handoffRef,
      cancelDoesNotImplyRefund: true,
      fetchOnlyZeroRegeneration: true,
    });
  }

  if (projectId && tableExists(conn, "jobs")) {
    const handoffJobs = isGlobal
      ? (conn
          .prepare(
            `SELECT job_id, goal
             FROM jobs
             WHERE status = 'waiting_handoff'
             ORDER BY updated_at DESC
             LIMIT 10`,
          )
          .all() as Array<{ job_id: string; goal: string }>)
      : (conn
          .prepare(
            `SELECT job_id, goal
             FROM jobs
             WHERE project_id = ? AND status = 'waiting_handoff'
             ORDER BY updated_at DESC
             LIMIT 10`,
          )
          .all(projectId) as Array<{ job_id: string; goal: string }>);

    for (const j of handoffJobs) {
      const alreadyCovered = items.some(
        (item) => item.category === "waiting_human" && item.jobId === j.job_id,
      );
      if (alreadyCovered) continue;
      pushUnique(`human_job:${j.job_id}`, {
        id: `alert_human_job_${j.job_id}`,
        category: "waiting_human",
        severity: "warn",
        priorityRank: 3,
        title: `等待本人处理：${sanitizeDisplayText(j.goal || j.job_id, 48)}`,
        detail: "该任务正等待本人完成网页接手并导入校验结果，下游步骤已安全排队。",
        actionLabel: "前往处理",
        actionTarget: "tasks",
        jobId: j.job_id,
        cancelDoesNotImplyRefund: true,
        fetchOnlyZeroRegeneration: true,
      });
    }
  }

  let policyProposalCount = options.pendingPolicyProposalCount ?? 0;
  if (
    options.pendingPolicyProposalCount === undefined &&
    projectId &&
    tableExists(conn, "policy_proposals")
  ) {
    const row = isGlobal
      ? (conn
          .prepare("SELECT COUNT(*) AS cnt FROM policy_proposals WHERE status = 'pending'")
          .get() as { cnt: number })
      : (conn
          .prepare(
            "SELECT COUNT(*) AS cnt FROM policy_proposals WHERE project_id = ? AND status = 'pending'",
          )
          .get(projectId) as { cnt: number });
    policyProposalCount = Number(row.cnt);
  }
  if (policyProposalCount > 0) {
    pushUnique("policy_pending", {
      id: "alert_policy_pending",
      category: "waiting_human",
      severity: "info",
      priorityRank: 3,
      title: `等待本人确认：${policyProposalCount} 项预算/权限变更提案`,
      detail: "本人确认差异前不会生效，也不会自动扩权。",
      actionLabel: "前往确认",
      actionTarget: "policy",
      cancelDoesNotImplyRefund: true,
      fetchOnlyZeroRegeneration: true,
    });
  }

  let grantPendingCount = options.pendingGrantCount ?? 0;
  if (
    options.pendingGrantCount === undefined &&
    projectId &&
    tableExists(conn, "authorization_grants")
  ) {
    const row = isGlobal
      ? (conn
          .prepare(
            "SELECT COUNT(*) AS cnt FROM authorization_grants WHERE status = 'pending_confirmation'",
          )
          .get() as { cnt: number })
      : (conn
          .prepare(
            "SELECT COUNT(*) AS cnt FROM authorization_grants WHERE project_id = ? AND status = 'pending_confirmation'",
          )
          .get(projectId) as { cnt: number });
    grantPendingCount = Number(row.cnt);
  }
  if (grantPendingCount > 0) {
    pushUnique("grant_pending", {
      id: "alert_grant_pending",
      category: "waiting_human",
      severity: "info",
      priorityRank: 3,
      title: `等待本人确认：${grantPendingCount} 项授权接续申请`,
      detail: "一次性/持续授权需本人在右侧栏明确确认后方可生效。",
      actionLabel: "前往确认",
      actionTarget: "policy",
      cancelDoesNotImplyRefund: true,
      fetchOnlyZeroRegeneration: true,
    });
  }

  // Sort strictly by priorityRank (1 -> 2 -> 3) then severity (danger -> warn -> info)
  const severityWeight = { danger: 0, warn: 1, info: 2 } as const;
  items.sort((a, b) => {
    if (a.priorityRank !== b.priorityRank) return a.priorityRank - b.priorityRank;
    return severityWeight[a.severity] - severityWeight[b.severity];
  });

  const unreleasedResourceCount = items.filter((i) => i.category === "unreleased_resource").length;
  const possibleChargeCount = items.filter((i) => i.category === "possible_charge_pending").length;
  const waitingHumanCount = items.filter((i) => i.category === "waiting_human").length;

  const highestSeverity: "danger" | "warn" | "info" | "none" = items.some(
    (i) => i.severity === "danger",
  )
    ? "danger"
    : items.some((i) => i.severity === "warn")
      ? "warn"
      : items.length > 0
        ? "info"
        : "none";

  return {
    generatedAt,
    projectId,
    hasCriticalRisk: unreleasedResourceCount > 0 || possibleChargeCount > 0,
    highestSeverity,
    totalAlertCount: items.length,
    unreleasedResourceCount,
    possibleChargeCount,
    waitingHumanCount,
    cancelDoesNotImplyRefund: true,
    fetchOnlyZeroRegeneration: true,
    invariantsSummary: R06_INVARIANTS_SUMMARY,
    items,
  };
}
