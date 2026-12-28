import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  HUB_ERROR_CODES,
  HubError,
  sanitizeDisplayText,
  validateProjectId,
  type JobArtifactKind,
  type JobArtifactView,
  type JobStatus,
  type PlatformId,
  type RemoteResourceOwnershipRecord,
  type RemoteResourceReleaseState,
  type RuntimeOwnership,
} from "../shared/index.js";
import type { HubDatabase } from "../storage/index.js";

export interface RequestKeyTombstoneRow {
  project_id: string;
  request_key: string;
  payload_fingerprint: string;
  original_job_id: string;
  original_plan_id: string;
  account_alias: string;
  submitted_policy_version: number;
  effective_policy_version: number;
  output_dir: string;
  original_status: JobStatus;
  total_steps: number;
  completed_steps: number;
  blocked_steps: number;
  failed_steps: number;
  original_created_at: string;
  original_finished_at: string | null;
  cleaned_at: string;
}

export interface PreservedArtifactRow {
  artifact_id: string;
  project_id: string;
  original_job_id: string;
  step_id: string;
  platform: PlatformId;
  kind: JobArtifactKind;
  title: string;
  relative_path: string;
  mime_type: string;
  size_bytes: number;
  sha256: string;
  verification_status: "verified" | "simulated_verified" | "failed";
  verification_note: string;
  remote_ref: string | null;
  remote_artifact_ref: string | null;
  is_simulated: number;
  original_created_at: string;
  preserved_at: string;
}

export interface RemoteResourceRow {
  resource_id: string;
  project_id: string;
  job_id: string | null;
  step_id: string | null;
  platform: PlatformId;
  resource_type: string;
  remote_ref: string;
  session_name: string | null;
  hardware: string | null;
  ownership: RuntimeOwnership;
  release_state: RemoteResourceReleaseState;
  official_verify_url: string | null;
  note: string | null;
  created_at: string;
  updated_at: string;
}

export interface RegisterRemoteResourceInput {
  resourceId?: string;
  projectId: string;
  jobId?: string | null;
  stepId?: string | null;
  platform: PlatformId;
  resourceType?: string;
  remoteRef: string;
  sessionName?: string | null;
  hardware?: string | null;
  ownership?: RuntimeOwnership;
  releaseState: RemoteResourceReleaseState;
  officialVerifyUrl?: string | null;
  note?: string | null;
  nowIso?: string;
}

/**
 * Idempotent schema bootstrap for T16 diagnostics, history cleanup tombstones,
 * preserved user artifact indexes, and unreleased remote resource ownership tracking.
 * Deliberately uses CREATE TABLE IF NOT EXISTS outside src/storage/migrations.ts
 * so migration version 4 remains free for parallel Issue #8 with zero conflicts.
 */
export function ensureDiagnosticsSchema(db: HubDatabase): void {
  const conn = db.getConnection();
  conn.exec(`
    CREATE TABLE IF NOT EXISTS diagnostics_request_key_tombstones (
      project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
      request_key TEXT NOT NULL,
      payload_fingerprint TEXT NOT NULL,
      original_job_id TEXT NOT NULL,
      original_plan_id TEXT NOT NULL,
      account_alias TEXT NOT NULL,
      submitted_policy_version INTEGER NOT NULL,
      effective_policy_version INTEGER NOT NULL,
      output_dir TEXT NOT NULL,
      original_status TEXT NOT NULL,
      total_steps INTEGER NOT NULL DEFAULT 0,
      completed_steps INTEGER NOT NULL DEFAULT 0,
      blocked_steps INTEGER NOT NULL DEFAULT 0,
      failed_steps INTEGER NOT NULL DEFAULT 0,
      original_created_at TEXT NOT NULL,
      original_finished_at TEXT NULL,
      cleaned_at TEXT NOT NULL,
      PRIMARY KEY (project_id, request_key)
    );

    CREATE INDEX IF NOT EXISTS idx_diag_tombstones_project_job
      ON diagnostics_request_key_tombstones (project_id, original_job_id);

    CREATE TABLE IF NOT EXISTS diagnostics_preserved_artifacts (
      artifact_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
      original_job_id TEXT NOT NULL,
      step_id TEXT NOT NULL,
      platform TEXT NOT NULL,
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      relative_path TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      verification_status TEXT NOT NULL,
      verification_note TEXT NOT NULL,
      remote_ref TEXT NULL,
      remote_artifact_ref TEXT NULL,
      is_simulated INTEGER NOT NULL DEFAULT 1,
      original_created_at TEXT NOT NULL,
      preserved_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_diag_preserved_artifacts_project
      ON diagnostics_preserved_artifacts (project_id, preserved_at DESC, artifact_id DESC);

    CREATE INDEX IF NOT EXISTS idx_diag_preserved_artifacts_job
      ON diagnostics_preserved_artifacts (project_id, original_job_id);

    CREATE TABLE IF NOT EXISTS diagnostics_cleanup_previews (
      preview_token TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
      base_state_version INTEGER NOT NULL,
      scope_hash TEXT NOT NULL,
      include_closed_drafts INTEGER NOT NULL DEFAULT 1,
      include_resolved_proposals INTEGER NOT NULL DEFAULT 1,
      include_unreferenced_plans INTEGER NOT NULL DEFAULT 1,
      candidate_summary_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      consumed_at TEXT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_diag_cleanup_previews_project
      ON diagnostics_cleanup_previews (project_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS remote_resource_ownership (
      resource_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
      job_id TEXT NULL,
      step_id TEXT NULL,
      platform TEXT NOT NULL,
      resource_type TEXT NOT NULL DEFAULT 'colab_runtime',
      remote_ref TEXT NOT NULL,
      session_name TEXT NULL,
      hardware TEXT NULL,
      ownership TEXT NOT NULL DEFAULT 'hub_owned',
      release_state TEXT NOT NULL,
      official_verify_url TEXT NULL,
      note TEXT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_remote_resource_ownership_project_state
      ON remote_resource_ownership (project_id, release_state, updated_at DESC);
  `);
}

export function findRequestKeyTombstoneInTx(
  conn: DatabaseSync,
  projectId: string,
  requestKey: string,
): RequestKeyTombstoneRow | null {
  const row = conn
    .prepare(
      `SELECT * FROM diagnostics_request_key_tombstones
       WHERE project_id = ? AND request_key = ?`,
    )
    .get(projectId, requestKey) as RequestKeyTombstoneRow | undefined;
  return row ?? null;
}

export function upsertRequestKeyTombstoneInTx(
  conn: DatabaseSync,
  record: RequestKeyTombstoneRow,
): void {
  conn
    .prepare(
      `INSERT INTO diagnostics_request_key_tombstones (
        project_id, request_key, payload_fingerprint, original_job_id, original_plan_id,
        account_alias, submitted_policy_version, effective_policy_version, output_dir,
        original_status, total_steps, completed_steps, blocked_steps, failed_steps,
        original_created_at, original_finished_at, cleaned_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(project_id, request_key) DO UPDATE SET
        payload_fingerprint = excluded.payload_fingerprint,
        original_job_id = excluded.original_job_id,
        cleaned_at = excluded.cleaned_at`,
    )
    .run(
      record.project_id,
      record.request_key,
      record.payload_fingerprint,
      record.original_job_id,
      record.original_plan_id,
      record.account_alias,
      record.submitted_policy_version,
      record.effective_policy_version,
      record.output_dir,
      record.original_status,
      record.total_steps,
      record.completed_steps,
      record.blocked_steps,
      record.failed_steps,
      record.original_created_at,
      record.original_finished_at,
      record.cleaned_at,
    );
}

export function upsertPreservedArtifactInTx(
  conn: DatabaseSync,
  record: PreservedArtifactRow,
): void {
  conn
    .prepare(
      `INSERT INTO diagnostics_preserved_artifacts (
        artifact_id, project_id, original_job_id, step_id, platform, kind, title,
        relative_path, mime_type, size_bytes, sha256, verification_status,
        verification_note, remote_ref, remote_artifact_ref, is_simulated,
        original_created_at, preserved_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(artifact_id) DO UPDATE SET
        verification_status = excluded.verification_status,
        verification_note = excluded.verification_note,
        remote_artifact_ref = COALESCE(excluded.remote_artifact_ref, diagnostics_preserved_artifacts.remote_artifact_ref),
        preserved_at = excluded.preserved_at`,
    )
    .run(
      record.artifact_id,
      record.project_id,
      record.original_job_id,
      record.step_id,
      record.platform,
      record.kind,
      record.title,
      record.relative_path,
      record.mime_type,
      record.size_bytes,
      record.sha256,
      record.verification_status,
      record.verification_note,
      record.remote_ref,
      record.remote_artifact_ref,
      record.is_simulated,
      record.original_created_at,
      record.preserved_at,
    );
}

export function mapPreservedArtifactRow(row: PreservedArtifactRow): JobArtifactView {
  return {
    artifactId: row.artifact_id,
    jobId: row.original_job_id,
    stepId: row.step_id,
    projectId: row.project_id,
    platform: row.platform,
    kind: row.kind,
    title: row.title,
    relativePath: row.relative_path,
    mimeType: row.mime_type,
    sizeBytes: Number(row.size_bytes),
    sha256: row.sha256,
    verificationStatus: row.verification_status,
    verificationNote: row.verification_note,
    remoteRef: row.remote_ref,
    isSimulated: Boolean(row.is_simulated),
    createdAt: row.original_created_at,
    remoteArtifactRef: row.remote_artifact_ref ?? row.remote_ref,
    downloadStatus: row.verification_status === "failed" ? "failed" : "verified",
  };
}

export function listPreservedArtifactsForProject(
  conn: DatabaseSync,
  projectId: string,
  jobId?: string,
): JobArtifactView[] {
  const rows = jobId
    ? (conn
        .prepare(
          `SELECT * FROM diagnostics_preserved_artifacts
           WHERE project_id = ? AND original_job_id = ?
           ORDER BY original_created_at ASC, artifact_id ASC`,
        )
        .all(projectId, jobId) as unknown as PreservedArtifactRow[])
    : (conn
        .prepare(
          `SELECT * FROM diagnostics_preserved_artifacts
           WHERE project_id = ?
           ORDER BY preserved_at DESC, original_created_at DESC, artifact_id DESC`,
        )
        .all(projectId) as unknown as PreservedArtifactRow[]);

  return rows.map(mapPreservedArtifactRow);
}

export function hasPreservedJobOwnership(
  conn: DatabaseSync,
  projectId: string,
  jobId: string,
): boolean {
  const tomb = conn
    .prepare(
      `SELECT 1 AS ok FROM diagnostics_request_key_tombstones
       WHERE project_id = ? AND original_job_id = ? LIMIT 1`,
    )
    .get(projectId, jobId) as { ok: number } | undefined;
  if (tomb) {
    return true;
  }
  const art = conn
    .prepare(
      `SELECT 1 AS ok FROM diagnostics_preserved_artifacts
       WHERE project_id = ? AND original_job_id = ? LIMIT 1`,
    )
    .get(projectId, jobId) as { ok: number } | undefined;
  return Boolean(art);
}

export function mapRemoteResourceRow(row: RemoteResourceRow): RemoteResourceOwnershipRecord {
  return {
    resourceId: row.resource_id,
    projectId: row.project_id,
    jobId: row.job_id,
    stepId: row.step_id,
    platform: row.platform,
    resourceType: row.resource_type,
    remoteRef: row.remote_ref,
    sessionName: row.session_name,
    hardware: row.hardware,
    ownership: row.ownership,
    releaseState: row.release_state,
    officialVerifyUrl: row.official_verify_url,
    note: row.note,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function registerRemoteResourceOwnership(
  db: HubDatabase,
  input: RegisterRemoteResourceInput,
): RemoteResourceOwnershipRecord {
  ensureDiagnosticsSchema(db);
  const projectId = validateProjectId(input.projectId);
  const project = db.getProjectById(projectId);
  if (!project) {
    throw new HubError({
      code: HUB_ERROR_CODES.PROJECT_NOT_FOUND,
      message: "指定的项目不存在，无法登记远端资源归属。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请先登记或选择有效项目。",
    });
  }

  const nowIso = input.nowIso ?? new Date().toISOString();
  const resourceId = input.resourceId?.trim() || `res_${crypto.randomBytes(6).toString("hex")}`;
  const remoteRef = sanitizeDisplayText(input.remoteRef, 128);
  const resourceType = sanitizeDisplayText(input.resourceType ?? "colab_runtime", 64);
  const sessionName = input.sessionName ? sanitizeDisplayText(input.sessionName, 80) : null;
  const hardware = input.hardware ? sanitizeDisplayText(input.hardware, 48) : null;
  const ownership: RuntimeOwnership = input.ownership ?? "hub_owned";
  const officialVerifyUrl = input.officialVerifyUrl
    ? sanitizeDisplayText(input.officialVerifyUrl, 240)
    : null;
  const note = input.note ? sanitizeDisplayText(input.note, 260) : null;

  return db.runInTransaction((conn) => {
    conn
      .prepare(
        `INSERT INTO remote_resource_ownership (
          resource_id, project_id, job_id, step_id, platform, resource_type,
          remote_ref, session_name, hardware, ownership, release_state,
          official_verify_url, note, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(resource_id) DO UPDATE SET
          job_id = COALESCE(excluded.job_id, remote_resource_ownership.job_id),
          step_id = COALESCE(excluded.step_id, remote_resource_ownership.step_id),
          release_state = excluded.release_state,
          note = COALESCE(excluded.note, remote_resource_ownership.note),
          updated_at = excluded.updated_at`,
      )
      .run(
        resourceId,
        projectId,
        input.jobId ?? null,
        input.stepId ?? null,
        input.platform,
        resourceType,
        remoteRef,
        sessionName,
        hardware,
        ownership,
        input.releaseState,
        officialVerifyUrl,
        note,
        nowIso,
        nowIso,
      );
    db.bumpStateVersionInTx();
    const row = conn
      .prepare("SELECT * FROM remote_resource_ownership WHERE resource_id = ?")
      .get(resourceId) as unknown as RemoteResourceRow;
    return mapRemoteResourceRow(row);
  });
}

export function markRemoteResourceReleased(
  db: HubDatabase,
  params: {
    projectId: string;
    resourceId: string;
    releaseState: "released_verified" | "handed_back_to_user";
    note?: string;
    nowIso?: string;
  },
): RemoteResourceOwnershipRecord | null {
  ensureDiagnosticsSchema(db);
  const projectId = validateProjectId(params.projectId);
  const nowIso = params.nowIso ?? new Date().toISOString();

  return db.runInTransaction((conn) => {
    const existing = conn
      .prepare("SELECT * FROM remote_resource_ownership WHERE resource_id = ? AND project_id = ?")
      .get(params.resourceId, projectId) as RemoteResourceRow | undefined;
    if (!existing) {
      return null;
    }
    conn
      .prepare(
        `UPDATE remote_resource_ownership
         SET release_state = ?, note = COALESCE(?, note), updated_at = ?
         WHERE resource_id = ? AND project_id = ?`,
      )
      .run(
        params.releaseState,
        params.note ? sanitizeDisplayText(params.note, 260) : null,
        nowIso,
        params.resourceId,
        projectId,
      );
    db.bumpStateVersionInTx();
    const updated = conn
      .prepare("SELECT * FROM remote_resource_ownership WHERE resource_id = ?")
      .get(params.resourceId) as unknown as RemoteResourceRow;
    return mapRemoteResourceRow(updated);
  });
}

function tableExistsInConn(conn: DatabaseSync, tableName: string): boolean {
  const row = conn
    .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
    .get(tableName) as { ok: number } | undefined;
  return Boolean(row);
}

interface ColabOwnedRuntimeFallbackRow {
  runtime_id: string;
  session_name: string;
  endpoint: string | null;
  project_id: string;
  job_id: string;
  step_id: string;
  hardware: string;
  status: string;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

interface JobRuntimeFallbackRow {
  runtime_id: string;
  job_id: string;
  step_id: string;
  project_id: string;
  platform: PlatformId;
  session_name: string;
  hardware: string;
  ownership: RuntimeOwnership;
  ownership_reason: string;
  status: string;
  created_at: string;
  updated_at: string;
}

export function listRemoteResourceOwnership(
  conn: DatabaseSync,
  projectId: string,
  options: { onlyUnreleased?: boolean } = {},
): RemoteResourceOwnershipRecord[] {
  const rows = options.onlyUnreleased
    ? (conn
        .prepare(
          `SELECT * FROM remote_resource_ownership
           WHERE project_id = ? AND release_state IN ('running', 'release_pending')
           ORDER BY updated_at DESC, resource_id ASC`,
        )
        .all(projectId) as unknown as RemoteResourceRow[])
    : (conn
        .prepare(
          `SELECT * FROM remote_resource_ownership
           WHERE project_id = ?
           ORDER BY updated_at DESC, resource_id ASC`,
        )
        .all(projectId) as unknown as RemoteResourceRow[]);

  const merged: RemoteResourceOwnershipRecord[] = rows.map(mapRemoteResourceRow);
  const seenIds = new Set<string>(merged.map((r) => r.resourceId));
  const seenSessionRefs = new Set<string>(
    merged.flatMap((r) => [r.remoteRef, r.sessionName].filter((v): v is string => Boolean(v))),
  );

  // Merge T09 Colab owned runtimes (actively creating/running/stopping or RELEASE_PENDING)
  if (tableExistsInConn(conn, "colab_owned_runtimes")) {
    const colabRows = options.onlyUnreleased
      ? (conn
          .prepare(
            `SELECT runtime_id, session_name, endpoint, project_id, job_id, step_id,
                    hardware, status, last_error, created_at, updated_at
             FROM colab_owned_runtimes
             WHERE project_id = ? AND status IN ('creating', 'active', 'stopping', 'release_pending')
             ORDER BY updated_at DESC, runtime_id ASC`,
          )
          .all(projectId) as unknown as ColabOwnedRuntimeFallbackRow[])
      : (conn
          .prepare(
            `SELECT runtime_id, session_name, endpoint, project_id, job_id, step_id,
                    hardware, status, last_error, created_at, updated_at
             FROM colab_owned_runtimes
             WHERE project_id = ? AND status != 'not_created'
             ORDER BY updated_at DESC, runtime_id ASC`,
          )
          .all(projectId) as unknown as ColabOwnedRuntimeFallbackRow[]);

    for (const row of colabRows) {
      if (seenIds.has(row.runtime_id)) {
        continue;
      }
      const remoteRef = row.endpoint?.trim() || row.session_name;
      if (seenSessionRefs.has(remoteRef) || seenSessionRefs.has(row.session_name)) {
        continue;
      }
      const releaseState: RemoteResourceReleaseState =
        row.status === "release_pending"
          ? "release_pending"
          : row.status === "released_verified"
            ? "released_verified"
            : "running";
      seenIds.add(row.runtime_id);
      seenSessionRefs.add(remoteRef);
      seenSessionRefs.add(row.session_name);
      merged.push({
        resourceId: row.runtime_id,
        projectId: row.project_id,
        jobId: row.job_id,
        stepId: row.step_id,
        platform: "colab",
        resourceType: "colab_runtime",
        remoteRef,
        sessionName: row.session_name,
        hardware: row.hardware,
        ownership: "hub_owned",
        releaseState,
        officialVerifyUrl: "https://colab.research.google.com/",
        note:
          row.last_error ??
          (releaseState === "release_pending"
            ? "Colab 自建实例处于 RELEASE_PENDING（停机未获后端 sessions 核实），清理历史严禁删除其归属与任务线索。"
            : releaseState === "released_verified"
              ? "Colab 自建实例已经后端 sessions 核实释放。"
              : "Colab 自建实例正在运行/停机回收中，清理历史严禁删除其归属记录。"),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      });
    }
  }

  // Merge T10 Colab long-job monitors (actively running / saving_checkpoint / stopping / release_pending)
  if (tableExistsInConn(conn, "colab_long_job_monitors")) {
    const monitorRows = options.onlyUnreleased
      ? (conn
          .prepare(
            `SELECT runtime_id, session_name, endpoint, project_id, job_id, step_id,
                    hardware, supervision_state, latest_log_summary, created_at, updated_at
             FROM colab_long_job_monitors
             WHERE project_id = ?
               AND supervision_state IN ('preparing', 'running', 'saving_checkpoint', 'stopping', 'release_pending')
             ORDER BY updated_at DESC, runtime_id ASC`,
          )
          .all(projectId) as Array<{
          runtime_id: string;
          session_name: string;
          endpoint: string | null;
          project_id: string;
          job_id: string;
          step_id: string;
          hardware: string;
          supervision_state: string;
          latest_log_summary: string;
          created_at: string;
          updated_at: string;
        }>)
      : (conn
          .prepare(
            `SELECT runtime_id, session_name, endpoint, project_id, job_id, step_id,
                    hardware, supervision_state, latest_log_summary, created_at, updated_at
             FROM colab_long_job_monitors
             WHERE project_id = ?
             ORDER BY updated_at DESC, runtime_id ASC`,
          )
          .all(projectId) as Array<{
          runtime_id: string;
          session_name: string;
          endpoint: string | null;
          project_id: string;
          job_id: string;
          step_id: string;
          hardware: string;
          supervision_state: string;
          latest_log_summary: string;
          created_at: string;
          updated_at: string;
        }>);

    for (const row of monitorRows) {
      if (seenIds.has(row.runtime_id) || seenSessionRefs.has(row.session_name)) {
        continue;
      }
      const remoteRef = row.endpoint?.trim() || row.session_name;
      const releaseState: RemoteResourceReleaseState =
        row.supervision_state === "release_pending"
          ? "release_pending"
          : row.supervision_state === "completed" ||
              row.supervision_state === "interrupted_recovered" ||
              row.supervision_state === "failed"
            ? "released_verified"
            : "running";
      seenIds.add(row.runtime_id);
      seenSessionRefs.add(remoteRef);
      seenSessionRefs.add(row.session_name);
      merged.push({
        resourceId: row.runtime_id,
        projectId: row.project_id,
        jobId: row.job_id,
        stepId: row.step_id,
        platform: "colab",
        resourceType: "colab_long_job_monitor",
        remoteRef,
        sessionName: row.session_name,
        hardware: row.hardware,
        ownership: "hub_owned",
        releaseState,
        officialVerifyUrl: "https://colab.research.google.com/",
        note:
          releaseState === "release_pending"
            ? `Colab 长任务监管实例 [${row.session_name}] 处于 RELEASE_PENDING，清理历史严禁删除。`
            : releaseState === "running"
              ? `Colab 长任务监管实例 [${row.session_name}] 正在监管/保存检查点中，清理历史严禁删除。`
              : row.latest_log_summary || "Colab 长任务实例已核实释放。",
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      });
    }
  }

  // Merge T07 supervised job_runtimes (running / stopping / release_pending)
  if (tableExistsInConn(conn, "job_runtimes")) {
    const rtRows = options.onlyUnreleased
      ? (conn
          .prepare(
            `SELECT runtime_id, job_id, step_id, project_id, platform, session_name,
                    hardware, ownership, ownership_reason, status, created_at, updated_at
             FROM job_runtimes
             WHERE project_id = ? AND status IN ('running', 'stopping', 'release_pending')
             ORDER BY updated_at DESC, runtime_id ASC`,
          )
          .all(projectId) as unknown as JobRuntimeFallbackRow[])
      : (conn
          .prepare(
            `SELECT runtime_id, job_id, step_id, project_id, platform, session_name,
                    hardware, ownership, ownership_reason, status, created_at, updated_at
             FROM job_runtimes
             WHERE project_id = ?
             ORDER BY updated_at DESC, runtime_id ASC`,
          )
          .all(projectId) as unknown as JobRuntimeFallbackRow[]);

    for (const row of rtRows) {
      if (seenIds.has(row.runtime_id) || seenSessionRefs.has(row.session_name)) {
        continue;
      }
      const releaseState: RemoteResourceReleaseState =
        row.status === "release_pending"
          ? "release_pending"
          : row.status === "stopped"
            ? "released_verified"
            : "running";
      seenIds.add(row.runtime_id);
      seenSessionRefs.add(row.session_name);
      merged.push({
        resourceId: row.runtime_id,
        projectId: row.project_id,
        jobId: row.job_id,
        stepId: row.step_id,
        platform: row.platform,
        resourceType: "job_runtime",
        remoteRef: row.session_name,
        sessionName: row.session_name,
        hardware: row.hardware,
        ownership: row.ownership,
        releaseState,
        officialVerifyUrl:
          row.platform === "colab"
            ? "https://colab.research.google.com/"
            : row.platform === "flow"
              ? "https://labs.google/fx/tools/flow"
              : "https://aistudio.google.com/prompts/new_chat",
        note:
          releaseState === "release_pending"
            ? `任务关联运行实例 [${row.session_name}] 处于待释放核实状态，清理历史严禁删除。`
            : row.ownership_reason,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      });
    }
  }

  return merged;
}

export function countDiagnosticsProtectionRecords(
  conn: DatabaseSync,
  projectId: string,
): {
  preservedArtifactsCount: number;
  unreleasedResourceCount: number;
  idempotencyTombstoneCount: number;
} {
  const artRow = conn
    .prepare("SELECT COUNT(*) AS cnt FROM diagnostics_preserved_artifacts WHERE project_id = ?")
    .get(projectId) as { cnt: number };
  const unreleasedCount = listRemoteResourceOwnership(conn, projectId, {
    onlyUnreleased: true,
  }).length;
  const tombRow = conn
    .prepare("SELECT COUNT(*) AS cnt FROM diagnostics_request_key_tombstones WHERE project_id = ?")
    .get(projectId) as { cnt: number };

  return {
    preservedArtifactsCount: Number(artRow.cnt),
    unreleasedResourceCount: unreleasedCount,
    idempotencyTombstoneCount: Number(tombRow.cnt),
  };
}
