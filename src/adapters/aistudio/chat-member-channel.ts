import crypto from "node:crypto";
import fs from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import {
  AI_STUDIO_CHAT_MEMBER_STATE_LABELS,
  HUB_ERROR_CODES,
  HubError,
  detectSensitivePatterns,
  sanitizeAccountAlias,
  sanitizeDisplayText,
  sanitizeMultilineText,
  validateProjectId,
  type AgentShareBundleView,
  type AiStudioAttachmentManifestItem,
  type AiStudioChatGateCheckView,
  type AiStudioChatGateStage,
  type AiStudioChatMemberExecuteResult,
  type AiStudioChatMemberOverviewStatus,
  type AiStudioChatMemberReconcileResult,
  type AiStudioChatMemberStopResult,
  type AiStudioChatMemberTurnRecord,
  type AiStudioChatMemberTurnState,
  type AiStudioChatSaveReplyResult,
  type AiStudioChatSessionDetail,
  type AiStudioChatTurnView,
  type SubmissionPhase,
} from "../../shared/index.js";
import type { HubDatabase } from "../../storage/index.js";
import {
  SubmissionGuardLedger,
  assertEligibleForUnsubmittedRetry,
} from "../../worker/submission-guard.js";
import { AI_STUDIO_EXTENSION_REQUESTED_PERMISSIONS } from "./extension-manifest-spec.js";
import {
  GEMINI_CHAT_DEFAULT_MODEL,
  type GeminiChatEngine,
  getGeminiChatModelSpec,
  validateChatSessionId,
  validateChatTurnId,
} from "./gemini-chat.js";
import {
  PROHIBITED_MEMBER_CHANNELS,
  type AiStudioMemberConnector,
  type SessionObservationResponse,
} from "./member-connector.js";
import {
  AI_STUDIO_ALLOWED_HOST_PATTERN,
  type AttachmentChunkPayload,
  encodeAttachmentChunks,
  type PerUserIpcClient,
  validateAiStudioPageUrl,
} from "./native-messaging-protocol.js";
import { assertNoSensitiveLeakage, sanitizeModelName } from "./sanitizer.js";
import type { AiStudioStore } from "./store.js";

// ============================================================
// R21 (#69): AI Studio Gemini 连续对话会员通道执行层
//
// 职责与不变量：
// 1. 复用 R20 `AiStudioMemberConnector.assertReadyForToolExecution`（生产默认 r04_blocked，
//    零虚假发送、零开发者付费 API 回退、零 127.0.0.1 回环测试桥回退）。
// 2. 隔离 Native Messaging IPC（Windows Named Pipe / POSIX Unix Socket）通道下强制执行
//    双阶段复查：pre_upload（上传前）-> 分块 SHA-256 附件传输 -> pre_submit（提交前）。
// 3. 严格本轮增量检测（turnSeq > priorTurnSeq + 新 remoteMessageRef + 匹配 remoteSessionRef），
//    绝不把历史旧回答当作本轮新结果。
// 4. 停止（stop_turn）标注可能消耗与待核对；重开/失联（reconcile_turn）按原 remoteSessionRef
//    回查，未确认前绝不重复发送（复用 R06 SubmissionGuardLedger）。
// 5. 复制、保存与单条回答选择性交接（grantsNewSpendAuth: false / 0，排除所有未选轮次）。
// ============================================================

export const R21_TICKET_ID = "R21-issue-69" as const;

const DOCUMENT_MIME_TYPES = new Set<string>([
  "text/plain",
  "text/markdown",
  "application/json",
  "text/csv",
  "application/pdf",
]);

const MAX_REPLY_CHARS = 120_000;
const initializedMemberChatDbs = new WeakSet<DatabaseSync>();

interface MemberTurnRow {
  turn_id: string;
  chat_session_id: string;
  project_id: string;
  request_key: string;
  remote_session_ref: string | null;
  remote_message_ref: string | null;
  bound_tab_id: string | null;
  prior_turn_seq: number;
  turn_seq: number | null;
  model_id: string;
  account_alias: string;
  system_instruction: string;
  prompt_text: string;
  state: AiStudioChatMemberTurnState;
  submission_phase: SubmissionPhase;
  pre_upload_check_json: string | null;
  pre_submit_check_json: string | null;
  attachment_manifest_json: string;
  uploaded_digests_json: string;
  reply_text: string | null;
  partial_reply_text: string | null;
  stale_reply_rejected_count: number;
  possible_consumption: number;
  stop_requested_at: string | null;
  stop_reason: string | null;
  consumption_check_required: number;
  consumption_check_note: string | null;
  error_code: string | null;
  error_message: string | null;
  evidence_summary: string;
  created_at: string;
  updated_at: string;
}

interface SessionBindingRow {
  chat_session_id: string;
  project_id: string;
  remote_session_ref: string;
  bound_tab_id: string;
  last_turn_seq: number;
  updated_at: string;
}

export function ensureGeminiChatMemberSchema(
  db: DatabaseSync,
  options?: { recoverInFlight?: boolean },
): void {
  if (initializedMemberChatDbs.has(db)) {
    return;
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS aistudio_chat_member_session_bindings (
      chat_session_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      remote_session_ref TEXT NOT NULL,
      bound_tab_id TEXT NOT NULL,
      last_turn_seq INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_aistudio_chat_member_bindings_project
      ON aistudio_chat_member_session_bindings (project_id, updated_at DESC);

    CREATE TABLE IF NOT EXISTS aistudio_chat_member_turns (
      turn_id TEXT PRIMARY KEY,
      chat_session_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      request_key TEXT NOT NULL,
      remote_session_ref TEXT NULL,
      remote_message_ref TEXT NULL,
      bound_tab_id TEXT NULL,
      prior_turn_seq INTEGER NOT NULL DEFAULT 0,
      turn_seq INTEGER NULL,
      model_id TEXT NOT NULL,
      account_alias TEXT NOT NULL,
      system_instruction TEXT NOT NULL DEFAULT '',
      prompt_text TEXT NOT NULL,
      state TEXT NOT NULL,
      submission_phase TEXT NOT NULL DEFAULT 'unsubmitted',
      pre_upload_check_json TEXT NULL,
      pre_submit_check_json TEXT NULL,
      attachment_manifest_json TEXT NOT NULL DEFAULT '[]',
      uploaded_digests_json TEXT NOT NULL DEFAULT '[]',
      reply_text TEXT NULL,
      partial_reply_text TEXT NULL,
      stale_reply_rejected_count INTEGER NOT NULL DEFAULT 0,
      possible_consumption INTEGER NOT NULL DEFAULT 0,
      stop_requested_at TEXT NULL,
      stop_reason TEXT NULL,
      consumption_check_required INTEGER NOT NULL DEFAULT 0,
      consumption_check_note TEXT NULL,
      error_code TEXT NULL,
      error_message TEXT NULL,
      evidence_summary TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (chat_session_id, request_key)
    );

    CREATE INDEX IF NOT EXISTS idx_aistudio_chat_member_turns_session
      ON aistudio_chat_member_turns (chat_session_id, created_at ASC);

    CREATE INDEX IF NOT EXISTS idx_aistudio_chat_member_turns_project
      ON aistudio_chat_member_turns (project_id, updated_at DESC);
  `);
  initializedMemberChatDbs.add(db);
  if (options?.recoverInFlight !== false) {
    recoverUnsettledMemberChatTurns(db);
  }
}

export function recoverUnsettledMemberChatTurns(db: DatabaseSync): number {
  const now = new Date().toISOString();
  const res = db
    .prepare(
      `UPDATE aistudio_chat_member_turns
       SET state = 'outcome_unknown',
           submission_phase = 'outcome_unknown',
           possible_consumption = 1,
           consumption_check_required = 1,
           error_code = ?,
           error_message = ?,
           evidence_summary = ?,
           updated_at = ?
       WHERE state IN ('submitting', 'pre_submit_verified')`,
    )
    .run(
      HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
      "检测到进程或面板重开时存在在途提交，已转为结果未明（禁止重投，请按 remoteSessionRef 回查）。",
      "重开恢复：原提交结果未明，已禁止自动重发；请先执行 reconcileMemberChatTurn 回查原会话。",
      now,
    );
  const uploadRes = db
    .prepare(
      `UPDATE aistudio_chat_member_turns
       SET state = 'failed_before_submit',
           submission_phase = 'unsubmitted',
           error_code = 'UPLOAD_INTERRUPTED_BEFORE_SUBMIT',
           error_message = '检测到重开时附件尚在上传阶段且未进入提交，已安全中止（零发送）。',
           evidence_summary = '重开恢复：上传中断且明确未提交，可安全核对附件后重发。',
           updated_at = ?
       WHERE state IN ('uploading', 'pre_upload_verified')`,
    )
    .run(now);
  return Number(res.changes ?? 0) + Number(uploadRes.changes ?? 0);
}

function parseJsonOrNull<T>(raw: string | null): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function parseJsonArray<T>(raw: string | null): T[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function mapMemberTurnRow(row: MemberTurnRow): AiStudioChatMemberTurnRecord {
  return {
    turnId: row.turn_id,
    chatSessionId: row.chat_session_id,
    projectId: row.project_id,
    requestKey: row.request_key,
    remoteSessionRef: row.remote_session_ref,
    remoteMessageRef: row.remote_message_ref,
    boundTabId: row.bound_tab_id,
    priorTurnSeq: row.prior_turn_seq,
    turnSeq: row.turn_seq,
    modelId: row.model_id,
    accountAlias: row.account_alias,
    systemInstruction: row.system_instruction,
    promptText: row.prompt_text,
    state: row.state,
    stateLabel: AI_STUDIO_CHAT_MEMBER_STATE_LABELS[row.state] ?? row.state,
    submissionPhase: row.submission_phase,
    preUploadCheck: parseJsonOrNull<AiStudioChatGateCheckView>(row.pre_upload_check_json),
    preSubmitCheck: parseJsonOrNull<AiStudioChatGateCheckView>(row.pre_submit_check_json),
    attachmentManifest: parseJsonArray<AiStudioAttachmentManifestItem>(row.attachment_manifest_json),
    uploadedAttachmentDigests: parseJsonArray<string>(row.uploaded_digests_json),
    replyText: row.reply_text,
    partialReplyText: row.partial_reply_text,
    staleReplyRejectedCount: row.stale_reply_rejected_count,
    possibleConsumption: row.possible_consumption === 1,
    stopRequestedAt: row.stop_requested_at,
    stopReason: row.stop_reason,
    consumptionCheckRequired: row.consumption_check_required === 1,
    consumptionCheckNote: row.consumption_check_note,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    evidenceSummary: row.evidence_summary,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function isImageOrDocumentAttachment(att: AiStudioAttachmentManifestItem): boolean {
  const mime = att.mimeType.toLowerCase();
  return mime.startsWith("image/") || DOCUMENT_MIME_TYPES.has(mime);
}

function sanitizeRequestKey(raw?: string): string {
  if (!raw || !raw.trim()) {
    return `r21_${crypto.randomBytes(6).toString("hex")}`;
  }
  const cleaned = raw.trim().slice(0, 128);
  if (!/^[A-Za-z0-9_.:-]+$/.test(cleaned)) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "requestKey 仅支持字母、数字及 _ . : - 字符。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请传入简洁的幂等键。",
    });
  }
  return cleaned;
}

export interface ExecuteMemberChatTurnInput {
  projectId: string;
  chatSessionId?: string;
  title?: string;
  modelId?: string;
  accountAlias?: string;
  systemInstruction?: string;
  promptText: string;
  attachmentPaths?: readonly string[];
  requestKey?: string;
  forkSession?: boolean;
  executionChannel?: string;
  /** 可选：用于 R06 提交前持久化固化与防重门禁的共享 HubDatabase。 */
  hubDb?: HubDatabase;
  /** 可选：关联的任务编号与步骤编号（用于 R06 账本关联）。 */
  jobId?: string;
  stepId?: string;
}

export interface StopMemberChatTurnInput {
  projectId: string;
  chatSessionId: string;
  turnId: string;
  reason?: string;
  hubDb?: HubDatabase;
  jobId?: string;
  stepId?: string;
}

export interface ReconcileMemberChatTurnInput {
  projectId: string;
  chatSessionId: string;
  turnId: string;
  hubDb?: HubDatabase;
  jobId?: string;
  stepId?: string;
}

export interface ShareMemberReplyResult {
  turnId: string;
  chatSessionId: string;
  share: AgentShareBundleView;
  grantsNewSpendAuth: 0;
  excludedUnselectedTurns: true;
  session: AiStudioChatSessionDetail;
}

export interface GeminiChatMemberChannelOptions {
  store: AiStudioStore;
  geminiChat: GeminiChatEngine;
  memberConnector: AiStudioMemberConnector;
  /** 仅隔离 Native Messaging IPC 验证可注入每用户 Named Pipe / Unix Socket 客户端。 */
  ipcClient?: PerUserIpcClient | null;
  /** 可选的共享 HubDatabase（启用 R06 SubmissionGuardLedger 持久化联动）。 */
  hubDb?: HubDatabase | null;
  clock?: () => Date;
}

function evaluateLiveStageObservation(input: {
  stage: AiStudioChatGateStage;
  obs: SessionObservationResponse;
  expectedAccountAlias: string;
  expectedModel: string;
  expectedTabId: string;
  expectedRemoteSessionRef: string;
  attachments: AiStudioAttachmentManifestItem[];
  checkedAt: string;
}): AiStudioChatGateCheckView {
  const { stage, obs, expectedAccountAlias, expectedModel, expectedTabId, expectedRemoteSessionRef, attachments, checkedAt } = input;
  const digests = attachments.map((a) => a.sha256);
  const stageLabel = stage === "pre_upload" ? "上传前（pre_upload）" : "提交前（pre_submit）";

  const fail = (code: string, reason: string, billingConfirmed: AiStudioChatGateCheckView["billingConfirmed"] = "unknown"): AiStudioChatGateCheckView => ({
    stage,
    passed: false,
    checkedAt,
    code,
    reason: `${stageLabel}复查拦截：${reason}`,
    accountAlias: obs.accountAlias ? sanitizeAccountAlias(obs.accountAlias) : null,
    modelId: obs.activeModel ? sanitizeModelName(obs.activeModel) : null,
    billingConfirmed,
    attachmentCount: attachments.length,
    attachmentDigests: digests,
    remoteSessionRef: obs.remoteSessionRef ?? null,
  });

  if (obs.escalationRequested === true) {
    return fail("NM_ESCALATION_REJECTED", "远端请求扩大权限，已 Fail-Closed 拦截。");
  }
  if (obs.requestedPermissions?.some((p) => !(AI_STUDIO_EXTENSION_REQUESTED_PERMISSIONS as readonly string[]).includes(p))) {
    return fail("NM_ESCALATION_REJECTED", "远端请求超出 nativeMessaging 最小权限集合，已拦截。");
  }
  if (obs.requestedOrigins?.some((o) => o !== AI_STUDIO_ALLOWED_HOST_PATTERN)) {
    return fail("CROSS_ORIGIN_REJECTED", "远端请求超出 https://aistudio.google.com/* 域名范围，已拦截。");
  }

  const urlCheck = validateAiStudioPageUrl(obs.pageUrl);
  if (!urlCheck.allowed) {
    return fail("CROSS_DOMAIN_REJECTED", urlCheck.reason);
  }
  if (urlCheck.suspiciousBillingOrKeyPath) {
    return fail("PAID_PROJECT_OR_KEY_DETECTED", "命中计费或 API Key 管理路径，严禁上传或提交。", "paid_project_detected");
  }
  if (obs.tabId !== expectedTabId) {
    return fail("CROSS_TAB_MISMATCH", "当前标签页与已绑定专用标签页不一致，已拦截。");
  }
  if (obs.remoteSessionRef !== expectedRemoteSessionRef) {
    return fail("CROSS_SESSION_MISMATCH", "当前远端会话引用与已绑定会话不一致，已拦截。");
  }
  if (!obs.sessionActive || obs.loginRequired === true) {
    return fail("SESSION_EXPIRED", "登录会话已过期或需重新验证身份，已拦截。");
  }

  const obsAlias = obs.accountAlias ? sanitizeAccountAlias(obs.accountAlias) : null;
  if (!obsAlias || obsAlias !== expectedAccountAlias) {
    return fail(
      HUB_ERROR_CODES.ACCOUNT_MISMATCH,
      `检测到账号切换或未核验（预期 ${expectedAccountAlias}，当前 ${obsAlias ?? "未知"}），已拦截。`,
    );
  }

  if (obs.paidProjectDetected === true || obs.apiKeyDetected === true || obs.billingState === "paid_project_detected") {
    return fail(
      HUB_ERROR_CODES.BILLING_RISK_BLOCKED,
      "检测到付费项目或 API Key（严禁动用开发者付费 API），已立即拦截。",
      "paid_project_detected",
    );
  }

  if (obs.billingState !== "member_web_free_verified" || obs.membershipConfirmed !== true || !obs.billingEvidence?.trim()) {
    return fail(
      HUB_ERROR_CODES.BILLING_RISK_BLOCKED,
      "无法正面确认网页会员免费/日额度计费模式（未见钥匙图标不等于免费），已拦截。",
      obs.billingState ?? "unknown",
    );
  }

  const obsModel = obs.activeModel ? sanitizeModelName(obs.activeModel) : null;
  if (!obsModel || obsModel !== expectedModel) {
    return fail(
      HUB_ERROR_CODES.CONTEXT_PROTECTION_REQUIRED,
      `检测到模型漂移（预期 ${expectedModel}，当前 ${obsModel ?? "未知"}），须重新核验并保护旧上下文。`,
    );
  }

  return {
    stage,
    passed: true,
    checkedAt,
    code: null,
    reason: `${stageLabel}复查通过：授权、账号、模型与会员免费计费均与绑定一致。`,
    accountAlias: obsAlias,
    modelId: obsModel,
    billingConfirmed: "member_web_free_verified",
    attachmentCount: attachments.length,
    attachmentDigests: digests,
    remoteSessionRef: expectedRemoteSessionRef,
  };
}

/**
 * R21 (#69): Gemini 连续对话会员通道执行器。
 * 供 HubService、MCP stdio（Agent 与右栏共用）及后续 R31 (#79) 直接调用。
 */
export class GeminiChatMemberChannel {
  private readonly store: AiStudioStore;
  private readonly db: DatabaseSync;
  private readonly geminiChat: GeminiChatEngine;
  private readonly memberConnector: AiStudioMemberConnector;
  private ipcClient: PerUserIpcClient | null;
  private readonly hubDb: HubDatabase | null;
  private readonly ledger: SubmissionGuardLedger | null;
  private readonly clock: () => Date;

  constructor(options: GeminiChatMemberChannelOptions) {
    this.store = options.store;
    this.db = options.store.getDatabase();
    this.geminiChat = options.geminiChat;
    this.memberConnector = options.memberConnector;
    this.ipcClient = options.ipcClient ?? null;
    this.hubDb = options.hubDb ?? null;
    this.ledger = this.hubDb ? new SubmissionGuardLedger(this.hubDb) : null;
    this.clock = options.clock ?? (() => new Date());

    if (this.ipcClient && this.ipcClient.isTcpOrHttp !== false) {
      throw new Error("R21 会员对话 IPC 客户端严禁使用 HTTP/TCP 或回环测试桥。");
    }

    ensureGeminiChatMemberSchema(this.db, {
      recoverInFlight: this.store.dbPath !== ":memory:",
    });
  }

  setIpcClient(client: PerUserIpcClient | null): void {
    if (client && client.isTcpOrHttp !== false) {
      throw new Error("R21 会员对话 IPC 客户端严禁使用 HTTP/TCP 或回环测试桥。");
    }
    this.ipcClient = client;
  }

  private resolveLedger(overrideHubDb?: HubDatabase): SubmissionGuardLedger | null {
    if (overrideHubDb) {
      return new SubmissionGuardLedger(overrideHubDb);
    }
    return this.ledger;
  }

  private getSessionBinding(chatSessionId: string): SessionBindingRow | null {
    const row = this.db
      .prepare(`SELECT * FROM aistudio_chat_member_session_bindings WHERE chat_session_id = ?`)
      .get(chatSessionId) as SessionBindingRow | undefined;
    return row ?? null;
  }

  private upsertSessionBinding(input: {
    chatSessionId: string;
    projectId: string;
    remoteSessionRef: string;
    boundTabId: string;
    lastTurnSeq: number;
  }): void {
    this.db
      .prepare(
        `INSERT INTO aistudio_chat_member_session_bindings (
           chat_session_id, project_id, remote_session_ref, bound_tab_id, last_turn_seq, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(chat_session_id) DO UPDATE SET
           remote_session_ref = excluded.remote_session_ref,
           bound_tab_id = excluded.bound_tab_id,
           last_turn_seq = MAX(aistudio_chat_member_session_bindings.last_turn_seq, excluded.last_turn_seq),
           updated_at = excluded.updated_at`,
      )
      .run(
        input.chatSessionId,
        input.projectId,
        input.remoteSessionRef,
        input.boundTabId,
        input.lastTurnSeq,
        this.clock().toISOString(),
      );
  }

  private getMemberTurnRow(
    projectId: string,
    chatSessionId: string,
    turnId: string,
  ): MemberTurnRow | null {
    const row = this.db
      .prepare(
        `SELECT * FROM aistudio_chat_member_turns
         WHERE project_id = ? AND chat_session_id = ? AND turn_id = ?`,
      )
      .get(projectId, chatSessionId, turnId) as MemberTurnRow | undefined;
    return row ?? null;
  }

  listMemberTurns(projectId: string, chatSessionId?: string | null): AiStudioChatMemberTurnRecord[] {
    const rows = chatSessionId
      ? (this.db
          .prepare(
            `SELECT * FROM aistudio_chat_member_turns
             WHERE project_id = ? AND chat_session_id = ?
             ORDER BY created_at ASC, turn_id ASC`,
          )
          .all(projectId, chatSessionId) as unknown as MemberTurnRow[])
      : (this.db
          .prepare(
            `SELECT * FROM aistudio_chat_member_turns
             WHERE project_id = ?
             ORDER BY updated_at DESC, turn_id DESC
             LIMIT 50`,
          )
          .all(projectId) as unknown as MemberTurnRow[]);
    return rows.map(mapMemberTurnRow);
  }

  getMemberChatStatus(
    projectId: string | null,
    chatSessionId?: string | null,
  ): AiStudioChatMemberOverviewStatus {
    const mcStatus = this.memberConnector.getStatus(projectId);
    const binding = chatSessionId ? this.getSessionBinding(chatSessionId) : null;
    const memberTurns = projectId ? this.listMemberTurns(projectId, chatSessionId) : [];

    const activeUnsettledCount = memberTurns.filter(
      (t) => t.state === "submitting" || t.state === "outcome_unknown",
    ).length;
    const stoppedPendingCheckCount = memberTurns.filter(
      (t) => t.state === "stopped" && t.consumptionCheckRequired,
    ).length;

    const readiness = this.memberConnector.assertReadyForToolExecution({
      projectId,
      toolId: "chat",
    });
    const ipcReady = Boolean(this.ipcClient && this.ipcClient.isTcpOrHttp === false);
    const canExecuteLive = Boolean(readiness.allowed && ipcReady);
    const blockingReasons = [...readiness.blockingReasons];
    if (!ipcReady) {
      blockingReasons.push("尚未接入隔离 Native Messaging Named Pipe / Unix Socket IPC 客户端。");
    }

    const status: AiStudioChatMemberOverviewStatus = {
      ticketId: R21_TICKET_ID,
      projectId,
      chatSessionId: chatSessionId ?? null,
      executionMode: mcStatus.executionMode,
      productionUnlocked: mcStatus.productionUnlocked,
      r04Verdict: mcStatus.r04Verdict,
      r20State: mcStatus.state,
      r20StateLabel: mcStatus.stateLabel,
      canExecuteLive,
      remoteSessionRef: binding?.remote_session_ref ?? mcStatus.remoteSessionRef ?? null,
      boundTabId: binding?.bound_tab_id ?? mcStatus.boundTabId ?? null,
      lastTurnSeq: binding?.last_turn_seq ?? 0,
      preUploadGateReady: readiness.allowed && ipcReady,
      preSubmitGateReady: readiness.allowed && ipcReady,
      activeUnsettledCount,
      stoppedPendingCheckCount,
      blockingReasons,
      paidApiFallbackCount: 0,
      loopbackBridgeFallbackCount: 0,
      memberTurns,
    };

    assertNoSensitiveLeakage(status);
    return status;
  }

  private persistMemberTurn(record: AiStudioChatMemberTurnRecord): AiStudioChatMemberTurnRecord {
    this.db
      .prepare(
        `INSERT INTO aistudio_chat_member_turns (
          turn_id, chat_session_id, project_id, request_key,
          remote_session_ref, remote_message_ref, bound_tab_id,
          prior_turn_seq, turn_seq, model_id, account_alias, system_instruction, prompt_text,
          state, submission_phase, pre_upload_check_json, pre_submit_check_json,
          attachment_manifest_json, uploaded_digests_json,
          reply_text, partial_reply_text, stale_reply_rejected_count,
          possible_consumption, stop_requested_at, stop_reason,
          consumption_check_required, consumption_check_note,
          error_code, error_message, evidence_summary, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(turn_id) DO UPDATE SET
          remote_session_ref = excluded.remote_session_ref,
          remote_message_ref = excluded.remote_message_ref,
          bound_tab_id = excluded.bound_tab_id,
          turn_seq = excluded.turn_seq,
          state = excluded.state,
          submission_phase = excluded.submission_phase,
          pre_upload_check_json = excluded.pre_upload_check_json,
          pre_submit_check_json = excluded.pre_submit_check_json,
          uploaded_digests_json = excluded.uploaded_digests_json,
          reply_text = excluded.reply_text,
          partial_reply_text = excluded.partial_reply_text,
          stale_reply_rejected_count = excluded.stale_reply_rejected_count,
          possible_consumption = excluded.possible_consumption,
          stop_requested_at = excluded.stop_requested_at,
          stop_reason = excluded.stop_reason,
          consumption_check_required = excluded.consumption_check_required,
          consumption_check_note = excluded.consumption_check_note,
          error_code = excluded.error_code,
          error_message = excluded.error_message,
          evidence_summary = excluded.evidence_summary,
          updated_at = excluded.updated_at`,
      )
      .run(
        record.turnId,
        record.chatSessionId,
        record.projectId,
        record.requestKey,
        record.remoteSessionRef,
        record.remoteMessageRef,
        record.boundTabId,
        record.priorTurnSeq,
        record.turnSeq,
        record.modelId,
        record.accountAlias,
        record.systemInstruction,
        record.promptText,
        record.state,
        record.submissionPhase,
        record.preUploadCheck ? JSON.stringify(record.preUploadCheck) : null,
        record.preSubmitCheck ? JSON.stringify(record.preSubmitCheck) : null,
        JSON.stringify(record.attachmentManifest),
        JSON.stringify(record.uploadedAttachmentDigests),
        record.replyText,
        record.partialReplyText,
        record.staleReplyRejectedCount,
        record.possibleConsumption ? 1 : 0,
        record.stopRequestedAt,
        record.stopReason,
        record.consumptionCheckRequired ? 1 : 0,
        record.consumptionCheckNote,
        record.errorCode,
        record.errorMessage,
        record.evidenceSummary,
        record.createdAt,
        record.updatedAt,
      );
    return record;
  }

  private buildSessionWithMemberData(
    projectId: string,
    chatSessionId: string,
  ): AiStudioChatSessionDetail {
    const base = this.geminiChat.getSession(projectId, chatSessionId);
    const status = this.getMemberChatStatus(projectId, chatSessionId);
    return {
      ...base,
      remoteSessionRef: status.remoteSessionRef,
      memberTurns: status.memberTurns,
      memberChatStatus: status,
    };
  }

  /**
   * 经 R20 会员通道执行一轮 Gemini 连续对话（支持图片/文档附件与双阶段复查）。
   * 默认生产模式（R04 blocked）严格 Fail-Closed：零虚假发送、零付费 API 回退、零测试桥回退。
   */
  async executeMemberChatTurn(
    input: ExecuteMemberChatTurnInput,
  ): Promise<AiStudioChatMemberExecuteResult> {
    const projectId = validateProjectId(input.projectId);
    const requestKey = sanitizeRequestKey(input.requestKey);

    // 1. Hard-reject prohibited execution channels before touching anything
    if (
      input.executionChannel &&
      (PROHIBITED_MEMBER_CHANNELS as readonly string[]).includes(
        input.executionChannel.trim().toLowerCase(),
      )
    ) {
      return {
        ok: false,
        idempotent: false,
        sentToRemote: false,
        blockedByGate: true,
        code: HUB_ERROR_CODES.AUTO_RUN_UNAVAILABLE,
        reason: `已硬性拒绝非会员受管通道「${sanitizeDisplayText(input.executionChannel, 64)}」：禁止使用回环测试桥、开发者 API 或人工搬运替代。`,
        state: "failed_before_submit",
        submissionPhase: "unsubmitted",
        turn: null,
        session: null,
        userTurn: null,
        assistantTurn: null,
        forkedFromSessionId: null,
        externalUploadCount: 0,
        staleReplyRejectedCount: 0,
        paidApiFallbackCount: 0,
        loopbackBridgeFallbackCount: 0,
      };
    }

    // 2. Enforce R20 (and transitively R04) production readiness gate
    const readiness = this.memberConnector.assertReadyForToolExecution({
      projectId,
      toolId: "chat",
      requiredModel: input.modelId,
      expectedAccountAlias: input.accountAlias,
      executionChannel: input.executionChannel,
    });

    if (!readiness.allowed || !readiness.binding) {
      return {
        ok: false,
        idempotent: false,
        sentToRemote: false,
        blockedByGate: true,
        code: readiness.code ?? HUB_ERROR_CODES.AUTO_RUN_UNAVAILABLE,
        reason: `${readiness.reason}（零外部发送、零付费 API 回退、零回环测试桥回退）`,
        state: "failed_before_submit",
        submissionPhase: "unsubmitted",
        turn: null,
        session: null,
        userTurn: null,
        assistantTurn: null,
        forkedFromSessionId: null,
        externalUploadCount: 0,
        staleReplyRejectedCount: 0,
        paidApiFallbackCount: 0,
        loopbackBridgeFallbackCount: 0,
      };
    }

    if (!this.ipcClient) {
      return {
        ok: false,
        idempotent: false,
        sentToRemote: false,
        blockedByGate: true,
        code: "IPC_CLIENT_UNAVAILABLE",
        reason: "缺少受管 Native Messaging 本机 Named Pipe / Unix Socket IPC 客户端，拒绝回退回环测试桥或付费 API。",
        state: "failed_before_submit",
        submissionPhase: "unsubmitted",
        turn: null,
        session: null,
        userTurn: null,
        assistantTurn: null,
        forkedFromSessionId: null,
        externalUploadCount: 0,
        staleReplyRejectedCount: 0,
        paidApiFallbackCount: 0,
        loopbackBridgeFallbackCount: 0,
      };
    }

    const binding = readiness.binding;
    const targetModel = input.modelId
      ? getGeminiChatModelSpec(input.modelId).modelId
      : binding.activeModel || GEMINI_CHAT_DEFAULT_MODEL;
    const promptText = sanitizeMultilineText(input.promptText, MAX_REPLY_CHARS);
    if (!promptText) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "提问内容不能为空。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请输入问题或追问内容。",
      });
    }
    if (detectSensitivePatterns(promptText).length > 0) {
      throw new HubError({
        code: HUB_ERROR_CODES.SENSITIVE_ATTACHMENT_BLOCKED,
        message: "提问内容疑似包含敏感凭据，已阻止上传或发送。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请移除密钥、Cookie 或令牌后重试。",
      });
    }

    const sysInstruction = input.systemInstruction
      ? sanitizeMultilineText(input.systemInstruction, 8_000)
      : "";
    if (sysInstruction && detectSensitivePatterns(sysInstruction).length > 0) {
      throw new HubError({
        code: HUB_ERROR_CODES.SENSITIVE_ATTACHMENT_BLOCKED,
        message: "系统指令疑似包含敏感凭据，已阻止发送。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请移除密钥、Cookie 或令牌后重试。",
      });
    }

    // 3. Validate explicit image & document attachments only (reuse GeminiChatEngine preview + strict guard)
    const fakeOverviewForSession = {
      projectBound: true,
      hasObservation: true,
      expectedAccountAlias: binding.accountAlias,
      accountAlias: binding.accountAlias,
      selectedModel: targetModel,
      selectedModelDisplay: targetModel,
      billingState: "free_tier_verified" as const,
      billingStateLabel: "网页会员免费模式（隔离 IPC 已核验）",
      pageMode: "playground_normal" as const,
      pageModeLabel: "普通 Playground",
      dataSourceLabel: "R20 Native Messaging IPC",
      sampledAt: this.clock().toISOString(),
      webVisibleLimit: {
        available: false,
        dailyLimit: null,
        remaining: null,
        unit: "次/日",
        displayText: "未知",
        source: "unknown" as const,
        note: "隔离 Native Messaging IPC 核验模式未读取网页限额。",
      },
      localDailyCountForModel: this.store.getLocalCounter(projectId, targetModel),
      localDailyCountsByModel: [],
      riskBlocks: [],
      canProceedToWebSubmit: false,
      purePlaygroundUrl: "https://aistudio.google.com/prompts/new_chat",
      draftCount: 0,
      activeDraftId: null,
      drafts: [],
      pendingHandoffs: [],
      completedHandoffCount: 0,
      counters: { externalUploadCount: 0, webRunCount: 0, paidApiFallbackCount: 0 },
    };

    const preview = this.geminiChat.previewTurn(
      {
        projectId,
        chatSessionId: input.chatSessionId,
        modelId: targetModel,
        accountAlias: binding.accountAlias,
        systemInstruction: sysInstruction || undefined,
        promptText,
        attachmentPaths: input.attachmentPaths,
        channelMode: "direct_controlled",
      },
      fakeOverviewForSession,
    );

    // Extra strict filter: only images & documents permitted in R21
    for (const att of preview.attachedFiles) {
      if (!isImageOrDocumentAttachment(att)) {
        throw new HubError({
          code: HUB_ERROR_CODES.INVALID_INPUT,
          message: `R21 仅允许附加显式选择的图像与文档，已拒绝「${att.fileName}」（${att.mimeType}）。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请仅选择 PNG/JPEG/WebP 图像或 TXT/MD/JSON/CSV/PDF 文档。",
        });
      }
    }

    // 4. Resolve or create chat session (with strict model/account context protection)
    let session: AiStudioChatSessionDetail;
    let forkedFromSessionId: string | null = null;
    let reusableTurnId: string | null = null;
    if (input.chatSessionId) {
      const existingSession = this.geminiChat.getSession(projectId, input.chatSessionId);

      // Idempotency / duplicate-resend guard BEFORE fork or submit!
      const existingRow = this.db
        .prepare(
          `SELECT * FROM aistudio_chat_member_turns
           WHERE project_id = ? AND chat_session_id = ? AND request_key = ?`,
        )
        .get(projectId, existingSession.chatSessionId, requestKey) as MemberTurnRow | undefined;

      if (existingRow) {
        const mapped = mapMemberTurnRow(existingRow);
        if (
          mapped.state === "outcome_unknown" ||
          mapped.state === "submitting" ||
          mapped.state === "stopped"
        ) {
          return {
            ok: false,
            idempotent: false,
            sentToRemote: false,
            blockedByGate: true,
            code: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
            reason: `该请求（requestKey=${requestKey}）当前状态为「${mapped.stateLabel}」，未确认结果前严禁重复发送（请先按 remoteSessionRef 回查）。`,
            state: mapped.state,
            submissionPhase: mapped.submissionPhase,
            turn: mapped,
            session: this.buildSessionWithMemberData(projectId, existingSession.chatSessionId),
            userTurn: null,
            assistantTurn: null,
            forkedFromSessionId: null,
            externalUploadCount: 0,
            staleReplyRejectedCount: mapped.staleReplyRejectedCount,
            paidApiFallbackCount: 0,
            loopbackBridgeFallbackCount: 0,
          };
        }
        if (mapped.state === "completed" || mapped.state === "reconciled_completed") {
          const detail = this.buildSessionWithMemberData(projectId, existingSession.chatSessionId);
          return {
            ok: true,
            idempotent: true,
            sentToRemote: false,
            blockedByGate: false,
            code: null,
            reason: `幂等复用已完成轮次 ${mapped.turnId}（零重复发送、零重复计数）。`,
            state: mapped.state,
            submissionPhase: mapped.submissionPhase,
            turn: mapped,
            session: detail,
            userTurn: detail.turns.find((t) => t.turnId === mapped.turnId) ?? null,
            assistantTurn:
              detail.turns.find(
                (t) => t.requestKey === mapped.requestKey && t.role === "assistant",
              ) ?? null,
            forkedFromSessionId: null,
            externalUploadCount: 0,
            staleReplyRejectedCount: mapped.staleReplyRejectedCount,
            paidApiFallbackCount: 0,
            loopbackBridgeFallbackCount: 0,
          };
        }
        // Only failed_before_submit / reconciled_unsubmitted may continue — double check R06 ledger!
        const ledger = this.resolveLedger(input.hubDb);
        if (ledger && input.jobId && input.stepId) {
          assertEligibleForUnsubmittedRetry(
            input.hubDb ?? this.hubDb!,
            input.jobId,
            input.stepId,
          );
        }
        reusableTurnId = mapped.turnId;
      }

      if (existingSession.turnCount > 0 && existingSession.modelId !== targetModel) {
        if (!input.forkSession) {
          throw new HubError({
            code: HUB_ERROR_CODES.CONTEXT_PROTECTION_REQUIRED,
            message: `模型已变化（原会话：${existingSession.modelId}，新模型：${targetModel}），已保护旧上下文且未发送。`,
            retryable: false,
            possibleCharge: false,
            nextAction: "请传入 forkSession: true 新建分支会话。",
          });
        }
        forkedFromSessionId = existingSession.chatSessionId;
        session = this.geminiChat.forkSession(
          projectId,
          existingSession.chatSessionId,
          {
            modelId: targetModel,
            accountAlias: binding.accountAlias,
            systemInstruction: sysInstruction || existingSession.systemInstruction,
            channelMode: "direct_controlled",
            title: input.title,
          },
          fakeOverviewForSession,
        );
      } else if (
        existingSession.turnCount > 0 &&
        existingSession.accountAlias !== "未绑定" &&
        existingSession.accountAlias !== binding.accountAlias
      ) {
        if (!input.forkSession) {
          throw new HubError({
            code: HUB_ERROR_CODES.ACCOUNT_MISMATCH,
            message: `账号已变化（原会话：${existingSession.accountAlias}，当前：${binding.accountAlias}），已保护旧上下文且未发送。`,
            retryable: false,
            possibleCharge: false,
            nextAction: "请传入 forkSession: true 新建分支会话。",
          });
        }
        forkedFromSessionId = existingSession.chatSessionId;
        session = this.geminiChat.forkSession(
          projectId,
          existingSession.chatSessionId,
          {
            modelId: targetModel,
            accountAlias: binding.accountAlias,
            systemInstruction: sysInstruction || existingSession.systemInstruction,
            channelMode: "direct_controlled",
            title: input.title,
          },
          fakeOverviewForSession,
        );
      } else {
        session = existingSession;
        if (sysInstruction && existingSession.turnCount === 0 && sysInstruction !== existingSession.systemInstruction) {
          this.db
            .prepare(`UPDATE aistudio_chat_sessions SET system_instruction = ?, updated_at = ? WHERE chat_session_id = ?`)
            .run(sysInstruction, this.clock().toISOString(), existingSession.chatSessionId);
          session = this.geminiChat.getSession(projectId, existingSession.chatSessionId);
        }
      }
    } else {
      session = this.geminiChat.createSession(
        {
          projectId,
          title: input.title,
          modelId: targetModel,
          accountAlias: binding.accountAlias,
          systemInstruction: sysInstruction,
          channelMode: "direct_controlled",
        },
        fakeOverviewForSession,
      );
    }

    const existingBinding = this.getSessionBinding(session.chatSessionId);
    const effectiveRemoteSessionRef = existingBinding?.remote_session_ref ?? binding.remoteSessionRef;
    const effectiveBoundTabId = existingBinding?.bound_tab_id ?? binding.boundTabId;
    const priorTurnSeq = existingBinding?.last_turn_seq ?? 0;

    // Collect prior assistant remoteMessageRefs to guarantee we NEVER accept a history reply as new!
    const priorRemoteMessageRefs = new Set<string>();
    for (const t of session.turns) {
      if (t.role === "assistant" && t.remoteMessageRef) {
        priorRemoteMessageRefs.add(t.remoteMessageRef);
      }
    }

    const nowIso = this.clock().toISOString();
    const turnId = reusableTurnId ?? `turn_${crypto.randomBytes(6).toString("hex")}`;
    const ledger = this.resolveLedger(input.hubDb);
    const ledgerJobId = input.jobId ?? session.chatSessionId;
    const ledgerStepId = input.stepId ?? turnId;

    let record: AiStudioChatMemberTurnRecord = {
      turnId,
      chatSessionId: session.chatSessionId,
      projectId,
      requestKey,
      remoteSessionRef: effectiveRemoteSessionRef,
      remoteMessageRef: null,
      boundTabId: effectiveBoundTabId,
      priorTurnSeq,
      turnSeq: null,
      modelId: targetModel,
      accountAlias: binding.accountAlias,
      systemInstruction: session.systemInstruction,
      promptText,
      state: "unsubmitted",
      stateLabel: AI_STUDIO_CHAT_MEMBER_STATE_LABELS.unsubmitted,
      submissionPhase: "unsubmitted",
      preUploadCheck: null,
      preSubmitCheck: null,
      attachmentManifest: preview.attachedFiles,
      uploadedAttachmentDigests: [],
      replyText: null,
      partialReplyText: null,
      staleReplyRejectedCount: 0,
      possibleConsumption: false,
      stopRequestedAt: null,
      stopReason: null,
      consumptionCheckRequired: false,
      consumptionCheckNote: null,
      errorCode: null,
      errorMessage: null,
      evidenceSummary: "已持久化固化本轮请求与预期远端会话引用（明确未提交）。",
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    // Persist unsubmitted turn record + R06 pre-submit commitment
    this.persistMemberTurn(record);
    this.upsertSessionBinding({
      chatSessionId: session.chatSessionId,
      projectId,
      remoteSessionRef: effectiveRemoteSessionRef,
      boundTabId: effectiveBoundTabId,
      lastTurnSeq: priorTurnSeq,
    });
    if (ledger) {
      ledger.recordPreSubmitCommitment({
        jobId: ledgerJobId,
        stepId: ledgerStepId,
        attemptId: turnId,
        projectId,
        requestKey,
        platform: "aistudio",
        submissionPhase: "unsubmitted",
        resourceState: "none",
        remoteRef: effectiveRemoteSessionRef,
        evidenceSummary: `R21 提交前固化：session=${effectiveRemoteSessionRef} · model=${targetModel} · priorTurnSeq=${priorTurnSeq}`,
        updatedAt: nowIso,
      });
    }

    // ============================================================
    // Gate 1: pre_upload 复查（上传任何附件字节前）
    // ============================================================
    const preUploadCheck = await this.runLiveStageCheck({
      stage: "pre_upload",
      projectId,
      expectedAccountAlias: binding.accountAlias,
      expectedModel: targetModel,
      expectedTabId: effectiveBoundTabId,
      expectedRemoteSessionRef: effectiveRemoteSessionRef,
      attachments: preview.attachedFiles,
    });

    record = this.persistMemberTurn({
      ...record,
      preUploadCheck,
      state: preUploadCheck.passed ? "pre_upload_verified" : "failed_before_submit",
      stateLabel: AI_STUDIO_CHAT_MEMBER_STATE_LABELS[preUploadCheck.passed ? "pre_upload_verified" : "failed_before_submit"],
      submissionPhase: "unsubmitted",
      errorCode: preUploadCheck.passed ? null : preUploadCheck.code,
      errorMessage: preUploadCheck.passed ? null : preUploadCheck.reason,
      evidenceSummary: preUploadCheck.reason,
      updatedAt: this.clock().toISOString(),
    });

    if (!preUploadCheck.passed) {
      return {
        ok: false,
        idempotent: false,
        sentToRemote: false,
        blockedByGate: true,
        code: preUploadCheck.code,
        reason: preUploadCheck.reason,
        state: "failed_before_submit",
        submissionPhase: "unsubmitted",
        turn: record,
        session: this.buildSessionWithMemberData(projectId, session.chatSessionId),
        userTurn: null,
        assistantTurn: null,
        forkedFromSessionId,
        externalUploadCount: 0,
        staleReplyRejectedCount: 0,
        paidApiFallbackCount: 0,
        loopbackBridgeFallbackCount: 0,
      };
    }

    // ============================================================
    // Chunked Attachment Upload (only explicitly selected images & docs!)
    // ============================================================
    const uploadedDigests: string[] = [];
    if (preview.attachedFiles.length > 0 && input.attachmentPaths && input.attachmentPaths.length > 0) {
      record = this.persistMemberTurn({
        ...record,
        state: "uploading",
        stateLabel: AI_STUDIO_CHAT_MEMBER_STATE_LABELS.uploading,
        updatedAt: this.clock().toISOString(),
      });

      try {
        for (let i = 0; i < preview.attachedFiles.length; i++) {
          const att = preview.attachedFiles[i]!;
          const rawPath = input.attachmentPaths[i]?.trim();
          if (!rawPath) {
            throw new Error(`附件 ${att.fileName} 路径缺失`);
          }
          const bytes = fs.readFileSync(rawPath);
          const actualSha = crypto.createHash("sha256").update(bytes).digest("hex");
          if (actualSha !== att.sha256) {
            throw new Error(`附件 ${att.fileName} 在上传前内容发生变化（SHA-256 不一致），已中止上传。`);
          }
          const encoded = encodeAttachmentChunks({
            transferId: `${turnId}_a${i}`,
            fileName: att.fileName,
            mimeType: att.mimeType,
            bytes,
          });
          let completedDigest: string | null = null;
          for (const chunk of encoded.chunks) {
            const ack = await this.ipcClient.sendRequest(
              "attachment_chunk",
              chunk as unknown as Record<string, unknown>,
            );
            if (ack.type === "error") {
              throw new Error(String(ack.payload.message ?? "远端拒绝附件分块"));
            }
            if (ack.payload.chunkSha256 && ack.payload.chunkSha256 !== chunk.chunkSha256) {
              throw new Error(`附件 ${att.fileName} 分块 #${chunk.chunkIndex} 回执校验不一致`);
            }
            if (ack.payload.complete === true) {
              completedDigest = String(ack.payload.sha256 ?? "");
            }
          }
          if (completedDigest !== att.sha256) {
            throw new Error(`附件 ${att.fileName} 重组 SHA-256 核验失败`);
          }
          uploadedDigests.push(att.sha256);
        }
      } catch (err) {
        const msg = sanitizeDisplayText(err instanceof Error ? err.message : String(err), 240);
        record = this.persistMemberTurn({
          ...record,
          state: "failed_before_submit",
          stateLabel: AI_STUDIO_CHAT_MEMBER_STATE_LABELS.failed_before_submit,
          submissionPhase: "unsubmitted",
          uploadedAttachmentDigests: uploadedDigests,
          errorCode: "ATTACHMENT_UPLOAD_FAILED",
          errorMessage: `附件分块上传失败，已阻止提交：${msg}`,
          evidenceSummary: `上传阶段中止（已上传 ${uploadedDigests.length}/${preview.attachedFiles.length} 个），明确未发送本轮提问。`,
          updatedAt: this.clock().toISOString(),
        });
        return {
          ok: false,
          idempotent: false,
          sentToRemote: false,
          blockedByGate: true,
          code: "ATTACHMENT_UPLOAD_FAILED",
          reason: record.errorMessage ?? "附件上传失败",
          state: "failed_before_submit",
          submissionPhase: "unsubmitted",
          turn: record,
          session: this.buildSessionWithMemberData(projectId, session.chatSessionId),
          userTurn: null,
          assistantTurn: null,
          forkedFromSessionId,
          externalUploadCount: uploadedDigests.length,
          staleReplyRejectedCount: 0,
          paidApiFallbackCount: 0,
          loopbackBridgeFallbackCount: 0,
        };
      }
    }

    // ============================================================
    // Gate 2: pre_submit 复查（上传完成后、正式提交前再次核验！）
    // 捕获上传与提交之间发生的切号、模型漂移、付费项目出现、授权失效！
    // ============================================================
    const preSubmitCheck = await this.runLiveStageCheck({
      stage: "pre_submit",
      projectId,
      expectedAccountAlias: binding.accountAlias,
      expectedModel: targetModel,
      expectedTabId: effectiveBoundTabId,
      expectedRemoteSessionRef: effectiveRemoteSessionRef,
      attachments: preview.attachedFiles,
    });

    record = this.persistMemberTurn({
      ...record,
      uploadedAttachmentDigests: uploadedDigests,
      preSubmitCheck,
      state: preSubmitCheck.passed ? "pre_submit_verified" : "failed_before_submit",
      stateLabel: AI_STUDIO_CHAT_MEMBER_STATE_LABELS[preSubmitCheck.passed ? "pre_submit_verified" : "failed_before_submit"],
      submissionPhase: "unsubmitted",
      errorCode: preSubmitCheck.passed ? null : preSubmitCheck.code,
      errorMessage: preSubmitCheck.passed ? null : preSubmitCheck.reason,
      evidenceSummary: preSubmitCheck.reason,
      updatedAt: this.clock().toISOString(),
    });

    if (!preSubmitCheck.passed) {
      return {
        ok: false,
        idempotent: false,
        sentToRemote: false,
        blockedByGate: true,
        code: preSubmitCheck.code,
        reason: preSubmitCheck.reason,
        state: "failed_before_submit",
        submissionPhase: "unsubmitted",
        turn: record,
        session: this.buildSessionWithMemberData(projectId, session.chatSessionId),
        userTurn: null,
        assistantTurn: null,
        forkedFromSessionId,
        externalUploadCount: uploadedDigests.length,
        staleReplyRejectedCount: 0,
        paidApiFallbackCount: 0,
        loopbackBridgeFallbackCount: 0,
      };
    }

    // ============================================================
    // Durable pre-submit commitment BEFORE sending chat_turn_send
    // ============================================================
    const submittingAt = this.clock().toISOString();
    record = this.persistMemberTurn({
      ...record,
      state: "submitting",
      stateLabel: AI_STUDIO_CHAT_MEMBER_STATE_LABELS.submitting,
      submissionPhase: "outcome_unknown",
      possibleConsumption: true,
      evidenceSummary: "已通过双阶段复查并固化 submitting 状态，正经本机 Named Pipe IPC 发送本轮提问。",
      updatedAt: submittingAt,
    });
    if (ledger) {
      ledger.transitionLifecycle({
        jobId: ledgerJobId,
        stepId: ledgerStepId,
        attemptId: turnId,
        submissionPhase: "outcome_unknown",
        remoteRef: effectiveRemoteSessionRef,
        evidenceSummary: `R21 进入提交窗口：session=${effectiveRemoteSessionRef} · priorTurnSeq=${priorTurnSeq}`,
        updatedAt: submittingAt,
      });
    }

    // Send turn via per-user isolated Native Messaging IPC
    let replyEnvelope;
    try {
      replyEnvelope = await this.ipcClient.sendRequest("chat_turn_send", {
        projectId,
        chatSessionId: session.chatSessionId,
        remoteSessionRef: effectiveRemoteSessionRef,
        boundTabId: effectiveBoundTabId,
        turnId,
        requestKey,
        modelId: targetModel,
        accountAlias: binding.accountAlias,
        systemInstruction: session.systemInstruction,
        promptText,
        priorTurnSeq,
        priorTurns: session.turns.map((t) => ({
          turnId: t.turnId,
          turnIndex: t.turnIndex,
          role: t.role,
          content: t.content,
          remoteMessageRef: t.remoteMessageRef,
        })),
        uploadedAttachmentDigests: uploadedDigests,
        attachmentManifest: preview.attachedFiles.map((a) => ({
          fileName: a.fileName,
          mimeType: a.mimeType,
          sizeBytes: a.sizeBytes,
          sha256: a.sha256,
        })),
        expectedNewTurn: true,
      });
    } catch (err) {
      const msg = sanitizeDisplayText(err instanceof Error ? err.message : String(err), 240);
      record = this.persistMemberTurn({
        ...record,
        state: "outcome_unknown",
        stateLabel: AI_STUDIO_CHAT_MEMBER_STATE_LABELS.outcome_unknown,
        submissionPhase: "outcome_unknown",
        possibleConsumption: true,
        consumptionCheckRequired: true,
        errorCode: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
        errorMessage: `发送后 IPC 失联或超时，结果未明（禁止重投，请按 remoteSessionRef 回查）：${msg}`,
        evidenceSummary: `失联保护：已固化 outcome_unknown，等待按 ${effectiveRemoteSessionRef} 回查。`,
        updatedAt: this.clock().toISOString(),
      });
      return {
        ok: false,
        idempotent: false,
        sentToRemote: true,
        blockedByGate: false,
        code: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
        reason: record.errorMessage ?? "发送后失联",
        state: "outcome_unknown",
        submissionPhase: "outcome_unknown",
        turn: record,
        session: this.buildSessionWithMemberData(projectId, session.chatSessionId),
        userTurn: null,
        assistantTurn: null,
        forkedFromSessionId,
        externalUploadCount: uploadedDigests.length,
        staleReplyRejectedCount: 0,
        paidApiFallbackCount: 0,
        loopbackBridgeFallbackCount: 0,
      };
    }

    if (replyEnvelope.type === "error") {
      const errCode = String(replyEnvelope.payload.code ?? HUB_ERROR_CODES.SUBMISSION_UNKNOWN);
      const errMsg = sanitizeDisplayText(String(replyEnvelope.payload.message ?? "远端返回错误"), 240);
      const confirmedUnsubmitted = replyEnvelope.payload.confirmedUnsubmitted === true;
      record = this.persistMemberTurn({
        ...record,
        state: confirmedUnsubmitted ? "failed_before_submit" : "outcome_unknown",
        stateLabel: AI_STUDIO_CHAT_MEMBER_STATE_LABELS[confirmedUnsubmitted ? "failed_before_submit" : "outcome_unknown"],
        submissionPhase: confirmedUnsubmitted ? "unsubmitted" : "outcome_unknown",
        possibleConsumption: !confirmedUnsubmitted,
        consumptionCheckRequired: !confirmedUnsubmitted,
        errorCode: errCode,
        errorMessage: errMsg,
        evidenceSummary: confirmedUnsubmitted
          ? `远端明确确认未提交：${errMsg}`
          : `远端异常且未确认未提交，保持 outcome_unknown：${errMsg}`,
        updatedAt: this.clock().toISOString(),
      });
      if (ledger) {
        ledger.transitionLifecycle({
          jobId: ledgerJobId,
          stepId: ledgerStepId,
          attemptId: turnId,
          submissionPhase: confirmedUnsubmitted ? "unsubmitted" : "outcome_unknown",
          remoteRef: effectiveRemoteSessionRef,
          evidenceSummary: record.evidenceSummary,
          updatedAt: record.updatedAt,
        });
      }
      return {
        ok: false,
        idempotent: false,
        sentToRemote: !confirmedUnsubmitted,
        blockedByGate: false,
        code: errCode,
        reason: errMsg,
        state: record.state,
        submissionPhase: record.submissionPhase,
        turn: record,
        session: this.buildSessionWithMemberData(projectId, session.chatSessionId),
        userTurn: null,
        assistantTurn: null,
        forkedFromSessionId,
        externalUploadCount: uploadedDigests.length,
        staleReplyRejectedCount: 0,
        paidApiFallbackCount: 0,
        loopbackBridgeFallbackCount: 0,
      };
    }

    // ============================================================
    // Strict new-turn delta validation (NEVER accept stale/history reply!)
    // ============================================================
    const payload = replyEnvelope.payload;
    const deltaCheck = this.validateNewTurnDelta({
      payload,
      expectedRemoteSessionRef: effectiveRemoteSessionRef,
      priorTurnSeq,
      priorRemoteMessageRefs,
    });

    if (!deltaCheck.ok) {
      record = this.persistMemberTurn({
        ...record,
        state: "outcome_unknown",
        stateLabel: AI_STUDIO_CHAT_MEMBER_STATE_LABELS.outcome_unknown,
        submissionPhase: "outcome_unknown",
        staleReplyRejectedCount: record.staleReplyRejectedCount + 1,
        possibleConsumption: true,
        consumptionCheckRequired: true,
        errorCode: deltaCheck.code,
        errorMessage: deltaCheck.reason,
        evidenceSummary: `已拦截疑似历史旧回答回读（staleReplyRejectedCount=${record.staleReplyRejectedCount + 1}），保持 outcome_unknown 等待回查。`,
        updatedAt: this.clock().toISOString(),
      });
      return {
        ok: false,
        idempotent: false,
        sentToRemote: true,
        blockedByGate: false,
        code: deltaCheck.code,
        reason: deltaCheck.reason,
        state: "outcome_unknown",
        submissionPhase: "outcome_unknown",
        turn: record,
        session: this.buildSessionWithMemberData(projectId, session.chatSessionId),
        userTurn: null,
        assistantTurn: null,
        forkedFromSessionId,
        externalUploadCount: uploadedDigests.length,
        staleReplyRejectedCount: record.staleReplyRejectedCount,
        paidApiFallbackCount: 0,
        loopbackBridgeFallbackCount: 0,
      };
    }

    // Persist verified user + assistant turn pair in GeminiChatEngine
    const recorded = this.geminiChat.recordVerifiedMemberTurnPair({
      projectId,
      chatSessionId: session.chatSessionId,
      userTurnId: turnId,
      requestKey,
      promptText,
      replyText: deltaCheck.replyText,
      attachments: preview.attachedFiles,
      remoteMessageRef: deltaCheck.remoteMessageRef,
      modelId: targetModel,
      accountAlias: binding.accountAlias,
      systemInstruction: session.systemInstruction,
    });

    const completedAt = this.clock().toISOString();
    this.upsertSessionBinding({
      chatSessionId: session.chatSessionId,
      projectId,
      remoteSessionRef: effectiveRemoteSessionRef,
      boundTabId: effectiveBoundTabId,
      lastTurnSeq: deltaCheck.turnSeq,
    });

    record = this.persistMemberTurn({
      ...record,
      remoteMessageRef: deltaCheck.remoteMessageRef,
      turnSeq: deltaCheck.turnSeq,
      replyText: deltaCheck.replyText,
      state: "completed",
      stateLabel: AI_STUDIO_CHAT_MEMBER_STATE_LABELS.completed,
      submissionPhase: "saved",
      possibleConsumption: true,
      consumptionCheckRequired: false,
      errorCode: null,
      errorMessage: null,
      evidenceSummary: `已取得本轮新增回复（turnSeq=${deltaCheck.turnSeq} > priorTurnSeq=${priorTurnSeq} · remoteMessageRef=${deltaCheck.remoteMessageRef}）。`,
      updatedAt: completedAt,
    });

    if (ledger) {
      ledger.transitionLifecycle({
        jobId: ledgerJobId,
        stepId: ledgerStepId,
        attemptId: turnId,
        submissionPhase: "saved",
        remoteRef: deltaCheck.remoteMessageRef,
        evidenceSummary: record.evidenceSummary,
        updatedAt: completedAt,
      });
    }

    const fullSession = this.buildSessionWithMemberData(projectId, session.chatSessionId);
    assertNoSensitiveLeakage({ record, fullSession });
    return {
      ok: true,
      idempotent: false,
      sentToRemote: true,
      blockedByGate: false,
      code: null,
      reason: `已完成第 ${deltaCheck.turnSeq} 轮对话并核验为本轮新增回复（session=${effectiveRemoteSessionRef} · 付费 API 回退=0）。`,
      state: "completed",
      submissionPhase: "saved",
      turn: record,
      session: fullSession,
      userTurn: recorded.userTurn,
      assistantTurn: recorded.assistantTurn,
      forkedFromSessionId,
      externalUploadCount: uploadedDigests.length,
      staleReplyRejectedCount: record.staleReplyRejectedCount,
      paidApiFallbackCount: 0,
      loopbackBridgeFallbackCount: 0,
    };
  }

  /**
   * 停止指定轮次生成，明确标注「可能已消耗、停止不代表退款」并写入 R06 pending_settlement。
   */
  async stopMemberChatTurn(
    input: StopMemberChatTurnInput,
  ): Promise<AiStudioChatMemberStopResult> {
    const projectId = validateProjectId(input.projectId);
    const chatSessionId = validateChatSessionId(input.chatSessionId);
    const turnId = validateChatTurnId(input.turnId);
    const existingRow = this.getMemberTurnRow(projectId, chatSessionId, turnId);
    if (!existingRow) {
      throw new HubError({
        code: HUB_ERROR_CODES.DRAFT_NOT_FOUND,
        message: `未找到会员对话轮次 ${turnId}（session=${chatSessionId}）。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请核对 chatSessionId 与 turnId。",
      });
    }

    const existing = mapMemberTurnRow(existingRow);
    const stopReason = sanitizeDisplayText(input.reason?.trim() || "用户请求停止当前生成", 200);
    const nowIso = this.clock().toISOString();
    let remoteStopConfirmed = false;
    let partialReplyText = existing.partialReplyText;

    if (
      this.ipcClient &&
      existing.remoteSessionRef &&
      existing.state !== "completed" &&
      existing.state !== "reconciled_completed" &&
      existing.state !== "failed_before_submit"
    ) {
      try {
        const resp = await this.ipcClient.sendRequest("chat_turn_stop", {
          projectId,
          chatSessionId,
          remoteSessionRef: existing.remoteSessionRef,
          turnId,
          requestKey: existing.requestKey,
          reason: stopReason,
        });
        if (resp.type !== "error") {
          remoteStopConfirmed = resp.payload.stopped === true;
          if (typeof resp.payload.partialReplyText === "string" && resp.payload.partialReplyText.trim()) {
            const safePartial = sanitizeMultilineText(resp.payload.partialReplyText, MAX_REPLY_CHARS);
            if (detectSensitivePatterns(safePartial).length === 0) {
              partialReplyText = safePartial;
            }
          }
        }
      } catch {
        // Keep stopped + consumptionCheckRequired even if stop IPC disconnects
        remoteStopConfirmed = false;
      }
    }

    const note = remoteStopConfirmed
      ? "远端已确认停止生成；停止不代表未消耗或已退款，请按 remoteSessionRef 核对实际执行与可能消耗。"
      : "已记录本地停止请求（远端确认未收到）；停止不代表未消耗，严禁盲目重投，请先回查原会话。";

    const updated = this.persistMemberTurn({
      ...existing,
      state: "stopped",
      stateLabel: AI_STUDIO_CHAT_MEMBER_STATE_LABELS.stopped,
      submissionPhase: "pending_settlement",
      partialReplyText,
      possibleConsumption: true,
      stopRequestedAt: nowIso,
      stopReason,
      consumptionCheckRequired: true,
      consumptionCheckNote: note,
      evidenceSummary: note,
      updatedAt: nowIso,
    });

    const ledger = this.resolveLedger(input.hubDb);
    if (ledger) {
      ledger.transitionLifecycle({
        jobId: input.jobId ?? chatSessionId,
        stepId: input.stepId ?? turnId,
        attemptId: turnId,
        submissionPhase: "pending_settlement",
        remoteRef: existing.remoteSessionRef,
        evidenceSummary: note,
        updatedAt: nowIso,
      });
    }

    return {
      ok: true,
      turnId,
      chatSessionId,
      state: "stopped",
      submissionPhase: "pending_settlement",
      possibleConsumption: true,
      consumptionCheckRequired: true,
      consumptionCheckNote: note,
      remoteStopConfirmed,
      turn: updated,
      paidApiFallbackCount: 0,
    };
  }

  /**
   * 面板/进程重开或失联后，按绑定 remoteSessionRef 只读回查原会话（未确认前绝不重发）。
   */
  async reconcileMemberChatTurn(
    input: ReconcileMemberChatTurnInput,
  ): Promise<AiStudioChatMemberReconcileResult> {
    const projectId = validateProjectId(input.projectId);
    const chatSessionId = validateChatSessionId(input.chatSessionId);
    const turnId = validateChatTurnId(input.turnId);
    const existingRow = this.getMemberTurnRow(projectId, chatSessionId, turnId);
    if (!existingRow) {
      throw new HubError({
        code: HUB_ERROR_CODES.DRAFT_NOT_FOUND,
        message: `未找到待回查的会员对话轮次 ${turnId}。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请核对 chatSessionId 与 turnId。",
      });
    }

    const existing = mapMemberTurnRow(existingRow);
    const ledger = this.resolveLedger(input.hubDb);
    const ledgerJobId = input.jobId ?? chatSessionId;
    const ledgerStepId = input.stepId ?? turnId;

    // Already completed idempotently
    if (existing.state === "completed" || existing.state === "reconciled_completed") {
      const detail = this.buildSessionWithMemberData(projectId, chatSessionId);
      return {
        ok: true,
        turnId,
        chatSessionId,
        remoteSessionRef: existing.remoteSessionRef,
        outcome: "completed",
        state: existing.state,
        submissionPhase: existing.submissionPhase,
        canRetrySafely: false,
        possibleConsumption: existing.possibleConsumption,
        staleReplyRejectedCount: existing.staleReplyRejectedCount,
        duplicateResendBlocked: true,
        reason: `该轮次已完成（turnSeq=${existing.turnSeq} · remoteMessageRef=${existing.remoteMessageRef}），无需重新发送。`,
        turn: existing,
        session: detail,
        assistantTurn:
          detail.turns.find(
            (t) => t.requestKey === existing.requestKey && t.role === "assistant",
          ) ?? null,
        paidApiFallbackCount: 0,
      };
    }

    if (!this.ipcClient || !existing.remoteSessionRef) {
      return {
        ok: false,
        turnId,
        chatSessionId,
        remoteSessionRef: existing.remoteSessionRef,
        outcome: "unknown",
        state: existing.state,
        submissionPhase: existing.submissionPhase,
        canRetrySafely: false,
        possibleConsumption: true,
        staleReplyRejectedCount: existing.staleReplyRejectedCount,
        duplicateResendBlocked: true,
        reason: "缺少本机 Named Pipe IPC 客户端或 remoteSessionRef，保持未明状态并阻止重复发送。",
        turn: existing,
        session: this.buildSessionWithMemberData(projectId, chatSessionId),
        assistantTurn: null,
        paidApiFallbackCount: 0,
      };
    }

    let resp;
    try {
      resp = await this.ipcClient.sendRequest("chat_turn_reconcile", {
        projectId,
        chatSessionId,
        remoteSessionRef: existing.remoteSessionRef,
        boundTabId: existing.boundTabId,
        turnId,
        requestKey: existing.requestKey,
        priorTurnSeq: existing.priorTurnSeq,
      });
    } catch (err) {
      const msg = sanitizeDisplayText(err instanceof Error ? err.message : String(err), 240);
      return {
        ok: false,
        turnId,
        chatSessionId,
        remoteSessionRef: existing.remoteSessionRef,
        outcome: "unknown",
        state: existing.state,
        submissionPhase: existing.submissionPhase,
        canRetrySafely: false,
        possibleConsumption: true,
        staleReplyRejectedCount: existing.staleReplyRejectedCount,
        duplicateResendBlocked: true,
        reason: `回查 IPC 暂不可用（${msg}），继续保持禁止重投保护。`,
        turn: existing,
        session: this.buildSessionWithMemberData(projectId, chatSessionId),
        assistantTurn: null,
        paidApiFallbackCount: 0,
      };
    }

    const nowIso = this.clock().toISOString();
    const payload = resp.payload;
    const remoteOutcome = String(payload.outcome ?? "unknown");

    if (resp.type !== "error" && remoteOutcome === "completed") {
      // Collect prior assistant refs excluding this turn's own ref
      const sessionBefore = this.geminiChat.getSession(projectId, chatSessionId);
      const priorRefs = new Set<string>();
      for (const t of sessionBefore.turns) {
        if (t.role === "assistant" && t.remoteMessageRef && t.requestKey !== existing.requestKey) {
          priorRefs.add(t.remoteMessageRef);
        }
      }
      const deltaCheck = this.validateNewTurnDelta({
        payload,
        expectedRemoteSessionRef: existing.remoteSessionRef,
        priorTurnSeq: existing.priorTurnSeq,
        priorRemoteMessageRefs: priorRefs,
      });
      if (!deltaCheck.ok) {
        const rejected = this.persistMemberTurn({
          ...existing,
          state: "outcome_unknown",
          stateLabel: AI_STUDIO_CHAT_MEMBER_STATE_LABELS.outcome_unknown,
          submissionPhase: "outcome_unknown",
          staleReplyRejectedCount: existing.staleReplyRejectedCount + 1,
          possibleConsumption: true,
          consumptionCheckRequired: true,
          errorCode: deltaCheck.code,
          errorMessage: deltaCheck.reason,
          evidenceSummary: `回查拦截疑似旧历史回答（staleReplyRejectedCount=${existing.staleReplyRejectedCount + 1}），继续禁止重投。`,
          updatedAt: nowIso,
        });
        return {
          ok: false,
          turnId,
          chatSessionId,
          remoteSessionRef: existing.remoteSessionRef,
          outcome: "unknown",
          state: "outcome_unknown",
          submissionPhase: "outcome_unknown",
          canRetrySafely: false,
          possibleConsumption: true,
          staleReplyRejectedCount: rejected.staleReplyRejectedCount,
          duplicateResendBlocked: true,
          reason: deltaCheck.reason,
          turn: rejected,
          session: this.buildSessionWithMemberData(projectId, chatSessionId),
          assistantTurn: null,
          paidApiFallbackCount: 0,
        };
      }

      const recorded = this.geminiChat.recordVerifiedMemberTurnPair({
        projectId,
        chatSessionId,
        userTurnId: turnId,
        requestKey: existing.requestKey,
        promptText: existing.promptText,
        replyText: deltaCheck.replyText,
        attachments: existing.attachmentManifest,
        remoteMessageRef: deltaCheck.remoteMessageRef,
        modelId: existing.modelId,
        accountAlias: existing.accountAlias,
        systemInstruction: existing.systemInstruction,
      });
      if (existing.boundTabId) {
        this.upsertSessionBinding({
          chatSessionId,
          projectId,
          remoteSessionRef: existing.remoteSessionRef,
          boundTabId: existing.boundTabId,
          lastTurnSeq: deltaCheck.turnSeq,
        });
      }
      const updated = this.persistMemberTurn({
        ...existing,
        remoteMessageRef: deltaCheck.remoteMessageRef,
        turnSeq: deltaCheck.turnSeq,
        replyText: deltaCheck.replyText,
        state: "reconciled_completed",
        stateLabel: AI_STUDIO_CHAT_MEMBER_STATE_LABELS.reconciled_completed,
        submissionPhase: "saved",
        possibleConsumption: true,
        consumptionCheckRequired: false,
        errorCode: null,
        errorMessage: null,
        evidenceSummary: `回查原会话 ${existing.remoteSessionRef} 确认已完成（turnSeq=${deltaCheck.turnSeq} · remoteMessageRef=${deltaCheck.remoteMessageRef}），零重复提交。`,
        updatedAt: nowIso,
      });
      if (ledger) {
        ledger.transitionLifecycle({
          jobId: ledgerJobId,
          stepId: ledgerStepId,
          attemptId: turnId,
          submissionPhase: "saved",
          remoteRef: deltaCheck.remoteMessageRef,
          evidenceSummary: updated.evidenceSummary,
          updatedAt: nowIso,
        });
      }
      return {
        ok: true,
        turnId,
        chatSessionId,
        remoteSessionRef: existing.remoteSessionRef,
        outcome: "completed",
        state: "reconciled_completed",
        submissionPhase: "saved",
        canRetrySafely: false,
        possibleConsumption: true,
        staleReplyRejectedCount: updated.staleReplyRejectedCount,
        duplicateResendBlocked: true,
        reason: updated.evidenceSummary,
        turn: updated,
        session: this.buildSessionWithMemberData(projectId, chatSessionId),
        assistantTurn: recorded.assistantTurn,
        paidApiFallbackCount: 0,
      };
    }

    if (resp.type !== "error" && remoteOutcome === "unsubmitted" && payload.confirmedUnsubmitted === true) {
      const updated = this.persistMemberTurn({
        ...existing,
        state: "reconciled_unsubmitted",
        stateLabel: AI_STUDIO_CHAT_MEMBER_STATE_LABELS.reconciled_unsubmitted,
        submissionPhase: "unsubmitted",
        possibleConsumption: false,
        consumptionCheckRequired: false,
        errorCode: null,
        errorMessage: null,
        evidenceSummary: `回查原会话 ${existing.remoteSessionRef} 明确证实该请求未提交且无消耗，允许安全重试。`,
        updatedAt: nowIso,
      });
      if (ledger) {
        ledger.transitionLifecycle({
          jobId: ledgerJobId,
          stepId: ledgerStepId,
          attemptId: turnId,
          submissionPhase: "unsubmitted",
          remoteRef: existing.remoteSessionRef,
          evidenceSummary: updated.evidenceSummary,
          updatedAt: nowIso,
        });
      }
      return {
        ok: true,
        turnId,
        chatSessionId,
        remoteSessionRef: existing.remoteSessionRef,
        outcome: "unsubmitted",
        state: "reconciled_unsubmitted",
        submissionPhase: "unsubmitted",
        canRetrySafely: true,
        possibleConsumption: false,
        staleReplyRejectedCount: updated.staleReplyRejectedCount,
        duplicateResendBlocked: false,
        reason: updated.evidenceSummary,
        turn: updated,
        session: this.buildSessionWithMemberData(projectId, chatSessionId),
        assistantTurn: null,
        paidApiFallbackCount: 0,
      };
    }

    if (resp.type !== "error" && remoteOutcome === "stopped") {
      const note =
        typeof payload.consumptionCheckNote === "string" && payload.consumptionCheckNote.trim()
          ? sanitizeDisplayText(payload.consumptionCheckNote, 240)
          : "回查确认远端已停止；停止不代表未消耗或退款，请核对账单或用量记录。";
      const updated = this.persistMemberTurn({
        ...existing,
        state: "stopped",
        stateLabel: AI_STUDIO_CHAT_MEMBER_STATE_LABELS.stopped,
        submissionPhase: "pending_settlement",
        possibleConsumption: true,
        consumptionCheckRequired: true,
        consumptionCheckNote: note,
        evidenceSummary: note,
        updatedAt: nowIso,
      });
      return {
        ok: true,
        turnId,
        chatSessionId,
        remoteSessionRef: existing.remoteSessionRef,
        outcome: "stopped",
        state: "stopped",
        submissionPhase: "pending_settlement",
        canRetrySafely: false,
        possibleConsumption: true,
        staleReplyRejectedCount: updated.staleReplyRejectedCount,
        duplicateResendBlocked: true,
        reason: note,
        turn: updated,
        session: this.buildSessionWithMemberData(projectId, chatSessionId),
        assistantTurn: null,
        paidApiFallbackCount: 0,
      };
    }

    return {
      ok: false,
      turnId,
      chatSessionId,
      remoteSessionRef: existing.remoteSessionRef,
      outcome: "unknown",
      state: existing.state,
      submissionPhase: existing.submissionPhase,
      canRetrySafely: false,
      possibleConsumption: true,
      staleReplyRejectedCount: existing.staleReplyRejectedCount,
      duplicateResendBlocked: true,
      reason: `回查原会话 ${existing.remoteSessionRef} 仍未取得明确结果，继续禁止重复发送。`,
      turn: existing,
      session: this.buildSessionWithMemberData(projectId, chatSessionId),
      assistantTurn: null,
      paidApiFallbackCount: 0,
    };
  }

  /** 复制单条回复（不含其他轮次）。 */
  copyReply(input: {
    projectId: string;
    chatSessionId: string;
    turnId: string;
  }): { turnId: string; chatSessionId: string; content: string; modelId: string } {
    const session = this.geminiChat.getSession(input.projectId, input.chatSessionId);
    const turn = session.turns.find((t) => t.turnId === input.turnId && t.role === "assistant");
    if (!turn) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "仅支持复制当前会话中的单条 Gemini 回答（assistant）。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请选择有效的回答 turnId。",
      });
    }
    return {
      turnId: turn.turnId,
      chatSessionId: session.chatSessionId,
      content: turn.content,
      modelId: turn.modelId,
    };
  }

  /** 原子保存单条回复（委托 GeminiChatEngine）。 */
  saveReply(input: {
    projectId: string;
    chatSessionId: string;
    turnId: string;
    outputDir: string;
    format?: "md" | "txt";
  }): { saved: AiStudioChatSaveReplyResult; session: AiStudioChatSessionDetail } {
    return this.geminiChat.saveReply(input);
  }

  /** 仅将用户选定的单条回复交给 Agent（不暴露其他轮次，不扩权 grantsNewSpendAuth = 0）。 */
  shareReplyWithAgent(input: {
    hubDb: HubDatabase;
    projectId: string;
    chatSessionId: string;
    turnId: string;
    callerRole: "panel" | "agent";
    purpose?: string;
    targetSummary?: string;
  }): ShareMemberReplyResult {
    const res = this.geminiChat.shareSingleReply({
      hubDb: input.hubDb,
      projectId: input.projectId,
      chatSessionId: input.chatSessionId,
      turnId: input.turnId,
      callerRole: input.callerRole,
      purpose: input.purpose,
      targetSummary: input.targetSummary,
      clock: this.clock,
    });
    if (res.shared.share.items.length !== 1) {
      throw new Error("单条回复交接不变量违背：items 长度必须严格等于 1。");
    }
    if (res.shared.share.grantsNewSpendAuth !== false) {
      throw new Error("单条回复交接不变量违背：grantsNewSpendAuth 必须为 false（不扩权）。");
    }
    return {
      turnId: res.shared.turnId,
      chatSessionId: res.shared.chatSessionId,
      share: res.shared.share,
      grantsNewSpendAuth: 0,
      excludedUnselectedTurns: true,
      session: res.session,
    };
  }

  private async runLiveStageCheck(input: {
    stage: AiStudioChatGateStage;
    projectId: string;
    expectedAccountAlias: string;
    expectedModel: string;
    expectedTabId: string;
    expectedRemoteSessionRef: string;
    attachments: AiStudioAttachmentManifestItem[];
  }): Promise<AiStudioChatGateCheckView> {
    const checkedAt = this.clock().toISOString();
    const digests = input.attachments.map((a) => a.sha256);
    if (!this.ipcClient) {
      return {
        stage: input.stage,
        passed: false,
        checkedAt,
        code: "IPC_CLIENT_UNAVAILABLE",
        reason: `${input.stage === "pre_upload" ? "上传前" : "提交前"}复查失败：本机 IPC 客户端不可用。`,
        accountAlias: null,
        modelId: null,
        billingConfirmed: "unknown",
        attachmentCount: input.attachments.length,
        attachmentDigests: digests,
        remoteSessionRef: input.expectedRemoteSessionRef,
      };
    }

    let reply;
    try {
      reply = await this.ipcClient.sendRequest("session_observe", {
        projectId: input.projectId,
        expectedTabId: input.expectedTabId,
        expectedSessionRef: input.expectedRemoteSessionRef,
        stage: input.stage,
      });
    } catch (err) {
      return {
        stage: input.stage,
        passed: false,
        checkedAt,
        code: "STAGE_CHECK_IPC_FAILED",
        reason: `${input.stage === "pre_upload" ? "上传前" : "提交前"}复查 IPC 异常：${sanitizeDisplayText(err instanceof Error ? err.message : String(err), 200)}`,
        accountAlias: null,
        modelId: null,
        billingConfirmed: "unknown",
        attachmentCount: input.attachments.length,
        attachmentDigests: digests,
        remoteSessionRef: input.expectedRemoteSessionRef,
      };
    }

    if (reply.type === "error") {
      return {
        stage: input.stage,
        passed: false,
        checkedAt,
        code: String(reply.payload.code ?? "STAGE_CHECK_REMOTE_ERROR"),
        reason: `${input.stage === "pre_upload" ? "上传前" : "提交前"}复查失败：${sanitizeDisplayText(String(reply.payload.message ?? "远端错误"), 200)}`,
        accountAlias: null,
        modelId: null,
        billingConfirmed: "unknown",
        attachmentCount: input.attachments.length,
        attachmentDigests: digests,
        remoteSessionRef: input.expectedRemoteSessionRef,
      };
    }

    const obs = reply.payload as unknown as SessionObservationResponse;
    return evaluateLiveStageObservation({
      stage: input.stage,
      obs,
      expectedAccountAlias: input.expectedAccountAlias,
      expectedModel: input.expectedModel,
      expectedTabId: input.expectedTabId,
      expectedRemoteSessionRef: input.expectedRemoteSessionRef,
      attachments: input.attachments,
      checkedAt,
    });
  }

  private validateNewTurnDelta(input: {
    payload: Record<string, unknown>;
    expectedRemoteSessionRef: string;
    priorTurnSeq: number;
    priorRemoteMessageRefs: Set<string>;
  }):
    | { ok: true; turnSeq: number; remoteMessageRef: string; replyText: string }
    | { ok: false; code: string; reason: string } {
    const { payload, expectedRemoteSessionRef, priorTurnSeq, priorRemoteMessageRefs } = input;
    const remoteSessionRef = typeof payload.remoteSessionRef === "string" ? payload.remoteSessionRef : null;
    if (!remoteSessionRef || remoteSessionRef !== expectedRemoteSessionRef) {
      return {
        ok: false,
        code: "CROSS_SESSION_REPLY_REJECTED",
        reason: `远端返回会话引用（${remoteSessionRef ?? "空"}）与已绑定会话（${expectedRemoteSessionRef}）不一致，已拒绝接收。`,
      };
    }

    if (payload.isNewTurnDelta === false) {
      return {
        ok: false,
        code: "STALE_REPLY_REJECTED",
        reason: "远端明确标记该回复非本轮新增结果（疑似历史旧回答），已拒绝采纳。",
      };
    }

    const turnSeq = Number(payload.turnSeq);
    if (!Number.isInteger(turnSeq) || turnSeq <= priorTurnSeq) {
      return {
        ok: false,
        code: "STALE_REPLY_REJECTED",
        reason: `远端返回轮次号（turnSeq=${String(payload.turnSeq)}）未大于上一轮（priorTurnSeq=${priorTurnSeq}），已拒绝将历史旧回答当作本轮新结果。`,
      };
    }

    const remoteMessageRef =
      typeof payload.remoteMessageRef === "string" ? payload.remoteMessageRef.trim() : "";
    if (!remoteMessageRef) {
      return {
        ok: false,
        code: "MISSING_REMOTE_MESSAGE_REF",
        reason: "远端缺少本轮新增回复的 remoteMessageRef，无法证明不是历史旧回答。",
      };
    }
    if (priorRemoteMessageRefs.has(remoteMessageRef)) {
      return {
        ok: false,
        code: "STALE_REPLY_REJECTED",
        reason: `远端返回的 remoteMessageRef（${remoteMessageRef}）已存在于历史轮次，已拒绝重复采纳旧回答。`,
      };
    }

    const rawReply = typeof payload.replyText === "string" ? payload.replyText : "";
    const replyText = sanitizeMultilineText(rawReply, MAX_REPLY_CHARS);
    if (!replyText) {
      return {
        ok: false,
        code: "EMPTY_NEW_TURN_REPLY",
        reason: "远端本轮新增回复为空，已拒绝写入。",
      };
    }
    if (detectSensitivePatterns(replyText).length > 0) {
      return {
        ok: false,
        code: HUB_ERROR_CODES.SENSITIVE_ATTACHMENT_BLOCKED,
        reason: "远端回复命中敏感模式，已拦截入库。",
      };
    }

    return { ok: true, turnSeq, remoteMessageRef, replyText };
  }
}

export type { AttachmentChunkPayload };
