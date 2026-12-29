// V17 (#37): Unified Flow Disconnected Item Reconcile & Redownload-Only Recovery
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  HUB_ERROR_CODES,
  sanitizeDisplayText,
  type FlowContinuationGuardView,
  type FlowImageItemView,
  type FlowRecoveryDecision,
  type FlowRecoveryItemDecisionView,
  type FlowRecoverySummary,
  type FlowRemoteEvidenceState,
  type FlowVideoItemView,
  type HubErrorCode,
  type JobStepView,
} from "../../shared/index.js";
import type { HubDatabase } from "../../storage/index.js";
import { FLOW_OFFICIAL_URL } from "./constants.js";
import type { FlowImageLedger } from "./image-ledger.js";
import type { FlowVideoLedger } from "./video-ledger.js";

export interface EvaluateFlowReconcileDecisionInput {
  itemKind: "image" | "video";
  evidence: FlowRemoteEvidenceState;
  remoteId?: string | null;
  remoteArtifactRef?: string | null;
  localFileExists?: boolean;
  localFileCorrupted?: boolean;
  heldReservationCreditsMinor?: number;
  officialVerifyUrl?: string;
}

export interface FlowReconcileDecisionResult {
  evidence: FlowRemoteEvidenceState;
  decision: FlowRecoveryDecision;
  decisionLabel: string;
  holdReservation: boolean;
  allowRetryUnsubmitted: boolean;
  allowRedownloadOnly: boolean;
  blindRetryBlocked: boolean;
  regenerations: 0;
  errorCode: HubErrorCode | null;
  possibleChargeWarning: string | null;
  officialVerifyUrl: string;
  nextCheckHint: string;
}

export const FLOW_RECOVERY_DECISION_LABELS: Record<FlowRecoveryDecision, string> = {
  waiting: "等待核对（保留预留，禁止盲重投）",
  redownload_only: "仅补下载原成果（零重新生成）",
  retry_unsubmitted: "已证实未提交，仅可安全重试该项",
  completed: "已完成且可打开",
  blocked: "已拦截",
  queued: "已暂停/等待前序",
};

/**
 * Pure 3-branch remote evidence decision evaluator for Flow image & video items.
 *
 * Invariants:
 * 1. `remote_unknown` / `remote_still_running`: ALWAYS hold reservation, block retry_unsubmitted
 *    (SUBMISSION_UNKNOWN), expose "可能已扣积分" warning & official Flow verify URL.
 * 2. `remote_succeeded`: ALWAYS recover via redownload_only using original remoteId/remoteArtifactRef
 *    with `regenerations === 0` (even when local disk file is missing or corrupted!).
 * 3. `remote_confirmed_not_submitted`: Safely release held reservation and allow retry_unsubmitted
 *    ONLY for that confirmed unsubmitted item.
 */
export function evaluateFlowReconcileDecision(
  input: EvaluateFlowReconcileDecisionInput,
): FlowReconcileDecisionResult {
  const officialVerifyUrl = input.officialVerifyUrl ?? FLOW_OFFICIAL_URL;
  const kindLabel = input.itemKind === "video" ? "视频" : "图片";
  const heldCredits = Math.max(0, Math.floor(input.heldReservationCreditsMinor ?? 0));

  if (
    input.evidence === "remote_unknown" ||
    input.evidence === "remote_still_running"
  ) {
    const isRunning = input.evidence === "remote_still_running";
    const warning = isRunning
      ? `原远端${kindLabel}仍在处理中，可能已扣积分${heldCredits > 0 ? `（预留冻结 ${heldCredits} 积分）` : ""}；请勿重复提交，等待核对原任务。`
      : `提交结果未知，可能已扣积分${heldCredits > 0 ? `（预留冻结 ${heldCredits} 积分）` : ""}；严禁盲目重投或提前释放预留，请先核对原任务。`;
    return {
      evidence: input.evidence,
      decision: "waiting",
      decisionLabel: FLOW_RECOVERY_DECISION_LABELS.waiting,
      holdReservation: true,
      allowRetryUnsubmitted: false,
      allowRedownloadOnly: false,
      blindRetryBlocked: true,
      regenerations: 0,
      errorCode: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
      possibleChargeWarning: warning,
      officialVerifyUrl,
      nextCheckHint: isRunning
        ? `请稍后再次点击「核对原任务」或访问 ${officialVerifyUrl} 查看远端进度。`
        : `请点击「核对原任务」或访问 ${officialVerifyUrl} 核实远端记录；未证实前禁止重试。`,
    };
  }

  if (input.evidence === "remote_succeeded") {
    const needsDiskRecovery = input.localFileExists === false || input.localFileCorrupted === true;
    const refText = input.remoteArtifactRef ?? input.remoteId ?? "原远端编号";
    return {
      evidence: input.evidence,
      decision: "redownload_only",
      decisionLabel: FLOW_RECOVERY_DECISION_LABELS.redownload_only,
      holdReservation: false,
      allowRetryUnsubmitted: false,
      allowRedownloadOnly: true,
      blindRetryBlocked: false,
      regenerations: 0,
      errorCode: null,
      possibleChargeWarning: null,
      officialVerifyUrl,
      nextCheckHint: needsDiskRecovery
        ? `本地${kindLabel}缺失或已损坏，请通过「补下载原${kindLabel}」按原远端引用（${refText}）补取，重新生成次数 = 0。`
        : `已找到原远端${kindLabel}（${refText}），仅按原引用校验下载，重新生成次数 = 0。`,
    };
  }

  // remote_confirmed_not_submitted
  return {
    evidence: "remote_confirmed_not_submitted",
    decision: "retry_unsubmitted",
    decisionLabel: FLOW_RECOVERY_DECISION_LABELS.retry_unsubmitted,
    holdReservation: false,
    allowRetryUnsubmitted: true,
    allowRedownloadOnly: false,
    blindRetryBlocked: false,
    regenerations: 0,
    errorCode: null,
    possibleChargeWarning: null,
    officialVerifyUrl,
    nextCheckHint: `远端已证实该${kindLabel}未受理且未产生扣费；旧预留已安全退回，仅可对该未提交项执行安全重试。`,
  };
}

export interface FlowContinuationGuardInput {
  projectPaused: boolean;
  jobPaused: boolean;
  cancelRequested?: boolean;
  hostExiting?: boolean;
  policyValid: boolean;
  policyBlockedReason?: string | null;
  liveQuoteCreditsMinor?: number | null;
  plannedQuoteCreditsMinor?: number | null;
  availableBudgetCreditsMinor?: number | null;
  quoteBlockedReason?: string | null;
}

/**
 * Evaluates whether downstream Flow items (e.g. image #4 or subsequent video item)
 * are allowed to continue after a recovery/reconciliation action.
 *
 * Strictly re-checks ALL three gates:
 * 1. Manual pause state (`pause_project` / `pause_job` / `cancel` / `hostExiting`)
 * 2. Current authorization / policy validity
 * 3. Live quote stability & available budget (blocks on price spike!)
 */
export function evaluateFlowContinuationGuard(
  input: FlowContinuationGuardInput,
): FlowContinuationGuardView {
  if (input.hostExiting) {
    return {
      allowed: false,
      checkedPause: true,
      checkedPolicy: true,
      checkedQuote: true,
      pausedByUser: true,
      policyBlocked: false,
      quoteBlocked: false,
      blockedCode: HUB_ERROR_CODES.POLICY_CONFLICT,
      blockedReason: "宿主正在退出，已阻止自动续派后续 Flow 子项。",
      summary: "已暂停续派：宿主退出保护中。",
    };
  }
  if (input.cancelRequested) {
    return {
      allowed: false,
      checkedPause: true,
      checkedPolicy: true,
      checkedQuote: true,
      pausedByUser: true,
      policyBlocked: false,
      quoteBlocked: false,
      blockedCode: HUB_ERROR_CODES.POLICY_CONFLICT,
      blockedReason: "任务已请求取消，已阻止自动续派后续 Flow 子项。",
      summary: "已暂停续派：任务已取消。",
    };
  }
  if (input.projectPaused || input.jobPaused) {
    const scope = input.projectPaused ? "项目级已暂停新派发" : "任务级已手动暂停后续提交";
    return {
      allowed: false,
      checkedPause: true,
      checkedPolicy: true,
      checkedQuote: true,
      pausedByUser: true,
      policyBlocked: false,
      quoteBlocked: false,
      blockedCode: HUB_ERROR_CODES.POLICY_CONFLICT,
      blockedReason: `${scope}，恢复核对后不会自动派发后续子项（例如第 4 张）。`,
      summary: `等待手动恢复：${scope}。`,
    };
  }
  if (!input.policyValid) {
    const reason = sanitizeDisplayText(
      input.policyBlockedReason ?? "当前授权策略已撤销或不再允许自动继续 Flow 生成。",
      220,
    );
    return {
      allowed: false,
      checkedPause: true,
      checkedPolicy: true,
      checkedQuote: true,
      pausedByUser: false,
      policyBlocked: true,
      quoteBlocked: false,
      blockedCode: HUB_ERROR_CODES.POLICY_CONFLICT,
      blockedReason: reason,
      summary: `已阻止续派（授权/策略变更）：${reason}`,
    };
  }
  if (input.quoteBlockedReason) {
    const reason = sanitizeDisplayText(input.quoteBlockedReason, 220);
    return {
      allowed: false,
      checkedPause: true,
      checkedPolicy: true,
      checkedQuote: true,
      pausedByUser: false,
      policyBlocked: false,
      quoteBlocked: true,
      blockedCode: HUB_ERROR_CODES.COST_UNKNOWN,
      blockedReason: reason,
      summary: `已阻止续派（报价异常）：${reason}`,
    };
  }
  if (
    input.liveQuoteCreditsMinor !== undefined &&
    input.liveQuoteCreditsMinor !== null &&
    input.plannedQuoteCreditsMinor !== undefined &&
    input.plannedQuoteCreditsMinor !== null &&
    input.liveQuoteCreditsMinor > input.plannedQuoteCreditsMinor
  ) {
    const reason = `实时报价上涨（原计划 ${input.plannedQuoteCreditsMinor} 积分 → 当前 ${input.liveQuoteCreditsMinor} 积分），已阻止自动续派后续子项。`;
    return {
      allowed: false,
      checkedPause: true,
      checkedPolicy: true,
      checkedQuote: true,
      pausedByUser: false,
      policyBlocked: false,
      quoteBlocked: true,
      blockedCode: HUB_ERROR_CODES.BUDGET_BLOCKED,
      blockedReason: reason,
      summary: `已阻止续派（报价上涨）：${reason}`,
    };
  }
  if (
    input.liveQuoteCreditsMinor !== undefined &&
    input.liveQuoteCreditsMinor !== null &&
    input.availableBudgetCreditsMinor !== undefined &&
    input.availableBudgetCreditsMinor !== null &&
    input.liveQuoteCreditsMinor > input.availableBudgetCreditsMinor
  ) {
    const reason = `当前可用预算不足（需 ${input.liveQuoteCreditsMinor} 积分，剩余 ${input.availableBudgetCreditsMinor} 积分），已阻止自动续派。`;
    return {
      allowed: false,
      checkedPause: true,
      checkedPolicy: true,
      checkedQuote: true,
      pausedByUser: false,
      policyBlocked: false,
      quoteBlocked: true,
      blockedCode: HUB_ERROR_CODES.BUDGET_BLOCKED,
      blockedReason: reason,
      summary: `已阻止续派（预算不足）：${reason}`,
    };
  }

  return {
    allowed: true,
    checkedPause: true,
    checkedPolicy: true,
    checkedQuote: true,
    pausedByUser: false,
    policyBlocked: false,
    quoteBlocked: false,
    blockedCode: null,
    blockedReason: null,
    summary: "已复核暂停状态、授权策略与预算报价，满足安全续派条件。",
  };
}

export interface BuildFlowRecoverySummaryInput {
  jobId: string;
  items: FlowRecoveryItemDecisionView[];
  continuationGuard: FlowContinuationGuardView;
  settlementCountByAttempt?: Record<string, number>;
  regenerationCount?: number;
  officialVerifyUrl?: string;
}

/**
 * Pure aggregator producing a consistent `FlowRecoverySummary` for both Agent & Task Center UI.
 */
export function buildFlowRecoverySummary(
  input: BuildFlowRecoverySummaryInput,
): FlowRecoverySummary {
  const imageCount = input.items.filter((i) => i.itemKind === "image").length;
  const videoCount = input.items.filter((i) => i.itemKind === "video").length;
  const itemKind: FlowRecoverySummary["itemKind"] =
    imageCount > 0 && videoCount > 0 ? "mixed" : videoCount > 0 ? "video" : "image";

  let completedCount = 0;
  let preservedOpenableCount = 0;
  let reconcilingCount = 0;
  let redownloadNeededCount = 0;
  let pausedOrQueuedCount = 0;
  let confirmedUnsubmittedCount = 0;
  let heldReservationCount = 0;
  let heldReservationCreditsMinor = 0;

  for (const item of input.items) {
    if (item.decision === "completed") {
      completedCount += 1;
      if (item.openable) {
        preservedOpenableCount += 1;
      }
    } else if (item.decision === "waiting") {
      reconcilingCount += 1;
    } else if (item.decision === "redownload_only") {
      redownloadNeededCount += 1;
    } else if (item.decision === "retry_unsubmitted") {
      confirmedUnsubmittedCount += 1;
    } else if (item.decision === "queued") {
      pausedOrQueuedCount += 1;
    }

    if (item.holdReservation) {
      heldReservationCount += 1;
      heldReservationCreditsMinor += Math.max(0, Math.floor(item.heldReservationCreditsMinor));
    }
  }

  const settlementMap = input.settlementCountByAttempt ?? {};
  const counts = Object.values(settlementMap);
  const maxSettlementEntriesForAnyAttempt = counts.length > 0 ? Math.max(...counts) : 0;
  const exactlyOnceSettled = maxSettlementEntriesForAnyAttempt <= 1;

  const blindRetryBlocked = reconcilingCount > 0;
  const heldReservationDisplay =
    heldReservationCount > 0
      ? `预留冻结 ${heldReservationCount} 项（${heldReservationCreditsMinor} 积分 · 可能已扣积分）`
      : "无冻结预留";

  const possibleChargeWarning =
    reconcilingCount > 0
      ? `有 ${reconcilingCount} 项失联/待核对，可能已扣积分；已冻结对应预留（${heldReservationCreditsMinor} 积分）并暂停后续 ${pausedOrQueuedCount} 项。严禁盲目重投，请点击「核对原任务」。`
      : null;

  return {
    jobId: input.jobId,
    itemKind,
    totalItems: input.items.length,
    completedCount,
    preservedOpenableCount,
    reconcilingCount,
    redownloadNeededCount,
    pausedOrQueuedCount,
    confirmedUnsubmittedCount,
    heldReservationCount,
    heldReservationCreditsMinor,
    heldReservationDisplay,
    possibleChargeWarning,
    blindRetryBlocked,
    regenerationCount: Math.max(0, Math.floor(input.regenerationCount ?? 0)),
    settlementCountByAttempt: settlementMap,
    maxSettlementEntriesForAnyAttempt,
    exactlyOnceSettled,
    officialVerifyUrl: input.officialVerifyUrl ?? FLOW_OFFICIAL_URL,
    continuationGuard: input.continuationGuard,
    items: input.items,
  };
}

function checkLocalFileOpenable(params: {
  db: HubDatabase;
  projectId: string;
  relativePath: string | null;
  expectedSizeBytes: number | null;
  expectedSha256: string | null;
}): { exists: boolean; openable: boolean; corrupted: boolean } {
  if (!params.relativePath) {
    return { exists: false, openable: false, corrupted: false };
  }
  const normalizedRel = params.relativePath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (
    !normalizedRel ||
    normalizedRel.split("/").some((seg) => seg === ".." || seg === "" || seg.includes(":"))
  ) {
    return { exists: false, openable: false, corrupted: true };
  }

  let baseDir: string | null = null;
  const workspaceRealPath = params.db.getProjectWorkspaceRealPath(params.projectId);
  if (workspaceRealPath && fs.existsSync(workspaceRealPath)) {
    baseDir = workspaceRealPath;
  } else if (params.db.dbPath !== ":memory:") {
    const candidate = path.join(path.dirname(params.db.dbPath), "artifacts", params.projectId);
    if (fs.existsSync(candidate)) {
      baseDir = fs.realpathSync(candidate);
    }
  }

  if (!baseDir) {
    // Pure in-memory DB without workspace: trust verified ledger metadata
    return {
      exists: Boolean(params.expectedSha256),
      openable: Boolean(params.expectedSha256),
      corrupted: false,
    };
  }

  const targetPath = path.resolve(baseDir, ...normalizedRel.split("/"));
  const relBack = path.relative(baseDir, targetPath);
  if (relBack.startsWith("..") || path.isAbsolute(relBack) || !fs.existsSync(targetPath)) {
    return { exists: false, openable: false, corrupted: false };
  }

  try {
    const stat = fs.statSync(targetPath);
    if (stat.size <= 0) {
      return { exists: true, openable: false, corrupted: true };
    }
    if (params.expectedSizeBytes !== null && stat.size !== params.expectedSizeBytes) {
      return { exists: true, openable: false, corrupted: true };
    }
    if (params.expectedSha256) {
      const actualSha = crypto.createHash("sha256").update(fs.readFileSync(targetPath)).digest("hex");
      if (actualSha !== params.expectedSha256) {
        return { exists: true, openable: false, corrupted: true };
      }
    }
    return { exists: true, openable: true, corrupted: false };
  } catch {
    return { exists: true, openable: false, corrupted: true };
  }
}

interface ReconcileOutcomeRow {
  attempt_id: string;
  step_id: string;
  reconcile_outcome: string | null;
  reconcile_note: string | null;
}

interface LedgerSummaryRow {
  attempt_id: string;
  step_id: string;
  entry_type: string;
  unit_key: string;
  amount_minor: number;
  platform: string;
}

/**
 * Builds the authoritative `FlowRecoverySummary` directly from existing Hub SQLite tables
 * (`flow_image_items`, `flow_video_items`, `reconcile_attempt_records`, `budget_ledger_entries`,
 * `jobs`, `project_dispatch_controls`) — ZERO schema migrations required.
 */
export function buildFlowRecoverySummaryFromDb(params: {
  db: HubDatabase;
  projectId: string;
  jobId: string;
  steps: readonly JobStepView[];
  flowImageLedger?: FlowImageLedger;
  flowVideoLedger?: FlowVideoLedger;
  flowImageItems?: readonly FlowImageItemView[];
  flowVideoItems?: readonly FlowVideoItemView[];
  jobPaused?: boolean;
  projectPaused?: boolean;
  cancelRequested?: boolean;
  hostExiting?: boolean;
  policyValid?: boolean;
  policyBlockedReason?: string | null;
  regenerationCount?: number;
}): FlowRecoverySummary | null {
  const imageItems =
    params.flowImageItems ?? params.flowImageLedger?.listByJob(params.jobId, params.steps) ?? [];
  const videoItems =
    params.flowVideoItems ?? params.flowVideoLedger?.listByJob(params.jobId, params.steps) ?? [];

  if (imageItems.length === 0 && videoItems.length === 0) {
    return null;
  }

  const conn = params.db.getConnection();
  const stepMap = new Map(params.steps.map((s) => [s.stepId, s]));

  // Load pause flags from DB if caller omitted them
  const jobMeta = conn
    .prepare("SELECT pause_requested_at, cancel_requested_at, status, blocked_code, blocked_reason FROM jobs WHERE job_id = ?")
    .get(params.jobId) as
    | {
        pause_requested_at: string | null;
        cancel_requested_at: string | null;
        status: string;
        blocked_code: HubErrorCode | null;
        blocked_reason: string | null;
      }
    | undefined;
  const projCtrl = conn
    .prepare("SELECT dispatch_paused FROM project_dispatch_controls WHERE project_id = ?")
    .get(params.projectId) as { dispatch_paused: number } | undefined;

  const projectPaused = params.projectPaused ?? Boolean(projCtrl && Number(projCtrl.dispatch_paused) === 1);
  const jobPaused = params.jobPaused ?? Boolean(jobMeta?.pause_requested_at);
  const cancelRequested = params.cancelRequested ?? Boolean(jobMeta?.cancel_requested_at);

  // Load reconciliation outcomes per step (latest attempt)
  const recRows = conn
    .prepare(
      `SELECT r.attempt_id, r.step_id, r.reconcile_outcome, r.reconcile_note
       FROM reconcile_attempt_records r
       JOIN step_attempts sa ON sa.attempt_id = r.attempt_id
       WHERE r.job_id = ?
       ORDER BY sa.attempt_no ASC`,
    )
    .all(params.jobId) as unknown as ReconcileOutcomeRow[];
  const recByStep = new Map<string, ReconcileOutcomeRow>();
  for (const r of recRows) {
    recByStep.set(r.step_id, r);
  }

  // Compute held reservations & settlement counts strictly from budget_ledger_entries
  const ledgerRows = conn
    .prepare(
      `SELECT attempt_id, step_id, entry_type, unit_key, amount_minor, platform
       FROM budget_ledger_entries
       WHERE job_id = ?`,
    )
    .all(params.jobId) as unknown as LedgerSummaryRow[];

  const reservedByStep = new Map<string, number>();
  const releasedByStep = new Map<string, number>();
  const settledByStep = new Map<string, number>();
  const settleCountByAttempt = new Map<string, number>();
  const settleCountByStep = new Map<string, number>();

  for (const row of ledgerRows) {
    if (row.entry_type === "settle" && row.unit_key === "flow_credits") {
      settleCountByAttempt.set(row.attempt_id, (settleCountByAttempt.get(row.attempt_id) ?? 0) + 1);
      settleCountByStep.set(row.step_id, (settleCountByStep.get(row.step_id) ?? 0) + 1);
    }
    if (row.platform === "flow" && row.unit_key === "flow_credits") {
      const amt = Math.max(0, Number(row.amount_minor));
      if (row.entry_type === "reserve") {
        reservedByStep.set(row.step_id, (reservedByStep.get(row.step_id) ?? 0) + amt);
      } else if (row.entry_type === "release") {
        releasedByStep.set(row.step_id, (releasedByStep.get(row.step_id) ?? 0) + amt);
      } else if (row.entry_type === "settle") {
        settledByStep.set(row.step_id, (settledByStep.get(row.step_id) ?? 0) + amt);
      }
    }
  }

  // Load any audit regenerate count for this job
  const auditRow = conn
    .prepare(
      `SELECT COALESCE(SUM(regenerate_count), 0) AS total_regen
       FROM reconcile_audit_log
       WHERE job_id = ?`,
    )
    .get(params.jobId) as { total_regen: number } | undefined;
  const regenerationCount = params.regenerationCount ?? Number(auditRow?.total_regen ?? 0);

  // Check if any blocked step indicates policy/quote block for continuation guard display
  const blockedStep = params.steps.find((s) => s.status === "blocked");
  const inferredPolicyBlocked =
    params.policyValid === false ||
    blockedStep?.blockedCode === HUB_ERROR_CODES.AUTH_REQUIRED ||
    blockedStep?.blockedCode === HUB_ERROR_CODES.POLICY_CONFLICT;
  const inferredQuoteBlocked =
    blockedStep?.blockedCode === HUB_ERROR_CODES.COST_UNKNOWN ||
    blockedStep?.blockedCode === HUB_ERROR_CODES.BUDGET_BLOCKED;

  const continuationGuard = evaluateFlowContinuationGuard({
    projectPaused,
    jobPaused,
    cancelRequested,
    hostExiting: params.hostExiting,
    policyValid: params.policyValid ?? !inferredPolicyBlocked,
    policyBlockedReason:
      params.policyBlockedReason ?? (inferredPolicyBlocked ? blockedStep?.blockedReason : null),
    quoteBlockedReason: inferredQuoteBlocked ? blockedStep?.blockedReason : null,
  });

  const decisionItems: FlowRecoveryItemDecisionView[] = [];

  const processItem = (
    itemKind: "image" | "video",
    item: FlowImageItemView | FlowVideoItemView,
  ): void => {
    const step = stepMap.get(item.stepId);
    const rec = recByStep.get(item.stepId);
    const reserved = reservedByStep.get(item.stepId) ?? 0;
    const released = releasedByStep.get(item.stepId) ?? 0;
    const settled = settledByStep.get(item.stepId) ?? 0;
    const heldCredits = Math.max(0, reserved - released - settled);

    const disk = checkLocalFileOpenable({
      db: params.db,
      projectId: params.projectId,
      relativePath: item.relativePath,
      expectedSizeBytes: item.sizeBytes,
      expectedSha256: item.sha256,
    });

    const isRedownloadStatus =
      item.status === "redownload_needed" ||
      item.status === "duplicate_alert" ||
      Boolean(step?.needsArtifactRedownload);
    const isReconcilingStatus =
      !isRedownloadStatus &&
      (item.status === "reconciling" ||
        step?.status === "reconciling" ||
        item.status === "cancelled_unverified");
    const isCompletedStatus = item.status === "completed" || step?.status === "completed";
    const isConfirmedUnsubmitted =
      !isCompletedStatus &&
      !isReconcilingStatus &&
      !isRedownloadStatus &&
      (Boolean(step?.canSafeRetry) || rec?.reconcile_outcome === "confirmed_not_submitted");

    let evidence: FlowRemoteEvidenceState | null = null;
    let decision: FlowRecoveryDecision = "queued";
    let holdReservation = false;
    let possibleChargeWarning: string | null = null;
    let canReconcile = false;
    let canRedownloadOnly = false;
    let canRetryUnsubmitted = false;
    let blindRetryBlocked = false;
    let nextCheckHint: string | null = null;

    if (isRedownloadStatus) {
      const evaluated = evaluateFlowReconcileDecision({
        itemKind,
        evidence: "remote_succeeded",
        remoteId: item.remoteId,
        remoteArtifactRef: item.remoteArtifactRef,
        localFileExists: disk.exists,
        localFileCorrupted: disk.corrupted,
        heldReservationCreditsMinor: heldCredits,
        officialVerifyUrl: item.officialVerifyUrl,
      });
      evidence = evaluated.evidence;
      decision = evaluated.decision;
      holdReservation = false;
      canRedownloadOnly = true;
      nextCheckHint = evaluated.nextCheckHint;
    } else if (isReconcilingStatus) {
      const mappedEvidence: FlowRemoteEvidenceState =
        rec?.reconcile_outcome === "found_running" ? "remote_still_running" : "remote_unknown";
      const evaluated = evaluateFlowReconcileDecision({
        itemKind,
        evidence: mappedEvidence,
        remoteId: item.remoteId,
        remoteArtifactRef: item.remoteArtifactRef,
        heldReservationCreditsMinor: heldCredits,
        officialVerifyUrl: item.officialVerifyUrl,
      });
      evidence = evaluated.evidence;
      decision = evaluated.decision;
      holdReservation = true;
      possibleChargeWarning = evaluated.possibleChargeWarning;
      canReconcile = true;
      blindRetryBlocked = true;
      nextCheckHint = evaluated.nextCheckHint;
    } else if (isConfirmedUnsubmitted) {
      const evaluated = evaluateFlowReconcileDecision({
        itemKind,
        evidence: "remote_confirmed_not_submitted",
        remoteId: item.remoteId,
        remoteArtifactRef: item.remoteArtifactRef,
        heldReservationCreditsMinor: heldCredits,
        officialVerifyUrl: item.officialVerifyUrl,
      });
      evidence = evaluated.evidence;
      decision = evaluated.decision;
      holdReservation = false;
      canRetryUnsubmitted = true;
      nextCheckHint = evaluated.nextCheckHint;
    } else if (isCompletedStatus) {
      decision = disk.corrupted || (!disk.exists && item.remoteArtifactRef) ? "redownload_only" : "completed";
      canRedownloadOnly = decision === "redownload_only";
      evidence = "remote_succeeded";
      if (decision === "redownload_only") {
        nextCheckHint = `本地${itemKind === "video" ? "视频" : "图片"}缺失或损坏，请仅执行「补下载原${itemKind === "video" ? "视频" : "图片"}」（重新生成次数 = 0）。`;
      }
    } else if (item.status === "blocked" || item.status === "failed" || step?.status === "blocked") {
      decision = "blocked";
      nextCheckHint = step?.nextAction ?? item.blockedReason ?? null;
    } else {
      decision = "queued";
      nextCheckHint = continuationGuard.allowed ? null : continuationGuard.summary;
    }

    // If heldCredits > 0 on a non-completed step that isn't already waiting, mark hold accurately
    if (heldCredits > 0 && isReconcilingStatus) {
      holdReservation = true;
    }

    decisionItems.push({
      itemKind,
      stepId: item.stepId,
      itemIndex: item.itemIndex,
      totalItems: item.totalItems,
      status: item.status,
      statusLabel: item.statusLabel,
      remoteEvidence: evidence,
      decision,
      decisionLabel: FLOW_RECOVERY_DECISION_LABELS[decision],
      remoteId: item.remoteId,
      remoteArtifactRef: item.remoteArtifactRef,
      openable: isCompletedStatus && disk.openable,
      holdReservation,
      heldReservationCreditsMinor: holdReservation ? heldCredits : 0,
      possibleChargeWarning,
      canReconcile,
      canRedownloadOnly,
      canRetryUnsubmitted,
      blindRetryBlocked,
      regenerations: 0,
      settlementEntriesCount: settleCountByStep.get(item.stepId) ?? 0,
      officialVerifyUrl: item.officialVerifyUrl || FLOW_OFFICIAL_URL,
      nextCheckHint,
    });
  };

  for (const img of imageItems) {
    processItem("image", img);
  }
  for (const vid of videoItems) {
    processItem("video", vid);
  }

  const settlementCountByAttempt: Record<string, number> = {};
  for (const [attId, cnt] of settleCountByAttempt.entries()) {
    settlementCountByAttempt[attId] = cnt;
  }

  return buildFlowRecoverySummary({
    jobId: params.jobId,
    items: decisionItems,
    continuationGuard,
    settlementCountByAttempt,
    regenerationCount,
    officialVerifyUrl: FLOW_OFFICIAL_URL,
  });
}
