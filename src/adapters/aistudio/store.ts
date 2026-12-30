import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  AI_STUDIO_PERMIT_STATUS_LABELS,
  AI_STUDIO_VERIFICATION_SOURCE_LABELS,
  EXECUTION_ORIGIN_LABELS,
  HUB_ERROR_CODES,
  HubError,
  METRIC_SOURCE_LABELS,
  sanitizeDisplayText,
  validateProjectId,
  type AiStudioAttachmentManifestItem,
  type AiStudioBillingState,
  type AiStudioBoundAttachmentSpec,
  type AiStudioDraftDetail,
  type AiStudioDraftSummary,
  type AiStudioDraftViewState,
  type AiStudioHandoffStepStatus,
  type AiStudioHandoffStepView,
  type AiStudioLocalModelCounter,
  type AiStudioMemberBillingConfirmation,
  type AiStudioMemberConnectionState,
  type AiStudioStepPermitStatus,
  type AiStudioStepPermitView,
  type AiStudioValidatedAnalysisResult,
  type AiStudioVerificationSource,
  type ExecutionOrigin,
  type HubErrorCode,
} from "../../shared/index.js";
import type { EvaluatedAiStudioObservation } from "./risk-evaluator.js";
import {
  PURE_PLAYGROUND_URL,
  assertNoSensitiveLeakage,
  assertPurePlaygroundUrl,
  buildPromptPreview,
  deepSanitizeForOutput,
  sanitizeAccountAlias,
  sanitizeAiStudioToolId,
  sanitizeDraftPrompt,
  sanitizeDraftTitle,
  sanitizeModelName,
} from "./sanitizer.js";

export interface StoredAiStudioProjectState {
  projectId: string;
  expectedAccountAlias: string | null;
  observation: EvaluatedAiStudioObservation | null;
  activeDraftId: string | null;
  updatedAt: string;
}

export interface SaveDraftRecordInput {
  draftId?: string;
  /** V18 (#38): Optional purpose entry toolId binding. */
  toolId?: string | null;
  /** R01 (#49): Optional account alias for strict cross-account draft isolation. */
  accountAlias?: string;
  title: string;
  targetModel?: string;
  promptText: string;
  attachments: AiStudioAttachmentManifestItem[];
}

export interface CreateHandoffStepInput {
  projectId: string;
  jobId: string;
  stepId: string;
  attemptId: string;
  draftId: string;
  draftTitle: string;
  expectedAccountAlias: string;
  observedAccountAlias: string;
  targetModel: string;
  billingState: AiStudioBillingState;
  billingStateLabel: string;
  handoffReason: string;
  riskBlockSummaries: string[];
  promptText: string;
  promptPreview: string;
  promptSha256: string;
  attachments: AiStudioAttachmentManifestItem[];
  purePlaygroundUrl: string;
  expectedVariationCount: number;
  requiredFields: string[];
  nowIso?: string;
}

export interface StoredHandoffStepRow {
  handoff_ref: string;
  project_id: string;
  job_id: string;
  step_id: string;
  attempt_id: string;
  status: AiStudioHandoffStepStatus;
  draft_id: string;
  draft_title: string;
  expected_account_alias: string;
  observed_account_alias: string;
  target_model: string;
  billing_state: AiStudioBillingState;
  billing_state_label: string;
  handoff_reason: string;
  risk_block_summaries_json: string;
  prompt_text: string;
  prompt_preview: string;
  prompt_sha256: string;
  attachments_json: string;
  pure_playground_url: string;
  expected_variation_count: number;
  required_fields_json: string;
  imported_at: string | null;
  imported_artifact_id: string | null;
  imported_result_json: string | null;
  imported_result_summary: string | null;
  imported_result_sha256: string | null;
  import_attempt_count: number;
  last_validation_error: string | null;
  downstream_trigger_count: number;
  local_counter_date_key: string | null;
  local_counter_value_after_import: number | null;
  created_at: string;
  updated_at: string;
}

export interface IssueStepPermitInput {
  projectId: string;
  jobId: string;
  stepId: string;
  attemptId: string;
  draftId: string;
  policyVersion: number;
  expectedAccountAlias: string;
  expectedAccountFingerprint: string;
  targetModel: string;
  boundAttachments: AiStudioBoundAttachmentSpec[];
  attachmentsDigestSha256: string;
  maxSubmissions?: number;
  ttlMs?: number;
  nowIso?: string;
}

export interface IssuedStepPermitRecord {
  permit: AiStudioStepPermitView;
  permitNonce: string;
  antiDuplicateLockKey: string;
}

export interface StoredStepPermitRow {
  permit_id: string;
  permit_nonce: string;
  project_id: string;
  job_id: string;
  step_id: string;
  attempt_id: string;
  draft_id: string;
  policy_version: number;
  expected_account_alias: string;
  expected_account_fingerprint: string;
  target_model: string;
  attachments_json: string;
  attachments_digest_sha256: string;
  max_submissions: number;
  consumed_submissions: number;
  anti_duplicate_lock_key: string;
  status: AiStudioStepPermitStatus;
  pre_upload_checked_at: string | null;
  pre_submit_checked_at: string | null;
  submitted_at: string | null;
  completed_at: string | null;
  remote_session_ref: string | null;
  fallback_handoff_ref: string | null;
  fallback_reason_code: HubErrorCode | null;
  fallback_reason: string | null;
  verification_source: AiStudioVerificationSource | null;
  execution_origin: ExecutionOrigin;
  result_artifact_id: string | null;
  result_sha256: string | null;
  result_summary: string | null;
  local_counter_date_key: string | null;
  local_counter_value_after: number | null;
  expires_at: string;
  created_at: string;
  updated_at: string;
}

export interface StepPermitAuditEventView {
  eventId: string;
  permitId: string;
  projectId: string;
  jobId: string;
  stepId: string;
  stage: string;
  outcome: string;
  code: HubErrorCode | null;
  note: string;
  createdAt: string;
}

export function validatePermitId(rawId: string): string {
  const trimmed = rawId.trim();
  if (!/^pmt_[a-f0-9]{12}$/.test(trimmed)) {
    throw new HubError({
      code: HUB_ERROR_CODES.PERMIT_INVALID,
      message: "无效的一次性步骤许可编号（permitId）格式。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请传入由 Hub 服务端签发的有效 permitId（格式：pmt_...）。",
    });
  }
  return trimmed;
}

export function validateHandoffRef(rawRef: string): string {
  const trimmed = rawRef.trim();
  if (!/^hoff_[a-f0-9]{12}$/.test(trimmed)) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "无效的网页接手凭据引用（handoffRef）格式。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请传入任务待接手步骤生成的有效 handoffRef（格式：hoff_...）。",
    });
  }
  return trimmed;
}

export function getLocalDateKey(now = new Date()): string {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function validateDraftId(rawDraftId: string): string {
  const trimmed = rawDraftId.trim();
  if (!/^draft_[a-f0-9]{12}$/.test(trimmed)) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "无效的草稿标识格式。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请从当前项目的已保存草稿列表中选择有效的 draftId。",
    });
  }
  return trimmed;
}

export class AiStudioStore {
  private readonly db: DatabaseSync;
  readonly dbPath: string;
  private closed = false;

  constructor(dataDir: string) {
    if (dataDir === ":memory:") {
      this.dbPath = ":memory:";
      this.db = new DatabaseSync(":memory:");
    } else {
      fs.mkdirSync(dataDir, { recursive: true });
      this.dbPath = path.join(dataDir, "aistudio-state.sqlite");
      this.db = new DatabaseSync(this.dbPath);
    }

    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.bootstrapSchema();
    // V18 (#38): On persisted restart, move any in-flight `submitting` permit to `reconciling` (reconcile-first!).
    if (this.dbPath !== ":memory:") {
      this.recoverSubmittingPermitsToReconciling();
    }
  }

  private bootstrapSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS aistudio_project_state (
        project_id TEXT PRIMARY KEY,
        expected_account_alias TEXT NULL,
        observation_json TEXT NULL,
        active_draft_id TEXT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS aistudio_local_counters (
        project_id TEXT NOT NULL,
        date_key TEXT NOT NULL,
        model TEXT NOT NULL,
        count INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (project_id, date_key, model)
      );

      CREATE TABLE IF NOT EXISTS aistudio_drafts (
        draft_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        title TEXT NOT NULL,
        target_model TEXT NOT NULL,
        prompt_text TEXT NOT NULL,
        prompt_preview TEXT NOT NULL,
        prompt_char_count INTEGER NOT NULL,
        prompt_sha256 TEXT NOT NULL,
        view_state TEXT NOT NULL DEFAULT 'open',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_aistudio_drafts_project
        ON aistudio_drafts (project_id, updated_at DESC);

      CREATE TABLE IF NOT EXISTS aistudio_draft_attachments (
        attachment_id TEXT NOT NULL,
        draft_id TEXT NOT NULL REFERENCES aistudio_drafts(draft_id) ON DELETE CASCADE,
        project_id TEXT NOT NULL,
        file_name TEXT NOT NULL,
        extension TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        path_fingerprint TEXT NOT NULL,
        display_location TEXT NOT NULL,
        upload_state TEXT NOT NULL DEFAULT 'local_only_not_uploaded',
        verified_at TEXT NOT NULL,
        PRIMARY KEY (draft_id, attachment_id)
      );

      CREATE INDEX IF NOT EXISTS idx_aistudio_attachments_project_draft
        ON aistudio_draft_attachments (project_id, draft_id);

      CREATE TABLE IF NOT EXISTS aistudio_handoff_steps (
        handoff_ref TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        job_id TEXT NOT NULL,
        step_id TEXT NOT NULL,
        attempt_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'waiting_handoff',
        draft_id TEXT NOT NULL,
        draft_title TEXT NOT NULL,
        expected_account_alias TEXT NOT NULL,
        observed_account_alias TEXT NOT NULL,
        target_model TEXT NOT NULL,
        billing_state TEXT NOT NULL,
        billing_state_label TEXT NOT NULL,
        handoff_reason TEXT NOT NULL,
        risk_block_summaries_json TEXT NOT NULL DEFAULT '[]',
        prompt_text TEXT NOT NULL,
        prompt_preview TEXT NOT NULL,
        prompt_sha256 TEXT NOT NULL,
        attachments_json TEXT NOT NULL DEFAULT '[]',
        pure_playground_url TEXT NOT NULL,
        expected_variation_count INTEGER NOT NULL DEFAULT 4,
        required_fields_json TEXT NOT NULL DEFAULT '["characterFeatures","basePrompt","variations"]',
        imported_at TEXT NULL,
        imported_artifact_id TEXT NULL,
        imported_result_json TEXT NULL,
        imported_result_summary TEXT NULL,
        imported_result_sha256 TEXT NULL,
        import_attempt_count INTEGER NOT NULL DEFAULT 0,
        last_validation_error TEXT NULL,
        downstream_trigger_count INTEGER NOT NULL DEFAULT 0,
        local_counter_date_key TEXT NULL,
        local_counter_value_after_import INTEGER NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (job_id, step_id)
      );

      CREATE INDEX IF NOT EXISTS idx_aistudio_handoff_project_status
        ON aistudio_handoff_steps (project_id, status, updated_at DESC);

      CREATE INDEX IF NOT EXISTS idx_aistudio_handoff_job
        ON aistudio_handoff_steps (job_id, step_id);

      CREATE TABLE IF NOT EXISTS aistudio_handoff_import_events (
        event_id TEXT PRIMARY KEY,
        handoff_ref TEXT NOT NULL,
        project_id TEXT NOT NULL,
        job_id TEXT NOT NULL,
        step_id TEXT NOT NULL,
        outcome TEXT NOT NULL,
        note TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_aistudio_handoff_events_ref
        ON aistudio_handoff_import_events (project_id, handoff_ref, created_at DESC);

      CREATE TABLE IF NOT EXISTS aistudio_step_permits (
        permit_id TEXT PRIMARY KEY,
        permit_nonce TEXT NOT NULL UNIQUE,
        project_id TEXT NOT NULL,
        job_id TEXT NOT NULL,
        step_id TEXT NOT NULL,
        attempt_id TEXT NOT NULL,
        draft_id TEXT NOT NULL,
        policy_version INTEGER NOT NULL,
        expected_account_alias TEXT NOT NULL,
        expected_account_fingerprint TEXT NOT NULL,
        target_model TEXT NOT NULL,
        attachments_json TEXT NOT NULL DEFAULT '[]',
        attachments_digest_sha256 TEXT NOT NULL,
        max_submissions INTEGER NOT NULL DEFAULT 1,
        consumed_submissions INTEGER NOT NULL DEFAULT 0,
        anti_duplicate_lock_key TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL DEFAULT 'issued',
        pre_upload_checked_at TEXT NULL,
        pre_submit_checked_at TEXT NULL,
        submitted_at TEXT NULL,
        completed_at TEXT NULL,
        remote_session_ref TEXT NULL,
        fallback_handoff_ref TEXT NULL,
        fallback_reason_code TEXT NULL,
        fallback_reason TEXT NULL,
        verification_source TEXT NULL,
        execution_origin TEXT NOT NULL DEFAULT 'automated',
        result_artifact_id TEXT NULL,
        result_sha256 TEXT NULL,
        result_summary TEXT NULL,
        local_counter_date_key TEXT NULL,
        local_counter_value_after INTEGER NULL,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_aistudio_permits_project_status
        ON aistudio_step_permits (project_id, status, updated_at DESC);

      CREATE INDEX IF NOT EXISTS idx_aistudio_permits_job_step
        ON aistudio_step_permits (project_id, job_id, step_id, created_at DESC);

      CREATE INDEX IF NOT EXISTS idx_aistudio_permits_attempt
        ON aistudio_step_permits (attempt_id);

      CREATE TABLE IF NOT EXISTS aistudio_step_permit_events (
        event_id TEXT PRIMARY KEY,
        permit_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        job_id TEXT NOT NULL,
        step_id TEXT NOT NULL,
        stage TEXT NOT NULL,
        outcome TEXT NOT NULL,
        code TEXT NULL,
        note TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_aistudio_permit_events_permit
        ON aistudio_step_permit_events (project_id, permit_id, created_at DESC);

      -- R20 (#68): Idempotent zero-server member connection & session binding state
      CREATE TABLE IF NOT EXISTS aistudio_member_connections (
        project_id TEXT PRIMARY KEY,
        connector_kind TEXT NOT NULL DEFAULT 'native_messaging_ipc',
        execution_mode TEXT NOT NULL DEFAULT 'production',
        state TEXT NOT NULL DEFAULT 'r04_blocked',
        bound_tab_id TEXT NULL,
        remote_session_ref TEXT NULL,
        account_alias TEXT NULL,
        expected_account_alias TEXT NULL,
        membership_confirmed INTEGER NOT NULL DEFAULT 0,
        billing_confirmed TEXT NOT NULL DEFAULT 'unknown',
        active_model TEXT NULL,
        verified_page_url TEXT NULL,
        last_verified_at TEXT NULL,
        pause_reason TEXT NULL,
        pause_code TEXT NULL,
        updated_at TEXT NOT NULL
      );
    `);

    // V18 (#38): Idempotently add tool_id column to aistudio_drafts for purpose-entry binding
    const draftCols = this.db
      .prepare("PRAGMA table_info(aistudio_drafts)")
      .all() as Array<{ name: string }>;
    if (!draftCols.some((c) => c.name === "tool_id")) {
      this.db.exec("ALTER TABLE aistudio_drafts ADD COLUMN tool_id TEXT NULL;");
    }
    // R01 (#49): Idempotently add account_alias column to aistudio_drafts for account isolation
    if (!draftCols.some((c) => c.name === "account_alias")) {
      this.db.exec("ALTER TABLE aistudio_drafts ADD COLUMN account_alias TEXT NOT NULL DEFAULT '';");
    }
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.db.close();
  }

  // V19 (#39): Expose underlying SQLite connection for co-located idempotent chat tables
  getDatabase(): DatabaseSync {
    return this.db;
  }

  getProjectState(rawProjectId: string): StoredAiStudioProjectState | null {
    const projectId = validateProjectId(rawProjectId);
    const row = this.db
      .prepare(
        "SELECT project_id, expected_account_alias, observation_json, active_draft_id, updated_at FROM aistudio_project_state WHERE project_id = ?",
      )
      .get(projectId) as
      | {
          project_id: string;
          expected_account_alias: string | null;
          observation_json: string | null;
          active_draft_id: string | null;
          updated_at: string;
        }
      | undefined;

    if (!row) {
      return null;
    }

    let parsedObservation: EvaluatedAiStudioObservation | null = null;
    if (row.observation_json) {
      try {
        parsedObservation = JSON.parse(row.observation_json) as EvaluatedAiStudioObservation;
      } catch {
        parsedObservation = null;
      }
    }

    return {
      projectId: row.project_id,
      expectedAccountAlias: row.expected_account_alias,
      observation: parsedObservation,
      activeDraftId: row.active_draft_id,
      updatedAt: row.updated_at,
    };
  }

  saveProjectObservation(
    rawProjectId: string,
    expectedAccountAlias: string | null,
    observation: EvaluatedAiStudioObservation,
  ): StoredAiStudioProjectState {
    const projectId = validateProjectId(rawProjectId);
    const safeObservation = deepSanitizeForOutput(observation);
    const safeExpected = expectedAccountAlias ? sanitizeAccountAlias(expectedAccountAlias) : null;
    assertNoSensitiveLeakage({ expectedAccountAlias: safeExpected, observation: safeObservation });

    const now = new Date().toISOString();
    const obsJson = JSON.stringify(safeObservation);

    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const existing = this.db
        .prepare("SELECT active_draft_id FROM aistudio_project_state WHERE project_id = ?")
        .get(projectId) as { active_draft_id: string | null } | undefined;

      if (existing) {
        this.db
          .prepare(
            "UPDATE aistudio_project_state SET expected_account_alias = ?, observation_json = ?, updated_at = ? WHERE project_id = ?",
          )
          .run(safeExpected, obsJson, now, projectId);
      } else {
        this.db
          .prepare(
            "INSERT INTO aistudio_project_state (project_id, expected_account_alias, observation_json, active_draft_id, updated_at) VALUES (?, ?, ?, NULL, ?)",
          )
          .run(projectId, safeExpected, obsJson, now);
      }

      this.db.exec("COMMIT;");
      return {
        projectId,
        expectedAccountAlias: safeExpected,
        observation: safeObservation,
        activeDraftId: existing?.active_draft_id ?? null,
        updatedAt: now,
      };
    } catch (error) {
      this.db.exec("ROLLBACK;");
      throw error;
    }
  }

  getLocalCounter(
    rawProjectId: string,
    rawModel: string,
    dateKey = getLocalDateKey(),
  ): AiStudioLocalModelCounter {
    const projectId = validateProjectId(rawProjectId);
    const model = sanitizeModelName(rawModel) ?? "未选定模型";
    const row = this.db
      .prepare(
        "SELECT count FROM aistudio_local_counters WHERE project_id = ? AND date_key = ? AND model = ?",
      )
      .get(projectId, dateKey, model) as { count: number } | undefined;

    const count = row ? Math.max(0, Number(row.count)) : 0;
    return {
      dateKey,
      model,
      count,
      source: "local_counter",
      note: "仅反映本机 Hub 今日针对该模型记录的本地次数，不代表 Google AI Studio 平台总剩余额度。",
    };
  }

  listLocalCountersForDate(
    rawProjectId: string,
    dateKey = getLocalDateKey(),
  ): AiStudioLocalModelCounter[] {
    const projectId = validateProjectId(rawProjectId);
    const rows = this.db
      .prepare(
        "SELECT model, count FROM aistudio_local_counters WHERE project_id = ? AND date_key = ? ORDER BY model ASC",
      )
      .all(projectId, dateKey) as Array<{ model: string; count: number }>;

    return rows.map((row) => ({
      dateKey,
      model: row.model,
      count: Math.max(0, Number(row.count)),
      source: "local_counter",
      note: "仅反映本机 Hub 今日针对该模型记录的本地次数，不代表 Google AI Studio 平台总剩余额度。",
    }));
  }

  incrementLocalCounter(
    rawProjectId: string,
    rawModel: string,
    delta = 1,
    dateKey = getLocalDateKey(),
  ): AiStudioLocalModelCounter {
    const projectId = validateProjectId(rawProjectId);
    const model = sanitizeModelName(rawModel) ?? "未选定模型";
    const safeDelta = Math.max(0, Math.floor(delta));
    const now = new Date().toISOString();

    this.db.exec("BEGIN IMMEDIATE;");
    try {
      this.db
        .prepare(
          `INSERT INTO aistudio_local_counters (project_id, date_key, model, count, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(project_id, date_key, model)
           DO UPDATE SET count = count + excluded.count, updated_at = excluded.updated_at`,
        )
        .run(projectId, dateKey, model, safeDelta, now);
      this.db.exec("COMMIT;");
    } catch (error) {
      this.db.exec("ROLLBACK;");
      throw error;
    }

    return this.getLocalCounter(projectId, model, dateKey);
  }

  private normalizeDraftAccountAlias(raw?: string | null): string {
    if (!raw) return "";
    const cleaned = sanitizeDisplayText(raw, 64).trim();
    if (!cleaned || cleaned === "未绑定" || cleaned === "未知") {
      return "";
    }
    return cleaned;
  }

  saveDraft(rawProjectId: string, input: SaveDraftRecordInput): AiStudioDraftDetail {
    const projectId = validateProjectId(rawProjectId);
    const title = sanitizeDraftTitle(input.title);
    const targetModel = sanitizeModelName(input.targetModel) ?? "gemini-2.5-pro";
    const toolId = sanitizeAiStudioToolId(input.toolId);
    const accountAlias = this.normalizeDraftAccountAlias(input.accountAlias);
    const promptText = sanitizeDraftPrompt(input.promptText);
    const promptPreview = buildPromptPreview(promptText, 88);
    const promptCharCount = promptText.length;
    const promptSha256 = crypto.createHash("sha256").update(promptText, "utf-8").digest("hex");
    const safeAttachments = deepSanitizeForOutput(input.attachments);

    assertNoSensitiveLeakage({
      title,
      targetModel,
      toolId,
      accountAlias,
      promptText,
      promptPreview,
      attachments: safeAttachments,
    });

    const now = new Date().toISOString();
    const requestedDraftId = input.draftId ? validateDraftId(input.draftId) : null;

    this.db.exec("BEGIN IMMEDIATE;");
    try {
      let draftId: string;
      let createdAt = now;
      let effectiveToolId: string | null = toolId;

      if (requestedDraftId) {
        const existing = this.db
          .prepare(
            "SELECT draft_id, created_at, tool_id, COALESCE(account_alias, '') AS account_alias FROM aistudio_drafts WHERE draft_id = ? AND project_id = ?",
          )
          .get(requestedDraftId, projectId) as
          | { draft_id: string; created_at: string; tool_id: string | null; account_alias: string }
          | undefined;

        if (!existing || this.normalizeDraftAccountAlias(existing.account_alias) !== accountAlias) {
          throw new HubError({
            code: HUB_ERROR_CODES.DRAFT_NOT_FOUND,
            message: "当前项目与账号下未找到指定的草稿标识（不支持跨项目或跨账号访问）。",
            retryable: false,
            possibleCharge: false,
            nextAction: "请留空 draftId 创建新草稿，或从当前账号已保存草稿中选择。",
          });
        }

        draftId = existing.draft_id;
        createdAt = existing.created_at;
        effectiveToolId = input.toolId !== undefined ? toolId : (existing.tool_id ?? null);
        this.db
          .prepare(
            `UPDATE aistudio_drafts
             SET title = ?, target_model = ?, tool_id = ?, prompt_text = ?, prompt_preview = ?,
                 prompt_char_count = ?, prompt_sha256 = ?, view_state = 'open', updated_at = ?
             WHERE draft_id = ? AND project_id = ? AND COALESCE(account_alias, '') = ?`,
          )
          .run(
            title,
            targetModel,
            effectiveToolId,
            promptText,
            promptPreview,
            promptCharCount,
            promptSha256,
            now,
            draftId,
            projectId,
            accountAlias,
          );
        this.db
          .prepare("DELETE FROM aistudio_draft_attachments WHERE draft_id = ? AND project_id = ?")
          .run(draftId, projectId);
      } else {
        draftId = `draft_${crypto.randomBytes(6).toString("hex")}`;
        this.db
          .prepare(
            `INSERT INTO aistudio_drafts (
               draft_id, project_id, account_alias, title, target_model, tool_id, prompt_text, prompt_preview,
               prompt_char_count, prompt_sha256, view_state, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`,
          )
          .run(
            draftId,
            projectId,
            accountAlias,
            title,
            targetModel,
            effectiveToolId,
            promptText,
            promptPreview,
            promptCharCount,
            promptSha256,
            createdAt,
            now,
          );
      }

      const insertAttachment = this.db.prepare(
        `INSERT INTO aistudio_draft_attachments (
           attachment_id, draft_id, project_id, file_name, extension, mime_type,
           size_bytes, sha256, path_fingerprint, display_location, upload_state, verified_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const att of safeAttachments) {
        insertAttachment.run(
          att.attachmentId,
          draftId,
          projectId,
          att.fileName,
          att.extension,
          att.mimeType,
          att.sizeBytes,
          att.sha256,
          att.pathFingerprint,
          att.displayLocation,
          "local_only_not_uploaded",
          att.verifiedAt,
        );
      }

      // Track active draft in project state for seamless reopen recovery
      this.db
        .prepare(
          `INSERT INTO aistudio_project_state (project_id, expected_account_alias, observation_json, active_draft_id, updated_at)
           VALUES (?, NULL, NULL, ?, ?)
           ON CONFLICT(project_id)
           DO UPDATE SET active_draft_id = excluded.active_draft_id, updated_at = excluded.updated_at`,
        )
        .run(projectId, draftId, now);

      this.db.exec("COMMIT;");

      return {
        draftId,
        projectId,
        ...(effectiveToolId ? { toolId: effectiveToolId } : {}),
        ...(accountAlias ? { accountAlias } : {}),
        title,
        targetModel,
        promptText,
        promptPreview,
        promptCharCount,
        promptSha256,
        attachmentCount: safeAttachments.length,
        attachments: safeAttachments,
        viewState: "open",
        createdAt,
        updatedAt: now,
      };
    } catch (error) {
      this.db.exec("ROLLBACK;");
      throw error;
    }
  }

  private loadAttachmentsForDraft(
    projectId: string,
    draftId: string,
  ): AiStudioAttachmentManifestItem[] {
    const rows = this.db
      .prepare(
        `SELECT attachment_id, file_name, extension, mime_type, size_bytes, sha256,
                path_fingerprint, display_location, upload_state, verified_at
         FROM aistudio_draft_attachments
         WHERE project_id = ? AND draft_id = ?
         ORDER BY file_name ASC, attachment_id ASC`,
      )
      .all(projectId, draftId) as Array<{
      attachment_id: string;
      file_name: string;
      extension: string;
      mime_type: string;
      size_bytes: number;
      sha256: string;
      path_fingerprint: string;
      display_location: string;
      upload_state: string;
      verified_at: string;
    }>;

    return rows.map((row) => ({
      attachmentId: row.attachment_id,
      fileName: row.file_name,
      extension: row.extension,
      mimeType: row.mime_type,
      sizeBytes: Number(row.size_bytes),
      sha256: row.sha256,
      pathFingerprint: row.path_fingerprint,
      displayLocation: row.display_location,
      uploadState: "local_only_not_uploaded",
      verifiedAt: row.verified_at,
    }));
  }

  listDrafts(rawProjectId: string, options: { accountAlias?: string } = {}): AiStudioDraftSummary[] {
    const projectId = validateProjectId(rawProjectId);
    const hasAccountFilter = options.accountAlias !== undefined;
    const accountAlias = this.normalizeDraftAccountAlias(options.accountAlias);
    const rows = hasAccountFilter
      ? (this.db
          .prepare(
            `SELECT draft_id, project_id, tool_id, COALESCE(account_alias, '') AS account_alias, title, target_model, prompt_preview,
                    prompt_char_count, prompt_sha256, view_state, created_at, updated_at
             FROM aistudio_drafts
             WHERE project_id = ? AND COALESCE(account_alias, '') = ?
             ORDER BY updated_at DESC, draft_id ASC`,
          )
          .all(projectId, accountAlias) as Array<{
          draft_id: string;
          project_id: string;
          tool_id: string | null;
          account_alias: string;
          title: string;
          target_model: string;
          prompt_preview: string;
          prompt_char_count: number;
          prompt_sha256: string;
          view_state: string;
          created_at: string;
          updated_at: string;
        }>)
      : (this.db
          .prepare(
            `SELECT draft_id, project_id, tool_id, COALESCE(account_alias, '') AS account_alias, title, target_model, prompt_preview,
                    prompt_char_count, prompt_sha256, view_state, created_at, updated_at
             FROM aistudio_drafts
             WHERE project_id = ?
             ORDER BY updated_at DESC, draft_id ASC`,
          )
          .all(projectId) as Array<{
          draft_id: string;
          project_id: string;
          tool_id: string | null;
          account_alias: string;
          title: string;
          target_model: string;
          prompt_preview: string;
          prompt_char_count: number;
          prompt_sha256: string;
          view_state: string;
          created_at: string;
          updated_at: string;
        }>);

    return rows.map((row) => {
      const attachments = this.loadAttachmentsForDraft(projectId, row.draft_id);
      const alias = row.account_alias ? row.account_alias.trim() : "";
      return {
        draftId: row.draft_id,
        projectId: row.project_id,
        ...(row.tool_id ? { toolId: row.tool_id } : {}),
        ...(alias ? { accountAlias: alias } : {}),
        title: row.title,
        targetModel: row.target_model,
        promptPreview: row.prompt_preview,
        promptCharCount: Number(row.prompt_char_count),
        promptSha256: row.prompt_sha256,
        attachmentCount: attachments.length,
        attachments,
        viewState: row.view_state === "closed" ? "closed" : "open",
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      };
    });
  }

  getDraft(
    rawProjectId: string,
    rawDraftId: string,
    options: { reopenView?: boolean; accountAlias?: string } = {},
  ): AiStudioDraftDetail | null {
    const projectId = validateProjectId(rawProjectId);
    const draftId = validateDraftId(rawDraftId);
    const hasAccountFilter = options.accountAlias !== undefined;
    const accountAlias = this.normalizeDraftAccountAlias(options.accountAlias);

    const row = this.db
      .prepare(
        `SELECT draft_id, project_id, tool_id, COALESCE(account_alias, '') AS account_alias, title, target_model, prompt_text, prompt_preview,
                prompt_char_count, prompt_sha256, view_state, created_at, updated_at
         FROM aistudio_drafts
         WHERE draft_id = ? AND project_id = ?`,
      )
      .get(draftId, projectId) as
      | {
          draft_id: string;
          project_id: string;
          tool_id: string | null;
          account_alias: string;
          title: string;
          target_model: string;
          prompt_text: string;
          prompt_preview: string;
          prompt_char_count: number;
          prompt_sha256: string;
          view_state: string;
          created_at: string;
          updated_at: string;
        }
      | undefined;

    if (!row) {
      return null;
    }

    if (hasAccountFilter && this.normalizeDraftAccountAlias(row.account_alias) !== accountAlias) {
      return null;
    }

    let viewState: AiStudioDraftViewState = row.view_state === "closed" ? "closed" : "open";
    let updatedAt = row.updated_at;

    if (options.reopenView) {
      const now = new Date().toISOString();
      this.db.exec("BEGIN IMMEDIATE;");
      try {
        this.db
          .prepare("UPDATE aistudio_drafts SET view_state = 'open', updated_at = ? WHERE draft_id = ? AND project_id = ?")
          .run(now, draftId, projectId);
        this.db
          .prepare(
            `INSERT INTO aistudio_project_state (project_id, expected_account_alias, observation_json, active_draft_id, updated_at)
             VALUES (?, NULL, NULL, ?, ?)
             ON CONFLICT(project_id)
             DO UPDATE SET active_draft_id = excluded.active_draft_id, updated_at = excluded.updated_at`,
          )
          .run(projectId, draftId, now);
        this.db.exec("COMMIT;");
        viewState = "open";
        updatedAt = now;
      } catch (error) {
        this.db.exec("ROLLBACK;");
        throw error;
      }
    }

    const attachments = this.loadAttachmentsForDraft(projectId, draftId);
    const alias = row.account_alias ? row.account_alias.trim() : "";
    return {
      draftId: row.draft_id,
      projectId: row.project_id,
      ...(row.tool_id ? { toolId: row.tool_id } : {}),
      ...(alias ? { accountAlias: alias } : {}),
      title: row.title,
      targetModel: row.target_model,
      promptText: row.prompt_text,
      promptPreview: row.prompt_preview,
      promptCharCount: Number(row.prompt_char_count),
      promptSha256: row.prompt_sha256,
      attachmentCount: attachments.length,
      attachments,
      viewState,
      createdAt: row.created_at,
      updatedAt,
    };
  }

  closeDraftView(
    rawProjectId: string,
    rawDraftId?: string,
  ): { closedDraftId: string | null } {
    const projectId = validateProjectId(rawProjectId);
    const now = new Date().toISOString();

    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const state = this.getProjectState(projectId);
      const targetDraftId = rawDraftId
        ? validateDraftId(rawDraftId)
        : state?.activeDraftId ?? null;

      if (targetDraftId) {
        const exists = this.db
          .prepare("SELECT draft_id FROM aistudio_drafts WHERE draft_id = ? AND project_id = ?")
          .get(targetDraftId, projectId) as { draft_id: string } | undefined;

        if (rawDraftId && !exists) {
          throw new HubError({
            code: HUB_ERROR_CODES.DRAFT_NOT_FOUND,
            message: "当前项目中未找到要关闭的草稿标识。",
            retryable: false,
            possibleCharge: false,
            nextAction: "请确认草稿属于当前项目后再试。",
          });
        }

        if (exists) {
          this.db
            .prepare("UPDATE aistudio_drafts SET view_state = 'closed', updated_at = ? WHERE draft_id = ? AND project_id = ?")
            .run(now, targetDraftId, projectId);
        }
      }

      this.db
        .prepare(
          `INSERT INTO aistudio_project_state (project_id, expected_account_alias, observation_json, active_draft_id, updated_at)
           VALUES (?, NULL, NULL, NULL, ?)
           ON CONFLICT(project_id)
           DO UPDATE SET active_draft_id = NULL, updated_at = excluded.updated_at`,
        )
        .run(projectId, now);

      this.db.exec("COMMIT;");
      return { closedDraftId: targetDraftId };
    } catch (error) {
      this.db.exec("ROLLBACK;");
      throw error;
    }
  }

  private mapHandoffRow(row: StoredHandoffStepRow): AiStudioHandoffStepView {
    const riskBlockSummaries = (() => {
      try {
        const parsed = JSON.parse(row.risk_block_summaries_json);
        return Array.isArray(parsed) ? (parsed as string[]) : [];
      } catch {
        return [];
      }
    })();

    const attachments = (() => {
      try {
        const parsed = JSON.parse(row.attachments_json);
        return Array.isArray(parsed) ? (parsed as AiStudioAttachmentManifestItem[]) : [];
      } catch {
        return [];
      }
    })();

    const requiredFields = (() => {
      try {
        const parsed = JSON.parse(row.required_fields_json);
        return Array.isArray(parsed)
          ? (parsed as string[])
          : ["characterFeatures", "basePrompt", "variations"];
      } catch {
        return ["characterFeatures", "basePrompt", "variations"];
      }
    })();

    return {
      handoffRef: row.handoff_ref,
      projectId: row.project_id,
      jobId: row.job_id,
      stepId: row.step_id,
      attemptId: row.attempt_id,
      status: row.status,
      draftId: row.draft_id,
      draftTitle: row.draft_title,
      expectedAccountAlias: row.expected_account_alias,
      observedAccountAlias: row.observed_account_alias,
      targetModel: row.target_model,
      billingState: row.billing_state,
      billingStateLabel: row.billing_state_label,
      handoffReason: row.handoff_reason,
      riskBlockSummaries,
      promptText: row.prompt_text,
      promptPreview: row.prompt_preview,
      promptSha256: row.prompt_sha256,
      attachments,
      purePlaygroundUrl: row.pure_playground_url || PURE_PLAYGROUND_URL,
      expectedVariationCount: Number(row.expected_variation_count),
      requiredFields,
      externalUploadCount: 0,
      autoWebSubmitCount: 0,
      paidApiFallbackCount: 0,
      importedAt: row.imported_at,
      importedArtifactId: row.imported_artifact_id,
      importedResultSummary: row.imported_result_summary,
      importedResultSha256: row.imported_result_sha256,
      importAttemptCount: Number(row.import_attempt_count),
      lastValidationError: row.last_validation_error,
      downstreamTriggerCount: Number(row.downstream_trigger_count),
      localCounterDateKey: row.local_counter_date_key,
      localCounterValueAfterImport:
        row.local_counter_value_after_import !== null
          ? Number(row.local_counter_value_after_import)
          : null,
      executionOrigin: "manual_handoff",
      executionOriginLabel: EXECUTION_ORIGIN_LABELS.manual_handoff,
      countSource: "local_counter",
      countSourceLabel: METRIC_SOURCE_LABELS.local_counter,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private appendHandoffEventInTx(params: {
    handoffRef: string;
    projectId: string;
    jobId: string;
    stepId: string;
    outcome: string;
    note: string;
    nowIso: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO aistudio_handoff_import_events (
          event_id, handoff_ref, project_id, job_id, step_id, outcome, note, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        `hev_${crypto.randomBytes(6).toString("hex")}`,
        params.handoffRef,
        params.projectId,
        params.jobId,
        params.stepId,
        sanitizeDisplayText(params.outcome, 48),
        sanitizeDisplayText(params.note, 260),
        params.nowIso,
      );
  }

  createOrGetHandoffStep(input: CreateHandoffStepInput): AiStudioHandoffStepView {
    const projectId = validateProjectId(input.projectId);
    assertPurePlaygroundUrl(input.purePlaygroundUrl);
    const nowIso = input.nowIso ?? new Date().toISOString();

    const safeInput = deepSanitizeForOutput({
      draftTitle: sanitizeDisplayText(input.draftTitle, 120),
      expectedAccountAlias: sanitizeAccountAlias(input.expectedAccountAlias),
      observedAccountAlias: sanitizeAccountAlias(input.observedAccountAlias),
      targetModel: sanitizeModelName(input.targetModel) ?? "gemini-2.5-pro",
      billingStateLabel: sanitizeDisplayText(input.billingStateLabel, 80),
      handoffReason: sanitizeDisplayText(input.handoffReason, 280),
      riskBlockSummaries: input.riskBlockSummaries.map((s) => sanitizeDisplayText(s, 200)),
      promptText: sanitizeDraftPrompt(input.promptText),
      promptPreview: buildPromptPreview(sanitizeDraftPrompt(input.promptText), 88),
      attachments: input.attachments,
      requiredFields:
        input.requiredFields.length > 0
          ? input.requiredFields.map((f) => sanitizeDisplayText(f, 48))
          : ["characterFeatures", "basePrompt", "variations"],
    });
    assertNoSensitiveLeakage(safeInput);

    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const existing = this.db
        .prepare(
          `SELECT * FROM aistudio_handoff_steps WHERE project_id = ? AND job_id = ? AND step_id = ?`,
        )
        .get(projectId, input.jobId, input.stepId) as StoredHandoffStepRow | undefined;

      if (existing) {
        this.db.exec("COMMIT;");
        return this.mapHandoffRow(existing);
      }

      const handoffRef = `hoff_${crypto.randomBytes(6).toString("hex")}`;
      const expectedVariationCount = Math.max(
        1,
        Math.min(20, Math.floor(input.expectedVariationCount || 4)),
      );

      this.db
        .prepare(
          `INSERT INTO aistudio_handoff_steps (
            handoff_ref, project_id, job_id, step_id, attempt_id, status,
            draft_id, draft_title, expected_account_alias, observed_account_alias,
            target_model, billing_state, billing_state_label, handoff_reason,
            risk_block_summaries_json, prompt_text, prompt_preview, prompt_sha256,
            attachments_json, pure_playground_url, expected_variation_count,
            required_fields_json, import_attempt_count, downstream_trigger_count,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, 'waiting_handoff', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)`,
        )
        .run(
          handoffRef,
          projectId,
          input.jobId,
          input.stepId,
          input.attemptId,
          input.draftId,
          safeInput.draftTitle,
          safeInput.expectedAccountAlias,
          safeInput.observedAccountAlias,
          safeInput.targetModel,
          input.billingState,
          safeInput.billingStateLabel,
          safeInput.handoffReason,
          JSON.stringify(safeInput.riskBlockSummaries),
          safeInput.promptText,
          safeInput.promptPreview,
          input.promptSha256,
          JSON.stringify(safeInput.attachments),
          PURE_PLAYGROUND_URL,
          expectedVariationCount,
          JSON.stringify(safeInput.requiredFields),
          nowIso,
          nowIso,
        );

      this.appendHandoffEventInTx({
        handoffRef,
        projectId,
        jobId: input.jobId,
        stepId: input.stepId,
        outcome: "waiting_handoff_created",
        note: `步骤进入等待网页接手（外发上传 0、自动提交 0、付费 API 回退 0，期望账号 ${safeInput.expectedAccountAlias}，模型 ${safeInput.targetModel}）。`,
        nowIso,
      });

      const created = this.db
        .prepare("SELECT * FROM aistudio_handoff_steps WHERE handoff_ref = ?")
        .get(handoffRef) as unknown as StoredHandoffStepRow;
      this.db.exec("COMMIT;");
      return this.mapHandoffRow(created);
    } catch (error) {
      this.db.exec("ROLLBACK;");
      throw error;
    }
  }

  checkHandoffRefOwnership(rawRef: string): {
    exists: boolean;
    projectId: string | null;
    jobId: string | null;
    stepId: string | null;
  } {
    const handoffRef = validateHandoffRef(rawRef);
    const row = this.db
      .prepare("SELECT project_id, job_id, step_id FROM aistudio_handoff_steps WHERE handoff_ref = ?")
      .get(handoffRef) as { project_id: string; job_id: string; step_id: string } | undefined;
    if (!row) {
      return { exists: false, projectId: null, jobId: null, stepId: null };
    }
    return {
      exists: true,
      projectId: row.project_id,
      jobId: row.job_id,
      stepId: row.step_id,
    };
  }

  getHandoffByRef(rawProjectId: string, rawRef: string): AiStudioHandoffStepView | null {
    const projectId = validateProjectId(rawProjectId);
    const handoffRef = validateHandoffRef(rawRef);
    const row = this.db
      .prepare("SELECT * FROM aistudio_handoff_steps WHERE project_id = ? AND handoff_ref = ?")
      .get(projectId, handoffRef) as StoredHandoffStepRow | undefined;
    return row ? this.mapHandoffRow(row) : null;
  }

  getHandoffByJobStep(
    rawProjectId: string,
    jobId: string,
    stepId: string,
  ): AiStudioHandoffStepView | null {
    const projectId = validateProjectId(rawProjectId);
    const row = this.db
      .prepare(
        "SELECT * FROM aistudio_handoff_steps WHERE project_id = ? AND job_id = ? AND step_id = ?",
      )
      .get(projectId, jobId.trim(), stepId.trim()) as StoredHandoffStepRow | undefined;
    return row ? this.mapHandoffRow(row) : null;
  }

  getValidatedResultForHandoff(
    rawProjectId: string,
    rawRef: string,
  ): AiStudioValidatedAnalysisResult | null {
    const projectId = validateProjectId(rawProjectId);
    const handoffRef = validateHandoffRef(rawRef);
    const row = this.db
      .prepare(
        "SELECT imported_result_json FROM aistudio_handoff_steps WHERE project_id = ? AND handoff_ref = ?",
      )
      .get(projectId, handoffRef) as { imported_result_json: string | null } | undefined;
    if (!row?.imported_result_json) {
      return null;
    }
    try {
      return JSON.parse(row.imported_result_json) as AiStudioValidatedAnalysisResult;
    } catch {
      return null;
    }
  }

  listHandoffs(
    rawProjectId: string,
    filter?: { status?: AiStudioHandoffStepStatus; jobId?: string },
  ): AiStudioHandoffStepView[] {
    const projectId = validateProjectId(rawProjectId);
    const clauses = ["project_id = ?"];
    const params: string[] = [projectId];
    if (filter?.status) {
      clauses.push("status = ?");
      params.push(filter.status);
    }
    if (filter?.jobId) {
      clauses.push("job_id = ?");
      params.push(filter.jobId.trim());
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM aistudio_handoff_steps
         WHERE ${clauses.join(" AND ")}
         ORDER BY updated_at DESC, created_at DESC`,
      )
      .all(...params) as unknown as StoredHandoffStepRow[];
    return rows.map((row) => this.mapHandoffRow(row));
  }

  listHandoffsForJob(rawProjectId: string, jobId: string): AiStudioHandoffStepView[] {
    return this.listHandoffs(rawProjectId, { jobId });
  }

  recordHandoffValidationFailure(
    rawProjectId: string,
    rawRef: string,
    errorMessage: string,
    nowIso = new Date().toISOString(),
  ): AiStudioHandoffStepView | null {
    const projectId = validateProjectId(rawProjectId);
    const handoffRef = validateHandoffRef(rawRef);
    const safeError = sanitizeDisplayText(errorMessage, 280);

    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const existing = this.db
        .prepare("SELECT * FROM aistudio_handoff_steps WHERE project_id = ? AND handoff_ref = ?")
        .get(projectId, handoffRef) as StoredHandoffStepRow | undefined;

      if (!existing) {
        this.db.exec("COMMIT;");
        return null;
      }

      this.db
        .prepare(
          `UPDATE aistudio_handoff_steps
           SET import_attempt_count = import_attempt_count + 1,
               last_validation_error = ?,
               updated_at = ?
           WHERE project_id = ? AND handoff_ref = ?`,
        )
        .run(safeError, nowIso, projectId, handoffRef);

      this.appendHandoffEventInTx({
        handoffRef,
        projectId,
        jobId: existing.job_id,
        stepId: existing.step_id,
        outcome: "validation_rejected",
        note: safeError,
        nowIso,
      });

      const updated = this.db
        .prepare("SELECT * FROM aistudio_handoff_steps WHERE project_id = ? AND handoff_ref = ?")
        .get(projectId, handoffRef) as unknown as StoredHandoffStepRow;
      this.db.exec("COMMIT;");
      return this.mapHandoffRow(updated);
    } catch (error) {
      this.db.exec("ROLLBACK;");
      throw error;
    }
  }

  /**
   * Lists closed AI Studio drafts for a single project (strictly excludes active, open, waiting_handoff,
   * or active/reconciling auto-permit drafts).
   */
  listClosedDraftIds(rawProjectId: string): string[] {
    const projectId = validateProjectId(rawProjectId);
    const state = this.getProjectState(projectId);
    const activeDraftId = state?.activeDraftId ?? null;
    const waitingRows = this.db
      .prepare(
        `SELECT draft_id FROM aistudio_handoff_steps
         WHERE project_id = ? AND status = 'waiting_handoff'`,
      )
      .all(projectId) as Array<{ draft_id: string }>;
    const activePermitRows = this.db
      .prepare(
        `SELECT draft_id FROM aistudio_step_permits
         WHERE project_id = ? AND status IN ('issued', 'pre_upload_verified', 'pre_submit_verified', 'submitting', 'reconciling')`,
      )
      .all(projectId) as Array<{ draft_id: string }>;
    const protectedDraftIds = new Set<string>([
      ...waitingRows.map((r) => r.draft_id),
      ...activePermitRows.map((r) => r.draft_id),
    ]);
    const rows = this.db
      .prepare(
        `SELECT draft_id FROM aistudio_drafts
         WHERE project_id = ? AND view_state = 'closed'
         ORDER BY updated_at ASC, draft_id ASC`,
      )
      .all(projectId) as Array<{ draft_id: string }>;

    return rows
      .map((r) => r.draft_id)
      .filter((id) => id !== activeDraftId && !protectedDraftIds.has(id));
  }

  /**
   * Safely deletes only explicitly previewed closed drafts for a single project.
   * NEVER deletes open/active drafts, drafts tied to waiting_handoff or active/reconciling permits,
   * local model usage counters, or other projects' data.
   */
  deleteClosedDrafts(rawProjectId: string, draftIds: readonly string[]): number {
    const projectId = validateProjectId(rawProjectId);
    if (draftIds.length === 0) {
      return 0;
    }
    const validIds = draftIds.map((id) => validateDraftId(id));
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const state = this.getProjectState(projectId);
      const activeDraftId = state?.activeDraftId ?? null;
      const waitingRows = this.db
        .prepare(
          `SELECT draft_id FROM aistudio_handoff_steps
           WHERE project_id = ? AND status = 'waiting_handoff'`,
        )
        .all(projectId) as Array<{ draft_id: string }>;
      const activePermitRows = this.db
        .prepare(
          `SELECT draft_id FROM aistudio_step_permits
           WHERE project_id = ? AND status IN ('issued', 'pre_upload_verified', 'pre_submit_verified', 'submitting', 'reconciling')`,
        )
        .all(projectId) as Array<{ draft_id: string }>;
      const protectedDraftIds = new Set<string>([
        ...waitingRows.map((r) => r.draft_id),
        ...activePermitRows.map((r) => r.draft_id),
      ]);
      const deleteStmt = this.db.prepare(
        `DELETE FROM aistudio_drafts
         WHERE project_id = ? AND draft_id = ? AND view_state = 'closed'`,
      );
      let deletedCount = 0;
      for (const id of validIds) {
        if (id === activeDraftId || protectedDraftIds.has(id)) {
          continue;
        }
        const info = deleteStmt.run(projectId, id);
        deletedCount += Number(info.changes ?? 0);
      }
      this.db.exec("COMMIT;");
      return deletedCount;
    } catch (error) {
      this.db.exec("ROLLBACK;");
      throw error;
    }
  }

  /**
   * Atomic CAS transition: waiting_handoff -> imported + local_counter increment (+delta) in ONE transaction!
   * Guarantees strict single-execution even on double-click or concurrent duplicate imports:
   *  - Already imported -> returns { alreadyImported: true } with ZERO counter increment & ZERO trigger!
   *  - Cancelled -> throws POLICY_CONFLICT!
   */
  claimHandoffImportAtomic(params: {
    projectId: string;
    handoffRef: string;
    jobId: string;
    stepId: string;
    validatedResult: AiStudioValidatedAnalysisResult;
    resultSummary: string;
    artifactId: string;
    counterDelta?: number;
    dateKey?: string;
    nowIso?: string;
  }): {
    alreadyImported: boolean;
    handoff: AiStudioHandoffStepView;
    validatedResult: AiStudioValidatedAnalysisResult;
    localCounter: AiStudioLocalModelCounter;
  } {
    const projectId = validateProjectId(params.projectId);
    const handoffRef = validateHandoffRef(params.handoffRef);
    const nowIso = params.nowIso ?? new Date().toISOString();
    const dateKey = params.dateKey ?? getLocalDateKey(new Date(nowIso));
    const safeDelta = Math.max(1, Math.floor(params.counterDelta ?? 1));
    assertNoSensitiveLeakage(params.validatedResult);

    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const existing = this.db
        .prepare("SELECT * FROM aistudio_handoff_steps WHERE project_id = ? AND handoff_ref = ?")
        .get(projectId, handoffRef) as StoredHandoffStepRow | undefined;

      if (!existing) {
        throw new HubError({
          code: HUB_ERROR_CODES.HANDOFF_NOT_FOUND,
          message: "当前项目中未找到对应的待接手步骤凭据（严禁跨项目导入）。",
          retryable: false,
          possibleCharge: false,
          nextAction: "请先通过 hub_handoff(list_handoffs) 核对当前项目待接手步骤后再导入。",
        });
      }

      if (existing.job_id !== params.jobId || existing.step_id !== params.stepId) {
        throw new HubError({
          code: HUB_ERROR_CODES.HANDOFF_ATTRIBUTION_MISMATCH,
          message: `接手凭据 ${handoffRef} 与指定的任务/步骤（${params.jobId} / ${params.stepId}）归属不匹配，已拒绝导入。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请核对正确的 jobId、stepId 与 handoffRef 后重试。",
        });
      }

      if (existing.status === "cancelled") {
        throw new HubError({
          code: HUB_ERROR_CODES.POLICY_CONFLICT,
          message: `待接手步骤 ${existing.job_id} / ${existing.step_id} 所属任务已取消，禁止再导入结果或触发下游步骤。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "如需重新分析，请发起新的任务计划。",
        });
      }

      if (existing.status === "imported") {
        this.appendHandoffEventInTx({
          handoffRef,
          projectId,
          jobId: existing.job_id,
          stepId: existing.step_id,
          outcome: "idempotent_replay",
          note: "检测到重复导入请求，已按幂等规则保护：本机计数未重复累加、产物未重复生成、下游步骤仅触发一次。",
          nowIso,
        });
        const existingCounterDate = existing.local_counter_date_key ?? dateKey;
        const counterRow = this.db
          .prepare(
            "SELECT count FROM aistudio_local_counters WHERE project_id = ? AND date_key = ? AND model = ?",
          )
          .get(projectId, existingCounterDate, existing.target_model) as { count: number } | undefined;
        const existingValidated = existing.imported_result_json
          ? (JSON.parse(existing.imported_result_json) as AiStudioValidatedAnalysisResult)
          : params.validatedResult;
        this.db.exec("COMMIT;");
        return {
          alreadyImported: true,
          handoff: this.mapHandoffRow(existing),
          validatedResult: existingValidated,
          localCounter: {
            dateKey: existingCounterDate,
            model: existing.target_model,
            count: counterRow ? Math.max(0, Number(counterRow.count)) : 0,
            source: "local_counter",
            note: "仅反映本机 Hub 今日针对该模型记录的本地次数（含人工网页接手导入），不代表 Google AI Studio 平台总剩余额度。",
          },
        };
      }

      // Transition waiting_handoff -> imported AND increment local counter atomically!
      this.db
        .prepare(
          `INSERT INTO aistudio_local_counters (project_id, date_key, model, count, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(project_id, date_key, model)
           DO UPDATE SET count = count + excluded.count, updated_at = excluded.updated_at`,
        )
        .run(projectId, dateKey, existing.target_model, safeDelta, nowIso);

      const updatedCounterRow = this.db
        .prepare(
          "SELECT count FROM aistudio_local_counters WHERE project_id = ? AND date_key = ? AND model = ?",
        )
        .get(projectId, dateKey, existing.target_model) as { count: number };
      const newCounterValue = Math.max(0, Number(updatedCounterRow.count));

      this.db
        .prepare(
          `UPDATE aistudio_handoff_steps
           SET status = 'imported',
               imported_at = ?,
               imported_artifact_id = ?,
               imported_result_json = ?,
               imported_result_summary = ?,
               imported_result_sha256 = ?,
               import_attempt_count = import_attempt_count + 1,
               last_validation_error = NULL,
               downstream_trigger_count = 1,
               local_counter_date_key = ?,
               local_counter_value_after_import = ?,
               updated_at = ?
           WHERE project_id = ? AND handoff_ref = ? AND status = 'waiting_handoff'`,
        )
        .run(
          nowIso,
          params.artifactId,
          JSON.stringify(params.validatedResult),
          sanitizeDisplayText(params.resultSummary, 240),
          params.validatedResult.resultSha256,
          dateKey,
          newCounterValue,
          nowIso,
          projectId,
          handoffRef,
        );

      this.appendHandoffEventInTx({
        handoffRef,
        projectId,
        jobId: existing.job_id,
        stepId: existing.step_id,
        outcome: "imported_single_trigger",
        note: `人工网页接手结果已通过四重校验并导入（本机计数 local_counter：${existing.target_model} 今日第 ${newCounterValue} 次；下游触发计数 = 1）。`,
        nowIso,
      });

      const updatedRow = this.db
        .prepare("SELECT * FROM aistudio_handoff_steps WHERE project_id = ? AND handoff_ref = ?")
        .get(projectId, handoffRef) as unknown as StoredHandoffStepRow;
      this.db.exec("COMMIT;");

      return {
        alreadyImported: false,
        handoff: this.mapHandoffRow(updatedRow),
        validatedResult: params.validatedResult,
        localCounter: {
          dateKey,
          model: existing.target_model,
          count: newCounterValue,
          source: "local_counter",
          note: "仅反映本机 Hub 今日针对该模型记录的本地次数（含人工网页接手导入），不代表 Google AI Studio 平台总剩余额度。",
        },
      };
    } catch (error) {
      this.db.exec("ROLLBACK;");
      throw error;
    }
  }

  markHandoffCancelled(
    rawProjectId: string,
    jobId: string,
    stepId?: string,
    reason = "用户取消了待接手任务。",
    nowIso = new Date().toISOString(),
  ): number {
    const projectId = validateProjectId(rawProjectId);
    const safeReason = sanitizeDisplayText(reason, 220);

    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const rows = stepId
        ? (this.db
            .prepare(
              `SELECT handoff_ref, step_id FROM aistudio_handoff_steps
               WHERE project_id = ? AND job_id = ? AND step_id = ? AND status = 'waiting_handoff'`,
            )
            .all(projectId, jobId.trim(), stepId.trim()) as Array<{
            handoff_ref: string;
            step_id: string;
          }>)
        : (this.db
            .prepare(
              `SELECT handoff_ref, step_id FROM aistudio_handoff_steps
               WHERE project_id = ? AND job_id = ? AND status = 'waiting_handoff'`,
            )
            .all(projectId, jobId.trim()) as Array<{
            handoff_ref: string;
            step_id: string;
          }>);

      for (const row of rows) {
        this.db
          .prepare(
            `UPDATE aistudio_handoff_steps
             SET status = 'cancelled',
                 last_validation_error = NULL,
                 updated_at = ?
             WHERE project_id = ? AND handoff_ref = ?`,
          )
          .run(nowIso, projectId, row.handoff_ref);

        this.appendHandoffEventInTx({
          handoffRef: row.handoff_ref,
          projectId,
          jobId: jobId.trim(),
          stepId: row.step_id,
          outcome: "cancelled",
          note: `已取消待接手步骤并释放未提交预留：${safeReason}`,
          nowIso,
        });
      }

      this.db.exec("COMMIT;");
      return rows.length;
    } catch (error) {
      this.db.exec("ROLLBACK;");
      throw error;
    }
  }

  private mapStepPermitRow(row: StoredStepPermitRow): AiStudioStepPermitView {
    const boundAttachments = (() => {
      try {
        const parsed = JSON.parse(row.attachments_json);
        return Array.isArray(parsed) ? (parsed as AiStudioBoundAttachmentSpec[]) : [];
      } catch {
        return [];
      }
    })();

    return {
      permitId: row.permit_id,
      projectId: row.project_id,
      jobId: row.job_id,
      stepId: row.step_id,
      attemptId: row.attempt_id,
      draftId: row.draft_id,
      policyVersion: Number(row.policy_version),
      expectedAccountAlias: row.expected_account_alias,
      expectedAccountFingerprint: row.expected_account_fingerprint,
      targetModel: row.target_model,
      boundAttachments,
      attachmentsDigestSha256: row.attachments_digest_sha256,
      maxSubmissions: Number(row.max_submissions),
      consumedSubmissions: Number(row.consumed_submissions),
      status: row.status,
      statusLabel: AI_STUDIO_PERMIT_STATUS_LABELS[row.status] ?? row.status,
      preUploadCheckedAt: row.pre_upload_checked_at,
      preSubmitCheckedAt: row.pre_submit_checked_at,
      submittedAt: row.submitted_at,
      completedAt: row.completed_at,
      remoteSessionRef: row.remote_session_ref,
      fallbackHandoffRef: row.fallback_handoff_ref,
      fallbackReasonCode: row.fallback_reason_code,
      fallbackReason: row.fallback_reason,
      verificationSource: row.verification_source,
      verificationSourceLabel: row.verification_source
        ? AI_STUDIO_VERIFICATION_SOURCE_LABELS[row.verification_source]
        : null,
      executionOrigin: row.execution_origin,
      executionOriginLabel:
        row.execution_origin === "automated"
          ? "自动网页分析"
          : EXECUTION_ORIGIN_LABELS.manual_handoff,
      resultArtifactId: row.result_artifact_id,
      resultSha256: row.result_sha256,
      resultSummary: row.result_summary,
      localCounterDateKey: row.local_counter_date_key,
      localCounterValueAfter:
        row.local_counter_value_after !== null ? Number(row.local_counter_value_after) : null,
      expiresAt: row.expires_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private appendPermitEventInTx(params: {
    permitId: string;
    projectId: string;
    jobId: string;
    stepId: string;
    stage: string;
    outcome: string;
    code?: HubErrorCode | null;
    note: string;
    nowIso: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO aistudio_step_permit_events (
          event_id, permit_id, project_id, job_id, step_id, stage, outcome, code, note, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        `pev_${crypto.randomBytes(6).toString("hex")}`,
        params.permitId,
        params.projectId,
        params.jobId,
        params.stepId,
        sanitizeDisplayText(params.stage, 48),
        sanitizeDisplayText(params.outcome, 48),
        params.code ?? null,
        sanitizeDisplayText(params.note, 280),
        params.nowIso,
      );
  }

  issueStepPermitAtomic(input: IssueStepPermitInput): IssuedStepPermitRecord {
    const projectId = validateProjectId(input.projectId);
    const nowIso = input.nowIso ?? new Date().toISOString();
    const nowMs = Date.parse(nowIso) || Date.now();
    const ttlMs = Math.max(30_000, Math.min(30 * 60_000, Math.floor(input.ttlMs ?? 10 * 60_000)));
    const expiresAt = new Date(nowMs + ttlMs).toISOString();
    const maxSubmissions = Math.max(1, Math.min(1, Math.floor(input.maxSubmissions ?? 1)));

    const safeAlias = sanitizeAccountAlias(input.expectedAccountAlias);
    const safeModel = sanitizeModelName(input.targetModel) ?? "gemini-2.5-pro";
    const safeAttachments = deepSanitizeForOutput(input.boundAttachments);
    assertNoSensitiveLeakage({
      expectedAccountAlias: safeAlias,
      targetModel: safeModel,
      boundAttachments: safeAttachments,
    });

    const permitId = `pmt_${crypto.randomBytes(6).toString("hex")}`;
    const permitNonce = `nonce_${crypto.randomBytes(12).toString("hex")}`;
    const antiDuplicateLockKey = `lock:${projectId}:${input.jobId}:${input.stepId}:${input.attemptId}:${permitNonce}`;

    this.db.exec("BEGIN IMMEDIATE;");
    try {
      // Prevent issuing a second active permit if an attempt already entered submitting/reconciling/completed_verified!
      const blockedExisting = this.db
        .prepare(
          `SELECT permit_id, status FROM aistudio_step_permits
           WHERE project_id = ? AND job_id = ? AND step_id = ?
             AND status IN ('submitting', 'reconciling', 'completed_verified')
           LIMIT 1`,
        )
        .get(projectId, input.jobId, input.stepId) as
        | { permit_id: string; status: AiStudioStepPermitStatus }
        | undefined;

      if (blockedExisting) {
        throw new HubError({
          code:
            blockedExisting.status === "completed_verified"
              ? HUB_ERROR_CODES.POLICY_CONFLICT
              : HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
          message:
            blockedExisting.status === "completed_verified"
              ? `步骤 ${input.stepId} 已通过许可 ${blockedExisting.permit_id} 自动完成，严禁重复签发提交许可。`
              : `步骤 ${input.stepId} 已有许可 ${blockedExisting.permit_id} 处于「${
                  AI_STUDIO_PERMIT_STATUS_LABELS[blockedExisting.status]
                }」状态，严禁再次签发许可或盲目重复提交！`,
          retryable: false,
          possibleCharge: blockedExisting.status !== "completed_verified",
          nextAction:
            blockedExisting.status === "completed_verified"
              ? "请直接读取已归档的分析产物。"
              : "请先在原 Playground 页面核对生成历史或通过 reconcile_auto_result 核清原结果。",
        });
      }

      // Supersede any stale unsubmitted permits for the same step before issuing fresh one-time permit
      this.db
        .prepare(
          `UPDATE aistudio_step_permits
           SET status = 'revoked', updated_at = ?
           WHERE project_id = ? AND job_id = ? AND step_id = ?
             AND status IN ('issued', 'pre_upload_verified', 'pre_submit_verified')`,
        )
        .run(nowIso, projectId, input.jobId, input.stepId);

      this.db
        .prepare(
          `INSERT INTO aistudio_step_permits (
            permit_id, permit_nonce, project_id, job_id, step_id, attempt_id, draft_id,
            policy_version, expected_account_alias, expected_account_fingerprint,
            target_model, attachments_json, attachments_digest_sha256,
            max_submissions, consumed_submissions, anti_duplicate_lock_key,
            status, execution_origin, expires_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'issued', 'automated', ?, ?, ?)`,
        )
        .run(
          permitId,
          permitNonce,
          projectId,
          input.jobId,
          input.stepId,
          input.attemptId,
          input.draftId,
          Math.max(0, Math.floor(input.policyVersion)),
          safeAlias,
          input.expectedAccountFingerprint,
          safeModel,
          JSON.stringify(safeAttachments),
          input.attachmentsDigestSha256,
          maxSubmissions,
          antiDuplicateLockKey,
          expiresAt,
          nowIso,
          nowIso,
        );

      this.appendPermitEventInTx({
        permitId,
        projectId,
        jobId: input.jobId,
        stepId: input.stepId,
        stage: "issue",
        outcome: "issued",
        note: `已签发一次性步骤许可 ${permitId}（绑定账号 ${safeAlias} · 模型 ${safeModel} · 附件 ${safeAttachments.length} 项 · 次数配额 ${maxSubmissions} · 策略 v${input.policyVersion}）。`,
        nowIso,
      });

      const created = this.db
        .prepare("SELECT * FROM aistudio_step_permits WHERE permit_id = ?")
        .get(permitId) as unknown as StoredStepPermitRow;
      this.db.exec("COMMIT;");

      return {
        permit: this.mapStepPermitRow(created),
        permitNonce,
        antiDuplicateLockKey,
      };
    } catch (error) {
      this.db.exec("ROLLBACK;");
      throw error;
    }
  }

  checkStepPermitOwnership(rawPermitId: string): {
    exists: boolean;
    projectId: string | null;
    jobId: string | null;
    stepId: string | null;
  } {
    const permitId = validatePermitId(rawPermitId);
    const row = this.db
      .prepare("SELECT project_id, job_id, step_id FROM aistudio_step_permits WHERE permit_id = ?")
      .get(permitId) as { project_id: string; job_id: string; step_id: string } | undefined;
    if (!row) {
      return { exists: false, projectId: null, jobId: null, stepId: null };
    }
    return {
      exists: true,
      projectId: row.project_id,
      jobId: row.job_id,
      stepId: row.step_id,
    };
  }

  getStoredStepPermitRaw(rawProjectId: string, rawPermitId: string): StoredStepPermitRow | null {
    const projectId = validateProjectId(rawProjectId);
    const permitId = validatePermitId(rawPermitId);
    const row = this.db
      .prepare("SELECT * FROM aistudio_step_permits WHERE project_id = ? AND permit_id = ?")
      .get(projectId, permitId) as StoredStepPermitRow | undefined;
    return row ?? null;
  }

  getStepPermitById(rawProjectId: string, rawPermitId: string): AiStudioStepPermitView | null {
    const row = this.getStoredStepPermitRaw(rawProjectId, rawPermitId);
    return row ? this.mapStepPermitRow(row) : null;
  }

  getLatestStepPermitForJobStep(
    rawProjectId: string,
    jobId: string,
    stepId: string,
  ): AiStudioStepPermitView | null {
    const projectId = validateProjectId(rawProjectId);
    const row = this.db
      .prepare(
        `SELECT * FROM aistudio_step_permits
         WHERE project_id = ? AND job_id = ? AND step_id = ?
         ORDER BY created_at DESC, permit_id DESC
         LIMIT 1`,
      )
      .get(projectId, jobId.trim(), stepId.trim()) as StoredStepPermitRow | undefined;
    return row ? this.mapStepPermitRow(row) : null;
  }

  getStepPermitByAttempt(attemptId: string): AiStudioStepPermitView | null {
    const row = this.db
      .prepare(
        `SELECT * FROM aistudio_step_permits
         WHERE attempt_id = ?
         ORDER BY created_at DESC
         LIMIT 1`,
      )
      .get(attemptId.trim()) as StoredStepPermitRow | undefined;
    return row ? this.mapStepPermitRow(row) : null;
  }

  listStepPermits(
    rawProjectId: string,
    filter?: { status?: AiStudioStepPermitStatus; jobId?: string; limit?: number },
  ): AiStudioStepPermitView[] {
    const projectId = validateProjectId(rawProjectId);
    const clauses = ["project_id = ?"];
    const params: Array<string | number> = [projectId];
    if (filter?.status) {
      clauses.push("status = ?");
      params.push(filter.status);
    }
    if (filter?.jobId) {
      clauses.push("job_id = ?");
      params.push(filter.jobId.trim());
    }
    const limit = Math.max(1, Math.min(50, Math.floor(filter?.limit ?? 20)));
    const rows = this.db
      .prepare(
        `SELECT * FROM aistudio_step_permits
         WHERE ${clauses.join(" AND ")}
         ORDER BY updated_at DESC, created_at DESC
         LIMIT ?`,
      )
      .all(...params, limit) as unknown as StoredStepPermitRow[];
    return rows.map((row) => this.mapStepPermitRow(row));
  }

  listStepPermitsForJob(rawProjectId: string, jobId: string): AiStudioStepPermitView[] {
    return this.listStepPermits(rawProjectId, { jobId, limit: 50 });
  }

  listPermitEvents(rawProjectId: string, rawPermitId: string): StepPermitAuditEventView[] {
    const projectId = validateProjectId(rawProjectId);
    const permitId = validatePermitId(rawPermitId);
    const rows = this.db
      .prepare(
        `SELECT event_id, permit_id, project_id, job_id, step_id, stage, outcome, code, note, created_at
         FROM aistudio_step_permit_events
         WHERE project_id = ? AND permit_id = ?
         ORDER BY created_at ASC, event_id ASC`,
      )
      .all(projectId, permitId) as Array<{
      event_id: string;
      permit_id: string;
      project_id: string;
      job_id: string;
      step_id: string;
      stage: string;
      outcome: string;
      code: HubErrorCode | null;
      note: string;
      created_at: string;
    }>;

    return rows.map((r) => ({
      eventId: r.event_id,
      permitId: r.permit_id,
      projectId: r.project_id,
      jobId: r.job_id,
      stepId: r.step_id,
      stage: r.stage,
      outcome: r.outcome,
      code: r.code,
      note: r.note,
      createdAt: r.created_at,
    }));
  }

  markPermitGateVerifiedAtomic(params: {
    projectId: string;
    permitId: string;
    permitNonce: string;
    stage: "pre_upload" | "pre_submit";
    note: string;
    nowIso?: string;
  }): AiStudioStepPermitView {
    const projectId = validateProjectId(params.projectId);
    const permitId = validatePermitId(params.permitId);
    const nowIso = params.nowIso ?? new Date().toISOString();

    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const row = this.db
        .prepare("SELECT * FROM aistudio_step_permits WHERE project_id = ? AND permit_id = ?")
        .get(projectId, permitId) as StoredStepPermitRow | undefined;

      if (!row) {
        throw new HubError({
          code: HUB_ERROR_CODES.PERMIT_INVALID,
          message: `当前项目中未找到一次性步骤许可 ${permitId}。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请确认许可属于当前项目。",
        });
      }

      if (row.permit_nonce !== params.permitNonce) {
        throw new HubError({
          code: HUB_ERROR_CODES.PERMIT_INVALID,
          message: `一次性步骤许可 ${permitId} 的防重令牌（permitNonce）校验不匹配，已拒绝推进。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请中止自动操作并降级为人工网页接手。",
        });
      }

      if (Date.parse(nowIso) > Date.parse(row.expires_at)) {
        this.db
          .prepare(
            "UPDATE aistudio_step_permits SET status = 'expired', updated_at = ? WHERE permit_id = ?",
          )
          .run(nowIso, permitId);
        this.db.exec("COMMIT;");
        throw new HubError({
          code: HUB_ERROR_CODES.PERMIT_INVALID,
          message: `一次性步骤许可 ${permitId} 已过期，无法继续自动提交。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请降级为人工网页接手或重新签发新的步骤许可。",
        });
      }

      const expectedStatus: AiStudioStepPermitStatus =
        params.stage === "pre_upload" ? "issued" : "pre_upload_verified";
      const nextStatus: AiStudioStepPermitStatus =
        params.stage === "pre_upload" ? "pre_upload_verified" : "pre_submit_verified";

      if (row.status !== expectedStatus) {
        throw new HubError({
          code: HUB_ERROR_CODES.PERMIT_INVALID,
          message: `许可 ${permitId} 当前状态为「${AI_STUDIO_PERMIT_STATUS_LABELS[row.status]}」，不符合 ${params.stage} 复查前置要求（需为 ${AI_STUDIO_PERMIT_STATUS_LABELS[expectedStatus]}）。`,
          retryable: false,
          possibleCharge: row.status === "submitting" || row.status === "reconciling",
          nextAction:
            row.status === "submitting" || row.status === "reconciling"
              ? "请勿重复提交，先在原页面核对历史结果。"
              : "请降级为人工网页接手。",
        });
      }

      if (params.stage === "pre_upload") {
        this.db
          .prepare(
            `UPDATE aistudio_step_permits
             SET status = ?, pre_upload_checked_at = ?, updated_at = ?
             WHERE project_id = ? AND permit_id = ? AND status = 'issued'`,
          )
          .run(nextStatus, nowIso, nowIso, projectId, permitId);
      } else {
        this.db
          .prepare(
            `UPDATE aistudio_step_permits
             SET status = ?, pre_submit_checked_at = ?, updated_at = ?
             WHERE project_id = ? AND permit_id = ? AND status = 'pre_upload_verified'`,
          )
          .run(nextStatus, nowIso, nowIso, projectId, permitId);
      }

      this.appendPermitEventInTx({
        permitId,
        projectId,
        jobId: row.job_id,
        stepId: row.step_id,
        stage: `${params.stage}_check`,
        outcome: "passed",
        note: params.note,
        nowIso,
      });

      const updated = this.db
        .prepare("SELECT * FROM aistudio_step_permits WHERE permit_id = ?")
        .get(permitId) as unknown as StoredStepPermitRow;
      this.db.exec("COMMIT;");
      return this.mapStepPermitRow(updated);
    } catch (error) {
      this.db.exec("ROLLBACK;");
      throw error;
    }
  }



  /**
   * IRREVERSIBLE PRE-CLICK ATOMIC CAS LOCK:
   * Transitions `pre_submit_verified` -> `submitting` and atomically consumes the single-use permit quota (0 -> 1).
   * Guarantees zero duplicate submit clicks even under concurrent replay or double click!
   */
  lockPermitForSubmissionAtomic(params: {
    projectId: string;
    permitId: string;
    permitNonce: string;
    antiDuplicateLockKey?: string;
    remoteSessionRef?: string | null;
    nowIso?: string;
  }): AiStudioStepPermitView {
    const projectId = validateProjectId(params.projectId);
    const permitId = validatePermitId(params.permitId);
    const nowIso = params.nowIso ?? new Date().toISOString();

    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const row = this.db
        .prepare("SELECT * FROM aistudio_step_permits WHERE project_id = ? AND permit_id = ?")
        .get(projectId, permitId) as StoredStepPermitRow | undefined;

      if (!row) {
        throw new HubError({
          code: HUB_ERROR_CODES.PERMIT_INVALID,
          message: `未找到一次性步骤许可 ${permitId}，严禁点击提交。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请中止自动提交并保留本地草稿。",
        });
      }

      if (row.permit_nonce !== params.permitNonce) {
        throw new HubError({
          code: HUB_ERROR_CODES.PERMIT_INVALID,
          message: `一次性步骤许可 ${permitId} 的令牌不匹配，已阻断点击提交（防伪造/防重放）。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "已自动保护并拦截提交，请转人工核对。",
        });
      }

      if (
        params.antiDuplicateLockKey &&
        params.antiDuplicateLockKey !== row.anti_duplicate_lock_key
      ) {
        throw new HubError({
          code: HUB_ERROR_CODES.PERMIT_INVALID,
          message: `一次性步骤许可 ${permitId} 的防重复提交锁键不匹配，已阻断提交。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请转人工交接或重新核验页面。",
        });
      }

      if (Number(row.consumed_submissions) >= Number(row.max_submissions)) {
        throw new HubError({
          code: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
          message: `一次性步骤许可 ${permitId} 已消费（consumed=${row.consumed_submissions}/${row.max_submissions}），防重复锁已硬性拦截二次提交！`,
          retryable: false,
          possibleCharge: true,
          nextAction: "请勿再次点击提交，立即在原 Playground 页面核对生成历史或回读原结果。",
        });
      }

      if (Date.parse(nowIso) > Date.parse(row.expires_at)) {
        this.db
          .prepare("UPDATE aistudio_step_permits SET status = 'expired', updated_at = ? WHERE permit_id = ?")
          .run(nowIso, permitId);
        this.db.exec("COMMIT;");
        throw new HubError({
          code: HUB_ERROR_CODES.PERMIT_INVALID,
          message: `一次性步骤许可 ${permitId} 在提交前已过期，已阻止点击提交。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请转为人工网页接手或重新复查后签发新许可。",
        });
      }

      if (row.status !== "pre_submit_verified") {
        throw new HubError({
          code: HUB_ERROR_CODES.PERMIT_INVALID,
          message: `许可 ${permitId} 尚未通过提交前双阶段复查（当前状态：${AI_STUDIO_PERMIT_STATUS_LABELS[row.status]}），严禁跳过复查直接提交！`,
          retryable: false,
          possibleCharge: false,
          nextAction: "必须先完成上传前（pre_upload）和提交前（pre_submit）双阶段复查。",
        });
      }

      const info = this.db
        .prepare(
          `UPDATE aistudio_step_permits
           SET status = 'submitting',
               consumed_submissions = consumed_submissions + 1,
               submitted_at = ?,
               remote_session_ref = COALESCE(?, remote_session_ref),
               updated_at = ?
           WHERE project_id = ? AND permit_id = ?
             AND status = 'pre_submit_verified'
             AND consumed_submissions < max_submissions`,
        )
        .run(
          nowIso,
          params.remoteSessionRef ? sanitizeDisplayText(params.remoteSessionRef, 120) : null,
          nowIso,
          projectId,
          permitId,
        );

      if (Number(info.changes ?? 0) !== 1) {
        throw new HubError({
          code: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
          message: `防重复提交原子锁竞争失败：许可 ${permitId} 已被并发消费，已拦截重复提交！`,
          retryable: false,
          possibleCharge: true,
          nextAction: "请查询当前任务与原 Playground 页面历史。",
        });
      }

      this.appendPermitEventInTx({
        permitId,
        projectId,
        jobId: row.job_id,
        stepId: row.step_id,
        stage: "submit_locked",
        outcome: "submitting",
        note: `一次性步骤许可 ${permitId} 已原子锁定并消费单次配额（1/${row.max_submissions}），进入提交执行；断线后将转入 reconciling 防盲目重交。`,
        nowIso,
      });

      const updated = this.db
        .prepare("SELECT * FROM aistudio_step_permits WHERE permit_id = ?")
        .get(permitId) as unknown as StoredStepPermitRow;
      this.db.exec("COMMIT;");
      return this.mapStepPermitRow(updated);
    } catch (error) {
      this.db.exec("ROLLBACK;");
      throw error;
    }
  }



  /**
   * Pre-submit safe abort & revoke: transitions unsubmitted permit -> `fallback_handoff`
   * so caller can losslessly downgrade to T13 manual waiting_handoff with submitCount = 0.
   * Refuses if permit has already entered `submitting` or later!
   */
  revokePermitForHandoffFallbackAtomic(params: {
    projectId: string;
    permitId: string;
    code: HubErrorCode;
    reason: string;
    fallbackHandoffRef?: string | null;
    nowIso?: string;
  }): AiStudioStepPermitView {
    const projectId = validateProjectId(params.projectId);
    const permitId = validatePermitId(params.permitId);
    const nowIso = params.nowIso ?? new Date().toISOString();
    const safeReason = sanitizeDisplayText(params.reason, 260);

    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const row = this.db
        .prepare("SELECT * FROM aistudio_step_permits WHERE project_id = ? AND permit_id = ?")
        .get(projectId, permitId) as StoredStepPermitRow | undefined;

      if (!row) {
        throw new HubError({
          code: HUB_ERROR_CODES.PERMIT_INVALID,
          message: `未找到一次性步骤许可 ${permitId}。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请刷新任务状态。",
        });
      }

      if (
        row.status === "submitting" ||
        row.status === "reconciling" ||
        row.status === "completed_verified"
      ) {
        throw new HubError({
          code: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
          message: `许可 ${permitId} 已进入提交/对账/完成阶段（${AI_STUDIO_PERMIT_STATUS_LABELS[row.status]}），严禁降级退回人工待接手以免重复提交！`,
          retryable: false,
          possibleCharge: true,
          nextAction: "请保持待对账状态并在原页面核对历史结果，切勿盲目重复提交。",
        });
      }

      this.db
        .prepare(
          `UPDATE aistudio_step_permits
           SET status = 'fallback_handoff',
               fallback_handoff_ref = COALESCE(?, fallback_handoff_ref),
               fallback_reason_code = ?,
               fallback_reason = ?,
               updated_at = ?
           WHERE project_id = ? AND permit_id = ?`,
        )
        .run(
          params.fallbackHandoffRef ?? null,
          params.code,
          safeReason,
          nowIso,
          projectId,
          permitId,
        );

      this.appendPermitEventInTx({
        permitId,
        projectId,
        jobId: row.job_id,
        stepId: row.step_id,
        stage: "fallback_to_handoff",
        outcome: "fallback_handoff",
        code: params.code,
        note: `提交前安全中止自动操作并作废许可（自动提交 0 次、付费 API 回退 0 次）：${safeReason}`,
        nowIso,
      });

      const updated = this.db
        .prepare("SELECT * FROM aistudio_step_permits WHERE permit_id = ?")
        .get(permitId) as unknown as StoredStepPermitRow;
      this.db.exec("COMMIT;");
      return this.mapStepPermitRow(updated);
    } catch (error) {
      this.db.exec("ROLLBACK;");
      throw error;
    }
  }



  attachFallbackHandoffRef(
    rawProjectId: string,
    rawPermitId: string,
    handoffRef: string,
    nowIso = new Date().toISOString(),
  ): AiStudioStepPermitView | null {
    const projectId = validateProjectId(rawProjectId);
    const permitId = validatePermitId(rawPermitId);
    const validRef = validateHandoffRef(handoffRef);

    this.db.exec("BEGIN IMMEDIATE;");
    try {
      this.db
        .prepare(
          `UPDATE aistudio_step_permits
           SET fallback_handoff_ref = ?, updated_at = ?
           WHERE project_id = ? AND permit_id = ?`,
        )
        .run(validRef, nowIso, projectId, permitId);
      const updated = this.db
        .prepare("SELECT * FROM aistudio_step_permits WHERE project_id = ? AND permit_id = ?")
        .get(projectId, permitId) as StoredStepPermitRow | undefined;
      this.db.exec("COMMIT;");
      return updated ? this.mapStepPermitRow(updated) : null;
    } catch (error) {
      this.db.exec("ROLLBACK;");
      throw error;
    }
  }

  markPermitReconcilingAtomic(params: {
    projectId: string;
    permitId: string;
    code: HubErrorCode;
    reason: string;
    remoteSessionRef?: string | null;
    nowIso?: string;
  }): AiStudioStepPermitView {
    const projectId = validateProjectId(params.projectId);
    const permitId = validatePermitId(params.permitId);
    const nowIso = params.nowIso ?? new Date().toISOString();
    const safeReason = sanitizeDisplayText(params.reason, 260);

    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const row = this.db
        .prepare("SELECT * FROM aistudio_step_permits WHERE project_id = ? AND permit_id = ?")
        .get(projectId, permitId) as StoredStepPermitRow | undefined;

      if (!row) {
        throw new HubError({
          code: HUB_ERROR_CODES.PERMIT_INVALID,
          message: `未找到一次性步骤许可 ${permitId}。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请核对任务状态。",
        });
      }

      if (row.status === "completed_verified") {
        this.db.exec("COMMIT;");
        return this.mapStepPermitRow(row);
      }

      this.db
        .prepare(
          `UPDATE aistudio_step_permits
           SET status = 'reconciling',
               remote_session_ref = COALESCE(?, remote_session_ref),
               fallback_reason_code = ?,
               fallback_reason = ?,
               updated_at = ?
           WHERE project_id = ? AND permit_id = ?`,
        )
        .run(
          params.remoteSessionRef ? sanitizeDisplayText(params.remoteSessionRef, 120) : null,
          params.code,
          safeReason,
          nowIso,
          projectId,
          permitId,
        );

      this.appendPermitEventInTx({
        permitId,
        projectId,
        jobId: row.job_id,
        stepId: row.step_id,
        stage: "submission_unknown_reconciling",
        outcome: "reconciling",
        code: params.code,
        note: safeReason,
        nowIso,
      });

      const updated = this.db
        .prepare("SELECT * FROM aistudio_step_permits WHERE permit_id = ?")
        .get(permitId) as unknown as StoredStepPermitRow;
      this.db.exec("COMMIT;");
      return this.mapStepPermitRow(updated);
    } catch (error) {
      this.db.exec("ROLLBACK;");
      throw error;
    }
  }

  /**
   * V18 (#38): Post-submit disconnect/restart recovery — forces any in-flight `submitting` permit
   * into `reconciling` with SUBMISSION_UNKNOWN so the hub reconciles FIRST instead of re-running
   * or falling back to any paid API.
   */
  recoverSubmittingPermitsToReconciling(nowIso = new Date().toISOString()): number {
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const stuck = this.db
        .prepare(
          "SELECT permit_id, project_id, job_id, step_id FROM aistudio_step_permits WHERE status = 'submitting'",
        )
        .all() as Array<{
        permit_id: string;
        project_id: string;
        job_id: string;
        step_id: string;
      }>;

      if (stuck.length === 0) {
        this.db.exec("COMMIT;");
        return 0;
      }

      const reason =
        "服务重启或连接断开时该步骤处于 submitting 状态（SUBMISSION_UNKNOWN）。严禁盲目重交或回退付费 API，已强制转入 reconciling 优先对账。";
      const updateStmt = this.db.prepare(
        `UPDATE aistudio_step_permits
         SET status = 'reconciling',
             fallback_reason_code = ?,
             fallback_reason = ?,
             updated_at = ?
         WHERE permit_id = ? AND status = 'submitting'`,
      );

      for (const row of stuck) {
        updateStmt.run(HUB_ERROR_CODES.SUBMISSION_UNKNOWN, reason, nowIso, row.permit_id);
        this.appendPermitEventInTx({
          permitId: row.permit_id,
          projectId: row.project_id,
          jobId: row.job_id,
          stepId: row.step_id,
          stage: "restart_reconcile_first",
          outcome: "reconciling",
          code: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
          note: reason,
          nowIso,
        });
      }

      this.db.exec("COMMIT;");
      return stuck.length;
    } catch (error) {
      this.db.exec("ROLLBACK;");
      throw error;
    }
  }



  /**
   * Atomic CAS completion of an automated Playground readback (normal or reconciled):
   * Transitions `submitting` | `reconciling` -> `completed_verified` AND increments `aistudio_local_counters` ONCE.
   * Repeated calls are strictly idempotent (zero duplicate counter increment, zero second downstream trigger).
   */
  completeAutoPermitAtomic(params: {
    projectId: string;
    permitId: string;
    verificationSource: "playground_auto_verified" | "playground_auto_reconciled";
    remoteSessionRef: string | null;
    artifactId: string;
    resultSha256: string;
    resultSummary: string;
    counterDelta?: number;
    dateKey?: string;
    completedAt?: string;
    nowIso?: string;
  }): {
    alreadyCompleted: boolean;
    permit: AiStudioStepPermitView;
    localCounter: AiStudioLocalModelCounter;
  } {
    const projectId = validateProjectId(params.projectId);
    const permitId = validatePermitId(params.permitId);
    const nowIso = params.nowIso ?? new Date().toISOString();
    const completedAt = params.completedAt ?? nowIso;
    const dateKey = params.dateKey ?? getLocalDateKey(new Date(completedAt));
    const safeDelta = Math.max(1, Math.floor(params.counterDelta ?? 1));

    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const row = this.db
        .prepare("SELECT * FROM aistudio_step_permits WHERE project_id = ? AND permit_id = ?")
        .get(projectId, permitId) as StoredStepPermitRow | undefined;

      if (!row) {
        throw new HubError({
          code: HUB_ERROR_CODES.PERMIT_INVALID,
          message: `当前项目中未找到一次性步骤许可 ${permitId}。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请核对许可编号与当前项目。",
        });
      }

      if (row.status === "completed_verified") {
        const existingDate = row.local_counter_date_key ?? dateKey;
        const counterRow = this.db
          .prepare(
            "SELECT count FROM aistudio_local_counters WHERE project_id = ? AND date_key = ? AND model = ?",
          )
          .get(projectId, existingDate, row.target_model) as { count: number } | undefined;
        this.db.exec("COMMIT;");
        return {
          alreadyCompleted: true,
          permit: this.mapStepPermitRow(row),
          localCounter: {
            dateKey: existingDate,
            model: row.target_model,
            count: counterRow ? Math.max(0, Number(counterRow.count)) : 0,
            source: "local_counter",
            note: "仅反映本机 Hub 今日针对该模型记录的本地次数（含自动网页分析与人工接手导入），不代表 Google AI Studio 平台总剩余额度。",
          },
        };
      }

      if (row.status !== "submitting" && row.status !== "reconciling") {
        throw new HubError({
          code: HUB_ERROR_CODES.PERMIT_INVALID,
          message: `许可 ${permitId} 当前状态为「${AI_STUDIO_PERMIT_STATUS_LABELS[row.status]}」，不能直接标记自动回读完成（必须先经提交前复查并获取提交锁）。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请先完成双阶段复查并加锁提交，或使用人工接手导入。",
        });
      }

      // Increment local model counter atomically inside the SAME transaction!
      this.db
        .prepare(
          `INSERT INTO aistudio_local_counters (project_id, date_key, model, count, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(project_id, date_key, model)
           DO UPDATE SET count = count + excluded.count, updated_at = excluded.updated_at`,
        )
        .run(projectId, dateKey, row.target_model, safeDelta, nowIso);

      const updatedCounter = this.db
        .prepare(
          "SELECT count FROM aistudio_local_counters WHERE project_id = ? AND date_key = ? AND model = ?",
        )
        .get(projectId, dateKey, row.target_model) as { count: number };
      const newCount = Math.max(0, Number(updatedCounter.count));

      this.db
        .prepare(
          `UPDATE aistudio_step_permits
           SET status = 'completed_verified',
               completed_at = ?,
               remote_session_ref = COALESCE(?, remote_session_ref),
               verification_source = ?,
               execution_origin = 'automated',
               result_artifact_id = ?,
               result_sha256 = ?,
               result_summary = ?,
               local_counter_date_key = ?,
               local_counter_value_after = ?,
               fallback_reason_code = NULL,
               fallback_reason = NULL,
               updated_at = ?
           WHERE project_id = ? AND permit_id = ? AND status IN ('submitting', 'reconciling')`,
        )
        .run(
          completedAt,
          params.remoteSessionRef ? sanitizeDisplayText(params.remoteSessionRef, 120) : null,
          params.verificationSource,
          params.artifactId,
          params.resultSha256,
          sanitizeDisplayText(params.resultSummary, 240),
          dateKey,
          newCount,
          nowIso,
          projectId,
          permitId,
        );

      this.appendPermitEventInTx({
        permitId,
        projectId,
        jobId: row.job_id,
        stepId: row.step_id,
        stage:
          params.verificationSource === "playground_auto_reconciled"
            ? "reconciled_recovered"
            : "readback_verified",
        outcome: "completed_verified",
        note: `自动网页分析回读校验通过并单次结算（来源：${params.verificationSource} · 本机计数 ${row.target_model} 今日第 ${newCount} 次 · 完成时间 ${completedAt}）。`,
        nowIso,
      });

      const updated = this.db
        .prepare("SELECT * FROM aistudio_step_permits WHERE permit_id = ?")
        .get(permitId) as unknown as StoredStepPermitRow;
      this.db.exec("COMMIT;");

      return {
        alreadyCompleted: false,
        permit: this.mapStepPermitRow(updated),
        localCounter: {
          dateKey,
          model: row.target_model,
          count: newCount,
          source: "local_counter",
          note: "仅反映本机 Hub 今日针对该模型记录的本地次数（含自动网页分析与人工接手导入），不代表 Google AI Studio 平台总剩余额度。",
        },
      };
    } catch (error) {
      this.db.exec("ROLLBACK;");
      throw error;
    }
  }

  /**
   * Lists all local model counters stored for a single project (never reset during cleanup).
   */
  listAllLocalCounters(rawProjectId: string): AiStudioLocalModelCounter[] {
    const projectId = validateProjectId(rawProjectId);
    const rows = this.db
      .prepare(
        `SELECT date_key, model, count FROM aistudio_local_counters
         WHERE project_id = ?
         ORDER BY date_key DESC, model ASC`,
      )
      .all(projectId) as Array<{ date_key: string; model: string; count: number }>;

    return rows.map((row) => ({
      dateKey: row.date_key,
      model: row.model,
      count: Math.max(0, Number(row.count)),
      source: "local_counter",
      note: "仅反映本机 Hub 记录的本地次数（清理历史绝不重置），不代表 Google AI Studio 平台总剩余额度。",
    }));
  }

  /**
   * Internal read-only helper strictly for diagnostics zero-leakage verification.
   * Never serialized or returned directly to callers.
   */
  listRawPromptLeakCheckSamples(): Array<{
    projectId: string;
    draftId: string;
    promptText: string;
    promptPreview: string;
    title: string;
  }> {
    const draftRows = this.db
      .prepare(
        `SELECT project_id, draft_id, prompt_text, prompt_preview, title
         FROM aistudio_drafts`,
      )
      .all() as Array<{
      project_id: string;
      draft_id: string;
      prompt_text: string;
      prompt_preview: string;
      title: string;
    }>;

    const handoffRows = this.db
      .prepare(
        `SELECT project_id, handoff_ref AS draft_id, prompt_text, prompt_preview, draft_title AS title
         FROM aistudio_handoff_steps`,
      )
      .all() as Array<{
      project_id: string;
      draft_id: string;
      prompt_text: string;
      prompt_preview: string;
      title: string;
    }>;

    return [...draftRows, ...handoffRows].map((r) => ({
      projectId: r.project_id,
      draftId: r.draft_id,
      promptText: r.prompt_text,
      promptPreview: r.prompt_preview,
      title: r.title,
    }));
  }

  // ============================================================
  // R20 (#68): Idempotent Member Connection & Session Binding Storage
  // ============================================================

  getMemberConnectionRecord(rawProjectId: string): StoredMemberConnectionRecord | null {
    const projectId = validateProjectId(rawProjectId);
    const row = this.db
      .prepare(
        `SELECT project_id, connector_kind, execution_mode, state,
                bound_tab_id, remote_session_ref, account_alias, expected_account_alias,
                membership_confirmed, billing_confirmed, active_model, verified_page_url,
                last_verified_at, pause_reason, pause_code, updated_at
         FROM aistudio_member_connections
         WHERE project_id = ?`,
      )
      .get(projectId) as
      | {
          project_id: string;
          connector_kind: string;
          execution_mode: string;
          state: string;
          bound_tab_id: string | null;
          remote_session_ref: string | null;
          account_alias: string | null;
          expected_account_alias: string | null;
          membership_confirmed: number;
          billing_confirmed: string;
          active_model: string | null;
          verified_page_url: string | null;
          last_verified_at: string | null;
          pause_reason: string | null;
          pause_code: string | null;
          updated_at: string;
        }
      | undefined;

    if (!row) return null;
    return {
      projectId: row.project_id,
      connectorKind: "native_messaging_ipc",
      executionMode:
        row.execution_mode === "isolated_protocol_harness"
          ? "isolated_protocol_harness"
          : "production",
      state: row.state as AiStudioMemberConnectionState,
      boundTabId: row.bound_tab_id,
      remoteSessionRef: row.remote_session_ref,
      accountAlias: row.account_alias,
      expectedAccountAlias: row.expected_account_alias,
      membershipConfirmed: row.membership_confirmed === 1,
      billingConfirmed:
        row.billing_confirmed === "member_web_free_verified" ||
        row.billing_confirmed === "paid_project_detected"
          ? (row.billing_confirmed as AiStudioMemberBillingConfirmation)
          : "unknown",
      activeModel: row.active_model,
      verifiedPageUrl: row.verified_page_url,
      lastVerifiedAt: row.last_verified_at,
      pauseReason: row.pause_reason,
      pauseCode: row.pause_code,
      updatedAt: row.updated_at,
    };
  }

  upsertMemberConnectionRecord(record: StoredMemberConnectionRecord): StoredMemberConnectionRecord {
    const projectId = validateProjectId(record.projectId);
    const safeAlias = record.accountAlias ? sanitizeAccountAlias(record.accountAlias) : null;
    const safeExpectedAlias = record.expectedAccountAlias
      ? sanitizeAccountAlias(record.expectedAccountAlias)
      : null;
    const safeModel = record.activeModel ? sanitizeModelName(record.activeModel) : null;
    const safeReason = record.pauseReason ? sanitizeDisplayText(record.pauseReason, 320) : null;
    const safePauseCode = record.pauseCode ? sanitizeDisplayText(record.pauseCode, 64) : null;
    const safeTabId = record.boundTabId ? sanitizeDisplayText(record.boundTabId, 96) : null;
    const safeSessionRef = record.remoteSessionRef
      ? sanitizeDisplayText(record.remoteSessionRef, 128)
      : null;
    const safeUrl = record.verifiedPageUrl
      ? sanitizeDisplayText(record.verifiedPageUrl, 240)
      : null;

    const normalized: StoredMemberConnectionRecord = {
      projectId,
      connectorKind: "native_messaging_ipc",
      executionMode:
        record.executionMode === "isolated_protocol_harness"
          ? "isolated_protocol_harness"
          : "production",
      state: record.state,
      boundTabId: safeTabId,
      remoteSessionRef: safeSessionRef,
      accountAlias: safeAlias,
      expectedAccountAlias: safeExpectedAlias,
      membershipConfirmed: Boolean(record.membershipConfirmed),
      billingConfirmed: record.billingConfirmed,
      activeModel: safeModel,
      verifiedPageUrl: safeUrl,
      lastVerifiedAt: record.lastVerifiedAt,
      pauseReason: safeReason,
      pauseCode: safePauseCode,
      updatedAt: record.updatedAt,
    };

    assertNoSensitiveLeakage(normalized);

    this.db
      .prepare(
        `INSERT INTO aistudio_member_connections (
           project_id, connector_kind, execution_mode, state,
           bound_tab_id, remote_session_ref, account_alias, expected_account_alias,
           membership_confirmed, billing_confirmed, active_model, verified_page_url,
           last_verified_at, pause_reason, pause_code, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(project_id) DO UPDATE SET
           connector_kind = excluded.connector_kind,
           execution_mode = excluded.execution_mode,
           state = excluded.state,
           bound_tab_id = excluded.bound_tab_id,
           remote_session_ref = excluded.remote_session_ref,
           account_alias = excluded.account_alias,
           expected_account_alias = excluded.expected_account_alias,
           membership_confirmed = excluded.membership_confirmed,
           billing_confirmed = excluded.billing_confirmed,
           active_model = excluded.active_model,
           verified_page_url = excluded.verified_page_url,
           last_verified_at = excluded.last_verified_at,
           pause_reason = excluded.pause_reason,
           pause_code = excluded.pause_code,
           updated_at = excluded.updated_at`,
      )
      .run(
        normalized.projectId,
        normalized.connectorKind,
        normalized.executionMode,
        normalized.state,
        normalized.boundTabId,
        normalized.remoteSessionRef,
        normalized.accountAlias,
        normalized.expectedAccountAlias,
        normalized.membershipConfirmed ? 1 : 0,
        normalized.billingConfirmed,
        normalized.activeModel,
        normalized.verifiedPageUrl,
        normalized.lastVerifiedAt,
        normalized.pauseReason,
        normalized.pauseCode,
        normalized.updatedAt,
      );

    return normalized;
  }
}

export interface StoredMemberConnectionRecord {
  projectId: string;
  connectorKind: "native_messaging_ipc";
  executionMode: "production" | "isolated_protocol_harness";
  state: AiStudioMemberConnectionState;
  boundTabId: string | null;
  remoteSessionRef: string | null;
  accountAlias: string | null;
  expectedAccountAlias: string | null;
  membershipConfirmed: boolean;
  billingConfirmed: AiStudioMemberBillingConfirmation;
  activeModel: string | null;
  verifiedPageUrl: string | null;
  lastVerifiedAt: string | null;
  pauseReason: string | null;
  pauseCode: string | null;
  updatedAt: string;
}
