import path from "node:path";
import {
  AdapterRegistry,
  AiStudioAdapter,
  AiStudioStore,
  createColabAdapter,
  createFlowAdapter,
  assertNoSensitiveLeakage,
  type AiStudioDiagnosticsReport,
  type AiStudioObservationInput,
  type PureUrlCheckResult,
} from "../adapters/index.js";
import { DefaultReadOnlyPolicyProvider, type PolicyProvider } from "../policy/index.js";
import {
  HUB_ERROR_CODES,
  HubError,
  isHubError,
  sanitizeDisplayText,
  type ActiveProjectSummary,
  type AiStudioActionCounters,
  type AiStudioAttachmentManifestItem,
  type AiStudioDraftDetail,
  type AiStudioDraftSummary,
  type AiStudioOverviewDetail,
  type HostDiagnostics,
  type HubErrorPayload,
  type HubSnapshot,
  type HubTabId,
} from "../shared/index.js";
import { HubDatabase } from "../storage/index.js";
import { DefaultReadOnlyWorkerProvider, type WorkerStatusProvider } from "../worker/index.js";

export const HUB_VERSION = "0.1.0";
export const PANEL_RESOURCE_URI = "ui://ai-hub/panel.html";
export const ANTIGRAVITY_UI_EXTENSION_ID = "com.google.antigravity/ui";
export const DEFAULT_SESSION_ID = "session_primary";

export interface OpenOrStatusInput {
  projectId?: string;
  projectAlias?: string;
  workspacePath?: string;
  sessionId?: string;
  tab?: HubTabId;
  refresh?: boolean;
  sinceVersion?: number;
}

export interface SelectProjectInput {
  projectId?: string;
  workspacePath?: string;
  projectAlias?: string;
  sessionId?: string;
  clearSelection?: boolean;
}

export interface PollInput {
  sinceVersion?: number;
  sessionId?: string;
  refresh?: boolean;
}

export interface PollResult {
  changed: boolean;
  stateVersion: number;
  snapshot?: HubSnapshot;
}

export type AiStudioHandoffAction =
  | "sync_observation"
  | "save_draft"
  | "list_drafts"
  | "get_draft"
  | "close_draft"
  | "get_playground_entry"
  | "inspect_attachments"
  | "export_diagnostics";

export interface AiStudioHandoffInput {
  platform?: "aistudio";
  action: AiStudioHandoffAction;
  projectId?: string;
  projectAlias?: string;
  workspacePath?: string;
  sessionId?: string;
  // Observation sync fields
  expectedAccountAlias?: string;
  accountAlias?: string;
  accountChanged?: boolean;
  selectedModel?: string | null;
  pageMode?: AiStudioObservationInput["pageMode"];
  observedPageUrl?: string;
  pageStructureVerified?: boolean;
  loginChallengeDetected?: boolean;
  sessionExpired?: boolean;
  billingIndicator?: AiStudioObservationInput["billingIndicator"];
  hasPaidApiKey?: boolean;
  hasLinkedBillingProject?: boolean;
  billingBadgeText?: string;
  webVisibleDailyLimit?: number | null;
  webVisibleRemaining?: number | null;
  webVisibleLimitText?: string;
  dataSourceLabel?: string;
  sampledAt?: string;
  // Draft & attachment fields
  draftId?: string;
  title?: string;
  targetModel?: string;
  promptText?: string;
  attachmentPaths?: string[];
  // Pure Playground entry optional candidate check
  entryUrl?: string;
}

export interface AiStudioHandoffResult {
  ok: boolean;
  action: AiStudioHandoffAction;
  platform: "aistudio";
  projectId: string | null;
  summary: string;
  aistudio: AiStudioOverviewDetail;
  draft?: AiStudioDraftDetail;
  drafts?: AiStudioDraftSummary[];
  closedDraftId?: string | null;
  attachments?: AiStudioAttachmentManifestItem[];
  playgroundEntry?: PureUrlCheckResult;
  diagnostics?: AiStudioDiagnosticsReport;
  counters: AiStudioActionCounters;
  snapshot: HubSnapshot;
  error?: HubErrorPayload;
}

export interface HubServiceDependencies {
  db: HubDatabase;
  adapters?: AdapterRegistry;
  aiStudio?: AiStudioAdapter;
  policy?: PolicyProvider;
  worker?: WorkerStatusProvider;
  trustedWorkspaceEnv?: string;
}

function normalizeSessionId(raw?: string): string {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return DEFAULT_SESSION_ID;
  }
  const safe = trimmed.replace(/[^a-zA-Z0-9._:-]/g, "").slice(0, 64);
  return safe.length > 0 ? safe : DEFAULT_SESSION_ID;
}

export class HubService {
  readonly db: HubDatabase;
  readonly aiStudio: AiStudioAdapter;
  private readonly ownedAiStudioStore: AiStudioStore | null;
  private readonly adapters: AdapterRegistry;
  private readonly policy: PolicyProvider;
  private readonly worker: WorkerStatusProvider;
  private readonly trustedWorkspaceEnv?: string;

  constructor(deps: HubServiceDependencies) {
    this.db = deps.db;
    if (deps.aiStudio) {
      this.aiStudio = deps.aiStudio;
      this.ownedAiStudioStore = null;
    } else {
      const storeDir =
        deps.db.dbPath === ":memory:" ? ":memory:" : path.dirname(deps.db.dbPath);
      this.ownedAiStudioStore = new AiStudioStore(storeDir);
      this.aiStudio = new AiStudioAdapter(this.ownedAiStudioStore);
    }

    this.adapters =
      deps.adapters ??
      new AdapterRegistry([
        createColabAdapter(),
        createFlowAdapter(),
        this.aiStudio,
      ]);
    this.policy = deps.policy ?? new DefaultReadOnlyPolicyProvider();
    this.worker = deps.worker ?? new DefaultReadOnlyWorkerProvider();
    this.trustedWorkspaceEnv = deps.trustedWorkspaceEnv;
  }

  close(): void {
    if (this.ownedAiStudioStore) {
      this.ownedAiStudioStore.close();
    }
  }

  async openHub(
    input: OpenOrStatusInput,
    host: HostDiagnostics,
  ): Promise<{ snapshot: HubSnapshot; isError: boolean }> {
    return this.resolveAndBuildSnapshot(input, host, { incrementOpenCount: true });
  }

  async getStatus(
    input: OpenOrStatusInput,
    host: HostDiagnostics,
  ): Promise<{ snapshot: HubSnapshot; isError: boolean }> {
    return this.resolveAndBuildSnapshot(input, host, { incrementOpenCount: false });
  }

  async selectProject(
    input: SelectProjectInput,
    host: HostDiagnostics,
  ): Promise<{ snapshot: HubSnapshot; isError: boolean }> {
    const sessionId = normalizeSessionId(input.sessionId);

    if (input.clearSelection) {
      this.db.clearSessionProject(sessionId);
      return this.resolveAndBuildSnapshot({ sessionId }, host, { incrementOpenCount: false });
    }

    if (input.projectId) {
      try {
        this.db.selectSessionProject(sessionId, input.projectId);
        return this.resolveAndBuildSnapshot({ sessionId }, host, { incrementOpenCount: false });
      } catch (error) {
        const payload = this.toErrorPayload(error);
        const fallback = await this.buildSnapshot({
          sessionId,
          activeProject: null,
          reusedExistingSession: Boolean(this.db.getSession(sessionId)?.openCount),
          refresh: false,
          host,
          reason: payload.message,
          error: payload,
        });
        return { snapshot: fallback, isError: true };
      }
    }

    if (input.workspacePath) {
      try {
        const project = this.db.upsertWorkspaceProject({
          workspacePath: input.workspacePath,
          projectAlias: input.projectAlias,
        });
        this.db.selectSessionProject(sessionId, project.projectId);
        return this.resolveAndBuildSnapshot({ sessionId }, host, { incrementOpenCount: false });
      } catch (error) {
        const payload = this.toErrorPayload(error);
        const fallback = await this.buildSnapshot({
          sessionId,
          activeProject: null,
          reusedExistingSession: Boolean(this.db.getSession(sessionId)?.openCount),
          refresh: false,
          host,
          reason: payload.message,
          error: payload,
        });
        return { snapshot: fallback, isError: true };
      }
    }

    if (input.projectAlias) {
      try {
        const project = this.db.upsertAliasProject({ projectAlias: input.projectAlias });
        this.db.selectSessionProject(sessionId, project.projectId);
        return this.resolveAndBuildSnapshot({ sessionId }, host, { incrementOpenCount: false });
      } catch (error) {
        const payload = this.toErrorPayload(error);
        const fallback = await this.buildSnapshot({
          sessionId,
          activeProject: null,
          reusedExistingSession: Boolean(this.db.getSession(sessionId)?.openCount),
          refresh: false,
          host,
          reason: payload.message,
          error: payload,
        });
        return { snapshot: fallback, isError: true };
      }
    }

    const errorPayload: HubErrorPayload = {
      code: HUB_ERROR_CODES.PROJECT_REQUIRED,
      message: "请提供要选择的 projectId、项目别名或有效的工作区路径。",
      retryable: false,
      possibleCharge: false,
      nextAction: "从已登记项目列表中选择一项，或输入项目别名进行登记。",
    };
    const fallback = await this.buildSnapshot({
      sessionId,
      activeProject: null,
      reusedExistingSession: Boolean(this.db.getSession(sessionId)?.openCount),
      refresh: false,
      host,
      reason: errorPayload.message,
      error: errorPayload,
    });
    return { snapshot: fallback, isError: true };
  }

  async setActiveTab(
    input: { tab: HubTabId; sessionId?: string },
    host: HostDiagnostics,
  ): Promise<HubSnapshot> {
    const sessionId = normalizeSessionId(input.sessionId);
    const touched = this.db.touchSessionOpen({
      sessionId,
      tab: input.tab,
      incrementOpenCount: false,
    });
    const activeProject = touched.session.activeProjectId
      ? this.db.getProjectById(touched.session.activeProjectId)
      : null;
    return this.buildSnapshot({
      sessionId,
      activeProject,
      reusedExistingSession: touched.reusedExistingSession,
      refresh: false,
      host,
      reason: activeProject
        ? `已恢复当前会话绑定的项目「${activeProject.alias}」。`
        : "尚未确认当前项目，请先选择或登记项目。",
    });
  }

  async pollState(input: PollInput, host: HostDiagnostics): Promise<PollResult> {
    const sessionId = normalizeSessionId(input.sessionId);
    const currentVersion = this.db.getStateVersion();
    const shouldReturnSnapshot =
      input.refresh === true ||
      input.sinceVersion === undefined ||
      input.sinceVersion !== currentVersion;

    if (!shouldReturnSnapshot) {
      return {
        changed: false,
        stateVersion: currentVersion,
      };
    }

    const { snapshot } = await this.getStatus(
      { sessionId, refresh: input.refresh ?? false },
      host,
    );
    return {
      changed: true,
      stateVersion: snapshot.stateVersion,
      snapshot,
    };
  }

  private async resolveAndBuildSnapshot(
    input: OpenOrStatusInput,
    host: HostDiagnostics,
    options: { incrementOpenCount: boolean },
  ): Promise<{ snapshot: HubSnapshot; isError: boolean }> {
    const sessionId = normalizeSessionId(input.sessionId);

    try {
      let resolvedProject: ActiveProjectSummary | null = null;
      let resolutionReason = "";

      if (input.projectId) {
        const found = this.db.getProjectById(input.projectId);
        if (!found) {
          throw new HubError({
            code: HUB_ERROR_CODES.PROJECT_NOT_FOUND,
            message: "未找到指定的项目标识，未切换或展示其他项目数据。",
            retryable: false,
            possibleCharge: false,
            nextAction: "请从可用项目列表中选择已登记项目，或提供工作区路径重新登记。",
          });
        }
        resolvedProject = found;
        resolutionReason = `已按指定项目标识锁定「${found.alias}」。`;
      } else if (input.workspacePath) {
        resolvedProject = this.db.upsertWorkspaceProject({
          workspacePath: input.workspacePath,
          projectAlias: input.projectAlias,
        });
        resolutionReason = `已根据当前工作区上下文核对并锁定项目「${resolvedProject.alias}」。`;
      } else if (input.projectAlias) {
        resolvedProject = this.db.upsertAliasProject({
          projectAlias: input.projectAlias,
        });
        resolutionReason = `已按项目别名锁定项目「${resolvedProject.alias}」。`;
      } else {
        const existingSession = this.db.getSession(sessionId);
        if (existingSession?.activeProjectId) {
          const bound = this.db.getProjectById(existingSession.activeProjectId);
          if (bound) {
            resolvedProject = bound;
            resolutionReason = `已沿用当前会话已确认的项目「${bound.alias}」。`;
          }
        } else if (this.trustedWorkspaceEnv?.trim()) {
          resolvedProject = this.db.upsertWorkspaceProject({
            workspacePath: this.trustedWorkspaceEnv.trim(),
          });
          resolutionReason = `已根据受信任工作区环境锁定项目「${resolvedProject.alias}」。`;
        }
      }

      if (!resolvedProject) {
        resolutionReason =
          "当前为空参数启动且会话尚未绑定可信项目。为防止跨项目信息泄露，请先选择已登记项目或登记新项目别名。";
      }

      const touched = this.db.touchSessionOpen({
        sessionId,
        activeProjectId: resolvedProject ? resolvedProject.projectId : undefined,
        tab: input.tab,
        incrementOpenCount: options.incrementOpenCount,
        eventSummary:
          options.incrementOpenCount && resolvedProject
            ? `已打开或刷新 AI Hub 视图（第 ${
                (this.db.getSession(sessionId)?.openCount ?? 0) + 1
              } 次 · 项目：${resolvedProject.alias}）。`
            : undefined,
      });

      const snapshot = await this.buildSnapshot({
        sessionId,
        activeProject: resolvedProject,
        reusedExistingSession: touched.reusedExistingSession,
        refresh: input.refresh ?? false,
        host,
        reason: resolutionReason,
      });

      return { snapshot, isError: false };
    } catch (error) {
      const payload = this.toErrorPayload(error);
      const existingSession = this.db.getSession(sessionId);
      const snapshot = await this.buildSnapshot({
        sessionId,
        activeProject: null,
        reusedExistingSession: Boolean(existingSession && existingSession.openCount > 0),
        refresh: false,
        host,
        reason: payload.message,
        error: payload,
      });
      return { snapshot, isError: true };
    }
  }

  async handleAiStudioHandoff(
    input: AiStudioHandoffInput,
    host: HostDiagnostics,
  ): Promise<{ result: AiStudioHandoffResult; isError: boolean }> {
    const sessionId = normalizeSessionId(input.sessionId);
    const existingSession = this.db.getSession(sessionId);
    const reusedExistingSession = Boolean(existingSession && existingSession.openCount > 0);
    let resolvedProject: ActiveProjectSummary | null = null;

    try {
      if (input.projectId) {
        const found = this.db.getProjectById(input.projectId);
        if (!found) {
          throw new HubError({
            code: HUB_ERROR_CODES.PROJECT_NOT_FOUND,
            message: "未找到指定的项目标识，未执行跨项目草稿或观测操作。",
            retryable: false,
            possibleCharge: false,
            nextAction: "请确认当前已选定的项目标识后再试。",
          });
        }
        resolvedProject = found;
      } else if (input.workspacePath) {
        resolvedProject = this.db.upsertWorkspaceProject({
          workspacePath: input.workspacePath,
          projectAlias: input.projectAlias,
        });
      } else if (input.projectAlias) {
        resolvedProject = this.db.upsertAliasProject({
          projectAlias: input.projectAlias,
        });
      } else if (existingSession?.activeProjectId) {
        resolvedProject = this.db.getProjectById(existingSession.activeProjectId);
      } else if (this.trustedWorkspaceEnv?.trim()) {
        resolvedProject = this.db.upsertWorkspaceProject({
          workspacePath: this.trustedWorkspaceEnv.trim(),
        });
      }

      const requireProject = (): ActiveProjectSummary => {
        if (!resolvedProject) {
          throw new HubError({
            code: HUB_ERROR_CODES.PROJECT_REQUIRED,
            message: "尚未确认当前项目，已阻止创建或查询项目草稿及账号观测状态。",
            retryable: false,
            possibleCharge: false,
            nextAction: "请先通过 hub_open 或右侧栏选择/登记当前项目后再操作 AI Studio 草稿。",
          });
        }
        return resolvedProject;
      };

      const projectReason = resolvedProject
        ? `已锁定当前项目「${resolvedProject.alias}」。`
        : "当前尚未绑定项目，仅执行无跨项目泄露的基础核验。";

      if (input.action === "sync_observation") {
        const project = requireProject();
        const { observation, overview } = this.aiStudio.syncObservation(project.projectId, {
          expectedAccountAlias: input.expectedAccountAlias,
          accountAlias: input.accountAlias,
          accountChanged: input.accountChanged,
          selectedModel: input.selectedModel,
          pageMode: input.pageMode,
          observedPageUrl: input.observedPageUrl,
          pageStructureVerified: input.pageStructureVerified,
          loginChallengeDetected: input.loginChallengeDetected,
          sessionExpired: input.sessionExpired,
          billingIndicator: input.billingIndicator,
          hasPaidApiKey: input.hasPaidApiKey,
          hasLinkedBillingProject: input.hasLinkedBillingProject,
          billingBadgeText: input.billingBadgeText,
          webVisibleDailyLimit: input.webVisibleDailyLimit,
          webVisibleRemaining: input.webVisibleRemaining,
          webVisibleLimitText: input.webVisibleLimitText,
          dataSourceLabel: input.dataSourceLabel,
          sampledAt: input.sampledAt,
        });

        const riskSummary =
          observation.riskBlocks.length > 0
            ? `触发 ${observation.riskBlocks.length} 项硬阻塞（${observation.riskBlocks
                .map((b) => b.title)
                .join("、")}）`
            : "通过普通非付费核验";

        this.db.appendProjectEvent(
          project.projectId,
          "aistudio_observation",
          `AI Studio 核验更新：账号 ${observation.accountAlias} · 模型 ${observation.selectedModelDisplay} · 计费 ${observation.billingStateLabel}（${riskSummary}）。`,
        );

        const snapshot = await this.buildSnapshot({
          sessionId,
          activeProject: project,
          reusedExistingSession,
          refresh: false,
          host,
          reason: projectReason,
        });

        const result: AiStudioHandoffResult = {
          ok: true,
          action: input.action,
          platform: "aistudio",
          projectId: project.projectId,
          summary:
            observation.riskBlocks.length > 0
              ? `已完成 AI Studio 会话核验并识别风险阻塞：${observation.riskBlocks
                  .map((b) => `${b.title}（${b.reason}）`)
                  .join("；")} 付费 API 回退次数为 0。`
              : `已完成 AI Studio 普通非付费 Playground 核验（账号：${observation.accountAlias}，模型：${observation.selectedModelDisplay}，网页可见限额：${observation.webVisibleLimit.displayText}，本机今日计数：${overview.localDailyCountForModel.count} 次）。当前仅开放本地草稿，不自动上传或运行。`,
          aistudio: overview,
          counters: overview.counters,
          snapshot,
        };
        assertNoSensitiveLeakage(result);
        return { result, isError: false };
      }

      if (input.action === "save_draft") {
        const project = requireProject();
        if (!input.title || !input.title.trim()) {
          throw new HubError({
            code: HUB_ERROR_CODES.INVALID_INPUT,
            message: "保存草稿必须提供非空标题（title）。",
            retryable: false,
            possibleCharge: false,
            nextAction: "请填写草稿标题后重新保存。",
          });
        }
        if (!input.promptText || !input.promptText.trim()) {
          throw new HubError({
            code: HUB_ERROR_CODES.INVALID_INPUT,
            message: "保存草稿必须提供非空提示词正文（promptText）。",
            retryable: false,
            possibleCharge: false,
            nextAction: "请填写分析提示词内容后重新保存。",
          });
        }

        const { draft, overview } = this.aiStudio.saveDraft(project.projectId, {
          draftId: input.draftId,
          title: input.title,
          targetModel: input.targetModel,
          promptText: input.promptText,
          attachmentPaths: input.attachmentPaths,
        });

        this.db.appendProjectEvent(
          project.projectId,
          "aistudio_draft_saved",
          `已保存 AI Studio 本地草稿「${draft.title}」（${draft.draftId} · 模型 ${draft.targetModel} · 预检附件 ${draft.attachmentCount} 个 · 外发上传 0）。`,
        );

        const snapshot = await this.buildSnapshot({
          sessionId,
          activeProject: project,
          reusedExistingSession,
          refresh: false,
          host,
          reason: projectReason,
        });

        const result: AiStudioHandoffResult = {
          ok: true,
          action: input.action,
          platform: "aistudio",
          projectId: project.projectId,
          summary: `已在项目「${project.alias}」保存本地草稿「${draft.title}」（${draft.draftId}，预检拟外发附件 ${draft.attachmentCount} 个，外发上传 0 次，网页运行 0 次）。`,
          aistudio: overview,
          draft,
          drafts: overview.drafts,
          attachments: draft.attachments,
          counters: overview.counters,
          snapshot,
        };
        assertNoSensitiveLeakage(result);
        return { result, isError: false };
      }

      if (input.action === "list_drafts") {
        const project = requireProject();
        const drafts = this.aiStudio.listDrafts(project.projectId);
        const overview = this.aiStudio.getOverviewDetail(project.projectId);
        const snapshot = await this.buildSnapshot({
          sessionId,
          activeProject: project,
          reusedExistingSession,
          refresh: false,
          host,
          reason: projectReason,
        });

        const result: AiStudioHandoffResult = {
          ok: true,
          action: input.action,
          platform: "aistudio",
          projectId: project.projectId,
          summary:
            drafts.length > 0
              ? `当前项目「${project.alias}」共有 ${drafts.length} 份已保存 AI Studio 本地草稿（严格按项目隔离，外发上传 0 次）。`
              : `当前项目「${project.alias}」暂无已保存的 AI Studio 本地草稿。`,
          aistudio: overview,
          drafts,
          counters: overview.counters,
          snapshot,
        };
        assertNoSensitiveLeakage(result);
        return { result, isError: false };
      }

      if (input.action === "get_draft") {
        const project = requireProject();
        if (!input.draftId) {
          throw new HubError({
            code: HUB_ERROR_CODES.INVALID_INPUT,
            message: "找回草稿必须提供 draftId。",
            retryable: false,
            possibleCharge: false,
            nextAction: "请先通过 list_drafts 获取当前项目内的草稿编号后再找回。",
          });
        }

        const { draft, overview } = this.aiStudio.getDraft(project.projectId, input.draftId, {
          reopenView: true,
        });
        this.db.appendProjectEvent(
          project.projectId,
          "aistudio_draft_recovered",
          `已找回 AI Studio 本地草稿「${draft.title}」（${draft.draftId} · 预检附件 ${draft.attachmentCount} 个）。`,
        );

        const snapshot = await this.buildSnapshot({
          sessionId,
          activeProject: project,
          reusedExistingSession,
          refresh: false,
          host,
          reason: projectReason,
        });

        const result: AiStudioHandoffResult = {
          ok: true,
          action: input.action,
          platform: "aistudio",
          projectId: project.projectId,
          summary: `已从项目「${project.alias}」本地存储找回草稿「${draft.title}」（${draft.draftId} · 模型 ${draft.targetModel} · 拟外发附件 ${draft.attachmentCount} 个，均仅本地预检未上传）。`,
          aistudio: overview,
          draft,
          drafts: overview.drafts,
          attachments: draft.attachments,
          counters: overview.counters,
          snapshot,
        };
        assertNoSensitiveLeakage(result);
        return { result, isError: false };
      }

      if (input.action === "close_draft") {
        const project = requireProject();
        const { closedDraftId, overview } = this.aiStudio.closeDraft(
          project.projectId,
          input.draftId,
        );
        this.db.appendProjectEvent(
          project.projectId,
          "aistudio_draft_closed",
          closedDraftId
            ? `已暂时关闭 AI Studio 草稿视图（${closedDraftId}，数据保留在项目本地存储中可随时找回）。`
            : "已关闭 AI Studio 草稿编辑视图。",
        );

        const snapshot = await this.buildSnapshot({
          sessionId,
          activeProject: project,
          reusedExistingSession,
          refresh: false,
          host,
          reason: projectReason,
        });

        const result: AiStudioHandoffResult = {
          ok: true,
          action: input.action,
          platform: "aistudio",
          projectId: project.projectId,
          summary: closedDraftId
            ? `已关闭草稿编辑视图（${closedDraftId}）。草稿与拟外发附件清单仍保存在当前项目本地存储中，关闭侧栏或重启服务后仍可完整找回。`
            : "已关闭草稿编辑视图。",
          aistudio: overview,
          closedDraftId,
          drafts: overview.drafts,
          counters: overview.counters,
          snapshot,
        };
        assertNoSensitiveLeakage(result);
        return { result, isError: false };
      }

      if (input.action === "get_playground_entry") {
        const entry = this.aiStudio.getPlaygroundEntry(input.entryUrl);
        const overview = this.aiStudio.getOverviewDetail(resolvedProject?.projectId ?? null);
        const snapshot = await this.buildSnapshot({
          sessionId,
          activeProject: resolvedProject,
          reusedExistingSession,
          refresh: false,
          host,
          reason: projectReason,
        });

        const result: AiStudioHandoffResult = {
          ok: true,
          action: input.action,
          platform: "aistudio",
          projectId: resolvedProject?.projectId ?? null,
          summary: entry.sanitized
            ? `已净化并生成纯净普通 Playground 入口：${entry.url}（${entry.strippedReasons.join("；")}）。入口绝对不含提示词、附件路径或任何凭据参数。`
            : `纯净普通 Playground 入口：${entry.url}（不含提示词、附件路径或任何查询凭据参数）。`,
          aistudio: overview,
          playgroundEntry: entry,
          counters: overview.counters,
          snapshot,
        };
        assertNoSensitiveLeakage(result);
        return { result, isError: false };
      }

      if (input.action === "inspect_attachments") {
        if (!Array.isArray(input.attachmentPaths) || input.attachmentPaths.length === 0) {
          throw new HubError({
            code: HUB_ERROR_CODES.INVALID_INPUT,
            message: "请至少提供一个待预检的本地绝对文件路径（attachmentPaths）。",
            retryable: false,
            possibleCharge: false,
            nextAction: "请提供本地素材文件路径列表。",
          });
        }

        const attachments = this.aiStudio.inspectAttachments(input.attachmentPaths);
        if (resolvedProject) {
          this.db.appendProjectEvent(
            resolvedProject.projectId,
            "aistudio_attachments_inspected",
            `已完成 ${attachments.length} 个拟外发本地附件预检（仅本地计算摘要，外发上传 0）。`,
          );
        }
        const overview = this.aiStudio.getOverviewDetail(resolvedProject?.projectId ?? null);
        const snapshot = await this.buildSnapshot({
          sessionId,
          activeProject: resolvedProject,
          reusedExistingSession,
          refresh: false,
          host,
          reason: projectReason,
        });

        const result: AiStudioHandoffResult = {
          ok: true,
          action: input.action,
          platform: "aistudio",
          projectId: resolvedProject?.projectId ?? null,
          summary: `已完成 ${attachments.length} 个拟外发本地附件预检（已校验真实路径、MIME 与 SHA-256，外发上传次数为 0）。`,
          aistudio: overview,
          attachments,
          counters: overview.counters,
          snapshot,
        };
        assertNoSensitiveLeakage(result);
        return { result, isError: false };
      }

      // action === "export_diagnostics"
      const diagnostics = this.aiStudio.exportDiagnostics(resolvedProject?.projectId ?? null);
      const overview = this.aiStudio.getOverviewDetail(resolvedProject?.projectId ?? null);
      const snapshot = await this.buildSnapshot({
        sessionId,
        activeProject: resolvedProject,
        reusedExistingSession,
        refresh: false,
        host,
        reason: projectReason,
      });

      const result: AiStudioHandoffResult = {
        ok: true,
        action: input.action,
        platform: "aistudio",
        projectId: resolvedProject?.projectId ?? null,
        summary: `已生成 AI Studio 脱敏诊断（计费状态：${diagnostics.billingStateLabel}，风险阻塞 ${diagnostics.riskBlocks.length} 项，脱敏自检通过，外发上传 0 / 网页运行 0 / 付费 API 回退 0）。`,
        aistudio: overview,
        diagnostics,
        counters: overview.counters,
        snapshot,
      };
      assertNoSensitiveLeakage(result);
      return { result, isError: false };
    } catch (error) {
      const payload = this.toErrorPayload(error);
      const overview = this.aiStudio.getOverviewDetail(resolvedProject?.projectId ?? null);
      const snapshot = await this.buildSnapshot({
        sessionId,
        activeProject: resolvedProject,
        reusedExistingSession,
        refresh: false,
        host,
        reason: payload.message,
        error: payload,
      });

      const result: AiStudioHandoffResult = {
        ok: false,
        action: input.action,
        platform: "aistudio",
        projectId: resolvedProject?.projectId ?? null,
        summary: `操作未通过 [${payload.code}]：${payload.message}（下一步：${payload.nextAction}）`,
        aistudio: overview,
        counters: overview.counters,
        snapshot,
        error: payload,
      };
      assertNoSensitiveLeakage(result);
      return { result, isError: true };
    }
  }

  private async buildSnapshot(params: {
    sessionId: string;
    activeProject: ActiveProjectSummary | null;
    reusedExistingSession: boolean;
    refresh: boolean;
    host: HostDiagnostics;
    reason: string;
    error?: HubErrorPayload;
  }): Promise<HubSnapshot> {
    const session = this.db.getSession(params.sessionId) ?? {
      sessionId: params.sessionId,
      activeProjectId: params.activeProject?.projectId ?? null,
      openCount: 0,
      activeTab: "overview" as HubTabId,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const activeProject = params.activeProject;
    const projectId = activeProject?.projectId ?? null;
    const availableProjects = this.db.listSelectableProjects();
    const recentEvents = projectId ? this.db.listProjectEvents(projectId, 10) : [];
    const platforms = await this.adapters.collectAllStatuses({
      projectId,
      refresh: params.refresh,
    });
    const aistudio = this.aiStudio.getOverviewDetail(projectId);
    const policy = this.policy.getOverview(projectId);
    const tasks = this.worker.getOverview(projectId, recentEvents);

    const warnings: string[] = [];
    if (!activeProject) {
      warnings.push("项目尚未确认：未展示任何项目的任务、草稿或路径信息。");
    }
    if (params.host.uiRenderMode === "text_only") {
      warnings.push(params.host.uiRenderNote);
    }

    return {
      schemaVersion: 1,
      hubVersion: HUB_VERSION,
      generatedAt: new Date().toISOString(),
      stateVersion: this.db.getStateVersion(),
      session: {
        sessionId: session.sessionId,
        openCount: session.openCount,
        reusedExistingSession: params.reusedExistingSession,
        activeTab: session.activeTab,
      },
      projectResolution: activeProject ? "resolved" : "selection_required",
      projectResolutionReason: params.reason,
      activeProject,
      availableProjects,
      platforms,
      aistudio,
      tasks,
      policy,
      host: params.host,
      warnings,
      ...(params.error ? { error: params.error } : {}),
    };
  }

  private toErrorPayload(error: unknown): HubErrorPayload {
    if (isHubError(error)) {
      return error.toPayload();
    }
    return {
      code: HUB_ERROR_CODES.INTERNAL_ERROR,
      message: sanitizeDisplayText(
        error instanceof Error ? error.message : "Hub 内部状态读取异常。",
        180,
      ),
      retryable: true,
      possibleCharge: false,
      nextAction: "请重试或检查本地插件日志。",
    };
  }
}

export function formatSnapshotAsText(snapshot: HubSnapshot): string {
  const lines: string[] = [];
  lines.push(
    `Antigravity AI Hub（v${snapshot.hubVersion} · 状态版本 v${snapshot.stateVersion} · 会话打开 ${snapshot.session.openCount} 次）`,
  );

  if (snapshot.activeProject) {
    lines.push(
      `当前项目：${snapshot.activeProject.alias}（${snapshot.activeProject.projectId} · 输出目录：${snapshot.activeProject.outputDirLabel}）`,
    );
  } else {
    lines.push("当前项目：未确认（需选择项目；为防止跨项目泄露，未展示其他项目记录）");
    if (snapshot.availableProjects.length > 0) {
      const listText = snapshot.availableProjects
        .map((p) => `${p.alias}（${p.projectId}）`)
        .join("、");
      lines.push(`可选已登记项目：${listText}`);
    } else {
      lines.push("可选已登记项目：暂无（可传入 workspacePath 或项目别名进行登记）");
    }
  }

  lines.push(`项目解析说明：${snapshot.projectResolutionReason}`);
  lines.push(`宿主界面能力：${snapshot.host.uiRenderMode} — ${snapshot.host.uiRenderNote}`);

  if (snapshot.error) {
    lines.push(
      `错误 [${snapshot.error.code}]：${snapshot.error.message}（可能扣费：${
        snapshot.error.possibleCharge ? "是" : "否"
      }；下一步：${snapshot.error.nextAction}）`,
    );
  }

  lines.push("");
  lines.push("三平台连接与能力摘要：");
  for (const platform of snapshot.platforms) {
    const metricsSummary = platform.metrics
      .map((m) => `${m.label}: ${m.displayValue}`)
      .join(" | ");
    lines.push(
      `- ${platform.displayName} [${platform.connectionStatusLabel} / ${platform.capabilityLevelLabel}]（账号：${platform.accountAlias}；来源：${platform.dataSourceLabel}）`,
    );
    lines.push(`  指标：${metricsSummary}`);
    if (platform.missingPreconditions.length > 0) {
      lines.push(`  缺失条件：${platform.missingPreconditions.join("；")}`);
    }
    lines.push(`  下一步：${platform.nextStep}`);
  }

  if (snapshot.aistudio && snapshot.activeProject) {
    const ai = snapshot.aistudio;
    lines.push("");
    lines.push(
      `AI Studio 核验与本地草稿：计费=${ai.billingStateLabel} · 账号=${ai.accountAlias} · 模型=${ai.selectedModelDisplay} · 网页可见限额=${ai.webVisibleLimit.displayText}（${ai.webVisibleLimit.source}） · 本机今日计数=${ai.localDailyCountForModel.count} 次（local_counter，不代表平台总剩余）`,
    );
    lines.push(`  纯净普通 Playground 入口：${ai.purePlaygroundUrl}`);
    if (ai.riskBlocks.length > 0) {
      lines.push(
        `  硬阻塞项：${ai.riskBlocks
          .map((b) => `[${b.category}] ${b.title}（可能扣费：${b.possibleCharge ? "是" : "否"}）— ${b.reason}`)
          .join("；")}`,
      );
    }
    lines.push(
      `  本项目本地草稿：${ai.draftCount} 份 · 外发上传=${ai.counters.externalUploadCount} · 网页运行=${ai.counters.webRunCount} · 付费 API 回退=${ai.counters.paidApiFallbackCount}`,
    );
  }

  lines.push("");
  lines.push(
    `预算与执行边界：${snapshot.policy.autonomousModeLabel} · 额外付费已关闭 · 禁止回退付费 API · 对外提交次数：${snapshot.tasks.externalSubmissionCount}`,
  );
  lines.push(`任务状态：${snapshot.tasks.notice}`);

  return lines.join("\n");
}

export function formatAiStudioHandoffAsText(result: AiStudioHandoffResult): string {
  const lines: string[] = [];
  lines.push(`AI Studio 交接与草稿操作 [${result.action}]：${result.summary}`);
  lines.push(
    `状态核验：计费=${result.aistudio.billingStateLabel} · 账号=${result.aistudio.accountAlias} · 模型=${result.aistudio.selectedModelDisplay} · 页面模式=${result.aistudio.pageModeLabel}`,
  );
  lines.push(
    `限额区分：网页可见限额=${result.aistudio.webVisibleLimit.displayText}（来源：${result.aistudio.webVisibleLimit.source}） | 本机今日计数=${result.aistudio.localDailyCountForModel.count} 次（模型：${result.aistudio.localDailyCountForModel.model}，来源：local_counter）`,
  );
  lines.push(`纯净普通 Playground 入口：${result.aistudio.purePlaygroundUrl}`);

  if (result.aistudio.riskBlocks.length > 0) {
    lines.push("风险阻塞清单：");
    for (const block of result.aistudio.riskBlocks) {
      lines.push(
        `- [${block.code}] ${block.title}（可能产生账单：${
          block.possibleCharge ? "是" : "否"
        }）：${block.reason} 下一步：${block.nextAction}`,
      );
    }
  }

  if (result.draft) {
    lines.push(
      `草稿详情：${result.draft.title}（${result.draft.draftId} · 模型：${result.draft.targetModel} · 视图状态：${result.draft.viewState} · 提示词 ${result.draft.promptCharCount} 字 · 预检附件 ${result.draft.attachmentCount} 个）`,
    );
  }

  if (result.attachments && result.attachments.length > 0) {
    lines.push("拟外发附件预检清单（仅本地预检，未上传）：");
    for (const att of result.attachments) {
      lines.push(
        `- ${att.fileName} (${att.mimeType}, ${att.sizeBytes} B, SHA-256: ${att.sha256.slice(0, 16)}…, 状态：仅本地预检未上传)`,
      );
    }
  }

  lines.push(
    `安全边界计数：外部上传=${result.counters.externalUploadCount} · 网页运行=${result.counters.webRunCount} · 付费 API 回退=${result.counters.paidApiFallbackCount}`,
  );

  if (result.error) {
    lines.push(
      `错误 [${result.error.code}]：${result.error.message}（下一步：${result.error.nextAction}）`,
    );
  }

  return lines.join("\n");
}
