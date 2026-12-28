import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  FLOW_IMAGE_CHARGE_BASIS_LABELS,
  FLOW_IMAGE_ITEM_STATUS_LABELS,
  sanitizeDisplayText,
  type FlowImageChargeBasis,
  type FlowImageItemStatus,
  type FlowImageItemView,
  type HubErrorCode,
  type JobStepView,
} from "../../shared/index.js";
import type { HubDatabase } from "../../storage/index.js";
import { FLOW_OFFICIAL_URL } from "./constants.js";
import type { ExistingImageDigestRecord } from "./image-inspector.js";

interface StoredFlowImageItemRow {
  item_id: string;
  job_id: string;
  step_id: string;
  project_id: string;
  item_index: number;
  total_items: number;
  model_id: string;
  aspect_ratio: string;
  expected_width: number | null;
  expected_height: number | null;
  reference_image_labels_json: string;
  credit_pool: string | null;
  credit_cap_passed: number | null;
  quoted_credits: number | null;
  actual_credits: number | null;
  image_count_charged: number;
  charge_basis: FlowImageChargeBasis;
  charge_evidence: string;
  remote_id: string | null;
  remote_artifact_ref: string | null;
  relative_path: string | null;
  mime_type: string | null;
  size_bytes: number | null;
  sha256: string | null;
  width: number | null;
  height: number | null;
  decodable: number | null;
  dimensions_ok: number | null;
  digest_ok: number | null;
  duplicate_detected: number;
  duplicate_of_step_id: string | null;
  inspection_summary: string | null;
  status: FlowImageItemStatus;
  blocked_code: HubErrorCode | null;
  blocked_reason: string | null;
  redownload_count: number;
  resubmit_count: number;
  batch_rerun_blocked_count: number;
  created_at: string;
  updated_at: string;
}

export interface UpsertFlowImageItemInput {
  jobId: string;
  stepId: string;
  projectId: string;
  itemIndex: number;
  totalItems: number;
  modelId: string;
  aspectRatio: string;
  expectedWidth?: number | null;
  expectedHeight?: number | null;
  referenceImageLabels?: string[];
  creditPool?: string | null;
  creditCapPassed?: number | null;
  quotedCredits?: number | null;
  actualCredits?: number | null;
  imageCountCharged?: number;
  chargeBasis?: FlowImageChargeBasis;
  chargeEvidence?: string;
  remoteId?: string | null;
  remoteArtifactRef?: string | null;
  relativePath?: string | null;
  mimeType?: string | null;
  sizeBytes?: number | null;
  sha256?: string | null;
  width?: number | null;
  height?: number | null;
  decodable?: boolean | null;
  dimensionsOk?: boolean | null;
  digestOk?: boolean | null;
  duplicateDetected?: boolean;
  duplicateOfStepId?: string | null;
  inspectionSummary?: string | null;
  status: FlowImageItemStatus;
  blockedCode?: HubErrorCode | null;
  blockedReason?: string | null;
  incrementRedownloadCount?: boolean;
  incrementResubmitCount?: boolean;
  incrementBatchRerunBlocked?: boolean;
  nowIso?: string;
}

/**
 * Idempotent bootstrap of the T11 Flow per-image ledger table.
 * Deliberately lives outside `src/storage/migrations.ts` so parallel Wave 4 tickets
 * (#10 Colab, #12 Flow, #14 AI Studio) merge with zero SQLite migration version conflicts.
 */
export function ensureFlowImageLedgerSchema(db: HubDatabase): void {
  const conn = db.getConnection();
  conn.exec(`
    CREATE TABLE IF NOT EXISTS flow_image_items (
      item_id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL REFERENCES jobs(job_id) ON DELETE CASCADE,
      step_id TEXT NOT NULL,
      project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
      item_index INTEGER NOT NULL,
      total_items INTEGER NOT NULL,
      model_id TEXT NOT NULL,
      aspect_ratio TEXT NOT NULL,
      expected_width INTEGER NULL,
      expected_height INTEGER NULL,
      reference_image_labels_json TEXT NOT NULL DEFAULT '[]',
      credit_pool TEXT NULL,
      credit_cap_passed INTEGER NULL,
      quoted_credits INTEGER NULL,
      actual_credits INTEGER NULL,
      image_count_charged INTEGER NOT NULL DEFAULT 0,
      charge_basis TEXT NOT NULL DEFAULT 'not_charged',
      charge_evidence TEXT NOT NULL DEFAULT '尚未核价',
      remote_id TEXT NULL,
      remote_artifact_ref TEXT NULL,
      relative_path TEXT NULL,
      mime_type TEXT NULL,
      size_bytes INTEGER NULL,
      sha256 TEXT NULL,
      width INTEGER NULL,
      height INTEGER NULL,
      decodable INTEGER NULL,
      dimensions_ok INTEGER NULL,
      digest_ok INTEGER NULL,
      duplicate_detected INTEGER NOT NULL DEFAULT 0,
      duplicate_of_step_id TEXT NULL,
      inspection_summary TEXT NULL,
      status TEXT NOT NULL DEFAULT 'queued',
      blocked_code TEXT NULL,
      blocked_reason TEXT NULL,
      redownload_count INTEGER NOT NULL DEFAULT 0,
      resubmit_count INTEGER NOT NULL DEFAULT 0,
      batch_rerun_blocked_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (job_id, step_id)
    );

    CREATE INDEX IF NOT EXISTS idx_flow_image_items_job
      ON flow_image_items (job_id, item_index ASC);

    CREATE INDEX IF NOT EXISTS idx_flow_image_items_project
      ON flow_image_items (project_id, updated_at DESC, item_index ASC);

    CREATE INDEX IF NOT EXISTS idx_flow_image_items_job_sha256
      ON flow_image_items (job_id, sha256);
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

function mapRowToView(row: StoredFlowImageItemRow): FlowImageItemView {
  const width = row.width !== null ? Number(row.width) : null;
  const height = row.height !== null ? Number(row.height) : null;
  const sha256 = row.sha256 ?? null;
  const status = row.status;
  const chargeBasis = row.charge_basis;

  return {
    itemId: row.item_id,
    jobId: row.job_id,
    stepId: row.step_id,
    projectId: row.project_id,
    itemIndex: Number(row.item_index),
    totalItems: Number(row.total_items),
    modelId: row.model_id,
    aspectRatio: row.aspect_ratio,
    expectedWidth: row.expected_width !== null ? Number(row.expected_width) : null,
    expectedHeight: row.expected_height !== null ? Number(row.expected_height) : null,
    referenceImageLabels: safeParseStringArray(row.reference_image_labels_json),
    creditPool: row.credit_pool ?? null,
    creditCapPassed: row.credit_cap_passed !== null ? Number(row.credit_cap_passed) : null,
    quotedCredits: row.quoted_credits !== null ? Number(row.quoted_credits) : null,
    actualCredits: row.actual_credits !== null ? Number(row.actual_credits) : null,
    imageCountCharged: Number(row.image_count_charged),
    chargeBasis,
    chargeBasisLabel: FLOW_IMAGE_CHARGE_BASIS_LABELS[chargeBasis] ?? chargeBasis,
    chargeEvidence: row.charge_evidence,
    remoteId: row.remote_id ?? null,
    remoteArtifactRef: row.remote_artifact_ref ?? null,
    relativePath: row.relative_path ?? null,
    mimeType: row.mime_type ?? null,
    sizeBytes: row.size_bytes !== null ? Number(row.size_bytes) : null,
    sha256,
    shortSha256: sha256 ? sha256.slice(0, 12) : null,
    width,
    height,
    dimensionsDisplay:
      width !== null && height !== null ? `${width}×${height}` : "未核验",
    decodable: row.decodable === null ? null : Boolean(row.decodable),
    dimensionsOk: row.dimensions_ok === null ? null : Boolean(row.dimensions_ok),
    digestOk: row.digest_ok === null ? null : Boolean(row.digest_ok),
    duplicateDetected: Boolean(row.duplicate_detected),
    duplicateOfStepId: row.duplicate_of_step_id ?? null,
    inspectionSummary: row.inspection_summary ?? null,
    status,
    statusLabel: FLOW_IMAGE_ITEM_STATUS_LABELS[status] ?? status,
    blockedCode: row.blocked_code ?? null,
    blockedReason: row.blocked_reason ?? null,
    redownloadCount: Number(row.redownload_count),
    resubmitCount: Number(row.resubmit_count),
    batchRerunBlockedCount: Number(row.batch_rerun_blocked_count),
    officialVerifyUrl: FLOW_OFFICIAL_URL,
    updatedAt: row.updated_at,
  };
}

function toNullableFlag(value: boolean | null | undefined): number | null {
  if (value === undefined || value === null) {
    return null;
  }
  return value ? 1 : 0;
}

export class FlowImageLedger {
  private readonly db: HubDatabase;

  constructor(db: HubDatabase) {
    this.db = db;
    ensureFlowImageLedgerSchema(db);
  }

  upsertItem(input: UpsertFlowImageItemInput): FlowImageItemView {
    return this.db.runInTransaction((tx) => this.upsertItemInTx(tx, input));
  }

  upsertItemInTx(tx: DatabaseSync, input: UpsertFlowImageItemInput): FlowImageItemView {
    const nowIso = input.nowIso ?? new Date().toISOString();

    const existing = tx
      .prepare("SELECT * FROM flow_image_items WHERE job_id = ? AND step_id = ?")
      .get(input.jobId, input.stepId) as StoredFlowImageItemRow | undefined;

    const itemId = existing?.item_id ?? `fimg_${crypto.randomBytes(6).toString("hex")}`;
    const refLabels =
      input.referenceImageLabels !== undefined
        ? input.referenceImageLabels.map((s) => sanitizeDisplayText(s, 100))
        : existing
          ? safeParseStringArray(existing.reference_image_labels_json)
          : [];

    const nextRedownload =
      (existing ? Number(existing.redownload_count) : 0) +
      (input.incrementRedownloadCount ? 1 : 0);
    const nextResubmit =
      (existing ? Number(existing.resubmit_count) : 0) +
      (input.incrementResubmitCount ? 1 : 0);
    const nextBatchBlocked =
      (existing ? Number(existing.batch_rerun_blocked_count) : 0) +
      (input.incrementBatchRerunBlocked ? 1 : 0);

    const expectedWidth =
      input.expectedWidth !== undefined
        ? input.expectedWidth
        : (existing?.expected_width ?? null);
    const expectedHeight =
      input.expectedHeight !== undefined
        ? input.expectedHeight
        : (existing?.expected_height ?? null);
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
    const imageCountCharged =
      input.imageCountCharged !== undefined
        ? input.imageCountCharged
        : (existing ? Number(existing.image_count_charged) : 0);
    const chargeBasis: FlowImageChargeBasis =
      input.chargeBasis ?? existing?.charge_basis ?? "not_charged";
    const chargeEvidence = sanitizeDisplayText(
      input.chargeEvidence ?? existing?.charge_evidence ?? "尚未核价",
      240,
    );
    const remoteId =
      input.remoteId !== undefined ? input.remoteId : (existing?.remote_id ?? null);
    const remoteArtifactRef =
      input.remoteArtifactRef !== undefined
        ? input.remoteArtifactRef
        : (existing?.remote_artifact_ref ?? null);
    const relativePath =
      input.relativePath !== undefined
        ? input.relativePath
          ? sanitizeDisplayText(input.relativePath, 240)
          : null
        : (existing?.relative_path ?? null);
    const mimeType =
      input.mimeType !== undefined ? input.mimeType : (existing?.mime_type ?? null);
    const sizeBytes =
      input.sizeBytes !== undefined ? input.sizeBytes : (existing?.size_bytes ?? null);
    const sha256 = input.sha256 !== undefined ? input.sha256 : (existing?.sha256 ?? null);
    const width = input.width !== undefined ? input.width : (existing?.width ?? null);
    const height = input.height !== undefined ? input.height : (existing?.height ?? null);
    const decodable =
      input.decodable !== undefined
        ? toNullableFlag(input.decodable)
        : (existing?.decodable ?? null);
    const dimensionsOk =
      input.dimensionsOk !== undefined
        ? toNullableFlag(input.dimensionsOk)
        : (existing?.dimensions_ok ?? null);
    const digestOk =
      input.digestOk !== undefined
        ? toNullableFlag(input.digestOk)
        : (existing?.digest_ok ?? null);
    const duplicateDetected =
      input.duplicateDetected !== undefined
        ? input.duplicateDetected
          ? 1
          : 0
        : (existing ? Number(existing.duplicate_detected) : 0);
    const duplicateOfStepId =
      input.duplicateOfStepId !== undefined
        ? input.duplicateOfStepId
        : (existing?.duplicate_of_step_id ?? null);
    const inspectionSummary =
      input.inspectionSummary !== undefined
        ? input.inspectionSummary
          ? sanitizeDisplayText(input.inspectionSummary, 280)
          : null
        : (existing?.inspection_summary ?? null);
    const blockedCode =
      input.blockedCode !== undefined ? input.blockedCode : (existing?.blocked_code ?? null);
    const blockedReason =
      input.blockedReason !== undefined
        ? input.blockedReason
          ? sanitizeDisplayText(input.blockedReason, 260)
          : null
        : (existing?.blocked_reason ?? null);

    tx.prepare(
      `INSERT INTO flow_image_items (
        item_id, job_id, step_id, project_id, item_index, total_items,
        model_id, aspect_ratio, expected_width, expected_height, reference_image_labels_json,
        credit_pool, credit_cap_passed, quoted_credits, actual_credits,
        image_count_charged, charge_basis, charge_evidence,
        remote_id, remote_artifact_ref, relative_path, mime_type, size_bytes, sha256,
        width, height, decodable, dimensions_ok, digest_ok,
        duplicate_detected, duplicate_of_step_id, inspection_summary,
        status, blocked_code, blocked_reason,
        redownload_count, resubmit_count, batch_rerun_blocked_count,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(job_id, step_id) DO UPDATE SET
        item_index = excluded.item_index,
        total_items = excluded.total_items,
        model_id = excluded.model_id,
        aspect_ratio = excluded.aspect_ratio,
        expected_width = excluded.expected_width,
        expected_height = excluded.expected_height,
        reference_image_labels_json = excluded.reference_image_labels_json,
        credit_pool = excluded.credit_pool,
        credit_cap_passed = excluded.credit_cap_passed,
        quoted_credits = excluded.quoted_credits,
        actual_credits = excluded.actual_credits,
        image_count_charged = excluded.image_count_charged,
        charge_basis = excluded.charge_basis,
        charge_evidence = excluded.charge_evidence,
        remote_id = excluded.remote_id,
        remote_artifact_ref = excluded.remote_artifact_ref,
        relative_path = excluded.relative_path,
        mime_type = excluded.mime_type,
        size_bytes = excluded.size_bytes,
        sha256 = excluded.sha256,
        width = excluded.width,
        height = excluded.height,
        decodable = excluded.decodable,
        dimensions_ok = excluded.dimensions_ok,
        digest_ok = excluded.digest_ok,
        duplicate_detected = excluded.duplicate_detected,
        duplicate_of_step_id = excluded.duplicate_of_step_id,
        inspection_summary = excluded.inspection_summary,
        status = excluded.status,
        blocked_code = excluded.blocked_code,
        blocked_reason = excluded.blocked_reason,
        redownload_count = excluded.redownload_count,
        resubmit_count = excluded.resubmit_count,
        batch_rerun_blocked_count = excluded.batch_rerun_blocked_count,
        updated_at = excluded.updated_at`,
    ).run(
      itemId,
      input.jobId,
      input.stepId,
      input.projectId,
      Math.max(1, Math.floor(input.itemIndex)),
      Math.max(1, Math.floor(input.totalItems)),
      sanitizeDisplayText(input.modelId, 64),
      sanitizeDisplayText(input.aspectRatio, 16),
      expectedWidth,
      expectedHeight,
      JSON.stringify(refLabels),
      creditPool,
      creditCapPassed,
      quotedCredits,
      actualCredits,
      Math.max(0, Math.floor(imageCountCharged)),
      chargeBasis,
      chargeEvidence,
      remoteId,
      remoteArtifactRef,
      relativePath,
      mimeType,
      sizeBytes,
      sha256,
      width,
      height,
      decodable,
      dimensionsOk,
      digestOk,
      duplicateDetected,
      duplicateOfStepId,
      inspectionSummary,
      input.status,
      blockedCode,
      blockedReason,
      nextRedownload,
      nextResubmit,
      nextBatchBlocked,
      existing?.created_at ?? nowIso,
      nowIso,
    );

    const saved = tx
      .prepare("SELECT * FROM flow_image_items WHERE job_id = ? AND step_id = ?")
      .get(input.jobId, input.stepId) as unknown as StoredFlowImageItemRow;
    return mapRowToView(saved);
  }

  getItem(jobId: string, stepId: string): FlowImageItemView | null {
    const row = this.db
      .getConnection()
      .prepare("SELECT * FROM flow_image_items WHERE job_id = ? AND step_id = ?")
      .get(jobId, stepId) as StoredFlowImageItemRow | undefined;
    return row ? mapRowToView(row) : null;
  }

  /**
   * Returns a map of already-verified SHA-256 digests within the same job (excluding `excludeStepId`)
   * for exact duplicate detection across per-image outputs.
   */
  getArchivedHashesInJob(
    jobId: string,
    excludeStepId: string,
  ): Map<string, ExistingImageDigestRecord> {
    const rows = this.db
      .getConnection()
      .prepare(
        `SELECT step_id, item_index, sha256, relative_path
         FROM flow_image_items
         WHERE job_id = ?
           AND step_id != ?
           AND status = 'completed'
           AND sha256 IS NOT NULL
           AND duplicate_detected = 0`,
      )
      .all(jobId, excludeStepId) as Array<{
      step_id: string;
      item_index: number;
      sha256: string;
      relative_path: string | null;
    }>;

    const map = new Map<string, ExistingImageDigestRecord>();
    for (const r of rows) {
      map.set(r.sha256, {
        stepId: r.step_id,
        itemIndex: Number(r.item_index),
        relativePath: r.relative_path,
      });
    }
    return map;
  }

  listByJob(jobId: string, stepsForSync?: readonly JobStepView[]): FlowImageItemView[] {
    const rows = this.db
      .getConnection()
      .prepare(
        `SELECT * FROM flow_image_items
         WHERE job_id = ?
         ORDER BY item_index ASC, step_id ASC`,
      )
      .all(jobId) as unknown as StoredFlowImageItemRow[];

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

      let syncedStatus: FlowImageItemStatus = item.status;
      if (step.status === "completed") {
        syncedStatus = "completed";
      } else if (step.status === "reconciling") {
        if (item.duplicateDetected) {
          syncedStatus = "duplicate_alert";
        } else if (step.needsArtifactRedownload || item.status === "redownload_needed") {
          syncedStatus = "redownload_needed";
        } else {
          syncedStatus = "reconciling";
        }
      } else if (step.status === "running" || step.status === "submitting") {
        syncedStatus = "generating";
      } else if (step.status === "blocked") {
        syncedStatus = "blocked";
      } else if (step.status === "failed") {
        syncedStatus = "failed";
      } else if (step.status === "queued" || step.status === "skipped_upstream" || step.status === "paused") {
        syncedStatus =
          hasEarlierReconciling || step.dependsOn.length > 0 ? "waiting_upstream" : "queued";
      }

      return {
        ...item,
        status: syncedStatus,
        statusLabel: FLOW_IMAGE_ITEM_STATUS_LABELS[syncedStatus] ?? syncedStatus,
        blockedCode: step.blockedCode ?? item.blockedCode,
        blockedReason: step.blockedReason ?? item.blockedReason,
        remoteId: item.remoteId ?? step.remoteRef ?? null,
      };
    });
  }

  listRecentByProject(projectId: string, limit = 8): FlowImageItemView[] {
    const safeLimit = Math.max(1, Math.min(32, Math.floor(limit)));
    // Fetch items from the most recent Flow image job(s) in this project in logical order
    const rows = this.db
      .getConnection()
      .prepare(
        `SELECT f.*
         FROM flow_image_items f
         JOIN jobs j ON j.job_id = f.job_id
         WHERE f.project_id = ?
         ORDER BY j.created_at DESC, f.item_index ASC
         LIMIT ?`,
      )
      .all(projectId, safeLimit) as unknown as StoredFlowImageItemRow[];

    return rows.map(mapRowToView);
  }
}
