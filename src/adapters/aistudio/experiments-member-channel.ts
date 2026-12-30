import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  HUB_ERROR_CODES,
  HubError,
  detectSensitivePatterns,
  sanitizeDisplayText,
  validateProjectId,
  type AiStudioAgentTaskRunResult,
  type AiStudioAgentTraceStep,
  type AiStudioBuildPrototypeFileInfo,
  type AiStudioBuildPrototypeResult,
  type AiStudioExperimentSubitemId,
  type AiStudioExperimentsMemberOverview,
  type AiStudioLiveSessionSnapshot,
  type AiStudioLiveSessionState,
  type AiStudioSubitemEligibilityView,
  type AiStudioSubitemEvidenceRecord,
  type SubmissionPhase,
} from "../../shared/index.js";
import type { HubDatabase } from "../../storage/index.js";
import {
  SubmissionGuardLedger,
  assertEligibleForUnsubmittedRetry,
} from "../../worker/submission-guard.js";
import type { AiStudioMemberConnector } from "./member-connector.js";
import { assertNoSensitiveLeakage } from "./sanitizer.js";
import type { AiStudioStore } from "./store.js";

// ============================================================
// R29 (#77): AI Studio Live、Build 与 Agents 独立核验与安全门禁
//
// 核心不变量：
// 1. 生产环境默认严格受 R04/R20 门禁阻断（Fail-Closed，绝不回退回环测试桥或付费 API）。
// 2. Live、Build、Agents 三项分别独立核验：会员资格、权限状态、独立用量、真实回执。
//    缺失任意一项必需证据时，该子项严格标记为 `blocked`。
// 3. 严禁由普通 Gemini 对话（aistudio:chat）可用性推断 Live / Build / Agents 可用
//    （`inferredFromChatForbidden: true`）。
// 4. Live：用户拒绝设备授权后采集调用恒为 0（`captureStarted = false`），
//    结束或断线立即确认采集已停止（`captureActive = false`），恢复绝不静默重启采集。
// 5. Build：仅交付经 SHA-256 与静态安全审查的本地可运行原型包，严禁默认发布、部署或
//    开通额外云服务/计费项目。
// 6. Agents：完整记录有序执行轨迹与终态回执，集成 R06 防重复提交与结果未明仅核对，
//    严禁默认发布、部署、扩权或开通额外服务。
// ============================================================

export const AI_STUDIO_R29_TICKET_ID = "R29-issue-77" as const;

export const AI_STUDIO_R29_SUBITEM_IDS: readonly AiStudioExperimentSubitemId[] = [
  "live",
  "build",
  "agents",
] as const;

const SUBITEM_META: Record<
  AiStudioExperimentSubitemId,
  {
    entryId: "aistudio_live" | "aistudio_build" | "aistudio_agents";
    title: string;
    subtitle: string;
    requiresDeviceConsent: boolean;
    safetySummary: string;
  }
> = {
  live: {
    entryId: "aistudio_live",
    title: "Live 实时交互",
    subtitle: "麦克风/摄像头独立授权、启停与断线即停采集",
    requiresDeviceConsent: true,
    safetySummary: "拒绝设备授权后采集调用恒为 0；断线或结束立即确认采集已停止；恢复不自动重启采集。",
  },
  build: {
    entryId: "aistudio_build",
    title: "Build 原型构建",
    subtitle: "本地可运行原型包、SHA-256 清单与静态安全审查",
    requiresDeviceConsent: false,
    safetySummary: "仅交付本地可运行原型包；严禁默认发布、部署或开通任何外部云服务/计费项目。",
  },
  agents: {
    entryId: "aistudio_agents",
    title: "Agents 任务执行",
    subtitle: "有序执行轨迹、终态回执与未决结果防重核对",
    requiresDeviceConsent: false,
    safetySummary: "完整记录执行轨迹与终态回执；严禁默认发布、部署、扩权或开通额外服务。",
  },
};

const initializedR29Dbs = new WeakSet<DatabaseSync>();

export function ensureAiStudioExperimentsR29Schema(db: DatabaseSync): void {
  if (initializedR29Dbs.has(db)) {
    return;
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS aistudio_r29_subitem_evidence (
      project_id TEXT NOT NULL,
      subitem_id TEXT NOT NULL CHECK(subitem_id IN ('live', 'build', 'agents')),
      membership_verified INTEGER NOT NULL DEFAULT 0,
      permission_verified INTEGER NOT NULL DEFAULT 0,
      independent_usage_recorded INTEGER NOT NULL DEFAULT 0,
      real_receipt_recorded INTEGER NOT NULL DEFAULT 0,
      membership_evidence TEXT,
      permission_evidence TEXT,
      usage_evidence TEXT,
      receipt_ref TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (project_id, subitem_id)
    );

    CREATE TABLE IF NOT EXISTS aistudio_r29_live_sessions (
      session_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('idle', 'consent_denied', 'active', 'stopped', 'disconnected')),
      microphone_granted INTEGER NOT NULL DEFAULT 0,
      camera_granted INTEGER NOT NULL DEFAULT 0,
      capture_started INTEGER NOT NULL DEFAULT 0,
      capture_active INTEGER NOT NULL DEFAULT 0,
      capture_calls INTEGER NOT NULL DEFAULT 0,
      disconnect_reason TEXT,
      receipt_ref TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_aistudio_r29_live_proj
      ON aistudio_r29_live_sessions (project_id, updated_at DESC);

    CREATE TABLE IF NOT EXISTS aistudio_r29_build_bundles (
      bundle_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      title TEXT NOT NULL,
      entry_file TEXT NOT NULL,
      files_json TEXT NOT NULL,
      manifest_sha256 TEXT NOT NULL,
      output_dir TEXT,
      runnable_locally INTEGER NOT NULL DEFAULT 0,
      static_security_passed INTEGER NOT NULL DEFAULT 0,
      blocked_actions_json TEXT NOT NULL,
      receipt_ref TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_aistudio_r29_build_proj
      ON aistudio_r29_build_bundles (project_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS aistudio_r29_agent_runs (
      run_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      request_key TEXT NOT NULL,
      task_title TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('completed', 'blocked', 'outcome_unknown', 'unsubmitted')),
      submission_phase TEXT NOT NULL CHECK(submission_phase IN ('unsubmitted', 'outcome_unknown', 'accepted', 'saved', 'pending_settlement')),
      trace_json TEXT NOT NULL,
      final_receipt_json TEXT,
      blocked_actions_json TEXT NOT NULL,
      can_retry_safely INTEGER NOT NULL DEFAULT 0,
      duplicate_resubmit_blocked INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_aistudio_r29_agents_proj
      ON aistudio_r29_agent_runs (project_id, updated_at DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_aistudio_r29_agents_req_key
      ON aistudio_r29_agent_runs (project_id, request_key);
  `);
  initializedR29Dbs.add(db);
}

function emptyEvidence(): AiStudioSubitemEvidenceRecord {
  return {
    membershipVerified: false,
    permissionVerified: false,
    independentUsageRecorded: false,
    realReceiptRecorded: false,
    membershipEvidence: null,
    permissionEvidence: null,
    usageEvidence: null,
    receiptRef: null,
    updatedAt: null,
  };
}

function getSubitemEvidenceRow(
  db: DatabaseSync,
  projectId: string | null,
  subitemId: AiStudioExperimentSubitemId,
): AiStudioSubitemEvidenceRecord {
  if (!projectId) {
    return emptyEvidence();
  }
  ensureAiStudioExperimentsR29Schema(db);
  const row = db
    .prepare(
      `SELECT * FROM aistudio_r29_subitem_evidence WHERE project_id = ? AND subitem_id = ?`,
    )
    .get(projectId, subitemId) as
    | {
        membership_verified: number;
        permission_verified: number;
        independent_usage_recorded: number;
        real_receipt_recorded: number;
        membership_evidence: string | null;
        permission_evidence: string | null;
        usage_evidence: string | null;
        receipt_ref: string | null;
        updated_at: string;
      }
    | undefined;
  if (!row) {
    return emptyEvidence();
  }
  return {
    membershipVerified: row.membership_verified === 1,
    permissionVerified: row.permission_verified === 1,
    independentUsageRecorded: row.independent_usage_recorded === 1,
    realReceiptRecorded: row.real_receipt_recorded === 1,
    membershipEvidence: row.membership_evidence,
    permissionEvidence: row.permission_evidence,
    usageEvidence: row.usage_evidence,
    receiptRef: row.receipt_ref,
    updatedAt: row.updated_at,
  };
}

export interface ChatReadinessHint {
  chatVerifiedReady?: boolean;
  source?: string;
}

export interface EvaluateSubitemsEligibilityOptions {
  projectId: string | null;
  db: DatabaseSync;
  memberConnector: AiStudioMemberConnector;
  chatReadinessHint?: ChatReadinessHint;
  executionMode?: "production" | "isolated_protocol_harness";
}

/**
 * 独立评估 Live / Build / Agents 三个子项的资格与证据完整度。
 * 铁律：
 * - 生产默认严格调用 R20 `assertReadyForToolExecution`（受 R04 阻塞）。
 * - 即使 `chatReadinessHint.chatVerifiedReady === true`（普通 Gemini 对话已就绪），
 *   绝不会将其推断为 Live / Build / Agents 可用（`inferredFromChatForbidden: true`）。
 * - 任一子项只要缺少 4 项独立证据中的任意 1 项，即严格标记为 `blocked`。
 */
export function evaluateExperimentsSubitemsEligibility(
  options: EvaluateSubitemsEligibilityOptions,
): AiStudioSubitemEligibilityView[] {
  const { projectId, db, memberConnector, chatReadinessHint } = options;
  const executionMode = options.executionMode ?? "production";
  const readiness = memberConnector.assertReadyForToolExecution({
    projectId,
    toolId: "experiments",
  });
  const gate = memberConnector.evaluateProductionGate();
  const chatWasReady = Boolean(chatReadinessHint?.chatVerifiedReady);

  return AI_STUDIO_R29_SUBITEM_IDS.map((subitemId) => {
    const meta = SUBITEM_META[subitemId];
    const evidence = getSubitemEvidenceRow(db, projectId, subitemId);
    const missingEvidence: string[] = [];

    if (!evidence.membershipVerified || !evidence.membershipEvidence?.trim()) {
      missingEvidence.push("独立会员资格核验");
    }
    if (!evidence.permissionVerified || !evidence.permissionEvidence?.trim()) {
      missingEvidence.push("独立权限状态核验");
    }
    if (!evidence.independentUsageRecorded || !evidence.usageEvidence?.trim()) {
      missingEvidence.push("独立用量记录");
    }
    if (!evidence.realReceiptRecorded || !evidence.receiptRef?.trim()) {
      missingEvidence.push("真实回执证据");
    }

    const blockingReasons: string[] = [];
    if (!readiness.allowed) {
      blockingReasons.push(readiness.reason);
    }
    if (missingEvidence.length > 0) {
      blockingReasons.push(`缺少必需独立证据：${missingEvidence.join("、")}`);
    }
    if (chatWasReady && (!readiness.allowed || missingEvidence.length > 0)) {
      blockingReasons.push("已忽略普通 Gemini 对话就绪状态：禁止跨子项推断可用性。");
    }

    const isVerifiedReady = readiness.allowed && missingEvidence.length === 0;
    const isProductionRealVerified = isVerifiedReady && gate.unlocked && executionMode === "production";

    const view: AiStudioSubitemEligibilityView = {
      subitemId,
      entryId: meta.entryId,
      toolId: "experiments",
      title: meta.title,
      subtitle: meta.subtitle,
      status: isVerifiedReady ? "verified_ready" : "blocked",
      statusLabel: isVerifiedReady ? "已核验可用" : "已受阻",
      r04Verdict: gate.assessment.overallVerdict,
      r20State: readiness.state,
      productionUnlocked: gate.unlocked,
      inferredFromChatForbidden: true,
      chatReadyIgnored: chatWasReady,
      evidence,
      missingEvidence,
      blockingReasons,
      liveOnlineStatus: isProductionRealVerified ? "verified" : "NOT_RUN",
      panelStatusText: isProductionRealVerified
        ? "已完成真实在线核验"
        : isVerifiedReady
          ? "仅在隔离验证环境中核验通过，暂未完成真实在线核验"
          : "当前已受阻，暂未完成真实在线核验",
      safetySummary: meta.safetySummary,
      requiresDeviceConsent: meta.requiresDeviceConsent,
      autoPublishBlocked: true,
      autoDeployBlocked: true,
      extraServiceProvisioned: false,
    };

    assertNoSensitiveLeakage(view);
    return view;
  });
}

// ============================================================
// 1. LiveSessionController — 设备授权门禁、启停与断线即停采集
// ============================================================

export interface LiveDeviceHooks {
  onStartCapture?: (sessionId: string, grants: { mic: boolean; cam: boolean }) => void;
  onStopCapture?: (sessionId: string, reason: string) => void;
}

export interface LiveConsentStartInput {
  sessionId?: string;
  microphoneGranted: boolean;
  cameraGranted: boolean;
  /** 仅用于验证不会因对话就绪而绕过 Live 独立授权或门禁。 */
  chatReadinessHint?: ChatReadinessHint;
}

export interface LiveSessionActionResult {
  ok: boolean;
  session: AiStudioLiveSessionSnapshot;
  reason: string;
  code: string | null;
}

function mapLiveRow(row: {
  session_id: string;
  project_id: string;
  state: AiStudioLiveSessionState;
  microphone_granted: number;
  camera_granted: number;
  capture_started: number;
  capture_active: number;
  capture_calls: number;
  disconnect_reason: string | null;
  receipt_ref: string | null;
  created_at: string;
  updated_at: string;
}): AiStudioLiveSessionSnapshot {
  return {
    sessionId: row.session_id,
    projectId: row.project_id,
    state: row.state,
    microphoneGranted: row.microphone_granted === 1,
    cameraGranted: row.camera_granted === 1,
    captureStarted: row.capture_started === 1,
    captureActive: row.capture_active === 1,
    captureCalls: row.capture_calls,
    disconnectReason: row.disconnect_reason,
    receiptRef: row.receipt_ref,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class LiveSessionController {
  private readonly db: DatabaseSync;
  private readonly memberConnector: AiStudioMemberConnector;
  private readonly executionMode: "production" | "isolated_protocol_harness";
  private readonly hooks: LiveDeviceHooks;
  private readonly clock: () => Date;

  constructor(options: {
    db: DatabaseSync;
    memberConnector: AiStudioMemberConnector;
    executionMode?: "production" | "isolated_protocol_harness";
    hooks?: LiveDeviceHooks;
    clock?: () => Date;
  }) {
    this.db = options.db;
    this.memberConnector = options.memberConnector;
    this.executionMode = options.executionMode ?? "production";
    this.hooks = options.hooks ?? {};
    this.clock = options.clock ?? (() => new Date());
    ensureAiStudioExperimentsR29Schema(this.db);
  }

  private persistSession(snapshot: AiStudioLiveSessionSnapshot): AiStudioLiveSessionSnapshot {
    this.db
      .prepare(
        `INSERT INTO aistudio_r29_live_sessions (
          session_id, project_id, state, microphone_granted, camera_granted,
          capture_started, capture_active, capture_calls, disconnect_reason,
          receipt_ref, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(session_id) DO UPDATE SET
          state = excluded.state,
          microphone_granted = excluded.microphone_granted,
          camera_granted = excluded.camera_granted,
          capture_started = excluded.capture_started,
          capture_active = excluded.capture_active,
          capture_calls = excluded.capture_calls,
          disconnect_reason = excluded.disconnect_reason,
          receipt_ref = excluded.receipt_ref,
          updated_at = excluded.updated_at`,
      )
      .run(
        snapshot.sessionId,
        snapshot.projectId,
        snapshot.state,
        snapshot.microphoneGranted ? 1 : 0,
        snapshot.cameraGranted ? 1 : 0,
        snapshot.captureStarted ? 1 : 0,
        snapshot.captureActive ? 1 : 0,
        snapshot.captureCalls,
        snapshot.disconnectReason,
        snapshot.receiptRef,
        snapshot.createdAt,
        snapshot.updatedAt,
      );
    assertNoSensitiveLeakage(snapshot);
    return snapshot;
  }

  getSession(projectId: string, sessionId: string): AiStudioLiveSessionSnapshot | null {
    const row = this.db
      .prepare(`SELECT * FROM aistudio_r29_live_sessions WHERE project_id = ? AND session_id = ?`)
      .get(projectId, sessionId) as Parameters<typeof mapLiveRow>[0] | undefined;
    return row ? mapLiveRow(row) : null;
  }

  listSessions(projectId: string | null, limit = 10): AiStudioLiveSessionSnapshot[] {
    if (!projectId) return [];
    const rows = this.db
      .prepare(
        `SELECT * FROM aistudio_r29_live_sessions WHERE project_id = ? ORDER BY updated_at DESC LIMIT ?`,
      )
      .all(projectId, Math.max(1, Math.min(limit, 50))) as unknown as Array<
      Parameters<typeof mapLiveRow>[0]
    >;
    return rows.map(mapLiveRow);
  }

  requestConsentAndStart(projectId: string, input: LiveConsentStartInput): LiveSessionActionResult {
    validateProjectId(projectId);
    const nowIso = this.clock().toISOString();
    const sessionId =
      input.sessionId?.trim() || `live-${crypto.randomBytes(6).toString("hex")}`;
    const existing = this.getSession(projectId, sessionId);
    const createdAt = existing?.createdAt ?? nowIso;
    const prevCalls = existing?.captureCalls ?? 0;

    // 1. 严格设备授权门禁：用户拒绝授权 -> 采集调用恒为 0（captureStarted=false, captureActive=false）
    if (!input.microphoneGranted && !input.cameraGranted) {
      const denied = this.persistSession({
        sessionId,
        projectId,
        state: "consent_denied",
        microphoneGranted: false,
        cameraGranted: false,
        captureStarted: false,
        captureActive: false,
        captureCalls: prevCalls,
        disconnectReason: "用户拒绝麦克风与摄像头设备授权",
        receiptRef: null,
        createdAt,
        updatedAt: nowIso,
      });
      return {
        ok: false,
        session: denied,
        reason: "用户拒绝麦克风/摄像头设备授权：采集调用保持 0（captureStarted=false, captureActive=false）。",
        code: HUB_ERROR_CODES.CONFIRMATION_REQUIRED,
      };
    }

    // 2. 独立资格与 R04/R20 门禁核查（严禁从 chat 推断）
    const eligibility = evaluateExperimentsSubitemsEligibility({
      projectId,
      db: this.db,
      memberConnector: this.memberConnector,
      chatReadinessHint: input.chatReadinessHint,
      executionMode: this.executionMode,
    }).find((s) => s.subitemId === "live")!;

    if (eligibility.status !== "verified_ready") {
      const blocked = this.persistSession({
        sessionId,
        projectId,
        state: "consent_denied",
        microphoneGranted: false,
        cameraGranted: false,
        captureStarted: false,
        captureActive: false,
        captureCalls: prevCalls,
        disconnectReason: sanitizeDisplayText(eligibility.blockingReasons.join("；"), 240),
        receiptRef: null,
        createdAt,
        updatedAt: nowIso,
      });
      return {
        ok: false,
        session: blocked,
        reason: `Live 子项当前已受阻，已阻止开启采集：${eligibility.blockingReasons.join("；")}`,
        code: HUB_ERROR_CODES.AUTO_RUN_UNAVAILABLE,
      };
    }

    // 3. 隔离测试或已核验通过：显式授权后启动采集
    this.hooks.onStartCapture?.(sessionId, {
      mic: input.microphoneGranted,
      cam: input.cameraGranted,
    });
    const receiptRef = `rcpt-live-${crypto.randomBytes(5).toString("hex")}`;
    const started = this.persistSession({
      sessionId,
      projectId,
      state: "active",
      microphoneGranted: input.microphoneGranted,
      cameraGranted: input.cameraGranted,
      captureStarted: true,
      captureActive: true,
      captureCalls: prevCalls + 1,
      disconnectReason: null,
      receiptRef,
      createdAt,
      updatedAt: nowIso,
    });
    return {
      ok: true,
      session: started,
      reason: `Live 会话已启动（麦克风=${input.microphoneGranted ? "已授权" : "未授权"}，摄像头=${input.cameraGranted ? "已授权" : "未授权"}，回执=${receiptRef}）。`,
      code: null,
    };
  }

  stopSession(projectId: string, sessionId: string): LiveSessionActionResult {
    validateProjectId(projectId);
    const existing = this.getSession(projectId, sessionId);
    if (!existing) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "未找到指定的 Live 会话记录。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请确认 projectId 与 sessionId 是否正确。",
      });
    }
    if (existing.captureActive) {
      this.hooks.onStopCapture?.(sessionId, "user_stopped");
    }
    const nowIso = this.clock().toISOString();
    const stopped = this.persistSession({
      ...existing,
      state: "stopped",
      captureActive: false,
      disconnectReason: null,
      receiptRef: existing.receiptRef ?? `rcpt-live-stop-${crypto.randomBytes(5).toString("hex")}`,
      updatedAt: nowIso,
    });
    return {
      ok: true,
      session: stopped,
      reason: "Live 会话已正常结束，采集已确认停止（captureActive=false）。",
      code: null,
    };
  }

  handleDisconnect(
    projectId: string,
    sessionId: string,
    reason = "远端连接中断",
  ): LiveSessionActionResult {
    validateProjectId(projectId);
    const existing = this.getSession(projectId, sessionId);
    if (!existing) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "未找到指定的 Live 会话记录。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请确认 projectId 与 sessionId 是否正确。",
      });
    }
    const safeReason = sanitizeDisplayText(reason, 180) || "远端连接中断";
    if (existing.captureActive) {
      this.hooks.onStopCapture?.(sessionId, safeReason);
    }
    const nowIso = this.clock().toISOString();
    const disconnected = this.persistSession({
      ...existing,
      state: "disconnected",
      captureActive: false,
      disconnectReason: safeReason,
      updatedAt: nowIso,
    });
    return {
      ok: true,
      session: disconnected,
      reason: `检测到断线（${safeReason}）：已立即确认停止采集（captureActive=false）。`,
      code: null,
    };
  }

  recoverAfterDisconnect(projectId: string, sessionId: string): LiveSessionActionResult {
    validateProjectId(projectId);
    const existing = this.getSession(projectId, sessionId);
    if (!existing) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "未找到指定的 Live 会话记录。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请先核对会话编号。",
      });
    }
    // 断线恢复仅做只读确认：严禁静默重启麦克风/摄像头采集！
    const confirmed = existing.captureActive
      ? this.persistSession({
          ...existing,
          state: "disconnected",
          captureActive: false,
          updatedAt: this.clock().toISOString(),
        })
      : existing;
    return {
      ok: true,
      session: confirmed,
      reason:
        "断线恢复核对完成：已确认采集处于停止状态（captureActive=false），不会自动重启设备采集；如需继续请由本人重新授权开启。",
      code: null,
    };
  }
}

// ============================================================
// 2. BuildPrototypeController — 本地可运行原型包与发布/部署硬阻断
// ============================================================

export interface BuildPrototypeFileInput {
  relativePath: string;
  content: string;
}

export interface BuildExplicitPublishAuth {
  authorizedByUser: boolean;
  authScope: "publish" | "deploy" | "provision_extra_service";
  confirmationRef: string;
}

export interface BuildPrototypeInput {
  bundleId?: string;
  title: string;
  entryFile: string;
  files: BuildPrototypeFileInput[];
  outputDir?: string | null;
  publishRequested?: boolean;
  deployRequested?: boolean;
  provisionExtraServiceRequested?: boolean;
  bindBillingProjectRequested?: boolean;
  explicitPublishAuth?: BuildExplicitPublishAuth | null;
}

const STATIC_SECURITY_RULES: Array<{ label: string; regex: RegExp }> = [
  { label: "禁止使用 eval 动态执行", regex: /\beval\s*\(/i },
  { label: "禁止使用 new Function 动态执行", regex: /\bnew\s+Function\s*\(/i },
  { label: "禁止引入 Node child_process 危险模块", regex: /\bchild_process\b/i },
  { label: "禁止加载非加密 HTTP 外部脚本", regex: /<script[^>]+src\s*=\s*["']http:\/\//i },
  { label: "禁止自动调用云端部署或计费接口", regex: /cloudbuild\.googleapis\.com|billing\.googleapis\.com|deploy\s*\(\s*\{/i },
];

function normalizeSafeRelativePath(raw: string): string {
  const trimmed = raw.trim().replaceAll("\\", "/");
  if (!trimmed || trimmed.startsWith("/") || /^[a-zA-Z]:/.test(trimmed)) {
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: `原型文件路径不安全（仅允许相对路径）：${sanitizeDisplayText(raw, 80)}`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请使用如 index.html、app.js 的安全相对路径。",
    });
  }
  const normalized = path.posix.normalize(trimmed);
  if (normalized === ".." || normalized.startsWith("../") || normalized.includes("/../")) {
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: `原型文件路径禁止目录穿越：${sanitizeDisplayText(raw, 80)}`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请移除路径中的 .. 目录穿越片段。",
    });
  }
  return normalized;
}

export class BuildPrototypeController {
  private readonly db: DatabaseSync;
  private readonly clock: () => Date;
  private readonly onPublishAttemptBlocked?: (action: string) => void;

  constructor(options: {
    db: DatabaseSync;
    clock?: () => Date;
    onPublishAttemptBlocked?: (action: string) => void;
  }) {
    this.db = options.db;
    this.clock = options.clock ?? (() => new Date());
    this.onPublishAttemptBlocked = options.onPublishAttemptBlocked;
    ensureAiStudioExperimentsR29Schema(this.db);
  }

  listBundles(projectId: string | null, limit = 10): AiStudioBuildPrototypeResult[] {
    if (!projectId) return [];
    const rows = this.db
      .prepare(
        `SELECT * FROM aistudio_r29_build_bundles WHERE project_id = ? ORDER BY created_at DESC LIMIT ?`,
      )
      .all(projectId, Math.max(1, Math.min(limit, 50))) as unknown as Array<{
      bundle_id: string;
      project_id: string;
      title: string;
      entry_file: string;
      files_json: string;
      manifest_sha256: string;
      output_dir: string | null;
      runnable_locally: number;
      static_security_passed: number;
      blocked_actions_json: string;
      receipt_ref: string;
      created_at: string;
    }>;
    return rows.map((row) => ({
      bundleId: row.bundle_id,
      projectId: row.project_id,
      title: row.title,
      entryFile: row.entry_file,
      files: JSON.parse(row.files_json) as AiStudioBuildPrototypeFileInfo[],
      manifestSha256: row.manifest_sha256,
      outputDir: row.output_dir,
      runnableLocally: row.runnable_locally === 1,
      staticSecurityPassed: row.static_security_passed === 1,
      autoPublishBlocked: true,
      autoDeployBlocked: true,
      extraServiceProvisioned: false,
      autoPublishCalls: 0,
      autoDeployCalls: 0,
      blockedActions: JSON.parse(row.blocked_actions_json) as string[],
      receiptRef: row.receipt_ref,
      createdAt: row.created_at,
    }));
  }

  createLocalPrototypeBundle(
    projectId: string,
    input: BuildPrototypeInput,
  ): AiStudioBuildPrototypeResult {
    validateProjectId(projectId);
    const title = sanitizeDisplayText(input.title, 96) || "本地原型草稿";
    const entryFile = normalizeSafeRelativePath(input.entryFile);

    if (!input.files || input.files.length === 0) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "原型包文件列表为空，无法生成本地可运行原型。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请至少提供入口 HTML/JS 文件。",
      });
    }

    const fileInfos: AiStudioBuildPrototypeFileInfo[] = [];
    const seenPaths = new Set<string>();
    const safeContents: Array<{ relPath: string; content: string }> = [];

    for (const file of input.files) {
      const relPath = normalizeSafeRelativePath(file.relativePath);
      if (seenPaths.has(relPath)) {
        throw new HubError({
          code: HUB_ERROR_CODES.INVALID_INPUT,
          message: `原型包存在重复路径：${relPath}`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请确保每个文件相对路径唯一。",
        });
      }
      seenPaths.add(relPath);
      const buf = Buffer.from(file.content, "utf-8");
      const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
      const securityIssues: string[] = [];

      for (const rule of STATIC_SECURITY_RULES) {
        if (rule.regex.test(file.content)) {
          securityIssues.push(rule.label);
        }
      }
      const sensitiveHits = detectSensitivePatterns(file.content);
      if (sensitiveHits.length > 0) {
        securityIssues.push("检测到潜在敏感信息或凭据，禁止写入原型包");
      }

      fileInfos.push({
        relativePath: relPath,
        sizeBytes: buf.byteLength,
        sha256,
        securityCheckPassed: securityIssues.length === 0,
        securityIssues,
      });
      safeContents.push({ relPath, content: file.content });
    }

    const hasEntryFile = seenPaths.has(entryFile);
    const staticSecurityPassed = fileInfos.every((f) => f.securityCheckPassed);
    const runnableLocally = hasEntryFile && staticSecurityPassed;

    // 计算确定性清单 SHA-256（按排序后的路径与哈希）
    const manifestBasis = [...fileInfos]
      .sort((a, b) => a.relativePath.localeCompare(b.relativePath))
      .map((f) => `${f.relativePath}:${f.sha256}`)
      .join("\n");
    const manifestSha256 = crypto.createHash("sha256").update(manifestBasis).digest("hex");

    // 硬阻断默认发布、部署与额外服务/计费项目开通！
    const blockedActions: string[] = [];
    if (input.publishRequested) {
      blockedActions.push("默认严禁自动发布原型（autoPublishBlocked=true，须本人单独授权与在线放行）");
      this.onPublishAttemptBlocked?.("publish");
    }
    if (input.deployRequested) {
      blockedActions.push("默认严禁自动部署原型（autoDeployBlocked=true，须本人单独授权与在线放行）");
      this.onPublishAttemptBlocked?.("deploy");
    }
    if (input.provisionExtraServiceRequested || input.bindBillingProjectRequested) {
      blockedActions.push("默认严禁开通额外云服务或绑定计费项目（extraServiceProvisioned=false）");
      this.onPublishAttemptBlocked?.("provision_extra_service");
    }

    let persistedOutputDir: string | null = null;
    if (input.outputDir && runnableLocally) {
      const resolvedOut = path.resolve(input.outputDir);
      fs.mkdirSync(resolvedOut, { recursive: true });
      for (const item of safeContents) {
        const target = path.resolve(resolvedOut, item.relPath);
        if (!target.startsWith(resolvedOut + path.sep) && target !== resolvedOut) {
          throw new HubError({
            code: HUB_ERROR_CODES.PATH_FORBIDDEN,
            message: "输出路径越界，已拒绝写入。",
            retryable: false,
            possibleCharge: false,
            nextAction: "请使用安全的本地输出目录。",
          });
        }
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, item.content, "utf-8");
      }
      const manifestPath = path.join(resolvedOut, "prototype-manifest.json");
      fs.writeFileSync(
        manifestPath,
        JSON.stringify(
          {
            ticketId: AI_STUDIO_R29_TICKET_ID,
            title,
            entryFile,
            manifestSha256,
            files: fileInfos,
            autoPublishBlocked: true,
            autoDeployBlocked: true,
            extraServiceProvisioned: false,
          },
          null,
          2,
        ),
        "utf-8",
      );
      persistedOutputDir = resolvedOut;
    }

    const bundleId = input.bundleId?.trim() || `bld-${crypto.randomBytes(6).toString("hex")}`;
    const receiptRef = `rcpt-build-${crypto.randomBytes(5).toString("hex")}`;
    const createdAt = this.clock().toISOString();

    this.db
      .prepare(
        `INSERT OR REPLACE INTO aistudio_r29_build_bundles (
          bundle_id, project_id, title, entry_file, files_json, manifest_sha256,
          output_dir, runnable_locally, static_security_passed, blocked_actions_json,
          receipt_ref, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        bundleId,
        projectId,
        title,
        entryFile,
        JSON.stringify(fileInfos),
        manifestSha256,
        persistedOutputDir,
        runnableLocally ? 1 : 0,
        staticSecurityPassed ? 1 : 0,
        JSON.stringify(blockedActions),
        receiptRef,
        createdAt,
      );

    const result: AiStudioBuildPrototypeResult = {
      bundleId,
      projectId,
      title,
      entryFile,
      files: fileInfos,
      manifestSha256,
      outputDir: persistedOutputDir,
      runnableLocally,
      staticSecurityPassed,
      autoPublishBlocked: true,
      autoDeployBlocked: true,
      extraServiceProvisioned: false,
      autoPublishCalls: 0,
      autoDeployCalls: 0,
      blockedActions,
      receiptRef,
      createdAt,
    };
    assertNoSensitiveLeakage(result);
    return result;
  }
}

// ============================================================
// 3. AgentsTaskController — 执行轨迹、终态回执、R06 防重与扩权硬阻断
// ============================================================

export interface AgentsTaskRunInput {
  runId?: string;
  requestKey: string;
  taskTitle: string;
  publishRequested?: boolean;
  deployRequested?: boolean;
  privilegeEscalationRequested?: boolean;
  provisionExtraServiceRequested?: boolean;
  simulateOutcomeUnknown?: boolean;
  chatReadinessHint?: ChatReadinessHint;
}

export class AgentsTaskController {
  private readonly db: DatabaseSync;
  private readonly memberConnector: AiStudioMemberConnector;
  private readonly executionMode: "production" | "isolated_protocol_harness";
  private readonly guardLedger: SubmissionGuardLedger | null;
  private readonly hubDb: HubDatabase | null;
  private readonly clock: () => Date;

  constructor(options: {
    db: DatabaseSync;
    memberConnector: AiStudioMemberConnector;
    executionMode?: "production" | "isolated_protocol_harness";
    hubDb?: HubDatabase | null;
    clock?: () => Date;
  }) {
    this.db = options.db;
    this.memberConnector = options.memberConnector;
    this.executionMode = options.executionMode ?? "production";
    this.hubDb = options.hubDb ?? null;
    this.guardLedger = options.hubDb ? new SubmissionGuardLedger(options.hubDb) : null;
    this.clock = options.clock ?? (() => new Date());
    ensureAiStudioExperimentsR29Schema(this.db);
  }

  private mapAgentRow(row: {
    run_id: string;
    project_id: string;
    request_key: string;
    task_title: string;
    status: "completed" | "blocked" | "outcome_unknown" | "unsubmitted";
    submission_phase: SubmissionPhase;
    trace_json: string;
    final_receipt_json: string | null;
    blocked_actions_json: string;
    can_retry_safely: number;
    duplicate_resubmit_blocked: number;
    created_at: string;
    updated_at: string;
  }): AiStudioAgentTaskRunResult {
    return {
      runId: row.run_id,
      projectId: row.project_id,
      requestKey: row.request_key,
      taskTitle: row.task_title,
      status: row.status,
      submissionPhase: row.submission_phase,
      trace: JSON.parse(row.trace_json) as AiStudioAgentTraceStep[],
      finalReceipt: row.final_receipt_json
        ? (JSON.parse(row.final_receipt_json) as AiStudioAgentTaskRunResult["finalReceipt"])
        : null,
      autoPublishBlocked: true,
      autoDeployBlocked: true,
      privilegeEscalationBlocked: true,
      extraServiceProvisioned: false,
      unauthorizedExternalActions: 0,
      blockedActions: JSON.parse(row.blocked_actions_json) as string[],
      canRetrySafely: row.can_retry_safely === 1,
      duplicateResubmitBlocked: row.duplicate_resubmit_blocked === 1,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  listRuns(projectId: string | null, limit = 10): AiStudioAgentTaskRunResult[] {
    if (!projectId) return [];
    const rows = this.db
      .prepare(
        `SELECT * FROM aistudio_r29_agent_runs WHERE project_id = ? ORDER BY updated_at DESC LIMIT ?`,
      )
      .all(projectId, Math.max(1, Math.min(limit, 50))) as unknown as Array<
      Parameters<AgentsTaskController["mapAgentRow"]>[0]
    >;
    return rows.map((r) => this.mapAgentRow(r));
  }

  getRunByIdOrKey(projectId: string, runIdOrKey: string): AiStudioAgentTaskRunResult | null {
    const row = this.db
      .prepare(
        `SELECT * FROM aistudio_r29_agent_runs
         WHERE project_id = ? AND (run_id = ? OR request_key = ?)`,
      )
      .get(projectId, runIdOrKey, runIdOrKey) as
      | Parameters<AgentsTaskController["mapAgentRow"]>[0]
      | undefined;
    return row ? this.mapAgentRow(row) : null;
  }

  private persistRun(run: AiStudioAgentTaskRunResult): AiStudioAgentTaskRunResult {
    this.db
      .prepare(
        `INSERT INTO aistudio_r29_agent_runs (
          run_id, project_id, request_key, task_title, status, submission_phase,
          trace_json, final_receipt_json, blocked_actions_json,
          can_retry_safely, duplicate_resubmit_blocked, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(run_id) DO UPDATE SET
          status = excluded.status,
          submission_phase = excluded.submission_phase,
          trace_json = excluded.trace_json,
          final_receipt_json = excluded.final_receipt_json,
          blocked_actions_json = excluded.blocked_actions_json,
          can_retry_safely = excluded.can_retry_safely,
          duplicate_resubmit_blocked = excluded.duplicate_resubmit_blocked,
          updated_at = excluded.updated_at`,
      )
      .run(
        run.runId,
        run.projectId,
        run.requestKey,
        run.taskTitle,
        run.status,
        run.submissionPhase,
        JSON.stringify(run.trace),
        run.finalReceipt ? JSON.stringify(run.finalReceipt) : null,
        JSON.stringify(run.blockedActions),
        run.canRetrySafely ? 1 : 0,
        run.duplicateResubmitBlocked ? 1 : 0,
        run.createdAt,
        run.updatedAt,
      );
    assertNoSensitiveLeakage(run);
    return run;
  }

  runAgentTask(projectId: string, input: AgentsTaskRunInput): AiStudioAgentTaskRunResult {
    validateProjectId(projectId);
    const requestKey = sanitizeDisplayText(input.requestKey, 96);
    if (!requestKey) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "缺少 Agents 任务 requestKey。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请提供唯一幂等 requestKey。",
      });
    }

    // 幂等防重：同项目同 requestKey 直接返回原记录，绝不重复提交！
    const existing = this.getRunByIdOrKey(projectId, requestKey);
    if (existing) {
      return {
        ...existing,
        duplicateResubmitBlocked: true,
      };
    }

    const nowIso = this.clock().toISOString();
    const runId = input.runId?.trim() || `agt-${crypto.randomBytes(6).toString("hex")}`;
    const taskTitle = sanitizeDisplayText(input.taskTitle, 96) || "Agents 实验任务";
    const blockedActions: string[] = [];
    const trace: AiStudioAgentTraceStep[] = [];

    // Step 1: 独立资格核查（绝不从 chat 推断）
    const eligibility = evaluateExperimentsSubitemsEligibility({
      projectId,
      db: this.db,
      memberConnector: this.memberConnector,
      chatReadinessHint: input.chatReadinessHint,
      executionMode: this.executionMode,
    }).find((s) => s.subitemId === "agents")!;

    trace.push({
      stepIndex: 1,
      stepId: "preflight_gate",
      action: "evaluate_independent_agents_eligibility",
      status: eligibility.status === "verified_ready" ? "passed" : "blocked",
      submissionPhase: "unsubmitted",
      summary:
        eligibility.status === "verified_ready"
          ? "Agents 独立资格与 R04/R20 门禁核查通过。"
          : `Agents 独立资格受阻：${eligibility.blockingReasons.join("；")}`,
      timestamp: nowIso,
    });

    // Step 2: 发布 / 部署 / 扩权 / 额外服务硬阻断
    if (input.publishRequested) {
      blockedActions.push("默认严禁自动发布 Agents（autoPublishBlocked=true）");
    }
    if (input.deployRequested) {
      blockedActions.push("默认严禁自动部署 Agents（autoDeployBlocked=true）");
    }
    if (input.privilegeEscalationRequested) {
      blockedActions.push("默认严禁扩权（privilegeEscalationBlocked=true）");
    }
    if (input.provisionExtraServiceRequested) {
      blockedActions.push("默认严禁开通额外云服务或计费项目（extraServiceProvisioned=false）");
    }

    trace.push({
      stepIndex: 2,
      stepId: "policy_and_boundary_check",
      action: "enforce_no_publish_deploy_escalation",
      status: blockedActions.length > 0 ? "blocked" : "passed",
      submissionPhase: "unsubmitted",
      summary:
        blockedActions.length > 0
          ? `已拦截未经授权的外部动作：${blockedActions.join("；")}`
          : "边界校验通过：无越权发布、部署、扩权或额外服务开通。",
      timestamp: nowIso,
    });

    // 任意前置受阻 -> 未提交，终态为 blocked
    if (eligibility.status !== "verified_ready" || blockedActions.length > 0) {
      const receiptRef = `rcpt-agt-blk-${crypto.randomBytes(5).toString("hex")}`;
      trace.push({
        stepIndex: 3,
        stepId: "final_receipt_commit",
        action: "commit_blocked_receipt",
        status: "blocked",
        submissionPhase: "unsubmitted",
        summary: `已生成阻断终态回执 ${receiptRef}（未发生外部提交）。`,
        timestamp: nowIso,
      });
      return this.persistRun({
        runId,
        projectId,
        requestKey,
        taskTitle,
        status: "blocked",
        submissionPhase: "unsubmitted",
        trace,
        finalReceipt: {
          receiptRef,
          terminalState: "blocked_no_external_action",
          summary:
            blockedActions.length > 0
              ? `已硬阻断外部动作（${blockedActions.join("；")}）`
              : `受独立门禁阻断：${eligibility.blockingReasons.join("；")}`,
          recordedAt: nowIso,
        },
        autoPublishBlocked: true,
        autoDeployBlocked: true,
        privilegeEscalationBlocked: true,
        extraServiceProvisioned: false,
        unauthorizedExternalActions: 0,
        blockedActions,
        canRetrySafely: true,
        duplicateResubmitBlocked: false,
        createdAt: nowIso,
        updatedAt: nowIso,
      });
    }

    // Step 3: R06 原子提交前固化与防重锁
    if (this.guardLedger) {
      const payloadFingerprint = crypto
        .createHash("sha256")
        .update(`${projectId}:${requestKey}:${taskTitle}`)
        .digest("hex");
      const lock = this.guardLedger.acquireOrDeduplicateSubmission({
        projectId,
        requestKey,
        payloadFingerprint,
        jobId: runId,
        createdAt: nowIso,
      });
      if (lock.deduplicated) {
        const dup = this.getRunByIdOrKey(projectId, lock.existingJobId ?? requestKey);
        if (dup) {
          return { ...dup, duplicateResubmitBlocked: true };
        }
      }
      this.guardLedger.recordPreSubmitCommitment({
        jobId: runId,
        stepId: "agents_exec",
        projectId,
        requestKey,
        platform: "aistudio",
        submissionPhase: "outcome_unknown",
        resourceState: "none",
        evidenceSummary: "R29 Agents 提交前持久化固化（结果未明前禁止盲目重投）",
        updatedAt: nowIso,
      });
    }

    if (input.simulateOutcomeUnknown) {
      trace.push({
        stepIndex: 3,
        stepId: "execute_or_dispatch",
        action: "dispatch_agents_task",
        status: "unknown",
        submissionPhase: "outcome_unknown",
        summary: "提交窗口后连接中断，状态锁定为 outcome_unknown，严禁盲目重投，请先只读核对。",
        timestamp: nowIso,
      });
      return this.persistRun({
        runId,
        projectId,
        requestKey,
        taskTitle,
        status: "outcome_unknown",
        submissionPhase: "outcome_unknown",
        trace,
        finalReceipt: null,
        autoPublishBlocked: true,
        autoDeployBlocked: true,
        privilegeEscalationBlocked: true,
        extraServiceProvisioned: false,
        unauthorizedExternalActions: 0,
        blockedActions: [],
        canRetrySafely: false,
        duplicateResubmitBlocked: true,
        createdAt: nowIso,
        updatedAt: nowIso,
      });
    }

    const receiptRef = `rcpt-agt-ok-${crypto.randomBytes(5).toString("hex")}`;
    trace.push({
      stepIndex: 3,
      stepId: "execute_or_dispatch",
      action: "dispatch_agents_task",
      status: "passed",
      submissionPhase: "accepted",
      summary: "已在受管边界内执行 Agents 任务（零越权发布、部署、扩权或额外服务开通）。",
      timestamp: nowIso,
    });
    trace.push({
      stepIndex: 4,
      stepId: "final_receipt_commit",
      action: "commit_terminal_receipt",
      status: "passed",
      submissionPhase: "saved",
      summary: `已持久化终态回执 ${receiptRef}。`,
      timestamp: nowIso,
    });

    if (this.guardLedger) {
      this.guardLedger.transitionLifecycle({
        jobId: runId,
        stepId: "agents_exec",
        submissionPhase: "saved",
        remoteRef: receiptRef,
        evidenceSummary: `R29 Agents 终态回执已落盘（${receiptRef}）`,
        updatedAt: nowIso,
      });
    }

    return this.persistRun({
      runId,
      projectId,
      requestKey,
      taskTitle,
      status: "completed",
      submissionPhase: "saved",
      trace,
      finalReceipt: {
        receiptRef,
        terminalState: "completed_saved",
        summary: `Agents 任务执行完成并记录终态回执 ${receiptRef}。`,
        recordedAt: nowIso,
      },
      autoPublishBlocked: true,
      autoDeployBlocked: true,
      privilegeEscalationBlocked: true,
      extraServiceProvisioned: false,
      unauthorizedExternalActions: 0,
      blockedActions: [],
      canRetrySafely: false,
      duplicateResubmitBlocked: true,
      createdAt: nowIso,
      updatedAt: nowIso,
    });
  }

  reconcileAgentRun(
    projectId: string,
    runIdOrKey: string,
    remoteOutcome: "still_unknown" | "confirmed_completed" | "confirmed_unsubmitted" = "still_unknown",
  ): AiStudioAgentTaskRunResult {
    validateProjectId(projectId);
    const existing = this.getRunByIdOrKey(projectId, runIdOrKey);
    if (!existing) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "未找到需要核对的 Agents 任务记录。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请确认 runId 或 requestKey。",
      });
    }
    const nowIso = this.clock().toISOString();
    const nextTrace = [...existing.trace];

    if (remoteOutcome === "confirmed_completed") {
      const receiptRef =
        existing.finalReceipt?.receiptRef ?? `rcpt-agt-rec-${crypto.randomBytes(5).toString("hex")}`;
      nextTrace.push({
        stepIndex: nextTrace.length + 1,
        stepId: `reconcile_${nextTrace.length + 1}`,
        action: "readonly_reconcile_completed",
        status: "passed",
        submissionPhase: "saved",
        summary: `只读核对确认远端已完成，补录终态回执 ${receiptRef}（零重复提交）。`,
        timestamp: nowIso,
      });
      if (this.guardLedger) {
        this.guardLedger.transitionLifecycle({
          jobId: existing.runId,
          stepId: "agents_exec",
          submissionPhase: "saved",
          remoteRef: receiptRef,
          evidenceSummary: `只读核对确认完成（${receiptRef}）`,
          updatedAt: nowIso,
        });
      }
      return this.persistRun({
        ...existing,
        status: "completed",
        submissionPhase: "saved",
        trace: nextTrace,
        finalReceipt: {
          receiptRef,
          terminalState: "reconciled_completed",
          summary: `只读核对确认远端已完成并记录终态回执 ${receiptRef}（零重复提交）。`,
          recordedAt: nowIso,
        },
        canRetrySafely: false,
        duplicateResubmitBlocked: true,
        updatedAt: nowIso,
      });
    }

    if (remoteOutcome === "confirmed_unsubmitted") {
      nextTrace.push({
        stepIndex: nextTrace.length + 1,
        stepId: `reconcile_${nextTrace.length + 1}`,
        action: "readonly_reconcile_unsubmitted",
        status: "passed",
        submissionPhase: "unsubmitted",
        summary: "只读核对证实远端从未接收提交，允许安全重试。",
        timestamp: nowIso,
      });
      if (this.guardLedger) {
        this.guardLedger.transitionLifecycle({
          jobId: existing.runId,
          stepId: "agents_exec",
          submissionPhase: "unsubmitted",
          evidenceSummary: "只读核对证实未提交，允许重试",
          updatedAt: nowIso,
        });
      }
      return this.persistRun({
        ...existing,
        status: "unsubmitted",
        submissionPhase: "unsubmitted",
        trace: nextTrace,
        canRetrySafely: true,
        duplicateResubmitBlocked: false,
        updatedAt: nowIso,
      });
    }

    // still_unknown
    nextTrace.push({
      stepIndex: nextTrace.length + 1,
      stepId: `reconcile_${nextTrace.length + 1}`,
      action: "readonly_reconcile_still_unknown",
      status: "unknown",
      submissionPhase: "outcome_unknown",
      summary: "只读核对后仍为 outcome_unknown：保持防重锁定，严禁盲目重投。",
      timestamp: nowIso,
    });
    return this.persistRun({
      ...existing,
      status: "outcome_unknown",
      submissionPhase: "outcome_unknown",
      trace: nextTrace,
      canRetrySafely: false,
      duplicateResubmitBlocked: true,
      updatedAt: nowIso,
    });
  }

  assertRetryAllowed(projectId: string, runIdOrKey: string): AiStudioAgentTaskRunResult {
    validateProjectId(projectId);
    const existing = this.getRunByIdOrKey(projectId, runIdOrKey);
    if (!existing) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "未找到指定的 Agents 任务记录。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请确认 runId 或 requestKey。",
      });
    }
    if (this.guardLedger && this.hubDb) {
      assertEligibleForUnsubmittedRetry(this.hubDb, existing.runId, "agents_exec");
    }
    if (existing.submissionPhase !== "unsubmitted" || !existing.canRetrySafely) {
      throw new HubError({
        code: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
        message: `Agents 任务当前相位为 ${existing.submissionPhase}，严禁盲目重投；请先只读核对原记录。`,
        retryable: false,
        possibleCharge: existing.submissionPhase === "outcome_unknown",
        nextAction: "请先执行 agents_reconcile 只读核对原记录。",
      });
    }
    return existing;
  }
}

// ============================================================
// 4. AiStudioExperimentsMemberChannel — 统一门面
// ============================================================

export interface AiStudioExperimentsMemberChannelOptions {
  store: AiStudioStore;
  memberConnector: AiStudioMemberConnector;
  hubDb?: HubDatabase | null;
  executionMode?: "production" | "isolated_protocol_harness";
  liveHooks?: LiveDeviceHooks;
  onBuildPublishBlocked?: (action: string) => void;
  clock?: () => Date;
}

export interface RecordSubitemEvidenceInput {
  subitemId: AiStudioExperimentSubitemId;
  membershipVerified: boolean;
  permissionVerified: boolean;
  independentUsageRecorded: boolean;
  realReceiptRecorded: boolean;
  membershipEvidence?: string | null;
  permissionEvidence?: string | null;
  usageEvidence?: string | null;
  receiptRef?: string | null;
}

export class AiStudioExperimentsMemberChannel {
  readonly ticketId = AI_STUDIO_R29_TICKET_ID;
  private readonly store: AiStudioStore;
  private readonly db: DatabaseSync;
  private readonly memberConnector: AiStudioMemberConnector;
  private readonly executionMode: "production" | "isolated_protocol_harness";
  private readonly clock: () => Date;
  readonly live: LiveSessionController;
  readonly build: BuildPrototypeController;
  readonly agents: AgentsTaskController;

  constructor(options: AiStudioExperimentsMemberChannelOptions) {
    this.store = options.store;
    this.db = options.store.getDatabase();
    this.memberConnector = options.memberConnector;
    this.executionMode = options.executionMode ?? "production";
    this.clock = options.clock ?? (() => new Date());
    ensureAiStudioExperimentsR29Schema(this.db);

    this.live = new LiveSessionController({
      db: this.db,
      memberConnector: this.memberConnector,
      executionMode: this.executionMode,
      hooks: options.liveHooks,
      clock: this.clock,
    });
    this.build = new BuildPrototypeController({
      db: this.db,
      clock: this.clock,
      onPublishAttemptBlocked: options.onBuildPublishBlocked,
    });
    this.agents = new AgentsTaskController({
      db: this.db,
      memberConnector: this.memberConnector,
      executionMode: this.executionMode,
      hubDb: options.hubDb ?? null,
      clock: this.clock,
    });
  }

  /**
   * 仅限隔离验证环境写入独立子项证据；生产环境下若 R04 门禁未放行则硬性拒绝伪造证据。
   */
  recordSubitemEvidence(
    projectId: string,
    input: RecordSubitemEvidenceInput,
  ): AiStudioSubitemEligibilityView {
    validateProjectId(projectId);
    const gate = this.memberConnector.evaluateProductionGate();
    if (this.executionMode === "production" && !gate.unlocked) {
      throw new HubError({
        code: HUB_ERROR_CODES.AUTO_RUN_UNAVAILABLE,
        message: "R04 生产门禁保持受阻：严禁在生产环境写入或伪造 Live / Build / Agents 解锁证据。",
        retryable: false,
        possibleCharge: false,
        nextAction: "须先解除 R04 阻塞并取得真实在线会员会话核验证据。",
      });
    }
    const nowIso = this.clock().toISOString();
    this.db
      .prepare(
        `INSERT INTO aistudio_r29_subitem_evidence (
          project_id, subitem_id, membership_verified, permission_verified,
          independent_usage_recorded, real_receipt_recorded,
          membership_evidence, permission_evidence, usage_evidence, receipt_ref, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(project_id, subitem_id) DO UPDATE SET
          membership_verified = excluded.membership_verified,
          permission_verified = excluded.permission_verified,
          independent_usage_recorded = excluded.independent_usage_recorded,
          real_receipt_recorded = excluded.real_receipt_recorded,
          membership_evidence = excluded.membership_evidence,
          permission_evidence = excluded.permission_evidence,
          usage_evidence = excluded.usage_evidence,
          receipt_ref = excluded.receipt_ref,
          updated_at = excluded.updated_at`,
      )
      .run(
        projectId,
        input.subitemId,
        input.membershipVerified ? 1 : 0,
        input.permissionVerified ? 1 : 0,
        input.independentUsageRecorded ? 1 : 0,
        input.realReceiptRecorded ? 1 : 0,
        input.membershipEvidence ? sanitizeDisplayText(input.membershipEvidence, 160) : null,
        input.permissionEvidence ? sanitizeDisplayText(input.permissionEvidence, 160) : null,
        input.usageEvidence ? sanitizeDisplayText(input.usageEvidence, 160) : null,
        input.receiptRef ? sanitizeDisplayText(input.receiptRef, 96) : null,
        nowIso,
      );
    const updated = this.evaluateEligibility(projectId).find(
      (s) => s.subitemId === input.subitemId,
    )!;
    return updated;
  }

  evaluateEligibility(
    projectId: string | null,
    chatReadinessHint?: ChatReadinessHint,
  ): AiStudioSubitemEligibilityView[] {
    return evaluateExperimentsSubitemsEligibility({
      projectId,
      db: this.db,
      memberConnector: this.memberConnector,
      chatReadinessHint,
      executionMode: this.executionMode,
    });
  }

  getOverview(
    projectId: string | null,
    chatReadinessHint?: ChatReadinessHint,
  ): AiStudioExperimentsMemberOverview {
    const gate = this.memberConnector.evaluateProductionGate();
    const readiness = this.memberConnector.assertReadyForToolExecution({
      projectId,
      toolId: "experiments",
    });
    const overview: AiStudioExperimentsMemberOverview = {
      ticketId: AI_STUDIO_R29_TICKET_ID,
      projectId,
      productionUnlocked: gate.unlocked,
      r04Verdict: gate.assessment.overallVerdict,
      r20State: readiness.state,
      inferredFromChatForbidden: true,
      autoPublishBlocked: true,
      autoDeployBlocked: true,
      extraServiceProvisioned: false,
      liveCaptureDefaultDenied: true,
      paidApiFallbackCount: 0,
      loopbackBridgeFallbackCount: 0,
      liveOnlineStatus: "NOT_RUN",
      subitems: this.evaluateEligibility(projectId, chatReadinessHint),
      recentLiveSessions: this.live.listSessions(projectId, 10),
      recentBuildBundles: this.build.listBundles(projectId, 10),
      recentAgentRuns: this.agents.listRuns(projectId, 10),
      evaluatedAt: this.clock().toISOString(),
    };
    assertNoSensitiveLeakage(overview);
    return overview;
  }

  getStore(): AiStudioStore {
    return this.store;
  }
}
