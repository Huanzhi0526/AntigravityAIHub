import { computeFlowVideoDraftFingerprint } from "../shared/flow-video-draft.js";
import { imageChoice, videoOptions } from "./flow-options.js";
import { browserCheckMessage, DRAFT_CHANNEL } from "../adapters/aistudio/builtin-browser.js";
import { restoreStudio, studioSlot } from "./views/studio-workbench.js";
import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
  type McpUiHostContext,
} from "@modelcontextprotocol/ext-apps";
import type {
  AiStudioChatChannelMode,
  AiStudioChatPreSendDisclosure,
  AiStudioChatSaveReplyResult,
  AiStudioChatSessionDetail,
  AiStudioChatShareReplyResult,
  // V22 (#42) & R25 (#73)
  AiStudioAudioInspectionResult,
  AiStudioAudioMemberRunResult,
  AiStudioAudioSaveResult,
  AiStudioAudioSegmentInput,
  AiStudioAudioTranscriptView,
  AiStudioAudioUploadDisclosure,
  AiStudioDraftDetail,
  // V20 (#40)
  AiStudioImageAspectRatio,
  AiStudioImageInspectResult,
  AiStudioImageModelId,
  AiStudioImagePreviewResult,
  AiStudioImageRunMode,
  AiStudioImageVersionView,
  // V23 (#43)
  AiStudioReasoningModelSpec,
  AiStudioReasoningRunDetail,
  AiStudioReasoningToolId,
  AiStudioReconciledToolConfig,
  // R23 (#71)
  AiStudioDedicatedDecisionEligibilityResult,
  AiStudioReasoningHandoffPayload,
  AiStudioReasoningMemberRunRecord,
  // R28 (#76)
  AiStudioToolsMemberMatrixView,
  AiStudioToolsMemberRunRecord,
  // V21 (#41)
  AiStudioSpeechMode,
  AiStudioSpeechPlanPreview,
  AiStudioSpeechRunView,
  CleanupExecuteResult,
  CleanupPreviewResult,
  ComponentMaintenanceResult,
  DiagnosticsExportResult,
  // V14 (#34)
  FlowImageEditCapabilityView,
  FlowImageEditOperation,
  GlobalDraftDetail,
  HubSnapshot,
  HubTabId,
  LifecyclePreflightResult,
  PlanAction,
  PlatformId,
} from "../shared/types.js";
import { patchDom } from "./dom-patch.js";
import { buildFlowVideoMultiDraftKey } from "./views/flow-video-multi-asset.js";
import {
  AISTUDIO_TOOLS,
  DEFAULT_FLOW_VIDEO_MAX_CREDITS,
  applyFlowVideoDraftToState,
  applyGlobalDraftDetailToForm,
  captureFlowVideoDraftFromState,
  createInitialPolicyFormDraft,
  createInitialViewState,
  getNextTabByKey,
  isHubSnapshot,
  isMainTab,
  normalizePanelTab,
  renderHubMarkup,
  resetAiStudioDraftEditor,
  resetDiagnosticsUiState,
  resetFlowVideoDraftFieldsToDefaults,
  resetGlobalDraftForm,
  resetProjectScopedPanelState,
  type FlowModeId,
  type PanelViewState,
  type PolicyFormDraft,
  type SettingsSectionId,
  type SourcePickerEntryView,
  type SourcePickerMediaFilterId,
  type SourcePickerTargetId,
  type TaskFilterId,
  type TaskPlatformFilterId,
  type TaskScopeFilterId,
  type TaskSourceFilterId,
} from "./state.js";

const ACTIVE_POLL_INTERVAL_MS = 4000;
const IDLE_POLL_INTERVAL_MS = 15000;

const rootElNode = document.getElementById("app");
if (!rootElNode) {
  throw new Error("AI Hub root element #app not found");
}
const rootEl: HTMLElement = rootElNode;

const state: PanelViewState = createInitialViewState();
const app = new App({ name: "ai-hub-panel", version: "0.4.0" }, {});

let pollTimer: number | null = null;
let pollInFlight = false;
let hasReceivedInitialSnapshot = false;
let pollRequestSeq = 0;
let highestAppliedPollSeq = 0;
let highestAppliedStateVersion = -1;
let activeScopeEpoch = 0;
let lastRenderedScopeEpoch = 0;
let isImeComposing = false;
let pendingRenderAfterComposition = false;
let flowDraftAutosaveTimer: number | null = null;
let hydratedFlowComposerScopeKey = "";

class StaleScopeDiscardedError extends Error {
  readonly isStaleScopeDiscarded = true;
  constructor(toolName: string, callEpoch: number, currentEpoch: number) {
    super(
      `Discarded stale tool response for ${toolName} (epoch ${callEpoch} !== ${currentEpoch})`,
    );
    this.name = "StaleScopeDiscardedError";
  }
}

function isStaleScopeDiscardedError(err: unknown): boolean {
  return (
    err instanceof StaleScopeDiscardedError ||
    Boolean(
      err &&
        typeof err === "object" &&
        (err as { isStaleScopeDiscarded?: unknown }).isStaleScopeDiscarded === true,
    )
  );
}

function isScopeMutatingToolCall(
  toolName: string,
  rawArgs: Record<string, unknown> | undefined,
): { mutating: boolean; bumpEpochOnDispatch: boolean } {
  if (toolName === "hub_app_select_project") {
    return { mutating: true, bumpEpochOnDispatch: true };
  }
  if (toolName === "hub_open") {
    const hasExplicitScope = Boolean(rawArgs?.projectId || rawArgs?.workspacePath);
    return { mutating: hasExplicitScope, bumpEpochOnDispatch: false };
  }
  if (toolName === "hub_policy" || toolName === "hub_app_confirm_policy") {
    return { mutating: true, bumpEpochOnDispatch: false };
  }
  if (toolName === "hub_app_flow_setup") {
    const action = typeof rawArgs?.action === "string" ? rawArgs.action : "";
    if (action === "confirm_account_switch" || action === "remove") {
      return { mutating: true, bumpEpochOnDispatch: true };
    }
    if (action === "login") {
      return { mutating: true, bumpEpochOnDispatch: false };
    }
  }
  if (toolName === "hub_app_component_maintenance") {
    const action = typeof rawArgs?.action === "string" ? rawArgs.action : "";
    if (action === "account_switch_recheck" || action === "remove_managed_component") {
      return { mutating: true, bumpEpochOnDispatch: false };
    }
  }
  return { mutating: false, bumpEpochOnDispatch: false };
}

function extractEmbeddedSnapshot(structuredContent: unknown): HubSnapshot | null {
  if (isHubSnapshot(structuredContent)) {
    return structuredContent;
  }
  if (
    structuredContent &&
    typeof structuredContent === "object" &&
    "snapshot" in structuredContent &&
    isHubSnapshot((structuredContent as { snapshot?: unknown }).snapshot)
  ) {
    return (structuredContent as { snapshot: HubSnapshot }).snapshot;
  }
  return null;
}

const rawAppCallServerTool = app.callServerTool.bind(app);
app.callServerTool = (async (params, options) => {
  const rawArgs = (params.arguments ?? undefined) as Record<string, unknown> | undefined;
  const scopePolicy = isScopeMutatingToolCall(params.name, rawArgs);
  if (scopePolicy.bumpEpochOnDispatch) {
    activeScopeEpoch += 1;
    if (flowDraftAutosaveTimer !== null) {
      window.clearTimeout(flowDraftAutosaveTimer);
      flowDraftAutosaveTimer = null;
    }
  }

  const callEpoch = activeScopeEpoch;
  const hadInitial = hasReceivedInitialSnapshot;
  const callProjectId = state.loadedProjectId;
  const callAccount = state.loadedAccountAlias ?? "";
  const isBackgroundPoll = params.name === "hub_app_poll" || params.name === "hub_app_set_tab";

  try {
    const res = await rawAppCallServerTool(params, options);
    // H4: Unconditionally discard ANY tool response (including superseded select_project!) if a newer scope epoch occurred while in flight
    if (callEpoch !== activeScopeEpoch) {
      throw new StaleScopeDiscardedError(params.name, callEpoch, activeScopeEpoch);
    }
    if (!scopePolicy.mutating) {
      if (
        hadInitial &&
        !isBackgroundPoll &&
        (state.loadedProjectId !== callProjectId ||
          (state.loadedAccountAlias ?? "") !== callAccount)
      ) {
        throw new StaleScopeDiscardedError(params.name, callEpoch, activeScopeEpoch);
      }
      const embeddedSnap = extractEmbeddedSnapshot(res.structuredContent);
      if (
        hadInitial &&
        !isBackgroundPoll &&
        embeddedSnap &&
        (embeddedSnap.activeProject?.projectId ?? null) !== callProjectId
      ) {
        throw new StaleScopeDiscardedError(params.name, callEpoch, activeScopeEpoch);
      }
    }
    return res;
  } catch (err) {
    if (callEpoch !== activeScopeEpoch && !isStaleScopeDiscardedError(err)) {
      throw new StaleScopeDiscardedError(params.name, callEpoch, activeScopeEpoch);
    }
    throw err;
  }
}) as typeof app.callServerTool;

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
  const insets = ctx.safeAreaInsets;
  if (insets) {
    const rootStyle = document.documentElement.style;
    rootStyle.setProperty("--safe-top", `${Math.max(0, Number(insets.top) || 0)}px`);
    rootStyle.setProperty("--safe-right", `${Math.max(0, Number(insets.right) || 0)}px`);
    rootStyle.setProperty("--safe-bottom", `${Math.max(0, Number(insets.bottom) || 0)}px`);
    rootStyle.setProperty("--safe-left", `${Math.max(0, Number(insets.left) || 0)}px`);
  }
}

interface RenderOptions {
  focusSelector?: string | null;
  background?: boolean;
  resetScroll?: boolean;
}

function render(options: RenderOptions | string | null = {}): void {
  const opts: RenderOptions =
    typeof options === "string" || options === null ? { focusSelector: options } : options;

  const scopeChangedSinceLastRender = activeScopeEpoch !== lastRenderedScopeEpoch;
  lastRenderedScopeEpoch = activeScopeEpoch;
  const effectiveBackground = Boolean(opts.background) && !scopeChangedSinceLastRender;

  if (effectiveBackground && isImeComposing) {
    pendingRenderAfterComposition = true;
    return;
  }

  const html = renderHubMarkup(state);
  patchDom(rootEl, html, {
    preserveScroll: !opts.resetScroll,
    preserveFocus: true,
    focusSelector: opts.focusSelector,
    isComposing: effectiveBackground ? isImeComposing : false,
    protectFocusedSubtree: effectiveBackground,
  });

  if (opts.resetScroll) {
    const viewEl = rootEl.querySelector<HTMLElement>(".view");
    if (viewEl) {
      viewEl.scrollTop = 0;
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
    throw new Error(`请输入非负数字：「${trimmed}」。`);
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
    changes.aistudio = { modelLimits: { [modelId]: modelTier } };
  }

  return changes;
}

function needsChallengeTokenHydration(snapshot: HubSnapshot | null): boolean {
  if (!snapshot) return false;
  const proposalNeeds = snapshot.policy.pendingProposals.some((p) => !p.challengeToken);
  const grantNeeds = Boolean(
    snapshot.policy.grantSummary?.grants.some(
      (g) => g.status === "pending_confirmation" && !g.challengeToken,
    ),
  );
  return proposalNeeds || grantNeeds;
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

function applyTargetFromSession(snapshot: HubSnapshot): void {
  if (snapshot.session.targetJobId) {
    state.expandedLogsJobId = snapshot.session.targetJobId;
  }
  const targetTool = snapshot.session.targetToolId;
  if (targetTool) {
    const lower = targetTool.toLowerCase();
    if (lower === "flow:video") {
      state.flowMode = "video";
    } else if (lower === "flow:image") {
      state.flowMode = "image";
    } else if (lower.startsWith("aistudio:")) {
      const toolKey = lower.slice("aistudio:".length);
      if (AISTUDIO_TOOLS.some((t) => t.id === toolKey)) {
        state.selectedAiStudioToolId = toolKey;
      }
    }
  }
}

function ingestSnapshotFromStructuredContent(
  structuredContent: unknown,
  options: {
    liveMessage?: string;
    syncTabFromServer?: boolean;
    fromPollSeq?: number;
    requestScopeEpoch?: number;
    requestProjectId?: string | null;
    isProjectSwitch?: boolean;
    fromHostNotification?: boolean;
  } = {},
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

  // Issue #81 Stage 01 + 0.4 Stage 02 (H4): Always enforce epoch match even on superseded project switches
  if (options.requestScopeEpoch !== undefined && options.requestScopeEpoch !== activeScopeEpoch) {
    return false;
  }
  if (!options.isProjectSwitch) {
    if (
      options.requestProjectId !== undefined &&
      options.requestProjectId !== null &&
      options.requestProjectId !== state.loadedProjectId
    ) {
      return false;
    }
  }

  const nextProjectId = candidate.activeProject?.projectId ?? null;
  const nextAccountScope = resolveSnapshotAccountScope(candidate);
  const projectChanged = hasReceivedInitialSnapshot && nextProjectId !== state.loadedProjectId;
  const accountChanged =
    hasReceivedInitialSnapshot && nextAccountScope !== (state.loadedAccountAlias ?? "");
  const isAuthoritativeProjectChange =
    Boolean(options.isProjectSwitch) || (Boolean(options.fromHostNotification) && projectChanged);

  // Drop stale / out-of-order poll & non-switch responses strictly by sequence counter & per-project stateVersion.
  // Project switches are ordered by activeScopeEpoch (panel) or authoritative host notification; reset highestAppliedStateVersion on project change.
  if (options.fromPollSeq !== undefined) {
    if (options.fromPollSeq < highestAppliedPollSeq) {
      return false;
    }
    if (hasReceivedInitialSnapshot && nextProjectId !== state.loadedProjectId) {
      return false;
    }
    if (candidate.stateVersion < highestAppliedStateVersion) {
      return false;
    }
    highestAppliedPollSeq = options.fromPollSeq;
  } else if (
    hasReceivedInitialSnapshot &&
    !isAuthoritativeProjectChange &&
    candidate.stateVersion < highestAppliedStateVersion
  ) {
    return false;
  }

  highestAppliedStateVersion = isAuthoritativeProjectChange
    ? candidate.stateVersion
    : Math.max(highestAppliedStateVersion, candidate.stateVersion);

  if (!hasReceivedInitialSnapshot) {
    hydratedFlowComposerScopeKey = "";
    state.loadedProjectId = nextProjectId;
    state.loadedAccountAlias = nextAccountScope;
    if (nextProjectId) {
      hydrateFlowVideoDraftFromSnapshot(candidate, nextProjectId, nextAccountScope);
      hydrateScopedComposerDraftFromSnapshot(candidate, nextProjectId, nextAccountScope);
    }
  } else if (projectChanged || accountChanged) {
    if (flowDraftAutosaveTimer !== null) {
      window.clearTimeout(flowDraftAutosaveTimer);
      flowDraftAutosaveTimer = null;
    }
    hydratedFlowComposerScopeKey = "";
    if (state.loadedProjectId) {
      const prevScopeKey = `${state.loadedProjectId}\0${state.loadedAccountAlias ?? ""}`;
      const outgoingDraftId = state.flowVideoMultiDraftId.trim() || "draft-1";
      state.flowVideoMultiLastDraftIdByScope[prevScopeKey] = outgoingDraftId;
      state.flowVideoMultiDraftsByScope[`${prevScopeKey}\0${outgoingDraftId}`] =
        captureFlowVideoDraftFromState(state);
    }
    activeScopeEpoch += 1;
    state.loadedProjectId = nextProjectId;
    state.loadedAccountAlias = nextAccountScope;
    resetProjectScopedPanelState(state, candidate.aistudio?.selectedModel ?? "gemini-2.5-pro", {
      preserveScopedDraftCache: true,
    });
    if (nextProjectId) {
      const nextScopeKey = `${nextProjectId}\0${nextAccountScope}`;
      const savedDraftId = state.flowVideoMultiLastDraftIdByScope[nextScopeKey] ?? "draft-1";
      const saved = state.flowVideoMultiDraftsByScope[`${nextScopeKey}\0${savedDraftId}`];
      if (saved) {
        state.flowVideoMultiDraftId = savedDraftId;
        state.flowVideoMultiActiveDraftKey = `${nextScopeKey}\0${savedDraftId}`;
        applyFlowVideoDraftToState(state, saved);
        state.flowVideoMultiDirty = false;
        state.flowVideoMultiTracker.resetForScopeChange(nextProjectId);
        state.flowVideoMultiTracker.syncContext(buildFlowVideoMultiDraftKey(state));
      } else {
        hydrateFlowVideoDraftFromSnapshot(candidate, nextProjectId, nextAccountScope);
      }
      hydrateScopedComposerDraftFromSnapshot(candidate, nextProjectId, nextAccountScope);
    }
  } else {
    state.loadedAccountAlias = nextAccountScope;
    const currentScopeKey = `${nextProjectId ?? ""}\0${nextAccountScope}`;
    if (
      nextProjectId &&
      hydratedFlowComposerScopeKey !== currentScopeKey &&
      flowDraftAutosaveTimer === null
    ) {
      hydrateScopedComposerDraftFromSnapshot(candidate, nextProjectId, nextAccountScope);
    }
  }

  hasReceivedInitialSnapshot = true;
  const proposalId = (snap: HubSnapshot | null) =>
    snap?.platforms.find(p => p.id === "colab")?.colabSupervisedVerify?.activeVerification?.verificationId;
  if (proposalId(state.snapshot) !== proposalId(candidate)) state.colabVerifyAckChecked = false;
  state.snapshot = candidate;
  restoreStudio(state, candidate);
  state.connectionError = null;
  if (options.syncTabFromServer) {
    const normalized = normalizePanelTab(candidate.session.activeTab);
    state.activeTab = normalized;
    if (isMainTab(normalized)) {
      state.lastMainTab = normalized;
    }
    applyTargetFromSession(candidate);
  }
  if (candidate.projectResolution === "resolved") {
    state.showProjectSwitcher = false;
  }
  if (options.liveMessage !== undefined) {
    state.liveMessage = options.liveMessage;
  }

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

// Issue #81 Round 2 (Finding D): Resolve stable account scope key & hydrate ONLY editable draft fields
function resolveSnapshotAccountScope(candidate: HubSnapshot): string {
  const isPlaceholder = (raw: string): boolean =>
    !raw ||
    raw.startsWith("未") ||
    raw === "未知" ||
    raw.toLowerCase() === "unbound" ||
    raw.toLowerCase() === "unknown";
  const policyAlias =
    typeof candidate.policy?.accountAlias === "string" ? candidate.policy.accountAlias.trim() : "";
  if (!isPlaceholder(policyAlias)) {
    return policyAlias;
  }
  const flowPlat = candidate.platforms.find((p) => p.id === "flow");
  const flowVerifiedAlias =
    typeof flowPlat?.flowManagedSetup?.verifiedAccountAlias === "string"
      ? flowPlat.flowManagedSetup.verifiedAccountAlias.trim()
      : "";
  if (!isPlaceholder(flowVerifiedAlias)) {
    return flowVerifiedAlias;
  }
  return "";
}

function hashUnicodeScopeKey(raw: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code + i;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

function buildFlowComposerDraftTaskId(projectId: string, accountScope: string): string {
  const acctDigest = hashUnicodeScopeKey(accountScope || "unbound");
  return `draft_flow_composer_${projectId}_${acctDigest}`;
}

function hydrateScopedComposerDraftFromSnapshot(
  candidate: HubSnapshot,
  targetProjectId: string,
  targetAccountScope: string,
): void {
  const scopeKey = `${targetProjectId}\0${targetAccountScope}`;
  if (hydratedFlowComposerScopeKey === scopeKey) {
    return;
  }
  const expectedId = buildFlowComposerDraftTaskId(targetProjectId, targetAccountScope);
  const found = candidate.scopedTasks?.find(
    (t) => t.taskId === expectedId && t.projectId === targetProjectId && t.status === "draft",
  );
  if (!found) return;
  hydratedFlowComposerScopeKey = scopeKey;
  if (!state.flowPromptDraft && found.promptText.length > 0) {
    state.flowPromptDraft = found.promptText;
  }
  if (found.modelId) {
    state.flowImageModel = imageChoice(found.modelId)?.value ?? found.modelId;
  }
  if (
    found.params.flowMode === "image" ||
    found.params.flowMode === "video" ||
    found.params.flowMode === "edit"
  ) {
    state.flowMode = found.params.flowMode;
  }
  if (typeof found.params.aspectRatio === "string" && found.params.aspectRatio) {
    state.flowAspectRatio = found.params.aspectRatio;
  }
  if (typeof found.params.count === "string" && found.params.count) {
    state.flowImageCount = found.params.count;
  }
  const filesWithPaths = found.selectedFiles.filter(
    (f): f is typeof f & { authorizedPath: string } =>
      typeof f.authorizedPath === "string" && f.authorizedPath.length > 0,
  );
  if (filesWithPaths.length > 0) {
    state.sourcePickerSelectedByTarget.flow_image_refs = filesWithPaths.map((f) => ({
      fileId: f.fileId,
      fileName: f.fileName,
      sizeBytes: f.sizeBytes,
      mediaKind: f.mediaKind,
      sha256Short: f.sha256.slice(0, 16),
      sourceLabel: f.sourceLabel,
      authorizedPath: f.authorizedPath,
      previewDataUri: null,
    }));
    state.flowImageRefsDraft = filesWithPaths.map((f) => f.authorizedPath).join("\n");
  }
}

async function runStudioAction(action: string) {
  const tool = AISTUDIO_TOOLS.find(t => t.id === state.selectedAiStudioToolId);
  if (!tool || !state.canCallServerTools || state.busy) return;
  const epoch = activeScopeEpoch;
  const projectId = state.loadedProjectId;
  const accountAlias = state.loadedAccountAlias;
  const check = action !== "studio-save";
  const current = action === "studio-current";
  const slot = studioSlot(tool.id);
  const draft = state.studioDrafts[tool.id] ??= { text: "", options: {} };
  const params = Object.fromEntries(tool.paramGroups.map(g => [g.key, draft.options[g.key] ?? g.options[0]]));
  state.busy = true;
  state.studioNotice = "";
  render();
  try {
    const res = await app.callServerTool({
      name: "hub_app_scoped_task",
      arguments: {
        ...(projectId ? { projectId } : {}), ...(accountAlias ? { accountAlias } : {}),
        sessionId: state.snapshot?.session.sessionId,
        ...(check ? {
          action: "browser_check", requestKey: crypto.randomUUID(), params: { target: current ? "current" : "new" },
        } : {
          action: "save_draft", platform: "aistudio", channel: DRAFT_CHANNEL, toolId: tool.id,
          taskId: draft.id, promptText: draft.text, modelId: params.model ?? tool.defaultModel,
          params: { ...params, editor: "studio04" }, sharedWithAgent: false,
          selectedFilePaths: slot ? state.sourcePickerSelectedByTarget[slot]?.map(f => f.authorizedPath) ?? [] : [],
        }),
      },
    });
    if (epoch !== activeScopeEpoch) return;
    const sc = res.structuredContent as { snapshot?: unknown; result?: {
      message?: string; task?: {taskId: string}; dispatchOutcome?: { receiptNonce?: string }
    }} | undefined;
    if (sc?.snapshot) ingestSnapshotFromStructuredContent(sc.snapshot, {
      requestScopeEpoch: epoch, requestProjectId: projectId,
    });
    if (epoch !== activeScopeEpoch) return;
    const id = sc?.result?.task?.taskId;
    if (res.isError || !id) {
      state.studioNotice = sc?.result?.message ?? "未完成，请检查当前授权。";
    } else if (!check) {
      draft.id = id;
      state.studioNotice = "已保存本机草稿，未上传。";
    } else {
      const nonce = sc?.result?.dispatchOutcome?.receiptNonce;
      if (!nonce) { state.studioNotice = "已有检查，未重复派发。"; return; }
      const result = await app.sendMessage(browserCheckMessage(id, nonce, current));
      if (epoch !== activeScopeEpoch) return;
      state.studioNotice = result?.isError ? "宿主拒绝派发，请停止本次检查。" :
        "已请求只读检查，等待回报。尚未确认宿主已打开网页，回报期限为 3 分钟。";
    }
  } catch {
    if (epoch === activeScopeEpoch) state.studioNotice = check
      ? "派发状态未知，请核对原检查，未自动重发。" : "保存失败，输入已保留。";
  } finally {
    if (epoch === activeScopeEpoch) { state.busy = false; render(); }
  }
}

async function persistFlowComposerScopedDraftNow(): Promise<void> {
  if (!state.canCallServerTools || !state.loadedProjectId) return;
  const originEpoch = activeScopeEpoch;
  const originProjectId = state.loadedProjectId;
  const originAccount = state.loadedAccountAlias ?? "";
  const selectedPaths = (state.sourcePickerSelectedByTarget.flow_image_refs ?? []).map(
    (x) => x.authorizedPath,
  );
  try {
    const res = await app.callServerTool({
      name: "hub_app_scoped_task",
      arguments: {
        action: "save_draft",
        projectId: originProjectId,
        ...(originAccount ? { accountAlias: originAccount } : {}),
        ...(state.snapshot?.session?.sessionId
          ? { sessionId: state.snapshot.session.sessionId }
          : {}),
        taskId: buildFlowComposerDraftTaskId(originProjectId, originAccount),
        platform: "flow",
        toolId: "image",
        channel: "flow_cli",
        modelId: state.flowImageModel || "Nano Banana",
        promptText: state.flowPromptDraft,
        params: {
          flowMode: state.flowMode,
          aspectRatio: state.flowAspectRatio,
          count: state.flowImageCount,
        },
        selectedFilePaths: selectedPaths,
      },
    });
    if (originEpoch !== activeScopeEpoch) return;
    const sc = res.structuredContent as { snapshot?: unknown } | undefined;
    if (sc?.snapshot) {
      ingestSnapshotFromStructuredContent(sc.snapshot, {
        requestScopeEpoch: originEpoch,
        requestProjectId: originProjectId,
      });
    }
  } catch {
    // Silent background draft persistence
  }
}

function scheduleFlowComposerScopedDraftSave(): void {
  if (state.loadedProjectId) {
    hydratedFlowComposerScopeKey = `${state.loadedProjectId}\0${state.loadedAccountAlias ?? ""}`;
  }
  if (flowDraftAutosaveTimer !== null) {
    window.clearTimeout(flowDraftAutosaveTimer);
  }
  const scheduledEpoch = activeScopeEpoch;
  flowDraftAutosaveTimer = window.setTimeout(() => {
    flowDraftAutosaveTimer = null;
    if (scheduledEpoch === activeScopeEpoch) {
      void persistFlowComposerScopedDraftNow();
    }
  }, 200);
}

function hydrateFlowVideoDraftFromSnapshot(
  candidate: HubSnapshot,
  targetProjectId: string,
  targetAccountScope: string,
): void {
  const flowPlat = candidate.platforms.find((p) => p.id === "flow");
  const lastPreview = flowPlat?.flowMultiAssetVideoSummary?.lastPreview;
  if (
    !lastPreview ||
    lastPreview.projectId !== targetProjectId ||
    (lastPreview.accountAlias ?? "").trim() !== targetAccountScope
  ) {
    return;
  }
  state.flowVideoMultiDraftId = lastPreview.draftId || "draft-1";
  state.flowVideoMultiMode = lastPreview.mode;
  state.flowPromptDraft =
    lastPreview.prompt && lastPreview.prompt !== "多素材视频预览" ? lastPreview.prompt : "";
  state.flowVideoT2vModel = lastPreview.limitCheck.model || "omni-1.2-flash";
  state.flowVideoT2vDuration = String(lastPreview.limitCheck.durationSeconds || 5);
  state.flowVideoT2vResolution = lastPreview.limitCheck.resolution || "720p";
  state.flowVideoT2vAspect = lastPreview.limitCheck.aspect || "16:9";
  state.flowVideoT2vCount = String(lastPreview.limitCheck.count || 1);
  state.flowVideoT2vMaxCredits =
    lastPreview.limitCheck.authorizedMaxCredits !== null &&
    lastPreview.limitCheck.authorizedMaxCredits !== undefined
      ? String(lastPreview.limitCheck.authorizedMaxCredits)
      : DEFAULT_FLOW_VIDEO_MAX_CREDITS;
  state.flowVideoOnlyPool = lastPreview.limitCheck.restrictedPool ?? "";
  // CRITICAL: Never restore old confirmation/passed manifest on reopen!
  state.flowVideoMultiPreview = null;
  state.flowVideo5DimCheck = null;
  state.flowVideo5DimDirty = false;
  state.flowVideoMultiDirty = false;
  state.flowVideoMultiTracker.syncContext(buildFlowVideoMultiDraftKey(state));
}

// R13 (#61): Call panel-only hub_app_flow_setup while preserving & restoring Flow draft
function captureCurrentFlowDraft(): {
  prompt: string;
  mode: "image" | "video" | "edit";
  modelId: string;
  aspectRatio: string;
  selectedAssets: string[];
} {
  const rawRefs =
    state.flowMode === "video"
      ? [state.flowVideoStartFramePath, state.flowVideoEndFramePath, state.flowVideoReferencePaths]
          .join("\n")
      : state.flowImageRefsDraft;
  const selectedAssets = rawRefs
    .split(/[\r\n,]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .slice(0, 12);
  return {
    prompt: state.flowPromptDraft,
    mode: state.flowMode,
    modelId: state.flowMode === "video" ? state.flowVideoT2vModel : state.flowImageModel,
    aspectRatio: state.flowMode === "video" ? state.flowVideoT2vAspect : state.flowAspectRatio,
    selectedAssets,
  };
}

async function callFlowSetupAction(
  setupAction: string,
  options: { disclosureAcknowledged?: boolean; confirmAccountSwitch?: boolean } = {},
): Promise<void> {
  if (!state.canCallServerTools) return;
  const reqProjectId = state.loadedProjectId;
  state.busy = true;
  state.flowSetupPanelOpen = true;
  state.flowSetupFeedback = null;
  render();

  try {
    const isAccountBoundaryReset =
      setupAction === "confirm_account_switch" ||
      setupAction === "reject_account_switch" ||
      setupAction === "remove";
    const reqEpoch =
      setupAction === "confirm_account_switch" || setupAction === "remove"
        ? activeScopeEpoch + 1
        : activeScopeEpoch;
    const args: Record<string, unknown> = {
      action: setupAction,
      sessionId: state.snapshot?.session.sessionId,
      ...(isAccountBoundaryReset ? {} : { draft: captureCurrentFlowDraft() }),
    };
    if (options.disclosureAcknowledged !== undefined) {
      args.disclosureAcknowledged = options.disclosureAcknowledged;
    }
    if (options.confirmAccountSwitch !== undefined) {
      args.confirmAccountSwitch = options.confirmAccountSwitch;
    }
    const result = await app.callServerTool({
      name: "hub_app_flow_setup",
      arguments: args,
    });
    if (reqEpoch !== activeScopeEpoch) {
      return;
    }
    const structured = result.structuredContent as
      | {
          ok?: boolean;
          message?: string;
          restoredDraft?: { prompt?: string; mode?: "image" | "video" | "edit" } | null;
          snapshot?: unknown;
        }
      | undefined;
    const wasUnboundBeforeLogin = setupAction === "login" && !(state.loadedAccountAlias ?? "");
    const preLoginSourceChips = wasUnboundBeforeLogin
      ? [...(state.sourcePickerSelectedByTarget.flow_image_refs ?? [])]
      : [];
    const preLoginRefsDraft = wasUnboundBeforeLogin ? state.flowImageRefsDraft : "";
    if (structured?.snapshot) {
      ingestSnapshotFromStructuredContent(structured.snapshot, {
        requestScopeEpoch: reqEpoch,
        requestProjectId: isAccountBoundaryReset ? null : reqProjectId,
      });
    }
    if (state.loadedProjectId !== reqProjectId && !isAccountBoundaryReset) {
      return;
    }
    if (isAccountBoundaryReset && Boolean(structured?.ok ?? !result.isError)) {
      // Issue #81 User Story 14: Never retain previous account's draft in input box after switching accounts or removing managed session.
      state.flowPromptDraft =
        typeof structured?.restoredDraft?.prompt === "string"
          ? structured.restoredDraft.prompt
          : "";
    } else if (structured?.restoredDraft && typeof structured.restoredDraft.prompt === "string") {
      // Restore original draft verbatim after first-time login / same-account recheck / cancel recovery
      if (!state.flowPromptDraft && structured.restoredDraft.prompt) {
        state.flowPromptDraft = structured.restoredDraft.prompt;
      }
      if (
        wasUnboundBeforeLogin &&
        preLoginSourceChips.length > 0 &&
        (state.sourcePickerSelectedByTarget.flow_image_refs ?? []).length === 0
      ) {
        state.sourcePickerSelectedByTarget.flow_image_refs = preLoginSourceChips;
        state.flowImageRefsDraft = preLoginRefsDraft;
      }
      if (
        wasUnboundBeforeLogin &&
        (state.flowPromptDraft || preLoginSourceChips.length > 0)
      ) {
        scheduleFlowComposerScopedDraftSave();
      }
    }
    const ok = Boolean(structured?.ok ?? !result.isError);
    const msg = structured?.message ?? (ok ? "Flow 准备状态已更新。" : "Flow 准备操作未完成。");
    state.flowSetupFeedback = { ok, text: msg };
    state.liveMessage = msg;
  } catch (err) {
    if (isStaleScopeDiscardedError(err)) return;
    const msg = err instanceof Error ? err.message : String(err);
    state.flowSetupFeedback = { ok: false, text: `Flow 准备调用失败：${msg}` };
    state.liveMessage = state.flowSetupFeedback.text;
  } finally {
    state.busy = false;
    render();
  }
}

async function callDiagnosticsTool(
  args: Record<string, unknown>,
  options: { liveMessage?: string; focusAfter?: string | null } = {},
): Promise<void> {
  if (!state.canCallServerTools) return;
  state.busy = true;
  state.diagnosticsError = null;
  render(options.focusAfter);

  let nextFocus = options.focusAfter;
  try {
    const result = await app.callServerTool({ name: "hub_diagnostics", arguments: args });
    const structured = result.structuredContent as
      | {
          action?: string;
          result?: unknown;
          summary?: string;
          error?: { message?: string; nextAction?: string };
          snapshot?: unknown;
        }
      | undefined;

    if (structured?.snapshot) {
      ingestSnapshotFromStructuredContent(structured.snapshot);
    }

    if (result.isError || structured?.error) {
      const errMsg = structured?.error?.message ?? "操作未通过。";
      const nextAct = structured?.error?.nextAction ? `（${structured.error.nextAction}）` : "";
      state.diagnosticsError = `${errMsg}${nextAct}`;
      state.liveMessage = state.diagnosticsError;
    } else if (structured?.action === "export_diagnostics" && structured.result) {
      state.diagnosticsExport = structured.result as DiagnosticsExportResult;
      state.liveMessage = structured.summary ?? options.liveMessage ?? "已导出脱敏诊断。";
    } else if (structured?.action === "preview_cleanup" && structured.result) {
      const preview = structured.result as CleanupPreviewResult;
      state.cleanupPreview = preview;
      state.lastCleanupResult = null;
      state.liveMessage = structured.summary ?? options.liveMessage ?? "已生成清理预览。";
      if (preview.hasCleanableItems) {
        nextFocus = "#btn-confirm-cleanup";
      }
    } else if (structured?.action === "execute_cleanup" && structured.result) {
      state.lastCleanupResult = structured.result as CleanupExecuteResult;
      state.cleanupPreview = null;
      state.liveMessage = structured.summary ?? options.liveMessage ?? "已完成安全清理。";
      nextFocus = "#btn-budget-preview-cleanup";
    } else if (structured?.action === "lifecycle_preflight" && structured.result) {
      state.lifecyclePreflight = structured.result as LifecyclePreflightResult;
      if (state.lifecyclePreflight.lifecycle.componentInventory) {
        state.componentInventory = state.lifecyclePreflight.lifecycle.componentInventory;
      }
      state.liveMessage = structured.summary ?? options.liveMessage ?? "已刷新维护预检。";
      nextFocus = "#btn-lifecycle-preflight";
    }
  } catch (error) {
    if (isStaleScopeDiscardedError(error)) return;
    const msg = error instanceof Error ? error.message : String(error);
    state.diagnosticsError = `调用诊断工具失败：${msg}`;
    state.liveMessage = state.diagnosticsError;
  } finally {
    state.busy = false;
    render(nextFocus);
  }
}

async function callComponentMaintenanceTool(
  args: {
    action:
      | "component_inventory"
      | "repair_component"
      | "account_switch_recheck"
      | "remove_managed_component";
    platform?: PlatformId;
    userConfirmed?: boolean;
    reason?: string;
  },
  options: { focusAfter?: string } = {},
): Promise<void> {
  if (!state.canCallServerTools) {
    state.componentMaintenanceError = "当前宿主未提供工具调用能力。";
    render();
    return;
  }
  state.busy = true;
  state.componentMaintenanceError = null;
  render(options.focusAfter);

  let nextFocus = options.focusAfter;
  try {
    const result = await app.callServerTool({
      name: "hub_app_component_maintenance",
      arguments: args,
    });
    const structured = result.structuredContent as
      | {
          componentResult?: ComponentMaintenanceResult;
          result?: ComponentMaintenanceResult;
          error?: { message?: string; nextAction?: string };
          summary?: string;
          snapshot?: unknown;
        }
      | undefined;

    if (structured?.snapshot) {
      ingestSnapshotFromStructuredContent(structured.snapshot);
    }

    const compRes = structured?.componentResult ?? structured?.result;
    if (compRes) {
      state.componentInventory = compRes.inventory;
      state.componentMaintenanceResult = compRes;
      if (args.action === "remove_managed_component") {
        state.componentConfirmRemovePlatform = null;
      }
      state.liveMessage = compRes.message;
    }

    if (result.isError || structured?.error) {
      const errMsg = structured?.error?.message ?? compRes?.message ?? "组件维护操作被拦截。";
      const nextAct = structured?.error?.nextAction ? `（${structured.error.nextAction}）` : "";
      state.componentMaintenanceError = `${errMsg}${nextAct}`;
      state.liveMessage = state.componentMaintenanceError;
    }
  } catch (error) {
    if (isStaleScopeDiscardedError(error)) return;
    const msg = error instanceof Error ? error.message : String(error);
    state.componentMaintenanceError = `调用组件维护工具失败：${msg}`;
    state.liveMessage = state.componentMaintenanceError;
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
  const policyAcct = state.snapshot?.policy.accountAlias?.trim();
  if (policyAcct && policyAcct !== "未绑定" && policyAcct !== "未知") {
    payload.accountAlias = policyAcct;
  }
  void callGlobalDraftTool(payload, { focusAfter: "#btn-global-draft-save" });
}

// V16 (#36): Shared hub_artifacts caller for Flow video editing & scene delivery
async function callFlowVideoSceneTool(
  args: Record<string, unknown>,
  focusAfter?: string | null,
): Promise<void> {
  if (!state.canCallServerTools) return;
  const requestProjectId = state.loadedProjectId;
  state.busy = true;
  state.flowSceneFeedback = null;
  render(focusAfter);
  try {
    const result = await app.callServerTool({ name: "hub_app_artifacts", arguments: args });
    const structured = result.structuredContent as
      | {
          action?: string;
          summary?: string;
          flowScene?: { sceneId?: string };
          flowVideoEditResult?: { derivedVersion?: { versionId?: string } | null };
          flowSceneExportResult?: {
            scene?: { sceneId?: string };
            previewOrder?: string[];
            exportOrder?: string[];
            previewMatchesExport?: boolean;
            manifestRelativePath?: string | null;
            missingClips?: unknown[];
            manifest?: { parityHash?: string } | null;
            sceneParityHash?: string;
          };
          error?: { message?: string; nextAction?: string };
          snapshot?: unknown;
        }
      | undefined;

    if (structured?.snapshot) {
      ingestSnapshotFromStructuredContent(structured.snapshot, {
        liveMessage: structured.summary,
      });
    }
    if (requestProjectId !== state.loadedProjectId) {
      return;
    }
    if (structured?.flowScene?.sceneId) {
      state.flowSceneSelectedSceneId = structured.flowScene.sceneId;
    }
    if (structured?.flowVideoEditResult?.derivedVersion?.versionId) {
      state.flowSceneSelectedVersionId =
        structured.flowVideoEditResult.derivedVersion.versionId;
    }
    if (args.action === "flow_export_scene" && structured?.flowSceneExportResult) {
      const exp = structured.flowSceneExportResult;
      const sc = state.snapshot?.flowVideoScenes?.scenes.find(
        (s) => s.sceneId === exp.scene?.sceneId,
      );
      state.flowSceneExportPreview = {
        sceneId: exp.scene?.sceneId ?? String(args.sceneId ?? ""),
        parityHash: exp.manifest?.parityHash ?? sc?.parityHash ?? "",
        previewOrder: exp.previewOrder ?? [],
        exportOrder: exp.exportOrder ?? [],
        previewMatchesExport: Boolean(exp.previewMatchesExport),
        manifestRelativePath: exp.manifestRelativePath ?? null,
        missingClipsCount: Array.isArray(exp.missingClips) ? exp.missingClips.length : 0,
      };
    } else if (args.action === "flow_manage_scene") {
      state.flowSceneExportPreview = null;
    }
    const msg =
      structured?.summary ??
      structured?.error?.message ??
      (result.isError ? "操作未完成。" : "已完成操作。");
    state.flowSceneFeedback = { ok: !result.isError && !structured?.error, text: msg };
    state.liveMessage = msg;
  } catch (err) {
    if (isStaleScopeDiscardedError(err)) return;
    const msg = err instanceof Error ? err.message : "调用场景编辑接口失败。";
    state.flowSceneFeedback = { ok: false, text: msg };
    state.liveMessage = msg;
  } finally {
    state.busy = false;
    render(focusAfter);
  }
}

// V05 (#25): Shared hub_artifacts caller for global storage config, one-time copy & save-as
function submitToolboxDefaultDirForm(): void {
  const defaultDir = state.toolboxDefaultDirDraft.trim();
  if (!defaultDir) {
    state.toolboxStorageError = "请输入合法、可写的本地绝对目录路径。";
    state.toolboxStorageMessage = null;
    state.liveMessage = state.toolboxStorageError;
    render("#toolbox-default-dir-input");
    return;
  }
  void callArtifactsStorageTool(
    { action: "set_default_dir", defaultDir },
    { focusAfter: "#btn-save-default-dir" },
  );
}

async function callArtifactsStorageTool(
  args: Record<string, unknown>,
  options: { artifactId?: string; focusAfter?: string | null } = {},
): Promise<void> {
  if (!state.canCallServerTools) return;
  const requestProjectId = state.loadedProjectId;
  state.busy = true;
  if (args.action === "set_default_dir") {
    state.toolboxStorageError = null;
    state.toolboxStorageMessage = null;
  }
  render(options.focusAfter);
  try {
    const result = await app.callServerTool({ name: "hub_app_artifacts", arguments: args });
    const structured = result.structuredContent as
      | {
          action?: string;
          summary?: string;
          error?: { message?: string; nextAction?: string };
          snapshot?: unknown;
        }
      | undefined;

    if (structured?.snapshot) {
      ingestSnapshotFromStructuredContent(structured.snapshot, {
        liveMessage: structured.summary,
      });
    }

    // Ignore late responses for feedback UI if active project switched while in flight
    if (requestProjectId !== state.loadedProjectId && args.action !== "set_default_dir") {
      return;
    }

    if (result.isError || structured?.error) {
      const msg = `${structured?.error?.message ?? "操作失败。"}${
        structured?.error?.nextAction ? `（${structured.error.nextAction}）` : ""
      }`;
      if (args.action === "set_default_dir") {
        state.toolboxStorageError = msg;
        state.toolboxStorageMessage = null;
      } else if (options.artifactId) {
        state.artifactCopyFeedback[options.artifactId] = { ok: false, text: msg };
      }
      state.liveMessage = msg;
    } else {
      const msg = structured?.summary ?? "已完成操作。";
      if (args.action === "set_default_dir") {
        state.toolboxStorageError = null;
        state.toolboxStorageMessage = msg;
        state.toolboxDefaultDirDraft = "";
      } else if (options.artifactId) {
        state.artifactCopyFeedback[options.artifactId] = { ok: true, text: msg };
      }
      state.liveMessage = msg;
    }
  } catch (error) {
    if (isStaleScopeDiscardedError(error)) return;
    const msg = `存储操作失败：${error instanceof Error ? error.message : String(error)}`;
    if (args.action === "set_default_dir") {
      state.toolboxStorageError = msg;
    } else if (options.artifactId && requestProjectId === state.loadedProjectId) {
      state.artifactCopyFeedback[options.artifactId] = { ok: false, text: msg };
    }
    state.liveMessage = msg;
  } finally {
    state.busy = false;
    render(options.focusAfter);
  }
}

async function callGlobalDraftTool(
  args: Record<string, unknown>,
  options: { liveMessage?: string; focusAfter?: string | null } = {},
): Promise<void> {
  if (!state.canCallServerTools) {
    return;
  }
  const reqEpoch = activeScopeEpoch;
  const reqProjectId = state.loadedProjectId;
  const reqAccount = state.loadedAccountAlias ?? "";
  const scopedArgs: Record<string, unknown> = {
    ...(reqProjectId && !("projectId" in args) ? { projectId: reqProjectId } : {}),
    ...(reqAccount && !("accountAlias" in args) ? { accountAlias: reqAccount } : {}),
    ...(state.snapshot?.session?.sessionId && !("sessionId" in args)
      ? { sessionId: state.snapshot.session.sessionId }
      : {}),
    ...args,
  };
  state.busy = true;
  state.globalDraftError = null;
  render(options.focusAfter);
  try {
    const result = await app.callServerTool({
      name: "hub_app_global_draft",
      arguments: scopedArgs,
    });
    if (reqEpoch !== activeScopeEpoch) return;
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
      ingestSnapshotFromStructuredContent(structured.snapshot, {
        liveMessage: options.liveMessage ?? structured.summary,
        syncTabFromServer: false,
        requestScopeEpoch: reqEpoch,
        requestProjectId: reqProjectId,
      });
    }
    if (reqEpoch !== activeScopeEpoch) return;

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
    if (isStaleScopeDiscardedError(error)) return;
    const msg = error instanceof Error ? error.message : String(error);
    state.globalDraftError = `全局草稿操作失败：${msg}`;
    state.liveMessage = state.globalDraftError;
  } finally {
    state.busy = false;
    render(options.focusAfter);
  }
}

// V22 (#42): App-only audio transcription & timestamped summary caller
async function callAiStudioAudioTool(
  args: Record<string, unknown>,
  options?: { focusAfter?: string; clearImportOnSuccess?: boolean },
): Promise<void> {
  if (!state.canCallServerTools) {
    state.aiStudioAudioError = "当前宿主未开放工具调用能力，无法执行录音转写操作。";
    render(options?.focusAfter);
    return;
  }
  state.busy = true;
  state.aiStudioAudioError = null;
  state.aiStudioAudioFeedback = null;
  render(options?.focusAfter);
  try {
    const projectId = state.snapshot?.activeProject?.projectId;
    const payload = projectId ? { projectId, ...args } : { ...args };
    const result = await app.callServerTool({
      name: "hub_app_aistudio_audio",
      arguments: payload,
    });
    const structured = (result.structuredContent ?? {}) as {
      ok?: boolean;
      summary?: string;
      audioInspection?: AiStudioAudioInspectionResult;
      audioUploadDisclosure?: AiStudioAudioUploadDisclosure;
      audioMemberRun?: AiStudioAudioMemberRunResult;
      audioTranscript?: AiStudioAudioTranscriptView;
      audioSaveResult?: AiStudioAudioSaveResult;
      snapshot?: HubSnapshot;
      error?: { message?: string; nextAction?: string };
    };
    if (structured.snapshot && isHubSnapshot(structured.snapshot)) {
      ingestSnapshotFromStructuredContent(structured.snapshot);
    }
    if (structured.audioInspection) {
      state.aiStudioAudioInspection = structured.audioInspection;
    }
    if (structured.audioUploadDisclosure) {
      state.aiStudioAudioUploadDisclosure = structured.audioUploadDisclosure;
    }
    if (structured.audioMemberRun) {
      state.aiStudioAudioMemberRun = structured.audioMemberRun;
    }
    if (structured.audioSaveResult) {
      state.aiStudioAudioLastSaveResult = structured.audioSaveResult;
    }
    if (structured.audioTranscript) {
      state.aiStudioAudioActiveTranscript = structured.audioTranscript;
      state.aiStudioAudioSelectedSegmentIndex = null;
      state.aiStudioAudioSeekMs = null;
    }
    if (result.isError || structured.ok === false) {
      const msg = structured.error?.message ?? structured.summary ?? "录音转写操作未通过。";
      const next = structured.error?.nextAction ? ` ${structured.error.nextAction}` : "";
      state.aiStudioAudioError = `${msg}${next}`;
      state.liveMessage = msg;
      return;
    }
    if (options?.clearImportOnSuccess) {
      state.aiStudioAudioImportTranscript = "";
      state.aiStudioAudioImportSummary = "";
      state.aiStudioAudioImportSegmentsJson = "";
      state.aiStudioAudioImportReceipt = "";
    }
    if (structured.summary) {
      state.aiStudioAudioFeedback = structured.summary;
      state.liveMessage = structured.summary;
    }
  } catch (err) {
    if (isStaleScopeDiscardedError(err)) return;
    state.aiStudioAudioError = err instanceof Error ? err.message : "录音转写调用异常。";
    state.liveMessage = state.aiStudioAudioError;
  } finally {
    state.busy = false;
    render(options?.focusAfter);
  }
}

// V23 (#43): App-only model-based reasoning, scoring & developer tools caller
function buildReasoningConfigPayload(): Record<string, unknown> {
  const cfg: Record<string, unknown> = {
    enabledTools: [...state.aiStudioReasoningEnabledTools],
  };
  const thinkingNum = Number(state.aiStudioReasoningThinkingBudget);
  if (state.aiStudioReasoningThinkingBudget.trim() !== "" && Number.isFinite(thinkingNum)) {
    cfg.thinkingBudget = thinkingNum;
  }
  const tempNum = Number(state.aiStudioReasoningTemperature);
  if (state.aiStudioReasoningTemperature.trim() !== "" && Number.isFinite(tempNum)) {
    cfg.temperature = tempNum;
  }
  if (state.aiStudioReasoningMatrixMode) {
    cfg.decisionMatrixMode = state.aiStudioReasoningMatrixMode;
  }
  if (state.aiStudioReasoningSchemaDraft.trim().length > 0) {
    try {
      const parsed = JSON.parse(state.aiStudioReasoningSchemaDraft) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        cfg.structuredOutputSchema = parsed as Record<string, unknown>;
      }
    } catch {
      // Leave invalid schema text to error handling on run
    }
  }
  return cfg;
}

async function callAiStudioToolsR28(
  args: Record<string, unknown>,
  options?: { focusAfter?: string },
): Promise<void> {
  if (!state.canCallServerTools) {
    state.aiStudioToolsR28Error = "当前宿主未开放工具调用能力，无法核查四项工具资格。";
    render(options?.focusAfter);
    return;
  }
  state.busy = true;
  state.aiStudioToolsR28Error = null;
  state.aiStudioToolsR28Feedback = null;
  render(options?.focusAfter);
  const requestScopeEpoch = activeScopeEpoch;
  const requestProjectId = state.loadedProjectId;
  try {
    const projectId = state.snapshot?.activeProject?.projectId;
    const sessionId = state.snapshot?.session?.sessionId;
    const payload = {
      ...(sessionId ? { sessionId } : {}),
      ...(projectId ? { projectId } : {}),
      ...args,
    };
    const result = await app.callServerTool({
      name: "hub_app_aistudio_tools_r28",
      arguments: payload,
    });
    if (requestScopeEpoch !== activeScopeEpoch || requestProjectId !== state.loadedProjectId) {
      return;
    }
    const structured = (result.structuredContent ?? {}) as {
      ok?: boolean;
      message?: string;
      matrix?: AiStudioToolsMemberMatrixView | null;
      run?: AiStudioToolsMemberRunRecord | null;
      snapshot?: HubSnapshot;
    };
    if (structured.snapshot) {
      ingestSnapshotFromStructuredContent(structured.snapshot, {
        requestScopeEpoch,
        requestProjectId,
      });
    }
    if (structured.matrix) {
      state.aiStudioToolsR28Matrix = structured.matrix;
    }
    if (structured.run) {
      state.aiStudioToolsR28ActiveRun = structured.run;
    }
    if (result.isError || structured.ok === false) {
      state.aiStudioToolsR28Error = structured.message ?? "四项工具核验保持受阻或未通过。";
    } else {
      state.aiStudioToolsR28Feedback = structured.message ?? "已完成四项工具资格核查。";
    }
  } catch (err) {
    if (isStaleScopeDiscardedError(err)) return;
    state.aiStudioToolsR28Error = err instanceof Error ? err.message : String(err);
  } finally {
    state.busy = false;
    render(options?.focusAfter);
  }
}

async function callAiStudioReasoningTool(
  args: Record<string, unknown>,
  options?: { focusAfter?: string },
): Promise<void> {
  if (!state.canCallServerTools) {
    state.aiStudioReasoningError = "当前宿主未开放工具调用能力，无法执行推理与工具校验。";
    render(options?.focusAfter);
    return;
  }
  state.busy = true;
  state.aiStudioReasoningError = null;
  state.aiStudioReasoningFeedback = null;
  render(options?.focusAfter);
  try {
    const projectId = state.snapshot?.activeProject?.projectId;
    const payload = projectId ? { projectId, ...args } : { ...args };
    const result = await app.callServerTool({
      name: "hub_app_aistudio_reasoning",
      arguments: payload,
    });
    const structured = (result.structuredContent ?? {}) as {
      ok?: boolean;
      summary?: string;
      reasoningModels?: AiStudioReasoningModelSpec[];
      reasoningReconciled?: AiStudioReconciledToolConfig;
      reasoningRun?: AiStudioReasoningRunDetail;
      // R23 (#71)
      decisionEligibility?: AiStudioDedicatedDecisionEligibilityResult;
      reasoningMemberRun?: AiStudioReasoningMemberRunRecord;
      reasoningMemberHandoff?: AiStudioReasoningHandoffPayload;
      snapshot?: HubSnapshot;
      error?: { message?: string };
    };
    if (structured.snapshot && isHubSnapshot(structured.snapshot)) {
      ingestSnapshotFromStructuredContent(structured.snapshot);
    }
    if (Array.isArray(structured.reasoningModels)) {
      state.aiStudioReasoningModels = structured.reasoningModels;
    }
    if (structured.reasoningReconciled) {
      state.aiStudioReasoningReconciled = structured.reasoningReconciled;
      state.aiStudioReasoningEnabledTools = [...structured.reasoningReconciled.effectiveTools];
    }
    if (structured.reasoningRun) {
      state.aiStudioReasoningActiveRun = structured.reasoningRun;
    }
    if (structured.decisionEligibility) {
      state.aiStudioReasoningEligibility = structured.decisionEligibility;
    }
    if (structured.reasoningMemberRun) {
      state.aiStudioReasoningMemberActiveRun = structured.reasoningMemberRun;
    }
    if (structured.reasoningMemberHandoff) {
      state.aiStudioReasoningMemberHandoff = structured.reasoningMemberHandoff;
    }
    if (result.isError || structured.ok === false) {
      state.aiStudioReasoningError =
        structured.error?.message ?? structured.summary ?? "推理运行已阻断，请查看详情。";
    } else if (structured.summary) {
      state.aiStudioReasoningFeedback = structured.summary;
    }
  } catch (err) {
    if (isStaleScopeDiscardedError(err)) return;
    state.aiStudioReasoningError =
      err instanceof Error ? err.message : "调用推理与工具接口失败。";
  } finally {
    state.busy = false;
    render(options?.focusAfter);
  }
}

// V19 (#39): App-only Gemini multi-turn chat caller
async function callAiStudioChatTool(
  args: Record<string, unknown>,
  options?: {
    focusAfter?: string;
    clearPromptOnSuccess?: boolean;
    clearImportTurnId?: string;
  },
): Promise<void> {
  if (!state.canCallServerTools) {
    state.aiStudioChatError = "当前宿主未开放工具调用能力，无法执行多轮对话操作。";
    render(options?.focusAfter);
    return;
  }
  state.busy = true;
  state.aiStudioChatError = null;
  state.aiStudioChatFeedback = null;
  render(options?.focusAfter);
  try {
    const projectId = state.snapshot?.activeProject?.projectId;
    const payload = projectId ? { projectId, ...args } : { ...args };
    const result = await app.callServerTool({
      name: "hub_app_aistudio_chat",
      arguments: payload,
    });
    const structured = (result.structuredContent ?? {}) as {
      ok?: boolean;
      summary?: string;
      chatSession?: AiStudioChatSessionDetail;
      chatDisclosure?: AiStudioChatPreSendDisclosure;
      chatSaveResult?: AiStudioChatSaveReplyResult;
      chatShareResult?: AiStudioChatShareReplyResult;
      snapshot?: HubSnapshot;
      error?: { message?: string; nextAction?: string };
    };
    if (structured.snapshot && isHubSnapshot(structured.snapshot)) {
      ingestSnapshotFromStructuredContent(structured.snapshot);
    }
    if (result.isError || structured.ok === false) {
      const msg = structured.error?.message ?? structured.summary ?? "多轮对话操作失败。";
      const next = structured.error?.nextAction ? ` ${structured.error.nextAction}` : "";
      state.aiStudioChatError = `${msg}${next}`;
      state.liveMessage = msg;
      return;
    }
    if (structured.chatSession) {
      state.aiStudioChatSession = structured.chatSession;
      if (args.action === "chat_create_session" || args.action === "chat_fork_session" || args.action === "chat_get_session") {
        state.aiStudioChatModelId = structured.chatSession.modelId;
        state.aiStudioChatMode = structured.chatSession.channelMode;
        state.aiStudioChatSystemInstruction = structured.chatSession.systemInstruction;
      }
    }
    if (structured.chatDisclosure) {
      state.aiStudioChatDisclosure = structured.chatDisclosure;
    } else if (args.action === "chat_create_session" || args.action === "chat_fork_session") {
      state.aiStudioChatDisclosure = null;
    }
    if (options?.clearPromptOnSuccess) {
      state.aiStudioChatPromptInput = "";
    }
    if (options?.clearImportTurnId) {
      delete state.aiStudioChatImportDrafts[options.clearImportTurnId];
    }
    state.aiStudioChatFeedback = structured.summary ?? "操作已完成。";
    state.liveMessage = state.aiStudioChatFeedback;
  } catch (error) {
    if (isStaleScopeDiscardedError(error)) return;
    state.aiStudioChatError =
      error instanceof Error ? `操作失败：${error.message}` : "操作失败，请重试。";
  } finally {
    state.busy = false;
    render(options?.focusAfter);
  }
}

// V21 (#41): App-only AI Studio speech synthesis caller (never clears script/settings on failure!)
async function callAiStudioSpeechTool(
  args: Record<string, unknown>,
  options?: { focusAfter?: string },
): Promise<void> {
  if (!state.canCallServerTools) {
    state.aiStudioSpeechError = "当前宿主未开放工具调用能力，无法执行语音合成操作。";
    render(options?.focusAfter);
    return;
  }
  state.busy = true;
  state.aiStudioSpeechError = null;
  state.aiStudioSpeechFeedback = null;
  render(options?.focusAfter);
  try {
    const projectId = state.snapshot?.activeProject?.projectId;
    const payload = projectId ? { projectId, ...args } : { ...args };
    const result = await app.callServerTool({
      name: "hub_app_aistudio_speech",
      arguments: payload,
    });
    const structured = (result.structuredContent ?? {}) as {
      ok?: boolean;
      summary?: string;
      speechPlan?: AiStudioSpeechPlanPreview;
      speechRun?: AiStudioSpeechRunView;
      snapshot?: HubSnapshot;
      error?: { message?: string; nextAction?: string };
    };
    if (structured.snapshot && isHubSnapshot(structured.snapshot)) {
      ingestSnapshotFromStructuredContent(structured.snapshot);
    }
    if (structured.speechPlan) {
      state.aiStudioSpeechPlan = structured.speechPlan;
    }
    if (result.isError || structured.ok === false) {
      const msg = structured.error?.message ?? structured.summary ?? "语音合成操作失败。";
      const next = structured.error?.nextAction ? ` ${structured.error.nextAction}` : "";
      state.aiStudioSpeechError = `${msg}${next}`;
      state.liveMessage = msg;
      return;
    }
    if (structured.speechRun && args.action === "speech_synthesize" && args.speechCreateWaitingRun) {
      state.aiStudioSpeechImportRunId = structured.speechRun.runId;
      state.aiStudioSpeechImportJobId = structured.speechRun.jobId;
    }
    state.aiStudioSpeechFeedback = structured.summary ?? "语音操作已完成。";
    state.liveMessage = state.aiStudioSpeechFeedback;
  } catch (error) {
    if (isStaleScopeDiscardedError(error)) return;
    state.aiStudioSpeechError =
      error instanceof Error
        ? `操作失败（已保留脚本与音色设置）：${error.message}`
        : "操作失败（已保留脚本与音色设置），请重试。";
  } finally {
    state.busy = false;
    render(options?.focusAfter);
  }
}

// V20 (#40): App-only AI Studio Nano Banana image & iterative edit caller
async function callAiStudioImageTool(
  args: Record<string, unknown>,
  options?: {
    focusAfter?: string;
    clearPromptOnSuccess?: boolean;
    clearImportPathOnSuccess?: boolean;
  },
): Promise<void> {
  if (!state.canCallServerTools) {
    state.aiStudioImageError = "当前宿主未开放工具调用能力，无法执行生图或改图操作。";
    render(options?.focusAfter);
    return;
  }
  state.busy = true;
  state.aiStudioImageError = null;
  state.aiStudioImageFeedback = null;
  render(options?.focusAfter);
  try {
    const projectId = state.snapshot?.activeProject?.projectId;
    const payload = projectId ? { projectId, ...args } : { ...args };
    const result = await app.callServerTool({
      name: "hub_app_aistudio_image",
      arguments: payload,
    });
    const structured = (result.structuredContent ?? {}) as {
      ok?: boolean;
      summary?: string;
      imageInspect?: AiStudioImageInspectResult;
      imageVersion?: AiStudioImageVersionView;
      imageVersions?: AiStudioImageVersionView[];
      imagePreview?: AiStudioImagePreviewResult;
      snapshot?: HubSnapshot;
      error?: { message?: string; nextAction?: string };
    };
    if (structured.snapshot && isHubSnapshot(structured.snapshot)) {
      ingestSnapshotFromStructuredContent(structured.snapshot);
    }
    if (structured.imageVersions) {
      state.aiStudioImageVersions = structured.imageVersions;
    } else if (structured.snapshot?.aistudioImageVersions) {
      state.aiStudioImageVersions = structured.snapshot.aistudioImageVersions;
    }
    if (structured.imageInspect) {
      state.aiStudioImageInspect = structured.imageInspect;
    }
    if (structured.imageVersion) {
      if (structured.imageVersion.isVerifiedReal) {
        state.aiStudioImageSelectedVersionId = structured.imageVersion.versionId;
      }
    }
    if (structured.imagePreview) {
      state.aiStudioImagePreview = structured.imagePreview;
    }
    if (result.isError || structured.ok === false) {
      const errMsg =
        structured.error?.message ?? structured.summary ?? "操作失败（原件与输入已保留）。";
      const next = structured.error?.nextAction ? ` ${structured.error.nextAction}` : "";
      state.aiStudioImageError = `${errMsg}${next}`;
      state.liveMessage = state.aiStudioImageError;
      return;
    }
    if (options?.clearPromptOnSuccess) {
      state.aiStudioImagePromptInput = "";
    }
    if (options?.clearImportPathOnSuccess) {
      state.aiStudioImageImportPath = "";
    }
    state.aiStudioImageFeedback = structured.summary ?? "操作已完成。";
    state.liveMessage = state.aiStudioImageFeedback;
  } catch (error) {
    if (isStaleScopeDiscardedError(error)) return;
    state.aiStudioImageError =
      error instanceof Error ? `操作失败：${error.message}` : "操作失败，请重试。";
  } finally {
    state.busy = false;
    render(options?.focusAfter);
  }
}

async function callAiStudioDraftTool(
  args: Record<string, unknown>,
  options: { liveMessage?: string; silent?: boolean; focusAfter?: string | null; stayInToolId?: string } = {},
): Promise<void> {
  if (!state.canCallServerTools) return;
  if (!options.silent) {
    state.busy = true;
    if (options.stayInToolId) {
      state.aiStudioToolError = null;
      state.aiStudioPreviewMessage = null;
    } else {
      state.aiStudioError = null;
    }
    render(options.focusAfter);
  }
  try {
    const result = await app.callServerTool({ name: "hub_app_aistudio_draft", arguments: args });
    const structured = result.structuredContent as
      | {
          ok?: boolean;
          action?: string;
          summary?: string;
          draft?: AiStudioDraftDetail;
          snapshot?: unknown;
          error?: { message?: string };
        }
      | undefined;

    if (structured?.snapshot) {
      ingestSnapshotFromStructuredContent(structured.snapshot, {
        liveMessage: options.silent ? undefined : options.liveMessage ?? structured.summary,
      });
    }

    if (structured?.ok === false) {
      const errText = structured.error?.message ?? structured.summary ?? "草稿操作未通过校验。";
      if (options.stayInToolId) {
        state.aiStudioToolError = errText;
      } else {
        state.aiStudioError = errText;
      }
      state.liveMessage = errText;
    } else if (structured?.action === "save_draft" && structured.draft) {
      if (options.stayInToolId) {
        // V18 (#38): Stay inside purpose tool view after saving purpose-bound draft
        state.activeDraftDetail = structured.draft;
        state.editingDraftId = structured.draft.draftId;
        state.aiStudioToolDrafts[options.stayInToolId] = structured.draft.promptText;
        state.aiStudioToolError = null;
        state.aiStudioPreviewMessage = `已保存用途草稿「${structured.draft.title}」（${structured.draft.attachmentCount} 个本地预检附件 · 未上传）。`;
      } else {
        applyDraftDetailToEditor(structured.draft);
      }
      if (!options.silent) {
        state.liveMessage =
          options.liveMessage ?? `已保存本地草稿「${structured.draft.title}」。`;
      }
    } else if (structured?.action === "get_draft" && structured.draft) {
      if (options.stayInToolId) {
        state.activeDraftDetail = structured.draft;
        state.editingDraftId = structured.draft.draftId;
        state.aiStudioToolDrafts[options.stayInToolId] = structured.draft.promptText;
        state.aiStudioToolError = null;
        state.aiStudioPreviewMessage = `已找回草稿「${structured.draft.title}」（${structured.draft.attachmentCount} 个本地预检附件 · 未上传）。`;
      } else {
        applyDraftDetailToEditor(structured.draft);
      }
      if (!options.silent) {
        state.liveMessage = options.liveMessage ?? `已找回草稿「${structured.draft.title}」。`;
      }
    } else if (structured?.action === "close_draft") {
      resetAiStudioDraftEditor(state, state.snapshot?.aistudio?.selectedModel ?? "gemini-2.5-pro");
      state.aiStudioWorkbenchOpen = true;
      if (!options.silent) {
        state.liveMessage = options.liveMessage ?? "已关闭草稿编辑区。";
      }
    }
  } catch (error) {
    if (isStaleScopeDiscardedError(error)) return;
    const msg = error instanceof Error ? error.message : String(error);
    if (options.stayInToolId) {
      state.aiStudioToolError = `草稿操作失败：${msg}`;
    } else {
      state.aiStudioError = `草稿操作失败：${msg}`;
    }
    if (!options.silent) {
      state.liveMessage = `草稿操作失败：${msg}`;
    }
  } finally {
    if (!options.silent) {
      state.busy = false;
      render(options.focusAfter);
    } else if (state.snapshot) {
      render({ background: true });
    }
  }
}

// V18 (#38): Shared safe copy helper for purpose tool prompt text
async function copyToolPromptSafe(toolId: string): Promise<boolean> {
  const text = state.aiStudioToolDrafts[toolId] ?? "";
  if (!text) return false;
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below
  }
  const textarea = document.getElementById("aistudio-tool-prompt") as HTMLTextAreaElement | null;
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

// V18 (#38): Shared submit handler for AI Studio draft editor (supports both type="button" & form submit)
function submitAiStudioDraftForm(): void {
  const title = state.draftTitleInput.trim();
  const promptText = state.draftPromptInput.trim();
  const targetModel = state.draftModelInput.trim() || "gemini-2.5-pro";
  if (!title) {
    state.aiStudioError = "请输入草稿标题。";
    render("#aistudio-draft-title");
    return;
  }
  if (!promptText) {
    state.aiStudioError = "请输入提示词正文。";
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
    // Fallback below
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

// V08 (#28): Selective object handoff helpers
async function copyShareRefToClipboardSafe(shareRef: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(shareRef);
      return true;
    }
  } catch {
    // Fallback below
  }
  const inputEl = rootEl.querySelector<HTMLInputElement>(
    `[data-testid="share-ref-input-${CSS.escape(shareRef)}"]`,
  );
  if (inputEl) {
    try {
      inputEl.focus();
      inputEl.select();
      document.execCommand("copy");
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

async function callAgentShareTool(
  args: Record<string, unknown>,
  options: { jobId?: string; focusAfter?: string | null } = {},
): Promise<void> {
  if (!state.canCallServerTools) return;
  const requestProjectId = state.loadedProjectId;
  state.busy = true;
  state.agentShareError = null;
  render(options.focusAfter ?? null);
  try {
    const result = await app.callServerTool({ name: "hub_app_agent_share", arguments: args });
    const structured = result.structuredContent as
      | {
          ok?: boolean;
          summary?: string;
          agentShare?: { shareRef?: string; items?: unknown[] };
          error?: { message?: string; nextAction?: string };
          snapshot?: unknown;
        }
      | undefined;

    if (structured?.snapshot) {
      ingestSnapshotFromStructuredContent(structured.snapshot, {
        liveMessage: structured.summary,
      });
    }

    if (requestProjectId !== state.loadedProjectId) {
      return;
    }

    if (result.isError || structured?.error) {
      const msg = `${structured?.error?.message ?? "受限交接操作失败。"}${
        structured?.error?.nextAction ? `（${structured.error.nextAction}）` : ""
      }`;
      state.agentShareError = msg;
      state.liveMessage = msg;
    } else {
      const msg = structured?.summary ?? "已完成受限交接操作。";
      state.agentShareError = null;
      state.agentShareFeedback = msg;
      state.liveMessage = msg;
      if (args.action === "create_agent_share") {
        state.agentShareOpenJobId = null;
        state.agentSharePurposeDraft = "";
        if (options.jobId) {
          state.agentShareSelectedByJob[options.jobId] = [];
        }
      }
    }
  } catch (error) {
    if (isStaleScopeDiscardedError(error)) return;
    const msg = `受限交接请求失败：${error instanceof Error ? error.message : String(error)}`;
    state.agentShareError = msg;
    state.liveMessage = msg;
  } finally {
    state.busy = false;
    render(options.focusAfter ?? null);
  }
}

async function callPublicHandoffTool(
  args: Record<string, unknown>,
  options: { handoffRef: string; focusAfter?: string | null },
): Promise<void> {
  if (!state.canCallServerTools) return;
  state.busy = true;
  delete state.handoffImportErrors[options.handoffRef];
  render(options.focusAfter);
  try {
    const result = await app.callServerTool({ name: "hub_handoff", arguments: args });
    const structured = result.structuredContent as
      | {
          ok?: boolean;
          action?: string;
          summary?: string;
          snapshot?: unknown;
          error?: { message?: string };
        }
      | undefined;

    if (structured?.snapshot) {
      ingestSnapshotFromStructuredContent(structured.snapshot, {
        liveMessage: structured.summary,
      });
    }

    if (result.isError || structured?.ok === false) {
      const errMsg = structured?.error?.message ?? structured?.summary ?? "网页结果校验未通过。";
      state.handoffImportErrors[options.handoffRef] = errMsg;
      state.liveMessage = errMsg;
    } else if (structured?.action === "import_result") {
      delete state.handoffImportDrafts[options.handoffRef];
      delete state.handoffImportErrors[options.handoffRef];
      state.liveMessage = structured.summary ?? "已校验并导入网页结果。";
    } else if (structured?.action === "cancel_handoff") {
      delete state.handoffImportDrafts[options.handoffRef];
      delete state.handoffImportErrors[options.handoffRef];
      state.liveMessage = structured.summary ?? "已取消待接手步骤。";
    }
  } catch (error) {
    if (isStaleScopeDiscardedError(error)) return;
    const msg = error instanceof Error ? error.message : String(error);
    state.handoffImportErrors[options.handoffRef] = `网页接手操作失败：${msg}`;
    state.liveMessage = state.handoffImportErrors[options.handoffRef]!;
  } finally {
    state.busy = false;
    render(options.focusAfter);
  }
}

// V13 (#33): Browser-safe Flow image helpers & dual-entry hub_plan / hub_app_submit_manual callers
function parseFlowImageCountClient(raw: string): number {
  const match = /(\d+)/.exec(raw);
  const parsed = match ? Number.parseInt(match[1]!, 10) : 1;
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 8 ? parsed : 1;
}

async function runFlowImageZeroSpendEstimate(): Promise<void> {
  if (!state.canCallServerTools) return;
  const prompt = state.flowPromptDraft.trim();
  if (!prompt) {
    state.flowImageEstimateError = "请先输入画面描述，再预估用量。";
    state.flowImageLastPlan = null;
    state.liveMessage = state.flowImageEstimateError;
    render("#flow-prompt-input");
    return;
  }

  const requestScope = activeScopeEpoch;
  const count = parseFlowImageCountClient(state.flowImageCount);
  const modelId = imageChoice(state.flowImageModel)?.id;
  if (!modelId) {
    state.flowImageLastPlan = null;
    state.flowImageEstimateError = "当前工具不支持此图片模型，请重新选择。";
    render("#flow-image-model");
    return;
  }
  const refPaths = state.flowImageRefsDraft
    .split(/\r?\n|,/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const perItemRaw = state.flowCreditsPerItemDraft.trim();
  let creditsPerItemUpperBound: number | undefined;
  if (perItemRaw !== "") {
    const parsed = Number(perItemRaw);
    if (!Number.isFinite(parsed) || parsed < 0) {
      state.flowImageEstimateError = "单张报价上界必须为非负数字（留空视为未知报价）。";
      state.flowImageLastPlan = null;
      state.liveMessage = state.flowImageEstimateError;
      render("#flow-credits-per-item");
      return;
    }
    creditsPerItemUpperBound = parsed;
  }

  const stepPayload: Record<string, unknown> = {
    stepId: "flow_img_batch",
    title: `Flow 生成 ${count} 张图片（${state.flowImageModel}）`,
    platform: "flow",
    action: "flow:generate_image",
    modelId,
    aspectRatio: state.flowAspectRatio,
    count,
    creditPool: state.flowCreditPool,
    prompt,
    expandPerImage: true,
    ...(refPaths.length > 0 ? { inputs: refPaths } : {}),
    ...(creditsPerItemUpperBound !== undefined ? { creditsPerItemUpperBound } : {}),
  };

  state.busy = true;
  state.flowImageEstimateError = null;
  state.flowPreviewMessage = null;
  render("#btn-flow-image-estimate");
  try {
    const result = await app.callServerTool({
      name: "hub_plan",
      arguments: {
        goal: `Flow 图片生成预估：${prompt.slice(0, 60)}`,
        expandPerImage: true,
        steps: [stepPayload],
      },
    });
    if (requestScope !== activeScopeEpoch || modelId !== imageChoice(state.flowImageModel)?.id) return;
    const structured = result.structuredContent as
      | {
          plan?: PanelViewState["flowImageLastPlan"];
          error?: { message?: string };
          snapshot?: unknown;
        }
      | undefined;
    if (structured?.snapshot) {
      ingestSnapshotFromStructuredContent(structured.snapshot);
    }
    if (result.isError || structured?.error || !structured?.plan) {
      state.flowImageLastPlan = null;
      state.flowImageEstimateError = structured?.error?.message ?? "预估失败，请稍后重试。";
      state.liveMessage = state.flowImageEstimateError;
    } else {
      state.flowImageLastPlan = structured.plan;
      state.flowImageEstimateError = null;
      state.liveMessage = structured.plan.canDispatch
        ? `零消费预估通过（${count} 张），可点击「生成图片」启动。`
        : "零消费预估已拦截，请查看阻塞原因。";
    }
  } catch (error) {
    if (isStaleScopeDiscardedError(error)) return;
    state.flowImageLastPlan = null;
    state.flowImageEstimateError = `调用零消费预估失败：${error instanceof Error ? error.message : String(error)}`;
    state.liveMessage = state.flowImageEstimateError;
  } finally {
    state.busy = false;
    render("#btn-flow-image-estimate");
  }
}

async function submitFlowImageManualPlan(): Promise<void> {
  if (!state.canCallServerTools) return;
  const plan = state.flowImageLastPlan;
  if (!imageChoice(state.flowImageModel) || !plan || !plan.canDispatch) {
    state.flowImageEstimateError = "请先完成零消费预估并通过校验后再生成图片。";
    render("#btn-flow-image-estimate");
    return;
  }

  state.busy = true;
  state.flowImageEstimateError = null;
  render("#btn-flow-image-generate");
  try {
    const result = await app.callServerTool({
      name: "hub_app_submit_manual",
      arguments: {
        planId: plan.planId,
        policyVersion: plan.policyVersion,
        requestKey: `panel-flow-img-${plan.planId}-v${plan.policyVersion}`,
        manualSingleRun: true,
        source: "panel",
      },
    });
    const structured = result.structuredContent as
      | {
          result?: { message?: string };
          error?: { message?: string; nextAction?: string };
          snapshot?: unknown;
        }
      | undefined;
    if (structured?.snapshot) {
      ingestSnapshotFromStructuredContent(structured.snapshot);
    }
    if (result.isError || structured?.error) {
      state.flowImageEstimateError = `${structured?.error?.message ?? "生成启动失败。"}${
        structured?.error?.nextAction ? `（${structured.error.nextAction}）` : ""
      }`;
      state.liveMessage = state.flowImageEstimateError;
    } else {
      state.flowImageLastPlan = null;
      state.liveMessage = structured?.result?.message ?? "已启动 Flow 逐张图片生成。";
    }
  } catch (error) {
    if (isStaleScopeDiscardedError(error)) return;
    state.flowImageEstimateError = `启动生成失败：${error instanceof Error ? error.message : String(error)}`;
    state.liveMessage = state.flowImageEstimateError;
  } finally {
    state.busy = false;
    render("#btn-flow-image-estimate");
  }
}

// V14 (#34): Flow Image Edit, Upscale & Asset Extraction tool callers
function getSelectedFlowEditSourceId(): string {
  if (state.flowEditParentVersionId.trim()) return state.flowEditParentVersionId.trim();
  if (state.flowEditSourceArtifactId.trim()) return state.flowEditSourceArtifactId.trim();
  const snap = state.snapshot;
  const flowPlat = snap?.platforms.find((p) => p.id === "flow");
  const firstImg = flowPlat?.flowImageItems?.find(
    (img) => img.status === "completed" && Boolean(img.relativePath),
  );
  if (firstImg) return firstImg.itemId;
  const firstVer = (flowPlat?.flowImageVersions ?? snap?.flowImageVersions ?? []).find(
    (v) => v.status === "completed",
  );
  return firstVer?.versionId ?? "";
}

async function runFlowImageEditInspect(): Promise<void> {
  if (!state.canCallServerTools) return;
  const sourceId = getSelectedFlowEditSourceId();
  const extraRefs = state.flowEditExtraRefsDraft
    .split(/\r?\n|,/)
    .map((s) => s.trim())
    .filter(Boolean);

  state.busy = true;
  state.flowEditFeedback = null;
  render("#btn-flow-edit-inspect");
  try {
    const result = await app.callServerTool({
      name: "hub_app_artifacts",
      arguments: {
        action: "flow_inspect_image_edit",
        editOperation: state.flowEditOperation,
        ...(sourceId ? { sourceArtifactId: sourceId } : {}),
        ...(extraRefs.length > 0 ? { extraReferencePaths: extraRefs } : {}),
        creditPool: state.flowCreditPool,
      },
    });
    const structured = result.structuredContent as
      | {
          editCapability?: FlowImageEditCapabilityView;
          error?: { message?: string };
          snapshot?: unknown;
        }
      | undefined;
    if (structured?.snapshot) {
      ingestSnapshotFromStructuredContent(structured.snapshot);
    }
    if (result.isError || structured?.error || !structured?.editCapability) {
      state.flowEditFeedback = {
        ok: false,
        text: structured?.error?.message ?? "核验编辑能力失败。",
      };
    } else {
      state.flowEditCapability = structured.editCapability;
      state.flowEditFeedback = {
        ok: structured.editCapability.channel !== "blocked",
        text: `${structured.editCapability.operationLabel}：${structured.editCapability.channelLabel} · ${structured.editCapability.reason}`,
      };
    }
    state.liveMessage = state.flowEditFeedback.text;
  } catch (error) {
    if (isStaleScopeDiscardedError(error)) return;
    state.flowEditFeedback = {
      ok: false,
      text: `核验失败：${error instanceof Error ? error.message : String(error)}`,
    };
  } finally {
    state.busy = false;
    render("#btn-flow-edit-inspect");
  }
}

async function runFlowImageEditExecute(): Promise<void> {
  if (!state.canCallServerTools) return;
  const sourceId = getSelectedFlowEditSourceId();
  if (!sourceId) {
    state.flowEditFeedback = { ok: false, text: "请先选择要编辑的 Flow 原图或版本。" };
    render("#flow-edit-source");
    return;
  }
  const extraRefs = state.flowEditExtraRefsDraft
    .split(/\r?\n|,/)
    .map((s) => s.trim())
    .filter(Boolean);

  state.busy = true;
  state.flowEditFeedback = null;
  render("#btn-flow-edit-execute");
  try {
    const result = await app.callServerTool({
      name: "hub_app_artifacts",
      arguments: {
        action: "flow_edit_image",
        sourceArtifactId: sourceId,
        ...(state.flowEditParentVersionId ? { parentVersionId: state.flowEditParentVersionId } : {}),
        editOperation: state.flowEditOperation,
        instruction: state.flowEditInstruction,
        ...(extraRefs.length > 0 ? { extraReferencePaths: extraRefs } : {}),
        creditPool: state.flowCreditPool,
      },
    });
    const structured = result.structuredContent as
      | {
          editCapability?: FlowImageEditCapabilityView;
          editResult?: {
            ok?: boolean;
            channel?: string;
            reason?: string;
            handoffRef?: string;
          };
          error?: { message?: string };
          snapshot?: unknown;
        }
      | undefined;
    if (structured?.snapshot) {
      ingestSnapshotFromStructuredContent(structured.snapshot);
    }
    if (structured?.editCapability) {
      state.flowEditCapability = structured.editCapability;
    }
    if (result.isError || structured?.error || !structured?.editResult?.ok) {
      state.flowEditFeedback = {
        ok: false,
        text:
          structured?.editResult?.reason ??
          structured?.error?.message ??
          "执行或准备编辑失败（原图未受影响）。",
      };
    } else {
      if (structured.editResult.handoffRef) {
        state.flowEditHandoffRefDraft = structured.editResult.handoffRef;
      }
      state.flowEditFeedback = {
        ok: true,
        text: structured.editResult.reason ?? "已完成编辑准备或执行。",
      };
    }
    state.liveMessage = state.flowEditFeedback.text;
  } catch (error) {
    if (isStaleScopeDiscardedError(error)) return;
    state.flowEditFeedback = {
      ok: false,
      text: `执行编辑失败：${error instanceof Error ? error.message : String(error)}`,
    };
  } finally {
    state.busy = false;
    render("#btn-flow-edit-execute");
  }
}

async function runFlowImageEditImport(): Promise<void> {
  if (!state.canCallServerTools) return;
  const handoffRef = state.flowEditHandoffRefDraft.trim();
  const importPath = state.flowEditImportPathDraft.trim();
  const sourceId = getSelectedFlowEditSourceId();
  if (!importPath) {
    state.flowEditFeedback = { ok: false, text: "请先输入已授权导出的图片路径。" };
    render("#flow-edit-import-path");
    return;
  }

  state.busy = true;
  state.flowEditFeedback = null;
  render("#btn-flow-edit-import");
  try {
    const result = await app.callServerTool({
      name: "hub_app_artifacts",
      arguments: {
        action: "flow_import_edited_image",
        ...(handoffRef ? { handoffRef } : {}),
        ...(sourceId ? { sourceArtifactId: sourceId } : {}),
        filePath: importPath,
        editOperation: state.flowEditOperation,
        instruction: state.flowEditInstruction,
      },
    });
    const structured = result.structuredContent as
      | {
          importResult?: { summary?: string };
          error?: { message?: string };
          snapshot?: unknown;
        }
      | undefined;
    if (structured?.snapshot) {
      ingestSnapshotFromStructuredContent(structured.snapshot);
    }
    if (result.isError || structured?.error) {
      state.flowEditFeedback = {
        ok: false,
        text: structured?.error?.message ?? "导入网页编辑结果失败。",
      };
    } else {
      state.flowEditHandoffRefDraft = "";
      state.flowEditImportPathDraft = "";
      state.flowEditFeedback = {
        ok: true,
        text: structured?.importResult?.summary ?? "已校验并导入网页编辑结果。",
      };
    }
    state.liveMessage = state.flowEditFeedback.text;
  } catch (error) {
    if (isStaleScopeDiscardedError(error)) return;
    state.flowEditFeedback = {
      ok: false,
      text: `导入失败：${error instanceof Error ? error.message : String(error)}`,
    };
  } finally {
    state.busy = false;
    render("#btn-flow-edit-import");
  }
}

async function callServerToolSafe(
  name: string,
  args: Record<string, unknown>,
  options: {
    liveMessage?: string;
    silent?: boolean;
    syncTab?: boolean;
    focusAfter?: string | null;
    isPoll?: boolean;
  } = {},
): Promise<void> {
  if (!state.canCallServerTools) return;

  const isPoll = options.isPoll || name === "hub_app_poll";
  const isProjectSwitch = name === "hub_app_select_project";
  const requestScopeEpoch = isProjectSwitch ? activeScopeEpoch + 1 : activeScopeEpoch;
  const requestProjectId = isProjectSwitch ? null : state.loadedProjectId;
  const seq = isPoll ? ++pollRequestSeq : undefined;
  if (isPoll) {
    pollInFlight = true;
  }

  const forwardedArgs =
    state.snapshot?.session?.sessionId && !("sessionId" in args)
      ? { ...args, sessionId: state.snapshot.session.sessionId }
      : args;

  if (!options.silent) {
    state.busy = true;
    render(options.focusAfter);
  }
  try {
    const result = await app.callServerTool({ name, arguments: forwardedArgs });
    const structured = result.structuredContent;

    if (
      name === "hub_app_poll" &&
      structured &&
      typeof structured === "object" &&
      (structured as { changed?: boolean }).changed === false
    ) {
      if (seq !== undefined && seq > highestAppliedPollSeq) {
        highestAppliedPollSeq = seq;
      }
      if (!options.silent) {
        state.liveMessage = options.liveMessage ?? "状态已是最新。";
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

    const updated = ingestSnapshotFromStructuredContent(structured, {
      liveMessage: options.silent ? undefined : resultMessage ?? options.liveMessage,
      syncTabFromServer: options.syncTab ?? false,
      fromPollSeq: seq,
      requestScopeEpoch,
      requestProjectId,
      isProjectSwitch,
    });

    if (name === "hub_app_cross_platform_r31" && requestScopeEpoch === activeScopeEpoch) {
      const reply = structured as { ok?: boolean; manifestJson?: string; pipeline?: { pipelineId?: string } } | undefined;
      state.crossPlatformNotice = updated ? resultMessage ?? "请核对任务状态。" : null;
      state.crossPlatformManifest = updated && !result.isError && reply?.ok && args.action === "export_manifest" &&
        typeof args.pipelineId === "string" && reply.pipeline?.pipelineId === args.pipelineId &&
        typeof reply.manifestJson === "string" ? { pipelineId: args.pipelineId, json: reply.manifestJson } : null;
    }

    if (!updated && !options.silent && seq === undefined && requestScopeEpoch === activeScopeEpoch) {
      state.connectionError = "服务端返回了无法识别的状态结构，请点击刷新重试。";
    }

    if (updated && name !== "hub_app_poll" && needsChallengeTokenHydration(state.snapshot)) {
      const hydrationSeq = ++pollRequestSeq;
      const hydrationEpoch = activeScopeEpoch;
      const hydrationProjectId = state.loadedProjectId;
      const pollRes = await app.callServerTool({
        name: "hub_app_poll",
        arguments: {
          refresh: true,
          ...(state.snapshot?.session?.sessionId ? { sessionId: state.snapshot.session.sessionId } : {}),
        },
      });
      ingestSnapshotFromStructuredContent(pollRes.structuredContent, {
        fromPollSeq: hydrationSeq,
        requestScopeEpoch: hydrationEpoch,
        requestProjectId: hydrationProjectId,
      });
    }
  } catch (error) {
    if (isStaleScopeDiscardedError(error)) return;
    if (name === "hub_app_cross_platform_r31" && requestScopeEpoch === activeScopeEpoch) {
      state.crossPlatformNotice = "未收到任务回报，请刷新原任务核对。";
    }
    if (!options.silent) {
      const msg = error instanceof Error ? error.message : String(error);
      state.connectionError = `与 AI Hub 服务通信失败：${msg}`;
    }
  } finally {
    if (isPoll) {
      pollInFlight = false;
    }
    if (!options.silent) {
      state.busy = false;
      render(options.focusAfter);
    } else if (state.snapshot) {
      render({ background: true });
    }
  }
}

function scheduleNextPoll(): void {
  if (pollTimer !== null) {
    window.clearTimeout(pollTimer);
  }
  const delay = document.hidden ? IDLE_POLL_INTERVAL_MS : ACTIVE_POLL_INTERVAL_MS;
  pollTimer = window.setTimeout(async () => {
    if (!state.busy && !pollInFlight && state.canCallServerTools) {
      const sinceVersion = state.snapshot?.stateVersion;
      await callServerToolSafe(
        "hub_app_poll",
        sinceVersion !== undefined ? { sinceVersion } : { refresh: true },
        { silent: true, syncTab: !hasReceivedInitialSnapshot, isPoll: true },
      );
    }
    scheduleNextPoll();
  }, delay);
}

async function selectTab(nextTab: HubTabId, focusTarget: string | null): Promise<void> {
  const normalized = normalizePanelTab(nextTab);
  if (state.activeTab === normalized && focusTarget === null) {
    return;
  }
  state.activeTab = normalized;
  if (isMainTab(normalized)) {
    state.lastMainTab = normalized;
  }
  // Keep routine tab switches quiet in aria-live to avoid noisy screen-reader announcements
  render({
    focusSelector: focusTarget,
    resetScroll: true,
  });

  if (state.canCallServerTools) {
    try {
      await app.callServerTool({
        name: "hub_app_set_tab",
        arguments: { tab: normalized },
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
      (action === "tighten" ? "用户在设置中收紧上限" : "用户在设置中提交授权与预算提案");
    await callServerToolSafe(
      "hub_policy",
      { action, reason, changes },
      {
        liveMessage: action === "tighten" ? "已收紧上限。" : "已提交策略变更提案。",
        focusAfter: "#btn-toggle-policy-form",
      },
    );
    if (!state.snapshot?.error) {
      state.showPolicyForm = false;
      render("#btn-toggle-policy-form");
    }
  } catch (error) {
    if (isStaleScopeDiscardedError(error)) return;
    state.liveMessage = error instanceof Error ? error.message : String(error);
    render("#btn-submit-proposal");
  }
}

// Register host listeners BEFORE app.connect() so no initial notification is missed.
app.ontoolinput = () => {
  if (!state.snapshot) {
    state.liveMessage = "正在加载 AI Hub…";
    render(null);
  }
};

app.ontoolresult = (result) => {
  const isInitial = !hasReceivedInitialSnapshot;
  const updated = ingestSnapshotFromStructuredContent(result.structuredContent, {
    syncTabFromServer: isInitial,
    fromHostNotification: true,
  });
  if (updated) {
    render({ resetScroll: isInitial, background: !isInitial });
    if (needsChallengeTokenHydration(state.snapshot) && state.canCallServerTools) {
      void callServerToolSafe("hub_app_poll", { refresh: true }, { silent: true, isPoll: true });
    }
  }
};

app.ontoolcancelled = () => {
  state.busy = false;
  state.liveMessage = "当前操作已取消，可刷新核对状态。";
  render();
};

app.onhostcontextchanged = (ctx) => {
  applyHostContext(ctx);
};

// 0.4 Stage 02: Reusable Source Picker helpers (pick, preview, remove, drag/drop & paste)
function encodeBytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const slice = bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function isValidSourcePickerTarget(val: string | undefined): val is SourcePickerTargetId {
  return (
    val === "flow_image_refs" ||
    val === "flow_video_start" ||
    val === "flow_video_end" ||
    val === "flow_video_refs" ||
    val === "flow_edit_refs" ||
    val === "colab_upload" ||
    val === "aistudio_chat" ||
    val === "aistudio_image" ||
    val === "aistudio_audio"
  );
}

function syncSourcePickerTargetToField(target: SourcePickerTargetId): void {
  const items = state.sourcePickerSelectedByTarget[target] ?? [];
  const joined = items.map((x) => x.authorizedPath).join("\n");
  const first = items[0]?.authorizedPath ?? "";

  switch (target) {
    case "flow_image_refs":
      if (state.loadedProjectId) {
        hydratedFlowComposerScopeKey = `${state.loadedProjectId}\0${state.loadedAccountAlias ?? ""}`;
      }
      state.flowImageRefsDraft = joined;
      state.flowImageLastPlan = null;
      state.flowImageEstimateError = null;
      void persistFlowComposerScopedDraftNow();
      break;
    case "flow_video_start":
      state.flowVideoStartFramePath = first;
      state.flowVideoMultiStartFramePath = first;
      state.flowVideoEstimate = null;
      if (state.flowVideoMultiPreview) state.flowVideoMultiDirty = true;
      state.flowVideoMultiTracker.syncContext(buildFlowVideoMultiDraftKey(state));
      break;
    case "flow_video_end":
      state.flowVideoEndFramePath = first;
      state.flowVideoMultiEndFramePath = first;
      state.flowVideoEstimate = null;
      if (state.flowVideoMultiPreview) state.flowVideoMultiDirty = true;
      state.flowVideoMultiTracker.syncContext(buildFlowVideoMultiDraftKey(state));
      break;
    case "flow_video_refs":
      state.flowVideoReferencePaths = joined;
      state.flowVideoMultiRefPathsText = joined;
      state.flowVideoEstimate = null;
      if (state.flowVideoMultiPreview) state.flowVideoMultiDirty = true;
      state.flowVideoMultiTracker.syncContext(buildFlowVideoMultiDraftKey(state));
      break;
    case "flow_edit_refs":
      state.flowEditExtraRefsDraft = joined;
      break;
    case "colab_upload": {
      state.colabR10LocalFile = first;
      state.colabFilesUploadLocalPath = first;
      const curRemote = state.colabR10RemotePath.trim();
      if (
        items[0]?.fileName &&
        (!curRemote || curRemote === "/content" || curRemote === "/content/")
      ) {
        state.colabR10RemotePath = `/content/${items[0].fileName}`;
      }
      break;
    }
    case "aistudio_chat":
      state.aiStudioChatAttachmentsInput = joined;
      state.aiStudioChatDisclosure = null;
      break;
    case "aistudio_image":
      state.aiStudioImageRefsInput = joined;
      state.aiStudioImagePreview = null;
      break;
    case "aistudio_audio":
      state.aiStudioAudioPathInput = first;
      state.aiStudioAudioInspection = null;
      state.aiStudioAudioUploadDisclosure = null;
      break;
  }
}

async function loadSourcePickerCandidates(): Promise<void> {
  if (!state.canCallServerTools) return;
  const originEpoch = activeScopeEpoch;
  const originProjectId = state.loadedProjectId;
  const originAccount = state.loadedAccountAlias ?? "";
  state.sourcePickerLoading = true;
  state.sourcePickerError = null;
  render();
  try {
    const res = await app.callServerTool({
      name: "hub_app_scoped_task",
      arguments: {
        action: "list_authorized_inputs",
        ...(originProjectId ? { projectId: originProjectId } : {}),
        ...(originAccount ? { accountAlias: originAccount } : {}),
        mediaFilter: state.sourcePickerMediaFilter,
        ...(state.snapshot?.session?.sessionId
          ? { sessionId: state.snapshot.session.sessionId }
          : {}),
      },
    });
    if (originEpoch !== activeScopeEpoch) return;
    const sc = res.structuredContent as
      | {
          ok?: boolean;
          message?: string;
          authorizedInputs?: SourcePickerEntryView[];
          result?: {
            ok?: boolean;
            message?: string;
            authorizedInputs?: SourcePickerEntryView[];
          };
          snapshot?: unknown;
        }
      | undefined;
    if (sc?.snapshot) {
      ingestSnapshotFromStructuredContent(sc.snapshot, {
        requestScopeEpoch: originEpoch,
        requestProjectId: originProjectId,
      });
    }
    if (originEpoch !== activeScopeEpoch) return;
    const payload = sc?.result ?? sc;
    if (res.isError || payload?.ok === false) {
      state.sourcePickerError = payload?.message ?? "读取可选素材列表失败。";
      state.sourcePickerErrorTarget = state.sourcePickerTarget;
      state.sourcePickerCandidates = [];
    } else {
      state.sourcePickerCandidates = Array.isArray(payload?.authorizedInputs)
        ? payload.authorizedInputs
        : [];
    }
  } catch (err) {
    if (isStaleScopeDiscardedError(err)) return;
    state.sourcePickerError = err instanceof Error ? err.message : String(err);
    state.sourcePickerErrorTarget = state.sourcePickerTarget;
  } finally {
    if (originEpoch === activeScopeEpoch) {
      state.sourcePickerLoading = false;
      render();
    }
  }
}

async function stageFilesForSourcePicker(
  files: readonly File[],
  target: SourcePickerTargetId,
  multiple: boolean,
): Promise<void> {
  if (!state.canCallServerTools || files.length === 0) return;
  const originEpoch = activeScopeEpoch;
  const originProjectId = state.loadedProjectId;
  const originAccount = state.loadedAccountAlias ?? "";
  state.busy = true;
  state.sourcePickerError = null;
  state.sourcePickerErrorTarget = target;
  render();
  const toStage = multiple ? files : [files[0]!];
  try {
    for (const file of toStage) {
      if (originEpoch !== activeScopeEpoch) return;
      const buf = new Uint8Array(await file.arrayBuffer());
      if (originEpoch !== activeScopeEpoch) return;
      const contentBase64 = encodeBytesToBase64(buf);
      const res = await app.callServerTool({
        name: "hub_app_scoped_task",
        arguments: {
          action: "stage_dropped_input",
          ...(originProjectId ? { projectId: originProjectId } : {}),
          ...(originAccount ? { accountAlias: originAccount } : {}),
          fileName: file.name || "pasted-asset.png",
          contentBase64,
          ...(state.snapshot?.session?.sessionId
            ? { sessionId: state.snapshot.session.sessionId }
            : {}),
        },
      });
      if (originEpoch !== activeScopeEpoch) return;
      const sc = res.structuredContent as
        | {
            ok?: boolean;
            message?: string;
            stagedInput?: SourcePickerEntryView;
            result?: {
              ok?: boolean;
              message?: string;
              stagedInput?: SourcePickerEntryView;
            };
            snapshot?: unknown;
          }
        | undefined;
      if (sc?.snapshot) {
        ingestSnapshotFromStructuredContent(sc.snapshot, {
          requestScopeEpoch: originEpoch,
          requestProjectId: originProjectId,
        });
      }
      if (originEpoch !== activeScopeEpoch) return;
      const payload = sc?.result ?? sc;
      if (res.isError || payload?.ok === false || !payload?.stagedInput) {
        const errMsg = payload?.message ?? "添加素材被安全策略拦截。";
        state.sourcePickerError = errMsg;
        state.sourcePickerErrorTarget = target;
        state.liveMessage = errMsg;
        break;
      }
      const staged = payload.stagedInput;
      const existing = state.sourcePickerSelectedByTarget[target] ?? [];
      if (multiple) {
        if (!existing.some((x) => x.authorizedPath === staged.authorizedPath)) {
          state.sourcePickerSelectedByTarget[target] = [...existing, staged];
        }
      } else {
        state.sourcePickerSelectedByTarget[target] = [staged];
      }
      if (!state.sourcePickerCandidates.some((x) => x.authorizedPath === staged.authorizedPath)) {
        state.sourcePickerCandidates = [staged, ...state.sourcePickerCandidates];
      }
      syncSourcePickerTargetToField(target);
      state.liveMessage = `已添加受控素材「${staged.fileName}」。`;
    }
  } catch (err) {
    if (isStaleScopeDiscardedError(err)) return;
    const msg = err instanceof Error ? err.message : String(err);
    state.sourcePickerError = msg;
    state.sourcePickerErrorTarget = target;
    state.liveMessage = msg;
  } finally {
    state.busy = false;
    if (originEpoch === activeScopeEpoch) {
      render(
        state.sourcePickerOpen
          ? "#btn-source-picker-browse"
          : `#btn-source-picker-${CSS.escape(target)}`,
      );
    }
  }
}

function closeSourcePickerModal(): void {
  const restoreSel = state.sourcePickerReturnFocusSelector ?? `#tab-${state.lastMainTab}`;
  state.sourcePickerOpen = false;
  state.sourcePickerTarget = null;
  state.sourcePickerError = null;
  state.sourcePickerErrorTarget = null;
  state.sourcePickerModalPreviewFileId = null;
  state.sourcePickerReturnFocusSelector = null;
  render(restoreSel);
}

// Track Chinese / CJK IME composition so background polling never interrupts typing!
rootEl.addEventListener("compositionstart", () => {
  isImeComposing = true;
});

rootEl.addEventListener("compositionend", () => {
  isImeComposing = false;
  if (pendingRenderAfterComposition) {
    pendingRenderAfterComposition = false;
    window.requestAnimationFrame(() => {
      if (!isImeComposing) {
        render({ background: true });
      }
    });
  }
});

// Delegated clicks
rootEl.addEventListener("click", (event) => {
  const target = (event.target as HTMLElement | null)?.closest<HTMLElement>("[data-action]");
  if (!target) return;
  const action = target.dataset.action;

  if (action === "switch-tab") {
    const rawTab = target.dataset.tab;
    if (rawTab) {
      const normalized = normalizePanelTab(rawTab);
      const focusSel = isMainTab(normalized) ? `#tab-${normalized}` : null;
      void selectTab(normalized, focusSel);
    }
    return;
  }

  // 0.4 Stage 02: Overview zero-spend direct form openers (never auto-submits or spends)
  if (action === "quick-open-form") {
    const rawTab = target.dataset.targetTab;
    const flowMode = target.dataset.flowMode as FlowModeId | undefined;
    if (rawTab === "flow") {
      state.flowMode = flowMode === "video" || flowMode === "edit" ? flowMode : "image";
      void selectTab("flow", "#flow-prompt-input");
    } else if (rawTab === "colab") {
      void selectTab("colab", "#tab-colab");
    }
    return;
  }

  // 0.4 Stage 02: Reusable Source Picker actions
  if (action === "open-source-picker") {
    const rawTarget = target.dataset.sourceTarget;
    if (!isValidSourcePickerTarget(rawTarget)) return;
    const multiple = target.dataset.sourceMultiple !== "false";
    const rawFilter = target.dataset.sourceFilter as SourcePickerMediaFilterId | undefined;
    state.sourcePickerOpen = true;
    state.sourcePickerTarget = rawTarget;
    state.sourcePickerMultiple = multiple;
    state.sourcePickerMediaFilter = rawFilter ?? "all";
    state.sourcePickerError = null;
    state.sourcePickerModalPreviewFileId = null;
    state.sourcePickerReturnFocusSelector = target.id
      ? `#${CSS.escape(target.id)}`
      : `[data-testid="btn-open-source-picker-${CSS.escape(rawTarget)}"]`;
    render("#btn-source-picker-browse");
    void loadSourcePickerCandidates();
    return;
  }

  if (action === "close-source-picker") {
    closeSourcePickerModal();
    return;
  }

  if (action === "source-picker-set-filter") {
    const nextFilter = (target.dataset.filter as SourcePickerMediaFilterId | undefined) ?? "all";
    state.sourcePickerMediaFilter = nextFilter;
    render(`[data-testid="source-picker-filter-${CSS.escape(nextFilter)}"]`);
    void loadSourcePickerCandidates();
    return;
  }

  if (action === "source-picker-browse") {
    const fileInput = rootEl.querySelector<HTMLInputElement>("#source-picker-file-input");
    fileInput?.click();
    return;
  }

  if (action === "source-picker-preview-candidate") {
    const fileId = target.dataset.fileId ?? null;
    state.sourcePickerModalPreviewFileId =
      state.sourcePickerModalPreviewFileId === fileId ? null : fileId;
    render(fileId ? `[data-testid="source-picker-preview-btn-${CSS.escape(fileId)}"]` : null);
    return;
  }

  if (action === "source-picker-toggle-candidate") {
    const pickerTarget = state.sourcePickerTarget;
    const fileId = target.dataset.fileId;
    if (!pickerTarget || !fileId) return;
    const cand = state.sourcePickerCandidates.find((c) => c.fileId === fileId);
    if (!cand) return;
    const current = state.sourcePickerSelectedByTarget[pickerTarget] ?? [];
    const exists = current.some((x) => x.authorizedPath === cand.authorizedPath);
    if (exists) {
      state.sourcePickerSelectedByTarget[pickerTarget] = current.filter(
        (x) => x.authorizedPath !== cand.authorizedPath,
      );
    } else if (state.sourcePickerMultiple) {
      state.sourcePickerSelectedByTarget[pickerTarget] = [...current, cand];
    } else {
      state.sourcePickerSelectedByTarget[pickerTarget] = [cand];
    }
    syncSourcePickerTargetToField(pickerTarget);
    render(`[data-testid="source-picker-toggle-btn-${CSS.escape(fileId)}"]`);
    return;
  }

  if (action === "source-chip-toggle-preview") {
    const rawTarget = target.dataset.sourceTarget;
    const fileId = target.dataset.fileId;
    if (!isValidSourcePickerTarget(rawTarget) || !fileId) return;
    const key = `${rawTarget}:${fileId}`;
    state.sourcePickerInlinePreviewFileId =
      state.sourcePickerInlinePreviewFileId === key ? null : key;
    render(`[data-testid="source-chip-preview-${CSS.escape(rawTarget)}-${CSS.escape(fileId)}"]`);
    return;
  }

  if (action === "remove-source-chip") {
    const rawTarget = target.dataset.sourceTarget;
    const fileId = target.dataset.fileId;
    if (!isValidSourcePickerTarget(rawTarget) || !fileId) return;
    const current = state.sourcePickerSelectedByTarget[rawTarget] ?? [];
    state.sourcePickerSelectedByTarget[rawTarget] = current.filter((x) => x.fileId !== fileId);
    if (state.sourcePickerInlinePreviewFileId === `${rawTarget}:${fileId}`) {
      state.sourcePickerInlinePreviewFileId = null;
    }
    syncSourcePickerTargetToField(rawTarget);
    render(`#btn-source-picker-${CSS.escape(rawTarget)}`);
    return;
  }

  // 0.4 Stage 02 (H8): Stop or reconcile shared scoped tasks directly from Task Center
  if (action === "scoped-task-stop" || action === "scoped-task-reconcile") {
    const taskId = target.dataset.taskId;
    if (!taskId || !state.canCallServerTools) return;
    const originEpoch = activeScopeEpoch;
    const originProjectId = state.loadedProjectId;
    const originAccount = state.loadedAccountAlias ?? "";
    state.busy = true;
    render();
    void (async () => {
      try {
        const res = await app.callServerTool({
          name: "hub_app_scoped_task",
          arguments:
            action === "scoped-task-stop"
              ? {
                  action: "stop",
                  taskId,
                  ...(originProjectId ? { projectId: originProjectId } : {}),
                  ...(originAccount ? { accountAlias: originAccount } : {}),
                }
              : {
                  action: "reconcile",
                  taskId,
                  resolution: "confirmed_unsubmitted",
                  ...(originProjectId ? { projectId: originProjectId } : {}),
                  ...(originAccount ? { accountAlias: originAccount } : {}),
                },
        });
        if (originEpoch !== activeScopeEpoch) return;
        const sc = res.structuredContent as
          | { message?: string; snapshot?: unknown }
          | undefined;
        if (sc?.snapshot) {
          ingestSnapshotFromStructuredContent(sc.snapshot, {
            liveMessage: sc.message,
            requestScopeEpoch: originEpoch,
            requestProjectId: originProjectId,
          });
        }
      } catch (err) {
        if (isStaleScopeDiscardedError(err)) return;
        state.liveMessage = err instanceof Error ? err.message : String(err);
      } finally {
        state.busy = false;
        if (originEpoch === activeScopeEpoch) {
          render("#btn-tasks-back");
        }
      }
    })();
    return;
  }

  if (action === "open-utility-view") {
    const tab = normalizePanelTab(target.dataset.tab);
    const focusSel = tab === "tasks" ? "#btn-tasks-back" : "#btn-settings-back";
    void selectTab(tab, focusSel);
    return;
  }

  if (action === "return-main-tab") {
    const prev = state.lastMainTab;
    void selectTab(prev, `#tab-${prev}`);
    return;
  }

  if (action === "open-settings-section") {
    const section = (target.dataset.section as SettingsSectionId | undefined) ?? "budget";
    state.settingsSection = section;
    void selectTab("settings", "#btn-settings-back");
    return;
  }

  if (action === "settings-set-section") {
    const section = (target.dataset.section as SettingsSectionId | undefined) ?? "budget";
    state.settingsSection = section;
    render(`[data-action="settings-set-section"][data-section="${CSS.escape(section)}"]`);
    return;
  }

  if (action === "task-set-filter") {
    const filter = (target.dataset.taskFilter as TaskFilterId | undefined) ?? "all";
    state.taskFilter = filter;
    render(`[data-action="task-set-filter"][data-task-filter="${CSS.escape(filter)}"]`);
    return;
  }

  // V07 (#27): Reset all 4 filter axes & retry task list reload on error
  if (action === "task-reset-filters") {
    state.taskFilter = "all";
    state.taskSourceFilter = "all";
    state.taskPlatformFilter = "all";
    state.taskScopeFilter = "all";
    state.taskListError = null;
    state.liveMessage = "已重置全部任务筛选条件。";
    render("#task-filter-source");
    return;
  }

  if (action === "task-retry-load") {
    state.taskListError = null;
    void callServerToolSafe(
      "hub_app_poll",
      { refresh: true },
      { liveMessage: "已重新加载任务列表。", focusAfter: "#btn-tasks-back", isPoll: true },
    );
    return;
  }

  // V16 (#36): Flow Video & Scene Editor handlers (strictly routed via hub_artifacts)
  if (action === "flow-video-edit-op") {
    const editOp = target.dataset.editOp as "extend_clip" | "edit_video" | "extract_frame" | undefined;
    const boundary = target.dataset.boundary as
      | "local_processing"
      | "web_handoff"
      | "cloud_regeneration"
      | undefined;
    const versions = state.snapshot?.flowVideoScenes?.versions ?? [];
    const activeVersionId =
      state.flowSceneSelectedVersionId && versions.some((v) => v.versionId === state.flowSceneSelectedVersionId)
        ? state.flowSceneSelectedVersionId
        : versions[0]?.versionId ?? null;
    if (!editOp || !activeVersionId) {
      state.flowSceneFeedback = { ok: false, text: "请先选定一个已有视频版本。" };
      render("#flow-scene-version-select");
      return;
    }
    void callFlowVideoSceneTool(
      {
        action: "flow_video_edit_op",
        editOperation: editOp,
        sourceVersionId: activeVersionId,
        ...(boundary ? { boundaryKind: boundary } : {}),
      },
      `[data-action="flow-video-edit-op"][data-edit-op="${CSS.escape(editOp)}"]`,
    );
    return;
  }

  if (action === "flow-scene-create") {
    const versions = state.snapshot?.flowVideoScenes?.versions ?? [];
    const activeVersionId =
      state.flowSceneSelectedVersionId && versions.some((v) => v.versionId === state.flowSceneSelectedVersionId)
        ? state.flowSceneSelectedVersionId
        : versions[0]?.versionId ?? null;
    const sceneCount = (state.snapshot?.flowVideoScenes?.scenes ?? []).length;
    void callFlowVideoSceneTool(
      {
        action: "flow_manage_scene",
        sceneAction: "create_scene",
        title: state.flowSceneTitleDraft.trim() || `场景 ${sceneCount + 1}`,
        ...(activeVersionId ? { versionIds: [activeVersionId] } : {}),
      },
      '[data-action="flow-scene-create"]',
    );
    return;
  }

  if (action === "flow-scene-add-clip") {
    const summary = state.snapshot?.flowVideoScenes;
    const versions = summary?.versions ?? [];
    const scenes = summary?.scenes ?? [];
    const activeVersionId =
      state.flowSceneSelectedVersionId && versions.some((v) => v.versionId === state.flowSceneSelectedVersionId)
        ? state.flowSceneSelectedVersionId
        : versions[0]?.versionId ?? null;
    const activeSceneId =
      state.flowSceneSelectedSceneId && scenes.some((s) => s.sceneId === state.flowSceneSelectedSceneId)
        ? state.flowSceneSelectedSceneId
        : scenes[0]?.sceneId ?? null;
    if (!activeVersionId || !activeSceneId) {
      state.flowSceneFeedback = { ok: false, text: "请先选择场景与视频版本。" };
      render("#flow-scene-select");
      return;
    }
    void callFlowVideoSceneTool(
      {
        action: "flow_manage_scene",
        sceneAction: "add_clip",
        sceneId: activeSceneId,
        versionId: activeVersionId,
      },
      '[data-action="flow-scene-add-clip"]',
    );
    return;
  }

  if (action === "flow-scene-move") {
    const sceneId = target.dataset.sceneId;
    const clipId = target.dataset.clipId;
    const direction = target.dataset.direction as "move_up" | "move_down" | undefined;
    if (!sceneId || !clipId || !direction) return;
    void callFlowVideoSceneTool(
      {
        action: "flow_manage_scene",
        sceneAction: direction,
        sceneId,
        clipEntryId: clipId,
      },
      `[data-action="flow-scene-move"][data-clip-id="${CSS.escape(clipId)}"]`,
    );
    return;
  }

  if (action === "flow-scene-remove") {
    const sceneId = target.dataset.sceneId;
    const clipId = target.dataset.clipId;
    if (!sceneId || !clipId) return;
    void callFlowVideoSceneTool(
      {
        action: "flow_manage_scene",
        sceneAction: "remove_clip",
        sceneId,
        clipEntryId: clipId,
      },
      "#btn-flow-scene-export",
    );
    return;
  }

  if (action === "flow-scene-export") {
    const scenes = state.snapshot?.flowVideoScenes?.scenes ?? [];
    const activeSceneId =
      state.flowSceneSelectedSceneId && scenes.some((s) => s.sceneId === state.flowSceneSelectedSceneId)
        ? state.flowSceneSelectedSceneId
        : scenes[0]?.sceneId ?? null;
    if (!activeSceneId) {
      state.flowSceneFeedback = { ok: false, text: "请先创建或选择要导出的场景。" };
      render("#btn-flow-scene-export");
      return;
    }
    void callFlowVideoSceneTool(
      {
        action: "flow_export_scene",
        sceneId: activeSceneId,
      },
      "#btn-flow-scene-export",
    );
    return;
  }

  if (action === "flow-set-mode") {
    const mode = (target.dataset.flowMode as FlowModeId | undefined) ?? "image";
    state.flowMode = mode;
    state.flowPreviewMessage = null;
    render(`[data-action="flow-set-mode"][data-flow-mode="${CSS.escape(mode)}"]`);
    return;
  }

  if (action === "flow-preview-estimate") {
    const prompt = state.flowPromptDraft.trim();
    if (!prompt) {
      state.flowPreviewMessage = "请先输入画面或视频描述，再预估用量。";
      render("#flow-prompt-input");
      return;
    }
    const detail =
      state.flowMode === "video"
        ? `${state.flowVideoT2vModel} · ${state.flowVideoT2vDuration}s · ${state.flowVideoMode}`
        : `${state.flowImageModel} · ${state.flowAspectRatio} · ${state.flowImageCount}`;
    state.flowPreviewMessage = `已保留输入（${detail}）。当前为本地预估草稿，不会上传或扣用积分；请在设置中核对连接与预算上限后再发起执行。`;
    render("#btn-flow-preview");
    return;
  }

  // V13 (#33): Flow Image mode zero-spend estimate & manual single-run submit
  if (action === "flow-image-estimate") {
    void runFlowImageZeroSpendEstimate();
    return;
  }

  if (action === "flow-image-generate") {
    void submitFlowImageManualPlan();
    return;
  }

  // V14 (#34): Flow Image Edit, Upscale & Asset Extraction handlers
  if (action === "flow-edit-continue") {
    const versionId = target.dataset.versionId ?? "";
    const sourceArtId = target.dataset.sourceArtifactId ?? "";
    state.flowEditParentVersionId = versionId;
    state.flowEditSourceArtifactId = sourceArtId || versionId;
    state.flowEditFeedback = {
      ok: true,
      text: `已选中版本 ${versionId} 作为父版本继续编辑（原图 ${sourceArtId} 保持不变）。`,
    };
    render("#flow-edit-instruction");
    return;
  }

  if (action === "flow-edit-inspect") {
    void runFlowImageEditInspect();
    return;
  }

  if (action === "flow-edit-execute") {
    void runFlowImageEditExecute();
    return;
  }

  if (action === "flow-edit-import") {
    void runFlowImageEditImport();
    return;
  }

  // V15 (#35): Zero-spend spec-bound Flow video estimate via hub_plan
  if (action === "flow-video-estimate") {
    const spec = videoOptions(state, state.snapshot?.platforms.find((p) => p.id === "flow"));
    if (spec.error) {
      state.flowVideoSubmitError = spec.error;
      state.flowVideoEstimate = null;
      render("#flow-video-model");
      return;
    }
    if (!state.canCallServerTools) {
      state.flowVideoSubmitError = "当前客户端不支持调用服务端核价工具。";
      render("#btn-flow-video-estimate");
      return;
    }
    const prompt = state.flowPromptDraft.trim() || "Flow 视频生成";
    const requestScope = activeScopeEpoch;
    const modelId = state.flowVideoT2vModel;
    const durationSeconds = Number.parseInt(state.flowVideoT2vDuration, 10) || 5;
    const resolution = state.flowVideoT2vResolution;
    const aspectRatio = state.flowVideoT2vAspect;
    const videoInputMode = state.flowVideoInputMode;
    const creditPool = state.flowVideoCreditPool;
    const startFramePath = state.flowVideoStartFramePath.trim() || undefined;
    const endFramePath = state.flowVideoEndFramePath.trim() || undefined;
    const referenceAssetPaths = state.flowVideoReferencePaths
      .split(/[\n,;]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const specKey = `${modelId}|${durationSeconds}s|${resolution}|${aspectRatio}|${videoInputMode}`;

    const step: Record<string, unknown> = {
      stepId: "s_vid_1",
      title: `Flow 视频（${durationSeconds}s ${resolution}）`,
      platform: "flow",
      action: "flow:generate_video",
      modelId,
      durationSeconds,
      resolution,
      aspectRatio,
      count: 1,
      creditPool,
      prompt,
      videoInputMode,
    };
    const upperBoundRaw = state.flowVideoCreditUpperBound.trim();
    if (upperBoundRaw !== "") {
      const upperBoundNum = Number(upperBoundRaw);
      if (Number.isFinite(upperBoundNum) && upperBoundNum >= 0) {
        step.creditsPerItemUpperBound = upperBoundNum;
      }
    }
    if (videoInputMode === "image_to_video" && startFramePath) {
      step.startFramePath = startFramePath;
    } else if (videoInputMode === "first_last_frame") {
      if (startFramePath) step.startFramePath = startFramePath;
      if (endFramePath) step.endFramePath = endFramePath;
    } else if (videoInputMode === "reference_assets" && referenceAssetPaths.length > 0) {
      step.referenceAssetPaths = referenceAssetPaths;
    }

    const attachmentsList =
      videoInputMode === "image_to_video"
        ? startFramePath
          ? [startFramePath]
          : []
        : videoInputMode === "first_last_frame"
          ? [startFramePath, endFramePath].filter((x): x is string => Boolean(x))
          : videoInputMode === "reference_assets"
            ? referenceAssetPaths
            : [];
    const attachmentsSummary =
      attachmentsList.length > 0
        ? `${attachmentsList.length} 个（${attachmentsList.map((p) => p.split(/[\\/]/).pop() ?? p).join("、")}）`
        : "无附件（纯文字）";

    state.busy = true;
    state.flowVideoSubmitError = null;
    state.flowVideoSubmitStatus = null;
    render("#btn-flow-video-estimate");

    void (async () => {
      try {
        const res = await app.callServerTool({
          name: "hub_plan",
          arguments: {
            ...(state.snapshot?.activeProject?.projectId
              ? { projectId: state.snapshot.activeProject.projectId }
              : {}),
            goal: `Flow 视频按规格核价：${specKey}`,
            steps: [step],
          },
        });
        const sc = (res.structuredContent ?? {}) as Record<string, unknown>;
        const plan = (sc.plan ?? sc) as Record<string, unknown>;
        const planSteps = Array.isArray(plan.steps)
          ? (plan.steps as Array<Record<string, unknown>>)
          : [];
        const estList = Array.isArray(planSteps[0]?.estimatedCosts)
          ? (planSteps[0]!.estimatedCosts as Array<Record<string, unknown>>)
          : [];
        const creditEst = estList.find((c) => c.unitKey === "flow_credits");
        const quotedCredits =
          typeof creditEst?.minorUnits === "number" ? creditEst.minorUnits : null;
        const blockers = Array.isArray(plan.blockers)
          ? (plan.blockers as Array<Record<string, unknown>>).map((b) =>
              String(b.message ?? b.code ?? "未知阻塞"),
            )
          : [];
        const errorObj = sc.error as Record<string, unknown> | undefined;
        if (errorObj && blockers.length === 0) {
          blockers.push(String(errorObj.message ?? errorObj.code ?? "核价失败"));
        }
        const canDispatch = Boolean(plan.canDispatch) && !res.isError;
        if (
          requestScope !== activeScopeEpoch || modelId !== state.flowVideoT2vModel ||
          resolution !== state.flowVideoT2vResolution || aspectRatio !== state.flowVideoT2vAspect ||
          String(durationSeconds) !== state.flowVideoT2vDuration || videoInputMode !== state.flowVideoInputMode ||
          creditPool !== state.flowVideoCreditPool
        ) return;
        state.flowVideoEstimate = {
          specKey,
          quotedCredits,
          creditPool,
          attachmentsCount: attachmentsList.length,
          attachmentsSummary,
          quoteExpiresAt:
            typeof plan.generatedAt === "string"
              ? new Date(Date.parse(plan.generatedAt) + 10 * 60 * 1000).toISOString()
              : null,
          canDispatch,
          blockers,
          planId: typeof plan.planId === "string" ? plan.planId : null,
          previewAccountAlias:
            typeof state.snapshot?.policy?.accountAlias === "string"
              ? state.snapshot.policy.accountAlias
              : null,
          prompt,
          modelId,
          durationSeconds,
          resolution,
          aspectRatio,
          videoInputMode,
          startFramePath,
          endFramePath,
          referenceAssetPaths:
            videoInputMode === "reference_assets" ? referenceAssetPaths : undefined,
        };
        if (isHubSnapshot(sc.snapshot)) {
          state.snapshot = sc.snapshot;
        }
        state.liveMessage = canDispatch
          ? `已按规格核价（${specKey}）：${quotedCredits ?? "待定"} 积分，未产生上传或扣用。`
          : `按规格核价已拦截：${blockers[0] ?? "存在不兼容项"}`;
      } catch (err) {
        if (isStaleScopeDiscardedError(err)) return;
        state.flowVideoSubmitError = `按规格核价失败：${err instanceof Error ? err.message : String(err)}`;
      } finally {
        state.busy = false;
        render("#btn-flow-video-estimate");
      }
    })();
    return;
  }

  // V15 (#35): Submit verified spec-bound Flow video plan via hub_app_submit_manual
  if (action === "flow-video-generate") {
    const est = state.flowVideoEstimate;
    if (!est || !est.canDispatch || !est.planId) {
      state.flowVideoSubmitError = "请先点击「按规格核价」并确认无阻塞后，再提交生成视频。";
      render("#btn-flow-video-estimate");
      return;
    }

    state.busy = true;
    state.flowVideoSubmitError = null;
    state.flowVideoSubmitStatus = null;
    render("#btn-flow-video-generate");

    void (async () => {
      try {
        const res = await app.callServerTool({
          name: "hub_app_submit_manual",
          arguments: {
            ...(state.snapshot?.activeProject?.projectId
              ? { projectId: state.snapshot.activeProject.projectId }
              : {}),
            planId: est.planId,
            requestKey: `panel_fvid_${Date.now().toString(36)}`,
            dispatchMode: "async",
            manualSingleRun: true,
          },
        });
        const sc = (res.structuredContent ?? {}) as Record<string, unknown>;
        if (isHubSnapshot(sc.snapshot)) {
          state.snapshot = sc.snapshot;
        }
        const job = sc.job as Record<string, unknown> | undefined;
        const err = sc.error as Record<string, unknown> | undefined;
        if (res.isError || err) {
          state.flowVideoSubmitError = `提交被拦截：${String(err?.message ?? err?.code ?? "请重新核价后重试")}`;
        } else if (job && job.status === "blocked") {
          state.flowVideoSubmitError = `提交已阻断 [${String(job.blockedCode ?? "")}]：${String(job.blockedReason ?? "请重新按规格核价")}`;
        } else {
          state.flowVideoSubmitStatus = `已提交 Flow 视频任务（${est.specKey}），正在跟踪远端状态。`;
          state.flowVideoEstimate = null;
        }
      } catch (err) {
        if (isStaleScopeDiscardedError(err)) return;
        state.flowVideoSubmitError = `视频提交失败：${err instanceof Error ? err.message : String(err)}`;
      } finally {
        state.busy = false;
        render("#btn-flow-video-estimate");
      }
    })();
    return;
  }

  if (action === "studio-expand") {
    const key = target.dataset.section;
    if (key === "advanced" || key === "diagnostics" || key === "check") {
      state.studioExpanded[key] = !state.studioExpanded[key];
      render();
    }
    return;
  }
  if (action === "studio-save" || action === "studio-check" || action === "studio-current") {
    void runStudioAction(action);
    return;
  }
  if (action === "open-aistudio-tool") {
    state.studioExpanded.advanced = false;
    state.studioExpanded.check = false;
    state.studioNotice = "";
    const toolId = target.dataset.toolId;
    if (toolId) {
      // V04 (#24) Preserve catalog scroll offset when entering an AI Studio tool
      const viewEl = rootEl.querySelector<HTMLElement>(".view");
      if (state.activeTab === "aistudio" && !state.selectedAiStudioToolId && viewEl) {
        state.aiStudioCatalogScrollTop = viewEl.scrollTop;
      }
      state.selectedAiStudioToolId = toolId;
      state.aiStudioPreviewMessage = null;
      if (state.activeTab !== "aistudio") {
        void selectTab("aistudio", "#studio-back");
      } else {
        render("#studio-back");
      }
    }
    return;
  }

  // R13 (#61) Flow managed isolated setup & login actions
  if (action === "flow-setup-toggle") {
    state.flowSetupPanelOpen = target.dataset.open !== "false";
    if (!state.flowSetupPanelOpen) {
      state.flowSetupFeedback = null;
    }
    render();
    return;
  }

  if (action === "flow-setup-action") {
    const setupAction = target.dataset.setupAction ?? "inspect";
    const ack = target.dataset.ack === "true";
    void callFlowSetupAction(setupAction, {
      ...(ack ? { disclosureAcknowledged: true } : {}),
      ...(setupAction === "confirm_account_switch" ? { confirmAccountSwitch: true } : {}),
    });
    return;
  }

  // R18 (#66) Flow video edit / extend / local scene disclosure, resume & cancel actions
  if (action === "flow-video-edit-disclose") {
    if (!state.canCallServerTools) return;
    const requestScopeEpoch = activeScopeEpoch;
    const requestProjectId = state.loadedProjectId;
    const requestSessionId = state.snapshot?.session.sessionId;
    state.busy = true;
    render("#btn-flow-r18-disclose");
    void (async () => {
      try {
        const result = await app.callServerTool({
          name: "hub_app_flow_video_edit_r18",
          arguments: {
            action: "disclose_plan",
            sourceVersionId: "v0",
            steps: [
              { kind: "extract_frame", framePosition: "first" },
              {
                kind: "video_extend",
                prompt: "smooth camera continuation",
                aspect: "16:9",
                durationSeconds: 5,
                segments: 1,
                authorizedMaxCredits: 25,
              },
              { kind: "arrange_shots", shotOrderVersionIds: ["v0", "ext1"] },
              { kind: "export_playable_scene" },
            ],
            ...(requestSessionId ? { sessionId: requestSessionId } : {}),
            ...(requestProjectId ? { projectId: requestProjectId } : {}),
          },
        });
        if (requestScopeEpoch !== activeScopeEpoch || requestProjectId !== state.loadedProjectId) {
          return;
        }
        const structured = result.structuredContent as
          | {
              disclosures?: import("../shared/types.js").FlowVideoEditStepDisclosure[];
              snapshot?: unknown;
              message?: string;
            }
          | undefined;
        if (structured?.snapshot) {
          ingestSnapshotFromStructuredContent(structured.snapshot, {
            requestScopeEpoch,
            requestProjectId,
          });
        }
        if (structured?.disclosures) {
          state.flowVideoEditR18Disclosures = structured.disclosures;
        }
        state.liveMessage = structured?.message ?? "已完成视频编辑步骤与收费披露核查。";
      } catch (err) {
        if (isStaleScopeDiscardedError(err)) return;
        if (requestScopeEpoch !== activeScopeEpoch || requestProjectId !== state.loadedProjectId) {
          return;
        }
        state.liveMessage = `步骤披露核查失败：${err instanceof Error ? err.message : String(err)}`;
      } finally {
        if (requestScopeEpoch === activeScopeEpoch) {
          state.busy = false;
          render("#btn-flow-r18-disclose");
        }
      }
    })();
    return;
  }

  if (action === "flow-video-edit-resume" || action === "flow-video-edit-cancel") {
    if (!state.canCallServerTools) return;
    const pipelineId = target.dataset.pipelineId?.trim();
    if (!pipelineId) return;
    const requestScopeEpoch = activeScopeEpoch;
    const requestProjectId = state.loadedProjectId;
    const requestSessionId = state.snapshot?.session.sessionId;
    state.busy = true;
    render(`[data-pipeline-id="${pipelineId}"]`);
    void (async () => {
      try {
        const result = await app.callServerTool({
          name: "hub_app_flow_video_edit_r18",
          arguments: {
            action: action === "flow-video-edit-resume" ? "resume_pipeline" : "cancel_pipeline",
            pipelineId,
            ...(requestSessionId ? { sessionId: requestSessionId } : {}),
            ...(requestProjectId ? { projectId: requestProjectId } : {}),
          },
        });
        if (requestScopeEpoch !== activeScopeEpoch || requestProjectId !== state.loadedProjectId) {
          return;
        }
        const structured = result.structuredContent as
          | {
              snapshot?: unknown;
              message?: string;
            }
          | undefined;
        if (structured?.snapshot) {
          ingestSnapshotFromStructuredContent(structured.snapshot, {
            requestScopeEpoch,
            requestProjectId,
          });
        }
        state.liveMessage =
          structured?.message ??
          (action === "flow-video-edit-resume" ? "已从断点继续执行。" : "已取消后续步骤。");
      } catch (err) {
        if (isStaleScopeDiscardedError(err)) return;
        if (requestScopeEpoch !== activeScopeEpoch || requestProjectId !== state.loadedProjectId) {
          return;
        }
        state.liveMessage = `视频编辑流水线操作失败：${err instanceof Error ? err.message : String(err)}`;
      } finally {
        if (requestScopeEpoch === activeScopeEpoch) {
          state.busy = false;
          render();
        }
      }
    })();
    return;
  }

  // R16 (#64) Verified gflow-cli 0.124.0 5-dim text-to-video limit & pool-isolation check
  if (action === "flow-video-check-5dim") {
    const spec = videoOptions(state, state.snapshot?.platforms.find((p) => p.id === "flow"));
    if (spec.error) {
      state.flowVideoSubmitError = spec.error;
      state.flowVideoEstimate = null;
      render("#flow-video-model");
      return;
    }
    if (!state.canCallServerTools) return;
    const durationSeconds = Number.parseInt(state.flowVideoT2vDuration, 10) || 5;
    const count = Number.parseInt(state.flowVideoT2vCount, 10) || 1;
    const maxRaw = state.flowVideoT2vMaxCredits.trim();
    const authorizedMaxCredits = maxRaw === "" ? null : Number.parseInt(maxRaw, 10);
    const checkedSpec = computeFlowVideoDraftFingerprint(buildFlowVideoMultiDraftKey(state));
    const prevFp = state.flowVideo5DimCheck?.specFingerprint ?? null;
    const requestScopeEpoch = activeScopeEpoch;
    const requestProjectId =
      state.loadedProjectId ?? state.snapshot?.activeProject?.projectId ?? null;
    state.busy = true;
    render("#btn-flow-video-check-5dim");
    void (async () => {
      try {
        const result = await app.callServerTool({
          name: "hub_app_flow_video_t2v",
          arguments: {
            action: "check_limits",
            ...(requestProjectId ? { projectId: requestProjectId } : {}),
            model: state.flowVideoT2vModel,
            durationSeconds,
            resolution: state.flowVideoT2vResolution,
            aspect: state.flowVideoT2vAspect,
            count,
            inputMode: "t2v",
            prompt: state.flowPromptDraft || undefined,
            authorizedMaxCredits: Number.isFinite(authorizedMaxCredits) ? authorizedMaxCredits : null,
            onlyPool: state.flowVideoOnlyPool || null,
            lastCheckedSpecFingerprint: prevFp,
            sessionId: state.snapshot?.session.sessionId,
          },
        });
        if (
          requestScopeEpoch !== activeScopeEpoch ||
          (requestProjectId !== null && requestProjectId !== state.loadedProjectId)
        ) {
          return;
        }
        const structured = result.structuredContent as
          | {
              limitCheck?: import("../shared/types.js").FlowVideoLimitCheckResult;
              snapshot?: unknown;
              message?: string;
            }
          | undefined;
        if (checkedSpec !== computeFlowVideoDraftFingerprint(buildFlowVideoMultiDraftKey(state))) return;
        if (structured?.snapshot) {
          ingestSnapshotFromStructuredContent(structured.snapshot, {
            requestProjectId,
            requestScopeEpoch,
          });
        }
        if (structured?.limitCheck) {
          state.flowVideo5DimCheck = structured.limitCheck;
          state.flowVideo5DimDirty = false;
        }
        state.liveMessage = structured?.message ?? "已完成 5 维视频上限核查。";
      } catch (err) {
        if (isStaleScopeDiscardedError(err)) return;
        if (requestScopeEpoch !== activeScopeEpoch) {
          return;
        }
        state.liveMessage = `5 维上限核查失败：${err instanceof Error ? err.message : String(err)}`;
      } finally {
        if (requestScopeEpoch === activeScopeEpoch) {
          state.busy = false;
          render("#btn-flow-video-check-5dim");
        }
      }
    })();
    return;
  }

  // R17 (#65) Flow multi-asset video (i2v / first_last_frame / r2v) upload manifest preview
  if (action === "flow-video-multi-preview") {
    if (!state.canCallServerTools) return;
    const draftKey = buildFlowVideoMultiDraftKey(state);
    const prevFp =
      state.flowVideoMultiPreview?.limitCheck.specFingerprint ??
      state.flowVideo5DimCheck?.specFingerprint ??
      null;
    const assets = draftKey.assets.map((a) => ({
      role: a.role,
      filePath: a.filePath,
      draftId: draftKey.draftId,
    }));
    const token = state.flowVideoMultiTracker.beginPreviewRequest(draftKey);
    state.busy = true;
    render("#btn-flow-video-multi-preview");
    void (async () => {
      try {
        const requestProjectId =
          draftKey.projectId ??
          state.loadedProjectId ??
          state.snapshot?.activeProject?.projectId ??
          null;
        const result = await app.callServerTool({
          name: "hub_app_flow_video_multi",
          arguments: {
            action: "preview",
            ...(requestProjectId ? { projectId: requestProjectId } : {}),
            mode: draftKey.mode,
            draftId: draftKey.draftId,
            prompt: draftKey.prompt,
            assets,
            authorizedInputDirs: [...(draftKey.authorizedInputDirs ?? [])],
            model: draftKey.model,
            durationSeconds: draftKey.durationSeconds,
            resolution: draftKey.resolution,
            aspect: draftKey.aspect,
            count: draftKey.count,
            authorizedMaxCredits: draftKey.authorizedMaxCredits ?? null,
            onlyPool: draftKey.onlyPool ?? null,
            lastCheckedSpecFingerprint: prevFp,
            sessionId: state.snapshot?.session.sessionId,
          },
        });
        const structured = result.structuredContent as
          | {
              preview?: import("../shared/types.js").FlowMultiAssetVideoPreviewResult;
              snapshot?: unknown;
              message?: string;
            }
          | undefined;
        const currentProjectId =
          state.loadedProjectId ?? state.snapshot?.activeProject?.projectId ?? "global_toolbox";
        const responseSnapProjectId =
          structured?.snapshot &&
          typeof structured.snapshot === "object" &&
          "activeProject" in structured.snapshot
            ? (structured.snapshot as { activeProject?: { projectId?: string | null } })
                .activeProject?.projectId ?? null
            : null;
        const previewProjectIdRaw =
          structured?.preview && typeof structured.preview === "object" && "projectId" in structured.preview
            ? (structured.preview as { projectId?: unknown }).projectId
            : null;
        const previewProjectId =
          typeof previewProjectIdRaw === "string" ? previewProjectIdRaw.trim() || null : null;
        const tokenMatchesCurrentProject =
          !token.projectId || token.projectId === currentProjectId;
        const snapMatchesCurrentProject =
          !responseSnapProjectId || responseSnapProjectId === currentProjectId;
        const previewMatchesCurrentProject =
          !previewProjectId || previewProjectId === currentProjectId;
        if (structured?.snapshot && tokenMatchesCurrentProject && snapMatchesCurrentProject) {
          ingestSnapshotFromStructuredContent(structured.snapshot, {
            requestProjectId: token.projectId,
          });
        }
        if (structured?.preview && tokenMatchesCurrentProject && previewMatchesCurrentProject) {
          const outcome = state.flowVideoMultiTracker.applyPreviewResponse(token, structured.preview);
          if (outcome.accepted) {
            state.flowVideoMultiPreview = structured.preview;
            state.flowVideoMultiDirty = false;
            state.liveMessage = structured?.message ?? "已完成多素材视频上传清单预览。";
          }
        } else if (
          structured?.preview &&
          (!tokenMatchesCurrentProject || !previewMatchesCurrentProject)
        ) {
          state.flowVideoMultiTracker.applyPreviewError(token);
        } else if (token.requestSeq === state.flowVideoMultiTracker.getLatestRequestSeq()) {
          state.flowVideoMultiTracker.applyPreviewError(token);
          state.liveMessage = structured?.message ?? "多素材预览未返回有效清单。";
        }
      } catch (err) {
        if (isStaleScopeDiscardedError(err)) return;
        const errOutcome = state.flowVideoMultiTracker.applyPreviewError(token);
        if (errOutcome.accepted) {
          state.liveMessage = `多素材预览失败：${err instanceof Error ? err.message : String(err)}`;
        }
      } finally {
        if (
          token.requestSeq === state.flowVideoMultiTracker.getLatestRequestSeq() ||
          !state.flowVideoMultiTracker.hasInFlightRequest()
        ) {
          state.busy = false;
        }
        render("#btn-flow-video-multi-preview");
      }
    })();
    return;
  }

  // R08 (#56): One-time supervised Colab first-launch verification handlers
  const invokeColabVerify = async (
    payload: Record<string, unknown>,
    focusSelector: string | null = null,
  ): Promise<void> => {
    if (state.busy || !state.canCallServerTools) return;
    const epoch = activeScopeEpoch;
    const projectId = state.loadedProjectId;
    const sessionId = state.snapshot?.session.sessionId;
    const cancelling = payload.action === "cancel";
    state.busy = true;
    state.colabVerifyPanelOpen = true;
    state.colabVerifyAckChecked = false;
    state.colabVerifyFeedback = cancelling ? { ok: true, text: "正在取消本次提案…" } : null;
    render(focusSelector);
    try {
      const result = await app.callServerTool({
        name: "hub_app_colab_verify",
        arguments: { ...payload, projectId: projectId ?? undefined, sessionId },
      });
      if (epoch !== activeScopeEpoch) return;
      const structured = result.structuredContent as
        | { result?: { ok?: boolean; message?: string }; snapshot?: unknown }
        | undefined;
      if (structured?.snapshot) {
        ingestSnapshotFromStructuredContent(structured.snapshot, {
          requestScopeEpoch: epoch, requestProjectId: projectId,
        });
        if (epoch !== activeScopeEpoch) return;
      }
      const ok = Boolean(structured?.result?.ok && !result.isError);
      const msg =
        structured?.result?.message ?? (ok ? "操作完成。" : "验证未完成，正常执行入口保持锁定。");
      state.colabVerifyFeedback = { ok, text: msg };
      state.liveMessage = msg;
      state.colabVerifyAckChecked = false;
    } catch (err) {
      if (epoch !== activeScopeEpoch || isStaleScopeDiscardedError(err)) return;
      const msg = err instanceof Error ? err.message : "调用首次受监督开停验证接口失败。";
      state.colabVerifyFeedback = { ok: false, text: msg };
      state.liveMessage = msg;
    } finally {
      state.busy = false;
      if (epoch === activeScopeEpoch) {
        render(focusSelector);
        if (cancelling || payload.action === "propose") {
          const anchor = cancelling ? '[data-testid="colab-verify-feedback"]' : '[data-testid="colab-verify-card"]';
          rootEl.querySelector(anchor)?.scrollIntoView({ block: "start" });
        }
      }
    }
  };

  const proposeVerification = () => {
    if (state.colabVerifyHardware === "v100") {
      state.colabVerifyFeedback = { ok: false, text: "V100 暂不支持，请改选其他硬件。" };
      render();
      return;
    }
    const parsedDur = Number.parseInt(state.colabVerifyDurationMinutes.trim(), 10);
    const parsedCap = Number.parseFloat(state.colabVerifyCuCap.trim());
    void invokeColabVerify(
      {
        action: "propose",
        hardware: state.colabVerifyHardware || "t4",
        highMem: state.colabVerifyHighMem,
        ...(Number.isFinite(parsedDur) && parsedDur >= 2 && parsedDur <= 30
          ? { maxDurationMinutes: parsedDur }
          : {}),
        ...(Number.isFinite(parsedCap) && parsedCap > 0 ? { cuCap: parsedCap } : {}),
      },
      "#btn-colab-verify-cancel",
    );
  };
  if (action === "colab-verify-propose") {
    proposeVerification();
    return;
  }

  // R01 (#49) In-place next-step handler (zero diagnostics redirects, zero fake submits/spends)
  if (action === "r01-dismiss-notice") {
    state.inPlaceNextStepNotice = null;
    render();
    return;
  }

  if (action === "r01-in-place-next-step") {
    const platId = (target.dataset.platform as PlatformId | undefined) ?? "flow";
    const capId = target.dataset.capId ?? `${platId}:default`;
    const stepKind = target.dataset.stepKind ?? "blocked_explain";
    const entry = state.snapshot?.capabilityCatalog?.entries.find((e) => e.id === capId);
    const title = entry?.primaryNextStep?.label ??
      (stepKind === "install_and_connect"
        ? `安装并连接 ${platId === "flow" ? "Flow" : platId === "colab" ? "Colab" : "AI Studio"}`
        : stepKind === "verify_first_launch"
          ? "首次受监督开停验证"
          : stepKind === "login"
            ? "登录账号"
            : stepKind === "recheck"
              ? "重新检查"
              : stepKind === "repair"
                ? "修复连接"
                : "查看阻塞原因");
    const detail =
      entry?.primaryNextStep?.reason ??
      (stepKind === "install_and_connect"
        ? "当前尚未安装所需组件。本版本为只读引导阶段，不会自动下载安装、登录或消费；您已输入的草稿会原地保留。"
        : stepKind === "verify_first_launch"
          ? "当前 Colab 为只读可用。首次真实开停需单独确认硬件、时长与上限授权；本版本不执行真实开机或扣费。"
          : stepKind === "login"
            ? "请在当前任务原处完成账号登录确认；本版本不执行真实登录动作。"
            : "当前能力暂不可直接发送，已保留您的输入草稿；不会跳转诊断页或切换到付费 API。");
    state.inPlaceNextStepNotice = {
      platform: platId,
      capabilityId: capId,
      kind: stepKind,
      title,
      detail,
    };
    state.liveMessage = `${title}：${detail}`;
    if (platId === "colab" && stepKind === "verify_first_launch") {
      const colabPlat = state.snapshot?.platforms.find((p) => p.id === "colab");
      const hasDailyForm = Boolean(colabPlat?.colabDailyRuntime);
      state.colabVerifyPanelOpen = true;
      state.colabVerifyHardware = hasDailyForm
        ? (state.colabDailyHardware || "t4")
        : (state.colabLaunchHardware || "t4");
      state.colabVerifyHighMem = hasDailyForm
        ? state.colabDailyMemoryTier === "high_mem"
        : Boolean(state.colabLaunchHighMem);
      proposeVerification();
      return;
    }
    if (platId === "flow" && (stepKind === "install_and_connect" || stepKind === "login" || stepKind === "repair")) {
      state.flowSetupPanelOpen = true;
      if (state.canCallServerTools && stepKind === "install_and_connect") {
        void callFlowSetupAction("disclose");
        return;
      }
    }
    render();
    return;
  }

  // V04 (#24) & R01 (#49) Cross-platform capability search routing (in-place, zero diagnostics redirects)
  if (action === "open-capability") {
    const capId = target.dataset.capId ?? "";
    const capTab = normalizePanelTab(target.dataset.capTab);
    const toolId = target.dataset.capToolId;
    const flowMode = target.dataset.capFlowMode as FlowModeId | undefined;
    const nextStepKind = target.dataset.capNextStepKind;
    const readiness = target.dataset.capReadiness;

    const entry = state.snapshot?.capabilityCatalog?.entries.find((e) => e.id === capId);
    const targetPlatform: PlatformId =
      capTab === "colab" || capTab === "flow" || capTab === "aistudio"
        ? capTab
        : entry?.platform ?? "overview" as PlatformId;

    // Surface non-ready guidance strictly in place on the task's platform page — NEVER jump to diagnostics/settings.
    if (
      readiness &&
      readiness !== "ready" &&
      (targetPlatform === "colab" || targetPlatform === "flow" || targetPlatform === "aistudio")
    ) {
      state.inPlaceNextStepNotice = {
        platform: targetPlatform,
        capabilityId: capId,
        kind: nextStepKind ?? "blocked_explain",
        title: entry?.primaryNextStep?.label ?? "当前状态说明",
        detail:
          entry?.primaryNextStep?.reason ??
          entry?.blockedReason ??
          "请在当前任务原处核对状态后再继续，不会跳转诊断页或展示虚假发送按钮。",
      };
    } else {
      state.inPlaceNextStepNotice = null;
    }

    if (targetPlatform === "flow") {
      if (flowMode) {
        state.flowMode = flowMode;
      }
      void selectTab("flow", "#flow-prompt-input");
      return;
    }

    if (targetPlatform === "aistudio") {
      if (toolId) {
        const viewEl = rootEl.querySelector<HTMLElement>(".view");
        if (state.activeTab === "aistudio" && !state.selectedAiStudioToolId && viewEl) {
          state.aiStudioCatalogScrollTop = viewEl.scrollTop;
        }
        state.selectedAiStudioToolId = toolId;
        state.aiStudioPreviewMessage = null;
        void selectTab("aistudio", "#studio-back");
        return;
      }
      void selectTab("aistudio", "#tab-aistudio");
      return;
    }

    if (targetPlatform === "colab") {
      void selectTab("colab", "#tab-colab");
      return;
    }

    void selectTab(capTab, isMainTab(capTab) ? `#tab-${capTab}` : null);
    return;
  }

  if (action === "aistudio-back-catalog") {
    state.selectedAiStudioToolId = null;
    state.aiStudioPreviewMessage = null;
    state.aiStudioToolError = null;
    state.aiStudioToolCopiedId = null;
    const restoreScroll = state.aiStudioCatalogScrollTop;
    render("#aistudio-tool-search");
    const viewEl = rootEl.querySelector<HTMLElement>(".view");
    if (viewEl) {
      viewEl.scrollTop = restoreScroll;
    }
    return;
  }

  // V18 (#38): Copy prompt text inside AI Studio purpose tool view
  if (action === "aistudio-copy-tool-prompt") {
    const toolId = target.dataset.toolId;
    if (toolId) {
      const hasText = Boolean((state.aiStudioToolDrafts[toolId] ?? "").trim());
      if (!hasText) {
        state.aiStudioToolError = "请先输入提示词内容再复制。";
        render("#aistudio-tool-prompt");
        return;
      }
      void copyToolPromptSafe(toolId).then((copied) => {
        state.aiStudioToolCopiedId = toolId;
        state.aiStudioToolError = null;
        state.liveMessage = copied ? "已复制提示词。" : "请按 Ctrl+C 复制选中提示词。";
        render(`[data-action="aistudio-copy-tool-prompt"][data-tool-id="${CSS.escape(toolId)}"]`);
      });
    }
    return;
  }

  // V18 (#38): Reopen a purpose-bound saved draft while staying in the purpose tool view
  if (action === "aistudio-reopen-tool-draft") {
    const toolId = target.dataset.toolId;
    const draftId = target.dataset.draftId;
    if (toolId && draftId) {
      void callAiStudioDraftTool(
        { action: "get_draft", draftId },
        { stayInToolId: toolId, focusAfter: "#aistudio-tool-prompt" },
      );
    }
    return;
  }

  // V18 (#38): Strict-sandbox type="button" trigger for AI Studio draft editor
  if (action === "aistudio-save-draft-btn") {
    submitAiStudioDraftForm();
    return;
  }

  if (action === "aistudio-save-tool-draft") {
    const toolId = target.dataset.toolId;
    const tool = AISTUDIO_TOOLS.find((t) => t.id === toolId);
    if (!tool) return;
    const promptText = (state.aiStudioToolDrafts[tool.id] ?? "").trim();
    if (!promptText) {
      state.aiStudioToolError = "请输入内容后再保存草稿。";
      state.aiStudioPreviewMessage = null;
      render("#aistudio-tool-prompt");
      return;
    }
    const attachmentLines = (state.aiStudioToolAttachments[tool.id] ?? "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    const payload: Record<string, unknown> = {
      action: "save_draft",
      toolId: tool.id,
      title: tool.title,
      targetModel: tool.defaultModel,
      promptText,
    };
    if (attachmentLines.length > 0) {
      payload.attachmentPaths = attachmentLines;
    }
    void callAiStudioDraftTool(payload, {
      stayInToolId: tool.id,
      focusAfter: "#btn-aistudio-back-catalog",
    });
    return;
  }

  if (action === "refresh") {
    void callServerToolSafe(
      "hub_app_poll",
      { refresh: true },
      { liveMessage: "已刷新状态。", focusAfter: "#btn-refresh", isPoll: true },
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
        { liveMessage: "已切换当前记录。", focusAfter: "#btn-settings-back" },
      );
    }
    return;
  }

  if (action === "toggle-job-ledger") {
    const jobId = target.dataset.jobId;
    if (jobId) {
      state.expandedJobId = state.expandedJobId === jobId ? null : jobId;
      render(`[data-action="toggle-job-ledger"][data-job-id="${CSS.escape(jobId)}"]`);
    }
    return;
  }

  if (action === "toggle-job-logs") {
    const jobId = target.dataset.jobId;
    if (jobId) {
      state.expandedLogsJobId = state.expandedLogsJobId === jobId ? null : jobId;
      render(`[data-action="toggle-job-logs"][data-job-id="${CSS.escape(jobId)}"]`);
    }
    return;
  }

  if (action === "pause-project" || action === "resume-project") {
    const verRaw = target.dataset.controlVersion;
    const expectedVersion = verRaw ? Number.parseInt(verRaw, 10) : 1;
    const projectId = state.snapshot?.activeProject?.projectId ?? "proj";
    void callServerToolSafe(
      "hub_control",
      {
        action: action === "pause-project" ? "pause_project" : "resume_project",
        source: "panel",
        expectedVersion,
        commandId: `panel-${action}-${projectId}-v${expectedVersion}`,
        reason: action === "pause-project" ? "用户在侧栏暂停新派发" : "用户在侧栏恢复派发",
      },
      {
        liveMessage: action === "pause-project" ? "已暂停新派发。" : "已恢复派发。",
        focusAfter: action === "pause-project" ? "#btn-resume-project" : "#btn-pause-project",
      },
    );
    return;
  }

  if (action === "pause-job" || action === "resume-job" || action === "cancel-job") {
    // V07 (#27): Synchronous double-click guard + cross-scope projectId forwarding
    if (state.busy) {
      return;
    }
    const jobId = target.dataset.jobId;
    const jobProjectId = target.dataset.projectId;
    const verRaw = target.dataset.controlVersion;
    if (jobId && verRaw) {
      const expectedVersion = Number.parseInt(verRaw, 10);
      const controlAction =
        action === "pause-job" ? "pause_job" : action === "resume-job" ? "resume_job" : "cancel_job";
      void callServerToolSafe(
        "hub_control",
        {
          action: controlAction,
          source: "panel",
          ...(jobProjectId ? { projectId: jobProjectId } : {}),
          jobId,
          expectedVersion,
          commandId: `panel-${action}-${jobId}-v${expectedVersion}`,
          reason: `用户在任务中心执行 ${controlAction}`,
        },
        { liveMessage: `已执行 ${controlAction}。` },
      );
    }
    return;
  }

  if (action === "open-early-stop") {
    const runtimeId = target.dataset.runtimeId;
    if (runtimeId) {
      state.earlyStopTargetRuntimeId = runtimeId;
      state.earlyStopAckChecked = false;
      render(`#ack-early-stop-${CSS.escape(runtimeId)}`);
    }
    return;
  }

  if (action === "cancel-early-stop") {
    state.earlyStopTargetRuntimeId = null;
    state.earlyStopAckChecked = false;
    render("#btn-tasks-back");
    return;
  }

  // R07 (#55): Managed Colab CLI (google-colab-cli==0.8.1) setup disclosure & staged install handlers
  const collectColabDraft = () => {
    const colabPlat = state.snapshot?.platforms.find((p) => p.id === "colab");
    const useDaily = Boolean(colabPlat?.colabDailyRuntime);
    return {
      hardware: useDaily ? state.colabDailyHardware : state.colabLaunchHardware,
      durationMinutes: useDaily ? state.colabDailyDurationMinutes : state.colabLaunchDurationMinutes,
      highMem: useDaily ? state.colabDailyMemoryTier === "high_mem" : state.colabLaunchHighMem,
    };
  };

  const applyRestoredColabDraft = (
    draft:
      | { hardware?: string; durationMinutes?: string; highMem?: boolean }
      | null
      | undefined,
  ): void => {
    if (!draft) return;
    if (
      draft.hardware === "cpu" ||
      draft.hardware === "t4" ||
      draft.hardware === "l4" ||
      draft.hardware === "a100" ||
      draft.hardware === "tpu"
    ) {
      state.colabLaunchHardware = draft.hardware;
      state.colabDailyHardware = draft.hardware;
    }
    if (typeof draft.durationMinutes === "string" && draft.durationMinutes.trim()) {
      state.colabLaunchDurationMinutes = draft.durationMinutes.trim();
      state.colabDailyDurationMinutes = draft.durationMinutes.trim();
    }
    if (typeof draft.highMem === "boolean") {
      state.colabLaunchHighMem = draft.highMem;
      state.colabDailyMemoryTier = draft.highMem ? "high_mem" : "standard";
    }
  };

  const invokeColabSetup = async (
    payload: Record<string, unknown>,
    focusSelector: string | null = null,
  ): Promise<void> => {
    if (state.busy || !state.canCallServerTools) return;
    state.busy = true;
    state.colabSetupPanelOpen = true;
    state.colabSetupFeedback = null;
    render(focusSelector);
    try {
      const result = await app.callServerTool({
        name: "hub_app_colab_setup",
        arguments: payload,
      });
      const structured = result.structuredContent as
        | {
            result?: {
              ok?: boolean;
              message?: string;
              restoredDraft?: { hardware?: string; durationMinutes?: string; highMem?: boolean } | null;
            };
            snapshot?: unknown;
          }
        | undefined;
      if (structured?.snapshot) {
        ingestSnapshotFromStructuredContent(structured.snapshot);
      }
      if (structured?.result?.restoredDraft) {
        applyRestoredColabDraft(structured.result.restoredDraft);
      }
      const ok = Boolean(structured?.result?.ok && !result.isError);
      const msg =
        structured?.result?.message ??
        (ok ? "操作完成。" : "操作未完成，已保留原有环境与草稿。");
      state.colabSetupFeedback = { ok, text: msg };
      state.liveMessage = msg;
      state.colabSetupConfirmChecked = false;
      state.colabSetupRemoveConfirmOpen = false;
    } catch (err) {
      if (isStaleScopeDiscardedError(err)) return;
      const msg = err instanceof Error ? err.message : "调用受管安装接口失败。";
      state.colabSetupFeedback = { ok: false, text: msg };
      state.liveMessage = msg;
    } finally {
      state.busy = false;
      render(focusSelector);
    }
  };

  if (action === "colab-setup-plan") {
    void invokeColabSetup(
      { action: "plan_install", draft: collectColabDraft() },
      "#ack-colab-setup-install",
    );
    return;
  }

  if (action === "colab-setup-confirm") {
    const planId = target.dataset.planId ?? "";
    const confirmToken = target.dataset.confirmToken ?? "";
    void invokeColabSetup(
      {
        action: "confirm_install",
        planId,
        confirmationToken: confirmToken,
        userConfirmed: state.colabSetupConfirmChecked,
        draft: collectColabDraft(),
      },
      null,
    );
    return;
  }

  if (action === "colab-setup-cancel") {
    void invokeColabSetup(
      { action: "cancel", draft: collectColabDraft() },
      "#colab-launch-duration",
    );
    return;
  }

  if (action === "colab-setup-retry") {
    void invokeColabSetup(
      { action: "retry", draft: collectColabDraft() },
      "#ack-colab-setup-install",
    );
    return;
  }

  if (action === "colab-setup-recheck") {
    void invokeColabSetup(
      { action: "recheck_after_login", draft: collectColabDraft() },
      "#colab-launch-duration",
    );
    return;
  }

  if (action === "colab-setup-remove-open") {
    state.colabSetupRemoveConfirmOpen = true;
    render('[data-testid="btn-colab-setup-remove-confirm"]');
    return;
  }

  if (action === "colab-setup-remove-cancel") {
    state.colabSetupRemoveConfirmOpen = false;
    render('[data-testid="btn-colab-setup-remove-open"]');
    return;
  }

  if (action === "colab-setup-remove-confirm") {
    void invokeColabSetup({ action: "remove_managed", userConfirmed: true }, null);
    return;
  }

  if (action === "colab-verify-approve") {
    const verificationId = target.dataset.verificationId ?? "";
    const challengeToken = target.dataset.challengeToken ?? "";
    void invokeColabVerify(
      {
        action: "approve_and_run",
        verificationId,
        challengeToken,
        userConfirmed: state.colabVerifyAckChecked,
      },
      null,
    );
    return;
  }

  if (action === "colab-verify-reconcile") {
    const verificationId = target.dataset.verificationId ?? "";
    void invokeColabVerify(
      {
        action: "reconcile_and_stop",
        verificationId,
      },
      null,
    );
    return;
  }

  if (action === "colab-verify-cancel") {
    const verificationId = target.dataset.verificationId ?? "";
    void invokeColabVerify(
      {
        action: "cancel",
        verificationId,
      },
      null,
    );
    return;
  }

  // R09 (#57): Daily Colab runtime launch, recovery & verified release handlers
  const invokeColabDaily = async (
    payload: Record<string, unknown>,
    focusSelector: string | null = null,
  ): Promise<void> => {
    if (state.busy || !state.canCallServerTools) return;
    state.busy = true;
    state.colabDailyFeedback = null;
    render(focusSelector);
    try {
      const result = await app.callServerTool({
        name: "hub_app_colab_daily_runtime",
        arguments: payload,
      });
      const structured = result.structuredContent as
        | { result?: { ok?: boolean; message?: string; requiresUnsavedAck?: boolean }; snapshot?: unknown }
        | undefined;
      if (structured?.snapshot) {
        ingestSnapshotFromStructuredContent(structured.snapshot);
      }
      const ok = Boolean(structured?.result?.ok && !result.isError);
      const msg =
        structured?.result?.message ?? (ok ? "操作完成。" : "操作未完成，请核对当前状态。");
      state.colabDailyFeedback = { ok, text: msg };
      state.liveMessage = msg;
      if (ok && (payload.action === "release" || payload.action === "launch")) {
        state.colabDailyEarlyReleaseId = null;
        state.colabDailyUnsavedAckChecked = false;
      }
    } catch (err) {
      if (isStaleScopeDiscardedError(err)) return;
      const msg = err instanceof Error ? err.message : "调用日常开机与回收接口失败。";
      state.colabDailyFeedback = { ok: false, text: msg };
      state.liveMessage = msg;
    } finally {
      state.busy = false;
      render(focusSelector);
    }
  };

  if (action === "colab-daily-set-duration") {
    const mins = target.dataset.minutes?.trim();
    if (mins && /^\d+$/.test(mins)) {
      state.colabDailyDurationMinutes = mins;
      state.colabLaunchDurationMinutes = mins;
      render("#colab-daily-duration");
    }
    return;
  }

  if (action === "colab-daily-precheck") {
    const parsedDur = Number.parseInt(state.colabDailyDurationMinutes.trim(), 10);
    void invokeColabDaily({
      action: "precheck",
      hardware: state.colabDailyHardware || "t4",
      memoryTier: state.colabDailyMemoryTier,
      ...(Number.isFinite(parsedDur) && parsedDur > 0 ? { durationMinutes: parsedDur } : {}),
    });
    return;
  }

  if (action === "colab-daily-launch") {
    const parsedDur = Number.parseInt(state.colabDailyDurationMinutes.trim(), 10);
    void invokeColabDaily({
      action: "launch",
      hardware: state.colabDailyHardware || "t4",
      memoryTier: state.colabDailyMemoryTier,
      ...(Number.isFinite(parsedDur) && parsedDur > 0 ? { durationMinutes: parsedDur } : {}),
    });
    return;
  }

  if (action === "colab-daily-reconcile-all") {
    void invokeColabDaily({ action: "reconcile", reason: "manual_reconcile" });
    return;
  }

  if (action === "colab-daily-reconcile") {
    const runtimeId = target.dataset.runtimeId ?? "";
    void invokeColabDaily({ action: "reconcile", runtimeId, reason: "manual_reconcile" });
    return;
  }

  if (action === "colab-daily-open-early-release") {
    state.colabDailyEarlyReleaseId = target.dataset.runtimeId ?? null;
    state.colabDailyUnsavedAckChecked = false;
    state.colabDailyFeedback = null;
    render(
      state.colabDailyEarlyReleaseId
        ? `#ack-colab-daily-unsaved-${state.colabDailyEarlyReleaseId}`
        : null,
    );
    return;
  }

  if (action === "colab-daily-cancel-early-release") {
    state.colabDailyEarlyReleaseId = null;
    state.colabDailyUnsavedAckChecked = false;
    render(null);
    return;
  }

  if (action === "colab-daily-confirm-early-release") {
    const runtimeId = target.dataset.runtimeId ?? "";
    void invokeColabDaily({
      action: "release",
      runtimeId,
      trigger: "early",
      acknowledgeUnsavedFiles: state.colabDailyUnsavedAckChecked,
    });
    return;
  }

  if (action === "colab-daily-due-release") {
    const runtimeId = target.dataset.runtimeId ?? "";
    void invokeColabDaily({
      action: "release",
      runtimeId,
      trigger: "due",
    });
    return;
  }

  if (action === "colab-daily-verify-release") {
    const runtimeId = target.dataset.runtimeId ?? "";
    void invokeColabDaily({
      action: "release",
      runtimeId,
      trigger: "verify_only",
    });
    return;
  }

  // R10 (#58): Real google-colab-cli 0.8.1 plain-text ls, roundtrip & independent Drive auth
  const invokeColabR10 = async (
    payload: Record<string, unknown>,
    onOk?: (result: Record<string, unknown>) => void,
    focusSelector: string | null = null,
  ): Promise<void> => {
    if (state.busy || !state.canCallServerTools) return;
    state.busy = true;
    state.colabR10Feedback = null;
    render(focusSelector);
    try {
      const res = await app.callServerTool({
        name: "hub_app_colab_files_r10",
        arguments: payload,
      });
      const structured = res.structuredContent as
        | { result?: Record<string, unknown>; snapshot?: unknown }
        | undefined;
      if (structured?.snapshot) {
        ingestSnapshotFromStructuredContent(structured.snapshot);
      }
      const r = structured?.result;
      const ok = Boolean(r?.ok && !res.isError);
      const msg =
        typeof r?.message === "string"
          ? r.message
          : ok
            ? "文件操作完成。"
            : "文件操作未完成，请核对当前状态。";
      state.colabR10Feedback = { ok, text: msg };
      state.liveMessage = msg;
      if (ok && r && onOk) {
        onOk(r);
      }
    } catch (err) {
      if (isStaleScopeDiscardedError(err)) return;
      const msg = err instanceof Error ? err.message : "调用文件往返接口失败。";
      state.colabR10Feedback = { ok: false, text: msg };
      state.liveMessage = msg;
    } finally {
      state.busy = false;
      render(focusSelector);
    }
  };

  const resolveR10RuntimeId = (explicitId?: string): string => {
    const available =
      state.snapshot?.platforms.find((p) => p.id === "colab")?.colabFileRoundtrip
        ?.availableRuntimes ?? [];
    return (
      explicitId ||
      available.find((r) => r.runtimeId === state.colabR10RuntimeId)?.runtimeId ||
      available[0]?.runtimeId ||
      ""
    );
  };

  if (action === "colab-r10-ls" || action === "colab-r10-browse-dir") {
    const remoteDir =
      action === "colab-r10-browse-dir"
        ? target.dataset.remoteDir || "/content"
        : state.colabR10RemoteDir.trim() || "/content";
    state.colabR10RemoteDir = remoteDir;
    const runtimeId = resolveR10RuntimeId(target.dataset.runtimeId);
    void invokeColabR10(
      { action: "ls", runtimeId, remoteDir },
      (r) => {
        const listing = r.listing as
          | {
              remoteDir?: string;
              entries?: import("../shared/types.js").ColabRealRemoteFileEntry[];
            }
          | undefined;
        if (listing) {
          state.colabR10RuntimeId = runtimeId;
          state.colabR10ListedDir = listing.remoteDir ?? remoteDir;
          state.colabR10Entries = Array.isArray(listing.entries) ? listing.entries : [];
        }
      },
    );
    return;
  }

  if (action === "colab-r10-upload") {
    const runtimeId = resolveR10RuntimeId(target.dataset.runtimeId);
    void invokeColabR10({
      action: "upload",
      runtimeId,
      localFilePath: state.colabR10LocalFile.trim(),
      remotePath: state.colabR10RemotePath.trim(),
    });
    return;
  }

  if (action === "colab-r10-download") {
    const runtimeId = resolveR10RuntimeId(target.dataset.runtimeId);
    const remotePath = target.dataset.remotePath ?? "";
    void invokeColabR10({
      action: "download",
      runtimeId,
      remotePath,
      conflictStrategy: "fail",
    });
    return;
  }

  if (action === "colab-r10-roundtrip") {
    const runtimeId = resolveR10RuntimeId(target.dataset.runtimeId);
    void invokeColabR10({
      action: "roundtrip",
      runtimeId,
      localFilePath: state.colabR10LocalFile.trim(),
      remotePath: state.colabR10RemotePath.trim(),
      conflictStrategy: "fail",
    });
    return;
  }

  // R11 (#59): Approved Python script (.py) & Notebook (.ipynb) runner handlers
  const invokeColabR11 = async (
    payload: Record<string, unknown>,
    focusSelector: string | null = null,
  ): Promise<void> => {
    if (state.busy || !state.canCallServerTools) return;
    state.busy = true;
    state.colabR11Feedback = null;
    render(focusSelector);
    try {
      const result = await app.callServerTool({
        name: "hub_app_colab_script_r11",
        arguments: payload,
      });
      const structured = result.structuredContent as
        | { result?: { ok?: boolean; message?: string }; snapshot?: unknown }
        | undefined;
      if (structured?.snapshot) {
        ingestSnapshotFromStructuredContent(structured.snapshot);
      }
      const ok = Boolean(structured?.result?.ok && !result.isError);
      const msg =
        structured?.result?.message ?? (ok ? "操作已完成。" : "操作未完成，请查看运行记录与原因。");
      state.colabR11Feedback = { ok, text: msg };
      state.liveMessage = msg;
    } catch (err) {
      if (isStaleScopeDiscardedError(err)) return;
      const msg = err instanceof Error ? err.message : "调用脚本与 Notebook 运行接口失败。";
      state.colabR11Feedback = { ok: false, text: msg };
      state.liveMessage = msg;
    } finally {
      state.busy = false;
      render(focusSelector);
    }
  };

  if (action === "colab-r11-run") {
    const plat = state.snapshot?.platforms.find((p) => p.id === "colab");
    const scriptId =
      state.colabR11ScriptId || plat?.colabScriptR11?.approvedScripts[0]?.scriptId || "";
    void invokeColabR11({
      action: "run",
      scriptId,
      disposition: state.colabR11Disposition,
    });
    return;
  }

  if (action === "colab-r11-stop") {
    const runId = target.dataset.runId ?? "";
    void invokeColabR11({ action: "stop", runId });
    return;
  }

  if (action === "colab-r11-verify-release") {
    const runId = target.dataset.runId ?? "";
    void invokeColabR11({ action: "verify_release", runId });
    return;
  }

  if (action === "colab-r11-refresh") {
    void invokeColabR11({ action: "status" });
    return;
  }

  // R12 (#60): Selective runtime reuse handoff & supervised long-job recovery handlers
  const invokeColabR12 = async (
    payload: Record<string, unknown>,
    focusSelector: string | null = null,
  ): Promise<void> => {
    if (state.busy || !state.canCallServerTools) return;
    state.busy = true;
    state.colabR12Feedback = null;
    render(focusSelector);
    try {
      const result = await app.callServerTool({
        name: "hub_app_colab_long_r12",
        arguments: payload,
      });
      const structured = result.structuredContent as
        | { result?: { ok?: boolean; message?: string }; snapshot?: unknown }
        | undefined;
      if (structured?.snapshot) {
        ingestSnapshotFromStructuredContent(structured.snapshot);
      }
      const ok = Boolean(structured?.result?.ok && !result.isError);
      const msg =
        structured?.result?.message ?? (ok ? "操作已完成。" : "操作未完成，请核对实例与授权状态。");
      state.colabR12Feedback = { ok, text: msg };
      state.liveMessage = msg;
    } catch (err) {
      if (isStaleScopeDiscardedError(err)) return;
      const msg = err instanceof Error ? err.message : "调用复用机器与长任务接口失败。";
      state.colabR12Feedback = { ok: false, text: msg };
      state.liveMessage = msg;
    } finally {
      state.busy = false;
      render(focusSelector);
    }
  };

  if (action === "colab-r12-handoff") {
    const paths = state.colabR12SelectedPaths
      .split(/[,，]/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    const isHubRelease =
      state.colabR12Ownership === "hub_owned" &&
      state.colabR12ReleasePolicy === "release_after_run";
    void invokeColabR12({
      action: "handoff",
      runtimeId: state.colabR12RuntimeId.trim(),
      sessionName: state.colabR12SessionName.trim(),
      ownership: state.colabR12Ownership,
      releasePolicy: state.colabR12ReleasePolicy,
      explicitReleaseAuthorized: isHubRelease,
      selectedPaths: paths,
      selectedContentSummary: state.colabR12SelectedPaths.trim() || "已选择指定实例上下文",
    });
    return;
  }

  if (action === "colab-r12-start") {
    const handoffId = target.dataset.handoffId ?? "";
    void invokeColabR12({
      action: "start",
      handoffId,
      jobName: state.colabR12JobName.trim() || undefined,
    });
    return;
  }

  if (action === "colab-r12-revoke") {
    const handoffId = target.dataset.handoffId ?? "";
    void invokeColabR12({ action: "revoke_handoff", handoffId });
    return;
  }

  if (action === "colab-r12-heartbeat") {
    const jobId = target.dataset.jobId ?? "";
    void invokeColabR12({ action: "heartbeat", jobId });
    return;
  }

  if (action === "colab-r12-run-stage") {
    const jobId = target.dataset.jobId ?? "";
    void invokeColabR12({ action: "run_stage", jobId });
    return;
  }

  if (action === "colab-r12-resume") {
    const jobId = target.dataset.jobId ?? "";
    void invokeColabR12({ action: "resume", jobId });
    return;
  }

  if (action === "colab-r12-restart-confirmed") {
    const jobId = target.dataset.jobId ?? "";
    void invokeColabR12({
      action: "resume",
      jobId,
      confirmRestartFromStart: true,
    });
    return;
  }

  if (action === "colab-r12-stop") {
    const jobId = target.dataset.jobId ?? "";
    void invokeColabR12({ action: "stop", jobId });
    return;
  }

  if (action === "colab-r12-verify-release") {
    const jobId = target.dataset.jobId ?? "";
    void invokeColabR12({ action: "verify_release", jobId });
    return;
  }

  if (action === "colab-r12-refresh") {
    void invokeColabR12({ action: "status" });
    return;
  }

  // V10 (#30): Standalone Colab runtime preview, launch, early-stop, and verify_release handlers
  if (action === "colab-preview-runtime") {
    if (state.busy || !state.canCallServerTools) return;
    const plat = state.snapshot?.platforms.find((p) => p.id === "colab");
    const hwOptions = plat?.colabHardwareOptions ?? [];
    const opt = hwOptions.find((o) => o.hardware === state.colabLaunchHardware);
    const highMem = Boolean(opt?.highMemSupported && state.colabLaunchHighMem);
    const durationNum = Number(state.colabLaunchDurationMinutes.trim());
    const rateUpper =
      opt?.cliSupported
        ? highMem
          ? opt.highMemCuRateUpperBound
          : opt.defaultCuRateUpperBound
        : null;

    if (!Number.isFinite(durationNum) || durationNum <= 2) {
      state.colabLaunchPreviewText = null;
      state.colabLaunchFeedback = {
        ok: false,
        text: "最长运行时长必须大于回收余量（2 分钟）。",
      };
      render("#colab-launch-duration");
      return;
    }

    state.busy = true;
    state.colabLaunchFeedback = null;
    render("#btn-colab-preview-runtime");
    void (async () => {
      try {
        const res = await app.callServerTool({
          name: "hub_plan",
          arguments: {
            goal: `预估独立启动 Colab 运行时（${state.colabLaunchHardware.toUpperCase()}${highMem ? " 高内存" : ""} · ${Math.round(durationNum)} 分钟）`,
            steps: [
              {
                stepId: "s_colab_runtime",
                title: `独立启动 ${state.colabLaunchHardware.toUpperCase()}${highMem ? " 高内存" : ""} 运行时`,
                platform: "colab",
                action: "colab:provision_runtime",
                hardware: state.colabLaunchHardware,
                highMem,
                maxDurationMinutes: Math.round(durationNum),
                reclaimMarginMinutes: 2,
                ...(rateUpper !== null ? { cuRateUpperBound: rateUpper } : {}),
              },
            ],
          },
        });
        const sc = res.structuredContent as
          | {
              plan?: {
                canDispatch?: boolean;
                costSummaryByUnit?: Array<{ unitKey: string; estimatedDisplay?: string }>;
                blockers?: Array<{ code: string; message: string }>;
              };
              error?: { message?: string };
              snapshot?: HubSnapshot;
            }
          | undefined;
        if (sc?.snapshot) {
          ingestSnapshotFromStructuredContent(sc.snapshot, { syncTabFromServer: false });
        }
        if (sc?.plan) {
          const cuItem = sc.plan.costSummaryByUnit?.find((u) => u.unitKey === "cu");
          const durItem = sc.plan.costSummaryByUnit?.find((u) => u.unitKey === "duration_minutes");
          const blockerText =
            sc.plan.blockers && sc.plan.blockers.length > 0
              ? ` | 拦截：[${sc.plan.blockers[0]!.code}] ${sc.plan.blockers[0]!.message}`
              : " | 预检通过，可启动";
          state.colabLaunchPreviewText = `零消费预估（上传 0、预留 0、真实开机 0）：上限 ${
            cuItem?.estimatedDisplay ?? "未知"
          } · 时长 ${durItem?.estimatedDisplay ?? `${Math.round(durationNum)} 分钟`} · 回收余量 2 分钟${blockerText}`;
        } else {
          state.colabLaunchFeedback = {
            ok: false,
            text: sc?.error?.message ?? "预估用量失败，请重试。",
          };
        }
      } catch (err) {
        if (isStaleScopeDiscardedError(err)) return;
        state.colabLaunchFeedback = {
          ok: false,
          text: err instanceof Error ? err.message : "预估用量调用失败。",
        };
      } finally {
        state.busy = false;
        render("#btn-colab-preview-runtime");
      }
    })();
    return;
  }

  if (action === "colab-launch-runtime") {
    if (state.busy || !state.canCallServerTools) return;
    const plat = state.snapshot?.platforms.find((p) => p.id === "colab");
    const winVerified = plat?.colabStartEligibility
      ? plat.colabStartEligibility.canLaunchNormal
      : Boolean(plat?.colabSupervisedVerify?.evidenceSatisfiedForExecution);
    const hwOptions = plat?.colabHardwareOptions ?? [];
    const opt = hwOptions.find((o) => o.hardware === state.colabLaunchHardware);
    if (!winVerified) {
      state.colabLaunchFeedback = {
        ok: false,
        text:
          plat?.colabStartEligibility?.blockingReason ??
          "当前不具备普通 Colab 开机资格，已禁止真实开机。请先完成首次受监督开停验证。",
      };
      render("#btn-colab-preview-runtime");
      return;
    }
    if (!opt || !opt.cliSupported || !opt.available) {
      state.colabLaunchFeedback = {
        ok: false,
        text: opt?.reason ?? "当前所选硬件不可用或未获授权。",
      };
      render("#colab-launch-hardware");
      return;
    }
    const highMem = Boolean(opt.highMemSupported && state.colabLaunchHighMem);
    const durationNum = Number(state.colabLaunchDurationMinutes.trim());
    const rateUpper = highMem ? opt.highMemCuRateUpperBound : opt.defaultCuRateUpperBound;
    if (!Number.isFinite(durationNum) || durationNum <= 2 || rateUpper === null) {
      state.colabLaunchFeedback = {
        ok: false,
        text: "请输入大于 2 分钟的运行时长并选择受支持硬件。",
      };
      render("#colab-launch-duration");
      return;
    }

    state.busy = true;
    state.colabLaunchFeedback = null;
    render("#btn-colab-launch-runtime");
    void (async () => {
      try {
        const planRes = await app.callServerTool({
          name: "hub_plan",
          arguments: {
            goal: `独立启动 Colab 运行时（${state.colabLaunchHardware.toUpperCase()}${highMem ? " 高内存" : ""} · ${Math.round(durationNum)} 分钟）`,
            steps: [
              {
                stepId: "s_colab_runtime",
                title: `独立启动 ${state.colabLaunchHardware.toUpperCase()}${highMem ? " 高内存" : ""} 运行时`,
                platform: "colab",
                action: "colab:provision_runtime",
                hardware: state.colabLaunchHardware,
                highMem,
                maxDurationMinutes: Math.round(durationNum),
                reclaimMarginMinutes: 2,
                cuRateUpperBound: rateUpper,
              },
            ],
          },
        });
        const planSc = planRes.structuredContent as
          | {
              plan?: {
                planId: string;
                policyVersion: number;
                canDispatch: boolean;
                blockers?: Array<{ code: string; message: string }>;
              };
              error?: { message?: string };
              snapshot?: HubSnapshot;
            }
          | undefined;
        if (planSc?.snapshot) {
          ingestSnapshotFromStructuredContent(planSc.snapshot, { syncTabFromServer: false });
        }
        const plan = planSc?.plan;
        if (!plan || !plan.canDispatch) {
          const first = plan?.blockers?.[0];
          state.colabLaunchFeedback = {
            ok: false,
            text: first
              ? `[${first.code}] ${first.message}`
              : (planSc?.error?.message ?? "预检未通过，已阻止启动。"),
          };
          return;
        }
        const submitRes = await app.callServerTool({
          name: "hub_app_submit_manual",
          arguments: {
            planId: plan.planId,
            policyVersion: plan.policyVersion,
            requestKey: `panel-colab-std-${Date.now()}`,
            manualSingleRun: true,
            dispatchMode: "sync",
          },
        });
        const submitSc = submitRes.structuredContent as
          | {
              result?: { job?: { status?: string; blockedReason?: string | null } };
              error?: { code?: string; message?: string };
              snapshot?: HubSnapshot;
            }
          | undefined;
        if (submitSc?.snapshot) {
          ingestSnapshotFromStructuredContent(submitSc.snapshot, { syncTabFromServer: false });
        }
        if (submitRes.isError || submitSc?.error) {
          state.colabLaunchFeedback = {
            ok: false,
            text: submitSc?.error
              ? `[${submitSc.error.code ?? "ERROR"}] ${submitSc.error.message ?? "启动失败"}`
              : "启动运行时失败，请查看状态提示。",
          };
        } else {
          state.colabLaunchFeedback = {
            ok: true,
            text: "已提交启动独立运行时，请在下方查看倒计时与释放确认。",
          };
        }
      } catch (err) {
        if (isStaleScopeDiscardedError(err)) return;
        state.colabLaunchFeedback = {
          ok: false,
          text: err instanceof Error ? err.message : "启动运行时调用失败。",
        };
      } finally {
        state.busy = false;
        render("#btn-colab-preview-runtime");
      }
    })();
    return;
  }

  // V11 (#31): Verified Colab runtime file browser & transfer UI handlers
  if (action === "colab-browse-dir") {
    const dir = target.dataset.remoteDir || "/content";
    state.colabFilesRemoteDir = dir;
    const plat = state.snapshot?.platforms.find((p) => p.id === "colab");
    const active = (plat?.colabStandaloneRuntimes ?? []).filter((r) => r.status === "active");
    const rtId =
      active.find((r) => r.runtimeId === state.colabFilesRuntimeId)?.runtimeId ??
      active[0]?.runtimeId ??
      "";
    if (!rtId || !state.canCallServerTools) {
      render(null);
      return;
    }
    void (async () => {
      state.busy = true;
      state.colabFilesFeedback = null;
      render(null);
      try {
        const res = await app.callServerTool({
          name: "hub_app_artifacts",
          arguments: { action: "colab_list_files", runtimeId: rtId, remoteDir: dir, actor: "panel" },
        });
        const sc = res.structuredContent as
          | {
              colabListing?: { remoteDir: string; entries: import("../shared/types.js").ColabRemoteFileEntry[] };
              error?: { code?: string; message?: string };
              snapshot?: HubSnapshot;
            }
          | undefined;
        if (sc?.snapshot) ingestSnapshotFromStructuredContent(sc.snapshot, { syncTabFromServer: false });
        if (res.isError || sc?.error) {
          state.colabFilesFeedback = {
            ok: false,
            text: sc?.error ? `[${sc.error.code ?? "ERROR"}] ${sc.error.message ?? "浏览失败"}` : "浏览远端目录失败。",
          };
        } else if (sc?.colabListing) {
          state.colabFilesRuntimeId = rtId;
          state.colabFilesListedDir = sc.colabListing.remoteDir;
          state.colabFilesEntries = sc.colabListing.entries;
          state.colabFilesFeedback = {
            ok: true,
            text: `已读取 ${sc.colabListing.remoteDir}（共 ${sc.colabListing.entries.length} 项；Drive 归档：未授权）。`,
          };
        }
      } catch (err) {
        if (isStaleScopeDiscardedError(err)) return;
        state.colabFilesFeedback = {
          ok: false,
          text: err instanceof Error ? err.message : "浏览远端目录调用失败。",
        };
      } finally {
        state.busy = false;
        render('[data-testid="btn-colab-list-files"]');
      }
    })();
    return;
  }

  if (action === "colab-list-files") {
    const plat = state.snapshot?.platforms.find((p) => p.id === "colab");
    const active = (plat?.colabStandaloneRuntimes ?? []).filter((r) => r.status === "active");
    const rtId =
      target.dataset.runtimeId ||
      active.find((r) => r.runtimeId === state.colabFilesRuntimeId)?.runtimeId ||
      active[0]?.runtimeId ||
      "";
    if (!rtId || !state.canCallServerTools) return;
    const remoteDir = state.colabFilesRemoteDir.trim() || "/content";
    void (async () => {
      state.busy = true;
      state.colabFilesFeedback = null;
      render(null);
      try {
        const res = await app.callServerTool({
          name: "hub_app_artifacts",
          arguments: { action: "colab_list_files", runtimeId: rtId, remoteDir, actor: "panel" },
        });
        const sc = res.structuredContent as
          | {
              colabListing?: { remoteDir: string; entries: import("../shared/types.js").ColabRemoteFileEntry[] };
              error?: { code?: string; message?: string };
              snapshot?: HubSnapshot;
            }
          | undefined;
        if (sc?.snapshot) ingestSnapshotFromStructuredContent(sc.snapshot, { syncTabFromServer: false });
        if (res.isError || sc?.error) {
          state.colabFilesFeedback = {
            ok: false,
            text: sc?.error ? `[${sc.error.code ?? "ERROR"}] ${sc.error.message ?? "浏览失败"}` : "浏览远端目录失败。",
          };
        } else if (sc?.colabListing) {
          state.colabFilesRuntimeId = rtId;
          state.colabFilesListedDir = sc.colabListing.remoteDir;
          state.colabFilesEntries = sc.colabListing.entries;
          state.colabFilesFeedback = {
            ok: true,
            text: `已读取 ${sc.colabListing.remoteDir}（共 ${sc.colabListing.entries.length} 项；Drive 归档：未授权）。`,
          };
        }
      } catch (err) {
        if (isStaleScopeDiscardedError(err)) return;
        state.colabFilesFeedback = {
          ok: false,
          text: err instanceof Error ? err.message : "浏览远端目录调用失败。",
        };
      } finally {
        state.busy = false;
        render('[data-testid="btn-colab-list-files"]');
      }
    })();
    return;
  }

  if (action === "colab-download-file") {
    const rtId = target.dataset.runtimeId || state.colabFilesRuntimeId;
    const remotePath = target.dataset.remotePath || "";
    const targetKind =
      target.dataset.targetKind === "workspace_bound" ? "workspace_bound" : "toolbox_default";
    if (!rtId || !remotePath || !state.canCallServerTools) return;
    void (async () => {
      state.busy = true;
      state.colabFilesFeedback = null;
      render(null);
      try {
        const res = await app.callServerTool({
          name: "hub_app_artifacts",
          arguments: {
            action: "colab_download_file",
            runtimeId: rtId,
            remotePath,
            downloadTargetKind: targetKind,
            conflictStrategy: "rename",
            actor: "panel",
          },
        });
        const sc = res.structuredContent as
          | {
              summary?: string;
              error?: { code?: string; message?: string };
              snapshot?: HubSnapshot;
            }
          | undefined;
        if (sc?.snapshot) ingestSnapshotFromStructuredContent(sc.snapshot, { syncTabFromServer: false });
        if (res.isError || sc?.error) {
          state.colabFilesFeedback = {
            ok: false,
            text: sc?.error ? `[${sc.error.code ?? "ERROR"}] ${sc.error.message ?? "下载失败"}` : "下载文件失败。",
          };
        } else {
          state.colabFilesFeedback = {
            ok: true,
            text: sc?.summary ?? "已完成核验下载（未重跑计算；Drive 归档：未授权）。",
          };
        }
      } catch (err) {
        if (isStaleScopeDiscardedError(err)) return;
        state.colabFilesFeedback = {
          ok: false,
          text: err instanceof Error ? err.message : "下载文件调用失败。",
        };
      } finally {
        state.busy = false;
        render('[data-testid="btn-colab-list-files"]');
      }
    })();
    return;
  }

  if (action === "colab-upload-file") {
    const plat = state.snapshot?.platforms.find((p) => p.id === "colab");
    const active = (plat?.colabStandaloneRuntimes ?? []).filter((r) => r.status === "active");
    const rtId =
      target.dataset.runtimeId ||
      active.find((r) => r.runtimeId === state.colabFilesRuntimeId)?.runtimeId ||
      active[0]?.runtimeId ||
      "";
    const localFilePath = state.colabFilesUploadLocalPath.trim();
    const remotePath = state.colabFilesUploadRemotePath.trim();
    if (!rtId || !localFilePath || !remotePath) {
      state.colabFilesFeedback = {
        ok: false,
        text: "请先选择运行中实例并填写已授权本地文件路径与远端目标路径（/content/...）。",
      };
      render('[data-testid="btn-colab-upload-file"]');
      return;
    }
    void (async () => {
      state.busy = true;
      state.colabFilesFeedback = null;
      render(null);
      try {
        const res = await app.callServerTool({
          name: "hub_app_artifacts",
          arguments: {
            action: "colab_upload_file",
            runtimeId: rtId,
            localFilePath,
            remotePath,
            actor: "panel",
          },
        });
        const sc = res.structuredContent as
          | {
              summary?: string;
              error?: { code?: string; message?: string };
              snapshot?: HubSnapshot;
            }
          | undefined;
        if (sc?.snapshot) ingestSnapshotFromStructuredContent(sc.snapshot, { syncTabFromServer: false });
        if (res.isError || sc?.error) {
          state.colabFilesFeedback = {
            ok: false,
            text: sc?.error ? `[${sc.error.code ?? "ERROR"}] ${sc.error.message ?? "上传失败"}` : "上传文件失败。",
          };
        } else {
          state.colabFilesFeedback = {
            ok: true,
            text: sc?.summary ?? "已核验上传到实例（Drive 归档：未授权）。",
          };
        }
      } catch (err) {
        if (isStaleScopeDiscardedError(err)) return;
        state.colabFilesFeedback = {
          ok: false,
          text: err instanceof Error ? err.message : "上传文件调用失败。",
        };
      } finally {
        state.busy = false;
        render('[data-testid="btn-colab-upload-file"]');
      }
    })();
    return;
  }

  if (action === "open-colab-early-stop") {
    const runtimeId = target.dataset.runtimeId;
    if (runtimeId) {
      state.colabEarlyStopRuntimeId = runtimeId;
      state.colabEarlyStopAckChecked = false;
      render(`#ack-colab-early-stop-${CSS.escape(runtimeId)}`);
    }
    return;
  }

  if (action === "cancel-colab-early-stop") {
    state.colabEarlyStopRuntimeId = null;
    state.colabEarlyStopAckChecked = false;
    render("#btn-colab-preview-runtime");
    return;
  }

  if (action === "confirm-colab-early-stop") {
    if (state.busy || !state.colabEarlyStopAckChecked) return;
    const runtimeId = target.dataset.runtimeId;
    const jobId = target.dataset.jobId;
    const verRaw = target.dataset.controlVersion;
    if (runtimeId && verRaw) {
      const expectedVersion = Number.parseInt(verRaw, 10) || 1;
      state.colabEarlyStopRuntimeId = null;
      state.colabEarlyStopAckChecked = false;
      void callServerToolSafe(
        "hub_control",
        {
          action: "early_stop_runtime",
          source: "panel",
          ...(jobId ? { jobId } : {}),
          runtimeId,
          expectedVersion,
          confirmedTargetRuntimeId: runtimeId,
          confirmUnsavedDataLoss: true,
          commandId: `panel-colab-stop-${runtimeId}-v${expectedVersion}`,
          reason: "用户在 Colab 面板确认提前释放自建独立运行时",
        },
        { liveMessage: `已提交释放实例 ${runtimeId} 并核实后端 sessions。` },
      );
    }
    return;
  }

  if (action === "colab-verify-release") {
    if (state.busy) return;
    const runtimeId = target.dataset.runtimeId;
    if (runtimeId) {
      void callServerToolSafe(
        "hub_control",
        {
          action: "verify_release",
          source: "panel",
          runtimeId,
          reason: "用户在 Colab 面板核实待释放实例状态",
        },
        { liveMessage: `正在向后端 sessions 核实实例 ${runtimeId} 的释放结果。` },
      );
    }
    return;
  }

  // V12 (#32): Hand off active manual Colab runtime + approved script/notebook to Agent & distinct controls
  if (action === "colab-reuse-handoff") {
    if (state.busy || !state.canCallServerTools) return;
    const plat = state.snapshot?.platforms.find((p) => p.id === "colab");
    const activeRuntimes = (plat?.colabStandaloneRuntimes ?? []).filter((r) => r.status === "active");
    const scripts = plat?.colabApprovedScripts ?? [];
    const runtimeId =
      activeRuntimes.find((r) => r.runtimeId === state.colabReuseRuntimeId)?.runtimeId ??
      activeRuntimes[0]?.runtimeId ??
      "";
    const scriptId =
      scripts.find((s) => s.scriptId === state.colabReuseScriptId)?.scriptId ??
      scripts[0]?.scriptId ??
      "";
    if (!runtimeId || !scriptId) {
      state.colabReuseFeedback = {
        ok: false,
        text: "请先选择运行中的 Hub 自建实例与已核准的 .py/.ipynb 脚本。",
      };
      render("#colab-reuse-runtime");
      return;
    }
    state.busy = true;
    state.colabReuseFeedback = null;
    render("#btn-colab-reuse-handoff");
    void (async () => {
      try {
        const res = await app.callServerTool({
          name: "hub_handoff",
          arguments: {
            platform: "colab",
            action: "colab_reuse_runtime",
            reuseRuntimeId: runtimeId,
            scriptId,
            postRunPolicy: state.colabReusePostRunPolicy,
            source: "panel",
            dispatchMode: "sync",
            requestKey: `panel-colab-reuse-${runtimeId}-${scriptId}-${Date.now()}`,
          },
        });
        const sc = res.structuredContent as
          | {
              summary?: string;
              error?: { code?: string; message?: string };
              snapshot?: HubSnapshot;
            }
          | undefined;
        if (sc?.snapshot) {
          ingestSnapshotFromStructuredContent(sc.snapshot, { syncTabFromServer: false });
        }
        if (res.isError || sc?.error) {
          state.colabReuseFeedback = {
            ok: false,
            text: sc?.error
              ? `[${sc.error.code ?? "ERROR"}] ${sc.error.message ?? "复用交接失败"}`
              : (sc?.summary ?? "复用交接失败，请检查状态。"),
          };
        } else {
          state.colabReuseFeedback = {
            ok: true,
            text: sc?.summary ?? "已交给 Agent 复用运行（新建实例 0）。",
          };
        }
      } catch (err) {
        if (isStaleScopeDiscardedError(err)) return;
        state.colabReuseFeedback = {
          ok: false,
          text: err instanceof Error ? err.message : "复用交接调用失败。",
        };
      } finally {
        state.busy = false;
        render('[data-testid="btn-colab-reuse-handoff"]');
      }
    })();
    return;
  }

  if (action === "colab-interrupt-job" || action === "colab-restart-kernel") {
    if (state.busy || !state.canCallServerTools) return;
    const runtimeId = target.dataset.runtimeId ?? "";
    if (!runtimeId) return;
    const controlAction = action === "colab-interrupt-job" ? "interrupt_job" : "restart_kernel";
    state.busy = true;
    state.colabControlFeedback = null;
    render(action === "colab-interrupt-job" ? '[data-testid="btn-colab-interrupt-job"]' : '[data-testid="btn-colab-restart-kernel"]');
    void (async () => {
      try {
        const res = await app.callServerTool({
          name: "hub_control",
          arguments: {
            action: controlAction,
            runtimeId,
            source: "panel",
            reason:
              controlAction === "interrupt_job"
                ? "用户在 Colab 面板点击中断作业（保留虚拟机）"
                : "用户在 Colab 面板点击重启内核（保留虚拟机）",
          },
        });
        const sc = res.structuredContent as
          | {
              result?: {
                applied?: boolean;
                supported?: boolean;
                message?: string;
                fallbackSuggestion?: string | null;
              };
              error?: { message?: string };
              snapshot?: HubSnapshot;
            }
          | undefined;
        if (sc?.snapshot) {
          ingestSnapshotFromStructuredContent(sc.snapshot, { syncTabFromServer: false });
        }
        const r = sc?.result;
        if (res.isError || sc?.error) {
          state.colabControlFeedback = {
            ok: false,
            text: sc?.error?.message ?? "控制操作失败。",
          };
        } else {
          state.colabControlFeedback = {
            ok: Boolean(r?.applied),
            text: r?.message ?? "已完成检查。",
          };
        }
      } catch (err) {
        if (isStaleScopeDiscardedError(err)) return;
        state.colabControlFeedback = {
          ok: false,
          text: err instanceof Error ? err.message : "控制操作调用失败。",
        };
      } finally {
        state.busy = false;
        render(action === "colab-interrupt-job" ? '[data-testid="btn-colab-interrupt-job"]' : '[data-testid="btn-colab-restart-kernel"]');
      }
    })();
    return;
  }

  if (action === "confirm-early-stop") {
    if (state.busy) return;
    const jobId = target.dataset.jobId;
    const jobProjectId = target.dataset.projectId;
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
          ...(jobProjectId ? { projectId: jobProjectId } : {}),
          jobId,
          runtimeId,
          expectedVersion,
          confirmedTargetRuntimeId: runtimeId,
          confirmUnsavedDataLoss: true,
          commandId: `panel-early-stop-${runtimeId}-v${expectedVersion}`,
          reason: "用户在任务中心确认提前停止自建实例",
        },
        { liveMessage: `已提交提前停止实例 ${runtimeId}。` },
      );
    }
    return;
  }

  if (action === "control-reconcile") {
    const jobId = target.dataset.jobId;
    const stepId = target.dataset.stepId;
    // V17 (#37): Idempotent double-click guard with round-scoped commandId + busy check
    if (jobId && !state.busy) {
      const matchedJob = state.snapshot?.tasks.recentJobs.find((j) => j.jobId === jobId);
      const ctrlVer = target.dataset.controlVersion ?? String(matchedJob?.controlVersion ?? 1);
      const recRound = String(matchedJob?.reconcileSummary?.reconcileAttempts ?? 0);
      const commandId = `panel-reconcile-${jobId}-${stepId ?? "all"}-v${ctrlVer}-r${recRound}`;
      void callServerToolSafe(
        "hub_control",
        {
          action: "reconcile",
          source: "panel",
          jobId,
          commandId,
          ...(stepId ? { stepId } : {}),
          reason: "用户在侧栏核对原任务",
        },
        { liveMessage: "已核对原任务状态。" },
      );
    }
    return;
  }

  if (action === "control-retry-unsubmitted") {
    const jobId = target.dataset.jobId;
    const stepId = target.dataset.stepId;
    if (jobId && stepId && !state.busy) {
      const matchedJob = state.snapshot?.tasks.recentJobs.find((j) => j.jobId === jobId);
      const ctrlVer = String(matchedJob?.controlVersion ?? 1);
      const commandId = `panel-retry-${jobId}-${stepId}-v${ctrlVer}`;
      void callServerToolSafe(
        "hub_control",
        {
          action: "retry_unsubmitted",
          source: "panel",
          jobId,
          stepId,
          commandId,
          reason: "用户在侧栏重试未提交步骤",
        },
        { liveMessage: "已触发安全重试。" },
      );
    }
    return;
  }

  if (action === "control-redownload-artifact") {
    const jobId = target.dataset.jobId;
    const stepId = target.dataset.stepId;
    const artifactId = target.dataset.artifactId;
    // V17 (#37): Idempotent double-click guard with round-scoped commandId + busy check
    if (jobId && !state.busy) {
      const matchedJob = state.snapshot?.tasks.recentJobs.find((j) => j.jobId === jobId);
      const ctrlVer = target.dataset.controlVersion ?? String(matchedJob?.controlVersion ?? 1);
      const redlCount = String(
        matchedJob?.artifacts.reduce((acc, a) => acc + (a.redownloadCount ?? 0), 0) ?? 0,
      );
      const commandId = `panel-redownload-${jobId}-${stepId ?? artifactId ?? "all"}-v${ctrlVer}-d${redlCount}`;
      void callServerToolSafe(
        "hub_control",
        {
          action: "redownload_artifact",
          source: "panel",
          jobId,
          commandId,
          ...(stepId ? { stepId } : {}),
          ...(artifactId ? { artifactId } : {}),
          reason: "用户在侧栏补下载原产物",
        },
        { liveMessage: "已触发原产物补下载。" },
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
                  : planTruth?.overallLabel ?? "计划";
      const chargeNote =
        mayCharge || planTruth?.mayIncurRealCharge ? "（可能产生真实扣用）" : "（零真实扣用）";
      state.activeTab = "tasks";
      void callServerToolSafe(
        "hub_submit",
        {
          planId,
          source: "panel", // V07 (#27): Attribute manual panel submissions accurately
          ...(policyVersion !== undefined && Number.isFinite(policyVersion) ? { policyVersion } : {}),
          requestKey: `panel-run-${planId}-v${policyVersion ?? 0}`,
        },
        { liveMessage: `已提交${modeLabel}${chargeNote}（计划 ${planId}）。`, focusAfter: "#btn-tasks-back" },
      );
    }
    return;
  }

  if (action?.startsWith("cross-platform-")) {
    if (state.busy) return;
    state.crossPlatformManifest = null;
  }
  if (action === "cross-platform-resume") {
    const pipelineId = target.dataset.pipelineId;
    if (pipelineId) {
      state.crossPlatformNotice = "正在从断点续跑跨平台成片流水线…";
      void callServerToolSafe(
        "hub_app_cross_platform_r31",
        { action: "resume", pipelineId, projectId: state.loadedProjectId ?? undefined },
        {
          liveMessage: "已触发跨平台成片断点续跑（已完成阶段零重复提交）。",
          focusAfter: "[data-testid='btn-cross-platform-resume']",
        },
      );
    }
    return;
  }

  if (action === "cross-platform-export") {
    const pipelineId = target.dataset.pipelineId;
    if (pipelineId) {
      state.crossPlatformNotice = "正在导出脱敏成果谱系清单与回收记录…";
      void callServerToolSafe(
        "hub_app_cross_platform_r31",
        { action: "export_manifest", pipelineId, projectId: state.loadedProjectId ?? undefined },
        {
          liveMessage: "已导出跨平台成片脱敏谱系清单。",
          focusAfter: "[data-testid='btn-cross-platform-export']",
        },
      );
    }
    return;
  }

  if (action === "cross-platform-refresh") {
    const pipelineId = target.dataset.pipelineId;
    state.crossPlatformNotice = null;
    void callServerToolSafe(
      "hub_app_cross_platform_r31",
      pipelineId ? { action: "status", pipelineId, projectId: state.loadedProjectId ?? undefined } : { action: "status" },
      { liveMessage: "已刷新跨平台成片状态。" },
    );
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

  if (action === "toggle-policy-form") {
    state.showPolicyForm = !state.showPolicyForm;
    if (state.showPolicyForm && state.snapshot) {
      hydratePolicyFormFromSnapshot(state.snapshot);
    }
    render("#btn-toggle-policy-form");
    return;
  }

  // V06 (#26): Toggle sidebar zero-spend preview form & shortfall hint quick actions
  if (action === "toggle-quick-preview") {
    state.showQuickPreviewForm = !state.showQuickPreviewForm;
    state.quickPreviewError = null;
    render(state.showQuickPreviewForm ? "#quick-preview-count" : "#btn-toggle-quick-preview");
    return;
  }

  if (action === "hint-reduce-usage") {
    state.showQuickPreviewForm = true;
    state.quickPreviewError = null;
    state.liveMessage = "请调低生成数量或运行时长后重新零消费预估。";
    render("#quick-preview-count");
    return;
  }

  if (action === "hint-adjust-limit") {
    state.showPolicyForm = true;
    if (state.snapshot) {
      hydratePolicyFormFromSnapshot(state.snapshot);
    }
    state.liveMessage = "请在编辑区调整对应平台上限，提额须由本人确认生效。";
    render("#policy-proposal-form input");
    return;
  }

  if (action === "revoke-policy") {
    void callServerToolSafe(
      "hub_policy",
      { action: "revoke", reason: "用户在设置中撤销授权" },
      { liveMessage: "已撤销授权。", focusAfter: "#btn-revoke-policy" },
    );
    return;
  }

  // R05 (#53): Once / standing authorization grant controls
  if (action === "toggle-grant-form") {
    state.showGrantForm = !state.showGrantForm;
    render(state.showGrantForm ? "#grant-mode-select" : "#btn-toggle-grant-form");
    return;
  }

  if (action === "confirm-grant") {
    const grantId = target.dataset.grantId;
    const challengeToken = target.dataset.challengeToken;
    if (grantId && challengeToken) {
      void callServerToolSafe(
        "hub_app_confirm_policy",
        { grantId, challengeToken, decision: "approve" },
        { liveMessage: `已本人确认生效授权 ${grantId}。` },
      );
    }
    return;
  }

  if (action === "reject-grant") {
    const grantId = target.dataset.grantId;
    if (grantId) {
      void callServerToolSafe(
        "hub_app_confirm_policy",
        { grantId, decision: "reject" },
        { liveMessage: `已拒绝授权提案 ${grantId}。` },
      );
    }
    return;
  }

  if (action === "revoke-grant") {
    const grantId = target.dataset.grantId;
    if (grantId) {
      void callServerToolSafe(
        "hub_policy",
        { action: "revoke_grant", grantId, reason: "用户在右侧栏立即撤销授权" },
        { liveMessage: `已立即撤销授权 ${grantId}。` },
      );
    }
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
        { liveMessage: "已确认生效策略提案。" },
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
        { liveMessage: "已拒绝策略提案。" },
      );
    }
    return;
  }

  if (action === "submit-tighten") {
    void submitPolicyAction("tighten");
    return;
  }

  if (action === "aistudio-new-draft") {
    resetAiStudioDraftEditor(state, state.snapshot?.aistudio?.selectedModel ?? "gemini-2.5-pro");
    state.aiStudioWorkbenchOpen = true;
    state.aiStudioEditorOpen = true;
    render("#aistudio-draft-title");
    return;
  }

  if (action === "aistudio-close-draft") {
    const draftId = state.editingDraftId ?? undefined;
    void callAiStudioDraftTool(
      draftId ? { action: "close_draft", draftId } : { action: "close_draft" },
      { focusAfter: "#btn-aistudio-toggle-drafts" },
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
    void selectTab("tasks", handoffRef ? `#handoff-import-input-${CSS.escape(handoffRef)}` : "#btn-tasks-back");
    return;
  }

  if (action === "copy-handoff-prompt") {
    const handoffRef = target.dataset.handoffRef;
    if (handoffRef) {
      void copyPromptToClipboardSafe(handoffRef).then((copied) => {
        state.copiedHandoffRef = handoffRef;
        state.liveMessage = copied ? "已复制提示词。" : "请按 Ctrl+C 复制选中提示词。";
        render(`[data-action="copy-handoff-prompt"][data-handoff-ref="${CSS.escape(handoffRef)}"]`);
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
        { handoffRef, focusAfter: `[data-testid="btn-import-handoff-${CSS.escape(stepId)}"]` },
      );
    }
    return;
  }

  // V22 (#42): Audio transcription & timestamp anchor actions (all type="button")
  if (action === "aistudio-audio-inspect") {
    const audioPath = state.aiStudioAudioPathInput.trim();
    const authDir = state.aiStudioAudioAuthorizedDirInput.trim();
    void callAiStudioAudioTool(
      {
        action: "audio_inspect",
        audioPath,
        ...(authDir ? { authorizedAudioDirs: [authDir] } : {}),
      },
      { focusAfter: "#aistudio-audio-path" },
    );
    return;
  }

  if (action === "aistudio-audio-transcribe") {
    const audioPath = state.aiStudioAudioPathInput.trim();
    const authDir = state.aiStudioAudioAuthorizedDirInput.trim();
    void callAiStudioAudioTool(
      {
        action: "audio_transcribe",
        audioPath,
        ...(authDir ? { authorizedAudioDirs: [authDir] } : {}),
      },
      { focusAfter: "#aistudio-audio-path" },
    );
    return;
  }

  if (action === "aistudio-audio-import") {
    let audioSegments: AiStudioAudioSegmentInput[] | undefined;
    const rawSeg = state.aiStudioAudioImportSegmentsJson.trim();
    if (rawSeg) {
      try {
        const parsed: unknown = JSON.parse(rawSeg);
        if (!Array.isArray(parsed)) {
          state.aiStudioAudioError = "时间点 JSON 片段必须为数组格式。";
          render("#aistudio-audio-import-segments");
          return;
        }
        audioSegments = parsed as AiStudioAudioSegmentInput[];
      } catch {
        state.aiStudioAudioError = "时间点 JSON 片段解析失败，请检查 JSON 语法。";
        render("#aistudio-audio-import-segments");
        return;
      }
    }
    const audioPath = state.aiStudioAudioPathInput.trim();
    const authDir = state.aiStudioAudioAuthorizedDirInput.trim();
    const receipt = state.aiStudioAudioImportReceipt.trim();
    void callAiStudioAudioTool(
      {
        action: "audio_import_transcript",
        ...(state.aiStudioAudioActiveTranscript
          ? { transcriptId: state.aiStudioAudioActiveTranscript.transcriptId }
          : {}),
        ...(audioPath ? { audioPath } : {}),
        ...(authDir ? { authorizedAudioDirs: [authDir] } : {}),
        transcriptText: state.aiStudioAudioImportTranscript,
        ...(state.aiStudioAudioImportSummary.trim()
          ? { summaryText: state.aiStudioAudioImportSummary }
          : {}),
        ...(audioSegments ? { audioSegments } : {}),
        ...(receipt ? { audioReceiptHash: receipt } : {}),
      },
      { clearImportOnSuccess: true },
    );
    return;
  }

  if (action === "aistudio-audio-upload-disclosure") {
    const audioPath = state.aiStudioAudioPathInput.trim();
    const authDir = state.aiStudioAudioAuthorizedDirInput.trim();
    void callAiStudioAudioTool(
      {
        action: "audio_upload_disclosure",
        audioPath,
        ...(authDir ? { authorizedAudioDirs: [authDir] } : {}),
        audioUserConsentGranted: state.aiStudioAudioUserConsent,
      },
      { focusAfter: '[data-testid="aistudio-audio-disclosure-btn"]' },
    );
    return;
  }

  if (action === "aistudio-audio-save-md" || action === "aistudio-audio-save-json" || action === "aistudio-audio-save-srt" || action === "aistudio-audio-save-vtt" || action === "aistudio-audio-save-minutes") {
    const transcriptId = target.dataset.transcriptId;
    if (!transcriptId) return;
    const fmt =
      action === "aistudio-audio-save-json"
        ? "json"
        : action === "aistudio-audio-save-srt"
          ? "srt"
          : action === "aistudio-audio-save-vtt"
            ? "vtt"
            : action === "aistudio-audio-save-minutes"
              ? "minutes_md"
              : "md";
    void callAiStudioAudioTool({
      action: "audio_save_transcript",
      transcriptId,
      audioSaveFormat: fmt,
    });
    return;
  }

  if (action === "aistudio-audio-select") {
    const transcriptId = target.dataset.transcriptId;
    if (!transcriptId) return;
    const match = (state.snapshot?.aistudioAudioTranscripts ?? []).find(
      (item) => item.transcriptId === transcriptId,
    );
    if (match) {
      state.aiStudioAudioActiveTranscript = match;
      state.aiStudioAudioSelectedSegmentIndex = null;
      state.aiStudioAudioSeekMs = null;
      state.aiStudioAudioError = null;
      render();
    }
    return;
  }

  if (action === "aistudio-audio-jump-segment" || action === "aistudio-audio-seek") {
    const idxRaw = target.dataset.segmentIndex;
    const seekRaw = target.dataset.seekMs;
    const parsedIdx = idxRaw !== undefined ? Number(idxRaw) : Number.NaN;
    const parsedSeekMs = seekRaw !== undefined ? Number(seekRaw) : Number.NaN;
    if (Number.isFinite(parsedIdx)) {
      state.aiStudioAudioSelectedSegmentIndex = parsedIdx;
    }
    if (Number.isFinite(parsedSeekMs) && parsedSeekMs >= 0) {
      state.aiStudioAudioSeekMs = Math.round(parsedSeekMs);
    } else if (Number.isFinite(parsedIdx) && state.aiStudioAudioActiveTranscript) {
      const seg = state.aiStudioAudioActiveTranscript.segments.find(
        (s) => s.segmentIndex === parsedIdx,
      );
      state.aiStudioAudioSeekMs =
        seg && seg.timestampStatus === "verified" && seg.startMs !== null ? seg.startMs : null;
    }
    const focusSel = Number.isFinite(parsedIdx)
      ? `[data-testid="aistudio-audio-seg-${parsedIdx}"]`
      : undefined;
    render(focusSel);
    // Sync active HTMLAudioElement currentTime if a playable source is loaded
    const audioEl = document.querySelector<HTMLAudioElement>('[data-testid="aistudio-audio-player"]');
    if (audioEl && state.aiStudioAudioSeekMs !== null) {
      const targetSec = state.aiStudioAudioSeekMs / 1000;
      try {
        if (Number.isFinite(targetSec) && audioEl.readyState >= 1) {
          audioEl.currentTime = targetSec;
        }
      } catch {
        // Ignore seek errors when no playable source is attached yet
      }
      audioEl.dataset.seekMs = String(state.aiStudioAudioSeekMs);
    }
    return;
  }

  // V19 (#39): Multi-turn Gemini chat button actions (all type="button")
  if (action === "aistudio-chat-new-session") {
    void callAiStudioChatTool(
      {
        action: "chat_create_session",
        targetModel: state.aiStudioChatModelId,
        chatMode: state.aiStudioChatMode,
        systemInstruction: state.aiStudioChatSystemInstruction || undefined,
      },
      { focusAfter: "#aistudio-chat-prompt" },
    );
    return;
  }

  if (action === "aistudio-chat-fork-session") {
    if (!state.aiStudioChatSession) {
      state.aiStudioChatError = "请先选择一个已有会话后再新建分支。";
      render("#aistudio-chat-model");
      return;
    }
    void callAiStudioChatTool(
      {
        action: "chat_fork_session",
        chatSessionId: state.aiStudioChatSession.chatSessionId,
        targetModel: state.aiStudioChatModelId,
        chatMode: state.aiStudioChatMode,
        systemInstruction: state.aiStudioChatSystemInstruction,
      },
      { focusAfter: "#aistudio-chat-prompt" },
    );
    return;
  }

  // V20 (#40): AI Studio Nano Banana image button actions (all type="button")
  if (action === "aistudio-image-inspect") {
    const attachmentPaths = state.aiStudioImageRefsInput
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    void callAiStudioImageTool(
      {
        action: "image_inspect",
        imageModelId: state.aiStudioImageModelId,
        imageAspectRatio: state.aiStudioImageAspectRatio,
        imageCount: state.aiStudioImageCount,
        ...(attachmentPaths.length > 0 ? { attachmentPaths } : {}),
      },
      { focusAfter: '[data-testid="aistudio-image-inspect-btn"]' },
    );
    return;
  }
  if (action === "aistudio-image-generate") {
    const attachmentPaths = state.aiStudioImageRefsInput
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    void callAiStudioImageTool(
      {
        action: "image_generate",
        imageModelId: state.aiStudioImageModelId,
        imageAspectRatio: state.aiStudioImageAspectRatio,
        imageCount: state.aiStudioImageCount,
        imageMode: state.aiStudioImageMode,
        promptText: state.aiStudioImagePromptInput,
        ...(attachmentPaths.length > 0 ? { attachmentPaths } : {}),
      },
      { focusAfter: '[data-testid="aistudio-image-generate-btn"]' },
    );
    return;
  }
  if (action === "aistudio-image-edit") {
    const parentVersionId = target.dataset.parentVersionId ?? "";
    const attachmentPaths = state.aiStudioImageRefsInput
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    void callAiStudioImageTool(
      {
        action: "image_edit",
        parentVersionId,
        imageModelId: state.aiStudioImageModelId,
        imageAspectRatio: state.aiStudioImageAspectRatio,
        imageCount: state.aiStudioImageCount,
        imageMode: state.aiStudioImageMode,
        promptText: state.aiStudioImagePromptInput,
        ...(attachmentPaths.length > 0 ? { attachmentPaths } : {}),
      },
      { focusAfter: '[data-testid="aistudio-image-edit-btn"]' },
    );
    return;
  }
  if (action === "aistudio-image-import") {
    const parentVersionId = target.dataset.parentVersionId || undefined;
    void callAiStudioImageTool(
      {
        action: "image_import",
        ...(parentVersionId ? { parentVersionId } : {}),
        imageModelId: state.aiStudioImageModelId,
        imageAspectRatio: state.aiStudioImageAspectRatio,
        promptText: state.aiStudioImagePromptInput || "网页接手导入图片",
        localImagePath: state.aiStudioImageImportPath.trim(),
      },
      {
        focusAfter: '[data-testid="aistudio-image-import-btn"]',
        clearImportPathOnSuccess: true,
      },
    );
    return;
  }
  if (action === "aistudio-image-select") {
    const versionId = target.dataset.versionId ?? "";
    void callAiStudioImageTool(
      { action: "image_select_version", imageVersionId: versionId },
      { focusAfter: `[data-testid="aistudio-image-select-${versionId}"]` },
    );
    return;
  }
  if (action === "aistudio-image-preview") {
    const versionId = target.dataset.versionId ?? "";
    void callAiStudioImageTool(
      { action: "image_preview", imageVersionId: versionId },
      { focusAfter: `[data-testid="aistudio-image-preview-${versionId}"]` },
    );
    return;
  }
  // R22 (#70): Reconcile-only lookup by original remoteSessionRef (never blind resubmit)
  if (action === "aistudio-image-reconcile") {
    const turnId = target.dataset.turnId ?? "";
    const remoteSessionRef = target.dataset.remoteSessionRef || undefined;
    void callAiStudioImageTool(
      {
        action: "image_reconcile_turn",
        turnId,
        ...(remoteSessionRef ? { remoteSessionRef } : {}),
      },
      { focusAfter: `[data-testid="aistudio-image-reconcile-${turnId}"]` },
    );
    return;
  }

  if (action === "aistudio-chat-preview") {
    const attachmentPaths = state.aiStudioChatAttachmentsInput
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    void callAiStudioChatTool(
      {
        action: "chat_preview_turn",
        chatSessionId: state.aiStudioChatSession?.chatSessionId,
        targetModel: state.aiStudioChatModelId,
        chatMode: state.aiStudioChatMode,
        systemInstruction: state.aiStudioChatSystemInstruction,
        promptText: state.aiStudioChatPromptInput,
        attachmentPaths: attachmentPaths.length > 0 ? attachmentPaths : undefined,
      },
      { focusAfter: `[data-testid="aistudio-chat-preview-btn"]` },
    );
    return;
  }

  if (action === "aistudio-chat-send") {
    if (!state.aiStudioChatPromptInput.trim()) {
      state.aiStudioChatError = "请输入提问或追问内容后再发送。";
      render("#aistudio-chat-prompt");
      return;
    }
    const attachmentPaths = state.aiStudioChatAttachmentsInput
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    void callAiStudioChatTool(
      {
        action: "chat_send_turn",
        chatSessionId: state.aiStudioChatSession?.chatSessionId,
        targetModel: state.aiStudioChatModelId,
        chatMode: state.aiStudioChatMode,
        systemInstruction: state.aiStudioChatSystemInstruction,
        promptText: state.aiStudioChatPromptInput,
        attachmentPaths: attachmentPaths.length > 0 ? attachmentPaths : undefined,
      },
      { focusAfter: "#aistudio-chat-prompt", clearPromptOnSuccess: true },
    );
    return;
  }

  // V21 (#41): Single & multi-speaker speech synthesis actions
  if (action === "aistudio-speech-add-speaker") {
    const fallbackVoices = ["Kore", "Puck", "Charon", "Zephyr", "Aoede", "Fenrir"];
    const nextIdx = state.aiStudioSpeechSpeakers.length;
    const nextVoice = fallbackVoices[nextIdx % fallbackVoices.length]!;
    state.aiStudioSpeechSpeakers = [
      ...state.aiStudioSpeechSpeakers,
      { roleName: `角色${nextIdx + 1}`, voiceId: nextVoice },
    ];
    state.aiStudioSpeechPlan = null;
    render(`[data-testid="aistudio-speech-role-${nextIdx}"]`);
    return;
  }

  if (action === "aistudio-speech-remove-speaker") {
    const idx = Number.parseInt(target.dataset.speakerIndex ?? "", 10);
    if (Number.isFinite(idx) && state.aiStudioSpeechSpeakers.length > 2) {
      state.aiStudioSpeechSpeakers = state.aiStudioSpeechSpeakers.filter((_, i) => i !== idx);
      state.aiStudioSpeechPlan = null;
      render("#aistudio-speech-script");
    }
    return;
  }

  if (action === "aistudio-speech-preview") {
    void callAiStudioSpeechTool(
      {
        action: "speech_preview",
        targetModel: state.aiStudioSpeechModelId,
        speechMode: state.aiStudioSpeechMode,
        speechStylePrompt: state.aiStudioSpeechStyleInput,
        speechScriptText: state.aiStudioSpeechScriptInput,
        speechSpeakers: state.aiStudioSpeechSpeakers,
      },
      { focusAfter: `[data-testid="aistudio-speech-preview-btn"]` },
    );
    return;
  }

  if (action === "aistudio-speech-synthesize") {
    void callAiStudioSpeechTool(
      {
        action: "speech_synthesize",
        targetModel: state.aiStudioSpeechModelId,
        speechMode: state.aiStudioSpeechMode,
        speechStylePrompt: state.aiStudioSpeechStyleInput,
        speechScriptText: state.aiStudioSpeechScriptInput,
        speechSpeakers: state.aiStudioSpeechSpeakers,
      },
      { focusAfter: `#aistudio-speech-script` },
    );
    return;
  }

  if (action === "aistudio-speech-create-waiting") {
    void callAiStudioSpeechTool(
      {
        action: "speech_synthesize",
        targetModel: state.aiStudioSpeechModelId,
        speechMode: state.aiStudioSpeechMode,
        speechStylePrompt: state.aiStudioSpeechStyleInput,
        speechScriptText: state.aiStudioSpeechScriptInput,
        speechSpeakers: state.aiStudioSpeechSpeakers,
        speechCreateWaitingRun: true,
      },
      { focusAfter: `#aistudio-speech-import-run-id` },
    );
    return;
  }

  if (action === "aistudio-speech-import") {
    void callAiStudioSpeechTool(
      {
        action: "speech_import_audio",
        speechRunId: state.aiStudioSpeechImportRunId.trim(),
        jobId: state.aiStudioSpeechImportJobId.trim(),
        speechAudioPath: state.aiStudioSpeechImportPath.trim(),
      },
      { focusAfter: `[data-testid="aistudio-speech-import-btn"]` },
    );
    return;
  }

  if (action === "aistudio-chat-import-reply") {
    const turnId = target.dataset.turnId;
    if (turnId && state.aiStudioChatSession) {
      const replyText = state.aiStudioChatImportDrafts[turnId] ?? "";
      void callAiStudioChatTool(
        {
          action: "chat_import_reply",
          chatSessionId: state.aiStudioChatSession.chatSessionId,
          turnId,
          replyText,
        },
        {
          focusAfter: `#aistudio-chat-prompt`,
          clearImportTurnId: turnId,
        },
      );
    }
    return;
  }

  if (action === "aistudio-chat-copy-reply") {
    const turnId = target.dataset.turnId;
    const found = state.aiStudioChatSession?.turns.find((t) => t.turnId === turnId);
    if (found && turnId) {
      const copyText = found.content;
      const done = () => {
        state.aiStudioChatCopiedTurnId = turnId;
        state.aiStudioChatFeedback = "已复制所选回答内容。";
        render(`[data-testid="aistudio-chat-copy-${CSS.escape(turnId)}"]`);
      };
      if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        void navigator.clipboard.writeText(copyText).then(done, done);
      } else {
        done();
      }
    }
    return;
  }

  if (action === "aistudio-chat-save-reply") {
    const turnId = target.dataset.turnId;
    if (turnId && state.aiStudioChatSession) {
      void callAiStudioChatTool(
        {
          action: "chat_save_reply",
          chatSessionId: state.aiStudioChatSession.chatSessionId,
          turnId,
          saveFormat: "md",
        },
        { focusAfter: `[data-testid="aistudio-chat-save-${CSS.escape(turnId)}"]` },
      );
    }
    return;
  }

  // V23 (#43): Model-based reasoning, scoring & developer tools button actions
  if (action === "aistudio-tools-r28-refresh") {
    void callAiStudioToolsR28(
      { action: "tools_status" },
      { focusAfter: `[data-testid="r28-tools-refresh-btn"]` },
    );
    return;
  }

  if (action === "aistudio-tools-r28-reconcile") {
    const runId = target.dataset.runId || state.aiStudioToolsR28ActiveRun?.runId;
    if (runId) {
      void callAiStudioToolsR28(
        { action: "tools_reconcile_member", runId },
        { focusAfter: `[data-testid="r28-tools-reconcile-btn"]` },
      );
    }
    return;
  }

  if (action === "aistudio-reasoning-reconcile") {
    void callAiStudioReasoningTool(
      {
        action: "reasoning_reconcile_config",
        targetModel: state.aiStudioReasoningModelId,
        reasoningConfig: buildReasoningConfigPayload(),
      },
      { focusAfter: `[data-testid="aistudio-reasoning-model-select"]` },
    );
    return;
  }

  if (action === "aistudio-reasoning-run") {
    const toolId = target.dataset.toolId === "tools" ? "tools" : "reasoning";
    const conditions = state.aiStudioReasoningConditionsDraft
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    const evidenceCriteria = state.aiStudioReasoningEvidenceDraft
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    const missingItems = state.aiStudioReasoningMissingDraft
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    const rubric = state.aiStudioReasoningRubricDraft
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line, idx) => {
        const parts = line.split(":").map((p) => p.trim());
        const key = parts[0] || `criterion_${idx + 1}`;
        const label = parts[1] || key;
        const weight = parts[2] ? Number(parts[2]) : 1;
        return { key, label, weight: Number.isFinite(weight) ? weight : 1 };
      });
    const proposals = state.aiStudioReasoningProposalDraft
      .split(/\r?\n|,/)
      .map((s) => s.trim())
      .filter(Boolean)
      .map((toolName) => ({ toolName }));

    const cfg = buildReasoningConfigPayload();
    if (state.aiStudioReasoningSchemaDraft.trim().length > 0) {
      try {
        const parsed = JSON.parse(state.aiStudioReasoningSchemaDraft) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          state.aiStudioReasoningError = "JSON Schema 必须为对象格式。";
          render(`[data-testid="aistudio-reasoning-schema"]`);
          return;
        }
        cfg.structuredOutputSchema = parsed as Record<string, unknown>;
      } catch {
        state.aiStudioReasoningError = "JSON Schema 格式无效，无法解析。";
        render(`[data-testid="aistudio-reasoning-schema"]`);
        return;
      }
    }

    const args: Record<string, unknown> = {
      action: "reasoning_run",
      title: toolId === "tools" ? "开发工具结构化校验" : "候选方案推理与评分",
      reasoningMode:
        toolId === "tools"
          ? "developer_tools"
          : state.aiStudioReasoningModelId === "gemini-decision"
            ? "dedicated_decision"
            : "general_reasoning",
      targetModel: state.aiStudioReasoningModelId,
      reasoningConfig: cfg,
      reasoningConditions: conditions,
      reasoningEvidenceCriteria: evidenceCriteria,
      reasoningScoringRubric: rubric,
      reasoningMissingItems: missingItems,
      reasoningToolProposals: proposals,
      reasoningCitations: evidenceCriteria.map((ev, idx) => ({
        sourceRef: `evidence:${idx + 1}`,
        excerpt: ev,
        claimLink: `评分依据 #${idx + 1}`,
      })),
    };
    if (state.aiStudioReasoningRawOutputDraft.trim().length > 0) {
      args.reasoningRawOutput = state.aiStudioReasoningRawOutputDraft;
    }
    void callAiStudioReasoningTool(args, {
      focusAfter: `[data-testid="aistudio-reasoning-run-btn"]`,
    });
    return;
  }

  if (action === "aistudio-reasoning-export") {
    const runId = target.dataset.runId || state.aiStudioReasoningActiveRun?.runId;
    if (runId) {
      void callAiStudioReasoningTool(
        {
          action: "reasoning_export",
          reasoningRunId: runId,
        },
        { focusAfter: `[data-testid="aistudio-reasoning-export-btn"]` },
      );
    }
    return;
  }

  // R23 (#71): Dedicated decision model eligibility check & multi-option comparison
  if (action === "aistudio-reasoning-check-eligibility") {
    const requestedModel =
      state.aiStudioReasoningModelId === "gemini-decision"
        ? "gemini-decision"
        : "gemini-decision";
    void callAiStudioReasoningTool(
      {
        action: "reasoning_decision_eligibility",
        targetModel: requestedModel,
      },
      { focusAfter: `[data-testid="aistudio-reasoning-eligibility-btn"]` },
    );
    return;
  }

  if (action === "aistudio-reasoning-compare-member") {
    const options = state.aiStudioReasoningOptionsDraft
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line, idx) => {
        const parts = line.split(":").map((p) => p.trim());
        const optionId = parts[0] || `opt_${idx + 1}`;
        const label = parts[1] || optionId;
        const summary = parts.slice(2).join(":") || label;
        return { optionId, label, summary };
      });
    const criteria = state.aiStudioReasoningRubricDraft
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line, idx) => {
        const parts = line.split(":").map((p) => p.trim());
        const key = parts[0] || `criterion_${idx + 1}`;
        const label = parts[1] || key;
        const weight = parts[2] ? Number(parts[2]) : 1;
        return { key, label, weight: Number.isFinite(weight) && weight > 0 ? weight : 1 };
      });
    const mode =
      state.aiStudioReasoningModelId === "gemini-decision"
        ? "dedicated_decision"
        : "standard_reasoning";
    void callAiStudioReasoningTool(
      {
        action: "reasoning_compare_member",
        reasoningMemberMode: mode,
        targetModel: state.aiStudioReasoningModelId,
        reasoningOptions: options,
        reasoningCriteria: criteria,
      },
      { focusAfter: `[data-testid="aistudio-reasoning-compare-member-btn"]` },
    );
    return;
  }

  if (action === "aistudio-reasoning-member-reconcile") {
    const runId = target.dataset.runId || state.aiStudioReasoningMemberActiveRun?.runId;
    if (runId) {
      void callAiStudioReasoningTool(
        {
          action: "reasoning_member_reconcile",
          reasoningMemberRunId: runId,
        },
        { focusAfter: `[data-testid="aistudio-reasoning-member-reconcile-btn"]` },
      );
    }
    return;
  }

  if (action === "aistudio-reasoning-member-save") {
    const runId = target.dataset.runId || state.aiStudioReasoningMemberActiveRun?.runId;
    if (runId) {
      void callAiStudioReasoningTool(
        {
          action: "reasoning_member_save_artifact",
          reasoningMemberRunId: runId,
        },
        { focusAfter: `[data-testid="aistudio-reasoning-member-save-btn"]` },
      );
    }
    return;
  }

  if (action === "aistudio-reasoning-member-handoff") {
    const runId = target.dataset.runId || state.aiStudioReasoningMemberActiveRun?.runId;
    if (runId) {
      void callAiStudioReasoningTool(
        {
          action: "reasoning_member_handoff",
          reasoningMemberRunId: runId,
        },
        { focusAfter: `[data-testid="aistudio-reasoning-member-handoff-btn"]` },
      );
    }
    return;
  }

  if (action === "aistudio-chat-share-reply") {
    const turnId = target.dataset.turnId;
    if (turnId && state.aiStudioChatSession) {
      void callAiStudioChatTool(
        {
          action: "chat_share_reply",
          chatSessionId: state.aiStudioChatSession.chatSessionId,
          turnId,
          purpose: `仅引用 Gemini 回答 ${turnId}（不含其余对话）`,
        },
        { focusAfter: `[data-testid="aistudio-chat-share-${CSS.escape(turnId)}"]` },
      );
    }
    return;
  }

  // R21 (#69): Member-channel continuous chat status / stop / reconcile actions
  if (action === "aistudio-chat-member-status") {
    void callAiStudioChatTool(
      {
        action: "chat_member_status",
        chatSessionId: state.aiStudioChatSession?.chatSessionId,
      },
      { focusAfter: `[data-testid="aistudio-chat-r21-refresh-btn"]` },
    );
    return;
  }

  if (action === "aistudio-chat-member-stop") {
    const turnId = target.dataset.turnId;
    const chatSessionId = target.dataset.sessionId || state.aiStudioChatSession?.chatSessionId;
    if (turnId && chatSessionId) {
      void callAiStudioChatTool(
        {
          action: "chat_member_stop_turn",
          chatSessionId,
          turnId,
          stopReason: "用户在右栏请求停止生成",
        },
        { focusAfter: `[data-testid="aistudio-chat-r21-refresh-btn"]` },
      );
    }
    return;
  }

  if (action === "aistudio-chat-member-reconcile") {
    const turnId = target.dataset.turnId;
    const chatSessionId = target.dataset.sessionId || state.aiStudioChatSession?.chatSessionId;
    if (turnId && chatSessionId) {
      void callAiStudioChatTool(
        {
          action: "chat_member_reconcile_turn",
          chatSessionId,
          turnId,
        },
        { focusAfter: `[data-testid="aistudio-chat-r21-refresh-btn"]` },
      );
    }
    return;
  }

  // R29 (#77): Re-check Live / Build / Agents independent eligibility via shared MCP app tool
  if (action === "aistudio-r29-refresh") {
    void (async () => {
      if (!state.canCallServerTools) return;
      state.busy = true;
      state.aiStudioExpFeedback = null;
      state.aiStudioExpError = null;
      render("[data-testid='r29-refresh-btn']");
      try {
        const res = await app.callServerTool({
          name: "hub_app_aistudio_experiments_r29",
          arguments: {
            action: "status",
            sessionId: state.snapshot?.session.sessionId ?? undefined,
            projectId: state.snapshot?.activeProject?.projectId ?? undefined,
          },
        });
        const sc = res.structuredContent as
          | { message?: string; snapshot?: HubSnapshot }
          | undefined;
        if (sc?.snapshot) {
          ingestSnapshotFromStructuredContent(sc.snapshot, {
            liveMessage: sc.message,
          });
        }
        state.aiStudioExpFeedback = sc?.message ?? "已重新核验三项独立资格。";
      } catch (err) {
        if (isStaleScopeDiscardedError(err)) return;
        state.aiStudioExpError = err instanceof Error ? err.message : String(err);
      } finally {
        state.busy = false;
        render("[data-testid='r29-refresh-btn']");
      }
    })();
    return;
  }

  // V24 (#44): AI Studio music (Lyria), video, live & experiments actions
  if (action === "aistudio-exp-select-entry") {
    const entryId = target.dataset.entryId;
    if (entryId) {
      state.aiStudioExpEntryId = entryId;
      state.aiStudioExpFeedback = null;
      state.aiStudioExpError = null;
      render("#aistudio-exp-prompt");
    }
    return;
  }

  if (action === "aistudio-exp-prepare") {
    const entryId = target.dataset.entryId || state.aiStudioExpEntryId;
    void (async () => {
      if (!state.canCallServerTools) return;
      state.busy = true;
      state.aiStudioExpFeedback = null;
      state.aiStudioExpError = null;
      render("#aistudio-exp-prompt");
      try {
        const result = await app.callServerTool({
          name: "hub_handoff",
          arguments: {
            platform: "aistudio",
            action: "experiment_prepare",
            source: "panel",
            projectId: state.snapshot?.activeProject?.projectId,
            sessionId: state.snapshot?.session.sessionId,
            experimentEntryId: entryId,
            promptText: state.aiStudioExpPrompt,
            ...(state.aiStudioExpJobId.trim() ? { jobId: state.aiStudioExpJobId.trim() } : {}),
          },
        });
        const structured = result.structuredContent as
          | { ok?: boolean; summary?: string; snapshot?: unknown; error?: { message?: string } }
          | undefined;
        if (structured?.snapshot) {
          ingestSnapshotFromStructuredContent(structured.snapshot, {
            liveMessage: structured.summary,
          });
        }
        if (result.isError || structured?.ok === false) {
          state.aiStudioExpError = structured?.error?.message ?? structured?.summary ?? "保存草稿失败。";
        } else {
          state.aiStudioExpFeedback = structured?.summary ?? "已保存草稿与任务引用。";
        }
      } catch (err) {
        if (isStaleScopeDiscardedError(err)) return;
        state.aiStudioExpError = err instanceof Error ? err.message : "调用实验草稿接口失败。";
      } finally {
        state.busy = false;
        render("#aistudio-exp-prompt");
      }
    })();
    return;
  }

  if (action === "aistudio-exp-import") {
    const entryId = target.dataset.entryId || state.aiStudioExpEntryId;
    const raw = state.aiStudioExpImportInput.trim();
    const kind = state.aiStudioExpImportKind;
    void (async () => {
      if (!state.canCallServerTools) return;
      state.busy = true;
      state.aiStudioExpFeedback = null;
      state.aiStudioExpError = null;
      render("#aistudio-exp-import-input");
      try {
        const args: Record<string, unknown> = {
          platform: "aistudio",
          action: "experiment_import_result",
          source: "panel",
          projectId: state.snapshot?.activeProject?.projectId,
          sessionId: state.snapshot?.session.sessionId,
          experimentEntryId: entryId,
          experimentMediaKind: kind,
          ...(state.aiStudioExpJobId.trim() ? { jobId: state.aiStudioExpJobId.trim() } : {}),
          ...(state.aiStudioExpPrompt.trim() ? { promptText: state.aiStudioExpPrompt.trim() } : {}),
        };
        if (kind === "video_analysis") {
          try {
            args.experimentAnalysis = JSON.parse(raw) as Record<string, unknown>;
          } catch {
            state.aiStudioExpError = "结构化视频分析 JSON 格式无效，请检查后重试（已保留输入）。";
            state.busy = false;
            render("#aistudio-exp-import-input");
            return;
          }
        } else if (kind === "web_handoff_draft") {
          args.experimentResultText = raw;
        } else {
          args.experimentMediaPath = raw;
        }
        const result = await app.callServerTool({
          name: "hub_handoff",
          arguments: args,
        });
        const structured = result.structuredContent as
          | { ok?: boolean; summary?: string; snapshot?: unknown; error?: { message?: string } }
          | undefined;
        if (structured?.snapshot) {
          ingestSnapshotFromStructuredContent(structured.snapshot, {
            liveMessage: structured.summary,
          });
        }
        if (result.isError || structured?.ok === false) {
          state.aiStudioExpError = structured?.error?.message ?? structured?.summary ?? "导入校验失败（已保留输入）。";
        } else {
          state.aiStudioExpFeedback = structured?.summary ?? "已完成校验并导入。";
          state.aiStudioExpImportInput = "";
        }
      } catch (err) {
        if (isStaleScopeDiscardedError(err)) return;
        state.aiStudioExpError = err instanceof Error ? err.message : "调用结果导入接口失败。";
      } finally {
        state.busy = false;
        render("#aistudio-exp-import-input");
      }
    })();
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
          reason: "用户在任务中心取消待接手步骤",
        },
        { handoffRef, focusAfter: "#btn-tasks-back" },
      );
    }
    return;
  }

  if (action === "export-diagnostics") {
    void callDiagnosticsTool(
      { action: "export_diagnostics", writeFile: true },
      { focusAfter: "#btn-export-diagnostics" },
    );
    return;
  }

  if (action === "preview-cleanup") {
    void callDiagnosticsTool(
      { action: "preview_cleanup" },
      { focusAfter: "#btn-budget-preview-cleanup" },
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
          reason: "用户在设置维护页确认清理已完成历史",
        },
        { focusAfter: "#btn-budget-preview-cleanup" },
      );
    }
    return;
  }

  if (action === "cancel-cleanup-preview") {
    state.cleanupPreview = null;
    state.diagnosticsError = null;
    render("#btn-budget-preview-cleanup");
    return;
  }

  if (action === "lifecycle-preflight") {
    void callDiagnosticsTool(
      { action: "lifecycle_preflight" },
      { focusAfter: "#btn-lifecycle-preflight" },
    );
    return;
  }

  if (action === "refresh-component-inventory") {
    void callComponentMaintenanceTool(
      { action: "component_inventory" },
      { focusAfter: "[data-testid='btn-refresh-component-inventory']" },
    );
    return;
  }

  if (action === "repair-component") {
    const platform = target.dataset.platform as PlatformId | undefined;
    if (platform === "colab" || platform === "flow" || platform === "aistudio") {
      void callComponentMaintenanceTool(
        { action: "repair_component", platform },
        { focusAfter: `[data-testid='btn-repair-component-${platform}']` },
      );
    }
    return;
  }

  if (action === "recheck-component-account") {
    const platform = target.dataset.platform as PlatformId | undefined;
    if (platform === "colab" || platform === "flow" || platform === "aistudio") {
      void callComponentMaintenanceTool(
        { action: "account_switch_recheck", platform },
        { focusAfter: `[data-testid='btn-recheck-component-${platform}']` },
      );
    }
    return;
  }

  if (action === "request-remove-managed-component") {
    const platform = target.dataset.platform as PlatformId | undefined;
    if (platform === "colab" || platform === "flow" || platform === "aistudio") {
      state.componentConfirmRemovePlatform = platform;
      state.componentMaintenanceError = null;
      render(`[data-testid='btn-confirm-remove-${platform}']`);
    }
    return;
  }

  if (action === "cancel-remove-managed-component") {
    const platform = target.dataset.platform;
    state.componentConfirmRemovePlatform = null;
    render(platform ? `[data-testid='btn-remove-component-${platform}']` : undefined);
    return;
  }

  if (action === "confirm-remove-managed-component") {
    const platform = target.dataset.platform as PlatformId | undefined;
    if (platform === "colab" || platform === "flow" || platform === "aistudio") {
      void callComponentMaintenanceTool(
        {
          action: "remove_managed_component",
          platform,
          userConfirmed: true,
          reason: "用户在设置维护页确认仅移除受管组件目录",
        },
        { focusAfter: "[data-testid='btn-refresh-component-inventory']" },
      );
    }
    return;
  }

  // V05 (#25): Save default dir via click (works inside sandboxed iframes without allow-forms)
  if (action === "save-default-dir") {
    submitToolboxDefaultDirForm();
    return;
  }

  // V05 (#25): One-time artifact copy to workspace or save-as without altering global default dir
  if (action === "copy-artifact-workspace" || action === "save-artifact-as") {
    const artifactId = target.dataset.artifactId;
    const jobId = target.dataset.jobId;
    if (artifactId && jobId) {
      const targetDir = state.artifactCopyTargetDraft.trim();
      const copyAction = action === "copy-artifact-workspace" ? "copy_to_workspace" : "save_as";
      void callArtifactsStorageTool(
        {
          action: copyAction,
          jobId,
          artifactId,
          ...(targetDir ? { targetDir } : {}),
          conflictStrategy: "rename",
        },
        { artifactId, focusAfter: `[data-testid="btn-${action === "copy-artifact-workspace" ? "copy-workspace" : "save-as"}-${CSS.escape(artifactId)}"]` },
      );
    }
    return;
  }

  // V08 (#28): Selective object handoff actions (artifacts -> Agent)
  if (action === "open-agent-share") {
    const jobId = target.dataset.jobId;
    if (jobId) {
      state.agentShareOpenJobId = state.agentShareOpenJobId === jobId ? null : jobId;
      state.agentShareError = null;
      state.agentShareFeedback = null;
      render(
        state.agentShareOpenJobId
          ? `#agent-share-purpose-${CSS.escape(jobId)}`
          : `[data-testid="btn-open-agent-share-${CSS.escape(jobId)}"]`,
      );
    }
    return;
  }

  if (action === "close-agent-share") {
    state.agentShareOpenJobId = null;
    state.agentShareError = null;
    render("#btn-tasks-back");
    return;
  }

  if (action === "create-agent-share") {
    const jobId = target.dataset.jobId;
    if (!jobId) return;
    const selectedIds = state.agentShareSelectedByJob[jobId] ?? [];
    if (selectedIds.length === 0) {
      state.agentShareError = "请先勾选至少 1 个产物后再生成受限交接。";
      render(`[data-testid="btn-confirm-agent-share-${CSS.escape(jobId)}"]`);
      return;
    }
    const purpose = state.agentSharePurposeDraft.trim() || "仅分析当前所选对象";
    void callAgentShareTool(
      {
        action: "create_agent_share",
        jobId,
        artifactIds: selectedIds,
        purpose,
      },
      { jobId, focusAfter: `[data-testid="btn-open-agent-share-${CSS.escape(jobId)}"]` },
    );
    return;
  }

  if (action === "reclaim-agent-share") {
    const shareRef = target.dataset.shareRef;
    const shareId = target.dataset.shareId;
    if (shareRef || shareId) {
      void callAgentShareTool(
        {
          action: "reclaim_agent_share",
          ...(shareRef ? { shareRef } : {}),
          ...(shareId ? { shareId } : {}),
        },
        { focusAfter: "#btn-tasks-back" },
      );
    }
    return;
  }

  if (action === "copy-agent-share-ref") {
    const shareRef = target.dataset.shareRef;
    if (shareRef) {
      void copyShareRefToClipboardSafe(shareRef).then((copied) => {
        state.copiedShareRef = shareRef;
        state.agentShareFeedback = copied
          ? `已复制受限引用 ${shareRef}，请粘贴到对话中交给 Agent（仅含所选对象，不隐含新消费授权）。`
          : `请手动复制受限引用 ${shareRef} 粘贴到对话中交给 Agent（仅含所选对象）。`;
        state.liveMessage = state.agentShareFeedback;
        render(`[data-testid="btn-copy-agent-share-${CSS.escape(shareRef)}"]`);
      });
    }
    return;
  }

  if (action === "send-agent-share-message") {
    const shareRef = target.dataset.shareRef;
    if (shareRef) {
      const shareBundle = state.snapshot?.agentShares?.bundles.find(
        (b) => b.shareRef === shareRef,
      );
      const itemCount = shareBundle?.items.length ?? 0;
      const purpose = shareBundle?.purpose ?? "分析所选对象";
      const text = `请通过 hub_handoff(action="receive_agent_share", shareRef="${shareRef}") 接收我仅选定的 ${itemCount} 项对象（用途：${purpose}）。此引用不隐含任何新的消费、上传或运行授权。`;
      if (state.canSendMessages && typeof app.sendMessage === "function") {
        void app
          .sendMessage({
            role: "user",
            content: [{ type: "text", text }],
          })
          .then((res) => {
            if (res?.isError) {
              state.agentShareFeedback = `宿主未能直发消息；请复制受限引用 ${shareRef} 手动粘贴给 Agent。`;
            } else {
              state.agentShareFeedback = `已将受限引用 ${shareRef} 发送到当前对话（仅含所选对象，不隐含新消费授权）。`;
            }
            state.liveMessage = state.agentShareFeedback;
            render(`[data-testid="btn-send-agent-share-${CSS.escape(shareRef)}"]`);
          })
          .catch(() => {
            state.agentShareFeedback = `宿主暂不支持直发消息；请复制受限引用 ${shareRef} 手动粘贴给 Agent。`;
            state.liveMessage = state.agentShareFeedback;
            render(`[data-testid="btn-copy-agent-share-${CSS.escape(shareRef)}"]`);
          });
      } else {
        state.agentShareFeedback = `当前宿主不支持直发对话；请复制受限引用 ${shareRef} 粘贴给 Agent。`;
        state.liveMessage = state.agentShareFeedback;
        render(`[data-testid="btn-copy-agent-share-${CSS.escape(shareRef)}"]`);
      }
    }
    return;
  }

  if (action === "open-link") {
    const url = target.dataset.url;
    if (url && state.canOpenLinks) {
      void app.openLink({ url });
    }
  }
});

// M4: Document-level modal Escape & Tab focus trap so focus cannot escape even if activeElement is document.body
document.addEventListener("keydown", (event) => {
  if (isImeComposing || !state.sourcePickerOpen) {
    return;
  }
  if (event.key === "Escape") {
    event.preventDefault();
    closeSourcePickerModal();
    return;
  }
  if (event.key === "Tab") {
    const dialog = rootEl.querySelector<HTMLElement>("#source-picker-dialog");
    if (!dialog) return;
    const focusables = Array.from(
      dialog.querySelectorAll<HTMLElement>(
        'button:not(:disabled), [href], input:not(:disabled):not(.sr-only):not([tabindex="-1"]), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])',
      ),
    );
    if (focusables.length === 0) {
      event.preventDefault();
      return;
    }
    const first = focusables[0]!;
    const last = focusables[focusables.length - 1]!;
    const active = document.activeElement as HTMLElement | null;
    if (event.shiftKey && (active === first || !dialog.contains(active))) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (active === last || !dialog.contains(active))) {
      event.preventDefault();
      first.focus();
    }
  }
});

// Keyboard navigation: arrows/Home/End on 4 main tabs + Escape to return from secondary views
rootEl.addEventListener("keydown", (event) => {
  if (isImeComposing || state.sourcePickerOpen) {
    return;
  }
  const target = event.target as HTMLElement | null;
  if (!target) return;

  if (event.key === "Escape") {
    if (state.earlyStopTargetRuntimeId) {
      event.preventDefault();
      state.earlyStopTargetRuntimeId = null;
      state.earlyStopAckChecked = false;
      render("#btn-tasks-back");
      return;
    }
    if (state.activeTab === "aistudio" && state.selectedAiStudioToolId) {
      event.preventDefault();
      state.selectedAiStudioToolId = null;
      state.aiStudioPreviewMessage = null;
      const restoreScroll = state.aiStudioCatalogScrollTop;
      render("#aistudio-tool-search");
      const viewEl = rootEl.querySelector<HTMLElement>(".view");
      if (viewEl) {
        viewEl.scrollTop = restoreScroll;
      }
      return;
    }
    if (!isMainTab(state.activeTab)) {
      event.preventDefault();
      const prev = state.lastMainTab;
      void selectTab(prev, `#tab-${prev}`);
      return;
    }
  }

  if (target.getAttribute("role") === "tab") {
    const focusedTab = normalizePanelTab(target.dataset.tab ?? state.activeTab);
    const nextTab = getNextTabByKey(focusedTab, event.key);
    if (nextTab) {
      event.preventDefault();
      void selectTab(nextTab, `#tab-${nextTab}`);
    }
  }
});

rootEl.addEventListener("input", (event) => {
  const target = event.target as HTMLInputElement | HTMLTextAreaElement | null;
  if (!target) return;

  if (target.id === "studio-text" || target.dataset.studioOption) {
    const id = state.selectedAiStudioToolId;
    if (!id) return;
    const draft = state.studioDrafts[id] ??= { text: "", options: {} };
    if (target.dataset.studioOption) draft.options[target.dataset.studioOption] = target.value;
    else draft.text = target.value;
    state.studioNotice = "";
    return;
  }
  if (target.id === "aistudio-tool-search") {
    state.aiStudioSearchQuery = target.value;
    if (!isImeComposing) {
      render({ background: false });
    }
    return;
  }
  // V04 (#24) Cross-platform purpose search input on Overview
  if (target.id === "overview-capability-search") {
    state.globalSearchQuery = target.value;
    if (!isImeComposing) {
      render({ background: false });
    }
    return;
  }
  if (target.dataset.flowPrompt === "true") {
    state.flowPromptDraft = target.value;
    // V13 (#33): Invalidate previous estimate when prompt changes
    state.flowImageLastPlan = null;
    state.flowImageEstimateError = null;
    const prevDirty = state.flowVideoMultiDirty;
    const edit = state.flowVideoMultiTracker.markEdited(buildFlowVideoMultiDraftKey(state));
    state.flowVideoMultiDirty = edit.dirty;
    scheduleFlowComposerScopedDraftSave();
    if (state.flowVideoMultiDirty !== prevDirty && !isImeComposing) {
      render({ background: false });
    }
    return;
  }
  // V13 (#33): Flow Image reference paths & per-item quote input
  if (target.dataset.flowRefs === "true") {
    state.flowImageRefsDraft = target.value;
    state.flowImageLastPlan = null;
    state.flowImageEstimateError = null;
    return;
  }
  if (target.dataset.flowCreditsPerItem === "true") {
    state.flowCreditsPerItemDraft = target.value;
    state.flowImageLastPlan = null;
    state.flowImageEstimateError = null;
    return;
  }
  // V14 (#34): Flow Image Edit text inputs
  const editInputKey = target.dataset.flowEditInput;
  if (editInputKey === "instruction") {
    state.flowEditInstruction = target.value;
    return;
  }
  if (editInputKey === "extraRefs") {
    state.flowEditExtraRefsDraft = target.value;
    return;
  }
  if (editInputKey === "handoffRef") {
    state.flowEditHandoffRefDraft = target.value;
    return;
  }
  if (editInputKey === "importPath") {
    state.flowEditImportPathDraft = target.value;
    return;
  }
  // V15 (#35): Flow video file path inputs (clear stale estimate when attachments change)
  const videoInputKey = target.dataset.flowVideoInput;
  if (videoInputKey === "startFramePath") {
    state.flowVideoStartFramePath = target.value;
    state.flowVideoEstimate = null;
    return;
  }
  if (videoInputKey === "endFramePath") {
    state.flowVideoEndFramePath = target.value;
    state.flowVideoEstimate = null;
    return;
  }
  if (videoInputKey === "referenceAssetPaths") {
    state.flowVideoReferencePaths = target.value;
    state.flowVideoEstimate = null;
    return;
  }
  if (videoInputKey === "creditsPerItemUpperBound") {
    state.flowVideoCreditUpperBound = target.value;
    state.flowVideoEstimate = null;
    return;
  }
  // R16 (#64)
  if (target.dataset.flowT2vInput === "maxCredits") {
    state.flowVideoT2vMaxCredits = target.value;
    if (state.flowVideo5DimCheck) {
      state.flowVideo5DimDirty = true;
    }
    const prevDirty = state.flowVideoMultiDirty;
    const edit = state.flowVideoMultiTracker.markEdited(buildFlowVideoMultiDraftKey(state));
    state.flowVideoMultiDirty = edit.dirty;
    if (state.flowVideoMultiDirty !== prevDirty && !isImeComposing) {
      render({ background: false });
    }
    return;
  }
  // R17 (#65)
  const multiInput = target.dataset.flowMultiInput;
  if (multiInput) {
    if (multiInput === "draftId") {
      const projectScope =
        state.loadedProjectId ?? state.snapshot?.activeProject?.projectId ?? "global_toolbox";
      const accountScope = (
        state.loadedAccountAlias ?? state.snapshot?.policy.accountAlias ?? ""
      ).trim();
      const scopeKey = `${projectScope}\0${accountScope}`;
      const outgoingDraftId = state.flowVideoMultiDraftId.trim() || "draft-1";
      const outgoingKey = state.flowVideoMultiActiveDraftKey || `${scopeKey}\0${outgoingDraftId}`;
      state.flowVideoMultiDraftsByScope[outgoingKey] = captureFlowVideoDraftFromState(state);
      state.flowVideoMultiDraftId = target.value;
      const incomingDraftId = target.value.trim() || "draft-1";
      const incomingKey = `${scopeKey}\0${incomingDraftId}`;
      state.flowVideoMultiActiveDraftKey = incomingKey;
      state.flowVideoMultiLastDraftIdByScope[scopeKey] = incomingDraftId;
      const saved = state.flowVideoMultiDraftsByScope[incomingKey];
      if (saved) {
        applyFlowVideoDraftToState(state, saved);
      } else {
        resetFlowVideoDraftFieldsToDefaults(state, { keepDraftId: true });
      }
      const edit = state.flowVideoMultiTracker.markEdited(buildFlowVideoMultiDraftKey(state));
      state.flowVideoMultiDirty = edit.dirty;
      if (!isImeComposing) {
        render("#flow-multi-draft-id");
      }
      return;
    }
    if (multiInput === "authorizedDir") state.flowVideoMultiAuthorizedDir = target.value;
    if (multiInput === "startFramePath") state.flowVideoMultiStartFramePath = target.value;
    if (multiInput === "endFramePath") state.flowVideoMultiEndFramePath = target.value;
    if (multiInput === "refPathsText") state.flowVideoMultiRefPathsText = target.value;
    const prevDirty = state.flowVideoMultiDirty;
    const edit = state.flowVideoMultiTracker.markEdited(buildFlowVideoMultiDraftKey(state));
    state.flowVideoMultiDirty = edit.dirty;
    if (state.flowVideoMultiDirty !== prevDirty && !isImeComposing) {
      render({ background: false });
    }
    return;
  }
  const toolDraftId = target.dataset.aistudioToolDraft;
  if (toolDraftId) {
    state.aiStudioToolDrafts[toolDraftId] = target.value;
    return;
  }
  // V18 (#38): Optional attachment paths input inside purpose tool detail view
  const toolAttachmentsId = target.dataset.aistudioToolAttachments;
  if (toolAttachmentsId) {
    state.aiStudioToolAttachments[toolAttachmentsId] = target.value;
    return;
  }
  if (target.id === "project-alias-input") {
    state.aliasDraft = target.value;
    return;
  }
  // V05 (#25)
  if (target.id === "toolbox-default-dir-input") {
    state.toolboxDefaultDirDraft = target.value;
    return;
  }
  // V10 (#30): Update duration draft & live estimate numbers in-place without losing focus!
  if (target.dataset.field === "colab-verify-duration") {
    state.colabVerifyDurationMinutes = target.value;
    return;
  }
  if (target.dataset.field === "colab-verify-cu-cap") {
    state.colabVerifyCuCap = target.value;
    return;
  }
  // R09 (#57): Daily runtime duration input update without losing focus
  if (target.dataset.field === "colab-daily-duration") {
    state.colabDailyDurationMinutes = target.value;
    return;
  }
  if (target.dataset.field === "colab-launch-duration") {
    state.colabLaunchDurationMinutes = target.value;
    const rateEl = rootEl.querySelector<HTMLElement>('[data-testid="colab-launch-rate"]');
    const estEl = rootEl.querySelector<HTMLElement>('[data-testid="colab-launch-est-cu"]');
    const plat = state.snapshot?.platforms.find((p) => p.id === "colab");
    const opt = plat?.colabHardwareOptions?.find((o) => o.hardware === state.colabLaunchHardware);
    const highMem = Boolean(opt?.highMemSupported && state.colabLaunchHighMem);
    const rate = opt?.cliSupported
      ? highMem
        ? opt.highMemCuRateUpperBound
        : opt.defaultCuRateUpperBound
      : null;
    const dur = Number(target.value.trim());
    if (rateEl) rateEl.textContent = rate !== null ? `${rate.toFixed(2)} CU/h` : "不可用";
    if (estEl) {
      estEl.textContent =
        rate !== null && Number.isFinite(dur) && dur > 2
          ? `${((rate * dur) / 60).toFixed(2)} CU`
          : "—";
    }
    return;
  }
  if (target.dataset.artifactCopyTarget === "true") {
    state.artifactCopyTargetDraft = target.value;
    return;
  }
  // V11 (#31): Runtime file browser text inputs (preserve focus in-place)
  if (target.dataset.field === "colab-files-remote-dir") {
    state.colabFilesRemoteDir = target.value;
    return;
  }
  if (target.dataset.field === "colab-files-upload-local") {
    state.colabFilesUploadLocalPath = target.value;
    return;
  }
  if (target.dataset.field === "colab-files-upload-remote") {
    state.colabFilesUploadRemotePath = target.value;
    return;
  }
  // R10 (#58): Real 0.8.1 file roundtrip text inputs (preserve focus)
  if (target.dataset.field === "colab-r10-remote-dir") {
    state.colabR10RemoteDir = target.value;
    return;
  }
  if (target.dataset.field === "colab-r10-local-file") {
    state.colabR10LocalFile = target.value;
    return;
  }
  if (target.dataset.field === "colab-r10-remote-path") {
    state.colabR10RemotePath = target.value;
    return;
  }
  // R12 (#60): Selective runtime reuse handoff text inputs (preserve focus)
  if (target.dataset.field === "colab-r12-runtime-id") {
    state.colabR12RuntimeId = target.value;
    const btn = document.querySelector<HTMLButtonElement>('[data-testid="btn-colab-r12-handoff"]');
    if (btn) {
      btn.disabled =
        !state.canCallServerTools ||
        state.busy ||
        state.colabR12RuntimeId.trim().length === 0 ||
        state.colabR12SessionName.trim().length === 0;
    }
    return;
  }
  if (target.dataset.field === "colab-r12-session-name") {
    state.colabR12SessionName = target.value;
    const btn = document.querySelector<HTMLButtonElement>('[data-testid="btn-colab-r12-handoff"]');
    if (btn) {
      btn.disabled =
        !state.canCallServerTools ||
        state.busy ||
        state.colabR12RuntimeId.trim().length === 0 ||
        state.colabR12SessionName.trim().length === 0;
    }
    return;
  }
  if (target.dataset.field === "colab-r12-selected-paths") {
    state.colabR12SelectedPaths = target.value;
    return;
  }
  // V08 (#28)
  if (target.dataset.agentSharePurpose !== undefined) {
    state.agentSharePurposeDraft = target.value;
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
  // V22 (#42): Audio transcription text inputs
  if (target.id === "aistudio-audio-path") {
    state.aiStudioAudioPathInput = target.value;
    return;
  }
  if (target.id === "aistudio-audio-auth-dir") {
    state.aiStudioAudioAuthorizedDirInput = target.value;
    return;
  }
  if (target.id === "aistudio-audio-import-transcript") {
    state.aiStudioAudioImportTranscript = target.value;
    return;
  }
  if (target.id === "aistudio-audio-import-summary") {
    state.aiStudioAudioImportSummary = target.value;
    return;
  }
  if (target.id === "aistudio-audio-import-segments") {
    state.aiStudioAudioImportSegmentsJson = target.value;
    return;
  }
  if (target.id === "aistudio-audio-import-receipt") {
    state.aiStudioAudioImportReceipt = target.value;
    return;
  }
  // V21 (#41): Speech synthesis text inputs
  if (target.id === "aistudio-speech-style") {
    state.aiStudioSpeechStyleInput = target.value;
    return;
  }
  if (target.id === "aistudio-speech-script") {
    state.aiStudioSpeechScriptInput = target.value;
    return;
  }
  if (target.id === "aistudio-speech-import-run-id") {
    state.aiStudioSpeechImportRunId = target.value;
    return;
  }
  if (target.id === "aistudio-speech-import-job-id") {
    state.aiStudioSpeechImportJobId = target.value;
    return;
  }
  if (target.id === "aistudio-speech-import-path") {
    state.aiStudioSpeechImportPath = target.value;
    return;
  }
  const speechSpeakerIdxRaw = target.dataset.speechSpeakerIndex;
  if (speechSpeakerIdxRaw !== undefined && target.dataset.speechSpeakerField === "roleName") {
    const idx = Number.parseInt(speechSpeakerIdxRaw, 10);
    if (Number.isFinite(idx) && state.aiStudioSpeechSpeakers[idx]) {
      state.aiStudioSpeechSpeakers = state.aiStudioSpeechSpeakers.map((sp, i) =>
        i === idx ? { ...sp, roleName: target.value } : sp,
      );
      state.aiStudioSpeechPlan = null;
    }
    return;
  }
  if (speechSpeakerIdxRaw !== undefined && target.dataset.speechSpeakerField === "readingStyle") {
    const idx = Number.parseInt(speechSpeakerIdxRaw, 10);
    if (Number.isFinite(idx) && state.aiStudioSpeechSpeakers[idx]) {
      state.aiStudioSpeechSpeakers = state.aiStudioSpeechSpeakers.map((sp, i) =>
        i === idx ? { ...sp, readingStyle: target.value } : sp,
      );
      state.aiStudioSpeechPlan = null;
    }
    return;
  }
  // V23 (#43): Model-based reasoning & developer tools inputs
  if (target.id === "aistudio-reasoning-thinking-budget") {
    state.aiStudioReasoningThinkingBudget = target.value;
    return;
  }
  if (target.id === "aistudio-reasoning-temperature") {
    state.aiStudioReasoningTemperature = target.value;
    return;
  }
  if (target.id === "aistudio-reasoning-conditions") {
    state.aiStudioReasoningConditionsDraft = target.value;
    return;
  }
  if (target.id === "aistudio-reasoning-evidence") {
    state.aiStudioReasoningEvidenceDraft = target.value;
    return;
  }
  if (target.id === "aistudio-reasoning-rubric") {
    state.aiStudioReasoningRubricDraft = target.value;
    return;
  }
  if (target.id === "aistudio-reasoning-missing") {
    state.aiStudioReasoningMissingDraft = target.value;
    return;
  }
  if (target.id === "aistudio-reasoning-schema") {
    state.aiStudioReasoningSchemaDraft = target.value;
    return;
  }
  if (target.id === "aistudio-reasoning-raw-output") {
    state.aiStudioReasoningRawOutputDraft = target.value;
    return;
  }
  if (target.id === "aistudio-reasoning-proposal") {
    state.aiStudioReasoningProposalDraft = target.value;
    return;
  }
  if (target.id === "aistudio-reasoning-options") {
    state.aiStudioReasoningOptionsDraft = target.value;
    return;
  }
  // V19 (#39): Multi-turn Gemini chat text inputs
  if (target.id === "aistudio-chat-system-instruction") {
    state.aiStudioChatSystemInstruction = target.value;
    return;
  }
  if (target.id === "aistudio-chat-attachments") {
    state.aiStudioChatAttachmentsInput = target.value;
    return;
  }
  if (target.id === "aistudio-chat-prompt") {
    state.aiStudioChatPromptInput = target.value;
    return;
  }
  // V20 (#40): AI Studio Nano Banana image text inputs
  if (target.id === "aistudio-image-prompt") {
    state.aiStudioImagePromptInput = target.value;
    return;
  }
  if (target.id === "aistudio-image-refs") {
    state.aiStudioImageRefsInput = target.value;
    return;
  }
  if (target.id === "aistudio-image-import-path") {
    state.aiStudioImageImportPath = target.value;
    return;
  }
  // V24 (#44): Experiment view text inputs
  if (target.id === "aistudio-exp-job-id") {
    state.aiStudioExpJobId = target.value;
    return;
  }
  if (target.id === "aistudio-exp-prompt") {
    state.aiStudioExpPrompt = target.value;
    return;
  }
  if (target.id === "aistudio-exp-import-input") {
    state.aiStudioExpImportInput = target.value;
    return;
  }
  const chatImportTurnId = target.dataset.chatImportTurnId;
  if (chatImportTurnId) {
    state.aiStudioChatImportDrafts[chatImportTurnId] = target.value;
    return;
  }
  const handoffImportRef = target.dataset.handoffImportRef;
  if (handoffImportRef) {
    state.handoffImportDrafts[handoffImportRef] = target.value;
    return;
  }
  const qpField = target.dataset.quickPreview;
  if (qpField === "goal") {
    state.quickPreviewGoal = target.value;
    return;
  }
  if (qpField === "count") {
    state.quickPreviewCount = target.value;
    return;
  }
  if (qpField === "unitUpperBound") {
    state.quickPreviewUnitUpperBound = target.value;
    return;
  }
  if (qpField === "modelId") {
    state.quickPreviewModelId = target.value;
    return;
  }
  const field = target.dataset.policyField as keyof PolicyFormDraft | undefined;
  if (field && target.type !== "checkbox") {
    (state.policyForm[field] as string) = target.value;
  }
});

rootEl.addEventListener("change", (event) => {
  const target = event.target as HTMLInputElement | HTMLSelectElement | null;
  if (!target) return;

  if (
    target instanceof HTMLInputElement &&
    target.id === "source-picker-file-input" &&
    state.sourcePickerTarget
  ) {
    const picked = Array.from(target.files ?? []);
    target.value = "";
    if (picked.length > 0) {
      void stageFilesForSourcePicker(picked, state.sourcePickerTarget, state.sourcePickerMultiple);
    }
    return;
  }

  if (target instanceof HTMLSelectElement) {
    // V07 (#27): Global Task Center multi-axis filter selects
    if (target.dataset.action === "task-set-source-filter") {
      state.taskSourceFilter = (target.value as TaskSourceFilterId) || "all";
      render("#task-filter-source");
      return;
    }
    if (target.dataset.action === "task-set-platform-filter") {
      state.taskPlatformFilter = (target.value as TaskPlatformFilterId) || "all";
      render("#task-filter-platform");
      return;
    }
    if (target.dataset.action === "task-set-scope-filter") {
      state.taskScopeFilter = (target.value as TaskScopeFilterId) || "all";
      render("#task-filter-scope");
      return;
    }

    // V06 (#26): Quick zero-spend preview platform select
    if (target.dataset.quickPreview === "platform") {
      const val = target.value;
      if (val === "flow" || val === "colab" || val === "aistudio") {
        state.quickPreviewPlatform = val;
        if (val === "flow") {
          state.quickPreviewCount = "2";
          state.quickPreviewUnitUpperBound = "2";
        } else if (val === "colab") {
          state.quickPreviewCount = "15";
          state.quickPreviewUnitUpperBound = "2";
        } else {
          state.quickPreviewCount = "1";
        }
        state.quickPreviewError = null;
        render("#quick-preview-platform");
      }
      return;
    }
    const flowParam = target.dataset.flowParam;
    if (flowParam === "imageModel") {
      state.flowImageModel = target.value;
      state.flowImageLastPlan = null;
      state.flowImageEstimateError = null;
      render("#flow-image-model");
    } else if (flowParam === "aspectRatio") {
      state.flowAspectRatio = target.value;
      state.flowImageLastPlan = null;
      state.flowImageEstimateError = null;
    } else if (flowParam === "imageCount") {
      state.flowImageCount = target.value;
      state.flowImageLastPlan = null;
      state.flowImageEstimateError = null;
    } else if (flowParam === "creditPool") {
      // V13 (#33)
      if (target.value === "daily_flow_credits" || target.value === "monthly_flow_credits") {
        state.flowCreditPool = target.value;
      }
      state.flowImageLastPlan = null;
      state.flowImageEstimateError = null;
    }
    // V14 (#34): Flow Image Edit select controls
    const flowEditParam = target.dataset.flowEditParam;
    if (flowEditParam === "sourceArtifactId") {
      state.flowEditSourceArtifactId = target.value;
      state.flowEditParentVersionId = target.value;
      state.flowEditCapability = null;
      state.flowEditFeedback = null;
      render("#flow-edit-source");
      return;
    }
    if (flowEditParam === "operation") {
      state.flowEditOperation = target.value as FlowImageEditOperation;
      state.flowEditCapability = null;
      state.flowEditFeedback = null;
      render("#flow-edit-operation");
      return;
    }
    if (flowParam === "videoMode") {
      state.flowVideoMode = target.value;
      state.flowVideoEstimate = null;
    } else if (flowParam === "videoInputMode") {
      const val = target.value;
      if (
        val === "text_to_video" ||
        val === "image_to_video" ||
        val === "first_last_frame" ||
        val === "reference_assets"
      ) {
        state.flowVideoInputMode = val;
        state.flowVideoMode = val;
        state.flowVideoEstimate = null;
        state.flowVideoSubmitError = null;
        render("#flow-video-input-mode");
      }
    } else if (flowParam === "videoCreditPool") {
      if (target.value === "daily_flow_credits" || target.value === "monthly_flow_credits") {
        state.flowVideoCreditPool = target.value;
        state.flowVideoEstimate = null;
        state.flowVideoSubmitError = null;
        render("#flow-video-pool");
      }
    }

    // R16 (#64): Any 5-dim parameter change invalidates previous limit check & forces re-check
    const t2vParam = target.dataset.flowT2vParam;
    if (t2vParam) {
      if (t2vParam === "model") state.flowVideoT2vModel = target.value;
      if (t2vParam === "durationSeconds") state.flowVideoT2vDuration = target.value.replace(/s$/, "");
      if (t2vParam === "resolution") state.flowVideoT2vResolution = target.value;
      if (t2vParam === "aspect") state.flowVideoT2vAspect = target.value;
      if (t2vParam === "count") state.flowVideoT2vCount = target.value;
      if (t2vParam === "onlyPool") state.flowVideoOnlyPool = target.value;
      state.flowVideoEstimate = null;
      state.flowVideoSubmitError = null;
      state.flowVideo5DimDirty = true;
      const edit = state.flowVideoMultiTracker.markEdited(buildFlowVideoMultiDraftKey(state));
      state.flowVideoMultiDirty = edit.dirty;
      render(`#${target.id || "btn-flow-video-check-5dim"}`);
      return;
    }

    // R17 (#65): Switching multi-asset mode forces 5-dim & manifest re-check
    if (target.dataset.flowMultiParam === "mode") {
      const nextMode = target.value;
      if (nextMode === "i2v" || nextMode === "first_last_frame" || nextMode === "r2v") {
        state.flowVideoMultiMode = nextMode;
        const edit = state.flowVideoMultiTracker.markEdited(buildFlowVideoMultiDraftKey(state));
        state.flowVideoMultiDirty = edit.dirty;
        render("#flow-multi-mode");
        return;
      }
    }

    // V16 (#36): Flow video & scene editor selectors
    const flowSceneSelect = target.dataset.flowSceneSelect;
    if (flowSceneSelect === "version") {
      state.flowSceneSelectedVersionId = target.value || null;
      state.flowSceneFeedback = null;
      render("#flow-scene-version-select");
      return;
    } else if (flowSceneSelect === "scene") {
      state.flowSceneSelectedSceneId = target.value || null;
      state.flowSceneExportPreview = null;
      state.flowSceneFeedback = null;
      render("#flow-scene-select");
      return;
    }

    const aiToolId = target.dataset.aistudioToolId;
    const aiParamKey = target.dataset.aistudioParamKey;
    if (aiToolId && aiParamKey) {
      state.aiStudioToolParams[aiToolId] = {
        ...(state.aiStudioToolParams[aiToolId] ?? {}),
        [aiParamKey]: target.value,
      };
    }
    // V21 (#41): Speech synthesis selectors
    if (target.id === "aistudio-speech-mode") {
      const nextMode: AiStudioSpeechMode =
        target.value === "multi_speaker" ? "multi_speaker" : "single";
      state.aiStudioSpeechMode = nextMode;
      if (nextMode === "single") {
        state.aiStudioSpeechSpeakers = [
          state.aiStudioSpeechSpeakers[0] ?? {
            roleId: "role_narrator",
            roleName: "旁白",
            voiceId: "Kore",
          },
        ];
      } else if (state.aiStudioSpeechSpeakers.length < 2) {
        state.aiStudioSpeechSpeakers = [
          state.aiStudioSpeechSpeakers[0] ?? {
            roleId: "role_narrator",
            roleName: "旁白",
            voiceId: "Kore",
          },
          { roleId: "role_b", roleName: "小李", voiceId: "Puck" },
        ];
      }
      state.aiStudioSpeechPlan = null;
      render("#aistudio-speech-mode");
      return;
    }
    if (target.id === "aistudio-speech-model") {
      state.aiStudioSpeechModelId = target.value;
      state.aiStudioSpeechPlan = null;
      render("#aistudio-speech-model");
      return;
    }
    const speechVoiceIdxRaw = target.dataset.speechSpeakerIndex;
    if (speechVoiceIdxRaw !== undefined && target.dataset.speechSpeakerField === "voiceId") {
      const idx = Number.parseInt(speechVoiceIdxRaw, 10);
      if (Number.isFinite(idx) && state.aiStudioSpeechSpeakers[idx]) {
        state.aiStudioSpeechSpeakers = state.aiStudioSpeechSpeakers.map((sp, i) =>
          i === idx ? { ...sp, voiceId: target.value } : sp,
        );
        state.aiStudioSpeechPlan = null;
        render(`[data-testid="aistudio-speech-voice-${idx}"]`);
      }
      return;
    }
    // V19 (#39): Multi-turn Gemini chat selectors
    if (target.id === "aistudio-chat-session-select") {
      const selectedId = target.value;
      if (!selectedId) {
        state.aiStudioChatSession = null;
        state.aiStudioChatDisclosure = null;
        render("#aistudio-chat-prompt");
      } else {
        void callAiStudioChatTool(
          { action: "chat_get_session", chatSessionId: selectedId },
          { focusAfter: "#aistudio-chat-session-select" },
        );
      }
      return;
    }
    // V23 (#43): Model switch triggers automatic incompatible param/tool stripping!
    if (target.id === "aistudio-reasoning-model-select") {
      const fromModelId = state.aiStudioReasoningModelId;
      const toModelId = target.value;
      const prevConfig = buildReasoningConfigPayload();
      state.aiStudioReasoningModelId = toModelId;
      state.aiStudioReasoningError = null;
      void callAiStudioReasoningTool(
        {
          action: "reasoning_reconcile_config",
          fromModelId,
          targetModel: toModelId,
          reasoningConfig: prevConfig,
        },
        { focusAfter: "#aistudio-reasoning-model-select" },
      );
      return;
    }
    if (target.id === "aistudio-reasoning-matrix-mode") {
      const val = target.value;
      if (val === "weighted" || val === "pairwise" || val === "threshold") {
        state.aiStudioReasoningMatrixMode = val;
      }
      return;
    }
    if (target.dataset.action === "aistudio-reasoning-toggle-tool") {
      const toolId = target.dataset.reasoningToolId as AiStudioReasoningToolId | undefined;
      if (toolId && target instanceof HTMLInputElement) {
        const next = new Set(state.aiStudioReasoningEnabledTools);
        if (target.checked) {
          next.add(toolId);
        } else {
          next.delete(toolId);
        }
        state.aiStudioReasoningEnabledTools = [...next];
      }
      return;
    }
    if (target.id === "aistudio-chat-model") {
      state.aiStudioChatModelId = target.value;
      state.aiStudioChatDisclosure = null;
      render("#aistudio-chat-model");
      return;
    }
    if (target.id === "aistudio-chat-mode") {
      const val = target.value;
      if (val === "local_draft" || val === "web_handoff" || val === "direct_controlled") {
        state.aiStudioChatMode = val as AiStudioChatChannelMode;
        state.aiStudioChatDisclosure = null;
        render("#aistudio-chat-mode");
      }
      return;
    }
    // V24 (#44): Experiment entry & import kind selects
    if (target.id === "aistudio-exp-entry-select") {
      state.aiStudioExpEntryId = target.value;
      render("#aistudio-exp-entry-select");
      return;
    }
    if (target.id === "aistudio-exp-import-kind") {
      state.aiStudioExpImportKind = target.value;
      render("#aistudio-exp-import-kind");
      return;
    }
    // V20 (#40): AI Studio Nano Banana image selectors
    if (target.id === "aistudio-image-model") {
      const val = target.value;
      if (val === "nano-banana" || val === "nano-banana-pro") {
        state.aiStudioImageModelId = val as AiStudioImageModelId;
        state.aiStudioImageInspect = null;
        render("#aistudio-image-model");
      }
      return;
    }
    if (target.id === "aistudio-image-ratio") {
      const val = target.value;
      if (val === "1:1" || val === "16:9" || val === "9:16" || val === "4:3" || val === "3:4") {
        state.aiStudioImageAspectRatio = val as AiStudioImageAspectRatio;
        state.aiStudioImageInspect = null;
        render("#aistudio-image-ratio");
      }
      return;
    }
    if (target.id === "aistudio-image-count") {
      const parsed = Number.parseInt(target.value, 10);
      if (parsed >= 1 && parsed <= 4) {
        state.aiStudioImageCount = parsed;
        state.aiStudioImageInspect = null;
        render("#aistudio-image-count");
      }
      return;
    }
    if (target.id === "aistudio-image-mode") {
      const val = target.value;
      if (val === "controlled" || val === "web_handoff" || val === "local_draft") {
        state.aiStudioImageMode = val as AiStudioImageRunMode;
        render("#aistudio-image-mode");
      }
      return;
    }
    // V10 (#30): Standalone Colab runtime hardware selector
    if (target.dataset.field === "colab-launch-hardware") {
      const val = target.value;
      if (
        val === "cpu" ||
        val === "t4" ||
        val === "l4" ||
        val === "a100" ||
        val === "tpu"
      ) {
        state.colabLaunchHardware = val;
        if (val === "tpu" || val === "l4") {
          state.colabLaunchHighMem = false;
        }
        state.colabLaunchPreviewText = null;
        render("#colab-launch-hardware");
      }
      return;
    }
    // V11 (#31): Runtime files selector
    if (target.dataset.field === "colab-files-runtime") {
      state.colabFilesRuntimeId = target.value;
      state.colabFilesEntries = [];
      state.colabFilesListedDir = null;
      state.colabFilesFeedback = null;
      render("#colab-files-runtime");
      return;
    }
    // R10 (#58): Real 0.8.1 file roundtrip runtime selector
    if (target.dataset.field === "colab-r10-runtime") {
      state.colabR10RuntimeId = target.value;
      state.colabR10Entries = [];
      state.colabR10ListedDir = null;
      state.colabR10Feedback = null;
      render("#colab-r10-runtime");
      return;
    }
    // V12 (#32): Colab runtime reuse selectors
    if (target.dataset.field === "colab-verify-hardware") {
      state.colabVerifyHardware = target.value;
      render("#colab-verify-hardware");
      return;
    }
    // R09 (#57): Daily runtime hardware & memory selectors (auto-coerce L4/TPU to standard)
    if (target.dataset.field === "colab-daily-hardware") {
      if (target.value === "v100" || target.selectedOptions[0]?.disabled) {
        target.value = state.colabDailyHardware;
        return;
      }
      state.colabDailyHardware = target.value;
      if (target.value === "l4" || target.value === "tpu") {
        state.colabDailyMemoryTier = "standard";
      }
      render("#colab-daily-hardware");
      return;
    }
    if (target.dataset.field === "colab-daily-memory") {
      state.colabDailyMemoryTier = target.value === "high_mem" ? "high_mem" : "standard";
      render("#colab-daily-memory");
      return;
    }
    // R11 (#59): Script/Notebook & disposition selectors
    if (target.dataset.field === "colab-r11-script") {
      state.colabR11ScriptId = target.value;
      render("#colab-r11-script");
      return;
    }
    if (target.dataset.field === "colab-r11-disposition") {
      state.colabR11Disposition =
        target.value === "keep_for_user" ? "keep_for_user" : "release_after_run";
      render("#colab-r11-disposition");
      return;
    }
    // R12 (#60): Ownership & release policy selectors
    if (target.dataset.field === "colab-r12-ownership") {
      state.colabR12Ownership =
        target.value === "hub_owned" ? "hub_owned" : "external_user_owned";
      if (
        state.colabR12Ownership === "external_user_owned" &&
        state.colabR12ReleasePolicy === "release_after_run"
      ) {
        state.colabR12ReleasePolicy = "keep_for_user";
      }
      render("#colab-r12-ownership");
      return;
    }
    if (target.dataset.field === "colab-r12-release-policy") {
      const next =
        target.value === "read_only_reuse" || target.value === "release_after_run"
          ? target.value
          : "keep_for_user";
      state.colabR12ReleasePolicy =
        state.colabR12Ownership === "external_user_owned" && next === "release_after_run"
          ? "keep_for_user"
          : next;
      render("#colab-r12-release-policy");
      return;
    }
    if (target.dataset.field === "colab-reuse-runtime") {
      state.colabReuseRuntimeId = target.value;
      state.colabReuseFeedback = null;
      render("#colab-reuse-runtime");
      return;
    }
    if (target.dataset.field === "colab-reuse-script") {
      state.colabReuseScriptId = target.value;
      state.colabReuseFeedback = null;
      render("#colab-reuse-script");
      return;
    }
    if (target.dataset.field === "colab-reuse-policy") {
      if (target.value === "keep_for_user" || target.value === "release_after_run") {
        state.colabReusePostRunPolicy = target.value;
        state.colabReuseFeedback = null;
      }
      return;
    }
    return;
  }

  if (target.type !== "checkbox") return;
  // V08 (#28): Selective artifact checkbox toggle for Agent share
  if (target.dataset.action === "toggle-share-artifact") {
    const jobId = target.dataset.jobId;
    const artifactId = target.dataset.artifactId;
    if (jobId && artifactId) {
      const current = new Set(state.agentShareSelectedByJob[jobId] ?? []);
      if (target.checked) {
        current.add(artifactId);
      } else {
        current.delete(artifactId);
      }
      state.agentShareSelectedByJob[jobId] = Array.from(current);
      state.agentShareError = null;
      render(`[data-testid="chk-share-artifact-${CSS.escape(artifactId)}"]`);
    }
    return;
  }
  // V10 (#30): High-memory toggle & early-stop risk confirmation checkbox
  if (target.dataset.field === "colab-launch-highmem") {
    state.colabLaunchHighMem = target.checked;
    state.colabLaunchPreviewText = null;
    render("#colab-launch-highmem");
    return;
  }
  if (target.dataset.field === "colab-early-stop-ack") {
    state.colabEarlyStopAckChecked = target.checked;
    const rtId = state.colabEarlyStopRuntimeId;
    render(rtId ? `#ack-colab-early-stop-${CSS.escape(rtId)}` : null);
    return;
  }
  // R07 (#55): Managed Colab CLI disclosure confirmation checkbox
  if (target.dataset.field === "colab-setup-confirm-ack") {
    state.colabSetupConfirmChecked = target.checked;
    render("#ack-colab-setup-install");
    return;
  }
  // R08 (#56): One-time supervised verification confirmation checkbox
  if (target.dataset.field === "colab-verify-ack") {
    state.colabVerifyAckChecked = target.checked;
    render("#ack-colab-verify-once");
    return;
  }
  // R09 (#57): Unsaved-files acknowledgment checkbox before early stop
  if (target.dataset.field === "colab-daily-unsaved-ack") {
    state.colabDailyUnsavedAckChecked = target.checked;
    render(
      state.colabDailyEarlyReleaseId
        ? `#ack-colab-daily-unsaved-${state.colabDailyEarlyReleaseId}`
        : null,
    );
    return;
  }
  // R10 (#58): Independent Google Drive archive authorization toggle
  if (target.dataset.field === "colab-r10-drive-auth") {
    if (state.busy || !state.canCallServerTools) return;
    state.busy = true;
    state.colabR10Feedback = null;
    const authorized = target.checked;
    render("#colab-r10-drive-auth-toggle");
    void app
      .callServerTool({
        name: "hub_app_colab_files_r10",
        arguments: { action: "set_drive_auth", driveArchiveAuthorized: authorized },
      })
      .then((res) => {
        const structured = res.structuredContent as
          | { result?: { ok?: boolean; message?: string }; snapshot?: unknown }
          | undefined;
        if (structured?.snapshot) {
          ingestSnapshotFromStructuredContent(structured.snapshot);
        }
        const ok = Boolean(structured?.result?.ok && !res.isError);
        state.colabR10Feedback = {
          ok,
          text: structured?.result?.message ?? (ok ? "已更新云盘独立授权。" : "更新云盘授权失败。"),
        };
      })
      .catch((err) => {
        if (isStaleScopeDiscardedError(err)) return;
        state.colabR10Feedback = {
          ok: false,
          text: err instanceof Error ? err.message : "更新云盘独立授权失败。",
        };
      })
      .finally(() => {
        state.busy = false;
        render("#colab-r10-drive-auth-toggle");
      });
    return;
  }
  // R25 (#73): Audio single-file upload consent toggle
  if (target.dataset.action === "aistudio-audio-consent-toggle") {
    state.aiStudioAudioUserConsent = target.checked;
    render("#aistudio-audio-consent-checkbox");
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
  if (!form) return;

  if (form.id === "global-draft-form") {
    event.preventDefault();
    submitGlobalDraftForm();
    return;
  }

  // V05 (#25): Save global toolbox default save directory
  if (form.id === "toolbox-default-dir-form") {
    event.preventDefault();
    submitToolboxDefaultDirForm();
    return;
  }

  if (form.id === "register-project-form") {
    event.preventDefault();
    const alias = state.aliasDraft.trim();
    if (!alias) {
      state.liveMessage = "请输入 1 至 64 个字符的别名。";
      render("#project-alias-input");
      return;
    }
    state.aliasDraft = "";
    void callServerToolSafe(
      "hub_app_select_project",
      { projectAlias: alias },
      { liveMessage: `已关联「${alias}」。`, focusAfter: "#btn-settings-back" },
    );
    return;
  }

  if (form.id === "policy-proposal-form") {
    event.preventDefault();
    void submitPolicyAction("propose");
    return;
  }

  if (form.id === "grant-proposal-form") {
    event.preventDefault();
    const fd = new FormData(form);
    const grantMode = String(fd.get("grantMode") || "once") === "standing" ? "standing" : "once";
    const actionVal = String(fd.get("action") || "flow:generate_image") as
      | "flow:generate_image"
      | "flow:generate_video"
      | "colab:run_script"
      | "colab:provision_runtime"
      | "aistudio:analyze";
    const platform = actionVal.startsWith("colab:")
      ? "colab"
      : actionVal.startsWith("aistudio:")
        ? "aistudio"
        : "flow";
    const accountAlias = String(fd.get("accountAlias") || "").trim();
    const channel = String(fd.get("channel") || "simulated").trim();
    const maxUsesRaw = Number.parseInt(String(fd.get("maxUses") || "1"), 10);
    const maxUses = grantMode === "once" ? 1 : Math.max(1, Number.isFinite(maxUsesRaw) ? maxUsesRaw : 1);
    const maxSingle = Math.max(0, Number.parseInt(String(fd.get("maxSingleCostMinor") || "0"), 10) || 0);
    const maxCum = Math.max(maxSingle, Number.parseInt(String(fd.get("maxCumulativeCostMinor") || "0"), 10) || 0);
    const hours = Math.max(1, Number.parseInt(String(fd.get("expiryHours") || "24"), 10) || 24);
    const expiresAt = new Date(Date.now() + hours * 3600 * 1000).toISOString();
    const costUnitKey =
      platform === "colab" ? "cu" : platform === "aistudio" ? "model:default" : "flow_credits";
    const costUnitLabel =
      platform === "colab" ? "CU" : platform === "aistudio" ? "次" : "积分";
    void callServerToolSafe(
      "hub_policy",
      {
        action: "propose_grant",
        grantSpec: {
          grantMode,
          accountAlias,
          platform,
          allowedActions: [actionVal],
          allowedChannels: [channel],
          maxUses,
          maxSingleCostMinor: maxSingle,
          maxCumulativeCostMinor: maxCum,
          costUnitKey,
          costScale: platform === "colab" ? 100 : 1,
          costUnitLabel,
          expiresAt,
          reason: `用户在右侧栏发起 ${grantMode === "once" ? "一次性" : "持续"}授权提案`,
        },
      },
      { liveMessage: "已生成待确认授权提案，请在列表中本人确认生效。" },
    ).then(() => {
      if (!state.snapshot?.error) {
        state.showGrantForm = false;
        render("#btn-toggle-grant-form");
      }
    });
    return;
  }

  // V06 (#26): Sidebar zero-spend preview form calling hub_plan directly
  if (form.id === "budget-quick-preview-form") {
    event.preventDefault();
    state.quickPreviewError = null;
    const plat = state.quickPreviewPlatform;
    const goal = state.quickPreviewGoal.trim() || "快速零消费预检";
    const countNum = Number(state.quickPreviewCount.trim());
    if (!Number.isFinite(countNum) || countNum <= 0) {
      state.quickPreviewError = "数量/时长必须为正数。";
      render("#quick-preview-count");
      return;
    }
    let step: Record<string, unknown>;
    if (plat === "flow") {
      const perItem = Number(state.quickPreviewUnitUpperBound.trim());
      if (!Number.isFinite(perItem) || perItem < 0) {
        state.quickPreviewError = "单张积分上界必须为非负数。";
        render("#quick-preview-upper");
        return;
      }
      step = {
        stepId: "s_preview_flow",
        title: `Flow 生成 ${Math.floor(countNum)} 张图片`,
        platform: "flow",
        action: "flow:generate_image",
        count: Math.max(1, Math.floor(countNum)),
        creditPool: "daily_flow_credits",
        creditsPerItemUpperBound: perItem,
      };
    } else if (plat === "colab") {
      const rate = Number(state.quickPreviewUnitUpperBound.trim());
      if (!Number.isFinite(rate) || rate <= 0) {
        state.quickPreviewError = "CU 费率上界必须为正数。";
        render("#quick-preview-upper");
        return;
      }
      step = {
        stepId: "s_preview_colab",
        title: `Colab 试跑 ${Math.floor(countNum)} 分钟`,
        platform: "colab",
        action: "colab:run_script",
        maxDurationMinutes: countNum,
        cuRateUpperBound: rate,
      };
    } else {
      const modelId = state.quickPreviewModelId.trim() || "gemini-2.5-pro";
      step = {
        stepId: "s_preview_ai",
        title: `AI Studio 分析（${modelId}）`,
        platform: "aistudio",
        action: "aistudio:analyze",
        modelId,
        submissionCount: Math.max(1, Math.floor(countNum)),
        billingStatus: "free_playground_verified",
      };
    }
    void callServerToolSafe(
      "hub_plan",
      {
        goal,
        steps: [step],
      },
      {
        liveMessage: "已完成零消费预检（上传 0、预留 0、真实提交 0）。",
        focusAfter: "#btn-budget-quick-preview",
      },
    );
    return;
  }

  if (form.id === "aistudio-draft-form") {
    event.preventDefault();
    submitAiStudioDraftForm();
  }
});

// 0.4 Stage 02: Drag & Drop + Clipboard Paste staging on Source Picker drop targets
rootEl.addEventListener("dragover", (event) => {
  const dropZone = (event.target as HTMLElement | null)?.closest<HTMLElement>(
    "[data-source-drop-target]",
  );
  if (!dropZone) return;
  event.preventDefault();
  dropZone.classList.add("is-dragover");
});

rootEl.addEventListener("dragleave", (event) => {
  const dropZone = (event.target as HTMLElement | null)?.closest<HTMLElement>(
    "[data-source-drop-target]",
  );
  if (!dropZone) return;
  const related = event.relatedTarget as Node | null;
  if (!related || !dropZone.contains(related)) {
    dropZone.classList.remove("is-dragover");
  }
});

rootEl.addEventListener("drop", (event) => {
  const dropZone = (event.target as HTMLElement | null)?.closest<HTMLElement>(
    "[data-source-drop-target]",
  );
  if (!dropZone) return;
  event.preventDefault();
  dropZone.classList.remove("is-dragover");
  const rawTarget = dropZone.dataset.sourceTarget ?? dropZone.dataset.sourceDropTarget;
  if (!isValidSourcePickerTarget(rawTarget)) return;
  const multiple = dropZone.dataset.sourceMultiple !== "false";
  const files = Array.from(event.dataTransfer?.files ?? []);
  if (files.length > 0) {
    void stageFilesForSourcePicker(files, rawTarget, multiple);
  }
});

rootEl.addEventListener("paste", (event) => {
  const dropZone =
    (event.target as HTMLElement | null)?.closest<HTMLElement>("[data-source-drop-target]") ??
    (state.sourcePickerOpen
      ? rootEl.querySelector<HTMLElement>("[data-testid='source-picker-dropzone']")
      : null);
  if (!dropZone) return;
  const files = Array.from(event.clipboardData?.files ?? []);
  if (files.length === 0) return;
  const rawTarget = dropZone.dataset.sourceDropTarget;
  if (!isValidSourcePickerTarget(rawTarget)) return;
  event.preventDefault();
  const multiple = dropZone.dataset.sourceMultiple !== "false";
  void stageFilesForSourcePicker(files, rawTarget, multiple);
});

document.addEventListener("visibilitychange", () => {
  if (!document.hidden && state.canCallServerTools && !state.busy && !pollInFlight) {
    const sinceVersion = state.snapshot?.stateVersion;
    void callServerToolSafe(
      "hub_app_poll",
      sinceVersion !== undefined ? { sinceVersion } : { refresh: true },
      { silent: true, isPoll: true },
    );
  }
});

async function bootstrap(): Promise<void> {
  try {
    await app.connect();
    state.panelConnected = true;
    applyHostContext(app.getHostContext());
    const hostCaps = app.getHostCapabilities();
    state.canCallServerTools = Boolean(hostCaps?.serverTools ?? true);
    state.canOpenLinks = Boolean(hostCaps?.openLinks);
    // V08 (#28): Detect SEP-1865 host message dispatch capability
    state.canSendMessages = Boolean(hostCaps?.message);

    // Notify server immediately so panelBridge.liveConnected becomes true and panel-only state
    // (such as private session drafts redacted from hub_open's model result) hydrates on every reopen.
    window.setTimeout(() => {
      if (state.canCallServerTools && !pollInFlight) {
        if (!hasReceivedInitialSnapshot) {
          void callServerToolSafe(
            "hub_app_poll",
            { refresh: true },
            { syncTab: true, focusAfter: null, isPoll: true },
          );
        } else {
          void callServerToolSafe(
            "hub_app_poll",
            { refresh: true },
            { silent: true, isPoll: true },
          );
        }
      }
    }, 80);

    scheduleNextPoll();
    // V10 (#30): In-place 1s countdown updater (zero full re-renders, zero focus loss!)
    window.setInterval(() => {
      const nodes = rootEl.querySelectorAll<HTMLElement>("[data-countdown-deadline]");
      const nowMs = Date.now();
      for (const node of nodes) {
        const deadlineStr = node.dataset.countdownDeadline;
        if (!deadlineStr) continue;
        const deadlineMs = Date.parse(deadlineStr);
        if (!Number.isFinite(deadlineMs)) continue;
        const remSec = Math.max(0, Math.floor((deadlineMs - nowMs) / 1000));
        if (remSec === 0) {
          node.textContent = "自动释放倒计时 已到期，待核实释放";
        } else {
          const m = Math.floor(remSec / 60);
          const s = remSec % 60;
          node.textContent = `自动释放倒计时 ${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
        }
      }
    }, 1000);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    state.connectionError = `宿主连接失败：${msg}`;
    render(null);
  }
}

void bootstrap();
