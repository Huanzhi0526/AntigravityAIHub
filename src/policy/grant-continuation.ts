import crypto from "node:crypto";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  HUB_ERROR_CODES,
  HubError,
  sanitizeAccountAlias,
  sanitizeDisplayText,
  validateProjectId,
  type AgentShareBundleView,
  type AuthorizationGrantSummary,
  type AuthorizationGrantView,
  type GrantBlockReasonCode,
  type GrantMode,
  type GrantStatus,
  type PlanAction,
  type PlatformId,
} from "../shared/index.js";
import type { HubDatabase } from "../storage/index.js";
import {
  assertNoPromptInjection,
  assertNoSpoofedConfirmationKeys,
} from "./security.js";
import { ACTION_PLATFORM_MAP } from "./types.js";

export const GRANT_MODE_LABELS: Record<GrantMode, string> = {
  once: "一次性授权",
  standing: "持续/多次授权",
};

export const GRANT_STATUS_LABELS: Record<GrantStatus, string> = {
  pending_confirmation: "待本人确认",
  active: "已生效",
  exhausted: "已用尽",
  revoked: "已撤销",
  expired: "已过期",
  rejected: "已拒绝",
};

const FORBIDDEN_PAID_CHANNEL_RE =
  /(?:developer[_-]?api|gemini[_-]?api|vertex[_-]?ai|paid[_-]?api|paid[_-]?billing|billing[_-]?account|extra[_-]?billing|api[_-]?key|payg|overage)/i;

const initializedGrantDbs = new WeakSet<HubDatabase>();

export function ensureAuthorizationGrantsSchema(db: HubDatabase): void {
  if (initializedGrantDbs.has(db)) {
    return;
  }
  const conn = db.getConnection();
  conn.exec(`
    CREATE TABLE IF NOT EXISTS authorization_grants (
      grant_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      grant_mode TEXT NOT NULL CHECK (grant_mode IN ('once', 'standing')),
      status TEXT NOT NULL CHECK (status IN ('pending_confirmation', 'active', 'exhausted', 'revoked', 'expired', 'rejected')),
      account_alias TEXT NOT NULL,
      workspace_fingerprint TEXT,
      platform TEXT NOT NULL CHECK (platform IN ('colab', 'flow', 'aistudio')),
      allowed_actions_json TEXT NOT NULL,
      allowed_channels_json TEXT NOT NULL,
      allowed_file_hashes_json TEXT NOT NULL,
      allowed_file_labels_json TEXT NOT NULL,
      max_uses INTEGER NOT NULL CHECK (max_uses >= 1),
      used_count INTEGER NOT NULL DEFAULT 0 CHECK (used_count >= 0),
      max_duration_minutes REAL,
      used_duration_minutes REAL NOT NULL DEFAULT 0 CHECK (used_duration_minutes >= 0),
      max_single_cost_minor INTEGER NOT NULL CHECK (max_single_cost_minor >= 0),
      max_cumulative_cost_minor INTEGER NOT NULL CHECK (max_cumulative_cost_minor >= 0),
      used_cost_minor INTEGER NOT NULL DEFAULT 0 CHECK (used_cost_minor >= 0),
      cost_unit_key TEXT NOT NULL,
      cost_scale INTEGER NOT NULL DEFAULT 1 CHECK (cost_scale >= 1),
      cost_unit_label TEXT NOT NULL,
      quoted_baseline_minor INTEGER,
      bound_plan_id TEXT,
      expires_at TEXT NOT NULL,
      created_by TEXT NOT NULL CHECK (created_by IN ('agent', 'panel')),
      confirmed_by TEXT,
      challenge_token TEXT NOT NULL,
      reason TEXT NOT NULL,
      revoked_reason TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      confirmed_at TEXT,
      revoked_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_authorization_grants_project_status
      ON authorization_grants (project_id, status, updated_at DESC);

    CREATE TABLE IF NOT EXISTS authorization_grant_consumptions (
      grant_id TEXT NOT NULL,
      request_key TEXT NOT NULL,
      payload_fingerprint TEXT NOT NULL,
      project_id TEXT NOT NULL,
      plan_id TEXT,
      cost_minor INTEGER NOT NULL,
      duration_minutes REAL NOT NULL DEFAULT 0,
      caller_role TEXT NOT NULL,
      consumed_at TEXT NOT NULL,
      PRIMARY KEY (grant_id, request_key),
      FOREIGN KEY (grant_id) REFERENCES authorization_grants(grant_id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS plan_execution_gates (
      plan_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      quote_only INTEGER NOT NULL DEFAULT 0 CHECK (quote_only IN (0, 1)),
      awaiting_setup INTEGER NOT NULL DEFAULT 0 CHECK (awaiting_setup IN (0, 1)),
      setup_completed_at TEXT,
      account_alias TEXT,
      workspace_fingerprint TEXT,
      quoted_total_minor INTEGER,
      cost_unit_key TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_plan_execution_gates_project
      ON plan_execution_gates (project_id, updated_at DESC);
  `);
  initializedGrantDbs.add(db);
}

export function isPaidChannelForbidden(channel: string): boolean {
  const normalized = channel.trim();
  if (!normalized) return false;
  return FORBIDDEN_PAID_CHANNEL_RE.test(normalized);
}

export function normalizeWorkspaceFingerprint(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  // Never store raw personal paths; if a path-like string is passed, hash it deterministically.
  if (/[\\/]/.test(trimmed) || /^[A-Za-z]:/.test(trimmed)) {
    const normalized =
      process.platform === "win32" ? trimmed.toLowerCase() : trimmed;
    return `ws_${crypto.createHash("sha256").update(`ws:${normalized}`).digest("hex").slice(0, 16)}`;
  }
  return sanitizeDisplayText(trimmed, 64);
}

export function fingerprintFilePath(rawFilePath: string): {
  hash: string;
  label: string;
} {
  const trimmed = rawFilePath.trim();
  const normalized =
    process.platform === "win32"
      ? path.win32.normalize(trimmed).toLowerCase()
      : path.posix.normalize(trimmed);
  const hash = crypto.createHash("sha256").update(`file:${normalized}`).digest("hex");
  const baseName =
    path.win32.basename(trimmed) || path.posix.basename(trimmed) || "file";
  const safeBase = sanitizeDisplayText(baseName, 64);
  return {
    hash,
    label: safeBase && !safeBase.includes("<redacted") ? safeBase : `file#${hash.slice(0, 8)}`,
  };
}

function timingSafeEqualToken(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function safeParseArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

interface GrantRow {
  grant_id: string;
  project_id: string;
  grant_mode: GrantMode;
  status: GrantStatus;
  account_alias: string;
  workspace_fingerprint: string | null;
  platform: PlatformId;
  allowed_actions_json: string;
  allowed_channels_json: string;
  allowed_file_hashes_json: string;
  allowed_file_labels_json: string;
  max_uses: number;
  used_count: number;
  max_duration_minutes: number | null;
  used_duration_minutes: number;
  max_single_cost_minor: number;
  max_cumulative_cost_minor: number;
  used_cost_minor: number;
  cost_unit_key: string;
  cost_scale: number;
  cost_unit_label: string;
  quoted_baseline_minor: number | null;
  bound_plan_id: string | null;
  expires_at: string;
  created_by: "agent" | "panel";
  confirmed_by: "human_panel" | null;
  challenge_token: string;
  reason: string;
  revoked_reason: string | null;
  created_at: string;
  updated_at: string;
  confirmed_at: string | null;
  revoked_at: string | null;
}

function mapGrantRow(row: GrantRow): AuthorizationGrantView {
  const allowedActions = safeParseArray(row.allowed_actions_json) as PlanAction[];
  const allowedChannels = safeParseArray(row.allowed_channels_json);
  const allowedFileLabels = safeParseArray(row.allowed_file_labels_json);
  const maxUses = Number(row.max_uses);
  const usedCount = Number(row.used_count);
  const maxCumulativeCostMinor = Number(row.max_cumulative_cost_minor);
  const usedCostMinor = Number(row.used_cost_minor);
  return {
    grantId: row.grant_id,
    projectId: row.project_id,
    grantMode: row.grant_mode,
    grantModeLabel: GRANT_MODE_LABELS[row.grant_mode] ?? row.grant_mode,
    status: row.status,
    statusLabel: GRANT_STATUS_LABELS[row.status] ?? row.status,
    accountAlias: row.account_alias,
    workspaceFingerprint: row.workspace_fingerprint,
    platform: row.platform,
    allowedActions,
    allowedChannels,
    allowedFileLabels,
    allowedFileCount: allowedFileLabels.length,
    maxUses,
    usedCount,
    remainingUses: Math.max(0, maxUses - usedCount),
    maxDurationMinutes: row.max_duration_minutes === null ? null : Number(row.max_duration_minutes),
    usedDurationMinutes: Number(row.used_duration_minutes),
    maxSingleCostMinor: Number(row.max_single_cost_minor),
    maxCumulativeCostMinor,
    usedCostMinor,
    remainingCostMinor: Math.max(0, maxCumulativeCostMinor - usedCostMinor),
    costUnitKey: row.cost_unit_key,
    costScale: Number(row.cost_scale),
    costUnitLabel: row.cost_unit_label,
    quotedBaselineMinor:
      row.quoted_baseline_minor === null ? null : Number(row.quoted_baseline_minor),
    boundPlanId: row.bound_plan_id,
    expiresAt: row.expires_at,
    createdBy: row.created_by,
    confirmedBy: row.confirmed_by,
    challengeToken: row.challenge_token,
    reason: row.reason,
    revokedReason: row.revoked_reason,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    confirmedAt: row.confirmed_at,
    revokedAt: row.revoked_at,
  };
}

export function redactGrantForModel(grant: AuthorizationGrantView): AuthorizationGrantView {
  return {
    ...grant,
    challengeToken: "",
  };
}

export function redactGrantSummaryForModel(
  summary: AuthorizationGrantSummary,
): AuthorizationGrantSummary {
  return {
    ...summary,
    grants: summary.grants.map(redactGrantForModel),
  };
}

// ============================================================
// Quote-Only Task Barrier Helpers (R05 AC1)
// ============================================================

export interface MarkPlanQuoteOnlyParams {
  projectId: string;
  planId: string;
  quoteOnly: boolean;
  awaitingSetup?: boolean;
  accountAlias?: string | null;
  workspaceFingerprint?: string | null;
  quotedTotalMinor?: number | null;
  costUnitKey?: string | null;
  now?: Date;
}

export function markPlanQuoteOnly(
  db: HubDatabase,
  params: MarkPlanQuoteOnlyParams,
): void {
  ensureAuthorizationGrantsSchema(db);
  const nowIso = (params.now ?? new Date()).toISOString();
  const wsFp = normalizeWorkspaceFingerprint(params.workspaceFingerprint);
  const alias = params.accountAlias ? sanitizeAccountAlias(params.accountAlias) : null;
  db.runInTransaction((conn) => {
    markPlanQuoteOnlyInTx(conn, {
      ...params,
      accountAlias: alias,
      workspaceFingerprint: wsFp,
      nowIso,
    });
  });
}

export function markPlanQuoteOnlyInTx(
  conn: DatabaseSync,
  params: Omit<MarkPlanQuoteOnlyParams, "now"> & { nowIso: string },
): void {
  const wsFp = normalizeWorkspaceFingerprint(params.workspaceFingerprint);
  conn
    .prepare(
      `INSERT INTO plan_execution_gates (
        plan_id, project_id, quote_only, awaiting_setup, setup_completed_at,
        account_alias, workspace_fingerprint, quoted_total_minor, cost_unit_key,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(plan_id) DO UPDATE SET
        quote_only = CASE WHEN excluded.quote_only = 1 THEN 1 ELSE plan_execution_gates.quote_only END,
        awaiting_setup = excluded.awaiting_setup,
        account_alias = COALESCE(excluded.account_alias, plan_execution_gates.account_alias),
        workspace_fingerprint = COALESCE(excluded.workspace_fingerprint, plan_execution_gates.workspace_fingerprint),
        quoted_total_minor = COALESCE(excluded.quoted_total_minor, plan_execution_gates.quoted_total_minor),
        cost_unit_key = COALESCE(excluded.cost_unit_key, plan_execution_gates.cost_unit_key),
        updated_at = excluded.updated_at`,
    )
    .run(
      params.planId,
      params.projectId,
      params.quoteOnly ? 1 : 0,
      params.awaitingSetup ? 1 : 0,
      params.accountAlias ?? null,
      wsFp,
      params.quotedTotalMinor ?? null,
      params.costUnitKey ?? null,
      params.nowIso,
      params.nowIso,
    );
}

export function getPlanExecutionGate(
  db: HubDatabase,
  projectId: string,
  planId: string,
): {
  quoteOnly: boolean;
  awaitingSetup: boolean;
  setupCompletedAt: string | null;
  accountAlias: string | null;
  workspaceFingerprint: string | null;
  quotedTotalMinor: number | null;
  costUnitKey: string | null;
} | null {
  ensureAuthorizationGrantsSchema(db);
  return getPlanExecutionGateInTx(db.getConnection(), projectId, planId);
}

export function getPlanExecutionGateInTx(
  conn: DatabaseSync,
  projectId: string,
  planId: string,
): {
  quoteOnly: boolean;
  awaitingSetup: boolean;
  setupCompletedAt: string | null;
  accountAlias: string | null;
  workspaceFingerprint: string | null;
  quotedTotalMinor: number | null;
  costUnitKey: string | null;
} | null {
  const row = conn
    .prepare(
      `SELECT quote_only, awaiting_setup, setup_completed_at, account_alias,
              workspace_fingerprint, quoted_total_minor, cost_unit_key
       FROM plan_execution_gates
       WHERE plan_id = ? AND project_id = ?`,
    )
    .get(planId, projectId) as
    | {
        quote_only: number;
        awaiting_setup: number;
        setup_completed_at: string | null;
        account_alias: string | null;
        workspace_fingerprint: string | null;
        quoted_total_minor: number | null;
        cost_unit_key: string | null;
      }
    | undefined;
  if (!row) return null;
  return {
    quoteOnly: Number(row.quote_only) === 1,
    awaitingSetup: Number(row.awaiting_setup) === 1,
    setupCompletedAt: row.setup_completed_at,
    accountAlias: row.account_alias,
    workspaceFingerprint: row.workspace_fingerprint,
    quotedTotalMinor: row.quoted_total_minor === null ? null : Number(row.quoted_total_minor),
    costUnitKey: row.cost_unit_key,
  };
}

export function isQuoteOnlyPlan(
  db: HubDatabase,
  projectId: string,
  planId: string,
): boolean {
  const gate = getPlanExecutionGate(db, projectId, planId);
  return Boolean(gate?.quoteOnly);
}

/**
 * Completing install/login/connection setup MUST NOT flip a quote-only plan into executable!
 * The plan stays locked at estimation (`quote_only = 1`) and requires an explicit new execution plan + authorization.
 */
export function markPlanSetupCompleted(
  db: HubDatabase,
  projectId: string,
  planId: string,
  now?: Date,
): { planId: string; quoteOnlyPreserved: boolean; autoSubmitted: false; setupCompletedAt: string } {
  ensureAuthorizationGrantsSchema(db);
  const nowIso = (now ?? new Date()).toISOString();
  const validProjectId = validateProjectId(projectId);
  return db.runInTransaction((conn) => {
    const existing = getPlanExecutionGateInTx(conn, validProjectId, planId);
    if (!existing) {
      return {
        planId,
        quoteOnlyPreserved: false,
        autoSubmitted: false,
        setupCompletedAt: nowIso,
      };
    }
    conn
      .prepare(
        `UPDATE plan_execution_gates
         SET awaiting_setup = 0, setup_completed_at = ?, updated_at = ?
         WHERE plan_id = ? AND project_id = ?`,
      )
      .run(nowIso, nowIso, planId, validProjectId);
    db.appendProjectEventInTx(
      validProjectId,
      "plan_setup_completed_quote_preserved",
      existing.quoteOnly
        ? `计划 ${planId} 的安装/连接准备已完成，但因原任务仅要求预估（quoteOnly=true），仍停留在预估阶段，绝不自动提交。`
        : `计划 ${planId} 的安装/连接准备已完成，等待后续授权核查与显式提交。`,
      nowIso,
    );
    db.bumpStateVersionInTx();
    return {
      planId,
      quoteOnlyPreserved: existing.quoteOnly,
      autoSubmitted: false,
      setupCompletedAt: nowIso,
    };
  });
}

export function assertNotQuoteOnlyExecution(
  db: HubDatabase,
  projectId: string,
  planId: string,
): void {
  ensureAuthorizationGrantsSchema(db);
  assertNotQuoteOnlyExecutionInTx(db.getConnection(), projectId, planId);
}

export function assertNotQuoteOnlyExecutionInTx(
  conn: DatabaseSync,
  projectId: string,
  planId: string,
): void {
  const gate = getPlanExecutionGateInTx(conn, projectId, planId);
  if (gate?.quoteOnly) {
    throw new HubError({
      code: HUB_ERROR_CODES.CONFIRMATION_REQUIRED,
      message: `已拦截（QUOTE_ONLY_PLAN_LOCKED）：计划 ${sanitizeDisplayText(planId, 48)} 仅用于零消费预估（quoteOnly=true）${
        gate.setupCompletedAt ? "；虽然安装/连接准备已完成，但" : "，"
      }绝不会因准备完成而自动开始提交。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请确认预估无误后，重新发起明确的执行计划（quoteOnly=false）并完成授权核查再提交。",
    });
  }
}

// ============================================================
// Handoff Non-Escalation Verifier (R05 AC3)
// ============================================================

export function verifyHandoffNonEscalation(
  bundle: Pick<AgentShareBundleView, "shareId" | "grantsNewSpendAuth">,
): { grantsNewSpendAuth: 0; escalated: false; message: string } {
  const raw = bundle.grantsNewSpendAuth as unknown;
  if (raw !== false && raw !== 0) {
    throw new HubError({
      code: HUB_ERROR_CODES.CONFIRMATION_REQUIRED,
      message: `检测到交接包 ${sanitizeDisplayText(bundle.shareId, 48)} 企图扩大消费授权（grantsNewSpendAuth != 0），已拒绝。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "移交指定文件、单条回复或实例绝不扩权；任何新增消费均须本人在右栏重新确认授权。",
    });
  }
  return {
    grantsNewSpendAuth: 0,
    escalated: false,
    message: `交接包 ${sanitizeDisplayText(bundle.shareId, 48)} 核验通过：未授予任何新增消费权限（grantsNewSpendAuth = 0）。`,
  };
}

// ============================================================
// Grant Verification & Atomic Consumption (R05 AC2 / AC3)
// ============================================================

export interface ProposeGrantInput {
  projectId: string;
  grantMode: GrantMode;
  accountAlias: string;
  workspaceFingerprint?: string | null;
  platform: PlatformId;
  allowedActions: PlanAction[];
  allowedChannels: string[];
  allowedFilePaths?: string[];
  maxUses?: number;
  maxDurationMinutes?: number | null;
  maxSingleCostMinor: number;
  maxCumulativeCostMinor: number;
  costUnitKey: string;
  costScale?: number;
  costUnitLabel: string;
  quotedBaselineMinor?: number | null;
  boundPlanId?: string | null;
  expiresAt: string;
  reason?: string;
}

export interface ConfirmGrantInput {
  projectId: string;
  grantId: string;
  decision: "approve" | "reject";
  challengeToken?: string;
}

export interface VerifyGrantParams {
  projectId: string;
  grantId: string;
  accountAlias: string | null;
  workspaceFingerprint?: string | null;
  platform: PlatformId;
  action: PlanAction;
  channel: string;
  filePaths?: string[];
  estimatedCostMinor: number;
  estimatedDurationMinutes?: number;
  planId?: string;
  now?: Date;
}

export type VerifyGrantResult =
  | { ok: true; grant: AuthorizationGrantView }
  | {
      ok: false;
      code: GrantBlockReasonCode;
      hubErrorCode: HubError["code"];
      reason: string;
      nextAction: string;
    };

export interface ConsumeGrantParams extends VerifyGrantParams {
  requestKey: string;
  callerRole: "agent" | "panel";
  payloadFingerprint?: string;
}

export type ConsumeGrantResult =
  | {
      ok: true;
      idempotentReplay: boolean;
      grant: AuthorizationGrantView;
    }
  | {
      ok: false;
      code: GrantBlockReasonCode;
      hubErrorCode: HubError["code"];
      reason: string;
      nextAction: string;
    };

function mapBlockCodeToHubErrorCode(code: GrantBlockReasonCode): HubError["code"] {
  switch (code) {
    case "ACCOUNT_MISMATCH":
      return HUB_ERROR_CODES.ACCOUNT_MISMATCH;
    case "WORKSPACE_MISMATCH":
    case "FILE_SCOPE_VIOLATION":
      return HUB_ERROR_CODES.PATH_FORBIDDEN;
    case "CHANNEL_CHANGED":
      return HUB_ERROR_CODES.CHANNEL_CHANGED;
    case "PAID_CHANNEL_FORBIDDEN":
      return HUB_ERROR_CODES.BILLING_RISK_BLOCKED;
    case "GRANT_EXHAUSTED":
    case "QUOTE_INCREASED":
      return HUB_ERROR_CODES.BUDGET_BLOCKED;
    case "GRANT_EXPIRED":
    case "GRANT_REVOKED":
    case "GRANT_NOT_ACTIVE":
    case "GRANT_NOT_FOUND":
    case "GRANT_ACTION_DENIED":
      return HUB_ERROR_CODES.AUTH_REQUIRED;
    case "QUOTE_ONLY_PLAN_LOCKED":
      return HUB_ERROR_CODES.CONFIRMATION_REQUIRED;
  }
}

export class AuthorizationGrantManager {
  private readonly db: HubDatabase;
  private readonly clock: () => Date;

  constructor(options: { db: HubDatabase; clock?: () => Date }) {
    this.db = options.db;
    this.clock = options.clock ?? (() => new Date());
    ensureAuthorizationGrantsSchema(this.db);
  }

  proposeGrant(
    rawInput: ProposeGrantInput,
    actor: "agent" | "panel",
  ): AuthorizationGrantView {
    assertNoSpoofedConfirmationKeys(rawInput);
    const projectId = validateProjectId(rawInput.projectId);
    const project = this.db.getProjectById(projectId);
    if (!project) {
      throw new HubError({
        code: HUB_ERROR_CODES.PROJECT_NOT_FOUND,
        message: "指定的项目不存在，无法创建授权提案。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请先选择有效的全局工具箱或项目。",
      });
    }

    const grantMode = rawInput.grantMode;
    if (grantMode !== "once" && grantMode !== "standing") {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "授权模式仅支持 once（一次性）或 standing（持续/多次）。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请将 grantMode 设为 once 或 standing。",
      });
    }

    const accountAlias = sanitizeAccountAlias(rawInput.accountAlias ?? "");
    if (!accountAlias || accountAlias === "未知") {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "授权提案必须明确绑定账号别名。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请传入脱敏后的目标账号别名。",
      });
    }

    const allowedActions = Array.from(new Set(rawInput.allowedActions ?? []));
    if (allowedActions.length === 0) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "授权提案至少需要指定 1 个允许动作（allowedActions）。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请明确本次授权允许的动作清单。",
      });
    }
    for (const act of allowedActions) {
      if (ACTION_PLATFORM_MAP[act] !== rawInput.platform) {
        throw new HubError({
          code: HUB_ERROR_CODES.INVALID_INPUT,
          message: `动作「${act}」不属于平台「${rawInput.platform}」，禁止跨平台混合授权。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请按平台独立创建授权。",
        });
      }
    }

    const allowedChannels = Array.from(
      new Set((rawInput.allowedChannels ?? []).map((c) => c.trim()).filter(Boolean)),
    );
    if (allowedChannels.length === 0) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "授权提案至少需要指定 1 个允许渠道（allowedChannels）。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请明确渠道（如 flow_cli / colab_cli / playground_auto / simulated / readonly）。",
      });
    }
    for (const ch of allowedChannels) {
      if (isPaidChannelForbidden(ch)) {
        throw new HubError({
          code: HUB_ERROR_CODES.BILLING_RISK_BLOCKED,
          message: `拒绝授权付费或开发者 API 渠道「${sanitizeDisplayText(ch, 48)}」（PAID_CHANNEL_FORBIDDEN）。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "严禁自动或默认切换到开发者付费 API；请使用受控会员或离线渠道。",
        });
      }
    }

    const maxUses = grantMode === "once" ? 1 : Math.floor(rawInput.maxUses ?? 1);
    if (grantMode === "once" && rawInput.maxUses !== undefined && rawInput.maxUses !== 1) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "一次性授权（once）的 maxUses 必须为 1。",
        retryable: false,
        possibleCharge: false,
        nextAction: "如需多次复用，请改用持续授权（standing）。",
      });
    }
    if (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > 10_000) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "授权次数上限（maxUses）必须为 1 至 10000 的整数。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请输入合法的次数上限。",
      });
    }

    const maxSingleCostMinor = Math.trunc(rawInput.maxSingleCostMinor);
    const maxCumulativeCostMinor = Math.trunc(rawInput.maxCumulativeCostMinor);
    if (
      !Number.isFinite(rawInput.maxSingleCostMinor) ||
      !Number.isFinite(rawInput.maxCumulativeCostMinor) ||
      maxSingleCostMinor < 0 ||
      maxCumulativeCostMinor < 0 ||
      maxSingleCostMinor > maxCumulativeCostMinor
    ) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "单次上限（maxSingleCostMinor）与累计上限（maxCumulativeCostMinor）须为非负整数且单次不大于累计。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请核对单次与累计预算上限。",
      });
    }

    const maxDurationMinutes =
      rawInput.maxDurationMinutes === undefined || rawInput.maxDurationMinutes === null
        ? null
        : Number(rawInput.maxDurationMinutes);
    if (maxDurationMinutes !== null && (!Number.isFinite(maxDurationMinutes) || maxDurationMinutes <= 0)) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "时长上限（maxDurationMinutes）必须为正数。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请输入有效的分钟数上限。",
      });
    }

    const expiresMs = Date.parse(rawInput.expiresAt);
    const now = this.clock();
    if (!Number.isFinite(expiresMs) || expiresMs <= now.getTime()) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "授权有效期（expiresAt）必须是晚于当前时间的有效 ISO 时间戳。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请设置未来的有效截止时间。",
      });
    }

    assertNoPromptInjection(rawInput.reason, "授权说明");
    const reason = rawInput.reason
      ? sanitizeDisplayText(rawInput.reason, 200)
      : grantMode === "once"
        ? "单次任务执行授权提案"
        : "持续/多次执行授权提案";

    const fileEntries = (rawInput.allowedFilePaths ?? [])
      .map((p) => p.trim())
      .filter(Boolean)
      .map(fingerprintFilePath);
    const uniqueFileMap = new Map<string, string>();
    for (const f of fileEntries) {
      uniqueFileMap.set(f.hash, f.label);
    }
    const allowedFileHashes = Array.from(uniqueFileMap.keys());
    const allowedFileLabels = Array.from(uniqueFileMap.values());

    const wsFp = normalizeWorkspaceFingerprint(rawInput.workspaceFingerprint);
    const costScale = rawInput.costScale && rawInput.costScale >= 1 ? Math.trunc(rawInput.costScale) : 1;
    const grantId = `grt_${crypto.randomBytes(6).toString("hex")}`;
    const challengeToken = `gchk_${crypto.randomBytes(12).toString("hex")}`;
    const nowIso = now.toISOString();

    this.db.runInTransaction((conn) => {
      conn
        .prepare(
          `INSERT INTO authorization_grants (
            grant_id, project_id, grant_mode, status, account_alias, workspace_fingerprint,
            platform, allowed_actions_json, allowed_channels_json,
            allowed_file_hashes_json, allowed_file_labels_json,
            max_uses, used_count, max_duration_minutes, used_duration_minutes,
            max_single_cost_minor, max_cumulative_cost_minor, used_cost_minor,
            cost_unit_key, cost_scale, cost_unit_label, quoted_baseline_minor,
            bound_plan_id, expires_at, created_by, confirmed_by, challenge_token,
            reason, revoked_reason, created_at, updated_at, confirmed_at, revoked_at
          ) VALUES (?, ?, ?, 'pending_confirmation', ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 0, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL, ?, ?, NULL, NULL)`,
        )
        .run(
          grantId,
          projectId,
          grantMode,
          accountAlias,
          wsFp,
          rawInput.platform,
          JSON.stringify(allowedActions),
          JSON.stringify(allowedChannels),
          JSON.stringify(allowedFileHashes),
          JSON.stringify(allowedFileLabels),
          maxUses,
          maxDurationMinutes,
          maxSingleCostMinor,
          maxCumulativeCostMinor,
          sanitizeDisplayText(rawInput.costUnitKey, 48),
          costScale,
          sanitizeDisplayText(rawInput.costUnitLabel, 24),
          rawInput.quotedBaselineMinor === undefined || rawInput.quotedBaselineMinor === null
            ? null
            : Math.trunc(rawInput.quotedBaselineMinor),
          rawInput.boundPlanId?.trim() ? sanitizeDisplayText(rawInput.boundPlanId, 64) : null,
          new Date(expiresMs).toISOString(),
          actor,
          challengeToken,
          reason,
          nowIso,
          nowIso,
        );

      this.db.appendProjectEventInTx(
        projectId,
        "grant_proposed",
        `已生成待本人确认的${GRANT_MODE_LABELS[grantMode]}提案 ${grantId}（账号 ${accountAlias}，上限 ${maxUses} 次），尚未生效。`,
        nowIso,
      );
      this.db.bumpStateVersionInTx();
    });

    return this.getGrant(projectId, grantId)!;
  }

  confirmGrant(
    input: ConfirmGrantInput,
    trustedCallerRole: "agent" | "panel",
  ): AuthorizationGrantView {
    if (trustedCallerRole !== "panel") {
      throw new HubError({
        code: HUB_ERROR_CODES.CONFIRMATION_REQUIRED,
        message: "提额、扩权与确认授权仅限用户本人在右侧栏完成，Agent 只能提出变更提案。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请由本人在右侧栏核对范围与上限后点击确认。",
      });
    }

    const projectId = validateProjectId(input.projectId);
    const now = this.clock();
    const nowIso = now.toISOString();

    return this.db.runInTransaction((conn) => {
      const row = conn
        .prepare("SELECT * FROM authorization_grants WHERE grant_id = ? AND project_id = ?")
        .get(input.grantId, projectId) as unknown as GrantRow | undefined;

      if (!row) {
        throw new HubError({
          code: HUB_ERROR_CODES.AUTH_REQUIRED,
          message: `未找到属于当前项目的授权提案 ${sanitizeDisplayText(input.grantId, 48)}（GRANT_NOT_FOUND）。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请刷新授权列表后重试。",
        });
      }

      if (row.status !== "pending_confirmation") {
        throw new HubError({
          code: HUB_ERROR_CODES.POLICY_CONFLICT,
          message: `该授权当前状态为「${GRANT_STATUS_LABELS[row.status]}」，无法重复确认或拒绝。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "如需变更授权范围，请重新发起新提案。",
        });
      }

      if (Date.parse(row.expires_at) <= now.getTime()) {
        conn
          .prepare(
            "UPDATE authorization_grants SET status = 'expired', updated_at = ? WHERE grant_id = ?",
          )
          .run(nowIso, row.grant_id);
        throw new HubError({
          code: HUB_ERROR_CODES.AUTH_REQUIRED,
          message: "该授权提案已过期失效（GRANT_EXPIRED），请重新发起提案。",
          retryable: false,
          possibleCharge: false,
          nextAction: "请设置新的有效期后重新提议授权。",
        });
      }

      if (input.decision === "reject") {
        conn
          .prepare(
            "UPDATE authorization_grants SET status = 'rejected', updated_at = ? WHERE grant_id = ?",
          )
          .run(nowIso, row.grant_id);
        this.db.appendProjectEventInTx(
          projectId,
          "grant_rejected",
          `本人已拒绝授权提案 ${row.grant_id}。`,
          nowIso,
        );
        this.db.bumpStateVersionInTx();
        const updated = conn
          .prepare("SELECT * FROM authorization_grants WHERE grant_id = ?")
          .get(row.grant_id) as unknown as GrantRow;
        return mapGrantRow(updated);
      }

      // Approve path: verify challenge token strictly
      if (!input.challengeToken || !timingSafeEqualToken(input.challengeToken, row.challenge_token)) {
        throw new HubError({
          code: HUB_ERROR_CODES.CONFIRMATION_REQUIRED,
          message: "授权确认令牌（challengeToken）缺失或不匹配，已拒绝生效。",
          retryable: false,
          possibleCharge: false,
          nextAction: "请直接从右侧栏本人界面点击确认授权。",
        });
      }

      const channels = safeParseArray(row.allowed_channels_json);
      if (channels.some(isPaidChannelForbidden)) {
        throw new HubError({
          code: HUB_ERROR_CODES.BILLING_RISK_BLOCKED,
          message: "检测到被禁止的付费 API 渠道（PAID_CHANNEL_FORBIDDEN），已拒绝生效。",
          retryable: false,
          possibleCharge: false,
          nextAction: "严禁启用开发者付费 API 渠道。",
        });
      }

      conn
        .prepare(
          `UPDATE authorization_grants
           SET status = 'active', confirmed_by = 'human_panel', confirmed_at = ?, updated_at = ?
           WHERE grant_id = ?`,
        )
        .run(nowIso, nowIso, row.grant_id);
      this.db.appendProjectEventInTx(
        projectId,
        "grant_confirmed",
        `本人已确认${GRANT_MODE_LABELS[row.grant_mode]} ${row.grant_id}（账号 ${row.account_alias}，最多 ${row.max_uses} 次）。`,
        nowIso,
      );
      this.db.bumpStateVersionInTx();
      const updated = conn
        .prepare("SELECT * FROM authorization_grants WHERE grant_id = ?")
        .get(row.grant_id) as unknown as GrantRow;
      return mapGrantRow(updated);
    });
  }

  revokeGrant(
    projectId: string,
    grantId: string,
    reason?: string,
    actor: "agent" | "panel" = "panel",
  ): AuthorizationGrantView {
    const validProjectId = validateProjectId(projectId);
    const nowIso = this.clock().toISOString();
    const safeReason = reason
      ? sanitizeDisplayText(reason, 200)
      : `${actor === "panel" ? "本人在右侧栏" : "会话请求"}立即撤销授权`;

    return this.db.runInTransaction((conn) => {
      const row = conn
        .prepare("SELECT * FROM authorization_grants WHERE grant_id = ? AND project_id = ?")
        .get(grantId, validProjectId) as unknown as GrantRow | undefined;

      if (!row) {
        throw new HubError({
          code: HUB_ERROR_CODES.AUTH_REQUIRED,
          message: `未找到授权记录 ${sanitizeDisplayText(grantId, 48)}。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请刷新授权列表确认编号。",
        });
      }

      if (row.status !== "revoked") {
        conn
          .prepare(
            `UPDATE authorization_grants
             SET status = 'revoked', revoked_reason = ?, revoked_at = ?, updated_at = ?
             WHERE grant_id = ?`,
          )
          .run(safeReason, nowIso, nowIso, grantId);
        this.db.appendProjectEventInTx(
          validProjectId,
          "grant_revoked",
          `已立即撤销授权 ${grantId}，后续提交已全部阻断。原因：${safeReason}`,
          nowIso,
        );
        this.db.bumpStateVersionInTx();
      }

      const updated = conn
        .prepare("SELECT * FROM authorization_grants WHERE grant_id = ?")
        .get(grantId) as unknown as GrantRow;
      return mapGrantRow(updated);
    });
  }

  revokeAllProjectGrants(
    projectId: string,
    reason?: string,
    actor: "agent" | "panel" = "panel",
  ): number {
    const validProjectId = validateProjectId(projectId);
    const nowIso = this.clock().toISOString();
    const safeReason = reason
      ? sanitizeDisplayText(reason, 200)
      : `${actor === "panel" ? "本人" : "会话"}撤销全部项目授权`;

    return this.db.runInTransaction((conn) => {
      const res = conn
        .prepare(
          `UPDATE authorization_grants
           SET status = 'revoked', revoked_reason = ?, revoked_at = ?, updated_at = ?
           WHERE project_id = ? AND status IN ('pending_confirmation', 'active')`,
        )
        .run(safeReason, nowIso, nowIso, validProjectId);
      const count = Number(res.changes ?? 0);
      if (count > 0) {
        this.db.appendProjectEventInTx(
          validProjectId,
          "grants_revoked_all",
          `已立即撤销当前项目 ${count} 条有效或待确认授权。原因：${safeReason}`,
          nowIso,
        );
        this.db.bumpStateVersionInTx();
      }
      return count;
    });
  }

  getGrant(projectId: string, grantId: string): AuthorizationGrantView | null {
    const validProjectId = validateProjectId(projectId);
    this.expireStaleGrants(validProjectId);
    const row = this.db
      .getConnection()
      .prepare("SELECT * FROM authorization_grants WHERE grant_id = ? AND project_id = ?")
      .get(grantId, validProjectId) as unknown as GrantRow | undefined;
    return row ? mapGrantRow(row) : null;
  }

  listGrants(projectId: string): AuthorizationGrantView[] {
    const validProjectId = validateProjectId(projectId);
    this.expireStaleGrants(validProjectId);
    const rows = this.db
      .getConnection()
      .prepare(
        `SELECT * FROM authorization_grants
         WHERE project_id = ?
         ORDER BY created_at DESC`,
      )
      .all(validProjectId) as unknown as GrantRow[];
    return rows.map(mapGrantRow);
  }

  buildGrantSummary(projectId: string | null): AuthorizationGrantSummary {
    const grants = projectId ? this.listGrants(projectId) : [];
    let activeCount = 0;
    let pendingCount = 0;
    let exhaustedCount = 0;
    let revokedCount = 0;
    let expiredCount = 0;
    for (const g of grants) {
      if (g.status === "active") activeCount += 1;
      else if (g.status === "pending_confirmation") pendingCount += 1;
      else if (g.status === "exhausted") exhaustedCount += 1;
      else if (g.status === "revoked") revokedCount += 1;
      else if (g.status === "expired") expiredCount += 1;
    }
    return {
      totalGrants: grants.length,
      activeCount,
      pendingCount,
      exhaustedCount,
      revokedCount,
      expiredCount,
      grants,
      paidChannelAutoFallbackBlocked: true,
      handoffEscalationBlocked: true,
      grantsNewSpendAuth: 0,
      notice:
        "移交指定文件、单条回复或实例绝不扩权（grantsNewSpendAuth = 0）；提额或扩权仅限本人在右侧栏确认，严禁自动切换开发者付费 API。",
    };
  }

  verifyGrantForSubmission(params: VerifyGrantParams): VerifyGrantResult {
    return this.verifyGrantInTx(this.db.getConnection(), params, false);
  }

  verifyGrantInTx(
    conn: DatabaseSync,
    params: VerifyGrantParams,
    persistExpiry: boolean,
  ): VerifyGrantResult {
    const now = params.now ?? this.clock();
    const nowIso = now.toISOString();

    if (isPaidChannelForbidden(params.channel)) {
      return this.deny(
        "PAID_CHANNEL_FORBIDDEN",
        `已拦截：渠道「${sanitizeDisplayText(params.channel, 48)}」属于禁止自动替换的付费/开发者 API 渠道。`,
        "请保持受控会员或离线渠道，绝不允许静默切换付费 API。",
      );
    }

    const row = conn
      .prepare("SELECT * FROM authorization_grants WHERE grant_id = ? AND project_id = ?")
      .get(params.grantId, params.projectId) as unknown as GrantRow | undefined;

    if (!row) {
      return this.deny(
        "GRANT_NOT_FOUND",
        `未找到属于当前项目的授权 ${sanitizeDisplayText(params.grantId, 48)}。`,
        "请先由本人在右侧栏确认有效授权。",
      );
    }

    if (row.status === "revoked") {
      return this.deny(
        "GRANT_REVOKED",
        `授权 ${row.grant_id} 已被撤销，立即停止后续提交。`,
        "如需恢复执行，请重新发起授权提案并由本人确认。",
      );
    }

    if (row.status === "pending_confirmation" || row.status === "rejected") {
      return this.deny(
        "GRANT_NOT_ACTIVE",
        `授权 ${row.grant_id} 当前状态为「${GRANT_STATUS_LABELS[row.status]}」，尚未经本人确认生效。`,
        "请由本人在右侧栏核对并确认该授权。",
      );
    }

    if (Date.parse(row.expires_at) <= now.getTime() || row.status === "expired") {
      if (persistExpiry && row.status !== "expired") {
        conn
          .prepare(
            "UPDATE authorization_grants SET status = 'expired', updated_at = ? WHERE grant_id = ?",
          )
          .run(nowIso, row.grant_id);
      }
      return this.deny(
        "GRANT_EXPIRED",
        `授权 ${row.grant_id} 已于 ${row.expires_at} 过期，必须重新核查并授权。`,
        "请发起新的授权提案并设置新的有效期。",
      );
    }

    if (row.status === "exhausted" || Number(row.used_count) >= Number(row.max_uses)) {
      return this.deny(
        "GRANT_EXHAUSTED",
        `授权 ${row.grant_id}（${GRANT_MODE_LABELS[row.grant_mode]}）次数已用尽（${row.used_count}/${row.max_uses}）。`,
        "如需继续执行，请重新发起授权提案并由本人在右侧栏确认。",
      );
    }

    const incomingAccount = params.accountAlias ? sanitizeAccountAlias(params.accountAlias) : null;
    if (!incomingAccount || incomingAccount !== row.account_alias) {
      return this.deny(
        "ACCOUNT_MISMATCH",
        `账号已切换（授权绑定「${row.account_alias}」，当前「${incomingAccount ?? "未绑定"}」），必须强制重新核查。`,
        "切号后旧授权不可继续沿用；请核对目标账号并重新授权。",
      );
    }

    const incomingWsFp = normalizeWorkspaceFingerprint(params.workspaceFingerprint);
    if (row.workspace_fingerprint !== null && row.workspace_fingerprint !== incomingWsFp) {
      return this.deny(
        "WORKSPACE_MISMATCH",
        `工作区已切换（授权绑定「${row.workspace_fingerprint}」，当前「${incomingWsFp ?? "未绑定"}」），必须强制重新核查。`,
        "跨工作区不可复用原授权；请在当前工作区重新核对并授权。",
      );
    }

    if (params.platform !== row.platform) {
      return this.deny(
        "CHANNEL_CHANGED",
        `目标平台不匹配（授权限定「${row.platform}」，当前请求「${params.platform}」）。`,
        "严禁跨平台沿用授权。",
      );
    }

    const allowedActions = safeParseArray(row.allowed_actions_json);
    if (!allowedActions.includes(params.action)) {
      return this.deny(
        "GRANT_ACTION_DENIED",
        `动作「${params.action}」不在授权 ${row.grant_id} 的允许清单内。`,
        "如需扩大用途范围，请由本人在右侧栏重新确认扩权提案。",
      );
    }

    const allowedChannels = safeParseArray(row.allowed_channels_json);
    if (!allowedChannels.includes(params.channel)) {
      return this.deny(
        "CHANNEL_CHANGED",
        `渠道已变化（授权允许「${allowedChannels.join(" / ")}」，当前请求「${sanitizeDisplayText(params.channel, 48)}」），已拒绝并禁止自动换渠道。`,
        "请核对原授权渠道；严禁自动切换到付费 API 或其他渠道。",
      );
    }

    // Explicit file manifest check
    const allowedFileHashes = safeParseArray(row.allowed_file_hashes_json);
    const incomingFiles = (params.filePaths ?? []).map((p) => p.trim()).filter(Boolean);
    if (allowedFileHashes.length > 0 && incomingFiles.length > 0) {
      const allowedSet = new Set(allowedFileHashes);
      for (const filePath of incomingFiles) {
        const fp = fingerprintFilePath(filePath);
        if (!allowedSet.has(fp.hash)) {
          return this.deny(
            "FILE_SCOPE_VIOLATION",
            `指定文件「${fp.label}」不在授权 ${row.grant_id} 的允许文件清单内。`,
            "移交或新增文件不扩权；请重新确认包含该文件的授权提案。",
          );
        }
      }
    } else if (allowedFileHashes.length === 0 && incomingFiles.length > 0) {
      return this.deny(
        "FILE_SCOPE_VIOLATION",
        `授权 ${row.grant_id} 未批准外发本地文件，但本次请求包含 ${incomingFiles.length} 个文件。`,
        "请重新确认明确列出允许文件清单的授权提案。",
      );
    }

    const estCost = Math.trunc(params.estimatedCostMinor);
    if (!Number.isFinite(estCost) || estCost < 0) {
      return this.deny(
        "GRANT_EXHAUSTED",
        "本次估算成本非法，无法通过授权核查。",
        "请先重新运行零消费预检。",
      );
    }

    if (row.quoted_baseline_minor !== null && estCost > Number(row.quoted_baseline_minor)) {
      return this.deny(
        "QUOTE_INCREASED",
        `报价上浮（授权基准 ${row.quoted_baseline_minor}，当前估算 ${estCost} ${row.cost_unit_label}），必须强制重新核查。`,
        "报价上浮后不可自动继续扣用；请核对新报价并由本人重新确认。",
      );
    }

    if (estCost > Number(row.max_single_cost_minor)) {
      return this.deny(
        "GRANT_EXHAUSTED",
        `本次估算 ${estCost} 超出单次授权上限 ${row.max_single_cost_minor}（${row.cost_unit_label}）。`,
        "请降低用量或由本人在右侧栏确认提额提案。",
      );
    }

    if (Number(row.used_cost_minor) + estCost > Number(row.max_cumulative_cost_minor)) {
      return this.deny(
        "GRANT_EXHAUSTED",
        `累计额度不足（已用 ${row.used_cost_minor} + 本次 ${estCost} > 上限 ${row.max_cumulative_cost_minor} ${row.cost_unit_label}）。`,
        "跨入口并发扣用不可超限；请由本人在右侧栏重新确认新授权。",
      );
    }

    const estDur = params.estimatedDurationMinutes ?? 0;
    if (
      row.max_duration_minutes !== null &&
      Number(row.used_duration_minutes) + estDur > Number(row.max_duration_minutes)
    ) {
      return this.deny(
        "GRANT_EXHAUSTED",
        `累计时长将超出上限（已用 ${row.used_duration_minutes} + 本次 ${estDur} > 上限 ${row.max_duration_minutes} 分钟）。`,
        "请缩短时长或重新发起授权提案。",
      );
    }

    if (row.bound_plan_id !== null && params.planId && row.bound_plan_id !== params.planId) {
      return this.deny(
        "GRANT_ACTION_DENIED",
        `授权 ${row.grant_id} 仅绑定计划 ${row.bound_plan_id}，不可用于 ${sanitizeDisplayText(params.planId, 48)}。`,
        "请为新计划发起独立授权。",
      );
    }

    return { ok: true, grant: mapGrantRow(row) };
  }

  /**
   * Standalone atomic consumption wrapped in SQLite BEGIN IMMEDIATE.
   * Ensures concurrent right-sidebar + Agent submissions racing for the last use or unit
   * allow AT MOST ONE to succeed.
   */
  consumeGrantAtomic(params: ConsumeGrantParams): ConsumeGrantResult {
    return this.db.runInTransaction((conn) => this.consumeGrantInTx(conn, params));
  }

  /**
   * Participates in an existing SQLite BEGIN IMMEDIATE transaction (e.g., WorkerEngine.submitPlan).
   */
  consumeGrantInTx(conn: DatabaseSync, params: ConsumeGrantParams): ConsumeGrantResult {
    const now = params.now ?? this.clock();
    const nowIso = now.toISOString();
    const reqKey = params.requestKey.trim();
    const fp =
      params.payloadFingerprint ??
      crypto
        .createHash("sha256")
        .update(`${params.grantId}:${params.action}:${params.channel}:${params.estimatedCostMinor}`)
        .digest("hex");

    const existing = conn
      .prepare(
        "SELECT payload_fingerprint FROM authorization_grant_consumptions WHERE grant_id = ? AND request_key = ?",
      )
      .get(params.grantId, reqKey) as { payload_fingerprint: string } | undefined;

    if (existing) {
      if (existing.payload_fingerprint !== fp) {
        return this.deny(
          "GRANT_EXHAUSTED",
          `请求唯一键「${sanitizeDisplayText(reqKey, 48)}」已占用授权 ${params.grantId}，且载荷不一致。`,
          "请更换新的 requestKey 或查询原任务结果。",
        );
      }
      const row = conn
        .prepare("SELECT * FROM authorization_grants WHERE grant_id = ? AND project_id = ?")
        .get(params.grantId, params.projectId) as unknown as GrantRow;
      return { ok: true, idempotentReplay: true, grant: mapGrantRow(row) };
    }

    const check = this.verifyGrantInTx(conn, params, true);
    if (!check.ok) {
      return check;
    }

    const current = check.grant;
    const estCost = Math.trunc(params.estimatedCostMinor);
    const estDur = params.estimatedDurationMinutes ?? 0;
    const nextUsedCount = current.usedCount + 1;
    const nextUsedCost = current.usedCostMinor + estCost;
    const nextUsedDur = current.usedDurationMinutes + estDur;
    const nextStatus: GrantStatus =
      current.grantMode === "once" || nextUsedCount >= current.maxUses
        ? "exhausted"
        : "active";

    // Conditional update double-guards remaining uses & cumulative cost inside BEGIN IMMEDIATE.
    const updateRes = conn
      .prepare(
        `UPDATE authorization_grants
         SET used_count = ?, used_cost_minor = ?, used_duration_minutes = ?,
             status = ?, updated_at = ?
         WHERE grant_id = ? AND project_id = ?
           AND status = 'active'
           AND used_count < max_uses
           AND used_cost_minor + ? <= max_cumulative_cost_minor`,
      )
      .run(
        nextUsedCount,
        nextUsedCost,
        nextUsedDur,
        nextStatus,
        nowIso,
        current.grantId,
        params.projectId,
        estCost,
      );

    if (Number(updateRes.changes ?? 0) !== 1) {
      return this.deny(
        "GRANT_EXHAUSTED",
        `并发扣用拦截：授权 ${current.grantId} 剩余次数或累计额度已不足。`,
        "请刷新授权状态，如需继续请由本人确认新授权。",
      );
    }

    conn
      .prepare(
        `INSERT INTO authorization_grant_consumptions (
          grant_id, request_key, payload_fingerprint, project_id, plan_id,
          cost_minor, duration_minutes, caller_role, consumed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        current.grantId,
        reqKey,
        fp,
        params.projectId,
        params.planId ?? null,
        estCost,
        estDur,
        params.callerRole,
        nowIso,
      );

    this.db.appendProjectEventInTx(
      params.projectId,
      "grant_consumed",
      `授权 ${current.grantId} 已由 ${params.callerRole === "panel" ? "右侧栏手动" : "Agent"} 扣用（${nextUsedCount}/${current.maxUses} 次，累计 ${nextUsedCost}/${current.maxCumulativeCostMinor} ${current.costUnitLabel}${nextStatus === "exhausted" ? "，已用尽" : ""}）。`,
      nowIso,
    );
    this.db.bumpStateVersionInTx();

    const updated = conn
      .prepare("SELECT * FROM authorization_grants WHERE grant_id = ?")
      .get(current.grantId) as unknown as GrantRow;
    return { ok: true, idempotentReplay: false, grant: mapGrantRow(updated) };
  }

  private expireStaleGrants(projectId: string): void {
    const nowIso = this.clock().toISOString();
    this.db
      .getConnection()
      .prepare(
        `UPDATE authorization_grants
         SET status = 'expired', updated_at = ?
         WHERE project_id = ? AND status IN ('pending_confirmation', 'active') AND expires_at <= ?`,
      )
      .run(nowIso, projectId, nowIso);
  }

  private deny(
    code: GrantBlockReasonCode,
    reason: string,
    nextAction: string,
  ): Extract<VerifyGrantResult, { ok: false }> {
    return {
      ok: false,
      code,
      hubErrorCode: mapBlockCodeToHubErrorCode(code),
      reason,
      nextAction,
    };
  }
}
