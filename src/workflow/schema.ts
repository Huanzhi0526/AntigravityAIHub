import type { DatabaseSync } from "node:sqlite";
import type {
  WorkflowDeliveryManifest,
  WorkflowIntegrationLevel,
  WorkflowTrialConclusionStatus,
} from "../shared/index.js";
import type { HubDatabase } from "../storage/index.js";

export interface StoredWorkflowStageContextRow {
  job_id: string;
  project_id: string;
  is_three_platform: number;
  integration_level: WorkflowIntegrationLevel;
  required_reference_images: number;
  analysis_source_step_id: string | null;
  analysis_artifact_relative_path: string | null;
  analysis_summary_json: string | null;
  flow_injected_prompts_json: string | null;
  verified_unique_images: number;
  duplicate_detected: number;
  colab_gate_passed: number;
  colab_gate_reason: string;
  dataset_manifest_relative_path: string | null;
  created_at: string;
  updated_at: string;
}

export interface StoredWorkflowDeliveryRow {
  job_id: string;
  project_id: string;
  integration_level: WorkflowIntegrationLevel;
  trial_conclusion_status: WorkflowTrialConclusionStatus;
  manifest_relative_path: string;
  manifest_sha256: string;
  manifest_json: string;
  created_at: string;
  updated_at: string;
}

/**
 * Idempotently bootstraps T15 workflow persistence tables WITHOUT touching `src/storage/migrations.ts`
 * (keeping main SQLite `schemaVersion === 4` for zero conflict across parallel Wave 5 branches).
 */
export function ensureWorkflowSchema(db: HubDatabase): void {
  ensureWorkflowSchemaInConn(db.getConnection());
}

export function ensureWorkflowSchemaInConn(conn: DatabaseSync): void {
  conn.exec(`
    CREATE TABLE IF NOT EXISTS workflow_stage_contexts (
      job_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      is_three_platform INTEGER NOT NULL DEFAULT 0,
      integration_level TEXT NOT NULL DEFAULT 'single_or_partial_workflow',
      required_reference_images INTEGER NOT NULL DEFAULT 0,
      analysis_source_step_id TEXT,
      analysis_artifact_relative_path TEXT,
      analysis_summary_json TEXT,
      flow_injected_prompts_json TEXT,
      verified_unique_images INTEGER NOT NULL DEFAULT 0,
      duplicate_detected INTEGER NOT NULL DEFAULT 0,
      colab_gate_passed INTEGER NOT NULL DEFAULT 0,
      colab_gate_reason TEXT NOT NULL DEFAULT '',
      dataset_manifest_relative_path TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_workflow_stage_contexts_project
      ON workflow_stage_contexts(project_id, updated_at DESC);

    CREATE TABLE IF NOT EXISTS workflow_deliveries (
      job_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      integration_level TEXT NOT NULL,
      trial_conclusion_status TEXT NOT NULL,
      manifest_relative_path TEXT NOT NULL,
      manifest_sha256 TEXT NOT NULL,
      manifest_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_workflow_deliveries_project
      ON workflow_deliveries(project_id, updated_at DESC);
  `);
}

export function readWorkflowStageContextRow(
  conn: DatabaseSync,
  jobId: string,
): StoredWorkflowStageContextRow | null {
  const row = conn
    .prepare("SELECT * FROM workflow_stage_contexts WHERE job_id = ?")
    .get(jobId) as StoredWorkflowStageContextRow | undefined;
  return row ?? null;
}

export function upsertWorkflowStageContextInTx(
  conn: DatabaseSync,
  params: {
    jobId: string;
    projectId: string;
    isThreePlatform: boolean;
    integrationLevel: WorkflowIntegrationLevel;
    requiredReferenceImages: number;
    analysisSourceStepId?: string | null;
    analysisArtifactRelativePath?: string | null;
    analysisSummaryJson?: string | null;
    flowInjectedPromptsJson?: string | null;
    verifiedUniqueImages?: number;
    duplicateDetected?: boolean;
    colabGatePassed?: boolean;
    colabGateReason?: string;
    datasetManifestRelativePath?: string | null;
    nowIso: string;
  },
): void {
  const existing = readWorkflowStageContextRow(conn, params.jobId);
  if (!existing) {
    conn
      .prepare(
        `INSERT INTO workflow_stage_contexts (
          job_id, project_id, is_three_platform, integration_level, required_reference_images,
          analysis_source_step_id, analysis_artifact_relative_path, analysis_summary_json,
          flow_injected_prompts_json, verified_unique_images, duplicate_detected,
          colab_gate_passed, colab_gate_reason, dataset_manifest_relative_path,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        params.jobId,
        params.projectId,
        params.isThreePlatform ? 1 : 0,
        params.integrationLevel,
        Math.max(0, Math.floor(params.requiredReferenceImages)),
        params.analysisSourceStepId ?? null,
        params.analysisArtifactRelativePath ?? null,
        params.analysisSummaryJson ?? null,
        params.flowInjectedPromptsJson ?? null,
        Math.max(0, Math.floor(params.verifiedUniqueImages ?? 0)),
        params.duplicateDetected ? 1 : 0,
        params.colabGatePassed ? 1 : 0,
        params.colabGateReason ?? "",
        params.datasetManifestRelativePath ?? null,
        params.nowIso,
        params.nowIso,
      );
    return;
  }

  conn
    .prepare(
      `UPDATE workflow_stage_contexts
       SET is_three_platform = ?,
           integration_level = ?,
           required_reference_images = ?,
           analysis_source_step_id = ?,
           analysis_artifact_relative_path = ?,
           analysis_summary_json = ?,
           flow_injected_prompts_json = ?,
           verified_unique_images = ?,
           duplicate_detected = ?,
           colab_gate_passed = ?,
           colab_gate_reason = ?,
           dataset_manifest_relative_path = ?,
           updated_at = ?
       WHERE job_id = ?`,
    )
    .run(
      params.isThreePlatform ? 1 : 0,
      params.integrationLevel,
      Math.max(0, Math.floor(params.requiredReferenceImages)),
      params.analysisSourceStepId !== undefined
        ? params.analysisSourceStepId
        : existing.analysis_source_step_id,
      params.analysisArtifactRelativePath !== undefined
        ? params.analysisArtifactRelativePath
        : existing.analysis_artifact_relative_path,
      params.analysisSummaryJson !== undefined
        ? params.analysisSummaryJson
        : existing.analysis_summary_json,
      params.flowInjectedPromptsJson !== undefined
        ? params.flowInjectedPromptsJson
        : existing.flow_injected_prompts_json,
      params.verifiedUniqueImages !== undefined
        ? Math.max(0, Math.floor(params.verifiedUniqueImages))
        : Number(existing.verified_unique_images),
      params.duplicateDetected !== undefined
        ? params.duplicateDetected
          ? 1
          : 0
        : Number(existing.duplicate_detected),
      params.colabGatePassed !== undefined
        ? params.colabGatePassed
          ? 1
          : 0
        : Number(existing.colab_gate_passed),
      params.colabGateReason !== undefined ? params.colabGateReason : existing.colab_gate_reason,
      params.datasetManifestRelativePath !== undefined
        ? params.datasetManifestRelativePath
        : existing.dataset_manifest_relative_path,
      params.nowIso,
      params.jobId,
    );
}

export function upsertWorkflowDeliveryInTx(
  conn: DatabaseSync,
  manifest: WorkflowDeliveryManifest,
  nowIso: string,
): void {
  const jsonText = JSON.stringify(manifest);
  conn
    .prepare(
      `INSERT INTO workflow_deliveries (
        job_id, project_id, integration_level, trial_conclusion_status,
        manifest_relative_path, manifest_sha256, manifest_json,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(job_id) DO UPDATE SET
        integration_level = excluded.integration_level,
        trial_conclusion_status = excluded.trial_conclusion_status,
        manifest_relative_path = excluded.manifest_relative_path,
        manifest_sha256 = excluded.manifest_sha256,
        manifest_json = excluded.manifest_json,
        updated_at = excluded.updated_at`,
    )
    .run(
      manifest.jobId,
      manifest.projectId,
      manifest.integrationLevel,
      manifest.trialConclusion.status,
      manifest.manifestRelativePath,
      manifest.manifestSha256,
      jsonText,
      nowIso,
      nowIso,
    );
}

export function readWorkflowDeliveryManifest(
  conn: DatabaseSync,
  projectId: string,
  jobId: string,
): WorkflowDeliveryManifest | null {
  const row = conn
    .prepare(
      `SELECT manifest_json FROM workflow_deliveries WHERE job_id = ? AND project_id = ?`,
    )
    .get(jobId, projectId) as { manifest_json: string } | undefined;
  if (!row) {
    return null;
  }
  try {
    return JSON.parse(row.manifest_json) as WorkflowDeliveryManifest;
  } catch {
    return null;
  }
}
