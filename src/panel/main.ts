import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
  type McpUiHostContext,
} from "@modelcontextprotocol/ext-apps";
import type {
  AiStudioDraftDetail,
  CleanupExecuteResult,
  CleanupPreviewResult,
  DiagnosticsExportResult,
  GlobalDraftDetail,
  HubSnapshot,
  HubTabId,
  LifecyclePreflightResult,
  PlanAction,
  PlatformId,
} from "../shared/types.js";
import {
  TAB_LABELS,
  applyGlobalDraftDetailToForm,
  createInitialPolicyFormDraft,
  createInitialViewState,
  getNextTabByKey,
  isHubSnapshot,
  renderHubMarkup,
  resetAiStudioDraftEditor,
  resetDiagnosticsUiState,
  resetGlobalDraftForm,
  type PanelViewState,
  type PolicyFormDraft,
} from "./state.js";

const ACTIVE_POLL_INTERVAL_MS = 4000;
const IDLE_POLL_INTERVAL_MS = 15000;

const rootElNode = document.getElementById("app");
if (!rootElNode) {
  throw new Error("AI Hub root element #app not found");
}
const rootEl: HTMLElement = rootElNode;

const state: PanelViewState = createInitialViewState();
const app = new App({ name: "ai-hub-panel", version: "0.1.0" }, {});

let pollTimer: number | null = null;
let hasReceivedInitialSnapshot = false;

function applyHostContext(ctx: McpUiHostContext | undefined): void {
  if (!ctx) {
    return;
  }
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
    document.documentElement.setAttribute("data-theme", ctx.theme);
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
}

function captureFocusSelector(): string | null {
  const active = document.activeElement as HTMLElement | null;
  if (!active || !rootEl.contains(active)) {
    return null;
  }
  if (active.id) {
    return `#${CSS.escape(active.id)}`;
  }
  const policyField = active.dataset.policyField;
  if (policyField) {
    return `[data-policy-field="${CSS.escape(policyField)}"]`;
  }
  const action = active.dataset.action;
  const projectId = active.dataset.projectId;
  if (action === "select-project" && projectId) {
    return `[data-action="select-project"][data-project-id="${CSS.escape(projectId)}"]`;
  }
  const proposalId = active.dataset.proposalId;
  if (action && proposalId) {
    return `[data-action="${CSS.escape(action)}"][data-proposal-id="${CSS.escape(proposalId)}"]`;
  }
  const draftId = active.dataset.draftId;
  if (action === "aistudio-reopen-draft" && draftId) {
    return `[data-action="aistudio-reopen-draft"][data-draft-id="${CSS.escape(draftId)}"]`;
  }
  const handoffImportRef = active.dataset.handoffImportRef;
  if (handoffImportRef) {
    return `[data-handoff-import-ref="${CSS.escape(handoffImportRef)}"]`;
  }
  const handoffRef = active.dataset.handoffRef;
  if (action && handoffRef) {
    return `[data-action="${CSS.escape(action)}"][data-handoff-ref="${CSS.escape(handoffRef)}"]`;
  }
  const jobId = active.dataset.jobId;
  const runtimeId = active.dataset.runtimeId;
  if (action && runtimeId) {
    return `[data-action="${CSS.escape(action)}"][data-runtime-id="${CSS.escape(runtimeId)}"]`;
  }
  const stepId = active.dataset.stepId;
  const artifactId = active.dataset.artifactId;
  if (action && jobId && artifactId) {
    return `[data-action="${CSS.escape(action)}"][data-job-id="${CSS.escape(
      jobId,
    )}"][data-artifact-id="${CSS.escape(artifactId)}"]`;
  }
  if (action && jobId && stepId) {
    return `[data-action="${CSS.escape(action)}"][data-job-id="${CSS.escape(
      jobId,
    )}"][data-step-id="${CSS.escape(stepId)}"]`;
  }
  if (action && jobId) {
    return `[data-action="${CSS.escape(action)}"][data-job-id="${CSS.escape(jobId)}"]`;
  }
  const planId = active.dataset.planId;
  if (action && planId) {
    return `[data-action="${CSS.escape(action)}"][data-plan-id="${CSS.escape(planId)}"]`;
  }
  if (action) {
    return `[data-action="${CSS.escape(action)}"]`;
  }
  return null;
}

function render(preserveFocusSelector?: string | null): void {
  const focusSelector =
    preserveFocusSelector !== undefined ? preserveFocusSelector : captureFocusSelector();
  rootEl.innerHTML = renderHubMarkup(state);
  if (focusSelector) {
    const target = rootEl.querySelector<HTMLElement>(focusSelector);
    if (target && !target.hasAttribute("disabled")) {
      target.focus({ preventScroll: true });
    }
  }
}

function hydratePolicyFormFromSnapshot(snapshot: HubSnapshot): void {
  const p = snapshot.policy;
  const draft = createInitialPolicyFormDraft();
  draft.accountAlias = p.accountAlias ?? "";
  draft.outputDirScope = p.outputDirScope || "AIHub/outputs";
  draft.allowColab = p.allowedPlatforms.includes("colab");
  draft.allowFlow = p.allowedPlatforms.includes("flow");
  draft.allowAiStudio = p.allowedPlatforms.includes("aistudio");
  draft.colabConcurrency =
    p.colabMaxConcurrentRuntimes !== null ? String(p.colabMaxConcurrentRuntimes) : "";
  const allowedHw = p.colabAllowedHardware ?? [];
  draft.colabHwCpu = allowedHw.includes("cpu");
  draft.colabHwT4 = allowedHw.includes("t4");
  draft.colabHwL4 = allowedHw.includes("l4");
  draft.colabWindowsVerified = Boolean(p.colabWindowsExecutionVerified);
  draft.flowPoolDaily = p.flowAllowedCreditPools.includes("daily_flow_credits");
  draft.flowPoolMonthly = p.flowAllowedCreditPools.includes("monthly_flow_credits");

  const byKey = new Map(p.budgets.map((b) => [`${b.platform}:${b.unitKey}`, b]));
  const numStr = (minor: number | null | undefined, scale: number): string => {
    if (minor === null || minor === undefined) return "";
    return String(scale === 1 ? minor : minor / scale);
  };

  const cu = byKey.get("colab:cu");
  if (cu) {
    draft.colabCuAccount = numStr(cu.accountCycleLimitMinor, cu.scale);
    draft.colabCuProject = numStr(cu.projectLimitMinor, cu.scale);
    draft.colabCuTask = numStr(cu.taskLimitMinor, cu.scale);
    draft.colabCuMargin = cu.safetyMarginMinor > 0 ? numStr(cu.safetyMarginMinor, cu.scale) : "";
  }
  const dur = byKey.get("colab:duration_minutes");
  if (dur) {
    draft.colabDurationTask = numStr(dur.taskLimitMinor, dur.scale);
  }
  const fc = byKey.get("flow:flow_credits");
  if (fc) {
    draft.flowCreditsAccount = numStr(fc.accountCycleLimitMinor, fc.scale);
    draft.flowCreditsProject = numStr(fc.projectLimitMinor, fc.scale);
    draft.flowCreditsTask = numStr(fc.taskLimitMinor, fc.scale);
    draft.flowCreditsMargin = fc.safetyMarginMinor > 0 ? numStr(fc.safetyMarginMinor, fc.scale) : "";
  }
  const img = byKey.get("flow:image_count");
  if (img) {
    draft.flowImagesTask = numStr(img.taskLimitMinor, img.scale);
  }
  const vid = byKey.get("flow:video_count");
  if (vid) {
    draft.flowVideosTask = numStr(vid.taskLimitMinor, vid.scale);
  }
  const aiBudget = p.budgets.find((b) => b.platform === "aistudio");
  if (aiBudget && aiBudget.unitKey.startsWith("model:")) {
    draft.aistudioModelId = aiBudget.unitKey.slice("model:".length);
    draft.aistudioAccountLimit = numStr(aiBudget.accountCycleLimitMinor, aiBudget.scale);
    draft.aistudioTaskLimit = numStr(aiBudget.taskLimitMinor, aiBudget.scale);
  }

  state.policyForm = draft;
}

function parseOptionalNonNegNumber(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!trimmed) {
    return undefined;
  }
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num < 0) {
    throw new Error(`非法数值输入：「${trimmed}」，请输入非负数字。`);
  }
  return num;
}

function buildPolicyChangesFromForm(draft: PolicyFormDraft): Record<string, unknown> {
  const changes: Record<string, unknown> = {};

  if (draft.accountAlias.trim()) {
    changes.accountAlias = draft.accountAlias.trim();
  }
  if (draft.outputDirScope.trim()) {
    changes.outputDirScope = draft.outputDirScope.trim();
  }

  const allowedPlatforms: PlatformId[] = [];
  const allowedActions: PlanAction[] = [];
  if (draft.allowColab) {
    allowedPlatforms.push("colab");
    allowedActions.push("colab:inspect", "colab:run_script");
  }
  if (draft.allowFlow) {
    allowedPlatforms.push("flow");
    allowedActions.push("flow:generate_image", "flow:generate_video");
  }
  if (draft.allowAiStudio) {
    allowedPlatforms.push("aistudio");
    allowedActions.push("aistudio:analyze");
  }
  changes.allowedPlatforms = allowedPlatforms;
  changes.allowedActions = allowedActions;

  const colabCu: Record<string, number> = {};
  const colabCuAcc = parseOptionalNonNegNumber(draft.colabCuAccount);
  const colabCuProj = parseOptionalNonNegNumber(draft.colabCuProject);
  const colabCuTask = parseOptionalNonNegNumber(draft.colabCuTask);
  const colabCuMargin = parseOptionalNonNegNumber(draft.colabCuMargin);
  if (colabCuAcc !== undefined) colabCu.accountCycleLimit = colabCuAcc;
  if (colabCuProj !== undefined) colabCu.projectLimit = colabCuProj;
  if (colabCuTask !== undefined) colabCu.taskLimit = colabCuTask;
  if (colabCuMargin !== undefined) colabCu.safetyMargin = colabCuMargin;

  const colabDurTask = parseOptionalNonNegNumber(draft.colabDurationTask);
  const colabConc = parseOptionalNonNegNumber(draft.colabConcurrency);
  const colabChanges: Record<string, unknown> = {};
  if (Object.keys(colabCu).length > 0) colabChanges.cu = colabCu;
  if (colabDurTask !== undefined) colabChanges.durationMinutes = { taskLimit: colabDurTask };
  if (colabConc !== undefined) colabChanges.maxConcurrentRuntimes = Math.floor(colabConc);
  const selectedHw: Array<"cpu" | "t4" | "l4"> = [];
  if (draft.colabHwCpu) selectedHw.push("cpu");
  if (draft.colabHwT4) selectedHw.push("t4");
  if (draft.colabHwL4) selectedHw.push("l4");
  if (selectedHw.length > 0 || draft.colabWindowsVerified) {
    colabChanges.allowedHardware = selectedHw;
    colabChanges.windowsExecutionVerified = draft.colabWindowsVerified;
  }
  if (Object.keys(colabChanges).length > 0) changes.colab = colabChanges;

  const flowCredits: Record<string, number> = {};
  const fcAcc = parseOptionalNonNegNumber(draft.flowCreditsAccount);
  const fcProj = parseOptionalNonNegNumber(draft.flowCreditsProject);
  const fcTask = parseOptionalNonNegNumber(draft.flowCreditsTask);
  const fcMargin = parseOptionalNonNegNumber(draft.flowCreditsMargin);
  if (fcAcc !== undefined) flowCredits.accountCycleLimit = fcAcc;
  if (fcProj !== undefined) flowCredits.projectLimit = fcProj;
  if (fcTask !== undefined) flowCredits.taskLimit = fcTask;
  if (fcMargin !== undefined) flowCredits.safetyMargin = fcMargin;

  const flowImgTask = parseOptionalNonNegNumber(draft.flowImagesTask);
  const flowVidTask = parseOptionalNonNegNumber(draft.flowVideosTask);
  const flowPools: Array<"daily_flow_credits" | "monthly_flow_credits"> = [];
  if (draft.flowPoolDaily) flowPools.push("daily_flow_credits");
  if (draft.flowPoolMonthly) flowPools.push("monthly_flow_credits");

  const flowChanges: Record<string, unknown> = {};
  if (Object.keys(flowCredits).length > 0) flowChanges.flowCredits = flowCredits;
  if (flowImgTask !== undefined) flowChanges.imageCount = { taskLimit: Math.floor(flowImgTask) };
  if (flowVidTask !== undefined) flowChanges.videoCount = { taskLimit: Math.floor(flowVidTask) };
  if (draft.allowFlow || Object.keys(flowChanges).length > 0) {
    flowChanges.allowedCreditPools = flowPools;
  }
  if (Object.keys(flowChanges).length > 0) changes.flow = flowChanges;

  const aiAcc = parseOptionalNonNegNumber(draft.aistudioAccountLimit);
  const aiTask = parseOptionalNonNegNumber(draft.aistudioTaskLimit);
  const modelId = draft.aistudioModelId.trim();
  if (modelId && (aiAcc !== undefined || aiTask !== undefined)) {
    const modelTier: Record<string, number> = {};
    if (aiAcc !== undefined) modelTier.accountCycleLimit = Math.floor(aiAcc);
    if (aiTask !== undefined) modelTier.taskLimit = Math.floor(aiTask);
    changes.aistudio = {
      modelLimits: {
        [modelId]: modelTier,
      },
    };
  }

  return changes;
}

function needsChallengeTokenHydration(snapshot: HubSnapshot | null): boolean {
  if (!snapshot) return false;
  return snapshot.policy.pendingProposals.some((p) => !p.challengeToken);
}

function applyDraftDetailToEditor(draft: AiStudioDraftDetail): void {
  state.activeDraftDetail = draft;
  state.editingDraftId = draft.draftId;
  state.draftTitleInput = draft.title;
  state.draftModelInput = draft.targetModel;
  state.draftPromptInput = draft.promptText;
  state.draftAttachmentsInput = "";
  state.aiStudioWorkbenchOpen = true;
  state.aiStudioEditorOpen = true;
  state.aiStudioError = null;
}

function ingestSnapshotFromStructuredContent(
  structuredContent: unknown,
  liveMessage?: string,
  syncTabFromServer = false,
): boolean {
  let candidate = structuredContent;
  if (
    candidate &&
    typeof candidate === "object" &&
    "snapshot" in candidate &&
    isHubSnapshot((candidate as { snapshot?: unknown }).snapshot)
  ) {
    candidate = (candidate as { snapshot: unknown }).snapshot;
  }

  if (!isHubSnapshot(candidate)) {
    return false;
  }

  const nextProjectId = candidate.activeProject?.projectId ?? null;
  const projectChanged = nextProjectId !== state.loadedProjectId;
  if (projectChanged) {
    state.loadedProjectId = nextProjectId;
    state.expandedJobId = null;
    state.expandedLogsJobId = null;
    state.earlyStopTargetRuntimeId = null;
    state.earlyStopAckChecked = false;
    state.aiStudioWorkbenchOpen = false;
    state.handoffImportDrafts = {};
    state.handoffImportErrors = {};
    state.copiedHandoffRef = null;
    resetAiStudioDraftEditor(state, candidate.aistudio?.selectedModel ?? "gemini-2.5-pro");
    resetDiagnosticsUiState(state);
  }

  hasReceivedInitialSnapshot = true;
  state.snapshot = candidate;
  state.connectionError = null;
  if (syncTabFromServer) {
    state.activeTab = candidate.session.activeTab;
  }
  if (candidate.projectResolution === "resolved") {
    state.showProjectSwitcher = false;
  }
  if (liveMessage !== undefined) {
    state.liveMessage = liveMessage;
  }

  // If the server remembers an open active draft for this project (e.g. after panel reopen), hydrate it.
  const serverActiveDraftId = candidate.aistudio?.activeDraftId ?? null;
  if (
    nextProjectId &&
    serverActiveDraftId &&
    state.activeDraftDetail?.draftId !== serverActiveDraftId &&
    !state.aiStudioEditorOpen &&
    state.canCallServerTools
  ) {
    void callAiStudioDraftTool(
      { action: "get_draft", draftId: serverActiveDraftId },
      { silent: true },
    );
  }

  return true;
}

async function callDiagnosticsTool(
  args: Record<string, unknown>,
  options: { liveMessage?: string; focusAfter?: string | null } = {},
): Promise<void> {
  if (!state.canCallServerTools) {
    return;
  }
  state.busy = true;
  state.diagnosticsError = null;
  render(options.focusAfter);

  let nextFocus = options.focusAfter;
  try {
    const result = await app.callServerTool({
      name: "hub_diagnostics",
      arguments: args,
    });
    const structured = result.structuredContent as
      | {
          action?: string;
          result?: unknown;
          summary?: string;
          error?: { code?: string; message?: string; nextAction?: string };
          snapshot?: unknown;
        }
      | undefined;

    if (structured?.snapshot) {
      ingestSnapshotFromStructuredContent(structured.snapshot);
    }

    if (result.isError || structured?.error) {
      const errMsg = structured?.error?.message ?? "诊断或历史清理操作未通过。";
      const nextAct = structured?.error?.nextAction ? `（${structured.error.nextAction}）` : "";
      state.diagnosticsError = `${errMsg}${nextAct}`;
      state.liveMessage = state.diagnosticsError;
    } else if (structured?.action === "export_diagnostics" && structured.result) {
      state.diagnosticsExport = structured.result as DiagnosticsExportResult;
      state.diagnosticsError = null;
      state.liveMessage = structured.summary ?? options.liveMessage ?? "已导出当前项目脱敏诊断。";
    } else if (structured?.action === "preview_cleanup" && structured.result) {
      const preview = structured.result as CleanupPreviewResult;
      state.cleanupPreview = preview;
      state.lastCleanupResult = null;
      state.diagnosticsError = null;
      state.liveMessage = structured.summary ?? options.liveMessage ?? "已生成安全清理预览。";
      if (preview.hasCleanableItems) {
        nextFocus = "#btn-confirm-cleanup";
      }
    } else if (structured?.action === "execute_cleanup" && structured.result) {
      state.lastCleanupResult = structured.result as CleanupExecuteResult;
      state.cleanupPreview = null;
      state.diagnosticsError = null;
      state.liveMessage = structured.summary ?? options.liveMessage ?? "已完成安全历史清理。";
      nextFocus = state.activeTab === "tasks" ? "#btn-preview-cleanup" : "#btn-budget-preview-cleanup";
    } else if (structured?.action === "lifecycle_preflight" && structured.result) {
      state.lifecyclePreflight = structured.result as LifecyclePreflightResult;
      state.diagnosticsError = null;
      state.liveMessage = structured.summary ?? options.liveMessage ?? "已刷新插件包版本与升级/卸载前安全预检。";
      nextFocus = "#btn-lifecycle-preflight";
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    state.diagnosticsError = `调用诊断/清理工具失败：${msg}`;
    state.liveMessage = state.diagnosticsError;
  } finally {
    state.busy = false;
    render(nextFocus);
  }
}

function submitGlobalDraftForm(): void {
  const title = state.globalDraftTitle.trim();
  const promptText = state.globalDraftPrompt.trim();
  if (!title) {
    state.globalDraftError = "请输入全局草稿标题。";
    state.liveMessage = state.globalDraftError;
    render("#global-draft-title");
    return;
  }
  if (!promptText) {
    state.globalDraftError = "请输入草稿正文内容。";
    state.liveMessage = state.globalDraftError;
    render("#global-draft-prompt");
    return;
  }
  const payload: Record<string, unknown> = {
    action: "save_global_draft",
    title,
    promptText,
    globalPlatform: state.globalDraftPlatform,
    sharedWithAgent: state.globalDraftShared,
  };
  if (state.globalDraftId) {
    payload.draftId = state.globalDraftId;
  }
  void callGlobalDraftTool(payload, { focusAfter: "#btn-global-draft-save" });
}

async function callGlobalDraftTool(
  args: Record<string, unknown>,
  options: { liveMessage?: string; focusAfter?: string | null } = {},
): Promise<void> {
  if (!state.canCallServerTools) {
    return;
  }
  state.busy = true;
  state.globalDraftError = null;
  render(options.focusAfter);
  try {
    const result = await app.callServerTool({
      name: "hub_app_global_draft",
      arguments: args,
    });
    const structured = result.structuredContent as
      | {
          ok?: boolean;
          action?: string;
          summary?: string;
          globalDraft?: GlobalDraftDetail;
          snapshot?: unknown;
          error?: { code?: string; message?: string };
        }
      | undefined;

    if (structured?.snapshot) {
      ingestSnapshotFromStructuredContent(
        structured.snapshot,
        options.liveMessage ?? structured.summary,
        false,
      );
    }

    if (structured?.ok === false) {
      const errText = structured.error?.message ?? structured.summary ?? "全局草稿操作失败。";
      state.globalDraftError = errText;
      state.liveMessage = errText;
    } else if (structured?.action === "save_global_draft" && structured.globalDraft) {
      applyGlobalDraftDetailToForm(state, structured.globalDraft);
      state.liveMessage =
        options.liveMessage ??
        `已保存全局草稿「${structured.globalDraft.title}」（${
          structured.globalDraft.sharedWithAgent ? "已共享给 Agent" : "仅当前会话可见"
        }）。`;
    } else if (structured?.action === "get_global_draft" && structured.globalDraft) {
      applyGlobalDraftDetailToForm(state, structured.globalDraft);
      state.liveMessage =
        options.liveMessage ?? `已打开全局草稿「${structured.globalDraft.title}」。`;
    } else if (structured?.action === "close_global_draft") {
      resetGlobalDraftForm(state);
      state.globalDraftFormOpen = false;
      state.liveMessage = options.liveMessage ?? "已关闭全局草稿。";
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    state.globalDraftError = `全局草稿操作失败：${msg}`;
    state.liveMessage = state.globalDraftError;
  } finally {
    state.busy = false;
    render(options.focusAfter);
  }
}

async function callAiStudioDraftTool(
  args: Record<string, unknown>,
  options: { liveMessage?: string; silent?: boolean; focusAfter?: string | null } = {},
): Promise<void> {
  if (!state.canCallServerTools) {
    return;
  }
  if (!options.silent) {
    state.busy = true;
    state.aiStudioError = null;
    render(options.focusAfter);
  }
  try {
    const result = await app.callServerTool({
      name: "hub_app_aistudio_draft",
      arguments: args,
    });
    const structured = result.structuredContent as
      | {
          ok?: boolean;
          action?: string;
          summary?: string;
          draft?: AiStudioDraftDetail;
          snapshot?: unknown;
          error?: { code?: string; message?: string; nextAction?: string };
        }
      | undefined;

    if (structured?.snapshot) {
      ingestSnapshotFromStructuredContent(
        structured.snapshot,
        options.silent ? undefined : options.liveMessage ?? structured.summary,
        false,
      );
    }

    if (structured?.ok === false) {
      const errText = structured.error?.message ?? structured.summary ?? "草稿操作未通过校验。";
      state.aiStudioError = errText;
      state.liveMessage = errText;
    } else if (structured?.action === "save_draft" && structured.draft) {
      applyDraftDetailToEditor(structured.draft);
      if (!options.silent) {
        state.liveMessage =
          options.liveMessage ??
          `已保存本地草稿「${structured.draft.title}」（外发上传 0，网页运行 0）。`;
      }
    } else if (structured?.action === "get_draft" && structured.draft) {
      applyDraftDetailToEditor(structured.draft);
      if (!options.silent) {
        state.liveMessage =
          options.liveMessage ?? `已找回草稿「${structured.draft.title}」。`;
      }
    } else if (structured?.action === "close_draft") {
      resetAiStudioDraftEditor(state, state.snapshot?.aistudio?.selectedModel ?? "gemini-2.5-pro");
      state.aiStudioWorkbenchOpen = true;
      if (!options.silent) {
        state.liveMessage =
          options.liveMessage ?? "已关闭草稿视图，草稿仍保存在当前项目中可随时找回。";
      }
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    state.aiStudioError = `AI Studio 草稿操作失败：${msg}`;
    if (!options.silent) {
      state.liveMessage = state.aiStudioError;
    }
  } finally {
    if (!options.silent) {
      state.busy = false;
      render(options.focusAfter);
    } else if (state.snapshot) {
      render();
    }
  }
}

function findHandoffPromptText(handoffRef: string): string | null {
  const snap = state.snapshot;
  if (!snap) return null;
  const fromOverview = snap.aistudio?.pendingHandoffs?.find((h) => h.handoffRef === handoffRef);
  if (fromOverview) return fromOverview.promptText;
  for (const job of snap.tasks.recentJobs) {
    for (const step of job.steps) {
      if (step.handoff?.handoffRef === handoffRef) {
        return step.handoff.promptText;
      }
    }
  }
  return null;
}

async function copyPromptToClipboardSafe(handoffRef: string): Promise<boolean> {
  const text = findHandoffPromptText(handoffRef);
  if (!text) return false;
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback to readonly textarea selection below
  }
  const textarea = document.getElementById(
    `handoff-prompt-text-${handoffRef}`,
  ) as HTMLTextAreaElement | null;
  if (textarea) {
    try {
      textarea.focus();
      textarea.select();
      document.execCommand("copy");
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

async function callPublicHandoffTool(
  args: Record<string, unknown>,
  options: { handoffRef: string; focusAfter?: string | null },
): Promise<void> {
  if (!state.canCallServerTools) {
    return;
  }
  state.busy = true;
  delete state.handoffImportErrors[options.handoffRef];
  render(options.focusAfter);
  try {
    const result = await app.callServerTool({
      name: "hub_handoff",
      arguments: args,
    });
    const structured = result.structuredContent as
      | {
          ok?: boolean;
          action?: string;
          summary?: string;
          idempotent?: boolean;
          snapshot?: unknown;
          error?: { code?: string; message?: string; nextAction?: string };
        }
      | undefined;

    if (structured?.snapshot) {
      ingestSnapshotFromStructuredContent(
        structured.snapshot,
        structured.summary,
        false,
      );
    }

    if (result.isError || structured?.ok === false) {
      const errMsg =
        structured?.error?.message ?? structured?.summary ?? "网页结果校验未通过，请修正后重新导入。";
      state.handoffImportErrors[options.handoffRef] = errMsg;
      state.liveMessage = errMsg;
    } else if (structured?.action === "import_result") {
      delete state.handoffImportDrafts[options.handoffRef];
      delete state.handoffImportErrors[options.handoffRef];
      state.liveMessage =
        structured.summary ?? "人工网页接手结果已通过校验并导入，已推进下游步骤。";
    } else if (structured?.action === "cancel_handoff") {
      delete state.handoffImportDrafts[options.handoffRef];
      delete state.handoffImportErrors[options.handoffRef];
      state.liveMessage = structured.summary ?? "已取消待接手任务并释放未提交预留。";
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    state.handoffImportErrors[options.handoffRef] = `网页接手操作失败：${msg}`;
    state.liveMessage = state.handoffImportErrors[options.handoffRef]!;
  } finally {
    state.busy = false;
    render(options.focusAfter);
  }
}

async function callServerToolSafe(
  name: string,
  args: Record<string, unknown>,
  options: { liveMessage?: string; silent?: boolean; syncTab?: boolean; focusAfter?: string | null } = {},
): Promise<void> {
  if (!state.canCallServerTools) {
    return;
  }
  if (!options.silent) {
    state.busy = true;
    render(options.focusAfter);
  }
  try {
    const result = await app.callServerTool({ name, arguments: args });
    const structured = result.structuredContent;

    if (
      name === "hub_app_poll" &&
      structured &&
      typeof structured === "object" &&
      (structured as { changed?: boolean }).changed === false
    ) {
      if (!options.silent) {
        state.busy = false;
        state.liveMessage = options.liveMessage ?? "状态已是最新。";
        render(options.focusAfter);
      }
      return;
    }

    const resultMessage =
      structured &&
      typeof structured === "object" &&
      "result" in structured &&
      structured.result &&
      typeof structured.result === "object" &&
      "message" in structured.result &&
      typeof (structured.result as { message?: unknown }).message === "string"
        ? (structured.result as { message: string }).message
        : undefined;

    const updated = ingestSnapshotFromStructuredContent(
      structured,
      options.silent ? undefined : (resultMessage ?? options.liveMessage),
      options.syncTab ?? false,
    );

    if (!updated && !options.silent) {
      state.connectionError = "服务端返回了无法识别的状态结构，请点击刷新重试。";
    }

    // If a model-visible tool returned pending proposals with redacted challengeToken,
    // immediately hydrate real challengeToken via app-only hub_app_poll.
    if (name !== "hub_app_poll" && needsChallengeTokenHydration(state.snapshot)) {
      const pollRes = await app.callServerTool({
        name: "hub_app_poll",
        arguments: { refresh: true },
      });
      ingestSnapshotFromStructuredContent(pollRes.structuredContent, undefined, false);
    }
  } catch (error) {
    if (!options.silent) {
      const msg = error instanceof Error ? error.message : String(error);
      state.connectionError = `与 AI Hub 本地服务通信失败：${msg}`;
    }
  } finally {
    if (!options.silent) {
      state.busy = false;
      render(options.focusAfter);
    } else if (state.snapshot) {
      render();
    }
  }
}

function scheduleNextPoll(): void {
  if (pollTimer !== null) {
    window.clearTimeout(pollTimer);
  }
  const delay = document.hidden ? IDLE_POLL_INTERVAL_MS : ACTIVE_POLL_INTERVAL_MS;
  pollTimer = window.setTimeout(async () => {
    if (!state.busy && state.canCallServerTools) {
      const sinceVersion = state.snapshot?.stateVersion;
      await callServerToolSafe(
        "hub_app_poll",
        sinceVersion !== undefined ? { sinceVersion } : { refresh: true },
        { silent: true, syncTab: !hasReceivedInitialSnapshot },
      );
    }
    scheduleNextPoll();
  }, delay);
}

async function selectTab(nextTab: HubTabId, focusTabButton: boolean): Promise<void> {
  if (state.activeTab === nextTab) {
    return;
  }
  state.activeTab = nextTab;
  state.liveMessage = `已切换至「${TAB_LABELS[nextTab]}」视图。`;
  render(focusTabButton ? `#tab-${nextTab}` : null);

  if (state.canCallServerTools) {
    try {
      await app.callServerTool({
        name: "hub_app_set_tab",
        arguments: { tab: nextTab },
      });
    } catch {
      // Tab persistence is best-effort; UI remains responsive.
    }
  }
}

async function submitPolicyAction(action: "propose" | "tighten"): Promise<void> {
  try {
    const changes = buildPolicyChangesFromForm(state.policyForm);
    const reason =
      state.policyForm.reason.trim() ||
      (action === "tighten" ? "用户在右侧栏收紧预算或授权上限" : "用户在右侧栏提交授权与预算提案");
    await callServerToolSafe(
      "hub_policy",
      {
        action,
        reason,
        changes,
      },
      {
        liveMessage: action === "tighten" ? "已提交收紧请求。" : "已提交策略变更提案。",
        focusAfter: "#btn-toggle-policy-form",
      },
    );
    if (!state.snapshot?.error) {
      state.showPolicyForm = false;
      render("#btn-toggle-policy-form");
    }
  } catch (error) {
    state.liveMessage = error instanceof Error ? error.message : String(error);
    render("#btn-submit-proposal");
  }
}

// Register event handlers BEFORE app.connect() so no initial notification is missed.
app.ontoolinput = () => {
  if (!state.snapshot) {
    state.liveMessage = "正在加载 AI Hub 项目与平台状态…";
    render(null);
  }
};

app.ontoolresult = (result) => {
  const updated = ingestSnapshotFromStructuredContent(
    result.structuredContent,
    "已同步最新 AI Hub 状态。",
    true,
  );
  if (updated) {
    render();
    if (needsChallengeTokenHydration(state.snapshot) && state.canCallServerTools) {
      void callServerToolSafe("hub_app_poll", { refresh: true }, { silent: true });
    }
  }
};

app.ontoolcancelled = () => {
  state.busy = false;
  state.liveMessage = "当前操作已取消，可点击「刷新状态」重新核对。";
  render();
};

app.onhostcontextchanged = (ctx) => {
  applyHostContext(ctx);
};

// Delegated click / keyboard / input / change / submit handlers
rootEl.addEventListener("click", (event) => {
  const target = (event.target as HTMLElement | null)?.closest<HTMLElement>("[data-action]");
  if (!target) {
    return;
  }
  const action = target.dataset.action;

  if (action === "switch-tab") {
    const tab = target.dataset.tab as HubTabId | undefined;
    if (tab === "overview" || tab === "tasks" || tab === "budget") {
      void selectTab(tab, true);
    }
    return;
  }

  if (action === "toggle-switcher") {
    state.showProjectSwitcher = !state.showProjectSwitcher;
    state.liveMessage = state.showProjectSwitcher ? "已展开项目选择列表。" : "已收起项目选择列表。";
    render("#btn-switch-project");
    return;
  }

  if (action === "refresh") {
    void callServerToolSafe(
      "hub_app_poll",
      { refresh: true },
      { liveMessage: "已手动刷新当前状态快照。", focusAfter: "#btn-refresh" },
    );
    return;
  }

  if (action === "select-project") {
    const projectId = target.dataset.projectId;
    if (projectId) {
      state.showPolicyForm = false;
      state.expandedJobId = null;
      void callServerToolSafe(
        "hub_app_select_project",
        { projectId },
        { liveMessage: "已切换当前项目并隔离展示本项目状态。", focusAfter: "#btn-switch-project" },
      );
    }
    return;
  }

  if (action === "toggle-job-ledger") {
    const jobId = target.dataset.jobId;
    if (jobId) {
      state.expandedJobId = state.expandedJobId === jobId ? null : jobId;
      state.liveMessage =
        state.expandedJobId === jobId
          ? `已展开任务 ${jobId} 的预算账本流水。`
          : `已收起任务 ${jobId} 的预算账本流水。`;
      render(`[data-action="toggle-job-ledger"][data-job-id="${CSS.escape(jobId)}"]`);
    }
    return;
  }

  if (action === "toggle-job-logs") {
    const jobId = target.dataset.jobId;
    if (jobId) {
      state.expandedLogsJobId = state.expandedLogsJobId === jobId ? null : jobId;
      state.liveMessage =
        state.expandedLogsJobId === jobId
          ? `已展开任务 ${jobId} 的步骤与监管日志。`
          : `已收起任务 ${jobId} 的步骤与监管日志。`;
      render(`[data-action="toggle-job-logs"][data-job-id="${CSS.escape(jobId)}"]`);
    }
    return;
  }

  if (action === "pause-project") {
    const verRaw = target.dataset.controlVersion;
    const expectedVersion = verRaw ? Number.parseInt(verRaw, 10) : 1;
    const projectId = state.snapshot?.activeProject?.projectId ?? "proj";
    void callServerToolSafe(
      "hub_control",
      {
        action: "pause_project",
        source: "panel",
        expectedVersion,
        commandId: `panel-pause-project-${projectId}-v${expectedVersion}`,
        reason: "用户在右侧栏总览页暂停本项目新派发",
      },
      {
        liveMessage: "已暂停本项目新派发（已在途步骤将继续受监管回收与结算）。",
        focusAfter: "#btn-resume-project",
      },
    );
    return;
  }

  if (action === "resume-project") {
    const verRaw = target.dataset.controlVersion;
    const expectedVersion = verRaw ? Number.parseInt(verRaw, 10) : 1;
    const projectId = state.snapshot?.activeProject?.projectId ?? "proj";
    void callServerToolSafe(
      "hub_control",
      {
        action: "resume_project",
        source: "panel",
        expectedVersion,
        commandId: `panel-resume-project-${projectId}-v${expectedVersion}`,
        reason: "用户在右侧栏总览页恢复本项目派发",
      },
      {
        liveMessage: "已恢复本项目派发并触发恢复前完整核验。",
        focusAfter: "#btn-pause-project",
      },
    );
    return;
  }

  if (action === "pause-job") {
    const jobId = target.dataset.jobId;
    const verRaw = target.dataset.controlVersion;
    if (jobId && verRaw) {
      const expectedVersion = Number.parseInt(verRaw, 10);
      void callServerToolSafe(
        "hub_control",
        {
          action: "pause_job",
          source: "panel",
          jobId,
          expectedVersion,
          commandId: `panel-pause-job-${jobId}-v${expectedVersion}`,
          reason: "用户在右侧栏任务页暂停后续步骤派发",
        },
        {
          liveMessage: `已暂停任务 ${jobId} 的后续步骤派发（已在途步骤将继续监管与结算）。`,
          focusAfter: `[data-testid="btn-resume-job-${CSS.escape(jobId)}"]`,
        },
      );
    }
    return;
  }

  if (action === "resume-job") {
    const jobId = target.dataset.jobId;
    const verRaw = target.dataset.controlVersion;
    if (jobId && verRaw) {
      const expectedVersion = Number.parseInt(verRaw, 10);
      void callServerToolSafe(
        "hub_control",
        {
          action: "resume_job",
          source: "panel",
          jobId,
          expectedVersion,
          commandId: `panel-resume-job-${jobId}-v${expectedVersion}`,
          reason: "用户在右侧栏任务页恢复任务并触发恢复前完整核验",
        },
        {
          liveMessage: `已触发任务 ${jobId} 恢复前完整核验。`,
          focusAfter: "#tab-tasks",
        },
      );
    }
    return;
  }

  if (action === "cancel-job") {
    const jobId = target.dataset.jobId;
    const verRaw = target.dataset.controlVersion;
    if (jobId && verRaw) {
      const expectedVersion = Number.parseInt(verRaw, 10);
      void callServerToolSafe(
        "hub_control",
        {
          action: "cancel_job",
          source: "panel",
          jobId,
          expectedVersion,
          commandId: `panel-cancel-job-${jobId}-v${expectedVersion}`,
          reason: "用户在右侧栏任务页取消任务",
        },
        {
          liveMessage: `已向任务 ${jobId} 发起取消指令。`,
          focusAfter: "#tab-tasks",
        },
      );
    }
    return;
  }

  if (action === "open-early-stop") {
    const runtimeId = target.dataset.runtimeId;
    if (runtimeId) {
      state.earlyStopTargetRuntimeId = runtimeId;
      state.earlyStopAckChecked = false;
      state.liveMessage = `请核对目标自建实例 ${runtimeId} 与未保存文件风险后再确认提前停止。`;
      render(`#ack-early-stop-${CSS.escape(runtimeId)}`);
    }
    return;
  }

  if (action === "cancel-early-stop") {
    state.earlyStopTargetRuntimeId = null;
    state.earlyStopAckChecked = false;
    state.liveMessage = "已取消提前停止自建实例。";
    render("#tab-tasks");
    return;
  }

  if (action === "confirm-early-stop") {
    const jobId = target.dataset.jobId;
    const runtimeId = target.dataset.runtimeId;
    const verRaw = target.dataset.controlVersion;
    if (jobId && runtimeId && verRaw && state.earlyStopAckChecked) {
      const expectedVersion = Number.parseInt(verRaw, 10);
      state.earlyStopTargetRuntimeId = null;
      state.earlyStopAckChecked = false;
      void callServerToolSafe(
        "hub_control",
        {
          action: "early_stop_runtime",
          source: "panel",
          jobId,
          runtimeId,
          expectedVersion,
          confirmedTargetRuntimeId: runtimeId,
          confirmUnsavedDataLoss: true,
          commandId: `panel-early-stop-${runtimeId}-v${expectedVersion}`,
          reason: "用户在右侧栏核对目标与未保存文件风险后确认手动提前停止自建实例",
        },
        {
          liveMessage: `已确认并执行手动提前停止自建实例 ${runtimeId}。`,
          focusAfter: "#tab-tasks",
        },
      );
    }
    return;
  }

  if (action === "control-reconcile") {
    const jobId = target.dataset.jobId;
    const stepId = target.dataset.stepId;
    if (jobId) {
      void callServerToolSafe(
        "hub_control",
        {
          action: "reconcile",
          source: "panel",
          jobId,
          ...(stepId ? { stepId } : {}),
          reason: "用户在右侧栏触发原远端任务核对与恢复",
        },
        {
          liveMessage: `已核对任务 ${jobId} 的原远端状态。`,
          focusAfter: state.activeTab === "overview" ? "#tab-overview" : "#tab-tasks",
        },
      );
    }
    return;
  }

  if (action === "control-retry-unsubmitted") {
    const jobId = target.dataset.jobId;
    const stepId = target.dataset.stepId;
    if (jobId && stepId) {
      void callServerToolSafe(
        "hub_control",
        {
          action: "retry_unsubmitted",
          source: "panel",
          jobId,
          stepId,
          reason: "用户在右侧栏安全重试远端证实未受理的步骤",
        },
        {
          liveMessage: `已触发步骤 ${stepId} 的安全重试。`,
          focusAfter: "#tab-tasks",
        },
      );
    }
    return;
  }

  if (action === "control-redownload-artifact") {
    const jobId = target.dataset.jobId;
    const stepId = target.dataset.stepId;
    const artifactId = target.dataset.artifactId;
    if (jobId) {
      void callServerToolSafe(
        "hub_control",
        {
          action: "redownload_artifact",
          source: "panel",
          jobId,
          ...(stepId ? { stepId } : {}),
          ...(artifactId ? { artifactId } : {}),
          reason: "用户在右侧栏按原远端引用补下载产物（零重新生成）",
        },
        {
          liveMessage: `已触发任务 ${jobId} 的原产物安全补下载。`,
          focusAfter: state.activeTab === "overview" ? "#tab-overview" : "#tab-tasks",
        },
      );
    }
    return;
  }

  if (action === "submit-plan") {
    const planId = target.dataset.planId;
    const policyVersionRaw = target.dataset.policyVersion;
    const overallMode = target.dataset.overallMode;
    const mayCharge = target.dataset.mayCharge === "true";
    if (planId) {
      const policyVersion =
        policyVersionRaw !== undefined ? Number.parseInt(policyVersionRaw, 10) : undefined;
      const requestKey = `panel-run-${planId}-v${policyVersion ?? 0}`;
      const planTruth = state.snapshot?.policy.recentPlans.find((p) => p.planId === planId)?.executionTruth;
      const modeLabel =
        overallMode === "real_exec"
          ? "真实执行计划"
          : overallMode === "mixed"
            ? "混合渠道计划"
            : overallMode === "web_handoff"
              ? "网页人工接手计划"
              : overallMode === "readonly_only"
                ? "只读检查计划"
                : overallMode === "draft_only"
                  ? "本地草稿计划"
                  : planTruth?.overallLabel ?? "模拟任务";
      const chargeNote =
        mayCharge || planTruth?.mayIncurRealCharge ? "（可能产生真实扣用）" : "（零真实扣用）";
      state.activeTab = "tasks";
      void callServerToolSafe(
        "hub_submit",
        {
          planId,
          ...(policyVersion !== undefined && Number.isFinite(policyVersion) ? { policyVersion } : {}),
          requestKey,
        },
        {
          liveMessage: `已提交${modeLabel}${chargeNote}（计划 ${planId}）。`,
          focusAfter: "#tab-tasks",
        },
      );
    }
    return;
  }

  if (action === "toggle-policy-form") {
    state.showPolicyForm = !state.showPolicyForm;
    if (state.showPolicyForm && state.snapshot) {
      hydratePolicyFormFromSnapshot(state.snapshot);
    }
    state.liveMessage = state.showPolicyForm ? "已展开授权与预算调整表单。" : "已收起授权与预算调整表单。";
    render("#btn-toggle-policy-form");
    return;
  }

  if (action === "revoke-policy") {
    void callServerToolSafe(
      "hub_policy",
      {
        action: "revoke",
        reason: "用户在右侧栏一键撤销本项目全部授权",
      },
      {
        liveMessage: "已撤销本项目授权，策略版本已更新。",
        focusAfter: "#btn-revoke-policy",
      },
    );
    return;
  }

  if (action === "confirm-proposal") {
    const proposalId = target.dataset.proposalId;
    const baseVersionRaw = target.dataset.baseVersion;
    const challengeToken = target.dataset.challengeToken;
    if (proposalId && baseVersionRaw !== undefined && challengeToken) {
      void callServerToolSafe(
        "hub_app_confirm_policy",
        {
          proposalId,
          basePolicyVersion: Number.parseInt(baseVersionRaw, 10),
          challengeToken,
          decision: "approve",
        },
        {
          liveMessage: `本人已核对并确认生效提案 ${proposalId}。`,
          focusAfter: "#tab-budget",
        },
      );
    }
    return;
  }

  if (action === "reject-proposal") {
    const proposalId = target.dataset.proposalId;
    const baseVersionRaw = target.dataset.baseVersion;
    if (proposalId && baseVersionRaw !== undefined) {
      void callServerToolSafe(
        "hub_app_confirm_policy",
        {
          proposalId,
          basePolicyVersion: Number.parseInt(baseVersionRaw, 10),
          decision: "reject",
        },
        {
          liveMessage: `已拒绝并作废提案 ${proposalId}。`,
          focusAfter: "#tab-budget",
        },
      );
    }
    return;
  }

  if (action === "submit-tighten") {
    void submitPolicyAction("tighten");
    return;
  }

  if (action === "remove-allowed-dir") {
    const dirId = target.dataset.dirId;
    if (dirId) {
      void callServerToolSafe(
        "hub_policy",
        {
          action: "tighten",
          reason: "用户在右侧栏移除允许外发目录",
          changes: { removeAllowedInputDirIds: [dirId] },
        },
        {
          liveMessage: "已立即移除指定允许外发目录。",
          focusAfter: "#tab-budget",
        },
      );
    }
    return;
  }

  if (action === "remove-approved-script") {
    const scriptId = target.dataset.scriptId;
    if (scriptId) {
      void callServerToolSafe(
        "hub_policy",
        {
          action: "tighten",
          reason: "用户在右侧栏移除已核准脚本模板",
          changes: { removeApprovedScriptIds: [scriptId] },
        },
        {
          liveMessage: "已立即移除指定脚本模板授权。",
          focusAfter: "#tab-budget",
        },
      );
    }
    return;
  }

  if (action === "global-draft-new") {
    resetGlobalDraftForm(state);
    state.globalDraftFormOpen = true;
    state.liveMessage = "已打开全局草稿编辑区（无需创建项目，默认仅当前会话可见）。";
    render("#global-draft-title");
    return;
  }

  if (action === "global-draft-cancel") {
    state.globalDraftFormOpen = false;
    state.globalDraftError = null;
    state.liveMessage = "已收起全局草稿编辑区。";
    render("#btn-global-draft-new");
    return;
  }

  if (action === "global-draft-open") {
    const draftId = target.dataset.draftId;
    if (draftId) {
      void callGlobalDraftTool(
        { action: "get_global_draft", draftId },
        { focusAfter: "#global-draft-title" },
      );
    }
    return;
  }

  if (action === "global-draft-save") {
    submitGlobalDraftForm();
    return;
  }

  if (action === "global-draft-close") {
    const draftId = target.dataset.draftId;
    if (draftId) {
      void callGlobalDraftTool(
        { action: "close_global_draft", draftId },
        { focusAfter: "#btn-global-draft-new" },
      );
    }
    return;
  }

  if (action === "aistudio-new-draft") {
    resetAiStudioDraftEditor(state, state.snapshot?.aistudio?.selectedModel ?? "gemini-2.5-pro");
    state.aiStudioWorkbenchOpen = true;
    state.aiStudioEditorOpen = true;
    state.liveMessage = "已打开当前项目的 AI Studio 本地草稿编辑区（零上传、零运行）。";
    render("#aistudio-draft-title");
    return;
  }

  if (action === "aistudio-toggle-workbench") {
    const willOpen = !(state.aiStudioWorkbenchOpen || state.aiStudioEditorOpen);
    state.aiStudioWorkbenchOpen = willOpen;
    if (!willOpen) {
      state.aiStudioEditorOpen = false;
    }
    state.liveMessage = willOpen ? "已展开本项目本地草稿区。" : "已收起本地草稿区。";
    render("#btn-aistudio-toggle-drafts");
    return;
  }

  if (action === "aistudio-close-draft") {
    const draftId = state.editingDraftId ?? undefined;
    void callAiStudioDraftTool(
      draftId ? { action: "close_draft", draftId } : { action: "close_draft" },
      {
        liveMessage: "已关闭草稿视图，草稿仍保存在本项目中可随时找回。",
        focusAfter: "#btn-aistudio-toggle-drafts",
      },
    );
    return;
  }

  if (action === "aistudio-reopen-draft") {
    const draftId = target.dataset.draftId;
    if (draftId) {
      void callAiStudioDraftTool(
        { action: "get_draft", draftId },
        { focusAfter: "#aistudio-draft-title" },
      );
    }
    return;
  }

  if (action === "goto-handoff-task") {
    const handoffRef = target.dataset.handoffRef;
    void selectTab("tasks", false).then(() => {
      if (handoffRef) {
        const focusTarget = `#handoff-import-input-${CSS.escape(handoffRef)}`;
        render(focusTarget);
      }
    });
    return;
  }

  if (action === "copy-handoff-prompt") {
    const handoffRef = target.dataset.handoffRef;
    if (handoffRef) {
      const focusSelector = `[data-action="copy-handoff-prompt"][data-handoff-ref="${CSS.escape(
        handoffRef,
      )}"]`;
      void copyPromptToClipboardSafe(handoffRef).then((copied) => {
        state.copiedHandoffRef = handoffRef;
        state.liveMessage = copied
          ? `已复制待接手提示词（凭据 ${handoffRef}），请打开普通 Playground 粘贴运行。`
          : `已选中待接手提示词（凭据 ${handoffRef}），请按 Ctrl+C 复制后打开普通 Playground。`;
        render(focusSelector);
      });
    }
    return;
  }

  if (action === "submit-handoff-import") {
    const handoffRef = target.dataset.handoffRef;
    const jobId = target.dataset.jobId;
    const stepId = target.dataset.stepId;
    if (handoffRef && jobId && stepId) {
      const rawResultText = state.handoffImportDrafts[handoffRef] ?? "";
      void callPublicHandoffTool(
        {
          platform: "aistudio",
          action: "import_result",
          source: "panel",
          handoffRef,
          jobId,
          stepId,
          rawResultText,
        },
        {
          handoffRef,
          focusAfter: `[data-testid="btn-import-handoff-${CSS.escape(stepId)}"]`,
        },
      );
    }
    return;
  }

  if (action === "cancel-handoff") {
    const handoffRef = target.dataset.handoffRef;
    const jobId = target.dataset.jobId;
    const stepId = target.dataset.stepId;
    if (handoffRef && jobId && stepId) {
      void callPublicHandoffTool(
        {
          platform: "aistudio",
          action: "cancel_handoff",
          source: "panel",
          handoffRef,
          jobId,
          stepId,
          reason: "用户在右侧栏取消待接手任务并释放未提交预留",
        },
        {
          handoffRef,
          focusAfter: "#tab-tasks",
        },
      );
    }
    return;
  }

  if (action === "export-diagnostics") {
    void callDiagnosticsTool(
      { action: "export_diagnostics", writeFile: true },
      {
        liveMessage: "正在导出当前项目脱敏排错诊断…",
        focusAfter: state.activeTab === "budget" ? "#btn-export-diagnostics" : "#btn-tasks-export-diagnostics",
      },
    );
    return;
  }

  if (action === "preview-cleanup") {
    void callDiagnosticsTool(
      { action: "preview_cleanup" },
      {
        liveMessage: "正在预览可清理历史范围与受保护清单…",
        focusAfter: state.activeTab === "tasks" ? "#btn-preview-cleanup" : "#btn-budget-preview-cleanup",
      },
    );
    return;
  }

  if (action === "execute-cleanup") {
    const previewToken = target.dataset.previewToken;
    if (previewToken) {
      void callDiagnosticsTool(
        {
          action: "execute_cleanup",
          previewToken,
          confirmCleanup: true,
          reason: "用户在右侧栏预览范围后确认安全清理已完成历史",
        },
        {
          liveMessage: "正在执行安全历史清理（保护活动任务、待对账预留与磁盘素材）…",
          focusAfter: state.activeTab === "tasks" ? "#btn-preview-cleanup" : "#btn-budget-preview-cleanup",
        },
      );
    }
    return;
  }

  if (action === "cancel-cleanup-preview") {
    state.cleanupPreview = null;
    state.diagnosticsError = null;
    state.liveMessage = "已取消历史清理预览，未删除任何记录。";
    render(state.activeTab === "tasks" ? "#btn-preview-cleanup" : "#btn-budget-preview-cleanup");
    return;
  }

  if (action === "lifecycle-preflight") {
    void callDiagnosticsTool(
      { action: "lifecycle_preflight" },
      {
        liveMessage: "正在刷新版本能力矩阵与升级/卸载前安全检查…",
        focusAfter: "#btn-lifecycle-preflight",
      },
    );
    return;
  }

  if (action === "open-link") {
    const url = target.dataset.url;
    if (url && state.canOpenLinks) {
      void app.openLink({ url });
    }
  }
});

rootEl.addEventListener("keydown", (event) => {
  const target = event.target as HTMLElement | null;
  if (!target || target.getAttribute("role") !== "tab") {
    return;
  }
  const nextTab = getNextTabByKey(state.activeTab, event.key);
  if (nextTab) {
    event.preventDefault();
    void selectTab(nextTab, true);
  }
});

rootEl.addEventListener("input", (event) => {
  const target = event.target as HTMLInputElement | HTMLTextAreaElement | null;
  if (!target) {
    return;
  }
  if (target.id === "project-alias-input") {
    state.aliasDraft = target.value;
    return;
  }
  if (target.id === "global-draft-title") {
    state.globalDraftTitle = target.value;
    return;
  }
  if (target.id === "global-draft-prompt") {
    state.globalDraftPrompt = target.value;
    return;
  }
  if (target.id === "aistudio-draft-title") {
    state.draftTitleInput = target.value;
    return;
  }
  if (target.id === "aistudio-draft-model") {
    state.draftModelInput = target.value;
    return;
  }
  if (target.id === "aistudio-draft-prompt") {
    state.draftPromptInput = target.value;
    return;
  }
  if (target.id === "aistudio-draft-attachments") {
    state.draftAttachmentsInput = target.value;
    return;
  }
  const handoffImportRef = target.dataset.handoffImportRef;
  if (handoffImportRef) {
    state.handoffImportDrafts[handoffImportRef] = target.value;
    return;
  }
  const field = target.dataset.policyField as keyof PolicyFormDraft | undefined;
  if (field && target.type !== "checkbox") {
    (state.policyForm[field] as string) = target.value;
  }
});

rootEl.addEventListener("change", (event) => {
  const target = event.target as HTMLInputElement | null;
  if (!target || target.type !== "checkbox") {
    return;
  }
  if (target.dataset.action === "toggle-global-draft-shared") {
    state.globalDraftShared = target.checked;
    return;
  }
  if (target.dataset.action === "toggle-early-stop-ack") {
    state.earlyStopAckChecked = target.checked;
    const runtimeId = target.dataset.runtimeId;
    render(runtimeId ? `#ack-early-stop-${CSS.escape(runtimeId)}` : null);
    return;
  }
  const field = target.dataset.policyField as keyof PolicyFormDraft | undefined;
  if (field) {
    (state.policyForm[field] as boolean) = target.checked;
  }
});

rootEl.addEventListener("submit", (event) => {
  const form = event.target as HTMLFormElement | null;
  if (!form) {
    return;
  }
  if (form.id === "global-draft-form") {
    event.preventDefault();
    submitGlobalDraftForm();
    return;
  }
  if (form.id === "register-project-form") {
    event.preventDefault();
    const alias = state.aliasDraft.trim();
    if (!alias) {
      state.liveMessage = "请输入 1 至 64 个字符的项目别名。";
      render("#project-alias-input");
      return;
    }
    state.aliasDraft = "";
    void callServerToolSafe(
      "hub_app_select_project",
      { projectAlias: alias },
      { liveMessage: `已确认并进入项目「${alias}」。`, focusAfter: "#btn-switch-project" },
    );
    return;
  }
  if (form.id === "policy-proposal-form") {
    event.preventDefault();
    void submitPolicyAction("propose");
    return;
  }

  if (form.id === "aistudio-draft-form") {
    event.preventDefault();
    const title = state.draftTitleInput.trim();
    const promptText = state.draftPromptInput.trim();
    const targetModel = state.draftModelInput.trim() || "gemini-2.5-pro";
    if (!title) {
      state.aiStudioError = "请输入草稿标题。";
      state.liveMessage = state.aiStudioError;
      render("#aistudio-draft-title");
      return;
    }
    if (!promptText) {
      state.aiStudioError = "请输入提示词正文。";
      state.liveMessage = state.aiStudioError;
      render("#aistudio-draft-prompt");
      return;
    }

    const attachmentLines = state.draftAttachmentsInput
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);

    const payload: Record<string, unknown> = {
      action: "save_draft",
      title,
      targetModel,
      promptText,
    };
    if (state.editingDraftId) {
      payload.draftId = state.editingDraftId;
    }
    if (attachmentLines.length > 0) {
      payload.attachmentPaths = attachmentLines;
    }

    void callAiStudioDraftTool(payload, { focusAfter: "#btn-aistudio-save-draft" });
  }
});

document.addEventListener("visibilitychange", () => {
  if (!document.hidden && state.canCallServerTools && !state.busy) {
    const sinceVersion = state.snapshot?.stateVersion;
    void callServerToolSafe(
      "hub_app_poll",
      sinceVersion !== undefined ? { sinceVersion } : { refresh: true },
      { silent: true },
    );
  }
});

async function bootstrap(): Promise<void> {
  try {
    await app.connect();
    applyHostContext(app.getHostContext());
    const hostCaps = app.getHostCapabilities();
    state.canCallServerTools = Boolean(hostCaps?.serverTools ?? true);
    state.canOpenLinks = Boolean(hostCaps?.openLinks);

    // If host reopened the panel without pushing ontoolresult immediately, hydrate from server.
    window.setTimeout(() => {
      if (!hasReceivedInitialSnapshot && state.canCallServerTools) {
        void callServerToolSafe(
          "hub_app_poll",
          { refresh: true },
          { liveMessage: "已从本地服务恢复当前状态。", syncTab: true, focusAfter: null },
        );
      }
    }, 100);

    scheduleNextPoll();
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    state.connectionError = `MCP Apps 宿主握手失败：${msg}`;
    render(null);
  }
}

void bootstrap();
