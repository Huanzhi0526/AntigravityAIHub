import { renderIcon } from "./icons.js";
import type { PanelViewState, PolicyFormDraft } from "./types.js";
import { FlowVideoDraftClientTracker } from "../shared/flow-video-draft.js";
import { escapeHtml, formatShortTime, isMainTab } from "./utils.js";
import { renderAiStudioView } from "./views/aistudio.js";
import { renderColabView } from "./views/colab.js";
import { renderFlowView } from "./views/flow.js";
import { renderOverviewView } from "./views/overview.js";
import { renderSettingsView } from "./views/settings.js";
import { renderSourcePickerModal } from "./views/source-picker.js";
import { renderTasksView } from "./views/tasks.js";
import type { GlobalDraftDetail, HubMainTabId, HubTabId } from "../shared/types.js";

export type {
  AiStudioToolDef,
  FlowModeId,
  PanelViewState,
  PolicyFormDraft,
  SettingsSectionId,
  SourcePickerEntryView,
  SourcePickerMediaFilterId,
  SourcePickerTargetId,
  TaskFilterId,
  TaskPlatformFilterId,
  TaskScopeFilterId,
  TaskSourceFilterId,
} from "./types.js";
export { AISTUDIO_TOOLS } from "./types.js";
export {
  escapeHtml,
  formatBytes,
  formatShortTime,
  formatShortTimeWithSeconds,
  isHubSnapshot,
  isMainTab,
  normalizePanelTab,
  safeRenderPlatformSection,
  selectTopPriorityItem,
} from "./utils.js";

export const TAB_ORDER: readonly HubMainTabId[] = [
  "overview",
  "colab",
  "flow",
  "aistudio",
];

export const ALL_TAB_ORDER: readonly HubTabId[] = [
  "overview",
  "colab",
  "flow",
  "aistudio",
  "tasks",
  "settings",
];

export const TAB_LABELS: Record<HubTabId, string> = {
  overview: "总览",
  colab: "Colab",
  flow: "Flow",
  aistudio: "AI Studio",
  tasks: "任务中心",
  settings: "设置",
};

export const DEFAULT_FLOW_VIDEO_MODEL = "omni-1.2-flash";
export const DEFAULT_FLOW_VIDEO_DURATION = "5";
export const DEFAULT_FLOW_VIDEO_RESOLUTION = "720p";
export const DEFAULT_FLOW_VIDEO_ASPECT = "16:9";
export const DEFAULT_FLOW_VIDEO_COUNT = "1";
export const DEFAULT_FLOW_VIDEO_MAX_CREDITS = "30";
export const DEFAULT_FLOW_VIDEO_MULTI_MODE = "i2v" as const;
export const DEFAULT_FLOW_VIDEO_DRAFT_ID = "draft-1";

export function captureFlowVideoDraftFromState(
  state: PanelViewState,
): import("./types.js").FlowVideoMultiFormDraft {
  return {
    mode: state.flowVideoMultiMode,
    prompt: state.flowPromptDraft,
    maxCredits: state.flowVideoT2vMaxCredits,
    model: state.flowVideoT2vModel,
    duration: state.flowVideoT2vDuration,
    resolution: state.flowVideoT2vResolution,
    aspect: state.flowVideoT2vAspect,
    count: state.flowVideoT2vCount,
    onlyPool: state.flowVideoOnlyPool,
    authorizedDir: state.flowVideoMultiAuthorizedDir,
    startFramePath: state.flowVideoMultiStartFramePath,
    endFramePath: state.flowVideoMultiEndFramePath,
    refPathsText: state.flowVideoMultiRefPathsText,
  };
}

export function resetFlowVideoDraftFieldsToDefaults(
  state: PanelViewState,
  options?: { keepDraftId?: boolean },
): void {
  state.flowPromptDraft = "";
  state.flowVideoEstimate = null;
  state.flowVideoT2vModel = DEFAULT_FLOW_VIDEO_MODEL;
  state.flowVideoT2vDuration = DEFAULT_FLOW_VIDEO_DURATION;
  state.flowVideoT2vResolution = DEFAULT_FLOW_VIDEO_RESOLUTION;
  state.flowVideoT2vAspect = DEFAULT_FLOW_VIDEO_ASPECT;
  state.flowVideoT2vCount = DEFAULT_FLOW_VIDEO_COUNT;
  state.flowVideoT2vMaxCredits = DEFAULT_FLOW_VIDEO_MAX_CREDITS;
  state.flowVideoOnlyPool = "";
  state.flowVideo5DimCheck = null;
  state.flowVideo5DimDirty = false;
  state.flowVideoMultiMode = DEFAULT_FLOW_VIDEO_MULTI_MODE;
  if (!options?.keepDraftId) {
    state.flowVideoMultiDraftId = DEFAULT_FLOW_VIDEO_DRAFT_ID;
  }
  state.flowVideoMultiAuthorizedDir = "";
  state.flowVideoMultiStartFramePath = "";
  state.flowVideoMultiEndFramePath = "";
  state.flowVideoMultiRefPathsText = "";
  state.flowVideoMultiPreview = null;
}

export function applyFlowVideoDraftToState(
  state: PanelViewState,
  draft: import("./types.js").FlowVideoMultiFormDraft,
): void {
  state.flowVideoMultiMode = draft.mode;
  state.flowPromptDraft = draft.prompt;
  state.flowVideoT2vMaxCredits = draft.maxCredits;
  state.flowVideoEstimate = null;
  state.flowVideoT2vModel = draft.model;
  state.flowVideoT2vDuration = draft.duration;
  state.flowVideoT2vResolution = draft.resolution;
  state.flowVideoT2vAspect = draft.aspect;
  state.flowVideoT2vCount = draft.count;
  state.flowVideoOnlyPool = draft.onlyPool;
  state.flowVideoMultiAuthorizedDir = draft.authorizedDir;
  state.flowVideoMultiStartFramePath = draft.startFramePath;
  state.flowVideoMultiEndFramePath = draft.endFramePath;
  state.flowVideoMultiRefPathsText = draft.refPathsText;
  // Never carry over old preview confirmations or passed manifests across scope/draft switches.
  state.flowVideoMultiPreview = null;
  state.flowVideo5DimCheck = null;
  state.flowVideo5DimDirty = false;
}

export function createInitialPolicyFormDraft(): PolicyFormDraft {
  return {
    accountAlias: "",
    outputDirScope: "AIHub/outputs",
    allowColab: false,
    allowFlow: false,
    allowAiStudio: false,
    colabCuAccount: "",
    colabCuProject: "",
    colabCuTask: "",
    colabCuMargin: "",
    colabDurationTask: "",
    colabConcurrency: "",
    colabHwCpu: false,
    colabHwT4: false,
    colabHwL4: false,
    colabWindowsVerified: false,
    flowCreditsAccount: "",
    flowCreditsProject: "",
    flowCreditsTask: "",
    flowCreditsMargin: "",
    flowImagesTask: "",
    flowVideosTask: "",
    flowPoolDaily: true,
    flowPoolMonthly: false,
    aistudioModelId: "gemini-2.5-pro",
    aistudioAccountLimit: "",
    aistudioTaskLimit: "",
    reason: "",
  };
}

export function createInitialViewState(): PanelViewState {
  return {
    snapshot: null,
    activeTab: "overview",
    lastMainTab: "overview",
    settingsSection: "budget",
    taskFilter: "all",
    flowMode: "image",
    flowPromptDraft: "",
    flowImageModel: "Nano Banana",
    flowAspectRatio: "16:9",
    flowImageCount: "1 张",
    flowVideoMode: "text_to_video",
    // V15 (#35)
    flowVideoInputMode: "text_to_video",
    flowVideoCreditPool: "daily_flow_credits",
    flowVideoStartFramePath: "",
    flowVideoEndFramePath: "",
    flowVideoReferencePaths: "",
    flowVideoCreditUpperBound: "",
    flowVideoEstimate: null,
    flowVideoSubmitError: null,
    flowVideoSubmitStatus: null,
    flowPreviewMessage: null,
    // V13 (#33)
    flowImageRefsDraft: "",
    flowCreditPool: "daily_flow_credits",
    flowCreditsPerItemDraft: "",
    flowImageLastPlan: null,
    flowImageEstimateError: null,
    studioDrafts: {},
    studioNotice: "",
    studioExpanded: {},
    aiStudioSearchQuery: "",
    selectedAiStudioToolId: null,
    aiStudioToolDrafts: {},
    aiStudioToolParams: {},
    aiStudioPreviewMessage: null,
    // V18 (#38)
    aiStudioToolAttachments: {},
    aiStudioToolCopiedId: null,
    aiStudioToolError: null,
    // V19 (#39)
    aiStudioChatSession: null,
    aiStudioChatModelId: "gemini-2.5-pro",
    aiStudioChatMode: "local_draft",
    aiStudioChatSystemInstruction: "",
    aiStudioChatPromptInput: "",
    aiStudioChatAttachmentsInput: "",
    aiStudioChatDisclosure: null,
    aiStudioChatImportDrafts: {},
    aiStudioChatCopiedTurnId: null,
    aiStudioChatFeedback: null,
    aiStudioChatError: null,
    // V22 (#42)
    aiStudioAudioPathInput: "",
    aiStudioAudioAuthorizedDirInput: "",
    aiStudioAudioInspection: null,
    aiStudioAudioUploadDisclosure: null,
    aiStudioAudioMemberRun: null,
    aiStudioAudioLastSaveResult: null,
    aiStudioAudioUserConsent: false,
    aiStudioAudioSeekMs: null,
    aiStudioAudioActiveTranscript: null,
    aiStudioAudioSelectedSegmentIndex: null,
    aiStudioAudioImportTranscript: "",
    aiStudioAudioImportSummary: "",
    aiStudioAudioImportSegmentsJson: "",
    aiStudioAudioImportReceipt: "",
    aiStudioAudioFeedback: null,
    aiStudioAudioError: null,
    // V24 (#44)
    aiStudioExpEntryId: "lyria_music",
    aiStudioExpJobId: "",
    aiStudioExpPrompt: "",
    aiStudioExpImportKind: "audio_wav",
    aiStudioExpImportInput: "",
    aiStudioExpFeedback: null,
    aiStudioExpError: null,
    // V21 (#41)
    aiStudioSpeechMode: "single",
    aiStudioSpeechModelId: "gemini-2.5-flash-preview-tts",
    aiStudioSpeechStyleInput: "",
    aiStudioSpeechScriptInput: "",
    aiStudioSpeechSpeakers: [
      { roleId: "role_narrator", roleName: "旁白", voiceId: "Kore" },
    ],
    aiStudioSpeechPlan: null,
    aiStudioSpeechImportRunId: "",
    aiStudioSpeechImportJobId: "",
    aiStudioSpeechImportPath: "",
    aiStudioSpeechFeedback: null,
    aiStudioSpeechError: null,
    // V20 (#40)
    aiStudioImageModelId: "nano-banana",
    aiStudioImageAspectRatio: "1:1",
    aiStudioImageCount: 1,
    aiStudioImageMode: "local_draft",
    aiStudioImagePromptInput: "",
    aiStudioImageRefsInput: "",
    aiStudioImageImportPath: "",
    aiStudioImageInspect: null,
    aiStudioImageVersions: [],
    aiStudioImageSelectedVersionId: null,
    aiStudioImagePreview: null,
    aiStudioImageFeedback: null,
    aiStudioImageError: null,
    // V23 (#43)
    aiStudioReasoningModelId: "gemini-2.5-pro",
    aiStudioReasoningThinkingBudget: "2048",
    aiStudioReasoningTemperature: "0.2",
    aiStudioReasoningMatrixMode: "weighted",
    aiStudioReasoningEnabledTools: ["structured_output", "google_search", "function_calling", "code_execution"],
    aiStudioReasoningConditionsDraft: "预算可控\n交付可追溯",
    aiStudioReasoningEvidenceDraft: "对比报告含来源引用与校验结论",
    aiStudioReasoningRubricDraft: "budget:预算符合度:40\nquality:质量与可维护性:60",
    aiStudioReasoningMissingDraft: "",
    aiStudioReasoningSchemaDraft: JSON.stringify(
      {
        type: "object",
        required: ["modelId", "summary"],
        properties: {
          modelId: { type: "string" },
          summary: { type: "string" },
        },
      },
      null,
      2,
    ),
    aiStudioReasoningRawOutputDraft: "",
    aiStudioReasoningProposalDraft: "",
    aiStudioReasoningModels: [],
    aiStudioReasoningReconciled: null,
    aiStudioReasoningActiveRun: null,
    aiStudioReasoningFeedback: null,
    aiStudioReasoningError: null,
    // R23 (#71): Default multi-option candidates & dedicated decision state
    aiStudioReasoningOptionsDraft: "plan_a:方案 A（稳健架构）:优先复用已有模块与低风险改造\nplan_b:方案 B（全新重写）:架构最简但迁移成本与验证周期较长",
    aiStudioReasoningEligibility: null,
    aiStudioReasoningMemberActiveRun: null,
    aiStudioReasoningMemberHandoff: null,
    // R28 (#76): 4-tool verification matrix & active run state
    aiStudioToolsR28Matrix: null,
    aiStudioToolsR28ActiveRun: null,
    aiStudioToolsR28Feedback: null,
    aiStudioToolsR28Error: null,
    // R31 (#79): Cross-platform video assembly status message
    crossPlatformNotice: null,
    crossPlatformManifest: null,
    panelConnected: false,
    showProjectSwitcher: false,
    showPolicyForm: false,
    expandedJobId: null,
    expandedLogsJobId: null,
    earlyStopTargetRuntimeId: null,
    earlyStopAckChecked: false,
    busy: false,
    liveMessage: "",
    connectionError: null,
    canCallServerTools: true,
    canOpenLinks: false,
    aliasDraft: "",
    policyForm: createInitialPolicyFormDraft(),
    loadedProjectId: null,
    loadedAccountAlias: null,
    aiStudioWorkbenchOpen: false,
    aiStudioEditorOpen: false,
    editingDraftId: null,
    activeDraftDetail: null,
    draftTitleInput: "",
    draftModelInput: "gemini-2.5-pro",
    draftPromptInput: "",
    draftAttachmentsInput: "",
    aiStudioError: null,
    handoffImportDrafts: {},
    handoffImportErrors: {},
    copiedHandoffRef: null,
    diagnosticsExport: null,
    cleanupPreview: null,
    lastCleanupResult: null,
    lifecyclePreflight: null,
    diagnosticsError: null,
    componentInventory: null,
    componentMaintenanceResult: null,
    componentMaintenanceError: null,
    componentConfirmRemovePlatform: null,
    globalDraftFormOpen: false,
    globalDraftId: null,
    globalDraftTitle: "",
    globalDraftPrompt: "",
    globalDraftPlatform: "general",
    globalDraftShared: false,
    globalDraftError: null,
    // V04 (#24)
    globalSearchQuery: "",
    aiStudioCatalogScrollTop: 0,
    // R01 (#49)
    inPlaceNextStepNotice: null,
    // R13 (#61)
    flowSetupPanelOpen: false,
    flowSetupFeedback: null,
    // R16 (#64)
    flowVideoT2vModel: "omni-1.2-flash",
    flowVideoT2vDuration: "5",
    flowVideoT2vResolution: "720p",
    flowVideoT2vAspect: "16:9",
    flowVideoT2vCount: "1",
    flowVideoT2vMaxCredits: "30",
    flowVideoOnlyPool: "",
    flowVideo5DimCheck: null,
    flowVideo5DimDirty: false,
    // R18 (#66)
    flowVideoEditR18Disclosures: [],
    // R17 (#65)
    flowVideoMultiMode: "i2v",
    flowVideoMultiDraftId: "draft-1",
    flowVideoMultiAuthorizedDir: "",
    flowVideoMultiStartFramePath: "",
    flowVideoMultiEndFramePath: "",
    flowVideoMultiRefPathsText: "",
    flowVideoMultiPreview: null,
    flowVideoMultiDirty: false,
    flowVideoMultiDraftsByScope: {},
    flowVideoMultiLastDraftIdByScope: {},
    flowVideoMultiActiveDraftKey: "",
    flowVideoMultiTracker: new FlowVideoDraftClientTracker(),
    // V07 (#27)
    taskSourceFilter: "all",
    taskPlatformFilter: "all",
    taskScopeFilter: "all",
    taskListError: null,
    // V06 (#26)
    showQuickPreviewForm: false,
    // R05 (#53)
    showGrantForm: false,
    quickPreviewPlatform: "flow",
    quickPreviewGoal: "快速零消费预检",
    quickPreviewCount: "2",
    quickPreviewUnitUpperBound: "2",
    quickPreviewModelId: "gemini-2.5-pro",
    quickPreviewError: null,
    // V05 (#25)
    toolboxDefaultDirDraft: "",
    toolboxStorageMessage: null,
    toolboxStorageError: null,
    artifactCopyTargetDraft: "",
    artifactCopyFeedback: {},
    // V08 (#28)
    canSendMessages: false,
    agentShareSelectedByJob: {},
    agentShareOpenJobId: null,
    agentSharePurposeDraft: "",
    agentShareError: null,
    agentShareFeedback: null,
    copiedShareRef: null,
    // V10 (#30)
    colabLaunchHardware: "t4",
    colabLaunchHighMem: false,
    colabLaunchDurationMinutes: "15",
    colabLaunchPreviewText: null,
    colabLaunchFeedback: null,
    colabEarlyStopRuntimeId: null,
    colabEarlyStopAckChecked: false,
    // R07 (#55)
    colabSetupPanelOpen: false,
    colabSetupConfirmChecked: false,
    colabSetupRemoveConfirmOpen: false,
    colabSetupFeedback: null,
    // R08 (#56)
    colabVerifyPanelOpen: false,
    colabVerifyHardware: "t4",
    colabVerifyHighMem: false,
    colabVerifyDurationMinutes: "10",
    colabVerifyCuCap: "0.5",
    colabVerifyAckChecked: false,
    colabVerifyFeedback: null,
    // R09 (#57)
    colabDailyHardware: "t4",
    colabDailyMemoryTier: "standard",
    colabDailyDurationMinutes: "30",
    colabDailyEarlyReleaseId: null,
    colabDailyUnsavedAckChecked: false,
    colabDailyFeedback: null,
    // R11 (#59)
    colabR11ScriptId: "",
    colabR11Disposition: "release_after_run",
    colabR11Feedback: null,
    // R12 (#60)
    colabR12RuntimeId: "",
    colabR12SessionName: "",
    colabR12Ownership: "external_user_owned",
    colabR12ReleasePolicy: "keep_for_user",
    colabR12SelectedPaths: "",
    colabR12JobName: "",
    colabR12Feedback: null,
    // V11 (#31)
    colabFilesRuntimeId: "",
    colabFilesRemoteDir: "/content",
    colabFilesEntries: [],
    colabFilesListedDir: null,
    colabFilesUploadLocalPath: "",
    colabFilesUploadRemotePath: "/content/",
    colabFilesFeedback: null,
    // R10 (#58)
    colabR10RuntimeId: "",
    colabR10RemoteDir: "/content",
    colabR10Entries: [],
    colabR10ListedDir: null,
    colabR10LocalFile: "",
    colabR10RemotePath: "/content/",
    colabR10Feedback: null,
    // V14 (#34)
    flowEditSourceArtifactId: "",
    flowEditParentVersionId: "",
    flowEditOperation: "reference_edit",
    flowEditInstruction: "",
    flowEditExtraRefsDraft: "",
    flowEditHandoffRefDraft: "",
    flowEditImportPathDraft: "",
    flowEditCapability: null,
    flowEditFeedback: null,
    // V16 (#36)
    flowSceneSelectedVersionId: null,
    flowSceneSelectedSceneId: null,
    flowSceneTitleDraft: "",
    flowSceneFeedback: null,
    flowSceneExportPreview: null,
    // V12 (#32)
    colabReuseRuntimeId: "",
    colabReuseScriptId: "",
    colabReusePostRunPolicy: "release_after_run",
    colabReuseFeedback: null,
    colabControlFeedback: null,
    // 0.4 Stage 02: Reusable Source Picker state
    sourcePickerOpen: false,
    sourcePickerTarget: null,
    sourcePickerMultiple: true,
    sourcePickerReturnFocusSelector: null,
    sourcePickerMediaFilter: "all",
    sourcePickerLoading: false,
    sourcePickerError: null,
    sourcePickerErrorTarget: null,
    sourcePickerCandidates: [],
    sourcePickerSelectedByTarget: {},
    sourcePickerInlinePreviewFileId: null,
    sourcePickerModalPreviewFileId: null,
  };
}

export function resetGlobalDraftForm(state: PanelViewState): void {
  state.globalDraftId = null;
  state.globalDraftTitle = "";
  state.globalDraftPrompt = "";
  state.globalDraftPlatform = "general";
  state.globalDraftShared = false;
  state.globalDraftError = null;
}

export function applyGlobalDraftDetailToForm(
  state: PanelViewState,
  draft: GlobalDraftDetail,
): void {
  state.globalDraftId = draft.draftId;
  state.globalDraftTitle = draft.title;
  state.globalDraftPrompt = draft.promptText;
  state.globalDraftPlatform = draft.platform;
  state.globalDraftShared = draft.sharedWithAgent;
  state.globalDraftFormOpen = true;
  state.globalDraftError = null;
}

export function resetDiagnosticsUiState(state: PanelViewState): void {
  state.diagnosticsExport = null;
  state.cleanupPreview = null;
  state.lastCleanupResult = null;
  state.lifecyclePreflight = null;
  state.diagnosticsError = null;
  state.componentInventory = null;
  state.componentMaintenanceResult = null;
  state.componentMaintenanceError = null;
  state.componentConfirmRemovePlatform = null;
}

export function resetAiStudioDraftEditor(
  state: PanelViewState,
  defaultModel = "gemini-2.5-pro",
): void {
  state.aiStudioEditorOpen = false;
  state.editingDraftId = null;
  state.activeDraftDetail = null;
  state.draftTitleInput = "";
  state.draftModelInput = defaultModel;
  state.draftPromptInput = "";
  state.draftAttachmentsInput = "";
  state.aiStudioError = null;
}

/**
 * Issue #81 Stage 01: Single centralized reset of ALL project-scoped V-series and R-series
 * UI fields whenever the active project/workspace context changes.
 */
export function resetProjectScopedPanelState(
  state: PanelViewState,
  nextDefaultModel = "gemini-2.5-pro",
  options?: { preserveScopedDraftCache?: boolean },
): void {
  state.expandedJobId = null;
  state.expandedLogsJobId = null;
  state.earlyStopTargetRuntimeId = null;
  state.earlyStopAckChecked = false;
  state.aiStudioWorkbenchOpen = false;
  state.handoffImportDrafts = {};
  state.handoffImportErrors = {};
  state.copiedHandoffRef = null;
  state.inPlaceNextStepNotice = null;
  // V05 (#25): Isolate copy feedback & storage errors
  state.artifactCopyFeedback = {};
  state.toolboxStorageError = null;
  // V08 (#28): Isolate selective agent handoff state
  state.agentShareSelectedByJob = {};
  state.agentShareOpenJobId = null;
  state.agentSharePurposeDraft = "";
  state.agentShareError = null;
  state.agentShareFeedback = null;
  state.copiedShareRef = null;
  // V13 (#33) / V14 (#34) / V15 (#35) / V16 (#36) / R16 (#64) / R17 (#65) / R18 (#66)
  state.flowImageModel = "Nano Banana";
  state.flowImageLastPlan = null;
  state.flowImageEstimateError = null;
  state.flowImageRefsDraft = "";
  state.flowCreditsPerItemDraft = "";
  state.flowEditCapability = null;
  state.flowEditFeedback = null;
  state.flowVideoEstimate = null;
  state.flowVideoSubmitError = null;
  state.flowVideoSubmitStatus = null;
  state.flowVideoInputMode = "text_to_video";
  state.flowVideoMode = "text_to_video";
  state.flowVideoCreditPool = "daily_flow_credits";
  state.flowVideoCreditUpperBound = "";
  state.flowVideoEditR18Disclosures = [];
  state.flowVideoStartFramePath = "";
  state.flowVideoEndFramePath = "";
  state.flowVideoReferencePaths = "";
  resetFlowVideoDraftFieldsToDefaults(state);
  state.flowVideoMultiDirty = false;
  if (!options?.preserveScopedDraftCache) {
    state.flowVideoMultiDraftsByScope = {};
    state.flowVideoMultiLastDraftIdByScope = {};
  }
  state.flowVideoMultiActiveDraftKey = "";
  state.flowVideoMultiTracker.resetForScopeChange(state.loadedProjectId ?? "global_toolbox");
  state.flowSceneSelectedVersionId = null;
  state.flowSceneSelectedSceneId = null;
  state.flowSceneFeedback = null;
  state.flowSceneExportPreview = null;
  // V19 (#39)
  state.aiStudioChatSession = null;
  state.aiStudioChatDisclosure = null;
  state.aiStudioChatImportDrafts = {};
  state.aiStudioChatError = null;
  state.aiStudioChatFeedback = null;
  // V20 (#40)
  state.aiStudioImageInspect = null;
  state.aiStudioImageVersions = [];
  state.aiStudioImageSelectedVersionId = null;
  state.aiStudioImagePreview = null;
  state.aiStudioImageError = null;
  state.aiStudioImageFeedback = null;
  // V21 (#41)
  state.aiStudioSpeechPlan = null;
  state.aiStudioSpeechFeedback = null;
  state.aiStudioSpeechError = null;
  // V22 (#42)
  state.aiStudioAudioInspection = null;
  state.aiStudioAudioUploadDisclosure = null;
  state.aiStudioAudioMemberRun = null;
  state.aiStudioAudioLastSaveResult = null;
  state.aiStudioAudioSeekMs = null;
  state.aiStudioAudioActiveTranscript = null;
  state.aiStudioAudioSelectedSegmentIndex = null;
  state.aiStudioAudioError = null;
  state.aiStudioAudioFeedback = null;
  // V23 (#43) / R23 (#71) / R28 (#76)
  state.aiStudioReasoningReconciled = null;
  state.aiStudioReasoningActiveRun = null;
  state.aiStudioReasoningFeedback = null;
  state.aiStudioReasoningError = null;
  state.aiStudioReasoningEligibility = null;
  state.aiStudioReasoningMemberActiveRun = null;
  state.aiStudioReasoningMemberHandoff = null;
  state.aiStudioToolsR28Matrix = null;
  state.aiStudioToolsR28ActiveRun = null;
  state.aiStudioToolsR28Feedback = null;
  state.aiStudioToolsR28Error = null;
  // R31 (#79) & Colab project-scoped lists/feedback
  state.crossPlatformNotice = null;
  state.crossPlatformManifest = null;
  state.colabFilesEntries = [];
  state.colabFilesListedDir = null;
  state.colabFilesFeedback = null;
  state.colabR10Entries = [];
  state.colabR10ListedDir = null;
  state.colabR10Feedback = null;
  state.colabR11Feedback = null;
  state.colabR12Feedback = null;
  state.colabDailyFeedback = null;
  state.colabVerifyFeedback = null;
  state.colabVerifyAckChecked = false;
  state.colabVerifyPanelOpen = false;
  state.colabReuseFeedback = null;
  state.colabControlFeedback = null;
  // 0.4 Stage 02: Strictly isolate ALL drafts, local upload paths, and Source Picker selections across (project, account) switches
  resetGlobalDraftForm(state);
  state.globalDraftFormOpen = false;
  state.flowPreviewMessage = null;
  state.flowSetupFeedback = null;
  state.flowEditSourceArtifactId = "";
  state.flowEditParentVersionId = "";
  state.flowEditInstruction = "";
  state.flowEditExtraRefsDraft = "";
  state.flowEditHandoffRefDraft = "";
  state.flowEditImportPathDraft = "";
  state.colabFilesUploadLocalPath = "";
  state.colabR10LocalFile = "";
  state.colabR12SelectedPaths = "";
  state.colabLaunchPreviewText = null;
  state.colabLaunchFeedback = null;
  state.aiStudioToolDrafts = {};
  state.aiStudioToolParams = {};
  state.aiStudioToolAttachments = {};
  state.aiStudioPreviewMessage = null;
  state.aiStudioToolError = null;
  state.aiStudioChatPromptInput = "";
  state.aiStudioChatAttachmentsInput = "";
  state.aiStudioChatSystemInstruction = "";
  state.aiStudioImagePromptInput = "";
  state.aiStudioImageRefsInput = "";
  state.aiStudioImageImportPath = "";
  state.aiStudioSpeechScriptInput = "";
  state.aiStudioSpeechStyleInput = "";
  state.aiStudioSpeechImportPath = "";
  state.aiStudioAudioPathInput = "";
  state.aiStudioAudioAuthorizedDirInput = "";
  state.aiStudioAudioUserConsent = false;
  state.aiStudioExpPrompt = "";
  state.aiStudioExpImportInput = "";
  state.aiStudioReasoningProposalDraft = "";
  state.aiStudioReasoningRawOutputDraft = "";
  state.sourcePickerOpen = false;
  state.sourcePickerTarget = null;
  state.sourcePickerReturnFocusSelector = null;
  state.sourcePickerLoading = false;
  state.sourcePickerError = null;
  state.sourcePickerErrorTarget = null;
  state.sourcePickerCandidates = [];
  state.selectedAiStudioToolId = null;
  state.studioDrafts = {};
  state.studioNotice = "";
  state.sourcePickerSelectedByTarget = {};
  state.sourcePickerInlinePreviewFileId = null;
  state.sourcePickerModalPreviewFileId = null;
  resetAiStudioDraftEditor(state, nextDefaultModel);
  resetDiagnosticsUiState(state);
}

export function getNextTabByKey(current: HubTabId, key: string): HubMainTabId | null {
  const index = TAB_ORDER.indexOf(current as HubMainTabId);
  if (index === -1) {
    return null;
  }
  if (key === "ArrowRight") {
    return TAB_ORDER[(index + 1) % TAB_ORDER.length] ?? null;
  }
  if (key === "ArrowLeft") {
    return TAB_ORDER[(index - 1 + TAB_ORDER.length) % TAB_ORDER.length] ?? null;
  }
  if (key === "Home") {
    return TAB_ORDER[0] ?? null;
  }
  if (key === "End") {
    return TAB_ORDER[TAB_ORDER.length - 1] ?? null;
  }
  return null;
}

/**
 * A live, visibly rendered sidebar connected via App.connect or actively polling
 * MUST NEVER show a false-positive "text_only" warning banner.
 */
export function shouldShowTextOnlyWarning(state: PanelViewState): boolean {
  if (state.panelConnected) {
    return false;
  }
  const snap = state.snapshot;
  if (!snap) {
    return false;
  }
  if (snap.panelBridge?.liveConnected) {
    return false;
  }
  return snap.host.uiRenderMode === "text_only";
}

export function renderHubMarkup(state: PanelViewState): string {
  const snapshot = state.snapshot;

  if (!snapshot) {
    if (state.connectionError) {
      return `<div class="notice notice-danger" style="margin:16px" role="alert">${escapeHtml(state.connectionError)}</div>`;
    }
    return `<div class="loading-shell" role="status" aria-live="polite">${escapeHtml(
      state.liveMessage || "正在连接 AI Hub…",
    )}</div>`;
  }

  const tasksAttentionCount =
    snapshot.tasks.waitingHandoffCount +
    snapshot.tasks.blockedCount +
    snapshot.tasks.reconcilingCount;
  const hasPendingProposals = snapshot.policy.pendingProposals.length > 0;

  const inertAttr = state.sourcePickerOpen ? " inert" : "";

  const headerHtml = `
    <header class="hub-header" data-patch-key="hub-header"${inertAttr}>
      <div class="brand-wrap">
        ${renderIcon("hub")}
        <span class="brand-title">AI Hub</span>
      </div>
      <div class="header-tools">
        ${
          state.canCallServerTools
            ? `<button
                type="button"
                id="btn-refresh"
                class="icon-btn"
                data-action="refresh"
                aria-label="刷新状态"
                title="刷新状态"
                ${state.busy ? "disabled" : ""}
              >${renderIcon("refresh")}</button>`
            : ""
        }
        <button
          type="button"
          id="btn-nav-tasks"
          class="icon-btn"
          data-action="open-utility-view"
          data-tab="tasks"
          aria-label="任务中心"
          title="任务中心"
          aria-pressed="${state.activeTab === "tasks" ? "true" : "false"}"
        >
          ${renderIcon("tasks")}
          ${tasksAttentionCount > 0 ? `<span class="icon-btn-dot" aria-hidden="true"></span>` : ""}
        </button>
        <button
          type="button"
          id="btn-nav-settings"
          class="icon-btn"
          data-action="open-utility-view"
          data-tab="settings"
          aria-label="设置"
          title="设置"
          aria-pressed="${state.activeTab === "settings" ? "true" : "false"}"
        >
          ${renderIcon("prefs")}
          ${hasPendingProposals ? `<span class="icon-btn-dot icon-btn-dot-warn" aria-hidden="true"></span>` : ""}
        </button>
      </div>
    </header>
  `;

  const navTablistHtml = `
    <nav class="hub-nav" role="tablist" aria-label="主导航" data-patch-key="hub-nav"${inertAttr}>
      ${TAB_ORDER.map((tab) => {
        const selected = state.activeTab === tab;
        const tabIndex = selected || (!isMainTab(state.activeTab) && tab === state.lastMainTab) ? "0" : "-1";
        return `<button
          type="button"
          role="tab"
          id="tab-${tab}"
          class="nav-tab"
          data-action="switch-tab"
          data-tab="${tab}"
          aria-selected="${selected ? "true" : "false"}"
          aria-controls="panel-${tab}"
          tabindex="${tabIndex}"
        >${TAB_LABELS[tab]}</button>`;
      }).join("")}
    </nav>
  `;

  const errorBannerHtml = snapshot.error
    ? `<div class="notice notice-danger" role="alert" data-patch-key="snapshot-error"><strong>${escapeHtml(
        snapshot.error.message,
      )}</strong> <span class="sub-text">${escapeHtml(snapshot.error.nextAction)}</span></div>`
    : state.connectionError
      ? `<div class="notice notice-danger" role="alert" data-patch-key="connection-error">${escapeHtml(state.connectionError)}</div>`
      : "";

  let activeContent = "";
  switch (state.activeTab) {
    case "colab":
      activeContent = renderColabView(state, snapshot);
      break;
    case "flow":
      activeContent = renderFlowView(state, snapshot);
      break;
    case "aistudio":
      activeContent = renderAiStudioView(state, snapshot);
      break;
    case "tasks":
      activeContent = renderTasksView(state, snapshot);
      break;
    case "settings":
      activeContent = renderSettingsView(state, snapshot);
      break;
    case "overview":
    default:
      activeContent = renderOverviewView(state, snapshot);
      break;
  }

  const liveHtml = `<div id="live-region" class="sr-only" role="status" aria-live="polite" data-patch-key="live-region">${escapeHtml(
    state.liveMessage,
  )}</div>`;

  const contextLabel = snapshot.activeProject ? snapshot.activeProject.alias : "全局工具箱";
  const footerMeta =
    snapshot.tasks.inFlightStepCount > 0
      ? `进行中 ${snapshot.tasks.inFlightStepCount} 项`
      : `更新 ${formatShortTime(snapshot.generatedAt)}`;

  const footerHtml = `
    <footer class="hub-footer" data-patch-key="hub-footer"${inertAttr}>
      <button
        type="button"
        class="footer-context-btn"
        data-action="open-settings-section"
        data-section="project"
        title="查看或切换当前记录"
        data-testid="footer-context-btn"
      >
        ${renderIcon("folder")}
        <span data-testid="active-project-name">${escapeHtml(contextLabel)}</span>
      </button>
      <span class="footer-meta">${escapeHtml(footerMeta)}</span>
    </footer>
  `;

  const sourcePickerModalHtml = renderSourcePickerModal(state);

  return `${headerHtml}${navTablistHtml}${liveHtml}<main class="view" tabindex="-1" data-scroll-key="main-view" data-patch-key="main-view"${inertAttr}>${errorBannerHtml}${activeContent}</main>${footerHtml}${sourcePickerModalHtml}`;
}
