import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  EXECUTION_ORIGIN_LABELS,
  HUB_ERROR_CODES,
  HubError,
  METRIC_SOURCE_LABELS,
  sanitizeDisplayText,
  validateProjectId,
  type AiStudioAttachmentManifestItem,
  type AiStudioBillingState,
  type AiStudioDraftDetail,
  type AiStudioDraftSummary,
  type AiStudioDraftViewState,
  type AiStudioHandoffStepStatus,
  type AiStudioHandoffStepView,
  type AiStudioLocalModelCounter,
  type AiStudioValidatedAnalysisResult,
} from "../../shared/index.js";
import type { EvaluatedAiStudioObservation } from "./risk-evaluator.js";
import {
  PURE_PLAYGROUND_URL,
  assertNoSensitiveLeakage,
  assertPurePlaygroundUrl,
  buildPromptPreview,
  deepSanitizeForOutput,
  sanitizeAccountAlias,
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
    `);
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.db.close();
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

  saveDraft(rawProjectId: string, input: SaveDraftRecordInput): AiStudioDraftDetail {
    const projectId = validateProjectId(rawProjectId);
    const title = sanitizeDraftTitle(input.title);
    const targetModel = sanitizeModelName(input.targetModel) ?? "gemini-2.5-pro";
    const promptText = sanitizeDraftPrompt(input.promptText);
    const promptPreview = buildPromptPreview(promptText, 88);
    const promptCharCount = promptText.length;
    const promptSha256 = crypto.createHash("sha256").update(promptText, "utf-8").digest("hex");
    const safeAttachments = deepSanitizeForOutput(input.attachments);

    assertNoSensitiveLeakage({
      title,
      targetModel,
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

      if (requestedDraftId) {
        const existing = this.db
          .prepare("SELECT draft_id, created_at FROM aistudio_drafts WHERE draft_id = ? AND project_id = ?")
          .get(requestedDraftId, projectId) as
          | { draft_id: string; created_at: string }
          | undefined;

        if (!existing) {
          throw new HubError({
            code: HUB_ERROR_CODES.DRAFT_NOT_FOUND,
            message: "当前项目中未找到指定的草稿标识（不支持跨项目访问）。",
            retryable: false,
            possibleCharge: false,
            nextAction: "请留空 draftId 创建新草稿，或从当前项目已保存草稿中选择。",
          });
        }

        draftId = existing.draft_id;
        createdAt = existing.created_at;
        this.db
          .prepare(
            `UPDATE aistudio_drafts
             SET title = ?, target_model = ?, prompt_text = ?, prompt_preview = ?,
                 prompt_char_count = ?, prompt_sha256 = ?, view_state = 'open', updated_at = ?
             WHERE draft_id = ? AND project_id = ?`,
          )
          .run(
            title,
            targetModel,
            promptText,
            promptPreview,
            promptCharCount,
            promptSha256,
            now,
            draftId,
            projectId,
          );
        this.db
          .prepare("DELETE FROM aistudio_draft_attachments WHERE draft_id = ? AND project_id = ?")
          .run(draftId, projectId);
      } else {
        draftId = `draft_${crypto.randomBytes(6).toString("hex")}`;
        this.db
          .prepare(
            `INSERT INTO aistudio_drafts (
               draft_id, project_id, title, target_model, prompt_text, prompt_preview,
               prompt_char_count, prompt_sha256, view_state, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`,
          )
          .run(
            draftId,
            projectId,
            title,
            targetModel,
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

  listDrafts(rawProjectId: string): AiStudioDraftSummary[] {
    const projectId = validateProjectId(rawProjectId);
    const rows = this.db
      .prepare(
        `SELECT draft_id, project_id, title, target_model, prompt_preview,
                prompt_char_count, prompt_sha256, view_state, created_at, updated_at
         FROM aistudio_drafts
         WHERE project_id = ?
         ORDER BY updated_at DESC, draft_id ASC`,
      )
      .all(projectId) as Array<{
      draft_id: string;
      project_id: string;
      title: string;
      target_model: string;
      prompt_preview: string;
      prompt_char_count: number;
      prompt_sha256: string;
      view_state: string;
      created_at: string;
      updated_at: string;
    }>;

    return rows.map((row) => {
      const attachments = this.loadAttachmentsForDraft(projectId, row.draft_id);
      return {
        draftId: row.draft_id,
        projectId: row.project_id,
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
    options: { reopenView?: boolean } = {},
  ): AiStudioDraftDetail | null {
    const projectId = validateProjectId(rawProjectId);
    const draftId = validateDraftId(rawDraftId);

    const row = this.db
      .prepare(
        `SELECT draft_id, project_id, title, target_model, prompt_text, prompt_preview,
                prompt_char_count, prompt_sha256, view_state, created_at, updated_at
         FROM aistudio_drafts
         WHERE draft_id = ? AND project_id = ?`,
      )
      .get(draftId, projectId) as
      | {
          draft_id: string;
          project_id: string;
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
    return {
      draftId: row.draft_id,
      projectId: row.project_id,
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
   * Lists closed AI Studio drafts for a single project (strictly excludes active, open, or waiting_handoff drafts).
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
    const waitingDraftIds = new Set(waitingRows.map((r) => r.draft_id));
    const rows = this.db
      .prepare(
        `SELECT draft_id FROM aistudio_drafts
         WHERE project_id = ? AND view_state = 'closed'
         ORDER BY updated_at ASC, draft_id ASC`,
      )
      .all(projectId) as Array<{ draft_id: string }>;

    return rows
      .map((r) => r.draft_id)
      .filter((id) => id !== activeDraftId && !waitingDraftIds.has(id));
  }

  /**
   * Safely deletes only explicitly previewed closed drafts for a single project.
   * NEVER deletes open/active drafts, drafts tied to waiting_handoff steps, local model usage counters, or other projects' data.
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
      const waitingDraftIds = new Set(waitingRows.map((r) => r.draft_id));
      const deleteStmt = this.db.prepare(
        `DELETE FROM aistudio_drafts
         WHERE project_id = ? AND draft_id = ? AND view_state = 'closed'`,
      );
      let deletedCount = 0;
      for (const id of validIds) {
        if (id === activeDraftId || waitingDraftIds.has(id)) {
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
}
