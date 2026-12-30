import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { PlanStepInput, PolicyEngine } from "../policy/index.js";
import {
  HUB_ERROR_CODES,
  HubError,
  JOB_STATUS_LABELS,
  SETTLEMENT_SOURCE_LABELS,
  sanitizeDisplayText,
  validateProjectId,
  type ArtifactDownloadStatus,
  type HubErrorCode,
  type JobArtifactKind,
  type JobArtifactView,
  type JobDetailView,
  type JobReconcileSummary,
  type JobStepStatus,
  type PlatformId,
  type ProjectDispatchControlView,
  type ReconcileAuditLogView,
  type ReconcileOutcome,
  type SettlementSource,
  type StepAttemptStatus,
  type StepUnitCostView,
} from "../shared/index.js";
import type { HubDatabase } from "../storage/index.js";
import {
  assertEligibleForUnsubmittedRetry,
  ensureSubmissionGuardSchema,
  transitionSubmissionLifecycleInTx,
} from "./submission-guard.js";
import type {
  ArtifactWriteFailureMode,
  HubControlInput,
  HubControlResult,
  ReconcileControlSimulation,
  ReleaseAttemptResult,
  SettleAttemptResult,
  SimulatedArtifactDraft,
  StartupReconcileSummary,
  StepActualCostItem,
  StepExecutionDriver,
} from "./types.js";

export const PLATFORM_OFFICIAL_VERIFY_URLS: Record<PlatformId, string> = {
  colab: "https://colab.research.google.com/",
  flow: "https://labs.google/fx/tools/flow",
  aistudio: "https://aistudio.google.com/prompts/new_chat",
};

const LOOKUP_WINDOW_PADDING_MS = 5 * 60 * 1000;

export interface ReconcileAttemptRecordRow {
  attempt_id: string;
  job_id: string;
  step_id: string;
  project_id: string;
  account_alias: string;
  platform: PlatformId;
  idempotency_token: string;
  request_fingerprint: string;
  expected_remote_ref: string | null;
  submitted_at: string;
  reserve_cycle_key: string;
  official_verify_url: string;
  settlement_source: SettlementSource;
  reconcile_outcome: ReconcileOutcome | null;
  reconcile_note: string | null;
  external_balance_note: string | null;
  last_reconciled_at: string | null;
  reconcile_count: number;
  created_at: string;
  updated_at: string;
}

export interface ReconcileRemoteArtifactRow {
  ref_id: string;
  job_id: string;
  step_id: string;
  attempt_id: string;
  project_id: string;
  platform: PlatformId;
  kind: JobArtifactKind;
  title: string;
  remote_ref: string;
  remote_artifact_ref: string;
  relative_path: string;
  mime_type: string;
  expected_size_bytes: number;
  expected_sha256: string;
  download_status: ArtifactDownloadStatus;
  last_error: string | null;
  redownload_count: number;
  is_simulated: number;
  created_at: string;
  updated_at: string;
}

export interface ReconcileAuditLogRow {
  log_id: string;
  job_id: string;
  step_id: string | null;
  attempt_id: string | null;
  project_id: string;
  action: "startup_reconcile" | "manual_reconcile" | "retry_unsubmitted" | "redownload_artifact";
  outcome: string;
  resubmit_count: number;
  regenerate_count: number;
  settlement_source: SettlementSource | null;
  note: string;
  created_at: string;
}

interface StoredAttemptLite {
  attempt_id: string;
  job_id: string;
  step_id: string;
  attempt_no: number;
  idempotency_token: string;
  status: StepAttemptStatus;
  submission_state: "not_submitted" | "submitted" | "unknown";
  remote_ref: string | null;
  quoted_costs_json: string;
  actual_costs_json: string;
  error_code: HubErrorCode | null;
  error_message: string | null;
  started_at: string;
  finished_at: string | null;
}

interface StoredStepLite {
  job_id: string;
  step_id: string;
  step_order: number;
  title: string;
  platform: PlatformId;
  step_spec_json: string;
  planned_costs_json: string;
  status: JobStepStatus;
  remote_ref: string | null;
  blocked_code: HubErrorCode | null;
  blocked_reason: string | null;
}

interface StoredJobLite {
  job_id: string;
  project_id: string;
  account_alias: string;
  output_dir: string;
  status: string;
  goal: string;
}

export interface MaterializeArtifactResult {
  ok: boolean;
  targetPath: string | null;
  actualSizeBytes: number;
  actualSha256: string | null;
  status: ArtifactDownloadStatus;
  errorMessage?: string;
}

export interface WorkerReconcileHost {
  readonly db: HubDatabase;
  readonly policyEngine: PolicyEngine;
  readonly driver: StepExecutionDriver;
  readonly clock: () => Date;
  settleAttemptOnce(params: {
    attemptId: string;
    actualCosts: StepActualCostItem[];
    artifacts?: SimulatedArtifactDraft[];
    remoteRef?: string | null;
    summary?: string;
    settlementSource?: "platform_verified" | "estimated" | "local_counter";
    externalBalanceNote?: string | null;
    markStepStatus?: JobStepStatus;
    markAttemptStatus?: StepAttemptStatus;
    errorCode?: HubErrorCode | null;
    errorMessage?: string | null;
    nextAction?: string | null;
    skipArtifactInsert?: boolean;
  }): SettleAttemptResult;
  releaseAttemptReservation(params: {
    attemptId: string;
    reason: string;
    errorCode?: HubErrorCode;
    nextAction?: string;
  }): ReleaseAttemptResult;
  executeStepAttemptForRecovery(params: {
    jobId: string;
    projectId: string;
    stepId: string;
    reason: string;
  }): Promise<{
    stepCompleted: boolean;
    haltedStatus?: "blocked" | "reconciling" | "failed" | "waiting_handoff" | "cancelled";
    haltedCode?: HubErrorCode;
    haltedReason?: string;
    haltedNextAction?: string;
  }>;
  resumeDownstreamSteps(jobId: string): Promise<void>;
  propagateAiStudioAutoAnalysisIfApplicable?(params: {
    projectId: string;
    jobId: string;
    stepId: string;
    artifactRelativePath: string;
    validatedResult: import("../shared/index.js").AiStudioValidatedAnalysisResult;
    nowIso: string;
  }): void;
  refreshWorkflowDeliveryManifestIfApplicable?(projectId: string, jobId: string): void;
  refreshJobSummaryInTx(conn: DatabaseSync, jobId: string, nowIso: string): void;
  loadJobDetail(projectId: string, jobId: string): JobDetailView | null;
  getProjectControl(projectId: string): ProjectDispatchControlView;
}

/**
 * Idempotent bootstrap of T08 reconciliation tables.
 * Deliberately uses CREATE TABLE IF NOT EXISTS outside src/storage/migrations.ts
 * so parallel Issue #8 (migration v4) merges with zero migration version conflicts!
 */
export function ensureReconcileSchema(db: HubDatabase): void {
  const conn = db.getConnection();
  conn.exec(`
    CREATE TABLE IF NOT EXISTS reconcile_attempt_records (
      attempt_id TEXT PRIMARY KEY REFERENCES step_attempts(attempt_id) ON DELETE CASCADE,
      job_id TEXT NOT NULL REFERENCES jobs(job_id) ON DELETE CASCADE,
      step_id TEXT NOT NULL,
      project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
      account_alias TEXT NOT NULL,
      platform TEXT NOT NULL,
      idempotency_token TEXT NOT NULL UNIQUE,
      request_fingerprint TEXT NOT NULL,
      expected_remote_ref TEXT NULL,
      submitted_at TEXT NOT NULL,
      reserve_cycle_key TEXT NOT NULL,
      official_verify_url TEXT NOT NULL,
      settlement_source TEXT NOT NULL DEFAULT 'unknown',
      reconcile_outcome TEXT NULL,
      reconcile_note TEXT NULL,
      external_balance_note TEXT NULL,
      last_reconciled_at TEXT NULL,
      reconcile_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_reconcile_attempts_job_step
      ON reconcile_attempt_records (job_id, step_id);

    CREATE INDEX IF NOT EXISTS idx_reconcile_attempts_project
      ON reconcile_attempt_records (project_id, updated_at DESC);

    CREATE TABLE IF NOT EXISTS reconcile_remote_artifacts (
      ref_id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL REFERENCES jobs(job_id) ON DELETE CASCADE,
      step_id TEXT NOT NULL,
      attempt_id TEXT NOT NULL REFERENCES step_attempts(attempt_id) ON DELETE CASCADE,
      project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
      platform TEXT NOT NULL,
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      remote_ref TEXT NOT NULL,
      remote_artifact_ref TEXT NOT NULL,
      relative_path TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      expected_size_bytes INTEGER NOT NULL,
      expected_sha256 TEXT NOT NULL,
      download_status TEXT NOT NULL,
      last_error TEXT NULL,
      redownload_count INTEGER NOT NULL DEFAULT 0,
      is_simulated INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (job_id, step_id, remote_artifact_ref)
    );

    CREATE INDEX IF NOT EXISTS idx_reconcile_artifacts_job
      ON reconcile_remote_artifacts (job_id, step_id);

    CREATE INDEX IF NOT EXISTS idx_reconcile_artifacts_status
      ON reconcile_remote_artifacts (project_id, download_status);

    CREATE TABLE IF NOT EXISTS reconcile_audit_log (
      log_id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL REFERENCES jobs(job_id) ON DELETE CASCADE,
      step_id TEXT NULL,
      attempt_id TEXT NULL,
      project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
      action TEXT NOT NULL,
      outcome TEXT NOT NULL,
      resubmit_count INTEGER NOT NULL DEFAULT 0,
      regenerate_count INTEGER NOT NULL DEFAULT 0,
      settlement_source TEXT NULL,
      note TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_reconcile_audit_job
      ON reconcile_audit_log (job_id, created_at DESC);
  `);
}

function safeJsonParse<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function computeAttemptRequestFingerprint(params: {
  projectId: string;
  jobId: string;
  stepId: string;
  attemptId: string;
  idempotencyToken: string;
  accountAlias: string;
  step: PlanStepInput;
}): string {
  return crypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        projectId: params.projectId,
        jobId: params.jobId,
        stepId: params.stepId,
        attemptId: params.attemptId,
        idempotencyToken: params.idempotencyToken,
        accountAlias: params.accountAlias,
        platform: params.step.platform,
        action: params.step.action,
        title: params.step.title,
        count: params.step.count ?? null,
        modelId: params.step.modelId ?? null,
        scriptId: params.step.scriptId ?? null,
        maxDurationMinutes: params.step.maxDurationMinutes ?? null,
      }),
    )
    .digest("hex");
}

export function deriveExpectedRemoteRef(platform: PlatformId, attemptId: string): string {
  return `sim_${platform}_${attemptId.slice(-8)}`;
}

export function recordPreSendAttemptInTx(
  conn: DatabaseSync,
  params: {
    attemptId: string;
    jobId: string;
    stepId: string;
    projectId: string;
    accountAlias: string;
    platform: PlatformId;
    idempotencyToken: string;
    requestFingerprint: string;
    expectedRemoteRef: string;
    submittedAt: string;
    reserveCycleKey: string;
  },
): void {
  const officialUrl = PLATFORM_OFFICIAL_VERIFY_URLS[params.platform];
  conn
    .prepare(
      `INSERT INTO reconcile_attempt_records (
        attempt_id, job_id, step_id, project_id, account_alias, platform,
        idempotency_token, request_fingerprint, expected_remote_ref,
        submitted_at, reserve_cycle_key, official_verify_url,
        settlement_source, reconcile_outcome, reconcile_note, external_balance_note,
        last_reconciled_at, reconcile_count, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unknown', NULL, NULL, NULL, NULL, 0, ?, ?)
      ON CONFLICT(attempt_id) DO UPDATE SET
        expected_remote_ref = COALESCE(excluded.expected_remote_ref, reconcile_attempt_records.expected_remote_ref),
        submitted_at = excluded.submitted_at,
        updated_at = excluded.updated_at`,
    )
    .run(
      params.attemptId,
      params.jobId,
      params.stepId,
      params.projectId,
      params.accountAlias,
      params.platform,
      params.idempotencyToken,
      params.requestFingerprint,
      params.expectedRemoteRef,
      params.submittedAt,
      params.reserveCycleKey,
      officialUrl,
      params.submittedAt,
      params.submittedAt,
    );
}

export function updateReconcileAttemptStateInTx(
  conn: DatabaseSync,
  params: {
    attemptId: string;
    settlementSource?: SettlementSource;
    reconcileOutcome?: ReconcileOutcome | null;
    reconcileNote?: string | null;
    externalBalanceNote?: string | null;
    expectedRemoteRef?: string | null;
    incrementReconcileCount?: boolean;
    nowIso: string;
  },
): void {
  const existing = conn
    .prepare("SELECT reconcile_count FROM reconcile_attempt_records WHERE attempt_id = ?")
    .get(params.attemptId) as { reconcile_count: number } | undefined;
  if (!existing) {
    return;
  }

  const nextCount =
    Number(existing.reconcile_count) + (params.incrementReconcileCount ? 1 : 0);

  conn
    .prepare(
      `UPDATE reconcile_attempt_records
       SET settlement_source = COALESCE(?, settlement_source),
           reconcile_outcome = COALESCE(?, reconcile_outcome),
           reconcile_note = COALESCE(?, reconcile_note),
           external_balance_note = COALESCE(?, external_balance_note),
           expected_remote_ref = COALESCE(?, expected_remote_ref),
           last_reconciled_at = CASE WHEN ? = 1 THEN ? ELSE last_reconciled_at END,
           reconcile_count = ?,
           updated_at = ?
       WHERE attempt_id = ?`,
    )
    .run(
      params.settlementSource ?? null,
      params.reconcileOutcome ?? null,
      params.reconcileNote ? sanitizeDisplayText(params.reconcileNote, 260) : null,
      params.externalBalanceNote ? sanitizeDisplayText(params.externalBalanceNote, 260) : null,
      params.expectedRemoteRef ?? null,
      params.incrementReconcileCount ? 1 : 0,
      params.nowIso,
      nextCount,
      params.nowIso,
      params.attemptId,
    );
}

export function appendReconcileAuditInTx(
  conn: DatabaseSync,
  params: {
    jobId: string;
    stepId?: string | null;
    attemptId?: string | null;
    projectId: string;
    action: "startup_reconcile" | "manual_reconcile" | "retry_unsubmitted" | "redownload_artifact";
    outcome: string;
    resubmitCount: number;
    regenerateCount: number;
    settlementSource?: SettlementSource | null;
    note: string;
    nowIso: string;
  },
): void {
  conn
    .prepare(
      `INSERT INTO reconcile_audit_log (
        log_id, job_id, step_id, attempt_id, project_id, action, outcome,
        resubmit_count, regenerate_count, settlement_source, note, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      `rcl_${crypto.randomBytes(6).toString("hex")}`,
      params.jobId,
      params.stepId ?? null,
      params.attemptId ?? null,
      params.projectId,
      params.action,
      sanitizeDisplayText(params.outcome, 64),
      Math.max(0, Math.floor(params.resubmitCount)),
      Math.max(0, Math.floor(params.regenerateCount)),
      params.settlementSource ?? null,
      sanitizeDisplayText(params.note, 280),
      params.nowIso,
    );
}

/**
 * Resolves a safe absolute output path inside the project's workspace (or Hub dataDir fallback).
 * Strictly blocks lexical or symlink traversal outside the allowed base directory.
 */
export function resolveArtifactTargetPath(
  db: HubDatabase,
  projectId: string,
  relativePath: string,
): { baseDir: string; targetPath: string } | null {
  const normalizedRel = relativePath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (
    !normalizedRel ||
    normalizedRel.split("/").some((seg) => seg === ".." || seg === "" || seg.includes(":"))
  ) {
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: "产物相对归档路径非法或包含越界片段，已拒绝落盘。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请核对项目输出目录配置。",
    });
  }

  const workspaceRealPath = db.getProjectWorkspaceRealPath(projectId);
  let baseDir: string | null = null;
  if (workspaceRealPath && fs.existsSync(workspaceRealPath)) {
    baseDir = workspaceRealPath;
  } else if (db.dbPath !== ":memory:") {
    baseDir = path.join(path.dirname(db.dbPath), "artifacts", projectId);
    fs.mkdirSync(baseDir, { recursive: true });
    baseDir = fs.realpathSync(baseDir);
  }

  if (!baseDir) {
    return null;
  }

  const targetPath = path.resolve(baseDir, ...normalizedRel.split("/"));
  const relBack = path.relative(baseDir, targetPath);
  if (relBack.startsWith("..") || path.isAbsolute(relBack)) {
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: "产物归档路径越出当前项目安全根目录，已拒绝写入。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请确保所有产物输出均严格位于本项目授权输出目录内。",
    });
  }

  return { baseDir, targetPath };
}

/**
 * Atomic artifact materialization:
 *   write bytes to `<target>.<rand>.part` -> verify byte length & SHA-256 -> atomic rename to `<target>`.
 * On any write error, simulated disk full, or integrity corruption, removes `.part` and leaves no corrupted target.
 */
export function materializeArtifactAtomically(params: {
  db: HubDatabase;
  projectId: string;
  relativePath: string;
  contentBytes: Uint8Array;
  expectedSizeBytes: number;
  expectedSha256: string;
  writeFailureMode?: ArtifactWriteFailureMode;
}): MaterializeArtifactResult {
  const failureMode = params.writeFailureMode ?? "none";
  const resolved = resolveArtifactTargetPath(params.db, params.projectId, params.relativePath);

  if (failureMode === "disk_full") {
    return {
      ok: false,
      targetPath: resolved?.targetPath ?? null,
      actualSizeBytes: 0,
      actualSha256: null,
      status: "failed",
      errorMessage: "模拟磁盘空间不足（ENOSPC）：已中止临时文件写入，原远端产物引用已保留，请清理空间后仅执行补下载（零重新生成）。",
    };
  }

  if (failureMode === "write_error") {
    return {
      ok: false,
      targetPath: resolved?.targetPath ?? null,
      actualSizeBytes: 0,
      actualSha256: null,
      status: "failed",
      errorMessage: "模拟本地文件落盘 I/O 失败：临时文件未提交，原远端产物引用已保留，请仅执行补下载（零重新生成）。",
    };
  }

  let bytesToWrite = Buffer.from(params.contentBytes);
  if (failureMode === "corrupt_length") {
    bytesToWrite = bytesToWrite.subarray(0, Math.max(1, Math.floor(bytesToWrite.length / 2)));
  } else if (failureMode === "corrupt_hash") {
    bytesToWrite = Buffer.from(bytesToWrite);
    if (bytesToWrite.length > 0) {
      bytesToWrite[0] = (bytesToWrite[0]! ^ 0xff) & 0xff;
    }
  }

  if (!resolved) {
    // Pure in-memory DB without workspace directory: verify in-memory length & SHA-256 directly
    const actualSize = bytesToWrite.byteLength;
    const actualSha = crypto.createHash("sha256").update(bytesToWrite).digest("hex");
    if (actualSize !== params.expectedSizeBytes) {
      return {
        ok: false,
        targetPath: null,
        actualSizeBytes: actualSize,
        actualSha256: actualSha,
        status: "corrupted",
        errorMessage: `产物字节长度校验失败（预期 ${params.expectedSizeBytes} B，实测 ${actualSize} B），已保留远端引用等待补下载。`,
      };
    }
    if (actualSha !== params.expectedSha256) {
      return {
        ok: false,
        targetPath: null,
        actualSizeBytes: actualSize,
        actualSha256: actualSha,
        status: "corrupted",
        errorMessage: `产物 SHA-256 校验不匹配（预期 ${params.expectedSha256.slice(0, 12)}，实测 ${actualSha.slice(0, 12)}），已保留远端引用等待补下载。`,
      };
    }
    return {
      ok: true,
      targetPath: null,
      actualSizeBytes: actualSize,
      actualSha256: actualSha,
      status: "verified",
    };
  }

  const parentDir = path.dirname(resolved.targetPath);
  fs.mkdirSync(parentDir, { recursive: true });
  const realParent = fs.realpathSync(parentDir);
  const relCheck = path.relative(resolved.baseDir, realParent);
  if (relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: "产物输出父目录经符号链接解析后越出项目安全边界，已拒绝写入。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请移除越界目录链接后重试补下载。",
    });
  }

  const partPath = `${resolved.targetPath}.${crypto.randomBytes(4).toString("hex")}.part`;
  let renamed = false;

  try {
    fs.writeFileSync(partPath, bytesToWrite);
    const stat = fs.statSync(partPath);
    const writtenBuf = fs.readFileSync(partPath);
    const actualSha = crypto.createHash("sha256").update(writtenBuf).digest("hex");

    if (stat.size !== params.expectedSizeBytes) {
      return {
        ok: false,
        targetPath: resolved.targetPath,
        actualSizeBytes: stat.size,
        actualSha256: actualSha,
        status: "corrupted",
        errorMessage: `临时文件字节长度校验失败（预期 ${params.expectedSizeBytes} B，实测 ${stat.size} B），已丢弃 .part 并保留原远端引用等待补下载。`,
      };
    }

    if (actualSha !== params.expectedSha256) {
      return {
        ok: false,
        targetPath: resolved.targetPath,
        actualSizeBytes: stat.size,
        actualSha256: actualSha,
        status: "corrupted",
        errorMessage: `临时文件 SHA-256 哈希校验失败（预期 ${params.expectedSha256.slice(0, 12)}，实测 ${actualSha.slice(0, 12)}），已丢弃 .part 并保留原远端引用等待补下载。`,
      };
    }

    fs.renameSync(partPath, resolved.targetPath);
    renamed = true;
    return {
      ok: true,
      targetPath: resolved.targetPath,
      actualSizeBytes: stat.size,
      actualSha256: actualSha,
      status: "verified",
    };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      targetPath: resolved.targetPath,
      actualSizeBytes: 0,
      actualSha256: null,
      status: "failed",
      errorMessage: sanitizeDisplayText(
        `本地产物落盘失败（${msg}），已保留原远端引用等待安全补下载。`,
        220,
      ),
    };
  } finally {
    if (!renamed && fs.existsSync(partPath)) {
      try {
        fs.unlinkSync(partPath);
      } catch {
        // Best-effort cleanup of temp .part file
      }
    }
  }
}

export function verifyLocalArtifactIntegrity(params: {
  db: HubDatabase;
  projectId: string;
  relativePath: string;
  expectedSizeBytes: number;
  expectedSha256: string;
}): { intact: boolean; reason?: string } {
  const resolved = resolveArtifactTargetPath(params.db, params.projectId, params.relativePath);
  if (!resolved) {
    return { intact: true };
  }
  if (!fs.existsSync(resolved.targetPath)) {
    return { intact: false, reason: "本地产物文件缺失，需按原远端引用补下载。" };
  }
  try {
    const stat = fs.statSync(resolved.targetPath);
    if (stat.size !== params.expectedSizeBytes) {
      return {
        intact: false,
        reason: `本地产物文件长度损坏（预期 ${params.expectedSizeBytes} B，实测 ${stat.size} B）。`,
      };
    }
    const sha = crypto.createHash("sha256").update(fs.readFileSync(resolved.targetPath)).digest("hex");
    if (sha !== params.expectedSha256) {
      return {
        intact: false,
        reason: `本地产物文件 SHA-256 损坏（预期 ${params.expectedSha256.slice(0, 12)}，实测 ${sha.slice(0, 12)}）。`,
      };
    }
    return { intact: true };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return { intact: false, reason: `本地产物不可读：${sanitizeDisplayText(msg, 120)}` };
  }
}

export class ReconcileCoordinator {
  private readonly host: WorkerReconcileHost;

  constructor(host: WorkerReconcileHost) {
    this.host = host;
    ensureReconcileSchema(host.db);
    ensureSubmissionGuardSchema(host.db);
  }

  /**
   * Persist remote artifact references and materialize them via atomic `.part -> verify -> rename`.
   * Returns whether all artifacts materialized cleanly and any failed artifact notes.
   */
  persistAndMaterializeStepArtifacts(params: {
    jobId: string;
    stepId: string;
    attemptId: string;
    projectId: string;
    platform: PlatformId;
    remoteRef: string;
    artifacts: SimulatedArtifactDraft[];
    writeFailureMode?: ArtifactWriteFailureMode;
    nowIso: string;
  }): {
    allVerified: boolean;
    failedCount: number;
    firstError: string | null;
    materializedArtifacts: SimulatedArtifactDraft[];
  } {
    const conn = this.host.db.getConnection();
    let failedCount = 0;
    let firstError: string | null = null;
    const materializedArtifacts: SimulatedArtifactDraft[] = [];

    for (const art of params.artifacts) {
      const remoteArtifactRef = art.remoteArtifactRef ?? art.remoteRef ?? `${params.remoteRef}#${art.relativePath}`;
      const hasBytes = art.contentBytes !== undefined && art.contentBytes.byteLength > 0;
      const shouldMaterialize = hasBytes || (params.writeFailureMode !== undefined && params.writeFailureMode !== "none");

      let downloadStatus: ArtifactDownloadStatus = "verified";
      let lastError: string | null = null;
      let verificationStatus = art.verificationStatus;
      let verificationNote = art.verificationNote;

      if (art.inspectionFailure) {
        failedCount += 1;
        downloadStatus = "corrupted";
        lastError = art.inspectionFailure;
        if (!firstError) {
          firstError = lastError;
        }
        verificationStatus = "failed";
        verificationNote = sanitizeDisplayText(
          `${lastError}（原远端引用：${remoteArtifactRef}；仅需补下载或核对，禁止整批重投）`,
          200,
        );
      } else if (shouldMaterialize) {
        const bytes =
          art.contentBytes ??
          Buffer.from(
            JSON.stringify({
              jobId: params.jobId,
              stepId: params.stepId,
              remoteArtifactRef,
              simulated: art.isSimulated,
            }),
            "utf-8",
          );
        const expectedSize = hasBytes ? art.sizeBytes : bytes.byteLength;
        const expectedSha = hasBytes
          ? art.sha256
          : crypto.createHash("sha256").update(bytes).digest("hex");

        const mat = materializeArtifactAtomically({
          db: this.host.db,
          projectId: params.projectId,
          relativePath: art.relativePath,
          contentBytes: bytes,
          expectedSizeBytes: expectedSize,
          expectedSha256: expectedSha,
          writeFailureMode: params.writeFailureMode,
        });

        if (!mat.ok) {
          failedCount += 1;
          downloadStatus = mat.status;
          lastError = mat.errorMessage ?? "本地落盘校验失败";
          if (!firstError) {
            firstError = lastError;
          }
          verificationStatus = "failed";
          verificationNote = sanitizeDisplayText(
            `${lastError}（原远端引用：${remoteArtifactRef}；仅需补下载，无需重新生成）`,
            200,
          );
        } else {
          downloadStatus = "verified";
          verificationStatus = art.isSimulated ? "simulated_verified" : "verified";
          verificationNote = art.verificationNote;
        }
      }

      const finalArt: SimulatedArtifactDraft = {
        ...art,
        remoteRef: art.remoteRef ?? params.remoteRef,
        remoteArtifactRef,
        verificationStatus,
        verificationNote,
      };
      materializedArtifacts.push(finalArt);

      // Upsert remote artifact reference atomically (idempotent per job+step+remoteArtifactRef)
      const refId = `ref_${crypto.randomBytes(6).toString("hex")}`;
      this.host.db.runInTransaction((tx) => {
        tx.prepare(
          `INSERT INTO reconcile_remote_artifacts (
            ref_id, job_id, step_id, attempt_id, project_id, platform, kind, title,
            remote_ref, remote_artifact_ref, relative_path, mime_type,
            expected_size_bytes, expected_sha256, download_status, last_error,
            redownload_count, is_simulated, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
          ON CONFLICT(job_id, step_id, remote_artifact_ref) DO UPDATE SET
            attempt_id = excluded.attempt_id,
            download_status = excluded.download_status,
            last_error = excluded.last_error,
            expected_size_bytes = excluded.expected_size_bytes,
            expected_sha256 = excluded.expected_sha256,
            updated_at = excluded.updated_at`,
        ).run(
          refId,
          params.jobId,
          params.stepId,
          params.attemptId,
          params.projectId,
          params.platform,
          art.kind,
          sanitizeDisplayText(art.title, 120),
          params.remoteRef,
          remoteArtifactRef,
          sanitizeDisplayText(art.relativePath, 240),
          sanitizeDisplayText(art.mimeType, 80),
          Math.max(0, Math.floor(art.sizeBytes)),
          art.sha256,
          downloadStatus,
          lastError ? sanitizeDisplayText(lastError, 240) : null,
          art.isSimulated ? 1 : 0,
          params.nowIso,
          params.nowIso,
        );

        // Keep job_artifacts synchronized idempotently by (job_id, step_id, relative_path)
        const existingArt = tx
          .prepare(
            "SELECT artifact_id FROM job_artifacts WHERE job_id = ? AND step_id = ? AND relative_path = ?",
          )
          .get(params.jobId, params.stepId, sanitizeDisplayText(art.relativePath, 240)) as
          | { artifact_id: string }
          | undefined;

        if (existingArt) {
          tx.prepare(
            `UPDATE job_artifacts
             SET size_bytes = ?, sha256 = ?, verification_status = ?, verification_note = ?, remote_ref = COALESCE(?, remote_ref)
             WHERE artifact_id = ?`,
          ).run(
            Math.max(0, Math.floor(finalArt.sizeBytes)),
            finalArt.sha256,
            finalArt.verificationStatus,
            sanitizeDisplayText(finalArt.verificationNote, 200),
            finalArt.remoteArtifactRef ?? finalArt.remoteRef ?? params.remoteRef,
            existingArt.artifact_id,
          );
        } else {
          tx.prepare(
            `INSERT INTO job_artifacts (
              artifact_id, job_id, step_id, project_id, platform, kind, title,
              relative_path, mime_type, size_bytes, sha256, verification_status,
              verification_note, remote_ref, is_simulated, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(
            `art_${crypto.randomBytes(6).toString("hex")}`,
            params.jobId,
            params.stepId,
            params.projectId,
            params.platform,
            finalArt.kind,
            sanitizeDisplayText(finalArt.title, 120),
            sanitizeDisplayText(finalArt.relativePath, 240),
            sanitizeDisplayText(finalArt.mimeType, 80),
            Math.max(0, Math.floor(finalArt.sizeBytes)),
            finalArt.sha256,
            finalArt.verificationStatus,
            sanitizeDisplayText(finalArt.verificationNote, 200),
            finalArt.remoteArtifactRef ?? finalArt.remoteRef ?? params.remoteRef,
            finalArt.isSimulated ? 1 : 0,
            params.nowIso,
          );
        }
      });
    }

    void conn;
    return {
      allVerified: failedCount === 0,
      failedCount,
      firstError,
      materializedArtifacts,
    };
  }

  /**
   * Startup reconciliation hook executed BEFORE scheduling or serving new work!
   * Scans ALL projects for interrupted/in-flight/reconciling jobs and verifies remote status first.
   */
  async reconcileOnStartup(options: { continueDownstream?: boolean } = {}): Promise<StartupReconcileSummary> {
    const conn = this.host.db.getConnection();
    const candidateRows = conn
      .prepare(
        `SELECT DISTINCT j.job_id, j.project_id
         FROM jobs j
         LEFT JOIN step_attempts sa ON sa.job_id = j.job_id
         LEFT JOIN reconcile_remote_artifacts ra ON ra.job_id = j.job_id
         WHERE j.status IN ('running', 'reconciling')
            OR sa.status IN ('submitting', 'running', 'unknown_submission')
            OR ra.download_status IN ('pending', 'failed', 'corrupted')
         ORDER BY j.created_at ASC`,
      )
      .all() as Array<{ job_id: string; project_id: string }>;

    const summary: StartupReconcileSummary = {
      scannedJobs: candidateRows.length,
      reconciledAttempts: 0,
      recoveredSucceeded: 0,
      stillReconciling: 0,
      confirmedNotSubmitted: 0,
      artifactsRecovered: 0,
      resubmitCount: 0,
      regenerateCount: 0,
      jobIds: [],
    };

    const jobsReadyToResume: string[] = [];

    // Phase 1: Reconcile ALL pending jobs against remote BEFORE scheduling any downstream steps!
    for (const row of candidateRows) {
      const res = await this.reconcileSingleJob({
        projectId: row.project_id,
        jobId: row.job_id,
        trigger: "startup_reconcile",
        continueDownstream: false,
      });
      summary.jobIds.push(row.job_id);
      summary.reconciledAttempts += res.reconciledAttempts;
      summary.recoveredSucceeded += res.recoveredSucceeded;
      summary.stillReconciling += res.stillReconciling;
      summary.confirmedNotSubmitted += res.confirmedNotSubmitted;
      summary.artifactsRecovered += res.artifactsRecovered;
      if (res.readyForDownstreamResume) {
        jobsReadyToResume.push(row.job_id);
      }
    }

    // Phase 2: Only AFTER all startup remote checks have completed, resume downstream steps if allowed
    const continueDownstream = options.continueDownstream ?? true;
    if (continueDownstream) {
      for (const jobId of jobsReadyToResume) {
        await this.host.resumeDownstreamSteps(jobId);
      }
    }

    return summary;
  }

  /**
   * Public control handler for `hub_control` actions owned by T08:
   * - `reconcile`
   * - `retry_unsubmitted`
   * - `redownload_artifact`
   * Structured as an extensible action router so Issue #8 (`pause`/`resume`/`cancel`) merges cleanly.
   */
  async handleControl(input: HubControlInput): Promise<HubControlResult> {
    const projectId = validateProjectId(input.projectId);
    const project = this.host.db.getProjectById(projectId);
    if (!project) {
      throw new HubError({
        code: HUB_ERROR_CODES.PROJECT_NOT_FOUND,
        message: "指定的项目不存在或尚未登记。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请先选择有效项目后再执行任务控制操作。",
      });
    }

    if (input.expectedStateVersion !== undefined) {
      const currentVersion = this.host.db.getStateVersion();
      if (input.expectedStateVersion !== currentVersion) {
        throw new HubError({
          code: HUB_ERROR_CODES.POLICY_CONFLICT,
          message: `控制指令基于过期状态版本 v${input.expectedStateVersion}（当前最新为 v${currentVersion}），已拒绝执行过期指令。`,
          retryable: true,
          possibleCharge: false,
          nextAction: "请先刷新最新状态后再重新发起操作。",
        });
      }
    }

    switch (input.action) {
      case "reconcile":
        return this.handleReconcileAction(projectId, project.alias, input);
      case "retry_unsubmitted":
        return this.handleRetryUnsubmittedAction(projectId, project.alias, input);
      case "redownload_artifact":
        return this.handleRedownloadArtifactAction(projectId, project.alias, input);
      default:
        throw new HubError({
          code: HUB_ERROR_CODES.INVALID_INPUT,
          message: `对账协调器不支持控制动作「${String(input.action)}」。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请通过统一控制入口调用暂停、恢复、取消或对账动作。",
        });
    }
  }

  private async handleReconcileAction(
    projectId: string,
    projectAlias: string,
    input: HubControlInput,
  ): Promise<HubControlResult> {
    const conn = this.host.db.getConnection();
    const continueDownstream = input.continueDownstream ?? true;
    const targetJobIds: string[] = [];

    if (input.jobId) {
      const jobId = input.jobId.trim();
      const owned = conn
        .prepare("SELECT job_id FROM jobs WHERE job_id = ? AND project_id = ?")
        .get(jobId, projectId) as { job_id: string } | undefined;
      if (!owned) {
        throw new HubError({
          code: HUB_ERROR_CODES.JOB_NOT_FOUND,
          message: `未在当前项目中找到任务 ${sanitizeDisplayText(jobId, 48)}（严格项目隔离）。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请核对 jobId 是否属于当前项目。",
        });
      }
      targetJobIds.push(jobId);
    } else {
      const rows = conn
        .prepare(
          `SELECT DISTINCT j.job_id
           FROM jobs j
           LEFT JOIN step_attempts sa ON sa.job_id = j.job_id
           LEFT JOIN reconcile_remote_artifacts ra ON ra.job_id = j.job_id
           WHERE j.project_id = ?
             AND (
               j.status IN ('running', 'reconciling')
               OR sa.status IN ('submitting', 'running', 'unknown_submission')
               OR ra.download_status IN ('pending', 'failed', 'corrupted')
             )
           ORDER BY j.created_at DESC`,
        )
        .all(projectId) as Array<{ job_id: string }>;
      for (const r of rows) {
        targetJobIds.push(r.job_id);
      }
    }

    let totalReconciled = 0;
    const settlementSet = new Set<SettlementSource>();
    const recoveredArtifacts: JobArtifactView[] = [];
    const verifyUrlMap = new Map<PlatformId, string>();
    const externalNotes: string[] = [];
    const messages: string[] = [];

    for (const jobId of targetJobIds) {
      const outcome = await this.reconcileSingleJob({
        projectId,
        jobId,
        stepIdFilter: input.stepId?.trim(),
        trigger: "manual_reconcile",
        continueDownstream,
        simulation: input.simulation,
      });
      totalReconciled += outcome.reconciledAttempts;
      for (const s of outcome.settlementSources) settlementSet.add(s);
      for (const note of outcome.externalBalanceNotes) externalNotes.push(note);
      for (const u of outcome.officialVerifyUrls) verifyUrlMap.set(u.platform, u.url);
      if (outcome.message) messages.push(outcome.message);
    }

    const updatedJobs: JobDetailView[] = [];
    for (const jobId of targetJobIds) {
      const detail = this.host.loadJobDetail(projectId, jobId);
      if (detail) {
        updatedJobs.push(detail);
        for (const art of detail.artifacts) {
          if (art.verificationStatus !== "failed") {
            recoveredArtifacts.push(art);
          }
        }
        for (const u of detail.officialVerifyUrls ?? []) {
          verifyUrlMap.set(u.platform, u.url);
        }
      }
    }

    const budgetSummary = this.host.policyEngine.getOverview(projectId).budgets;
    const summaryMessage =
      targetJobIds.length === 0
        ? "当前项目没有需要恢复对账的在途任务（幂等空操作，重投次数 0）。"
        : messages.join("；") ||
          `已完成对 ${targetJobIds.length} 项任务的远端核对（核对尝试 ${totalReconciled} 次，重投次数 0，重新生成次数 0）。`;

    const projectControl = this.host.getProjectControl(projectId);
    const primaryJob = input.jobId && updatedJobs[0] ? updatedJobs[0] : undefined;
    const versionNow = primaryJob?.controlVersion ?? projectControl.controlVersion;
    const hasPendingChargeRisk = updatedJobs.some((j) => j.status === "reconciling");

    return {
      action: "reconcile",
      targetType: input.jobId ? "job" : "project",
      targetId: input.jobId?.trim() || projectId,
      projectId,
      projectAlias,
      applied: true,
      idempotent: targetJobIds.length === 0,
      previousVersion: versionNow,
      currentVersion: versionNow,
      possibleCharge: hasPendingChargeRisk,
      projectControl,
      ...(primaryJob ? { job: primaryJob } : {}),
      jobs: updatedJobs,
      reconciledCount: totalReconciled,
      resubmitCount: 0,
      regenerateCount: 0,
      settlementSources: Array.from(settlementSet),
      recoveredArtifacts,
      officialVerifyUrls: Array.from(verifyUrlMap.entries()).map(([platform, url]) => ({
        platform,
        url,
      })),
      externalBalanceNotes: externalNotes,
      message: summaryMessage,
      budgetSummary,
      // V17 (#37): Surface unified Flow recovery summary identically to Agent & Task Center
      ...(primaryJob?.flowRecoverySummary
        ? { flowRecoverySummary: primaryJob.flowRecoverySummary }
        : {}),
    };
  }

  private async handleRetryUnsubmittedAction(
    projectId: string,
    projectAlias: string,
    input: HubControlInput,
  ): Promise<HubControlResult> {
    const jobId = input.jobId?.trim();
    if (!jobId) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "执行安全重试（retry_unsubmitted）必须指定 jobId。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请传入要安全重试的任务 jobId 与步骤 stepId。",
      });
    }

    const conn = this.host.db.getConnection();
    const jobRow = conn
      .prepare("SELECT * FROM jobs WHERE job_id = ? AND project_id = ?")
      .get(jobId, projectId) as StoredJobLite | undefined;
    if (!jobRow) {
      throw new HubError({
        code: HUB_ERROR_CODES.JOB_NOT_FOUND,
        message: `未在当前项目中找到任务 ${sanitizeDisplayText(jobId, 48)}（严格项目隔离）。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请核对 jobId 是否属于当前项目。",
      });
    }

    // Locate target step
    let targetStep: StoredStepLite | undefined;
    if (input.stepId?.trim()) {
      targetStep = conn
        .prepare("SELECT * FROM job_steps WHERE job_id = ? AND step_id = ?")
        .get(jobId, input.stepId.trim()) as StoredStepLite | undefined;
      if (!targetStep) {
        throw new HubError({
          code: HUB_ERROR_CODES.INVALID_INPUT,
          message: `任务 ${jobId} 中不存在步骤 ${sanitizeDisplayText(input.stepId, 48)}。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请通过 hub_jobs 核对步骤标识 stepId。",
        });
      }
    } else {
      const steps = conn
        .prepare("SELECT * FROM job_steps WHERE job_id = ? ORDER BY step_order ASC")
        .all(jobId) as unknown as StoredStepLite[];
      targetStep = steps.find(
        (s) => s.status === "reconciling" || s.status === "blocked" || s.status === "failed",
      );
      if (!targetStep) {
        throw new HubError({
          code: HUB_ERROR_CODES.POLICY_CONFLICT,
          message: `任务 ${jobId} 当前没有需要安全重试的未提交步骤。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请通过 hub_jobs 查看当前各步骤状态。",
        });
      }
    }

    // Inspect latest attempt for strict anti-double-charge safety guard!
    const latestAttempt = conn
      .prepare(
        `SELECT * FROM step_attempts
         WHERE job_id = ? AND step_id = ?
         ORDER BY attempt_no DESC
         LIMIT 1`,
      )
      .get(jobId, targetStep.step_id) as StoredAttemptLite | undefined;

    if (!latestAttempt) {
      throw new HubError({
        code: HUB_ERROR_CODES.POLICY_CONFLICT,
        message: `步骤 ${targetStep.step_id} 尚未产生提交尝试记录，请检查上游依赖或重新规划。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请通过 hub_jobs 核查阻塞原因。",
      });
    }

    // HARD GUARD: NEVER allow retrying unknown_submission or submitted attempts!
    if (
      latestAttempt.submission_state !== "not_submitted" ||
      latestAttempt.status === "unknown_submission" ||
      latestAttempt.status === "submitting" ||
      latestAttempt.status === "running" ||
      targetStep.status === "reconciling"
    ) {
      const verifyUrl = PLATFORM_OFFICIAL_VERIFY_URLS[targetStep.platform];
      throw new HubError({
        code: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
        message: `步骤「${targetStep.title}」当前仍处于待对账/提交状态未知（submission_state=${latestAttempt.submission_state}），严禁重投以防双倍扣费！`,
        retryable: false,
        possibleCharge: true,
        nextAction: `请先调用 hub_control(action='reconcile') 或前往官方核对入口（${verifyUrl}）核实原任务；仅当远端明确证实未受理后才允许安全重试。`,
      });
    }

    if (latestAttempt.status === "succeeded") {
      throw new HubError({
        code: HUB_ERROR_CODES.POLICY_CONFLICT,
        message: `步骤「${targetStep.title}」已完成，严禁重复提交生成。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "如本地产物缺失或损坏，请改用 action='redownload_artifact' 仅补下载原产物。",
      });
    }

    // R06 (#54): Hard gate via SubmissionGuardLedger — ONLY explicitly verified `unsubmitted` may retry!
    assertEligibleForUnsubmittedRetry(this.host.db, jobId, targetStep.step_id);

    // Ensure any old reservation on the confirmed-unsubmitted attempt is already released (idempotent!)
    this.host.releaseAttemptReservation({
      attemptId: latestAttempt.attempt_id,
      reason: "安全重试前确认旧未提交预留已退回",
    });

    const reason = sanitizeDisplayText(
      input.reason ?? "远端已证实原尝试未受理，用户确认安全重试该步骤",
      200,
    );
    const execRes = await this.host.executeStepAttemptForRecovery({
      jobId,
      projectId,
      stepId: targetStep.step_id,
      reason,
    });

    const nowIso = this.host.clock().toISOString();
    this.host.db.runInTransaction((tx) => {
      appendReconcileAuditInTx(tx, {
        jobId,
        stepId: targetStep!.step_id,
        attemptId: latestAttempt.attempt_id,
        projectId,
        action: "retry_unsubmitted",
        outcome: execRes.stepCompleted ? "retry_succeeded" : execRes.haltedStatus ?? "blocked",
        resubmitCount: 1,
        regenerateCount: 0,
        settlementSource: null,
        note: execRes.stepCompleted
          ? `已对远端证实未受理的步骤「${targetStep!.title}」完成安全重试并成功结算。`
          : `安全重试步骤「${targetStep!.title}」停止：${execRes.haltedReason ?? "被前置条件拦截"}`,
        nowIso,
      });
      this.host.refreshJobSummaryInTx(tx, jobId, nowIso);
      this.host.db.bumpStateVersionInTx();
    });

    if (execRes.stepCompleted && (input.continueDownstream ?? true)) {
      await this.host.resumeDownstreamSteps(jobId);
    }

    const updatedJob = this.host.loadJobDetail(projectId, jobId)!;
    const budgetSummary = this.host.policyEngine.getOverview(projectId).budgets;
    const projectControl = this.host.getProjectControl(projectId);
    return {
      action: "retry_unsubmitted",
      targetType: "job",
      targetId: jobId,
      projectId,
      projectAlias,
      applied: execRes.stepCompleted,
      idempotent: false,
      previousVersion: updatedJob.controlVersion,
      currentVersion: updatedJob.controlVersion,
      possibleCharge: updatedJob.status === "reconciling",
      projectControl,
      job: updatedJob,
      jobs: [updatedJob],
      reconciledCount: 1,
      resubmitCount: 1,
      regenerateCount: 0,
      settlementSources: updatedJob.reconcileSummary?.settlementSources ?? [],
      recoveredArtifacts: updatedJob.artifacts.filter((a) => a.verificationStatus !== "failed"),
      officialVerifyUrls: updatedJob.officialVerifyUrls ?? [],
      externalBalanceNotes: updatedJob.reconcileSummary?.externalBalanceNotes ?? [],
      message: execRes.stepCompleted
        ? `已安全重试原证实未提交的步骤「${targetStep.title}」，任务 ${jobId} 当前状态：${updatedJob.statusLabel}（进度 ${updatedJob.completedSteps}/${updatedJob.totalSteps}）。`
        : `安全重试步骤「${targetStep.title}」未完成：${execRes.haltedReason ?? updatedJob.blockedReason ?? "已拦截"}`,
      budgetSummary,
      // V17 (#37)
      ...(updatedJob.flowRecoverySummary
        ? { flowRecoverySummary: updatedJob.flowRecoverySummary }
        : {}),
    };
  }

  private async handleRedownloadArtifactAction(
    projectId: string,
    projectAlias: string,
    input: HubControlInput,
  ): Promise<HubControlResult> {
    const jobId = input.jobId?.trim();
    if (!jobId) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "补下载原产物（redownload_artifact）必须指定 jobId。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请传入需要补取产物的任务 jobId。",
      });
    }

    const conn = this.host.db.getConnection();
    const jobRow = conn
      .prepare("SELECT * FROM jobs WHERE job_id = ? AND project_id = ?")
      .get(jobId, projectId) as StoredJobLite | undefined;
    if (!jobRow) {
      throw new HubError({
        code: HUB_ERROR_CODES.JOB_NOT_FOUND,
        message: `未在当前项目中找到任务 ${sanitizeDisplayText(jobId, 48)}（严格项目隔离）。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请核对 jobId 是否属于当前项目。",
      });
    }

    // Collect candidate remote artifact references scoped strictly to this job/project
    const allRefs = conn
      .prepare(
        `SELECT * FROM reconcile_remote_artifacts
         WHERE job_id = ? AND project_id = ?
         ORDER BY created_at ASC`,
      )
      .all(jobId, projectId) as unknown as ReconcileRemoteArtifactRow[];

    let artifactPathFilter: string | null = null;
    if (input.artifactId?.trim()) {
      const artRow = conn
        .prepare(
          "SELECT relative_path, step_id FROM job_artifacts WHERE artifact_id = ? AND job_id = ? AND project_id = ?",
        )
        .get(input.artifactId.trim(), jobId, projectId) as
        | { relative_path: string; step_id: string }
        | undefined;
      if (!artRow) {
        throw new HubError({
          code: HUB_ERROR_CODES.INVALID_INPUT,
          message: `未在任务 ${jobId} 中找到产物 ${sanitizeDisplayText(input.artifactId, 48)}。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请先通过 hub_artifacts 查询有效的 artifactId。",
        });
      }
      artifactPathFilter = artRow.relative_path;
    }

    const stepIdFilter = input.stepId?.trim() ?? null;
    const filteredRefs = allRefs.filter((r) => {
      if (stepIdFilter && r.step_id !== stepIdFilter) return false;
      if (artifactPathFilter && r.relative_path !== artifactPathFilter) return false;
      return true;
    });

    if (filteredRefs.length === 0) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: `任务 ${jobId} 未找到可补取的原远端产物引用记录。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "若原任务处于待对账状态，请先调用 hub_control(action='reconcile') 找回远端编号。",
      });
    }

    // Detect any locally missing or corrupted files on disk in addition to failed/corrupted DB flags
    const refsToDownload: ReconcileRemoteArtifactRow[] = [];
    for (const ref of filteredRefs) {
      const diskCheck = verifyLocalArtifactIntegrity({
        db: this.host.db,
        projectId,
        relativePath: ref.relative_path,
        expectedSizeBytes: Number(ref.expected_size_bytes),
        expectedSha256: ref.expected_sha256,
      });
      if (
        ref.download_status !== "verified" ||
        !diskCheck.intact ||
        Boolean(input.artifactId) ||
        Boolean(input.stepId)
      ) {
        refsToDownload.push(ref);
      }
    }

    const nowIso = this.host.clock().toISOString();
    let recoveredCount = 0;
    let failedCount = 0;
    const touchedSteps = new Set<string>();
    const notes: string[] = [];

    for (const ref of refsToDownload) {
      touchedSteps.add(ref.step_id);
      if (!this.host.driver.downloadRemoteArtifact) {
        throw new HubError({
          code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
          message: "当前执行驱动未提供原产物补下载能力，已拒绝用重新生成替代下载。",
          retryable: false,
          possibleCharge: false,
          nextAction: `请通过官方入口（${PLATFORM_OFFICIAL_VERIFY_URLS[ref.platform]}）手动下载远端引用 ${ref.remote_artifact_ref}。`,
        });
      }

      const dl = await this.host.driver.downloadRemoteArtifact({
        jobId: ref.job_id,
        projectId: ref.project_id,
        stepId: ref.step_id,
        attemptId: ref.attempt_id,
        platform: ref.platform,
        remoteRef: ref.remote_ref,
        remoteArtifactRef: ref.remote_artifact_ref,
        relativePath: ref.relative_path,
        kind: ref.kind,
        title: ref.title,
        mimeType: ref.mime_type,
        expectedSizeBytes: Number(ref.expected_size_bytes),
        expectedSha256: ref.expected_sha256,
        simulation: input.simulation,
      });

      if (!dl.ok) {
        failedCount += 1;
        notes.push(`${ref.title} 补取失败：${dl.reason}`);
        this.host.db.runInTransaction((tx) => {
          tx.prepare(
            `UPDATE reconcile_remote_artifacts
             SET download_status = 'corrupted', last_error = ?, updated_at = ?
             WHERE ref_id = ?`,
          ).run(sanitizeDisplayText(dl.reason, 240), nowIso, ref.ref_id);
          tx.prepare(
            `UPDATE job_artifacts
             SET verification_status = 'failed', verification_note = ?
             WHERE job_id = ? AND step_id = ? AND relative_path = ?`,
          ).run(sanitizeDisplayText(dl.reason, 200), jobId, ref.step_id, ref.relative_path);
          appendReconcileAuditInTx(tx, {
            jobId,
            stepId: ref.step_id,
            attemptId: ref.attempt_id,
            projectId,
            action: "redownload_artifact",
            outcome: "failed",
            resubmitCount: 0,
            regenerateCount: 0,
            settlementSource: null,
            note: `补下载原产物「${ref.title}」未通过核验（重新生成次数 0）：${dl.reason}`,
            nowIso,
          });
          this.host.db.bumpStateVersionInTx();
        });
        continue;
      }

      const mat = materializeArtifactAtomically({
        db: this.host.db,
        projectId,
        relativePath: ref.relative_path,
        contentBytes: dl.contentBytes,
        expectedSizeBytes: dl.expectedSizeBytes,
        expectedSha256: dl.expectedSha256,
        writeFailureMode: dl.artifactWriteFailure ?? input.simulation?.artifactWriteFailure ?? "none",
      });

      if (!mat.ok) {
        failedCount += 1;
        const errMsg = mat.errorMessage ?? "补下载落盘校验失败";
        notes.push(`${ref.title} 补取校验失败：${errMsg}`);
        this.host.db.runInTransaction((tx) => {
          tx.prepare(
            `UPDATE reconcile_remote_artifacts
             SET download_status = ?, last_error = ?, updated_at = ?
             WHERE ref_id = ?`,
          ).run(mat.status, sanitizeDisplayText(errMsg, 240), nowIso, ref.ref_id);
          tx.prepare(
            `UPDATE job_artifacts
             SET verification_status = 'failed', verification_note = ?
             WHERE job_id = ? AND step_id = ? AND relative_path = ?`,
          ).run(sanitizeDisplayText(errMsg, 200), jobId, ref.step_id, ref.relative_path);
          appendReconcileAuditInTx(tx, {
            jobId,
            stepId: ref.step_id,
            attemptId: ref.attempt_id,
            projectId,
            action: "redownload_artifact",
            outcome: mat.status,
            resubmitCount: 0,
            regenerateCount: 0,
            settlementSource: null,
            note: `补下载原产物「${ref.title}」校验失败（重新生成次数 0）：${errMsg}`,
            nowIso,
          });
          this.host.db.bumpStateVersionInTx();
        });
      } else {
        recoveredCount += 1;
        const verifyNote = `已按原远端引用（${ref.remote_artifact_ref}）通过 .part 临时文件+长度/SHA-256 校验+原子改名补取成功（重新生成次数 0）。`;
        notes.push(`${ref.title} 补下载校验通过`);
        this.host.db.runInTransaction((tx) => {
          tx.prepare(
            `UPDATE reconcile_remote_artifacts
             SET download_status = 'verified',
                 last_error = NULL,
                 redownload_count = redownload_count + 1,
                 expected_size_bytes = ?,
                 expected_sha256 = ?,
                 updated_at = ?
             WHERE ref_id = ?`,
          ).run(dl.expectedSizeBytes, dl.expectedSha256, nowIso, ref.ref_id);

          tx.prepare(
            `UPDATE job_artifacts
             SET size_bytes = ?,
                 sha256 = ?,
                 verification_status = ?,
                 verification_note = ?,
                 remote_ref = ?
             WHERE job_id = ? AND step_id = ? AND relative_path = ?`,
          ).run(
            dl.expectedSizeBytes,
            dl.expectedSha256,
            ref.is_simulated ? "simulated_verified" : "verified",
            sanitizeDisplayText(verifyNote, 200),
            ref.remote_artifact_ref,
            jobId,
            ref.step_id,
            ref.relative_path,
          );

          appendReconcileAuditInTx(tx, {
            jobId,
            stepId: ref.step_id,
            attemptId: ref.attempt_id,
            projectId,
            action: "redownload_artifact",
            outcome: "artifact_recovered",
            resubmitCount: 0,
            regenerateCount: 0,
            settlementSource: null,
            note: verifyNote,
            nowIso,
          });

          this.host.db.appendProjectEventInTx(
            projectId,
            "artifact_redownloaded",
            `任务 ${jobId} 产物「${ref.title}」已按原远端引用原子补取并校验通过（重新生成次数 0）。`,
            nowIso,
          );
          transitionSubmissionLifecycleInTx(tx, {
            jobId,
            stepId: ref.step_id,
            attemptId: ref.attempt_id,
            submissionPhase: "saved",
            remoteRef: ref.remote_artifact_ref,
            evidenceSummary: `已按原远端引用补取并校验产物「${ref.title}」（fetchOnlyZeroRegeneration=true，重新生成 0 次）。`,
            updatedAt: nowIso,
          });
          this.host.db.bumpStateVersionInTx();
        });
      }
    }

    // Check if any touched step was waiting in `reconciling` solely for artifact recovery
    let anyStepPromotedToCompleted = false;
    this.host.db.runInTransaction((tx) => {
      for (const stepId of touchedSteps) {
        const pendingArtRow = tx
          .prepare(
            `SELECT COUNT(*) AS cnt FROM reconcile_remote_artifacts
             WHERE job_id = ? AND step_id = ? AND download_status != 'verified'`,
          )
          .get(jobId, stepId) as { cnt: number };

        const stepRow = tx
          .prepare("SELECT status FROM job_steps WHERE job_id = ? AND step_id = ?")
          .get(jobId, stepId) as { status: JobStepStatus } | undefined;

        const attemptSettled = tx
          .prepare(
            `SELECT attempt_id FROM step_attempts
             WHERE job_id = ? AND step_id = ? AND status = 'succeeded'
             ORDER BY attempt_no DESC LIMIT 1`,
          )
          .get(jobId, stepId) as { attempt_id: string } | undefined;

        if (
          Number(pendingArtRow.cnt) === 0 &&
          stepRow?.status === "reconciling" &&
          attemptSettled
        ) {
          tx.prepare(
            `UPDATE job_steps
             SET status = 'completed',
                 blocked_code = NULL,
                 blocked_reason = NULL,
                 next_action = NULL,
                 finished_at = COALESCE(finished_at, ?),
                 updated_at = ?
             WHERE job_id = ? AND step_id = ?`,
          ).run(nowIso, nowIso, jobId, stepId);

          updateReconcileAttemptStateInTx(tx, {
            attemptId: attemptSettled.attempt_id,
            reconcileOutcome: "artifact_recovered",
            reconcileNote: "全部原远端产物已安全补取并完成字节长度与 SHA-256 原子落盘校验（重新生成次数 0）。",
            nowIso,
          });
          anyStepPromotedToCompleted = true;
        }
      }
      this.host.refreshJobSummaryInTx(tx, jobId, nowIso);
      this.host.db.bumpStateVersionInTx();
    });

    if (anyStepPromotedToCompleted && failedCount === 0 && (input.continueDownstream ?? true)) {
      await this.host.resumeDownstreamSteps(jobId);
    }

    const updatedJob = this.host.loadJobDetail(projectId, jobId)!;
    const budgetSummary = this.host.policyEngine.getOverview(projectId).budgets;
    const projectControl = this.host.getProjectControl(projectId);
    return {
      action: "redownload_artifact",
      targetType: "job",
      targetId: jobId,
      projectId,
      projectAlias,
      applied: failedCount === 0,
      idempotent: recoveredCount === 0 && failedCount === 0,
      previousVersion: updatedJob.controlVersion,
      currentVersion: updatedJob.controlVersion,
      possibleCharge: false,
      projectControl,
      job: updatedJob,
      jobs: [updatedJob],
      reconciledCount: recoveredCount,
      resubmitCount: 0,
      regenerateCount: 0,
      settlementSources: updatedJob.reconcileSummary?.settlementSources ?? [],
      recoveredArtifacts: updatedJob.artifacts.filter((a) => a.verificationStatus !== "failed"),
      officialVerifyUrls: updatedJob.officialVerifyUrls ?? [],
      externalBalanceNotes: updatedJob.reconcileSummary?.externalBalanceNotes ?? [],
      message:
        failedCount === 0
          ? `已完成原产物安全补取（成功 ${recoveredCount} 项，经 .part 临时文件+长度/SHA-256 校验+原子改名落盘；重新生成次数 0，预算零重复扣用）。`
          : `原产物补取部分/全部失败（成功 ${recoveredCount} 项、失败 ${failedCount} 项，重新生成次数 0）：${notes.join("；")}`,
      budgetSummary,
      // V17 (#37)
      ...(updatedJob.flowRecoverySummary
        ? { flowRecoverySummary: updatedJob.flowRecoverySummary }
        : {}),
    };
  }

  private async reconcileSingleJob(params: {
    projectId: string;
    jobId: string;
    stepIdFilter?: string;
    trigger: "startup_reconcile" | "manual_reconcile";
    continueDownstream: boolean;
    simulation?: ReconcileControlSimulation;
  }): Promise<{
    reconciledAttempts: number;
    recoveredSucceeded: number;
    stillReconciling: number;
    confirmedNotSubmitted: number;
    artifactsRecovered: number;
    readyForDownstreamResume: boolean;
    settlementSources: SettlementSource[];
    externalBalanceNotes: string[];
    officialVerifyUrls: Array<{ platform: PlatformId; url: string }>;
    message: string;
  }> {
    const conn = this.host.db.getConnection();
    const jobRow = conn
      .prepare("SELECT * FROM jobs WHERE job_id = ? AND project_id = ?")
      .get(params.jobId, params.projectId) as StoredJobLite | undefined;

    if (!jobRow) {
      return {
        reconciledAttempts: 0,
        recoveredSucceeded: 0,
        stillReconciling: 0,
        confirmedNotSubmitted: 0,
        artifactsRecovered: 0,
        readyForDownstreamResume: false,
        settlementSources: [],
        externalBalanceNotes: [],
        officialVerifyUrls: [],
        message: "",
      };
    }

    const attempts = conn
      .prepare(
        `SELECT sa.*
         FROM step_attempts sa
         JOIN job_steps js ON js.job_id = sa.job_id AND js.step_id = sa.step_id
         WHERE sa.job_id = ?
           AND sa.status IN ('submitting', 'running', 'unknown_submission')
         ORDER BY js.step_order ASC, sa.attempt_no DESC`,
      )
      .all(params.jobId) as unknown as StoredAttemptLite[];

    const targetAttempts = params.stepIdFilter
      ? attempts.filter((a) => a.step_id === params.stepIdFilter)
      : attempts;

    let reconciledAttempts = 0;
    let recoveredSucceeded = 0;
    let stillReconciling = 0;
    let confirmedNotSubmitted = 0;
    let artifactsRecovered = 0;
    const settlementSources: SettlementSource[] = [];
    const externalBalanceNotes: string[] = [];
    const verifyUrls = new Map<PlatformId, string>();
    const notes: string[] = [];

    for (const att of targetAttempts) {
      const stepRow = conn
        .prepare("SELECT * FROM job_steps WHERE job_id = ? AND step_id = ?")
        .get(params.jobId, att.step_id) as StoredStepLite | undefined;
      if (!stepRow) continue;

      const stepSpec = safeJsonParse<PlanStepInput>(stepRow.step_spec_json, {
        stepId: stepRow.step_id,
        title: stepRow.title,
        platform: stepRow.platform,
        action: "flow:generate_image",
      });
      const recRecord = conn
        .prepare("SELECT * FROM reconcile_attempt_records WHERE attempt_id = ?")
        .get(att.attempt_id) as ReconcileAttemptRecordRow | undefined;

      const now = this.host.clock();
      const nowIso = now.toISOString();
      const submittedAt = recRecord?.submitted_at ?? att.started_at;
      const submittedMs = Date.parse(submittedAt) || now.getTime();
      const windowStartAt = new Date(submittedMs - LOOKUP_WINDOW_PADDING_MS).toISOString();
      const windowEndAt = new Date(Math.max(now.getTime(), submittedMs) + LOOKUP_WINDOW_PADDING_MS).toISOString();
      const reservedCosts = safeJsonParse<StepUnitCostView[]>(att.quoted_costs_json, []);
      const officialUrl = recRecord?.official_verify_url ?? PLATFORM_OFFICIAL_VERIFY_URLS[stepRow.platform];
      verifyUrls.set(stepRow.platform, officialUrl);

      if (!recRecord) {
        // Backfill missing pre-send record for older/direct DB rows
        const policy = this.host.policyEngine.getStoredPolicyState(params.projectId, now);
        const fingerprint = computeAttemptRequestFingerprint({
          projectId: params.projectId,
          jobId: params.jobId,
          stepId: stepRow.step_id,
          attemptId: att.attempt_id,
          idempotencyToken: att.idempotency_token,
          accountAlias: jobRow.account_alias,
          step: stepSpec,
        });
        this.host.db.runInTransaction((tx) => {
          recordPreSendAttemptInTx(tx, {
            attemptId: att.attempt_id,
            jobId: params.jobId,
            stepId: stepRow.step_id,
            projectId: params.projectId,
            accountAlias: jobRow.account_alias,
            platform: stepRow.platform,
            idempotencyToken: att.idempotency_token,
            requestFingerprint: fingerprint,
            expectedRemoteRef: att.remote_ref ?? deriveExpectedRemoteRef(stepRow.platform, att.attempt_id),
            submittedAt,
            reserveCycleKey: policy.cycleType,
          });
        });
      }

      // ALWAYS query remote attempt FIRST before making any settlement or retry decision!
      reconciledAttempts += 1;
      const lookupRes = this.host.driver.lookupRemoteAttempt
        ? await this.host.driver.lookupRemoteAttempt({
            jobId: params.jobId,
            projectId: params.projectId,
            stepId: stepRow.step_id,
            attemptId: att.attempt_id,
            attemptNo: Number(att.attempt_no),
            accountAlias: jobRow.account_alias,
            platform: stepRow.platform,
            idempotencyToken: att.idempotency_token,
            requestFingerprint: recRecord?.request_fingerprint ?? "",
            remoteRef: att.remote_ref,
            expectedRemoteRef:
              recRecord?.expected_remote_ref ??
              att.remote_ref ??
              deriveExpectedRemoteRef(stepRow.platform, att.attempt_id),
            submittedAt,
            windowStartAt,
            windowEndAt,
            step: stepSpec,
            outputDir: jobRow.output_dir,
            reservedCosts,
            simulation: params.simulation,
          })
        : {
            state: "unknown" as const,
            remoteTaskId: att.remote_ref,
            note: "当前执行驱动不支持远端查询，保持待对账与预留冻结。",
          };

      if (lookupRes.state === "found_succeeded") {
        recoveredSucceeded += 1;
        settlementSources.push(lookupRes.settlementSource);
        const externalNote = lookupRes.externalBalanceObservation?.note ?? null;
        if (externalNote) {
          externalBalanceNotes.push(externalNote);
        }

        // 1. Materialize original remote artifacts via atomic .part -> verify -> rename (ZERO regeneration!)
        const artResult = this.persistAndMaterializeStepArtifacts({
          jobId: params.jobId,
          stepId: stepRow.step_id,
          attemptId: att.attempt_id,
          projectId: params.projectId,
          platform: stepRow.platform,
          remoteRef: lookupRes.remoteTaskId,
          artifacts: lookupRes.artifacts,
          writeFailureMode: lookupRes.artifactWriteFailure ?? params.simulation?.artifactWriteFailure,
          nowIso,
        });
        if (artResult.allVerified) {
          artifactsRecovered += artResult.materializedArtifacts.length;
        }

        // 2. Settle ONCE (strictly idempotent; cross-cycle reservation cleared & settled exactly once!)
        const stepStatusAfterSettle: JobStepStatus = artResult.allVerified
          ? "completed"
          : "reconciling";
        const settleSummary = artResult.allVerified
          ? `对账找回原远端任务 ${lookupRes.remoteTaskId}（${
              SETTLEMENT_SOURCE_LABELS[lookupRes.settlementSource]
            }），已归档 ${artResult.materializedArtifacts.length} 项原产物并单次结算（重投 0 次）。`
          : `对账找回原远端任务 ${lookupRes.remoteTaskId} 并完成单次结算（${
              SETTLEMENT_SOURCE_LABELS[lookupRes.settlementSource]
            }），但本地产物落盘校验失败：${artResult.firstError ?? "请仅补下载原产物"}。`;

        this.host.settleAttemptOnce({
          attemptId: att.attempt_id,
          actualCosts: lookupRes.actualCosts,
          remoteRef: lookupRes.remoteTaskId,
          summary: settleSummary,
          settlementSource: lookupRes.settlementSource,
          externalBalanceNote: externalNote,
          markStepStatus: stepStatusAfterSettle,
          markAttemptStatus: "succeeded",
          errorCode: artResult.allVerified ? null : HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
          errorMessage: artResult.allVerified ? null : artResult.firstError,
          nextAction: artResult.allVerified
            ? null
            : "原任务已成功且保留了远端引用，请调用补下载（redownload_artifact）仅补取原产物，绝不重新生成。",
          skipArtifactInsert: true,
        });

        this.host.db.runInTransaction((tx) => {
          tx.prepare(
            `UPDATE job_runtimes
             SET status = 'stopped_scheduled',
                 stop_confirmed = 1,
                 stopped_at = COALESCE(stopped_at, ?),
                 updated_at = ?
             WHERE job_id = ? AND step_id = ? AND attempt_id = ? AND status = 'release_pending'`,
          ).run(nowIso, nowIso, params.jobId, stepRow.step_id, att.attempt_id);

          updateReconcileAttemptStateInTx(tx, {
            attemptId: att.attempt_id,
            settlementSource: lookupRes.settlementSource,
            reconcileOutcome: "found_succeeded",
            reconcileNote: `${lookupRes.note}${artResult.allVerified ? "" : `（本地落盘失败待补下载：${artResult.firstError}）`}`,
            externalBalanceNote: externalNote,
            expectedRemoteRef: lookupRes.remoteTaskId,
            incrementReconcileCount: true,
            nowIso,
          });

          appendReconcileAuditInTx(tx, {
            jobId: params.jobId,
            stepId: stepRow.step_id,
            attemptId: att.attempt_id,
            projectId: params.projectId,
            action: params.trigger,
            outcome: artResult.allVerified ? "found_succeeded" : "found_succeeded_artifact_failed",
            resubmitCount: 0,
            regenerateCount: 0,
            settlementSource: lookupRes.settlementSource,
            note: settleSummary,
            nowIso,
          });
          transitionSubmissionLifecycleInTx(tx, {
            jobId: params.jobId,
            stepId: stepRow.step_id,
            attemptId: att.attempt_id,
            submissionPhase:
              artResult.allVerified && lookupRes.settlementSource !== "estimated"
                ? "saved"
                : "pending_settlement",
            resourceState: "released_verified",
            remoteRef: lookupRes.remoteTaskId,
            evidenceSummary: settleSummary,
            updatedAt: nowIso,
          });
          this.host.refreshJobSummaryInTx(tx, params.jobId, nowIso);
          this.host.db.bumpStateVersionInTx();
        });

        if (
          artResult.allVerified &&
          stepRow.platform === "aistudio" &&
          stepSpec.action === "aistudio:analyze" &&
          lookupRes.validatedAnalysisResult
        ) {
          const analysisArtRel =
            artResult.materializedArtifacts[0]?.relativePath ??
            lookupRes.artifacts[0]?.relativePath ??
            "";
          this.host.propagateAiStudioAutoAnalysisIfApplicable?.({
            projectId: params.projectId,
            jobId: params.jobId,
            stepId: stepRow.step_id,
            artifactRelativePath: analysisArtRel,
            validatedResult: lookupRes.validatedAnalysisResult,
            nowIso,
          });
        }

        if (!artResult.allVerified) {
          stillReconciling += 1;
        }
        notes.push(settleSummary);
      } else if (lookupRes.state === "found_running") {
        stillReconciling += 1;
        settlementSources.push("unknown");
        const runningNote = `已查到原远端任务 ${lookupRes.remoteTaskId} 仍在运行中，继续冻结在途预留并阻止下游步骤派发（重投 0 次）。${lookupRes.note}`;
        this.host.db.runInTransaction((tx) => {
          tx.prepare(
            `UPDATE step_attempts
             SET status = 'unknown_submission',
                 submission_state = 'submitted',
                 remote_ref = COALESCE(?, remote_ref),
                 error_code = ?,
                 error_message = ?
             WHERE attempt_id = ?`,
          ).run(
            lookupRes.remoteTaskId,
            HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
            sanitizeDisplayText(runningNote, 220),
            att.attempt_id,
          );
          tx.prepare(
            `UPDATE job_steps
             SET status = 'reconciling',
                 remote_ref = COALESCE(?, remote_ref),
                 blocked_code = ?,
                 blocked_reason = ?,
                 next_action = ?,
                 updated_at = ?
             WHERE job_id = ? AND step_id = ?`,
          ).run(
            lookupRes.remoteTaskId,
            HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
            sanitizeDisplayText(runningNote, 220),
            sanitizeDisplayText(`请稍后再次点击「核对原任务」或访问官方入口核查：${officialUrl}`, 200),
            nowIso,
            params.jobId,
            stepRow.step_id,
          );
          updateReconcileAttemptStateInTx(tx, {
            attemptId: att.attempt_id,
            settlementSource: "unknown",
            reconcileOutcome: "found_running",
            reconcileNote: runningNote,
            expectedRemoteRef: lookupRes.remoteTaskId,
            incrementReconcileCount: true,
            nowIso,
          });
          appendReconcileAuditInTx(tx, {
            jobId: params.jobId,
            stepId: stepRow.step_id,
            attemptId: att.attempt_id,
            projectId: params.projectId,
            action: params.trigger,
            outcome: "found_running",
            resubmitCount: 0,
            regenerateCount: 0,
            settlementSource: "unknown",
            note: runningNote,
            nowIso,
          });
          transitionSubmissionLifecycleInTx(tx, {
            jobId: params.jobId,
            stepId: stepRow.step_id,
            attemptId: att.attempt_id,
            submissionPhase: "accepted",
            remoteRef: lookupRes.remoteTaskId,
            evidenceSummary: runningNote,
            updatedAt: nowIso,
          });
          this.host.refreshJobSummaryInTx(tx, params.jobId, nowIso);
          this.host.db.bumpStateVersionInTx();
        });
        notes.push(runningNote);
      } else if (lookupRes.state === "confirmed_not_submitted") {
        confirmedNotSubmitted += 1;
        settlementSources.push("not_settled");
        const notSubmittedNote = `远端已核实未受理原请求（未产生扣费）：${lookupRes.note} 已安全退回旧预留，现可调用安全重试（retry_unsubmitted）。`;

        // First mark submission_state='not_submitted' so releaseAttemptReservation accepts it cleanly
        this.host.db.runInTransaction((tx) => {
          tx.prepare(
            "UPDATE step_attempts SET submission_state = 'not_submitted' WHERE attempt_id = ?",
          ).run(att.attempt_id);
        });

        this.host.releaseAttemptReservation({
          attemptId: att.attempt_id,
          reason: lookupRes.note,
          errorCode: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
          nextAction: "远端已证实未受理且旧预留已安全退回，可点击「重试已证实未提交项」安全重试。",
        });

        this.host.db.runInTransaction((tx) => {
          updateReconcileAttemptStateInTx(tx, {
            attemptId: att.attempt_id,
            settlementSource: "not_settled",
            reconcileOutcome: "confirmed_not_submitted",
            reconcileNote: notSubmittedNote,
            incrementReconcileCount: true,
            nowIso,
          });
          appendReconcileAuditInTx(tx, {
            jobId: params.jobId,
            stepId: stepRow.step_id,
            attemptId: att.attempt_id,
            projectId: params.projectId,
            action: params.trigger,
            outcome: "confirmed_not_submitted",
            resubmitCount: 0,
            regenerateCount: 0,
            settlementSource: "not_settled",
            note: notSubmittedNote,
            nowIso,
          });
          transitionSubmissionLifecycleInTx(tx, {
            jobId: params.jobId,
            stepId: stepRow.step_id,
            attemptId: att.attempt_id,
            submissionPhase: "unsubmitted",
            resourceState: "none",
            evidenceSummary: notSubmittedNote,
            allowRegressFromSaved: false,
            updatedAt: nowIso,
          });
          this.host.refreshJobSummaryInTx(tx, params.jobId, nowIso);
          this.host.db.bumpStateVersionInTx();
        });
        notes.push(notSubmittedNote);
      } else {
        // state === "unknown" -> KEEP reconciling & reservation FROZEN, block downstream, show official URL!
        stillReconciling += 1;
        settlementSources.push("unknown");
        const isReleasePending =
          stepRow.blocked_code === HUB_ERROR_CODES.RELEASE_PENDING ||
          att.error_code === HUB_ERROR_CODES.RELEASE_PENDING ||
          lookupRes.note.includes("RELEASE_PENDING");
        const effectiveBlockedCode = isReleasePending
          ? HUB_ERROR_CODES.RELEASE_PENDING
          : HUB_ERROR_CODES.SUBMISSION_UNKNOWN;
        const unknownNote = isReleasePending
          ? `自建运行实例仍处于待释放状态（RELEASE_PENDING），后端尚未证实其已销毁，继续保留高优告警与在途冻结。${lookupRes.note}`
          : `远端暂无法确认原请求是否已受理/扣用，继续保持待对账（SUBMISSION_UNKNOWN）并冻结在途预留、阻止下游步骤派发。${lookupRes.note}`;
        const nextAction = isReleasePending
          ? `请立即前往官方 Colab 管理页（${officialUrl}）检查并手动终止对应自建会话，确认消失后再执行对账（reconcile）。`
          : `存在在途扣费风险，严禁直接重投；请前往官方核对入口核实原记录：${officialUrl}`;

        this.host.db.runInTransaction((tx) => {
          tx.prepare(
            `UPDATE step_attempts
             SET status = 'unknown_submission',
                 submission_state = 'unknown',
                 remote_ref = COALESCE(?, remote_ref),
                 error_code = ?,
                 error_message = ?,
                 finished_at = COALESCE(finished_at, ?)
             WHERE attempt_id = ?`,
          ).run(
            lookupRes.remoteTaskId ?? null,
            effectiveBlockedCode,
            sanitizeDisplayText(unknownNote, 220),
            nowIso,
            att.attempt_id,
          );
          tx.prepare(
            `UPDATE job_steps
             SET status = 'reconciling',
                 remote_ref = COALESCE(?, remote_ref),
                 blocked_code = ?,
                 blocked_reason = ?,
                 next_action = ?,
                 updated_at = ?
             WHERE job_id = ? AND step_id = ?`,
          ).run(
            lookupRes.remoteTaskId ?? null,
            effectiveBlockedCode,
            sanitizeDisplayText(unknownNote, 220),
            sanitizeDisplayText(nextAction, 200),
            nowIso,
            params.jobId,
            stepRow.step_id,
          );
          updateReconcileAttemptStateInTx(tx, {
            attemptId: att.attempt_id,
            settlementSource: "unknown",
            reconcileOutcome: "still_unknown",
            reconcileNote: unknownNote,
            expectedRemoteRef: lookupRes.remoteTaskId ?? null,
            incrementReconcileCount: true,
            nowIso,
          });
          appendReconcileAuditInTx(tx, {
            jobId: params.jobId,
            stepId: stepRow.step_id,
            attemptId: att.attempt_id,
            projectId: params.projectId,
            action: params.trigger,
            outcome: "still_unknown",
            resubmitCount: 0,
            regenerateCount: 0,
            settlementSource: "unknown",
            note: unknownNote,
            nowIso,
          });
          transitionSubmissionLifecycleInTx(tx, {
            jobId: params.jobId,
            stepId: stepRow.step_id,
            attemptId: att.attempt_id,
            submissionPhase: "outcome_unknown",
            ...(isReleasePending ? { resourceState: "release_pending" } : {}),
            remoteRef: lookupRes.remoteTaskId ?? null,
            evidenceSummary: unknownNote,
            updatedAt: nowIso,
          });
          this.host.refreshJobSummaryInTx(tx, params.jobId, nowIso);
          this.host.db.bumpStateVersionInTx();
        });
        notes.push(unknownNote);
      }
    }

    // Also attempt automatic artifact recovery if this job has pending/failed remote artifacts and NO unknown attempts left
    const pendingArtifactRefs = conn
      .prepare(
        `SELECT * FROM reconcile_remote_artifacts
         WHERE job_id = ? AND project_id = ? AND download_status IN ('pending', 'failed', 'corrupted')`,
      )
      .all(params.jobId, params.projectId) as unknown as ReconcileRemoteArtifactRow[];

    if (
      targetAttempts.length === 0 &&
      pendingArtifactRefs.length > 0 &&
      this.host.driver.downloadRemoteArtifact &&
      params.simulation?.artifactWriteFailure === undefined
    ) {
      const dlRes = await this.handleRedownloadArtifactAction(params.projectId, "", {
        action: "redownload_artifact",
        projectId: params.projectId,
        jobId: params.jobId,
        stepId: params.stepIdFilter,
        continueDownstream: false,
        simulation: params.simulation,
      });
      artifactsRecovered += dlRes.reconciledCount;
      if (dlRes.message) notes.push(dlRes.message);
    }

    // Re-check whether this job now has queued downstream steps ready to advance
    const remainingBlockers = conn
      .prepare(
        `SELECT COUNT(*) AS cnt FROM job_steps
         WHERE job_id = ? AND status IN ('reconciling', 'blocked', 'failed', 'submitting', 'running')`,
      )
      .get(params.jobId) as { cnt: number };
    const queuedSteps = conn
      .prepare("SELECT COUNT(*) AS cnt FROM job_steps WHERE job_id = ? AND status = 'queued'")
      .get(params.jobId) as { cnt: number };

    const readyForDownstreamResume =
      Number(remainingBlockers.cnt) === 0 && Number(queuedSteps.cnt) > 0;

    if (readyForDownstreamResume && params.continueDownstream) {
      await this.host.resumeDownstreamSteps(params.jobId);
    } else {
      this.host.refreshWorkflowDeliveryManifestIfApplicable?.(params.projectId, params.jobId);
    }

    // If repeated reconcile found nothing pending, log idempotent check without mutating ledger/artifacts!
    if (targetAttempts.length === 0 && pendingArtifactRefs.length === 0) {
      const detail = this.host.loadJobDetail(params.projectId, params.jobId);
      if (detail) {
        notes.push(
          `任务 ${params.jobId} 当前状态为「${JOB_STATUS_LABELS[detail.status]}」，无待对账项或待补取产物（幂等核对，重投 0 次，未重复结算或重写产物）。`,
        );
      }
    }

    return {
      reconciledAttempts,
      recoveredSucceeded,
      stillReconciling,
      confirmedNotSubmitted,
      artifactsRecovered,
      readyForDownstreamResume,
      settlementSources,
      externalBalanceNotes,
      officialVerifyUrls: Array.from(verifyUrls.entries()).map(([platform, url]) => ({
        platform,
        url,
      })),
      message: notes.join("；"),
    };
  }

  /**
   * Enriches JobDetailView with reconciliation metadata, settlement sources, safe-retry flags,
   * official verification URLs, and artifact recovery status.
   */
  enrichJobDetailView(detail: JobDetailView): JobDetailView {
    const conn = this.host.db.getConnection();
    const recRows = conn
      .prepare("SELECT * FROM reconcile_attempt_records WHERE job_id = ?")
      .all(detail.jobId) as unknown as ReconcileAttemptRecordRow[];
    const recByAttempt = new Map(recRows.map((r) => [r.attempt_id, r]));

    const artRefRows = conn
      .prepare("SELECT * FROM reconcile_remote_artifacts WHERE job_id = ?")
      .all(detail.jobId) as unknown as ReconcileRemoteArtifactRow[];
    const artRefByStepAndPath = new Map(
      artRefRows.map((r) => [`${r.step_id}::${r.relative_path}`, r]),
    );
    const failedArtSteps = new Set(
      artRefRows.filter((r) => r.download_status !== "verified").map((r) => r.step_id),
    );

    const logRows = conn
      .prepare(
        `SELECT * FROM reconcile_audit_log
         WHERE job_id = ?
         ORDER BY created_at DESC, log_id DESC
         LIMIT 20`,
      )
      .all(detail.jobId) as unknown as ReconcileAuditLogRow[];

    const officialUrlMap = new Map<PlatformId, string>();
    const settlementSet = new Set<SettlementSource>();
    const externalNoteSet = new Set<string>();
    let lastReconciledAt: string | null = null;
    let totalReconcileAttempts = 0;
    let hasSafeRetryableStep = false;

    const enrichedSteps = detail.steps.map((step) => {
      const officialVerifyUrl = PLATFORM_OFFICIAL_VERIFY_URLS[step.platform];
      if (step.status === "reconciling" || step.status === "blocked" || failedArtSteps.has(step.stepId)) {
        officialUrlMap.set(step.platform, officialVerifyUrl);
      }

      const enrichedAttempts = step.attempts.map((att) => {
        const rec = recByAttempt.get(att.attemptId);
        let inferredSource: SettlementSource = rec?.settlement_source ?? "unknown";
        if (!rec) {
          if (att.status === "succeeded") {
            const hasVerified = att.actualCosts.some((c) => c.basis === "actual_verified");
            const hasEstimated = att.actualCosts.some(
              (c) => c.basis === "estimated_conservative_settle",
            );
            inferredSource = hasEstimated
              ? "estimated"
              : hasVerified
                ? "platform_verified"
                : "platform_verified";
          } else if (att.submissionState === "not_submitted") {
            inferredSource = "not_settled";
          }
        }

        if (rec) {
          totalReconcileAttempts += Number(rec.reconcile_count);
          if (rec.last_reconciled_at && (!lastReconciledAt || rec.last_reconciled_at > lastReconciledAt)) {
            lastReconciledAt = rec.last_reconciled_at;
          }
          if (rec.external_balance_note) {
            externalNoteSet.add(rec.external_balance_note);
          }
          officialUrlMap.set(step.platform, rec.official_verify_url);
        }

        if (inferredSource === "platform_verified" || inferredSource === "estimated") {
          settlementSet.add(inferredSource);
        }

        return {
          ...att,
          ...(rec
            ? {
                idempotencyToken: rec.idempotency_token,
                requestFingerprint: rec.request_fingerprint,
                expectedRemoteRef: rec.expected_remote_ref,
                submittedAt: rec.submitted_at,
                reconcileOutcome: rec.reconcile_outcome,
                reconcileNote: rec.reconcile_note,
                lastReconciledAt: rec.last_reconciled_at,
                reconcileCount: Number(rec.reconcile_count),
                officialVerifyUrl: rec.official_verify_url,
                reserveCycleKey: rec.reserve_cycle_key,
                externalBalanceNote: rec.external_balance_note,
              }
            : { officialVerifyUrl }),
          settlementSource: inferredSource,
          settlementSourceLabel: SETTLEMENT_SOURCE_LABELS[inferredSource],
        };
      });

      const latestAtt = enrichedAttempts[enrichedAttempts.length - 1];
      const latestRec = latestAtt ? recByAttempt.get(latestAtt.attemptId) : undefined;
      const needsArtifactRedownload =
        failedArtSteps.has(step.stepId) ||
        detail.artifacts.some((a) => a.stepId === step.stepId && a.verificationStatus === "failed");

      // Safe retry is STRICTLY allowed ONLY when latest attempt is confirmed NOT submitted!
      const canSafeRetry = Boolean(
        latestAtt &&
          latestAtt.submissionState === "not_submitted" &&
          step.status !== "reconciling" &&
          step.status !== "completed" &&
          (latestRec?.reconcile_outcome === "confirmed_not_submitted" ||
            latestAtt.status === "failed_before_submit"),
      );
      if (canSafeRetry) {
        hasSafeRetryableStep = true;
      }

      const stepSettlementSource = latestAtt?.settlementSource;

      return {
        ...step,
        attempts: enrichedAttempts,
        officialVerifyUrl,
        ...(stepSettlementSource
          ? {
              settlementSource: stepSettlementSource,
              settlementSourceLabel: SETTLEMENT_SOURCE_LABELS[stepSettlementSource],
            }
          : {}),
        canSafeRetry,
        needsArtifactRedownload,
        reconcileNote: latestRec?.reconcile_note ?? null,
        externalBalanceNote: latestRec?.external_balance_note ?? null,
      };
    });

    const enrichedArtifacts: JobArtifactView[] = detail.artifacts.map((art) => {
      const ref = artRefByStepAndPath.get(`${art.stepId}::${art.relativePath}`);
      if (!ref) {
        return art;
      }
      return {
        ...art,
        remoteArtifactRef: ref.remote_artifact_ref,
        downloadStatus: ref.download_status,
        redownloadCount: Number(ref.redownload_count),
        lastDownloadError: ref.last_error,
      };
    });

    const recentLogs: ReconcileAuditLogView[] = logRows.map((l) => ({
      logId: l.log_id,
      jobId: l.job_id,
      stepId: l.step_id,
      attemptId: l.attempt_id,
      action: l.action,
      outcome: l.outcome,
      resubmitCount: Number(l.resubmit_count),
      regenerateCount: Number(l.regenerate_count),
      settlementSource: l.settlement_source,
      note: l.note,
      createdAt: l.created_at,
    }));

    const resubmitCount = recentLogs.reduce((acc, l) => acc + l.resubmitCount, 0);
    const regenerateCount = recentLogs.reduce((acc, l) => acc + l.regenerateCount, 0);

    const reconcileSummary: JobReconcileSummary = {
      hasPendingReconcile: enrichedSteps.some(
        (s) => s.status === "reconciling" && !s.needsArtifactRedownload,
      ),
      hasArtifactRecoveryPending: enrichedSteps.some((s) => Boolean(s.needsArtifactRedownload)),
      hasSafeRetryableStep,
      reconcileAttempts: totalReconcileAttempts,
      resubmitCount,
      regenerateCount,
      settlementSources: Array.from(settlementSet),
      externalBalanceNotes: Array.from(externalNoteSet),
      lastReconciledAt,
      recentLogs,
    };

    return {
      ...detail,
      steps: enrichedSteps,
      artifacts: enrichedArtifacts,
      officialVerifyUrls: Array.from(officialUrlMap.entries()).map(([platform, url]) => ({
        platform,
        url,
      })),
      reconcileSummary,
    };
  }

  enrichArtifactViews(artifacts: JobArtifactView[]): JobArtifactView[] {
    if (artifacts.length === 0) return artifacts;
    const conn = this.host.db.getConnection();
    const jobIds = Array.from(new Set(artifacts.map((a) => a.jobId)));
    const refMap = new Map<string, ReconcileRemoteArtifactRow>();
    for (const jobId of jobIds) {
      const rows = conn
        .prepare("SELECT * FROM reconcile_remote_artifacts WHERE job_id = ?")
        .all(jobId) as unknown as ReconcileRemoteArtifactRow[];
      for (const r of rows) {
        refMap.set(`${r.job_id}::${r.step_id}::${r.relative_path}`, r);
      }
    }
    return artifacts.map((art) => {
      const ref = refMap.get(`${art.jobId}::${art.stepId}::${art.relativePath}`);
      if (!ref) return art;
      return {
        ...art,
        remoteArtifactRef: ref.remote_artifact_ref,
        downloadStatus: ref.download_status,
        redownloadCount: Number(ref.redownload_count),
        lastDownloadError: ref.last_error,
      };
    });
  }
}
