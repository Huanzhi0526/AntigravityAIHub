import type {
  ArtifactCopyKind,
  ArtifactCopyRecordView,
  PlatformId,
  TaskWorkspaceBindingInputScopeItem,
  TaskWorkspaceBindingStatus,
  TaskWorkspaceBindingView,
} from "../shared/index.js";
import type { HubDatabase } from "../storage/index.js";

/**
 * Idempotent schema bootstrap for V05 (#25) global toolbox storage copy records
 * and per-task workspace bindings.
 * Deliberately uses CREATE TABLE IF NOT EXISTS outside src/storage/migrations.ts
 * so core HUB_MIGRATIONS stays at v5 across all parallel Wave 2 branches.
 */
export function ensureWorkspaceSchema(db: HubDatabase): void {
  const conn = db.getConnection();
  conn.exec(`
    CREATE TABLE IF NOT EXISTS artifact_copy_records (
      copy_id TEXT PRIMARY KEY,
      artifact_id TEXT NOT NULL,
      project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
      job_id TEXT NOT NULL,
      copy_kind TEXT NOT NULL,
      target_scope TEXT NOT NULL,
      target_dir_fingerprint TEXT NOT NULL,
      target_file_name TEXT NOT NULL,
      relative_label TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      renamed_on_conflict INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_artifact_copy_records_project_art
      ON artifact_copy_records (project_id, artifact_id, created_at DESC);

    CREATE INDEX IF NOT EXISTS idx_artifact_copy_records_project_job
      ON artifact_copy_records (project_id, job_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS task_workspace_bindings (
      binding_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
      plan_id TEXT NULL,
      job_id TEXT NULL,
      workspace_alias TEXT NOT NULL,
      workspace_fingerprint TEXT NOT NULL,
      workspace_real_path TEXT NOT NULL,
      allowed_input_paths_json TEXT NOT NULL,
      output_subdir TEXT NOT NULL,
      target_account_alias TEXT NULL,
      target_platform TEXT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      revoked_at TEXT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_task_ws_bindings_project_plan
      ON task_workspace_bindings (project_id, plan_id);

    CREATE INDEX IF NOT EXISTS idx_task_ws_bindings_project_job
      ON task_workspace_bindings (project_id, job_id);

    CREATE INDEX IF NOT EXISTS idx_task_ws_bindings_status
      ON task_workspace_bindings (status, updated_at DESC);
  `);
}

export interface ArtifactCopyRecordRow {
  copy_id: string;
  artifact_id: string;
  project_id: string;
  job_id: string;
  copy_kind: ArtifactCopyKind;
  target_scope: string;
  target_dir_fingerprint: string;
  target_file_name: string;
  relative_label: string;
  sha256: string;
  size_bytes: number;
  renamed_on_conflict: number;
  created_at: string;
}

export interface StoredAllowedInputEntry {
  realPath: string;
  label: string;
  kind: "file" | "dir";
  fingerprint: string;
}

export interface TaskWorkspaceBindingRow {
  binding_id: string;
  project_id: string;
  plan_id: string | null;
  job_id: string | null;
  workspace_alias: string;
  workspace_fingerprint: string;
  workspace_real_path: string;
  allowed_input_paths_json: string;
  output_subdir: string;
  target_account_alias: string | null;
  target_platform: string | null;
  status: TaskWorkspaceBindingStatus;
  revoked_at: string | null;
  created_at: string;
  updated_at: string;
}

export function mapArtifactCopyRecordRow(row: ArtifactCopyRecordRow): ArtifactCopyRecordView {
  return {
    copyId: row.copy_id,
    artifactId: row.artifact_id,
    jobId: row.job_id,
    copyKind: row.copy_kind === "copy_to_workspace" ? "copy_to_workspace" : "save_as",
    targetScope: row.target_scope,
    targetDirFingerprint: row.target_dir_fingerprint,
    targetFileName: row.target_file_name,
    relativeLabel: row.relative_label,
    sha256: row.sha256,
    sizeBytes: Number(row.size_bytes),
    renamedOnConflict: Number(row.renamed_on_conflict) === 1,
    createdAt: row.created_at,
  };
}

export function parseStoredAllowedInputs(rawJson: string): StoredAllowedInputEntry[] {
  try {
    const parsed = JSON.parse(rawJson) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is StoredAllowedInputEntry =>
        Boolean(item) &&
        typeof item === "object" &&
        typeof (item as StoredAllowedInputEntry).realPath === "string" &&
        typeof (item as StoredAllowedInputEntry).label === "string" &&
        ((item as StoredAllowedInputEntry).kind === "file" ||
          (item as StoredAllowedInputEntry).kind === "dir") &&
        typeof (item as StoredAllowedInputEntry).fingerprint === "string",
    );
  } catch {
    return [];
  }
}

export function buildTaskBindingScopeSummary(params: {
  workspaceAlias: string;
  workspaceFingerprint: string;
  allowedInputsCount: number;
  outputSubdir: string;
  targetAccountAlias: string | null;
  targetPlatform: string | null;
  status: TaskWorkspaceBindingStatus;
}): string {
  const shortFp = params.workspaceFingerprint.slice(0, 8);
  const parts = [
    `工作区「${params.workspaceAlias}」(#${shortFp})`,
    `输入范围 ${params.allowedInputsCount} 项`,
    `输出 ${params.outputSubdir}`,
  ];
  if (params.targetAccountAlias) {
    parts.push(`账号 ${params.targetAccountAlias}`);
  }
  if (params.targetPlatform) {
    parts.push(`平台 ${params.targetPlatform}`);
  }
  if (params.status === "revoked") {
    parts.push("已撤销");
  }
  return parts.join(" · ");
}

export function mapTaskWorkspaceBindingRow(
  row: TaskWorkspaceBindingRow,
): TaskWorkspaceBindingView {
  const entries = parseStoredAllowedInputs(row.allowed_input_paths_json);
  const allowedInputs: TaskWorkspaceBindingInputScopeItem[] = entries.map((e) => ({
    label: e.label,
    kind: e.kind,
    fingerprint: e.fingerprint,
  }));
  const targetPlatform =
    row.target_platform === "colab" ||
    row.target_platform === "flow" ||
    row.target_platform === "aistudio" ||
    row.target_platform === "multi"
      ? (row.target_platform as PlatformId | "multi")
      : null;
  const status: TaskWorkspaceBindingStatus = row.status === "revoked" ? "revoked" : "active";

  return {
    bindingId: row.binding_id,
    projectId: row.project_id,
    planId: row.plan_id,
    jobId: row.job_id,
    workspaceAlias: row.workspace_alias,
    workspaceFingerprint: row.workspace_fingerprint,
    allowedInputs,
    outputSubdir: row.output_subdir,
    targetAccountAlias: row.target_account_alias,
    targetPlatform,
    status,
    revokedAt: row.revoked_at,
    scopeSummary: buildTaskBindingScopeSummary({
      workspaceAlias: row.workspace_alias,
      workspaceFingerprint: row.workspace_fingerprint,
      allowedInputsCount: allowedInputs.length,
      outputSubdir: row.output_subdir,
      targetAccountAlias: row.target_account_alias,
      targetPlatform,
      status,
    }),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
