import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  HUB_ERROR_CODES,
  HubError,
  sanitizeDisplayText,
  validateProjectId,
  type AiStudioDedicatedDecisionEligibilityResult,
  type AiStudioReasoningCandidateOption,
  type AiStudioReasoningCriterion,
  type AiStudioReasoningCriterionScore,
  type AiStudioReasoningDecisionBillingStatus,
  type AiStudioReasoningHandoffPayload,
  type AiStudioReasoningMemberArtifactResult,
  type AiStudioReasoningMemberMode,
  type AiStudioReasoningMemberRunRecord,
  type AiStudioReasoningMemberRunStatus,
  type AiStudioReasoningModelAvailability,
  type AiStudioReasoningOptionEvaluation,
} from "../../shared/index.js";
import type { AiStudioMemberConnector } from "./member-connector.js";
import type { PerUserIpcClient } from "./native-messaging-protocol.js";
import { assertNoSensitiveLeakage } from "./sanitizer.js";
import type { AiStudioStore } from "./store.js";

// ============================================================
// R23 (#71): AI Studio 推理与专用决策会员受管通道
//
// 核心安全与真实性不变量：
// 1. 生产环境默认严格遵守 R04/R20 门禁（productionUnlocked: false 时禁止真实在线提交）。
// 2. 专用决策模型（如 gemini-decision）缺失、无权或需付费/API 时必须标记为 blocked，
//    严禁用普通 Gemini 对话模型（如 gemini-2.5-pro / gemini-2.5-flash）冒充或模拟评分。
// 3. 回传结果强制核对 actualModelId === requestedModelId，不匹配即硬阻断并丢弃评分。
// 4. 提交前先持久化固化 outcome_unknown（R06 原则）；失联/超时严禁盲目重投，仅允许只读对账。
// 5. 选择性交接给 Agent 恒定 grantsNewSpendAuth: false、paidApiFallbackCount: 0。
// ============================================================

export const R23_REASONING_TICKET_ID = "R23-issue-71" as const;
export const DEFAULT_DEDICATED_DECISION_MODEL_ID = "gemini-decision" as const;

export const DEDICATED_DECISION_MODEL_SUBSTITUTION_BLOCKED =
  "DEDICATED_DECISION_MODEL_SUBSTITUTION_BLOCKED" as const;
export const MODEL_READBACK_MISMATCH = "MODEL_READBACK_MISMATCH" as const;
export const DECISION_MODEL_UNAVAILABLE = "DECISION_MODEL_UNAVAILABLE" as const;
export const DECISION_MODEL_ACCESS_DENIED = "DECISION_MODEL_ACCESS_DENIED" as const;
export const DECISION_MODEL_PAID_REQUIRED = "DECISION_MODEL_PAID_REQUIRED" as const;

export const ORDINARY_CHAT_MODEL_IDS: ReadonlySet<string> = new Set([
  "gemini-2.5-pro",
  "gemini-2.5-flash",
  "gemini-2.0-flash",
  "gemini-2.0-pro",
  "gemini-1.5-pro",
  "gemini-1.5-flash",
]);

export const DEDICATED_DECISION_MODEL_IDS: ReadonlySet<string> = new Set([
  "gemini-decision",
  "gemini-decision-1",
  "gemini-decision-preview",
]);

export function isDedicatedDecisionModelId(modelId: string): boolean {
  const normalized = modelId.trim().toLowerCase();
  return DEDICATED_DECISION_MODEL_IDS.has(normalized) || normalized.includes("decision");
}

export function isOrdinaryChatModelId(modelId: string): boolean {
  const normalized = modelId.trim().toLowerCase();
  return ORDINARY_CHAT_MODEL_IDS.has(normalized);
}

const initializedMemberReasoningDbs = new WeakSet<DatabaseSync>();

export function ensureReasoningMemberSchema(db: DatabaseSync): void {
  if (initializedMemberReasoningDbs.has(db)) {
    return;
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS aistudio_reasoning_member_runs (
      run_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      request_key TEXT NOT NULL,
      mode TEXT NOT NULL,
      requested_model_id TEXT NOT NULL,
      actual_model_id TEXT,
      status TEXT NOT NULL,
      submission_phase TEXT NOT NULL,
      remote_ref TEXT,
      options_json TEXT NOT NULL,
      criteria_json TEXT NOT NULL,
      evaluations_json TEXT NOT NULL,
      winner_option_id TEXT,
      comparison_rationale TEXT NOT NULL DEFAULT '',
      eligibility_json TEXT,
      artifact_path TEXT,
      artifact_sha256 TEXT,
      handoff_id TEXT,
      handoff_payload_json TEXT,
      error_code TEXT,
      error_reason TEXT,
      live_online_status TEXT NOT NULL DEFAULT 'NOT_RUN',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(project_id, request_key)
    );
    CREATE INDEX IF NOT EXISTS idx_r23_reasoning_runs_project
      ON aistudio_reasoning_member_runs (project_id, updated_at DESC);

    CREATE TABLE IF NOT EXISTS aistudio_reasoning_handoffs (
      handoff_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      selected_fields_json TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      grants_new_spend_auth INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_r23_reasoning_handoffs_project
      ON aistudio_reasoning_handoffs (project_id, created_at DESC);
  `);
  initializedMemberReasoningDbs.add(db);
}

interface ReasoningMemberRunRow {
  run_id: string;
  project_id: string;
  request_key: string;
  mode: AiStudioReasoningMemberMode;
  requested_model_id: string;
  actual_model_id: string | null;
  status: AiStudioReasoningMemberRunStatus;
  submission_phase: "unsubmitted" | "outcome_unknown" | "accepted" | "saved";
  remote_ref: string | null;
  options_json: string;
  criteria_json: string;
  evaluations_json: string;
  winner_option_id: string | null;
  comparison_rationale: string;
  eligibility_json: string | null;
  artifact_path: string | null;
  artifact_sha256: string | null;
  handoff_id: string | null;
  handoff_payload_json: string | null;
  error_code: string | null;
  error_reason: string | null;
  live_online_status: "NOT_RUN" | "verified";
  created_at: string;
  updated_at: string;
}

function safeParseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function mapRowToRecord(
  row: ReasoningMemberRunRow,
  deduplicated = false,
): AiStudioReasoningMemberRunRecord {
  const evaluations = safeParseJson<AiStudioReasoningOptionEvaluation[]>(
    row.evaluations_json,
    [],
  );
  const eligibility = safeParseJson<AiStudioDedicatedDecisionEligibilityResult | null>(
    row.eligibility_json,
    null,
  );
  const handoffPayload = safeParseJson<AiStudioReasoningHandoffPayload | null>(
    row.handoff_payload_json,
    null,
  );
  return {
    runId: row.run_id,
    projectId: row.project_id,
    requestKey: row.request_key,
    mode: row.mode,
    requestedModelId: row.requested_model_id,
    actualModelId: row.actual_model_id,
    status: row.status,
    submissionPhase: row.submission_phase,
    remoteRef: row.remote_ref,
    options: safeParseJson<AiStudioReasoningCandidateOption[]>(row.options_json, []),
    criteria: safeParseJson<AiStudioReasoningCriterion[]>(row.criteria_json, []),
    evaluations,
    winnerOptionId: row.winner_option_id,
    comparisonRationale: row.comparison_rationale,
    eligibility,
    artifactPath: row.artifact_path,
    artifactSha256: row.artifact_sha256,
    handoffId: row.handoff_id,
    handoffPayload,
    deduplicated,
    reconcileRequired: row.status === "outcome_unknown" || row.submission_phase === "outcome_unknown",
    grantsNewSpendAuth: false,
    paidApiFallbackCount: 0,
    fallbackToOrdinaryChatUsed: false,
    errorCode: row.error_code,
    errorReason: row.error_reason,
    liveOnlineStatus: row.live_online_status === "verified" ? "verified" : "NOT_RUN",
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function normalizeOptions(
  raw: readonly Partial<AiStudioReasoningCandidateOption>[],
): AiStudioReasoningCandidateOption[] {
  const seen = new Set<string>();
  const out: AiStudioReasoningCandidateOption[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!item) continue;
    const label = sanitizeDisplayText(String(item.label ?? item.optionId ?? "").trim(), 120);
    const summary = sanitizeDisplayText(String(item.summary ?? "").trim(), 400);
    const rawId = String(item.optionId ?? `opt_${i + 1}`)
      .trim()
      .replace(/[^A-Za-z0-9._-]/g, "_")
      .slice(0, 64);
    const optionId = rawId || `opt_${i + 1}`;
    if (!label || seen.has(optionId)) continue;
    seen.add(optionId);
    out.push({
      optionId,
      label,
      summary: summary || label,
    });
  }
  return out;
}

function normalizeCriteria(
  raw: readonly Partial<AiStudioReasoningCriterion>[],
): AiStudioReasoningCriterion[] {
  const seen = new Set<string>();
  const out: AiStudioReasoningCriterion[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!item) continue;
    const key = sanitizeDisplayText(String(item.key ?? `criterion_${i + 1}`).trim(), 64);
    const label = sanitizeDisplayText(String(item.label ?? key).trim(), 120);
    const weight =
      typeof item.weight === "number" && Number.isFinite(item.weight) && item.weight > 0
        ? Number(Math.min(1000, item.weight).toFixed(2))
        : 1;
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push({
      key,
      label,
      weight,
      ...(item.evidenceRule
        ? { evidenceRule: sanitizeDisplayText(String(item.evidenceRule), 200) }
        : {}),
    });
  }
  return out;
}

function normalizeEvaluations(
  rawEvaluations: unknown,
  options: readonly AiStudioReasoningCandidateOption[],
  criteria: readonly AiStudioReasoningCriterion[],
): { valid: boolean; evaluations: AiStudioReasoningOptionEvaluation[]; error: string | null } {
  if (!Array.isArray(rawEvaluations) || rawEvaluations.length === 0) {
    return { valid: false, evaluations: [], error: "远端未回传结构化候选方案评分（evaluations 为空）。" };
  }
  const optionMap = new Map(options.map((o) => [o.optionId, o]));
  const criterionMap = new Map(criteria.map((c) => [c.key, c]));
  const totalWeight = criteria.reduce((sum, c) => sum + c.weight, 0) || 1;
  const parsed: AiStudioReasoningOptionEvaluation[] = [];

  for (const item of rawEvaluations) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return { valid: false, evaluations: [], error: "候选方案评分项格式无效。" };
    }
    const obj = item as Record<string, unknown>;
    const optionId = typeof obj.optionId === "string" ? obj.optionId.trim() : "";
    const opt = optionMap.get(optionId);
    if (!opt) {
      return {
        valid: false,
        evaluations: [],
        error: `远端返回未知候选方案 ID：${sanitizeDisplayText(optionId || "(空)", 48)}`,
      };
    }
    const rawScores = Array.isArray(obj.criterionScores) ? obj.criterionScores : [];
    if (rawScores.length === 0) {
      return {
        valid: false,
        evaluations: [],
        error: `方案 ${optionId} 缺少逐项评分与判断依据（criterionScores）。`,
      };
    }
    const criterionScores: AiStudioReasoningCriterionScore[] = [];
    let weightedSum = 0;
    for (const sc of rawScores) {
      if (!sc || typeof sc !== "object" || Array.isArray(sc)) continue;
      const scObj = sc as Record<string, unknown>;
      const cKey = typeof scObj.criterionKey === "string" ? scObj.criterionKey.trim() : "";
      const criterion = criterionMap.get(cKey);
      if (!criterion) continue;
      const score =
        typeof scObj.score === "number" && Number.isFinite(scObj.score)
          ? Math.max(0, Math.min(100, Number(scObj.score.toFixed(2))))
          : NaN;
      const rationale =
        typeof scObj.rationale === "string"
          ? sanitizeDisplayText(scObj.rationale.trim(), 400)
          : "";
      if (!Number.isFinite(score) || !rationale) {
        return {
          valid: false,
          evaluations: [],
          error: `方案 ${optionId} 在标准 ${cKey} 上缺少有效分值或判断依据。`,
        };
      }
      const weightedScore = Number(((score * criterion.weight) / totalWeight).toFixed(2));
      weightedSum += weightedScore;
      criterionScores.push({
        criterionKey: criterion.key,
        label: criterion.label,
        weight: criterion.weight,
        score,
        weightedScore,
        rationale,
      });
    }
    if (criterionScores.length === 0) {
      return {
        valid: false,
        evaluations: [],
        error: `方案 ${optionId} 的评分标准与输入 criteria 不匹配。`,
      };
    }
    const summaryRationale = sanitizeDisplayText(
      String(obj.summaryRationale ?? criterionScores.map((c) => c.rationale).join("；")).trim(),
      500,
    );
    parsed.push({
      optionId: opt.optionId,
      label: opt.label,
      totalWeightedScore: Number(weightedSum.toFixed(2)),
      rank: 0,
      summaryRationale,
      criterionScores,
    });
  }

  parsed.sort((a, b) => b.totalWeightedScore - a.totalWeightedScore);
  parsed.forEach((ev, idx) => {
    ev.rank = idx + 1;
  });

  return { valid: true, evaluations: parsed, error: null };
}

export interface VerifyDedicatedDecisionEligibilityInput {
  projectId: string | null;
  requestedModelId?: string;
  /** 如传入普通 Gemini 对话模型企图替代专用决策模型，将立即硬阻断。 */
  substituteModelId?: string | null;
  fallbackModelId?: string | null;
  expectedAccountAlias?: string;
  executionChannel?: string;
  memberConnector: AiStudioMemberConnector;
  ipcClient?: PerUserIpcClient | null;
  clock?: () => Date;
}

/**
 * 独立核实当前账号是否能够通过非付费会员受管通道访问指定专用决策模型（如 gemini-decision）。
 *
 * 严格约束：
 * - R04/R20 生产门禁未解锁时一律返回 status="blocked"（绝不回退付费 API 或普通对话模型）。
 * - 任何试图用 gemini-2.5-pro / gemini-2.5-flash 等普通对话模型替代的行为一律返回
 *   DEDICATED_DECISION_MODEL_SUBSTITUTION_BLOCKED。
 * - 缺失、无权访问、或需要付费项目/开发者 API 时一律明确返回 status="blocked"。
 */
export async function verifyDedicatedDecisionModelEligibility(
  input: VerifyDedicatedDecisionEligibilityInput,
): Promise<AiStudioDedicatedDecisionEligibilityResult> {
  const nowIso = (input.clock ?? (() => new Date()))().toISOString();
  const requestedModelId = (input.requestedModelId ?? DEFAULT_DEDICATED_DECISION_MODEL_ID)
    .trim()
    .toLowerCase();

  // 1. Hard-block any attempt to substitute ordinary Gemini chat models for a dedicated decision model
  const requestedSubstitute = (input.substituteModelId ?? input.fallbackModelId ?? "").trim().toLowerCase();
  if (
    requestedSubstitute &&
    requestedSubstitute !== requestedModelId &&
    (isOrdinaryChatModelId(requestedSubstitute) || !isDedicatedDecisionModelId(requestedSubstitute))
  ) {
    return {
      requestedModelId,
      status: "blocked",
      allowed: false,
      productionUnlocked: false,
      availability: "unknown",
      billingStatus: "unknown",
      fallbackToOrdinaryChatAllowed: false,
      paidApiFallbackCount: 0,
      errorCode: DEDICATED_DECISION_MODEL_SUBSTITUTION_BLOCKED,
      reason: `严禁用普通对话模型（${sanitizeDisplayText(requestedSubstitute, 64)}）冒充或替代专用决策模型（${sanitizeDisplayText(requestedModelId, 64)}）。`,
      blockingReasons: [
        `检测到替代模型 ${sanitizeDisplayText(requestedSubstitute, 64)}`,
        "专用决策模型不可用时必须标为受阻，禁止回退普通 Gemini 对话模型",
      ],
      liveOnlineStatus: "NOT_RUN",
      checkedAt: nowIso,
    };
  }

  // Also reject requesting an ordinary chat model as if it were a dedicated decision model
  if (!isDedicatedDecisionModelId(requestedModelId)) {
    return {
      requestedModelId,
      status: "blocked",
      allowed: false,
      productionUnlocked: false,
      availability: "unknown",
      billingStatus: "unknown",
      fallbackToOrdinaryChatAllowed: false,
      paidApiFallbackCount: 0,
      errorCode: DEDICATED_DECISION_MODEL_SUBSTITUTION_BLOCKED,
      reason: `模型 ${sanitizeDisplayText(requestedModelId, 64)} 并非专用决策模型，禁止作为专用决策模型核验或评分。`,
      blockingReasons: ["仅专用决策模型（如 gemini-decision）可通过本核验"],
      liveOnlineStatus: "NOT_RUN",
      checkedAt: nowIso,
    };
  }

  // 2. Enforce R04 / R20 member connector gate
  const readiness = input.memberConnector.assertReadyForToolExecution({
    projectId: input.projectId,
    toolId: "reasoning",
    expectedAccountAlias: input.expectedAccountAlias,
    executionChannel: input.executionChannel,
  });
  if (!readiness.allowed) {
    return {
      requestedModelId,
      status: "blocked",
      allowed: false,
      productionUnlocked: readiness.productionUnlocked,
      availability: "unknown",
      billingStatus: "unknown",
      fallbackToOrdinaryChatAllowed: false,
      paidApiFallbackCount: 0,
      errorCode: readiness.code ? String(readiness.code) : "R04_GATE_BLOCKED",
      reason: `专用决策模型 ${requestedModelId} 暂不可执行：${readiness.reason}`,
      blockingReasons:
        readiness.blockingReasons.length > 0
          ? [...readiness.blockingReasons]
          : [readiness.reason],
      liveOnlineStatus: "NOT_RUN",
      checkedAt: nowIso,
    };
  }

  // 3. Require explicit per-user IPC client (zero fallback to loopback HTTP or ordinary chat)
  if (!input.ipcClient) {
    return {
      requestedModelId,
      status: "blocked",
      allowed: false,
      productionUnlocked: readiness.productionUnlocked,
      availability: "unknown",
      billingStatus: "unknown",
      fallbackToOrdinaryChatAllowed: false,
      paidApiFallbackCount: 0,
      errorCode: DECISION_MODEL_UNAVAILABLE,
      reason: `当前无可用 Native Messaging 隔离 IPC 通道，无法独立核实专用决策模型 ${requestedModelId} 可用性；严禁用普通对话模型模拟。`,
      blockingReasons: ["缺少受管 Native Messaging 本机 IPC 客户端"],
      liveOnlineStatus: "NOT_RUN",
      checkedAt: nowIso,
    };
  }

  if (input.ipcClient.isTcpOrHttp !== false) {
    return {
      requestedModelId,
      status: "blocked",
      allowed: false,
      productionUnlocked: readiness.productionUnlocked,
      availability: "unknown",
      billingStatus: "unknown",
      fallbackToOrdinaryChatAllowed: false,
      paidApiFallbackCount: 0,
      errorCode: "NM_TCP_OR_HTTP_FORBIDDEN",
      reason: "专用决策模型核验严禁使用 TCP/HTTP 或 127.0.0.1 回环测试桥。",
      blockingReasons: ["仅允许每用户隔离 Named Pipe / Unix Socket IPC"],
      liveOnlineStatus: "NOT_RUN",
      checkedAt: nowIso,
    };
  }

  // 4. Probe remote channel for dedicated decision model availability & billing state
  let reply;
  try {
    reply = await input.ipcClient.sendRequest("reasoning_probe_model", {
      projectId: input.projectId,
      requestedModelId,
      boundTabId: readiness.binding?.boundTabId ?? null,
      remoteSessionRef: readiness.binding?.remoteSessionRef ?? null,
    });
  } catch (err) {
    return {
      requestedModelId,
      status: "blocked",
      allowed: false,
      productionUnlocked: readiness.productionUnlocked,
      availability: "unknown",
      billingStatus: "unknown",
      fallbackToOrdinaryChatAllowed: false,
      paidApiFallbackCount: 0,
      errorCode: DECISION_MODEL_UNAVAILABLE,
      reason: `核实专用决策模型 ${requestedModelId} 时通信失败：${sanitizeDisplayText(err instanceof Error ? err.message : String(err), 180)}`,
      blockingReasons: ["受管 IPC 核验失败"],
      liveOnlineStatus: "NOT_RUN",
      checkedAt: nowIso,
    };
  }

  if (reply.type === "error") {
    return {
      requestedModelId,
      status: "blocked",
      allowed: false,
      productionUnlocked: readiness.productionUnlocked,
      availability: "unknown",
      billingStatus: "unknown",
      fallbackToOrdinaryChatAllowed: false,
      paidApiFallbackCount: 0,
      errorCode: String(reply.payload.code ?? DECISION_MODEL_UNAVAILABLE),
      reason: sanitizeDisplayText(String(reply.payload.message ?? "远端拒绝模型核验请求"), 200),
      blockingReasons: ["远端返回模型核验错误"],
      liveOnlineStatus: "NOT_RUN",
      checkedAt: nowIso,
    };
  }

  const p = reply.payload;
  const reportedAvailability = String(p.availability ?? "unknown") as AiStudioReasoningModelAvailability;
  const reportedBilling = String(p.billingStatus ?? "unknown") as AiStudioReasoningDecisionBillingStatus;
  const paidProjectRequired = p.paidProjectRequired === true;
  const developerApiRequired = p.developerApiRequired === true;
  const modelAvailable = p.available === true && reportedAvailability === "available";
  const accountEntitled = p.accountEntitled === true;

  if (paidProjectRequired || developerApiRequired || reportedBilling === "paid_required" || reportedBilling === "developer_api_required" || reportedAvailability === "paid_required") {
    return {
      requestedModelId,
      status: "blocked",
      allowed: false,
      productionUnlocked: readiness.productionUnlocked,
      availability: "paid_required",
      billingStatus: developerApiRequired || reportedBilling === "developer_api_required" ? "developer_api_required" : "paid_required",
      fallbackToOrdinaryChatAllowed: false,
      paidApiFallbackCount: 0,
      errorCode: DECISION_MODEL_PAID_REQUIRED,
      reason: `专用决策模型 ${requestedModelId} 需要付费项目或开发者 API，已标为受阻（严禁回退付费 API 或普通对话模型冒充）。`,
      blockingReasons: ["需要付费项目或开发者 API 计费"],
      liveOnlineStatus: "NOT_RUN",
      checkedAt: nowIso,
    };
  }

  if (reportedAvailability === "missing") {
    return {
      requestedModelId,
      status: "blocked",
      allowed: false,
      productionUnlocked: readiness.productionUnlocked,
      availability: "missing",
      billingStatus: reportedBilling,
      fallbackToOrdinaryChatAllowed: false,
      paidApiFallbackCount: 0,
      errorCode: DECISION_MODEL_UNAVAILABLE,
      reason: `当前账号的会员网页界面未提供专用决策模型 ${requestedModelId}，已标为受阻（严禁用普通 Gemini 对话模型冒充评分）。`,
      blockingReasons: [`模型 ${requestedModelId} 缺失`],
      liveOnlineStatus: "NOT_RUN",
      checkedAt: nowIso,
    };
  }

  if (reportedAvailability === "access_denied" || !accountEntitled) {
    return {
      requestedModelId,
      status: "blocked",
      allowed: false,
      productionUnlocked: readiness.productionUnlocked,
      availability: "access_denied",
      billingStatus: reportedBilling,
      fallbackToOrdinaryChatAllowed: false,
      paidApiFallbackCount: 0,
      errorCode: DECISION_MODEL_ACCESS_DENIED,
      reason: `当前账号无权访问专用决策模型 ${requestedModelId}，已标为受阻（严禁用普通 Gemini 对话模型冒充评分）。`,
      blockingReasons: ["账号无权访问该专用决策模型"],
      liveOnlineStatus: "NOT_RUN",
      checkedAt: nowIso,
    };
  }

  if (!modelAvailable || reportedBilling !== "member_web_free_verified") {
    return {
      requestedModelId,
      status: "blocked",
      allowed: false,
      productionUnlocked: readiness.productionUnlocked,
      availability: reportedAvailability,
      billingStatus: reportedBilling,
      fallbackToOrdinaryChatAllowed: false,
      paidApiFallbackCount: 0,
      errorCode: "BILLING_NOT_CONFIRMED",
      reason: `无法正面确认专用决策模型 ${requestedModelId} 的非付费会员可用状态，已标为受阻。`,
      blockingReasons: ["未正面确认非付费会员计费状态"],
      liveOnlineStatus: "NOT_RUN",
      checkedAt: nowIso,
    };
  }

  return {
    requestedModelId,
    status: "eligible",
    allowed: true,
    productionUnlocked: readiness.productionUnlocked,
    availability: "available",
    billingStatus: "member_web_free_verified",
    fallbackToOrdinaryChatAllowed: false,
    paidApiFallbackCount: 0,
    errorCode: null,
    reason: `已独立核实当前账号可在非付费会员会话下访问专用决策模型 ${requestedModelId}（严禁回退付费 API）。`,
    blockingReasons: [],
    liveOnlineStatus: readiness.productionUnlocked ? "verified" : "NOT_RUN",
    checkedAt: nowIso,
  };
}

export interface RunMemberReasoningComparisonInput {
  store: AiStudioStore;
  memberConnector: AiStudioMemberConnector;
  ipcClient?: PerUserIpcClient | null;
  projectId: string;
  requestKey?: string;
  mode: AiStudioReasoningMemberMode;
  requestedModelId?: string;
  /** 严禁传入以普通对话模型替代专用决策模型。 */
  fallbackModelId?: string | null;
  substituteModelId?: string | null;
  expectedAccountAlias?: string;
  executionChannel?: string;
  options: readonly Partial<AiStudioReasoningCandidateOption>[];
  criteria: readonly Partial<AiStudioReasoningCriterion>[];
  clock?: () => Date;
}

/**
 * 通过会员受管 Native Messaging IPC 通道执行多方案推理比较或专用决策评分。
 *
 * - R04/R20 未解锁 → 硬阻断（status: "blocked"）。
 * - requestKey 已存在且为 outcome_unknown → 绝不重投，返回原记录并要求先对账。
 * - dedicated_decision 模式下先核实模型资格；缺失/无权/付费/企图用普通模型替代 → 硬阻断。
 * - 发起提交前先固化 outcome_unknown；通信超时/断连保持 outcome_unknown，绝不自动重试。
 * - 收到结果强制校验 actualModelId === requestedModelId，防止普通对话模型冒充专用决策模型。
 */
export async function runMemberReasoningComparison(
  input: RunMemberReasoningComparisonInput,
): Promise<AiStudioReasoningMemberRunRecord> {
  const projectId = validateProjectId(input.projectId);
  const db = input.store.getDatabase();
  ensureReasoningMemberSchema(db);
  const clock = input.clock ?? (() => new Date());
  const nowIso = clock().toISOString();

  const mode: AiStudioReasoningMemberMode = input.mode;
  const requestedModelId = (
    input.requestedModelId ??
    (mode === "dedicated_decision" ? DEFAULT_DEDICATED_DECISION_MODEL_ID : "gemini-2.5-pro")
  )
    .trim()
    .toLowerCase();

  const options = normalizeOptions(input.options);
  const criteria = normalizeCriteria(input.criteria);

  if (options.length < 2) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "多方案比较至少需要 2 套候选方案（options）。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请至少填写 2 套候选方案后重试。",
    });
  }
  if (criteria.length < 1) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "多方案比较至少需要 1 项评分标准与权重（criteria）。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请至少填写 1 项评分标准后重试。",
    });
  }

  const requestKey =
    input.requestKey?.trim().slice(0, 96) ||
    `r23_${crypto.randomBytes(8).toString("hex")}`;

  // 1. R06 Idempotency / outcome_unknown anti-resubmit protection
  const existingRow = db
    .prepare(
      `SELECT * FROM aistudio_reasoning_member_runs WHERE project_id = ? AND request_key = ?`,
    )
    .get(projectId, requestKey) as ReasoningMemberRunRow | undefined;

  if (existingRow) {
    if (
      existingRow.status === "outcome_unknown" ||
      existingRow.submission_phase === "outcome_unknown" ||
      existingRow.submission_phase === "accepted" ||
      existingRow.status === "succeeded"
    ) {
      return mapRowToRecord(existingRow, true);
    }
  }

  const runId = existingRow?.run_id ?? `rsnm_${crypto.randomBytes(8).toString("hex")}`;

  const persistRecord = (fields: {
    actualModelId: string | null;
    status: AiStudioReasoningMemberRunStatus;
    submissionPhase: "unsubmitted" | "outcome_unknown" | "accepted" | "saved";
    remoteRef: string | null;
    evaluations: AiStudioReasoningOptionEvaluation[];
    winnerOptionId: string | null;
    comparisonRationale: string;
    eligibility: AiStudioDedicatedDecisionEligibilityResult | null;
    errorCode: string | null;
    errorReason: string | null;
    liveOnlineStatus?: "NOT_RUN" | "verified";
  }): AiStudioReasoningMemberRunRecord => {
    const updatedAt = clock().toISOString();
    db.prepare(
      `INSERT INTO aistudio_reasoning_member_runs (
        run_id, project_id, request_key, mode, requested_model_id, actual_model_id,
        status, submission_phase, remote_ref, options_json, criteria_json, evaluations_json,
        winner_option_id, comparison_rationale, eligibility_json, error_code, error_reason,
        live_online_status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(project_id, request_key) DO UPDATE SET
        actual_model_id = excluded.actual_model_id,
        status = excluded.status,
        submission_phase = excluded.submission_phase,
        remote_ref = COALESCE(excluded.remote_ref, aistudio_reasoning_member_runs.remote_ref),
        evaluations_json = excluded.evaluations_json,
        winner_option_id = excluded.winner_option_id,
        comparison_rationale = excluded.comparison_rationale,
        eligibility_json = excluded.eligibility_json,
        error_code = excluded.error_code,
        error_reason = excluded.error_reason,
        live_online_status = excluded.live_online_status,
        updated_at = excluded.updated_at`,
    ).run(
      runId,
      projectId,
      requestKey,
      mode,
      requestedModelId,
      fields.actualModelId,
      fields.status,
      fields.submissionPhase,
      fields.remoteRef,
      JSON.stringify(options),
      JSON.stringify(criteria),
      JSON.stringify(fields.evaluations),
      fields.winnerOptionId,
      fields.comparisonRationale,
      fields.eligibility ? JSON.stringify(fields.eligibility) : null,
      fields.errorCode,
      fields.errorReason,
      fields.liveOnlineStatus ?? "NOT_RUN",
      existingRow?.created_at ?? nowIso,
      updatedAt,
    );
    const saved = db
      .prepare(`SELECT * FROM aistudio_reasoning_member_runs WHERE run_id = ?`)
      .get(runId) as unknown as ReasoningMemberRunRow;
    const record = mapRowToRecord(saved, false);
    assertNoSensitiveLeakage(record);
    return record;
  };

  // 2. Hard block substitution if dedicated_decision requested
  const subModel = (input.substituteModelId ?? input.fallbackModelId ?? "").trim().toLowerCase();
  if (
    mode === "dedicated_decision" &&
    subModel &&
    subModel !== requestedModelId &&
    (isOrdinaryChatModelId(subModel) || !isDedicatedDecisionModelId(subModel))
  ) {
    const blockedElig: AiStudioDedicatedDecisionEligibilityResult = {
      requestedModelId,
      status: "blocked",
      allowed: false,
      productionUnlocked: false,
      availability: "unknown",
      billingStatus: "unknown",
      fallbackToOrdinaryChatAllowed: false,
      paidApiFallbackCount: 0,
      errorCode: DEDICATED_DECISION_MODEL_SUBSTITUTION_BLOCKED,
      reason: `严禁用普通对话模型（${sanitizeDisplayText(subModel, 64)}）冒充或模拟专用决策模型（${requestedModelId}）评分。`,
      blockingReasons: ["禁止普通 Gemini 对话模型冒充专用决策模型"],
      liveOnlineStatus: "NOT_RUN",
      checkedAt: nowIso,
    };
    return persistRecord({
      actualModelId: null,
      status: "blocked",
      submissionPhase: "unsubmitted",
      remoteRef: null,
      evaluations: [],
      winnerOptionId: null,
      comparisonRationale: "",
      eligibility: blockedElig,
      errorCode: DEDICATED_DECISION_MODEL_SUBSTITUTION_BLOCKED,
      errorReason: blockedElig.reason,
    });
  }

  // 3. Dedicated decision eligibility gate vs standard reasoning R20 gate
  let eligibility: AiStudioDedicatedDecisionEligibilityResult | null = null;
  if (mode === "dedicated_decision") {
    eligibility = await verifyDedicatedDecisionModelEligibility({
      projectId,
      requestedModelId,
      substituteModelId: input.substituteModelId,
      fallbackModelId: input.fallbackModelId,
      expectedAccountAlias: input.expectedAccountAlias,
      executionChannel: input.executionChannel,
      memberConnector: input.memberConnector,
      ipcClient: input.ipcClient,
      clock,
    });
    if (!eligibility.allowed) {
      return persistRecord({
        actualModelId: null,
        status: "blocked",
        submissionPhase: "unsubmitted",
        remoteRef: null,
        evaluations: [],
        winnerOptionId: null,
        comparisonRationale: "",
        eligibility,
        errorCode: eligibility.errorCode ?? DECISION_MODEL_UNAVAILABLE,
        errorReason: eligibility.reason,
      });
    }
  } else {
    const readiness = input.memberConnector.assertReadyForToolExecution({
      projectId,
      toolId: "reasoning",
      expectedAccountAlias: input.expectedAccountAlias,
      executionChannel: input.executionChannel,
    });
    if (!readiness.allowed) {
      return persistRecord({
        actualModelId: null,
        status: "blocked",
        submissionPhase: "unsubmitted",
        remoteRef: null,
        evaluations: [],
        winnerOptionId: null,
        comparisonRationale: "",
        eligibility: null,
        errorCode: readiness.code ? String(readiness.code) : "R04_GATE_BLOCKED",
        errorReason: readiness.reason,
      });
    }
    if (!input.ipcClient || input.ipcClient.isTcpOrHttp !== false) {
      return persistRecord({
        actualModelId: null,
        status: "blocked",
        submissionPhase: "unsubmitted",
        remoteRef: null,
        evaluations: [],
        winnerOptionId: null,
        comparisonRationale: "",
        eligibility: null,
        errorCode: DECISION_MODEL_UNAVAILABLE,
        errorReason: "缺少受管 Native Messaging 隔离 IPC 客户端，禁止回退回环测试桥或付费 API。",
      });
    }
  }

  const binding = input.memberConnector.assertReadyForToolExecution({
    projectId,
    toolId: "reasoning",
    expectedAccountAlias: input.expectedAccountAlias,
    executionChannel: input.executionChannel,
  }).binding;

  // 4. R06 Commit-Before-Submit: persist outcome_unknown BEFORE crossing IPC boundary
  persistRecord({
    actualModelId: null,
    status: "outcome_unknown",
    submissionPhase: "outcome_unknown",
    remoteRef: null,
    evaluations: [],
    winnerOptionId: null,
    comparisonRationale: "",
    eligibility,
    errorCode: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
    errorReason: "已固化提交前记录，正在等待远端回执（断线或超时严禁盲目重投）。",
  });

  // 5. Dispatch over isolated per-user Named Pipe IPC
  let reply;
  try {
    reply = await input.ipcClient!.sendRequest("reasoning_execute", {
      projectId,
      runId,
      requestKey,
      mode,
      requestedModelId,
      options,
      criteria,
      boundTabId: binding?.boundTabId ?? null,
      remoteSessionRef: binding?.remoteSessionRef ?? null,
    });
  } catch (err) {
    // R06: Disconnect / timeout MUST remain outcome_unknown — NEVER auto-resubmit!
    return persistRecord({
      actualModelId: null,
      status: "outcome_unknown",
      submissionPhase: "outcome_unknown",
      remoteRef: null,
      evaluations: [],
      winnerOptionId: null,
      comparisonRationale: "",
      eligibility,
      errorCode: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
      errorReason: `提交后通信失联或超时（${sanitizeDisplayText(err instanceof Error ? err.message : String(err), 160)}），状态保持 outcome_unknown，严禁盲目重投，请先只读对账。`,
    });
  }

  if (reply.type === "error") {
    const beforeSubmit = reply.payload.beforeSubmit === true;
    return persistRecord({
      actualModelId: null,
      status: beforeSubmit ? "failed_before_submit" : "outcome_unknown",
      submissionPhase: beforeSubmit ? "unsubmitted" : "outcome_unknown",
      remoteRef: typeof reply.payload.remoteRef === "string" ? reply.payload.remoteRef : null,
      evaluations: [],
      winnerOptionId: null,
      comparisonRationale: "",
      eligibility,
      errorCode: String(reply.payload.code ?? HUB_ERROR_CODES.SUBMISSION_UNKNOWN),
      errorReason: sanitizeDisplayText(String(reply.payload.message ?? "远端执行返回错误"), 220),
    });
  }

  // 6. Strict actualModelId readback verification (zero ordinary-chat impersonation!)
  const payload = reply.payload;
  const actualModelId =
    typeof payload.actualModelId === "string" && payload.actualModelId.trim().length > 0
      ? payload.actualModelId.trim().toLowerCase()
      : "";
  const remoteRef =
    typeof payload.remoteRef === "string" && payload.remoteRef.trim().length > 0
      ? sanitizeDisplayText(payload.remoteRef.trim(), 128)
      : null;

  if (!actualModelId || actualModelId !== requestedModelId) {
    const isOrdinaryImpersonation =
      mode === "dedicated_decision" &&
      (isOrdinaryChatModelId(actualModelId) || !isDedicatedDecisionModelId(actualModelId));
    const code = isOrdinaryImpersonation
      ? DEDICATED_DECISION_MODEL_SUBSTITUTION_BLOCKED
      : MODEL_READBACK_MISMATCH;
    const reason = isOrdinaryImpersonation
      ? `已拦截冒充评分：请求专用决策模型 ${requestedModelId}，但回传 actualModelId=${actualModelId || "(空)"} 为普通对话模型，已丢弃结果并标为受阻。`
      : `模型回读不一致：请求 ${requestedModelId}，实际回传 ${actualModelId || "(空)"}，已丢弃结果并标为受阻。`;
    return persistRecord({
      actualModelId: actualModelId || null,
      status: "blocked",
      submissionPhase: "accepted",
      remoteRef,
      evaluations: [],
      winnerOptionId: null,
      comparisonRationale: "",
      eligibility,
      errorCode: code,
      errorReason: reason,
    });
  }

  // 7. Validate structured evaluations & rationale
  const normalized = normalizeEvaluations(payload.evaluations, options, criteria);
  if (!normalized.valid) {
    return persistRecord({
      actualModelId,
      status: "blocked",
      submissionPhase: "accepted",
      remoteRef,
      evaluations: [],
      winnerOptionId: null,
      comparisonRationale: "",
      eligibility,
      errorCode: HUB_ERROR_CODES.STRUCTURED_OUTPUT_INVALID,
      errorReason: normalized.error ?? "结构化评分结果校验失败。",
    });
  }

  const winnerOptionId = normalized.evaluations[0]?.optionId ?? null;
  const comparisonRationale = sanitizeDisplayText(
    String(
      payload.comparisonRationale ??
        `实际模型 ${actualModelId} 已完成 ${normalized.evaluations.length} 套方案比较，首选方案：${normalized.evaluations[0]?.label ?? winnerOptionId ?? "无"}（加权分 ${normalized.evaluations[0]?.totalWeightedScore ?? 0}）。`,
    ).trim(),
    600,
  );

  const productionUnlocked = input.memberConnector.evaluateProductionGate().unlocked;

  return persistRecord({
    actualModelId,
    status: "succeeded",
    submissionPhase: "saved",
    remoteRef,
    evaluations: normalized.evaluations,
    winnerOptionId,
    comparisonRationale,
    eligibility,
    errorCode: null,
    errorReason: null,
    liveOnlineStatus: productionUnlocked ? "verified" : "NOT_RUN",
  });
}

export class AiStudioReasoningMemberChannel {
  private readonly store: AiStudioStore;
  private readonly memberConnector: AiStudioMemberConnector;
  private readonly defaultExportDir: string | null;
  private ipcClient: PerUserIpcClient | null;
  private readonly clock: () => Date;

  constructor(options: {
    store: AiStudioStore;
    memberConnector: AiStudioMemberConnector;
    ipcClient?: PerUserIpcClient | null;
    defaultExportDir?: string | null;
    clock?: () => Date;
  }) {
    this.store = options.store;
    this.memberConnector = options.memberConnector;
    this.ipcClient = options.ipcClient ?? null;
    this.defaultExportDir = options.defaultExportDir ?? null;
    this.clock = options.clock ?? (() => new Date());
    ensureReasoningMemberSchema(this.store.getDatabase());
  }

  setIpcClient(client: PerUserIpcClient | null): void {
    this.ipcClient = client;
  }

  private getDb(): DatabaseSync {
    const db = this.store.getDatabase();
    ensureReasoningMemberSchema(db);
    return db;
  }

  async verifyEligibility(input: {
    projectId: string | null;
    requestedModelId?: string;
    substituteModelId?: string | null;
    fallbackModelId?: string | null;
    expectedAccountAlias?: string;
    executionChannel?: string;
  }): Promise<AiStudioDedicatedDecisionEligibilityResult> {
    return verifyDedicatedDecisionModelEligibility({
      ...input,
      memberConnector: this.memberConnector,
      ipcClient: this.ipcClient,
      clock: this.clock,
    });
  }

  async runComparison(input: {
    projectId: string;
    requestKey?: string;
    mode: AiStudioReasoningMemberMode;
    requestedModelId?: string;
    fallbackModelId?: string | null;
    substituteModelId?: string | null;
    expectedAccountAlias?: string;
    executionChannel?: string;
    options: readonly Partial<AiStudioReasoningCandidateOption>[];
    criteria: readonly Partial<AiStudioReasoningCriterion>[];
  }): Promise<AiStudioReasoningMemberRunRecord> {
    return runMemberReasoningComparison({
      ...input,
      store: this.store,
      memberConnector: this.memberConnector,
      ipcClient: this.ipcClient,
      clock: this.clock,
    });
  }

  getRun(projectId: string, runId: string): AiStudioReasoningMemberRunRecord {
    const safeProjectId = validateProjectId(projectId);
    const row = this.getDb()
      .prepare(`SELECT * FROM aistudio_reasoning_member_runs WHERE project_id = ? AND run_id = ?`)
      .get(safeProjectId, runId) as ReasoningMemberRunRow | undefined;
    if (!row) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: `未找到会员推理运行记录：${sanitizeDisplayText(runId, 64)}`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请确认 runId 或先发起一次推理比较。",
      });
    }
    return mapRowToRecord(row);
  }

  listRuns(projectId: string, limit = 20): AiStudioReasoningMemberRunRecord[] {
    const safeProjectId = validateProjectId(projectId);
    const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
    const rows = this.getDb()
      .prepare(
        `SELECT * FROM aistudio_reasoning_member_runs
         WHERE project_id = ?
         ORDER BY updated_at DESC, rowid DESC
         LIMIT ?`,
      )
      .all(safeProjectId, safeLimit) as unknown as ReasoningMemberRunRow[];
    return rows.map((r) => mapRowToRecord(r));
  }

  /**
   * R06 只读对账：仅核对原请求状态，绝不重新提交！
   */
  async reconcileRun(projectId: string, runId: string): Promise<AiStudioReasoningMemberRunRecord> {
    const existing = this.getRun(projectId, runId);
    if (existing.status !== "outcome_unknown" && existing.submissionPhase !== "outcome_unknown") {
      return existing;
    }
    if (!this.ipcClient || this.ipcClient.isTcpOrHttp !== false) {
      return existing;
    }

    let reply;
    try {
      reply = await this.ipcClient.sendRequest("reasoning_reconcile", {
        projectId: existing.projectId,
        runId: existing.runId,
        requestKey: existing.requestKey,
        requestedModelId: existing.requestedModelId,
        remoteRef: existing.remoteRef,
      });
    } catch {
      // Still unknown — stay outcome_unknown
      return existing;
    }

    if (reply.type === "error") {
      return existing;
    }

    const db = this.getDb();
    const updatedAt = this.clock().toISOString();
    const remoteState = String(reply.payload.remoteState ?? "unknown");

    if (remoteState === "not_submitted") {
      db.prepare(
        `UPDATE aistudio_reasoning_member_runs
         SET status = 'failed_before_submit',
             submission_phase = 'unsubmitted',
             error_code = NULL,
             error_reason = '只读对账已证实原请求明确未提交（unsubmitted）。',
             updated_at = ?
         WHERE project_id = ? AND run_id = ?`,
      ).run(updatedAt, existing.projectId, existing.runId);
      return this.getRun(existing.projectId, existing.runId);
    }

    if (remoteState === "completed") {
      const actualModelId =
        typeof reply.payload.actualModelId === "string"
          ? reply.payload.actualModelId.trim().toLowerCase()
          : "";
      if (!actualModelId || actualModelId !== existing.requestedModelId) {
        const isOrdinaryImpersonation =
          existing.mode === "dedicated_decision" &&
          (isOrdinaryChatModelId(actualModelId) || !isDedicatedDecisionModelId(actualModelId));
        db.prepare(
          `UPDATE aistudio_reasoning_member_runs
           SET actual_model_id = ?,
               status = 'blocked',
               submission_phase = 'accepted',
               error_code = ?,
               error_reason = ?,
               updated_at = ?
           WHERE project_id = ? AND run_id = ?`,
        ).run(
          actualModelId || null,
          isOrdinaryImpersonation
            ? DEDICATED_DECISION_MODEL_SUBSTITUTION_BLOCKED
            : MODEL_READBACK_MISMATCH,
          `对账发现回传模型 ${actualModelId || "(空)"} 与请求 ${existing.requestedModelId} 不一致，已丢弃评分。`,
          updatedAt,
          existing.projectId,
          existing.runId,
        );
        return this.getRun(existing.projectId, existing.runId);
      }

      const normalized = normalizeEvaluations(
        reply.payload.evaluations,
        existing.options,
        existing.criteria,
      );
      if (normalized.valid) {
        const winnerOptionId = normalized.evaluations[0]?.optionId ?? null;
        const rationale = sanitizeDisplayText(
          String(
            reply.payload.comparisonRationale ??
              `只读对账已取回实际模型 ${actualModelId} 的评分结果（零重新提交）。`,
          ).trim(),
          600,
        );
        const remoteRef =
          typeof reply.payload.remoteRef === "string"
            ? sanitizeDisplayText(reply.payload.remoteRef, 128)
            : existing.remoteRef;
        db.prepare(
          `UPDATE aistudio_reasoning_member_runs
           SET actual_model_id = ?,
               status = 'succeeded',
               submission_phase = 'saved',
               remote_ref = ?,
               evaluations_json = ?,
               winner_option_id = ?,
               comparison_rationale = ?,
               error_code = NULL,
               error_reason = NULL,
               updated_at = ?
           WHERE project_id = ? AND run_id = ?`,
        ).run(
          actualModelId,
          remoteRef,
          JSON.stringify(normalized.evaluations),
          winnerOptionId,
          rationale,
          updatedAt,
          existing.projectId,
          existing.runId,
        );
        return this.getRun(existing.projectId, existing.runId);
      }
    }

    return existing;
  }

  /**
   * 仅允许将真实核验通过（status=succeeded 且 actualModelId===requestedModelId）的评分保存为本地 JSON 成果。
   */
  saveArtifact(
    projectId: string,
    runId: string,
    targetDir?: string,
  ): AiStudioReasoningMemberArtifactResult {
    const run = this.getRun(projectId, runId);
    if (run.status !== "succeeded" || !run.actualModelId || run.actualModelId !== run.requestedModelId) {
      throw new HubError({
        code: HUB_ERROR_CODES.POLICY_CONFLICT,
        message: "仅允许保存已核验完成且 actualModelId 与请求一致的推理/决策结果。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请先完成核验与运行（受阻或未决记录不可导出为评分成果）。",
      });
    }
    const baseDir = targetDir?.trim() || this.defaultExportDir;
    if (!baseDir) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "缺少安全的本地成果导出目录。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请提供受控输出目录。",
      });
    }

    const resolvedDir = path.resolve(baseDir);
    fs.mkdirSync(resolvedDir, { recursive: true });
    const fileName = `${run.runId}.decision.json`;
    const filePath = path.join(resolvedDir, fileName);
    const tempPath = path.join(
      resolvedDir,
      `.${run.runId}.${crypto.randomBytes(4).toString("hex")}.tmp`,
    );
    const savedAt = this.clock().toISOString();

    const payload = {
      schemaVersion: "r23.1",
      ticketId: R23_REASONING_TICKET_ID,
      runId: run.runId,
      projectId: run.projectId,
      mode: run.mode,
      requestedModelId: run.requestedModelId,
      actualModelId: run.actualModelId,
      remoteRef: run.remoteRef,
      winnerOptionId: run.winnerOptionId,
      options: run.options,
      criteria: run.criteria,
      evaluations: run.evaluations,
      comparisonRationale: run.comparisonRationale,
      grantsNewSpendAuth: false,
      paidApiFallbackCount: 0,
      fallbackToOrdinaryChatUsed: false,
      liveOnlineStatus: run.liveOnlineStatus,
      savedAt,
    };
    assertNoSensitiveLeakage(payload);

    const bytes = Buffer.from(JSON.stringify(payload, null, 2), "utf8");
    const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
    fs.writeFileSync(tempPath, bytes);
    fs.renameSync(tempPath, filePath);

    this.getDb()
      .prepare(
        `UPDATE aistudio_reasoning_member_runs
         SET artifact_path = ?, artifact_sha256 = ?, updated_at = ?
         WHERE project_id = ? AND run_id = ?`,
      )
      .run(filePath, sha256, savedAt, run.projectId, run.runId);

    return {
      runId: run.runId,
      filePath,
      fileName,
      sha256,
      sizeBytes: bytes.byteLength,
      actualModelId: run.actualModelId,
      savedAt,
    };
  }

  /**
   * 选择性交接结构化结果给 Agent（恒定 grantsNewSpendAuth: false）。
   */
  createHandoff(
    projectId: string,
    runId: string,
    selectedFields?: readonly string[],
  ): AiStudioReasoningHandoffPayload {
    const run = this.getRun(projectId, runId);
    if (run.status !== "succeeded" || !run.actualModelId || run.actualModelId !== run.requestedModelId) {
      throw new HubError({
        code: HUB_ERROR_CODES.POLICY_CONFLICT,
        message: "仅允许交接已核验完成且模型回读一致的结构化评分结果。",
        retryable: false,
        possibleCharge: false,
        nextAction: "受阻、冒充或结果未明记录严禁交接给 Agent 作为决策依据。",
      });
    }

    const allowedFields = new Set([
      "winnerOptionId",
      "criteria",
      "evaluations",
      "comparisonRationale",
      "actualModelId",
    ]);
    const effectiveFields =
      selectedFields && selectedFields.length > 0
        ? selectedFields.filter((f) => allowedFields.has(f))
        : ["winnerOptionId", "criteria", "evaluations", "comparisonRationale", "actualModelId"];

    const handoffId = `hnd_rsn_${crypto.randomBytes(6).toString("hex")}`;
    const createdAt = this.clock().toISOString();

    const payload: AiStudioReasoningHandoffPayload = {
      handoffId,
      runId: run.runId,
      projectId: run.projectId,
      mode: run.mode,
      requestedModelId: run.requestedModelId,
      actualModelId: run.actualModelId,
      winnerOptionId: effectiveFields.includes("winnerOptionId") ? run.winnerOptionId : null,
      selectedFields: effectiveFields,
      criteria: effectiveFields.includes("criteria") ? run.criteria : [],
      evaluations: effectiveFields.includes("evaluations") ? run.evaluations : [],
      comparisonRationale: effectiveFields.includes("comparisonRationale")
        ? run.comparisonRationale
        : "",
      grantsNewSpendAuth: false,
      paidApiFallbackCount: 0,
      fallbackToOrdinaryChatUsed: false,
      createdAt,
    };
    assertNoSensitiveLeakage(payload);

    const db = this.getDb();
    db.prepare(
      `INSERT INTO aistudio_reasoning_handoffs (
        handoff_id, project_id, run_id, selected_fields_json, payload_json, grants_new_spend_auth, created_at
      ) VALUES (?, ?, ?, ?, ?, 0, ?)`,
    ).run(
      handoffId,
      run.projectId,
      run.runId,
      JSON.stringify(effectiveFields),
      JSON.stringify(payload),
      createdAt,
    );
    db.prepare(
      `UPDATE aistudio_reasoning_member_runs
       SET handoff_id = ?, handoff_payload_json = ?, updated_at = ?
       WHERE project_id = ? AND run_id = ?`,
    ).run(handoffId, JSON.stringify(payload), createdAt, run.projectId, run.runId);

    return payload;
  }
}

export function createAiStudioReasoningMemberChannel(options: {
  store: AiStudioStore;
  memberConnector: AiStudioMemberConnector;
  ipcClient?: PerUserIpcClient | null;
  defaultExportDir?: string | null;
  clock?: () => Date;
}): AiStudioReasoningMemberChannel {
  return new AiStudioReasoningMemberChannel(options);
}
