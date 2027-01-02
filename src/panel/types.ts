import type {
  AiStudioChatChannelMode,
  AiStudioChatPreSendDisclosure,
  AiStudioChatSessionDetail,
  // V22 (#42)
  AiStudioAudioInspectionResult,
  AiStudioAudioMemberRunResult,
  AiStudioAudioSaveResult,
  AiStudioAudioTranscriptView,
  AiStudioAudioUploadDisclosure,
  AiStudioDraftDetail,
  // V21 (#41)
  AiStudioSpeechMode,
  AiStudioSpeechPlanPreview,
  AiStudioSpeechSpeakerInput,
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
  CleanupExecuteResult,
  CleanupPreviewResult,
  ComponentMaintenanceResult,
  DiagnosticsExportResult,
  UnifiedComponentInventorySummary,
  // V14 (#34)
  FlowImageEditCapabilityView,
  FlowImageEditOperation,
  HubMainTabId,
  HubSnapshot,
  HubTabId,
  LifecyclePreflightResult,
  PlatformId,
  PlanPreviewResult,
} from "../shared/types.js";

export type SettingsSectionId = "budget" | "diagnostics" | "maintenance" | "project";
export type FlowModeId = "image" | "video" | "edit";
export type TaskFilterId = "all" | "active" | "attention" | "completed";
// V07 (#27)
export type TaskSourceFilterId = "all" | "manual" | "agent";
export type TaskPlatformFilterId = "all" | "colab" | "flow" | "aistudio";
export type TaskScopeFilterId = "all" | "global" | "workspace_bound" | "legacy_project";

export type SourcePickerTargetId =
  | "flow_image_refs"
  | "flow_video_start"
  | "flow_video_end"
  | "flow_video_refs"
  | "flow_edit_refs"
  | "colab_upload"
  | "aistudio_chat"
  | "aistudio_image"
  | "aistudio_audio";

export type SourcePickerMediaFilterId =
  | "all"
  | "image"
  | "video"
  | "audio"
  | "document"
  | "script";

export interface SourcePickerEntryView {
  fileId: string;
  fileName: string;
  sizeBytes: number;
  mediaKind: "image" | "video" | "audio" | "document" | "script" | "other";
  sha256Short: string;
  sourceLabel: string;
  authorizedPath: string;
  previewDataUri: string | null;
}

export interface PolicyFormDraft {
  accountAlias: string;
  outputDirScope: string;
  allowColab: boolean;
  allowFlow: boolean;
  allowAiStudio: boolean;
  colabCuAccount: string;
  colabCuProject: string;
  colabCuTask: string;
  colabCuMargin: string;
  colabDurationTask: string;
  colabConcurrency: string;
  colabHwCpu: boolean;
  colabHwT4: boolean;
  colabHwL4: boolean;
  colabWindowsVerified: boolean;
  flowCreditsAccount: string;
  flowCreditsProject: string;
  flowCreditsTask: string;
  flowCreditsMargin: string;
  flowImagesTask: string;
  flowVideosTask: string;
  flowPoolDaily: boolean;
  flowPoolMonthly: boolean;
  aistudioModelId: string;
  aistudioAccountLimit: string;
  aistudioTaskLimit: string;
  reason: string;
}

export interface FlowVideoMultiFormDraft {
  mode: import("../shared/types.js").FlowMultiAssetVideoMode;
  prompt: string;
  maxCredits: string;
  model: string;
  duration: string;
  resolution: string;
  aspect: string;
  count: string;
  onlyPool: string;
  authorizedDir: string;
  startFramePath: string;
  endFramePath: string;
  refPathsText: string;
  // NOTE: Intentionally NEVER stores `preview`, `costConfirmed`, or `executionApproved`
  // so old confirmations/passed manifests can NEVER be carried across scope or draft switches.
}

export interface PanelViewState {
  snapshot: HubSnapshot | null;
  activeTab: HubTabId;
  lastMainTab: HubMainTabId;
  settingsSection: SettingsSectionId;
  taskFilter: TaskFilterId;
  flowMode: FlowModeId;
  flowPromptDraft: string;
  flowImageModel: string;
  flowAspectRatio: string;
  flowImageCount: string;
  flowVideoMode: string;
  // V15 (#35): Spec-bound Flow video UI state
  flowVideoInputMode: "text_to_video" | "image_to_video" | "first_last_frame" | "reference_assets";
  flowVideoCreditPool: "daily_flow_credits" | "monthly_flow_credits";
  flowVideoStartFramePath: string;
  flowVideoEndFramePath: string;
  flowVideoReferencePaths: string;
  flowVideoCreditUpperBound: string;
  flowVideoEstimate: {
    specKey: string;
    quotedCredits: number | null;
    creditPool: string;
    attachmentsCount: number;
    attachmentsSummary: string;
    quoteExpiresAt: string | null;
    canDispatch: boolean;
    blockers: string[];
    planId: string | null;
    previewAccountAlias: string | null;
    prompt: string;
    modelId: string;
    durationSeconds: number;
    resolution: string;
    aspectRatio: string;
    videoInputMode: "text_to_video" | "image_to_video" | "first_last_frame" | "reference_assets";
    startFramePath?: string;
    endFramePath?: string;
    referenceAssetPaths?: string[];
  } | null;
  flowVideoSubmitError: string | null;
  flowVideoSubmitStatus: string | null;
  flowPreviewMessage: string | null;
  // V13 (#33) Flow Image mode zero-spend estimate & authorized reference inputs
  flowImageRefsDraft: string;
  flowCreditPool: "daily_flow_credits" | "monthly_flow_credits";
  flowCreditsPerItemDraft: string;
  flowImageLastPlan: PlanPreviewResult | null;
  flowImageEstimateError: string | null;
  studioDrafts: Record<string, { id?: string; text: string; options: Record<string, string> }>;
  studioNotice: string;
  studioExpanded: Partial<Record<"advanced" | "diagnostics" | "check", boolean>>;
  aiStudioSearchQuery: string;
  selectedAiStudioToolId: string | null;
  aiStudioToolDrafts: Record<string, string>;
  aiStudioToolParams: Record<string, Record<string, string>>;
  aiStudioPreviewMessage: string | null;
  // V18 (#38): Per-tool attachment manifest draft, copy feedback & error state
  aiStudioToolAttachments: Record<string, string>;
  aiStudioToolCopiedId: string | null;
  aiStudioToolError: string | null;
  // V19 (#39): Multi-turn Gemini chat state (chat tool view only)
  aiStudioChatSession: AiStudioChatSessionDetail | null;
  aiStudioChatModelId: string;
  aiStudioChatMode: AiStudioChatChannelMode;
  aiStudioChatSystemInstruction: string;
  aiStudioChatPromptInput: string;
  aiStudioChatAttachmentsInput: string;
  aiStudioChatDisclosure: AiStudioChatPreSendDisclosure | null;
  aiStudioChatImportDrafts: Record<string, string>;
  aiStudioChatCopiedTurnId: string | null;
  aiStudioChatFeedback: string | null;
  aiStudioChatError: string | null;
  // V22 (#42): Audio transcription & timestamped summary UI state
  aiStudioAudioPathInput: string;
  aiStudioAudioAuthorizedDirInput: string;
  aiStudioAudioInspection: AiStudioAudioInspectionResult | null;
  aiStudioAudioUploadDisclosure: AiStudioAudioUploadDisclosure | null;
  aiStudioAudioMemberRun: AiStudioAudioMemberRunResult | null;
  aiStudioAudioLastSaveResult: AiStudioAudioSaveResult | null;
  aiStudioAudioUserConsent: boolean;
  aiStudioAudioSeekMs: number | null;
  aiStudioAudioActiveTranscript: AiStudioAudioTranscriptView | null;
  aiStudioAudioSelectedSegmentIndex: number | null;
  aiStudioAudioImportTranscript: string;
  aiStudioAudioImportSummary: string;
  aiStudioAudioImportSegmentsJson: string;
  aiStudioAudioImportReceipt: string;
  aiStudioAudioFeedback: string | null;
  aiStudioAudioError: string | null;
  // V24 (#44): Music (Lyria), Video, Live & Experiments view state
  aiStudioExpEntryId: string;
  aiStudioExpJobId: string;
  aiStudioExpPrompt: string;
  aiStudioExpImportKind: string;
  aiStudioExpImportInput: string;
  aiStudioExpFeedback: string | null;
  aiStudioExpError: string | null;
  // V21 (#41): Single & multi-speaker speech synthesis state (speech tool view only)
  aiStudioSpeechMode: AiStudioSpeechMode;
  aiStudioSpeechModelId: string;
  aiStudioSpeechStyleInput: string;
  aiStudioSpeechScriptInput: string;
  aiStudioSpeechSpeakers: AiStudioSpeechSpeakerInput[];
  aiStudioSpeechPlan: AiStudioSpeechPlanPreview | null;
  aiStudioSpeechImportRunId: string;
  aiStudioSpeechImportJobId: string;
  aiStudioSpeechImportPath: string;
  aiStudioSpeechFeedback: string | null;
  aiStudioSpeechError: string | null;
  // V20 (#40): Nano Banana image generation & iterative editing state (image tool view only)
  aiStudioImageModelId: AiStudioImageModelId;
  aiStudioImageAspectRatio: AiStudioImageAspectRatio;
  aiStudioImageCount: number;
  aiStudioImageMode: AiStudioImageRunMode;
  aiStudioImagePromptInput: string;
  aiStudioImageRefsInput: string;
  aiStudioImageImportPath: string;
  aiStudioImageInspect: AiStudioImageInspectResult | null;
  aiStudioImageVersions: AiStudioImageVersionView[];
  aiStudioImageSelectedVersionId: string | null;
  aiStudioImagePreview: AiStudioImagePreviewResult | null;
  aiStudioImageFeedback: string | null;
  aiStudioImageError: string | null;
  // V23 (#43): Model-based reasoning, scoring & developer tools panel state
  aiStudioReasoningModelId: string;
  aiStudioReasoningThinkingBudget: string;
  aiStudioReasoningTemperature: string;
  aiStudioReasoningMatrixMode: "weighted" | "pairwise" | "threshold";
  aiStudioReasoningEnabledTools: AiStudioReasoningToolId[];
  aiStudioReasoningConditionsDraft: string;
  aiStudioReasoningEvidenceDraft: string;
  aiStudioReasoningRubricDraft: string;
  aiStudioReasoningMissingDraft: string;
  aiStudioReasoningSchemaDraft: string;
  aiStudioReasoningRawOutputDraft: string;
  aiStudioReasoningProposalDraft: string;
  aiStudioReasoningModels: AiStudioReasoningModelSpec[];
  aiStudioReasoningReconciled: AiStudioReconciledToolConfig | null;
  aiStudioReasoningActiveRun: AiStudioReasoningRunDetail | null;
  aiStudioReasoningFeedback: string | null;
  aiStudioReasoningError: string | null;
  // R23 (#71): Multi-option comparison & dedicated decision verification state
  aiStudioReasoningOptionsDraft: string;
  aiStudioReasoningEligibility: AiStudioDedicatedDecisionEligibilityResult | null;
  aiStudioReasoningMemberActiveRun: AiStudioReasoningMemberRunRecord | null;
  aiStudioReasoningMemberHandoff: AiStudioReasoningHandoffPayload | null;
  // R28 (#76): 4-tool verification matrix & active run state
  aiStudioToolsR28Matrix: AiStudioToolsMemberMatrixView | null;
  aiStudioToolsR28ActiveRun: AiStudioToolsMemberRunRecord | null;
  aiStudioToolsR28Feedback: string | null;
  aiStudioToolsR28Error: string | null;
  // R31 (#79): Cross-platform video assembly status message
  crossPlatformNotice: string | null;
  crossPlatformManifest: { pipelineId: string; json: string } | null;
  panelConnected: boolean;
  showProjectSwitcher: boolean;
  showPolicyForm: boolean;
  expandedJobId: string | null;
  expandedLogsJobId: string | null;
  earlyStopTargetRuntimeId: string | null;
  earlyStopAckChecked: boolean;
  busy: boolean;
  liveMessage: string;
  connectionError: string | null;
  canCallServerTools: boolean;
  canOpenLinks: boolean;
  aliasDraft: string;
  policyForm: PolicyFormDraft;
  loadedProjectId: string | null;
  loadedAccountAlias: string | null;
  aiStudioWorkbenchOpen: boolean;
  aiStudioEditorOpen: boolean;
  editingDraftId: string | null;
  activeDraftDetail: AiStudioDraftDetail | null;
  draftTitleInput: string;
  draftModelInput: string;
  draftPromptInput: string;
  draftAttachmentsInput: string;
  aiStudioError: string | null;
  handoffImportDrafts: Record<string, string>;
  handoffImportErrors: Record<string, string>;
  copiedHandoffRef: string | null;
  diagnosticsExport: DiagnosticsExportResult | null;
  cleanupPreview: CleanupPreviewResult | null;
  lastCleanupResult: CleanupExecuteResult | null;
  lifecyclePreflight: LifecyclePreflightResult | null;
  diagnosticsError: string | null;
  // R30 (#78) Unified 3-platform component maintenance UI state
  componentInventory: UnifiedComponentInventorySummary | null;
  componentMaintenanceResult: ComponentMaintenanceResult | null;
  componentMaintenanceError: string | null;
  componentConfirmRemovePlatform: PlatformId | null;
  // V01 global toolbox draft state
  globalDraftFormOpen: boolean;
  globalDraftId: string | null;
  globalDraftTitle: string;
  globalDraftPrompt: string;
  globalDraftPlatform: "general" | "colab" | "flow" | "aistudio";
  globalDraftShared: boolean;
  globalDraftError: string | null;
  // V04 (#24) Cross-platform purpose search & AI Studio return scroll position
  globalSearchQuery: string;
  aiStudioCatalogScrollTop: number;
  // V07 (#27) Global Task Center multi-axis filters & error state
  taskSourceFilter: TaskSourceFilterId;
  taskPlatformFilter: TaskPlatformFilterId;
  taskScopeFilter: TaskScopeFilterId;
  taskListError: string | null;
  // V06 (#26): sidebar zero-spend preview form state & platform editor tab
  showQuickPreviewForm: boolean;
  // R05 (#53): sidebar once/standing grant proposal form toggle
  showGrantForm: boolean;
  quickPreviewPlatform: "flow" | "colab" | "aistudio";
  quickPreviewGoal: string;
  quickPreviewCount: string;
  quickPreviewUnitUpperBound: string;
  quickPreviewModelId: string;
  quickPreviewError: string | null;
  // V05 (#25) global toolbox storage & artifact copy state
  toolboxDefaultDirDraft: string;
  toolboxStorageMessage: string | null;
  toolboxStorageError: string | null;
  artifactCopyTargetDraft: string;
  artifactCopyFeedback: Record<string, { ok: boolean; text: string }>;
  // V08 (#28) selective object handoff (artifacts/messages -> Agent)
  canSendMessages: boolean;
  agentShareSelectedByJob: Record<string, string[]>;
  agentShareOpenJobId: string | null;
  agentSharePurposeDraft: string;
  agentShareError: string | null;
  agentShareFeedback: string | null;
  copiedShareRef: string | null;
  // V10 (#30) standalone Colab runtime launch & release UI state
  colabLaunchHardware: "cpu" | "t4" | "l4" | "a100" | "v100" | "tpu";
  colabLaunchHighMem: boolean;
  colabLaunchDurationMinutes: string;
  colabLaunchPreviewText: string | null;
  colabLaunchFeedback: { ok: boolean; text: string } | null;
  colabEarlyStopRuntimeId: string | null;
  colabEarlyStopAckChecked: boolean;
  // V11 (#31) Colab runtime file browser & verified transfer UI state
  colabFilesRuntimeId: string;
  colabFilesRemoteDir: string;
  colabFilesEntries: import("../shared/types.js").ColabRemoteFileEntry[];
  colabFilesListedDir: string | null;
  colabFilesUploadLocalPath: string;
  colabFilesUploadRemotePath: string;
  colabFilesFeedback: { ok: boolean; text: string } | null;
  // R10 (#58): Real 0.8.1 Colab file roundtrip UI state
  colabR10RuntimeId: string;
  colabR10RemoteDir: string;
  colabR10Entries: import("../shared/types.js").ColabRealRemoteFileEntry[];
  colabR10ListedDir: string | null;
  colabR10LocalFile: string;
  colabR10RemotePath: string;
  colabR10Feedback: { ok: boolean; text: string } | null;
  // V14 (#34) Flow Image Edit, Upscale & Asset Extraction UI state
  flowEditSourceArtifactId: string;
  flowEditParentVersionId: string;
  flowEditOperation: FlowImageEditOperation;
  flowEditInstruction: string;
  flowEditExtraRefsDraft: string;
  flowEditHandoffRefDraft: string;
  flowEditImportPathDraft: string;
  flowEditCapability: FlowImageEditCapabilityView | null;
  flowEditFeedback: { ok: boolean; text: string } | null;
  // V16 (#36) Flow Video & Scene Editor UI state
  flowSceneSelectedVersionId: string | null;
  flowSceneSelectedSceneId: string | null;
  flowSceneTitleDraft: string;
  flowSceneFeedback: { ok: boolean; text: string } | null;
  // R01 (#49): In-place next-step guidance banner (zero diagnostics redirects, zero fake submits)
  inPlaceNextStepNotice: {
    platform: "colab" | "flow" | "aistudio";
    capabilityId: string;
    kind: string;
    title: string;
    detail: string;
  } | null;
  // R13 (#61): In-place Flow managed setup & login panel state
  flowSetupPanelOpen: boolean;
  flowSetupFeedback: { ok: boolean; text: string } | null;
  flowSceneExportPreview: {
    sceneId: string;
    parityHash: string;
    previewOrder: string[];
    exportOrder: string[];
    previewMatchesExport: boolean;
    manifestRelativePath: string | null;
    missingClipsCount: number;
  } | null;
  // V12 (#32) manual Colab runtime reuse & 3-verb control UI state
  colabReuseRuntimeId: string;
  colabReuseScriptId: string;
  colabReusePostRunPolicy: "release_after_run" | "keep_for_user";
  colabReuseFeedback: { ok: boolean; text: string } | null;
  colabControlFeedback: { ok: boolean; text: string } | null;
  // R07 (#55) managed Colab CLI (google-colab-cli==0.8.1) setup disclosure UI state
  colabSetupPanelOpen: boolean;
  colabSetupConfirmChecked: boolean;
  colabSetupRemoveConfirmOpen: boolean;
  colabSetupFeedback: { ok: boolean; text: string } | null;
  // R16 (#64): gflow-cli 0.124.0 5-dim text-to-video limit & pool-isolation guard state
  flowVideoT2vModel: string;
  flowVideoT2vDuration: string;
  flowVideoT2vResolution: string;
  flowVideoT2vAspect: string;
  flowVideoT2vCount: string;
  flowVideoT2vMaxCredits: string;
  flowVideoOnlyPool: string;
  flowVideo5DimCheck: import("../shared/types.js").FlowVideoLimitCheckResult | null;
  flowVideo5DimDirty: boolean;
  // R18 (#66): Flow video edit / extend / local scene export & resume disclosures
  flowVideoEditR18Disclosures: import("../shared/types.js").FlowVideoEditStepDisclosure[];
  // R17 (#65): Flow multi-asset video (i2v / first_last_frame / r2v) preview state
  flowVideoMultiMode: import("../shared/types.js").FlowMultiAssetVideoMode;
  flowVideoMultiDraftId: string;
  flowVideoMultiAuthorizedDir: string;
  flowVideoMultiStartFramePath: string;
  flowVideoMultiEndFramePath: string;
  flowVideoMultiRefPathsText: string;
  flowVideoMultiPreview: import("../shared/types.js").FlowMultiAssetVideoPreviewResult | null;
  flowVideoMultiDirty: boolean;
  // Issue #81 Stage 05 + Round 2 (Finding D): Per-(project, account, draftId) isolated form state
  flowVideoMultiDraftsByScope: Record<string, FlowVideoMultiFormDraft>;
  flowVideoMultiLastDraftIdByScope: Record<string, string>;
  flowVideoMultiActiveDraftKey: string;
  // Issue #81 Stage 05: Race-proof client tracker binding draft edits & preview responses
  flowVideoMultiTracker: import("../shared/flow-video-draft.js").FlowVideoDraftClientTracker;
  // R08 (#56) one-time supervised Colab first-launch verification UI state
  colabVerifyPanelOpen: boolean;
  colabVerifyHardware: string;
  colabVerifyHighMem: boolean;
  colabVerifyDurationMinutes: string;
  colabVerifyCuCap: string;
  colabVerifyAckChecked: boolean;
  colabVerifyFeedback: { ok: boolean; text: string } | null;
  // R09 (#57) daily Colab runtime launch, recovery & verified release UI state
  colabDailyHardware: string;
  colabDailyMemoryTier: "standard" | "high_mem";
  colabDailyDurationMinutes: string;
  colabDailyEarlyReleaseId: string | null;
  colabDailyUnsavedAckChecked: boolean;
  colabDailyFeedback: { ok: boolean; text: string } | null;
  // R11 (#59) approved script (.py) & Notebook (.ipynb) runner UI state
  colabR11ScriptId: string;
  colabR11Disposition: "release_after_run" | "keep_for_user";
  colabR11Feedback: { ok: boolean; text: string } | null;
  // R12 (#60) selective runtime reuse handoff & supervised long-job recovery UI state
  colabR12RuntimeId: string;
  colabR12SessionName: string;
  colabR12Ownership: "hub_owned" | "external_user_owned";
  colabR12ReleasePolicy: "read_only_reuse" | "keep_for_user" | "release_after_run";
  colabR12SelectedPaths: string;
  colabR12JobName: string;
  colabR12Feedback: { ok: boolean; text: string } | null;
  // 0.4 Stage 02: Reusable Source Picker state (isolated per project & account)
  sourcePickerOpen: boolean;
  sourcePickerTarget: SourcePickerTargetId | null;
  sourcePickerMultiple: boolean;
  sourcePickerReturnFocusSelector: string | null;
  sourcePickerMediaFilter: SourcePickerMediaFilterId;
  sourcePickerLoading: boolean;
  sourcePickerError: string | null;
  sourcePickerErrorTarget: SourcePickerTargetId | null;
  sourcePickerCandidates: SourcePickerEntryView[];
  sourcePickerSelectedByTarget: Partial<Record<SourcePickerTargetId, SourcePickerEntryView[]>>;
  sourcePickerInlinePreviewFileId: string | null;
  sourcePickerModalPreviewFileId: string | null;
}

export interface AiStudioToolDef {
  id: string;
  icon:
    | "chat"
    | "image"
    | "compare"
    | "mic"
    | "wave"
    | "music"
    | "video"
    | "code"
    | "link";
  title: string;
  subtitle: string;
  placeholder: string;
  keywords: string;
  defaultModel: string;
  paramGroups: ReadonlyArray<{ key: string; label: string; options: readonly string[] }>;
  draftOnly?: boolean;
  exampleNotice?: string;
}

export const AISTUDIO_TOOLS: readonly AiStudioToolDef[] = [
  {
    id: "chat",
    icon: "chat",
    title: "对话与分析",
    subtitle: "Gemini · 文字、图片、文档",
    placeholder: "输入问题，或准备要分析的文档说明",
    keywords: "chat 聊天 对话 问答 文本 文档 分析 gemini",
    defaultModel: "gemini-2.5-pro",
    paramGroups: [
      { key: "model", label: "对话模型", options: ["gemini-2.5-pro", "gemini-2.5-flash"] },
      { key: "output", label: "输出格式", options: ["文本", "表格", "JSON"] },
    ],
  },
  {
    id: "image",
    icon: "image",
    title: "生成与编辑图片",
    subtitle: "Nano Banana · 文生图、改图",
    placeholder: "描述画面，或说明希望如何修改原图",
    keywords: "image 生图 图片 改图 绘画 视觉 nano banana",
    defaultModel: "nano-banana",
    paramGroups: [
      { key: "model", label: "图片模型", options: ["Nano Banana", "Nano Banana Pro"] },
      { key: "ratio", label: "画幅", options: ["1:1", "16:9", "9:16"] },
    ],
  },
  {
    id: "reasoning",
    icon: "compare",
    title: "推理与决策",
    subtitle: "比较方案、按条件分类与评分",
    placeholder: "列出候选方案、约束条件与优先级",
    keywords: "reasoning 推理 决策 思考 评估 比较 分类 评分 decision",
    defaultModel: "gemini-2.5-pro",
    paramGroups: [
      { key: "mode", label: "分析方式", options: ["比较优劣", "加权排序", "风险评估"] },
      { key: "output", label: "输出格式", options: ["表格", "文本", "JSON"] },
    ],
    exampleNotice: "示例：比较两套方案，优先考虑预算与耗时，并列出仍待核实的信息。",
  },
  {
    id: "speech",
    icon: "mic",
    title: "语音合成",
    subtitle: "单人旁白、多人对白配音",
    placeholder: "输入旁白正文或分角色台词",
    keywords: "tts speech 语音 配音 旁白 朗读 声音 多人 对白",
    defaultModel: "gemini-tts",
    paramGroups: [
      { key: "voice", label: "声音模式", options: ["单人", "多人"] },
      { key: "style", label: "语气", options: ["自然", "平静", "活泼"] },
    ],
  },
  {
    id: "audio",
    icon: "wave",
    title: "音频理解",
    subtitle: "转写、摘要、提取时间点",
    placeholder: "说明录音文件与希望提取的时间点或摘要要求",
    keywords: "audio 音频 录音 转写 识别 字幕 摘要 时间点",
    defaultModel: "gemini-2.5-pro",
    paramGroups: [{ key: "task", label: "音频任务", options: ["转写", "摘要", "提取时间点"] }],
  },
  {
    id: "music",
    icon: "music",
    title: "音乐创作",
    subtitle: "Lyria · 网页接手准备草稿",
    placeholder: "描述曲风、节奏与使用场景",
    keywords: "music 音乐 作曲 配乐 lyria 器乐 歌曲",
    defaultModel: "lyria",
    paramGroups: [{ key: "usage", label: "用途", options: ["器乐", "歌曲"] }],
    draftOnly: true,
  },
  {
    id: "video",
    icon: "video",
    title: "视频创作与理解",
    subtitle: "按可用渠道核验后使用",
    placeholder: "描述镜头运动、构图与预期时长",
    keywords: "video 视频 镜头 分镜 veo 剪辑",
    defaultModel: "veo",
    paramGroups: [{ key: "mode", label: "状态", options: ["需核实网页渠道"] }],
    draftOnly: true,
  },
  {
    id: "tools",
    icon: "code",
    title: "开发与工具",
    subtitle: "结构化输出、搜索、代码执行",
    placeholder: "输入分析任务、JSON Schema 或工具调用要求",
    keywords: "code json 工具 函数 搜索 结构化 开发 function",
    defaultModel: "gemini-2.5-pro",
    paramGroups: [
      { key: "tool", label: "能力", options: ["结构化输出", "搜索", "代码执行", "函数调用"] },
    ],
  },
  {
    id: "experiments",
    icon: "link",
    title: "更多实验",
    subtitle: "实时交互、Build、Agents",
    placeholder: "说明准备尝试的实验目标与输入材料",
    keywords: "live build agents 实验 实时 交互 原型 应用",
    defaultModel: "gemini-experimental",
    paramGroups: [{ key: "exp", label: "入口", options: ["实时交互", "Build", "Agents"] }],
    draftOnly: true,
  },
];
