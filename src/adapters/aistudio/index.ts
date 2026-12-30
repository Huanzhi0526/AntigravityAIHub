import {
  AI_STUDIO_BILLING_LABELS,
  AI_STUDIO_PAGE_MODE_LABELS,
  AI_STUDIO_SURFACE_STATE_LABELS,
  CAPABILITY_LEVEL_LABELS,
  CONNECTION_STATUS_LABELS,
  HUB_ERROR_CODES,
  HubError,
  type AiStudioActionCounters,
  type AiStudioAttachmentManifestItem,
  type AiStudioAutomationCapabilitySummary,
  type AiStudioDraftDetail,
  type AiStudioDraftSummary,
  type AiStudioFeasibilityAssessment,
  type AiStudioMemberConnectionStatus,
  type AiStudioOverviewDetail,
  type AiStudioSurfaceVerificationState,
  type PlatformMetric,
  type PlatformStatusSummary,
} from "../../shared/index.js";
import type { AdapterReadOnlyContext, PlatformAdapter } from "../types.js";
import { inspectLocalAttachments } from "./attachments.js";
// R04 (#52): Authoritative AI Studio member web access feasibility & R20 production gate
import { evaluateAiStudioFeasibility } from "./feasibility.js";
// R20 (#68): Zero-server Native Messaging + per-user IPC member connector
import { AiStudioMemberConnector } from "./member-connector.js";
import {
  buildUnknownWebVisibleLimit,
  evaluateAiStudioObservation,
  type AiStudioObservationInput,
  type EvaluatedAiStudioObservation,
} from "./risk-evaluator.js";
import {
  PURE_PLAYGROUND_URL,
  assertNoSensitiveLeakage,
  assertPurePlaygroundUrl,
  deepSanitizeForOutput,
  getPurePlaygroundUrl,
  type PureUrlCheckResult,
} from "./sanitizer.js";
import { AiStudioStore, getLocalDateKey } from "./store.js";

export * from "./attachments.js";
export * from "./auto-playground-driver.js";
// R04 (#52): AI Studio member web access feasibility & R20 production gate
export * from "./feasibility.js";
// R20 (#68): Zero-server Native Messaging protocol, MV3 spec & member connector
export * from "./native-messaging-protocol.js";
export * from "./extension-manifest-spec.js";
export * from "./member-connector.js";
// V19 (#39): Multi-turn Gemini chat engine with authorized attachments
export * from "./gemini-chat.js";
// R21 (#69): Member-channel continuous Gemini chat with dual-stage gates, stop & reconcile
export * from "./chat-member-channel.js";
// V22 (#42): Audio transcription & timestamped summary engine
export * from "./audio-transcriber.js";
// R25 (#73): Member-channel audio transcription, upload disclosure, minutes, SRT/VTT & seek
export * from "./audio-member-channel.js";
// Issue #81 Stage 06: Unified dual-entry audio transcription service
export * from "./audio-service.js";
// V21 (#41): Single & multi-speaker AI Studio speech synthesis engine
export * from "./speech-studio.js";
// R24 (#72): R20-gated member-channel single narrator & multi-speaker speech synthesis
export * from "./speech-member-channel.js";
// R26 (#74): R20-gated member-channel original music (Lyria) generation & variations
export * from "./music-member-channel.js";
// V20 (#40): AI Studio Nano Banana image generation & iterative editing
export * from "./nano-banana-studio.js";
// R22 (#70): AI Studio Nano Banana member channel isolation, lineage & R06 reconcile
export * from "./image-member-channel.js";
// V23 (#43): Model-based reasoning, scoring & developer tools engine
export * from "./reasoning-tools.js";
// R23 (#71): Member-channel multi-option reasoning & dedicated decision engine
export * from "./reasoning-member-channel.js";
// R28 (#76): Search grounding, structured JSON, function calling & code execution guard channel
export * from "./tools-member-channel.js";
export * from "./handoff-step-driver.js";
export * from "./loopback-http-bridge.js";
// V24 (#44): Music (Lyria), Video, Live & Experiments availability matrix
export * from "./media-experiments.js";
// R27 (#75): AI Studio dual video understanding & creation member channel (strictly Flow-isolated)
export * from "./video-member-channel.js";
// R29 (#77): Live, Build & Agents independent subitem eligibility & safety gates
export * from "./experiments-member-channel.js";
export * from "./result-importer.js";
export * from "./risk-evaluator.js";
export * from "./sanitizer.js";
export * from "./step-permit.js";
export * from "./store.js";

const ZERO_COUNTERS: AiStudioActionCounters = {
  externalUploadCount: 0,
  webRunCount: 0,
  paidApiFallbackCount: 0,
};

export interface AiStudioDiagnosticsReport {
  platform: "aistudio";
  generatedAt: string;
  projectBound: boolean;
  projectId: string | null;
  hasObservation: boolean;
  accountAlias: string;
  expectedAccountAlias: string | null;
  selectedModel: string | null;
  billingState: AiStudioOverviewDetail["billingState"];
  billingStateLabel: string;
  pageMode: AiStudioOverviewDetail["pageMode"];
  pageModeLabel: string;
  // V18 (#38): 4-state surface verification & sanitized entry URL
  surfaceVerificationState: AiStudioSurfaceVerificationState;
  surfaceVerificationLabel: string;
  sanitizedEntryUrl: string;
  dataSourceLabel: string;
  sampledAt: string | null;
  webVisibleLimit: AiStudioOverviewDetail["webVisibleLimit"];
  localDailyCountForModel: AiStudioOverviewDetail["localDailyCountForModel"];
  localDailyCountsByModel: AiStudioOverviewDetail["localDailyCountsByModel"];
  riskBlocks: AiStudioOverviewDetail["riskBlocks"];
  canProceedToWebSubmit: boolean;
  purePlaygroundUrl: string;
  pureUrlVerified: boolean;
  draftCount: number;
  activeDraftId: string | null;
  automationCapability?: AiStudioAutomationCapabilitySummary;
  feasibility?: AiStudioFeasibilityAssessment;
  memberConnection?: AiStudioMemberConnectionStatus;
  counters: AiStudioActionCounters;
  sensitiveLeakCheckPassed: boolean;
}

export type AiStudioAutomationCapabilityProvider = (
  projectId: string | null,
) => AiStudioAutomationCapabilitySummary;

export class AiStudioAdapter implements PlatformAdapter {
  readonly id = "aistudio" as const;
  readonly displayName = "Google AI Studio";
  readonly officialUrl = PURE_PLAYGROUND_URL;
  readonly store: AiStudioStore;
  readonly memberConnector: AiStudioMemberConnector;
  private readonly ownsStore: boolean;
  private automationCapabilityProvider: AiStudioAutomationCapabilityProvider | null = null;

  constructor(store?: AiStudioStore, memberConnector?: AiStudioMemberConnector) {
    if (store) {
      this.store = store;
      this.ownsStore = false;
    } else {
      this.store = new AiStudioStore(":memory:");
      this.ownsStore = true;
    }
    this.memberConnector =
      memberConnector ??
      new AiStudioMemberConnector({
        store: this.store,
        executionMode: "production",
      });
  }

  setAutomationCapabilityProvider(provider: AiStudioAutomationCapabilityProvider | null): void {
    this.automationCapabilityProvider = provider;
  }

  getAutomationCapability(projectId: string | null): AiStudioAutomationCapabilitySummary {
    if (this.automationCapabilityProvider) {
      return this.automationCapabilityProvider(projectId);
    }
    const recentPermits = projectId ? this.store.listStepPermits(projectId, { limit: 10 }) : [];
    return {
      autoRunEnabled: false,
      bridgeConnected: false,
      bridgeKind: "none",
      permitBindingReliable: false,
      antiDuplicateGuardAvailable: false,
      liveOnlinePlaygroundVerified: false,
      capabilityStatusLabel: "需网页接手（自动运行默认安全关闭）",
      disabledReason:
        "默认安全关闭：未接入经核实的在线宿主浏览器自动化桥接（真实在线 aistudio.google.com 自动化需用户单独授权实测，未核实前始终保持关闭并回落人工交接）。",
      activePermitsCount: recentPermits.filter(
        (p) =>
          p.status === "issued" ||
          p.status === "pre_upload_verified" ||
          p.status === "pre_submit_verified" ||
          p.status === "submitting",
      ).length,
      reconcilingPermitsCount: recentPermits.filter((p) => p.status === "reconciling").length,
      fallbackToHandoffCount: recentPermits.filter((p) => p.status === "fallback_handoff").length,
      completedAutoCount: recentPermits.filter((p) => p.status === "completed_verified").length,
      recentPermits,
    };
  }

  close(): void {
    if (this.ownsStore) {
      this.store.close();
    }
  }

  async getStatus(context: AdapterReadOnlyContext): Promise<PlatformStatusSummary> {
    if (!context.projectId) {
      return this.buildUnconfiguredStatus(0);
    }

    const stored = this.store.getProjectState(context.projectId);
    const drafts = this.store.listDrafts(context.projectId);
    const obs = stored?.observation ?? null;

    if (!obs) {
      return this.buildUnconfiguredStatus(drafts.length);
    }

    return this.buildObservedStatus(context.projectId, obs, drafts.length);
  }

  private buildUnconfiguredStatus(draftCount: number): PlatformStatusSummary {
    const draftHint =
      draftCount > 0
        ? `（当前项目已保存 ${draftCount} 份本地草稿，零上传、零运行）`
        : "（已支持在当前项目内准备本地草稿与附件预检，零上传、零运行）";

    return {
      id: this.id,
      displayName: this.displayName,
      connectionStatus: "unconfigured",
      connectionStatusLabel: CONNECTION_STATUS_LABELS.unconfigured,
      capabilityLevel: "unconfigured",
      capabilityLevelLabel: CAPABILITY_LEVEL_LABELS.unconfigured,
      accountAlias: "未绑定",
      sampledAt: null,
      dataSourceLabel: "尚未同步普通 Playground 观测快照",
      metrics: [
        {
          key: "billing_status",
          label: "网页计费核验",
          value: null,
          displayValue: "未知",
          unit: "",
          source: "unknown",
          freshness: "unverified",
        },
        {
          key: "daily_limit",
          label: "网页可见限额",
          value: null,
          displayValue: "未知",
          unit: "次/日",
          source: "unknown",
          freshness: "unverified",
        },
        {
          key: "model_binding",
          label: "已确认模型",
          value: null,
          displayValue: "未知",
          unit: "",
          source: "unknown",
          freshness: "unverified",
        },
      ],
      missingPreconditions: [
        "尚未同步普通 Playground 页面可见信息，无法确认账号别名与非付费状态",
        "计费状态未知时禁止推进网页提交，且严禁回退开发者付费 API",
      ],
      nextStep: `请先同步普通 Playground 只读核验或通过纯净入口核对会话；同时可随时在本地创建草稿与预检附件${draftHint}。`,
      officialUrl: PURE_PLAYGROUND_URL,
    };
  }

  private buildObservedStatus(
    projectId: string,
    obs: EvaluatedAiStudioObservation,
    draftCount: number,
  ): PlatformStatusSummary {
    const modelForCounter = obs.selectedModel ?? "未选定模型";
    const localCounter = this.store.getLocalCounter(projectId, modelForCounter);

    const metrics: PlatformMetric[] = [
      {
        key: "billing_status",
        label: "网页计费核验",
        value: null,
        displayValue: obs.billingStateLabel,
        unit: "",
        source: obs.billingState === "billing_unknown" ? "unknown" : "platform_verified",
        freshness: obs.billingState === "billing_unknown" ? "unverified" : "verified",
      },
      {
        key: "model_binding",
        label: "当前所选模型",
        value: null,
        displayValue: obs.selectedModelDisplay,
        unit: "",
        source: obs.selectedModel ? "platform_verified" : "unknown",
        freshness: obs.selectedModel ? "verified" : "unverified",
      },
      {
        key: "web_visible_limit",
        label: "网页可见限额",
        value: obs.webVisibleLimit.remaining ?? obs.webVisibleLimit.dailyLimit,
        displayValue: obs.webVisibleLimit.displayText,
        unit: obs.webVisibleLimit.unit,
        source: obs.webVisibleLimit.source,
        freshness: obs.webVisibleLimit.available ? "verified" : "unverified",
      },
      {
        key: "local_daily_count",
        label: "本机今日计数",
        value: localCounter.count,
        displayValue: `${localCounter.count} 次（${localCounter.model}）`,
        unit: "次/日",
        source: "local_counter",
        freshness: "verified",
      },
    ];

    // V18 (#38): Verified non-paid specialized tool page routes cleanly to manual web handoff (0 auto-submit!)
    if (obs.surfaceVerificationState === "specialized_tool_verified") {
      return {
        id: this.id,
        displayName: this.displayName,
        connectionStatus: "connected",
        connectionStatusLabel: CONNECTION_STATUS_LABELS.connected,
        capabilityLevel: "handoff_required",
        capabilityLevelLabel: CAPABILITY_LEVEL_LABELS.handoff_required,
        accountAlias: obs.accountAlias,
        sampledAt: obs.sampledAt,
        dataSourceLabel: obs.dataSourceLabel,
        metrics,
        missingPreconditions: [
          "当前处于专用工具页（已核实非付费），仅支持人工网页接手（自动提交 0 次、付费 API 回退 0 次）",
        ],
        nextStep:
          draftCount > 0
            ? `已核实为非付费专用工具页。当前已保存 ${draftCount} 份本地草稿，可复制提示词并通过净化入口在网页完成后导入结果。`
            : "已核实为非付费专用工具页。可先准备本地草稿与附件预检清单，再通过净化入口手动完成并导入结果。",
        officialUrl: obs.sanitizedEntryUrl || PURE_PLAYGROUND_URL,
      };
    }

    if (obs.canProceedToWebSubmit) {
      const autoCap = this.getAutomationCapability(projectId);
      const isAutoVerified = autoCap.autoRunEnabled;
      return {
        id: this.id,
        displayName: this.displayName,
        connectionStatus: "connected",
        connectionStatusLabel: CONNECTION_STATUS_LABELS.connected,
        capabilityLevel: isAutoVerified ? "supervised_exec" : "handoff_required",
        capabilityLevelLabel: isAutoVerified
          ? "已核实普通会话可自动分析"
          : CAPABILITY_LEVEL_LABELS.handoff_required,
        accountAlias: obs.accountAlias,
        sampledAt: obs.sampledAt,
        dataSourceLabel: obs.dataSourceLabel,
        metrics,
        missingPreconditions: isAutoVerified
          ? [
              "受控桥接已就绪（上传前/提交前双阶段复查 + 一次性步骤许可），真实在线 aistudio.google.com 仍需用户单独授权实测",
            ]
          : [
              "未核实在线宿主浏览器自动化前保持「需网页接手」（自动运行默认安全关闭，遇风险或未核实能力自动无损回落人工交接）",
            ],
        nextStep: isAutoVerified
          ? "会话已核实为普通非付费 Playground 且受控自动桥接已就绪；将在上传前与提交前双阶段复查，异常自动降级转人工接手。"
          : draftCount > 0
            ? `会话已核实为普通非付费 Playground。当前项目已保存 ${draftCount} 份本地草稿，可随时找回核对附件或打开纯净普通 Playground。`
            : "会话已核实为普通非付费 Playground。可在当前项目新建本地分析草稿并预检附件清单，或打开纯净普通 Playground。",
        officialUrl: PURE_PLAYGROUND_URL,
      };
    }

    const primaryBlock = obs.riskBlocks[0]!;
    const hasLoginChallenge = obs.riskBlocks.some((b) => b.category === "login_challenge");
    const connectionStatus = hasLoginChallenge ? "disconnected" : "degraded";

    return {
      id: this.id,
      displayName: this.displayName,
      connectionStatus,
      connectionStatusLabel: CONNECTION_STATUS_LABELS[connectionStatus],
      capabilityLevel: "readonly",
      capabilityLevelLabel: CAPABILITY_LEVEL_LABELS.readonly,
      accountAlias: obs.accountAlias,
      sampledAt: obs.sampledAt,
      dataSourceLabel: obs.dataSourceLabel,
      metrics,
      missingPreconditions: obs.riskBlocks.map(
        (b) => `${b.title}：${b.reason}`,
      ),
      nextStep: primaryBlock.nextAction,
      officialUrl: PURE_PLAYGROUND_URL,
      error: {
        code: primaryBlock.code,
        message: primaryBlock.reason,
        retryable: primaryBlock.category !== "paid_key_detected",
        possibleCharge: primaryBlock.possibleCharge,
        nextAction: primaryBlock.nextAction,
      },
    };
  }

  getOverviewDetail(projectId: string | null): AiStudioOverviewDetail {
    const today = getLocalDateKey();
    if (!projectId) {
      return {
        projectBound: false,
        hasObservation: false,
        expectedAccountAlias: null,
        accountAlias: "未绑定",
        selectedModel: null,
        selectedModelDisplay: "未知",
        billingState: "billing_unknown",
        billingStateLabel: AI_STUDIO_BILLING_LABELS.billing_unknown,
        pageMode: "unknown",
        pageModeLabel: AI_STUDIO_PAGE_MODE_LABELS.unknown,
        surfaceVerificationState: "billing_or_identity_unknown",
        surfaceVerificationLabel: AI_STUDIO_SURFACE_STATE_LABELS.billing_or_identity_unknown,
        sanitizedEntryUrl: PURE_PLAYGROUND_URL,
        dataSourceLabel: "尚未确认当前项目",
        sampledAt: null,
        webVisibleLimit: buildUnknownWebVisibleLimit(),
        localDailyCountForModel: {
          dateKey: today,
          model: "未选定模型",
          count: 0,
          source: "local_counter",
          note: "尚未确认项目；不展示任何其他项目的本地计数或草稿。",
        },
        localDailyCountsByModel: [],
        riskBlocks: [],
        canProceedToWebSubmit: false,
        purePlaygroundUrl: PURE_PLAYGROUND_URL,
        draftCount: 0,
        activeDraftId: null,
        drafts: [],
        pendingHandoffs: [],
        completedHandoffCount: 0,
        automationCapability: this.getAutomationCapability(null),
        feasibility: evaluateAiStudioFeasibility({
          bridgeKind: this.getAutomationCapability(null).bridgeKind,
          liveOnlinePlaygroundVerified: false,
        }),
        memberConnection: this.memberConnector.getStatus(null),
        counters: { ...ZERO_COUNTERS },
      };
    }

    const stored = this.store.getProjectState(projectId);
    const drafts = this.store.listDrafts(projectId);
    const pendingHandoffs = this.store.listHandoffs(projectId, { status: "waiting_handoff" });
    const completedHandoffCount = this.store.listHandoffs(projectId, { status: "imported" }).length;
    const automationCapability = this.getAutomationCapability(projectId);
    const obs = stored?.observation ?? null;
    const localDailyCountsByModel = this.store.listLocalCountersForDate(projectId, today);
    const modelForCounter =
      obs?.selectedModel ??
      pendingHandoffs[0]?.targetModel ??
      automationCapability.recentPermits[0]?.targetModel ??
      localDailyCountsByModel[0]?.model ??
      "未选定模型";
    const localDailyCountForModel = this.store.getLocalCounter(projectId, modelForCounter, today);

    const activeDraftId =
      stored?.activeDraftId && drafts.some((d) => d.draftId === stored.activeDraftId)
        ? stored.activeDraftId
        : null;

    if (!obs) {
      return {
        projectBound: true,
        hasObservation: false,
        expectedAccountAlias: stored?.expectedAccountAlias ?? null,
        accountAlias: "未绑定",
        selectedModel: null,
        selectedModelDisplay: "未知",
        billingState: "billing_unknown",
        billingStateLabel: AI_STUDIO_BILLING_LABELS.billing_unknown,
        pageMode: "unknown",
        pageModeLabel: AI_STUDIO_PAGE_MODE_LABELS.unknown,
        surfaceVerificationState: "billing_or_identity_unknown",
        surfaceVerificationLabel: AI_STUDIO_SURFACE_STATE_LABELS.billing_or_identity_unknown,
        sanitizedEntryUrl: PURE_PLAYGROUND_URL,
        dataSourceLabel: "尚未同步普通 Playground 观测快照",
        sampledAt: null,
        webVisibleLimit: buildUnknownWebVisibleLimit(),
        localDailyCountForModel,
        localDailyCountsByModel,
        riskBlocks: [],
        canProceedToWebSubmit: false,
        purePlaygroundUrl: PURE_PLAYGROUND_URL,
        draftCount: drafts.length,
        activeDraftId,
        drafts,
        pendingHandoffs,
        completedHandoffCount,
        automationCapability,
        feasibility: evaluateAiStudioFeasibility({
          bridgeKind: automationCapability.bridgeKind,
          liveOnlinePlaygroundVerified: automationCapability.liveOnlinePlaygroundVerified,
        }),
        memberConnection: this.memberConnector.getStatus(projectId),
        counters: { ...ZERO_COUNTERS },
      };
    }

    return {
      projectBound: true,
      hasObservation: true,
      expectedAccountAlias: stored?.expectedAccountAlias ?? null,
      accountAlias: obs.accountAlias,
      selectedModel: obs.selectedModel,
      selectedModelDisplay: obs.selectedModelDisplay,
      billingState: obs.billingState,
      billingStateLabel: obs.billingStateLabel,
      pageMode: obs.pageMode,
      pageModeLabel: obs.pageModeLabel,
      surfaceVerificationState:
        obs.surfaceVerificationState ??
        (obs.billingState === "paid_key_detected" || obs.pageMode === "api_key_page"
          ? "paid_risk_blocked"
          : obs.billingState === "free_tier_verified" &&
              obs.pageMode === "playground_normal" &&
              obs.riskBlocks.length === 0
            ? "playground_free_verified"
            : obs.billingState === "free_tier_verified" &&
                obs.pageMode === "specialized_tool" &&
                obs.riskBlocks.length === 0
              ? "specialized_tool_verified"
              : "billing_or_identity_unknown"),
      surfaceVerificationLabel:
        obs.surfaceVerificationLabel ??
        AI_STUDIO_SURFACE_STATE_LABELS[
          obs.surfaceVerificationState ??
            (obs.billingState === "paid_key_detected" || obs.pageMode === "api_key_page"
              ? "paid_risk_blocked"
              : obs.billingState === "free_tier_verified" &&
                  obs.pageMode === "playground_normal" &&
                  obs.riskBlocks.length === 0
                ? "playground_free_verified"
                : obs.billingState === "free_tier_verified" &&
                    obs.pageMode === "specialized_tool" &&
                    obs.riskBlocks.length === 0
                  ? "specialized_tool_verified"
                  : "billing_or_identity_unknown")
        ],
      sanitizedEntryUrl: obs.sanitizedEntryUrl ?? PURE_PLAYGROUND_URL,
      dataSourceLabel: obs.dataSourceLabel,
      sampledAt: obs.sampledAt,
      webVisibleLimit: obs.webVisibleLimit,
      localDailyCountForModel,
      localDailyCountsByModel,
      riskBlocks: obs.riskBlocks,
      canProceedToWebSubmit: obs.canProceedToWebSubmit,
      purePlaygroundUrl: PURE_PLAYGROUND_URL,
      draftCount: drafts.length,
      activeDraftId,
      drafts,
      pendingHandoffs,
      completedHandoffCount,
      automationCapability,
      feasibility: evaluateAiStudioFeasibility({
        bridgeKind: automationCapability.bridgeKind,
        liveOnlinePlaygroundVerified: automationCapability.liveOnlinePlaygroundVerified,
      }),
      memberConnection: this.memberConnector.getStatus(projectId),
      counters: { ...ZERO_COUNTERS },
    };
  }

  syncObservation(
    projectId: string,
    input: AiStudioObservationInput,
  ): {
    observation: EvaluatedAiStudioObservation;
    overview: AiStudioOverviewDetail;
  } {
    const existing = this.store.getProjectState(projectId);
    const evaluated = evaluateAiStudioObservation(input, {
      storedExpectedAccountAlias: existing?.expectedAccountAlias ?? null,
      previousObservedAccountAlias: existing?.observation?.observedAccountAlias ?? null,
    });

    this.store.saveProjectObservation(
      projectId,
      evaluated.nextExpectedAccountAlias,
      evaluated,
    );

    const overview = this.getOverviewDetail(projectId);
    assertNoSensitiveLeakage(overview);
    return { observation: evaluated, overview };
  }

  saveDraft(
    projectId: string,
    input: {
      draftId?: string;
      /** V18 (#38): Optional purpose entry toolId binding. */
      toolId?: string | null;
      /** R01 (#49): Optional account alias for strict cross-account draft isolation. */
      accountAlias?: string;
      title: string;
      targetModel?: string;
      promptText: string;
      attachmentPaths?: readonly string[];
    },
  ): {
    draft: AiStudioDraftDetail;
    overview: AiStudioOverviewDetail;
  } {
    const existingState = this.store.getProjectState(projectId);
    const defaultModel = existingState?.observation?.selectedModel ?? "gemini-2.5-pro";
    let attachments: AiStudioAttachmentManifestItem[];
    if (input.attachmentPaths !== undefined) {
      attachments =
        input.attachmentPaths.length > 0
          ? inspectLocalAttachments(input.attachmentPaths)
          : [];
    } else if (input.draftId) {
      const existingDraft = this.store.getDraft(projectId, input.draftId, {
        reopenView: false,
        accountAlias: input.accountAlias,
      });
      attachments = existingDraft?.attachments ?? [];
    } else {
      attachments = [];
    }

    const draft = this.store.saveDraft(projectId, {
      draftId: input.draftId,
      toolId: input.toolId,
      accountAlias: input.accountAlias,
      title: input.title,
      targetModel: input.targetModel || defaultModel,
      promptText: input.promptText,
      attachments,
    });

    const overview = this.getOverviewDetail(projectId);
    assertNoSensitiveLeakage({ draft, overview });
    return { draft, overview };
  }

  listDrafts(projectId: string, options: { accountAlias?: string } = {}): AiStudioDraftSummary[] {
    const drafts = this.store.listDrafts(projectId, options);
    assertNoSensitiveLeakage(drafts);
    return drafts;
  }

  getDraft(
    projectId: string,
    draftId: string,
    options: { reopenView?: boolean; accountAlias?: string } = { reopenView: true },
  ): {
    draft: AiStudioDraftDetail;
    overview: AiStudioOverviewDetail;
  } {
    const draft = this.store.getDraft(projectId, draftId, options);
    if (!draft) {
      throw new HubError({
        code: HUB_ERROR_CODES.DRAFT_NOT_FOUND,
        message: "当前项目中未找到指定草稿（草稿严格按项目隔离，不会跨项目返回）。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请确认当前已选定正确项目，并从本项目草稿列表中选择 draftId。",
      });
    }
    const overview = this.getOverviewDetail(projectId);
    assertNoSensitiveLeakage({ draft, overview });
    return { draft, overview };
  }

  closeDraft(
    projectId: string,
    draftId?: string,
  ): {
    closedDraftId: string | null;
    overview: AiStudioOverviewDetail;
  } {
    const { closedDraftId } = this.store.closeDraftView(projectId, draftId);
    const overview = this.getOverviewDetail(projectId);
    return { closedDraftId, overview };
  }

  inspectAttachments(rawPaths: readonly string[]): AiStudioAttachmentManifestItem[] {
    const manifest = inspectLocalAttachments(rawPaths);
    assertNoSensitiveLeakage(manifest);
    return manifest;
  }

  getPlaygroundEntry(rawCandidate?: string): PureUrlCheckResult {
    const checked = getPurePlaygroundUrl(rawCandidate);
    assertPurePlaygroundUrl(checked.url);
    return checked;
  }

  exportDiagnostics(projectId: string | null): AiStudioDiagnosticsReport {
    const overview = this.getOverviewDetail(projectId);
    assertPurePlaygroundUrl(overview.purePlaygroundUrl);
    const report: AiStudioDiagnosticsReport = deepSanitizeForOutput({
      platform: "aistudio",
      generatedAt: new Date().toISOString(),
      projectBound: overview.projectBound,
      projectId,
      hasObservation: overview.hasObservation,
      accountAlias: overview.accountAlias,
      expectedAccountAlias: overview.expectedAccountAlias,
      selectedModel: overview.selectedModel,
      billingState: overview.billingState,
      billingStateLabel: overview.billingStateLabel,
      pageMode: overview.pageMode,
      pageModeLabel: overview.pageModeLabel,
      surfaceVerificationState:
        overview.surfaceVerificationState ?? "billing_or_identity_unknown",
      surfaceVerificationLabel:
        overview.surfaceVerificationLabel ??
        AI_STUDIO_SURFACE_STATE_LABELS.billing_or_identity_unknown,
      sanitizedEntryUrl: overview.sanitizedEntryUrl ?? overview.purePlaygroundUrl,
      dataSourceLabel: overview.dataSourceLabel,
      sampledAt: overview.sampledAt,
      webVisibleLimit: overview.webVisibleLimit,
      localDailyCountForModel: overview.localDailyCountForModel,
      localDailyCountsByModel: overview.localDailyCountsByModel,
      riskBlocks: overview.riskBlocks,
      canProceedToWebSubmit: overview.canProceedToWebSubmit,
      purePlaygroundUrl: overview.purePlaygroundUrl,
      pureUrlVerified: overview.purePlaygroundUrl === PURE_PLAYGROUND_URL,
      draftCount: overview.draftCount,
      activeDraftId: overview.activeDraftId,
      automationCapability: overview.automationCapability,
      feasibility: overview.feasibility,
      memberConnection: overview.memberConnection,
      counters: { ...ZERO_COUNTERS },
      sensitiveLeakCheckPassed: true,
    });
    assertNoSensitiveLeakage(report);
    return report;
  }
}

export function createAiStudioAdapter(store?: AiStudioStore): AiStudioAdapter {
  return new AiStudioAdapter(store);
}
