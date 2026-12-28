import { AdapterRegistry } from "../adapters/index.js";
import {
  PolicyEngine,
  type ConfirmPolicyResult,
  type HubPolicyActionResult,
  type HubPolicyRequestInput,
  type PlanQuoteProvider,
  type PlanStepInput,
  type PolicyProvider,
} from "../policy/index.js";
import {
  HUB_ERROR_CODES,
  HubError,
  isHubError,
  sanitizeDisplayText,
  type ActiveProjectSummary,
  type HostDiagnostics,
  type HubErrorPayload,
  type HubSnapshot,
  type HubTabId,
  type JobStatus,
  type PlanPreviewResult,
} from "../shared/index.js";
import { HubDatabase } from "../storage/index.js";
import {
  WorkerEngine,
  type HubArtifactsQueryResult,
  type HubJobsQueryResult,
  type HubSubmitResult,
  type StepExecutionDriver,
  type SubmitSimulationOptions,
  type WorkerStatusProvider,
} from "../worker/index.js";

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

export interface HubServiceDependencies {
  db: HubDatabase;
  adapters?: AdapterRegistry;
  policy?: PolicyProvider;
  policyEngine?: PolicyEngine;
  quoteProvider?: PlanQuoteProvider;
  worker?: WorkerStatusProvider;
  workerEngine?: WorkerEngine;
  stepDriver?: StepExecutionDriver;
  trustedWorkspaceEnv?: string;
}

export interface SubmitJobOperationOutcome {
  isError: boolean;
  result?: HubSubmitResult;
  error?: HubErrorPayload;
  snapshot: HubSnapshot;
}

export interface ListJobsOperationOutcome {
  isError: boolean;
  result?: HubJobsQueryResult;
  error?: HubErrorPayload;
}

export interface ListArtifactsOperationOutcome {
  isError: boolean;
  result?: HubArtifactsQueryResult;
  error?: HubErrorPayload;
}

export interface PolicyOperationOutcome {
  isError: boolean;
  result?: HubPolicyActionResult;
  error?: HubErrorPayload;
  snapshot: HubSnapshot;
}

export interface ConfirmPolicyOperationOutcome {
  isError: boolean;
  result?: ConfirmPolicyResult;
  error?: HubErrorPayload;
  snapshot: HubSnapshot;
}

export interface PlanOperationOutcome {
  isError: boolean;
  plan?: PlanPreviewResult;
  error?: HubErrorPayload;
  snapshot: HubSnapshot;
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
  readonly policyEngine: PolicyEngine;
  readonly workerEngine: WorkerEngine;
  private readonly adapters: AdapterRegistry;
  private readonly policy: PolicyProvider;
  private readonly worker: WorkerStatusProvider;
  private readonly trustedWorkspaceEnv?: string;

  constructor(deps: HubServiceDependencies) {
    this.db = deps.db;
    this.adapters = deps.adapters ?? new AdapterRegistry();
    this.policyEngine =
      deps.policyEngine ??
      new PolicyEngine({
        db: deps.db,
        quoteProvider: deps.quoteProvider,
      });
    this.policy = deps.policy ?? this.policyEngine;
    this.workerEngine =
      deps.workerEngine ??
      new WorkerEngine({
        db: deps.db,
        policyEngine: this.policyEngine,
        driver: deps.stepDriver,
      });
    this.worker = deps.worker ?? this.workerEngine;
    this.trustedWorkspaceEnv = deps.trustedWorkspaceEnv;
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

  async handlePolicy(
    input: HubPolicyRequestInput,
    actor: "agent" | "panel",
    host: HostDiagnostics,
  ): Promise<PolicyOperationOutcome> {
    const sessionId = normalizeSessionId(input.sessionId);
    const resolvedProjectId = this.resolveTargetProjectId(input.projectId, sessionId);
    const activeProject = resolvedProjectId ? this.db.getProjectById(resolvedProjectId) : null;

    try {
      const result = this.policyEngine.handlePolicyRequest(
        {
          ...input,
          projectId: resolvedProjectId ?? undefined,
        },
        actor,
      );
      const refreshedProject = this.db.getProjectById(result.projectId);
      const snapshot = await this.buildSnapshot({
        sessionId,
        activeProject: refreshedProject,
        reusedExistingSession: Boolean(this.db.getSession(sessionId)?.openCount),
        refresh: false,
        host,
        reason: result.message,
      });
      return { isError: false, result, snapshot };
    } catch (error) {
      const payload = this.toErrorPayload(error);
      const snapshot = await this.buildSnapshot({
        sessionId,
        activeProject,
        reusedExistingSession: Boolean(this.db.getSession(sessionId)?.openCount),
        refresh: false,
        host,
        reason: payload.message,
        error: payload,
      });
      return { isError: true, error: payload, snapshot };
    }
  }

  async confirmPolicyProposal(
    input: {
      projectId?: string;
      sessionId?: string;
      proposalId: string;
      basePolicyVersion: number;
      decision: "approve" | "reject";
      challengeToken?: string;
    },
    host: HostDiagnostics,
  ): Promise<ConfirmPolicyOperationOutcome> {
    const sessionId = normalizeSessionId(input.sessionId);
    const resolvedProjectId = this.resolveTargetProjectId(input.projectId, sessionId);
    const activeProject = resolvedProjectId ? this.db.getProjectById(resolvedProjectId) : null;

    try {
      if (!resolvedProjectId) {
        throw new HubError({
          code: HUB_ERROR_CODES.PROJECT_REQUIRED,
          message: "尚未确认当前项目，无法确认或拒绝策略提案。",
          retryable: false,
          possibleCharge: false,
          nextAction: "请先在右侧栏选择项目后再操作。",
        });
      }
      const result = this.policyEngine.confirmPolicyProposal({
        projectId: resolvedProjectId,
        proposalId: input.proposalId,
        basePolicyVersion: input.basePolicyVersion,
        decision: input.decision,
        challengeToken: input.challengeToken,
      });
      const refreshedProject = this.db.getProjectById(result.projectId);
      const snapshot = await this.buildSnapshot({
        sessionId,
        activeProject: refreshedProject,
        reusedExistingSession: Boolean(this.db.getSession(sessionId)?.openCount),
        refresh: false,
        host,
        reason: result.message,
      });
      return { isError: false, result, snapshot };
    } catch (error) {
      const payload = this.toErrorPayload(error);
      const snapshot = await this.buildSnapshot({
        sessionId,
        activeProject,
        reusedExistingSession: Boolean(this.db.getSession(sessionId)?.openCount),
        refresh: false,
        host,
        reason: payload.message,
        error: payload,
      });
      return { isError: true, error: payload, snapshot };
    }
  }

  async previewPlan(
    input: {
      projectId?: string;
      sessionId?: string;
      goal: string;
      outputDir?: string;
      steps: PlanStepInput[];
      stopConditions?: string[];
    },
    host: HostDiagnostics,
  ): Promise<PlanOperationOutcome> {
    const sessionId = normalizeSessionId(input.sessionId);
    const resolvedProjectId = this.resolveTargetProjectId(input.projectId, sessionId);
    const activeProject = resolvedProjectId ? this.db.getProjectById(resolvedProjectId) : null;

    try {
      if (!resolvedProjectId) {
        throw new HubError({
          code: HUB_ERROR_CODES.PROJECT_REQUIRED,
          message: "尚未确认当前项目，无法执行零消费任务预检。",
          retryable: false,
          possibleCharge: false,
          nextAction: "请先选择项目或传入有效的 projectId。",
        });
      }
      const plan = await this.policyEngine.previewPlan({
        projectId: resolvedProjectId,
        goal: input.goal,
        outputDir: input.outputDir,
        steps: input.steps,
        stopConditions: input.stopConditions,
      });
      const refreshedProject = this.db.getProjectById(plan.projectId);
      const snapshot = await this.buildSnapshot({
        sessionId,
        activeProject: refreshedProject,
        reusedExistingSession: Boolean(this.db.getSession(sessionId)?.openCount),
        refresh: false,
        host,
        reason: `已完成零消费任务预检 ${plan.planId}（可否派发：${plan.canDispatch ? "可派发" : "已拦截"}）。`,
      });
      return { isError: false, plan, snapshot };
    } catch (error) {
      const payload = this.toErrorPayload(error);
      const snapshot = await this.buildSnapshot({
        sessionId,
        activeProject,
        reusedExistingSession: Boolean(this.db.getSession(sessionId)?.openCount),
        refresh: false,
        host,
        reason: payload.message,
        error: payload,
      });
      return { isError: true, error: payload, snapshot };
    }
  }

  async submitJob(
    input: {
      projectId?: string;
      sessionId?: string;
      planId: string;
      policyVersion?: number;
      requestKey: string;
      simulation?: SubmitSimulationOptions;
    },
    host: HostDiagnostics,
  ): Promise<SubmitJobOperationOutcome> {
    const sessionId = normalizeSessionId(input.sessionId);
    const resolvedProjectId = this.resolveTargetProjectId(input.projectId, sessionId);
    const activeProject = resolvedProjectId ? this.db.getProjectById(resolvedProjectId) : null;

    try {
      if (!resolvedProjectId) {
        throw new HubError({
          code: HUB_ERROR_CODES.PROJECT_REQUIRED,
          message: "尚未确认当前项目，无法提交模拟任务。",
          retryable: false,
          possibleCharge: false,
          nextAction: "请先选择项目或传入有效的 projectId。",
        });
      }

      const result = await this.workerEngine.submitPlan({
        projectId: resolvedProjectId,
        planId: input.planId,
        ...(input.policyVersion !== undefined ? { policyVersion: input.policyVersion } : {}),
        requestKey: input.requestKey,
        ...(input.simulation ? { simulation: input.simulation } : {}),
      });
      const refreshedProject = this.db.getProjectById(result.job.projectId);
      const snapshot = await this.buildSnapshot({
        sessionId,
        activeProject: refreshedProject,
        reusedExistingSession: Boolean(this.db.getSession(sessionId)?.openCount),
        refresh: false,
        host,
        reason: result.message,
      });
      return { isError: false, result, snapshot };
    } catch (error) {
      const payload = this.toErrorPayload(error);
      const snapshot = await this.buildSnapshot({
        sessionId,
        activeProject,
        reusedExistingSession: Boolean(this.db.getSession(sessionId)?.openCount),
        refresh: false,
        host,
        reason: payload.message,
        error: payload,
      });
      return { isError: true, error: payload, snapshot };
    }
  }

  async listJobs(input: {
    projectId?: string;
    sessionId?: string;
    jobId?: string;
    status?: JobStatus;
    cursor?: string;
    limit?: number;
  }): Promise<ListJobsOperationOutcome> {
    const sessionId = normalizeSessionId(input.sessionId);
    const resolvedProjectId = this.resolveTargetProjectId(input.projectId, sessionId);

    try {
      if (!resolvedProjectId) {
        throw new HubError({
          code: HUB_ERROR_CODES.PROJECT_REQUIRED,
          message: "尚未确认当前项目，无法查询任务列表。",
          retryable: false,
          possibleCharge: false,
          nextAction: "请先选择项目或传入有效的 projectId。",
        });
      }
      const result = this.workerEngine.queryJobs({
        projectId: resolvedProjectId,
        jobId: input.jobId,
        status: input.status,
        cursor: input.cursor,
        limit: input.limit,
      });
      return { isError: false, result };
    } catch (error) {
      return { isError: true, error: this.toErrorPayload(error) };
    }
  }

  async listArtifacts(input: {
    projectId?: string;
    sessionId?: string;
    jobId?: string;
    cursor?: string;
    limit?: number;
  }): Promise<ListArtifactsOperationOutcome> {
    const sessionId = normalizeSessionId(input.sessionId);
    const resolvedProjectId = this.resolveTargetProjectId(input.projectId, sessionId);

    try {
      if (!resolvedProjectId) {
        throw new HubError({
          code: HUB_ERROR_CODES.PROJECT_REQUIRED,
          message: "尚未确认当前项目，无法查询任务产物清单。",
          retryable: false,
          possibleCharge: false,
          nextAction: "请先选择项目或传入有效的 projectId。",
        });
      }
      const result = this.workerEngine.queryArtifacts({
        projectId: resolvedProjectId,
        jobId: input.jobId,
        cursor: input.cursor,
        limit: input.limit,
      });
      return { isError: false, result };
    } catch (error) {
      return { isError: true, error: this.toErrorPayload(error) };
    }
  }

  private resolveTargetProjectId(explicitProjectId: string | undefined, sessionId: string): string | null {
    if (explicitProjectId?.trim()) {
      return explicitProjectId.trim();
    }
    const session = this.db.getSession(sessionId);
    return session?.activeProjectId ?? null;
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

  lines.push("");
  lines.push(
    `预算与执行边界：${snapshot.policy.autonomousModeLabel}（策略 v${snapshot.policy.policyVersion} · 绑定账号：${
      snapshot.policy.accountAlias ?? "未绑定"
    } · 待核准提案：${snapshot.policy.pendingProposals.length} 条） · 额外付费已关闭 · 禁止回退付费 API · 对外提交次数：${
      snapshot.tasks.externalSubmissionCount
    }`,
  );
  lines.push(`任务状态：${snapshot.tasks.notice}`);
  if (snapshot.tasks.recentJobs.length > 0) {
    lines.push("最近任务摘要：");
    for (const job of snapshot.tasks.recentJobs.slice(0, 3)) {
      lines.push(
        `- ${job.jobId} [${job.statusLabel}]（${job.completedSteps}/${job.totalSteps} 步 · 模拟产物 ${job.artifacts.length} 项${
          job.blockedCode ? ` · 拦截 [${job.blockedCode}]: ${job.blockedReason}` : ""
        }）`,
      );
    }
  }

  return lines.join("\n");
}

export function formatSubmitResultAsText(outcome: SubmitJobOperationOutcome): string {
  if (outcome.isError || !outcome.result) {
    const err = outcome.error;
    return `任务提交失败 [${err?.code ?? "INTERNAL_ERROR"}]：${err?.message ?? "未知错误"}（可能扣费：${
      err?.possibleCharge ? "是" : "否"
    }；下一步：${err?.nextAction ?? "请检查参数后重试。"}）`;
  }

  const { job, idempotentReplay, message, budgetSummary } = outcome.result;
  const lines: string[] = [];
  lines.push(
    `模拟任务 ${job.jobId}（项目「${job.projectAlias}」 · 状态：${job.statusLabel}${
      idempotentReplay ? " · 幂等重放（零重复派发）" : ""
    } · 策略 v${job.effectivePolicyVersion}）`,
  );
  lines.push(message);
  lines.push(
    `安全审计：模式=${job.safetyAudit.executionMode} · 真实外部调用=${job.safetyAudit.externalRealCalls} · 付费 API 回退=${job.safetyAudit.paidApiFallbacks} · 自动充值=${job.safetyAudit.autoTopups} · 未授权跨池补扣=${job.safetyAudit.unauthorizedPoolCharges}`,
  );
  lines.push("步骤进展：");
  for (const step of job.steps) {
    lines.push(
      `- [${step.statusLabel}] ${step.stepId} · ${step.title}（${step.platform} / ${step.actionLabel}）${
        step.blockedCode ? ` — [${step.blockedCode}] ${step.blockedReason}` : ""
      }`,
    );
  }
  if (job.artifacts.length > 0) {
    lines.push(`已生成模拟产物（${job.artifacts.length} 项）：`);
    for (const art of job.artifacts) {
      lines.push(`- ${art.title}：${art.relativePath}（SHA-256 ${art.sha256.slice(0, 12)} · ${art.verificationStatus}）`);
    }
  }
  const configuredBudgets = budgetSummary.filter((b) => b.configured);
  if (configuredBudgets.length > 0) {
    lines.push("当前联动预算占用（已用 / 在途预留 / 可再分配）：");
    for (const b of configuredBudgets) {
      lines.push(
        `- ${b.platformLabel} · ${b.unitLabel}：账号已用 ${b.accountUsedDisplay} / 预留 ${b.accountReservedDisplay} / 可再分配 ${b.allocatableDisplay}`,
      );
    }
  }
  return lines.join("\n");
}

export function formatJobsResultAsText(outcome: ListJobsOperationOutcome): string {
  if (outcome.isError || !outcome.result) {
    const err = outcome.error;
    return `任务查询失败 [${err?.code ?? "INTERNAL_ERROR"}]：${err?.message ?? "未知错误"}（下一步：${
      err?.nextAction ?? "请检查项目与 jobId 后重试。"
    }）`;
  }

  const r = outcome.result;
  const lines: string[] = [];
  lines.push(`项目「${r.projectAlias}」任务清单（共 ${r.totalCount} 项，本次返回 ${r.jobs.length} 项）`);
  if (r.jobs.length === 0) {
    lines.push("暂无任务记录。");
  }
  for (const job of r.jobs) {
    lines.push(
      `- ${job.jobId} [${job.statusLabel}] ${job.goal}（进度 ${job.completedSteps}/${job.totalSteps} · 账本流水 ${job.ledgerEntries.length} 条 · 模拟产物 ${job.artifacts.length} 项）`,
    );
    if (job.blockedCode) {
      lines.push(`  拦截原因 [${job.blockedCode}]：${job.blockedReason ?? ""}`);
    }
  }
  if (r.nextCursor) {
    lines.push(`下一页游标：${r.nextCursor}`);
  }
  return lines.join("\n");
}

export function formatArtifactsResultAsText(outcome: ListArtifactsOperationOutcome): string {
  if (outcome.isError || !outcome.result) {
    const err = outcome.error;
    return `产物查询失败 [${err?.code ?? "INTERNAL_ERROR"}]：${err?.message ?? "未知错误"}（下一步：${
      err?.nextAction ?? "请核对项目与任务编号后重试。"
    }）`;
  }

  const r = outcome.result;
  const lines: string[] = [];
  lines.push(
    `项目「${r.projectAlias}」${r.jobId ? `任务 ${r.jobId} ` : ""}模拟产物清单（共 ${r.totalCount} 项，本次返回 ${r.artifacts.length} 项）`,
  );
  if (r.artifacts.length === 0) {
    lines.push("暂无产物记录。");
  }
  for (const art of r.artifacts) {
    lines.push(
      `- [${art.platform}] ${art.title} · ${art.relativePath}（${art.sizeBytes} B · SHA-256 ${art.sha256.slice(0, 12)} · ${art.verificationNote}）`,
    );
  }
  if (r.nextCursor) {
    lines.push(`下一页游标：${r.nextCursor}`);
  }
  return lines.join("\n");
}

export function formatPolicyResultAsText(outcome: PolicyOperationOutcome): string {
  if (outcome.isError || !outcome.result) {
    const err = outcome.error;
    return `策略操作失败 [${err?.code ?? "INTERNAL_ERROR"}]：${err?.message ?? "未知错误"}（下一步：${
      err?.nextAction ?? "请检查参数后重试。"
    }）`;
  }

  const r = outcome.result;
  const lines: string[] = [];
  lines.push(
    `项目「${r.projectAlias}」策略操作（${r.action} · ${r.status} · 策略版本 v${r.policyVersion} · 已生效：${
      r.applied ? "是" : "否"
    }）`,
  );
  lines.push(r.message);
  lines.push(
    `绑定账号：${r.policy.accountAlias ?? "未绑定"} · 时区周期：${r.policy.timeZone}（${
      r.policy.cycleType === "daily" ? "按日" : "按月"
    } ${r.policy.cycleKey}） · 输出范围：${r.policy.outputDirScope}`,
  );
  lines.push(
    `已授权平台：${r.policy.allowedPlatforms.join("、") || "无"} · 已授权目录：${
      r.policy.allowedInputDirs.length
    } 个 · 已核准脚本：${r.policy.approvedScripts.length} 个`,
  );

  if (r.proposal) {
    lines.push(
      `待本人核准提案：${r.proposal.proposalId}（基于策略 v${r.proposal.basePolicyVersion}，有效期至 ${r.proposal.expiresAt}；仅可在右侧栏由本人确认生效）`,
    );
  }

  if (r.diffs.length > 0) {
    lines.push("变更差异：");
    for (const diff of r.diffs) {
      lines.push(
        `- [${diff.riskLevel === "widening" ? "放宽/需本人确认" : "收紧"}] ${diff.label}：${diff.before} -> ${diff.after}`,
      );
    }
  }

  return lines.join("\n");
}

export function formatConfirmPolicyResultAsText(outcome: ConfirmPolicyOperationOutcome): string {
  if (outcome.isError || !outcome.result) {
    const err = outcome.error;
    return `策略核准操作失败 [${err?.code ?? "INTERNAL_ERROR"}]：${err?.message ?? "未知错误"}（下一步：${
      err?.nextAction ?? "请刷新右侧栏重新核对。"
    }）`;
  }
  const r = outcome.result;
  return [
    `项目「${r.projectAlias}」本人核准结果（提案 ${r.proposal.proposalId} · 决定：${
      r.decision === "approve" ? "确认生效" : "拒绝作废"
    } · 策略版本 v${r.policyVersion}）`,
    r.message,
  ].join("\n");
}

export function formatPlanPreviewAsText(outcome: PlanOperationOutcome): string {
  if (outcome.isError || !outcome.plan) {
    const err = outcome.error;
    return `零消费任务预检失败 [${err?.code ?? "INTERNAL_ERROR"}]：${err?.message ?? "未知错误"}（下一步：${
      err?.nextAction ?? "请核对输入参数后重试。"
    }）`;
  }

  const plan = outcome.plan;
  const lines: string[] = [];
  lines.push(
    `零消费任务预检 ${plan.planId}（项目「${plan.projectAlias}」 · 策略 v${plan.policyVersion} · 可否派发：${
      plan.canDispatch ? "可派发" : "已拦截（仅草稿）"
    }）`,
  );
  lines.push(`目标：${plan.goal}`);
  lines.push(`输出目录：${plan.outputDir} · 零消费审计：已建任务 0 · 预算预留 0 · 外部生成/上传/开机 0`);
  lines.push(`步骤拓扑顺序（DAG）：${plan.topologicalOrder.join(" -> ")}`);

  if (plan.costSummaryByUnit.length > 0) {
    lines.push("各平台独立单位上界核算（绝不跨单位换算）：");
    for (const unit of plan.costSummaryByUnit) {
      lines.push(
        `- ${unit.platformLabel} · ${unit.unitLabel}：预估上界 ${unit.estimatedUpperBoundDisplay} · 可再分配 ${unit.effectiveAllocatableDisplay} · 状态：${
          unit.withinBudget ? "预算内" : unit.unknownCost ? "费用上界未知" : `超限（缺口 ${unit.shortfallDisplay}）`
        }`,
      );
    }
  }

  if (plan.unknownItems.length > 0) {
    lines.push("未知项（COST_UNKNOWN）：");
    for (const item of plan.unknownItems) {
      lines.push(`- ${item}`);
    }
  }

  if (plan.blockers.length > 0) {
    lines.push("阻塞原因：");
    for (const blocker of plan.blockers) {
      lines.push(
        `- [${blocker.code}]${blocker.stepId ? `(${blocker.stepId})` : ""} ${blocker.message}（建议：${blocker.nextAction}）`,
      );
    }
  }

  lines.push("停止条件：");
  for (const cond of plan.stopConditions) {
    lines.push(`- ${cond}`);
  }

  return lines.join("\n");
}
