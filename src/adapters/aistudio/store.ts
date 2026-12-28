import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  HUB_ERROR_CODES,
  HubError,
  validateProjectId,
  type AiStudioAttachmentManifestItem,
  type AiStudioDraftDetail,
  type AiStudioDraftSummary,
  type AiStudioDraftViewState,
  type AiStudioLocalModelCounter,
} from "../../shared/index.js";
import type { EvaluatedAiStudioObservation } from "./risk-evaluator.js";
import {
  assertNoSensitiveLeakage,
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

  /**
   * Lists closed AI Studio drafts for a single project (strictly excludes active or open drafts).
   */
  listClosedDraftIds(rawProjectId: string): string[] {
    const projectId = validateProjectId(rawProjectId);
    const state = this.getProjectState(projectId);
    const activeDraftId = state?.activeDraftId ?? null;
    const rows = this.db
      .prepare(
        `SELECT draft_id FROM aistudio_drafts
         WHERE project_id = ? AND view_state = 'closed'
         ORDER BY updated_at ASC, draft_id ASC`,
      )
      .all(projectId) as Array<{ draft_id: string }>;

    return rows
      .map((r) => r.draft_id)
      .filter((id) => id !== activeDraftId);
  }

  /**
   * Safely deletes only explicitly previewed closed drafts for a single project.
   * NEVER deletes open/active drafts, local model usage counters, or other projects' data.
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
      const deleteStmt = this.db.prepare(
        `DELETE FROM aistudio_drafts
         WHERE project_id = ? AND draft_id = ? AND view_state = 'closed'`,
      );
      let deletedCount = 0;
      for (const id of validIds) {
        if (id === activeDraftId) {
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
    const rows = this.db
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

    return rows.map((r) => ({
      projectId: r.project_id,
      draftId: r.draft_id,
      promptText: r.prompt_text,
      promptPreview: r.prompt_preview,
      title: r.title,
    }));
  }
}
