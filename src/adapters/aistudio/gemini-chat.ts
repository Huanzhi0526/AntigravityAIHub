import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  AI_STUDIO_CHAT_CHANNEL_LABELS,
  AI_STUDIO_CHAT_ORIGIN_LABELS,
  AI_STUDIO_CHAT_TURN_STATUS_LABELS,
  HUB_ERROR_CODES,
  HubError,
  detectSensitivePatterns,
  sanitizeAccountAlias,
  sanitizeDisplayText,
  sanitizeMultilineText,
  validateProjectId,
  type AgentShareBundleView,
  type AiStudioAttachmentManifestItem,
  type AiStudioChatChannelMode,
  type AiStudioChatExecutionOrigin,
  type AiStudioChatModelSpec,
  type AiStudioChatPreSendDisclosure,
  type AiStudioChatSaveReplyResult,
  type AiStudioChatSessionDetail,
  type AiStudioChatSessionSummary,
  type AiStudioChatShareReplyResult,
  type AiStudioChatTurnStatus,
  type AiStudioChatTurnView,
  type AiStudioOverviewDetail,
} from "../../shared/index.js";
import { createAgentShare } from "../../handoff/index.js";
import type { HubDatabase } from "../../storage/index.js";
import { inspectLocalAttachments } from "./attachments.js";
import { assertNoSensitiveLeakage, buildPromptPreview, sanitizeModelName } from "./sanitizer.js";
import type { AiStudioStore } from "./store.js";

// V19 (#39): Explicit per-model input-type & context constraints for Gemini chat
export const GEMINI_CHAT_MODEL_SPECS: Readonly<Record<string, AiStudioChatModelSpec>> = {
  "gemini-2.5-pro": {
    modelId: "gemini-2.5-pro",
    displayName: "Gemini 2.5 Pro",
    allowedExtensions: [
      ".txt",
      ".md",
      ".markdown",
      ".json",
      ".csv",
      ".pdf",
      ".png",
      ".jpg",
      ".jpeg",
      ".webp",
    ],
    allowedMimeTypes: [
      "text/plain",
      "text/markdown",
      "application/json",
      "text/csv",
      "application/pdf",
      "image/png",
      "image/jpeg",
      "image/webp",
    ],
    maxAttachmentsPerTurn: 10,
    maxAttachmentBytes: 20 * 1024 * 1024,
    maxContextTokens: 200_000,
    maxOutputTokens: 8_192,
    supportsImages: true,
    supportsDocuments: true,
    description: "适合复杂多模态推理、长文档连续追问与多图分析。",
  },
  "gemini-2.5-flash": {
    modelId: "gemini-2.5-flash",
    displayName: "Gemini 2.5 Flash",
    allowedExtensions: [
      ".txt",
      ".md",
      ".markdown",
      ".json",
      ".csv",
      ".pdf",
      ".png",
      ".jpg",
      ".jpeg",
      ".webp",
    ],
    allowedMimeTypes: [
      "text/plain",
      "text/markdown",
      "application/json",
      "text/csv",
      "application/pdf",
      "image/png",
      "image/jpeg",
      "image/webp",
    ],
    maxAttachmentsPerTurn: 6,
    maxAttachmentBytes: 10 * 1024 * 1024,
    maxContextTokens: 64_000,
    maxOutputTokens: 8_192,
    supportsImages: true,
    supportsDocuments: true,
    description: "适合快速多轮问答与轻量图文分析，上下文与单次附件上限低于 Pro。",
  },
};

export const GEMINI_CHAT_DEFAULT_MODEL = "gemini-2.5-pro";
const MAX_SYSTEM_INSTRUCTION_CHARS = 8_000;
const MAX_PROMPT_CHARS = 120_000;
const MAX_REPLY_CHARS = 120_000;
const ESTIMATED_TOKENS_PER_IMAGE = 258;
const ESTIMATED_TOKENS_PER_KB_DOC = 180;

const initializedChatDbs = new WeakSet<DatabaseSync>();

interface ChatSessionRow {
  chat_session_id: string;
  project_id: string;
  title: string;
  model_id: string;
  account_alias: string;
  system_instruction: string;
  channel_mode: AiStudioChatChannelMode;
  parent_session_id: string | null;
  forked_at_turn_count: number;
  created_at: string;
  updated_at: string;
}

interface ChatTurnRow {
  turn_id: string;
  chat_session_id: string;
  project_id: string;
  turn_index: number;
  request_key: string;
  role: "user" | "assistant";
  content: string;
  attachments_json: string;
  execution_origin: AiStudioChatExecutionOrigin;
  status: AiStudioChatTurnStatus;
  model_id: string;
  account_alias: string;
  channel_mode: AiStudioChatChannelMode;
  context_turn_count: number;
  context_attachment_count: number;
  estimated_input_tokens: number;
  referenced_turn_ids_json: string;
  remote_message_ref: string | null;
  saved_file_name: string | null;
  saved_sha256: string | null;
  shared_ref: string | null;
  error_code: string | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
}

export interface GeminiChatControlledRequest {
  chatSessionId: string;
  turnId: string;
  requestKey: string;
  modelId: string;
  accountAlias: string;
  systemInstruction: string;
  promptText: string;
  attachments: AiStudioAttachmentManifestItem[];
  priorTurns: Array<{
    turnId: string;
    turnIndex: number;
    role: "user" | "assistant";
    content: string;
    attachmentNames: string[];
  }>;
}

export interface GeminiChatControlledResponse {
  replyText: string;
  remoteMessageRef?: string;
}

export type GeminiChatControlledResponder = (
  req: GeminiChatControlledRequest,
) => Promise<GeminiChatControlledResponse> | GeminiChatControlledResponse;

export function ensureGeminiChatSchema(db: DatabaseSync, options?: { recoverInFlight?: boolean }): void {
  if (initializedChatDbs.has(db)) {
    return;
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS aistudio_chat_sessions (
      chat_session_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      title TEXT NOT NULL,
      model_id TEXT NOT NULL,
      account_alias TEXT NOT NULL,
      system_instruction TEXT NOT NULL DEFAULT '',
      channel_mode TEXT NOT NULL DEFAULT 'local_draft',
      parent_session_id TEXT NULL,
      forked_at_turn_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_aistudio_chat_sessions_project
      ON aistudio_chat_sessions (project_id, updated_at DESC);

    CREATE TABLE IF NOT EXISTS aistudio_chat_turns (
      turn_id TEXT PRIMARY KEY,
      chat_session_id TEXT NOT NULL REFERENCES aistudio_chat_sessions(chat_session_id) ON DELETE CASCADE,
      project_id TEXT NOT NULL,
      turn_index INTEGER NOT NULL,
      request_key TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      attachments_json TEXT NOT NULL DEFAULT '[]',
      execution_origin TEXT NOT NULL,
      status TEXT NOT NULL,
      model_id TEXT NOT NULL,
      account_alias TEXT NOT NULL,
      channel_mode TEXT NOT NULL,
      context_turn_count INTEGER NOT NULL DEFAULT 0,
      context_attachment_count INTEGER NOT NULL DEFAULT 0,
      estimated_input_tokens INTEGER NOT NULL DEFAULT 0,
      referenced_turn_ids_json TEXT NOT NULL DEFAULT '[]',
      remote_message_ref TEXT NULL,
      saved_file_name TEXT NULL,
      saved_sha256 TEXT NULL,
      shared_ref TEXT NULL,
      error_code TEXT NULL,
      error_message TEXT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (chat_session_id, request_key, role)
    );

    CREATE INDEX IF NOT EXISTS idx_aistudio_chat_turns_session
      ON aistudio_chat_turns (chat_session_id, turn_index ASC);

    CREATE INDEX IF NOT EXISTS idx_aistudio_chat_turns_project
      ON aistudio_chat_turns (project_id, created_at DESC);
  `);
  initializedChatDbs.add(db);
  if (options?.recoverInFlight !== false) {
    recoverSubmittingChatTurnsToReconciling(db);
  }
}

export function recoverSubmittingChatTurnsToReconciling(db: DatabaseSync): number {
  const now = new Date().toISOString();
  const res = db
    .prepare(
      `UPDATE aistudio_chat_turns
       SET status = 'reconciling',
           error_code = ?,
           error_message = ?,
           updated_at = ?
       WHERE role = 'user' AND status = 'submitting'`,
    )
    .run(
      HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
      "检测到上次提交期间发生断线或重启，已转入待对账状态（请勿盲目重复提交）。",
      now,
    );
  return Number(res.changes ?? 0);
}

export function getGeminiChatModelSpec(rawModelId?: string | null): AiStudioChatModelSpec {
  const normalized = sanitizeModelName(rawModelId)?.toLowerCase() ?? GEMINI_CHAT_DEFAULT_MODEL;
  const spec = GEMINI_CHAT_MODEL_SPECS[normalized];
  if (!spec) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: `当前多轮对话不支持模型「${sanitizeDisplayText(rawModelId ?? "", 64)}」。可选模型：${Object.keys(GEMINI_CHAT_MODEL_SPECS).join("、")}。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请选择受支持的 Gemini 模型（gemini-2.5-pro 或 gemini-2.5-flash）。",
    });
  }
  return spec;
}

export function listGeminiChatModelSpecs(): AiStudioChatModelSpec[] {
  return Object.values(GEMINI_CHAT_MODEL_SPECS);
}

export function validateChatSessionId(rawId: string): string {
  const trimmed = rawId.trim();
  if (!/^chat_[a-f0-9]{12}$/.test(trimmed)) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "无效的多轮会话编号（chatSessionId）格式。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请从当前项目会话列表中选择有效的 chatSessionId。",
    });
  }
  return trimmed;
}

export function validateChatTurnId(rawId: string): string {
  const trimmed = rawId.trim();
  if (!/^turn_[a-f0-9]{12}$/.test(trimmed)) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "无效的会话轮次编号（turnId）格式。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请选择有效的 assistant 回答 turnId。",
    });
  }
  return trimmed;
}

function estimateTextTokens(text: string): number {
  if (!text) return 0;
  // Conservative bilingual heuristic (~1 token per 2 chars for mixed CN/EN)
  return Math.max(1, Math.ceil(text.length / 2));
}

function estimateAttachmentTokens(att: AiStudioAttachmentManifestItem): number {
  if (att.mimeType.startsWith("image/")) {
    return ESTIMATED_TOKENS_PER_IMAGE;
  }
  const kb = Math.max(1, Math.ceil(att.sizeBytes / 1024));
  return Math.min(20_000, kb * ESTIMATED_TOKENS_PER_KB_DOC);
}

function validateAttachmentsForModel(
  spec: AiStudioChatModelSpec,
  rawPaths: readonly string[] | undefined,
): AiStudioAttachmentManifestItem[] {
  if (!rawPaths || rawPaths.length === 0) {
    return [];
  }
  const cleaned = rawPaths.map((p) => p.trim()).filter(Boolean);
  if (cleaned.length === 0) {
    return [];
  }
  if (cleaned.length > spec.maxAttachmentsPerTurn) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: `${spec.displayName} 单轮最多允许添加 ${spec.maxAttachmentsPerTurn} 个附件（当前 ${cleaned.length} 个）。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请减少本轮附件数量或切换至上下文更大的模型。",
    });
  }

  // Reuse AI Studio strict attachment guard (blocks .env/keys/cookies/traversal/URLs/symlinks to secrets)
  const manifest = inspectLocalAttachments(cleaned);
  const allowedExts = new Set(spec.allowedExtensions.map((e) => e.toLowerCase()));
  const allowedMimes = new Set(spec.allowedMimeTypes.map((m) => m.toLowerCase()));

  for (const att of manifest) {
    const ext = att.extension.toLowerCase();
    const mime = att.mimeType.toLowerCase();
    if (!allowedExts.has(ext) || !allowedMimes.has(mime)) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: `${spec.displayName} 不支持附件类型「${att.fileName}」（${ext} / ${mime}）。允许类型：${spec.allowedExtensions.join("、")}。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请移除不支持的二进制/可执行或未知格式附件，仅添加文本、PDF 或常见图片。",
      });
    }
    if (att.sizeBytes > spec.maxAttachmentBytes) {
      const limitMb = Math.round(spec.maxAttachmentBytes / (1024 * 1024));
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: `附件「${att.fileName}」体积超过 ${spec.displayName} 上限（${limitMb} MiB）。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请压缩该文件后再添加到会话。",
      });
    }
  }
  return manifest;
}

function mapTurnRow(row: ChatTurnRow): AiStudioChatTurnView {
  let attachments: AiStudioAttachmentManifestItem[] = [];
  let referencedTurnIds: string[] = [];
  try {
    attachments = JSON.parse(row.attachments_json) as AiStudioAttachmentManifestItem[];
  } catch {
    attachments = [];
  }
  try {
    referencedTurnIds = JSON.parse(row.referenced_turn_ids_json) as string[];
  } catch {
    referencedTurnIds = [];
  }
  return {
    turnId: row.turn_id,
    chatSessionId: row.chat_session_id,
    turnIndex: row.turn_index,
    requestKey: row.request_key,
    role: row.role,
    content: row.content,
    attachments,
    executionOrigin: row.execution_origin,
    executionOriginLabel: AI_STUDIO_CHAT_ORIGIN_LABELS[row.execution_origin] ?? row.execution_origin,
    status: row.status,
    statusLabel: AI_STUDIO_CHAT_TURN_STATUS_LABELS[row.status] ?? row.status,
    modelId: row.model_id,
    accountAlias: row.account_alias,
    channelMode: row.channel_mode,
    contextTurnCount: row.context_turn_count,
    contextAttachmentCount: row.context_attachment_count,
    estimatedInputTokens: row.estimated_input_tokens,
    referencedTurnIds,
    remoteMessageRef: row.remote_message_ref,
    savedFileName: row.saved_file_name,
    savedSha256: row.saved_sha256,
    sharedRef: row.shared_ref,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function sanitizeSystemInstruction(raw?: string): string {
  if (!raw || !raw.trim()) {
    return "";
  }
  const cleaned = sanitizeMultilineText(raw, MAX_SYSTEM_INSTRUCTION_CHARS);
  if (detectSensitivePatterns(cleaned).length > 0) {
    throw new HubError({
      code: HUB_ERROR_CODES.SENSITIVE_ATTACHMENT_BLOCKED,
      message: "系统指令疑似包含敏感凭据，已阻止保存或发送。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请移除密钥、Cookie 或令牌信息后重试。",
    });
  }
  return cleaned;
}

function sanitizeChatPrompt(raw: string): string {
  const cleaned = sanitizeMultilineText(raw, MAX_PROMPT_CHARS);
  if (!cleaned) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "提问内容不能为空。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请输入问题或追问内容。",
    });
  }
  if (detectSensitivePatterns(cleaned).length > 0) {
    throw new HubError({
      code: HUB_ERROR_CODES.SENSITIVE_ATTACHMENT_BLOCKED,
      message: "提问内容疑似包含敏感凭据，已阻止保存或发送。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请移除密钥、Cookie、令牌或私人路径后重试。",
    });
  }
  return cleaned;
}

function sanitizeRequestKey(raw?: string): string {
  if (!raw || !raw.trim()) {
    return `req_${crypto.randomBytes(6).toString("hex")}`;
  }
  const cleaned = raw.trim().slice(0, 128);
  if (!/^[A-Za-z0-9_.:-]+$/.test(cleaned)) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "requestKey 仅支持字母、数字及 _ . : - 字符。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请使用简洁的幂等键字符串。",
    });
  }
  return cleaned;
}

export interface CreateChatSessionInput {
  projectId: string;
  title?: string;
  modelId?: string;
  accountAlias?: string;
  systemInstruction?: string;
  channelMode?: AiStudioChatChannelMode;
  parentSessionId?: string | null;
  forkedAtTurnCount?: number;
}

export interface PreviewChatTurnInput {
  projectId: string;
  chatSessionId?: string;
  modelId?: string;
  accountAlias?: string;
  systemInstruction?: string;
  promptText: string;
  attachmentPaths?: readonly string[];
  channelMode?: AiStudioChatChannelMode;
}

export interface SendChatTurnInput {
  projectId: string;
  chatSessionId?: string;
  title?: string;
  modelId?: string;
  accountAlias?: string;
  systemInstruction?: string;
  promptText: string;
  attachmentPaths?: readonly string[];
  channelMode?: AiStudioChatChannelMode;
  requestKey?: string;
  forkSession?: boolean;
}

export interface SendChatTurnResult {
  session: AiStudioChatSessionDetail;
  userTurn: AiStudioChatTurnView;
  assistantTurn: AiStudioChatTurnView | null;
  disclosure: AiStudioChatPreSendDisclosure;
  idempotent: boolean;
  forkedFromSessionId: string | null;
  externalUploadCount: number;
  paidApiFallbackCount: 0;
}

export class GeminiChatEngine {
  private readonly store: AiStudioStore;
  private readonly db: DatabaseSync;
  private readonly clock: () => Date;
  private controlledResponder: GeminiChatControlledResponder | null = null;

  constructor(store: AiStudioStore, options?: { clock?: () => Date }) {
    this.store = store;
    this.db = store.getDatabase();
    this.clock = options?.clock ?? (() => new Date());
    ensureGeminiChatSchema(this.db, {
      recoverInFlight: store.dbPath !== ":memory:",
    });
  }

  setControlledResponder(responder: GeminiChatControlledResponder | null): void {
    this.controlledResponder = responder;
  }

  hasControlledResponder(): boolean {
    return this.controlledResponder !== null;
  }

  private resolveAccountAlias(projectId: string, overview: AiStudioOverviewDetail, explicit?: string): string {
    if (explicit && explicit.trim().length > 0) {
      return sanitizeAccountAlias(explicit);
    }
    if (overview.hasObservation && overview.accountAlias && overview.accountAlias !== "未绑定" && overview.accountAlias !== "未知") {
      return sanitizeAccountAlias(overview.accountAlias);
    }
    const stored = this.store.getProjectState(projectId);
    if (stored?.expectedAccountAlias) {
      return sanitizeAccountAlias(stored.expectedAccountAlias);
    }
    return "未绑定";
  }

  private resolveDefaultChannelMode(
    requested: AiStudioChatChannelMode | undefined,
    overview: AiStudioOverviewDetail,
  ): AiStudioChatChannelMode {
    if (requested) {
      return requested;
    }
    if (this.controlledResponder && overview.canProceedToWebSubmit) {
      return "direct_controlled";
    }
    if (
      overview.surfaceVerificationState === "playground_free_verified" ||
      overview.surfaceVerificationState === "specialized_tool_verified"
    ) {
      return "web_handoff";
    }
    return "local_draft";
  }

  private loadSessionRow(projectId: string, chatSessionId: string): ChatSessionRow | null {
    const row = this.db
      .prepare(
        `SELECT * FROM aistudio_chat_sessions WHERE chat_session_id = ? AND project_id = ?`,
      )
      .get(chatSessionId, projectId) as ChatSessionRow | undefined;
    return row ?? null;
  }

  private loadTurnRows(projectId: string, chatSessionId: string): ChatTurnRow[] {
    return this.db
      .prepare(
        `SELECT * FROM aistudio_chat_turns
         WHERE project_id = ? AND chat_session_id = ?
         ORDER BY turn_index ASC, CASE role WHEN 'user' THEN 0 ELSE 1 END ASC`,
      )
      .all(projectId, chatSessionId) as unknown as ChatTurnRow[];
  }

  private buildSessionSummary(row: ChatSessionRow): AiStudioChatSessionSummary {
    const turns = this.loadTurnRows(row.project_id, row.chat_session_id);
    const lastTurn = turns[turns.length - 1];
    return {
      chatSessionId: row.chat_session_id,
      projectId: row.project_id,
      title: row.title,
      modelId: row.model_id,
      accountAlias: row.account_alias,
      systemInstruction: row.system_instruction,
      channelMode: row.channel_mode,
      parentSessionId: row.parent_session_id,
      forkedAtTurnCount: row.forked_at_turn_count,
      turnCount: turns.length,
      lastMessagePreview: lastTurn ? buildPromptPreview(lastTurn.content, 64) : "尚无对话",
      reconcilingTurnCount: turns.filter((t) => t.status === "reconciling").length,
      waitingHandoffTurnCount: turns.filter((t) => t.status === "waiting_handoff").length,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  createSession(
    input: CreateChatSessionInput,
    overview: AiStudioOverviewDetail,
  ): AiStudioChatSessionDetail {
    const projectId = validateProjectId(input.projectId);
    const spec = getGeminiChatModelSpec(input.modelId ?? GEMINI_CHAT_DEFAULT_MODEL);
    const accountAlias = this.resolveAccountAlias(projectId, overview, input.accountAlias);
    const systemInstruction = sanitizeSystemInstruction(input.systemInstruction);
    const channelMode = this.resolveDefaultChannelMode(input.channelMode, overview);
    const title = sanitizeDisplayText(input.title?.trim() || `Gemini 对话 · ${spec.displayName}`, 120);
    const now = this.clock().toISOString();
    const chatSessionId = `chat_${crypto.randomBytes(6).toString("hex")}`;

    this.db
      .prepare(
        `INSERT INTO aistudio_chat_sessions (
          chat_session_id, project_id, title, model_id, account_alias,
          system_instruction, channel_mode, parent_session_id, forked_at_turn_count,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        chatSessionId,
        projectId,
        title,
        spec.modelId,
        accountAlias,
        systemInstruction,
        channelMode,
        input.parentSessionId ?? null,
        Math.max(0, Math.floor(input.forkedAtTurnCount ?? 0)),
        now,
        now,
      );

    const detail: AiStudioChatSessionDetail = {
      chatSessionId,
      projectId,
      title,
      modelId: spec.modelId,
      accountAlias,
      systemInstruction,
      channelMode,
      parentSessionId: input.parentSessionId ?? null,
      forkedAtTurnCount: Math.max(0, Math.floor(input.forkedAtTurnCount ?? 0)),
      turnCount: 0,
      lastMessagePreview: "尚无对话",
      reconcilingTurnCount: 0,
      waitingHandoffTurnCount: 0,
      turns: [],
      createdAt: now,
      updatedAt: now,
    };
    assertNoSensitiveLeakage(detail);
    return detail;
  }

  listSessions(rawProjectId: string, limit = 20): AiStudioChatSessionSummary[] {
    const projectId = validateProjectId(rawProjectId);
    const bounded = Math.max(1, Math.min(50, Math.floor(limit)));
    const rows = this.db
      .prepare(
        `SELECT * FROM aistudio_chat_sessions
         WHERE project_id = ?
         ORDER BY updated_at DESC, chat_session_id DESC
         LIMIT ?`,
      )
      .all(projectId, bounded) as unknown as ChatSessionRow[];
    const summaries = rows.map((row) => this.buildSessionSummary(row));
    assertNoSensitiveLeakage(summaries);
    return summaries;
  }

  getSession(rawProjectId: string, rawChatSessionId: string): AiStudioChatSessionDetail {
    const projectId = validateProjectId(rawProjectId);
    const chatSessionId = validateChatSessionId(rawChatSessionId);
    const row = this.loadSessionRow(projectId, chatSessionId);
    if (!row) {
      throw new HubError({
        code: HUB_ERROR_CODES.DRAFT_NOT_FOUND,
        message: "当前上下文中未找到指定的 Gemini 会话（会话严格隔离，不跨项目读取）。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请先新建会话或从当前会话列表选择。",
      });
    }
    const turns = this.loadTurnRows(projectId, chatSessionId).map(mapTurnRow);
    const summary = this.buildSessionSummary(row);
    const detail: AiStudioChatSessionDetail = {
      ...summary,
      turns,
    };
    assertNoSensitiveLeakage(detail);
    return detail;
  }

  forkSession(
    rawProjectId: string,
    rawChatSessionId: string,
    overrides: {
      modelId?: string;
      accountAlias?: string;
      systemInstruction?: string;
      channelMode?: AiStudioChatChannelMode;
      title?: string;
    },
    overview: AiStudioOverviewDetail,
  ): AiStudioChatSessionDetail {
    const original = this.getSession(rawProjectId, rawChatSessionId);
    const nextModelId = overrides.modelId ?? original.modelId;
    const nextAccountAlias = overrides.accountAlias
      ? sanitizeAccountAlias(overrides.accountAlias)
      : this.resolveAccountAlias(original.projectId, overview, original.accountAlias);
    const nextSystemInstruction =
      overrides.systemInstruction !== undefined
        ? overrides.systemInstruction
        : original.systemInstruction;
    const nextTitle =
      overrides.title?.trim() ||
      `${original.title.slice(0, 80)}（分支 · ${nextModelId}）`;

    // Clean fork preserves the original session untouched and avoids cross-account or mixed-model context leakage.
    return this.createSession(
      {
        projectId: original.projectId,
        title: nextTitle,
        modelId: nextModelId,
        accountAlias: nextAccountAlias,
        systemInstruction: nextSystemInstruction,
        channelMode: overrides.channelMode ?? original.channelMode,
        parentSessionId: original.chatSessionId,
        forkedAtTurnCount: original.turnCount,
      },
      overview,
    );
  }

  previewTurn(
    input: PreviewChatTurnInput,
    overview: AiStudioOverviewDetail,
  ): AiStudioChatPreSendDisclosure {
    const projectId = validateProjectId(input.projectId);
    const existingSession = input.chatSessionId
      ? this.getSession(projectId, input.chatSessionId)
      : null;

    const spec = getGeminiChatModelSpec(
      input.modelId ?? existingSession?.modelId ?? GEMINI_CHAT_DEFAULT_MODEL,
    );
    const accountAlias = this.resolveAccountAlias(
      projectId,
      overview,
      input.accountAlias ?? existingSession?.accountAlias,
    );
    const systemInstruction = sanitizeSystemInstruction(
      input.systemInstruction !== undefined
        ? input.systemInstruction
        : existingSession?.systemInstruction,
    );
    const channelMode = this.resolveDefaultChannelMode(
      input.channelMode ?? existingSession?.channelMode,
      overview,
    );
    const promptText = input.promptText.trim() ? sanitizeChatPrompt(input.promptText) : "";
    const attachedFiles = validateAttachmentsForModel(spec, input.attachmentPaths);

    // Strictly count ONLY prior turns inside THIS exact session (never other sessions!).
    const priorTurns = existingSession ? existingSession.turns : [];
    const priorTokens = priorTurns.reduce(
      (sum, t) =>
        sum +
        estimateTextTokens(t.content) +
        t.attachments.reduce((asum, a) => asum + estimateAttachmentTokens(a), 0),
      0,
    );
    const currentTokens =
      estimateTextTokens(systemInstruction) +
      estimateTextTokens(promptText) +
      attachedFiles.reduce((sum, a) => sum + estimateAttachmentTokens(a), 0);
    const estimatedInputTokens = priorTokens + currentTokens;
    const withinContextLimit = estimatedInputTokens <= spec.maxContextTokens;

    const blockingReasons: string[] = [];
    let contextChangeRequiresFork = false;
    let contextChangeReason: string | null = null;

    if (existingSession && existingSession.turnCount > 0) {
      const requestedAccount = input.accountAlias ? sanitizeAccountAlias(input.accountAlias) : null;
      const liveAccount =
        overview.hasObservation && overview.accountAlias !== "未绑定" && overview.accountAlias !== "未知"
          ? sanitizeAccountAlias(overview.accountAlias)
          : null;

      if (
        (requestedAccount && requestedAccount !== existingSession.accountAlias) ||
        (liveAccount &&
          existingSession.accountAlias !== "未绑定" &&
          liveAccount !== existingSession.accountAlias)
      ) {
        contextChangeRequiresFork = true;
        contextChangeReason = `账号已变化（原会话账号：${existingSession.accountAlias}，当前目标账号：${requestedAccount ?? liveAccount}），为保护旧上下文与隔离隐私，必须新建分支会话。`;
        blockingReasons.push(contextChangeReason);
      } else if (input.modelId && spec.modelId !== existingSession.modelId) {
        contextChangeRequiresFork = true;
        contextChangeReason = `模型已变化（原会话模型：${existingSession.modelId}，新模型：${spec.modelId}），为保护旧上下文，请确认新建分支会话。`;
        blockingReasons.push(contextChangeReason);
      }
    }

    if (!withinContextLimit) {
      blockingReasons.push(
        `预计输入上下文（约 ${estimatedInputTokens} tokens）超出 ${spec.displayName} 上限（${spec.maxContextTokens} tokens）。`,
      );
    }

    if (channelMode === "direct_controlled") {
      if (!this.controlledResponder) {
        blockingReasons.push("未接入经核实的受控直接对话通道（生产默认保持网页接手 / 本地草稿）。");
      }
      if (!overview.canProceedToWebSubmit) {
        blockingReasons.push("当前 AI Studio 计费或身份状态未核实为普通非付费 Playground，已阻止直接发送。");
      }
    }

    const currentCounter = this.store.getLocalCounter(projectId, spec.modelId).count;
    const willIncrementCounter = channelMode === "direct_controlled" && blockingReasons.length === 0;

    const disclosure: AiStudioChatPreSendDisclosure = {
      chatSessionId: existingSession?.chatSessionId ?? null,
      accountAlias,
      modelId: spec.modelId,
      systemInstruction,
      channelMode,
      channelModeLabel: AI_STUDIO_CHAT_CHANNEL_LABELS[channelMode],
      billingStateLabel: overview.billingStateLabel,
      attachedFiles,
      excludedUnselectedNotice: "仅包含上方显式勾选的附件；未选择文件不会读取或发送。",
      otherSessionsExcluded: true,
      priorTurnsIncludedCount: priorTurns.length,
      estimatedInputTokens,
      maxContextTokens: spec.maxContextTokens,
      withinContextLimit,
      localCounterCurrent: currentCounter,
      localCounterProjected: willIncrementCounter ? currentCounter + 1 : currentCounter,
      paidApiFallbackCount: 0,
      externalUploadCount: 0,
      canSendDirectly: channelMode === "direct_controlled" && blockingReasons.length === 0,
      contextChangeRequiresFork,
      contextChangeReason,
      blockingReasons,
    };
    assertNoSensitiveLeakage(disclosure);
    return disclosure;
  }

  async sendTurn(
    input: SendChatTurnInput,
    overview: AiStudioOverviewDetail,
  ): Promise<SendChatTurnResult> {
    const projectId = validateProjectId(input.projectId);
    const requestKey = sanitizeRequestKey(input.requestKey);
    const promptText = sanitizeChatPrompt(input.promptText);

    let session: AiStudioChatSessionDetail;
    let forkedFromSessionId: string | null = null;

    if (input.chatSessionId) {
      session = this.getSession(projectId, input.chatSessionId);
      const spec = getGeminiChatModelSpec(input.modelId ?? session.modelId);
      const requestedAccount = input.accountAlias ? sanitizeAccountAlias(input.accountAlias) : null;
      const liveAccount =
        overview.hasObservation && overview.accountAlias !== "未绑定" && overview.accountAlias !== "未知"
          ? sanitizeAccountAlias(overview.accountAlias)
          : null;
      const accountChanged =
        session.turnCount > 0 &&
        ((requestedAccount !== null && requestedAccount !== session.accountAlias) ||
          (liveAccount !== null &&
            session.accountAlias !== "未绑定" &&
            liveAccount !== session.accountAlias));
      const modelChanged =
        session.turnCount > 0 &&
        input.modelId !== undefined &&
        spec.modelId !== session.modelId;

      // V19 (#39): Idempotency check BEFORE context-change fork so duplicate retry never creates extra forks!
      const existingUserRow = this.db
        .prepare(
          `SELECT * FROM aistudio_chat_turns
           WHERE chat_session_id = ? AND request_key = ? AND role = 'user'`,
        )
        .get(session.chatSessionId, requestKey) as ChatTurnRow | undefined;

      if (existingUserRow) {
        const existingAssistantRow = this.db
          .prepare(
            `SELECT * FROM aistudio_chat_turns
             WHERE chat_session_id = ? AND request_key = ? AND role = 'assistant'`,
          )
          .get(session.chatSessionId, requestKey) as ChatTurnRow | undefined;
        const userTurn = mapTurnRow(existingUserRow);
        const assistantTurn = existingAssistantRow ? mapTurnRow(existingAssistantRow) : null;
        const freshSession = this.getSession(projectId, session.chatSessionId);
        const disclosure = this.previewTurn(
          {
            projectId,
            chatSessionId: freshSession.chatSessionId,
            modelId: freshSession.modelId,
            accountAlias: freshSession.accountAlias,
            systemInstruction: freshSession.systemInstruction,
            promptText: existingUserRow.content,
            channelMode: existingUserRow.channel_mode,
          },
          overview,
        );
        return {
          session: freshSession,
          userTurn,
          assistantTurn,
          disclosure,
          idempotent: true,
          forkedFromSessionId: null,
          externalUploadCount: 0,
          paidApiFallbackCount: 0,
        };
      }

      if (accountChanged) {
        if (!input.forkSession) {
          throw new HubError({
            code: HUB_ERROR_CODES.ACCOUNT_MISMATCH,
            message: `账号已变化（原会话：${session.accountAlias}，目标：${requestedAccount ?? liveAccount}），已保护旧上下文且未发送任何内容。`,
            retryable: false,
            possibleCharge: false,
            nextAction: "请使用 forkSession: true 新建干净分支会话（原会话完整保留）。",
          });
        }
        forkedFromSessionId = session.chatSessionId;
        session = this.forkSession(
          projectId,
          session.chatSessionId,
          {
            modelId: spec.modelId,
            accountAlias: requestedAccount ?? liveAccount ?? session.accountAlias,
            systemInstruction: input.systemInstruction,
            channelMode: input.channelMode,
            title: input.title,
          },
          overview,
        );
      } else if (modelChanged) {
        if (!input.forkSession) {
          throw new HubError({
            code: HUB_ERROR_CODES.CONTEXT_PROTECTION_REQUIRED,
            message: `模型已变化（原会话：${session.modelId}，新模型：${spec.modelId}），已保护旧上下文且未覆盖原会话。`,
            retryable: false,
            possibleCharge: false,
            nextAction: "请显式确认 forkSession: true 新建分支会话（原会话完整保留）。",
          });
        }
        forkedFromSessionId = session.chatSessionId;
        session = this.forkSession(
          projectId,
          session.chatSessionId,
          {
            modelId: spec.modelId,
            accountAlias: session.accountAlias,
            systemInstruction: input.systemInstruction,
            channelMode: input.channelMode,
            title: input.title,
          },
          overview,
        );
      } else if (input.systemInstruction !== undefined && session.turnCount === 0) {
        const cleanedSys = sanitizeSystemInstruction(input.systemInstruction);
        this.db
          .prepare(`UPDATE aistudio_chat_sessions SET system_instruction = ?, updated_at = ? WHERE chat_session_id = ?`)
          .run(cleanedSys, this.clock().toISOString(), session.chatSessionId);
        session = this.getSession(projectId, session.chatSessionId);
      }
    } else {
      session = this.createSession(
        {
          projectId,
          title: input.title,
          modelId: input.modelId ?? GEMINI_CHAT_DEFAULT_MODEL,
          accountAlias: input.accountAlias,
          systemInstruction: input.systemInstruction,
          channelMode: input.channelMode,
        },
        overview,
      );
    }

    const spec = getGeminiChatModelSpec(session.modelId);
    const channelMode = this.resolveDefaultChannelMode(
      input.channelMode ?? session.channelMode,
      overview,
    );
    const attachedFiles = validateAttachmentsForModel(spec, input.attachmentPaths);

    // Strictly load prior turns ONLY from this session (never cross-session!).
    const priorTurns = session.turns;
    const referencedTurnIds = priorTurns.map((t) => t.turnId);
    const contextAttachmentCount = priorTurns.reduce((sum, t) => sum + t.attachments.length, 0);
    const estimatedInputTokens =
      priorTurns.reduce(
        (sum, t) =>
          sum +
          estimateTextTokens(t.content) +
          t.attachments.reduce((asum, a) => asum + estimateAttachmentTokens(a), 0),
        0,
      ) +
      estimateTextTokens(session.systemInstruction) +
      estimateTextTokens(promptText) +
      attachedFiles.reduce((sum, a) => sum + estimateAttachmentTokens(a), 0);

    if (estimatedInputTokens > spec.maxContextTokens) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: `预计输入上下文（约 ${estimatedInputTokens} tokens）超出 ${spec.displayName} 上限（${spec.maxContextTokens} tokens），已阻止发送。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请精简内容、减少附件或新建分支会话切换至更高上下文模型。",
      });
    }

    const disclosure: AiStudioChatPreSendDisclosure = {
      chatSessionId: session.chatSessionId,
      accountAlias: session.accountAlias,
      modelId: spec.modelId,
      systemInstruction: session.systemInstruction,
      channelMode,
      channelModeLabel: AI_STUDIO_CHAT_CHANNEL_LABELS[channelMode],
      billingStateLabel: overview.billingStateLabel,
      attachedFiles,
      excludedUnselectedNotice: "仅包含上方显式勾选的附件；未选择文件不会读取或发送。",
      otherSessionsExcluded: true,
      priorTurnsIncludedCount: priorTurns.length,
      estimatedInputTokens,
      maxContextTokens: spec.maxContextTokens,
      withinContextLimit: true,
      localCounterCurrent: this.store.getLocalCounter(projectId, spec.modelId).count,
      localCounterProjected:
        channelMode === "direct_controlled"
          ? this.store.getLocalCounter(projectId, spec.modelId).count + 1
          : this.store.getLocalCounter(projectId, spec.modelId).count,
      paidApiFallbackCount: 0,
      externalUploadCount: 0,
      canSendDirectly:
        channelMode === "direct_controlled" &&
        this.controlledResponder !== null &&
        overview.canProceedToWebSubmit,
      contextChangeRequiresFork: false,
      contextChangeReason: null,
      blockingReasons: [],
    };

    const nextTurnIndex =
      priorTurns.length > 0 ? Math.max(...priorTurns.map((t) => t.turnIndex)) + 1 : 1;
    const now = this.clock().toISOString();
    const userTurnId = `turn_${crypto.randomBytes(6).toString("hex")}`;

    // Branch 1: Local draft (0 external calls, 0 uploads)
    if (channelMode === "local_draft") {
      this.db
        .prepare(
          `INSERT INTO aistudio_chat_turns (
            turn_id, chat_session_id, project_id, turn_index, request_key, role, content,
            attachments_json, execution_origin, status, model_id, account_alias, channel_mode,
            context_turn_count, context_attachment_count, estimated_input_tokens,
            referenced_turn_ids_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, 'user', ?, ?, 'local_draft', 'draft', ?, ?, 'local_draft', ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          userTurnId,
          session.chatSessionId,
          projectId,
          nextTurnIndex,
          requestKey,
          promptText,
          JSON.stringify(attachedFiles),
          spec.modelId,
          session.accountAlias,
          priorTurns.length,
          contextAttachmentCount,
          estimatedInputTokens,
          JSON.stringify(referencedTurnIds),
          now,
          now,
        );
      this.touchSession(session.chatSessionId, "local_draft", now);
      const updatedSession = this.getSession(projectId, session.chatSessionId);
      const userTurn = updatedSession.turns.find((t) => t.turnId === userTurnId)!;
      return {
        session: updatedSession,
        userTurn,
        assistantTurn: null,
        disclosure,
        idempotent: false,
        forkedFromSessionId,
        externalUploadCount: 0,
        paidApiFallbackCount: 0,
      };
    }

    // Branch 2: Web handoff (0 auto-submits, waits for validated import)
    if (channelMode === "web_handoff") {
      this.db
        .prepare(
          `INSERT INTO aistudio_chat_turns (
            turn_id, chat_session_id, project_id, turn_index, request_key, role, content,
            attachments_json, execution_origin, status, model_id, account_alias, channel_mode,
            context_turn_count, context_attachment_count, estimated_input_tokens,
            referenced_turn_ids_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, 'user', ?, ?, 'web_handoff_import', 'waiting_handoff', ?, ?, 'web_handoff', ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          userTurnId,
          session.chatSessionId,
          projectId,
          nextTurnIndex,
          requestKey,
          promptText,
          JSON.stringify(attachedFiles),
          spec.modelId,
          session.accountAlias,
          priorTurns.length,
          contextAttachmentCount,
          estimatedInputTokens,
          JSON.stringify(referencedTurnIds),
          now,
          now,
        );
      this.touchSession(session.chatSessionId, "web_handoff", now);
      const updatedSession = this.getSession(projectId, session.chatSessionId);
      const userTurn = updatedSession.turns.find((t) => t.turnId === userTurnId)!;
      return {
        session: updatedSession,
        userTurn,
        assistantTurn: null,
        disclosure,
        idempotent: false,
        forkedFromSessionId,
        externalUploadCount: 0,
        paidApiFallbackCount: 0,
      };
    }

    // Branch 3: Controlled direct sidebar chat (strict pre-send gates, zero paid API fallback!)
    if (!this.controlledResponder) {
      throw new HubError({
        code: HUB_ERROR_CODES.AUTO_RUN_UNAVAILABLE,
        message: "当前未接入经核实的受控直接对话通道，严禁伪造直连结果或调用付费 API。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请改用「网页接手」（web_handoff）或「本地草稿」（local_draft）保存当前提问。",
      });
    }
    if (!overview.canProceedToWebSubmit) {
      throw new HubError({
        code: HUB_ERROR_CODES.BILLING_RISK_BLOCKED,
        message: "当前计费或身份状态未核实为普通非付费 Playground，已阻止直接对话发送（付费 API 回退：0）。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请先完成非付费 Playground 核验，或改用「本地草稿」。",
      });
    }

    // Persist `submitting` state BEFORE calling the controlled responder so restart/disconnect never double-submits!
    this.db
      .prepare(
        `INSERT INTO aistudio_chat_turns (
          turn_id, chat_session_id, project_id, turn_index, request_key, role, content,
          attachments_json, execution_origin, status, model_id, account_alias, channel_mode,
          context_turn_count, context_attachment_count, estimated_input_tokens,
          referenced_turn_ids_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'user', ?, ?, 'direct_sidebar_chat', 'submitting', ?, ?, 'direct_controlled', ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        userTurnId,
        session.chatSessionId,
        projectId,
        nextTurnIndex,
        requestKey,
        promptText,
        JSON.stringify(attachedFiles),
        spec.modelId,
        session.accountAlias,
        priorTurns.length,
        contextAttachmentCount,
        estimatedInputTokens,
        JSON.stringify(referencedTurnIds),
        now,
        now,
      );
    this.touchSession(session.chatSessionId, "direct_controlled", now);

    const requestPayload: GeminiChatControlledRequest = {
      chatSessionId: session.chatSessionId,
      turnId: userTurnId,
      requestKey,
      modelId: spec.modelId,
      accountAlias: session.accountAlias,
      systemInstruction: session.systemInstruction,
      promptText,
      attachments: attachedFiles,
      priorTurns: priorTurns.map((t) => ({
        turnId: t.turnId,
        turnIndex: t.turnIndex,
        role: t.role,
        content: t.content,
        attachmentNames: t.attachments.map((a) => a.fileName),
      })),
    };

    try {
      const response = await this.controlledResponder(requestPayload);
      const replyText = sanitizeMultilineText(response.replyText, MAX_REPLY_CHARS);
      if (!replyText) {
        throw new Error("Empty controlled chat reply");
      }
      if (detectSensitivePatterns(replyText).length > 0) {
        throw new HubError({
          code: HUB_ERROR_CODES.SENSITIVE_ATTACHMENT_BLOCKED,
          message: "返回内容命中敏感模式，已拦截并转为待对账。",
          retryable: false,
          possibleCharge: false,
          nextAction: "请检查受控对话返回数据。",
        });
      }
      const doneAt = this.clock().toISOString();
      const assistantTurnId = `turn_${crypto.randomBytes(6).toString("hex")}`;
      const remoteRef = response.remoteMessageRef
        ? sanitizeDisplayText(response.remoteMessageRef, 120)
        : null;

      this.db.exec("BEGIN IMMEDIATE;");
      try {
        this.db
          .prepare(
            `UPDATE aistudio_chat_turns SET status = 'completed', remote_message_ref = ?, updated_at = ? WHERE turn_id = ?`,
          )
          .run(remoteRef, doneAt, userTurnId);
        this.db
          .prepare(
            `INSERT INTO aistudio_chat_turns (
              turn_id, chat_session_id, project_id, turn_index, request_key, role, content,
              attachments_json, execution_origin, status, model_id, account_alias, channel_mode,
              context_turn_count, context_attachment_count, estimated_input_tokens,
              referenced_turn_ids_json, remote_message_ref, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, 'assistant', ?, '[]', 'direct_sidebar_chat', 'completed', ?, ?, 'direct_controlled', ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            assistantTurnId,
            session.chatSessionId,
            projectId,
            nextTurnIndex + 1,
            requestKey,
            replyText,
            spec.modelId,
            session.accountAlias,
            priorTurns.length + 1,
            contextAttachmentCount + attachedFiles.length,
            estimatedInputTokens,
            JSON.stringify([...referencedTurnIds, userTurnId]),
            remoteRef,
            doneAt,
            doneAt,
          );
        this.touchSession(session.chatSessionId, "direct_controlled", doneAt);
        this.db.exec("COMMIT;");
      } catch (err) {
        this.db.exec("ROLLBACK;");
        throw err;
      }

      this.store.incrementLocalCounter(projectId, spec.modelId, 1);
      const updatedSession = this.getSession(projectId, session.chatSessionId);
      const userTurn = updatedSession.turns.find((t) => t.turnId === userTurnId)!;
      const assistantTurn = updatedSession.turns.find((t) => t.turnId === assistantTurnId)!;
      return {
        session: updatedSession,
        userTurn,
        assistantTurn,
        disclosure: {
          ...disclosure,
          externalUploadCount: attachedFiles.length,
        },
        idempotent: false,
        forkedFromSessionId,
        externalUploadCount: attachedFiles.length,
        paidApiFallbackCount: 0,
      };
    } catch (error) {
      const failAt = this.clock().toISOString();
      const errMsg = sanitizeDisplayText(
        error instanceof Error ? error.message : "受控直接对话执行中断",
        240,
      );
      this.db
        .prepare(
          `UPDATE aistudio_chat_turns
           SET status = 'reconciling', error_code = ?, error_message = ?, updated_at = ?
           WHERE turn_id = ?`,
        )
        .run(
          HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
          `发送后连接中断或失败，已转入待对账（请勿重复提交）：${errMsg}`,
          failAt,
          userTurnId,
        );
      this.touchSession(session.chatSessionId, "direct_controlled", failAt);
      const updatedSession = this.getSession(projectId, session.chatSessionId);
      const userTurn = updatedSession.turns.find((t) => t.turnId === userTurnId)!;
      return {
        session: updatedSession,
        userTurn,
        assistantTurn: null,
        disclosure,
        idempotent: false,
        forkedFromSessionId,
        externalUploadCount: attachedFiles.length,
        paidApiFallbackCount: 0,
      };
    }
  }

  importWebHandoffReply(input: {
    projectId: string;
    chatSessionId: string;
    turnId: string;
    replyText: string;
    remoteMessageRef?: string;
  }): {
    session: AiStudioChatSessionDetail;
    userTurn: AiStudioChatTurnView;
    assistantTurn: AiStudioChatTurnView;
    idempotent: boolean;
  } {
    const projectId = validateProjectId(input.projectId);
    const chatSessionId = validateChatSessionId(input.chatSessionId);
    const turnId = validateChatTurnId(input.turnId);
    const session = this.getSession(projectId, chatSessionId);
    const userTurnRow = this.db
      .prepare(
        `SELECT * FROM aistudio_chat_turns
         WHERE turn_id = ? AND chat_session_id = ? AND project_id = ? AND role = 'user'`,
      )
      .get(turnId, chatSessionId, projectId) as ChatTurnRow | undefined;

    if (!userTurnRow) {
      throw new HubError({
        code: HUB_ERROR_CODES.HANDOFF_NOT_FOUND,
        message: "未在当前会话中找到指定的待接手提问轮次。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请核对 chatSessionId 与 turnId 是否属于当前会话。",
      });
    }

    const replyText = sanitizeMultilineText(input.replyText, MAX_REPLY_CHARS);
    if (!replyText) {
      throw new HubError({
        code: HUB_ERROR_CODES.HANDOFF_VALIDATION_FAILED,
        message: "导入的网页回答内容为空。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请粘贴完整的 Gemini 网页回答正文后再导入。",
      });
    }
    if (detectSensitivePatterns(replyText).length > 0) {
      throw new HubError({
        code: HUB_ERROR_CODES.SENSITIVE_ATTACHMENT_BLOCKED,
        message: "导入内容疑似包含敏感凭据，已阻止入库。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请确认仅粘贴回答正文，不含密钥、Cookie 或令牌。",
      });
    }

    // Check idempotent replay for already-imported turn
    const existingAssistant = this.db
      .prepare(
        `SELECT * FROM aistudio_chat_turns
         WHERE chat_session_id = ? AND request_key = ? AND role = 'assistant'`,
      )
      .get(chatSessionId, userTurnRow.request_key) as ChatTurnRow | undefined;

    if (existingAssistant) {
      if (existingAssistant.content === replyText) {
        return {
          session,
          userTurn: mapTurnRow(userTurnRow),
          assistantTurn: mapTurnRow(existingAssistant),
          idempotent: true,
        };
      }
      throw new HubError({
        code: HUB_ERROR_CODES.IDEMPOTENCY_CONFLICT,
        message: "该轮次已导入过其他回答，为防止覆盖已有上下文已拦截重复导入。",
        retryable: false,
        possibleCharge: false,
        nextAction: "如需不同回答，请新建追问轮次或新建分支会话。",
      });
    }

    if (userTurnRow.status !== "waiting_handoff" && userTurnRow.status !== "draft") {
      throw new HubError({
        code: HUB_ERROR_CODES.HANDOFF_VALIDATION_FAILED,
        message: `当前轮次状态为「${userTurnRow.status}」，仅支持为待网页接手或本地草稿轮次导入回答。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请选择状态为 waiting_handoff 的提问轮次。",
      });
    }

    const now = this.clock().toISOString();
    const assistantTurnId = `turn_${crypto.randomBytes(6).toString("hex")}`;
    const remoteRef = input.remoteMessageRef
      ? sanitizeDisplayText(input.remoteMessageRef, 120)
      : null;
    const prevAttachments = (() => {
      try {
        return (JSON.parse(userTurnRow.attachments_json) as AiStudioAttachmentManifestItem[]).length;
      } catch {
        return 0;
      }
    })();
    const prevRefs = (() => {
      try {
        return JSON.parse(userTurnRow.referenced_turn_ids_json) as string[];
      } catch {
        return [];
      }
    })();

    this.db.exec("BEGIN IMMEDIATE;");
    try {
      this.db
        .prepare(
          `UPDATE aistudio_chat_turns
           SET status = 'completed', execution_origin = 'web_handoff_import', remote_message_ref = ?, updated_at = ?
           WHERE turn_id = ?`,
        )
        .run(remoteRef, now, turnId);
      this.db
        .prepare(
          `INSERT INTO aistudio_chat_turns (
            turn_id, chat_session_id, project_id, turn_index, request_key, role, content,
            attachments_json, execution_origin, status, model_id, account_alias, channel_mode,
            context_turn_count, context_attachment_count, estimated_input_tokens,
            referenced_turn_ids_json, remote_message_ref, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, 'assistant', ?, '[]', 'web_handoff_import', 'completed', ?, ?, 'web_handoff', ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          assistantTurnId,
          chatSessionId,
          projectId,
          userTurnRow.turn_index + 1,
          userTurnRow.request_key,
          replyText,
          userTurnRow.model_id,
          userTurnRow.account_alias,
          userTurnRow.context_turn_count + 1,
          userTurnRow.context_attachment_count + prevAttachments,
          userTurnRow.estimated_input_tokens,
          JSON.stringify([...prevRefs, turnId]),
          remoteRef,
          now,
          now,
        );
      this.touchSession(chatSessionId, "web_handoff", now);
      this.db.exec("COMMIT;");
    } catch (err) {
      this.db.exec("ROLLBACK;");
      throw err;
    }

    this.store.incrementLocalCounter(projectId, userTurnRow.model_id, 1);
    const updatedSession = this.getSession(projectId, chatSessionId);
    const userTurn = updatedSession.turns.find((t) => t.turnId === turnId)!;
    const assistantTurn = updatedSession.turns.find((t) => t.turnId === assistantTurnId)!;
    return {
      session: updatedSession,
      userTurn,
      assistantTurn,
      idempotent: false,
    };
  }

  saveReply(input: {
    projectId: string;
    chatSessionId: string;
    turnId: string;
    outputDir: string;
    format?: "md" | "txt";
  }): {
    saved: AiStudioChatSaveReplyResult;
    session: AiStudioChatSessionDetail;
  } {
    const projectId = validateProjectId(input.projectId);
    const chatSessionId = validateChatSessionId(input.chatSessionId);
    const turnId = validateChatTurnId(input.turnId);
    const format: "md" | "txt" = input.format === "txt" ? "txt" : "md";

    const turnRow = this.db
      .prepare(
        `SELECT * FROM aistudio_chat_turns
         WHERE turn_id = ? AND chat_session_id = ? AND project_id = ?`,
      )
      .get(turnId, chatSessionId, projectId) as ChatTurnRow | undefined;

    if (!turnRow || turnRow.role !== "assistant") {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "仅支持保存当前会话中的 Gemini 回答（assistant 消息）。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请选择一条已完成的模型回答。",
      });
    }

    const baseDir = path.resolve(input.outputDir);
    fs.mkdirSync(baseDir, { recursive: true });
    const fileName = `gemini-reply-${turnId}.${format}`;
    const targetPath = path.join(baseDir, fileName);
    const partPath = `${targetPath}.${crypto.randomBytes(4).toString("hex")}.part`;

    const originLabel = AI_STUDIO_CHAT_ORIGIN_LABELS[turnRow.execution_origin] ?? turnRow.execution_origin;
    const fileBody =
      format === "md"
        ? [
            `# Gemini 回答（${turnRow.model_id}）`,
            ``,
            `- 会话编号：\`${chatSessionId}\``,
            `- 轮次编号：\`${turnId}\``,
            `- 执行来源：${originLabel}（\`${turnRow.execution_origin}\`）`,
            `- 账号别名：${turnRow.account_alias}`,
            `- 生成时间：${turnRow.created_at}`,
            ``,
            turnRow.content,
            ``,
          ].join("\n")
        : turnRow.content;

    const bytes = Buffer.from(fileBody, "utf8");
    const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");

    fs.writeFileSync(partPath, bytes);
    fs.renameSync(partPath, targetPath);

    const savedAt = this.clock().toISOString();
    this.db
      .prepare(
        `UPDATE aistudio_chat_turns SET saved_file_name = ?, saved_sha256 = ?, updated_at = ? WHERE turn_id = ?`,
      )
      .run(fileName, sha256, savedAt, turnId);

    const session = this.getSession(projectId, chatSessionId);
    return {
      saved: {
        turnId,
        chatSessionId,
        fileName,
        relativePath: `gemini-chats/${fileName}`,
        sizeBytes: bytes.byteLength,
        sha256,
        savedAt,
      },
      session,
    };
  }

  shareSingleReply(input: {
    hubDb: HubDatabase;
    projectId: string;
    chatSessionId: string;
    turnId: string;
    callerRole: "panel" | "agent";
    purpose?: string;
    targetSummary?: string;
    clock?: () => Date;
  }): {
    shared: AiStudioChatShareReplyResult;
    session: AiStudioChatSessionDetail;
  } {
    const projectId = validateProjectId(input.projectId);
    const chatSessionId = validateChatSessionId(input.chatSessionId);
    const turnId = validateChatTurnId(input.turnId);

    const turnRow = this.db
      .prepare(
        `SELECT * FROM aistudio_chat_turns
         WHERE turn_id = ? AND chat_session_id = ? AND project_id = ?`,
      )
      .get(turnId, chatSessionId, projectId) as ChatTurnRow | undefined;

    if (!turnRow || turnRow.role !== "assistant") {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "仅支持将单条 Gemini 回答（assistant 消息）交给 Agent。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请选择需要共享的单个回答。",
      });
    }

    const originLabel = AI_STUDIO_CHAT_ORIGIN_LABELS[turnRow.execution_origin] ?? turnRow.execution_origin;
    // V08 (#28) integration: share STRICTLY this single reply message (excluding all other turns & sessions!)
    const bundle: AgentShareBundleView = createAgentShare({
      db: input.hubDb,
      projectId,
      callerRole: input.callerRole,
      purpose: input.purpose ?? `仅引用 Gemini 回答 ${turnId}（不含其他对话轮次）`,
      targetSummary: input.targetSummary ?? "当前对话 Agent（单条回答受限引用）",
      messages: [
        {
          messageId: turnRow.turn_id,
          title: `Gemini 回答 · ${turnRow.model_id} · 第 ${turnRow.turn_index} 轮`,
          contentText: turnRow.content,
          originLabel,
        },
      ],
      clock: input.clock ?? this.clock,
    });

    this.db
      .prepare(`UPDATE aistudio_chat_turns SET shared_ref = ?, updated_at = ? WHERE turn_id = ?`)
      .run(bundle.shareRef, this.clock().toISOString(), turnId);

    const session = this.getSession(projectId, chatSessionId);
    return {
      shared: {
        turnId,
        chatSessionId,
        share: bundle,
      },
      session,
    };
  }

  /**
   * R21 (#69): Persist a verified user + assistant turn pair returned from the
   * member-channel IPC transport (with strict idempotency on requestKey and
   * zero paid API fallback).
   */
  recordVerifiedMemberTurnPair(input: {
    projectId: string;
    chatSessionId: string;
    userTurnId: string;
    requestKey: string;
    promptText: string;
    replyText: string;
    attachments: AiStudioAttachmentManifestItem[];
    remoteMessageRef: string;
    modelId: string;
    accountAlias: string;
    systemInstruction?: string;
  }): {
    session: AiStudioChatSessionDetail;
    userTurn: AiStudioChatTurnView;
    assistantTurn: AiStudioChatTurnView;
    idempotent: boolean;
  } {
    const projectId = validateProjectId(input.projectId);
    const chatSessionId = validateChatSessionId(input.chatSessionId);
    const userTurnId = validateChatTurnId(input.userTurnId);
    const requestKey = sanitizeRequestKey(input.requestKey);
    const promptText = sanitizeChatPrompt(input.promptText);
    const replyText = sanitizeMultilineText(input.replyText, MAX_REPLY_CHARS);
    if (!replyText) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "远端本轮新回复为空，已拒绝写入会话记录。",
        retryable: false,
        possibleCharge: true,
        nextAction: "请先通过 remoteSessionRef 回查该轮实际回复。",
      });
    }
    if (detectSensitivePatterns(replyText).length > 0) {
      throw new HubError({
        code: HUB_ERROR_CODES.SENSITIVE_ATTACHMENT_BLOCKED,
        message: "远端回复命中敏感模式，已拦截入库。",
        retryable: false,
        possibleCharge: true,
        nextAction: "请核查远端会话输出是否包含敏感凭据。",
      });
    }

    const existingUser = this.db
      .prepare(
        `SELECT * FROM aistudio_chat_turns
         WHERE chat_session_id = ? AND request_key = ? AND role = 'user'`,
      )
      .get(chatSessionId, requestKey) as ChatTurnRow | undefined;
    const existingAssistant = this.db
      .prepare(
        `SELECT * FROM aistudio_chat_turns
         WHERE chat_session_id = ? AND request_key = ? AND role = 'assistant'`,
      )
      .get(chatSessionId, requestKey) as ChatTurnRow | undefined;
    if (existingUser && existingAssistant) {
      return {
        session: this.getSession(projectId, chatSessionId),
        userTurn: mapTurnRow(existingUser),
        assistantTurn: mapTurnRow(existingAssistant),
        idempotent: true,
      };
    }

    const session = this.getSession(projectId, chatSessionId);
    const priorTurns = session.turns;
    const referencedTurnIds = priorTurns.map((t) => t.turnId);
    const contextAttachmentCount = priorTurns.reduce((sum, t) => sum + t.attachments.length, 0);
    const estimatedInputTokens =
      priorTurns.reduce(
        (sum, t) =>
          sum +
          estimateTextTokens(t.content) +
          t.attachments.reduce((asum, a) => asum + estimateAttachmentTokens(a), 0),
        0,
      ) +
      estimateTextTokens(input.systemInstruction ?? session.systemInstruction) +
      estimateTextTokens(promptText) +
      input.attachments.reduce((sum, a) => sum + estimateAttachmentTokens(a), 0);

    const nextTurnIndex =
      existingUser?.turn_index ??
      (priorTurns.length > 0 ? Math.max(...priorTurns.map((t) => t.turnIndex)) + 1 : 1);
    const now = this.clock().toISOString();
    const safeRemoteRef = sanitizeDisplayText(input.remoteMessageRef, 128);
    const assistantTurnId = `turn_${crypto.randomBytes(6).toString("hex")}`;

    this.db.exec("BEGIN IMMEDIATE;");
    try {
      if (existingUser) {
        this.db
          .prepare(
            `UPDATE aistudio_chat_turns
             SET status = 'completed', remote_message_ref = ?, error_code = NULL, error_message = NULL, updated_at = ?
             WHERE turn_id = ?`,
          )
          .run(safeRemoteRef, now, existingUser.turn_id);
      } else {
        this.db
          .prepare(
            `INSERT INTO aistudio_chat_turns (
              turn_id, chat_session_id, project_id, turn_index, request_key, role, content,
              attachments_json, execution_origin, status, model_id, account_alias, channel_mode,
              context_turn_count, context_attachment_count, estimated_input_tokens,
              referenced_turn_ids_json, remote_message_ref, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, 'user', ?, ?, 'direct_sidebar_chat', 'completed', ?, ?, 'direct_controlled', ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            userTurnId,
            chatSessionId,
            projectId,
            nextTurnIndex,
            requestKey,
            promptText,
            JSON.stringify(input.attachments),
            input.modelId,
            input.accountAlias,
            priorTurns.length,
            contextAttachmentCount,
            estimatedInputTokens,
            JSON.stringify(referencedTurnIds),
            safeRemoteRef,
            now,
            now,
          );
      }

      const effectiveUserId = existingUser?.turn_id ?? userTurnId;
      this.db
        .prepare(
          `INSERT INTO aistudio_chat_turns (
            turn_id, chat_session_id, project_id, turn_index, request_key, role, content,
            attachments_json, execution_origin, status, model_id, account_alias, channel_mode,
            context_turn_count, context_attachment_count, estimated_input_tokens,
            referenced_turn_ids_json, remote_message_ref, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, 'assistant', ?, '[]', 'direct_sidebar_chat', 'completed', ?, ?, 'direct_controlled', ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          assistantTurnId,
          chatSessionId,
          projectId,
          nextTurnIndex + 1,
          requestKey,
          replyText,
          input.modelId,
          input.accountAlias,
          priorTurns.length + 1,
          contextAttachmentCount + input.attachments.length,
          estimatedInputTokens,
          JSON.stringify([...referencedTurnIds, effectiveUserId]),
          safeRemoteRef,
          now,
          now,
        );
      this.touchSession(chatSessionId, "direct_controlled", now);
      this.db.exec("COMMIT;");
    } catch (err) {
      this.db.exec("ROLLBACK;");
      throw err;
    }

    this.store.incrementLocalCounter(projectId, input.modelId, 1);
    const updatedSession = this.getSession(projectId, chatSessionId);
    const effectiveUserId = existingUser?.turn_id ?? userTurnId;
    return {
      session: updatedSession,
      userTurn: updatedSession.turns.find((t) => t.turnId === effectiveUserId)!,
      assistantTurn: updatedSession.turns.find((t) => t.turnId === assistantTurnId)!,
      idempotent: false,
    };
  }

  private touchSession(chatSessionId: string, channelMode: AiStudioChatChannelMode, nowIso: string): void {
    this.db
      .prepare(
        `UPDATE aistudio_chat_sessions SET channel_mode = ?, updated_at = ? WHERE chat_session_id = ?`,
      )
      .run(channelMode, nowIso, chatSessionId);
  }
}
