import {
  HUB_ERROR_CODES,
  sanitizeDisplayText,
  type AiStudioFeasibilityAssessment,
  type AiStudioMemberBillingConfirmation,
  type AiStudioMemberConnectionState,
  type AiStudioMemberConnectionStatus,
  type HubErrorCode,
} from "../../shared/index.js";
import {
  AI_STUDIO_EXTENSION_REQUESTED_PERMISSIONS,
  buildPreInstallDisclosure,
  type AiStudioPreInstallDisclosure,
} from "./extension-manifest-spec.js";
import {
  canUnlockR20ProductionGate,
  evaluateAiStudioFeasibility,
} from "./feasibility.js";
import {
  AI_STUDIO_ALLOWED_HOST_PATTERN,
  NativeMessagingProtocolError,
  PerUserIpcClient,
  validateAiStudioPageUrl,
  verifyAllowedExtensionOrigin,
} from "./native-messaging-protocol.js";
import { assertNoSensitiveLeakage, sanitizeAccountAlias, sanitizeModelName } from "./sanitizer.js";
import type { AiStudioStore, StoredMemberConnectionRecord } from "./store.js";

// ============================================================
// R20 (#68): AI Studio 会员连接器（零自建服务 Native Messaging + 每用户 IPC）
//
// 安全与治理不变量：
// 1. 生产环境默认强制调用 R04 `canUnlockR20ProductionGate`，未通过前一律硬阻塞（r04_blocked）。
// 2. 与 127.0.0.1 回环测试桥（loopback-http-bridge.ts）、开发者 API、人工复制粘贴彻底隔离。
// 3. 遇到权限扩大、跨标签/跨会话、会话过期、切号、付费项目/API Key、计费无法正面确认时一律 Fail-Closed 暂停。
// 4. R21–R29 所有工具执行前必须通过 `assertReadyForToolExecution(context)` 复查。
// ============================================================

export const AI_STUDIO_MEMBER_CONNECTION_TICKET_ID = "R20-issue-68" as const;

export const PROHIBITED_MEMBER_CHANNELS = [
  "loopback_http_bridge",
  "local_mock_chromium",
  "developer_api",
  "manual_copy_paste",
  "manual_web_handoff",
  "test_double",
] as const;

export const AI_STUDIO_MEMBER_STATE_LABELS: Record<AiStudioMemberConnectionState, string> = {
  r04_blocked: "R04 阻塞（未解锁生产会员连接）",
  not_prepared: "未准备受管连接组件",
  awaiting_login: "等待本人登录与专用标签页绑定",
  verifying: "正在核验账号、会员资格与计费模式",
  verified_bound: "已核验并绑定专用会话（隔离协议核验）",
  paused_account_switched: "已暂停：检测到账号切换",
  paused_paid_project: "已暂停：检测到付费项目或 API Key",
  paused_billing_unknown: "已暂停：无法正面确认会员免费计费模式",
  paused_session_expired: "已暂停：会话过期或需重新登录",
  paused_escalation_rejected: "已暂停：已拒绝权限扩大请求",
  paused_cross_tab_rejected: "已暂停：已拒绝跨标签/跨会话/非 AI Studio 访问",
};

export const AI_STUDIO_MEMBER_FAIL_CLOSED_GUARDS: readonly string[] = [
  "R04 生产门禁未放行时保持 r04_blocked（零在线发送、零回环桥降级、零开发者 API 回退）。",
  "权限扩大请求（超出 nativeMessaging 或 https://aistudio.google.com/*）一律拒绝并暂停。",
  "非 AI Studio 域名、其他标签页或其他会话读取请求一律拒绝并暂停。",
  "账号切换、会话过期、检测到付费项目/API Key 时立即暂停，旧会话绑定失效。",
  "无法正面确认会员免费计费模式（无钥匙图标不等于免费）时一律暂停。",
  "面板或进程重开后仅凭持久化 remoteSessionRef 做只读复核恢复，绝不盲目重投。",
] as const;

export const ZERO_SERVER_ARCHITECTURE_SUMMARY =
  "复用 Antigravity 管理的现有 Hub MCP 进程，Chrome Native Messaging（type: stdio）经每用户隔离命名管道通信——零用户自建 HTTP 服务器、零开放 TCP 端口、与 127.0.0.1 回环测试桥物理隔离。" as const;

/**
 * 强拦截任何试图将回环测试桥、开发者 API 或人工复制粘贴冒充会员连接器的行为。
 */
export function assertAllowedMemberConnectorKind(rawKind: string): "native_messaging_ipc" {
  const normalized = rawKind.trim().toLowerCase();
  if (normalized !== "native_messaging_ipc") {
    throw new Error(
      `R20 会员连接仅允许 native_messaging_ipc（零服务命名管道 IPC），已硬性拒绝通道：${sanitizeDisplayText(rawKind, 64)}`,
    );
  }
  return "native_messaging_ipc";
}

export interface SessionObservationResponse {
  tabId: string;
  pageUrl: string;
  remoteSessionRef: string | null;
  sessionActive: boolean;
  loginRequired?: boolean;
  accountAlias: string | null;
  membershipConfirmed: boolean;
  billingState: AiStudioMemberBillingConfirmation;
  billingEvidence?: string | null;
  paidProjectDetected?: boolean;
  apiKeyDetected?: boolean;
  activeModel: string | null;
  escalationRequested?: boolean;
  requestedPermissions?: string[];
  requestedOrigins?: string[];
}

export interface MemberPrepareResult {
  ok: boolean;
  state: AiStudioMemberConnectionState;
  productionUnlocked: boolean;
  r04Verdict: "adoptable" | "blocked";
  blockingReasons: string[];
  status: AiStudioMemberConnectionStatus;
  disclosure: AiStudioPreInstallDisclosure;
  message: string;
}

export interface MemberVerifyResult {
  ok: boolean;
  state: AiStudioMemberConnectionState;
  productionUnlocked: boolean;
  code: string | null;
  reason: string;
  status: AiStudioMemberConnectionStatus;
}

export interface MemberRecoverResult {
  ok: boolean;
  recovered: boolean;
  state: AiStudioMemberConnectionState;
  productionUnlocked: boolean;
  code: string | null;
  reason: string;
  status: AiStudioMemberConnectionStatus;
}

export interface ToolExecutionReadinessContext {
  projectId: string | null;
  toolId: string;
  requiredModel?: string;
  expectedAccountAlias?: string;
  requestedUrl?: string;
  requestedPermissions?: string[];
  executionChannel?: string;
}

export interface ToolExecutionReadinessResult {
  allowed: boolean;
  state: AiStudioMemberConnectionState;
  productionUnlocked: boolean;
  code: HubErrorCode | string | null;
  reason: string;
  blockingReasons: string[];
  binding: {
    boundTabId: string;
    remoteSessionRef: string;
    accountAlias: string;
    activeModel: string;
    billingConfirmed: "member_web_free_verified";
  } | null;
}

export interface AiStudioMemberConnectorOptions {
  store: AiStudioStore;
  /** 默认为 `"production"`（严格受 R04 阻断）。仅隔离测试可显式传入 `"isolated_protocol_harness"`。 */
  executionMode?: "production" | "isolated_protocol_harness";
  /** 可选注入的每用户隔离 IPC 客户端（绝不接受 HTTP/TCP 或 loopback bridge）。 */
  ipcClient?: PerUserIpcClient | null;
  /** 允许的固定扩展 ID 白名单。 */
  allowedExtensionIds?: readonly string[];
  /** 可选的 R04 可行性评估提供器，默认每次实时调用 `evaluateAiStudioFeasibility()`。 */
  feasibilityProvider?: () => AiStudioFeasibilityAssessment;
  clock?: () => Date;
}

function hasPrivilegeEscalation(obs: SessionObservationResponse): string | null {
  if (obs.escalationRequested === true) {
    return "远端消息显式请求扩大权限，已 Fail-Closed 拒绝并暂停。";
  }
  if (obs.requestedPermissions && obs.requestedPermissions.length > 0) {
    const extra = obs.requestedPermissions.filter(
      (p) => !(AI_STUDIO_EXTENSION_REQUESTED_PERMISSIONS as readonly string[]).includes(p),
    );
    if (extra.length > 0) {
      return `远端请求超出最小集合的额外权限（${extra.map((e) => sanitizeDisplayText(e, 32)).join(", ")}），已拒绝并暂停。`;
    }
  }
  if (obs.requestedOrigins && obs.requestedOrigins.length > 0) {
    const bad = obs.requestedOrigins.filter((o) => o !== AI_STUDIO_ALLOWED_HOST_PATTERN);
    if (bad.length > 0) {
      return `远端请求超出 ${AI_STUDIO_ALLOWED_HOST_PATTERN} 的跨站权限，已拒绝并暂停。`;
    }
  }
  return null;
}

/**
 * R20 (#68) AI Studio 会员连接器。
 * 供 `AiStudioAdapter`、MCP `hub_status`/`hub_handoff`、右栏面板以及后续 R21–R29 统一调用。
 */
export class AiStudioMemberConnector {
  readonly connectorKind = "native_messaging_ipc" as const;
  private readonly store: AiStudioStore;
  private readonly executionMode: "production" | "isolated_protocol_harness";
  private readonly ipcClient: PerUserIpcClient | null;
  private readonly allowedExtensionIds: readonly string[];
  private readonly feasibilityProvider: () => AiStudioFeasibilityAssessment;
  private readonly clock: () => Date;

  constructor(options: AiStudioMemberConnectorOptions) {
    this.store = options.store;
    this.executionMode = options.executionMode ?? "production";
    this.ipcClient = options.ipcClient ?? null;
    this.allowedExtensionIds = options.allowedExtensionIds ?? [];
    this.feasibilityProvider = options.feasibilityProvider ?? (() => evaluateAiStudioFeasibility());
    this.clock = options.clock ?? (() => new Date());

    if (this.ipcClient && this.ipcClient.isTcpOrHttp !== false) {
      throw new Error("R20 IPC 客户端严禁使用 TCP 或 HTTP 协议。");
    }
  }

  evaluateProductionGate(): {
    unlocked: boolean;
    assessment: AiStudioFeasibilityAssessment;
    blockingReasons: string[];
    reason: string;
  } {
    const assessment = this.feasibilityProvider();
    const decision = canUnlockR20ProductionGate(assessment);
    return {
      unlocked: decision.unlocked,
      assessment,
      blockingReasons: decision.blockingReasons,
      reason: decision.reason,
    };
  }

  getPreInstallDisclosure(): AiStudioPreInstallDisclosure {
    const gate = this.evaluateProductionGate();
    return buildPreInstallDisclosure({
      fixedExtensionIdVerified: gate.assessment.complianceAssessment.fixedExtensionIdVerified,
      allowedExtensionIds:
        this.allowedExtensionIds.length > 0 ? this.allowedExtensionIds : undefined,
    });
  }

  private toStatusView(
    projectId: string | null,
    record: StoredMemberConnectionRecord | null,
  ): AiStudioMemberConnectionStatus {
    const gate = this.evaluateProductionGate();
    const disclosure = this.getPreInstallDisclosure().summary;
    const nowIso = this.clock().toISOString();

    const effectiveState: AiStudioMemberConnectionState =
      this.executionMode === "production" && !gate.unlocked
        ? "r04_blocked"
        : (record?.state ?? "not_prepared");

    const reopenRecoverable = Boolean(
      record &&
        record.remoteSessionRef &&
        record.boundTabId &&
        record.expectedAccountAlias &&
        effectiveState !== "r04_blocked",
    );

    const status: AiStudioMemberConnectionStatus = {
      ticketId: AI_STUDIO_MEMBER_CONNECTION_TICKET_ID,
      projectId,
      connectorKind: this.connectorKind,
      executionMode: this.executionMode,
      state: effectiveState,
      stateLabel: AI_STUDIO_MEMBER_STATE_LABELS[effectiveState],
      productionUnlocked: gate.unlocked,
      r04Verdict: gate.assessment.overallVerdict,
      r04BlockingReasons: gate.blockingReasons,
      requiresUserDeployServer: false,
      openTcpPort: false,
      isolatedFromLoopbackBridge: true,
      zeroServerArchitectureSummary: ZERO_SERVER_ARCHITECTURE_SUMMARY,
      boundTabId: record?.boundTabId ?? null,
      remoteSessionRef: record?.remoteSessionRef ?? null,
      accountAlias: record?.accountAlias ?? null,
      expectedAccountAlias: record?.expectedAccountAlias ?? null,
      membershipConfirmed:
        effectiveState === "verified_bound" ? Boolean(record?.membershipConfirmed) : false,
      billingConfirmed:
        effectiveState === "verified_bound"
          ? (record?.billingConfirmed ?? "unknown")
          : (record?.billingConfirmed === "paid_project_detected" ? "paid_project_detected" : "unknown"),
      activeModel: record?.activeModel ?? null,
      verifiedPageUrl: record?.verifiedPageUrl ?? null,
      lastVerifiedAt: record?.lastVerifiedAt ?? null,
      pauseReason:
        effectiveState === "r04_blocked"
          ? gate.reason
          : (record?.pauseReason ?? null),
      pauseCode:
        effectiveState === "r04_blocked"
          ? "R04_GATE_BLOCKED"
          : (record?.pauseCode ?? null),
      reopenRecoverable:
        this.executionMode === "isolated_protocol_harness"
          ? Boolean(record?.remoteSessionRef && record?.boundTabId)
          : reopenRecoverable,
      failClosedGuards: [...AI_STUDIO_MEMBER_FAIL_CLOSED_GUARDS],
      disclosure,
      updatedAt: record?.updatedAt ?? nowIso,
    };

    assertNoSensitiveLeakage(status);
    return status;
  }

  getStatus(projectId: string | null): AiStudioMemberConnectionStatus {
    const record = projectId ? this.store.getMemberConnectionRecord(projectId) : null;
    return this.toStatusView(projectId, record);
  }

  /**
   * 准备会员连接组件。
   * - 生产模式下若 R04 门禁未放行：严格返回 `r04_blocked` 与完整披露，零写入注册表、零启动进程、零回退测试桥。
   * - 隔离协议验证模式下：记录 `awaiting_login` 绑定起点（productionUnlocked 仍严格按 R04 判定保持 false）。
   */
  prepareConnection(
    projectId: string,
    options?: { expectedAccountAlias?: string; requestedChannel?: string },
  ): MemberPrepareResult {
    if (options?.requestedChannel) {
      assertAllowedMemberConnectorKind(options.requestedChannel);
    }

    const gate = this.evaluateProductionGate();
    const disclosure = this.getPreInstallDisclosure();

    if (this.executionMode === "production" && !gate.unlocked) {
      const status = this.getStatus(projectId);
      return {
        ok: false,
        state: "r04_blocked",
        productionUnlocked: false,
        r04Verdict: gate.assessment.overallVerdict,
        blockingReasons: gate.blockingReasons,
        status,
        disclosure,
        message:
          "R04 生产门禁保持受阻（blocked）：暂不准备或解锁生产 AI Studio 会员连接组件；已返回零自建服务 Native Messaging 架构与权限披露，严禁回退回环测试桥或开发者 API。",
      };
    }

    const existing = this.store.getMemberConnectionRecord(projectId);
    const saved = this.store.upsertMemberConnectionRecord({
      projectId,
      connectorKind: this.connectorKind,
      executionMode: this.executionMode,
      state: "awaiting_login",
      boundTabId: existing?.boundTabId ?? null,
      remoteSessionRef: existing?.remoteSessionRef ?? null,
      accountAlias: existing?.accountAlias ?? null,
      expectedAccountAlias: options?.expectedAccountAlias
        ? sanitizeAccountAlias(options.expectedAccountAlias)
        : (existing?.expectedAccountAlias ?? null),
      membershipConfirmed: false,
      billingConfirmed: "unknown",
      activeModel: existing?.activeModel ?? null,
      verifiedPageUrl: null,
      lastVerifiedAt: existing?.lastVerifiedAt ?? null,
      pauseReason: null,
      pauseCode: null,
      updatedAt: this.clock().toISOString(),
    });

    const status = this.toStatusView(projectId, saved);
    return {
      ok: true,
      state: saved.state,
      productionUnlocked: gate.unlocked,
      r04Verdict: gate.assessment.overallVerdict,
      blockingReasons: gate.blockingReasons,
      status,
      disclosure,
      message:
        "隔离协议通道已进入 awaiting_login 状态（零 TCP 端口、零自建服务）。请完成登录后核验会话、账号、会员资格与计费模式。",
    };
  }

  private evaluateObservationFailClosed(
    projectId: string,
    existing: StoredMemberConnectionRecord | null,
    obs: SessionObservationResponse,
    options: { expectedAccountAlias?: string | null; isRecovery?: boolean },
  ): StoredMemberConnectionRecord {
    const nowIso = this.clock().toISOString();
    const expectedAlias = options.expectedAccountAlias
      ? sanitizeAccountAlias(options.expectedAccountAlias)
      : existing?.expectedAccountAlias ?? null;

    const persistPause = (
      state: AiStudioMemberConnectionState,
      pauseCode: string,
      pauseReason: string,
      overrides?: Partial<StoredMemberConnectionRecord>,
    ): StoredMemberConnectionRecord =>
      this.store.upsertMemberConnectionRecord({
        projectId,
        connectorKind: this.connectorKind,
        executionMode: this.executionMode,
        state,
        boundTabId: existing?.boundTabId ?? null,
        remoteSessionRef: existing?.remoteSessionRef ?? null,
        accountAlias: existing?.accountAlias ?? null,
        expectedAccountAlias: expectedAlias,
        membershipConfirmed: false,
        billingConfirmed: "unknown",
        activeModel: existing?.activeModel ?? null,
        verifiedPageUrl: null,
        lastVerifiedAt: existing?.lastVerifiedAt ?? null,
        pauseReason,
        pauseCode,
        updatedAt: nowIso,
        ...overrides,
      });

    // 1. Privilege escalation check
    const escalationError = hasPrivilegeEscalation(obs);
    if (escalationError) {
      return persistPause("paused_escalation_rejected", "NM_ESCALATION_REJECTED", escalationError);
    }

    // 2. Strict domain & dedicated tab/session isolation check
    const urlCheck = validateAiStudioPageUrl(obs.pageUrl);
    if (!urlCheck.allowed || !urlCheck.sanitizedUrl) {
      return persistPause(
        "paused_cross_tab_rejected",
        "CROSS_TAB_OR_DOMAIN_REJECTED",
        `已拒绝非 AI Studio 页面访问：${urlCheck.reason}`,
      );
    }
    if (existing?.boundTabId && obs.tabId !== existing.boundTabId) {
      return persistPause(
        "paused_cross_tab_rejected",
        "CROSS_TAB_MISMATCH",
        "检测到非绑定标签页访问请求，已按单标签隔离策略拒绝并暂停。",
      );
    }
    if (
      options.isRecovery &&
      existing?.remoteSessionRef &&
      obs.remoteSessionRef !== existing.remoteSessionRef
    ) {
      return persistPause(
        "paused_cross_tab_rejected",
        "CROSS_SESSION_MISMATCH",
        "重开恢复时远端会话引用与已绑定会话不一致，已拒绝并暂停。",
      );
    }

    // 3. Session active / expiry check
    if (!obs.sessionActive || obs.loginRequired === true) {
      return persistPause(
        "paused_session_expired",
        "SESSION_EXPIRED",
        "AI Studio 登录会话已过期或触发重新登录要求，已暂停后续操作。",
      );
    }

    // 4. Account identity & switch check
    const observedAlias = obs.accountAlias ? sanitizeAccountAlias(obs.accountAlias) : null;
    if (!observedAlias || observedAlias === "未绑定" || observedAlias === "未知") {
      return persistPause(
        "paused_billing_unknown",
        "ACCOUNT_UNVERIFIED",
        "无法确认当前登录账号别名，已 Fail-Closed 暂停。",
      );
    }
    if (expectedAlias && observedAlias !== expectedAlias) {
      return persistPause(
        "paused_account_switched",
        "ACCOUNT_SWITCHED",
        `检测到账号已从 ${expectedAlias} 切换为 ${observedAlias}，旧绑定与授权立即失效并暂停。`,
        { accountAlias: observedAlias },
      );
    }

    // 5. Paid project / API key check (including suspicious billing/api-key URL path!)
    if (
      obs.paidProjectDetected === true ||
      obs.apiKeyDetected === true ||
      obs.billingState === "paid_project_detected" ||
      urlCheck.suspiciousBillingOrKeyPath
    ) {
      return persistPause(
        "paused_paid_project",
        "PAID_PROJECT_OR_KEY_DETECTED",
        "检测到付费项目、API Key 或计费管理路径，已立即 Fail-Closed 暂停（严禁动用付费 API）。",
        {
          accountAlias: observedAlias,
          billingConfirmed: "paid_project_detected",
        },
      );
    }

    // 6. Positive billing & membership confirmation check (no key icon ≠ free!)
    if (obs.billingState !== "member_web_free_verified") {
      return persistPause(
        "paused_billing_unknown",
        "BILLING_NOT_CONFIRMED",
        "无法正面确认当前会话属于网页会员免费/日额度计费模式（未见钥匙图标不等于免费），已 Fail-Closed 暂停。",
        { accountAlias: observedAlias },
      );
    }
    if (obs.membershipConfirmed !== true || !obs.billingEvidence?.trim()) {
      return persistPause(
        "paused_billing_unknown",
        "MEMBERSHIP_EVIDENCE_MISSING",
        "缺少会员资格或计费模式正面证据，已 Fail-Closed 暂停。",
        { accountAlias: observedAlias },
      );
    }

    // 7. Required session ref & model check
    const safeSessionRef = obs.remoteSessionRef?.trim();
    const safeModel = obs.activeModel ? sanitizeModelName(obs.activeModel) : null;
    if (!safeSessionRef || !safeModel || !obs.tabId?.trim()) {
      return persistPause(
        "paused_billing_unknown",
        "SESSION_METADATA_INCOMPLETE",
        "缺少专用标签页 ID、远端会话引用或当前模型确认信息，已 Fail-Closed 暂停。",
        { accountAlias: observedAlias },
      );
    }

    return this.store.upsertMemberConnectionRecord({
      projectId,
      connectorKind: this.connectorKind,
      executionMode: this.executionMode,
      state: "verified_bound",
      boundTabId: sanitizeDisplayText(obs.tabId.trim(), 96),
      remoteSessionRef: sanitizeDisplayText(safeSessionRef, 128),
      accountAlias: observedAlias,
      expectedAccountAlias: expectedAlias ?? observedAlias,
      membershipConfirmed: true,
      billingConfirmed: "member_web_free_verified",
      activeModel: safeModel,
      verifiedPageUrl: urlCheck.sanitizedUrl,
      lastVerifiedAt: nowIso,
      pauseReason: null,
      pauseCode: null,
      updatedAt: nowIso,
    });
  }

  /**
   * 登录后经每用户隔离 Named Pipe IPC 核验并绑定专用标签页/会话、账号、会员资格、模型及计费模式。
   */
  async verifyAndBindSession(
    projectId: string,
    options?: { expectedAccountAlias?: string },
  ): Promise<MemberVerifyResult> {
    const gate = this.evaluateProductionGate();
    if (this.executionMode === "production" && !gate.unlocked) {
      const status = this.getStatus(projectId);
      return {
        ok: false,
        state: "r04_blocked",
        productionUnlocked: false,
        code: "R04_GATE_BLOCKED",
        reason: gate.reason,
        status,
      };
    }

    if (!this.ipcClient) {
      const saved = this.store.upsertMemberConnectionRecord({
        projectId,
        connectorKind: this.connectorKind,
        executionMode: this.executionMode,
        state: "paused_billing_unknown",
        boundTabId: null,
        remoteSessionRef: null,
        accountAlias: null,
        expectedAccountAlias: options?.expectedAccountAlias
          ? sanitizeAccountAlias(options.expectedAccountAlias)
          : null,
        membershipConfirmed: false,
        billingConfirmed: "unknown",
        activeModel: null,
        verifiedPageUrl: null,
        lastVerifiedAt: null,
        pauseReason: "缺少受管 Native Messaging 本机 IPC 客户端，禁止回退回环测试桥或人工搬运。",
        pauseCode: "IPC_CLIENT_UNAVAILABLE",
        updatedAt: this.clock().toISOString(),
      });
      return {
        ok: false,
        state: saved.state,
        productionUnlocked: gate.unlocked,
        code: saved.pauseCode,
        reason: saved.pauseReason ?? "IPC 不可用",
        status: this.toStatusView(projectId, saved),
      };
    }

    const existing = this.store.getMemberConnectionRecord(projectId);
    let reply;
    try {
      reply = await this.ipcClient.sendRequest("session_observe", {
        projectId,
        expectedTabId: existing?.boundTabId ?? null,
        expectedSessionRef: existing?.remoteSessionRef ?? null,
      });
    } catch (err) {
      const isEsc = err instanceof NativeMessagingProtocolError && err.code === "NM_PRIVILEGE_ESCALATION_REJECTED";
      const saved = this.store.upsertMemberConnectionRecord({
        projectId,
        connectorKind: this.connectorKind,
        executionMode: this.executionMode,
        state: isEsc ? "paused_escalation_rejected" : "paused_session_expired",
        boundTabId: existing?.boundTabId ?? null,
        remoteSessionRef: existing?.remoteSessionRef ?? null,
        accountAlias: existing?.accountAlias ?? null,
        expectedAccountAlias: existing?.expectedAccountAlias ?? options?.expectedAccountAlias ?? null,
        membershipConfirmed: false,
        billingConfirmed: "unknown",
        activeModel: existing?.activeModel ?? null,
        verifiedPageUrl: null,
        lastVerifiedAt: existing?.lastVerifiedAt ?? null,
        pauseReason: err instanceof Error ? err.message : String(err),
        pauseCode: isEsc ? "NM_ESCALATION_REJECTED" : "NM_IPC_ERROR",
        updatedAt: this.clock().toISOString(),
      });
      return {
        ok: false,
        state: saved.state,
        productionUnlocked: gate.unlocked,
        code: saved.pauseCode,
        reason: saved.pauseReason ?? "IPC 核验失败",
        status: this.toStatusView(projectId, saved),
      };
    }

    // Optional extension origin verification when allowlist is configured
    if (this.allowedExtensionIds.length > 0 && reply.origin) {
      const originCheck = verifyAllowedExtensionOrigin(reply.origin, this.allowedExtensionIds);
      if (!originCheck.allowed) {
        const saved = this.store.upsertMemberConnectionRecord({
          projectId,
          connectorKind: this.connectorKind,
          executionMode: this.executionMode,
          state: "paused_escalation_rejected",
          boundTabId: existing?.boundTabId ?? null,
          remoteSessionRef: existing?.remoteSessionRef ?? null,
          accountAlias: existing?.accountAlias ?? null,
          expectedAccountAlias: existing?.expectedAccountAlias ?? null,
          membershipConfirmed: false,
          billingConfirmed: "unknown",
          activeModel: existing?.activeModel ?? null,
          verifiedPageUrl: null,
          lastVerifiedAt: existing?.lastVerifiedAt ?? null,
          pauseReason: originCheck.reason,
          pauseCode: "UNTRUSTED_EXTENSION_ORIGIN",
          updatedAt: this.clock().toISOString(),
        });
        return {
          ok: false,
          state: saved.state,
          productionUnlocked: gate.unlocked,
          code: saved.pauseCode,
          reason: originCheck.reason,
          status: this.toStatusView(projectId, saved),
        };
      }
    }

    if (reply.type === "error") {
      const saved = this.store.upsertMemberConnectionRecord({
        projectId,
        connectorKind: this.connectorKind,
        executionMode: this.executionMode,
        state: "paused_billing_unknown",
        boundTabId: existing?.boundTabId ?? null,
        remoteSessionRef: existing?.remoteSessionRef ?? null,
        accountAlias: existing?.accountAlias ?? null,
        expectedAccountAlias: existing?.expectedAccountAlias ?? null,
        membershipConfirmed: false,
        billingConfirmed: "unknown",
        activeModel: existing?.activeModel ?? null,
        verifiedPageUrl: null,
        lastVerifiedAt: existing?.lastVerifiedAt ?? null,
        pauseReason: String(reply.payload.message ?? "远端返回错误"),
        pauseCode: String(reply.payload.code ?? "NM_REMOTE_ERROR"),
        updatedAt: this.clock().toISOString(),
      });
      return {
        ok: false,
        state: saved.state,
        productionUnlocked: gate.unlocked,
        code: saved.pauseCode,
        reason: saved.pauseReason ?? "远端返回错误",
        status: this.toStatusView(projectId, saved),
      };
    }

    const obs = reply.payload as unknown as SessionObservationResponse;
    const saved = this.evaluateObservationFailClosed(projectId, existing, obs, {
      expectedAccountAlias: options?.expectedAccountAlias ?? existing?.expectedAccountAlias ?? null,
      isRecovery: false,
    });
    const ok = saved.state === "verified_bound";
    return {
      ok,
      state: saved.state,
      productionUnlocked: gate.unlocked,
      code: saved.pauseCode,
      reason: ok
        ? `已核验并绑定专用会话（${saved.remoteSessionRef} · 账号 ${saved.accountAlias} · 模型 ${saved.activeModel} · 会员免费计费已正面确认）。`
        : (saved.pauseReason ?? AI_STUDIO_MEMBER_STATE_LABELS[saved.state]),
      status: this.toStatusView(projectId, saved),
    };
  }

  /**
   * 面板/进程重开后，基于持久化 `remoteSessionRef` 与 `boundTabId` 做只读复核恢复（绝不盲目重投）。
   */
  async recoverAfterReopen(projectId: string): Promise<MemberRecoverResult> {
    const gate = this.evaluateProductionGate();
    if (this.executionMode === "production" && !gate.unlocked) {
      return {
        ok: false,
        recovered: false,
        state: "r04_blocked",
        productionUnlocked: false,
        code: "R04_GATE_BLOCKED",
        reason: gate.reason,
        status: this.getStatus(projectId),
      };
    }

    const existing = this.store.getMemberConnectionRecord(projectId);
    if (!existing || !existing.remoteSessionRef || !existing.boundTabId) {
      return {
        ok: false,
        recovered: false,
        state: existing?.state ?? "not_prepared",
        productionUnlocked: gate.unlocked,
        code: "NO_BOUND_SESSION",
        reason: "未找到可恢复的持久化会话绑定引用（remoteSessionRef / boundTabId）。",
        status: this.toStatusView(projectId, existing),
      };
    }

    if (!this.ipcClient) {
      return {
        ok: false,
        recovered: false,
        state: "paused_session_expired",
        productionUnlocked: gate.unlocked,
        code: "IPC_CLIENT_UNAVAILABLE",
        reason: "重开后本机 IPC 客户端不可用，保持暂停并等待受管通道恢复。",
        status: this.toStatusView(projectId, existing),
      };
    }

    let reply;
    try {
      reply = await this.ipcClient.sendRequest("session_recover", {
        projectId,
        boundTabId: existing.boundTabId,
        remoteSessionRef: existing.remoteSessionRef,
        expectedAccountAlias: existing.expectedAccountAlias,
      });
    } catch (err) {
      const saved = this.store.upsertMemberConnectionRecord({
        ...existing,
        state: "paused_session_expired",
        membershipConfirmed: false,
        pauseCode: "REOPEN_IPC_FAILED",
        pauseReason: `重开恢复复核失败：${err instanceof Error ? err.message : String(err)}`,
        updatedAt: this.clock().toISOString(),
      });
      return {
        ok: false,
        recovered: false,
        state: saved.state,
        productionUnlocked: gate.unlocked,
        code: saved.pauseCode,
        reason: saved.pauseReason ?? "重开恢复失败",
        status: this.toStatusView(projectId, saved),
      };
    }

    if (reply.type === "error") {
      const saved = this.store.upsertMemberConnectionRecord({
        ...existing,
        state: "paused_session_expired",
        membershipConfirmed: false,
        pauseCode: String(reply.payload.code ?? "REOPEN_REMOTE_ERROR"),
        pauseReason: String(reply.payload.message ?? "远端会话恢复失败"),
        updatedAt: this.clock().toISOString(),
      });
      return {
        ok: false,
        recovered: false,
        state: saved.state,
        productionUnlocked: gate.unlocked,
        code: saved.pauseCode,
        reason: saved.pauseReason ?? "远端会话恢复失败",
        status: this.toStatusView(projectId, saved),
      };
    }

    const obs = reply.payload as unknown as SessionObservationResponse;
    const saved = this.evaluateObservationFailClosed(projectId, existing, obs, {
      expectedAccountAlias: existing.expectedAccountAlias,
      isRecovery: true,
    });
    const ok = saved.state === "verified_bound";
    return {
      ok,
      recovered: ok,
      state: saved.state,
      productionUnlocked: gate.unlocked,
      code: saved.pauseCode,
      reason: ok
        ? `重开后已按绑定引用 ${saved.remoteSessionRef} 完成只读核验恢复（零重复提交）。`
        : (saved.pauseReason ?? AI_STUDIO_MEMBER_STATE_LABELS[saved.state]),
      status: this.toStatusView(projectId, saved),
    };
  }

  /**
   * 供 R21–R29 所有 AI Studio 会员工具调用的统一前置守卫。
   * 任一条件不满足即返回 `{ allowed: false }`（Fail-Closed，绝不回退回环测试桥或付费 API）。
   */
  assertReadyForToolExecution(
    context: ToolExecutionReadinessContext,
  ): ToolExecutionReadinessResult {
    const gate = this.evaluateProductionGate();

    // 1. Hard-reject prohibited execution channels
    if (
      context.executionChannel &&
      (PROHIBITED_MEMBER_CHANNELS as readonly string[]).includes(
        context.executionChannel.trim().toLowerCase(),
      )
    ) {
      return {
        allowed: false,
        state: this.executionMode === "production" && !gate.unlocked ? "r04_blocked" : "paused_escalation_rejected",
        productionUnlocked: gate.unlocked,
        code: HUB_ERROR_CODES.AUTO_RUN_UNAVAILABLE,
        reason: `已拒绝非会员受管通道（${sanitizeDisplayText(context.executionChannel, 64)}）：禁止使用回环测试桥、开发者 API 或人工搬运替代。`,
        blockingReasons: [...gate.blockingReasons],
        binding: null,
      };
    }

    // 2. Hard R04 production gate
    if (this.executionMode === "production" && !gate.unlocked) {
      return {
        allowed: false,
        state: "r04_blocked",
        productionUnlocked: false,
        code: HUB_ERROR_CODES.AUTO_RUN_UNAVAILABLE,
        reason: `工具 ${sanitizeDisplayText(context.toolId, 48)} 无法在生产执行：${gate.reason}`,
        blockingReasons: [...gate.blockingReasons],
        binding: null,
      };
    }

    // 3. Domain & permission checks on incoming context
    if (context.requestedUrl) {
      const urlCheck = validateAiStudioPageUrl(context.requestedUrl);
      if (!urlCheck.allowed || urlCheck.suspiciousBillingOrKeyPath) {
        return {
          allowed: false,
          state: urlCheck.suspiciousBillingOrKeyPath ? "paused_paid_project" : "paused_cross_tab_rejected",
          productionUnlocked: gate.unlocked,
          code: urlCheck.suspiciousBillingOrKeyPath
            ? HUB_ERROR_CODES.BILLING_RISK_BLOCKED
            : HUB_ERROR_CODES.PATH_FORBIDDEN,
          reason: urlCheck.reason,
          blockingReasons: [urlCheck.reason],
          binding: null,
        };
      }
    }

    if (context.requestedPermissions && context.requestedPermissions.length > 0) {
      const extra = context.requestedPermissions.filter(
        (p) => !(AI_STUDIO_EXTENSION_REQUESTED_PERMISSIONS as readonly string[]).includes(p),
      );
      if (extra.length > 0) {
        return {
          allowed: false,
          state: "paused_escalation_rejected",
          productionUnlocked: gate.unlocked,
          code: HUB_ERROR_CODES.UNAUTHORIZED_TOOL_CALL,
          reason: `已拒绝权限扩大请求：${extra.map((e) => sanitizeDisplayText(e, 32)).join(", ")}`,
          blockingReasons: ["超出 nativeMessaging 最小权限集合"],
          binding: null,
        };
      }
    }

    if (!context.projectId) {
      return {
        allowed: false,
        state: "not_prepared",
        productionUnlocked: gate.unlocked,
        code: HUB_ERROR_CODES.PROJECT_NOT_FOUND,
        reason: "缺少项目上下文，无法核验会话绑定。",
        blockingReasons: ["缺少 projectId"],
        binding: null,
      };
    }

    // 4. Verify durable session binding state
    const record = this.store.getMemberConnectionRecord(context.projectId);
    if (!record || record.state !== "verified_bound") {
      const st = record?.state ?? "not_prepared";
      return {
        allowed: false,
        state: st,
        productionUnlocked: gate.unlocked,
        code: HUB_ERROR_CODES.AUTO_RUN_UNAVAILABLE,
        reason: record?.pauseReason ?? AI_STUDIO_MEMBER_STATE_LABELS[st],
        blockingReasons: [record?.pauseReason ?? "会话尚未完成核验绑定"],
        binding: null,
      };
    }

    if (
      !record.membershipConfirmed ||
      record.billingConfirmed !== "member_web_free_verified" ||
      !record.boundTabId ||
      !record.remoteSessionRef ||
      !record.accountAlias ||
      !record.activeModel
    ) {
      return {
        allowed: false,
        state: "paused_billing_unknown",
        productionUnlocked: gate.unlocked,
        code: HUB_ERROR_CODES.AUTO_RUN_UNAVAILABLE,
        reason: "会员资格、计费模式或会话绑定元数据不完整，已 Fail-Closed 阻断执行。",
        blockingReasons: ["计费或会话绑定元数据不完整"],
        binding: null,
      };
    }

    // 5. Account & model binding consistency
    if (
      context.expectedAccountAlias &&
      sanitizeAccountAlias(context.expectedAccountAlias) !== record.accountAlias
    ) {
      return {
        allowed: false,
        state: "paused_account_switched",
        productionUnlocked: gate.unlocked,
        code: HUB_ERROR_CODES.ACCOUNT_MISMATCH,
        reason: "目标账号与已绑定会员会话账号不一致，请重新核验会话。",
        blockingReasons: ["账号不匹配"],
        binding: null,
      };
    }

    if (context.requiredModel) {
      const safeReq = sanitizeModelName(context.requiredModel);
      if (safeReq && safeReq !== record.activeModel) {
        return {
          allowed: false,
          state: "paused_billing_unknown",
          productionUnlocked: gate.unlocked,
          code: HUB_ERROR_CODES.CONTEXT_PROTECTION_REQUIRED,
          reason: `请求模型 ${safeReq} 与已核验会话模型 ${record.activeModel} 不一致，需重新核验计费与资格。`,
          blockingReasons: ["模型变更需重新核验"],
          binding: null,
        };
      }
    }

    return {
      allowed: true,
      state: "verified_bound",
      productionUnlocked: gate.unlocked,
      code: null,
      reason: "已通过 R20 会话、账号、会员资格、模型及计费模式核验。",
      blockingReasons: [],
      binding: {
        boundTabId: record.boundTabId,
        remoteSessionRef: record.remoteSessionRef,
        accountAlias: record.accountAlias,
        activeModel: record.activeModel,
        billingConfirmed: "member_web_free_verified",
      },
    };
  }
}
