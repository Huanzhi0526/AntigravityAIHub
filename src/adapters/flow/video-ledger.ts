import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  FLOW_VIDEO_CHARGE_BASIS_LABELS,
  FLOW_VIDEO_ITEM_STATUS_LABELS,
  FLOW_VIDEO_REMOTE_STAGE_LABELS,
  sanitizeDisplayText,
  type FlowVideoChargeBasis,
  type FlowVideoItemStatus,
  type FlowVideoItemView,
  type FlowVideoRemoteStage,
  type HubErrorCode,
  type JobStepView,
} from "../../shared/index.js";
import type { HubDatabase } from "../../storage/index.js";
import {
  DEFAULT_FLOW_VIDEO_INPUT_MODE,
  FLOW_OFFICIAL_URL,
  FLOW_VIDEO_IN_FLIGHT_RISK_NOTICE,
  FLOW_VIDEO_INPUT_MODE_LABELS,
  FLOW_VIDEO_INPUT_MODES,
  type FlowVideoInputMode,
} from "./constants.js";

interface StoredFlowVideoItemRow {
  item_id: string;
  job_id: string;
  step_id: string;
  project_id: string;
  item_index: number;
  total_items: number;
  model_id: string;
  duration_seconds: number;
  resolution: string;
  aspect_ratio: string;
  reference_image_labels_json: string;
  quote_signature: string;
  credit_pool: string | null;
  credit_cap_passed: number | null;
  quoted_credits: number | null;
  actual_credits: number | null;
  video_count_charged: number;
  charge_basis: FlowVideoChargeBasis;
  charge_evidence: string;
  remote_id: string | null;
  remote_artifact_ref: string | null;
  remote_stage: FlowVideoRemoteStage;
  remote_progress_percent: number | null;
  in_flight_risk_note: string;
  poll_count: number;
  relative_path: string | null;
  container_format: "mp4" | "webm" | "unknown" | null;
  mime_type: string | null;
  size_bytes: number | null;
  sha256: string | null;
  openable: number | null;
  length_ok: number | null;
  digest_ok: number | null;
  container_summary: string | null;
  status: FlowVideoItemStatus;
  blocked_code: HubErrorCode | null;
  blocked_reason: string | null;
  redownload_count: number;
  reconcile_count: number;
  created_at: string;
  updated_at: string;
}

export interface UpsertFlowVideoItemInput {
  jobId: string;
  stepId: string;
  projectId: string;
  itemIndex: number;
  totalItems: number;
  modelId: string;
  durationSeconds: number;
  resolution: string;
  aspectRatio: string;
  referenceImageLabels?: string[];
  quoteSignature?: string;
  creditPool?: string | null;
  creditCapPassed?: number | null;
  quotedCredits?: number | null;
  actualCredits?: number | null;
  videoCountCharged?: number;
  chargeBasis?: FlowVideoChargeBasis;
  chargeEvidence?: string;
  remoteId?: string | null;
  remoteArtifactRef?: string | null;
  remoteStage?: FlowVideoRemoteStage;
  remoteProgressPercent?: number | null;
  inFlightRiskNote?: string;
  incrementPollCount?: boolean;
  relativePath?: string | null;
  containerFormat?: "mp4" | "webm" | "unknown" | null;
  mimeType?: string | null;
  sizeBytes?: number | null;
  sha256?: string | null;
  openable?: boolean | null;
  lengthOk?: boolean | null;
  digestOk?: boolean | null;
  containerSummary?: string | null;
  status: FlowVideoItemStatus;
  blockedCode?: HubErrorCode | null;
  blockedReason?: string | null;
  incrementRedownloadCount?: boolean;
  incrementReconcileCount?: boolean;
  nowIso?: string;
}

/**
 * Idempotent bootstrap of the T12 Flow video ledger table.
 * Deliberately lives outside `src/storage/migrations.ts` (keeping `schemaVersion === 4`)
 * so parallel Wave 5A tickets (#11 Colab long tasks, #13 Flow video, #15 cross-platform)
 * merge with zero SQLite migration version conflicts.
 */
export function ensureFlowVideoLedgerSchema(db: HubDatabase): void {
  const conn = db.getConnection();
  conn.exec(`
    CREATE TABLE IF NOT EXISTS flow_video_items (
      item_id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL REFERENCES jobs(job_id) ON DELETE CASCADE,
      step_id TEXT NOT NULL,
      project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
      item_index INTEGER NOT NULL,
      total_items INTEGER NOT NULL,
      model_id TEXT NOT NULL,
      duration_seconds INTEGER NOT NULL,
      resolution TEXT NOT NULL,
      aspect_ratio TEXT NOT NULL,
      reference_image_labels_json TEXT NOT NULL DEFAULT '[]',
      quote_signature TEXT NOT NULL DEFAULT '',
      credit_pool TEXT NULL,
      credit_cap_passed INTEGER NULL,
      quoted_credits INTEGER NULL,
      actual_credits INTEGER NULL,
      video_count_charged INTEGER NOT NULL DEFAULT 0,
      charge_basis TEXT NOT NULL DEFAULT 'not_charged',
      charge_evidence TEXT NOT NULL DEFAULT '尚未针对视频参数独立核价',
      remote_id TEXT NULL,
      remote_artifact_ref TEXT NULL,
      remote_stage TEXT NOT NULL DEFAULT 'not_submitted',
      remote_progress_percent INTEGER NULL,
      in_flight_risk_note TEXT NOT NULL DEFAULT '',
      poll_count INTEGER NOT NULL DEFAULT 0,
      relative_path TEXT NULL,
      container_format TEXT NULL,
      mime_type TEXT NULL,
      size_bytes INTEGER NULL,
      sha256 TEXT NULL,
      openable INTEGER NULL,
      length_ok INTEGER NULL,
      digest_ok INTEGER NULL,
      container_summary TEXT NULL,
      status TEXT NOT NULL DEFAULT 'queued',
      blocked_code TEXT NULL,
      blocked_reason TEXT NULL,
      redownload_count INTEGER NOT NULL DEFAULT 0,
      reconcile_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (job_id, step_id)
    );

    CREATE INDEX IF NOT EXISTS idx_flow_video_items_job
      ON flow_video_items (job_id, item_index ASC);

    CREATE INDEX IF NOT EXISTS idx_flow_video_items_project
      ON flow_video_items (project_id, updated_at DESC, item_index ASC);
  `);
}

function safeParseStringArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((x): x is string => typeof x === "string")
      : [];
  } catch {
    return [];
  }
}

function toNullableFlag(value: boolean | null | undefined): number | null {
  if (value === undefined || value === null) {
    return null;
  }
  return value ? 1 : 0;
}

function parseVideoInputModeFromSignature(sig: string): FlowVideoInputMode {
  if (!sig) return DEFAULT_FLOW_VIDEO_INPUT_MODE;
  const parts = sig.split("|");
  const last = parts[parts.length - 1]?.trim();
  if (last && (FLOW_VIDEO_INPUT_MODES as readonly string[]).includes(last)) {
    return last as FlowVideoInputMode;
  }
  return DEFAULT_FLOW_VIDEO_INPUT_MODE;
}

function mapRowToView(row: StoredFlowVideoItemRow): FlowVideoItemView {
  const sha256 = row.sha256 ?? null;
  const status = row.status;
  const chargeBasis = row.charge_basis;
  const remoteStage = row.remote_stage;
  // V15 (#35): expose spec-bound input mode & preserved remote ref metadata
  const videoInputMode = parseVideoInputModeFromSignature(row.quote_signature);
  const remoteId = row.remote_id ?? null;
  const remoteRefPreserved =
    Boolean(remoteId) &&
    (status === "reconciling" ||
      status === "redownload_needed" ||
      status === "failed" ||
      status === "cancelled_unverified" ||
      status === "remote_queued" ||
      status === "rendering");

  return {
    itemId: row.item_id,
    jobId: row.job_id,
    stepId: row.step_id,
    projectId: row.project_id,
    itemIndex: Number(row.item_index),
    totalItems: Number(row.total_items),
    modelId: row.model_id,
    durationSeconds: Number(row.duration_seconds),
    resolution: row.resolution,
    aspectRatio: row.aspect_ratio,
    referenceImageLabels: safeParseStringArray(row.reference_image_labels_json),
    quoteSignature: row.quote_signature,
    creditPool: row.credit_pool ?? null,
    creditCapPassed: row.credit_cap_passed !== null ? Number(row.credit_cap_passed) : null,
    quotedCredits: row.quoted_credits !== null ? Number(row.quoted_credits) : null,
    actualCredits: row.actual_credits !== null ? Number(row.actual_credits) : null,
    videoCountCharged: Number(row.video_count_charged),
    chargeBasis,
    chargeBasisLabel: FLOW_VIDEO_CHARGE_BASIS_LABELS[chargeBasis] ?? chargeBasis,
    chargeEvidence: row.charge_evidence,
    remoteId: row.remote_id ?? null,
    remoteArtifactRef: row.remote_artifact_ref ?? null,
    remoteStage,
    remoteStageLabel: FLOW_VIDEO_REMOTE_STAGE_LABELS[remoteStage] ?? remoteStage,
    remoteProgressPercent:
      row.remote_progress_percent !== null ? Number(row.remote_progress_percent) : null,
    inFlightRiskNote: row.in_flight_risk_note || FLOW_VIDEO_IN_FLIGHT_RISK_NOTICE,
    pollCount: Number(row.poll_count),
    relativePath: row.relative_path ?? null,
    containerFormat: row.container_format ?? null,
    mimeType: row.mime_type ?? null,
    sizeBytes: row.size_bytes !== null ? Number(row.size_bytes) : null,
    sha256,
    shortSha256: sha256 ? sha256.slice(0, 12) : null,
    openable: row.openable === null ? null : Boolean(row.openable),
    lengthOk: row.length_ok === null ? null : Boolean(row.length_ok),
    digestOk: row.digest_ok === null ? null : Boolean(row.digest_ok),
    containerSummary: row.container_summary ?? null,
    status,
    statusLabel: FLOW_VIDEO_ITEM_STATUS_LABELS[status] ?? status,
    blockedCode: row.blocked_code ?? null,
    blockedReason: row.blocked_reason ?? null,
    redownloadCount: Number(row.redownload_count),
    reconcileCount: Number(row.reconcile_count),
    officialVerifyUrl: FLOW_OFFICIAL_URL,
    updatedAt: row.updated_at,
    // V15 (#35)
    videoInputMode,
    videoInputModeLabel: FLOW_VIDEO_INPUT_MODE_LABELS[videoInputMode] ?? videoInputMode,
    specKey: row.quote_signature,
    remoteRefPreserved,
  };
}

export class FlowVideoLedger {
  private readonly db: HubDatabase;

  constructor(db: HubDatabase) {
    this.db = db;
    ensureFlowVideoLedgerSchema(db);
  }

  upsertItem(input: UpsertFlowVideoItemInput): FlowVideoItemView {
    return this.db.runInTransaction((tx) => this.upsertItemInTx(tx, input));
  }

  upsertItemInTx(tx: DatabaseSync, input: UpsertFlowVideoItemInput): FlowVideoItemView {
    const nowIso = input.nowIso ?? new Date().toISOString();

    const existing = tx
      .prepare("SELECT * FROM flow_video_items WHERE job_id = ? AND step_id = ?")
      .get(input.jobId, input.stepId) as StoredFlowVideoItemRow | undefined;

    const itemId = existing?.item_id ?? `fvid_${crypto.randomBytes(6).toString("hex")}`;
    const refLabels =
      input.referenceImageLabels !== undefined
        ? input.referenceImageLabels.map((s) => sanitizeDisplayText(s, 100))
        : existing
          ? safeParseStringArray(existing.reference_image_labels_json)
          : [];

    const quoteSignature =
      input.quoteSignature ??
      existing?.quote_signature ??
      `${input.modelId}|${input.durationSeconds}s|${input.resolution}|${input.aspectRatio}|x1`;

    const nextPollCount =
      (existing ? Number(existing.poll_count) : 0) + (input.incrementPollCount ? 1 : 0);
    const nextRedownload =
      (existing ? Number(existing.redownload_count) : 0) +
      (input.incrementRedownloadCount ? 1 : 0);
    const nextReconcile =
      (existing ? Number(existing.reconcile_count) : 0) +
      (input.incrementReconcileCount ? 1 : 0);

    const creditPool =
      input.creditPool !== undefined ? input.creditPool : (existing?.credit_pool ?? null);
    const creditCapPassed =
      input.creditCapPassed !== undefined
        ? input.creditCapPassed
        : (existing?.credit_cap_passed ?? null);
    const quotedCredits =
      input.quotedCredits !== undefined
        ? input.quotedCredits
        : (existing?.quoted_credits ?? null);
    const actualCredits =
      input.actualCredits !== undefined
        ? input.actualCredits
        : (existing?.actual_credits ?? null);
    const videoCountCharged =
      input.videoCountCharged !== undefined
        ? input.videoCountCharged
        : (existing ? Number(existing.video_count_charged) : 0);
    const chargeBasis: FlowVideoChargeBasis =
      input.chargeBasis ?? existing?.charge_basis ?? "not_charged";
    const chargeEvidence = sanitizeDisplayText(
      input.chargeEvidence ?? existing?.charge_evidence ?? "尚未针对视频参数独立核价",
      260,
    );
    const remoteId =
      input.remoteId !== undefined ? input.remoteId : (existing?.remote_id ?? null);
    const remoteArtifactRef =
      input.remoteArtifactRef !== undefined
        ? input.remoteArtifactRef
        : (existing?.remote_artifact_ref ?? null);
    const remoteStage: FlowVideoRemoteStage =
      input.remoteStage ?? existing?.remote_stage ?? "not_submitted";
    const remoteProgressPercent =
      input.remoteProgressPercent !== undefined
        ? input.remoteProgressPercent
        : (existing?.remote_progress_percent ?? null);
    const inFlightRiskNote = sanitizeDisplayText(
      input.inFlightRiskNote ??
        existing?.in_flight_risk_note ??
        FLOW_VIDEO_IN_FLIGHT_RISK_NOTICE,
      260,
    );
    const relativePath =
      input.relativePath !== undefined
        ? input.relativePath
          ? sanitizeDisplayText(input.relativePath, 240)
          : null
        : (existing?.relative_path ?? null);
    const containerFormat =
      input.containerFormat !== undefined
        ? input.containerFormat
        : (existing?.container_format ?? null);
    const mimeType =
      input.mimeType !== undefined ? input.mimeType : (existing?.mime_type ?? null);
    const sizeBytes =
      input.sizeBytes !== undefined ? input.sizeBytes : (existing?.size_bytes ?? null);
    const sha256 = input.sha256 !== undefined ? input.sha256 : (existing?.sha256 ?? null);
    const openable =
      input.openable !== undefined
        ? toNullableFlag(input.openable)
        : (existing?.openable ?? null);
    const lengthOk =
      input.lengthOk !== undefined
        ? toNullableFlag(input.lengthOk)
        : (existing?.length_ok ?? null);
    const digestOk =
      input.digestOk !== undefined
        ? toNullableFlag(input.digestOk)
        : (existing?.digest_ok ?? null);
    const containerSummary =
      input.containerSummary !== undefined
        ? input.containerSummary
          ? sanitizeDisplayText(input.containerSummary, 280)
          : null
        : (existing?.container_summary ?? null);
    const blockedCode =
      input.blockedCode !== undefined ? input.blockedCode : (existing?.blocked_code ?? null);
    const blockedReason =
      input.blockedReason !== undefined
        ? input.blockedReason
          ? sanitizeDisplayText(input.blockedReason, 260)
          : null
        : (existing?.blocked_reason ?? null);

    tx.prepare(
      `INSERT INTO flow_video_items (
        item_id, job_id, step_id, project_id, item_index, total_items,
        model_id, duration_seconds, resolution, aspect_ratio, reference_image_labels_json,
        quote_signature, credit_pool, credit_cap_passed, quoted_credits, actual_credits,
        video_count_charged, charge_basis, charge_evidence,
        remote_id, remote_artifact_ref, remote_stage, remote_progress_percent,
        in_flight_risk_note, poll_count,
        relative_path, container_format, mime_type, size_bytes, sha256,
        openable, length_ok, digest_ok, container_summary,
        status, blocked_code, blocked_reason,
        redownload_count, reconcile_count,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(job_id, step_id) DO UPDATE SET
        item_index = excluded.item_index,
        total_items = excluded.total_items,
        model_id = excluded.model_id,
        duration_seconds = excluded.duration_seconds,
        resolution = excluded.resolution,
        aspect_ratio = excluded.aspect_ratio,
        reference_image_labels_json = excluded.reference_image_labels_json,
        quote_signature = excluded.quote_signature,
        credit_pool = excluded.credit_pool,
        credit_cap_passed = excluded.credit_cap_passed,
        quoted_credits = excluded.quoted_credits,
        actual_credits = excluded.actual_credits,
        video_count_charged = excluded.video_count_charged,
        charge_basis = excluded.charge_basis,
        charge_evidence = excluded.charge_evidence,
        remote_id = excluded.remote_id,
        remote_artifact_ref = excluded.remote_artifact_ref,
        remote_stage = excluded.remote_stage,
        remote_progress_percent = excluded.remote_progress_percent,
        in_flight_risk_note = excluded.in_flight_risk_note,
        poll_count = excluded.poll_count,
        relative_path = excluded.relative_path,
        container_format = excluded.container_format,
        mime_type = excluded.mime_type,
        size_bytes = excluded.size_bytes,
        sha256 = excluded.sha256,
        openable = excluded.openable,
        length_ok = excluded.length_ok,
        digest_ok = excluded.digest_ok,
        container_summary = excluded.container_summary,
        status = excluded.status,
        blocked_code = excluded.blocked_code,
        blocked_reason = excluded.blocked_reason,
        redownload_count = excluded.redownload_count,
        reconcile_count = excluded.reconcile_count,
        updated_at = excluded.updated_at`,
    ).run(
      itemId,
      input.jobId,
      input.stepId,
      input.projectId,
      Math.max(1, Math.floor(input.itemIndex)),
      Math.max(1, Math.floor(input.totalItems)),
      sanitizeDisplayText(input.modelId, 64),
      Math.max(1, Math.floor(input.durationSeconds)),
      sanitizeDisplayText(input.resolution, 16),
      sanitizeDisplayText(input.aspectRatio, 16),
      JSON.stringify(refLabels),
      sanitizeDisplayText(quoteSignature, 128),
      creditPool,
      creditCapPassed,
      quotedCredits,
      actualCredits,
      Math.max(0, Math.floor(videoCountCharged)),
      chargeBasis,
      chargeEvidence,
      remoteId,
      remoteArtifactRef,
      remoteStage,
      remoteProgressPercent,
      inFlightRiskNote,
      nextPollCount,
      relativePath,
      containerFormat,
      mimeType,
      sizeBytes,
      sha256,
      openable,
      lengthOk,
      digestOk,
      containerSummary,
      input.status,
      blockedCode,
      blockedReason,
      nextRedownload,
      nextReconcile,
      existing?.created_at ?? nowIso,
      nowIso,
    );

    const saved = tx
      .prepare("SELECT * FROM flow_video_items WHERE job_id = ? AND step_id = ?")
      .get(input.jobId, input.stepId) as unknown as StoredFlowVideoItemRow;
    return mapRowToView(saved);
  }

  getItem(jobId: string, stepId: string): FlowVideoItemView | null {
    const row = this.db
      .getConnection()
      .prepare("SELECT * FROM flow_video_items WHERE job_id = ? AND step_id = ?")
      .get(jobId, stepId) as StoredFlowVideoItemRow | undefined;
    return row ? mapRowToView(row) : null;
  }

  listByJob(jobId: string, stepsForSync?: readonly JobStepView[]): FlowVideoItemView[] {
    const rows = this.db
      .getConnection()
      .prepare(
        `SELECT * FROM flow_video_items
         WHERE job_id = ?
         ORDER BY item_index ASC, step_id ASC`,
      )
      .all(jobId) as unknown as StoredFlowVideoItemRow[];

    const items = rows.map(mapRowToView);
    if (!stepsForSync || stepsForSync.length === 0) {
      return items;
    }

    const stepMap = new Map(stepsForSync.map((s) => [s.stepId, s]));
    const hasEarlierReconciling = stepsForSync.some(
      (s) => s.platform === "flow" && s.status === "reconciling",
    );

    return items.map((item) => {
      const step = stepMap.get(item.stepId);
      if (!step) {
        return item;
      }

      let syncedStatus: FlowVideoItemStatus = item.status;
      if (step.status === "completed") {
        syncedStatus = "completed";
      } else if (step.status === "reconciling") {
        if (step.needsArtifactRedownload || item.status === "redownload_needed") {
          syncedStatus = "redownload_needed";
        } else {
          syncedStatus = "reconciling";
        }
      } else if (step.status === "running" || step.status === "submitting") {
        syncedStatus =
          item.remoteStage === "rendering" || item.remoteStage === "generating"
            ? "rendering"
            : "remote_queued";
      } else if (step.status === "blocked") {
        syncedStatus = "blocked";
      } else if (step.status === "failed") {
        syncedStatus = "failed";
      } else if (step.status === "cancelled") {
        syncedStatus =
          item.status === "cancelled_not_charged"
            ? "cancelled_not_charged"
            : "cancelled_unverified";
      } else if (
        step.status === "queued" ||
        step.status === "skipped_upstream" ||
        step.status === "paused"
      ) {
        syncedStatus =
          hasEarlierReconciling || step.dependsOn.length > 0 ? "waiting_upstream" : "queued";
      }

      return {
        ...item,
        status: syncedStatus,
        statusLabel: FLOW_VIDEO_ITEM_STATUS_LABELS[syncedStatus] ?? syncedStatus,
        blockedCode: step.blockedCode ?? item.blockedCode,
        blockedReason: step.blockedReason ?? item.blockedReason,
        remoteId: item.remoteId ?? step.remoteRef ?? null,
      };
    });
  }

  listRecentByProject(projectId: string, limit = 8): FlowVideoItemView[] {
    const safeLimit = Math.max(1, Math.min(32, Math.floor(limit)));
    const rows = this.db
      .getConnection()
      .prepare(
        `SELECT f.*
         FROM flow_video_items f
         JOIN jobs j ON j.job_id = f.job_id
         WHERE f.project_id = ?
         ORDER BY j.created_at DESC, f.item_index ASC
         LIMIT ?`,
      )
      .all(projectId, safeLimit) as unknown as StoredFlowVideoItemRow[];

    return rows.map(mapRowToView);
  }
}
