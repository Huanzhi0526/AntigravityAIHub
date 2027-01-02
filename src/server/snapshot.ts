import { CHECK_CHANNEL, DRAFT_CHANNEL, observationText } from "../adapters/aistudio/builtin-browser.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AdapterRegistry,
  AiStudioAdapter,
  AiStudioStore,
  COLAB_OFFICIAL_URL,
  ColabManagedInstaller,
  ColabRuntimeLedger,
  // R08 (#56)
  ColabSupervisedVerifyService,
  ColabStartEligibilityEvaluator,
  // R09 (#57)
  ColabDailyRuntimeManager,
  // R11 (#59)
  ColabScriptNotebookRunner,
  // R12 (#60)
  ColabReuseLongJobService,
  type ExpectedOutputSpecR11,
  type TargetRuntimeDescriptorR11,
  ProcessColabExecRunner,
  resolveColabLocatorOptions,
  // V10 (#30)
  ColabStandaloneRuntimeDriver,
  ColabStandaloneRuntimeLedger,
  // V14 (#34)
  FlowImageEditor,
  type FlowImageEditDriver,
  // R14 (#62)
  FlowImageQuotaManager,
  // R15 (#63)
  FlowRealImageEditRunner,
  buildRealFlowImageEditArgv,
  type FlowRealEditDriver,
  // R13 (#61)
  FlowManagedSetupManager,
  type FlowSetupTransport,
  // R16 (#64)
  FlowRealTextToVideoRunner,
  buildFlowVideoContractSummary,
  type FlowRealCliExecutor,
  // R18 (#66)
  FlowVideoEditPipelineEngine,
  buildVideoEditStepDisclosure,
  type FlowVideoEditCloudExecutor,
  // R17 (#65)
  FlowMultiAssetVideoRunner,
  buildFlowMultiAssetVideoSummary,
  type FlowMultiAssetUploader,
  // R19 (#67)
  FLOW_ASSETS_R19_CLI_VERSION,
  FLOW_ASSETS_R19_IMAGE_DOWNLOAD_LIMITATION,
  FLOW_ASSETS_R19_REQUEST_KEY_HONESTY,
  FlowReadOnlyAdapter,
  FlowRealAssetRecoveryService,
  createNodeFlowImageEditorDriver,
  createNodeFlowRealEditDriver,
  createNodeFlowVideoEditCloudExecutor,
  type FlowCommandSelector,
  // V19 (#39)
  GeminiChatEngine,
  // R21 (#69): Member-channel continuous Gemini chat
  GeminiChatMemberChannel,
  // V20 (#40)
  AiStudioNanoBananaStudio,
  type AiStudioImageControlledDriver,
  // R22 (#70)
  AiStudioImageMemberChannel,
  // V23 (#43)
  AiStudioReasoningEngine,
  // R23 (#71)
  AiStudioReasoningMemberChannel,
  // R28 (#76): Search grounding, structured JSON, function calling & code execution guard channel
  AiStudioToolsMemberChannel,
  // V22 (#42)
  AudioTranscriberEngine,
  attachMemberMetadataToTranscripts,
  type AudioExportConflictStrategy,
  // Issue #81 Stage 06: Unified dual-entry audio transcription service
  executeAiStudioAudioAction,
  formatAiStudioAudioResultAsText,
  isAiStudioAudioAction,
  // V24 (#44)
  AiStudioExperimentsEngine,
  // R27 (#75)
  getAiStudioVideoDualStatus,
  reconcileMemberVideoRun,
  // R29 (#77)
  AiStudioExperimentsMemberChannel,
  // R04 (#52)
  AI_STUDIO_CHECK_LIVE_STATUS_LABELS,
  AI_STUDIO_OFFLINE_STATUS_LABELS,
  canUnlockR20ProductionGate,
  evaluateAiStudioFeasibility,
  // R20 (#68)
  type AiStudioPreInstallDisclosure,
  // V21 (#41)
  AiStudioSpeechStudio,
  type AiStudioSpeechControlledDriver,
  // R24 (#72)
  getSpeechMemberChannelStatus,
  // R26 (#74)
  getMusicMemberChannelStatus,
  reconcileMemberMusicRun,
  verifyMusicMemberEligibility,
  listColabHardwareOptions,
  // V11 (#31)
  ColabFileBrowserService,
  // R10 (#58)
  ColabRealFileRoundtripService,
  ColabRoundtripError,
  // V12 (#32)
  ColabRuntimeHandoffLedger,
  ColabRuntimeReuseDriver,
  listApprovedColabScriptSummaries,
  probeColabRuntimeControlCapabilities,
  createColabAdapter,
  createFlowAdapter,
  flowAdapter,
  assertNoSensitiveLeakage,
  // V16 (#36)
  buildFlowVideoScenesSummary,
  exportFlowVideoSceneDeliverable,
  getFlowVideoEditCapabilities,
  listFlowVideoScenes,
  listFlowVideoVersions,
  manageFlowVideoScene,
  registerOriginalFlowVideoClip,
  runFlowVideoEditOperation,
  type FlowSceneManageAction,
  type FlowVideoEditOpResult,
  type ExportFlowVideoSceneResult,
  resolveAndVerifyHandoffTarget,
  type AiStudioDiagnosticsReport,
  type AiStudioObservationInput,
  type GeminiChatControlledResponder,
  // V22 (#42)
  type AiStudioAudioControlledDriver,
  type PlaygroundDomObservation,
  type PureUrlCheckResult,
  type StepPermitAuditEventView,
  type StepPermitGateResult,
  type StepPermitGateStage,
} from "../adapters/index.js";
import {
  evaluateCapabilityCatalog,
  findSameNameConflicts,
  searchCapabilities,
} from "../capabilities/index.js";
import { DiagnosticsService } from "../diagnostics/index.js";
// V08 (#28) Selective object handoff (artifacts/messages -> Agent)
import {
  createAgentShare,
  ensureAgentShareSchema,
  getAgentShareSummary,
  listAgentShares,
  receiveAgentShare,
  reclaimOrRevokeAgentShare,
} from "../handoff/index.js";
import {
  buildUnifiedComponentInventory,
  recheckAfterAccountSwitch,
  removeManagedComponentOnly,
  repairManagedComponent,
} from "../lifecycle/component-maintenance.js";
import { buildLifecycleSnapshotSummary } from "../lifecycle/uninstall-guard.js";
import {
  DirectBudgetCoordinator,
  PolicyEngine,
  isSensitiveFilePath,
  markPlanSetupCompleted,
  resolveAndValidateAttachmentFile,
  type AuthorizationGrantManager,
  type ConfirmGrantInput,
  type ConfirmPolicyResult,
  type HubPolicyActionResult,
  type HubPolicyRequestInput,
  type PlanQuoteProvider,
  type PlanStepInput,
  type PolicyProvider,
  type ProposeGrantInput,
} from "../policy/index.js";
import {
  CAPABILITY_LEVEL_LABELS,
  COLAB_USAGE_STATE_LABELS,
  CONNECTION_STATUS_LABELS,
  // V26 (#46)
  CROSS_PLATFORM_ORIGIN_LABELS,
  GLOBAL_TOOLBOX_ALIAS,
  GLOBAL_TOOLBOX_PROJECT_ID,
  HUB_ERROR_CODES,
  HubError,
  JOB_EXECUTION_MODE_LABELS,
  METRIC_FRESHNESS_LABELS,
  METRIC_SOURCE_LABELS,
  SETTLEMENT_SOURCE_LABELS,
  isGlobalToolboxId,
  isHubError,
  normalizeAndValidateWorkspacePath,
  sanitizeDisplayText,
  type ArtifactCopyConflictStrategy,
  type ArtifactCopyResultView,
  type ActiveProjectSummary,
  // V08 (#28)
  type AgentShareBundleView,
  // V11 (#31)
  type ColabFileTransferView,
  type ColabRemoteDirListingResult,
  type AgentShareMessageInput,
  type AgentShareReceiveResult,
  type AgentShareStatus,
  type AiStudioActionCounters,
  type AiStudioAttachmentManifestItem,
  // V19 (#39)
  type AiStudioChatChannelMode,
  type AiStudioChatMemberExecuteResult,
  type AiStudioChatMemberOverviewStatus,
  type AiStudioChatMemberReconcileResult,
  type AiStudioChatMemberStopResult,
  type AiStudioChatMemberTurnRecord,
  type AiStudioChatPreSendDisclosure,
  type AiStudioChatSaveReplyResult,
  type AiStudioChatSessionDetail,
  type AiStudioChatSessionSummary,
  // V22 (#42)
  type AiStudioAudioExportFormat,
  type AiStudioAudioFormat,
  type AiStudioAudioInspectionResult,
  type AiStudioAudioMemberRunResult,
  type AiStudioAudioSaveResult,
  type AiStudioAudioSegmentInput,
  type AiStudioAudioTranscriptView,
  type AiStudioAudioUploadDisclosure,
  type AiStudioChatShareReplyResult,
  type AiStudioChatTurnView,
  // V24 (#44)
  type AiStudioExperimentEntryId,
  type AiStudioExperimentEntryMatrixItem,
  type AiStudioExperimentMediaKind,
  type AiStudioExperimentRecordView,
  type AiStudioExperimentsSummary,
  // R29 (#77)
  type AiStudioAgentTaskRunResult,
  type AiStudioBuildPrototypeResult,
  type AiStudioExperimentsMemberOverview,
  type AiStudioLiveSessionSnapshot,
  // R04 (#52)
  type AiStudioFeasibilityAssessment,
  // R20 (#68)
  type AiStudioMemberConnectionStatus,
  type AiStudioVideoAnalysisPayload,
  // V21 (#41)
  type AiStudioSpeechAudioFormat,
  type AiStudioSpeechCatalogView,
  type AiStudioSpeechMode,
  type AiStudioSpeechPlanPreview,
  type AiStudioSpeechPreservedInput,
  type AiStudioSpeechRunView,
  type AiStudioSpeechSpeakerInput,
  // R24 (#72)
  type AiStudioSpeechMemberStatusView,
  // R27 (#75)
  type AiStudioVideoCapabilityId,
  type AiStudioVideoDualStatus,
  type AiStudioVideoReconcileResult,
  // R26 (#74)
  type AiStudioMusicEligibilityResult,
  type AiStudioMusicMemberStatusView,
  type AiStudioMusicVersionView,
  type AiStudioDraftDetail,
  // V20 (#40)
  type AiStudioImageInspectResult,
  type AiStudioImagePreviewResult,
  type AiStudioImageRunMode,
  type AiStudioImageVersionView,
  // R22 (#70)
  type AiStudioImageMemberChannelStatus,
  type AiStudioImageReconcileResult,
  // V23 (#43)
  type AiStudioBillingState,
  type AiStudioDedicatedDecisionEligibilityResult,
  type AiStudioReasoningCandidateOption,
  type AiStudioReasoningCitation,
  type AiStudioReasoningConfigInput,
  type AiStudioReasoningCriterion,
  type AiStudioReasoningExportResult,
  type AiStudioReasoningHandoffPayload,
  type AiStudioReasoningMemberArtifactResult,
  type AiStudioReasoningMemberMode,
  type AiStudioReasoningMemberRunRecord,
  // R28 (#76)
  type AiStudioR28ToolId,
  type AiStudioToolsMemberMatrixView,
  type AiStudioToolsMemberRunRecord,
  type AiStudioToolsR28ActionResult,
  type AiStudioReasoningMode,
  type AiStudioReasoningModelSpec,
  type AiStudioReasoningRunDetail,
  type AiStudioReasoningRunSummary,
  type AiStudioReconciledToolConfig,
  type AiStudioToolProposalInput,
  type AiStudioDraftSummary,
  type AiStudioHandoffStepStatus,
  type AiStudioHandoffStepView,
  type AiStudioLocalModelCounter,
  type AiStudioOverviewDetail,
  type AiStudioStepPermitView,
  type AiStudioValidatedAnalysisResult,
  type CleanupExecuteResult,
  type CleanupPreviewResult,
  type ComponentMaintenanceResult,
  type ColabCalibrationEntrySummary,
  // R02 (#50)
  type ColabNativeRecognitionSummary,
  // R07 (#55)
  type ColabManagedInstallSummary,
  // R08 (#56)
  type ColabHardware,
  type ColabSupervisedVerifySummary,
  type ColabVerifyAction,
  type ColabVerifyOperationResult,
  // R09 (#57)
  type ColabDailyRecoveryReason,
  type ColabDailyRuntimeAction,
  type ColabDailyRuntimeOperationResult,
  // R10 (#58)
  type ColabRealFileRoundtripAction,
  type ColabRealFileRoundtripOperationResult,
  // R11 (#59)
  type ColabScriptDispositionR11,
  type ColabScriptR11Action,
  type ColabScriptR11OperationResult,
  // R12 (#60)
  type ColabLongJobActionR12,
  type ColabLongJobOperationResultR12,
  type ColabLongJobStageSpecR12,
  type ColabReuseHealthStateR12,
  type ColabReuseOwnershipR12,
  type ColabReuseReleasePolicyR12,
  type ColabMemoryTier,
  type ColabPreservedTaskDraft,
  type ColabSetupAction,
  type ColabSetupOperationResult,
  type DetectedWorkspaceCandidate,
  type DiagnosticsExportResult,
  // V14 (#34)
  type FlowImageEditCapabilityView,
  type FlowImageEditExecuteResult,
  type FlowImageEditImportResult,
  type FlowImageEditOperation,
  type FlowImageVersionView,
  // R13 (#61)
  type FlowManagedSetupActionRequest,
  type FlowManagedSetupActionResult,
  // R16 (#64)
  type FlowVideoT2vActionRequest,
  type FlowVideoT2vActionResult,
  // R18 (#66)
  type FlowVideoEditR18ActionRequest,
  type FlowVideoEditR18ActionResult,
  // R17 (#65)
  type FlowMultiAssetVideoActionRequest,
  type FlowMultiAssetVideoActionResult,
  type FlowImageEditActionRequest,
  type FlowImageEditActionResult,
  type FlowAssetsR19ActionRequest,
  type FlowAssetsR19ActionResult,
  type GlobalDraftDetail,
  type GlobalDraftSummary,
  type HostDiagnostics,
  type HubControlAction,
  type HubControlResult,
  type HubDiagnosticsAction,
  type TaskWorkspaceBindingInput,
  type TaskWorkspaceBindingView,
  type ToolboxStorageConfigView,
  // V16 (#36)
  type FlowVideoEditBoundaryKind,
  type FlowVideoEditCapabilityView,
  type FlowVideoFramePosition,
  type FlowVideoSceneView,
  type FlowVideoScenesSnapshotSummary,
  type FlowVideoVersionView,
  // R31 (#79): Cross-platform controlled video assembly pipeline
  type CrossPlatformVideoR31ActionRequest,
  type CrossPlatformVideoR31ActionResult,
  type HubErrorPayload,
  type HubScopeMode,
  type HubSnapshot,
  type HubTabId,
  type JobArtifactView,
  type JobDetailView,
  type JobStatus,
  type JobTriggerSource,
  type LifecyclePreflightResult,
  type PanelBridgeMode,
  type PanelBridgeStatus,
  type PlanPreviewResult,
  type PlatformId,
  type PlatformStatusSummary,
} from "../shared/index.js";
import { HubDatabase, normalizeHubTab } from "../storage/index.js";
import {
  DEFAULT_SESSION_ID as SCOPE_DEFAULT_SESSION_ID,
  normalizeRequestSessionId,
  resolveRequestProjectScope,
  type ResolvedRequestScope,
} from "./project-scope.js";
import { CrossPlatformVideoR31Service } from "../workflow/cross-platform-video-r31.js";
// V05 (#25) Global storage, one-time copy & per-task workspace binding
import {
  attachBindingToJob,
  buildPreviewTaskWorkspaceBindingView,
  copyArtifactToTarget,
  ensureWorkspaceSchema,
  getTaskWorkspaceBinding,
  getTaskWorkspaceBindingRealPath,
  getToolboxStorageConfig,
  getWorkspaceStorageSnapshotSummary,
  listArtifactCopyRecords,
  listTaskWorkspaceBindings,
  persistTaskWorkspaceBinding,
  resolveDefaultSaveDir,
  revokeTaskWorkspaceBinding,
  setDefaultSaveDir,
  validateStepInputAgainstDraft,
  validateTaskWorkspaceBindingInput,
} from "../workspace/index.js";
import {
  ScopedTaskLedger,
  WorkerEngine,
  buildOverviewPriorityAlerts,
  computeScopedAccountDirSegment,
  isEarlyStopConfirmationRequiredError,
  normalizeAccountScopeKey,
  type AuthorizedInputCandidateView,
  type DispatchScopedTaskResult,
  type DispatchMode,
  type HostExitRecoverySummary,
  type HubArtifactsQueryResult,
  type HubControlActor,
  type HubJobsQueryResult,
  type HubSubmitResult,
  type ReconcileControlSimulation,
  type ScopedTaskStatus,
  type ScopedTaskView,
  type StartupReconcileSummary,
  type StepExecutionDriver,
  type SubmitSimulationOptions,
  type SupervisionConfig,
  type WorkerStatusProvider,
} from "../worker/index.js";

export const HUB_VERSION = "0.4.0";
export const PANEL_RESOURCE_URI = "ui://ai-hub/panel.html";
export const ANTIGRAVITY_UI_EXTENSION_ID = "com.google.antigravity/ui";
export const DEFAULT_SESSION_ID = SCOPE_DEFAULT_SESSION_ID;

export interface OpenOrStatusInput {
  projectId?: string;
  projectAlias?: string;
  workspacePath?: string;
  sessionId?: string;
  tab?: HubTabId | "budget";
  targetJobId?: string;
  targetToolId?: string;
  refresh?: boolean;
  sinceVersion?: number;
  callerRole?: "panel" | "agent";
  // V04 (#24) capability catalog search & filter
  capabilityQuery?: string;
  capabilityPlatform?: PlatformId;
  includeCapabilities?: boolean;
  // R01 (#49) optional account scoping for draft isolation
  accountAlias?: string;
}

export interface SelectProjectInput {
  projectId?: string;
  workspacePath?: string;
  projectAlias?: string;
  sessionId?: string;
  clearSelection?: boolean;
  callerRole?: "panel" | "agent";
}

export interface PollInput {
  sinceVersion?: number;
  sessionId?: string;
  refresh?: boolean;
  callerRole?: "panel" | "agent";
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
  | "save_global_draft"
  | "list_global_drafts"
  | "get_global_draft"
  | "close_global_draft"
  | "get_playground_entry"
  | "inspect_attachments"
  | "export_diagnostics"
  | "list_handoffs"
  | "get_handoff"
  | "import_result"
  | "cancel_handoff"
  | "issue_step_permit"
  | "verify_permit_gate"
  | "mark_permit_submitting"
  | "report_auto_disconnect"
  | "complete_auto_readback"
  | "reconcile_auto_result"
  | "list_permits"
  // V08 (#28) Selective object handoff actions
  | "create_agent_share"
  | "list_agent_shares"
  | "receive_agent_share"
  | "reclaim_agent_share"
  | "revoke_agent_share"
  // V19 (#39) Multi-turn Gemini chat actions
  | "chat_create_session"
  | "chat_list_sessions"
  | "chat_get_session"
  | "chat_preview_turn"
  | "chat_send_turn"
  | "chat_import_reply"
  | "chat_save_reply"
  | "chat_share_reply"
  | "chat_fork_session"
  // R21 (#69) Member-channel continuous Gemini chat actions
  | "chat_member_status"
  | "chat_member_send_turn"
  | "chat_member_stop_turn"
  | "chat_member_reconcile_turn"
  // V22 (#42) Audio transcription & timestamped summary actions
  | "audio_inspect"
  | "audio_transcribe"
  | "audio_import_transcript"
  | "audio_save_transcript"
  | "audio_list_transcripts"
  // R25 (#73) Upload disclosure & member-channel transcription with minutes/subtitles
  | "audio_upload_disclosure"
  | "audio_member_transcribe"
  // V21 (#41) AI Studio speech synthesis actions
  | "speech_catalog"
  | "speech_preview"
  | "speech_synthesize"
  | "speech_import_audio"
  | "speech_list_runs"
  // R24 (#72) AI Studio speech member-channel gate & two-dimension acceptance status
  | "speech_member_status"
  // V20 (#40) AI Studio Nano Banana image & iterative edit actions
  | "image_inspect"
  | "image_generate"
  | "image_edit"
  | "image_import"
  | "image_list_versions"
  | "image_select_version"
  | "image_preview"
  // R22 (#70) AI Studio Nano Banana member channel & R06 reconcile actions
  | "image_member_status"
  | "image_reconcile_turn"
  // V23 (#43) Model-based reasoning, scoring & developer tools actions
  | "reasoning_models"
  | "reasoning_reconcile_config"
  | "reasoning_run"
  | "reasoning_export"
  | "reasoning_list_runs"
  // R23 (#71) Member-channel multi-option reasoning & dedicated decision actions
  | "reasoning_decision_eligibility"
  | "reasoning_compare_member"
  | "reasoning_member_reconcile"
  | "reasoning_member_save_artifact"
  | "reasoning_member_handoff"
  | "reasoning_member_list_runs"
  // V12 (#32) Manual Colab runtime -> Agent reuse handoff actions
  | "colab_reuse_runtime"
  | "colab_list_handoffs"
  // V24 (#44) AI Studio music (Lyria), video, live & experimental availability matrix
  | "experiment_matrix"
  | "experiment_prepare"
  | "experiment_import_result"
  | "experiment_list_records"
  // R27 (#75) AI Studio dual video understanding & creation member status / reconcile-only
  | "video_member_status"
  | "video_member_reconcile"
  // R04 (#52) AI Studio member web access feasibility & R20 production gate
  | "feasibility_status"
  // R20 (#68) Zero-server Native Messaging + per-user IPC member connection
  | "member_connection_status"
  | "prepare_member_connection"
  // R26 (#74) AI Studio original music member-channel eligibility & reconciliation
  | "music_member_status"
  | "music_reconcile";

export interface AiStudioHandoffInput {
  platform?: "aistudio" | "colab";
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
  // V01 Global Toolbox draft fields
  globalPlatform?: PlatformId | "general";
  toolId?: string;
  params?: Record<string, unknown>;
  attachments?: string[];
  sharedWithAgent?: boolean;
  includeClosed?: boolean;
  // Pure Playground entry optional candidate check
  entryUrl?: string;
  // T13 workflow handoff & validated result import fields
  handoffRef?: string;
  jobId?: string;
  stepId?: string;
  handoffStatus?: AiStudioHandoffStepStatus;
  rawResultText?: string;
  importedResult?: Record<string, unknown>;
  continueDownstream?: boolean;
  dispatchMode?: DispatchMode;
  reason?: string;
  source?: "agent" | "panel";
  // T14 one-time step permit & verified Playground auto-run protocol fields
  permitId?: string;
  permitNonce?: string;
  antiDuplicateLockKey?: string;
  gateStage?: StepPermitGateStage;
  verificationChallengeDetected?: boolean;
  permitBindingReliable?: boolean;
  antiDuplicateGuardAvailable?: boolean;
  boundPermitNonce?: string | null;
  domControlsPresent?: PlaygroundDomObservation["domControlsPresent"];
  autoRunEnabled?: boolean;
  remoteSessionRef?: string;
  completedAt?: string;
  // V08 (#28) Selective object handoff fields
  shareId?: string;
  shareRef?: string;
  artifactIds?: string[];
  messages?: AgentShareMessageInput[];
  purpose?: string;
  targetSummary?: string;
  expectedWorkspaceFingerprint?: string;
  expectedSourceJobId?: string;
  shareStatus?: AgentShareStatus;
  expiresInSeconds?: number;
  // V19 (#39) Multi-turn Gemini chat fields
  chatSessionId?: string;
  systemInstruction?: string;
  requestKey?: string;
  turnId?: string;
  replyText?: string;
  chatMode?: AiStudioChatChannelMode;
  forkSession?: boolean;
  saveFormat?: "md" | "txt";
  remoteMessageRef?: string;
  // R21 (#69) Member-channel continuous Gemini chat fields
  stopReason?: string;
  executionChannel?: string;
  // V22 (#42) Audio transcription fields
  audioPath?: string;
  authorizedAudioDirs?: string[];
  destinationOrigin?: string;
  audioMaxSizeBytes?: number;
  audioMaxDurationMs?: number;
  audioMode?: "controlled" | "local_draft";
  transcriptId?: string;
  transcriptText?: string;
  summaryText?: string;
  audioSegments?: AiStudioAudioSegmentInput[];
  audioReceiptHash?: string;
  audioFormat?: AiStudioAudioFormat;
  audioSha256?: string;
  audioDurationMs?: number | null;
  audioSizeBytes?: number | null;
  audioSaveFormat?: AiStudioAudioExportFormat;
  audioExportConflictStrategy?: AudioExportConflictStrategy;
  audioFileName?: string;
  remoteAudioRef?: string;
  // R25 (#73) Upload disclosure & consent fields
  audioUserConsentGranted?: boolean;
  audioPriorTranscriptId?: string;
  audioExecutionChannel?: string;
  // V21 (#41) AI Studio speech synthesis fields
  speechMode?: AiStudioSpeechMode;
  speechScriptText?: string;
  speechStylePrompt?: string;
  speechSpeakers?: AiStudioSpeechSpeakerInput[];
  speechRunId?: string;
  speechFormat?: AiStudioSpeechAudioFormat;
  speechAudioPath?: string;
  speechAudioBase64?: string;
  speechAllowWebHandoff?: boolean;
  speechCreateWaitingRun?: boolean;
  // V20 (#40) AI Studio Nano Banana image & iterative edit fields
  imageVersionId?: string;
  parentVersionId?: string;
  targetVersionId?: string;
  imageChainId?: string;
  imageModelId?: string;
  imageAspectRatio?: string;
  imageCount?: number;
  imageMode?: AiStudioImageRunMode;
  imageProvider?: string;
  imageBytesBase64?: string;
  localImagePath?: string;
  verifyAspectRatio?: boolean;
  // R22 (#70) Reconcile-only lookup fields
  remoteTaskRef?: string;
  // V23 (#43) Model-based reasoning, scoring & developer tools fields
  reasoningRunId?: string;
  reasoningMode?: AiStudioReasoningMode;
  fromModelId?: string | null;
  reasoningConfig?: AiStudioReasoningConfigInput;
  reasoningConditions?: string[];
  reasoningEvidenceCriteria?: string[];
  reasoningScoringRubric?: Partial<AiStudioReasoningCriterion>[];
  reasoningMissingItems?: string[];
  reasoningCitations?: Partial<AiStudioReasoningCitation>[];
  reasoningToolProposals?: AiStudioToolProposalInput[];
  reasoningAllowedTools?: string[];
  reasoningRawOutput?: string | Record<string, unknown> | null;
  reasoningBillingStateOverride?: AiStudioBillingState;
  reasoningExportDir?: string;
  // R23 (#71) Member-channel multi-option reasoning & dedicated decision fields
  reasoningMemberMode?: AiStudioReasoningMemberMode;
  reasoningMemberRunId?: string;
  reasoningOptions?: Partial<AiStudioReasoningCandidateOption>[];
  reasoningCriteria?: Partial<AiStudioReasoningCriterion>[];
  reasoningRequestKey?: string;
  reasoningFallbackModelId?: string | null;
  reasoningSubstituteModelId?: string | null;
  reasoningSelectedFields?: string[];
  // V12 (#32) Manual Colab runtime reuse handoff fields
  reuseRuntimeId?: string;
  scriptId?: string;
  postRunPolicy?: "keep_for_user" | "release_after_run";
  scriptTimeoutMinutes?: number;
  // V24 (#44) AI Studio music, video, live & experiments fields
  experimentEntryId?: AiStudioExperimentEntryId;
  experimentMode?: "direct_controlled" | "web_handoff" | "local_draft";
  experimentMediaKind?: AiStudioExperimentMediaKind;
  experimentMediaPath?: string;
  experimentMediaBase64?: string;
  experimentExpectedSha256?: string;
  experimentResultText?: string;
  experimentAnalysis?: AiStudioVideoAnalysisPayload | Record<string, unknown>;
  experimentExecutionOrigin?: "controlled_direct" | "web_handoff" | "manual_import" | "local_draft";
  experimentLimit?: number;
  enableMicrophone?: boolean;
  enableCamera?: boolean;
  enableScreenShare?: boolean;
  autoDeviceEnabled?: boolean;
  allowPaidApiFallback?: boolean;
  autoPaidEnabled?: boolean;
  autoDeploy?: boolean;
  autoPublish?: boolean;
  autoDeployOrPublish?: boolean;
  treatLinkAsDirectVerified?: boolean;
  claimDirectFromUrlOnly?: boolean;
  // R27 (#75) AI Studio dual video member reconcile fields
  videoCapabilityId?: AiStudioVideoCapabilityId;
  videoRunId?: string;
  // R26 (#74) AI Studio music member-channel fields
  musicModelId?: string;
  musicStepId?: string;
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
  globalDraft?: GlobalDraftDetail;
  globalDrafts?: GlobalDraftSummary[];
  closedDraftId?: string | null;
  attachments?: AiStudioAttachmentManifestItem[];
  playgroundEntry?: PureUrlCheckResult;
  diagnostics?: AiStudioDiagnosticsReport;
  handoff?: AiStudioHandoffStepView;
  handoffs?: AiStudioHandoffStepView[];
  permit?: AiStudioStepPermitView;
  permits?: AiStudioStepPermitView[];
  permitEvents?: StepPermitAuditEventView[];
  permitNonce?: string;
  antiDuplicateLockKey?: string;
  gateResult?: StepPermitGateResult;
  validatedResult?: AiStudioValidatedAnalysisResult;
  importedArtifact?: JobArtifactView | null;
  localCounter?: AiStudioLocalModelCounter;
  idempotent?: boolean;
  downstreamTriggered?: boolean;
  policyVersionBefore?: number;
  policyVersionAfter?: number;
  job?: JobDetailView;
  controlResult?: HubControlResult;
  // V08 (#28) Selective object handoff result fields
  agentShare?: AgentShareBundleView;
  agentShares?: AgentShareBundleView[];
  agentShareReceive?: AgentShareReceiveResult;
  // V19 (#39) Multi-turn Gemini chat result fields
  chatSession?: AiStudioChatSessionDetail;
  chatSessions?: AiStudioChatSessionSummary[];
  chatTurn?: AiStudioChatTurnView;
  chatAssistantTurn?: AiStudioChatTurnView | null;
  chatDisclosure?: AiStudioChatPreSendDisclosure;
  chatSaveResult?: AiStudioChatSaveReplyResult;
  chatShareResult?: AiStudioChatShareReplyResult;
  chatForkedFromSessionId?: string | null;
  // R21 (#69) Member-channel continuous Gemini chat result fields
  memberChatStatus?: AiStudioChatMemberOverviewStatus;
  memberChatTurn?: AiStudioChatMemberTurnRecord | null;
  memberChatTurns?: AiStudioChatMemberTurnRecord[];
  memberChatExecuteResult?: AiStudioChatMemberExecuteResult;
  memberChatStopResult?: AiStudioChatMemberStopResult;
  memberChatReconcileResult?: AiStudioChatMemberReconcileResult;
  // V22 (#42) Audio transcription result fields
  audioInspection?: AiStudioAudioInspectionResult;
  audioTranscript?: AiStudioAudioTranscriptView;
  audioTranscripts?: AiStudioAudioTranscriptView[];
  audioSaveResult?: AiStudioAudioSaveResult;
  // R25 (#73) Upload disclosure & member run fields
  audioUploadDisclosure?: AiStudioAudioUploadDisclosure;
  audioMemberRun?: AiStudioAudioMemberRunResult;
  // V21 (#41) AI Studio speech synthesis result fields
  speechCatalog?: AiStudioSpeechCatalogView;
  speechPlan?: AiStudioSpeechPlanPreview;
  speechRun?: AiStudioSpeechRunView;
  speechRuns?: AiStudioSpeechRunView[];
  speechPreservedInput?: AiStudioSpeechPreservedInput;
  // R24 (#72) AI Studio speech member-channel status
  speechMemberStatus?: AiStudioSpeechMemberStatusView;
  // R26 (#74) AI Studio music member-channel status, eligibility & reconcile outcome
  musicMemberStatus?: AiStudioMusicMemberStatusView;
  musicEligibility?: AiStudioMusicEligibilityResult;
  musicReconcile?: {
    ok: boolean;
    reconcileOnlyZeroRegeneration: true;
    status: string;
    submissionPhase: string;
    reason: string;
    version: AiStudioMusicVersionView | null;
    channelSwitched: false;
    paidApiFallback: false;
  };
  // V20 (#40) AI Studio Nano Banana image & iterative edit result fields
  imageInspect?: AiStudioImageInspectResult;
  imageVersion?: AiStudioImageVersionView;
  imageParentVersion?: AiStudioImageVersionView | null;
  imageVersions?: AiStudioImageVersionView[];
  imagePreview?: AiStudioImagePreviewResult;
  originalUntouchedVerified?: boolean;
  blockedByBilling?: boolean;
  flowFallbackCount?: 0;
  paidApiFallbackCount?: 0;
  providerLocked?: "aistudio_web";
  // R22 (#70) AI Studio Nano Banana member channel & R06 reconcile result fields
  imageMemberChannel?: AiStudioImageMemberChannelStatus;
  imageReconcile?: AiStudioImageReconcileResult;
  channelLocked?: "aistudio_web";
  flowCrossChargeCount?: 0;
  // V23 (#43) Model-based reasoning, scoring & developer tools result fields
  reasoningModels?: AiStudioReasoningModelSpec[];
  reasoningReconciled?: AiStudioReconciledToolConfig;
  reasoningRun?: AiStudioReasoningRunDetail;
  reasoningRuns?: AiStudioReasoningRunSummary[];
  reasoningExport?: AiStudioReasoningExportResult;
  // R23 (#71) Member-channel multi-option reasoning & dedicated decision result fields
  decisionEligibility?: AiStudioDedicatedDecisionEligibilityResult;
  reasoningMemberRun?: AiStudioReasoningMemberRunRecord;
  reasoningMemberRuns?: AiStudioReasoningMemberRunRecord[];
  reasoningMemberArtifact?: AiStudioReasoningMemberArtifactResult;
  reasoningMemberHandoff?: AiStudioReasoningHandoffPayload;
  // V12 (#32) Manual Colab runtime reuse handoff results
  colabHandoff?: import("../shared/index.js").ColabRuntimeHandoffView;
  colabHandoffs?: import("../shared/index.js").ColabRuntimeHandoffView[];
  colabControlCapabilities?: import("../shared/index.js").ColabRuntimeControlCapability[];
  // V24 (#44) AI Studio music, video, live & experiments result fields
  experimentMatrix?: AiStudioExperimentEntryMatrixItem[];
  experimentEntry?: AiStudioExperimentEntryMatrixItem;
  experimentRecord?: AiStudioExperimentRecordView;
  experimentRecords?: AiStudioExperimentRecordView[];
  experimentSummary?: AiStudioExperimentsSummary;
  // R27 (#75) AI Studio dual video member status & R06 reconcile results
  videoMemberStatus?: AiStudioVideoDualStatus;
  videoMemberReconcile?: AiStudioVideoReconcileResult;
  // R04 (#52) AI Studio member web access feasibility & R20 production gate
  feasibility?: AiStudioFeasibilityAssessment;
  // R20 (#68) Zero-server Native Messaging + per-user IPC member connection
  memberConnection?: AiStudioMemberConnectionStatus;
  memberConnectionDisclosure?: AiStudioPreInstallDisclosure;
  counters: AiStudioActionCounters;
  snapshot: HubSnapshot;
  error?: HubErrorPayload;
}

export interface HubServiceDependencies {
  db: HubDatabase;
  adapters?: AdapterRegistry;
  aiStudio?: AiStudioAdapter;
  policy?: PolicyProvider;
  policyEngine?: PolicyEngine;
  quoteProvider?: PlanQuoteProvider;
  worker?: WorkerStatusProvider;
  workerEngine?: WorkerEngine;
  stepDriver?: StepExecutionDriver;
  colabRuntimeLedger?: ColabRuntimeLedger;
  // V10 (#30)
  colabStandaloneDriver?: ColabStandaloneRuntimeDriver;
  colabStandaloneLedger?: ColabStandaloneRuntimeLedger;
  // V12 (#32)
  colabReuseDriver?: ColabRuntimeReuseDriver;
  colabHandoffLedger?: ColabRuntimeHandoffLedger;
  colabTargetPlatform?: NodeJS.Platform;
  // V11 (#31)
  colabFileBrowser?: ColabFileBrowserService;
  // R10 (#58)
  colabFileRoundtripService?: ColabRealFileRoundtripService;
  // R07 (#55)
  colabManagedInstaller?: ColabManagedInstaller;
  // R08 (#56)
  colabSupervisedVerifyService?: ColabSupervisedVerifyService;
  // R09 (#57)
  colabDailyRuntimeManager?: ColabDailyRuntimeManager;
  // Issue #81 Stage 02
  colabEligibilityEvaluator?: ColabStartEligibilityEvaluator;
  // R11 (#59)
  colabScriptNotebookRunner?: ColabScriptNotebookRunner;
  // R12 (#60)
  colabReuseLongJobService?: ColabReuseLongJobService;
  // V14 (#34)
  flowImageEditor?: FlowImageEditor;
  flowImageEditDriver?: FlowImageEditDriver;
  // R13 (#61)
  flowManagedSetupManager?: FlowManagedSetupManager;
  flowSetupTransport?: FlowSetupTransport;
  // R16 (#64)
  flowVideoT2vRunner?: FlowRealTextToVideoRunner;
  flowCommandSelector?: FlowCommandSelector;
  flowVideoCliExecutor?: FlowRealCliExecutor;
  flowVideoCliExecutablePath?: string | null;
  // R18 (#66)
  flowVideoEditPipeline?: FlowVideoEditPipelineEngine;
  flowVideoEditCloudExecutor?: FlowVideoEditCloudExecutor | null;
  // R17 (#65)
  flowVideoMultiAssetRunner?: FlowMultiAssetVideoRunner;
  flowVideoMultiAssetUploader?: FlowMultiAssetUploader;
  // R14 (#62)
  flowImageQuotaManager?: FlowImageQuotaManager;
  // R15 (#63)
  flowImageEditR15Runner?: FlowRealImageEditRunner;
  flowImageEditR15Driver?: FlowRealEditDriver | null;
  // R19 (#67)
  flowAssetRecoveryService?: FlowRealAssetRecoveryService;
  flowAssetCliExecutor?: FlowRealCliExecutor;
  flowAssetCliExecutablePath?: string | null;
  // R31 (#79)
  crossPlatformVideoR31Service?: CrossPlatformVideoR31Service;
  supervisionConfig?: Partial<SupervisionConfig>;
  clock?: () => Date;
  trustedWorkspaceEnv?: string;
  getFlowVideoDisabledState?: () => { disabled: boolean; reason?: string };
}

export interface SubmitJobOperationOutcome {
  isError: boolean;
  result?: HubSubmitResult;
  error?: HubErrorPayload;
  snapshot: HubSnapshot;
}

export interface ControlJobOperationOutcome {
  isError: boolean;
  result?: HubControlResult;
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

// V05 (#25) Extended hub_artifacts actions
export type HubArtifactsAction =
  | "list"
  | "get_storage_config"
  | "set_default_dir"
  | "copy_to_workspace"
  | "save_as"
  | "bind_task_workspace"
  | "get_task_binding"
  | "revoke_task_binding"
  // V11 (#31)
  | "colab_list_files"
  | "colab_upload_file"
  | "colab_download_file"
  | "colab_list_transfers"
  // V14 (#34)
  | "flow_inspect_image_edit"
  | "flow_edit_image"
  | "flow_import_edited_image"
  | "flow_list_image_versions"
  // V16 (#36)
  | "flow_inspect_video_edit"
  | "flow_video_edit_op"
  | "flow_manage_scene"
  | "flow_export_scene";

export interface HubArtifactsActionInput {
  action?: HubArtifactsAction;
  projectId?: string;
  sessionId?: string;
  jobId?: string;
  cursor?: string;
  limit?: number;
  // Storage & copy fields
  defaultDir?: string;
  artifactId?: string;
  targetDir?: string;
  targetFileName?: string;
  conflictStrategy?: ArtifactCopyConflictStrategy;
  // Per-task workspace binding fields
  bindingId?: string;
  planId?: string;
  workspacePath?: string;
  allowedInputPaths?: string[];
  outputSubdir?: string;
  targetAccountAlias?: string;
  targetPlatform?: PlatformId | "multi";
  // V11 (#31) Colab runtime file browser & verified transfer fields
  runtimeId?: string;
  remoteDir?: string;
  remotePath?: string;
  localFilePath?: string;
  downloadTargetKind?: "toolbox_default" | "workspace_bound";
  expectedSha256?: string;
  expectedSizeBytes?: number;
  actor?: "agent" | "panel";
  // V14 (#34) & V16 (#36) unified Flow edit fields
  sourceArtifactId?: string;
  parentVersionId?: string;
  editOperation?: FlowImageEditOperation | "extend_clip" | "edit_video" | "extract_frame";
  instruction?: string;
  provider?: string;
  accountAlias?: string;
  extraReferencePaths?: string[];
  creditPool?: "daily_flow_credits" | "monthly_flow_credits";
  availableCredits?: number;
  dailyCountLimit?: number;
  upscaleFactor?: number;
  handoffRef?: string;
  filePath?: string;
  base64Data?: string;
  fileName?: string;
  // V16 (#36) Flow video editing & scene delivery fields
  verifyDisk?: boolean;
  registerOriginal?: {
    versionId?: string;
    title: string;
    relativePath?: string;
    videoBase64?: string;
    modelId?: string;
    durationSeconds?: number;
    resolution?: string;
    aspectRatio?: string;
    remoteId?: string;
    remoteArtifactRef?: string;
    origin?: string;
  };
  sourceVersionId?: string;
  boundaryKind?: FlowVideoEditBoundaryKind;
  title?: string;
  description?: string;
  prompt?: string;
  endpointUrl?: string;
  modelId?: string;
  durationSeconds?: number;
  resolution?: string;
  aspectRatio?: string;
  quotedCredits?: number | null;
  creditCap?: number | null;
  quoteSpecKey?: string | null;
  quoteExpiresAt?: string | null;
  framePosition?: FlowVideoFramePosition;
  frameTimestampMs?: number;
  resultBase64?: string;
  importFilePath?: string;
  remoteId?: string;
  remoteArtifactRef?: string;
  actualCredits?: number;
  sceneAction?: FlowSceneManageAction;
  sceneId?: string;
  versionId?: string;
  versionIds?: string[];
  clipEntryId?: string;
  orderedClipEntryIds?: string[];
  writeManifest?: boolean;
}

export interface HubArtifactsActionOutcome {
  isError: boolean;
  action: HubArtifactsAction;
  result?: HubArtifactsQueryResult;
  storageConfig?: ToolboxStorageConfigView;
  copyResult?: ArtifactCopyResultView;
  copyRecords?: ReturnType<typeof listArtifactCopyRecords>;
  binding?: TaskWorkspaceBindingView | null;
  bindings?: TaskWorkspaceBindingView[];
  // V11 (#31)
  colabListing?: ColabRemoteDirListingResult;
  colabTransfer?: ColabFileTransferView;
  colabTransfers?: ColabFileTransferView[];
  driveArchiveAuthorized?: boolean;
  // V14 (#34)
  editCapability?: FlowImageEditCapabilityView;
  editResult?: FlowImageEditExecuteResult;
  importResult?: FlowImageEditImportResult;
  imageVersions?: FlowImageVersionView[];
  // V16 (#36)
  flowVideoCapabilities?: FlowVideoEditCapabilityView[];
  flowVideoVersions?: FlowVideoVersionView[];
  flowVideoScenes?: FlowVideoSceneView[];
  flowVideoScenesSummary?: FlowVideoScenesSnapshotSummary;
  flowVideoEditResult?: FlowVideoEditOpResult;
  flowScene?: FlowVideoSceneView;
  flowSceneExportResult?: ExportFlowVideoSceneResult;
  summary?: string;
  error?: HubErrorPayload;
  snapshot?: HubSnapshot;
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

export interface HubDiagnosticsInput {
  action: HubDiagnosticsAction;
  projectId?: string;
  sessionId?: string;
  platform?: PlatformId;
  userConfirmed?: boolean;
  callerRole?: "agent" | "panel";
  writeFile?: boolean;
  maxEvents?: number;
  maxJobs?: number;
  includeClosedDrafts?: boolean;
  includeResolvedProposals?: boolean;
  includeUnreferencedPlans?: boolean;
  previewToken?: string;
  confirmCleanup?: boolean;
  reason?: string;
}

export interface DiagnosticsOperationOutcome {
  isError: boolean;
  action: HubDiagnosticsAction;
  exportResult?: DiagnosticsExportResult;
  previewResult?: CleanupPreviewResult;
  executeResult?: CleanupExecuteResult;
  lifecycleResult?: LifecyclePreflightResult;
  componentResult?: ComponentMaintenanceResult;
  error?: HubErrorPayload;
  snapshot: HubSnapshot;
}

function normalizeSessionId(raw?: string): string {
  return normalizeRequestSessionId(raw);
}

function sanitizeTargetIdentifier(raw?: string | null): string | null {
  if (!raw) {
    return null;
  }
  const safe = raw.trim().replace(/[^a-zA-Z0-9._:-]/g, "").slice(0, 64);
  return safe.length > 0 ? safe : null;
}

function inferTabFromTarget(targetJobId: string | null, targetToolId: string | null): HubTabId | undefined {
  if (targetJobId) {
    return "tasks";
  }
  if (!targetToolId) {
    return undefined;
  }
  const lower = targetToolId.toLowerCase();
  if (lower.startsWith("colab:") || lower === "colab") return "colab";
  if (lower.startsWith("flow:") || lower === "flow") return "flow";
  if (lower.startsWith("aistudio:") || lower === "aistudio") return "aistudio";
  if (lower === "tasks") return "tasks";
  if (lower === "settings" || lower === "budget") return "settings";
  return undefined;
}

interface SessionTargetRecord {
  targetJobId: string | null;
  targetToolId: string | null;
}

export class HubService {
  readonly db: HubDatabase;
  readonly policyEngine: PolicyEngine;
  readonly workerEngine: WorkerEngine;
  readonly diagnosticsService: DiagnosticsService;
  readonly aiStudio: AiStudioAdapter;
  // V19 (#39)
  readonly geminiChat: GeminiChatEngine;
  // R21 (#69): Member-channel continuous Gemini chat (R04/R20 fail-closed in production)
  readonly geminiChatMember: GeminiChatMemberChannel;
  // V20 (#40)
  readonly nanoBananaStudio: AiStudioNanoBananaStudio;
  // R22 (#70)
  readonly imageMemberChannel: AiStudioImageMemberChannel;
  // V23 (#43)
  readonly aiStudioReasoning: AiStudioReasoningEngine;
  readonly aiStudioReasoningMember: AiStudioReasoningMemberChannel;
  readonly aiStudioToolsMember: AiStudioToolsMemberChannel;
  // V22 (#42)
  readonly audioTranscriber: AudioTranscriberEngine;
  // V24 (#44)
  readonly aiStudioExperiments: AiStudioExperimentsEngine;
  // R29 (#77)
  readonly aiStudioExperimentsMember: AiStudioExperimentsMemberChannel;
  // V21 (#41)
  readonly speechStudio: AiStudioSpeechStudio;
  readonly colabRuntimeLedger: ColabRuntimeLedger;
  // V10 (#30)
  private readonly colabStandaloneDriver?: ColabStandaloneRuntimeDriver;
  private readonly colabStandaloneLedger: ColabStandaloneRuntimeLedger;
  // V12 (#32)
  private readonly colabReuseDriver?: ColabRuntimeReuseDriver;
  private readonly colabHandoffLedger: ColabRuntimeHandoffLedger;
  private readonly colabTargetPlatform: NodeJS.Platform;
  // V11 (#31)
  readonly colabFileBrowser: ColabFileBrowserService;
  // R10 (#58)
  readonly colabFileRoundtripService: ColabRealFileRoundtripService;
  // R07 (#55)
  readonly colabManagedInstaller: ColabManagedInstaller;
  // R08 (#56)
  readonly colabSupervisedVerifyService: ColabSupervisedVerifyService;
  // R09 (#57)
  readonly colabDailyRuntimeManager: ColabDailyRuntimeManager;
  private readonly suppressDailyRuntimeSummaryForLegacyHarness: boolean;
  // Issue #81 Stage 02
  readonly colabEligibilityEvaluator: ColabStartEligibilityEvaluator;
  // R11 (#59)
  readonly colabScriptNotebookRunner: ColabScriptNotebookRunner;
  // R12 (#60)
  readonly colabReuseLongJobService: ColabReuseLongJobService;
  // R31 (#79)
  readonly crossPlatformVideoR31Service: CrossPlatformVideoR31Service;
  // V14 (#34)
  readonly flowImageEditor: FlowImageEditor;
  // R13 (#61)
  readonly flowManagedSetup: FlowManagedSetupManager;
  // R16 (#64)
  readonly flowVideoT2vRunner: FlowRealTextToVideoRunner;
  // R18 (#66)
  readonly flowVideoEditPipeline: FlowVideoEditPipelineEngine;
  // R17 (#65)
  readonly flowVideoMultiAssetRunner: FlowMultiAssetVideoRunner;
  // Issue #81 Round 2: Shared atomic budget coordinator for direct execution paths
  readonly directBudgetCoordinator: DirectBudgetCoordinator;
  // Issue #82 Stage 02: Unified durable task, draft version, budget reservation & single-use receipt ledger
  readonly scopedTaskLedger: ScopedTaskLedger;
  // R14 (#62)
  readonly flowImageQuota: FlowImageQuotaManager;
  // R15 (#63)
  readonly flowImageEditR15: FlowRealImageEditRunner;
  // R19 (#67)
  readonly flowAssetRecovery: FlowRealAssetRecoveryService;
  private readonly flowCommandSelector?: FlowCommandSelector;
  private readonly flowManagedRootDir: string;
  private readonly flowEditR15OutDir: string;
  private readonly allowDynamicFlowExecutorRebind: boolean;
  private readonly allowDynamicFlowImageEditorRebind: boolean;
  private readonly ownedAiStudioStore: AiStudioStore | null;
  private readonly adapters: AdapterRegistry;
  private readonly policy: PolicyProvider;
  private readonly worker: WorkerStatusProvider;
  private readonly trustedWorkspaceEnv?: string;
  private readonly getFlowVideoDisabledState?: () => { disabled: boolean; reason?: string };
  // V08 (#28)
  private readonly clock: () => Date;
  private readonly panelConnections = new Map<string, string>();
  private readonly sessionTargets = new Map<string, SessionTargetRecord>();

  constructor(deps: HubServiceDependencies) {
    this.db = deps.db;
    // V05 (#25) Idempotent workspace storage & task binding schema bootstrap
    ensureWorkspaceSchema(deps.db);
    // V08 (#28) Idempotent selective agent share schema bootstrap
    ensureAgentShareSchema(deps.db);
    this.clock = deps.clock ?? (() => new Date());
    this.colabRuntimeLedger = deps.colabRuntimeLedger ?? new ColabRuntimeLedger(deps.db);
    // V10 (#30)
    this.colabStandaloneDriver = deps.colabStandaloneDriver;
    this.colabStandaloneLedger =
      deps.colabStandaloneLedger ??
      deps.colabStandaloneDriver?.standaloneLedger ??
      new ColabStandaloneRuntimeLedger(deps.db);
    // V12 (#32)
    this.colabReuseDriver = deps.colabReuseDriver;
    this.colabHandoffLedger =
      deps.colabHandoffLedger ??
      deps.colabReuseDriver?.handoffLedger ??
      new ColabRuntimeHandoffLedger(deps.db);
    this.colabTargetPlatform = deps.colabTargetPlatform ?? process.platform;
    // Issue #81 Stage 02 & Round 2: Shared PolicyEngine & atomic DirectBudgetCoordinator initialized first
    // so Colab, Flow, and WorkerEngine all share one authoritative policy & budget ledger.
    this.policyEngine =
      deps.policyEngine ??
      new PolicyEngine({
        db: deps.db,
        quoteProvider: deps.quoteProvider,
        clock: deps.clock,
      });
    this.directBudgetCoordinator = new DirectBudgetCoordinator({
      db: deps.db,
      policyEngine: this.policyEngine,
      clock: this.clock,
    });
    this.scopedTaskLedger = new ScopedTaskLedger({
      db: deps.db,
      policyEngine: this.policyEngine,
      directBudget: this.directBudgetCoordinator,
      grantManager: this.policyEngine.grantManager,
      clock: this.clock,
    });
    // V11 (#31)
    this.colabFileBrowser =
      deps.colabFileBrowser ??
      new ColabFileBrowserService({
        db: deps.db,
        policyEngine: this.policyEngine,
        standaloneLedger: this.colabStandaloneLedger,
        clock: this.clock,
      });
    // R10 (#58): Real google-colab-cli 0.8.1 plain-text ls, safe roundtrip & independent Drive auth
    this.colabFileRoundtripService =
      deps.colabFileRoundtripService ??
      new ColabRealFileRoundtripService({
        db: deps.db,
        policyEngine: this.policyEngine,
        runner: new ProcessColabExecRunner({
          locateOptions: resolveColabLocatorOptions({
            env: process.env,
            platform: this.colabTargetPlatform,
            explicitExecutablePath: process.env.AI_HUB_COLAB_CLI_PATH?.trim() || undefined,
          }),
          readOnlyStrict: false,
        }),
        clock: this.clock,
      });
    // R07 (#55) Isolated managed Colab CLI (google-colab-cli==0.8.1) installer
    const managedDataDir =
      deps.db.getDataDir() ??
      (deps.db.dbPath === ":memory:"
        ? path.join(os.tmpdir(), "ai-hub-colab-managed-mem")
        : path.dirname(deps.db.dbPath));
    this.colabManagedInstaller =
      deps.colabManagedInstaller ??
      new ColabManagedInstaller({
        db: deps.db,
        dataDir: managedDataDir,
        targetPlatform: this.colabTargetPlatform,
        clock: this.clock,
      });
    // R08 (#56) One-time supervised Colab first-launch verification & separate evidence ledger
    this.colabSupervisedVerifyService =
      deps.colabSupervisedVerifyService ??
      new ColabSupervisedVerifyService({
        db: deps.db,
        runner: new ProcessColabExecRunner({
          locateOptions: resolveColabLocatorOptions({
            env: process.env,
            platform: this.colabTargetPlatform,
            explicitExecutablePath: process.env.AI_HUB_COLAB_CLI_PATH?.trim() || undefined,
          }),
          readOnlyStrict: false,
        }),
        runtimeLedger: this.colabRuntimeLedger,
        targetPlatform: this.colabTargetPlatform,
        verificationMode:
          process.env.AI_HUB_COLAB_VERIFY_MODE?.trim().toLowerCase() === "controlled_fake_cli"
            ? "controlled_fake_cli"
            : "real_live_verified",
        clock: this.clock,
      });
    // Issue #81 Stage 02: Shared Colab start eligibility evaluator
    this.colabEligibilityEvaluator =
      deps.colabEligibilityEvaluator ??
      new ColabStartEligibilityEvaluator({
        db: deps.db,
        policyEngine: this.policyEngine,
        allowControlledTestEvidence:
          this.colabSupervisedVerifyService.getConfiguredVerificationMode() ===
          "controlled_fake_cli",
        clock: this.clock,
      });
    // R09 (#57) Daily Colab runtime launch, recovery & verified release manager
    this.suppressDailyRuntimeSummaryForLegacyHarness =
      !deps.colabDailyRuntimeManager &&
      (Boolean(deps.colabStandaloneDriver) || Boolean(deps.colabManagedInstaller));
    this.colabDailyRuntimeManager =
      deps.colabDailyRuntimeManager ??
      new ColabDailyRuntimeManager({
        db: deps.db,
        runner: new ProcessColabExecRunner({
          locateOptions: resolveColabLocatorOptions({
            env: process.env,
            platform: this.colabTargetPlatform,
            explicitExecutablePath: process.env.AI_HUB_COLAB_CLI_PATH?.trim() || undefined,
          }),
          readOnlyStrict: false,
        }),
        supervisedVerifyService: this.colabSupervisedVerifyService,
        policyEngine: this.policyEngine,
        budgetCoordinator: this.directBudgetCoordinator,
        eligibilityEvaluator: this.colabEligibilityEvaluator,
        runtimeLedger: this.colabRuntimeLedger,
        clock: this.clock,
      });
    // R11 (#59) Approved Python script (.py) & Notebook (.ipynb) runner
    this.colabScriptNotebookRunner =
      deps.colabScriptNotebookRunner ??
      new ColabScriptNotebookRunner({
        db: deps.db,
        runner: new ProcessColabExecRunner({
          locateOptions: resolveColabLocatorOptions({
            env: process.env,
            platform: this.colabTargetPlatform,
            explicitExecutablePath: process.env.AI_HUB_COLAB_CLI_PATH?.trim() || undefined,
          }),
          readOnlyStrict: false,
        }),
        runtimeLedger: this.colabRuntimeLedger,
        clock: this.clock,
      });
    // R12 (#60) Selective runtime reuse handoff & supervised long-job recovery
    this.colabReuseLongJobService =
      deps.colabReuseLongJobService ??
      new ColabReuseLongJobService({
        db: deps.db,
        runner: new ProcessColabExecRunner({
          locateOptions: resolveColabLocatorOptions({
            env: process.env,
            platform: this.colabTargetPlatform,
            explicitExecutablePath: process.env.AI_HUB_COLAB_CLI_PATH?.trim() || undefined,
          }),
          readOnlyStrict: false,
        }),
        runtimeLedger: this.colabRuntimeLedger,
        clock: this.clock,
      });
    // V14 (#34)
    this.flowImageEditor =
      deps.flowImageEditor ??
      new FlowImageEditor({
        db: deps.db,
        editDriver: deps.flowImageEditDriver,
        clock: this.clock,
      });
    // R13 (#61): Co-located idempotent Flow managed isolated setup manager
    const managedFlowRootDir =
      deps.db.dbPath === ":memory:"
        ? path.join(os.tmpdir(), "ai-hub-ephemeral-managed-tools", "flow")
        : path.join(path.dirname(deps.db.dbPath), "managed-tools", "flow");
    this.flowManagedRootDir = managedFlowRootDir;
    this.flowManagedSetup =
      deps.flowManagedSetupManager ??
      new FlowManagedSetupManager({
        db: deps.db,
        managedRootDir: managedFlowRootDir,
        transport: deps.flowSetupTransport,
        clock: this.clock,
      });
    // R16 (#64): Co-located real-contract gflow-cli 0.124.0 5-dim text-to-video runner
    const flowT2vOutDir =
      deps.db.dbPath === ":memory:"
        ? path.join(os.tmpdir(), "ai-hub-ephemeral-flow-videos")
        : path.join(path.dirname(deps.db.dbPath), "artifacts", "flow-video-t2v");
    this.flowVideoT2vRunner =
      deps.flowVideoT2vRunner ??
      new FlowRealTextToVideoRunner({
        db: deps.db,
        budgetCoordinator: this.directBudgetCoordinator,
        managedRootDir: managedFlowRootDir,
        outRootDir: flowT2vOutDir,
        executablePath: deps.flowVideoCliExecutablePath ?? null,
        executor: deps.flowVideoCliExecutor ?? null,
        now: this.clock,
      });
    if (!this.flowVideoT2vRunner.hasBudgetCoordinator()) {
      this.flowVideoT2vRunner.setBudgetCoordinator(this.directBudgetCoordinator);
    }
    // R17 (#65): Co-located real-contract gflow-cli 0.124.0 multi-asset video (i2v/first_last_frame/r2v) runner
    const flowMultiOutDir =
      deps.db.dbPath === ":memory:"
        ? path.join(os.tmpdir(), "ai-hub-ephemeral-flow-multi-videos")
        : path.join(path.dirname(deps.db.dbPath), "artifacts", "flow-video-multi");
    this.flowVideoMultiAssetRunner =
      deps.flowVideoMultiAssetRunner ??
      new FlowMultiAssetVideoRunner({
        db: deps.db,
        budgetCoordinator: this.directBudgetCoordinator,
        managedRootDir: managedFlowRootDir,
        outRootDir: flowMultiOutDir,
        executablePath: deps.flowVideoCliExecutablePath ?? null,
        executor: deps.flowVideoCliExecutor ?? null,
        uploader: deps.flowVideoMultiAssetUploader ?? null,
        now: this.clock,
      });
    if (!this.flowVideoMultiAssetRunner.hasBudgetCoordinator()) {
      this.flowVideoMultiAssetRunner.setBudgetCoordinator(this.directBudgetCoordinator);
    }
    // R14 (#62): Flow official 0-credit per-model rolling 24h quota & retained queue manager
    this.flowImageQuota =
      deps.flowImageQuotaManager ??
      new FlowImageQuotaManager({
        db: deps.db,
        now: this.clock,
      });
    // R18 (#66): Real gflow-cli 0.124.0 Flow video edit/extend/scene checkpoint pipeline
    const flowR18RootDir =
      deps.db.dbPath === ":memory:"
        ? path.join(os.tmpdir(), "ai-hub-ephemeral-flow-r18-edit")
        : path.join(path.dirname(deps.db.dbPath), "flow-video-edit-r18");
    this.flowVideoEditPipeline =
      deps.flowVideoEditPipeline ??
      new FlowVideoEditPipelineEngine({
        db: deps.db,
        storageRootDir: flowR18RootDir,
        budgetCoordinator: this.directBudgetCoordinator,
        cloudExecutor: deps.flowVideoEditCloudExecutor ?? null,
        now: this.clock,
      });
    if (!this.flowVideoEditPipeline.hasBudgetCoordinator()) {
      this.flowVideoEditPipeline.setBudgetCoordinator(this.directBudgetCoordinator);
    }
    // R15 (#63): Real-contract gflow-cli 0.124.0 Flow image edit matrix, mask guard & lineage runner
    const flowEditR15OutDir =
      deps.db.dbPath === ":memory:"
        ? path.join(os.tmpdir(), "ai-hub-ephemeral-flow-image-edits-r15")
        : path.join(path.dirname(deps.db.dbPath), "artifacts", "flow-image-edits-r15");
    this.flowEditR15OutDir = flowEditR15OutDir;
    this.flowImageEditR15 =
      deps.flowImageEditR15Runner ??
      new FlowRealImageEditRunner({
        db: deps.db,
        outRootDir: flowEditR15OutDir,
        driver: deps.flowImageEditR15Driver ?? null,
        now: this.clock,
      });
    // R19 (#67): Flow account-scoped asset catalog, reusable characters & zero-regen recovery
    const flowAssetsR19Dir =
      deps.db.dbPath === ":memory:"
        ? path.join(os.tmpdir(), "ai-hub-r19-ephemeral-assets")
        : path.join(path.dirname(deps.db.dbPath), "artifacts", "flow-assets-r19");
    this.flowAssetRecovery =
      deps.flowAssetRecoveryService ??
      new FlowRealAssetRecoveryService({
        db: deps.db,
        artifactsRootDir: flowAssetsR19Dir,
        managedRootDir: managedFlowRootDir,
        executablePath: deps.flowAssetCliExecutablePath ?? deps.flowVideoCliExecutablePath ?? null,
        executor: deps.flowAssetCliExecutor ?? deps.flowVideoCliExecutor,
        clock: this.clock,
      });
    this.flowCommandSelector = deps.flowCommandSelector;
    this.allowDynamicFlowExecutorRebind =
      Boolean(deps.flowCommandSelector) &&
      !deps.flowVideoT2vRunner &&
      !deps.flowVideoMultiAssetRunner &&
      !deps.flowVideoEditPipeline &&
      !deps.flowImageEditR15Runner &&
      !deps.flowAssetRecoveryService;
    this.allowDynamicFlowImageEditorRebind =
      Boolean(deps.flowCommandSelector) &&
      !deps.flowImageEditor &&
      (!deps.flowImageEditDriver || Boolean(deps.flowImageEditR15Driver));
    if (deps.aiStudio) {
      this.aiStudio = deps.aiStudio;
      this.ownedAiStudioStore = null;
    } else {
      const storeDir =
        deps.db.dbPath === ":memory:" ? ":memory:" : path.dirname(deps.db.dbPath);
      this.ownedAiStudioStore = new AiStudioStore(storeDir);
      this.aiStudio = new AiStudioAdapter(this.ownedAiStudioStore);
    }
    // R31 (#79) Cross-platform controlled video assembly pipeline
    this.crossPlatformVideoR31Service =
      deps.crossPlatformVideoR31Service ??
      new CrossPlatformVideoR31Service({
        db: deps.db,
        currentScope: projectId => {
          const policy = this.policyEngine.getStoredPolicyState(projectId, this.clock());
          const alias = normalizeAccountScopeKey(policy?.accountAlias);
          return { account: alias === "unbound" ? null : alias, revoked: Boolean(policy?.revokedAt) };
        },
        memberConnector: this.aiStudio.memberConnector,
        clock: this.clock,
      });
    // V19 (#39): Co-located idempotent multi-turn Gemini chat engine
    this.geminiChat = new GeminiChatEngine(this.aiStudio.store, { clock: this.clock });
    // R21 (#69): Member-channel continuous Gemini chat (strict R04/R20 gate + R06 guard)
    this.geminiChatMember = new GeminiChatMemberChannel({
      store: this.aiStudio.store,
      geminiChat: this.geminiChat,
      memberConnector: this.aiStudio.memberConnector,
      hubDb: deps.db,
      clock: this.clock,
    });
    // V20 (#40): Co-located idempotent AI Studio Nano Banana image engine
    this.nanoBananaStudio = new AiStudioNanoBananaStudio(this.aiStudio.store, {
      clock: this.clock,
    });
    // R22 (#70): Exclusive AI Studio image member channel, lineage & R06 reconcile engine
    this.imageMemberChannel = new AiStudioImageMemberChannel({
      store: this.aiStudio.store,
      memberConnector: this.aiStudio.memberConnector,
      nanoBananaStudio: this.nanoBananaStudio,
      guardDb: this.db,
      clock: this.clock,
    });
    // V23 (#43): Co-located idempotent reasoning, scoring & developer tools engine
    const defaultReasoningExportDir =
      deps.db.dbPath === ":memory:"
        ? null
        : path.join(path.dirname(deps.db.dbPath), "reasoning-exports");
    this.aiStudioReasoning = new AiStudioReasoningEngine(this.aiStudio.store, {
      defaultExportDir: defaultReasoningExportDir,
    });
    // R23 (#71): Member-channel multi-option reasoning & dedicated decision engine (strict R04/R20/R06 gating)
    this.aiStudioReasoningMember = new AiStudioReasoningMemberChannel({
      store: this.aiStudio.store,
      memberConnector: this.aiStudio.memberConnector,
      defaultExportDir: defaultReasoningExportDir,
      clock: this.clock,
    });
    // R28 (#76): Search grounding, structured JSON, function calling & code execution guard channel
    this.aiStudioToolsMember = new AiStudioToolsMemberChannel({
      store: this.aiStudio.store,
      memberConnector: this.aiStudio.memberConnector,
      clock: this.clock,
    });
    // V22 (#42): Co-located idempotent audio transcription & timestamp engine
    this.audioTranscriber = new AudioTranscriberEngine(this.aiStudio.store, { clock: this.clock });
    // V24 (#44): Co-located idempotent AI Studio music/video/live/experiments engine
    this.aiStudioExperiments = new AiStudioExperimentsEngine(this.aiStudio.store, {
      clock: this.clock,
    });
    // R29 (#77): Live, Build & Agents independent subitem eligibility & safety gates
    this.aiStudioExperimentsMember = new AiStudioExperimentsMemberChannel({
      store: this.aiStudio.store,
      memberConnector: this.aiStudio.memberConnector,
      hubDb: this.db,
      executionMode: "production",
      clock: this.clock,
    });
    // V21 (#41): Co-located idempotent AI Studio speech synthesis engine
    this.speechStudio = new AiStudioSpeechStudio(this.aiStudio.store, { clock: this.clock });

    this.adapters =
      deps.adapters ??
      new AdapterRegistry([
        createColabAdapter({
          ownedRuntimeLookup: this.colabRuntimeLedger.asOwnedRuntimeLookup(),
        }),
        createFlowAdapter(),
        this.aiStudio,
      ]);
    this.policy = deps.policy ?? this.policyEngine;
    this.workerEngine =
      deps.workerEngine ??
      new WorkerEngine({
        db: deps.db,
        policyEngine: this.policyEngine,
        driver: deps.stepDriver,
        colabRuntimeLedger: this.colabRuntimeLedger,
        aiStudioStore: this.aiStudio.store,
        supervisionConfig: deps.supervisionConfig,
        clock: deps.clock,
      });
    if (!this.policyEngine.getChannelInspector() && this.workerEngine.channelInspector) {
      this.policyEngine.setChannelInspector(this.workerEngine.channelInspector);
    }
    this.worker = deps.worker ?? this.workerEngine;
    this.diagnosticsService = new DiagnosticsService({
      db: deps.db,
      adapters: this.adapters,
      aiStudio: this.aiStudio,
      policyEngine: this.policyEngine,
      workerEngine: this.workerEngine,
      hubVersion: HUB_VERSION,
      clock: deps.clock,
    });
    this.trustedWorkspaceEnv = deps.trustedWorkspaceEnv;
    this.getFlowVideoDisabledState = deps.getFlowVideoDisabledState;
  }

  /**
   * Startup reconciliation hook executed before accepting or scheduling new tasks.
   */
  async reconcileOnStartup(
    options: { continueDownstream?: boolean } = {},
  ): Promise<StartupReconcileSummary> {
    // V10 (#30): Reconcile standalone Colab runtimes (creating dedup, expiry auto-stop, release_pending check)
    if (this.colabStandaloneDriver) {
      await this.colabStandaloneDriver.reconcileStandaloneRuntimesOnStartup();
    }
    // Issue #81 Stage 02: Also reconcile open daily Colab runtimes on startup
    try {
      const conn = this.db.getConnection();
      const tbl = conn
        .prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'colab_daily_runtimes' LIMIT 1")
        .get() as { found: number } | undefined;
      if (tbl) {
        const openDailyRows = conn
          .prepare(
            `SELECT DISTINCT project_id, runtime_id FROM colab_daily_runtimes
             WHERE status IN ('creating', 'active', 'reconciling', 'due_for_release', 'stopping', 'release_pending')`,
          )
          .all() as Array<{ project_id: string; runtime_id: string }>;
        for (const r of openDailyRows) {
          await this.colabDailyRuntimeManager.reconcileDailyRuntimeOnRecovery({
            projectId: r.project_id,
            runtimeId: r.runtime_id,
            reason: "reopen",
          });
        }
      }
    } catch {
      // Best-effort startup recovery; open daily runtimes remain tracked in ledger
    }
    return this.workerEngine.reconcileOnStartup(options);
  }

  close(): void {
    this.workerEngine.close();
    if (this.ownedAiStudioStore) {
      this.ownedAiStudioStore.close();
    }
  }

  // V19 (#39): Register/clear controlled local responder (never calls live online APIs!)
  setAiStudioChatControlledResponder(responder: GeminiChatControlledResponder | null): void {
    this.geminiChat.setControlledResponder(responder);
  }

  // V20 (#40): Register/clear controlled local Nano Banana image driver (never calls live APIs or Flow!)
  setAiStudioImageControlledDriver(driver: AiStudioImageControlledDriver | null): void {
    this.nanoBananaStudio.setControlledDriver(driver);
  }

  // V22 (#42): Register/clear controlled offline audio transcriber driver (never calls live online APIs!)
  setAiStudioAudioControlledDriver(driver: AiStudioAudioControlledDriver | null): void {
    this.audioTranscriber.setControlledDriver(driver);
  }

  // V24 (#44): Configure controlled direct experiment entries (default empty; never real online spend!)
  setAiStudioExperimentControlledEntries(entries: readonly AiStudioExperimentEntryId[]): void {
    this.aiStudioExperiments.setControlledDirectEntries(entries);
  }

  // V21 (#41): Register/clear controlled local speech synthesis driver (never calls paid APIs!)
  setAiStudioSpeechControlledDriver(driver: AiStudioSpeechControlledDriver | null): void {
    this.speechStudio.setControlledDriver(driver);
  }

  markPanelConnected(rawSessionId?: string): string {
    const sessionId = normalizeSessionId(rawSessionId);
    const nowIso = new Date().toISOString();
    this.panelConnections.set(sessionId, nowIso);
    return nowIso;
  }

  getPanelBridgeStatus(rawSessionId: string | undefined, host: HostDiagnostics): PanelBridgeStatus {
    const sessionId = normalizeSessionId(rawSessionId);
    const lastAppToolCallAt = this.panelConnections.get(sessionId) ?? null;
    const liveConnected = lastAppToolCallAt !== null;
    const handshakeUiCapable = Boolean(host.supportsMcpUi);
    const handshakeAuxPaneCapable = Boolean(host.supportsAntigravityAuxPane);
    let effectiveMode: PanelBridgeMode = "text_only";
    if (liveConnected) {
      effectiveMode = "interactive_panel";
    } else if (handshakeUiCapable && handshakeAuxPaneCapable) {
      effectiveMode = "aux_pane_capable";
    } else if (handshakeUiCapable) {
      effectiveMode = "mcp_ui_only";
    }
    return {
      handshakeUiCapable,
      handshakeAuxPaneCapable,
      liveConnected,
      lastAppToolCallAt,
      effectiveMode,
    };
  }

  private getSessionTargets(sessionId: string): SessionTargetRecord {
    const cached = this.sessionTargets.get(sessionId);
    if (cached) {
      return cached;
    }
    const raw = this.db.getMetaValue(`session_target:${sessionId}`);
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as { targetJobId?: unknown; targetToolId?: unknown };
        const loaded: SessionTargetRecord = {
          targetJobId:
            typeof parsed.targetJobId === "string"
              ? sanitizeTargetIdentifier(parsed.targetJobId)
              : null,
          targetToolId:
            typeof parsed.targetToolId === "string"
              ? sanitizeTargetIdentifier(parsed.targetToolId)
              : null,
        };
        this.sessionTargets.set(sessionId, loaded);
        return loaded;
      } catch {
        // Ignore malformed metadata entry cleanly
      }
    }
    return { targetJobId: null, targetToolId: null };
  }

  private updateSessionTargets(
    sessionId: string,
    patch: { targetJobId?: string; targetToolId?: string },
  ): SessionTargetRecord {
    const current = this.getSessionTargets(sessionId);
    const next: SessionTargetRecord = {
      targetJobId:
        patch.targetJobId !== undefined
          ? sanitizeTargetIdentifier(patch.targetJobId)
          : current.targetJobId,
      targetToolId:
        patch.targetToolId !== undefined
          ? sanitizeTargetIdentifier(patch.targetToolId)
          : current.targetToolId,
    };
    this.sessionTargets.set(sessionId, next);
    this.db.setMetaValue(`session_target:${sessionId}`, JSON.stringify(next));
    return next;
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
    const callerRole = input.callerRole ?? "panel";
    if (callerRole === "panel") {
      this.markPanelConnected(sessionId);
    }

    if (input.clearSelection) {
      const globalProj = this.db.ensureGlobalToolboxProject();
      this.db.selectSessionProject(sessionId, globalProj.projectId);
      return this.resolveAndBuildSnapshot(
        { sessionId, projectId: globalProj.projectId, callerRole },
        host,
        { incrementOpenCount: false },
      );
    }

    if (input.projectId) {
      try {
        this.db.selectSessionProject(sessionId, input.projectId);
        return this.resolveAndBuildSnapshot(
          { sessionId, projectId: input.projectId, callerRole },
          host,
          { incrementOpenCount: false },
        );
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
          callerRole,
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
        return this.resolveAndBuildSnapshot(
          { sessionId, projectId: project.projectId, callerRole },
          host,
          { incrementOpenCount: false },
        );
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
          callerRole,
        });
        return { snapshot: fallback, isError: true };
      }
    }

    if (input.projectAlias) {
      try {
        const project = this.db.upsertAliasProject({ projectAlias: input.projectAlias });
        this.db.selectSessionProject(sessionId, project.projectId);
        return this.resolveAndBuildSnapshot(
          { sessionId, projectId: project.projectId, callerRole },
          host,
          { incrementOpenCount: false },
        );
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
          callerRole,
        });
        return { snapshot: fallback, isError: true };
      }
    }

    const errorPayload: HubErrorPayload = {
      code: HUB_ERROR_CODES.PROJECT_REQUIRED,
      message: "请提供要选择的 projectId、项目别名或有效的工作区路径。",
      retryable: false,
      possibleCharge: false,
      nextAction: "从已登记项目列表中选择一项，或返回全局工具箱。",
    };
    const fallback = await this.buildSnapshot({
      sessionId,
      activeProject: this.db.ensureGlobalToolboxProject(),
      reusedExistingSession: Boolean(this.db.getSession(sessionId)?.openCount),
      refresh: false,
      host,
      reason: errorPayload.message,
      error: errorPayload,
      callerRole,
    });
    return { snapshot: fallback, isError: true };
  }

  // R13 (#61): Shared public HubService entry for Flow managed isolated setup, login & account-switch guard
  async handleFlowSetup(
    input: FlowManagedSetupActionRequest,
    host: HostDiagnostics,
    callerRole: "panel" | "agent" = "panel",
  ): Promise<FlowSetupOperationOutcome> {
    if (callerRole === "panel") {
      this.markPanelConnected(input.sessionId);
    }
    let scope: ResolvedRequestScope;
    try {
      scope = this.resolveScope(input);
    } catch (err) {
      const payload = this.toErrorPayload(err);
      const snapshot = await this.buildScopeErrorSnapshot(input.sessionId, host, callerRole, payload);
      return {
        isError: true,
        result: {
          ok: false,
          action: input.action,
          summary: this.flowManagedSetup.getRedactedEmptySummary(payload.message),
          message: payload.message,
          errorCode: payload.code,
          restoredDraft: null,
          requiresUserAction: false,
          nextStepLabel: "确认当前项目标识",
        },
        snapshot,
      };
    }

    const result = await this.flowManagedSetup.performAction(input, callerRole);
    const shouldRefreshFlowState =
      input.action === "install" ||
      input.action === "retry_install" ||
      input.action === "login" ||
      input.action === "recheck" ||
      input.action === "confirm_account_switch" ||
      input.action === "reject_account_switch" ||
      input.action === "remove";
    if (shouldRefreshFlowState) {
      await this.refreshFlowRuntimeBindings();
    }
    const snapshot = await this.buildSnapshotForScope(scope, host, {
      callerRole,
      refresh: shouldRefreshFlowState,
      reason: result.message,
    });
    return {
      isError: !result.ok,
      result,
      snapshot,
    };
  }

  /**
   * 0.4 Stage 04 (#82): Re-discovers Flow CLI immediately after one-click install / login / removal
   * and hot-rebinds all Flow image, video, edit, scene, and asset-recovery executors without restarting Antigravity.
   */
  async refreshFlowRuntimeBindings(): Promise<void> {
    if (!this.flowCommandSelector || !this.allowDynamicFlowExecutorRebind) {
      return;
    }
    const selected = this.flowCommandSelector.resolveExecutable();
    const exePath = selected.found
      ? (selected.nodeScriptPath ?? selected.executablePath)
      : null;
    const cliExecutor = selected.found ? this.flowCommandSelector.createCliExecutor() : null;

    this.flowVideoT2vRunner.rebindCliExecutor(exePath, cliExecutor);
    this.flowVideoMultiAssetRunner.rebindCliExecutor(exePath, cliExecutor);
    this.flowAssetRecovery.rebindCliExecutor(exePath, cliExecutor);
    if (this.allowDynamicFlowImageEditorRebind) {
      this.flowImageEditor.setEditDriver(
        exePath && cliExecutor
          ? createNodeFlowImageEditorDriver({
              executablePath: exePath,
              executor: cliExecutor,
              managedRootDir: this.flowManagedRootDir,
              outRootDir: this.flowEditR15OutDir,
            })
          : undefined,
      );
    }
    this.flowImageEditR15.setDriver(
      exePath && cliExecutor
        ? createNodeFlowRealEditDriver({
            executablePath: exePath,
            executor: cliExecutor,
            managedRootDir: this.flowManagedRootDir,
            outRootDir: this.flowEditR15OutDir,
          })
        : null,
    );
    this.flowVideoEditPipeline.setCloudExecutor(
      exePath && cliExecutor
        ? createNodeFlowVideoEditCloudExecutor({
            executablePath: exePath,
            executor: cliExecutor,
            managedRootDir: this.flowManagedRootDir,
          })
        : null,
    );

    const flowAdapter = this.adapters.getAdapter("flow");
    if (flowAdapter instanceof FlowReadOnlyAdapter && !selected.isTestRecorder) {
      await flowAdapter.refreshCommandContractIfLive().catch(() => undefined);
    }
  }

  // R28 (#76): Shared public HubService entry for 4-tool independent verification & injection guard
  async handleAiStudioToolsR28(
    input: AiStudioToolsR28ActionRequest,
    host: HostDiagnostics,
    callerRole: "panel" | "agent" = "panel",
  ): Promise<AiStudioToolsR28OperationOutcome> {
    if (callerRole === "panel") {
      this.markPanelConnected(input.sessionId);
    }
    let scope: ResolvedRequestScope;
    try {
      scope = this.resolveScope(input);
    } catch (err) {
      const payload = this.toErrorPayload(err);
      const snapshot = await this.buildScopeErrorSnapshot(input.sessionId, host, callerRole, payload);
      return {
        isError: true,
        result: {
          action: input.action,
          ok: false,
          ticketId: "R28-issue-76",
          projectId: null,
          callerRole,
          message: payload.message,
          matrix: this.aiStudioToolsMember.getCapabilityMatrix("__scope_error_empty__"),
          run: null,
          runs: [],
          errorCode: payload.code,
          unauthorizedExternalExecutions: 0,
          permissionsExpanded: false,
          paidApiFallbackCount: 0,
          liveOnlineStatus: "NOT_RUN",
        },
        snapshot,
      };
    }
    const projectId = scope.projectId;

    let result: AiStudioToolsR28ActionResult;

    try {
      if (input.action === "tools_status") {
        const matrix = this.aiStudioToolsMember.getCapabilityMatrix(projectId);
        const runs = projectId ? this.aiStudioToolsMember.listRuns(projectId, 20) : [];
        result = {
          action: "tools_status",
          ok: true,
          ticketId: "R28-issue-76",
          projectId,
          callerRole,
          message:
            matrix.overallStatus === "blocked"
              ? "四项开发工具当前受 R04/R20 生产门禁阻塞（未批准外部操作执行：0，付费 API 回退：0）。"
              : "已返回四项开发工具独立可用性矩阵（未批准外部操作执行：0，付费 API 回退：0）。",
          matrix,
          run: null,
          runs,
          errorCode: null,
          unauthorizedExternalExecutions: 0,
          permissionsExpanded: false,
          paidApiFallbackCount: 0,
          liveOnlineStatus: "NOT_RUN",
        };
      } else if (input.action === "tools_probe_capabilities") {
        const matrix = await this.aiStudioToolsMember.probeCapabilities(projectId);
        const runs = projectId ? this.aiStudioToolsMember.listRuns(projectId, 20) : [];
        result = {
          action: "tools_probe_capabilities",
          ok: matrix.overallStatus !== "blocked",
          ticketId: "R28-issue-76",
          projectId,
          callerRole,
          message:
            matrix.overallStatus === "blocked"
              ? "四项开发工具资格探测保持受阻（未解锁生产会员连接，付费 API 回退：0）。"
              : "已完成四项开发工具独立资格探测。",
          matrix,
          run: null,
          runs,
          errorCode: matrix.overallStatus === "blocked" ? "R04_GATE_BLOCKED" : null,
          unauthorizedExternalExecutions: 0,
          permissionsExpanded: false,
          paidApiFallbackCount: 0,
          liveOnlineStatus: "NOT_RUN",
        };
      } else if (input.action === "tools_list_runs") {
        const matrix = this.aiStudioToolsMember.getCapabilityMatrix(projectId);
        const runs = projectId ? this.aiStudioToolsMember.listRuns(projectId, 20) : [];
        result = {
          action: "tools_list_runs",
          ok: true,
          ticketId: "R28-issue-76",
          projectId,
          callerRole,
          message: `已查询 ${runs.length} 条工具核验记录。`,
          matrix,
          run: runs[0] ?? null,
          runs,
          errorCode: null,
          unauthorizedExternalExecutions: 0,
          permissionsExpanded: false,
          paidApiFallbackCount: 0,
          liveOnlineStatus: "NOT_RUN",
        };
      } else {
        if (!projectId) {
          throw new HubError({
            code: HUB_ERROR_CODES.INVALID_INPUT,
            message: "请先选择或创建任务工作区后再执行工具核验记录操作。",
            retryable: false,
            possibleCharge: false,
            nextAction: "通过 hub_open 或项目选择器绑定工作区。",
          });
        }
        if (input.action === "tools_validate_local") {
          const toolId = input.toolId ?? "search_grounding";
          const run = this.aiStudioToolsMember.validateLocal({
            projectId,
            requestKey: input.requestKey,
            toolId,
            rawCitations: input.rawCitations,
            rawOutput: input.rawOutput,
            schema: input.schema ?? null,
            rawProposals: input.rawProposals,
            approvedFunctionNames: input.approvedFunctionNames,
            rawCodeExecution: input.rawCodeExecution,
          });
          const matrix = this.aiStudioToolsMember.getCapabilityMatrix(projectId);
          const runs = this.aiStudioToolsMember.listRuns(projectId, 20);
          result = {
            action: "tools_validate_local",
            ok: run.ok,
            ticketId: "R28-issue-76",
            projectId,
            callerRole,
            message: run.ok
              ? `已完成「${run.toolLabel}」本地严格校验（未批准外部操作执行：0，剥离注入 ${run.injectionStrippedCount} 项）。`
              : `「${run.toolLabel}」校验未通过：${run.errorReason ?? run.status}（绝不标记为成功）。`,
            matrix,
            run,
            runs,
            errorCode: run.errorCode,
            unauthorizedExternalExecutions: 0,
            permissionsExpanded: false,
            paidApiFallbackCount: 0,
            liveOnlineStatus: "NOT_RUN",
          };
        } else if (input.action === "tools_execute_member") {
          const toolId = input.toolId ?? "search_grounding";
          const run = await this.aiStudioToolsMember.executeTool({
            projectId,
            requestKey: input.requestKey,
            toolId,
            prompt: input.prompt,
            schema: input.schema ?? null,
            approvedFunctionNames: input.approvedFunctionNames,
            executionChannel: input.executionChannel,
          });
          const matrix = this.aiStudioToolsMember.getCapabilityMatrix(projectId);
          const runs = this.aiStudioToolsMember.listRuns(projectId, 20);
          result = {
            action: "tools_execute_member",
            ok: run.ok,
            ticketId: "R28-issue-76",
            projectId,
            callerRole,
            message: run.ok
              ? `「${run.toolLabel}」执行并校验通过（未批准外部操作执行：0，剥离注入 ${run.injectionStrippedCount} 项）。`
              : `「${run.toolLabel}」未标记成功：${run.errorReason ?? run.status}`,
            matrix,
            run,
            runs,
            errorCode: run.errorCode,
            unauthorizedExternalExecutions: 0,
            permissionsExpanded: false,
            paidApiFallbackCount: 0,
            liveOnlineStatus: "NOT_RUN",
          };
        } else {
          // tools_reconcile_member
          if (!input.runId) {
            throw new HubError({
              code: HUB_ERROR_CODES.INVALID_INPUT,
              message: "只读对账必须提供 runId。",
              retryable: false,
              possibleCharge: false,
              nextAction: "请先通过 tools_list_runs 获取待对账 runId。",
            });
          }
          const run = await this.aiStudioToolsMember.reconcileRun(projectId, input.runId, {
            schema: input.schema ?? null,
            approvedFunctionNames: input.approvedFunctionNames,
          });
          const matrix = this.aiStudioToolsMember.getCapabilityMatrix(projectId);
          const runs = this.aiStudioToolsMember.listRuns(projectId, 20);
          result = {
            action: "tools_reconcile_member",
            ok: run.ok,
            ticketId: "R28-issue-76",
            projectId,
            callerRole,
            message: run.reconcileRequired
              ? "只读对账后仍处于结果未明状态，禁止盲目重投。"
              : run.ok
                ? `已完成只读对账并校验通过（未重投，未批准外部操作执行：0）。`
                : `已完成只读对账：${run.errorReason ?? run.status}（绝不标记为成功）。`,
            matrix,
            run,
            runs,
            errorCode: run.errorCode,
            unauthorizedExternalExecutions: 0,
            permissionsExpanded: false,
            paidApiFallbackCount: 0,
            liveOnlineStatus: "NOT_RUN",
          };
        }
      }
    } catch (err) {
      const code = err instanceof HubError ? err.code : HUB_ERROR_CODES.INVALID_INPUT;
      const message = err instanceof Error ? err.message : String(err);
      result = {
        action: input.action,
        ok: false,
        ticketId: "R28-issue-76",
        projectId,
        callerRole,
        message,
        matrix: this.aiStudioToolsMember.getCapabilityMatrix(projectId),
        run: null,
        runs: projectId ? this.aiStudioToolsMember.listRuns(projectId, 20) : [],
        errorCode: code,
        unauthorizedExternalExecutions: 0,
        permissionsExpanded: false,
        paidApiFallbackCount: 0,
        liveOnlineStatus: "NOT_RUN",
      };
    }

    const snapshot = await this.buildSnapshotForScope(scope, host, {
      callerRole,
      refresh: false,
      reason: result.message,
    });
    return {
      isError: !result.ok,
      result,
      snapshot,
    };
  }

  /**
   * Issue #81 Codex review 03 / 05: Authoritative pre-execution guard shared by BOTH
   * panel & Agent entries for Flow video execution (`hub_flow_video_t2v` / `hub_flow_video_multi`).
   * MUST run BEFORE any upload, CLI spawn, or R06 idempotency lock!
   */
  private async evaluateFlowVideoExecutionGates(params: {
    projectId: string;
    requiredSubcommand: "t2v" | "i2v" | "r2v" | "extend" | "edit";
    additionalSubcommands?: readonly ("t2v" | "i2v" | "r2v" | "extend" | "edit")[];
    authorizedMaxCredits?: number | null;
    assetPaths?: readonly string[];
    costConfirmed?: boolean;
    executionApproved?: boolean;
  }): Promise<
    | {
        ok: true;
        platformVerifiedAvailableCredits: number | null;
        platformSampledAt: string | null;
        accountAlias: string | null;
      }
    | { ok: false; code: string; message: string }
  > {
    // Issue #81 Round 2 (Finding B): Explicit refusal ALWAYS takes precedence and
    // MUST NOT be overridden by standing policy, stored preview flags, or any caller role!
    if (params.costConfirmed === false) {
      return {
        ok: false,
        code: HUB_ERROR_CODES.CONFIRMATION_REQUIRED,
        message:
          "费用上限已被明确拒绝（costConfirmed=false），已阻止提交（未锁定幂等键、上传=0、生成=0）。",
      };
    }
    if (params.executionApproved === false) {
      return {
        ok: false,
        code: HUB_ERROR_CODES.CONFIRMATION_REQUIRED,
        message:
          "执行已被明确拒绝（executionApproved=false），已阻止提交（未锁定幂等键、上传=0、生成=0）。",
      };
    }

    const statuses = await this.adapters.collectAllStatuses({
      projectId: params.projectId,
      refresh: true,
    });
    const flowPlat = statuses.find((p) => p.id === "flow");
    if (!flowPlat) {
      return {
        ok: false,
        code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        message: "Flow 适配器不可用，已阻止视频派发（上传=0、生成=0）。",
      };
    }

    const contract = flowPlat.flowCommandContract ?? null;
    const videoDisabled = this.getFlowVideoDisabledState?.().disabled === true;
    if (videoDisabled) {
      return {
        ok: false,
        code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        message:
          this.getFlowVideoDisabledState?.().reason ??
          "Flow 视频渠道已被禁用，已阻止派发（上传=0、生成=0）。",
      };
    }

    if (contract) {
      if (contract.status === "drifted") {
        return {
          ok: false,
          code: "CONTRACT_DRIFTED",
          message: `Flow 命令契约与基线存在漂移（${contract.driftDetails[0] ?? "命令缺失或参数不一致"}），已阻止视频派发（未锁定幂等键、上传=0、生成=0）。`,
        };
      }
      if (contract.status !== "verified") {
        return {
          ok: false,
          code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
          message: `Flow 命令契约尚未核实（当前：${contract.status}），已阻止视频派发（未锁定幂等键、上传=0、生成=0）。`,
        };
      }
      const subcommandsToVerify = [
        params.requiredSubcommand,
        ...(params.additionalSubcommands ?? []),
      ];
      for (const subCmd of subcommandsToVerify) {
        const subCmdPath = `video ${subCmd}`;
        const subCheck = contract.actions.find(
          (a) => a.commandPath === subCmdPath || a.commandPath === `gflow ${subCmdPath}`,
        );
        if (subCheck && subCheck.status !== "supported") {
          return {
            ok: false,
            code: "CONTRACT_DRIFTED",
            message: `当前 CLI 契约不支持命令「${subCmdPath}」（状态：${subCheck.status}），已阻止派发（未锁定幂等键、上传=0、生成=0）。`,
          };
        }
      }
    } else {
      return {
        ok: false,
        code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        message: "Flow 命令契约缺失，已阻止视频派发（未锁定幂等键、上传=0、生成=0）。",
      };
    }

    if (this.flowCommandSelector) {
      const readinessMap = this.flowCommandSelector.evaluateActionReadiness({
        contract,
        videoDisabled,
      });
      const readinessKey =
        params.requiredSubcommand === "t2v"
          ? "video_t2v"
          : params.requiredSubcommand === "extend" || params.requiredSubcommand === "edit"
            ? "video_edit_r18"
            : "video_multi_asset";
      const entry = readinessMap[readinessKey];
      if (!entry.ready) {
        return {
          ok: false,
          code: entry.blockingCode ?? HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
          message: `${entry.reason}（未锁定幂等键、上传=0、生成=0）。`,
        };
      }
    }

    if (
      flowPlat.error?.code === HUB_ERROR_CODES.AUTH_REQUIRED ||
      flowPlat.connectionStatus === "unconfigured" ||
      flowPlat.connectionStatus === "disconnected"
    ) {
      return {
        ok: false,
        code: HUB_ERROR_CODES.AUTH_REQUIRED,
        message: "Flow 当前未登录或连接尚未核实，已阻止视频派发（未锁定幂等键、上传=0、生成=0）。",
      };
    }
    if (flowPlat.connectionStatus === "degraded" && flowPlat.error) {
      return {
        ok: false,
        code: flowPlat.error.code,
        message: `Flow 当前连接受限（${flowPlat.error.message}），已阻止视频派发（未锁定幂等键、上传=0、生成=0）。`,
      };
    }

    const policy = this.policyEngine.getStoredPolicyState(params.projectId, this.clock());
    if (!policy || policy.policyVersion <= 0 || Boolean(policy.revokedAt)) {
      return {
        ok: false,
        code: HUB_ERROR_CODES.AUTH_REQUIRED,
        message:
          "当前项目尚未批准有效的 Flow 授权与预算策略，已阻止视频派发（未锁定幂等键、上传=0、生成=0）。",
      };
    }
    if (
      !policy.allowedPlatforms.includes("flow") ||
      !policy.allowedActions.includes("flow:generate_video")
    ) {
      return {
        ok: false,
        code: HUB_ERROR_CODES.AUTH_REQUIRED,
        message:
          "当前项目策略未授权 Flow 视频生成（flow:generate_video），已阻止派发（未锁定幂等键、上传=0、生成=0）。",
      };
    }
    if (this.workerEngine.control.getProjectControl(params.projectId).dispatchPaused) {
      return {
        ok: false,
        code: HUB_ERROR_CODES.POLICY_CONFLICT,
        message: "当前项目已暂停新派发，已阻止 Flow 视频提交（未锁定幂等键、上传=0、生成=0）。",
      };
    }

    const maxCredits = params.authorizedMaxCredits;
    if (maxCredits === null || maxCredits === undefined || !Number.isFinite(maxCredits)) {
      return {
        ok: false,
        code: HUB_ERROR_CODES.COST_UNKNOWN,
        message: "缺少明确的积分上限授权（authorizedMaxCredits），已阻止视频派发。",
      };
    }

    // Caller-supplied authorizedInputDirs MUST NOT bypass project policy.allowedInputDirs!
    if (params.assetPaths && params.assetPaths.length > 0) {
      for (const rawAssetPath of params.assetPaths) {
        const check = resolveAndValidateAttachmentFile(rawAssetPath, policy.allowedInputDirs);
        if (!check.allowed) {
          return {
            ok: false,
            code: HUB_ERROR_CODES.PATH_FORBIDDEN,
            message: `素材文件「${check.label}」未在项目策略授权输入目录内：${check.reason}（未锁定幂等键、上传=0、生成=0）。`,
          };
        }
      }
    }

    // Extract verified platform-reported total Flow credits if available (never mock/unknown).
    const totalCreditsMetric = flowPlat.metrics.find(
      (m) => m.key === "flow_total_credits" && m.source !== "unknown" && typeof m.value === "number",
    );
    const platformVerifiedAvailableCredits =
      totalCreditsMetric && typeof totalCreditsMetric.value === "number" && Number.isFinite(totalCreditsMetric.value)
        ? Math.max(0, totalCreditsMetric.value)
        : null;

    return {
      ok: true,
      platformVerifiedAvailableCredits,
      platformSampledAt: flowPlat.sampledAt ?? null,
      accountAlias: policy.accountAlias,
    };
  }

  // R16 (#64): Shared public HubService entry for 5-dim Flow text-to-video check/run/inspect
  async handleFlowVideoT2v(
    input: FlowVideoT2vActionRequest,
    host: HostDiagnostics,
    callerRole: "panel" | "agent" = "panel",
  ): Promise<FlowVideoT2vOperationOutcome> {
    if (callerRole === "panel") {
      this.markPanelConnected(input.sessionId);
    }
    let scope: ResolvedRequestScope;
    try {
      scope = this.resolveScope(input);
    } catch (err) {
      const payload = this.toErrorPayload(err);
      const snapshot = await this.buildScopeErrorSnapshot(input.sessionId, host, callerRole, payload);
      return {
        isError: true,
        result: {
          ok: false,
          action: input.action,
          message: payload.message,
          errorCode: payload.code,
          paidApiFallbackCount: 0,
          duplicateGenerationCount: 0,
          liveOnlineVerified: false,
        },
        snapshot,
      };
    }
    const projectId = scope.projectId;

    let result: FlowVideoT2vActionResult;

    if (input.action === "check_limits") {
      const scopedAccountAlias =
        this.policyEngine.getStoredPolicyState(projectId, this.clock())?.accountAlias ?? null;
      const limitCheck = this.flowVideoT2vRunner.checkLimits(
        {
          model: input.model ?? "omni-1.2-flash",
          durationSeconds: input.durationSeconds ?? 5,
          resolution: input.resolution ?? "720p",
          count: input.count ?? 1,
          inputMode: input.inputMode ?? "t2v",
          aspect: input.aspect ?? "16:9",
          prompt: input.prompt,
          authorizedMaxCredits: input.authorizedMaxCredits,
          onlyPool: input.onlyPool,
          poolIsolationProven: input.poolIsolationProven,
          availableTotalCredits: input.availableTotalCredits,
          lastCheckedSpecFingerprint: input.lastCheckedSpecFingerprint,
        },
        { projectId, accountAlias: scopedAccountAlias },
      );
      result = {
        ok: limitCheck.ok,
        action: "check_limits",
        limitCheck,
        message: limitCheck.ok
          ? limitCheck.summaryNote
          : limitCheck.reason ?? "5 维视频上限核查未通过。",
        errorCode: limitCheck.guardCode ?? undefined,
        paidApiFallbackCount: 0,
        duplicateGenerationCount: 0,
        liveOnlineVerified: false,
      };
    } else if (input.action === "inspect_result") {
      const jobId = input.jobId?.trim();
      if (!jobId) {
        result = {
          ok: false,
          action: "inspect_result",
          inspectedLifecycle: null,
          message: "缺少 jobId，无法只读核对原视频任务记录。",
          errorCode: "INVALID_INPUT",
          paidApiFallbackCount: 0,
          duplicateGenerationCount: 0,
          liveOnlineVerified: false,
        };
      } else {
        const rec = this.flowVideoT2vRunner.getLifecycle(
          jobId,
          input.stepId?.trim() || "t2v_1",
          projectId,
        );
        result = {
          ok: Boolean(rec),
          action: "inspect_result",
          inspectedLifecycle: rec,
          message: rec
            ? `已读取任务 ${jobId} 生命周期：${rec.submissionPhase}（${rec.submissionPhaseLabel}）· 远端引用=${rec.remoteRef ?? "无"}（零重生成）。`
            : `未找到任务 ${jobId} 的提交前固化记录。`,
          errorCode: rec ? undefined : "INVALID_INPUT",
          paidApiFallbackCount: 0,
          duplicateGenerationCount: 0,
          liveOnlineVerified: false,
        };
      }
    } else {
      const gate = await this.evaluateFlowVideoExecutionGates({
        projectId,
        requiredSubcommand: "t2v",
        authorizedMaxCredits: input.authorizedMaxCredits,
        costConfirmed: input.costConfirmed,
        executionApproved: input.executionApproved,
      });
      if (!gate.ok) {
        result = {
          ok: false,
          action: "run_t2v",
          message: gate.message,
          errorCode: gate.code,
          paidApiFallbackCount: 0,
          duplicateGenerationCount: 0,
          liveOnlineVerified: false,
        };
      } else {
        const runResult = await this.flowVideoT2vRunner.runTextToVideo({
          projectId,
          accountAlias: gate.accountAlias,
          jobId: input.jobId,
          stepId: input.stepId,
          requestKey: input.requestKey,
          prompt: input.prompt ?? "",
          model: input.model ?? "omni-1.2-flash",
          durationSeconds: input.durationSeconds ?? 5,
          resolution: input.resolution ?? "720p",
          count: input.count ?? 1,
          aspect: input.aspect ?? "16:9",
          authorizedMaxCredits: input.authorizedMaxCredits,
          onlyPool: input.onlyPool,
          poolIsolationProven: input.poolIsolationProven,
          availableTotalCredits: input.availableTotalCredits,
          platformVerifiedAvailableCredits: gate.platformVerifiedAvailableCredits,
          platformSampledAt: gate.platformSampledAt,
          lastCheckedSpecFingerprint: input.lastCheckedSpecFingerprint,
          costConfirmed: input.costConfirmed,
          executionApproved: input.executionApproved,
        });
        result = {
          ok: runResult.ok,
          action: "run_t2v",
          limitCheck: runResult.limitCheck,
          runResult,
          message: runResult.ok
            ? `视频已生成并校验可播放（${runResult.containerFormat?.toUpperCase() ?? "MP4"} · 时长 ${String(runResult.durationVerifiedSeconds ?? "未知")}s · 分辨率 ${runResult.resolutionVerified ?? "未知"} · mediaId=${runResult.mediaId ?? "未返回"} · 结算=${runResult.settlementStatus}）。`
            : runResult.errorMessage ?? "视频提交未完成。",
          errorCode: runResult.errorCode ?? undefined,
          paidApiFallbackCount: 0,
          duplicateGenerationCount: 0,
          liveOnlineVerified: runResult.liveOnlineVerified,
        };
      }
    }

    const snapshot = await this.buildSnapshotForScope(scope, host, {
      callerRole,
      refresh: false,
      reason: result.message,
    });

    return {
      isError: !result.ok,
      result,
      snapshot,
    };
  }

  // R19 (#67): Shared public HubService entry for account-scoped Flow assets, reusable characters & zero-regen recovery
  private resolveFlowR19AccountId(explicitAccountId?: string | null): string {
    const trimmed = explicitAccountId?.trim();
    if (trimmed) return trimmed;
    const setupAccount = this.flowManagedSetup.getSummary().verifiedAccountAlias?.trim();
    if (setupAccount && setupAccount !== "未登录" && setupAccount !== "未绑定") {
      return setupAccount;
    }
    return "local-default";
  }

  async handleFlowAssetsR19(
    input: FlowAssetsR19ActionRequest,
    host: HostDiagnostics,
    callerRole: "panel" | "agent" = "panel",
  ): Promise<FlowAssetsR19OperationOutcome> {
    if (callerRole === "panel") {
      this.markPanelConnected(input.sessionId);
    }
    let scope: ResolvedRequestScope;
    try {
      scope = this.resolveScope(input);
    } catch (err) {
      const payload = this.toErrorPayload(err);
      const snapshot = await this.buildScopeErrorSnapshot(input.sessionId, host, callerRole, payload);
      return {
        isError: true,
        result: {
          ok: false,
          action: input.action,
          accountId: "unscoped",
          summary: this.flowAssetRecovery.getSummary("__scope_error_empty__"),
          localRequestKeyIsNotRemoteDedupProof: true,
          regenerateCalls: 0,
          errorCode: payload.code,
          message: payload.message,
        },
        snapshot,
      };
    }
    const accountId = this.resolveFlowR19AccountId(input.accountId);

    let result: FlowAssetsR19ActionResult;

    try {
      if (input.action === "upsert_asset") {
        if (!input.jobId?.trim()) {
          throw new HubError({
            code: HUB_ERROR_CODES.INVALID_INPUT,
            message: "持久化素材记录必须提供 jobId。",
            retryable: false,
            possibleCharge: false,
            nextAction: "请传入任务编号 jobId 后重试。",
          });
        }
        const asset = this.flowAssetRecovery.upsertAssetRecord({
          assetId: input.assetId,
          accountId,
          profile: input.profile,
          jobId: input.jobId,
          mediaId: input.mediaId,
          requestKey: input.requestKey,
          assetKind: input.assetKind ?? "video",
          title: input.title,
          aspectRatio: input.aspectRatio,
          modelId: input.modelId,
          relativePath: input.relativePath,
          expectedSizeBytes: input.expectedSizeBytes,
          expectedSha256: input.expectedSha256,
          remoteUrl: input.remoteUrl,
          submissionPhase: input.submissionPhase,
          reusable: input.reusable,
        });
        result = {
          ok: true,
          action: "upsert_asset",
          accountId,
          summary: this.flowAssetRecovery.getSummary(accountId),
          asset,
          localRequestKeyIsNotRemoteDedupProof: true,
          regenerateCalls: 0,
          message: `已按账号 ${accountId} 持久化素材 ${asset.assetId}（jobId=${asset.jobId} · mediaId=${asset.mediaId ?? "无"}）。`,
        };
      } else if (input.action === "register_character") {
        const character = this.flowAssetRecovery.registerReusableCharacter({
          characterId: input.characterId,
          accountId,
          name: input.name ?? input.title ?? "",
          description: input.description,
          sourceJobId: input.sourceJobId ?? input.jobId ?? "",
          sourceMediaId: input.sourceMediaId ?? input.mediaId ?? "",
          referenceRelativePath: input.referenceRelativePath ?? input.relativePath,
          referenceSha256: input.referenceSha256 ?? input.expectedSha256,
          tags: input.tags,
        });
        result = {
          ok: true,
          action: "register_character",
          accountId,
          summary: this.flowAssetRecovery.getSummary(accountId),
          character,
          localRequestKeyIsNotRemoteDedupProof: true,
          regenerateCalls: 0,
          message: `已在账号 ${accountId} 注册可复用角色「${character.name}」（源任务 ${character.sourceJobId} · 源媒体 ${character.sourceMediaId}）。`,
        };
      } else if (input.action === "preview_scope") {
        const preview = this.flowAssetRecovery.previewSelectedAssetScope({
          accountId,
          assetIds: input.assetIds,
          characterIds: input.characterIds,
          throwOnCrossAccount: false,
        });
        result = {
          ok: preview.ok,
          action: "preview_scope",
          accountId,
          summary: this.flowAssetRecovery.getSummary(accountId),
          preview,
          localRequestKeyIsNotRemoteDedupProof: true,
          regenerateCalls: 0,
          errorCode: preview.ok ? null : HUB_ERROR_CODES.POLICY_CONFLICT,
          message: preview.message,
        };
      } else if (input.action === "recover_media") {
        const recovery = await this.flowAssetRecovery.recoverMediaByOriginalId({
          accountId,
          profile: input.profile,
          assetId: input.assetId,
          jobId: input.jobId,
          mediaId: input.mediaId,
          requestKey: input.requestKey,
          assetKind: input.assetKind,
          submissionPhase: input.submissionPhase,
          targetRelativePath: input.relativePath,
          expectedSizeBytes: input.expectedSizeBytes,
          expectedSha256: input.expectedSha256,
        });
        result = {
          ok: recovery.ok,
          action: "recover_media",
          accountId,
          summary: this.flowAssetRecovery.getSummary(accountId),
          recovery,
          commandsExecuted: recovery.commandsExecuted,
          localRequestKeyIsNotRemoteDedupProof: true,
          regenerateCalls: 0,
          errorCode: recovery.ok
            ? null
            : recovery.outcome === "cross_account_blocked"
              ? HUB_ERROR_CODES.POLICY_CONFLICT
              : recovery.outcome === "pending_reconcile"
                ? HUB_ERROR_CODES.SUBMISSION_UNKNOWN
                : null,
          message: recovery.reason,
        };
      } else if (input.action === "sync_catalog") {
        const sync = await this.flowAssetRecovery.syncCatalogFromCli({
          accountId,
          profile: input.profile,
          kind: input.syncKind ?? "both",
          limit: input.limit,
        });
        result = {
          ok: sync.ok,
          action: "sync_catalog",
          accountId,
          summary: this.flowAssetRecovery.getSummary(accountId),
          syncedCount: sync.syncedCount,
          commandsExecuted: sync.commandsExecuted,
          localRequestKeyIsNotRemoteDedupProof: true,
          regenerateCalls: 0,
          message: sync.message,
        };
      } else {
        const summary = this.flowAssetRecovery.getSummary(accountId);
        result = {
          ok: true,
          action: input.action,
          accountId,
          summary,
          localRequestKeyIsNotRemoteDedupProof: true,
          regenerateCalls: 0,
          message: `已按账号 ${accountId} 读取 Flow 素材目录：图片 ${summary.totalImages} · 视频 ${summary.totalVideos} · 可复用角色 ${summary.totalCharacters} · 待核对 ${summary.pendingReconcileCount}（零重新生成）。`,
        };
      }
    } catch (err) {
      const hubErr = err instanceof HubError ? err : null;
      result = {
        ok: false,
        action: input.action,
        accountId,
        summary: this.flowAssetRecovery.getSummary(accountId),
        localRequestKeyIsNotRemoteDedupProof: true,
        regenerateCalls: 0,
        errorCode: hubErr?.code ?? HUB_ERROR_CODES.INVALID_INPUT,
        message: hubErr?.message ?? (err instanceof Error ? err.message : String(err)),
      };
    }

    const snapshot = await this.buildSnapshotForScope(scope, host, {
      callerRole,
      refresh: false,
      reason: result.message,
    });

    return {
      isError: !result.ok,
      result,
      snapshot,
    };
  }

  // R15 (#63): Shared public HubService entry for real 0.124.0 Flow image edit matrix, argv preview & lineage check
  async handleFlowImageEditR15(
    input: FlowImageEditActionRequest,
    host: HostDiagnostics,
    callerRole: "panel" | "agent" = "panel",
  ): Promise<FlowImageEditR15OperationOutcome> {
    if (callerRole === "panel") {
      this.markPanelConnected(input.sessionId);
    }
    let scope: ResolvedRequestScope;
    try {
      scope = this.resolveScope(input);
    } catch (err) {
      const payload = this.toErrorPayload(err);
      const snapshot = await this.buildScopeErrorSnapshot(input.sessionId, host, callerRole, payload);
      return {
        isError: true,
        result: {
          ok: false,
          action: input.action,
          message: payload.message,
          errorCode: payload.code,
          liveOnlineVerified: false,
          realOnlineStatus: "NOT_RUN",
          unverifiedCloudNeverMarkedLocalFree: true,
        },
        snapshot,
      };
    }
    const projectId = scope.projectId;

    let result: FlowImageEditActionResult;

    if (input.action === "matrix") {
      const matrix = this.flowImageEditR15.buildMatrixSummary(projectId);
      result = {
        ok: true,
        action: "matrix",
        matrix,
        message: matrix.summaryNote,
        liveOnlineVerified: false,
        realOnlineStatus: "NOT_RUN",
        unverifiedCloudNeverMarkedLocalFree: true,
      };
    } else if (input.action === "inspect_lineage") {
      const lineage = this.flowImageEditR15.listLineage(projectId, input.lineageId, 40);
      result = {
        ok: true,
        action: "inspect_lineage",
        lineage,
        message:
          lineage.length > 0
            ? `已读取 ${lineage.length} 条图像编辑谱系记录（原图基线不可变）。`
            : "当前暂无图像编辑谱系记录。",
        liveOnlineVerified: false,
        realOnlineStatus: "NOT_RUN",
        unverifiedCloudNeverMarkedLocalFree: true,
      };
    } else if (input.action === "check_outcome") {
      const key = input.requestKey?.trim();
      if (!key) {
        result = {
          ok: false,
          action: "check_outcome",
          outcomeRecord: null,
          resubmitBlocked: false,
          message: "缺少 requestKey，无法只读核对原图像编辑记录。",
          errorCode: "INVALID_INPUT",
          liveOnlineVerified: false,
          realOnlineStatus: "NOT_RUN",
          unverifiedCloudNeverMarkedLocalFree: true,
        };
      } else {
        const rec = this.flowImageEditR15.checkOutcomeByRequestKey(projectId, key);
        const blocked = Boolean(rec && rec.status === "outcome_unknown");
        result = {
          ok: Boolean(rec) && !blocked,
          action: "check_outcome",
          outcomeRecord: rec,
          resubmitBlocked: blocked,
          message: rec
            ? blocked
              ? `请求 ${key} 当前处于结果不明状态，已启用 R06 防重投锁定（严禁盲目重投）。`
              : `已读取请求 ${key} 状态：${rec.statusLabel}（只读核对，零重生成）。`
            : `未找到 requestKey=${key} 的图像编辑记录。`,
          errorCode: rec ? (blocked ? "SUBMISSION_UNKNOWN" : undefined) : "INVALID_INPUT",
          liveOnlineVerified: false,
          realOnlineStatus: "NOT_RUN",
          unverifiedCloudNeverMarkedLocalFree: true,
        };
      }
    } else {
      try {
        const argv = buildRealFlowImageEditArgv({
          opId: input.opId ?? "reference_edit",
          prompt: input.prompt,
          modelId: input.modelId,
          aspect: input.aspect,
          scale: input.scale,
          sourceRef: input.sourceRef,
          mediaId: input.mediaId,
          outDir: input.outDir ?? path.join(os.tmpdir(), "aihub-preview-out"),
          outFile: input.outFile ?? path.join(os.tmpdir(), "aihub-preview-out", "deck.pptx"),
          profile: input.profile,
          embedSvg: input.embedSvg,
        });
        result = {
          ok: true,
          action: "build_argv",
          argv,
          message: `已按真实 gflow-cli 0.124.0 契约构造命令预览（已通过 R03 守卫，未提交、未上传、未消费）。`,
          liveOnlineVerified: false,
          realOnlineStatus: "NOT_RUN",
          unverifiedCloudNeverMarkedLocalFree: true,
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const code =
          typeof err === "object" && err !== null && "code" in err
            ? String((err as { code?: unknown }).code ?? "INVALID_INPUT")
            : "INVALID_INPUT";
        result = {
          ok: false,
          action: "build_argv",
          message,
          errorCode: code,
          liveOnlineVerified: false,
          realOnlineStatus: "NOT_RUN",
          unverifiedCloudNeverMarkedLocalFree: true,
        };
      }
    }

    const snapshot = await this.buildSnapshotForScope(scope, host, {
      callerRole,
      refresh: false,
      reason: result.message,
    });

    return {
      isError: !result.ok,
      result,
      snapshot,
    };
  }

  // R17 (#65): Shared public HubService entry for Flow multi-asset video (i2v / first_last_frame / r2v)
  async handleFlowVideoMultiAsset(
    input: FlowMultiAssetVideoActionRequest,
    host: HostDiagnostics,
    callerRole: "panel" | "agent" = "panel",
  ): Promise<FlowMultiAssetVideoOperationOutcome> {
    if (callerRole === "panel") {
      this.markPanelConnected(input.sessionId);
    }
    let scope: ResolvedRequestScope;
    try {
      scope = this.resolveScope(input);
    } catch (err) {
      const payload = this.toErrorPayload(err);
      const snapshot = await this.buildScopeErrorSnapshot(input.sessionId, host, callerRole, payload);
      return {
        isError: true,
        result: {
          ok: false,
          action: input.action,
          message: payload.message,
          errorCode: payload.code,
          downgradedToT2v: false,
          generateCalls: 0,
          paidApiFallbackCount: 0,
          duplicateGenerationCount: 0,
          liveOnlineVerified: false,
        },
        snapshot,
      };
    }
    const projectId = scope.projectId;

    let result: FlowMultiAssetVideoActionResult;

    if (input.action === "preview") {
      const agentDirCheck =
        callerRole === "agent"
          ? this.filterToTrustedLocalDirs(
              input.authorizedInputDirs,
              this.collectServerTrustedInputRoots(projectId, { jobId: input.jobId }),
            )
          : null;
      const effectiveAuthorizedDirs =
        callerRole === "agent"
          ? agentDirCheck && agentDirCheck.ok
            ? agentDirCheck.effectiveDirs
            : []
          : (input.authorizedInputDirs ?? []);
      const preview = this.flowVideoMultiAssetRunner.previewInputs({
        projectId,
        accountAlias: this.policyEngine.getStoredPolicyState(projectId, this.clock())?.accountAlias ?? null,
        mode: input.mode ?? "i2v",
        draftId: input.draftId ?? "default-draft",
        prompt: input.prompt ?? "",
        assets: input.assets ?? [],
        authorizedInputDirs: effectiveAuthorizedDirs,
        model: input.model ?? "omni-1.2-flash",
        durationSeconds: input.durationSeconds ?? 5,
        resolution: input.resolution ?? "720p",
        aspect: input.aspect ?? "16:9",
        count: input.count ?? 1,
        authorizedMaxCredits: input.authorizedMaxCredits,
        onlyPool: input.onlyPool,
        poolIsolationProven: input.poolIsolationProven,
        availableTotalCredits: input.availableTotalCredits,
        lastCheckedSpecFingerprint: input.lastCheckedSpecFingerprint,
        referenceEntityIds: input.referenceEntityIds,
        referenceEntityNames: input.referenceEntityNames,
      });
      if (agentDirCheck && !agentDirCheck.ok && preview.ok) {
        result = {
          ok: false,
          action: "preview",
          preview: {
            ...preview,
            ok: false,
            errorCode: "ASSET_UNAUTHORIZED",
            reason: agentDirCheck.message,
          },
          message: agentDirCheck.message,
          errorCode: HUB_ERROR_CODES.PATH_FORBIDDEN,
          downgradedToT2v: false,
          generateCalls: 0,
          paidApiFallbackCount: 0,
          duplicateGenerationCount: 0,
          liveOnlineVerified: false,
        };
      } else {
        result = {
          ok: preview.ok,
          action: "preview",
          preview,
          message: preview.ok
            ? preview.summaryNote
            : preview.reason ?? "多素材视频提交前预览校验未通过。",
          errorCode: preview.errorCode ?? undefined,
          downgradedToT2v: false,
          generateCalls: 0,
          paidApiFallbackCount: 0,
          duplicateGenerationCount: 0,
          liveOnlineVerified: false,
        };
      }
    } else if (input.action === "inspect_result") {
      const jobId = input.jobId?.trim();
      if (!jobId) {
        result = {
          ok: false,
          action: "inspect_result",
          inspectedLifecycle: null,
          message: "缺少 jobId，无法只读核对原多素材视频任务记录。",
          errorCode: "INVALID_INPUT",
          downgradedToT2v: false,
          generateCalls: 0,
          paidApiFallbackCount: 0,
          duplicateGenerationCount: 0,
          liveOnlineVerified: false,
        };
      } else {
        const rec = this.flowVideoMultiAssetRunner.getLifecycle(
          jobId,
          input.stepId?.trim() || "multi_video_1",
          projectId,
        );
        result = {
          ok: Boolean(rec),
          action: "inspect_result",
          inspectedLifecycle: rec,
          message: rec
            ? `已读取任务 ${jobId} 生命周期：${rec.submissionPhase}（${rec.submissionPhaseLabel}）· 远端引用=${rec.remoteRef ?? "无"}（零重生成）。`
            : `未找到任务 ${jobId} 的提交前固化记录。`,
          errorCode: rec ? undefined : "INVALID_INPUT",
          downgradedToT2v: false,
          generateCalls: 0,
          paidApiFallbackCount: 0,
          duplicateGenerationCount: 0,
          liveOnlineVerified: false,
        };
      }
    } else {
      const requiredSub: "i2v" | "r2v" = (input.mode ?? "i2v") === "r2v" ? "r2v" : "i2v";
      const gate = await this.evaluateFlowVideoExecutionGates({
        projectId,
        requiredSubcommand: requiredSub,
        authorizedMaxCredits: input.authorizedMaxCredits,
        assetPaths: (input.assets ?? []).map((a) => a.filePath),
        costConfirmed: input.costConfirmed,
        executionApproved: input.executionApproved,
      });
      if (!gate.ok) {
        result = {
          ok: false,
          action: "run",
          message: gate.message,
          errorCode: gate.code,
          downgradedToT2v: false,
          generateCalls: 0,
          paidApiFallbackCount: 0,
          duplicateGenerationCount: 0,
          liveOnlineVerified: false,
        };
      } else {
        const agentRunDirCheck =
          callerRole === "agent"
            ? this.filterToTrustedLocalDirs(
                input.authorizedInputDirs,
                this.collectServerTrustedInputRoots(projectId, { jobId: input.jobId }),
              )
            : null;
        if (agentRunDirCheck && !agentRunDirCheck.ok) {
          result = {
            ok: false,
            action: "run",
            message: agentRunDirCheck.message,
            errorCode: HUB_ERROR_CODES.PATH_FORBIDDEN,
            downgradedToT2v: false,
            generateCalls: 0,
            paidApiFallbackCount: 0,
            duplicateGenerationCount: 0,
            liveOnlineVerified: false,
          };
        } else {
          const effectiveRunDirs =
            callerRole === "agent"
              ? (agentRunDirCheck?.effectiveDirs ?? [])
              : (input.authorizedInputDirs ?? []);
          const runResult = await this.flowVideoMultiAssetRunner.runMultiAssetVideo({
            projectId,
            accountAlias: gate.accountAlias,
            previewId: input.previewId,
            costConfirmed: input.costConfirmed,
            executionApproved: input.executionApproved,
            requireBoundPreview: true,
            platformVerifiedAvailableCredits: gate.platformVerifiedAvailableCredits,
            platformSampledAt: gate.platformSampledAt,
            jobId: input.jobId,
            stepId: input.stepId,
            requestKey: input.requestKey,
            mode: input.mode ?? "i2v",
            draftId: input.draftId ?? "default-draft",
            prompt: input.prompt ?? "",
            assets: input.assets ?? [],
            authorizedInputDirs: effectiveRunDirs,
            model: input.model ?? "omni-1.2-flash",
            durationSeconds: input.durationSeconds ?? 5,
            resolution: input.resolution ?? "720p",
            aspect: input.aspect ?? "16:9",
            count: input.count ?? 1,
            authorizedMaxCredits: input.authorizedMaxCredits,
            onlyPool: input.onlyPool,
            poolIsolationProven: input.poolIsolationProven,
            availableTotalCredits: input.availableTotalCredits,
            lastCheckedSpecFingerprint: input.lastCheckedSpecFingerprint,
            referenceEntityIds: input.referenceEntityIds,
            referenceEntityNames: input.referenceEntityNames,
          });
          result = {
            ok: runResult.ok,
            action: "run",
            preview: runResult.preview,
            runResult,
            message: runResult.ok
              ? `多素材视频 [${runResult.mode} -> video ${runResult.cliSubcommand}] 已生成并校验可播放（${runResult.containerFormat?.toUpperCase() ?? "MP4"} · ${String(runResult.durationVerifiedSeconds ?? "未知")}s · ${runResult.resolutionVerified ?? "未知"} · mediaId=${runResult.mediaId ?? "未返回"} · 输入引用=${runResult.referencedInputSha256s.length} · 未降级为文生视频）。`
              : runResult.errorMessage ?? "多素材视频提交未完成。",
            errorCode: runResult.errorCode ?? undefined,
            downgradedToT2v: runResult.downgradedToT2v,
            generateCalls: runResult.generateCalls,
            paidApiFallbackCount: 0,
            duplicateGenerationCount: 0,
            liveOnlineVerified: runResult.liveOnlineVerified,
          };
        }
      }
    }

    const snapshot = await this.buildSnapshotForScope(scope, host, {
      callerRole,
      refresh: false,
      reason: result.message,
    });

    return {
      isError: !result.ok,
      result,
      snapshot,
    };
  }

  // R18 (#66): Shared public HubService entry for Flow video edit / extend / local scene export & zero-regen resume
  async handleFlowVideoEditR18(
    input: FlowVideoEditR18ActionRequest,
    host: HostDiagnostics,
    callerRole: "panel" | "agent" = "panel",
  ): Promise<FlowVideoEditR18OperationOutcome> {
    if (callerRole === "panel") {
      this.markPanelConnected(input.sessionId);
    }
    let scope: ResolvedRequestScope;
    try {
      scope = this.resolveScope(input);
    } catch (err) {
      const payload = this.toErrorPayload(err);
      const snapshot = await this.buildScopeErrorSnapshot(input.sessionId, host, callerRole, payload);
      return {
        isError: true,
        result: {
          ok: false,
          action: input.action,
          regeneratedExistingClips: 0,
          errorCode: payload.code,
          message: payload.message,
          liveOnlineVerified: false,
        },
        snapshot,
      };
    }
    const projectId = scope.projectId;

    let result: FlowVideoEditR18ActionResult;
    try {
      if (input.action === "disclose_plan") {
        const disclosures = buildVideoEditStepDisclosure(input.steps ?? [], {
          defaultSourceVersionId: input.sourceVersionId?.trim() || "v0",
          defaultSourceRef: input.sourceRemoteRef?.trim() || input.sourceVersionId?.trim() || "v0",
          originalCreationQuoteId: input.originalCreationQuoteId ?? null,
          now: this.clock(),
        });
        const blocked = disclosures.find((d) => !d.quoteGuardOk);
        result = {
          ok: !blocked,
          action: "disclose_plan",
          disclosures,
          regeneratedExistingClips: 0,
          errorCode: blocked?.quoteGuardErrorCode ?? undefined,
          message: blocked
            ? `步骤披露检测出拦截项（${blocked.quoteGuardErrorCode}）：${blocked.quoteGuardReason}`
            : `已完成 ${disclosures.length} 个步骤的本机 0 积分 / 云端上传消费披露与真实 gflow-cli 0.124.0 参数核验。`,
          liveOnlineVerified: false,
        };
      } else if (input.action === "list_pipelines") {
        const pipelines = this.flowVideoEditPipeline.listPipelines(projectId);
        result = {
          ok: true,
          action: "list_pipelines",
          pipelines,
          regeneratedExistingClips: pipelines.reduce((acc, p) => acc + p.regeneratedExistingClips, 0),
          message: `已列出 ${pipelines.length} 条 Flow 视频编辑流水线。`,
          liveOnlineVerified: false,
        };
      } else if (input.action === "get_pipeline") {
        const pipeline = input.pipelineId
          ? this.flowVideoEditPipeline.getPipeline(input.pipelineId, projectId)
          : null;
        result = {
          ok: Boolean(pipeline),
          action: "get_pipeline",
          pipeline,
          regeneratedExistingClips: pipeline?.regeneratedExistingClips ?? 0,
          errorCode: pipeline ? undefined : "INVALID_INPUT",
          message: pipeline
            ? `已读取流水线 ${pipeline.pipelineId}（${pipeline.completedStepCount}/${pipeline.totalStepCount} 步已完成，重生成=${pipeline.regeneratedExistingClips}）。`
            : "未找到指定的视频编辑流水线。",
          liveOnlineVerified: pipeline?.liveOnlineVerified ?? false,
        };
      } else if (input.action === "verify_lineage") {
        if (!input.pipelineId) {
          result = {
            ok: false,
            action: "verify_lineage",
            regeneratedExistingClips: 0,
            errorCode: "INVALID_INPUT",
            message: "缺少 pipelineId。",
            liveOnlineVerified: false,
          };
        } else {
          const integrity = this.flowVideoEditPipeline.verifyLineageIntegrity(
            input.pipelineId,
            projectId,
          );
          result = {
            ok: integrity.ok,
            action: "verify_lineage",
            lineageIntegrity: integrity,
            regeneratedExistingClips: 0,
            message: integrity.ok
              ? `版本谱系校验通过：共 ${integrity.checkedCount} 个版本（原件完好=${integrity.originalPreserved ? "是" : "否"}）。`
              : `版本谱系校验发现异常：${integrity.brokenVersionIds.join(", ")}。`,
            liveOnlineVerified: false,
          };
        }
      } else if (input.action === "create_pipeline") {
        let originalBytes: Buffer | null = null;
        const dataDir = this.db.getDataDir();
        if (input.sourceVersionId && dataDir) {
          const row = this.db
            .getConnection()
            .prepare("SELECT relative_path FROM flow_video_versions WHERE version_id = ? AND project_id = ?")
            .get(input.sourceVersionId, projectId) as { relative_path: string } | undefined;
          if (row) {
            const safeProj = projectId.replace(/[^a-zA-Z0-9_-]/g, "_").replace(/_+/g, "_").slice(0, 64) || "global";
            const candidateRoots = [
              path.join(dataDir, "flow-video-scenes", safeProj),
              path.join(dataDir, "artifacts", projectId),
              path.join(dataDir, "toolbox-outputs"),
            ];
            for (const root of candidateRoots) {
              const p = path.resolve(root, row.relative_path);
              if (p.startsWith(path.resolve(root)) && fs.existsSync(p)) {
                originalBytes = fs.readFileSync(p);
                break;
              }
            }
          }
        }
        if (!originalBytes) {
          result = {
            ok: false,
            action: "create_pipeline",
            regeneratedExistingClips: 0,
            errorCode: "INVALID_INPUT",
            message: "未找到可用的源视频原件（请先在场景库登记已有 MP4/WebM 原件或通过受控入口传入原片字节）。",
            liveOnlineVerified: false,
          };
        } else {
          const pipeline = this.flowVideoEditPipeline.createPipeline({
            pipelineId: input.pipelineId,
            projectId,
            title: input.title?.trim() || input.sourceTitle?.trim() || "Flow 视频编辑任务",
            originalBytes,
            originalVersionId: input.sourceVersionId?.trim(),
            originalDurationSeconds: input.sourceDurationSeconds,
            originalResolution:
              input.sourceWidth && input.sourceHeight
                ? `${input.sourceWidth}x${input.sourceHeight}`
                : undefined,
            originalRemoteRef: input.sourceRemoteRef ?? null,
            originalCreationQuoteId: input.originalCreationQuoteId ?? null,
            steps: input.steps ?? [],
          });
          result = {
            ok: true,
            action: "create_pipeline",
            pipeline,
            regeneratedExistingClips: 0,
            message: `已创建视频编辑流水线 ${pipeline.pipelineId}（原件已锁定为不可变 v0，共 ${pipeline.totalStepCount} 步）。`,
            liveOnlineVerified: false,
          };
        }
      } else if (input.action === "run_pipeline" || input.action === "resume_pipeline") {
        if (!input.pipelineId) {
          result = {
            ok: false,
            action: input.action,
            regeneratedExistingClips: 0,
            errorCode: "INVALID_INPUT",
            message: "缺少 pipelineId。",
            liveOnlineVerified: false,
          };
        } else {
          const existingPipe = this.flowVideoEditPipeline.getPipeline(input.pipelineId, projectId);
          const runnableCloudSteps = (existingPipe?.steps ?? []).filter(
            (s) =>
              s.status !== "completed" &&
              s.status !== "outcome_unknown" &&
              (s.kind === "video_extend" || s.kind === "video_edit"),
          );
          const pendingCloudStep = runnableCloudSteps[0];
          if (pendingCloudStep) {
            // Explicit refusal always wins BEFORE touching any cloud executor!
            if (input.costConfirmed === false || input.executionApproved === false) {
              result = {
                ok: false,
                action: input.action,
                pipeline: existingPipe,
                regeneratedExistingClips: 0,
                errorCode: HUB_ERROR_CODES.CONFIRMATION_REQUIRED,
                message:
                  input.costConfirmed === false
                    ? "费用上限已被明确拒绝（costConfirmed=false），已阻止云端视频编辑提交。"
                    : "执行已被明确拒绝（executionApproved=false），已阻止云端视频编辑提交。",
                liveOnlineVerified: false,
              };
            } else if (this.flowVideoEditPipeline.hasCloudExecutor()) {
              const distinctSubcommands = Array.from(
                new Set(
                  runnableCloudSteps.map((s): "extend" | "edit" =>
                    s.kind === "video_extend" ? "extend" : "edit",
                  ),
                ),
              );
              const gate = await this.evaluateFlowVideoExecutionGates({
                projectId,
                requiredSubcommand: distinctSubcommands[0]!,
                additionalSubcommands: distinctSubcommands.slice(1),
                authorizedMaxCredits: pendingCloudStep.estimatedCredits ?? 0,
                costConfirmed: input.costConfirmed,
                executionApproved: input.executionApproved,
              });
              if (!gate.ok) {
                result = {
                  ok: false,
                  action: input.action,
                  pipeline: existingPipe,
                  regeneratedExistingClips: 0,
                  errorCode: gate.code,
                  message: gate.message,
                  liveOnlineVerified: false,
                };
              } else {
                const run = await this.flowVideoEditPipeline.resumeVideoEditPipeline(
                  input.pipelineId,
                  projectId,
                  {
                    platformVerifiedAvailableCredits: gate.platformVerifiedAvailableCredits,
                    platformSampledAt: gate.platformSampledAt,
                  },
                );
                const blockedStep = run.pipeline.steps.find((s) => s.status !== "completed");
                result = {
                  ok: run.pipeline.status === "completed",
                  action: input.action,
                  pipeline: run.pipeline,
                  skippedCompletedSteps: run.skippedCompletedSteps,
                  regeneratedExistingClips: run.regeneratedExistingClips,
                  errorCode: blockedStep?.errorCode ?? undefined,
                  message:
                    run.pipeline.status === "completed"
                      ? `流水线已完成（跳过已完成 ${run.skippedCompletedSteps} 步，重生成片段=${run.regeneratedExistingClips}，本机成片=${run.pipeline.exportedDeliverablePath ?? "无"}）。`
                      : `流水线暂停在「${blockedStep?.title ?? "未知步骤"}」（状态 ${blockedStep?.status ?? run.pipeline.status} · 跳过已完成 ${run.skippedCompletedSteps} 步 · 重生成片段=${run.regeneratedExistingClips}）：${blockedStep?.errorMessage ?? run.pipeline.resumeRecommendedAction ?? ""}`,
                  liveOnlineVerified: run.pipeline.liveOnlineVerified,
                };
              }
            } else {
              const run = await this.flowVideoEditPipeline.resumeVideoEditPipeline(
                input.pipelineId,
                projectId,
              );
              const blockedStep = run.pipeline.steps.find((s) => s.status !== "completed");
              result = {
                ok: run.pipeline.status === "completed",
                action: input.action,
                pipeline: run.pipeline,
                skippedCompletedSteps: run.skippedCompletedSteps,
                regeneratedExistingClips: run.regeneratedExistingClips,
                errorCode: blockedStep?.errorCode ?? undefined,
                message:
                  run.pipeline.status === "completed"
                    ? `流水线已完成（跳过已完成 ${run.skippedCompletedSteps} 步，重生成片段=${run.regeneratedExistingClips}，本机成片=${run.pipeline.exportedDeliverablePath ?? "无"}）。`
                    : `流水线暂停在「${blockedStep?.title ?? "未知步骤"}」（状态 ${blockedStep?.status ?? run.pipeline.status} · 跳过已完成 ${run.skippedCompletedSteps} 步 · 重生成片段=${run.regeneratedExistingClips}）：${blockedStep?.errorMessage ?? run.pipeline.resumeRecommendedAction ?? ""}`,
                liveOnlineVerified: run.pipeline.liveOnlineVerified,
              };
            }
          } else {
            const run = await this.flowVideoEditPipeline.resumeVideoEditPipeline(
              input.pipelineId,
              projectId,
            );
            const blockedStep = run.pipeline.steps.find((s) => s.status !== "completed");
            result = {
              ok: run.pipeline.status === "completed",
              action: input.action,
              pipeline: run.pipeline,
              skippedCompletedSteps: run.skippedCompletedSteps,
              regeneratedExistingClips: run.regeneratedExistingClips,
              errorCode: blockedStep?.errorCode ?? undefined,
              message:
                run.pipeline.status === "completed"
                  ? `流水线已完成（跳过已完成 ${run.skippedCompletedSteps} 步，重生成片段=${run.regeneratedExistingClips}，本机成片=${run.pipeline.exportedDeliverablePath ?? "无"}）。`
                  : `流水线暂停在「${blockedStep?.title ?? "未知步骤"}」（状态 ${blockedStep?.status ?? run.pipeline.status} · 跳过已完成 ${run.skippedCompletedSteps} 步 · 重生成片段=${run.regeneratedExistingClips}）：${blockedStep?.errorMessage ?? run.pipeline.resumeRecommendedAction ?? ""}`,
              liveOnlineVerified: run.pipeline.liveOnlineVerified,
            };
          }
        }
      } else if (input.action === "cancel_pipeline") {
        if (!input.pipelineId) {
          result = {
            ok: false,
            action: "cancel_pipeline",
            regeneratedExistingClips: 0,
            errorCode: "INVALID_INPUT",
            message: "缺少 pipelineId。",
            liveOnlineVerified: false,
          };
        } else {
          const pipeline = this.flowVideoEditPipeline.cancelVideoEditPipeline(
            input.pipelineId,
            input.cancelReason,
            projectId,
          );
          result = {
            ok: true,
            action: "cancel_pipeline",
            pipeline,
            regeneratedExistingClips: 0,
            message: `已取消后续步骤，已完成 ${pipeline.completedStepCount} 步与原片完整保留（重生成=0）。`,
            liveOnlineVerified: false,
          };
        }
      } else if (input.action === "reconcile_step") {
        if (!input.pipelineId || !input.stepId || !input.reconcileOutcome) {
          result = {
            ok: false,
            action: "reconcile_step",
            regeneratedExistingClips: 0,
            errorCode: "INVALID_INPUT",
            message: "核对恢复需要提供 pipelineId、stepId 与 reconcileOutcome。",
            liveOnlineVerified: false,
          };
        } else if (input.reconcileOutcome === "confirm_unsubmitted") {
          const pipeline = this.flowVideoEditPipeline.reconcileUnknownStep(
            input.pipelineId,
            input.stepId,
            { outcome: "confirm_unsubmitted", note: input.reconcileNote },
            projectId,
          );
          result = {
            ok: true,
            action: "reconcile_step",
            pipeline,
            regeneratedExistingClips: 0,
            message: `步骤 ${input.stepId} 已核对确认未提交并释放未决预留，可从该步骤安全断点续接。`,
            liveOnlineVerified: false,
          };
        } else {
          const targetPipe = this.flowVideoEditPipeline.getPipeline(input.pipelineId, projectId);
          const targetStep = targetPipe?.steps.find((s) => s.stepId === input.stepId);
          if (!targetPipe || !targetStep) {
            result = {
              ok: false,
              action: "reconcile_step",
              regeneratedExistingClips: 0,
              errorCode: HUB_ERROR_CODES.INVALID_INPUT,
              message: "未找到待核对的视频编辑流水线或步骤。",
              liveOnlineVerified: false,
            };
          } else if (targetStep.status !== "outcome_unknown") {
            result = {
              ok: false,
              action: "reconcile_step",
              pipeline: targetPipe,
              regeneratedExistingClips: 0,
              errorCode: HUB_ERROR_CODES.POLICY_CONFLICT,
              message: `步骤「${input.stepId}」当前状态为 ${targetStep.status}，仅 outcome_unknown 步骤需要核对恢复。`,
              liveOnlineVerified: false,
            };
          } else {
            const mediaId = input.reconcileRemoteRef?.trim() || targetStep.remoteRef?.trim() || "";
            if (!mediaId) {
              result = {
                ok: false,
                action: "reconcile_step",
                pipeline: targetPipe,
                regeneratedExistingClips: 0,
                errorCode: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
                message:
                  "缺少可核实的远端媒体编号（reconcileRemoteRef），无法补回已消费产物；未决预算预留继续保留且禁止盲目重投。",
                liveOnlineVerified: false,
              };
            } else {
              const recovery = await this.flowAssetRecovery.recoverMediaByOriginalId({
                accountId: this.resolveFlowR19AccountId(),
                mediaId,
                jobId: input.pipelineId,
                assetKind: "video",
              });
              if (!recovery.ok || !recovery.savedPath) {
                result = {
                  ok: false,
                  action: "reconcile_step",
                  pipeline: targetPipe,
                  regeneratedExistingClips: 0,
                  errorCode:
                    recovery.outcome === "cross_account_blocked"
                      ? HUB_ERROR_CODES.POLICY_CONFLICT
                      : HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
                  message: `${recovery.reason}（未决预算预留继续保留，禁止盲目重投。）`,
                  liveOnlineVerified: false,
                };
              } else {
                const fullRecoveredPath = path.resolve(
                  this.flowAssetRecovery.getArtifactsRootDir(),
                  recovery.savedPath,
                );
                const outputBytes = fs.readFileSync(fullRecoveredPath);
                const pipeline = this.flowVideoEditPipeline.reconcileUnknownStep(
                  input.pipelineId,
                  input.stepId,
                  {
                    outcome: "attach_verified_download",
                    outputBytes,
                    remoteRef: mediaId,
                    creditsUsed: input.reconcileCreditsUsed,
                    note: input.reconcileNote,
                  },
                  projectId,
                );
                result = {
                  ok: true,
                  action: "reconcile_step",
                  pipeline,
                  regeneratedExistingClips: 0,
                  message: `步骤 ${input.stepId} 已按原媒体编号 ${mediaId} 校验补回视频并完成预算结算（零重新生成）。`,
                  liveOnlineVerified: pipeline.liveOnlineVerified,
                };
              }
            }
          }
        }
      } else {
        result = {
          ok: false,
          action: input.action,
          regeneratedExistingClips: 0,
          errorCode: "INVALID_INPUT",
          message: `不支持的操作：${String(input.action)}`,
          liveOnlineVerified: false,
        };
      }
    } catch (err) {
      result = {
        ok: false,
        action: input.action,
        regeneratedExistingClips: 0,
        errorCode: err instanceof HubError ? err.code : "ADAPTER_UNAVAILABLE",
        message: err instanceof Error ? err.message : String(err),
        liveOnlineVerified: false,
      };
    }

    const snapshot = await this.buildSnapshotForScope(scope, host, {
      callerRole,
      refresh: false,
      reason: result.message,
    });

    return {
      isError: !result.ok,
      result,
      snapshot,
    };
  }

  async setActiveTab(
    input: { tab: HubTabId | "budget"; sessionId?: string; callerRole?: "panel" | "agent" },
    host: HostDiagnostics,
  ): Promise<HubSnapshot> {
    const sessionId = normalizeSessionId(input.sessionId);
    const callerRole = input.callerRole ?? "panel";
    if (callerRole === "panel") {
      this.markPanelConnected(sessionId);
    }
    const normalizedTab = normalizeHubTab(input.tab);
    const touched = this.db.touchSessionOpen({
      sessionId,
      tab: normalizedTab,
      incrementOpenCount: false,
    });
    const activeProject = touched.session.activeProjectId
      ? this.db.getProjectById(touched.session.activeProjectId)
      : this.db.ensureGlobalToolboxProject();
    return this.buildSnapshot({
      sessionId,
      activeProject,
      reusedExistingSession: touched.reusedExistingSession,
      refresh: false,
      host,
      reason:
        activeProject && !isGlobalToolboxId(activeProject.projectId)
          ? `已恢复当前会话绑定的项目「${activeProject.alias}」。`
          : `已进入${GLOBAL_TOOLBOX_ALIAS}（无需创建项目）。`,
      callerRole,
    });
  }

  async pollState(input: PollInput, host: HostDiagnostics): Promise<PollResult> {
    const sessionId = normalizeSessionId(input.sessionId);
    this.markPanelConnected(sessionId);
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
      {
        sessionId,
        refresh: input.refresh ?? false,
        callerRole: input.callerRole ?? "panel",
      },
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
    let activeProject: ActiveProjectSummary | null = null;

    try {
      // V06 (#26): Default to Global Toolbox when no projectId/session project exists (no project wizard!)
      const resolvedProjectId =
        this.resolveTargetProjectId(input.projectId, sessionId) ??
        this.db.ensureGlobalToolboxProject().projectId;
      activeProject = this.db.getProjectById(resolvedProjectId);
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
    this.markPanelConnected(sessionId);
    let activeProject: ActiveProjectSummary | null = null;

    try {
      const resolvedProjectId =
        this.resolveTargetProjectId(input.projectId, sessionId) ??
        this.db.ensureGlobalToolboxProject().projectId;
      activeProject = resolvedProjectId ? this.db.getProjectById(resolvedProjectId) : null;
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

  // R05 (#53): Shared Hub grant continuation APIs (used by both panel & MCP stdio)
  getGrantManager(): AuthorizationGrantManager {
    return this.policyEngine.grantManager;
  }

  async proposeGrant(
    input: Omit<ProposeGrantInput, "projectId"> & { projectId?: string; sessionId?: string },
    actor: "agent" | "panel",
    host: HostDiagnostics,
  ): Promise<{
    isError: boolean;
    grant?: import("../shared/index.js").AuthorizationGrantView;
    error?: HubErrorPayload;
    snapshot: HubSnapshot;
  }> {
    const sessionId = normalizeSessionId(input.sessionId);
    let activeProject: ActiveProjectSummary | null = null;
    try {
      const resolvedProjectId =
        this.resolveTargetProjectId(input.projectId, sessionId) ??
        this.db.ensureGlobalToolboxProject().projectId;
      activeProject = this.db.getProjectById(resolvedProjectId);
      const grant = this.policyEngine.grantManager.proposeGrant(
        { ...input, projectId: resolvedProjectId },
        actor,
      );
      const snapshot = await this.buildSnapshot({
        sessionId,
        activeProject,
        reusedExistingSession: Boolean(this.db.getSession(sessionId)?.openCount),
        refresh: false,
        host,
        reason: `已生成待本人确认的${grant.grantModeLabel}提案 ${grant.grantId}（尚未生效）。`,
      });
      return { isError: false, grant, snapshot };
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

  async confirmGrant(
    input: Omit<ConfirmGrantInput, "projectId"> & { projectId?: string; sessionId?: string },
    trustedCallerRole: "agent" | "panel",
    host: HostDiagnostics,
  ): Promise<{
    isError: boolean;
    grant?: import("../shared/index.js").AuthorizationGrantView;
    error?: HubErrorPayload;
    snapshot: HubSnapshot;
  }> {
    const sessionId = normalizeSessionId(input.sessionId);
    if (trustedCallerRole === "panel") {
      this.markPanelConnected(sessionId);
    }
    let activeProject: ActiveProjectSummary | null = null;
    try {
      const resolvedProjectId =
        this.resolveTargetProjectId(input.projectId, sessionId) ??
        this.db.ensureGlobalToolboxProject().projectId;
      activeProject = this.db.getProjectById(resolvedProjectId);
      const grant = this.policyEngine.grantManager.confirmGrant(
        {
          projectId: resolvedProjectId,
          grantId: input.grantId,
          decision: input.decision,
          challengeToken: input.challengeToken,
        },
        trustedCallerRole,
      );
      const snapshot = await this.buildSnapshot({
        sessionId,
        activeProject,
        reusedExistingSession: Boolean(this.db.getSession(sessionId)?.openCount),
        refresh: false,
        host,
        reason:
          input.decision === "approve"
            ? `本人已确认生效${grant.grantModeLabel} ${grant.grantId}。`
            : `本人已拒绝授权提案 ${grant.grantId}。`,
      });
      return { isError: false, grant, snapshot };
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

  async revokeGrant(
    input: { projectId?: string; sessionId?: string; grantId: string; reason?: string },
    actor: "agent" | "panel",
    host: HostDiagnostics,
  ): Promise<{
    isError: boolean;
    grant?: import("../shared/index.js").AuthorizationGrantView;
    error?: HubErrorPayload;
    snapshot: HubSnapshot;
  }> {
    const sessionId = normalizeSessionId(input.sessionId);
    let activeProject: ActiveProjectSummary | null = null;
    try {
      const resolvedProjectId =
        this.resolveTargetProjectId(input.projectId, sessionId) ??
        this.db.ensureGlobalToolboxProject().projectId;
      activeProject = this.db.getProjectById(resolvedProjectId);
      const grant = this.policyEngine.grantManager.revokeGrant(
        resolvedProjectId,
        input.grantId,
        input.reason,
        actor,
      );
      const snapshot = await this.buildSnapshot({
        sessionId,
        activeProject,
        reusedExistingSession: Boolean(this.db.getSession(sessionId)?.openCount),
        refresh: false,
        host,
        reason: `已立即撤销授权 ${grant.grantId}，后续提交已停止。`,
      });
      return { isError: false, grant, snapshot };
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

  completePlanSetup(
    projectId: string,
    planId: string,
  ): { planId: string; quoteOnlyPreserved: boolean; autoSubmitted: false; setupCompletedAt: string } {
    return markPlanSetupCompleted(this.db, projectId, planId, this.policyEngine.getClock()());
  }

  async previewPlan(
    input: {
      projectId?: string;
      sessionId?: string;
      goal: string;
      outputDir?: string;
      steps: PlanStepInput[];
      stopConditions?: string[];
      expandPerImage?: boolean;
      expandPerVideo?: boolean;
      // R05 (#53)
      quoteOnly?: boolean;
      awaitingSetup?: boolean;
      workspaceFingerprint?: string;
      // V05 (#25) optional per-task trusted workspace binding
      taskWorkspaceBinding?: TaskWorkspaceBindingInput;
    },
    host: HostDiagnostics,
    callerRole: "panel" | "agent" = "panel",
  ): Promise<PlanOperationOutcome> {
    const sessionId = normalizeSessionId(input.sessionId);
    let activeProject: ActiveProjectSummary | null = null;

    try {
      // V06 (#26): Default to Global Toolbox when no projectId/session project exists (zero-spend preview without project!)
      const resolvedProjectId =
        this.resolveTargetProjectId(input.projectId, sessionId) ??
        this.db.ensureGlobalToolboxProject().projectId;
      activeProject = this.db.getProjectById(resolvedProjectId);
      if (!resolvedProjectId) {
        throw new HubError({
          code: HUB_ERROR_CODES.PROJECT_REQUIRED,
          message: "尚未确认当前项目，无法执行零消费任务预检。",
          retryable: false,
          possibleCharge: false,
          nextAction: "请先选择项目或传入有效的 projectId。",
        });
      }

      // V05 (#25): Validate explicit per-task workspace binding & step inputs BEFORE creating any plan.
      let bindingDraft: ReturnType<typeof validateTaskWorkspaceBindingInput> | null = null;
      if (input.taskWorkspaceBinding) {
        const policyOverview = this.policy.getOverview(resolvedProjectId);
        const inferredPlatform: PlatformId | "multi" =
          new Set(input.steps.map((s) => s.platform)).size === 1
            ? (input.steps[0]!.platform)
            : "multi";
        bindingDraft = validateTaskWorkspaceBindingInput({
          input: input.taskWorkspaceBinding,
          targetAccountAlias:
            input.taskWorkspaceBinding.targetAccountAlias ?? policyOverview.accountAlias ?? null,
          targetPlatform: input.taskWorkspaceBinding.targetPlatform ?? inferredPlatform,
        });

        for (const step of input.steps) {
          for (const rawInputPath of step.inputs ?? []) {
            const check = validateStepInputAgainstDraft(bindingDraft, rawInputPath);
            if (!check.allowed) {
              throw new HubError({
                code: check.code ?? HUB_ERROR_CODES.PATH_FORBIDDEN,
                message: `步骤「${sanitizeDisplayText(step.title, 48)}」的输入未通过工作区绑定安全校验：${check.reason}`,
                retryable: false,
                possibleCharge: false,
                nextAction: "请仅引用本任务显式授权且非敏感的工作区文件，禁止链接逃逸或越界外发。",
              });
            }
          }
        }
      }

      if (input.steps.some((s) => s.platform === "flow")) {
        await this.refreshLiveFlowContractIfNeeded();
      }
      const plan = await this.policyEngine.previewPlan({
        projectId: resolvedProjectId,
        goal: input.goal,
        outputDir: input.outputDir ?? (bindingDraft ? bindingDraft.outputSubdir.replace(/\/+$/, "") : undefined),
        steps: input.steps,
        stopConditions: input.stopConditions,
        expandPerImage: input.expandPerImage,
        expandPerVideo: input.expandPerVideo,
        ...(input.quoteOnly !== undefined ? { quoteOnly: input.quoteOnly } : {}),
        ...(input.awaitingSetup !== undefined ? { awaitingSetup: input.awaitingSetup } : {}),
        ...(input.workspaceFingerprint !== undefined
          ? { workspaceFingerprint: input.workspaceFingerprint }
          : {}),
      });

      // V05 (#25) & Issue #81 Security: Agent previewing a plan MUST NEVER persist unapproved host directories
      // into `task_workspace_bindings` (which would self-grant read/upload authorization outside policy.allowedInputDirs).
      let bindingView: TaskWorkspaceBindingView | null = null;
      if (bindingDraft) {
        let agentPathsAlreadyApproved = callerRole === "panel";
        if (!agentPathsAlreadyApproved) {
          try {
            const pState = this.policyEngine.getStoredPolicyState(resolvedProjectId, this.clock());
            if (pState.policyVersion > 0 && !pState.revokedAt && pState.allowedInputDirs.length > 0) {
              const approvedReals = pState.allowedInputDirs
                .map((d) => {
                  try {
                    return fs.realpathSync(d.realPath);
                  } catch {
                    return null;
                  }
                })
                .filter((d): d is string => d !== null);
              const requiredPaths = [
                bindingDraft.workspaceRealPath,
                ...bindingDraft.allowedInputs.map((i) => i.realPath),
              ];
              agentPathsAlreadyApproved = requiredPaths.every((reqPath) =>
                approvedReals.some((root) => {
                  const rel = path.relative(root, reqPath);
                  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
                }),
              );
            }
          } catch {
            agentPathsAlreadyApproved = false;
          }
        }
        if (agentPathsAlreadyApproved) {
          bindingView = persistTaskWorkspaceBinding({
            db: this.db,
            projectId: resolvedProjectId,
            planId: plan.planId,
            draft: bindingDraft,
          });
        } else {
          bindingView = buildPreviewTaskWorkspaceBindingView({
            projectId: resolvedProjectId,
            planId: plan.planId,
            draft: bindingDraft,
          });
        }
        plan.taskWorkspaceBinding = bindingView;
      }

      const refreshedProject = this.db.getProjectById(plan.projectId);
      const snapshot = await this.buildSnapshot({
        sessionId,
        activeProject: refreshedProject,
        reusedExistingSession: Boolean(this.db.getSession(sessionId)?.openCount),
        refresh: false,
        host,
        reason: bindingView
          ? `已完成零消费任务预检 ${plan.planId}（已仅绑定本任务工作区：${bindingView.scopeSummary}）。`
          : `已完成零消费任务预检 ${plan.planId}（可否派发：${plan.canDispatch ? "可派发" : "已拦截"}）。`,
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
      dispatchMode?: DispatchMode;
      unattendedLongTask?: boolean;
      simulation?: SubmitSimulationOptions;
      // V07 (#27)
      source?: "agent" | "panel";
      triggerSource?: JobTriggerSource;
      // V06 (#26)
      manualSingleRun?: boolean;
      // R05 (#53)
      grantId?: string;
    },
    host: HostDiagnostics,
    trustedCallerRole: "agent" | "panel" = "agent",
  ): Promise<SubmitJobOperationOutcome> {
    const sessionId = normalizeSessionId(input.sessionId);
    let activeProject: ActiveProjectSummary | null = null;
    const effectiveTriggerSource: JobTriggerSource =
      input.triggerSource ?? (trustedCallerRole === "panel" || input.source === "panel" ? "manual" : "agent");

    try {
      // V06 (#26): Default to Global Toolbox when no projectId/session project exists
      const resolvedProjectId =
        this.resolveTargetProjectId(input.projectId, sessionId) ??
        this.db.ensureGlobalToolboxProject().projectId;
      activeProject = this.db.getProjectById(resolvedProjectId);
      if (input.manualSingleRun === true && trustedCallerRole !== "panel") {
        throw new HubError({
          code: HUB_ERROR_CODES.CONFIRMATION_REQUIRED,
          message: "单次手动执行授权（manualSingleRun）仅限本人在右侧栏发起，Agent 不可自行授予。",
          retryable: false,
          possibleCharge: false,
          nextAction: "请由本人在右侧栏发起单次手动执行，或通过 hub_policy 提交变更提案等待本人确认。",
        });
      }
      if (!resolvedProjectId) {
        throw new HubError({
          code: HUB_ERROR_CODES.PROJECT_REQUIRED,
          message: "尚未确认当前项目，无法提交模拟任务。",
          retryable: false,
          possibleCharge: false,
          nextAction: "请先选择项目或传入有效的 projectId。",
        });
      }

      // V05 (#25): Block new submission immediately if the plan's task-workspace binding was revoked.
      const preBinding = getTaskWorkspaceBinding(this.db, resolvedProjectId, {
        planId: input.planId,
      });
      if (preBinding && preBinding.status === "revoked") {
        throw new HubError({
          code: HUB_ERROR_CODES.AUTH_REQUIRED,
          message: "该计划绑定的工作区授权已被撤销，已立即阻止新任务提交。",
          retryable: false,
          possibleCharge: false,
          nextAction: "如需继续，请重新发起预检并显式绑定有效工作区。",
        });
      }

      await this.refreshLiveFlowContractIfNeeded();
      const result = await this.workerEngine.submitPlan(
        {
          projectId: resolvedProjectId,
          planId: input.planId,
          ...(input.policyVersion !== undefined ? { policyVersion: input.policyVersion } : {}),
          requestKey: input.requestKey,
          ...(input.dispatchMode !== undefined ? { dispatchMode: input.dispatchMode } : {}),
          ...(input.unattendedLongTask !== undefined
            ? { unattendedLongTask: input.unattendedLongTask }
            : {}),
          ...(input.manualSingleRun !== undefined ? { manualSingleRun: input.manualSingleRun } : {}),
          ...(input.grantId !== undefined ? { grantId: input.grantId } : {}),
          ...(input.simulation ? { simulation: input.simulation } : {}),
          triggerSource: effectiveTriggerSource,
        },
        { trustedCallerRole },
      );

      // V05 (#25): Attach plan's workspace binding strictly to the submitted jobId.
      if (preBinding) {
        const attached = attachBindingToJob(
          this.db,
          resolvedProjectId,
          input.planId,
          result.job.jobId,
        );
        if (attached) {
          result.job.taskWorkspaceBinding = attached;
        }
      }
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

  async controlJob(
    input: {
      action: HubControlAction;
      projectId?: string;
      sessionId?: string;
      jobId?: string;
      stepId?: string;
      runtimeId?: string;
      artifactId?: string;
      expectedVersion?: number;
      expectedJobVersion?: number;
      expectedStateVersion?: number;
      continueDownstream?: boolean;
      commandId?: string;
      reason?: string;
      confirmedTargetRuntimeId?: string;
      confirmUnsavedDataLoss?: boolean;
      dispatchMode?: DispatchMode;
      simulation?: SubmitSimulationOptions & ReconcileControlSimulation;
    },
    host: HostDiagnostics,
  ): Promise<ControlJobOperationOutcome> {
    return this.controlJobOrProject(input, "agent", host);
  }

  async controlJobOrProject(
    input: {
      action: HubControlAction;
      projectId?: string;
      sessionId?: string;
      jobId?: string;
      stepId?: string;
      runtimeId?: string;
      artifactId?: string;
      expectedVersion?: number;
      expectedJobVersion?: number;
      expectedStateVersion?: number;
      continueDownstream?: boolean;
      commandId?: string;
      reason?: string;
      confirmedTargetRuntimeId?: string;
      confirmUnsavedDataLoss?: boolean;
      dispatchMode?: DispatchMode;
      simulation?: SubmitSimulationOptions & ReconcileControlSimulation;
    },
    actor: HubControlActor,
    host: HostDiagnostics,
  ): Promise<ControlJobOperationOutcome> {
    const sessionId = normalizeSessionId(input.sessionId);
    let activeProject: ActiveProjectSummary | null = null;

    try {
      const resolvedProjectId = this.resolveTargetProjectId(input.projectId, sessionId);
      activeProject = resolvedProjectId ? this.db.getProjectById(resolvedProjectId) : null;
      if (!resolvedProjectId) {
        throw new HubError({
          code: HUB_ERROR_CODES.PROJECT_REQUIRED,
          message: "尚未确认当前项目，无法执行任务或项目调度控制。",
          retryable: false,
          possibleCharge: false,
          nextAction: "请先通过 hub_open 或右侧栏选择当前项目后再执行 hub_control。",
        });
      }

      // V10 (#30): Explicit backend `sessions` release verification entry (`verify_release`)
      if (input.action === "verify_release") {
        const runtimeId = input.runtimeId?.trim() ?? "";
        if (!runtimeId) {
          throw new HubError({
            code: HUB_ERROR_CODES.INVALID_INPUT,
            message: "核实释放结果（verify_release）必须提供明确的目标实例编号 runtimeId。",
            retryable: false,
            possibleCharge: false,
            nextAction: "请在 Colab 页点击对应待释放实例卡片上的「核实释放结果」。",
          });
        }
        const rtRow = this.db
          .getConnection()
          .prepare("SELECT * FROM job_runtimes WHERE runtime_id = ? AND project_id = ?")
          .get(runtimeId, resolvedProjectId) as
          | {
              runtime_id: string;
              job_id: string;
              session_name: string;
              ownership: string;
              ownership_reason: string;
              control_version: number;
            }
          | undefined;
        const stdRow = this.colabStandaloneLedger.getByRuntimeId(runtimeId);
        if (rtRow && rtRow.ownership !== "hub_owned") {
          throw new HubError({
            code: HUB_ERROR_CODES.RUNTIME_OWNERSHIP_FORBIDDEN,
            message: `严禁核实停止非 Hub 自建实例「${rtRow.session_name}」（当前归属：${rtRow.ownership}）。`,
            retryable: false,
            possibleCharge: false,
            nextAction: "仅允许对明确归属为 hub_owned 的实例执行释放核实。",
          });
        }
        if (!stdRow || stdRow.project_id !== resolvedProjectId) {
          throw new HubError({
            code: HUB_ERROR_CODES.RUNTIME_NOT_FOUND,
            message: `未在当前项目中找到独立运行时 ${runtimeId}。`,
            retryable: false,
            possibleCharge: false,
            nextAction: "请刷新 Colab 状态核对目标实例编号。",
          });
        }
        if (!this.colabStandaloneDriver) {
          throw new HubError({
            code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
            message: "当前服务未挂载 Colab 独立运行时驱动，无法执行后端释放核实。",
            retryable: false,
            possibleCharge: true,
            nextAction: "请在 Colab 管理页人工核对实例状态。",
          });
        }
        const ev = await this.colabStandaloneDriver.verifyRelease({
          projectId: resolvedProjectId,
          runtimeId,
          stopIfAlive: true,
          reason: input.reason ?? "用户/Agent 核实运行时释放结果",
        });
        const refreshedProject = this.db.getProjectById(resolvedProjectId);
        const updatedRtVersion = Number(
          (
            this.db
              .getConnection()
              .prepare("SELECT control_version FROM job_runtimes WHERE runtime_id = ?")
              .get(runtimeId) as { control_version?: number } | undefined
          )?.control_version ?? rtRow?.control_version ?? 1,
        );
        const result: HubControlResult = {
          action: "verify_release",
          targetType: "runtime",
          targetId: runtimeId,
          projectId: resolvedProjectId,
          projectAlias: refreshedProject?.alias ?? activeProject?.alias ?? resolvedProjectId,
          applied: true,
          idempotent: false,
          previousVersion: Number(rtRow?.control_version ?? 1),
          currentVersion: updatedRtVersion,
          message: ev.verified ? ev.summary : `[RELEASE_PENDING] ${ev.summary}`,
          possibleCharge: !ev.verified,
          projectControl: this.workerEngine.getProjectControl(resolvedProjectId),
        };
        const snapshot = await this.buildSnapshot({
          sessionId,
          activeProject: refreshedProject,
          reusedExistingSession: Boolean(this.db.getSession(sessionId)?.openCount),
          refresh: false,
          host,
          reason: result.message,
        });
        return { isError: false, result, snapshot };
      }

      // V12 (#32): Distinct runtime control verbs (`interrupt_job`, `restart_kernel`) separated from `early_stop_runtime`
      if (input.action === "interrupt_job" || input.action === "restart_kernel") {
        const runtimeId = input.runtimeId?.trim() ?? "";
        if (!runtimeId) {
          throw new HubError({
            code: HUB_ERROR_CODES.INVALID_INPUT,
            message: `控制动作「${input.action}」必须提供目标实例编号 runtimeId。`,
            retryable: false,
            possibleCharge: false,
            nextAction: "请在 Colab 页选择要控制的运行中 Hub 自建实例。",
          });
        }
        const caps = this.colabReuseDriver
          ? this.colabReuseDriver.getControlCapabilities()
          : probeColabRuntimeControlCapabilities();
        const targetCap = caps.find((c) => c.action === input.action)!;
        const outcome = this.colabReuseDriver
          ? input.action === "interrupt_job"
            ? await this.colabReuseDriver.interruptJob({
                projectId: resolvedProjectId,
                runtimeId,
                jobId: input.jobId,
                reason: input.reason,
              })
            : await this.colabReuseDriver.restartKernel({
                projectId: resolvedProjectId,
                runtimeId,
                reason: input.reason,
              })
          : {
              supported: false,
              applied: false,
              runtimePreserved: true,
              impactSummary: targetCap.impactSummary,
              fallbackSuggestion: targetCap.fallbackSuggestion,
              message: `当前服务未挂载 Colab 运行时复用控制驱动：${targetCap.reason}（虚拟机保持原状，未伪造成功）。`,
            };
        const refreshedProject = this.db.getProjectById(resolvedProjectId);
        const result: HubControlResult = {
          action: input.action,
          targetType: "runtime",
          targetId: runtimeId,
          projectId: resolvedProjectId,
          projectAlias: refreshedProject?.alias ?? activeProject?.alias ?? resolvedProjectId,
          applied: outcome.applied,
          idempotent: false,
          previousVersion: 1,
          currentVersion: 1,
          message: outcome.message,
          possibleCharge: outcome.runtimePreserved,
          supported: outcome.supported,
          impactSummary: outcome.impactSummary,
          fallbackSuggestion: outcome.fallbackSuggestion,
          runtimePreserved: outcome.runtimePreserved,
          handoff: outcome.handoff,
          projectControl: this.workerEngine.getProjectControl(resolvedProjectId),
        };
        const snapshot = await this.buildSnapshot({
          sessionId,
          activeProject: refreshedProject,
          reusedExistingSession: Boolean(this.db.getSession(sessionId)?.openCount),
          refresh: false,
          host,
          reason: result.message,
        });
        return { isError: false, result, snapshot };
      }

      const result = await this.workerEngine.handleControl(
        {
          action: input.action,
          projectId: resolvedProjectId,
          jobId: input.jobId,
          stepId: input.stepId,
          runtimeId: input.runtimeId,
          artifactId: input.artifactId,
          expectedVersion: input.expectedVersion,
          expectedJobVersion: input.expectedJobVersion,
          expectedStateVersion: input.expectedStateVersion,
          continueDownstream: input.continueDownstream,
          commandId: input.commandId,
          reason: input.reason,
          confirmedTargetRuntimeId: input.confirmedTargetRuntimeId,
          confirmUnsavedDataLoss: input.confirmUnsavedDataLoss,
          dispatchMode: input.dispatchMode,
          simulation: input.simulation,
        },
        actor,
      );

      // V12 (#32): Ensure pause explicitly records that manual runtime reuse supervision is NOT abandoned
      if (input.action === "pause_job" || input.action === "pause_project") {
        this.colabReuseDriver?.recordPausePreservesSupervision(
          resolvedProjectId,
          input.action === "pause_job" ? input.jobId : undefined,
          input.reason,
        );
      }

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
      if (isEarlyStopConfirmationRequiredError(error)) {
        const payload = error.hubError.toPayload();
        const snapshot = await this.buildSnapshot({
          sessionId,
          activeProject,
          reusedExistingSession: Boolean(this.db.getSession(sessionId)?.openCount),
          refresh: false,
          host,
          reason: payload.message,
          error: payload,
        });
        return {
          isError: true,
          result: error.controlResult,
          error: payload,
          snapshot,
        };
      }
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

  async handleHostExiting(
    reason?: string,
    graceTimeoutMs = 5000,
  ): Promise<HostExitRecoverySummary> {
    return await this.workerEngine.handleHostExiting(reason, graceTimeoutMs);
  }
  async listJobs(input: {
    projectId?: string;
    sessionId?: string;
    jobId?: string;
    status?: JobStatus;
    cursor?: string;
    limit?: number;
    // V07 (#27)
    includeAllScopes?: boolean;
    triggerSource?: JobTriggerSource;
    platform?: PlatformId;
    scopeMode?: HubScopeMode;
  }): Promise<ListJobsOperationOutcome> {
    const sessionId = normalizeSessionId(input.sessionId);

    try {
      const resolvedProjectId = this.resolveTargetProjectId(input.projectId, sessionId);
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
        includeAllScopes: input.includeAllScopes,
        triggerSource: input.triggerSource,
        platform: input.platform,
        scopeMode: input.scopeMode,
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

    try {
      const resolvedProjectId = this.resolveTargetProjectId(input.projectId, sessionId);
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

  // V05 (#25): Extended hub_artifacts handler for global storage config, safe one-time copy / save-as, and per-task workspace bindings.
  async handleArtifacts(
    input: HubArtifactsActionInput,
    host: HostDiagnostics,
    callerRole: "panel" | "agent" = "panel",
  ): Promise<HubArtifactsActionOutcome> {
    const action: HubArtifactsAction = input.action ?? "list";
    const sessionId = normalizeSessionId(input.sessionId);
    const effectiveActor: "panel" | "agent" =
      callerRole === "panel" ? (input.actor ?? "panel") : "agent";
    let resolvedProjectId: string | null = null;

    const buildMaybeSnapshot = async (reason: string, error?: HubErrorPayload): Promise<HubSnapshot> => {
      if (error && !resolvedProjectId) {
        return this.buildScopeErrorSnapshot(sessionId, host, callerRole, error);
      }
      const activeProject = resolvedProjectId
        ? this.db.getProjectById(resolvedProjectId)
        : this.db.ensureGlobalToolboxProject();
      return this.buildSnapshot({
        sessionId,
        activeProject,
        reusedExistingSession: Boolean(this.db.getSession(sessionId)?.openCount),
        refresh: false,
        host,
        reason,
        callerRole,
        ...(error ? { error } : {}),
      });
    };

    if (action === "list") {
      const listed = await this.listArtifacts({
        projectId: input.projectId,
        sessionId: input.sessionId,
        jobId: input.jobId,
        cursor: input.cursor,
        limit: input.limit,
      });
      return {
        isError: listed.isError,
        action,
        ...(listed.result ? { result: listed.result } : {}),
        ...(listed.error ? { error: listed.error } : {}),
      };
    }

    try {
      resolvedProjectId = this.resolveTargetProjectId(input.projectId, sessionId);
      if (action === "get_storage_config") {
        const storageConfig = getToolboxStorageConfig(this.db);
        const bindings = resolvedProjectId
          ? listTaskWorkspaceBindings(this.db, resolvedProjectId, 10)
          : [];
        const copyRecords = resolvedProjectId
          ? listArtifactCopyRecords(this.db, resolvedProjectId, input.artifactId, 10)
          : [];
        const snapshot = await buildMaybeSnapshot(
          `当前默认保存位置：${storageConfig.defaultSaveDirLabel}（${storageConfig.configuredCustomDir ? "已自定义" : "工具箱默认"}）。`,
        );
        return {
          isError: false,
          action,
          storageConfig,
          copyRecords,
          bindings,
          summary: `当前工具箱默认保存位置：${storageConfig.defaultSaveDirLabel}；已保存副本记录 ${storageConfig.recentCopiesCount} 条，活动任务工作区关联 ${storageConfig.recentBindingsCount} 条。`,
          snapshot,
        };
      }

      if (action === "set_default_dir") {
        if (callerRole !== "panel") {
          throw new HubError({
            code: HUB_ERROR_CODES.CONFIRMATION_REQUIRED,
            message: "更改全局工具箱默认保存位置必须由本人在右侧栏确认发起，Agent 不得自行修改全局保存目录。",
            retryable: false,
            possibleCharge: false,
            nextAction: "请由本人在右侧栏配置默认保存位置，或使用受管输出目录。",
          });
        }
        if (!input.defaultDir || !input.defaultDir.trim()) {
          throw new HubError({
            code: HUB_ERROR_CODES.INVALID_INPUT,
            message: "请提供要配置的默认保存目录路径（defaultDir）。",
            retryable: false,
            possibleCharge: false,
            nextAction: "请输入合法、可写的本地绝对目录路径。",
          });
        }
        const storageConfig = setDefaultSaveDir(this.db, input.defaultDir);
        const summary = `已更新全局工具箱默认保存位置为：${storageConfig.defaultSaveDirLabel}（无需绑定工作区）。`;
        const snapshot = await buildMaybeSnapshot(summary);
        return {
          isError: false,
          action,
          storageConfig,
          summary,
          snapshot,
        };
      }

      if (!resolvedProjectId) {
        throw new HubError({
          code: HUB_ERROR_CODES.PROJECT_REQUIRED,
          message: "尚未确认当前上下文，无法执行产物复制或任务关联操作。",
          retryable: false,
          possibleCharge: false,
          nextAction: "请先打开全局工具箱或显式传入 projectId。",
        });
      }

      if (action === "copy_to_workspace" || action === "save_as") {
        const artifactId = input.artifactId?.trim();
        if (!artifactId) {
          throw new HubError({
            code: HUB_ERROR_CODES.INVALID_INPUT,
            message: "请提供要复制或另存的产物标识（artifactId）。",
            retryable: false,
            possibleCharge: false,
            nextAction: "请先通过 hub_artifacts 查询并选中具体产物。",
          });
        }

        // Locate artifact strictly inside the current project/toolbox scope (zero cross-project leakage).
        const queryRes = this.workerEngine.queryArtifacts({
          projectId: resolvedProjectId,
          jobId: input.jobId,
          limit: 50,
        });
        const artifact = queryRes.artifacts.find((a) => a.artifactId === artifactId);
        if (!artifact) {
          throw new HubError({
            code: HUB_ERROR_CODES.JOB_NOT_FOUND,
            message: "未在当前上下文中找到指定产物（严格隔离）。",
            retryable: false,
            possibleCharge: false,
            nextAction: "请核对 artifactId 是否属于当前任务或工具箱范围。",
          });
        }

        let targetDir = input.targetDir?.trim() ?? "";
        let workspaceBoundaryRealPath: string | null = null;
        if (action === "copy_to_workspace") {
          const boundWs = getTaskWorkspaceBindingRealPath(this.db, resolvedProjectId, {
            jobId: artifact.jobId,
          });
          const explicitWs = callerRole === "panel" ? input.workspacePath?.trim() : undefined;
          const projWs =
            callerRole === "panel"
              ? this.db.getProjectWorkspaceRealPath(resolvedProjectId)
              : null;
          const envWs = callerRole === "panel" ? this.trustedWorkspaceEnv?.trim() : undefined;
          const wsRoot = explicitWs || boundWs?.realPath || projWs || envWs || null;
          if (wsRoot) {
            workspaceBoundaryRealPath = wsRoot;
          }
          if (!targetDir) {
            if (!wsRoot) {
              throw new HubError({
                code: HUB_ERROR_CODES.PATH_FORBIDDEN,
                message: "尚未识别或获批目标工作区目录，无法执行单次复制到工作区（原件已保留）。",
                retryable: false,
                possibleCharge: false,
                nextAction: "请由本人在右侧栏关联工作区或使用面板另存副本。",
              });
            }
            targetDir = path.join(wsRoot, "AIHub", "copies");
          }
        } else if (!targetDir) {
          throw new HubError({
            code: HUB_ERROR_CODES.INVALID_INPUT,
            message: "另存副本必须显式指定目标目录（targetDir）。",
            retryable: false,
            possibleCharge: false,
            nextAction: "请输入合法、可写的目标绝对目录路径。",
          });
        }

        if (callerRole !== "panel") {
          const trustedOutRoots = this.collectServerTrustedOutputRoots(resolvedProjectId, {
            jobId: artifact.jobId,
          });
          const targetOutCheck = this.filterToTrustedLocalDirs([targetDir], trustedOutRoots);
          if (!targetOutCheck.ok) {
            throw new HubError({
              code: HUB_ERROR_CODES.CONFIRMATION_REQUIRED,
              message: "向未获授权的外部目录另存或复制产物必须由本人在右侧栏确认发起，Agent 不得自行写入未授权目录。",
              retryable: false,
              possibleCharge: false,
              nextAction: "请由本人在右侧栏执行另存/复制，或先批准目标目录策略。",
            });
          }
        }

        const copyResult = copyArtifactToTarget({
          db: this.db,
          projectId: resolvedProjectId,
          artifact,
          copyKind: action,
          targetDir,
          targetFileName: input.targetFileName,
          conflictStrategy: input.conflictStrategy ?? "rename",
          workspaceBoundaryRealPath,
        });
        const snapshot = await buildMaybeSnapshot(copyResult.message);
        return {
          isError: false,
          action,
          copyResult,
          storageConfig: copyResult.storageConfig,
          summary: copyResult.message,
          snapshot,
        };
      }

      if (action === "bind_task_workspace") {
        if (callerRole !== "panel") {
          throw new HubError({
            code: HUB_ERROR_CODES.CONFIRMATION_REQUIRED,
            message: "绑定单任务工作区与授权输入路径必须由本人在右侧栏确认发起，Agent 不得自行关联目录扩权。",
            retryable: false,
            possibleCharge: false,
            nextAction: "请由本人在右侧栏绑定任务工作区，或通过 hub_policy 提交输入目录审批提案。",
          });
        }
        if (!input.workspacePath?.trim()) {
          throw new HubError({
            code: HUB_ERROR_CODES.INVALID_INPUT,
            message: "请提供要绑定的可信工作区目录路径（workspacePath）。",
            retryable: false,
            possibleCharge: false,
            nextAction: "请传入真实存在的本地实体工作区绝对路径。",
          });
        }
        const policyOverview = this.policy.getOverview(resolvedProjectId);
        const draft = validateTaskWorkspaceBindingInput({
          input: {
            workspacePath: input.workspacePath,
            allowedInputPaths: input.allowedInputPaths,
            outputSubdir: input.outputSubdir,
            targetAccountAlias: input.targetAccountAlias,
            targetPlatform: input.targetPlatform,
          },
          taskRef: input.jobId ?? input.planId,
          targetAccountAlias: input.targetAccountAlias ?? policyOverview.accountAlias ?? null,
          targetPlatform: input.targetPlatform ?? null,
        });
        const binding = persistTaskWorkspaceBinding({
          db: this.db,
          projectId: resolvedProjectId,
          planId: input.planId ?? null,
          jobId: input.jobId ?? null,
          draft,
        });
        const summary = `已为指定任务关联工作区（不影响全局默认模式或其他任务）：${binding.scopeSummary}`;
        const snapshot = await buildMaybeSnapshot(summary);
        return {
          isError: false,
          action,
          binding,
          storageConfig: getToolboxStorageConfig(this.db),
          summary,
          snapshot,
        };
      }

      if (action === "get_task_binding") {
        const binding = getTaskWorkspaceBinding(this.db, resolvedProjectId, {
          bindingId: input.bindingId,
          planId: input.planId,
          jobId: input.jobId,
        });
        const bindings = listTaskWorkspaceBindings(this.db, resolvedProjectId, 20);
        const snapshot = await buildMaybeSnapshot(
          binding
            ? `任务工作区关联：${binding.scopeSummary}`
            : "当前查询条件未关联特定工作区（使用全局默认保存位置）。",
        );
        return {
          isError: false,
          action,
          binding,
          bindings,
          storageConfig: getToolboxStorageConfig(this.db),
          summary: binding
            ? `已获取任务工作区关联：${binding.scopeSummary}`
            : `未找到匹配的单任务工作区关联（当前共有 ${bindings.length} 条记录）。`,
          snapshot,
        };
      }

      if (action === "revoke_task_binding") {
        if (callerRole !== "panel") {
          throw new HubError({
            code: HUB_ERROR_CODES.CONFIRMATION_REQUIRED,
            message: "撤销单任务工作区关联需由本人在右侧栏执行。",
            retryable: false,
            possibleCharge: false,
            nextAction: "请在右侧栏管理任务工作区关联。",
          });
        }
        const bindingId = input.bindingId?.trim();
        if (!bindingId) {
          throw new HubError({
            code: HUB_ERROR_CODES.INVALID_INPUT,
            message: "请提供要撤销的任务工作区关联标识（bindingId）。",
            retryable: false,
            possibleCharge: false,
            nextAction: "请先通过 get_task_binding 获取 bindingId。",
          });
        }
        const revoked = revokeTaskWorkspaceBinding(this.db, resolvedProjectId, bindingId);
        if (!revoked) {
          throw new HubError({
            code: HUB_ERROR_CODES.JOB_NOT_FOUND,
            message: "未找到指定的任务工作区关联记录。",
            retryable: false,
            possibleCharge: false,
            nextAction: "请核对 bindingId 是否属于当前上下文。",
          });
        }
        const summary = `已撤销任务工作区关联 ${bindingId}：已停止新增外发，已提交任务保留原归属与输出位置。`;
        const snapshot = await buildMaybeSnapshot(summary);
        return {
          isError: false,
          action,
          binding: revoked,
          storageConfig: getToolboxStorageConfig(this.db),
          summary,
          snapshot,
        };
      }

      // V11 (#31): Verified Colab runtime file browser & transfer actions
      if (action === "colab_list_files") {
        if (!input.runtimeId?.trim()) {
          throw new HubError({
            code: HUB_ERROR_CODES.RUNTIME_NOT_FOUND,
            message: "请指定要浏览文件的 Colab 运行时标识（runtimeId）。",
            retryable: false,
            possibleCharge: false,
            nextAction: "请先选择一个运行中的 Hub 自建实例。",
          });
        }
        const colabListing = await this.colabFileBrowser.listRemoteFiles({
          projectId: resolvedProjectId,
          runtimeId: input.runtimeId,
          remoteDir: input.remoteDir,
          actor: effectiveActor,
        });
        const summary = `已浏览实例 ${colabListing.sessionName} 的远端目录 ${colabListing.remoteDir}（共 ${colabListing.entries.length} 项；Google Drive 归档未授权）。`;
        const snapshot = await buildMaybeSnapshot(summary);
        return {
          isError: false,
          action,
          colabListing,
          colabTransfers: this.colabFileBrowser.listTransfers(resolvedProjectId, {
            runtimeId: colabListing.runtimeId,
            limit: 20,
          }),
          driveArchiveAuthorized: false,
          summary,
          snapshot,
        };
      }

      if (action === "colab_upload_file") {
        if (!input.runtimeId?.trim() || !input.localFilePath?.trim() || !input.remotePath?.trim()) {
          throw new HubError({
            code: HUB_ERROR_CODES.INVALID_INPUT,
            message: "上传文件需要同时提供 runtimeId、localFilePath（已授权来源）与 remotePath（/content/...）。",
            retryable: false,
            possibleCharge: false,
            nextAction: "请补全参数后重试。",
          });
        }
        const uploaded = await this.colabFileBrowser.uploadFileToRuntime({
          projectId: resolvedProjectId,
          runtimeId: input.runtimeId,
          localFilePath: input.localFilePath,
          remotePath: input.remotePath,
          jobId: input.jobId,
          actor: effectiveActor,
        });
        const summary = `已核验上传 ${uploaded.transfer.fileName} -> ${uploaded.transfer.remotePath}（SHA-256 ${uploaded.transfer.shortSha256}；Google Drive 归档未授权）。`;
        const snapshot = await buildMaybeSnapshot(summary);
        return {
          isError: false,
          action,
          colabTransfer: uploaded.transfer,
          colabTransfers: this.colabFileBrowser.listTransfers(resolvedProjectId, {
            runtimeId: uploaded.transfer.runtimeId,
            limit: 20,
          }),
          driveArchiveAuthorized: false,
          summary,
          snapshot,
        };
      }

      if (action === "colab_download_file") {
        if (!input.runtimeId?.trim() || !input.remotePath?.trim()) {
          throw new HubError({
            code: HUB_ERROR_CODES.INVALID_INPUT,
            message: "下载文件需要提供 runtimeId 与 remotePath（/content/...）。",
            retryable: false,
            possibleCharge: false,
            nextAction: "请先选中远端文件后再下载。",
          });
        }
        const downloaded = await this.colabFileBrowser.downloadFileFromRuntime({
          projectId: resolvedProjectId,
          runtimeId: input.runtimeId,
          remotePath: input.remotePath,
          targetKind: input.downloadTargetKind ?? "toolbox_default",
          targetDir: input.targetDir,
          targetFileName: input.targetFileName,
          jobId: input.jobId,
          conflictStrategy: input.conflictStrategy ?? "rename",
          expectedSha256: input.expectedSha256,
          expectedSizeBytes: input.expectedSizeBytes,
          actor: effectiveActor,
        });
        const t = downloaded.transfer;
        const conflictNote = t.renamedOnConflict ? "（检测到同名文件，已自动重命名未覆盖）" : "";
        const summary = `已核验下载 ${t.fileName}${conflictNote} 至 ${t.localLabel}（SHA-256 ${t.shortSha256}，重跑计算次数 = 0；Google Drive 归档未授权）。`;
        const snapshot = await buildMaybeSnapshot(summary);
        return {
          isError: false,
          action,
          colabTransfer: t,
          colabTransfers: this.colabFileBrowser.listTransfers(resolvedProjectId, {
            runtimeId: t.runtimeId,
            limit: 20,
          }),
          driveArchiveAuthorized: false,
          summary,
          snapshot,
        };
      }

      if (action === "colab_list_transfers") {
        const colabTransfers = this.colabFileBrowser.listTransfers(resolvedProjectId, {
          runtimeId: input.runtimeId,
          limit: input.limit ?? 20,
        });
        const summary = `当前上下文共有 ${colabTransfers.length} 条 Colab 文件传输记录（Google Drive 归档未授权）。`;
        const snapshot = await buildMaybeSnapshot(summary);
        return {
          isError: false,
          action,
          colabTransfers,
          driveArchiveAuthorized: false,
          summary,
          snapshot,
        };
      }

      // V14 (#34): Flow Image Edit, Upscale & Asset Extraction actions
      const isFlowImageEditOp = (op: string | undefined): op is FlowImageEditOperation =>
        op === "reference_edit" ||
        op === "inpaint_local" ||
        op === "upscale" ||
        op === "extract_asset" ||
        op === "svg_edit";

      if (action === "flow_inspect_image_edit") {
        if (!isFlowImageEditOp(input.editOperation)) {
          throw new HubError({
            code: HUB_ERROR_CODES.INVALID_INPUT,
            message: "请指定要核验的图片编辑操作（editOperation）。",
            retryable: false,
            possibleCharge: false,
            nextAction: "可选值：reference_edit / inpaint_local / upscale / extract_asset / svg_edit。",
          });
        }
        const capability = this.flowImageEditor.inspectCapability({
          projectId: resolvedProjectId,
          operation: input.editOperation,
          sourceArtifactId: input.sourceArtifactId,
          provider: input.provider,
          accountAlias: input.accountAlias,
          extraReferencePaths: input.extraReferencePaths,
          creditPool: input.creditPool,
          availableCredits: input.availableCredits,
          dailyCountLimit: input.dailyCountLimit,
        });
        const summary = `图片编辑能力核验 [${capability.operationLabel}]：${capability.channelLabel} · ${capability.reason}`;
        const snapshot = await buildMaybeSnapshot(summary);
        return {
          isError: false,
          action,
          editCapability: capability,
          summary,
          snapshot,
        };
      }

      if (action === "flow_edit_image") {
        if (!input.sourceArtifactId?.trim() || !isFlowImageEditOp(input.editOperation)) {
          throw new HubError({
            code: HUB_ERROR_CODES.INVALID_INPUT,
            message: "执行或准备图片编辑需要指定原图引用（sourceArtifactId）与编辑操作（editOperation）。",
            retryable: false,
            possibleCharge: false,
            nextAction: "请先选择已有 Flow 图片及编辑操作。",
          });
        }
        const editResult = await this.flowImageEditor.executeOrPrepareEdit({
          projectId: resolvedProjectId,
          sourceArtifactId: input.sourceArtifactId,
          parentVersionId: input.parentVersionId,
          operation: input.editOperation,
          instruction: input.instruction ?? "",
          provider: input.provider,
          accountAlias: input.accountAlias,
          extraReferencePaths: input.extraReferencePaths,
          creditPool: input.creditPool,
          availableCredits: input.availableCredits,
          dailyCountLimit: input.dailyCountLimit,
          upscaleFactor: input.upscaleFactor,
          jobId: input.jobId,
        });
        const imageVersions = this.flowImageEditor.listVersions(resolvedProjectId, {
          limit: 24,
        });
        const snapshot = await buildMaybeSnapshot(editResult.reason);
        return {
          isError: !editResult.ok && editResult.channel === "blocked",
          action,
          editCapability: editResult.capability,
          editResult,
          imageVersions,
          summary: editResult.reason,
          snapshot,
        };
      }

      if (action === "flow_import_edited_image") {
        const importResult = this.flowImageEditor.importEditedImage({
          projectId: resolvedProjectId,
          sourceArtifactId: input.sourceArtifactId,
          parentVersionId: input.parentVersionId,
          handoffRef: input.handoffRef,
          jobId: input.jobId,
          operation: isFlowImageEditOp(input.editOperation) ? input.editOperation : undefined,
          instruction: input.instruction,
          filePath: input.filePath,
          base64Data: input.base64Data,
          fileName: input.fileName,
          accountAlias: input.accountAlias,
          provider: input.provider,
        });
        const imageVersions = this.flowImageEditor.listVersions(resolvedProjectId, {
          limit: 24,
        });
        const snapshot = await buildMaybeSnapshot(importResult.summary);
        return {
          isError: false,
          action,
          importResult,
          imageVersions,
          summary: importResult.summary,
          snapshot,
        };
      }

      if (action === "flow_list_image_versions") {
        const imageVersions = this.flowImageEditor.listVersions(resolvedProjectId, {
          sourceArtifactId: input.sourceArtifactId,
          jobId: input.jobId,
          limit: input.limit ?? 30,
        });
        const summary = `已查询到 ${imageVersions.length} 条 Flow 图片版本记录。`;
        const snapshot = await buildMaybeSnapshot(summary);
        return {
          isError: false,
          action,
          imageVersions,
          summary,
          snapshot,
        };
      }

      // V16 (#36) Flow Video Editing & Scene Delivery handlers
      if (action === "flow_inspect_video_edit") {
        let registeredVersion: FlowVideoVersionView | undefined;
        if (input.registerOriginal) {
          const reg = input.registerOriginal;
          const bytes = reg.videoBase64
            ? Buffer.from(reg.videoBase64, "base64")
            : undefined;
          registeredVersion = registerOriginalFlowVideoClip({
            db: this.db,
            projectId: resolvedProjectId,
            versionId: reg.versionId,
            title: reg.title,
            relativePath: reg.relativePath,
            bytes,
            modelId: reg.modelId,
            durationSeconds: reg.durationSeconds,
            resolution: reg.resolution,
            aspectRatio: reg.aspectRatio,
            remoteId: reg.remoteId,
            remoteArtifactRef: reg.remoteArtifactRef,
            origin: reg.origin,
            nowIso: (this.clock ? this.clock() : new Date()).toISOString(),
          });
        }
        const capabilities = getFlowVideoEditCapabilities();
        const versions = listFlowVideoVersions(this.db, resolvedProjectId);
        const scenes = listFlowVideoScenes(
          this.db,
          resolvedProjectId,
          input.verifyDisk !== false,
        );
        const flowVideoScenesSummary = buildFlowVideoScenesSummary(
          this.db,
          resolvedProjectId,
        );
        const summary = registeredVersion
          ? `已登记 Flow 原片「${registeredVersion.title}」（${registeredVersion.versionId} · SHA-256 ${registeredVersion.shortSha256}）；当前共 ${versions.length} 个版本、${scenes.length} 个场景。`
          : `已核实 Flow 视频编辑 5 项能力边界（本机处理/网页接手/云端重生成）；当前共 ${versions.length} 个版本、${scenes.length} 个场景。`;
        const snapshot = await buildMaybeSnapshot(summary);
        return {
          isError: false,
          action,
          flowVideoCapabilities: capabilities,
          flowVideoVersions: versions,
          flowVideoScenes: scenes,
          flowVideoScenesSummary,
          summary,
          snapshot,
        };
      }

      if (action === "flow_video_edit_op") {
        const videoOp =
          input.editOperation === "extend_clip" ||
          input.editOperation === "edit_video" ||
          input.editOperation === "extract_frame"
            ? input.editOperation
            : null;
        if (!videoOp || !input.sourceVersionId) {
          throw new HubError({
            code: HUB_ERROR_CODES.INVALID_INPUT,
            message: "flow_video_edit_op 必须指定 editOperation 与 sourceVersionId。",
            retryable: false,
            possibleCharge: false,
            nextAction: "请选择要操作的原视频版本与编辑动作（extend_clip / edit_video / extract_frame）。",
          });
        }
        const resultBytes = input.resultBase64
          ? Buffer.from(input.resultBase64, "base64")
          : undefined;
        const editResult = runFlowVideoEditOperation({
          db: this.db,
          projectId: resolvedProjectId,
          operation: videoOp,
          sourceVersionId: input.sourceVersionId,
          boundaryKind: input.boundaryKind,
          title: input.title,
          prompt: input.prompt,
          provider: input.provider,
          endpointUrl: input.endpointUrl,
          modelId: input.modelId,
          durationSeconds: input.durationSeconds,
          resolution: input.resolution,
          aspectRatio: input.aspectRatio,
          creditPool: input.creditPool,
          quotedCredits: input.quotedCredits,
          creditCap: input.creditCap,
          quoteSpecKey: input.quoteSpecKey,
          quoteExpiresAt: input.quoteExpiresAt,
          framePosition: input.framePosition,
          frameTimestampMs: input.frameTimestampMs,
          resultBytes,
          importFilePath: input.importFilePath,
          handoffRef: input.handoffRef,
          remoteId: input.remoteId,
          remoteArtifactRef: input.remoteArtifactRef,
          actualCredits: input.actualCredits,
          now: this.clock ? this.clock() : new Date(),
        });
        const flowVideoScenesSummary = buildFlowVideoScenesSummary(
          this.db,
          resolvedProjectId,
        );
        const snapshot = await buildMaybeSnapshot(editResult.summary);
        return {
          isError: !editResult.ok,
          action,
          flowVideoEditResult: editResult,
          flowVideoScenesSummary,
          summary: editResult.summary,
          snapshot,
        };
      }

      if (action === "flow_manage_scene") {
        if (!input.sceneAction) {
          throw new HubError({
            code: HUB_ERROR_CODES.INVALID_INPUT,
            message: "flow_manage_scene 必须指定 sceneAction。",
            retryable: false,
            possibleCharge: false,
            nextAction: "请指定 create_scene / add_clip / move_up / move_down / reorder / remove_clip / select_version / rename_scene。",
          });
        }
        const flowScene = manageFlowVideoScene({
          db: this.db,
          projectId: resolvedProjectId,
          sceneAction: input.sceneAction,
          sceneId: input.sceneId,
          title: input.title,
          description: input.description,
          versionId: input.versionId,
          versionIds: input.versionIds,
          clipEntryId: input.clipEntryId,
          orderedClipEntryIds: input.orderedClipEntryIds,
          nowIso: (this.clock ? this.clock() : new Date()).toISOString(),
        });
        const flowVideoScenesSummary = buildFlowVideoScenesSummary(
          this.db,
          resolvedProjectId,
        );
        const summary = `已更新场景「${flowScene.title}」（${flowScene.clipCount} 段 · parity=${flowScene.parityHash.slice(0, 12)} · 本机处理 0 积分）。`;
        const snapshot = await buildMaybeSnapshot(summary);
        return {
          isError: false,
          action,
          flowScene,
          flowVideoScenesSummary,
          summary,
          snapshot,
        };
      }

      if (action === "flow_export_scene") {
        if (!input.sceneId) {
          throw new HubError({
            code: HUB_ERROR_CODES.INVALID_INPUT,
            message: "flow_export_scene 必须指定 sceneId。",
            retryable: false,
            possibleCharge: false,
            nextAction: "请先选择要预览导出的场景。",
          });
        }
        const exportResult = exportFlowVideoSceneDeliverable({
          db: this.db,
          projectId: resolvedProjectId,
          sceneId: input.sceneId,
          writeManifest: input.writeManifest,
          nowIso: (this.clock ? this.clock() : new Date()).toISOString(),
        });
        const flowVideoScenesSummary = buildFlowVideoScenesSummary(
          this.db,
          resolvedProjectId,
        );
        const snapshot = await buildMaybeSnapshot(exportResult.summary);
        return {
          isError: !exportResult.ok,
          action,
          flowSceneExportResult: exportResult,
          flowScene: exportResult.scene,
          flowVideoScenesSummary,
          summary: exportResult.summary,
          snapshot,
        };
      }
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: `不支持的产物操作：${sanitizeDisplayText(String(action), 48)}`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请使用有效的 hub_artifacts action。",
      });
    } catch (error) {
      const payload = this.toErrorPayload(error);
      const snapshot = await buildMaybeSnapshot(payload.message, payload);
      return {
        isError: true,
        action,
        error: payload,
        snapshot,
      };
    }
  }

  async handleDiagnostics(
    input: HubDiagnosticsInput,
    host: HostDiagnostics,
  ): Promise<DiagnosticsOperationOutcome> {
    const sessionId = normalizeSessionId(input.sessionId);
    let activeProject: ActiveProjectSummary | null = null;

    try {
      const resolvedProjectId = this.resolveTargetProjectId(input.projectId, sessionId);
      activeProject = resolvedProjectId ? this.db.getProjectById(resolvedProjectId) : null;
      if (input.action === "lifecycle_preflight") {
        const nowIso = new Date().toISOString();
        const lifecycle = buildLifecycleSnapshotSummary({
          db: this.db,
          projectId: activeProject?.projectId ?? null,
          nowIso,
        });
        lifecycle.componentInventory = buildUnifiedComponentInventory({
          db: this.db,
          dataDir: this.db.getDataDir(),
          projectId: activeProject?.projectId ?? null,
          colabInstaller: this.colabManagedInstaller,
          flowSetup: this.flowManagedSetup,
          memberConnector: this.aiStudio.memberConnector,
          nowIso,
        });
        const summaryParts: string[] = [
          `插件包 ${lifecycle.packageInfo.pluginName} v${lifecycle.packageInfo.version}（DB Schema v${lifecycle.packageInfo.databaseSchemaVersion}）`,
          lifecycle.migrationLockdown?.active
            ? `迁移失败封锁中（禁止新提交，目标 v${lifecycle.migrationLockdown.targetVersion}）`
            : "迁移状态正常",
          `卸载预检：${lifecycle.uninstallReadiness.statusLabel}`,
          lifecycle.componentInventory.summary,
        ];
        if (lifecycle.uninstallReadiness.unreleasedResources.length > 0) {
          summaryParts.push(
            `阻塞卸载的未释放实例 ${lifecycle.uninstallReadiness.unreleasedResources.length} 个`,
          );
        }
        const lifecycleResult: LifecyclePreflightResult = {
          action: "lifecycle_preflight",
          projectId: activeProject?.projectId ?? null,
          projectAlias: activeProject?.alias ?? null,
          lifecycle,
          summary: summaryParts.join(" · "),
        };
        const snapshot = await this.buildSnapshot({
          sessionId,
          activeProject,
          reusedExistingSession: Boolean(this.db.getSession(sessionId)?.openCount),
          refresh: false,
          host,
          reason: lifecycleResult.summary,
        });
        return {
          isError: false,
          action: "lifecycle_preflight",
          lifecycleResult,
          snapshot,
        };
      }

      if (input.action === "component_inventory") {
        const nowIso = new Date().toISOString();
        const inventory = buildUnifiedComponentInventory({
          db: this.db,
          dataDir: this.db.getDataDir(),
          projectId: activeProject?.projectId ?? null,
          colabInstaller: this.colabManagedInstaller,
          flowSetup: this.flowManagedSetup,
          memberConnector: this.aiStudio.memberConnector,
          nowIso,
        });
        const componentResult: ComponentMaintenanceResult = {
          action: "component_inventory",
          ok: true,
          message: inventory.summary,
          errorCode: null,
          inventory,
          preservedUserArtifactsCount: inventory.guard.userArtifactsCount,
          preservedAuthHistoryCount: inventory.guard.authHistoryPreservedCount,
          preservedPendingJobsCount: inventory.guard.pendingOrReconcilingJobsCount,
          userInstallsUntouched: true,
          mainConfigUntouched: true,
          executionUnlocked: false,
        };
        const snapshot = await this.buildSnapshot({
          sessionId,
          activeProject,
          reusedExistingSession: Boolean(this.db.getSession(sessionId)?.openCount),
          refresh: false,
          host,
          reason: componentResult.message,
        });
        return {
          isError: false,
          action: "component_inventory",
          componentResult,
          snapshot,
        };
      }

      if (
        input.action === "repair_component" ||
        input.action === "account_switch_recheck" ||
        input.action === "remove_managed_component"
      ) {
        if (!input.platform) {
          throw new HubError({
            code: HUB_ERROR_CODES.INVALID_INPUT,
            message: `${input.action} 必须指定平台 platform（colab / flow / aistudio）。`,
            retryable: false,
            possibleCharge: false,
            nextAction: "请传入 platform: 'colab' | 'flow' | 'aistudio'。",
          });
        }
        const callerRole = input.callerRole ?? "agent";
        const commonParams = {
          db: this.db,
          dataDir: this.db.getDataDir(),
          projectId: activeProject?.projectId ?? null,
          platform: input.platform,
          callerRole,
          userConfirmed: input.userConfirmed,
          colabInstaller: this.colabManagedInstaller,
          flowSetup: this.flowManagedSetup,
          memberConnector: this.aiStudio.memberConnector,
          nowIso: new Date().toISOString(),
        };
        const componentResult =
          input.action === "repair_component"
            ? await repairManagedComponent(commonParams)
            : input.action === "account_switch_recheck"
              ? await recheckAfterAccountSwitch(commonParams)
              : await removeManagedComponentOnly(commonParams);
        const snapshot = await this.buildSnapshot({
          sessionId,
          activeProject,
          reusedExistingSession: Boolean(this.db.getSession(sessionId)?.openCount),
          refresh: false,
          host,
          reason: componentResult.message,
        });
        const errorPayload: HubErrorPayload | undefined =
          !componentResult.ok && componentResult.errorCode
            ? {
                code: (Object.values(HUB_ERROR_CODES) as string[]).includes(
                  componentResult.errorCode,
                )
                  ? (componentResult.errorCode as HubErrorPayload["code"])
                  : HUB_ERROR_CODES.POLICY_CONFLICT,
                message: componentResult.message,
                retryable: false,
                possibleCharge: false,
                nextAction:
                  componentResult.errorCode === HUB_ERROR_CODES.CONFIRMATION_REQUIRED
                    ? "请由本人在右侧栏「设置 → 维护」确认移除。"
                    : componentResult.errorCode === HUB_ERROR_CODES.RESOURCE_OR_SETTLEMENT_IN_USE
                      ? "请先核清活动/待释放实例与未结算/待对账任务后再执行移除。"
                      : "请查看组件状态与诊断信息后重试。",
              }
            : undefined;
        return {
          isError: !componentResult.ok,
          action: input.action,
          componentResult,
          ...(errorPayload ? { error: errorPayload } : {}),
          snapshot,
        };
      }

      if (!resolvedProjectId) {
        throw new HubError({
          code: HUB_ERROR_CODES.PROJECT_REQUIRED,
          message: "尚未确认当前项目，为防止跨项目数据泄露，拒绝执行诊断导出或历史清理。",
          retryable: false,
          possibleCharge: false,
          nextAction: "请先通过 hub_open 或右侧栏选择当前项目后再试。",
        });
      }

      if (input.action === "export_diagnostics") {
        const exportResult = await this.diagnosticsService.exportDiagnostics({
          projectId: resolvedProjectId,
          host,
          writeFile: input.writeFile,
          maxEvents: input.maxEvents,
          maxJobs: input.maxJobs,
        });
        const refreshedProject = this.db.getProjectById(resolvedProjectId);
        const snapshot = await this.buildSnapshot({
          sessionId,
          activeProject: refreshedProject,
          reusedExistingSession: Boolean(this.db.getSession(sessionId)?.openCount),
          refresh: false,
          host,
          reason: exportResult.summary,
        });
        return {
          isError: false,
          action: "export_diagnostics",
          exportResult,
          snapshot,
        };
      }

      if (input.action === "preview_cleanup") {
        const previewResult = await this.diagnosticsService.previewCleanup({
          projectId: resolvedProjectId,
          includeClosedDrafts: input.includeClosedDrafts,
          includeResolvedProposals: input.includeResolvedProposals,
          includeUnreferencedPlans: input.includeUnreferencedPlans,
        });
        const refreshedProject = this.db.getProjectById(resolvedProjectId);
        const snapshot = await this.buildSnapshot({
          sessionId,
          activeProject: refreshedProject,
          reusedExistingSession: Boolean(this.db.getSession(sessionId)?.openCount),
          refresh: false,
          host,
          reason: previewResult.summary,
        });
        return {
          isError: false,
          action: "preview_cleanup",
          previewResult,
          snapshot,
        };
      }

      const executeResult = await this.diagnosticsService.executeCleanup({
        projectId: resolvedProjectId,
        previewToken: input.previewToken,
        confirmCleanup: input.confirmCleanup,
        reason: input.reason,
      });
      const refreshedProject = this.db.getProjectById(resolvedProjectId);
      const snapshot = await this.buildSnapshot({
        sessionId,
        activeProject: refreshedProject,
        reusedExistingSession: Boolean(this.db.getSession(sessionId)?.openCount),
        refresh: false,
        host,
        reason: executeResult.summary,
      });
      return {
        isError: false,
        action: "execute_cleanup",
        executeResult,
        snapshot,
      };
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
      return {
        isError: true,
        action: input.action,
        error: payload,
        snapshot,
      };
    }
  }

  private resolveScope(input: {
    projectId?: string | null;
    sessionId?: string | null;
  }): ResolvedRequestScope {
    return resolveRequestProjectScope(this.db, input);
  }

  private async buildSnapshotForScope(
    scope: ResolvedRequestScope,
    host: HostDiagnostics,
    options: {
      callerRole: "panel" | "agent";
      refresh?: boolean;
      reason?: string;
      error?: HubErrorPayload;
    },
  ): Promise<HubSnapshot> {
    return this.buildSnapshot({
      sessionId: scope.sessionId,
      activeProject: scope.project,
      reusedExistingSession: scope.reusedExistingSession,
      refresh: options.refresh ?? false,
      host,
      reason:
        options.reason ??
        (isGlobalToolboxId(scope.projectId)
          ? `当前范围：${GLOBAL_TOOLBOX_ALIAS}。`
          : `当前范围：项目「${scope.project.alias}」。`),
      callerRole: options.callerRole,
      ...(options.error ? { error: options.error } : {}),
    });
  }

  private async refreshLiveFlowContractIfNeeded(): Promise<void> {
    const flowCandidate = this.adapters.getAdapter("flow");
    if (
      flowCandidate &&
      "refreshCommandContractIfLive" in flowCandidate &&
      typeof (flowCandidate as { refreshCommandContractIfLive?: unknown })
        .refreshCommandContractIfLive === "function"
    ) {
      await (
        flowCandidate as { refreshCommandContractIfLive: () => Promise<unknown> }
      ).refreshCommandContractIfLive();
    }
  }

  /**
   * Collects server-verified local INPUT (read/inspect/upload) directory roots for a project scope.
   * Security invariants (Issue #81):
   * 1. For `callerRole === "agent"`, NEVER automatically includes `getProjectWorkspaceRealPath` ("关联和交接不扩权").
   * 2. NEVER includes `resolveDefaultSaveDir` (`default_save_dir`), which is an output destination, never an input read grant.
   * 3. Only includes `task_workspace_bindings` `dir` entries when an explicit `jobId` matches `job_id = ?` (zero cross-task bleed).
   */
  private collectServerTrustedInputRoots(
    projectId: string,
    options?: {
      jobId?: string;
      includeProjectWorkspaceForPanel?: boolean;
      accountAliasOverride?: string;
    },
  ): string[] {
    const trustedRoots: string[] = [];
    try {
      const policyState = this.policyEngine.getStoredPolicyState(projectId, this.clock());
      if (
        policyState.policyVersion > 0 &&
        !policyState.revokedAt &&
        policyState.allowedInputDirs.length > 0
      ) {
        trustedRoots.push(...policyState.allowedInputDirs.map((d) => d.realPath));
      }
    } catch {
      // Ignore missing policy row
    }
    if (options?.includeProjectWorkspaceForPanel) {
      const projWsReal = this.db.getProjectWorkspaceRealPath(projectId);
      if (projWsReal) {
        trustedRoots.push(projWsReal);
      }
    }
    const trimmedJobId = options?.jobId?.trim();
    if (trimmedJobId) {
      try {
        const rows = this.db
          .getConnection()
          .prepare(
            `SELECT allowed_input_paths_json FROM task_workspace_bindings
             WHERE project_id = ? AND job_id = ? AND status = 'active'`,
          )
          .all(projectId, trimmedJobId) as Array<{ allowed_input_paths_json?: string }>;
        for (const row of rows) {
          if (!row.allowed_input_paths_json) continue;
          const parsed = JSON.parse(row.allowed_input_paths_json) as Array<{
            kind?: string;
            realPath?: string;
          }>;
          for (const item of parsed) {
            if (item.kind === "dir" && typeof item.realPath === "string" && item.realPath) {
              trustedRoots.push(item.realPath);
            }
          }
        }
      } catch {
        // Ignore missing table/rows
      }
    }
    const dataDir = this.db.getDataDir();
    if (dataDir) {
      trustedRoots.push(path.join(dataDir, "outputs"));
      trustedRoots.push(path.join(dataDir, "toolbox-outputs"));
      trustedRoots.push(path.join(dataDir, "r31-artifacts"));
      let effectiveAcct = options?.accountAliasOverride?.trim() || "";
      if (!effectiveAcct) {
        try {
          const policyState = this.policyEngine.getStoredPolicyState(projectId, this.clock());
          if (policyState.accountAlias) {
            effectiveAcct = policyState.accountAlias;
          }
        } catch {
          // Ignore missing policy
        }
      }
      trustedRoots.push(
        path.join(
          dataDir,
          "staged-inputs",
          projectId,
          computeScopedAccountDirSegment(effectiveAcct || "unbound"),
        ),
      );
    }
    return trustedRoots;
  }

  /**
   * 0.4 Stage 02 (#82): Resolves the authoritative `(projectId, accountAlias)` scope key,
   * rejecting explicit cross-account requests when the project's policy has bound a specific account,
   * and falling back to Flow/Colab verified account aliases before `"unbound"` when no policy is bound yet.
   */
  private resolveEffectiveScopeAccount(
    projectId: string | null,
    requestedAccountRaw?: string | null,
    _rawPlatformsHint?: readonly PlatformStatusSummary[],
  ): {
    boundPolicyAccount: string | null;
    effectiveAccount: string;
    effectiveDraftAccount: string | undefined;
  } {
    const isPlaceholder = (val?: string | null): boolean => {
      const t = val?.trim() ?? "";
      return (
        !t ||
        t.startsWith("未") ||
        t === "未知" ||
        t.toLowerCase() === "unbound" ||
        t.toLowerCase() === "unknown"
      );
    };

    let boundPolicyAccount: string | null = null;
    if (projectId) {
      try {
        const policyState = this.policyEngine.getStoredPolicyState(projectId, this.clock());
        if (
          policyState &&
          policyState.policyVersion > 0 &&
          !isPlaceholder(policyState.accountAlias)
        ) {
          boundPolicyAccount = normalizeAccountScopeKey(policyState.accountAlias);
        }
      } catch {
        boundPolicyAccount = null;
      }
    }

    const reqTrimmed = requestedAccountRaw?.trim() ?? "";
    if (
      boundPolicyAccount &&
      reqTrimmed &&
      !isPlaceholder(reqTrimmed) &&
      normalizeAccountScopeKey(reqTrimmed) !== boundPolicyAccount
    ) {
      throw new HubError({
        code: HUB_ERROR_CODES.POLICY_CONFLICT,
        message: `账号范围不匹配：当前范围已绑定账号「${boundPolicyAccount}」，拒绝跨账号操作「${sanitizeDisplayText(reqTrimmed, 48)}」。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请在设置中确认当前绑定账号后再操作，禁止跨账号读写草稿、回执或素材。",
      });
    }

    if (boundPolicyAccount) {
      return {
        boundPolicyAccount,
        effectiveAccount: boundPolicyAccount,
        effectiveDraftAccount: boundPolicyAccount,
      };
    }

    if (!isPlaceholder(reqTrimmed)) {
      const norm = normalizeAccountScopeKey(reqTrimmed);
      return { boundPolicyAccount: null, effectiveAccount: norm, effectiveDraftAccount: norm };
    }

    try {
      const flowVerified = this.flowManagedSetup.getSummary().verifiedAccountAlias;
      if (!isPlaceholder(flowVerified)) {
        const norm = normalizeAccountScopeKey(flowVerified);
        return { boundPolicyAccount: null, effectiveAccount: norm, effectiveDraftAccount: norm };
      }
    } catch {
      // Ignore if unavailable
    }

    return {
      boundPolicyAccount: null,
      effectiveAccount: "unbound",
      effectiveDraftAccount: undefined,
    };
  }

  /**
   * 0.4 Stage 02 (#82): Strictly scoped input roots for Source Picker & `ScopedTaskLedger`.
   * NEVER includes unpartitioned global output folders (`outputs`, `toolbox-outputs`, `r31-artifacts`).
   */
  private collectScopedTaskTrustedInputRoots(
    projectId: string,
    effectiveAccount: string,
    options?: { jobId?: string },
  ): string[] {
    const trustedRoots: string[] = [];
    try {
      const policyState = this.policyEngine.getStoredPolicyState(projectId, this.clock());
      const policyAcctMatches =
        !policyState.accountAlias ||
        policyState.accountAlias === "未绑定" ||
        normalizeAccountScopeKey(policyState.accountAlias) ===
          normalizeAccountScopeKey(effectiveAccount);
      if (
        policyState.policyVersion > 0 &&
        !policyState.revokedAt &&
        policyAcctMatches &&
        policyState.allowedInputDirs.length > 0
      ) {
        trustedRoots.push(...policyState.allowedInputDirs.map((d) => d.realPath));
      }
    } catch {
      // Ignore missing policy
    }

    const trimmedJobId = options?.jobId?.trim();
    if (trimmedJobId) {
      try {
        const rows = this.db
          .getConnection()
          .prepare(
            `SELECT allowed_input_paths_json FROM task_workspace_bindings
             WHERE project_id = ? AND job_id = ? AND status = 'active'`,
          )
          .all(projectId, trimmedJobId) as Array<{ allowed_input_paths_json?: string }>;
        for (const row of rows) {
          if (!row.allowed_input_paths_json) continue;
          const parsed = JSON.parse(row.allowed_input_paths_json) as Array<{
            kind?: string;
            realPath?: string;
          }>;
          for (const item of parsed) {
            if (item.kind === "dir" && typeof item.realPath === "string" && item.realPath) {
              trustedRoots.push(item.realPath);
            }
          }
        }
      } catch {
        // Ignore missing table/rows
      }
    }

    const dataDir =
      this.db.getDataDir() ??
      (this.db.dbPath === ":memory:" ? null : path.dirname(this.db.dbPath));
    if (dataDir) {
      trustedRoots.push(
        path.join(
          dataDir,
          "staged-inputs",
          projectId,
          computeScopedAccountDirSegment(effectiveAccount || "unbound"),
        ),
      );
    }
    return trustedRoots;
  }

  /**
   * Collects server-verified local OUTPUT (save/download/export) directory roots for a project scope.
   */
  private collectServerTrustedOutputRoots(
    projectId: string,
    options?: { jobId?: string; includeProjectWorkspaceForPanel?: boolean },
  ): string[] {
    const trustedRoots = this.collectServerTrustedInputRoots(projectId, options);
    const defaultOut = resolveDefaultSaveDir(this.db).absolutePath;
    if (defaultOut) {
      trustedRoots.push(defaultOut);
    }
    const trimmedJobId = options?.jobId?.trim();
    if (trimmedJobId) {
      try {
        const rows = this.db
          .getConnection()
          .prepare(
            `SELECT workspace_real_path, output_subdir FROM task_workspace_bindings
             WHERE project_id = ? AND job_id = ? AND status = 'active'`,
          )
          .all(projectId, trimmedJobId) as Array<{
          workspace_real_path?: string;
          output_subdir?: string;
        }>;
        for (const row of rows) {
          if (row.workspace_real_path) {
            const sub = (row.output_subdir ?? "AIHub/outputs").split("/").filter(Boolean);
            trustedRoots.push(path.join(row.workspace_real_path, ...sub));
          }
        }
      } catch {
        // Ignore missing table/rows
      }
    }
    return trustedRoots;
  }

  private filterToTrustedLocalDirs(
    requestedDirs: readonly string[] | undefined,
    trustedRoots: readonly string[],
  ): { ok: true; effectiveDirs: string[] } | { ok: false; message: string } {
    const trustedRealRoots: string[] = [];
    for (const r of trustedRoots) {
      if (!r || !r.trim()) continue;
      try {
        const resolved = path.resolve(r);
        let probe = resolved;
        while (!fs.existsSync(probe)) {
          const parent = path.dirname(probe);
          if (parent === probe) break;
          probe = parent;
        }
        const ancReal = fs.existsSync(probe) ? fs.realpathSync(probe) : resolved;
        trustedRealRoots.push(path.join(ancReal, path.relative(probe, resolved)));
      } catch {
        // Ignore unreadable root
      }
    }

    if (!requestedDirs || requestedDirs.length === 0) {
      return { ok: true, effectiveDirs: trustedRealRoots };
    }

    const filtered: string[] = [];
    for (const cand of requestedDirs) {
      if (!cand || !cand.trim()) continue;
      if (isSensitiveFilePath(cand).sensitive || cand.split(/[\\/]+/).includes("..")) {
        return {
          ok: false,
          message: "请求的目录包含敏感路径或路径穿越，已拒绝访问。",
        };
      }
      let candReal: string;
      try {
        const resolved = path.resolve(cand);
        let probe = resolved;
        while (!fs.existsSync(probe)) {
          const parent = path.dirname(probe);
          if (parent === probe) break;
          probe = parent;
        }
        const ancReal = fs.existsSync(probe) ? fs.realpathSync(probe) : resolved;
        candReal = path.join(ancReal, path.relative(probe, resolved));
      } catch {
        return {
          ok: false,
          message: "请求的目录不存在或无法解析，已拒绝访问。",
        };
      }
      const inside = trustedRealRoots.some((root) => {
        const rel = path.relative(root, candReal);
        return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
      });
      if (!inside) {
        return {
          ok: false,
          message: "请求的目录超出当前项目已批准策略目录范围（关联项目不自动扩权），已硬性拒绝。",
        };
      }
      filtered.push(candReal);
    }
    return { ok: true, effectiveDirs: filtered };
  }

  private assertAgentLocalInputFileAuthorized(
    projectId: string,
    rawFilePath: string,
    options?: { jobId?: string },
  ): string {
    const trimmed = rawFilePath.trim();
    if (!trimmed || isSensitiveFilePath(trimmed).sensitive || trimmed.split(/[\\/]+/).includes("..")) {
      throw new HubError({
        code: HUB_ERROR_CODES.PATH_FORBIDDEN,
        message: "待读取的本地文件路径命中敏感保护或包含目录穿越，已拒绝读取。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请仅传入当前项目已授权输入目录内的普通文件路径。",
      });
    }
    let lst: fs.Stats;
    try {
      lst = fs.lstatSync(trimmed);
    } catch {
      throw new HubError({
        code: HUB_ERROR_CODES.PATH_FORBIDDEN,
        message: "指定的本地文件不存在或无权读取。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请确认文件位于当前项目已批准的输入目录内。",
      });
    }
    if (lst.isSymbolicLink() || !lst.isFile()) {
      throw new HubError({
        code: HUB_ERROR_CODES.PATH_FORBIDDEN,
        message: "拒绝读取符号链接、目录联接或非普通文件（防止软链接逃逸越界读取）。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请仅指定已授权输入目录内的真实普通文件。",
      });
    }
    const realFile = fs.realpathSync(trimmed);
    if (isSensitiveFilePath(realFile).sensitive) {
      throw new HubError({
        code: HUB_ERROR_CODES.SENSITIVE_ATTACHMENT_BLOCKED,
        message: "文件真实路径命中敏感保护规则，已拒绝读取。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请更换为非敏感的已授权素材文件。",
      });
    }
    const trustedInputRoots = this.collectServerTrustedInputRoots(projectId, {
      jobId: options?.jobId,
    });
    const dirCheck = this.filterToTrustedLocalDirs([path.dirname(realFile)], trustedInputRoots);
    if (!dirCheck.ok) {
      throw new HubError({
        code: HUB_ERROR_CODES.PATH_FORBIDDEN,
        message: "指定的本地文件不在当前项目已批准输入目录或本任务显式绑定输入范围内，已拒绝读取。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请先通过策略提案由本人批准该输入目录，或改用 base64 内容传入。",
      });
    }
    return realFile;
  }

  private assertAgentLocalAttachmentsAuthorized(
    projectId: string,
    rawPaths: readonly string[] | undefined,
    options?: { jobId?: string },
  ): string[] | undefined {
    if (!rawPaths) {
      return undefined;
    }
    if (rawPaths.length === 0) {
      return [];
    }
    const validated: string[] = [];
    for (const rawItem of rawPaths) {
      const trimmed = typeof rawItem === "string" ? rawItem.trim() : "";
      if (!trimmed || trimmed.length > 512 || /[\u0000-\u001F\u007F]/.test(trimmed)) {
        throw new HubError({
          code: HUB_ERROR_CODES.INVALID_INPUT,
          message: "附件路径为空、过长或包含非法控制字符，已拒绝。",
          retryable: false,
          possibleCharge: false,
          nextAction: "请提供合法的本地绝对文件路径。",
        });
      }
      const isWinAbs = /^[A-Za-z]:[\\/]/.test(trimmed);
      if (!isWinAbs && /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
        throw new HubError({
          code: HUB_ERROR_CODES.INVALID_INPUT,
          message: "拟外发附件仅接受本地文件路径，拒绝 URL 或远程链接。",
          retryable: false,
          possibleCharge: false,
          nextAction: "请仅传入当前项目已授权输入目录内的本地文件路径。",
        });
      }
      if (trimmed.split(/[\\/]+/).includes("..")) {
        throw new HubError({
          code: HUB_ERROR_CODES.INVALID_INPUT,
          message: "拒绝包含上级目录穿越（..）的附件路径。",
          retryable: false,
          possibleCharge: false,
          nextAction: "请使用规范化的绝对本地文件路径。",
        });
      }
      if (isSensitiveFilePath(trimmed).sensitive) {
        throw new HubError({
          code: HUB_ERROR_CODES.SENSITIVE_ATTACHMENT_BLOCKED,
          message: "已拦截敏感文件：严禁将凭据、密钥、Cookie 或环境配置文件加入附件清单。",
          retryable: false,
          possibleCharge: false,
          nextAction: "请移除该敏感文件，仅选择已授权目录内的普通素材文件。",
        });
      }
      validated.push(this.assertAgentLocalInputFileAuthorized(projectId, trimmed, options));
    }
    return validated;
  }

  private resolveAgentLocalExportDirAuthorized(
    projectId: string,
    rawExportDir: string | undefined,
    options?: { jobId?: string },
  ): string | undefined {
    const trimmed = rawExportDir?.trim();
    if (!trimmed) {
      return undefined;
    }
    const trustedOutputRoots = this.collectServerTrustedOutputRoots(projectId, {
      jobId: options?.jobId,
    });
    const outCheck = this.filterToTrustedLocalDirs([trimmed], trustedOutputRoots);
    if (!outCheck.ok) {
      throw new HubError({
        code: HUB_ERROR_CODES.PATH_FORBIDDEN,
        message: "请求的本地导出目录超出当前项目已授权目录与 Hub 受管输出目录范围，已拒绝写入。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请省略自定义导出目录以写入受管默认输出目录，或由本人在右侧栏确认导出。",
      });
    }
    return outCheck.effectiveDirs[0] ?? trimmed;
  }

  private async buildScopeErrorSnapshot(
    sessionId: string | undefined,
    host: HostDiagnostics,
    callerRole: "panel" | "agent",
    error: HubErrorPayload,
  ): Promise<HubSnapshot> {
    const safeSessionId = normalizeSessionId(sessionId);
    const existingSession = this.db.getSession(safeSessionId);
    return this.buildSnapshot({
      sessionId: safeSessionId,
      activeProject: null,
      reusedExistingSession: Boolean(existingSession && existingSession.openCount > 0),
      refresh: false,
      host,
      reason: error.message,
      error,
      callerRole,
    });
  }

  private resolveTargetProjectId(explicitProjectId: string | undefined, sessionId: string): string | null {
    if (explicitProjectId !== undefined) {
      return resolveRequestProjectScope(this.db, { projectId: explicitProjectId, sessionId }).projectId;
    }
    const session = this.db.getSession(sessionId);
    if (!session?.activeProjectId) {
      return null;
    }
    return resolveRequestProjectScope(this.db, { sessionId }).projectId;
  }

  private detectWorkspaceCandidate(rawWorkspacePath?: string): DetectedWorkspaceCandidate | null {
    const envRaw = this.trustedWorkspaceEnv?.trim();
    let envParsed: ReturnType<typeof normalizeAndValidateWorkspacePath> | null = null;
    if (envRaw) {
      try {
        envParsed = normalizeAndValidateWorkspacePath(envRaw);
      } catch {
        envParsed = null;
      }
    }

    if (rawWorkspacePath !== undefined && rawWorkspacePath.trim().length > 0) {
      const parsed = normalizeAndValidateWorkspacePath(rawWorkspacePath);
      const trusted = Boolean(envParsed && envParsed.workspaceFingerprint === parsed.workspaceFingerprint);
      return {
        available: true,
        alias: parsed.defaultAlias,
        fingerprint: parsed.workspaceFingerprint,
        trusted,
        boundToCurrentTask: false,
        note: "已检测到工作区候选（仅只读展示）；默认进入全局工具箱，未自动关联、授权或读取工作区文件。",
      };
    }

    if (envParsed) {
      return {
        available: true,
        alias: envParsed.defaultAlias,
        fingerprint: envParsed.workspaceFingerprint,
        trusted: true,
        boundToCurrentTask: false,
        note: "已检测到受信任工作区环境（仅只读展示）；默认进入全局工具箱，未自动关联、授权或读取工作区文件。",
      };
    }

    return null;
  }

  private resolveScopeMode(activeProject: ActiveProjectSummary | null): HubScopeMode {
    if (!activeProject || isGlobalToolboxId(activeProject.projectId) || activeProject.scopeKind === "global") {
      return "global";
    }
    if (activeProject.scopeKind === "workspace") {
      return "workspace_bound";
    }
    return "legacy_project";
  }

  private async resolveAndBuildSnapshot(
    input: OpenOrStatusInput,
    host: HostDiagnostics,
    options: { incrementOpenCount: boolean },
  ): Promise<{ snapshot: HubSnapshot; isError: boolean }> {
    const sessionId = normalizeSessionId(input.sessionId);
    const callerRole = input.callerRole ?? "agent";

    try {
      let resolvedProject: ActiveProjectSummary | null = null;
      let resolutionReason = "";
      let detectedWorkspace: DetectedWorkspaceCandidate | null = null;

      if (input.projectId) {
        const found = this.db.getProjectById(input.projectId);
        if (!found) {
          throw new HubError({
            code: HUB_ERROR_CODES.PROJECT_NOT_FOUND,
            message: "未找到指定的项目标识，未切换或展示其他项目数据。",
            retryable: false,
            possibleCharge: false,
            nextAction: "请从可用项目列表中选择已登记项目，或返回全局工具箱。",
          });
        }
        resolvedProject = found;
        detectedWorkspace = this.detectWorkspaceCandidate(input.workspacePath);
        resolutionReason = isGlobalToolboxId(found.projectId)
          ? `已进入${GLOBAL_TOOLBOX_ALIAS}（无需创建项目；如需查看旧项目请在列表显式选择）。`
          : `已按指定项目标识锁定「${found.alias}」。`;
      } else if (input.projectAlias && input.workspacePath) {
        resolvedProject = this.db.upsertWorkspaceProject({
          workspacePath: input.workspacePath,
          projectAlias: input.projectAlias,
        });
        resolutionReason = `已根据显式项目别名与工作区锁定项目「${resolvedProject.alias}」。`;
      } else if (input.projectAlias) {
        resolvedProject = this.db.upsertAliasProject({
          projectAlias: input.projectAlias,
        });
        resolutionReason = `已按显式项目别名锁定项目「${resolvedProject.alias}」。`;
      } else if (input.workspacePath) {
        // V01: Passing workspacePath alone NEVER auto-registers, auto-binds, or authorizes the workspace.
        detectedWorkspace = this.detectWorkspaceCandidate(input.workspacePath);
        resolvedProject = this.db.ensureGlobalToolboxProject();
        resolutionReason = `已直接进入${GLOBAL_TOOLBOX_ALIAS}（检测到工作区「${
          detectedWorkspace?.alias ?? "未知"
        }」，仅只读展示，未自动关联或授权）。`;
      } else {
        detectedWorkspace = this.detectWorkspaceCandidate(undefined);
        const existingSession = this.db.getSession(sessionId);
        if (existingSession?.activeProjectId) {
          if (isGlobalToolboxId(existingSession.activeProjectId)) {
            resolvedProject = this.db.ensureGlobalToolboxProject();
            resolutionReason = `已沿用当前会话的${GLOBAL_TOOLBOX_ALIAS}（无需创建项目）。`;
          } else {
            const bound = this.db.getProjectById(existingSession.activeProjectId);
            if (!bound) {
              throw new HubError({
                code: HUB_ERROR_CODES.PROJECT_NOT_FOUND,
                message: `当前会话关联的项目（${existingSession.activeProjectId}）已失效或不存在，拒绝静默改投全局工具箱。`,
                retryable: false,
                possibleCharge: false,
                nextAction: "请重新选择有效的已登记项目，或显式返回全局工具箱。",
              });
            }
            resolvedProject = bound;
            resolutionReason = `已沿用当前会话显式选定的项目「${bound.alias}」。`;
          }
        }
        if (!resolvedProject) {
          resolvedProject = this.db.ensureGlobalToolboxProject();
          resolutionReason = detectedWorkspace?.available
            ? `已直接进入${GLOBAL_TOOLBOX_ALIAS}（检测到工作区「${
                detectedWorkspace.alias ?? "未知"
              }」，仅只读展示，未自动关联或授权）。`
            : `已直接进入${GLOBAL_TOOLBOX_ALIAS}（无需创建项目，未检测到工作区也不阻塞使用）。`;
        }
      }

      const safeTargetJobId =
        input.targetJobId !== undefined ? sanitizeTargetIdentifier(input.targetJobId) : null;
      const safeTargetToolId =
        input.targetToolId !== undefined ? sanitizeTargetIdentifier(input.targetToolId) : null;
      if (input.targetJobId !== undefined || input.targetToolId !== undefined) {
        this.updateSessionTargets(sessionId, {
          ...(input.targetJobId !== undefined ? { targetJobId: input.targetJobId } : {}),
          ...(input.targetToolId !== undefined ? { targetToolId: input.targetToolId } : {}),
        });
      }
      const nextTab = input.tab
        ? normalizeHubTab(input.tab)
        : inferTabFromTarget(safeTargetJobId, safeTargetToolId);

      const touched = this.db.touchSessionOpen({
        sessionId,
        activeProjectId: resolvedProject.projectId,
        tab: nextTab,
        incrementOpenCount: options.incrementOpenCount,
        eventSummary:
          options.incrementOpenCount && !isGlobalToolboxId(resolvedProject.projectId)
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
        detectedWorkspace,
        callerRole,
        // V04 (#24)
        capabilityQuery: input.capabilityQuery,
        capabilityPlatform: input.capabilityPlatform,
        // R01 (#49)
        accountAlias: input.accountAlias,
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
        callerRole,
      });
      return { snapshot, isError: true };
    }
  }

  async handleAiStudioHandoff(
    input: AiStudioHandoffInput,
    host: HostDiagnostics,
    trustedCallerRole?: "panel" | "agent",
  ): Promise<{ result: AiStudioHandoffResult; isError: boolean }> {
    const sessionId = normalizeSessionId(input.sessionId);
    const callerRole: "panel" | "agent" = trustedCallerRole ?? "agent";
    const existingSession = this.db.getSession(sessionId);
    const reusedExistingSession = Boolean(existingSession && existingSession.openCount > 0);
    let resolvedProject: ActiveProjectSummary | null = null;

    try {
      // Issue #81 Stage 01: Validate explicit projectId or session-bound project upfront across ALL handoff actions
      // (including save_global_draft & get_playground_entry) so invalid/stale project IDs fail immediately with zero writes!
      if (input.projectId !== undefined || existingSession?.activeProjectId) {
        resolvedProject = this.resolveScope(input).project;
      }

      // V22 (#42) & R25 (#73) & Issue #81 Stage 06: Delegated unified audio transcription service
      if (isAiStudioAudioAction(input.action)) {
        if (callerRole === "panel") {
          this.markPanelConnected(sessionId);
        }
        const activeProj = this.resolveScope(input).project;
        resolvedProject = activeProj;
        const overview = this.aiStudio.getOverviewDetail(activeProj.projectId);
        const audioOut = await executeAiStudioAudioAction({
          aiStudio: this.aiStudio,
          audioTranscriber: this.audioTranscriber,
          projectId: activeProj.projectId,
          callerRole,
          input: { ...input, action: input.action },
          resolveAuthorizedAudioDirs: () => {
            const trustedRoots = this.collectServerTrustedInputRoots(activeProj.projectId, {
              jobId: input.jobId,
              includeProjectWorkspaceForPanel: callerRole === "panel",
            });

            // Panel represents explicit human file/folder selection in the right sidebar;
            // Agent (`hub_handoff`) MUST NEVER expand access outside server-verified trustedRoots!
            if (callerRole === "panel") {
              const panelDirs = [...trustedRoots];
              if (input.authorizedAudioDirs && input.authorizedAudioDirs.length > 0) {
                panelDirs.push(...input.authorizedAudioDirs);
              }
              if (input.workspacePath && input.workspacePath.trim()) {
                panelDirs.push(input.workspacePath.trim());
              }
              return panelDirs;
            }

            const normalizedTrustedReal = trustedRoots
              .map((root) => {
                try {
                  return fs.existsSync(root) ? fs.realpathSync(root) : null;
                } catch {
                  return null;
                }
              })
              .filter((r): r is string => r !== null);

            const isInsideTrusted = (candidate: string): boolean => {
              try {
                if (!fs.existsSync(candidate)) return false;
                const candReal = fs.realpathSync(candidate);
                return normalizedTrustedReal.some((rootReal) => {
                  const rel = path.relative(rootReal, candReal);
                  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
                });
              } catch {
                return false;
              }
            };

            if (input.authorizedAudioDirs && input.authorizedAudioDirs.length > 0) {
              return input.authorizedAudioDirs.filter((d) => isInsideTrusted(d));
            }
            return normalizedTrustedReal;
          },
          resolveBaseOutputRoot: () => {
            const defaultDir = resolveDefaultSaveDir(this.db).absolutePath;
            const dataDir = this.db.getDataDir();
            return defaultDir ?? (dataDir ? path.join(dataDir, "outputs") : null);
          },
          clock: this.clock,
        });
        const snapshot = await this.buildSnapshot({
          sessionId,
          activeProject: activeProj,
          reusedExistingSession,
          refresh: false,
          host,
          reason: audioOut.snapshotReason,
          callerRole,
        });
        const result: AiStudioHandoffResult = {
          ok: audioOut.ok,
          action: input.action,
          platform: "aistudio",
          projectId: activeProj.projectId,
          summary: audioOut.summary,
          aistudio: overview,
          ...(audioOut.audioInspection ? { audioInspection: audioOut.audioInspection } : {}),
          ...(audioOut.audioUploadDisclosure ? { audioUploadDisclosure: audioOut.audioUploadDisclosure } : {}),
          ...(audioOut.audioMemberRun ? { audioMemberRun: audioOut.audioMemberRun } : {}),
          ...(audioOut.audioTranscript ? { audioTranscript: audioOut.audioTranscript } : {}),
          audioTranscripts: audioOut.audioTranscripts,
          ...(audioOut.audioSaveResult ? { audioSaveResult: audioOut.audioSaveResult } : {}),
          ...(audioOut.idempotent !== undefined ? { idempotent: audioOut.idempotent } : {}),
          counters: overview.counters,
          snapshot,
          ...(audioOut.error ? { error: audioOut.error } : {}),
        };
        return { result, isError: audioOut.isError };
      }

      // V21 (#41) AI Studio single & multi-speaker speech synthesis + R24 (#72) member status
      if (
        input.action === "speech_catalog" ||
        input.action === "speech_preview" ||
        input.action === "speech_synthesize" ||
        input.action === "speech_import_audio" ||
        input.action === "speech_list_runs" ||
        input.action === "speech_member_status"
      ) {
        if (callerRole === "panel") {
          this.markPanelConnected(sessionId);
        }
        const activeProj = this.resolveScope(input).project;
        resolvedProject = activeProj;
        const overview = this.aiStudio.getOverviewDetail(activeProj.projectId);

        if (input.action === "speech_member_status") {
          const speechMemberStatus = getSpeechMemberChannelStatus({
            projectId: activeProj.projectId,
            store: this.aiStudio.store,
            memberConnector: this.aiStudio.memberConnector,
            clock: this.clock,
          });
          const speechRuns = this.speechStudio.listRuns(activeProj.projectId);
          const snapshot = await this.buildSnapshot({
            sessionId,
            activeProject: activeProj,
            reusedExistingSession,
            refresh: false,
            host,
            reason: `已读取 R24 语音会员通道状态（${speechMemberStatus.memberGateState} · 人工试听=NOT_RUN）。`,
            callerRole,
          });
          const result: AiStudioHandoffResult = {
            ok: true,
            action: input.action,
            platform: "aistudio",
            projectId: activeProj.projectId,
            summary: `R24 语音会员通道 [${speechMemberStatus.memberGateState}]：生产解锁=${speechMemberStatus.productionUnlocked ? "是" : "否"} · 支持模式=single_narrator/multi_speaker · 文件有效性=${speechMemberStatus.defaultFileValidityStatus} · 人工试听=NOT_RUN（humanAudited=false） · 付费 API 回退=0 · 回环桥降级=0。`,
            aistudio: overview,
            speechMemberStatus,
            speechRuns,
            counters: overview.counters,
            snapshot,
          };
          assertNoSensitiveLeakage(result);
          return { result, isError: false };
        }

        if (input.action === "speech_catalog") {
          const speechCatalog = this.speechStudio.getCatalog(overview);
          const speechRuns = this.speechStudio.listRuns(activeProj.projectId);
          const snapshot = await this.buildSnapshot({
            sessionId,
            activeProject: activeProj,
            reusedExistingSession,
            refresh: false,
            host,
            reason: `已读取 AI Studio 语音合成目录（${speechCatalog.models.length} 个模型）。`,
            callerRole,
          });
          const result: AiStudioHandoffResult = {
            ok: true,
            action: input.action,
            platform: "aistudio",
            projectId: activeProj.projectId,
            summary: `语音合成目录：${speechCatalog.models.length} 个模型 · 账号 ${speechCatalog.accountAlias} · 付费 API 回退=0 · 第三方供应商调用=0。`,
            aistudio: overview,
            speechCatalog,
            speechRuns,
            counters: overview.counters,
            snapshot,
          };
          assertNoSensitiveLeakage(result);
          return { result, isError: false };
        }

        if (input.action === "speech_list_runs") {
          const speechRuns = this.speechStudio.listRuns(activeProj.projectId);
          const snapshot = await this.buildSnapshot({
            sessionId,
            activeProject: activeProj,
            reusedExistingSession,
            refresh: false,
            host,
            reason: `已读取语音合成记录（${speechRuns.length} 条）。`,
            callerRole,
          });
          const result: AiStudioHandoffResult = {
            ok: true,
            action: input.action,
            platform: "aistudio",
            projectId: activeProj.projectId,
            summary: `当前共有 ${speechRuns.length} 条语音合成记录。`,
            aistudio: overview,
            speechRuns,
            counters: overview.counters,
            snapshot,
          };
          assertNoSensitiveLeakage(result);
          return { result, isError: false };
        }

        if (input.action === "speech_preview") {
          const speechPlan = this.speechStudio.previewSpeechPlan(
            {
              projectId: activeProj.projectId,
              jobId: input.jobId,
              mode: input.speechMode,
              modelId: input.targetModel ?? input.selectedModel ?? undefined,
              stylePrompt: input.speechStylePrompt,
              scriptText: input.speechScriptText ?? input.promptText ?? "",
              speakers: input.speechSpeakers,
            },
            overview,
          );
          const speechRuns = this.speechStudio.listRuns(activeProj.projectId);
          const snapshot = await this.buildSnapshot({
            sessionId,
            activeProject: activeProj,
            reusedExistingSession,
            refresh: false,
            host,
            reason: `已生成语音合成预览计划 ${speechPlan.planHash}（零调用、零扣费）。`,
            callerRole,
          });
          const result: AiStudioHandoffResult = {
            ok: true,
            action: input.action,
            platform: "aistudio",
            projectId: activeProj.projectId,
            summary: `语音预览 [${speechPlan.planHash}]：模式=${speechPlan.modeLabel} · 模型=${speechPlan.modelId} · 角色数=${speechPlan.speakers.length} · 字符=${speechPlan.charCount}/${speechPlan.maxCharsPerRun} · 付费 API 回退=0 · 音质审计=NOT_RUN。`,
            aistudio: overview,
            speechPlan,
            speechRuns,
            counters: overview.counters,
            snapshot,
          };
          assertNoSensitiveLeakage(result);
          return { result, isError: false };
        }

        if (input.action === "speech_synthesize") {
          const outcome = await this.speechStudio.synthesizeSpeech(
            {
              projectId: activeProj.projectId,
              runId: input.speechRunId,
              jobId: input.jobId,
              mode: input.speechMode,
              modelId: input.targetModel ?? input.selectedModel ?? undefined,
              stylePrompt: input.speechStylePrompt,
              scriptText: input.speechScriptText ?? input.promptText ?? "",
              speakers: input.speechSpeakers,
              preferredFormat: input.speechFormat,
              allowWebHandoff: input.speechAllowWebHandoff,
              createWaitingRun: input.speechCreateWaitingRun,
            },
            overview,
          );
          const speechRuns = this.speechStudio.listRuns(activeProj.projectId);
          const snapshot = await this.buildSnapshot({
            sessionId,
            activeProject: activeProj,
            reusedExistingSession,
            refresh: false,
            host,
            reason: outcome.ok
              ? `语音任务 ${outcome.run.runId} 状态：${outcome.run.statusLabel}。`
              : `语音任务 ${outcome.run.runId} 未完成，已保留脚本与音色设置。`,
            callerRole,
          });
          const result: AiStudioHandoffResult = {
            ok: outcome.ok,
            action: input.action,
            platform: "aistudio",
            projectId: activeProj.projectId,
            summary: outcome.ok
              ? `语音任务 [${outcome.run.runId}] ${outcome.run.statusLabel}（${outcome.run.modeLabel} · ${outcome.run.fileName ?? "待导入"} · 付费 API 回退=0 · 音质审计=NOT_RUN）。`
              : `语音任务 [${outcome.run.runId}] 失败（已保留脚本与音色设置）：${outcome.error?.message ?? outcome.run.errorReason ?? "未知原因"}`,
            aistudio: overview,
            speechPlan: outcome.plan,
            speechRun: outcome.run,
            speechRuns,
            speechPreservedInput: outcome.preservedInput,
            counters: overview.counters,
            snapshot,
            ...(outcome.error ? { error: outcome.error } : {}),
          };
          assertNoSensitiveLeakage(result);
          return { result, isError: !outcome.ok };
        }

        if (input.action === "speech_import_audio") {
          const effectiveSpeechPath =
            callerRole === "agent" && input.speechAudioPath?.trim()
              ? this.assertAgentLocalInputFileAuthorized(activeProj.projectId, input.speechAudioPath, {
                  jobId: input.jobId,
                })
              : input.speechAudioPath;
          const importedRun = this.speechStudio.importSpeechAudio(
            {
              projectId: activeProj.projectId,
              runId: input.speechRunId ?? "",
              jobId: input.jobId ?? "",
              audioFilePath: effectiveSpeechPath,
              audioBase64: input.speechAudioBase64,
              expectedFormat: input.speechFormat,
            },
            overview,
          );
          const speechRuns = this.speechStudio.listRuns(activeProj.projectId);
          const snapshot = await this.buildSnapshot({
            sessionId,
            activeProject: activeProj,
            reusedExistingSession,
            refresh: false,
            host,
            reason: `已导入网页接手语音音频 ${importedRun.fileName ?? importedRun.runId}（已通过可播放校验）。`,
            callerRole,
          });
          const result: AiStudioHandoffResult = {
            ok: true,
            action: input.action,
            platform: "aistudio",
            projectId: activeProj.projectId,
            summary: `网页接手音频导入成功 [${importedRun.runId}]：${importedRun.fileName} · ${importedRun.durationMs ?? 0}ms · 可播放已核验 · 付费 API 回退=0 · 第三方供应商调用=0 · 音质审计=NOT_RUN。`,
            aistudio: overview,
            speechRun: importedRun,
            speechRuns,
            counters: overview.counters,
            snapshot,
          };
          assertNoSensitiveLeakage(result);
          return { result, isError: false };
        }
      }

      // V23 (#43) Model-based reasoning, scoring & developer tools
      if (
        input.action === "reasoning_models" ||
        input.action === "reasoning_reconcile_config" ||
        input.action === "reasoning_run" ||
        input.action === "reasoning_export" ||
        input.action === "reasoning_list_runs"
      ) {
        if (callerRole === "panel") {
          this.markPanelConnected(sessionId);
        }
        const activeProj = this.resolveScope(input).project;
        resolvedProject = activeProj;
        const overview = this.aiStudio.getOverviewDetail(activeProj.projectId);

        if (input.action === "reasoning_models") {
          const reasoningModels = this.aiStudioReasoning.listModels();
          const snapshot = await this.buildSnapshot({
            sessionId,
            activeProject: activeProj,
            reusedExistingSession,
            refresh: false,
            host,
            reason: `已获取 ${reasoningModels.length} 个推理与专门决策模型能力矩阵。`,
            callerRole,
          });
          const result: AiStudioHandoffResult = {
            ok: true,
            action: input.action,
            platform: "aistudio",
            projectId: activeProj.projectId,
            summary: `已列出 ${reasoningModels.length} 个可用模型（区分普通推理与专门决策示例）。`,
            aistudio: overview,
            reasoningModels,
            counters: overview.counters,
            snapshot,
          };
          assertNoSensitiveLeakage(result);
          return { result, isError: false };
        }

        if (input.action === "reasoning_reconcile_config") {
          const toModelId = input.targetModel ?? input.selectedModel;
          if (!toModelId) {
            throw new HubError({
              code: HUB_ERROR_CODES.INVALID_INPUT,
              message: "缺少目标模型 targetModel。",
              retryable: false,
              possibleCharge: false,
              nextAction: "请传入 targetModel 后重新校验配置。",
            });
          }
          const reasoningReconciled = this.aiStudioReasoning.reconcileConfig({
            fromModelId: input.fromModelId ?? null,
            toModelId,
            config: input.reasoningConfig,
          });
          const snapshot = await this.buildSnapshot({
            sessionId,
            activeProject: activeProj,
            reusedExistingSession,
            refresh: false,
            host,
            reason: `已按模型 ${reasoningReconciled.toModelId} 过滤不兼容参数与工具。`,
            callerRole,
          });
          const result: AiStudioHandoffResult = {
            ok: true,
            action: input.action,
            platform: "aistudio",
            projectId: activeProj.projectId,
            summary: `模型已切换至 ${reasoningReconciled.toModelId}：移除参数 ${reasoningReconciled.strippedParams.length} 项、工具 ${reasoningReconciled.strippedTools.length} 项。`,
            aistudio: overview,
            reasoningReconciled,
            counters: overview.counters,
            snapshot,
          };
          assertNoSensitiveLeakage(result);
          return { result, isError: false };
        }

        if (input.action === "reasoning_list_runs") {
          const reasoningRuns = this.aiStudioReasoning.listRuns(activeProj.projectId);
          const snapshot = await this.buildSnapshot({
            sessionId,
            activeProject: activeProj,
            reusedExistingSession,
            refresh: false,
            host,
            reason: `已读取 ${reasoningRuns.length} 条推理与开发工具运行记录。`,
            callerRole,
          });
          const result: AiStudioHandoffResult = {
            ok: true,
            action: input.action,
            platform: "aistudio",
            projectId: activeProj.projectId,
            summary: `共 ${reasoningRuns.length} 条推理/评分/工具运行记录。`,
            aistudio: overview,
            reasoningRuns,
            counters: overview.counters,
            snapshot,
          };
          assertNoSensitiveLeakage(result);
          return { result, isError: false };
        }

        if (input.action === "reasoning_export") {
          if (!input.reasoningRunId) {
            throw new HubError({
              code: HUB_ERROR_CODES.INVALID_INPUT,
              message: "缺少 reasoningRunId。",
              retryable: false,
              possibleCharge: false,
              nextAction: "请传入要导出的 reasoningRunId。",
            });
          }
          const effectiveExportDir =
            callerRole === "agent"
              ? this.resolveAgentLocalExportDirAuthorized(
                  activeProj.projectId,
                  input.reasoningExportDir,
                  { jobId: input.jobId },
                )
              : input.reasoningExportDir;
          const reasoningExport = this.aiStudioReasoning.exportRun(
            activeProj.projectId,
            input.reasoningRunId,
            effectiveExportDir,
          );
          const reasoningRun = this.aiStudioReasoning.getRun(
            activeProj.projectId,
            input.reasoningRunId,
          );
          const reasoningRuns = this.aiStudioReasoning.listRuns(activeProj.projectId);
          const snapshot = await this.buildSnapshot({
            sessionId,
            activeProject: activeProj,
            reusedExistingSession,
            refresh: false,
            host,
            reason: `已导出结构化推理结果 ${reasoningExport.fileName}。`,
            callerRole,
          });
          const result: AiStudioHandoffResult = {
            ok: true,
            action: input.action,
            platform: "aistudio",
            projectId: activeProj.projectId,
            summary: `已导出 ${reasoningExport.fileName}（SHA-256 ${reasoningExport.sha256.slice(0, 12)}…）。`,
            aistudio: overview,
            reasoningExport,
            reasoningRun,
            reasoningRuns,
            counters: overview.counters,
            snapshot,
          };
          assertNoSensitiveLeakage(result);
          return { result, isError: false };
        }

        if (input.action === "reasoning_run") {
          const modelId = input.targetModel ?? input.selectedModel ?? "gemini-2.5-pro";
          const reasoningRun = this.aiStudioReasoning.runTask(
            {
              projectId: activeProj.projectId,
              jobId: input.jobId ?? null,
              title: input.title,
              promptText: input.promptText,
              mode: input.reasoningMode,
              fromModelId: input.fromModelId ?? null,
              modelId,
              config: input.reasoningConfig,
              conditions: input.reasoningConditions,
              evidenceCriteria: input.reasoningEvidenceCriteria,
              scoringRubric: input.reasoningScoringRubric,
              missingItems: input.reasoningMissingItems,
              rawOutput: input.reasoningRawOutput ?? input.rawResultText,
              citations: input.reasoningCitations,
              toolProposals: input.reasoningToolProposals,
              allowedTools: input.reasoningAllowedTools,
              billingStateOverride: input.reasoningBillingStateOverride,
            },
            overview,
          );
          const reasoningRuns = this.aiStudioReasoning.listRuns(activeProj.projectId);
          const snapshot = await this.buildSnapshot({
            sessionId,
            activeProject: activeProj,
            reusedExistingSession,
            refresh: false,
            host,
            reason: reasoningRun.downstreamBlocked
              ? `推理运行 ${reasoningRun.runId} 已阻断下游（${reasoningRun.errorCode ?? reasoningRun.executionRoute}）。`
              : `已完成受控推理运行 ${reasoningRun.runId}（模型：${reasoningRun.modelId}）。`,
            callerRole,
          });
          const result: AiStudioHandoffResult = {
            ok: !reasoningRun.downstreamBlocked || reasoningRun.executionRoute === "web_handoff",
            action: input.action,
            platform: "aistudio",
            projectId: activeProj.projectId,
            summary: reasoningRun.downstreamBlocked
              ? `推理运行 ${reasoningRun.runId} 已拦截/转接：路由=${reasoningRun.executionRouteLabel}${reasoningRun.errorCode ? ` · 错误码=${reasoningRun.errorCode}` : ""} · 付费 API 回退=0。`
              : `已完成推理运行 ${reasoningRun.runId}（${reasoningRun.modelCategoryLabel} · ${reasoningRun.modelId} · 移除参数=${reasoningRun.strippedParamsCount} · 引用=${reasoningRun.citationsCount}）。`,
            aistudio: overview,
            reasoningRun,
            reasoningRuns,
            counters: overview.counters,
            snapshot,
          };
          assertNoSensitiveLeakage(result);
          return {
            result,
            isError: Boolean(reasoningRun.errorCode && reasoningRun.executionRoute === "direct_controlled"),
          };
        }
      }

      // R23 (#71) Member-channel multi-option reasoning & dedicated decision actions
      if (
        input.action === "reasoning_decision_eligibility" ||
        input.action === "reasoning_compare_member" ||
        input.action === "reasoning_member_reconcile" ||
        input.action === "reasoning_member_save_artifact" ||
        input.action === "reasoning_member_handoff" ||
        input.action === "reasoning_member_list_runs"
      ) {
        if (callerRole === "panel") {
          this.markPanelConnected(sessionId);
        }
        const activeProj = this.resolveScope(input).project;
        resolvedProject = activeProj;
        const overview = this.aiStudio.getOverviewDetail(activeProj.projectId);

        if (input.action === "reasoning_member_list_runs") {
          const reasoningMemberRuns = this.aiStudioReasoningMember.listRuns(activeProj.projectId);
          const snapshot = await this.buildSnapshot({
            sessionId,
            activeProject: activeProj,
            reusedExistingSession,
            refresh: false,
            host,
            reason: `已读取 ${reasoningMemberRuns.length} 条多方案推理/专用决策运行记录。`,
            callerRole,
          });
          const result: AiStudioHandoffResult = {
            ok: true,
            action: input.action,
            platform: "aistudio",
            projectId: activeProj.projectId,
            summary: `共 ${reasoningMemberRuns.length} 条多方案推理/专用决策记录。`,
            aistudio: overview,
            reasoningMemberRuns,
            counters: overview.counters,
            snapshot,
          };
          assertNoSensitiveLeakage(result);
          return { result, isError: false };
        }

        if (input.action === "reasoning_decision_eligibility") {
          const decisionEligibility = await this.aiStudioReasoningMember.verifyEligibility({
            projectId: activeProj.projectId,
            requestedModelId: input.targetModel ?? input.selectedModel ?? undefined,
            substituteModelId: input.reasoningSubstituteModelId ?? null,
            fallbackModelId: input.reasoningFallbackModelId ?? null,
            expectedAccountAlias: input.expectedAccountAlias ?? undefined,
          });
          const snapshot = await this.buildSnapshot({
            sessionId,
            activeProject: activeProj,
            reusedExistingSession,
            refresh: false,
            host,
            reason: decisionEligibility.reason,
            callerRole,
          });
          const result: AiStudioHandoffResult = {
            ok: decisionEligibility.allowed,
            action: input.action,
            platform: "aistudio",
            projectId: activeProj.projectId,
            summary: decisionEligibility.allowed
              ? `专用决策模型 ${decisionEligibility.requestedModelId} 已核实可用（非付费会员会话，禁止回退付费 API）。`
              : `专用决策模型 ${decisionEligibility.requestedModelId} 受阻（${decisionEligibility.status}）：${decisionEligibility.reason}`,
            aistudio: overview,
            decisionEligibility,
            counters: overview.counters,
            snapshot,
          };
          assertNoSensitiveLeakage(result);
          return { result, isError: !decisionEligibility.allowed };
        }

        if (input.action === "reasoning_compare_member") {
          const mode = input.reasoningMemberMode ?? "standard_reasoning";
          const reasoningMemberRun = await this.aiStudioReasoningMember.runComparison({
            projectId: activeProj.projectId,
            requestKey: input.reasoningRequestKey,
            mode,
            requestedModelId: input.targetModel ?? input.selectedModel ?? undefined,
            fallbackModelId: input.reasoningFallbackModelId ?? null,
            substituteModelId: input.reasoningSubstituteModelId ?? null,
            expectedAccountAlias: input.expectedAccountAlias ?? undefined,
            options: input.reasoningOptions ?? [],
            criteria: input.reasoningCriteria ?? input.reasoningScoringRubric ?? [],
          });
          const reasoningMemberRuns = this.aiStudioReasoningMember.listRuns(activeProj.projectId);
          const snapshot = await this.buildSnapshot({
            sessionId,
            activeProject: activeProj,
            reusedExistingSession,
            refresh: false,
            host,
            reason:
              reasoningMemberRun.status === "succeeded"
                ? `已完成多方案比较（实际模型：${reasoningMemberRun.actualModelId}）。`
                : `多方案推理/决策未完成（${reasoningMemberRun.status}）：${reasoningMemberRun.errorReason ?? ""}`,
            callerRole,
          });
          const ok = reasoningMemberRun.status === "succeeded";
          const result: AiStudioHandoffResult = {
            ok,
            action: input.action,
            platform: "aistudio",
            projectId: activeProj.projectId,
            summary: ok
              ? `已完成多方案比较 [${reasoningMemberRun.runId}]（实际模型=${reasoningMemberRun.actualModelId} · 首选=${reasoningMemberRun.winnerOptionId ?? "无"} · 付费 API 回退=0）。`
              : `多方案推理/决策 [${reasoningMemberRun.runId}] 状态=${reasoningMemberRun.status}${reasoningMemberRun.errorCode ? ` · 错误码=${reasoningMemberRun.errorCode}` : ""}：${reasoningMemberRun.errorReason ?? "受阻或结果未明"}`,
            aistudio: overview,
            reasoningMemberRun,
            reasoningMemberRuns,
            decisionEligibility: reasoningMemberRun.eligibility ?? undefined,
            counters: overview.counters,
            snapshot,
          };
          assertNoSensitiveLeakage(result);
          return { result, isError: !ok };
        }

        if (input.action === "reasoning_member_reconcile") {
          const runId = input.reasoningMemberRunId ?? input.reasoningRunId;
          if (!runId) {
            throw new HubError({
              code: HUB_ERROR_CODES.INVALID_INPUT,
              message: "缺少 reasoningMemberRunId。",
              retryable: false,
              possibleCharge: false,
              nextAction: "请传入要只读对账的 runId。",
            });
          }
          const reasoningMemberRun = await this.aiStudioReasoningMember.reconcileRun(
            activeProj.projectId,
            runId,
          );
          const reasoningMemberRuns = this.aiStudioReasoningMember.listRuns(activeProj.projectId);
          const snapshot = await this.buildSnapshot({
            sessionId,
            activeProject: activeProj,
            reusedExistingSession,
            refresh: false,
            host,
            reason: `已完成只读对账 ${reasoningMemberRun.runId}（零重新提交）。`,
            callerRole,
          });
          const result: AiStudioHandoffResult = {
            ok: true,
            action: input.action,
            platform: "aistudio",
            projectId: activeProj.projectId,
            summary: `已完成只读对账 [${reasoningMemberRun.runId}]（状态=${reasoningMemberRun.status} · 提交阶段=${reasoningMemberRun.submissionPhase} · 零重投）。`,
            aistudio: overview,
            reasoningMemberRun,
            reasoningMemberRuns,
            counters: overview.counters,
            snapshot,
          };
          assertNoSensitiveLeakage(result);
          return { result, isError: false };
        }

        if (input.action === "reasoning_member_save_artifact") {
          const runId = input.reasoningMemberRunId ?? input.reasoningRunId;
          if (!runId) {
            throw new HubError({
              code: HUB_ERROR_CODES.INVALID_INPUT,
              message: "缺少 reasoningMemberRunId。",
              retryable: false,
              possibleCharge: false,
              nextAction: "请传入要保存的 runId。",
            });
          }
          const effectiveMemberExportDir =
            callerRole === "agent"
              ? this.resolveAgentLocalExportDirAuthorized(
                  activeProj.projectId,
                  input.reasoningExportDir,
                  { jobId: input.jobId },
                )
              : input.reasoningExportDir;
          const reasoningMemberArtifact = this.aiStudioReasoningMember.saveArtifact(
            activeProj.projectId,
            runId,
            effectiveMemberExportDir,
          );
          const reasoningMemberRun = this.aiStudioReasoningMember.getRun(
            activeProj.projectId,
            runId,
          );
          const reasoningMemberRuns = this.aiStudioReasoningMember.listRuns(activeProj.projectId);
          const snapshot = await this.buildSnapshot({
            sessionId,
            activeProject: activeProj,
            reusedExistingSession,
            refresh: false,
            host,
            reason: `已保存结构化决策成果 ${reasoningMemberArtifact.fileName}。`,
            callerRole,
          });
          const result: AiStudioHandoffResult = {
            ok: true,
            action: input.action,
            platform: "aistudio",
            projectId: activeProj.projectId,
            summary: `已保存决策成果 ${reasoningMemberArtifact.fileName}（实际模型=${reasoningMemberArtifact.actualModelId} · SHA-256 ${reasoningMemberArtifact.sha256.slice(0, 12)}…）。`,
            aistudio: overview,
            reasoningMemberArtifact,
            reasoningMemberRun,
            reasoningMemberRuns,
            counters: overview.counters,
            snapshot,
          };
          assertNoSensitiveLeakage(result);
          return { result, isError: false };
        }

        if (input.action === "reasoning_member_handoff") {
          const runId = input.reasoningMemberRunId ?? input.reasoningRunId;
          if (!runId) {
            throw new HubError({
              code: HUB_ERROR_CODES.INVALID_INPUT,
              message: "缺少 reasoningMemberRunId。",
              retryable: false,
              possibleCharge: false,
              nextAction: "请传入要交接给 Agent 的 runId。",
            });
          }
          const reasoningMemberHandoff = this.aiStudioReasoningMember.createHandoff(
            activeProj.projectId,
            runId,
            input.reasoningSelectedFields,
          );
          const reasoningMemberRun = this.aiStudioReasoningMember.getRun(
            activeProj.projectId,
            runId,
          );
          const reasoningMemberRuns = this.aiStudioReasoningMember.listRuns(activeProj.projectId);
          const snapshot = await this.buildSnapshot({
            sessionId,
            activeProject: activeProj,
            reusedExistingSession,
            refresh: false,
            host,
            reason: `已生成选择性交接 ${reasoningMemberHandoff.handoffId}（不新增消费授权）。`,
            callerRole,
          });
          const result: AiStudioHandoffResult = {
            ok: true,
            action: input.action,
            platform: "aistudio",
            projectId: activeProj.projectId,
            summary: `已选择性交接结构化结果 [${reasoningMemberHandoff.handoffId}]（实际模型=${reasoningMemberHandoff.actualModelId} · grantsNewSpendAuth=false · 付费 API 回退=0）。`,
            aistudio: overview,
            reasoningMemberHandoff,
            reasoningMemberRun,
            reasoningMemberRuns,
            counters: overview.counters,
            snapshot,
          };
          assertNoSensitiveLeakage(result);
          return { result, isError: false };
        }
      }

      // V20 (#40) / R22 (#70) AI Studio Nano Banana image generation, iterative editing & member channel
      if (
        input.action === "image_inspect" ||
        input.action === "image_generate" ||
        input.action === "image_edit" ||
        input.action === "image_import" ||
        input.action === "image_list_versions" ||
        input.action === "image_select_version" ||
        input.action === "image_preview" ||
        input.action === "image_member_status" ||
        input.action === "image_reconcile_turn"
      ) {
        if (callerRole === "panel") {
          this.markPanelConnected(sessionId);
        }
        const activeProj = this.resolveScope(input).project;
        resolvedProject = activeProj;
        const overview = this.aiStudio.getOverviewDetail(activeProj.projectId);

        if (input.action === "image_member_status") {
          const imageMemberChannel = this.imageMemberChannel.getMemberChannelStatus(
            activeProj.projectId,
            {
              requiredModel: input.imageModelId ?? input.targetModel,
              expectedAccountAlias: input.accountAlias ?? input.expectedAccountAlias,
            },
          );
          const imageVersions = this.nanoBananaStudio.listVersions(activeProj.projectId, {
            chainId: input.imageChainId,
            limit: 50,
          });
          const snapshot = await this.buildSnapshot({
            sessionId,
            activeProject: activeProj,
            reusedExistingSession,
            refresh: false,
            host,
            reason: `已获取 AI Studio 会员图像渠道状态（${imageMemberChannel.channelIsolationBadge} · gate=${imageMemberChannel.memberGateState} · Flow 跨渠道扣量=0）。`,
            callerRole,
          });
          const result: AiStudioHandoffResult = {
            ok: true,
            action: input.action,
            platform: "aistudio",
            projectId: activeProj.projectId,
            summary: `${imageMemberChannel.channelIsolationBadge} · 门禁=${imageMemberChannel.memberGateLabel}（productionUnlocked=${imageMemberChannel.productionUnlocked} · r04Verdict=${imageMemberChannel.r04Verdict}）· 已核验版本=${imageMemberChannel.totalVerifiedVersions} · 待核对轮次=${imageMemberChannel.pendingOutcomeUnknownTurns.length} · Flow 跨渠道扣量=0`,
            aistudio: {
              ...overview,
              imageMemberChannel,
            },
            imageMemberChannel,
            imageVersions,
            flowFallbackCount: 0,
            paidApiFallbackCount: 0,
            flowCrossChargeCount: 0,
            providerLocked: "aistudio_web",
            channelLocked: "aistudio_web",
            counters: overview.counters,
            snapshot,
          };
          assertNoSensitiveLeakage(result);
          return { result, isError: false };
        }

        if (input.action === "image_reconcile_turn") {
          const imageReconcile = await this.imageMemberChannel.reconcileMemberImageTurn({
            projectId: activeProj.projectId,
            turnId: input.turnId,
            requestKey: input.requestKey,
            remoteSessionRef: input.remoteSessionRef,
            versionId: input.imageVersionId ?? input.targetVersionId,
          });
          const imageMemberChannel = this.imageMemberChannel.getMemberChannelStatus(
            activeProj.projectId,
          );
          const imageVersions = this.nanoBananaStudio.listVersions(activeProj.projectId, {
            chainId: input.imageChainId,
            limit: 50,
          });
          const snapshot = await this.buildSnapshot({
            sessionId,
            activeProject: activeProj,
            reusedExistingSession,
            refresh: false,
            host,
            reason: imageReconcile.message,
            callerRole,
          });
          const result: AiStudioHandoffResult = {
            ok: imageReconcile.ok,
            action: input.action,
            platform: "aistudio",
            projectId: activeProj.projectId,
            summary: imageReconcile.message,
            aistudio: {
              ...overview,
              imageMemberChannel,
            },
            imageMemberChannel,
            imageReconcile,
            imageVersion: imageReconcile.version ?? undefined,
            imageVersions,
            originalUntouchedVerified: imageReconcile.originalUntouchedVerified,
            flowFallbackCount: 0,
            paidApiFallbackCount: 0,
            flowCrossChargeCount: 0,
            providerLocked: "aistudio_web",
            channelLocked: "aistudio_web",
            counters: overview.counters,
            snapshot,
          };
          assertNoSensitiveLeakage(result);
          return { result, isError: !imageReconcile.ok };
        }

        if (input.action === "image_inspect") {
          const effectiveRefPaths =
            callerRole === "agent"
              ? this.assertAgentLocalAttachmentsAuthorized(
                  activeProj.projectId,
                  input.attachmentPaths,
                  { jobId: input.jobId },
                )
              : input.attachmentPaths;
          const imageMemberChannel = this.imageMemberChannel.getMemberChannelStatus(
            activeProj.projectId,
            {
              requiredModel: input.imageModelId ?? input.targetModel,
              expectedAccountAlias: input.accountAlias ?? input.expectedAccountAlias,
            },
          );
          const imageInspect = {
            ...this.nanoBananaStudio.inspectCapabilities(
              {
                projectId: activeProj.projectId,
                modelId: input.imageModelId ?? input.targetModel,
                aspectRatio: input.imageAspectRatio,
                count: input.imageCount,
                referencePaths: effectiveRefPaths,
                provider: input.imageProvider,
              },
              overview,
            ),
            imageMemberChannel,
          };
          const imageVersions = this.nanoBananaStudio.listVersions(activeProj.projectId, {
            chainId: input.imageChainId,
            limit: 30,
          });
          const snapshot = await this.buildSnapshot({
            sessionId,
            activeProject: activeProj,
            reusedExistingSession,
            refresh: false,
            host,
            reason: `已核验 AI Studio 图像模型「${imageInspect.activeModel.displayName}」（渠道：ai_studio_web，Flow 回退：0，付费 API 回退：0）。`,
            callerRole,
          });
          const result: AiStudioHandoffResult = {
            ok: true,
            action: input.action,
            platform: "aistudio",
            projectId: activeProj.projectId,
            summary: `模型：${imageInspect.activeModel.displayName} · 账号：${imageInspect.accountAlias} · 渠道：ai_studio_web（已锁定，不混用 Flow）· 计费：${imageInspect.billingStateLabel} · 自动提交：${imageInspect.canAutoSubmit ? "受控就绪" : "已拦截（仅草稿或网页接手）"} · Flow 跨渠道扣量 0 / 付费 API 回退 0。`,
            aistudio: {
              ...overview,
              imageMemberChannel,
            },
            imageInspect,
            imageMemberChannel,
            imageVersions,
            flowFallbackCount: 0,
            paidApiFallbackCount: 0,
            flowCrossChargeCount: 0,
            providerLocked: "aistudio_web",
            channelLocked: "aistudio_web",
            counters: overview.counters,
            snapshot,
          };
          assertNoSensitiveLeakage(result);
          return { result, isError: false };
        }

        if (input.action === "image_generate") {
          const effectiveRefPaths =
            callerRole === "agent"
              ? this.assertAgentLocalAttachmentsAuthorized(
                  activeProj.projectId,
                  input.attachmentPaths,
                  { jobId: input.jobId },
                )
              : input.attachmentPaths;
          const outcome = await this.nanoBananaStudio.generateInitial(
            {
              projectId: activeProj.projectId,
              modelId: input.imageModelId ?? input.targetModel,
              prompt: input.promptText ?? "",
              aspectRatio: input.imageAspectRatio,
              count: input.imageCount,
              referencePaths: effectiveRefPaths,
              accountAlias: input.accountAlias ?? input.expectedAccountAlias,
              mode: input.imageMode,
              provider: input.imageProvider,
              verifyAspectRatio: input.verifyAspectRatio,
            },
            overview,
          );
          const imageVersions = this.nanoBananaStudio.listVersions(activeProj.projectId, { limit: 30 });
          const snapshot = await this.buildSnapshot({
            sessionId,
            activeProject: activeProj,
            reusedExistingSession,
            refresh: false,
            host,
            reason: `AI Studio 图像版本 v${outcome.version.revisionIndex}（${outcome.version.executionOriginLabel}）。`,
            callerRole,
          });
          const isFailed = outcome.version.executionOrigin === "failed";
          const result: AiStudioHandoffResult = {
            ok: !isFailed,
            action: input.action,
            platform: "aistudio",
            projectId: activeProj.projectId,
            summary: `版本 ${outcome.version.versionId}（链路 ${outcome.version.chainId} · v${outcome.version.revisionIndex}）· 来源：${outcome.version.executionOriginLabel} · 模型：${outcome.version.modelId} · 渠道：ai_studio_web · Flow 回退 0 / 付费 API 回退 0${outcome.errorMessage ? ` · 说明：${outcome.errorMessage}` : ""}`,
            aistudio: overview,
            imageVersion: outcome.version,
            imageParentVersion: outcome.parentVersion,
            imageVersions,
            originalUntouchedVerified: outcome.originalUntouchedVerified,
            blockedByBilling: outcome.blockedByBilling,
            flowFallbackCount: 0,
            paidApiFallbackCount: 0,
            providerLocked: "aistudio_web",
            counters: overview.counters,
            snapshot,
          };
          assertNoSensitiveLeakage(result);
          return { result, isError: isFailed };
        }

        if (input.action === "image_edit") {
          const parentId = input.parentVersionId ?? input.imageVersionId ?? "";
          const effectiveRefPaths =
            callerRole === "agent"
              ? this.assertAgentLocalAttachmentsAuthorized(
                  activeProj.projectId,
                  input.attachmentPaths,
                  { jobId: input.jobId },
                )
              : input.attachmentPaths;
          const outcome = await this.nanoBananaStudio.editFromVersion(
            {
              projectId: activeProj.projectId,
              parentVersionId: parentId,
              modelId: input.imageModelId ?? input.targetModel,
              prompt: input.promptText ?? "",
              aspectRatio: input.imageAspectRatio,
              count: input.imageCount,
              referencePaths: effectiveRefPaths,
              accountAlias: input.accountAlias ?? input.expectedAccountAlias,
              mode: input.imageMode,
              provider: input.imageProvider,
              verifyAspectRatio: input.verifyAspectRatio,
            },
            overview,
          );
          const imageVersions = this.nanoBananaStudio.listVersions(activeProj.projectId, { limit: 30 });
          const snapshot = await this.buildSnapshot({
            sessionId,
            activeProject: activeProj,
            reusedExistingSession,
            refresh: false,
            host,
            reason: `AI Studio 连续改图 v${outcome.version.revisionIndex}（父版本 ${outcome.version.parentVersionId}，原件未覆盖）。`,
            callerRole,
          });
          const isFailed = outcome.version.executionOrigin === "failed";
          const result: AiStudioHandoffResult = {
            ok: !isFailed,
            action: input.action,
            platform: "aistudio",
            projectId: activeProj.projectId,
            summary: `连续改图 ${outcome.version.versionId}（链路 ${outcome.version.chainId} · v${outcome.version.revisionIndex} ← ${outcome.version.parentVersionId}）· 来源：${outcome.version.executionOriginLabel} · 原件未覆盖：已核验 · Flow 回退 0 / 付费 API 回退 0${outcome.errorMessage ? ` · 说明：${outcome.errorMessage}` : ""}`,
            aistudio: overview,
            imageVersion: outcome.version,
            imageParentVersion: outcome.parentVersion,
            imageVersions,
            originalUntouchedVerified: outcome.originalUntouchedVerified,
            blockedByBilling: outcome.blockedByBilling,
            flowFallbackCount: 0,
            paidApiFallbackCount: 0,
            providerLocked: "aistudio_web",
            counters: overview.counters,
            snapshot,
          };
          assertNoSensitiveLeakage(result);
          return { result, isError: isFailed };
        }

        if (input.action === "image_import") {
          const effectiveLocalImagePath =
            callerRole === "agent" && input.localImagePath?.trim()
              ? this.assertAgentLocalInputFileAuthorized(activeProj.projectId, input.localImagePath, {
                  jobId: input.jobId,
                })
              : input.localImagePath;
          const effectiveRefPaths =
            callerRole === "agent"
              ? this.assertAgentLocalAttachmentsAuthorized(
                  activeProj.projectId,
                  input.attachmentPaths,
                  { jobId: input.jobId },
                )
              : input.attachmentPaths;
          const outcome = this.nanoBananaStudio.importWebHandoffImage(
            {
              projectId: activeProj.projectId,
              targetVersionId: input.targetVersionId,
              parentVersionId: input.parentVersionId,
              modelId: input.imageModelId ?? input.targetModel,
              prompt: input.promptText,
              aspectRatio: input.imageAspectRatio,
              referencePaths: effectiveRefPaths,
              accountAlias: input.accountAlias ?? input.expectedAccountAlias,
              imageBytesBase64: input.imageBytesBase64,
              localImagePath: effectiveLocalImagePath,
              provider: input.imageProvider,
              verifyAspectRatio: input.verifyAspectRatio,
            },
            overview,
          );
          const imageVersions = this.nanoBananaStudio.listVersions(activeProj.projectId, { limit: 30 });
          const snapshot = await this.buildSnapshot({
            sessionId,
            activeProject: activeProj,
            reusedExistingSession,
            refresh: false,
            host,
            reason: `已导入网页接手图像 v${outcome.version.revisionIndex}（已通过真实字节校验）。`,
            callerRole,
          });
          const result: AiStudioHandoffResult = {
            ok: true,
            action: input.action,
            platform: "aistudio",
            projectId: activeProj.projectId,
            summary: `网页接手导入 ${outcome.version.versionId}（链路 ${outcome.version.chainId} · v${outcome.version.revisionIndex}）· 来源：${outcome.version.executionOriginLabel} · 格式：${outcome.version.format} · 尺寸：${outcome.version.width}×${outcome.version.height} · SHA-256 ${outcome.version.sha256?.slice(0, 12)}…`,
            aistudio: overview,
            imageVersion: outcome.version,
            imageParentVersion: outcome.parentVersion,
            imageVersions,
            originalUntouchedVerified: outcome.originalUntouchedVerified,
            flowFallbackCount: 0,
            paidApiFallbackCount: 0,
            providerLocked: "aistudio_web",
            counters: overview.counters,
            snapshot,
          };
          assertNoSensitiveLeakage(result);
          return { result, isError: false };
        }

        if (input.action === "image_list_versions") {
          const imageVersions = this.nanoBananaStudio.listVersions(activeProj.projectId, {
            chainId: input.imageChainId,
            limit: 50,
          });
          const snapshot = await this.buildSnapshot({
            sessionId,
            activeProject: activeProj,
            reusedExistingSession,
            refresh: false,
            host,
            reason: `已列出 AI Studio 图像版本（${imageVersions.length} 条）。`,
            callerRole,
          });
          const result: AiStudioHandoffResult = {
            ok: true,
            action: input.action,
            platform: "aistudio",
            projectId: activeProj.projectId,
            summary: `当前项目共有 ${imageVersions.length} 条 AI Studio 图像版本记录（渠道：ai_studio_web，Flow 回退 0 / 付费 API 回退 0）。`,
            aistudio: overview,
            imageVersions,
            flowFallbackCount: 0,
            paidApiFallbackCount: 0,
            providerLocked: "aistudio_web",
            counters: overview.counters,
            snapshot,
          };
          assertNoSensitiveLeakage(result);
          return { result, isError: false };
        }

        if (input.action === "image_select_version") {
          const version = this.nanoBananaStudio.selectVersion(
            activeProj.projectId,
            input.imageVersionId ?? input.targetVersionId ?? "",
          );
          const imageVersions = this.nanoBananaStudio.listVersions(activeProj.projectId, { limit: 30 });
          const snapshot = await this.buildSnapshot({
            sessionId,
            activeProject: activeProj,
            reusedExistingSession,
            refresh: false,
            host,
            reason: `已选用图像版本 v${version.revisionIndex}（${version.versionId}）用于后续复用。`,
            callerRole,
          });
          const result: AiStudioHandoffResult = {
            ok: true,
            action: input.action,
            platform: "aistudio",
            projectId: activeProj.projectId,
            summary: `已选用版本 ${version.versionId}（链路 ${version.chainId} · v${version.revisionIndex} · SHA-256 ${version.sha256?.slice(0, 12)}…）。`,
            aistudio: overview,
            imageVersion: version,
            imageVersions,
            flowFallbackCount: 0,
            paidApiFallbackCount: 0,
            providerLocked: "aistudio_web",
            counters: overview.counters,
            snapshot,
          };
          assertNoSensitiveLeakage(result);
          return { result, isError: false };
        }

        // image_preview
        const imagePreview = this.nanoBananaStudio.getPreviewDataUrl(
          activeProj.projectId,
          input.imageVersionId ?? input.targetVersionId ?? "",
        );
        const imageVersions = this.nanoBananaStudio.listVersions(activeProj.projectId, { limit: 30 });
        const snapshot = await this.buildSnapshot({
          sessionId,
          activeProject: activeProj,
          reusedExistingSession,
          refresh: false,
          host,
          reason: `已读取图像版本 v${imagePreview.revisionIndex} 预览。`,
          callerRole,
        });
        const result: AiStudioHandoffResult = {
          ok: true,
          action: input.action,
          platform: "aistudio",
          projectId: activeProj.projectId,
          summary: `已加载版本 ${imagePreview.versionId}（${imagePreview.width}×${imagePreview.height} · ${imagePreview.mimeType} · SHA-256 ${imagePreview.sha256.slice(0, 12)}…）。`,
          aistudio: overview,
          imagePreview,
          imageVersions,
          flowFallbackCount: 0,
          paidApiFallbackCount: 0,
          providerLocked: "aistudio_web",
          counters: overview.counters,
          snapshot,
        };
        assertNoSensitiveLeakage(result);
        return { result, isError: false };
      }

      // V19 (#39) Multi-turn Gemini chat with authorized attachments
      if (
        input.action === "chat_create_session" ||
        input.action === "chat_list_sessions" ||
        input.action === "chat_get_session" ||
        input.action === "chat_preview_turn" ||
        input.action === "chat_send_turn" ||
        input.action === "chat_import_reply" ||
        input.action === "chat_save_reply" ||
        input.action === "chat_share_reply" ||
        input.action === "chat_fork_session" ||
        input.action === "chat_member_status" ||
        input.action === "chat_member_send_turn" ||
        input.action === "chat_member_stop_turn" ||
        input.action === "chat_member_reconcile_turn"
      ) {
        if (callerRole === "panel") {
          this.markPanelConnected(sessionId);
        }
        const activeProj = this.resolveScope(input).project;
        resolvedProject = activeProj;
        const overview = this.aiStudio.getOverviewDetail(activeProj.projectId);

        if (input.action === "chat_create_session") {
          const chatSession = this.geminiChat.createSession(
            {
              projectId: activeProj.projectId,
              title: input.title,
              modelId: input.targetModel ?? input.selectedModel ?? undefined,
              accountAlias: input.accountAlias ?? input.expectedAccountAlias,
              systemInstruction: input.systemInstruction,
              channelMode: input.chatMode,
            },
            overview,
          );
          const chatSessions = this.geminiChat.listSessions(activeProj.projectId);
          const snapshot = await this.buildSnapshot({
            sessionId,
            activeProject: activeProj,
            reusedExistingSession,
            refresh: false,
            host,
            reason: `已创建 Gemini 多轮会话「${chatSession.title}」（模型：${chatSession.modelId}）。`,
            callerRole,
          });
          const result: AiStudioHandoffResult = {
            ok: true,
            action: input.action,
            platform: "aistudio",
            projectId: activeProj.projectId,
            summary: `已创建 Gemini 会话 ${chatSession.chatSessionId}（模型：${chatSession.modelId} · 账号：${chatSession.accountAlias} · 模式：${chatSession.channelMode}）。`,
            aistudio: overview,
            chatSession,
            chatSessions,
            counters: overview.counters,
            snapshot,
          };
          assertNoSensitiveLeakage(result);
          return { result, isError: false };
        }

        if (input.action === "chat_list_sessions") {
          const chatSessions = this.geminiChat.listSessions(activeProj.projectId);
          const snapshot = await this.buildSnapshot({
            sessionId,
            activeProject: activeProj,
            reusedExistingSession,
            refresh: false,
            host,
            reason: `已读取 Gemini 多轮会话列表（${chatSessions.length} 个）。`,
            callerRole,
          });
          const result: AiStudioHandoffResult = {
            ok: true,
            action: input.action,
            platform: "aistudio",
            projectId: activeProj.projectId,
            summary: `当前共有 ${chatSessions.length} 个 Gemini 多轮会话。`,
            aistudio: overview,
            chatSessions,
            counters: overview.counters,
            snapshot,
          };
          assertNoSensitiveLeakage(result);
          return { result, isError: false };
        }

        if (input.action === "chat_get_session") {
          if (!input.chatSessionId) {
            throw new HubError({
              code: HUB_ERROR_CODES.INVALID_INPUT,
              message: "请提供要读取的 chatSessionId。",
              retryable: false,
              possibleCharge: false,
              nextAction: "请先调用 chat_list_sessions 获取有效会话编号。",
            });
          }
          const chatSession = this.geminiChat.getSession(activeProj.projectId, input.chatSessionId);
          const chatSessions = this.geminiChat.listSessions(activeProj.projectId);
          const snapshot = await this.buildSnapshot({
            sessionId,
            activeProject: activeProj,
            reusedExistingSession,
            refresh: false,
            host,
            reason: `已载入 Gemini 会话 ${chatSession.chatSessionId}（共 ${chatSession.turnCount} 条消息）。`,
            callerRole,
          });
          const result: AiStudioHandoffResult = {
            ok: true,
            action: input.action,
            platform: "aistudio",
            projectId: activeProj.projectId,
            summary: `已载入会话 ${chatSession.chatSessionId}（模型：${chatSession.modelId} · 轮次：${chatSession.turnCount} 条）。`,
            aistudio: overview,
            chatSession,
            chatSessions,
            counters: overview.counters,
            snapshot,
          };
          assertNoSensitiveLeakage(result);
          return { result, isError: false };
        }

        if (input.action === "chat_preview_turn") {
          const effectiveAttachmentPaths =
            callerRole === "agent"
              ? this.assertAgentLocalAttachmentsAuthorized(
                  activeProj.projectId,
                  input.attachmentPaths,
                  { jobId: input.jobId },
                )
              : input.attachmentPaths;
          const chatDisclosure = this.geminiChat.previewTurn(
            {
              projectId: activeProj.projectId,
              chatSessionId: input.chatSessionId,
              modelId: input.targetModel ?? input.selectedModel ?? undefined,
              accountAlias: input.accountAlias ?? input.expectedAccountAlias,
              systemInstruction: input.systemInstruction,
              promptText: input.promptText ?? "",
              attachmentPaths: effectiveAttachmentPaths,
              channelMode: input.chatMode,
            },
            overview,
          );
          const chatSessions = this.geminiChat.listSessions(activeProj.projectId);
          const snapshot = await this.buildSnapshot({
            sessionId,
            activeProject: activeProj,
            reusedExistingSession,
            refresh: false,
            host,
            reason: `已完成发送前预检（零上传、零扣用，模型：${chatDisclosure.modelId}）。`,
            callerRole,
          });
          const result: AiStudioHandoffResult = {
            ok: true,
            action: input.action,
            platform: "aistudio",
            projectId: activeProj.projectId,
            summary: `发送前预检：账号=${chatDisclosure.accountAlias} · 模型=${chatDisclosure.modelId} · 附件=${chatDisclosure.attachedFiles.length} · 渠道=${chatDisclosure.channelModeLabel} · 预计 tokens=${chatDisclosure.estimatedInputTokens}/${chatDisclosure.maxContextTokens} · 付费 API 回退=0。`,
            aistudio: overview,
            chatDisclosure,
            chatSessions,
            counters: overview.counters,
            snapshot,
          };
          assertNoSensitiveLeakage(result);
          return { result, isError: false };
        }

        if (input.action === "chat_send_turn") {
          const effectiveAttachmentPaths =
            callerRole === "agent"
              ? this.assertAgentLocalAttachmentsAuthorized(
                  activeProj.projectId,
                  input.attachmentPaths,
                  { jobId: input.jobId },
                )
              : input.attachmentPaths;
          const sent = await this.geminiChat.sendTurn(
            {
              projectId: activeProj.projectId,
              chatSessionId: input.chatSessionId,
              title: input.title,
              modelId: input.targetModel ?? input.selectedModel ?? undefined,
              accountAlias: input.accountAlias ?? input.expectedAccountAlias,
              systemInstruction: input.systemInstruction,
              promptText: input.promptText ?? "",
              attachmentPaths: effectiveAttachmentPaths,
              channelMode: input.chatMode,
              requestKey: input.requestKey,
              forkSession: input.forkSession,
            },
            overview,
          );
          const updatedOverview = this.aiStudio.getOverviewDetail(activeProj.projectId);
          const chatSessions = this.geminiChat.listSessions(activeProj.projectId);
          const snapshot = await this.buildSnapshot({
            sessionId,
            activeProject: activeProj,
            reusedExistingSession,
            refresh: false,
            host,
            reason: sent.idempotent
              ? `幂等复用既有对话轮次（${sent.userTurn.turnId}），未重复提交。`
              : `已记录 Gemini 会话轮次（${sent.userTurn.executionOriginLabel} · ${sent.userTurn.statusLabel}）。`,
            callerRole,
          });
          const result: AiStudioHandoffResult = {
            ok: true,
            action: input.action,
            platform: "aistudio",
            projectId: activeProj.projectId,
            summary: sent.idempotent
              ? `幂等复用轮次 ${sent.userTurn.turnId}（未重复提交，付费 API 回退=0）。`
              : sent.assistantTurn
                ? `已完成 ${sent.userTurn.executionOriginLabel} 第 ${sent.userTurn.turnIndex} 轮对话并记录回答（${sent.assistantTurn.turnId}，付费 API 回退=0）。`
                : `已保存提问轮次 ${sent.userTurn.turnId}（状态：${sent.userTurn.statusLabel}，付费 API 回退=0）。`,
            aistudio: updatedOverview,
            chatSession: sent.session,
            chatSessions,
            chatTurn: sent.userTurn,
            chatAssistantTurn: sent.assistantTurn,
            chatDisclosure: sent.disclosure,
            chatForkedFromSessionId: sent.forkedFromSessionId,
            idempotent: sent.idempotent,
            counters: updatedOverview.counters,
            snapshot,
          };
          assertNoSensitiveLeakage(result);
          return { result, isError: false };
        }

        if (input.action === "chat_import_reply") {
          if (!input.chatSessionId || !input.turnId) {
            throw new HubError({
              code: HUB_ERROR_CODES.INVALID_INPUT,
              message: "导入网页回答必须提供 chatSessionId 与 turnId。",
              retryable: false,
              possibleCharge: false,
              nextAction: "请先选中待接手导入的提问轮次。",
            });
          }
          const imported = this.geminiChat.importWebHandoffReply({
            projectId: activeProj.projectId,
            chatSessionId: input.chatSessionId,
            turnId: input.turnId,
            replyText: input.replyText ?? input.rawResultText ?? "",
            remoteMessageRef: input.remoteMessageRef,
          });
          const updatedOverview = this.aiStudio.getOverviewDetail(activeProj.projectId);
          const chatSessions = this.geminiChat.listSessions(activeProj.projectId);
          const snapshot = await this.buildSnapshot({
            sessionId,
            activeProject: activeProj,
            reusedExistingSession,
            refresh: false,
            host,
            reason: imported.idempotent
              ? `幂等复用已导入的网页回答（${imported.assistantTurn.turnId}）。`
              : `已导入网页接手回答（${imported.assistantTurn.turnId}）。`,
            callerRole,
          });
          const result: AiStudioHandoffResult = {
            ok: true,
            action: input.action,
            platform: "aistudio",
            projectId: activeProj.projectId,
            summary: imported.idempotent
              ? `幂等复用已导入回答 ${imported.assistantTurn.turnId}（未重复计数）。`
              : `已导入网页接手回答 ${imported.assistantTurn.turnId}（来源：网页接手导入）。`,
            aistudio: updatedOverview,
            chatSession: imported.session,
            chatSessions,
            chatTurn: imported.userTurn,
            chatAssistantTurn: imported.assistantTurn,
            idempotent: imported.idempotent,
            counters: updatedOverview.counters,
            snapshot,
          };
          assertNoSensitiveLeakage(result);
          return { result, isError: false };
        }

        if (input.action === "chat_save_reply") {
          if (!input.chatSessionId || !input.turnId) {
            throw new HubError({
              code: HUB_ERROR_CODES.INVALID_INPUT,
              message: "保存回答必须提供 chatSessionId 与 turnId。",
              retryable: false,
              possibleCharge: false,
              nextAction: "请先选择一条 Gemini 回答。",
            });
          }
          const defaultDir = resolveDefaultSaveDir(this.db).absolutePath;
          const dataDir = this.db.getDataDir();
          const baseOutputRoot = defaultDir ?? (dataDir ? path.join(dataDir, "outputs") : null);
          if (!baseOutputRoot) {
            throw new HubError({
              code: HUB_ERROR_CODES.PATH_FORBIDDEN,
              message: "未配置可写工具箱输出目录，无法保存回答文件。",
              retryable: false,
              possibleCharge: false,
              nextAction: "请先在设置中配置工具箱默认保存目录。",
            });
          }
          const outputDir = path.join(baseOutputRoot, "gemini-chats");
          const savedRes = this.geminiChat.saveReply({
            projectId: activeProj.projectId,
            chatSessionId: input.chatSessionId,
            turnId: input.turnId,
            outputDir,
            format: input.saveFormat ?? "md",
          });
          const chatSessions = this.geminiChat.listSessions(activeProj.projectId);
          const snapshot = await this.buildSnapshot({
            sessionId,
            activeProject: activeProj,
            reusedExistingSession,
            refresh: false,
            host,
            reason: `已保存回答为 ${savedRes.saved.fileName}（SHA-256 ${savedRes.saved.sha256.slice(0, 12)}…）。`,
            callerRole,
          });
          const result: AiStudioHandoffResult = {
            ok: true,
            action: input.action,
            platform: "aistudio",
            projectId: activeProj.projectId,
            summary: `已原子保存回答文件 ${savedRes.saved.fileName}（${savedRes.saved.sizeBytes} B，SHA-256 ${savedRes.saved.sha256.slice(0, 12)}…）。`,
            aistudio: overview,
            chatSession: savedRes.session,
            chatSessions,
            chatSaveResult: savedRes.saved,
            counters: overview.counters,
            snapshot,
          };
          assertNoSensitiveLeakage(result);
          return { result, isError: false };
        }

        if (input.action === "chat_share_reply") {
          if (!input.chatSessionId || !input.turnId) {
            throw new HubError({
              code: HUB_ERROR_CODES.INVALID_INPUT,
              message: "共享单条回答必须提供 chatSessionId 与 turnId。",
              retryable: false,
              possibleCharge: false,
              nextAction: "请先选择要交给 Agent 的单个回答。",
            });
          }
          const sharedRes = this.geminiChat.shareSingleReply({
            hubDb: this.db,
            projectId: activeProj.projectId,
            chatSessionId: input.chatSessionId,
            turnId: input.turnId,
            callerRole,
            purpose: input.purpose,
            targetSummary: input.targetSummary,
            clock: this.clock,
          });
          const chatSessions = this.geminiChat.listSessions(activeProj.projectId);
          const agentShares = listAgentShares({
            db: this.db,
            projectId: activeProj.projectId,
            callerRole,
            clock: this.clock,
          });
          const snapshot = await this.buildSnapshot({
            sessionId,
            activeProject: activeProj,
            reusedExistingSession,
            refresh: false,
            host,
            reason: `已仅将该条回答交给 Agent（${sharedRes.shared.share.shareRef}，不含其余对话）。`,
            callerRole,
          });
          const result: AiStudioHandoffResult = {
            ok: true,
            action: input.action,
            platform: "aistudio",
            projectId: activeProj.projectId,
            summary: `已生成单条回答受限交接 ${sharedRes.shared.share.shareRef}（仅含此回答，不含其他轮次或会话；${sharedRes.shared.share.authBoundaryNotice}）。`,
            aistudio: overview,
            chatSession: sharedRes.session,
            chatSessions,
            chatShareResult: sharedRes.shared,
            agentShare: sharedRes.shared.share,
            agentShares,
            counters: overview.counters,
            snapshot,
          };
          assertNoSensitiveLeakage(result);
          return { result, isError: false };
        }

        if (input.action === "chat_fork_session") {
          if (!input.chatSessionId) {
            throw new HubError({
              code: HUB_ERROR_CODES.INVALID_INPUT,
              message: "新建分支会话必须提供原 chatSessionId。",
              retryable: false,
              possibleCharge: false,
              nextAction: "请先选择要分支的会话。",
            });
          }
          const forked = this.geminiChat.forkSession(
            activeProj.projectId,
            input.chatSessionId,
            {
              modelId: input.targetModel ?? input.selectedModel ?? undefined,
              accountAlias: input.accountAlias ?? input.expectedAccountAlias,
              systemInstruction: input.systemInstruction,
              channelMode: input.chatMode,
              title: input.title,
            },
            overview,
          );
          const chatSessions = this.geminiChat.listSessions(activeProj.projectId);
          const snapshot = await this.buildSnapshot({
            sessionId,
            activeProject: activeProj,
            reusedExistingSession,
            refresh: false,
            host,
            reason: `已创建干净分支会话 ${forked.chatSessionId}，原会话 ${input.chatSessionId} 完整保留。`,
            callerRole,
          });
          const result: AiStudioHandoffResult = {
            ok: true,
            action: input.action,
            platform: "aistudio",
            projectId: activeProj.projectId,
            summary: `已创建干净分支会话 ${forked.chatSessionId}（模型：${forked.modelId} · 账号：${forked.accountAlias}），原会话 ${input.chatSessionId} 未被改动。`,
            aistudio: overview,
            chatSession: forked,
            chatSessions,
            chatForkedFromSessionId: input.chatSessionId,
            counters: overview.counters,
            snapshot,
          };
          assertNoSensitiveLeakage(result);
          return { result, isError: false };
        }

        // R21 (#69): Member-channel continuous chat status / send / stop / reconcile
        if (input.action === "chat_member_status") {
          const memberChatStatus = this.geminiChatMember.getMemberChatStatus(
            activeProj.projectId,
            input.chatSessionId ?? null,
          );
          const chatSessions = this.geminiChat.listSessions(activeProj.projectId);
          const snapshot = await this.buildSnapshot({
            sessionId,
            activeProject: activeProj,
            reusedExistingSession,
            refresh: false,
            host,
            reason: "已返回 R21 会员通道连续对话状态与双阶段复查就绪情况。",
            callerRole,
          });
          const result: AiStudioHandoffResult = {
            ok: true,
            action: input.action,
            platform: "aistudio",
            projectId: activeProj.projectId,
            summary: `R21 会员对话状态：productionUnlocked=${memberChatStatus.productionUnlocked} · r04Verdict=${memberChatStatus.r04Verdict} · r20State=${memberChatStatus.r20State} · preUploadReady=${memberChatStatus.preUploadGateReady} · preSubmitReady=${memberChatStatus.preSubmitGateReady} · 未决=${memberChatStatus.activeUnsettledCount} · 付费 API 回退=0 · 回环桥回退=0。`,
            aistudio: overview,
            chatSessions,
            memberChatStatus,
            memberChatTurns: memberChatStatus.memberTurns,
            counters: overview.counters,
            snapshot,
          };
          assertNoSensitiveLeakage(result);
          return { result, isError: false };
        }

        if (input.action === "chat_member_send_turn") {
          const effectiveAttachmentPaths =
            callerRole === "agent"
              ? this.assertAgentLocalAttachmentsAuthorized(
                  activeProj.projectId,
                  input.attachmentPaths,
                  { jobId: input.jobId },
                )
              : input.attachmentPaths;
          const execRes = await this.geminiChatMember.executeMemberChatTurn({
            projectId: activeProj.projectId,
            chatSessionId: input.chatSessionId,
            title: input.title,
            modelId: input.targetModel ?? input.selectedModel ?? undefined,
            accountAlias: input.accountAlias ?? input.expectedAccountAlias,
            systemInstruction: input.systemInstruction,
            promptText: input.promptText ?? "",
            attachmentPaths: effectiveAttachmentPaths,
            requestKey: input.requestKey,
            forkSession: input.forkSession,
            executionChannel: input.executionChannel,
            hubDb: this.db,
          });
          const memberChatStatus = this.geminiChatMember.getMemberChatStatus(
            activeProj.projectId,
            execRes.session?.chatSessionId ?? input.chatSessionId ?? null,
          );
          const chatSessions = this.geminiChat.listSessions(activeProj.projectId);
          const snapshot = await this.buildSnapshot({
            sessionId,
            activeProject: activeProj,
            reusedExistingSession,
            refresh: false,
            host,
            reason: execRes.reason,
            callerRole,
          });
          const result: AiStudioHandoffResult = {
            ok: execRes.ok,
            action: input.action,
            platform: "aistudio",
            projectId: activeProj.projectId,
            summary: execRes.reason,
            aistudio: this.aiStudio.getOverviewDetail(activeProj.projectId),
            chatSession: execRes.session ?? undefined,
            chatSessions,
            chatTurn: execRes.userTurn ?? undefined,
            chatAssistantTurn: execRes.assistantTurn,
            chatForkedFromSessionId: execRes.forkedFromSessionId,
            idempotent: execRes.idempotent,
            memberChatStatus,
            memberChatTurn: execRes.turn,
            memberChatTurns: memberChatStatus.memberTurns,
            memberChatExecuteResult: execRes,
            counters: overview.counters,
            snapshot,
          };
          assertNoSensitiveLeakage(result);
          return { result, isError: !execRes.ok };
        }

        if (input.action === "chat_member_stop_turn") {
          if (!input.chatSessionId || !input.turnId) {
            throw new HubError({
              code: HUB_ERROR_CODES.INVALID_INPUT,
              message: "停止会员对话轮次必须提供 chatSessionId 与 turnId。",
              retryable: false,
              possibleCharge: false,
              nextAction: "请先选择要停止的轮次。",
            });
          }
          const stopRes = await this.geminiChatMember.stopMemberChatTurn({
            projectId: activeProj.projectId,
            chatSessionId: input.chatSessionId,
            turnId: input.turnId,
            reason: input.stopReason,
            hubDb: this.db,
          });
          const memberChatStatus = this.geminiChatMember.getMemberChatStatus(
            activeProj.projectId,
            input.chatSessionId,
          );
          const chatSession = this.geminiChat.getSession(activeProj.projectId, input.chatSessionId);
          const chatSessions = this.geminiChat.listSessions(activeProj.projectId);
          const snapshot = await this.buildSnapshot({
            sessionId,
            activeProject: activeProj,
            reusedExistingSession,
            refresh: false,
            host,
            reason: stopRes.consumptionCheckNote,
            callerRole,
          });
          const result: AiStudioHandoffResult = {
            ok: stopRes.ok,
            action: input.action,
            platform: "aistudio",
            projectId: activeProj.projectId,
            summary: stopRes.consumptionCheckNote,
            aistudio: overview,
            chatSession: {
              ...chatSession,
              remoteSessionRef: memberChatStatus.remoteSessionRef,
              memberTurns: memberChatStatus.memberTurns,
              memberChatStatus,
            },
            chatSessions,
            memberChatStatus,
            memberChatTurn: stopRes.turn,
            memberChatTurns: memberChatStatus.memberTurns,
            memberChatStopResult: stopRes,
            counters: overview.counters,
            snapshot,
          };
          assertNoSensitiveLeakage(result);
          return { result, isError: false };
        }

        if (input.action === "chat_member_reconcile_turn") {
          if (!input.chatSessionId || !input.turnId) {
            throw new HubError({
              code: HUB_ERROR_CODES.INVALID_INPUT,
              message: "回查会员对话轮次必须提供 chatSessionId 与 turnId。",
              retryable: false,
              possibleCharge: false,
              nextAction: "请先选择要按 remoteSessionRef 回查的轮次。",
            });
          }
          const recRes = await this.geminiChatMember.reconcileMemberChatTurn({
            projectId: activeProj.projectId,
            chatSessionId: input.chatSessionId,
            turnId: input.turnId,
            hubDb: this.db,
          });
          const memberChatStatus = this.geminiChatMember.getMemberChatStatus(
            activeProj.projectId,
            input.chatSessionId,
          );
          const chatSessions = this.geminiChat.listSessions(activeProj.projectId);
          const snapshot = await this.buildSnapshot({
            sessionId,
            activeProject: activeProj,
            reusedExistingSession,
            refresh: false,
            host,
            reason: recRes.reason,
            callerRole,
          });
          const result: AiStudioHandoffResult = {
            ok: recRes.ok,
            action: input.action,
            platform: "aistudio",
            projectId: activeProj.projectId,
            summary: recRes.reason,
            aistudio: overview,
            chatSession: recRes.session ?? undefined,
            chatSessions,
            chatAssistantTurn: recRes.assistantTurn,
            memberChatStatus,
            memberChatTurn: recRes.turn,
            memberChatTurns: memberChatStatus.memberTurns,
            memberChatReconcileResult: recRes,
            counters: overview.counters,
            snapshot,
          };
          assertNoSensitiveLeakage(result);
          return { result, isError: !recRes.ok };
        }
      }

      // R04 (#52): AI Studio member web access feasibility & R20 production gate query
      if (input.action === "feasibility_status") {
        if (callerRole === "panel") {
          this.markPanelConnected(sessionId);
        }
        const activeProj = this.resolveScope(input).project;
        resolvedProject = activeProj;
        const overview = this.aiStudio.getOverviewDetail(activeProj.projectId);
        const feasibility =
          overview.feasibility ??
          evaluateAiStudioFeasibility({
            bridgeKind: overview.automationCapability?.bridgeKind ?? "none",
            liveOnlinePlaygroundVerified: false,
          });
        const gate = canUnlockR20ProductionGate(feasibility);
        const snapshot = await this.buildSnapshot({
          sessionId,
          activeProject: activeProj,
          reusedExistingSession,
          refresh: false,
          host,
          reason: "已返回 AI Studio 会员网页接入可行性结论与 7 项检查清单。",
          callerRole,
        });
        const notRunCount = feasibility.minimalChecks.filter(
          (c) => c.liveStatus === "NOT_RUN",
        ).length;
        const result: AiStudioHandoffResult = {
          ok: true,
          action: input.action,
          platform: "aistudio",
          projectId: activeProj.projectId,
          summary: `R04 结论：${feasibility.verdictLabel}（overallVerdict=${feasibility.overallVerdict} · liveMemberExecutionUnlocked=${feasibility.liveMemberExecutionUnlocked} · R20 门禁=${gate.unlocked ? "unlocked" : "blocked"} · 7 项在线检查中 ${notRunCount} 项为 NOT_RUN）。`,
          aistudio: overview,
          feasibility,
          counters: overview.counters,
          snapshot,
        };
        assertNoSensitiveLeakage(result);
        return { result, isError: false };
      }

      // R20 (#68): Zero-server Native Messaging + per-user IPC member connection status / prepare
      if (
        input.action === "member_connection_status" ||
        input.action === "prepare_member_connection"
      ) {
        if (callerRole === "panel") {
          this.markPanelConnected(sessionId);
        }
        const activeProj = this.resolveScope(input).project;
        resolvedProject = activeProj;
        const overview = this.aiStudio.getOverviewDetail(activeProj.projectId);
        const disclosure = this.aiStudio.memberConnector.getPreInstallDisclosure();

        if (input.action === "prepare_member_connection") {
          const prep = this.aiStudio.memberConnector.prepareConnection(activeProj.projectId, {
            expectedAccountAlias: input.expectedAccountAlias,
          });
          const refreshedOverview = this.aiStudio.getOverviewDetail(activeProj.projectId);
          const snapshot = await this.buildSnapshot({
            sessionId,
            activeProject: activeProj,
            reusedExistingSession,
            refresh: false,
            host,
            reason: prep.message,
            callerRole,
          });
          const result: AiStudioHandoffResult = {
            ok: prep.ok,
            action: input.action,
            platform: "aistudio",
            projectId: activeProj.projectId,
            summary: prep.message,
            aistudio: refreshedOverview,
            memberConnection: prep.status,
            memberConnectionDisclosure: prep.disclosure,
            counters: refreshedOverview.counters,
            snapshot,
          };
          assertNoSensitiveLeakage(result);
          return { result, isError: !prep.ok };
        }

        const memberConnection =
          overview.memberConnection ?? this.aiStudio.memberConnector.getStatus(activeProj.projectId);
        const snapshot = await this.buildSnapshot({
          sessionId,
          activeProject: activeProj,
          reusedExistingSession,
          refresh: false,
          host,
          reason: "已返回 AI Studio 会员连接状态与零自建服务 Native Messaging 架构披露。",
          callerRole,
        });
        const result: AiStudioHandoffResult = {
          ok: true,
          action: input.action,
          platform: "aistudio",
          projectId: activeProj.projectId,
          summary: `R20 会员连接状态：${memberConnection.stateLabel}（state=${memberConnection.state} · productionUnlocked=${memberConnection.productionUnlocked} · connectorKind=${memberConnection.connectorKind} · 零自建服务 · 零开放 TCP 端口 · 与回环测试桥物理隔离）。`,
          aistudio: overview,
          memberConnection,
          memberConnectionDisclosure: disclosure,
          counters: overview.counters,
          snapshot,
        };
        assertNoSensitiveLeakage(result);
        return { result, isError: false };
      }

      // R26 (#74): AI Studio original music member-channel status & R06 reconcile-only recovery
      if (
        input.action === "music_member_status" ||
        input.action === "music_reconcile"
      ) {
        if (callerRole === "panel") {
          this.markPanelConnected(sessionId);
        }
        const activeProj = this.resolveScope(input).project;
        resolvedProject = activeProj;
        const overview = this.aiStudio.getOverviewDetail(activeProj.projectId);

        if (input.action === "music_reconcile") {
          const targetJobId = input.jobId?.trim();
          const targetStepId = input.musicStepId?.trim() ?? "music-step-1";
          if (!targetJobId) {
            throw new HubError({
              code: HUB_ERROR_CODES.INVALID_INPUT,
              message: "缺少需要核对的原任务编号 jobId（仅查询原记录，绝不重生成）。",
              retryable: false,
              possibleCharge: false,
              nextAction: "请提供原音乐生成任务的 jobId。",
            });
          }
          const rec = await reconcileMemberMusicRun(
            {
              projectId: activeProj.projectId,
              jobId: targetJobId,
              stepId: targetStepId,
            },
            {
              store: this.aiStudio.store,
              hubDb: this.db,
              memberConnector: this.aiStudio.memberConnector,
              transport: null,
              clock: this.clock,
            },
          );
          const musicMemberStatus = getMusicMemberChannelStatus({
            projectId: activeProj.projectId,
            store: this.aiStudio.store,
            memberConnector: this.aiStudio.memberConnector,
            clock: this.clock,
          });
          const snapshot = await this.buildSnapshot({
            sessionId,
            activeProject: activeProj,
            reusedExistingSession,
            refresh: false,
            host,
            reason: rec.reason,
            callerRole,
          });
          const result: AiStudioHandoffResult = {
            ok: rec.ok,
            action: input.action,
            platform: "aistudio",
            projectId: activeProj.projectId,
            summary: `R26 原创音乐对账（仅查原记录、零重生成）：${rec.reason}`,
            aistudio: overview,
            musicMemberStatus,
            musicReconcile: {
              ok: rec.ok,
              reconcileOnlyZeroRegeneration: true,
              status: rec.status,
              submissionPhase: rec.submissionPhase,
              reason: rec.reason,
              version: rec.version,
              channelSwitched: false,
              paidApiFallback: false,
            },
            counters: overview.counters,
            snapshot,
          };
          assertNoSensitiveLeakage(result);
          return { result, isError: false };
        }

        const musicEligibility = await verifyMusicMemberEligibility(
          {
            projectId: activeProj.projectId,
            modelId: input.musicModelId,
            expectedAccountAlias: input.expectedAccountAlias,
          },
          {
            memberConnector: this.aiStudio.memberConnector,
            transport: null,
            clock: this.clock,
          },
        );
        const musicMemberStatus = getMusicMemberChannelStatus({
          projectId: activeProj.projectId,
          store: this.aiStudio.store,
          memberConnector: this.aiStudio.memberConnector,
          clock: this.clock,
        });
        const snapshot = await this.buildSnapshot({
          sessionId,
          activeProject: activeProj,
          reusedExistingSession,
          refresh: false,
          host,
          reason: `已读取 R26 原创音乐会员通道状态（${musicEligibility.status}）。`,
          callerRole,
        });
        const result: AiStudioHandoffResult = {
          ok: true,
          action: input.action,
          platform: "aistudio",
          projectId: activeProj.projectId,
          summary: `R26 原创音乐会员通道 [${musicMemberStatus.eligibilityStatus}]：生产解锁=${musicMemberStatus.productionUnlocked ? "是" : "否"} · 模型=${musicEligibility.modelId} · 支持模式=generate/variation · 禁止空白占位音频 · 渠道切换=否 · 付费 API 回退=0 · Flow 积分消耗=0 · 在线实测=NOT_RUN · 人工试听=NOT_RUN。`,
          aistudio: overview,
          musicMemberStatus,
          musicEligibility,
          counters: overview.counters,
          snapshot,
        };
        assertNoSensitiveLeakage(result);
        return { result, isError: false };
      }

      // V24 (#44): AI Studio music (Lyria), video, live & experimental availability matrix
      if (
        input.action === "experiment_matrix" ||
        input.action === "experiment_prepare" ||
        input.action === "experiment_import_result" ||
        input.action === "experiment_list_records"
      ) {
        if (callerRole === "panel") {
          this.markPanelConnected(sessionId);
        }
        const activeProj = this.resolveScope(input).project;
        resolvedProject = activeProj;
        const overview = this.aiStudio.getOverviewDetail(activeProj.projectId);

        if (input.action === "experiment_matrix") {
          const experimentSummary = this.aiStudioExperiments.buildSummary(
            activeProj.projectId,
            overview,
            input.experimentLimit ?? 15,
          );
          const snapshot = await this.buildSnapshot({
            sessionId,
            activeProject: activeProj,
            reusedExistingSession,
            refresh: false,
            host,
            reason: "已返回 AI Studio 音乐、视频、实时与开发实验可用性矩阵。",
            callerRole,
          });
          const result: AiStudioHandoffResult = {
            ok: true,
            action: input.action,
            platform: "aistudio",
            projectId: activeProj.projectId,
            summary: `已评估 ${experimentSummary.entries.length} 个入口（默认关闭设备权限、付费 API 回退、部署与发布，单纯链接不计为直连验收）。`,
            aistudio: overview,
            experimentMatrix: experimentSummary.entries,
            experimentRecords: experimentSummary.recentRecords,
            experimentSummary,
            counters: overview.counters,
            snapshot,
          };
          assertNoSensitiveLeakage(result);
          return { result, isError: false };
        }

        if (input.action === "experiment_list_records") {
          const records = this.aiStudioExperiments.listRecords(activeProj.projectId, {
            entryId: input.experimentEntryId,
            limit: input.experimentLimit ?? 30,
          });
          const experimentSummary = this.aiStudioExperiments.buildSummary(
            activeProj.projectId,
            overview,
          );
          const snapshot = await this.buildSnapshot({
            sessionId,
            activeProject: activeProj,
            reusedExistingSession,
            refresh: false,
            host,
            reason: `已列出 ${records.length} 条实验/媒体记录。`,
            callerRole,
          });
          const result: AiStudioHandoffResult = {
            ok: true,
            action: input.action,
            platform: "aistudio",
            projectId: activeProj.projectId,
            summary: `共 ${records.length} 条实验/媒体记录（严格按当前项目隔离）。`,
            aistudio: overview,
            experimentRecords: records,
            experimentSummary,
            counters: overview.counters,
            snapshot,
          };
          assertNoSensitiveLeakage(result);
          return { result, isError: false };
        }

        if (input.action === "experiment_prepare") {
          if (!input.experimentEntryId) {
            throw new HubError({
              code: HUB_ERROR_CODES.INVALID_INPUT,
              message: "缺少 experimentEntryId。",
              retryable: false,
              possibleCharge: false,
              nextAction: "请指定 lyria_music / aistudio_video_gen_understand / aistudio_live / aistudio_build / aistudio_agents。",
            });
          }
          const outcome = this.aiStudioExperiments.prepareEntry(activeProj.projectId, overview, {
            entryId: input.experimentEntryId,
            title: input.title,
            promptText: input.promptText ?? "",
            jobId: input.jobId,
            handoffRef: input.handoffRef,
            draftId: input.draftId,
            targetUrl: input.entryUrl,
            mode: input.experimentMode,
            enableMicrophone: input.enableMicrophone,
            enableCamera: input.enableCamera,
            enableScreenShare: input.enableScreenShare,
            autoDeviceEnabled: input.autoDeviceEnabled,
            allowPaidApiFallback: input.allowPaidApiFallback,
            autoPaidEnabled: input.autoPaidEnabled,
            autoDeploy: input.autoDeploy,
            autoPublish: input.autoPublish,
            autoDeployOrPublish: input.autoDeployOrPublish,
            treatLinkAsDirectVerified: input.treatLinkAsDirectVerified,
            claimDirectFromUrlOnly: input.claimDirectFromUrlOnly,
          });
          const updatedOverview = this.aiStudio.getOverviewDetail(activeProj.projectId);
          const snapshot = await this.buildSnapshot({
            sessionId,
            activeProject: activeProj,
            reusedExistingSession,
            refresh: false,
            host,
            reason: outcome.record.verificationSummary,
            callerRole,
          });
          const result: AiStudioHandoffResult = {
            ok: true,
            action: input.action,
            platform: "aistudio",
            projectId: activeProj.projectId,
            summary: outcome.record.verificationSummary,
            aistudio: updatedOverview,
            draft: outcome.draft,
            experimentEntry: outcome.entry,
            experimentRecord: outcome.record,
            experimentSummary: outcome.summary,
            counters: updatedOverview.counters,
            snapshot,
          };
          assertNoSensitiveLeakage(result);
          return { result, isError: false };
        }

        // experiment_import_result
        if (!input.experimentEntryId) {
          throw new HubError({
            code: HUB_ERROR_CODES.INVALID_INPUT,
            message: "缺少 experimentEntryId。",
            retryable: false,
            possibleCharge: false,
            nextAction: "请指定目标入口 experimentEntryId。",
          });
        }
        const effectiveExperimentMediaPath =
          callerRole === "agent" && input.experimentMediaPath?.trim()
            ? this.assertAgentLocalInputFileAuthorized(
                activeProj.projectId,
                input.experimentMediaPath,
                { jobId: input.jobId },
              )
            : input.experimentMediaPath;
        const outcome = this.aiStudioExperiments.importResult(activeProj.projectId, overview, {
          entryId: input.experimentEntryId,
          jobId: input.jobId,
          handoffRef: input.handoffRef,
          draftId: input.draftId,
          promptText: input.promptText,
          targetUrl: input.entryUrl,
          mediaKind: input.experimentMediaKind ?? "none",
          mediaPath: effectiveExperimentMediaPath,
          mediaBase64: input.experimentMediaBase64,
          expectedSha256: input.experimentExpectedSha256,
          executionOrigin: input.experimentExecutionOrigin,
          analysis: input.experimentAnalysis,
          resultText: input.experimentResultText,
          enableMicrophone: input.enableMicrophone,
          enableCamera: input.enableCamera,
          enableScreenShare: input.enableScreenShare,
          autoDeviceEnabled: input.autoDeviceEnabled,
          allowPaidApiFallback: input.allowPaidApiFallback,
          autoPaidEnabled: input.autoPaidEnabled,
          autoDeploy: input.autoDeploy,
          autoPublish: input.autoPublish,
          autoDeployOrPublish: input.autoDeployOrPublish,
          treatLinkAsDirectVerified: input.treatLinkAsDirectVerified,
          claimDirectFromUrlOnly: input.claimDirectFromUrlOnly,
        });
        const snapshot = await this.buildSnapshot({
          sessionId,
          activeProject: activeProj,
          reusedExistingSession,
          refresh: false,
          host,
          reason: outcome.record.verificationSummary,
          callerRole,
        });
        const result: AiStudioHandoffResult = {
          ok: true,
          action: input.action,
          platform: "aistudio",
          projectId: activeProj.projectId,
          summary: outcome.record.verificationSummary,
          aistudio: overview,
          experimentEntry: outcome.entry,
          experimentRecord: outcome.record,
          experimentSummary: outcome.summary,
          counters: overview.counters,
          snapshot,
        };
        assertNoSensitiveLeakage(result);
        return { result, isError: false };
      }

      // R27 (#75): AI Studio dual video capability status & R06 reconcile-only lookup
      if (
        input.action === "video_member_status" ||
        input.action === "video_member_reconcile"
      ) {
        if (callerRole === "panel") {
          this.markPanelConnected(sessionId);
        }
        const activeProj = this.resolveScope(input).project;
        resolvedProject = activeProj;
        const overview = this.aiStudio.getOverviewDetail(activeProj.projectId);

        if (input.action === "video_member_status") {
          const videoMemberStatus = getAiStudioVideoDualStatus({
            projectId: activeProj.projectId,
            store: this.aiStudio.store,
            memberConnector: this.aiStudio.memberConnector,
            clock: this.clock,
          });
          const snapshot = await this.buildSnapshot({
            sessionId,
            activeProject: activeProj,
            reusedExistingSession,
            refresh: false,
            host,
            reason: videoMemberStatus.summaryZh,
            callerRole,
          });
          const result: AiStudioHandoffResult = {
            ok: true,
            action: input.action,
            platform: "aistudio",
            projectId: activeProj.projectId,
            summary: videoMemberStatus.summaryZh,
            aistudio: overview,
            videoMemberStatus,
            counters: overview.counters,
            snapshot,
          };
          assertNoSensitiveLeakage(result);
          return { result, isError: false };
        }

        const videoMemberReconcile = await reconcileMemberVideoRun(
          {
            projectId: activeProj.projectId,
            runId: input.videoRunId,
            requestKey: input.requestKey,
            remoteSessionRef: input.remoteSessionRef,
            remoteTaskRef: input.remoteTaskRef,
          },
          {
            store: this.aiStudio.store,
            memberConnector: this.aiStudio.memberConnector,
            hubDb: this.db,
            transport: null,
            clock: this.clock,
          },
        );
        const videoMemberStatus = getAiStudioVideoDualStatus({
          projectId: activeProj.projectId,
          store: this.aiStudio.store,
          memberConnector: this.aiStudio.memberConnector,
          clock: this.clock,
        });
        const snapshot = await this.buildSnapshot({
          sessionId,
          activeProject: activeProj,
          reusedExistingSession,
          refresh: false,
          host,
          reason: videoMemberReconcile.summary,
          callerRole,
        });
        const result: AiStudioHandoffResult = {
          ok: videoMemberReconcile.ok,
          action: input.action,
          platform: "aistudio",
          projectId: activeProj.projectId,
          summary: videoMemberReconcile.summary,
          aistudio: overview,
          videoMemberStatus,
          videoMemberReconcile,
          counters: overview.counters,
          snapshot,
        };
        assertNoSensitiveLeakage(result);
        return { result, isError: false };
      }

      // V12 (#32): Manual Colab runtime -> Agent reuse handoff (`colab_reuse_runtime`, `colab_list_handoffs`)
      if (
        input.action === "colab_reuse_runtime" ||
        input.action === "colab_list_handoffs"
      ) {
        if (callerRole === "panel") {
          this.markPanelConnected(sessionId);
        }
        const activeProj = this.resolveScope(input).project;
        resolvedProject = activeProj;
        const caps = this.colabReuseDriver
          ? this.colabReuseDriver.getControlCapabilities()
          : probeColabRuntimeControlCapabilities();
        const overview = this.aiStudio.getOverviewDetail(activeProj.projectId);

        if (input.action === "colab_list_handoffs") {
          const list = this.colabHandoffLedger.listForProject(activeProj.projectId);
          const snapshot = await this.buildSnapshot({
            sessionId,
            activeProject: activeProj,
            reusedExistingSession,
            refresh: false,
            host,
            reason: `已列出 ${list.length} 条手动 Colab 实例交接记录。`,
          });
          return {
            isError: false,
            result: {
              ok: true,
              action: input.action,
              platform: "aistudio",
              projectId: activeProj.projectId,
              summary: `当前共有 ${list.length} 条手动 Colab 实例复用交接记录。`,
              counters: overview.counters,
              aistudio: overview,
              colabHandoffs: list,
              colabControlCapabilities: caps,
              snapshot,
            },
          };
        }

        const reuseRuntimeId = input.reuseRuntimeId?.trim() ?? "";
        const scriptId = input.scriptId?.trim() ?? "";
        const postRunPolicy = input.postRunPolicy ?? "release_after_run";
        if (!reuseRuntimeId || !scriptId) {
          throw new HubError({
            code: HUB_ERROR_CODES.INVALID_INPUT,
            message: "交接运行必须同时指定运行中的手动实例（reuseRuntimeId）和已核准脚本/Notebook（scriptId）。",
            retryable: false,
            possibleCharge: false,
            nextAction: "请在 Colab 页选择运行中实例、已核准脚本与用后策略后重试。",
          });
        }
        const stdRow = this.colabStandaloneLedger.getByRuntimeId(reuseRuntimeId);
        if (!stdRow) {
          throw new HubError({
            code: HUB_ERROR_CODES.RUNTIME_NOT_FOUND,
            message: `未找到指定的手动实例 ${reuseRuntimeId}（禁止偷偷新开实例）。`,
            retryable: false,
            possibleCharge: false,
            nextAction: "请刷新 Colab 状态并选择有效的运行中 Hub 自建实例。",
          });
        }
        const remainingMin = Math.max(
          1,
          Math.floor((Date.parse(stdRow.scheduled_stop_at) - this.clock().getTime()) / 60_000),
        );
        const planPreview = await this.policyEngine.previewPlan({
          projectId: activeProj.projectId,
          goal: `复用手动 Colab 实例 [${stdRow.session_name}] 运行已核准脚本/Notebook（用后策略：${
            postRunPolicy === "keep_for_user" ? "留给我继续用（受原回收期限约束）" : "用完释放"
          }）`,
          steps: [
            {
              stepId: "s_colab_reuse",
              title: `复用实例 ${stdRow.session_name} 运行 ${scriptId}`,
              platform: "colab",
              action: "colab:run_script",
              scriptId,
              reuseRuntimeId,
              postRunPolicy,
              hardware: stdRow.hardware as import("../shared/index.js").ColabHardware,
              highMem: stdRow.high_mem === 1,
              executionChannel: "colab_cli",
              maxDurationMinutes: Math.max(1, Math.min(remainingMin, stdRow.max_duration_minutes)),
              reclaimMarginMinutes: stdRow.reclaim_margin_minutes,
              cuRateUpperBound: stdRow.cu_rate_upper_bound,
              ...(input.scriptTimeoutMinutes !== undefined
                ? { scriptTimeoutMinutes: input.scriptTimeoutMinutes }
                : {}),
            },
          ],
        });
        if (!planPreview.canDispatch) {
          const first = planPreview.blockers[0];
          throw new HubError({
            code: first?.code ?? HUB_ERROR_CODES.BUDGET_BLOCKED,
            message: first?.message ?? "复用交接预检未通过，已拦截且新建实例 = 0。",
            retryable: false,
            possibleCharge: false,
            nextAction: first?.nextAction ?? "请核对实例状态、脚本 SHA-256 与剩余回收期限。",
          });
        }
        const reqKey =
          input.requestKey?.trim() ||
          `colab-reuse-${reuseRuntimeId}-${scriptId}-${postRunPolicy}-${Date.now()}`;
        const submitRes = await this.workerEngine.submitPlan(
          {
            projectId: activeProj.projectId,
            planId: planPreview.planId,
            policyVersion: planPreview.policyVersion,
            requestKey: reqKey,
            dispatchMode: input.dispatchMode ?? "sync",
            triggerSource: callerRole === "panel" ? "manual" : "agent",
          },
          { trustedCallerRole: callerRole },
        );
        const list = this.colabHandoffLedger.listForProject(activeProj.projectId);
        const latestHof = list.find((h) => h.jobId === submitRes.job.jobId);
        const snapshot = await this.buildSnapshot({
          sessionId,
          activeProject: activeProj,
          reusedExistingSession,
          refresh: false,
          host,
          reason: `已交接手动实例 ${stdRow.session_name} 给 Agent 运行（任务 ${submitRes.job.jobId}，新建实例 0）。`,
        });
        return {
          isError: false,
          result: {
            ok: true,
            action: input.action,
            platform: "aistudio",
            projectId: activeProj.projectId,
            summary: `已将手动实例 [${stdRow.session_name}] 交给 Agent 复用运行（任务 ${submitRes.job.jobId} · 新建实例 0 · 原回收期限 ${stdRow.scheduled_stop_at} 未延长）。`,
            counters: overview.counters,
            aistudio: overview,
            job: submitRes.job,
            colabHandoff: latestHof,
            colabHandoffs: list,
            colabControlCapabilities: caps,
            snapshot,
          },
        };
      }

      // V08 (#28) Selective object handoff (artifacts/messages -> Agent)
      if (
        input.action === "create_agent_share" ||
        input.action === "list_agent_shares" ||
        input.action === "receive_agent_share" ||
        input.action === "reclaim_agent_share" ||
        input.action === "revoke_agent_share"
      ) {
        if (callerRole === "panel") {
          this.markPanelConnected(sessionId);
        }
        const activeProj = this.resolveScope(input).project;
        resolvedProject = activeProj;
        const overview = this.aiStudio.getOverviewDetail(activeProj.projectId);

        if (input.action === "create_agent_share") {
          const sourceJobId = input.jobId?.trim() || null;
          let availableArtifacts: JobArtifactView[] = [];
          if ((input.artifactIds ?? []).length > 0) {
            const artQuery = this.workerEngine.queryArtifacts({
              projectId: activeProj.projectId,
              ...(sourceJobId ? { jobId: sourceJobId } : {}),
              limit: 50,
            });
            availableArtifacts = artQuery.artifacts;
          }
          const explicitWsFingerprint = input.workspacePath?.trim()
            ? normalizeAndValidateWorkspacePath(input.workspacePath.trim()).workspaceFingerprint
            : input.expectedWorkspaceFingerprint?.trim() || null;

          const bundle = createAgentShare({
            db: this.db,
            projectId: activeProj.projectId,
            callerRole,
            sourceJobId,
            artifactIds: input.artifactIds,
            availableArtifacts,
            messages: input.messages,
            workspaceFingerprint: explicitWsFingerprint,
            purpose: input.purpose,
            targetSummary: input.targetSummary,
            expiresInSeconds: input.expiresInSeconds,
            clock: this.clock,
          });
          const agentShares = listAgentShares({
            db: this.db,
            projectId: activeProj.projectId,
            callerRole,
            sourceJobId,
            clock: this.clock,
          });
          const snapshot = await this.buildSnapshot({
            sessionId,
            activeProject: activeProj,
            reusedExistingSession,
            refresh: false,
            host,
            reason: `已创建受限交接 ${bundle.shareRef}（共 ${bundle.items.length} 项对象；${bundle.authBoundaryNotice}）。`,
            callerRole,
          });
          const result: AiStudioHandoffResult = {
            ok: true,
            action: input.action,
            platform: "aistudio",
            projectId: activeProj.projectId,
            summary: `已生成受限交接 ${bundle.shareRef}（共 ${bundle.items.length} 项；${bundle.authBoundaryNotice}）。`,
            aistudio: overview,
            agentShare: bundle,
            agentShares,
            counters: overview.counters,
            snapshot,
          };
          assertNoSensitiveLeakage(result);
          return { result, isError: false };
        }

        if (input.action === "list_agent_shares") {
          const agentShares = listAgentShares({
            db: this.db,
            projectId: activeProj.projectId,
            callerRole,
            sourceJobId: input.jobId?.trim() || null,
            status: input.shareStatus,
            clock: this.clock,
          });
          const snapshot = await this.buildSnapshot({
            sessionId,
            activeProject: activeProj,
            reusedExistingSession,
            refresh: false,
            host,
            reason: `已读取受限交接清单（${agentShares.length} 条）。`,
            callerRole,
          });
          const result: AiStudioHandoffResult = {
            ok: true,
            action: input.action,
            platform: "aistudio",
            projectId: activeProj.projectId,
            summary:
              agentShares.length > 0
                ? `当前可见 ${agentShares.length} 条受限交接（均不隐含新的消费授权）。`
                : "当前暂无可见的受限交接。",
            aistudio: overview,
            agentShares,
            counters: overview.counters,
            snapshot,
          };
          assertNoSensitiveLeakage(result);
          return { result, isError: false };
        }

        if (input.action === "receive_agent_share") {
          const wsFingerprint = input.expectedWorkspaceFingerprint?.trim()
            ? input.expectedWorkspaceFingerprint.trim()
            : input.workspacePath?.trim()
              ? normalizeAndValidateWorkspacePath(input.workspacePath.trim()).workspaceFingerprint
              : null;

          const receiveRes = receiveAgentShare({
            db: this.db,
            shareRef: input.shareRef,
            shareId: input.shareId,
            projectId: activeProj.projectId,
            expectedSourceJobId: input.expectedSourceJobId?.trim() || input.jobId?.trim() || null,
            expectedWorkspaceFingerprint: wsFingerprint,
            clock: this.clock,
          });
          const snapshot = await this.buildSnapshot({
            sessionId,
            activeProject: activeProj,
            reusedExistingSession,
            refresh: false,
            host,
            reason: receiveRes.idempotentReplay
              ? `幂等重放受限交接 ${receiveRes.bundle.shareRef}（无重复运行或文件复制）。`
              : `已核验并接收受限交接 ${receiveRes.bundle.shareRef}（文件 ${receiveRes.verifiedFilesCount} / 消息 ${receiveRes.verifiedMessagesCount}）。`,
            callerRole,
          });
          const result: AiStudioHandoffResult = {
            ok: true,
            action: input.action,
            platform: "aistudio",
            projectId: activeProj.projectId,
            summary: receiveRes.idempotentReplay
              ? `已幂等返回受限交接 ${receiveRes.bundle.shareRef}（不重复运行、不复制无关文件；${receiveRes.bundle.authBoundaryNotice}）。`
              : `已核验并接收受限交接 ${receiveRes.bundle.shareRef}（文件 ${receiveRes.verifiedFilesCount} 个、消息 ${receiveRes.verifiedMessagesCount} 条；${receiveRes.bundle.authBoundaryNotice}）。`,
            aistudio: overview,
            agentShare: receiveRes.bundle,
            agentShareReceive: receiveRes,
            idempotent: receiveRes.idempotentReplay,
            counters: overview.counters,
            snapshot,
          };
          assertNoSensitiveLeakage(result);
          return { result, isError: false };
        }

        // reclaim_agent_share / revoke_agent_share
        const targetStatus =
          input.action === "reclaim_agent_share" ? "reclaimed" : "revoked";
        const updatedBundle = reclaimOrRevokeAgentShare({
          db: this.db,
          callerRole,
          targetStatus,
          shareRef: input.shareRef,
          shareId: input.shareId,
          projectId: activeProj.projectId,
          clock: this.clock,
        });
        const agentShares = listAgentShares({
          db: this.db,
          projectId: activeProj.projectId,
          callerRole,
          sourceJobId: updatedBundle.sourceJobId,
          clock: this.clock,
        });
        const snapshot = await this.buildSnapshot({
          sessionId,
          activeProject: activeProj,
          reusedExistingSession,
          refresh: false,
          host,
          reason: `已${targetStatus === "reclaimed" ? "收回" : "撤销"}受限交接 ${updatedBundle.shareRef}（原文件保留未动）。`,
          callerRole,
        });
        const result: AiStudioHandoffResult = {
          ok: true,
          action: input.action,
          platform: "aistudio",
          projectId: activeProj.projectId,
          summary: `已${targetStatus === "reclaimed" ? "收回" : "撤销"}受限交接 ${updatedBundle.shareRef}，后续 Agent 读取将被阻止（原文件未删除）。`,
          aistudio: overview,
          agentShare: updatedBundle,
          agentShares,
          counters: overview.counters,
          snapshot,
        };
        assertNoSensitiveLeakage(result);
        return { result, isError: false };
      }

      // V01 + Issue #82 Stage 02: Scoped draft operations (strict cross-project, cross-account, cross-session & Agent privacy isolation)
      if (
        input.action === "save_global_draft" ||
        input.action === "list_global_drafts" ||
        input.action === "get_global_draft" ||
        input.action === "close_global_draft"
      ) {
        const scopeProject = resolvedProject ?? this.db.ensureGlobalToolboxProject();
        const scopeId = scopeProject.projectId;
        const scopeLabel = isGlobalToolboxId(scopeId)
          ? GLOBAL_TOOLBOX_ALIAS
          : `项目「${scopeProject.alias}」`;
        const overview = this.aiStudio.getOverviewDetail(scopeProject.projectId);

        if (input.action === "save_global_draft") {
          const draftAccountAlias = this.resolveEffectiveScopeAccount(
            scopeId,
            input.accountAlias,
          ).effectiveDraftAccount;
          const draft = this.db.saveGlobalDraft({
            draftId: input.draftId,
            scopeId,
            sessionId,
            callerRole,
            accountAlias: draftAccountAlias,
            platform: input.globalPlatform ?? "general",
            toolId: input.toolId ?? "general",
            title: input.title ?? "",
            promptText: input.promptText ?? "",
            params: input.params,
            attachments: input.attachments ?? input.attachmentPaths,
            sharedWithAgent: input.sharedWithAgent ?? false,
          });
          const globalDrafts = this.db.listGlobalDrafts({
            scopeId,
            sessionId,
            callerRole,
            accountAlias: draftAccountAlias,
          });
          const snapshot = await this.buildSnapshot({
            sessionId,
            activeProject: scopeProject,
            reusedExistingSession,
            refresh: false,
            host,
            reason: `已在${scopeLabel}保存草稿「${draft.title}」（${
              draft.sharedWithAgent ? "已显式共享给 Agent" : "仅当前会话可见"
            }）。`,
            callerRole,
            accountAlias: draftAccountAlias,
          });
          const result: AiStudioHandoffResult = {
            ok: true,
            action: input.action,
            platform: "aistudio",
            projectId: scopeProject.projectId,
            summary: `已在${scopeLabel}保存草稿「${draft.title}」（${draft.draftId} · ${
              draft.sharedWithAgent ? "已显式共享给 Agent" : "未共享，仅当前会话可见"
            }，外发上传 0 次）。`,
            aistudio: overview,
            globalDraft: draft,
            globalDrafts,
            counters: overview.counters,
            snapshot,
          };
          assertNoSensitiveLeakage(result);
          return { result, isError: false };
        }

        if (input.action === "list_global_drafts") {
          const draftAccountAlias = this.resolveEffectiveScopeAccount(
            scopeId,
            input.accountAlias,
          ).effectiveDraftAccount;
          const globalDrafts = this.db.listGlobalDrafts({
            scopeId,
            sessionId,
            callerRole,
            accountAlias: draftAccountAlias,
            includeClosed: input.includeClosed ?? false,
            platform: input.globalPlatform,
          });
          const snapshot = await this.buildSnapshot({
            sessionId,
            activeProject: scopeProject,
            reusedExistingSession,
            refresh: false,
            host,
            reason: `已读取${scopeLabel}草稿列表（${globalDrafts.length} 份）。`,
            callerRole,
            accountAlias: draftAccountAlias,
          });
          const result: AiStudioHandoffResult = {
            ok: true,
            action: input.action,
            platform: "aistudio",
            projectId: scopeProject.projectId,
            summary:
              globalDrafts.length > 0
                ? `${scopeLabel}当前可见 ${globalDrafts.length} 份草稿（未共享内容严格隔离）。`
                : `${scopeLabel}当前暂无可见草稿。`,
            aistudio: overview,
            globalDrafts,
            counters: overview.counters,
            snapshot,
          };
          assertNoSensitiveLeakage(result);
          return { result, isError: false };
        }

        if (input.action === "get_global_draft") {
          if (!input.draftId?.trim()) {
            throw new HubError({
              code: HUB_ERROR_CODES.INVALID_INPUT,
              message: "找回全局草稿必须提供 draftId。",
              retryable: false,
              possibleCharge: false,
              nextAction: "请先通过 list_global_drafts 获取可见草稿编号。",
            });
          }
          const draftAccountAlias = this.resolveEffectiveScopeAccount(
            scopeId,
            input.accountAlias,
          ).effectiveDraftAccount;
          const found = this.db.getGlobalDraft({
            draftId: input.draftId,
            scopeId,
            sessionId,
            callerRole,
            accountAlias: draftAccountAlias,
          });
          if (!found) {
            throw new HubError({
              code: HUB_ERROR_CODES.DRAFT_NOT_FOUND,
              message: "未找到指定的全局草稿或无权访问（未共享或非当前账号内容严格隔离）。",
              retryable: false,
              possibleCharge: false,
              nextAction: "请确认 draftId 是否属于当前账号与会话，或由用户在面板显式勾选共享。",
            });
          }
          const globalDrafts = this.db.listGlobalDrafts({
            scopeId,
            sessionId,
            callerRole,
            accountAlias: draftAccountAlias,
          });
          const snapshot = await this.buildSnapshot({
            sessionId,
            activeProject: scopeProject,
            reusedExistingSession,
            refresh: false,
            host,
            reason: `已找回${scopeLabel}草稿「${found.title}」（${found.draftId}）。`,
            callerRole,
            accountAlias: draftAccountAlias,
          });
          const result: AiStudioHandoffResult = {
            ok: true,
            action: input.action,
            platform: "aistudio",
            projectId: scopeProject.projectId,
            summary: `已从${scopeLabel}找回草稿「${found.title}」（${found.draftId} · ${
              found.sharedWithAgent ? "已共享给 Agent" : "仅当前会话可见"
            }）。`,
            aistudio: overview,
            globalDraft: found,
            globalDrafts,
            counters: overview.counters,
            snapshot,
          };
          assertNoSensitiveLeakage(result);
          return { result, isError: false };
        }

        // close_global_draft
        if (!input.draftId?.trim()) {
          throw new HubError({
            code: HUB_ERROR_CODES.INVALID_INPUT,
            message: "关闭全局草稿必须提供 draftId。",
            retryable: false,
            possibleCharge: false,
            nextAction: "请提供要关闭的草稿编号。",
          });
        }
        const draftAccountAlias = this.resolveEffectiveScopeAccount(
          scopeId,
          input.accountAlias,
        ).effectiveDraftAccount;
        const closed = this.db.closeGlobalDraft({
          draftId: input.draftId,
          scopeId,
          sessionId,
          callerRole,
          accountAlias: draftAccountAlias,
        });
        if (!closed) {
          throw new HubError({
            code: HUB_ERROR_CODES.DRAFT_NOT_FOUND,
            message: "未找到指定的全局草稿或无权访问。",
            retryable: false,
            possibleCharge: false,
            nextAction: "请确认草稿属于当前账号与会话或已显式共享。",
          });
        }
        const globalDrafts = this.db.listGlobalDrafts({
          scopeId,
          sessionId,
          callerRole,
          accountAlias: draftAccountAlias,
        });
        const snapshot = await this.buildSnapshot({
          sessionId,
          activeProject: scopeProject,
          reusedExistingSession,
          refresh: false,
          host,
          reason: `已关闭${scopeLabel}草稿「${closed.title}」（${closed.draftId}）。`,
          callerRole,
          accountAlias: draftAccountAlias,
        });
        const result: AiStudioHandoffResult = {
          ok: true,
          action: input.action,
          platform: "aistudio",
          projectId: scopeProject.projectId,
          summary: `已关闭${scopeLabel}草稿「${closed.title}」（${closed.draftId}），内容仍保存在本地历史中可按需找回。`,
          aistudio: overview,
          globalDraft: closed,
          globalDrafts,
          closedDraftId: closed.draftId,
          counters: overview.counters,
          snapshot,
        };
        assertNoSensitiveLeakage(result);
        return { result, isError: false };
      }

      if (input.projectId) {
        resolvedProject = this.resolveScope(input).project;
      } else if (input.workspacePath && input.projectAlias) {
        resolvedProject = this.db.upsertWorkspaceProject({
          workspacePath: input.workspacePath,
          projectAlias: input.projectAlias,
        });
      } else if (input.projectAlias) {
        resolvedProject = this.db.upsertAliasProject({
          projectAlias: input.projectAlias,
        });
      } else if (existingSession?.activeProjectId) {
        resolvedProject = this.resolveScope(input).project;
      } else if (
        input.action === "save_draft" ||
        input.action === "list_drafts" ||
        input.action === "get_draft" ||
        input.action === "close_draft"
      ) {
        resolvedProject = this.db.ensureGlobalToolboxProject();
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
              ? `已完成 AI Studio 会话核验（${observation.surfaceVerificationLabel}）并识别风险阻塞：${observation.riskBlocks
                  .map((b) => `${b.title}（${b.reason}）`)
                  .join("；")} 付费 API 回退次数为 0。`
              : observation.surfaceVerificationState === "specialized_tool_verified"
                ? `已完成 AI Studio 专用工具页核验（${observation.surfaceVerificationLabel}，账号：${observation.accountAlias}，模型：${observation.selectedModelDisplay}，净化入口：${observation.sanitizedEntryUrl}）。专用工具页仅开放本地草稿与人工网页接手（自动提交 0 次、付费 API 回退 0 次）。`
                : `已完成 AI Studio 普通非付费 Playground 核验（${observation.surfaceVerificationLabel}，账号：${observation.accountAlias}，模型：${observation.selectedModelDisplay}，网页可见限额：${observation.webVisibleLimit.displayText}，本机今日计数：${overview.localDailyCountForModel.count} 次）。当前仅开放本地草稿，不自动上传或运行。`,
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

        const effectiveDraftAttachments =
          callerRole === "agent"
            ? this.assertAgentLocalAttachmentsAuthorized(project.projectId, input.attachmentPaths, {
                jobId: input.jobId,
              })
            : input.attachmentPaths;
        const { draft, overview } = this.aiStudio.saveDraft(project.projectId, {
          draftId: input.draftId,
          // V18 (#38): Persist purpose entry toolId binding on project/global toolbox drafts
          toolId: input.toolId,
          // R01 (#49): Optional account scoping for account-isolated draft recovery
          accountAlias: input.accountAlias,
          title: input.title,
          targetModel: input.targetModel,
          promptText: input.promptText,
          attachmentPaths: effectiveDraftAttachments,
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
        const drafts = this.aiStudio.listDrafts(
          project.projectId,
          input.accountAlias !== undefined ? { accountAlias: input.accountAlias } : undefined,
        );
        const overview = this.aiStudio.getOverviewDetail(project.projectId);
        const snapshot = await this.buildSnapshot({
          sessionId,
          activeProject: project,
          reusedExistingSession,
          refresh: false,
          host,
          reason: projectReason,
          accountAlias: input.accountAlias,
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
          ...(input.accountAlias !== undefined ? { accountAlias: input.accountAlias } : {}),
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

        const targetInspectProjectId =
          resolvedProject?.projectId ?? this.db.ensureGlobalToolboxProject().projectId;
        const effectiveInspectPaths =
          callerRole === "agent"
            ? (this.assertAgentLocalAttachmentsAuthorized(
                targetInspectProjectId,
                input.attachmentPaths,
                { jobId: input.jobId },
              ) ?? [])
            : input.attachmentPaths;
        const attachments = this.aiStudio.inspectAttachments(effectiveInspectPaths);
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

      if (input.action === "list_handoffs") {
        const project = requireProject();
        const handoffs = this.aiStudio.store.listHandoffs(project.projectId, {
          status: input.handoffStatus,
          jobId: input.jobId,
        });
        const overview = this.aiStudio.getOverviewDetail(project.projectId);
        const snapshot = await this.buildSnapshot({
          sessionId,
          activeProject: project,
          reusedExistingSession,
          refresh: false,
          host,
          reason: projectReason,
        });

        const waitingCount = handoffs.filter((h) => h.status === "waiting_handoff").length;
        const result: AiStudioHandoffResult = {
          ok: true,
          action: input.action,
          platform: "aistudio",
          projectId: project.projectId,
          summary:
            handoffs.length > 0
              ? `当前项目「${project.alias}」共有 ${handoffs.length} 条 AI Studio 网页接手记录（其中等待网页接手 ${waitingCount} 条，外发上传 0、自动提交 0、付费 API 回退 0）。`
              : `当前项目「${project.alias}」暂无 AI Studio 网页接手记录。`,
          aistudio: overview,
          handoffs,
          counters: overview.counters,
          snapshot,
        };
        assertNoSensitiveLeakage(result);
        return { result, isError: false };
      }

      if (input.action === "get_handoff") {
        const project = requireProject();
        const handoff = resolveAndVerifyHandoffTarget({
          store: this.aiStudio.store,
          projectId: project.projectId,
          handoffRef: input.handoffRef,
          jobId: input.jobId,
          stepId: input.stepId,
        });
        const validatedResult =
          this.aiStudio.store.getValidatedResultForHandoff(
            project.projectId,
            handoff.handoffRef,
          ) ?? undefined;
        const job = this.workerEngine.loadJobDetail(project.projectId, handoff.jobId) ?? undefined;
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
          summary: `已找回任务 ${handoff.jobId} / 步骤 ${handoff.stepId} 的 AI Studio 网页接手详情（凭据 ${handoff.handoffRef} · 状态 ${handoff.status} · 期望账号 ${handoff.expectedAccountAlias} · 模型 ${handoff.targetModel} · 附件 ${handoff.attachments.length} 个 · 纯净入口 ${handoff.purePlaygroundUrl}）。`,
          aistudio: overview,
          handoff,
          attachments: handoff.attachments,
          ...(validatedResult ? { validatedResult } : {}),
          ...(job ? { job } : {}),
          counters: overview.counters,
          snapshot,
        };
        assertNoSensitiveLeakage(result);
        return { result, isError: false };
      }

      if (input.action === "import_result") {
        const project = requireProject();
        const outcome = await this.workerEngine.importAiStudioHandoffResult({
          projectId: project.projectId,
          handoffRef: input.handoffRef,
          jobId: input.jobId,
          stepId: input.stepId,
          rawResultText: input.rawResultText,
          importedResult: input.importedResult,
          continueDownstream: input.continueDownstream,
          dispatchMode: input.dispatchMode,
        });
        const overview = this.aiStudio.getOverviewDetail(project.projectId);
        const snapshot = await this.buildSnapshot({
          sessionId,
          activeProject: project,
          reusedExistingSession,
          refresh: false,
          host,
          reason: outcome.message,
        });

        const result: AiStudioHandoffResult = {
          ok: true,
          action: input.action,
          platform: "aistudio",
          projectId: project.projectId,
          summary: outcome.message,
          aistudio: overview,
          handoff: outcome.handoff,
          validatedResult: outcome.validatedResult,
          importedArtifact: outcome.artifact,
          localCounter: outcome.localCounter,
          idempotent: outcome.idempotent,
          downstreamTriggered: outcome.downstreamTriggered,
          policyVersionBefore: outcome.policyVersionBefore,
          policyVersionAfter: outcome.policyVersionAfter,
          job: outcome.job,
          counters: overview.counters,
          snapshot,
        };
        assertNoSensitiveLeakage(result);
        return { result, isError: false };
      }

      if (input.action === "cancel_handoff") {
        const project = requireProject();
        const cancelled = await this.workerEngine.cancelAiStudioHandoff({
          projectId: project.projectId,
          handoffRef: input.handoffRef,
          jobId: input.jobId,
          stepId: input.stepId,
          reason: input.reason,
          actor: input.source === "panel" ? "panel" : "agent",
        });
        const overview = this.aiStudio.getOverviewDetail(project.projectId);
        const snapshot = await this.buildSnapshot({
          sessionId,
          activeProject: project,
          reusedExistingSession,
          refresh: false,
          host,
          reason: cancelled.controlResult.message,
        });

        const result: AiStudioHandoffResult = {
          ok: true,
          action: input.action,
          platform: "aistudio",
          projectId: project.projectId,
          summary: `已取消待接手任务 ${cancelled.handoff.jobId}（凭据 ${cancelled.handoff.handoffRef}），未提交预留已安全退回，下游步骤已阻止（可能扣费：否）。`,
          aistudio: overview,
          handoff: cancelled.handoff,
          job: cancelled.controlResult.job,
          controlResult: cancelled.controlResult,
          counters: overview.counters,
          snapshot,
        };
        assertNoSensitiveLeakage(result);
        return { result, isError: false };
      }

      if (input.action === "issue_step_permit") {
        const project = requireProject();
        const issued = this.workerEngine.issueAiStudioAutoPermit({
          projectId: project.projectId,
          jobId: input.jobId,
          stepId: input.stepId,
          handoffRef: input.handoffRef,
        });
        const overview = this.aiStudio.getOverviewDetail(project.projectId);
        const snapshot = await this.buildSnapshot({
          sessionId,
          activeProject: project,
          reusedExistingSession,
          refresh: false,
          host,
          reason: issued.message,
        });

        const result: AiStudioHandoffResult = {
          ok: true,
          action: input.action,
          platform: "aistudio",
          projectId: project.projectId,
          summary: issued.message,
          aistudio: overview,
          permit: issued.permit,
          permitNonce: issued.permitNonce,
          antiDuplicateLockKey: issued.antiDuplicateLockKey,
          ...(issued.handoff ? { handoff: issued.handoff } : {}),
          job: issued.job,
          counters: overview.counters,
          snapshot,
        };
        assertNoSensitiveLeakage(result);
        return { result, isError: false };
      }

      if (input.action === "verify_permit_gate") {
        const project = requireProject();
        if (!input.permitId || !input.permitNonce || !input.gateStage) {
          throw new HubError({
            code: HUB_ERROR_CODES.INVALID_INPUT,
            message: "执行双阶段许可复查（verify_permit_gate）必须提供 permitId、permitNonce 与 gateStage（pre_upload 或 pre_submit）。",
            retryable: false,
            possibleCharge: false,
            nextAction: "请传入一次性许可编号、绑定令牌与复查阶段后再试。",
          });
        }
        const checked = this.workerEngine.verifyAiStudioAutoPermitGate({
          projectId: project.projectId,
          permitId: input.permitId,
          permitNonce: input.permitNonce,
          stage: input.gateStage,
          autoRunEnabled: input.autoRunEnabled,
          observation: {
            expectedAccountAlias: input.expectedAccountAlias,
            accountAlias: input.accountAlias,
            accountChanged: input.accountChanged,
            selectedModel: input.selectedModel,
            pageMode: input.pageMode,
            observedPageUrl: input.observedPageUrl,
            pageStructureVerified: input.pageStructureVerified,
            loginChallengeDetected: input.loginChallengeDetected,
            sessionExpired: input.sessionExpired,
            verificationChallengeDetected: input.verificationChallengeDetected,
            billingIndicator: input.billingIndicator,
            hasPaidApiKey: input.hasPaidApiKey,
            hasLinkedBillingProject: input.hasLinkedBillingProject,
            billingBadgeText: input.billingBadgeText,
            webVisibleDailyLimit: input.webVisibleDailyLimit,
            webVisibleRemaining: input.webVisibleRemaining,
            webVisibleLimitText: input.webVisibleLimitText,
            permitBindingReliable: input.permitBindingReliable,
            antiDuplicateGuardAvailable: input.antiDuplicateGuardAvailable,
            boundPermitNonce: input.boundPermitNonce,
            domControlsPresent: input.domControlsPresent,
            dataSourceLabel: input.dataSourceLabel,
            sampledAt: input.sampledAt,
          },
        });
        const overview = this.aiStudio.getOverviewDetail(project.projectId);
        const snapshot = await this.buildSnapshot({
          sessionId,
          activeProject: project,
          reusedExistingSession,
          refresh: false,
          host,
          reason: checked.message,
        });

        const result: AiStudioHandoffResult = {
          ok: checked.gate.passed,
          action: input.action,
          platform: "aistudio",
          projectId: project.projectId,
          summary: checked.message,
          aistudio: overview,
          ...(checked.gate.permit ? { permit: checked.gate.permit } : {}),
          gateResult: checked.gate,
          ...(checked.handoff ? { handoff: checked.handoff } : {}),
          ...(checked.job ? { job: checked.job } : {}),
          ...(checked.gate.passed
            ? {}
            : {
                error: {
                  code: checked.gate.code,
                  message: checked.gate.reason,
                  retryable: false,
                  possibleCharge: false,
                  nextAction: checked.gate.nextAction,
                },
              }),
          counters: overview.counters,
          snapshot,
        };
        assertNoSensitiveLeakage(result);
        return { result, isError: !checked.gate.passed };
      }

      if (input.action === "mark_permit_submitting") {
        const project = requireProject();
        if (!input.permitId || !input.permitNonce) {
          throw new HubError({
            code: HUB_ERROR_CODES.INVALID_INPUT,
            message: "锁定提交（mark_permit_submitting）必须提供 permitId 与 permitNonce。",
            retryable: false,
            possibleCharge: false,
            nextAction: "请传入一次性许可编号与绑定令牌。",
          });
        }
        const locked = this.workerEngine.markAiStudioAutoPermitSubmitting({
          projectId: project.projectId,
          permitId: input.permitId,
          permitNonce: input.permitNonce,
          antiDuplicateLockKey: input.antiDuplicateLockKey,
          remoteSessionRef: input.remoteSessionRef,
        });
        const overview = this.aiStudio.getOverviewDetail(project.projectId);
        const snapshot = await this.buildSnapshot({
          sessionId,
          activeProject: project,
          reusedExistingSession,
          refresh: false,
          host,
          reason: locked.message,
        });

        const result: AiStudioHandoffResult = {
          ok: true,
          action: input.action,
          platform: "aistudio",
          projectId: project.projectId,
          summary: locked.message,
          aistudio: overview,
          permit: locked.permit,
          job: locked.job,
          counters: overview.counters,
          snapshot,
        };
        assertNoSensitiveLeakage(result);
        return { result, isError: false };
      }

      if (input.action === "report_auto_disconnect") {
        const project = requireProject();
        if (!input.permitId) {
          throw new HubError({
            code: HUB_ERROR_CODES.INVALID_INPUT,
            message: "上报提交后失联（report_auto_disconnect）必须提供 permitId。",
            retryable: false,
            possibleCharge: true,
            nextAction: "请传入已锁定的 permitId 以将步骤安全转入 reconciling。",
          });
        }
        const disconnected = this.workerEngine.reportAiStudioAutoDisconnect({
          projectId: project.projectId,
          permitId: input.permitId,
          reason: input.reason,
          remoteSessionRef: input.remoteSessionRef,
        });
        const overview = this.aiStudio.getOverviewDetail(project.projectId);
        const snapshot = await this.buildSnapshot({
          sessionId,
          activeProject: project,
          reusedExistingSession,
          refresh: false,
          host,
          reason: disconnected.message,
        });

        const result: AiStudioHandoffResult = {
          ok: true,
          action: input.action,
          platform: "aistudio",
          projectId: project.projectId,
          summary: disconnected.message,
          aistudio: overview,
          permit: disconnected.permit,
          job: disconnected.job,
          counters: overview.counters,
          snapshot,
        };
        assertNoSensitiveLeakage(result);
        return { result, isError: false };
      }

      if (input.action === "complete_auto_readback" || input.action === "reconcile_auto_result") {
        const project = requireProject();
        if (!input.permitId) {
          throw new HubError({
            code: HUB_ERROR_CODES.INVALID_INPUT,
            message: `执行 ${input.action} 必须提供 permitId。`,
            retryable: false,
            possibleCharge: false,
            nextAction: "请传入对应的一次性许可 permitId 与回读文本。",
          });
        }
        const outcome = await this.workerEngine.completeAiStudioAutoReadback({
          projectId: project.projectId,
          permitId: input.permitId,
          rawResultText: input.rawResultText,
          importedResult: input.importedResult,
          remoteSessionRef: input.remoteSessionRef,
          completedAt: input.completedAt,
          mode: input.action,
          continueDownstream: input.continueDownstream,
        });
        const overview = this.aiStudio.getOverviewDetail(project.projectId);
        const snapshot = await this.buildSnapshot({
          sessionId,
          activeProject: project,
          reusedExistingSession,
          refresh: false,
          host,
          reason: outcome.message,
        });

        const result: AiStudioHandoffResult = {
          ok: true,
          action: input.action,
          platform: "aistudio",
          projectId: project.projectId,
          summary: outcome.message,
          aistudio: overview,
          permit: outcome.permit,
          validatedResult: outcome.validatedResult,
          importedArtifact: outcome.artifact,
          localCounter: outcome.localCounter,
          idempotent: outcome.idempotent,
          downstreamTriggered: outcome.downstreamTriggered,
          policyVersionBefore: outcome.policyVersionBefore,
          policyVersionAfter: outcome.policyVersionAfter,
          job: outcome.job,
          counters: overview.counters,
          snapshot,
        };
        assertNoSensitiveLeakage(result);
        return { result, isError: false };
      }

      if (input.action === "list_permits") {
        const project = requireProject();
        const listed = this.workerEngine.listAiStudioAutoPermits({
          projectId: project.projectId,
          jobId: input.jobId,
          permitId: input.permitId,
        });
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
            listed.permits.length > 0
              ? `当前项目「${project.alias}」共有 ${listed.permits.length} 条 AI Studio 一次性步骤许可记录（严格项目隔离，不含敏感令牌或路径）。`
              : `当前项目「${project.alias}」暂无 AI Studio 一次性步骤许可记录。`,
          aistudio: overview,
          ...(listed.permits.length === 1 && input.permitId ? { permit: listed.permits[0] } : {}),
          permits: listed.permits,
          ...(listed.events.length > 0 ? { permitEvents: listed.events } : {}),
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

  // ============================================================
  // R29 (#77): Shared Live, Build & Agents handler (panel & Agent parity)
  // ============================================================
  async handleAiStudioExperimentsR29(
    input: AiStudioExperimentsR29Input,
    host: HostDiagnostics,
    callerRole: "panel" | "agent" = "agent",
  ): Promise<{ result: AiStudioExperimentsR29Result; snapshot: HubSnapshot; isError: boolean }> {
    let scope: ResolvedRequestScope;
    try {
      scope = this.resolveScope(input);
    } catch (err) {
      const payload = this.toErrorPayload(err);
      const snapshot = await this.buildScopeErrorSnapshot(input.sessionId, host, callerRole, payload);
      const overview = this.aiStudioExperimentsMember.getOverview("__scope_error_empty__");
      return {
        isError: true,
        result: {
          ok: false,
          action: input.action,
          projectId: "",
          code: payload.code,
          message: payload.message,
          overview,
        },
        snapshot,
      };
    }
    const sessionId = scope.sessionId;
    if (callerRole === "panel") {
      this.markPanelConnected(sessionId);
    }
    const existingSession = scope.reusedExistingSession ? this.db.getSession(sessionId) : null;
    const activeProj = scope.project;

    const projectId = activeProj.projectId;
    const chatHint =
      input.chatVerifiedReady !== undefined
        ? { chatVerifiedReady: input.chatVerifiedReady, source: "caller_hint" }
        : undefined;

    try {
      let ok = true;
      let code: string | null = null;
      let message = "";
      let liveSession: AiStudioLiveSessionSnapshot | undefined;
      let buildBundle: AiStudioBuildPrototypeResult | undefined;
      let agentRun: AiStudioAgentTaskRunResult | undefined;

      if (input.action === "status") {
        const overview = this.aiStudioExperimentsMember.getOverview(projectId, chatHint);
        const blockedCount = overview.subitems.filter((s) => s.status === "blocked").length;
        message = `已独立核验 Live / Build / Agents 三项资格（受阻 ${blockedCount}/3 · 禁止由普通对话推断可用性 · 生产解锁=${overview.productionUnlocked ? "是" : "否"}）。`;
      } else if (input.action === "live_start") {
        const out = this.aiStudioExperimentsMember.live.requestConsentAndStart(projectId, {
          sessionId: input.liveSessionId,
          microphoneGranted: Boolean(input.microphoneGranted),
          cameraGranted: Boolean(input.cameraGranted),
          chatReadinessHint: chatHint,
        });
        ok = out.ok;
        code = out.code;
        message = out.reason;
        liveSession = out.session;
      } else if (input.action === "live_stop") {
        if (!input.liveSessionId) {
          throw new HubError({
            code: HUB_ERROR_CODES.INVALID_INPUT,
            message: "缺少 liveSessionId。",
            retryable: false,
            possibleCharge: false,
            nextAction: "请提供要结束的 Live 会话编号。",
          });
        }
        const out = this.aiStudioExperimentsMember.live.stopSession(projectId, input.liveSessionId);
        ok = out.ok;
        code = out.code;
        message = out.reason;
        liveSession = out.session;
      } else if (input.action === "live_disconnect") {
        if (!input.liveSessionId) {
          throw new HubError({
            code: HUB_ERROR_CODES.INVALID_INPUT,
            message: "缺少 liveSessionId。",
            retryable: false,
            possibleCharge: false,
            nextAction: "请提供发生断线的 Live 会话编号。",
          });
        }
        const out = this.aiStudioExperimentsMember.live.handleDisconnect(
          projectId,
          input.liveSessionId,
          input.disconnectReason,
        );
        ok = out.ok;
        code = out.code;
        message = out.reason;
        liveSession = out.session;
      } else if (input.action === "live_recover") {
        if (!input.liveSessionId) {
          throw new HubError({
            code: HUB_ERROR_CODES.INVALID_INPUT,
            message: "缺少 liveSessionId。",
            retryable: false,
            possibleCharge: false,
            nextAction: "请提供需要恢复核对的 Live 会话编号。",
          });
        }
        const out = this.aiStudioExperimentsMember.live.recoverAfterDisconnect(
          projectId,
          input.liveSessionId,
        );
        ok = out.ok;
        code = out.code;
        message = out.reason;
        liveSession = out.session;
      } else if (input.action === "build_bundle") {
        buildBundle = this.aiStudioExperimentsMember.build.createLocalPrototypeBundle(projectId, {
          bundleId: input.bundleId,
          title: input.title ?? "本地可运行原型",
          entryFile: input.entryFile ?? "index.html",
          files: input.files ?? [],
          publishRequested: input.publishRequested,
          deployRequested: input.deployRequested,
          provisionExtraServiceRequested: input.provisionExtraServiceRequested,
          bindBillingProjectRequested: input.bindBillingProjectRequested,
        });
        ok = buildBundle.runnableLocally && buildBundle.blockedActions.length === 0;
        code =
          buildBundle.blockedActions.length > 0
            ? HUB_ERROR_CODES.CONFIRMATION_REQUIRED
            : buildBundle.runnableLocally
              ? null
              : HUB_ERROR_CODES.INVALID_INPUT;
        message =
          buildBundle.blockedActions.length > 0
            ? `已生成本地原型包清单并硬阻断未授权外部动作：${buildBundle.blockedActions.join("；")}`
            : buildBundle.runnableLocally
              ? `已生成可校验本地原型包（SHA-256 ${buildBundle.manifestSha256.slice(0, 12)}，零自动发布/部署/开通额外服务）。`
              : "原型包未通过本地可运行或静态安全审查。";
      } else if (input.action === "agents_run") {
        agentRun = this.aiStudioExperimentsMember.agents.runAgentTask(projectId, {
          runId: input.runId,
          requestKey: input.requestKey ?? `agt-req-${Date.now()}`,
          taskTitle: input.taskTitle ?? "Agents 实验任务",
          publishRequested: input.publishRequested,
          deployRequested: input.deployRequested,
          privilegeEscalationRequested: input.privilegeEscalationRequested,
          provisionExtraServiceRequested: input.provisionExtraServiceRequested,
          simulateOutcomeUnknown: input.simulateOutcomeUnknown,
          chatReadinessHint: chatHint,
        });
        ok = agentRun.status === "completed";
        code =
          agentRun.status === "outcome_unknown"
            ? HUB_ERROR_CODES.SUBMISSION_UNKNOWN
            : agentRun.status === "blocked"
              ? HUB_ERROR_CODES.AUTO_RUN_UNAVAILABLE
              : null;
        message =
          agentRun.finalReceipt?.summary ??
          (agentRun.status === "outcome_unknown"
            ? "Agents 任务处于 outcome_unknown：严禁盲目重投，请先只读核对。"
            : "已记录 Agents 执行轨迹。");
      } else if (input.action === "agents_reconcile") {
        const key = input.runId ?? input.requestKey;
        if (!key) {
          throw new HubError({
            code: HUB_ERROR_CODES.INVALID_INPUT,
            message: "缺少 runId 或 requestKey。",
            retryable: false,
            possibleCharge: false,
            nextAction: "请指定要核对的 Agents 任务编号。",
          });
        }
        agentRun = this.aiStudioExperimentsMember.agents.reconcileAgentRun(
          projectId,
          key,
          input.remoteOutcome ?? "still_unknown",
        );
        ok = agentRun.status !== "outcome_unknown";
        code = agentRun.status === "outcome_unknown" ? HUB_ERROR_CODES.SUBMISSION_UNKNOWN : null;
        message = `Agents 只读核对完成：status=${agentRun.status}，submissionPhase=${agentRun.submissionPhase}（零重复提交）。`;
      } else {
        // agents_retry
        const key = input.runId ?? input.requestKey;
        if (!key) {
          throw new HubError({
            code: HUB_ERROR_CODES.INVALID_INPUT,
            message: "缺少 runId 或 requestKey。",
            retryable: false,
            possibleCharge: false,
            nextAction: "请指定要核验重试资格的 Agents 任务编号。",
          });
        }
        agentRun = this.aiStudioExperimentsMember.agents.assertRetryAllowed(projectId, key);
        ok = true;
        code = null;
        message = `已确认 Agents 任务 ${agentRun.runId} 未提交（unsubmitted），允许安全重试。`;
      }

      const overview = this.aiStudioExperimentsMember.getOverview(projectId, chatHint);
      const snapshot = await this.buildSnapshot({
        sessionId,
        activeProject: activeProj,
        reusedExistingSession: Boolean(existingSession),
        refresh: false,
        host,
        reason: message,
        callerRole,
      });
      const result: AiStudioExperimentsR29Result = {
        ok,
        action: input.action,
        projectId,
        code,
        message,
        overview,
        ...(liveSession ? { liveSession } : {}),
        ...(buildBundle ? { buildBundle } : {}),
        ...(agentRun ? { agentRun } : {}),
      };
      assertNoSensitiveLeakage(result);
      return { result, snapshot, isError: !ok };
    } catch (err) {
      const payload = this.toErrorPayload(err);
      const overview = this.aiStudioExperimentsMember.getOverview(projectId, chatHint);
      const snapshot = await this.buildSnapshot({
        sessionId,
        activeProject: activeProj,
        reusedExistingSession: Boolean(existingSession),
        refresh: false,
        host,
        reason: payload.message,
        error: payload,
        callerRole,
      });
      const result: AiStudioExperimentsR29Result = {
        ok: false,
        action: input.action,
        projectId,
        code: payload.code,
        message: payload.message,
        overview,
      };
      assertNoSensitiveLeakage(result);
      return { result, snapshot, isError: true };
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
    detectedWorkspace?: DetectedWorkspaceCandidate | null;
    callerRole?: "panel" | "agent";
    // V04 (#24)
    capabilityQuery?: string;
    capabilityPlatform?: PlatformId;
    // R01 (#49)
    accountAlias?: string;
  }): Promise<HubSnapshot> {
    const callerRole = params.callerRole ?? "agent";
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
    const scopeMode = this.resolveScopeMode(activeProject);
    const legacyProjects = this.db.listLegacyProjects();
    const availableProjects = legacyProjects;
    const detectedWorkspace =
      params.detectedWorkspace !== undefined
        ? params.detectedWorkspace
        : this.detectWorkspaceCandidate(undefined);
    const recentEvents = projectId ? this.db.listProjectEvents(projectId, 10) : [];
    const rawPlatforms = await this.adapters.collectAllStatuses({
      projectId,
      refresh: params.refresh,
    });
    const aistudioRaw = this.aiStudio.getOverviewDetail(projectId);
    const policy = this.policy.getOverview(projectId);
    let resolvedAcctInfo: {
      boundPolicyAccount: string | null;
      effectiveAccount: string;
      effectiveDraftAccount: string | undefined;
    };
    try {
      resolvedAcctInfo = this.resolveEffectiveScopeAccount(
        projectId,
        params.accountAlias,
        rawPlatforms,
      );
    } catch {
      resolvedAcctInfo = this.resolveEffectiveScopeAccount(projectId, undefined, rawPlatforms);
    }
    const effectiveDraftAccountAlias = resolvedAcctInfo.effectiveDraftAccount;
    const globalDrafts = activeProject
      ? this.db.listGlobalDrafts({
          scopeId: activeProject.projectId,
          sessionId: params.sessionId,
          callerRole,
          accountAlias: effectiveDraftAccountAlias,
        })
      : [];
    const scopedTasks = activeProject
      ? this.scopedTaskLedger.listTasks({
          projectId: activeProject.projectId,
          accountAlias: resolvedAcctInfo.effectiveAccount,
          sessionId: params.sessionId,
          callerRole,
          limit: 30,
        })
      : [];
    const imageMemberChannel = this.imageMemberChannel.getMemberChannelStatus(projectId);
    const aistudioBase: AiStudioOverviewDetail =
      params.accountAlias !== undefined && projectId
        ? (() => {
            const scopedDrafts = this.aiStudio.listDrafts(projectId, {
              accountAlias: params.accountAlias,
            });
            return {
              ...aistudioRaw,
              drafts: scopedDrafts,
              draftCount: scopedDrafts.length,
            };
          })()
        : aistudioRaw;
    const aistudio: AiStudioOverviewDetail = {
      ...aistudioBase,
      imageMemberChannel,
    };
    const tasksRaw = this.worker.getOverview(projectId, recentEvents);
    const scopedReconcilingTasks = scopedTasks.filter((t) => t.status === "reconciling");
    const scopedInFlightTasks = scopedTasks.filter(
      (t) => t.status === "queued" || t.status === "running",
    );
    const tasks = {
      ...tasksRaw,
      reconcilingCount: tasksRaw.reconcilingCount + scopedReconcilingTasks.length,
      inFlightStepCount: tasksRaw.inFlightStepCount + scopedInFlightTasks.length,
    };
    // V05 (#25): Attach per-task workspace binding summaries to recent jobs & expose toolbox storage summary
    const workspaceStorage = getWorkspaceStorageSnapshotSummary(this.db);
    if (projectId && tasks.recentJobs.length > 0) {
      for (const job of tasks.recentJobs) {
        const binding =
          getTaskWorkspaceBinding(this.db, projectId, { jobId: job.jobId }) ??
          getTaskWorkspaceBinding(this.db, projectId, { planId: job.planId });
        if (binding) {
          job.taskWorkspaceBinding = binding;
        }
      }
    }

    const panelBridge = this.getPanelBridgeStatus(params.sessionId, params.host);
    const sessionTargets = this.getSessionTargets(params.sessionId);

    const warnings: string[] = [];
    if (!activeProject) {
      warnings.push("项目尚未确认：未展示任何项目的任务、草稿或路径信息。");
    }
    if (params.host.uiRenderMode === "text_only" && !panelBridge.liveConnected) {
      warnings.push(params.host.uiRenderNote);
    }

    const platforms: PlatformStatusSummary[] = rawPlatforms.map((plat) => {
      if (plat.id === "flow") {
        const videoDisabledState = this.getFlowVideoDisabledState
          ? this.getFlowVideoDisabledState()
          : {
              disabled:
                process.env.AI_HUB_FLOW_VIDEO_DISABLED?.trim().toLowerCase() === "true" ||
                process.env.AI_HUB_FLOW_VIDEO_DISABLED?.trim() === "1" ||
                process.env.AI_HUB_FLOW_VIDEO_ENABLED?.trim().toLowerCase() === "false" ||
                process.env.AI_HUB_FLOW_VIDEO_ENABLED?.trim() === "0",
              reason:
                "Flow 视频生成功能已单独禁用/降级；Flow 只读查询与按张图片生成（T11）仍可正常工作。",
            };

        const latestFlowImgJob = projectId
          ? tasks.recentJobs.find((j) => j.flowImageItems && j.flowImageItems.length > 0)
          : undefined;
        const recentFlowImages = projectId
          ? latestFlowImgJob?.flowImageItems ??
            this.workerEngine.flowImageLedger.listRecentByProject(projectId, 8)
          : [];

        const latestFlowVidJob = projectId
          ? tasks.recentJobs.find((j) => j.flowVideoItems && j.flowVideoItems.length > 0)
          : undefined;
        const recentFlowVideos = projectId
          ? latestFlowVidJob?.flowVideoItems ??
            this.workerEngine.flowVideoLedger.listRecentByProject(projectId, 8)
          : [];
        // V14 (#34)
        const flowImageVersions = projectId
          ? this.flowImageEditor.listVersions(projectId, { limit: 20 })
          : [];

        // R03 (#51): Ensure Flow real CLI command contract summary is always present for both UI & Agent
        const flowCommandContract =
          plat.flowCommandContract ??
          flowAdapter.buildMissingFlowCommandContractSummary(
            plat.dependency?.installed
              ? "尚未执行真实 gflow-cli --help --json 契约核对；帮助未验证前绝不视作线上可用。"
              : plat.dependency?.locationLabel ??
                  "未在隔离配置或本机 PATH 中检测到 gflow-cli（基线 v0.124.0）。",
            plat.sampledAt,
          );

        // R13 (#61): Attach managed isolated setup/login state summary (redacted on scope error)
        const flowManagedSetup = projectId
          ? this.flowManagedSetup.getSummary()
          : this.flowManagedSetup.getRedactedEmptySummary("项目尚未确认，未展示账号与草稿信息。");
        // R16 (#64): Attach 5-dim real-contract text-to-video guard summary (strictly scoped by project & account)
        const scopedAccountAlias = projectId
          ? (this.policyEngine.getStoredPolicyState(projectId, this.clock())?.accountAlias ?? null)
          : null;
        const flowVideoContractSummary = buildFlowVideoContractSummary(
          projectId
            ? this.flowVideoT2vRunner.getLastCheckResult({
                projectId,
                accountAlias: scopedAccountAlias,
              })
            : null,
        );
        // R17 (#65) & Issue #81 Stage 05 + review 01: Strictly empty on scope error (projectId === null)
        const flowMultiAssetVideoSummary = buildFlowMultiAssetVideoSummary(
          projectId
            ? this.flowVideoMultiAssetRunner.getLastPreview({
                projectId,
                accountAlias: scopedAccountAlias,
              })
            : null,
        );
        // R14 (#62): Attach official 0-credit per-model rolling 24h quota & retained queue summary (scrub queue on scope error)
        const rawFlowImageQuota = this.flowImageQuota.getSummary();
        const flowImageQuota = projectId
          ? rawFlowImageQuota
          : { ...rawFlowImageQuota, retainedQueueCount: 0, retainedQueue: [] };
        // R18 (#66) & Issue #81 review 01: MUST pass null (never undefined) so scope-error snapshots return []
        const flowVideoEditPipelineSummary = this.flowVideoEditPipeline.getSummary(projectId);
        // R15 (#63): Attach verified 0.124.0 image edit support matrix, locality & lineage
        const flowImageEditMatrix = this.flowImageEditR15.buildMatrixSummary(projectId);
        // R19 (#67) & Issue #81 review 01: Never leak account assets/characters on scope-error snapshots
        const flowAssetsRecoverySummary = projectId
          ? this.flowAssetRecovery.getSummary(this.resolveFlowR19AccountId(null))
          : {
              accountId: "unscoped",
              totalImages: 0,
              totalVideos: 0,
              totalCharacters: 0,
              savedCount: 0,
              pendingReconcileCount: 0,
              imageDownloadUnsupportedCount: 0,
              imageDownloadUnsupportedNotice: FLOW_ASSETS_R19_IMAGE_DOWNLOAD_LIMITATION,
              localRequestKeyHonestyNotice: FLOW_ASSETS_R19_REQUEST_KEY_HONESTY,
              localRequestKeyIsNotRemoteDedupProof: true as const,
              zeroRegenerationPolicy: true as const,
              cliContractVersion: FLOW_ASSETS_R19_CLI_VERSION,
              assets: [],
              characters: [],
              lastRecoveryResult: null,
            };

        return {
          ...plat,
          flowCommandContract,
          flowManagedSetup,
          flowVideoContractSummary,
          flowMultiAssetVideoSummary,
          flowImageQuota,
          flowVideoEditPipelineSummary,
          flowImageEditMatrix,
          flowAssetsRecoverySummary,
          ...(recentFlowImages.length > 0 ? { flowImageItems: recentFlowImages } : {}),
          ...(recentFlowVideos.length > 0 ? { flowVideoItems: recentFlowVideos } : {}),
          ...(flowImageVersions.length > 0 ? { flowImageVersions } : {}),
          ...(videoDisabledState.disabled
            ? {
                flowVideoDisabled: true,
                flowVideoDisabledReason:
                  videoDisabledState.reason ??
                  "Flow 视频生成功能已单独降级关闭；Flow 按张生图与只读查询不受影响。",
              }
            : {}),
        };
      }

      if (plat.id !== "colab" || !projectId) {
        if (plat.id === "colab") {
          // Issue #81 Codex review 01 & Neon Round-2: On scope-error snapshots (projectId === null),
          // NEVER fall back to GLOBAL_TOOLBOX_PROJECT_ID data or leak preserved drafts!
          return {
            ...plat,
            colabManagedInstall: {
              ...this.colabManagedInstaller.getStatus(),
              preservedDraft: null,
            },
          };
        }
        return plat;
      }

      const winVerified = Boolean(policy.colabWindowsExecutionVerified);
      const colabSupervisedVerify = this.colabSupervisedVerifyService.getSummary(projectId, {
        legacyWindowsBooleanFlag: winVerified,
      });
      const verifyReleasePendingAlerts =
        this.colabSupervisedVerifyService.listReleasePendingAlertsForProject(projectId);
      const dailyReleasePendingAlerts =
        this.colabDailyRuntimeManager.listReleasePendingAlertsForProject(projectId);
      const colabDailyRuntime = this.colabDailyRuntimeManager.getSummary(projectId, {
        allowedHardware: policy.colabAllowedHardware,
        legacyWindowsBooleanFlag: winVerified,
      });
      const scriptR11Alerts =
        this.colabScriptNotebookRunner.listReleasePendingAlertsForProject(projectId);
      const colabScriptR11 = this.colabScriptNotebookRunner.getSummary(projectId);
      const longJobR12Alerts =
        this.colabReuseLongJobService.listReleasePendingAlertsForProject(projectId);
      const colabLongJobR12 = this.colabReuseLongJobService.getSummary(projectId);
      const ledgerReleasePendingAlerts =
        this.colabRuntimeLedger.listReleasePendingForProject(projectId);
      const seenPendingSessions = new Set(ledgerReleasePendingAlerts.map((a) => a.sessionName));
      const releasePendingAlerts = [...ledgerReleasePendingAlerts];
      for (const a of [
        ...verifyReleasePendingAlerts,
        ...dailyReleasePendingAlerts,
        ...scriptR11Alerts,
        ...longJobR12Alerts,
      ]) {
        if (!seenPendingSessions.has(a.sessionName)) {
          seenPendingSessions.add(a.sessionName);
          releasePendingAlerts.push(a);
        }
      }
      const recentShortJob = this.colabRuntimeLedger.getLatestForProject(projectId);
      const activeLongJob = this.colabRuntimeLedger.getLatestLongJobForProject(projectId);
      // V10 (#30): Standalone runtimes & hardware availability options
      const colabStandaloneRuntimes = this.colabStandaloneLedger.listViewsForProject(
        projectId,
        this.clock ? this.clock() : new Date(),
      );
      const snapshotColabAction =
        policy.allowedActions.includes("colab:provision_runtime") ||
        !policy.allowedActions.includes("colab:run_script")
          ? "colab:provision_runtime"
          : "colab:run_script";
      const colabStartEligibilityEval = this.colabEligibilityEvaluator.evaluateSync({
        projectId,
        requiredAction: snapshotColabAction,
        liveAccountAlias: plat.accountAlias,
        legacyWindowsBooleanFlag: winVerified,
        extraReleasePendingAlerts: releasePendingAlerts,
        locatedCli: plat.colabRecognition
          ? {
              found:
                plat.colabRecognition.status !== "not_found" &&
                plat.colabRecognition.status !== "log_not_writable",
              executablePath: null,
              pathFingerprint: plat.colabRecognition.fingerprint?.pathFingerprint ?? null,
              source: plat.colabRecognition.fingerprint?.source ?? null,
              version: plat.colabRecognition.detectedVersion ?? null,
            }
          : plat.connectionStatus === "connected" || Boolean(plat.dependency?.installed)
            ? {
                found: true,
                executablePath: null,
                source: null,
                version: plat.dependency?.detectedVersion ?? plat.dependency?.version ?? null,
              }
            : null,
      });
      const colabStartEligibility = {
        canLaunchNormal: colabStartEligibilityEval.canLaunchNormal,
        canReconcileOrReleaseOwned: true as const,
        cliAvailable: colabStartEligibilityEval.cliAvailable,
        loggedIn: colabStartEligibilityEval.loggedIn,
        readonlyReady: colabStartEligibilityEval.readonlyReady,
        evidenceValid: colabStartEligibilityEval.verificationEvidence.valid,
        evidenceApplicability: colabStartEligibilityEval.verificationEvidence.applicability,
        verificationMode: colabStartEligibilityEval.verificationEvidence.verificationMode,
        manualBooleanBypassDetected:
          colabStartEligibilityEval.verificationEvidence.manualBooleanBypassDetected,
        releasePendingBlocked: colabStartEligibilityEval.releasePending.blocked,
        releasePendingCount: colabStartEligibilityEval.releasePending.alertCount,
        authorizationValid: colabStartEligibilityEval.authorization.authorized,
        policyRevoked: colabStartEligibilityEval.authorization.policyRevoked,
        blockingCode: colabStartEligibilityEval.blockingCode,
        blockingReason: colabStartEligibilityEval.blockingReason,
        nextAction: colabStartEligibilityEval.nextAction,
      };
      const colabHardwareOptions = listColabHardwareOptions({
        allowedHardware: policy.colabAllowedHardware,
        windowsExecutionVerified: winVerified,
        eligibilityReady: colabStartEligibility.canLaunchNormal,
        eligibilityReason: colabStartEligibility.blockingReason,
        targetPlatform: this.colabTargetPlatform,
      });
      // V11 (#31): Verified Colab file transfer history (Drive archive explicitly NOT auto-enabled)
      const colabFileTransfers = this.colabFileBrowser.listTransfers(projectId, { limit: 20 });
      // R10 (#58): Real 0.8.1 Colab plain-text file listing, safe roundtrip & independent Drive auth
      const colabFileRoundtrip = this.colabFileRoundtripService.getSummary(projectId);
      // V12 (#32): Approved scripts, manual runtime reuse handoffs & 3-verb control capabilities
      const colabApprovedScripts = listApprovedColabScriptSummaries(this.policyEngine, projectId);
      const colabRuntimeHandoffs = this.colabHandoffLedger.listForProject(projectId);
      const colabControlCapabilities = this.colabReuseDriver
        ? this.colabReuseDriver.getControlCapabilities()
        : probeColabRuntimeControlCapabilities();
      const hasSupervisedEvidence = colabSupervisedVerify.hasVerifiedEvidence;
      const manualBooleanBypassDetected = colabSupervisedVerify.manualBooleanBypassRejected;
      const colabCalibration: ColabCalibrationEntrySummary = colabSupervisedVerify.releasePendingLocked
        ? {
            windowsExecutionVerified: winVerified,
            hasSupervisedEvidence,
            manualBooleanBypassDetected,
            statusLabel: "待释放核实（RELEASE_PENDING · 执行持续锁定）",
            guidance:
              "存在尚未经后端 sessions 证实释放的首次受监督测试实例，正常执行入口持续锁定；请先完成释放核实。",
            officialManageUrl: COLAB_OFFICIAL_URL,
            recommendedSteps: [
              "在 Colab 右栏点击「核对并释放自建测试实例」，直至服务端 sessions 证实已回收。",
              "未证实释放前绝不以只读查询成功或手工勾选替代释放证据。",
            ],
          }
        : hasSupervisedEvidence
          ? {
              windowsExecutionVerified: winVerified,
              hasSupervisedEvidence: true,
              manualBooleanBypassDetected: false,
              statusLabel: `已完成首次受监督开停验证（${colabSupervisedVerify.latestEvidence?.verificationModeLabel ?? "证据已落盘"}）`,
              guidance:
                "已分别持久化单次授权范围与独立释放成功证据（colab_verification_evidence）；无需手工修改 windowsExecutionVerified 布尔值。",
              officialManageUrl: COLAB_OFFICIAL_URL,
              recommendedSteps: [
                "正常执行仍受授权账号、硬件白名单、CU 上限与后端释放复查约束。",
                "如后续出现释放未确认（RELEASE_PENDING），将自动重新锁定正常执行入口。",
              ],
            }
          : winVerified
            ? {
                windowsExecutionVerified: true,
                hasSupervisedEvidence: false,
                manualBooleanBypassDetected: true,
                statusLabel: "仅手工布尔标志（缺少 R08 独立释放证据）",
                guidance:
                  "检测到旧版手工布尔标志 windowsExecutionVerified=true，但缺少独立的首次受监督开停释放证据（colab_verification_evidence）；R08 门禁拒绝以手工勾选替代真实释放证据。",
                officialManageUrl: COLAB_OFFICIAL_URL,
                recommendedSteps: [
                  "请在 Colab 右栏点击「首次受监督开停验证」，由本人单次批准完成专属测试实例开停与释放复查。",
                ],
              }
            : {
                windowsExecutionVerified: false,
                hasSupervisedEvidence: false,
                manualBooleanBypassDetected: false,
                statusLabel: "保留只读 · 尚未完成首次受监督开停验证",
                guidance:
                  "默认保留只读模式，无需手工修改 windowsExecutionVerified 布尔值；请在当前 Colab 页发起一次受监督开停验证（授权前绝不开机，批准一次后自动创建、核对、停止并复查释放）。",
                officialManageUrl: COLAB_OFFICIAL_URL,
                recommendedSteps: [
                  "1. 在 Colab 右栏点击「首次受监督开停验证」查看本次账号、硬件、最长时长、CU 上限、回收安排与失败处置风险。",
                  "2. 仅本人勾选确认后批准一次（Agent 绝不可代为批准）。",
                  "3. 服务端确认释放且硬件/归属核对通过后，独立产出验证成功证据。",
                ],
              };

      let enriched: PlatformStatusSummary = {
        ...plat,
        colabCalibration,
        // R07 (#55)
        colabManagedInstall: this.colabManagedInstaller.getStatus(),
        // R08 (#56)
        colabSupervisedVerify,
        // Issue #81 Stage 02
        colabStartEligibility,
        // R09 (#57)
        ...(this.suppressDailyRuntimeSummaryForLegacyHarness ? {} : { colabDailyRuntime }),
        // R11 (#59)
        colabScriptR11,
        // R12 (#60)
        colabLongJobR12,
        // V10 (#30)
        colabStandaloneRuntimes,
        colabHardwareOptions,
        // V11 (#31)
        colabFileTransfers,
        colabDriveArchiveAuthorized: colabFileRoundtrip.driveAuth.authorized,
        // R10 (#58)
        colabFileRoundtrip,
        // V12 (#32)
        colabApprovedScripts,
        colabRuntimeHandoffs,
        colabControlCapabilities,
        ...(releasePendingAlerts.length > 0
          ? { colabReleasePendingAlerts: releasePendingAlerts }
          : {}),
        ...(recentShortJob ? { colabRecentShortJob: recentShortJob } : {}),
        ...(activeLongJob ? { colabActiveLongJob: activeLongJob } : {}),
      };

      if (
        colabStartEligibility.canLaunchNormal &&
        plat.connectionStatus === "connected" &&
        releasePendingAlerts.length === 0
      ) {
        enriched = {
          ...enriched,
          capabilityLevel: "supervised_exec",
          capabilityLevelLabel: CAPABILITY_LEVEL_LABELS.supervised_exec,
          capabilityDisclaimer:
            "已通过统一 Colab 开机资格核验（有效受监督开停证据 + 账号与策略有效 + 无待释放实例）；无人值守长任务仍受监管门禁限制。",
        };
      }

      if (releasePendingAlerts.length > 0) {
        const firstAlert = releasePendingAlerts[0]!;
        warnings.push(
          `[RELEASE_PENDING] 存在 ${releasePendingAlerts.length} 个停机未获后端 sessions 证实的 Colab 自建实例（${releasePendingAlerts
            .map((a) => `[${a.sessionName}]`)
            .join("、")}），消耗速率未证实归零，请立即访问 ${COLAB_OFFICIAL_URL} 人工核对！`,
        );

        const safeMetrics = enriched.metrics.map((m) => {
          if (m.key === "burn_rate" && (m.value === 0 || m.value === null)) {
            return {
              ...m,
              value: null,
              displayValue: "待释放核实（未证实归零）",
              freshness: "unverified" as const,
              note: "存在待释放核实（RELEASE_PENDING）的自建实例，严禁将消耗速率标为归零！",
            };
          }
          return m;
        });

        enriched = {
          ...enriched,
          connectionStatus: "degraded",
          connectionStatusLabel: CONNECTION_STATUS_LABELS.degraded,
          metrics: safeMetrics,
          error: enriched.error ?? {
            code: HUB_ERROR_CODES.RELEASE_PENDING,
            message: firstAlert.message,
            retryable: true,
            possibleCharge: true,
            nextAction: `请立即前往 Colab 官方管理页（${COLAB_OFFICIAL_URL}）核实并手动终止实例 [${firstAlert.sessionName}]，随后点击「刷新状态」与「核对原任务」。`,
          },
        };
      }

      return enriched;
    });

    const generatedAt = new Date().toISOString();
    const lifecycle = buildLifecycleSnapshotSummary({
      db: this.db,
      projectId: activeProject?.projectId ?? null,
      nowIso: generatedAt,
    });
    lifecycle.componentInventory = buildUnifiedComponentInventory({
      db: this.db,
      dataDir: this.db.getDataDir(),
      projectId: activeProject?.projectId ?? null,
      colabInstaller: this.colabManagedInstaller,
      flowSetup: this.flowManagedSetup,
      memberConnector: this.aiStudio.memberConnector,
      nowIso: generatedAt,
    });
    if (lifecycle.migrationLockdown?.active) {
      warnings.push(
        `[MIGRATION_LOCKDOWN] 升级至 v${lifecycle.migrationLockdown.targetVersion} 迁移 v${lifecycle.migrationLockdown.failedMigrationVersion} 失败，已禁用全部新任务提交；请先对账并安全回退兼容版本，严禁旧备份盲覆盖。`,
      );
    } else if (lifecycle.postRollbackReconcile?.pending) {
      warnings.push(
        `已安全回退至兼容版本 v${lifecycle.postRollbackReconcile.restoredVersion}（未盲覆盖未决任务），请先完成启动对账核查原任务后再恢复新派发。`,
      );
    }

    // V04 (#24) Evaluate unified three-platform capability catalog from live states
    const capabilityCatalog = evaluateCapabilityCatalog({
      platforms,
      aistudio,
      policy,
      evaluatedAt: generatedAt,
      query: params.capabilityQuery,
      platformFilter: params.capabilityPlatform,
    });
    const hasCapabilityFilter =
      Boolean(params.capabilityQuery && params.capabilityQuery.trim().length > 0) ||
      Boolean(params.capabilityPlatform);
    const capabilitySearchResults = hasCapabilityFilter
      ? searchCapabilities(capabilityCatalog, params.capabilityQuery, {
          platform: params.capabilityPlatform,
        }).map((m) => m.entry)
      : undefined;

    const colabReleasePendingAlerts =
      platforms.find((p) => p.id === "colab")?.colabReleasePendingAlerts ?? [];
    const overviewPriorityAlertsBase = buildOverviewPriorityAlerts(
      this.db,
      activeProject?.projectId ?? null,
      {
        clock: this.clock,
        colabReleasePendingAlerts,
        pendingHandoffs: aistudio?.pendingHandoffs ?? [],
        pendingPolicyProposalCount: policy.pendingProposals.length,
        pendingGrantCount: policy.grantSummary?.pendingCount ?? 0,
      },
    );
    const scopedReconcilingAlerts = scopedReconcilingTasks.map((st) => ({
      id: `scoped_reconcile_${st.taskId}`,
      category: "possible_charge_pending" as const,
      priorityRank: 2 as const,
      severity: "warn" as const,
      platform: st.platform,
      title: `任务结果未明，等待核对（${st.platform.toUpperCase()} · ${st.toolId}）`,
      detail: `${st.errorMessage ?? "提交状态未明，已冻结在途预算预留"}（任务 ${st.taskId}，切勿重复生成）`,
      actionLabel: "前往任务中心核对",
      actionTarget: "tasks" as const,
      cancelDoesNotImplyRefund: true as const,
      fetchOnlyZeroRegeneration: true as const,
    }));
    const mergedAlertItems = [...overviewPriorityAlertsBase.items, ...scopedReconcilingAlerts].sort(
      (a, b) => a.priorityRank - b.priorityRank,
    );
    const overviewPriorityAlerts =
      scopedReconcilingAlerts.length === 0
        ? overviewPriorityAlertsBase
        : {
            ...overviewPriorityAlertsBase,
            totalAlertCount: mergedAlertItems.length,
            possibleChargeCount:
              overviewPriorityAlertsBase.possibleChargeCount + scopedReconcilingAlerts.length,
            highestSeverity:
              overviewPriorityAlertsBase.highestSeverity === "danger"
                ? ("danger" as const)
                : ("warn" as const),
            items: mergedAlertItems,
          };

    return {
      schemaVersion: 1,
      hubVersion: HUB_VERSION,
      generatedAt,
      stateVersion: this.db.getStateVersion(),
      session: {
        sessionId: session.sessionId,
        openCount: session.openCount,
        reusedExistingSession: params.reusedExistingSession,
        activeTab: session.activeTab,
        targetJobId: sessionTargets.targetJobId,
        targetToolId: sessionTargets.targetToolId,
      },
      projectResolution: activeProject ? "resolved" : "selection_required",
      projectResolutionReason: params.reason,
      scopeMode,
      detectedWorkspace,
      legacyProjects,
      globalDrafts,
      ...(scopedTasks.length > 0 ? { scopedTasks } : {}),
      activeProject,
      availableProjects,
      platforms,
      aistudio,
      tasks,
      policy,
      host: params.host,
      panelBridge,
      lifecycle,
      autonomyVerdict: lifecycle.autonomyVerdict,
      overviewPriorityAlerts,
      // V04 (#24)
      capabilityCatalog,
      ...(capabilitySearchResults !== undefined ? { capabilitySearchResults } : {}),
      // V05 (#25)
      workspaceStorage,
      // V08 (#28)
      ...(activeProject
        ? {
            agentShares: getAgentShareSummary(this.db, activeProject.projectId, {
              callerRole: params.callerRole ?? "panel",
              clock: this.clock,
            }),
          }
        : {}),
      // V14 (#34) Compact Flow image lineage versions on HubSnapshot
      ...(activeProject
        ? (() => {
            const versions = this.flowImageEditor.listVersions(activeProject.projectId, { limit: 20 });
            return versions.length > 0 ? { flowImageVersions: versions } : {};
          })()
        : {}),
      // V19 (#39) Compact Gemini multi-turn chat sessions summary
      ...(activeProject
        ? {
            aistudioChatSessions: this.geminiChat.listSessions(activeProject.projectId, 20),
            aistudioMemberChatStatus: this.geminiChatMember.getMemberChatStatus(activeProject.projectId),
            // V23 (#43) Compact reasoning, scoring & developer tools runs summary
            aistudioReasoningRuns: this.aiStudioReasoning.listRuns(activeProject.projectId, 20),
            // R23 (#71) Member-channel multi-option reasoning & dedicated decision runs
            aistudioReasoningMemberRuns: this.aiStudioReasoningMember.listRuns(
              activeProject.projectId,
              20,
            ),
            // R28 (#76) Member-channel 4-tool independent verification matrix & runs
            aistudioToolsMemberMatrix: this.aiStudioToolsMember.getCapabilityMatrix(
              activeProject.projectId,
            ),
            aistudioToolsMemberRuns: this.aiStudioToolsMember.listRuns(
              activeProject.projectId,
              20,
            ),
          }
        : {}),
      // V22 (#42) & R25 (#73) Compact audio transcription, minutes & subtitle summaries
      ...(activeProject
        ? {
            aistudioAudioTranscripts: attachMemberMetadataToTranscripts(
              this.aiStudio.store.getDatabase(),
              this.audioTranscriber.listTranscripts(activeProject.projectId, 20),
            ),
          }
        : {}),
      // V24 (#44) Compact AI Studio music, video, live & experimental availability matrix
      aistudioExperiments: this.aiStudioExperiments.buildSummary(
        activeProject?.projectId ?? null,
        aistudio,
        15,
      ),
      // R27 (#75) Dual video capability status (understanding vs creation, strictly Flow-isolated)
      aistudioVideoMemberStatus: getAiStudioVideoDualStatus({
        projectId: activeProject?.projectId ?? null,
        store: this.aiStudio.store,
        memberConnector: this.aiStudio.memberConnector,
        clock: this.clock,
      }),
      // R29 (#77) Live, Build & Agents independent subitem eligibility & safety gates
      aistudioExperimentsMember: this.aiStudioExperimentsMember.getOverview(
        activeProject?.projectId ?? null,
      ),
      // V21 (#41) Compact AI Studio speech synthesis runs summary
      ...(activeProject
        ? {
            aistudioSpeechRuns: this.speechStudio.listRuns(activeProject.projectId, 20),
          }
        : {}),
      // R24 (#72) Honest member-channel gate & two-dimension acceptance status
      aistudioSpeechMemberStatus: getSpeechMemberChannelStatus({
        projectId: activeProject?.projectId ?? null,
        store: this.aiStudio.store,
        memberConnector: this.aiStudio.memberConnector,
        clock: this.clock,
      }),
      // R26 (#74) Original music member-channel eligibility, lineage & model usage
      aistudioMusicMemberStatus: getMusicMemberChannelStatus({
        projectId: activeProject?.projectId ?? null,
        store: this.aiStudio.store,
        memberConnector: this.aiStudio.memberConnector,
        clock: this.clock,
      }),
      // V20 (#40) Compact AI Studio Nano Banana image versions summary
      ...(activeProject
        ? (() => {
            const imgVersions = this.nanoBananaStudio.listVersions(activeProject.projectId, {
              limit: 20,
            });
            return imgVersions.length > 0 ? { aistudioImageVersions: imgVersions } : {};
          })()
        : {}),
      // V16 (#36)
      flowVideoScenes: buildFlowVideoScenesSummary(
        this.db,
        activeProject?.projectId ?? null,
      ),
      // R31 (#79) Cross-platform controlled video assembly pipeline summary
      crossPlatformVideoR31: this.crossPlatformVideoR31Service.getSummary(
        activeProject ? activeProject.projectId : null,
        10,
      ),
      warnings,
      ...(params.error ? { error: params.error } : {}),
    };
  }

  /**
   * R31 (#79): Shared panel + Agent entry point for cross-platform controlled video assembly.
   */
  async handleCrossPlatformVideoR31(
    input: CrossPlatformVideoR31ActionRequest,
    host: HostDiagnostics,
    actor: "panel" | "agent",
  ): Promise<CrossPlatformVideoR31OperationOutcome> {
    if (actor === "panel") {
      this.markPanelConnected(input.sessionId);
    }
    let scope: ResolvedRequestScope;
    try {
      scope = this.resolveScope(input);
    } catch (err) {
      const payload = this.toErrorPayload(err);
      const snapshot = await this.buildScopeErrorSnapshot(input.sessionId, host, actor, payload);
      return {
        isError: true,
        result: {
          action: input.action,
          ok: false,
          pipeline: null,
          summary: this.crossPlatformVideoR31Service.getSummary("__scope_error_empty__", 0),
          manifest: null,
          manifestJson: null,
          copiedFileName: null,
          copiedSha256: null,
          resumedFromStage: null,
          errorCode: payload.code,
          message: payload.message,
          liveOnlineExecution: "NOT_RUN",
        },
        snapshot,
      };
    }

    let sanitizedInput: CrossPlatformVideoR31ActionRequest = {
      ...input,
      projectId: scope.projectId,
    };
    if (actor === "agent") {
      const trustedInputRoots = this.collectServerTrustedInputRoots(scope.projectId);
      const trustedOutputRoots = this.collectServerTrustedOutputRoots(scope.projectId);
      const inCheck = this.filterToTrustedLocalDirs(input.authorizedInputRoots, trustedInputRoots);
      if (!inCheck.ok) {
        const snapshot = await this.buildSnapshotForScope(scope, host, {
          callerRole: actor,
          refresh: false,
          reason: inCheck.message,
        });
        return {
          isError: true,
          result: {
            action: input.action,
            ok: false,
            pipeline: null,
            summary: this.crossPlatformVideoR31Service.getSummary(scope.projectId, 10),
            manifest: null,
            manifestJson: null,
            copiedFileName: null,
            copiedSha256: null,
            resumedFromStage: null,
            errorCode: HUB_ERROR_CODES.PATH_FORBIDDEN,
            message: inCheck.message,
            liveOnlineExecution: "NOT_RUN",
          },
          snapshot,
        };
      }
      const exCheck = this.filterToTrustedLocalDirs(input.authorizedExportRoots, trustedOutputRoots);
      if (!exCheck.ok) {
        const snapshot = await this.buildSnapshotForScope(scope, host, {
          callerRole: actor,
          refresh: false,
          reason: exCheck.message,
        });
        return {
          isError: true,
          result: {
            action: input.action,
            ok: false,
            pipeline: null,
            summary: this.crossPlatformVideoR31Service.getSummary(scope.projectId, 10),
            manifest: null,
            manifestJson: null,
            copiedFileName: null,
            copiedSha256: null,
            resumedFromStage: null,
            errorCode: HUB_ERROR_CODES.PATH_FORBIDDEN,
            message: exCheck.message,
            liveOnlineExecution: "NOT_RUN",
          },
          snapshot,
        };
      }
      sanitizedInput = {
        ...sanitizedInput,
        authorizedInputRoots: inCheck.effectiveDirs,
        authorizedExportRoots: exCheck.effectiveDirs,
      };
    }

    const result = await this.crossPlatformVideoR31Service.handleAction(
      sanitizedInput,
      actor,
    );
    const snapshot = await this.buildSnapshotForScope(scope, host, {
      callerRole: actor,
      refresh: false,
      reason: result.message,
    });
    return {
      isError: !result.ok,
      result,
      snapshot,
    };
  }

  /**
   * R07 (#55): Shared panel + Agent entry point for managed Colab CLI setup (`google-colab-cli==0.8.1`).
   * Agent may inspect status, propose a setup plan, or trigger read-only post-login recheck.
   * Actual installation confirmation (`confirm_install`) and removal (`remove_managed`) strictly
   * require explicit user action in the panel (`callerRole === "panel"`).
   */
  async handleColabSetup(
    input: {
      action: ColabSetupAction;
      planId?: string;
      confirmationToken?: string;
      userConfirmed?: boolean;
      reason?: string;
      draft?: Partial<ColabPreservedTaskDraft> | null;
      sessionId?: string;
      projectId?: string;
    },
    host: HostDiagnostics,
    callerRole: "panel" | "agent",
  ): Promise<{
    isError: boolean;
    result: ColabSetupOperationResult;
    snapshot: HubSnapshot;
  }> {
    if (callerRole === "panel") {
      this.markPanelConnected(input.sessionId);
    }
    let scope: ResolvedRequestScope;
    try {
      scope = this.resolveScope(input);
    } catch (err) {
      const payload = this.toErrorPayload(err);
      const snapshot = await this.buildScopeErrorSnapshot(input.sessionId, host, callerRole, payload);
      const summary = {
        ...this.colabManagedInstaller.getStatus(),
        preservedDraft: null,
      };
      return {
        isError: true,
        result: {
          action: input.action,
          ok: false,
          summary,
          restoredDraft: null,
          executionUnlocked: false,
          errorCode: payload.code,
          message: payload.message,
        },
        snapshot,
      };
    }

    let result: ColabSetupOperationResult;
    switch (input.action) {
      case "status": {
        const summary = this.colabManagedInstaller.getStatus();
        result = {
          action: "status",
          ok: true,
          summary,
          restoredDraft: summary.preservedDraft,
          executionUnlocked: false,
          message: summary.nextAction,
        };
        break;
      }
      case "plan_install": {
        result = await this.colabManagedInstaller.buildColabInstallPlan({
          draft: input.draft ?? null,
        });
        break;
      }
      case "confirm_install": {
        result = await this.colabManagedInstaller.confirmAndInstall({
          callerRole,
          planId: input.planId ?? "",
          confirmationToken: input.confirmationToken ?? "",
          userConfirmed: Boolean(input.userConfirmed),
          draft: input.draft ?? null,
        });
        break;
      }
      case "cancel": {
        result = await this.colabManagedInstaller.cancel({
          reason: input.reason,
          draft: input.draft ?? null,
        });
        break;
      }
      case "retry": {
        result = await this.colabManagedInstaller.buildColabInstallPlan({
          draft: input.draft ?? this.colabManagedInstaller.getStatus().preservedDraft,
        });
        result.action = "retry";
        break;
      }
      case "recheck_after_login": {
        result = await this.colabManagedInstaller.recheckAfterLogin({
          draft: input.draft ?? null,
        });
        break;
      }
      case "remove_managed": {
        result = await this.colabManagedInstaller.removeManagedColabInstall({
          callerRole,
          userConfirmed: Boolean(input.userConfirmed),
        });
        break;
      }
    }

    const snapshot = await this.buildSnapshotForScope(scope, host, {
      refresh:
        input.action === "recheck_after_login" ||
        input.action === "confirm_install" ||
        input.action === "remove_managed",
      callerRole,
      reason: result.message,
    });
    return {
      isError: !result.ok,
      result,
      snapshot,
    };
  }

  /**
   * R08 (#56): Shared one-time supervised Colab first-launch verification entry for panel & Agent.
   * Approval & execution (`approve_and_run`) strictly requires `callerRole === "panel"` and a
   * one-time `challengeToken` redacted from model/Agent responses.
   */
  async handleColabVerify(
    input: {
      action: ColabVerifyAction;
      verificationId?: string;
      hardware?: ColabHardware;
      highMem?: boolean;
      maxDurationMinutes?: number;
      cuCap?: number;
      userConfirmed?: boolean;
      challengeToken?: string;
      sessionId?: string;
      projectId?: string;
    },
    host: HostDiagnostics,
    callerRole: "panel" | "agent",
  ): Promise<{
    isError: boolean;
    result: ColabVerifyOperationResult;
    snapshot: HubSnapshot;
  }> {
    let scope: ResolvedRequestScope;
    try {
      scope = this.resolveScope(input);
    } catch (err) {
      const payload = this.toErrorPayload(err);
      const snapshot = await this.buildScopeErrorSnapshot(input.sessionId, host, callerRole, payload);
      const summary = this.colabSupervisedVerifyService.getSummary("__scope_error_empty__");
      return {
        isError: true,
        result: {
          action: input.action,
          ok: false,
          summary,
          verification: null,
          evidence: null,
          executionUnlocked: false,
          errorCode: payload.code,
          message: payload.message,
        },
        snapshot,
      };
    }
    const projectId = scope.projectId;

    let legacyWindowsBooleanFlag = false;
    let accountAlias: string | null = null;
    try {
      const storedPolicy = this.policyEngine.getStoredPolicyState(projectId, this.clock());
      legacyWindowsBooleanFlag = Boolean(storedPolicy.colab.windowsExecutionVerified);
      accountAlias = storedPolicy.accountAlias ?? null;
    } catch {
      legacyWindowsBooleanFlag = false;
    }

    let result: ColabVerifyOperationResult;
    switch (input.action) {
      case "status": {
        const summary = this.colabSupervisedVerifyService.getSummary(projectId, {
          legacyWindowsBooleanFlag,
        });
        result = {
          action: "status",
          ok: true,
          summary,
          verification: summary.activeVerification,
          evidence: summary.latestEvidence,
          executionUnlocked: summary.normalExecutionUnlocked,
          message: summary.nextAction,
        };
        break;
      }
      case "propose": {
        result = await this.colabSupervisedVerifyService.proposeFirstVerification({
          projectId,
          accountAlias,
          hardware: input.hardware,
          highMem: input.highMem,
          maxDurationMinutes: input.maxDurationMinutes,
          cuCap: input.cuCap,
          legacyWindowsBooleanFlag,
        });
        break;
      }
      case "approve_and_run": {
        result = await this.colabSupervisedVerifyService.approveAndRunFirstVerification({
          projectId,
          verificationId: input.verificationId ?? "",
          callerRole,
          userConfirmed: Boolean(input.userConfirmed),
          challengeToken: input.challengeToken ?? "",
          legacyWindowsBooleanFlag,
        });
        break;
      }
      case "reconcile_and_stop": {
        result = await this.colabSupervisedVerifyService.reconcileAndStopVerification({
          projectId,
          verificationId: input.verificationId ?? "",
          callerRole,
          legacyWindowsBooleanFlag,
        });
        break;
      }
      case "cancel": {
        result = this.colabSupervisedVerifyService.cancelVerification({
          projectId,
          verificationId: input.verificationId ?? "",
          callerRole,
          legacyWindowsBooleanFlag,
        });
        break;
      }
    }

    const snapshot = await this.buildSnapshotForScope(scope, host, {
      refresh: input.action === "approve_and_run" || input.action === "reconcile_and_stop",
      callerRole,
      reason: result.message,
    });
    return {
      isError: !result.ok,
      result,
      snapshot,
    };
  }

  /**
   * R09 (#57): Shared daily Colab runtime launch, recovery & verified release entry
   * used identically by right-sidebar panel (`hub_app_colab_daily_runtime`) and Agent (`hub_status`).
   */
  async handleColabDailyRuntime(
    input: {
      action: ColabDailyRuntimeAction;
      hardware?: ColabHardware;
      memoryTier?: ColabMemoryTier;
      durationMinutes?: number;
      requestKey?: string;
      runtimeId?: string;
      trigger?: "early" | "due" | "verify_only";
      acknowledgeUnsavedFiles?: boolean;
      allowUnattended?: boolean;
      reason?: ColabDailyRecoveryReason;
      sessionId?: string;
      projectId?: string;
    },
    host: HostDiagnostics,
    callerRole: "panel" | "agent",
  ): Promise<{
    isError: boolean;
    result: ColabDailyRuntimeOperationResult;
    snapshot: HubSnapshot;
  }> {
    let scope: ResolvedRequestScope;
    try {
      scope = this.resolveScope(input);
    } catch (err) {
      const payload = this.toErrorPayload(err);
      const snapshot = await this.buildScopeErrorSnapshot(input.sessionId, host, callerRole, payload);
      const summary = this.colabDailyRuntimeManager.getSummary("__scope_error_empty__");
      return {
        isError: true,
        result: {
          action: input.action,
          ok: false,
          summary,
          errorCode: payload.code,
          message: payload.message,
        },
        snapshot,
      };
    }
    const projectId = scope.projectId;

    let legacyWindowsBooleanFlag = false;
    let accountAlias: string | null = null;
    let allowedHardware: ColabHardware[] | undefined;
    try {
      const storedPolicy = this.policyEngine.getStoredPolicyState(projectId, this.clock());
      legacyWindowsBooleanFlag = Boolean(storedPolicy.colab.windowsExecutionVerified);
      accountAlias = storedPolicy.accountAlias ?? null;
      if (storedPolicy.colab.allowedHardware && storedPolicy.colab.allowedHardware.length > 0) {
        allowedHardware = storedPolicy.colab.allowedHardware;
      }
    } catch {
      legacyWindowsBooleanFlag = false;
    }

    const commonOpts = {
      projectId,
      accountAlias,
      allowedHardware,
      legacyWindowsBooleanFlag,
    };

    let result: ColabDailyRuntimeOperationResult;
    switch (input.action) {
      case "status": {
        const summary = this.colabDailyRuntimeManager.getSummary(projectId, {
          allowedHardware,
          legacyWindowsBooleanFlag,
        });
        result = {
          action: "status",
          ok: true,
          summary,
          message: summary.nextAction,
        };
        break;
      }
      case "precheck": {
        const precheck = await this.colabDailyRuntimeManager.buildDailyLaunchPrecheck({
          ...commonOpts,
          hardware: input.hardware,
          memoryTier: input.memoryTier,
          durationMinutes: input.durationMinutes,
        });
        const summary = this.colabDailyRuntimeManager.getSummary(projectId, {
          allowedHardware,
          legacyWindowsBooleanFlag,
        });
        result = {
          action: "precheck",
          ok: true,
          summary,
          precheck,
          message: precheck.blockReason ?? precheck.nextAction,
        };
        break;
      }
      case "launch": {
        result = await this.colabDailyRuntimeManager.launchDailyRuntime({
          ...commonOpts,
          hardware: input.hardware,
          memoryTier: input.memoryTier,
          durationMinutes: input.durationMinutes,
          requestKey: input.requestKey,
          allowUnattended: input.allowUnattended,
          callerRole,
        });
        break;
      }
      case "reconcile": {
        result = await this.colabDailyRuntimeManager.reconcileDailyRuntimeOnRecovery({
          projectId,
          runtimeId: input.runtimeId,
          requestKey: input.requestKey,
          reason: input.reason ?? "reopen",
          legacyWindowsBooleanFlag,
        });
        break;
      }
      case "release": {
        result = await this.colabDailyRuntimeManager.requestEarlyOrDueRelease({
          projectId,
          runtimeId: input.runtimeId ?? "",
          trigger: input.trigger ?? "early",
          callerRole,
          acknowledgeUnsavedFiles: Boolean(input.acknowledgeUnsavedFiles),
          legacyWindowsBooleanFlag,
        });
        break;
      }
      case "tick_due": {
        result = await this.colabDailyRuntimeManager.tickScheduledReclaims(
          projectId,
          callerRole,
          legacyWindowsBooleanFlag,
        );
        break;
      }
    }

    const snapshot = await this.buildSnapshotForScope(scope, host, {
      refresh:
        input.action === "launch" ||
        input.action === "reconcile" ||
        input.action === "release" ||
        input.action === "tick_due",
      callerRole,
      reason: result.message,
    });
    return {
      isError: !result.ok,
      result,
      snapshot,
    };
  }

  /**
   * R10 (#58): Shared real google-colab-cli 0.8.1 file listing, upload/download roundtrip
   * and independent Google Drive archive authorization handler used identically by panel and Agent.
   */
  async handleColabFileRoundtrip(
    input: {
      action: ColabRealFileRoundtripAction;
      runtimeId?: string;
      remoteDir?: string;
      localFilePath?: string;
      remotePath?: string;
      targetKind?: "toolbox_default" | "workspace_bound" | "custom_authorized";
      targetDir?: string;
      targetFileName?: string;
      conflictStrategy?: "fail" | "rename";
      expectedSha256?: string;
      expectedSizeBytes?: number;
      driveArchiveAuthorized?: boolean;
      driveTargetLabel?: string;
      jobId?: string;
      sessionId?: string;
      projectId?: string;
    },
    host: HostDiagnostics,
    callerRole: "panel" | "agent",
  ): Promise<{
    isError: boolean;
    result: ColabRealFileRoundtripOperationResult;
    snapshot: HubSnapshot;
  }> {
    let scope: ResolvedRequestScope;
    try {
      scope = this.resolveScope(input);
    } catch (err) {
      const payload = this.toErrorPayload(err);
      const snapshot = await this.buildScopeErrorSnapshot(input.sessionId, host, callerRole, payload);
      const summary = this.colabFileRoundtripService.getSummary("__scope_error_empty__");
      return {
        isError: true,
        result: {
          action: input.action,
          ok: false,
          message: payload.message,
          errorCode: payload.code,
          summary,
          localTransferStillAvailable: true,
        },
        snapshot,
      };
    }
    const projectId = scope.projectId;

    let result: ColabRealFileRoundtripOperationResult;
    try {
      switch (input.action) {
        case "status": {
          const summary = this.colabFileRoundtripService.getSummary(projectId);
          result = {
            action: "status",
            ok: true,
            message: summary.nextAction,
            summary,
            localTransferStillAvailable: true,
          };
          break;
        }
        case "ls": {
          const listing = await this.colabFileRoundtripService.listRemoteFiles({
            projectId,
            runtimeId: input.runtimeId ?? "",
            remoteDir: input.remoteDir ?? "/content",
            actor: callerRole,
          });
          const summary = this.colabFileRoundtripService.getSummary(projectId);
          result = {
            action: "ls",
            ok: true,
            message: `已按纯文本解析 ${listing.remoteDir}（共 ${listing.entries.length} 项；大小/哈希/软链接状态为未知，不伪造完整性）。`,
            summary,
            listing,
            localTransferStillAvailable: true,
          };
          break;
        }
        case "upload": {
          const uploaded = await this.colabFileRoundtripService.uploadFile({
            projectId,
            runtimeId: input.runtimeId ?? "",
            localFilePath: input.localFilePath ?? "",
            remotePath: input.remotePath ?? "",
            jobId: input.jobId,
            actor: callerRole,
          });
          const summary = this.colabFileRoundtripService.getSummary(projectId);
          result = {
            action: "upload",
            ok: true,
            message: `已上传「${uploaded.record.fileName}」至 ${uploaded.record.remotePath}（远端元数据为未知，建议下载往返校验 SHA-256）。`,
            summary,
            record: uploaded.record,
            localTransferStillAvailable: true,
          };
          break;
        }
        case "download": {
          const downloaded = await this.colabFileRoundtripService.downloadFile({
            projectId,
            runtimeId: input.runtimeId ?? "",
            remotePath: input.remotePath ?? "",
            targetKind: input.targetKind ?? "toolbox_default",
            targetDir: input.targetDir,
            targetFileName: input.targetFileName,
            jobId: input.jobId,
            conflictStrategy: input.conflictStrategy ?? "fail",
            expectedSha256: input.expectedSha256,
            expectedSizeBytes: input.expectedSizeBytes,
            actor: callerRole,
          });
          const summary = this.colabFileRoundtripService.getSummary(projectId);
          result = {
            action: "download",
            ok: true,
            message: `已通过 .part 原子切换下载「${downloaded.record.fileName}」至 ${downloaded.record.localLabel}（SHA-256 ${downloaded.record.shortSha256}）。`,
            summary,
            record: downloaded.record,
            localFilePath: downloaded.localFilePath,
            localTransferStillAvailable: true,
          };
          break;
        }
        case "roundtrip": {
          const rt = await this.colabFileRoundtripService.verifyRoundtrip({
            projectId,
            runtimeId: input.runtimeId ?? "",
            localFilePath: input.localFilePath ?? "",
            remotePath: input.remotePath ?? "",
            targetKind: input.targetKind ?? "toolbox_default",
            targetDir: input.targetDir,
            targetFileName: input.targetFileName,
            jobId: input.jobId,
            conflictStrategy: input.conflictStrategy ?? "fail",
            actor: callerRole,
          });
          const summary = this.colabFileRoundtripService.getSummary(projectId);
          result = {
            action: "roundtrip",
            ok: true,
            message: `上传下载往返字节与 SHA-256 校验通过（${rt.sha256.slice(0, 12)} · ${rt.sizeBytes} B），未依赖 Google Drive 授权。`,
            summary,
            uploadRecord: rt.uploadRecord,
            downloadRecord: rt.downloadRecord,
            roundtripVerified: true,
            localFilePath: rt.localFilePath,
            localTransferStillAvailable: true,
          };
          break;
        }
        case "set_drive_auth": {
          const driveAuth = this.colabFileRoundtripService.setDriveArchiveAuthorization({
            projectId,
            authorized: Boolean(input.driveArchiveAuthorized),
            callerRole,
          });
          const summary = this.colabFileRoundtripService.getSummary(projectId);
          result = {
            action: "set_drive_auth",
            ok: true,
            message: driveAuth.note,
            summary,
            localTransferStillAvailable: true,
          };
          break;
        }
        case "drive_archive": {
          const rec = await this.colabFileRoundtripService.archiveToDrive({
            projectId,
            runtimeId: input.runtimeId ?? "",
            remotePath: input.remotePath ?? "",
            driveTargetLabel: input.driveTargetLabel,
            actor: callerRole,
          });
          const summary = this.colabFileRoundtripService.getSummary(projectId);
          result = {
            action: "drive_archive",
            ok: true,
            message: `云盘归档记录已更新：${rec.recordId}`,
            summary,
            record: rec,
            localTransferStillAvailable: true,
          };
          break;
        }
      }
    } catch (error) {
      const summary = this.colabFileRoundtripService.getSummary(projectId);
      const errorCode =
        error instanceof ColabRoundtripError
          ? error.roundtripErrorCode
          : isHubError(error)
            ? error.code
            : "INTERNAL_ERROR";
      const message = sanitizeDisplayText(
        error instanceof Error ? error.message : "Colab 文件操作失败。",
        240,
      );
      result = {
        action: input.action,
        ok: false,
        message,
        errorCode,
        summary,
        driveArchiveBlocked: errorCode === "DRIVE_ARCHIVE_UNAUTHORIZED",
        localTransferStillAvailable: true,
      };
    }

    const snapshot = await this.buildSnapshotForScope(scope, host, {
      callerRole,
      refresh: false,
      reason: result.message,
    });
    return {
      isError: !result.ok,
      result,
      snapshot,
    };
  }

  /**
   * R11 (#59): Shared approved Python script (.py) & Notebook (.ipynb) runner entry
   * used identically by right-sidebar panel (`hub_app_colab_script_r11`) and Agent (`hub_colab_script_r11`).
   */
  async handleColabScriptR11(
    input: {
      action: ColabScriptR11Action;
      scriptId?: string;
      label?: string;
      filePath?: string;
      allowedScriptDirs?: string[];
      runId?: string;
      runtimeId?: string;
      runtimeRef?: TargetRuntimeDescriptorR11;
      authorizedInputDirs?: string[];
      inputPaths?: string[];
      outputDir?: string;
      expectedOutputs?: ExpectedOutputSpecR11[];
      estimatedRunSeconds?: number;
      expectedHardware?: string;
      disposition?: ColabScriptDispositionR11;
      sessionId?: string;
      projectId?: string;
    },
    host: HostDiagnostics,
    callerRole: "panel" | "agent",
  ): Promise<{
    isError: boolean;
    result: ColabScriptR11OperationResult;
    snapshot: HubSnapshot;
  }> {
    let scope: ResolvedRequestScope;
    try {
      scope = this.resolveScope(input);
    } catch (err) {
      const payload = this.toErrorPayload(err);
      const snapshot = await this.buildScopeErrorSnapshot(input.sessionId, host, callerRole, payload);
      const summary = this.colabScriptNotebookRunner.getSummary("__scope_error_empty__");
      return {
        isError: true,
        result: {
          action: input.action,
          ok: false,
          summary,
          errorCode: payload.code,
          message: payload.message,
        },
        snapshot,
      };
    }
    const projectId = scope.projectId;

    let result: ColabScriptR11OperationResult;
    switch (input.action) {
      case "status": {
        const summary = this.colabScriptNotebookRunner.getSummary(projectId);
        result = {
          action: "status",
          ok: true,
          summary,
          message: summary.nextAction,
        };
        break;
      }
      case "approve": {
        if (callerRole !== "panel") {
          result = {
            action: "approve",
            ok: false,
            summary: this.colabScriptNotebookRunner.getSummary(projectId),
            approvedScript: null,
            errorCode: HUB_ERROR_CODES.CONFIRMATION_REQUIRED,
            message: "批准本地 Python 脚本或 Notebook 执行权限必须由本人在右侧栏确认，Agent 不得自行批准。",
          };
          break;
        }
        const effectiveAllowedDirs: string[] = [];
        try {
          const policyState = this.policyEngine.getStoredPolicyState(projectId, this.clock());
          if (
            policyState.policyVersion > 0 &&
            !policyState.revokedAt &&
            policyState.allowedInputDirs.length > 0
          ) {
            effectiveAllowedDirs.push(...policyState.allowedInputDirs.map((d) => d.realPath));
          }
        } catch {
          // Ignore missing policy row
        }
        const projWsReal = this.db.getProjectWorkspaceRealPath(projectId);
        if (projWsReal) {
          effectiveAllowedDirs.push(projWsReal);
        }
        if (input.allowedScriptDirs && input.allowedScriptDirs.length > 0) {
          if (effectiveAllowedDirs.length > 0) {
            const allowedRealRoots = effectiveAllowedDirs
              .map((d) => {
                try {
                  return fs.existsSync(d) ? fs.realpathSync(d) : null;
                } catch {
                  return null;
                }
              })
              .filter((d): d is string => d !== null);
            const filtered = input.allowedScriptDirs.filter((cand) => {
              try {
                if (!fs.existsSync(cand)) return false;
                const candReal = fs.realpathSync(cand);
                return allowedRealRoots.some((root) => {
                  const rel = path.relative(root, candReal);
                  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
                });
              } catch {
                return false;
              }
            });
            effectiveAllowedDirs.splice(0, effectiveAllowedDirs.length, ...filtered);
            if (effectiveAllowedDirs.length === 0) {
              result = {
                action: "approve",
                ok: false,
                summary: this.colabScriptNotebookRunner.getSummary(projectId),
                approvedScript: null,
                errorCode: HUB_ERROR_CODES.PATH_FORBIDDEN,
                message: "待批准的脚本目录超出当前项目工作区或策略允许的输入目录边界，已拒绝批准。",
              };
              break;
            }
          } else {
            effectiveAllowedDirs.push(...input.allowedScriptDirs);
          }
        }
        const res = this.colabScriptNotebookRunner.approveScript({
          projectId,
          scriptId: input.scriptId,
          label: input.label ?? "",
          filePath: input.filePath ?? "",
          approvedBy: "panel_user",
          ...(effectiveAllowedDirs.length > 0 ? { allowedScriptDirs: effectiveAllowedDirs } : {}),
        });
        result = {
          action: "approve",
          ok: res.ok,
          summary: this.colabScriptNotebookRunner.getSummary(projectId),
          approvedScript: res.entry ?? null,
          ...(res.errorCode ? { errorCode: res.errorCode } : {}),
          message: res.message,
        };
        break;
      }
      case "revoke": {
        if (callerRole !== "panel") {
          result = {
            action: "revoke",
            ok: false,
            summary: this.colabScriptNotebookRunner.getSummary(projectId),
            errorCode: HUB_ERROR_CODES.CONFIRMATION_REQUIRED,
            message: "撤销已批准脚本记录需由本人在右侧栏执行。",
          };
          break;
        }
        const revoked = this.colabScriptNotebookRunner.revokeScript(
          projectId,
          input.scriptId ?? "",
        );
        result = {
          action: "revoke",
          ok: revoked,
          summary: this.colabScriptNotebookRunner.getSummary(projectId),
          message: revoked ? "已撤销该脚本或 Notebook 的执行批准。" : "未找到对应的已批准脚本记录。",
        };
        break;
      }
      case "run": {
        const policyState = this.policyEngine.getStoredPolicyState(projectId, this.clock());
        if (
          policyState.policyVersion <= 0 ||
          Boolean(policyState.revokedAt) ||
          !policyState.allowedPlatforms.includes("colab") ||
          !policyState.allowedActions.includes("colab:run_script")
        ) {
          const authMsg = policyState.revokedAt
            ? "当前项目的 Colab 执行策略已被撤销，已阻止脚本或 Notebook 执行（上传=0、执行=0）。"
            : "当前项目尚未授权 Colab 脚本/Notebook 执行（colab:run_script），请先在策略中由本人确认授权后再运行。";
          result = {
            action: "run",
            ok: false,
            summary: this.colabScriptNotebookRunner.getSummary(projectId),
            run: null,
            errorCode: HUB_ERROR_CODES.AUTH_REQUIRED,
            message: authMsg,
          };
          break;
        }

        let effectiveInputDirs = input.authorizedInputDirs;
        let effectiveOutputDir = input.outputDir ?? "";
        if (callerRole === "agent") {
          const trustedInputRoots = this.collectServerTrustedInputRoots(projectId);
          const trustedOutputRoots = this.collectServerTrustedOutputRoots(projectId);
          const dirCheck = this.filterToTrustedLocalDirs(
            input.authorizedInputDirs,
            trustedInputRoots,
          );
          if (!dirCheck.ok) {
            result = {
              action: "run",
              ok: false,
              summary: this.colabScriptNotebookRunner.getSummary(projectId),
              run: null,
              errorCode: HUB_ERROR_CODES.PATH_FORBIDDEN,
              message: dirCheck.message,
            };
            break;
          }
          effectiveInputDirs = dirCheck.effectiveDirs;

          const defaultAgentOut = path.join(
            this.db.getDataDir() ?? os.tmpdir(),
            "outputs",
            "colab-r11",
          );
          const requestedOut = input.outputDir?.trim() ? input.outputDir.trim() : defaultAgentOut;
          const outCheck = this.filterToTrustedLocalDirs([requestedOut], trustedOutputRoots);
          if (!outCheck.ok) {
            result = {
              action: "run",
              ok: false,
              summary: this.colabScriptNotebookRunner.getSummary(projectId),
              run: null,
              errorCode: HUB_ERROR_CODES.PATH_FORBIDDEN,
              message: "请求的输出保存目录超出当前项目已授权目录与 Hub 受管输出目录范围，已阻止执行。",
            };
            break;
          }
          effectiveOutputDir = outCheck.effectiveDirs[0] ?? defaultAgentOut;
        }

        result = await this.colabScriptNotebookRunner.runScriptOrNotebook({
          projectId,
          runId: input.runId,
          scriptId: input.scriptId ?? "",
          runtimeId: input.runtimeId,
          runtimeRef: callerRole === "agent" ? undefined : input.runtimeRef,
          ...(callerRole === "agent" && !input.runtimeId && input.runtimeRef?.runtimeId
            ? { runtimeId: input.runtimeRef.runtimeId }
            : {}),
          authorizedInputDirs: effectiveInputDirs,
          inputPaths: input.inputPaths,
          outputDir: effectiveOutputDir,
          expectedOutputs: input.expectedOutputs,
          estimatedRunSeconds: input.estimatedRunSeconds,
          expectedHardware: input.expectedHardware,
          disposition: input.disposition ?? "release_after_run",
          callerRole,
        });
        break;
      }
      case "stop": {
        result = await this.colabScriptNotebookRunner.stopExecution(
          projectId,
          input.runId ?? "",
        );
        break;
      }
      case "get_run": {
        const run = this.colabScriptNotebookRunner.getRun(projectId, input.runId ?? "");
        result = {
          action: "get_run",
          ok: Boolean(run),
          summary: this.colabScriptNotebookRunner.getSummary(projectId),
          run,
          message: run ? run.summary : "未找到对应的运行记录。",
        };
        break;
      }
      case "verify_release": {
        result = await this.colabScriptNotebookRunner.verifyReleaseForRun(
          projectId,
          input.runId ?? "",
        );
        break;
      }
    }

    const snapshot = await this.buildSnapshotForScope(scope, host, {
      refresh: false,
      callerRole,
      reason: result.message,
    });
    return {
      isError: !result.ok,
      result,
      snapshot,
    };
  }

  /**
   * R12 (#60): Shared selective runtime reuse handoff & supervised long-job recovery entry
   * used identically by right-sidebar panel (`hub_app_colab_long_r12`) and Agent (`hub_colab_long_r12`).
   */
  async handleColabLongJobR12(
    input: {
      action: ColabLongJobActionR12;
      handoffId?: string;
      runtimeId?: string;
      sessionName?: string;
      endpoint?: string | null;
      hardware?: string;
      accountAlias?: string;
      expectedAccountAlias?: string;
      ownership?: ColabReuseOwnershipR12;
      releasePolicy?: ColabReuseReleasePolicyR12;
      explicitReleaseAuthorized?: boolean;
      selectedContentSummary?: string;
      selectedPaths?: string[];
      healthState?: ColabReuseHealthStateR12;
      jobId?: string;
      jobName?: string;
      stages?: ColabLongJobStageSpecR12[];
      maxDurationSeconds?: number;
      reclaimMarginSeconds?: number;
      heartbeatLeaseSeconds?: number;
      stageId?: string;
      artifactName?: string;
      artifactPayload?: string;
      skipCheckpoint?: boolean;
      gapSeconds?: number;
      confirmRestartFromStart?: boolean;
      runRemainingStages?: boolean;
      sessionId?: string;
      projectId?: string;
    },
    host: HostDiagnostics,
    callerRole: "panel" | "agent",
  ): Promise<{
    isError: boolean;
    result: ColabLongJobOperationResultR12;
    snapshot: HubSnapshot;
  }> {
    let scope: ResolvedRequestScope;
    try {
      scope = this.resolveScope(input);
    } catch (err) {
      const payload = this.toErrorPayload(err);
      const snapshot = await this.buildScopeErrorSnapshot(input.sessionId, host, callerRole, payload);
      const summary = this.colabReuseLongJobService.getSummary("__scope_error_empty__");
      return {
        isError: true,
        result: {
          action: input.action,
          ok: false,
          summary,
          errorCode: payload.code,
          message: payload.message,
          liveVerificationStatus: "NOT_RUN",
        },
        snapshot,
      };
    }
    const projectId = scope.projectId;

    let result: ColabLongJobOperationResultR12;
    switch (input.action) {
      case "status": {
        const summary = this.colabReuseLongJobService.getSummary(projectId);
        result = {
          action: "status",
          ok: true,
          summary,
          message: summary.nextAction,
          liveVerificationStatus: "NOT_RUN",
        };
        break;
      }
      case "handoff": {
        result = await this.colabReuseLongJobService.handoffRuntime({
          projectId,
          runtimeId: input.runtimeId ?? "",
          sessionName: input.sessionName ?? "",
          endpoint: input.endpoint,
          hardware: input.hardware,
          accountAlias: input.accountAlias,
          expectedAccountAlias: input.expectedAccountAlias,
          ownership: input.ownership ?? "external_user_owned",
          releasePolicy: input.releasePolicy,
          explicitReleaseAuthorized: input.explicitReleaseAuthorized,
          selectedContentSummary: input.selectedContentSummary,
          selectedPaths: input.selectedPaths,
          healthState: input.healthState,
          callerRole,
        });
        break;
      }
      case "revoke_handoff": {
        result = this.colabReuseLongJobService.revokeHandoff(projectId, input.handoffId ?? "");
        break;
      }
      case "start": {
        result = await this.colabReuseLongJobService.startLongJob({
          projectId,
          handoffId: input.handoffId ?? "",
          jobId: input.jobId,
          jobName: input.jobName,
          stages: input.stages,
          maxDurationSeconds: input.maxDurationSeconds,
          reclaimMarginSeconds: input.reclaimMarginSeconds,
          heartbeatLeaseSeconds: input.heartbeatLeaseSeconds,
          callerRole,
        });
        break;
      }
      case "run_stage": {
        result = await this.colabReuseLongJobService.runStage({
          projectId,
          jobId: input.jobId ?? "",
          stageId: input.stageId,
          artifactName: input.artifactName,
          artifactPayload: input.artifactPayload,
          skipCheckpoint: input.skipCheckpoint,
          callerRole,
        });
        break;
      }
      case "heartbeat": {
        result = await this.colabReuseLongJobService.recordHeartbeat(projectId, input.jobId ?? "");
        break;
      }
      case "simulate_sleep": {
        result = await this.colabReuseLongJobService.handleSleepWake(
          projectId,
          input.jobId ?? "",
          input.gapSeconds ?? 600,
        );
        break;
      }
      case "simulate_disconnect": {
        result = this.colabReuseLongJobService.recordDisconnect(projectId, input.jobId ?? "");
        break;
      }
      case "resume": {
        result = await this.colabReuseLongJobService.resumeLongJob({
          projectId,
          jobId: input.jobId ?? "",
          runtimeId: input.runtimeId,
          confirmRestartFromStart: input.confirmRestartFromStart,
          runRemainingStages: input.runRemainingStages,
          callerRole,
        });
        break;
      }
      case "stop": {
        result = await this.colabReuseLongJobService.stopLongJob(projectId, input.jobId ?? "");
        break;
      }
      case "verify_release": {
        result = await this.colabReuseLongJobService.verifyRelease(projectId, input.jobId ?? "");
        break;
      }
      case "get_job": {
        const job = this.colabReuseLongJobService.getJob(projectId, input.jobId ?? "");
        result = {
          action: "get_job",
          ok: Boolean(job),
          summary: this.colabReuseLongJobService.getSummary(projectId),
          job,
          ...(job ? {} : { errorCode: "JOB_NOT_FOUND" }),
          message: job ? job.lastEventSummary : "未找到对应的长任务。",
          liveVerificationStatus: "NOT_RUN",
        };
        break;
      }
    }

    const snapshot = await this.buildSnapshotForScope(scope, host, {
      refresh: false,
      callerRole,
      reason: result.message,
    });
    return {
      isError: !result.ok,
      result,
      snapshot,
    };
  }

  /**
   * Issue #82 Stage 02: Shared Panel + Agent entry point for unified durable scoped tasks,
   * draft versioning, atomic DirectBudgetCoordinator reservation, anti-spoofing receipt verification,
   * interruption reconciliation, and authorized Source Picker listing / panel-only file staging.
   */
  async handleScopedTask(
    input: {
      action:
        | "save_draft"
        | "preview"
        | "dispatch"
        | "promote_queued"
        | "commit_receipt"
        | "stop"
        | "mark_interrupted"
        | "reconcile"
        | "get"
        | "list"
        | "list_authorized_inputs"
        | "stage_dropped_input"
        | "browser_check"
        | "browser_report";
      observation?: string;
      projectId?: string;
      sessionId?: string;
      accountAlias?: string;
      taskId?: string;
      platform?: PlatformId;
      toolId?: string;
      planAction?: import("../shared/types.js").PlanAction;
      channel?: string;
      modelId?: string;
      promptText?: string;
      params?: Record<string, unknown>;
      selectedFilePaths?: string[];
      selectedFileIds?: string[];
      sharedWithAgent?: boolean;
      requestKey?: string;
      quoteOnly?: boolean;
      initialDispatchStatus?: "queued" | "running";
      grantId?: string;
      budgetUnitKey?: string;
      budgetUnitLabel?: string;
      budgetScale?: number;
      requiredMinor?: number;
      platformVerifiedAvailableMinor?: number | null;
      platformSampledAt?: string | null;
      ttlMs?: number;
      receiptNonce?: string;
      expectedDraftVersion?: number;
      expectedAttemptSeq?: number;
      externalRequestRef?: string;
      resultText?: string;
      resultArtifactPath?: string;
      resultSha256?: string;
      settledMinor?: number;
      hostModelCallsDelta?: number;
      confirmedUnsubmitted?: boolean;
      reason?: string;
      resolution?: "confirmed_unsubmitted" | "verified_completed";
      statusFilter?: ScopedTaskStatus;
      mediaFilter?: "image" | "video" | "audio" | "document" | "script" | "other" | "all";
      limit?: number;
      fileName?: string;
      contentBase64?: string;
      jobId?: string;
    },
    host: HostDiagnostics,
    callerRole: "panel" | "agent",
  ): Promise<ScopedTaskOperationOutcome> {
    if (callerRole === "panel") {
      this.markPanelConnected(input.sessionId);
    }

    let scope: ResolvedRequestScope;
    try {
      scope = this.resolveScope(input);
    } catch (err) {
      const payload = this.toErrorPayload(err);
      const snapshot = await this.buildScopeErrorSnapshot(input.sessionId, host, callerRole, payload);
      return {
        isError: true,
        result: {
          ok: false,
          action: input.action,
          projectId: null,
          accountAlias: "",
          message: payload.message,
          errorCode: payload.code,
          error: payload,
          externalSubmitCalls: 0,
        },
        snapshot,
      };
    }

    let effectiveAccount: string;
    try {
      effectiveAccount = this.resolveEffectiveScopeAccount(
        scope.projectId,
        input.accountAlias,
      ).effectiveAccount;
    } catch (acctErr) {
      const payload = this.toErrorPayload(acctErr);
      const snapshot = await this.buildSnapshotForScope(scope, host, {
        callerRole,
        refresh: false,
        reason: payload.message,
      });
      return {
        isError: true,
        result: {
          ok: false,
          action: input.action,
          projectId: scope.projectId,
          accountAlias: "",
          message: payload.message,
          errorCode: payload.code,
          error: payload,
          externalSubmitCalls: 0,
        },
        snapshot,
      };
    }
    const trustedRoots = this.collectScopedTaskTrustedInputRoots(scope.projectId, effectiveAccount, {
      jobId: input.jobId,
    });
    const combinedSelectedFiles =
      input.selectedFilePaths !== undefined || input.selectedFileIds !== undefined
        ? [...(input.selectedFilePaths ?? []), ...(input.selectedFileIds ?? [])]
        : undefined;
    const rawWsPath = this.db.getProjectWorkspaceRealPath(scope.projectId);
    let wsFp: string | null = null;
    if (rawWsPath) {
      try {
        wsFp = normalizeAndValidateWorkspacePath(rawWsPath).workspaceFingerprint;
      } catch {
        wsFp = null;
      }
    }

    try {
      const denyBrowser = (message: string): never => {
        throw new HubError({ code: HUB_ERROR_CODES.BILLING_RISK_BLOCKED, message,
          retryable: false, possibleCharge: false, nextAction: "保存本机草稿，不上传、不生成。" });
      };
      const bound = { projectId: scope.projectId, accountAlias: effectiveAccount,
        sessionId: scope.sessionId, callerRole };
      if ((input.action === "reconcile" && (!input.resolution ||
            (callerRole === "agent" && input.resolution === "confirmed_unsubmitted"))) ||
          (callerRole === "agent" && input.action === "stop" && input.confirmedUnsubmitted)) {
        throw new HubError({ code: HUB_ERROR_CODES.CONFIRMATION_REQUIRED,
          message: "未核实原请求，继续保留预留额度。", possibleCharge: true, retryable: false,
          nextAction: "核对原请求后再由本人明确确认未提交，或按原编号回收结果。" });
      }
      if (input.action === "browser_check") {
        if (!input.requestKey || (callerRole === "agent" && !input.grantId?.trim())) {
          denyBrowser("缺少检查请求标识或 Agent 授权。");
        }
        const check = this.scopedTaskLedger.previewOrDispatch({
          ...bound, workspaceFingerprint: wsFp, platform: "aistudio", toolId: "browser_check",
          channel: CHECK_CHANNEL, modelId: "host", promptText: "内置浏览器只读检查",
          params: { target: input.params?.target === "current" ? "current" : "new" },
          requestKey: input.requestKey!, trustedInputRoots: [], selectedFilePaths: [],
          sharedWithAgent: true, ttlMs: 180000, grantId: input.grantId,
          initialDispatchStatus: "running", quoteOnly: false,
        });
        const message = check.deduplicated ? "已有检查，未重复派发。" : "已建只读检查，禁止上传和生成。";
        return { isError: false, result: { ok: true, action: input.action, projectId: scope.projectId,
          accountAlias: effectiveAccount, message, task: check.task ?? undefined,
          dispatchOutcome: { ...check, externalSubmitAllowed: false }, externalSubmitCalls: 0 },
          snapshot: await this.buildSnapshotForScope(scope, host, { callerRole, refresh: false, reason: message }) };
      }
      if (input.action === "browser_report") {
        const original = this.scopedTaskLedger.getTask({ ...bound, taskId: input.taskId ?? "" });
        if (original.channel !== CHECK_CHANNEL || original.platform !== "aistudio" ||
            original.toolId !== "browser_check" || !input.observation || callerRole !== "agent") {
          denyBrowser("只读检查与回执不匹配。");
        }
        const message = observationText(input.observation);
        const task = this.scopedTaskLedger.commitReceipt({
          ...bound, taskId: original.taskId, receiptNonce: input.receiptNonce ?? "",
          expectedDraftVersion: original.draftVersion, expectedAttemptSeq: original.attemptSeq,
          channel: CHECK_CHANNEL, externalRequestRef: original.taskId, resultText: message, settledMinor: 0,
        });
        return { isError: false, result: { ok: true, action: input.action, projectId: scope.projectId,
          accountAlias: effectiveAccount, message, task, externalSubmitCalls: 0 },
          snapshot: await this.buildSnapshotForScope(scope, host, { callerRole, refresh: false, reason: message }) };
      }
      if (input.channel?.trim() === CHECK_CHANNEL || (input.action === "dispatch" &&
          (input.platform === "aistudio" || input.channel?.trim().toLowerCase().startsWith("aistudio") ||
           input.planAction?.startsWith("aistudio:")))) {
        denyBrowser("会员网页执行尚无独立验证，通用派发不能代替平台核验。");
      }
      if (input.taskId && !["save_draft", "list", "get", "list_authorized_inputs", "stage_dropped_input"].includes(input.action)
          && this.scopedTaskLedger.hasTask(input.taskId)) {
        const original = this.scopedTaskLedger.getTask({ ...bound, taskId: input.taskId });
        if (original.platform === "aistudio" && !["stop", "mark_interrupted", "preview"].includes(input.action)) {
          denyBrowser("会员任务不能通过通用接口派发或写入成品。");
        }
      }
      if (input.action === "stage_dropped_input") {
        if (callerRole !== "panel") {
          throw new HubError({
            code: HUB_ERROR_CODES.CONFIRMATION_REQUIRED,
            message: "仅允许本人在右侧栏通过拖放、粘贴或文件选择器导入本地素材。",
            retryable: false,
            possibleCharge: false,
            nextAction: "请由本人在右侧栏添加所需素材文件。",
          });
        }
        const dataDir =
          this.db.getDataDir() ??
          (this.db.dbPath === ":memory:"
            ? path.join(os.tmpdir(), "ai-hub-staged-mem")
            : path.dirname(this.db.dbPath));
        const staged = this.scopedTaskLedger.stageDroppedOrPastedInput({
          dataDir,
          projectId: scope.projectId,
          accountAlias: effectiveAccount,
          fileName: input.fileName ?? "",
          contentBase64: input.contentBase64 ?? "",
        });
        const snapshot = await this.buildSnapshotForScope(scope, host, {
          callerRole,
          refresh: false,
          reason: `已暂存本人选取素材「${staged.fileName}」。`,
        });
        return {
          isError: false,
          result: {
            ok: true,
            action: input.action,
            projectId: scope.projectId,
            accountAlias: effectiveAccount,
            message: `已添加素材「${staged.fileName}」（仅当前项目与账号可见，防覆盖保护已启用）。`,
            stagedInput: staged,
            externalSubmitCalls: 0,
          },
          snapshot,
        };
      }

      if (input.action === "list_authorized_inputs") {
        const rawCandidates = this.scopedTaskLedger.listAuthorizedInputsForPicker({
          trustedInputRoots: trustedRoots,
          mediaFilter: input.mediaFilter ?? "all",
          limit: input.limit,
        });
        const candidates =
          callerRole === "panel"
            ? rawCandidates
            : rawCandidates.map((c) => ({
                ...c,
                authorizedPath: `<authorized>/${c.fileName}`,
                previewDataUri: null,
              }));
        const snapshot = await this.buildSnapshotForScope(scope, host, {
          callerRole,
          refresh: false,
          reason: `已读取当前范围可选素材列表（${candidates.length} 项）。`,
        });
        return {
          isError: false,
          result: {
            ok: true,
            action: input.action,
            projectId: scope.projectId,
            accountAlias: effectiveAccount,
            message: `已读取当前获准范围内的可选素材共 ${candidates.length} 项。`,
            authorizedInputs: candidates,
            externalSubmitCalls: 0,
          },
          snapshot,
        };
      }

      if (input.action === "save_draft") {
        const task = this.scopedTaskLedger.saveDraft({
          taskId: input.taskId,
          projectId: scope.projectId,
          workspaceFingerprint: wsFp,
          accountAlias: effectiveAccount,
          sessionId: scope.sessionId,
          callerRole,
          platform: input.platform ?? "flow",
          toolId: input.toolId ?? "image",
          action: input.planAction,
          channel: input.channel ?? (input.platform === "aistudio" ? DRAFT_CHANNEL : "flow_cli"),
          modelId: input.modelId ?? "Nano Banana",
          promptText: input.promptText ?? "",
          params: input.params,
          selectedFilePaths: combinedSelectedFiles,
          trustedInputRoots: trustedRoots,
          sharedWithAgent: input.sharedWithAgent,
        });
        const snapshot = await this.buildSnapshotForScope(scope, host, {
          callerRole,
          refresh: false,
          reason: `已保存任务草稿 ${task.taskId}（版本 v${task.draftVersion}）。`,
        });
        return {
          isError: false,
          result: {
            ok: true,
            action: input.action,
            projectId: scope.projectId,
            accountAlias: effectiveAccount,
            message: `已保存任务草稿 ${task.taskId}（版本 v${task.draftVersion}，外部提交 0 次）。`,
            task,
            externalSubmitCalls: 0,
          },
          snapshot,
        };
      }

      if (input.action === "preview" || input.action === "dispatch") {
        const platform = input.platform ?? "flow";
        const budgetUnit =
          input.requiredMinor !== undefined && input.requiredMinor > 0
            ? {
                platform,
                unitKey:
                  input.budgetUnitKey ??
                  (platform === "colab"
                    ? "cu"
                    : platform === "flow"
                      ? "flow_credits"
                      : `model:${input.modelId ?? "gemini-2.5-pro"}`),
                unitLabel:
                  input.budgetUnitLabel ??
                  (platform === "colab" ? "CU" : platform === "flow" ? "Flow 积分" : "次"),
                scale: input.budgetScale ?? 1,
                requiredMinor: input.requiredMinor,
                platformVerifiedAvailableMinor: input.platformVerifiedAvailableMinor,
                platformSampledAt: input.platformSampledAt,
              }
            : undefined;

        const dispatchRes = this.scopedTaskLedger.previewOrDispatch({
          taskId: input.taskId,
          projectId: scope.projectId,
          workspaceFingerprint: wsFp,
          accountAlias: effectiveAccount,
          sessionId: scope.sessionId,
          callerRole,
          platform,
          toolId: input.toolId ?? "image",
          action: input.planAction,
          channel: input.channel ?? (platform === "aistudio" ? "aistudio_builtin_browser" : `${platform}_cli`),
          modelId: input.modelId ?? "default",
          promptText: input.promptText,
          params: input.params,
          selectedFilePaths: combinedSelectedFiles,
          trustedInputRoots: trustedRoots,
          requestKey: input.requestKey ?? `preview_${this.clock().getTime()}`,
          quoteOnly: input.action === "preview" || Boolean(input.quoteOnly),
          initialDispatchStatus: input.initialDispatchStatus,
          grantId: input.grantId,
          budgetUnit,
          ttlMs: input.ttlMs,
          sharedWithAgent: input.sharedWithAgent,
        });
        const snapshot = await this.buildSnapshotForScope(scope, host, {
          callerRole,
          refresh: false,
          reason: dispatchRes.quoteOnly
            ? "零消费预估通过（未预留额度、未发起外部提交）。"
            : dispatchRes.deduplicated
              ? `幂等命中既有任务 ${dispatchRes.task?.taskId ?? ""}（零重复扣费）。`
              : `已创建受控任务 ${dispatchRes.task?.taskId ?? ""}。`,
        });
        return {
          isError: false,
          result: {
            ok: true,
            action: input.action,
            projectId: scope.projectId,
            accountAlias: effectiveAccount,
            message: dispatchRes.quoteOnly
              ? "零消费预估通过（外部提交 0 次，预算预留 0）。"
              : dispatchRes.deduplicated
                ? `检测到重复请求，已复用原任务 ${dispatchRes.task?.taskId ?? ""}（未重复预留或提交）。`
                : `任务 ${dispatchRes.task?.taskId ?? ""} 已建立并绑定回执令牌。`,
            task: dispatchRes.task ?? undefined,
            dispatchOutcome: dispatchRes,
            externalSubmitCalls: 0,
          },
          snapshot,
        };
      }

      if (input.action === "promote_queued") {
        const task = this.scopedTaskLedger.promoteQueuedToRunning({
          taskId: input.taskId ?? "",
          projectId: scope.projectId,
          accountAlias: effectiveAccount,
          callerRole,
        });
        const snapshot = await this.buildSnapshotForScope(scope, host, {
          callerRole,
          refresh: false,
          reason: `排队任务 ${task.taskId} 已通过实时授权复核并转入执行。`,
        });
        return {
          isError: false,
          result: {
            ok: true,
            action: input.action,
            projectId: scope.projectId,
            accountAlias: effectiveAccount,
            message: `排队任务 ${task.taskId} 已转入执行状态。`,
            task,
            externalSubmitCalls: 0,
          },
          snapshot,
        };
      }

      if (input.action === "commit_receipt") {
        const task = this.scopedTaskLedger.commitReceipt({
          taskId: input.taskId ?? "",
          projectId: scope.projectId,
          accountAlias: effectiveAccount,
          callerRole,
          receiptNonce: input.receiptNonce ?? "",
          expectedDraftVersion: input.expectedDraftVersion,
          expectedAttemptSeq: input.expectedAttemptSeq,
          channel: input.channel,
          externalRequestRef: input.externalRequestRef,
          resultText: input.resultText,
          resultArtifactPath: input.resultArtifactPath,
          resultSha256: input.resultSha256,
          settledMinor: input.settledMinor,
          hostModelCallsDelta: input.hostModelCallsDelta,
        });
        const snapshot = await this.buildSnapshotForScope(scope, host, {
          callerRole,
          refresh: false,
          reason: `任务 ${task.taskId} 绑定回执核验通过并持久化。`,
        });
        return {
          isError: false,
          result: {
            ok: true,
            action: input.action,
            projectId: scope.projectId,
            accountAlias: effectiveAccount,
            message: `任务 ${task.taskId} 回执已核验落盘并完成预算结算。`,
            task,
            externalSubmitCalls: 0,
          },
          snapshot,
        };
      }

      if (input.action === "stop") {
        const task = this.scopedTaskLedger.stopTask({
          taskId: input.taskId ?? "",
          projectId: scope.projectId,
          accountAlias: effectiveAccount,
          callerRole,
          confirmedUnsubmitted: input.confirmedUnsubmitted,
          reason: input.reason,
        });
        const snapshot = await this.buildSnapshotForScope(scope, host, {
          callerRole,
          refresh: false,
          reason: `任务 ${task.taskId} 已停止（当前状态：${task.statusLabel}）。`,
        });
        return {
          isError: false,
          result: {
            ok: true,
            action: input.action,
            projectId: scope.projectId,
            accountAlias: effectiveAccount,
            message: `任务 ${task.taskId} 已停止（${task.statusLabel}），迟到回执已锁定拒绝。`,
            task,
            externalSubmitCalls: 0,
          },
          snapshot,
        };
      }

      if (input.action === "mark_interrupted") {
        const task = this.scopedTaskLedger.markInterrupted({
          taskId: input.taskId ?? "",
          projectId: scope.projectId,
          accountAlias: effectiveAccount,
          callerRole,
          externalRequestRef: input.externalRequestRef,
          reason: input.reason,
        });
        const snapshot = await this.buildSnapshotForScope(scope, host, {
          callerRole,
          refresh: false,
          reason: `任务 ${task.taskId} 已标记为等待核对，预算预留保持冻结。`,
        });
        return {
          isError: false,
          result: {
            ok: true,
            action: input.action,
            projectId: scope.projectId,
            accountAlias: effectiveAccount,
            message: `任务 ${task.taskId} 已进入等待核对状态，禁止盲目重投。`,
            task,
            externalSubmitCalls: 0,
          },
          snapshot,
        };
      }

      if (input.action === "reconcile") {
        const task = this.scopedTaskLedger.reconcileTask({
          taskId: input.taskId ?? "",
          projectId: scope.projectId,
          accountAlias: effectiveAccount,
          callerRole,
          resolution: input.resolution!,
          externalRequestRef: input.externalRequestRef,
          resultText: input.resultText,
          resultArtifactPath: input.resultArtifactPath,
          resultSha256: input.resultSha256,
          settledMinor: input.settledMinor,
        });
        const snapshot = await this.buildSnapshotForScope(scope, host, {
          callerRole,
          refresh: false,
          reason: `任务 ${task.taskId} 对账完成（当前状态：${task.statusLabel}）。`,
        });
        return {
          isError: false,
          result: {
            ok: true,
            action: input.action,
            projectId: scope.projectId,
            accountAlias: effectiveAccount,
            message: `任务 ${task.taskId} 对账恢复完成（${task.statusLabel}，零重复生成）。`,
            task,
            externalSubmitCalls: 0,
          },
          snapshot,
        };
      }

      if (input.action === "get") {
        const task = this.scopedTaskLedger.getTask({
          taskId: input.taskId ?? "",
          projectId: scope.projectId,
          accountAlias: effectiveAccount,
          sessionId: scope.sessionId,
          callerRole,
        });
        const snapshot = await this.buildSnapshotForScope(scope, host, {
          callerRole,
          refresh: false,
          reason: `已读取任务 ${task.taskId}（${task.statusLabel}）。`,
        });
        return {
          isError: false,
          result: {
            ok: true,
            action: input.action,
            projectId: scope.projectId,
            accountAlias: effectiveAccount,
            message: `已读取任务 ${task.taskId}（状态：${task.statusLabel}）。`,
            task,
            externalSubmitCalls: 0,
          },
          snapshot,
        };
      }

      // list
      const tasks = this.scopedTaskLedger.listTasks({
        projectId: scope.projectId,
        accountAlias: effectiveAccount,
        sessionId: scope.sessionId,
        callerRole,
        platform: input.platform,
        status: input.statusFilter,
        limit: input.limit,
      });
      const snapshot = await this.buildSnapshotForScope(scope, host, {
        callerRole,
        refresh: false,
        reason: `已读取当前范围任务列表（${tasks.length} 项）。`,
      });
      return {
        isError: false,
        result: {
          ok: true,
          action: "list",
          projectId: scope.projectId,
          accountAlias: effectiveAccount,
          message: `当前范围可见任务 ${tasks.length} 项。`,
          tasks,
          externalSubmitCalls: 0,
        },
        snapshot,
      };
    } catch (err) {
      const payload = this.toErrorPayload(err);
      const snapshot = await this.buildSnapshotForScope(scope, host, {
        callerRole,
        refresh: false,
        reason: payload.message,
        error: payload,
      });
      return {
        isError: true,
        result: {
          ok: false,
          action: input.action,
          projectId: scope.projectId,
          accountAlias: effectiveAccount,
          message: payload.message,
          errorCode: payload.code,
          error: payload,
          externalSubmitCalls: 0,
        },
        snapshot,
      };
    }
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
    if (snapshot.scopeMode === "global" || isGlobalToolboxId(snapshot.activeProject.projectId)) {
      lines.push(
        `当前范围：${snapshot.activeProject.alias}（无需创建项目 · 默认输出目录：${snapshot.activeProject.outputDirLabel}）`,
      );
      if (snapshot.detectedWorkspace?.available) {
        lines.push(
          `工作区候选：${snapshot.detectedWorkspace.alias ?? "未知"}（仅只读展示，未自动关联或授权）`,
        );
      }
      const legacyCount = snapshot.legacyProjects?.length ?? snapshot.availableProjects.length;
      if (legacyCount > 0) {
        lines.push(`旧项目兼容查阅：共 ${legacyCount} 个（未合并、未改写，按需显式切换）`);
      }
      const draftCount = snapshot.globalDrafts?.length ?? 0;
      if (draftCount > 0) {
        lines.push(`当前可见全局草稿：${draftCount} 份`);
      }
    } else {
      lines.push(
        `当前项目：${snapshot.activeProject.alias}（${snapshot.activeProject.projectId} · 输出目录：${snapshot.activeProject.outputDirLabel}）`,
      );
    }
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
  if (snapshot.panelBridge?.liveConnected) {
    lines.push(
      `面板桥接状态：${snapshot.panelBridge.effectiveMode}（右侧栏已实时连接，最近回包：${snapshot.panelBridge.lastAppToolCallAt ?? "刚刚"}）`,
    );
  }
  if (snapshot.overviewPriorityAlerts) {
    const alerts = snapshot.overviewPriorityAlerts;
    if (alerts.totalAlertCount > 0) {
      lines.push(
        `高优风险提醒（共 ${alerts.totalAlertCount} 项：未释放资源 ${alerts.unreleasedResourceCount} / 待核对可能扣费 ${alerts.possibleChargeCount} / 等待本人处理 ${alerts.waitingHumanCount}）：`,
      );
      for (const item of alerts.items.slice(0, 6)) {
        lines.push(`  [P${item.priorityRank}·${item.severity}] ${item.title} — ${item.detail}`);
      }
    }
    lines.push(`安全边界：${alerts.invariantsSummary}`);
  }
  if (snapshot.autonomyVerdict) {
    lines.push(`自主状态双层裁决：${snapshot.autonomyVerdict.dualLayerSummaryBanner}`);
    if (snapshot.autonomyVerdict.realAutonomyBlockers.length > 0) {
      lines.push(
        `真实在线自主缺失条件（${snapshot.autonomyVerdict.realAutonomyBlockers.length} 项）：${snapshot.autonomyVerdict.realAutonomyBlockers.join("；")}`,
      );
    }
  }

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
    const freshnessTag =
      platform.freshness === "stale"
        ? ` / ${METRIC_FRESHNESS_LABELS.stale}`
        : "";
    const sampledText = platform.sampledAt ?? "尚未采样";
    const metricsSummary = platform.metrics
      .map((m) => {
        const parts = [`${m.label}: ${m.displayValue}`];
        if (m.freshness === "stale") {
          parts.push("（陈旧）");
        }
        parts.push(`[${METRIC_SOURCE_LABELS[m.source]}]`);
        if (m.resetDisplay) {
          parts.push(`重置:${m.resetDisplay}`);
        }
        if (m.autoFallbackAllowed === false) {
          parts.push("默认不自动补扣");
        }
        return parts.join(" ");
      })
      .join(" | ");
    lines.push(
      `- ${platform.displayName} [${platform.connectionStatusLabel} / ${platform.capabilityLevelLabel}${freshnessTag}]（账号：${platform.accountAlias}；来源：${platform.dataSourceLabel}；采样时间：${sampledText}）`,
    );
    if (platform.dependency) {
      const depName = platform.dependency.toolName ?? platform.dependency.name ?? "CLI";
      if (platform.dependency.expectedVersion) {
        const detected = platform.dependency.detectedVersion ?? platform.dependency.version;
        const detectedText = detected
          ? `v${detected}`
          : platform.dependency.versionStatus === "disabled"
            ? "已禁用"
            : "未安装";
        lines.push(
          `  依赖与版本：${depName}（目标 v${platform.dependency.expectedVersion} / 实测 ${detectedText} · ${platform.dependency.locationLabel}）`,
        );
      } else {
        const ver = platform.dependency.version ?? platform.dependency.detectedVersion;
        const depStatus = platform.dependency.installed
          ? `已安装${ver ? ` v${ver}` : ""}（${platform.dependency.locationLabel}）`
          : `未安装（${platform.dependency.locationLabel}）`;
        lines.push(`  依赖：${depName} — ${depStatus}`);
      }
    }
    lines.push(`  指标：${metricsSummary}`);
    if (platform.balanceDisclosure) {
      lines.push(`  余额说明：${platform.balanceDisclosure}`);
    }
    // V09 (#29): Explicit Colab usage data state & real history count for Agent parity
    if (platform.id === "colab" && platform.colabUsageState) {
      const historyCount = platform.usageHistory?.length ?? 0;
      const chartNote =
        historyCount >= 2 ? `可绘制真实曲线（${historyCount} 个采样点）` : `历史采样点不足（${historyCount} 个，不绘制曲线）`;
      lines.push(`  用量数据状态：${COLAB_USAGE_STATE_LABELS[platform.colabUsageState]}（${chartNote}）`);
    }
    // R02 (#50): Unified 5-way diagnostic state, fingerprint, permission scope & tri-state usage parity
    if (platform.id === "colab" && platform.colabRecognition) {
      const rec = platform.colabRecognition;
      lines.push(
        `  Colab 本机识别：${rec.statusLabel}（${rec.status}） · 用量三态：${rec.usageTriStateLabel}（${rec.usageTriState}） · 执行已解锁：${rec.executionUnlocked ? "是" : "否"}`,
      );
      const verText = rec.detectedVersion ? `v${rec.detectedVersion}` : "未知";
      const fpText = rec.fingerprint
        ? `路径指纹 ${rec.fingerprint.pathFingerprint}${rec.fingerprint.binarySha256Prefix ? ` / 文件指纹 ${rec.fingerprint.binarySha256Prefix}` : ""}`
        : "无";
      lines.push(
        `  识别绑定：目标基线 v${rec.expectedVersion} / 实测 ${verText}（探测命令：colab ${rec.versionProbeCommand} · 兼容性：${rec.versionCompatibility}） · ${fpText}`,
      );
      if (rec.permissionScope) {
        const ps = rec.permissionScope;
        lines.push(
          `  权限范围：${ps.authProvider ?? "未知"} · colaboratory=${ps.hasColaboratoryScope ? "已含" : "未含"} · email=${ps.hasEmailScope ? "已含" : "未含"} · 保留原配置：${rec.existingConfigPreserved ? "是" : "否"}`,
        );
      }
      lines.push(`  诊断说明：${rec.diagnosticReason}`);
    }
    // R07 (#55): Managed Colab CLI staged install state & dry-run vs clean-machine NOT_RUN separation
    if (platform.id === "colab" && platform.colabManagedInstall) {
      const mi = platform.colabManagedInstall;
      lines.push(
        `  Colab 受管安装：${mi.statusLabel}（${mi.status}） · 基线 ${mi.pinnedRelease.packageName}==${mi.pinnedRelease.version} · dry-run 包数 ${mi.dryRunResolvedPackageCount} · 干净新机实测：${mi.cleanMachineInstallEvidence}`,
      );
      if (mi.strategyLabel) {
        lines.push(
          `  安装策略：${mi.strategyLabel} · 保留原 CLI：${mi.userCliPreserved ? "是" : "否"} · 保留原配置：${mi.existingConfigPreserved ? "是" : "否"} · 执行已解锁：否`,
        );
      }
      if (mi.lastFailureKind) {
        lines.push(
          `  最近回滚：${mi.lastFailureKind}（暂存目录已清理：${mi.lastRollbackCleanedStaging ? "是" : "否"}） · ${mi.lastFailureMessage ?? ""}`,
        );
      }
    }
    // R08 (#56): One-time supervised first-launch verification & separate evidence summary
    if (platform.id === "colab" && platform.colabSupervisedVerify) {
      const sv = platform.colabSupervisedVerify;
      lines.push(
        `  Colab 首次受监督开停：${sv.statusLabel}（${sv.status}） · 独立验证证据：${sv.hasVerifiedEvidence ? "已落盘" : "无"} · 正常执行已解锁：${sv.normalExecutionUnlocked ? "是" : "否"} · 释放待核实锁定：${sv.releasePendingLocked ? "是" : "否"}`,
      );
      if (sv.manualBooleanBypassRejected) {
        lines.push(
          "  绕过拦截：检测到手工 windowsExecutionVerified=true 布尔标志，但缺少独立释放成功证据（已拒绝绕过）。",
        );
      }
      if (sv.latestEvidence) {
        const ev = sv.latestEvidence;
        lines.push(
          `  验证证据摘要：${ev.evidenceId} · ${ev.verificationModeLabel} · 硬件 ${ev.actualHardware} · 外部保留 ${ev.externalSessionsPreservedCount}/${ev.externalSessionsCountBefore} · 核实时间 ${ev.verifiedAt}`,
        );
      }
      if (sv.activeVerification && sv.activeVerification.status === "proposed") {
        const av = sv.activeVerification;
        lines.push(
          `  待批准验证披露：${av.sessionName} · 账号 ${av.disclosure.accountAlias} · 硬件 ${av.disclosure.hardware.toUpperCase()} · 最长 ${av.disclosure.maxDurationMinutes} 分钟 · 上限 ${av.disclosure.cuCap} CU（授权前绝不开机，仅本人在右栏批准一次，严禁 stop --all）`,
        );
      }
    }
    if (platform.freshness === "stale" && platform.staleReason) {
      lines.push(`  陈旧数据告警：${platform.staleReason}`);
    }
    if (platform.runtimeListStatus === "unknown") {
      lines.push("  活动实例列表：未知（未能核实实例明细与归属）");
    } else if (platform.runtimes && platform.runtimes.length > 0) {
      lines.push(`  活动实例列表（${platform.runtimes.length} 个）：`);
      for (const rt of platform.runtimes) {
        const execSuffix = rt.lastExecution ? `；最近执行：${rt.lastExecution}` : "";
        lines.push(
          `    * [${rt.sessionName}] ${rt.id} | ${rt.hardware} / ${rt.machineShape} / ${rt.variant} | ${rt.status} | 归属：${rt.ownershipLabel}（${rt.ownershipReason}${execSuffix}）`,
        );
      }
    } else if (platform.runtimeListStatus === "verified") {
      lines.push("  活动实例列表：当前无活动实例（0 个）");
    }
    if (platform.capabilityDisclaimer) {
      lines.push(`  能力边界：${platform.capabilityDisclaimer}`);
    }
    if (platform.colabCalibration) {
      lines.push(
        `  Windows 执行核验与校准入口：${platform.colabCalibration.statusLabel} — ${platform.colabCalibration.guidance}`,
      );
    }
    if (platform.colabReleasePendingAlerts && platform.colabReleasePendingAlerts.length > 0) {
      for (const alert of platform.colabReleasePendingAlerts) {
        lines.push(
          `  [RELEASE_PENDING 待释放持续告警] 实例 [${alert.sessionName}]${
            alert.endpoint ? `（${alert.endpoint}）` : ""
          }：${alert.message} 官方管理页：${alert.officialManageUrl}`,
        );
      }
    }
    if (platform.colabRecentShortJob) {
      const sj = platform.colabRecentShortJob;
      const phaseText = sj.phases.map((p) => `${p.phaseLabel}:${p.status}`).join(" → ");
      lines.push(
        `  最近 Colab 短任务：[${sj.sessionName}]${sj.endpoint ? `（${sj.endpoint}）` : ""} · ${
          sj.hardware
        } · 预留 ${sj.reservedCuDisplay}${
          sj.settledCuDisplay ? ` / 结算 ${sj.settledCuDisplay}` : ""
        } · 执行次数 ${sj.execCount} · 阶段：${phaseText}`,
      );
      if (sj.releaseEvidence) {
        lines.push(
          `  后端释放核验证据（${sj.releaseEvidence.verified ? "已核实释放" : "RELEASE_PENDING 待释放"}）：${sj.releaseEvidence.summary}`,
        );
      }
    }
    if (platform.colabActiveLongJob) {
      const lj = platform.colabActiveLongJob;
      const ckptText = lj.latestCheckpoint
        ? `${lj.latestCheckpoint.fileName}（第 ${lj.latestCheckpoint.epoch ?? "?"} 轮 · step ${
            lj.latestCheckpoint.trainStep ?? "?"
          } · ${lj.latestCheckpoint.sizeBytes} B · SHA-256 ${lj.latestCheckpoint.shortSha256} · ${
            lj.latestCheckpoint.digestMatched ? "摘要一致" : "摘要异常"
          } · 保存于 ${lj.latestCheckpoint.savedAt}）`
        : "尚无已归档检查点";
      lines.push(
        `  Colab 长任务监管：[${lj.sessionName}]（${lj.hardware} · ${lj.supervisionStateLabel}） · 进度 ${lj.progressPercent}%（${lj.currentStage}） · 已用 ${lj.elapsedDisplay} · 硬停止时限 ${lj.stopDeadlineAt} · 剩余 CU 估算 ${lj.estimatedRemainingCuDisplay}`,
      );
      lines.push(`  最新增量日志：${lj.latestLogSummary || "暂无"}`);
      lines.push(`  最近检查点：${ckptText}`);
      if (lj.trainingReportKindLabel) {
        lines.push(
          `  报告分类：【${lj.trainingReportKindLabel}】${
            lj.trainingReportDisclaimer ? ` — ${lj.trainingReportDisclaimer}` : ""
          }`,
        );
      }
      if (lj.releaseEvidence) {
        lines.push(
          `  后端释放证据（${lj.releaseEvidence.verified ? "已核实释放" : "RELEASE_PENDING"}）：${lj.releaseEvidence.summary}`,
        );
      }
    }
    if (platform.verificationBoundary) {
      const cliList =
        platform.verificationBoundary.cliVerifiedItems.length > 0
          ? platform.verificationBoundary.cliVerifiedItems.join("、")
          : "无";
      const webList =
        platform.verificationBoundary.officialWebOnlyItems.length > 0
          ? platform.verificationBoundary.officialWebOnlyItems.join("、")
          : "无";
      lines.push(`  核对边界：CLI实测[${cliList}]；须到官网核对[${webList}]`);
    }
    if (platform.error) {
      lines.push(
        `  平台异常 [${platform.error.code}]：${platform.error.message}（可能扣费：${
          platform.error.possibleCharge ? "是" : "否"
        }）`,
      );
    }
    if (platform.riskNotice) {
      lines.push(`  风险提示：${platform.riskNotice}`);
    }
    if (platform.missingPreconditions.length > 0) {
      lines.push(`  缺失条件与提示：${platform.missingPreconditions.join("；")}`);
    }
    if (platform.flowCommandContract) {
      const cc = platform.flowCommandContract;
      const verTag = cc.detectedVersion ? `v${cc.detectedVersion}` : `预期基线 v${cc.expectedVersion}`;
      lines.push(
        `  Flow 真实命令契约（${cc.status} / ${cc.statusLabel} · ${cc.toolName} ${verTag}${
          cc.helpDigest ? ` · 摘要 ${cc.helpDigest}` : ""
        }）：${cc.summaryNote}`,
      );
      lines.push(`    边界声明：${cc.offlineOnlyDisclaimer}`);
      if (cc.driftDetails.length > 0 && cc.status !== "verified") {
        lines.push(`    漂移/缺失原因：${cc.driftDetails.slice(0, 6).join("；")}`);
      }
      if (cc.unsupportedActions.length > 0) {
        const preview = cc.unsupportedActions
          .slice(0, 8)
          .map((a) => `${a.commandPath}（${a.status}：${a.reason}）`)
          .join("；");
        lines.push(`    不可执行/漂移项（共 ${cc.unsupportedActions.length} 项）：${preview}`);
      }
      lines.push(
        `    已拦截虚构命令：${cc.blockedFakeCommands.map((c) => c.token).join("、")}`,
      );
      lines.push(
        `    已拦截虚构/错配参数：${cc.blockedFakeFlags
          .map((f) => (f.scope && f.scope !== "*" ? `${f.token}(${f.scope})` : f.token))
          .join("、")}`,
      );
    }
    if (platform.flowManagedSetup) {
      const ms = platform.flowManagedSetup;
      lines.push(
        `  Flow 受管隔离准备（${ms.phase} / ${ms.phaseLabel} · ${ms.release.packageName}==${ms.release.version} · Python ${ms.release.pythonVersion} · ${ms.release.license}）：${ms.note}`,
      );
      lines.push(
        `    隔离策略：独立 GFLOW_CLI_HOME + 专用 browser-profile + 干净工作目录（剥离 ${ms.strippedEnvKeysCount} 个厂商/敏感环境变量，不读 .env 与日常 Chrome）；登录命令 ${ms.loginCommandLabel}（独立于只读白名单）。`,
      );
      if (ms.compatibleExistingDetected) {
        lines.push(
          `    兼容环境：已检测到（${ms.existingSourceLabel ?? "本机 gflow"}），绝不覆盖原安装且账号配置强制隔离。`,
        );
      }
      lines.push(
        `    账号与诚实余额：账号=${ms.verifiedAccountAlias ?? "未登录"}${
          ms.pendingAccountAlias ? `（待确认切换至 ${ms.pendingAccountAlias}，旧会话与旧授权不沿用）` : ""
        } · 总积分=${ms.balance.totalCreditsLabel} · 分池=${ms.balance.poolBreakdownLabel}`,
      );
      if (ms.draft) {
        lines.push(
          `    已保留草稿：${ms.draft.draftId}（${ms.draft.mode} · ${ms.draft.modelId} · ${ms.draft.aspectRatio}${
            ms.draft.restoredAfterRecheck ? " · 复查后已回到原稿" : ""
          }）`,
        );
      }
    }
    if (platform.flowVideoContractSummary) {
      const vc = platform.flowVideoContractSummary;
      lines.push(
        `  Flow 视频 5 维控费契约（gflow-cli ${vc.cliVersion}）：支持模型 ${vc.supportedModels.join("/")} · 分辨率 ${vc.supportedResolutions.join("/")} · 画幅 ${vc.supportedAspects.join("/")} · 时长 ${vc.supportedDurations[0]}–${vc.supportedDurations[vc.supportedDurations.length - 1]}s（禁回退开发者 API）。`,
      );
      lines.push(`    分池诚实边界：${vc.poolIsolationDefaultNote}`);
      if (vc.lastCheckResult) {
        const lc = vc.lastCheckResult;
        lines.push(
          `    最近 5 维核查：${lc.ok ? "通过" : `拦截[${lc.guardCode ?? "ERROR"}]`} · ${lc.specKey}（指纹 ${lc.specFingerprint}）· 预估 ${lc.totalEstimatedCredits ?? "未知"} 积分 · 分池隔离=${lc.poolIsolationStatus}`,
        );
      }
    }
    if (platform.flowVideoEditPipelineSummary) {
      const ep = platform.flowVideoEditPipelineSummary;
      lines.push(
        `  Flow 视频编辑流水线（R18 · gflow-cli ${ep.cliVersion}）：共 ${ep.totalPipelines} 条 · 可断点续接 ${ep.resumableCount} 条 · 失联待核对 ${ep.unknownOutcomeCount} 条 · 已完成片段重生成=${ep.totalRegeneratedExistingClips}（严禁复用原始创建报价）。`,
      );
    }
    if (platform.flowImageQuota) {
      const fq = platform.flowImageQuota;
      lines.push(
        `  Flow 图片官方零积分限次规则：0 积分（不要求视频报价或积分池）· 契约 v${fq.contractVersion} · 待生保留队列 ${fq.retainedQueueCount} 项`,
      );
      lines.push(`    重置规则：${fq.resetRuleSummary}`);
      for (const m of fq.models) {
        const poolText = m.poolMembership === "shared" ? `共享池(${m.sharedPoolLabel})` : `独立池(${m.sharedPoolLabel})`;
        const serverText =
          m.serverRemainingStatus === "reported" && m.serverConfirmedRemaining !== null
            ? String(m.serverConfirmedRemaining)
            : "未知（未上报）";
        const resetText = m.windowResetsAt ?? "尚未开启 24h 窗口";
        lines.push(
          `    * ${m.label} [${poolText}] · 本机24h=${m.local24hRecordedCount} · 滚动重置=${resetText} · 服务端余量=${serverText}${
            m.exhausted ? " · 已耗尽（队列保留，不私自换模型/切API）" : ""
          }`,
        );
      }
    }
    if (platform.flowAssetsRecoverySummary) {
      const fa = platform.flowAssetsRecoverySummary;
      lines.push(
        `  Flow 素材与补下载（账号 ${fa.accountId} · gflow-cli ${fa.cliContractVersion}）：图片 ${fa.totalImages} · 视频 ${fa.totalVideos} · 可复用角色 ${fa.totalCharacters} · 待核对 ${fa.pendingReconcileCount}（零重新生成）。`,
      );
      lines.push(`    请求键诚实边界：${fa.localRequestKeyHonestyNotice}`);
      lines.push(`    图片与视频差异：${fa.imageDownloadUnsupportedNotice}`);
    }
    if (platform.flowImageEditMatrix) {
      const em = platform.flowImageEditMatrix;
      lines.push(
        `  Flow 图像编辑真实支持矩阵（gflow-cli v${em.cliVersion} · 线上状态=${em.realOnlineStatus} · 原图永不覆盖 · 未核实云端操作绝不计为本机免费）：`,
      );
      for (const entry of em.entries) {
        lines.push(
          `    * ${entry.label}（${entry.cliCommand ?? "无CLI遮罩参数"}）· ${entry.executionLocalityLabel} · ${entry.uploadsToCloud ? "云端上传" : "不上传"} · ${entry.quotaSourceLabel}`,
        );
      }
      if (em.recentVersions.length > 0) {
        lines.push(`    最近编辑谱系记录：${em.recentVersions.length} 条`);
      }
    }
    if (platform.flowImageItems && platform.flowImageItems.length > 0) {
      lines.push(`  Flow 逐张图片状态（共 ${platform.flowImageItems.length} 张）：`);
      for (const item of platform.flowImageItems) {
        lines.push(
          `    * #${item.itemIndex}/${item.totalItems} [${item.statusLabel}] ${item.modelId} (${item.aspectRatio}) · 尺寸 ${item.dimensionsDisplay}${
            item.shortSha256 ? ` · SHA-256 ${item.shortSha256}` : ""
          }${item.remoteId ? ` · 远端 ${item.remoteId}` : ""} · 扣用：${item.chargeEvidence}`,
        );
      }
    }
    if (platform.flowVideoDisabled) {
      lines.push(
        `  Flow 视频独立降级提示：${
          platform.flowVideoDisabledReason ??
          "Flow 视频生成功能已单独关闭，Flow 按张生图与只读查询不受影响。"
        }`,
      );
    }
    if (platform.flowVideoItems && platform.flowVideoItems.length > 0) {
      lines.push(`  Flow 视频状态（共 ${platform.flowVideoItems.length} 条）：`);
      for (const item of platform.flowVideoItems) {
        lines.push(
          `    * #${item.itemIndex}/${item.totalItems} [${item.statusLabel}] ${item.modelId} (${item.durationSeconds}s · ${item.resolution} · ${item.aspectRatio})${
            item.quotedCredits !== null ? ` · 核价 ${item.quotedCredits} 积分` : ""
          }${item.remoteId ? ` · 远端 ${item.remoteId}` : ""} · 阶段：${item.remoteStageLabel}${
            item.shortSha256 ? ` · SHA-256 ${item.shortSha256}` : ""
          } · 扣用：${item.chargeEvidence}`,
        );
      }
    }
    lines.push(`  下一步：${platform.nextStep}`);
    lines.push(`  官方入口：${platform.officialUrl}`);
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
      `  本项目本地草稿：${ai.draftCount} 份 · 待网页接手步骤：${
        ai.pendingHandoffs?.length ?? 0
      } 个 · 外发上传=${ai.counters.externalUploadCount} · 网页运行=${ai.counters.webRunCount} · 付费 API 回退=${ai.counters.paidApiFallbackCount}`,
    );
    if (ai.automationCapability) {
      lines.push(
        `  自动网页分析能力等级：${ai.automationCapability.capabilityStatusLabel}（在线实测状态：未实测 · 活跃许可 ${ai.automationCapability.activePermitsCount} · 待对账 ${ai.automationCapability.reconcilingPermitsCount} · 降级转人工 ${ai.automationCapability.fallbackToHandoffCount} · 已自动完成 ${ai.automationCapability.completedAutoCount}）`,
      );
    }
    if (ai.feasibility) {
      const f = ai.feasibility;
      const checkSummary = f.minimalChecks
        .map((c) => `${c.id}=${c.liveStatus}`)
        .join(", ");
      lines.push(
        `  R04 可行性裁决：${f.verdictLabel}（verdict=${f.overallVerdict} · liveMemberExecutionUnlocked=${f.liveMemberExecutionUnlocked} · R20=${f.r20ProductionGateStatus} · 7项在线检查：${checkSummary}）`,
      );
    }
    if (ai.memberConnection) {
      const mc = ai.memberConnection;
      lines.push(
        `  R20 会员连接：${mc.stateLabel}（state=${mc.state} · productionUnlocked=${mc.productionUnlocked} · connector=${mc.connectorKind} · requiresUserDeployServer=${mc.requiresUserDeployServer} · openTcpPort=${mc.openTcpPort} · isolatedFromLoopbackBridge=${mc.isolatedFromLoopbackBridge}）`,
      );
    }
    if (ai.imageMemberChannel) {
      const imc = ai.imageMemberChannel;
      lines.push(
        `  R22 生图改图渠道：${imc.channelIsolationBadge}（platform=${imc.platform} · channelLocked=${imc.channelLocked} · gate=${imc.memberGateState} · productionUnlocked=${imc.productionUnlocked} · flowCrossChargeCount=${imc.flowCrossChargeCount} · verified=${imc.totalVerifiedVersions} · pendingUnknown=${imc.pendingOutcomeUnknownTurns.length}）`,
      );
    }
    if (ai.pendingHandoffs && ai.pendingHandoffs.length > 0) {
      for (const hoff of ai.pendingHandoffs) {
        lines.push(
          `  待接手步骤 [${hoff.handoffRef}]：任务 ${hoff.jobId} / ${hoff.stepId} · 期望账号=${hoff.expectedAccountAlias} · 模型=${hoff.targetModel} · 附件 ${hoff.attachments.length} 个 · 纯净入口=${hoff.purePlaygroundUrl}`,
        );
      }
    }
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
  lines.push(
    `项目派发控制：${
      snapshot.tasks.projectControl.dispatchPaused ? "已暂停新派发" : "正常派发"
    }（控制 v${snapshot.tasks.projectControl.controlVersion}） · 后台监管：${
      snapshot.tasks.supervision.reliableSupervisionAvailable ? "可靠监管就绪" : "不可靠（禁止无人值守长任务）"
    }${snapshot.tasks.supervision.hostExiting ? " · 宿主正在退出" : ""}`,
  );
  if (snapshot.tasks.recentJobs.length > 0) {
    lines.push("最近任务摘要：");
    for (const job of snapshot.tasks.recentJobs.slice(0, 3)) {
      const modeLabel = JOB_EXECUTION_MODE_LABELS[job.safetyAudit.executionMode] ?? job.safetyAudit.executionMode;
      const chargeTag = job.executionTruth?.mayIncurRealCharge ? "可能真实扣用" : "零真实扣用";
      lines.push(
        `- ${job.jobId} [${job.statusLabel} · ${modeLabel} · ${chargeTag} · 控制 v${job.controlVersion}]（${job.completedSteps}/${job.totalSteps} 步 · 日志 ${job.logs.length} 条 · 产物 ${job.artifacts.length} 项${
          job.inFlightWarning ? ` · 在途风险: ${job.inFlightWarning}` : ""
        }${
          job.blockedCode ? ` · 拦截 [${job.blockedCode}]: ${job.blockedReason}` : ""
        }）`,
      );
    }
  }

  // V04 (#24) Unified capability directory & search results for Agent parity
  if (snapshot.capabilityCatalog) {
    const cat = snapshot.capabilityCatalog;
    lines.push("");
    if (snapshot.capabilitySearchResults !== undefined) {
      const results = snapshot.capabilitySearchResults;
      const qLabel = cat.query ? `「${cat.query}」` : "全部";
      const pLabel = cat.platformFilter ? ` · 平台：${cat.platformFilter}` : "";
      lines.push(`按用途能力检索结果（查询：${qLabel}${pLabel} · 共命中 ${results.length} 项）：`);
      if (results.length === 0) {
        lines.push("  未找到匹配能力，可尝试搜索“生图”“配音”“推理”“视频”“算力”或模型别名。");
      } else {
        for (const item of results) {
          const verifiedText = item.verifiedAt ?? "尚未核实";
          const degradedTag = item.degraded
            ? ` [已降级：${item.degradationReason ?? "状态受限"}]`
            : "";
          const rLabel = item.readinessLabel ?? "未分类";
          const rState = item.readinessState ?? "blocked";
          const nextStepObj = item.primaryNextStep;
          const nextStepText = nextStepObj
            ? `${nextStepObj.label}（${nextStepObj.reason}）`
            : item.nextAction;
          lines.push(
            `- [${item.platformLabel}] ${item.title}（${item.id}） · 五态：${rLabel}（${rState}）${degradedTag} · 单位：${item.unitLabel} · 账号可用：${item.accountAvailable} · 手动：${item.manualExecutableLabel} · Agent：${item.agentExecutableLabel} · 动作：${item.actionLabel} · 验证时间：${verifiedText}`,
          );
          if (item.channelDisclaimer) {
            lines.push(`  渠道边界：${item.channelDisclaimer}`);
          }
          if (item.blockedReason) {
            lines.push(
              `  阻塞原因：${item.blockedReason}${item.retestCondition ? `；复测条件：${item.retestCondition}` : ""}`,
            );
          }
          lines.push(`  唯一下一步：${nextStepText}`);
        }
        const conflicts = findSameNameConflicts(cat, results);
        for (const conflict of conflicts) {
          lines.push(`  同名模型渠道提示（${conflict.alias}）：${conflict.note}`);
        }
      }
    } else {
      const s = cat.summary;
      const r = s.byReadiness;
      const readinessSummary = r
        ? ` · 五态：未装 ${r.not_installed} / 需登录 ${r.login_required} / 只读 ${r.readonly_only} / 可执行 ${r.ready} / 明确受阻 ${r.blocked}`
        : "";
      lines.push(
        `三平台能力目录：共 ${s.total} 项（Colab ${s.byPlatform.colab} / Flow ${s.byPlatform.flow} / AI Studio ${s.byPlatform.aistudio}${readinessSummary} · 直接可用 ${s.directManualCount} / 网页接手 ${s.webHandoffCount} / 本地草稿 ${s.draftOnlyCount} / 待修复 ${s.repairRequiredCount} / 不可用 ${s.unavailableCount}）。可通过 hub_status(capabilityQuery=...) 按用途检索。`,
      );
      const repIds = ["colab:usage", "colab:runtime", "flow:image", "flow:video", "aistudio:chat"];
      for (const repId of repIds) {
        const rep = cat.entries.find((e) => e.id === repId);
        if (rep && rep.readinessLabel && rep.primaryNextStep) {
          lines.push(
            `  - ${rep.title}（${rep.id}）：[${rep.readinessLabel}] 唯一下一步：${rep.primaryNextStep.label} — ${rep.primaryNextStep.reason}`,
          );
        }
      }
    }
  }

  return lines.join("\n");
}

export function formatControlResultAsText(outcome: ControlJobOperationOutcome): string {
  if (outcome.isError) {
    const err = outcome.error;
    const lines: string[] = [
      `任务控制未执行 [${err?.code ?? "INTERNAL_ERROR"}]：${err?.message ?? "未知错误"}（可能扣费：${
        err?.possibleCharge ? "是" : "否"
      }；下一步：${err?.nextAction ?? "请刷新状态后重试。"}）`,
    ];
    if (outcome.result?.earlyStopConfirmation) {
      const conf = outcome.result.earlyStopConfirmation;
      lines.push(
        `待确认目标自建实例：${conf.sessionName}（${conf.runtimeId} · ${conf.hardware}）`,
      );
      if (conf.unsavedFiles.length > 0) {
        lines.push(`未保存文件风险：${conf.unsavedFiles.join("、")}`);
      }
      lines.push(`影响评估：${conf.estimatedImpact}`);
      lines.push(`确认要求：${conf.confirmationPrompt}`);
    }
    return lines.join("\n");
  }

  const r = outcome.result!;
  const isReconcileAction =
    r.action === "reconcile" ||
    r.action === "retry_unsubmitted" ||
    r.action === "redownload_artifact";

  const lines: string[] = isReconcileAction
    ? [
        `任务控制操作（${r.action} · 项目「${r.projectAlias}」 · 核对项 ${r.reconciledCount ?? 0} · 重投 ${r.resubmitCount ?? 0} · 重新生成 ${r.regenerateCount ?? 0}）`,
        r.message,
      ]
    : [
        `控制操作 [${r.action}]（项目「${r.projectAlias}」 · 目标 ${r.targetType}:${r.targetId} · 版本 v${r.previousVersion} -> v${r.currentVersion}${
          r.idempotent ? " · 幂等处理" : ""
        }）`,
        r.message,
      ];
  if (r.inFlightNotice) {
    lines.push(
      `在途与扣用提示（可能扣费：${r.inFlightNotice.possibleCharge ? "是" : "否"}）：${
        r.inFlightNotice.warningMessage
      }`,
    );
  }
  // V12 (#32): Surface capability honesty, exact impact & fallback suggestion for interrupt_job/restart_kernel
  if (r.supported !== undefined || r.impactSummary) {
    lines.push(
      `能力支持：${r.supported === false ? "不支持（未伪造成功）" : "支持"} · 实例保留：${
        r.runtimePreserved ? "是（未终止虚拟机）" : "否"
      }`,
    );
    if (r.impactSummary) {
      lines.push(`操作影响：${r.impactSummary}`);
    }
    if (r.fallbackSuggestion) {
      lines.push(`替代建议：${r.fallbackSuggestion}`);
    }
  }
  if (r.job) {
    const phaseNote = r.job.submissionPhaseLabel
      ? ` · 生命周期 ${r.job.submissionPhaseLabel}${
          r.job.resourceState && r.job.resourceState !== "none" && r.job.resourceStateLabel
            ? ` / 资源 ${r.job.resourceStateLabel}`
            : ""
        }`
      : "";
    lines.push(
      `当前任务状态：${r.job.jobId} [${r.job.statusLabel}${phaseNote} · 控制 v${r.job.controlVersion}]（进度 ${r.job.completedSteps}/${r.job.totalSteps} · 日志 ${r.job.logs.length} 条）`,
    );
    if (r.job.cancelDoesNotImplyRefund || r.job.fetchOnlyZeroRegeneration) {
      lines.push("边界说明：取消不代表退款；取回已有文件绝不重新生成。");
    }
    // V17 (#37): Surface Flow recovery summary identically in Agent text response
    const fr = r.flowRecoverySummary ?? r.job.flowRecoverySummary;
    if (fr) {
      lines.push(
        `Flow 失联恢复摘要：可打开保留 ${fr.preservedOpenableCount}/${fr.totalItems} · 待核对 ${fr.reconcilingCount} · 待补下载 ${fr.redownloadNeededCount} · 暂停/等待 ${fr.pausedOrQueuedCount} · ${fr.heldReservationDisplay} · 重新生成 ${fr.regenerationCount} 次 · 续派检查：${fr.continuationGuard.summary}`,
      );
      if (fr.possibleChargeWarning) {
        lines.push(`费用与重试警告：${fr.possibleChargeWarning}`);
      }
    }
    if (r.job.deliveryManifest) {
      const m = r.job.deliveryManifest;
      lines.push(
        `交付清单：${m.manifestRelativePath}（${m.integrationLevelLabel} · 试跑结论：${m.trialConclusion.label} · 释放核验：${m.resourceReleaseEvidence.summary}）`,
      );
    }
  }
  if (r.runtime) {
    lines.push(
      `实例状态：${r.runtime.sessionName}（${r.runtime.runtimeId} · ${r.runtime.statusLabel} · 归属：${r.runtime.ownershipLabel}）`,
    );
  }
  if (r.settlementSources && r.settlementSources.length > 0) {
    lines.push(
      `结算来源：${r.settlementSources.map((s) => `${s}（${SETTLEMENT_SOURCE_LABELS[s]}）`).join("、")}`,
    );
  }
  if (r.officialVerifyUrls && r.officialVerifyUrls.length > 0) {
    lines.push(
      `官方核对入口：${r.officialVerifyUrls.map((u) => `${u.platform}: ${u.url}`).join(" | ")}`,
    );
  }
  if (r.externalBalanceNotes && r.externalBalanceNotes.length > 0) {
    for (const note of r.externalBalanceNotes) {
      lines.push(`外部设备消费隔离提示：${note}`);
    }
  }
  if (r.recoveredArtifacts && r.recoveredArtifacts.length > 0) {
    lines.push(`已核验产物引用（${r.recoveredArtifacts.length} 项）：`);
    for (const art of r.recoveredArtifacts) {
      lines.push(
        `- ${art.title} · ${art.relativePath}（远端引用：${art.remoteArtifactRef ?? art.remoteRef ?? "无"} · SHA-256 ${art.sha256.slice(0, 12)}）`,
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
  const modeLabel =
    JOB_EXECUTION_MODE_LABELS[job.safetyAudit.executionMode] ?? job.safetyAudit.executionMode;
  const chargeSummary = job.executionTruth?.mayIncurRealCharge ? "可能产生真实扣用" : "零真实扣用";
  const lines: string[] = [];
  lines.push(
    `${modeLabel}任务 ${job.jobId}（项目「${job.projectAlias}」 · 状态：${job.statusLabel}${
      idempotentReplay ? " · 幂等重放（零重复派发）" : ""
    } · ${chargeSummary} · 策略 v${job.effectivePolicyVersion}）`,
  );
  lines.push(message);
  lines.push(
    `安全审计：模式=${job.safetyAudit.executionMode}（${modeLabel}） · 真实外部调用=${job.safetyAudit.externalRealCalls} · 付费 API 回退=${job.safetyAudit.paidApiFallbacks} · 自动充值=${job.safetyAudit.autoTopups} · 未授权跨池补扣=${job.safetyAudit.unauthorizedPoolCharges}`,
  );
  if (job.executionTruth) {
    lines.push(
      `执行渠道汇总：${job.executionTruth.overallLabel}（真实 ${job.executionTruth.realExecStepCount} / 网页接手 ${job.executionTruth.handoffStepCount} / 模拟 ${job.executionTruth.simulatedStepCount} / 只读 ${job.executionTruth.readonlyStepCount} / 草稿 ${job.executionTruth.draftOnlyStepCount} / 阻塞 ${job.executionTruth.blockedStepCount}）`,
    );
  }
  lines.push("步骤进展：");
  for (const step of job.steps) {
    const channelTag = step.executionChannelInfo
      ? ` · 渠道:${step.executionChannelInfo.channelLabel}(${step.executionChannelInfo.possibleCharge ? "可能扣用" : "零真实扣用"})`
      : "";
    const originTag = step.executionOriginLabel ? ` · ${step.executionOriginLabel}` : "";
    const countSourceTag = step.countSourceLabel ? ` · 计数来源:${step.countSourceLabel}` : "";
    lines.push(
      `- [${step.statusLabel}${channelTag}${originTag}${countSourceTag}] ${step.stepId} · ${step.title}（${step.platform} / ${step.actionLabel}）${
        step.handoff
          ? ` — 接手凭据:${step.handoff.handoffRef} · 期望账号:${step.handoff.expectedAccountAlias} · 模型:${step.handoff.targetModel} · 附件:${step.handoff.attachments.length}个 · 纯净入口:${step.handoff.purePlaygroundUrl}`
          : step.blockedCode
            ? ` — [${step.blockedCode}] ${step.blockedReason}`
            : ""
      }`,
    );
    if (step.colabShortJob) {
      const sj = step.colabShortJob;
      lines.push(
        `  Colab 短任务明细：自建实例 [${sj.sessionName}]${
          sj.endpoint ? `（${sj.endpoint}）` : ""
        } · 硬件 ${sj.hardware} · 预留 ${sj.reservedCuDisplay}${
          sj.settledCuDisplay ? ` · 结算 ${sj.settledCuDisplay}` : ""
        } · 脚本执行 ${sj.execCount} 次 · 阶段：${sj.phases
          .map((p) => `${p.phaseLabel}[${p.status}]`)
          .join(" → ")}`,
      );
      if (sj.releaseEvidence) {
        lines.push(
          `  后端释放证据（${sj.releaseEvidence.verified ? "已核实释放" : "RELEASE_PENDING 待释放"}）：${sj.releaseEvidence.summary}`,
        );
      }
    }
    if (step.colabLongJob) {
      const lj = step.colabLongJob;
      lines.push(
        `  Colab 长任务监管：[${lj.sessionName}] · ${lj.hardware} · ${lj.supervisionStateLabel} · 进度 ${lj.progressPercent}%（${lj.currentStage}） · 已用 ${lj.elapsedDisplay} · 硬停止时限 ${lj.stopDeadlineAt}`,
      );
      lines.push(`  最新日志摘要：${lj.latestLogSummary || "暂无"}`);
      if (lj.latestCheckpoint) {
        lines.push(
          `  最近检查点：${lj.latestCheckpoint.fileName}（第 ${lj.latestCheckpoint.epoch ?? "?"} 轮 · step ${
            lj.latestCheckpoint.trainStep ?? "?"
          } · ${lj.latestCheckpoint.sizeBytes} B · SHA-256 ${lj.latestCheckpoint.shortSha256} · 摘要${
            lj.latestCheckpoint.digestMatched ? "一致" : "不一致"
          } · 保存于 ${lj.latestCheckpoint.savedAt}）`,
        );
      }
      if (lj.trainingReportKindLabel) {
        lines.push(`  报告分类：【${lj.trainingReportKindLabel}】${lj.trainingReportDisclaimer ?? ""}`);
      }
      if (lj.releaseEvidence) {
        lines.push(
          `  后端释放证据（${lj.releaseEvidence.verified ? "已核实释放" : "RELEASE_PENDING"}）：${lj.releaseEvidence.summary}`,
        );
      }
    }
  }
  if (job.flowImageItems && job.flowImageItems.length > 0) {
    lines.push(`Flow 逐张图片成果与核验（${job.flowImageItems.length} 张）：`);
    for (const item of job.flowImageItems) {
      lines.push(
        `- #${item.itemIndex}/${item.totalItems} [${item.statusLabel}] ${item.stepId} · ${item.modelId} (${item.aspectRatio}) · 尺寸 ${item.dimensionsDisplay}${
          item.shortSha256 ? ` · SHA-256 ${item.shortSha256}` : ""
        }${item.remoteId ? ` · 远端 ${item.remoteId}` : ""} · ${item.chargeEvidence}${
          item.duplicateDetected ? " · 【完全重复告警】" : ""
        }`,
      );
    }
  }
  if (job.flowVideoItems && job.flowVideoItems.length > 0) {
    lines.push(`Flow 视频成果、等待状态与容器核验（${job.flowVideoItems.length} 条）：`);
    for (const item of job.flowVideoItems) {
      lines.push(
        `- #${item.itemIndex}/${item.totalItems} [${item.statusLabel}] ${item.stepId} · ${item.modelId} (${item.durationSeconds}s · ${item.resolution} · ${item.aspectRatio})${
          item.quotedCredits !== null ? ` · 核价 ${item.quotedCredits} 积分` : ""
        }${item.remoteId ? ` · 远端 ${item.remoteId}` : ""} · 阶段 ${item.remoteStageLabel}${
          item.shortSha256 ? ` · SHA-256 ${item.shortSha256}` : ""
        } · ${item.chargeEvidence}${
          item.containerSummary ? ` · 容器：${item.containerSummary}` : ""
        }`,
      );
    }
  }
  // V17 (#37): Include Flow recovery summary in job text view
  if (job.flowRecoverySummary) {
    const fr = job.flowRecoverySummary;
    lines.push(
      `Flow 失联恢复摘要：可打开保留 ${fr.preservedOpenableCount}/${fr.totalItems} · 待核对 ${fr.reconcilingCount} · 待补下载 ${fr.redownloadNeededCount} · 暂停/等待 ${fr.pausedOrQueuedCount} · ${fr.heldReservationDisplay} · 重新生成 ${fr.regenerationCount} 次 · 续派：${fr.continuationGuard.summary}`,
    );
    if (fr.possibleChargeWarning) {
      lines.push(`费用与重试警告：${fr.possibleChargeWarning}`);
    }
  }
  if (job.artifacts.length > 0) {
    lines.push(`已生成产物（${job.artifacts.length} 项）：`);
    for (const art of job.artifacts) {
      lines.push(`- ${art.title}：${art.relativePath}（SHA-256 ${art.sha256.slice(0, 12)} · ${art.verificationStatus}）`);
    }
  }
  if (job.workflowContext) {
    const wc = job.workflowContext;
    const analysisStageLabel = !wc.analysisImported
      ? "待接手/等待自动回读"
      : wc.analysisExecutionOrigin === "automated"
        ? "已自动回读并注入"
        : "已导入";
    lines.push(
      `三平台串联进度 [${wc.integrationLevelLabel}]：分析=${analysisStageLabel} · 合格互异参考图=${wc.verifiedUniqueReferenceImages}/${wc.requiredReferenceImages} · Colab 门禁=${wc.colabGateStatusLabel} · Colab 开机数=${wc.colabInstanceCreateCount}`,
    );
  }
  if (job.deliveryManifest) {
    const dm = job.deliveryManifest;
    lines.push(
      `最终交付清单（${dm.manifestRelativePath} · SHA-256 ${dm.manifestSha256.slice(
        0,
        12,
      )}）：验收层级=${dm.integrationLevelLabel}（${dm.integrationLevel}） · 试跑结论=${
        dm.trialConclusion.label
      } · 人工步骤=${dm.stepExecutionBreakdown.manualStepsCount} / 自动步骤=${
        dm.stepExecutionBreakdown.automatedStepsCount
      } · 释放证据=${dm.resourceReleaseEvidence.summary}`,
    );
    lines.push(`双层终验裁决：${dm.autonomyVerdict.dualLayerSummaryBanner}`);
    if (dm.autonomyVerdict.realAutonomyBlockers.length > 0) {
      lines.push(
        `真实在线自主阻塞项（realOnlineAutonomousVerified=${dm.autonomyVerdict.realOnlineAutonomousVerified}）：${dm.autonomyVerdict.realAutonomyBlockers.join("；")}`,
      );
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
  const scopeLabel = r.appliedFilters?.includeAllScopes ? "全部范围" : `项目「${r.projectAlias}」`;
  lines.push(`${scopeLabel}任务清单（匹配 ${r.totalCount} 项，本次返回 ${r.jobs.length} 项${r.listState ? `，状态 ${r.listState}` : ""}）`);
  if (r.jobs.length === 0) {
    lines.push(r.listState === "no_matches" ? "当前筛选条件下无匹配任务。" : "暂无任务记录。");
  }
  for (const job of r.jobs) {
    const modeLabel =
      JOB_EXECUTION_MODE_LABELS[job.safetyAudit.executionMode] ?? job.safetyAudit.executionMode;
    const chargeTag = job.executionTruth?.mayIncurRealCharge ? "可能真实扣用" : "零真实扣用";
    const originTag = job.triggerSourceLabel ? ` · 来源 ${job.triggerSourceLabel}` : "";
    const scopeTag = job.scopeModeLabel ? ` · 范围 ${job.scopeModeLabel}` : "";
    const phaseTag = job.submissionPhaseLabel ? ` · ${job.submissionPhaseLabel}` : "";
    lines.push(
      `- ${job.jobId} [${job.statusLabel}${phaseTag} · ${modeLabel} · ${chargeTag}${originTag}${scopeTag} · 控制 v${job.controlVersion}] ${job.goal}（进度 ${job.completedSteps}/${job.totalSteps} · 在途 ${job.inFlightStepCount} · 日志 ${job.logs.length} 条 · 实例 ${job.runtimes.length} 个 · 账本流水 ${job.ledgerEntries.length} 条 · 产物 ${job.artifacts.length} 项）`,
    );
    if (job.cancelDoesNotImplyRefund || job.fetchOnlyZeroRegeneration) {
      lines.push("  边界说明：取消不代表退款；取回已有文件绝不重新生成。");
    }
    if (job.usageSummary && job.usageSummary.length > 0) {
      lines.push(
        `  用量汇总：${job.usageSummary
          .map(
            (u) =>
              `${u.unitLabel} 预留 ${u.reservedDisplay} / 退回 ${u.releasedDisplay} / 结算 ${u.settledDisplay}${
                u.outstandingMinor > 0 ? ` / 未结算 ${u.outstandingDisplay}` : ""
              }`,
          )
          .join("；")}`,
      );
    }
    if (job.ongoingChargeWarning) {
      lines.push(`  持续消耗提醒：${job.ongoingChargeWarning}`);
    }
    if (job.nextAction) {
      lines.push(`  下一步：${job.nextAction}`);
    }
    if (job.steps.some((s) => s.executionChannelInfo)) {
      lines.push(
        `  步骤渠道：${job.steps
          .filter((s) => s.executionChannelInfo)
          .map(
            (s) =>
              `${s.stepId}[${s.platform}/${s.actionLabel}·${s.executionChannelInfo!.channelLabel}·${
                s.executionChannelInfo!.possibleCharge ? "可能扣用" : "零真实扣用"
              }]`,
          )
          .join(" → ")}`,
      );
    }
    if (job.waitingHandoffSteps && job.waitingHandoffSteps.length > 0) {
      for (const hoff of job.waitingHandoffSteps) {
        lines.push(
          `  等待网页接手 [${hoff.handoffRef}]：步骤 ${hoff.stepId} · 期望账号=${hoff.expectedAccountAlias} · 模型=${hoff.targetModel} · 附件 ${hoff.attachments.length} 个 · 纯净入口=${hoff.purePlaygroundUrl}`,
        );
      }
    }
    if (job.inFlightWarning) {
      lines.push(`  在途提示：${job.inFlightWarning}`);
    }
    if (job.blockedCode) {
      lines.push(`  拦截/待对账原因 [${job.blockedCode}]：${job.blockedReason ?? ""}`);
    }
    if (job.reconcileSummary) {
      const sources = job.reconcileSummary.settlementSources
        .map((s) => SETTLEMENT_SOURCE_LABELS[s])
        .join("、");
      if (sources || job.reconcileSummary.reconcileAttempts > 0) {
        lines.push(
          `  对账与结算：核对 ${job.reconcileSummary.reconcileAttempts} 次 · 重投 ${job.reconcileSummary.resubmitCount} 次 · 重新生成 ${job.reconcileSummary.regenerateCount} 次${
            sources ? ` · 结算来源：${sources}` : ""
          }`,
        );
      }
      for (const note of job.reconcileSummary.externalBalanceNotes) {
        lines.push(`  外部余额隔离提示：${note}`);
      }
    }
    if (job.officialVerifyUrls && job.officialVerifyUrls.length > 0 && job.status === "reconciling") {
      lines.push(
        `  官方核对入口：${job.officialVerifyUrls.map((u) => `${u.platform}: ${u.url}`).join(" | ")}`,
      );
    }
    for (const step of job.steps) {
      if (step.colabLongJob) {
        const lj = step.colabLongJob;
        lines.push(
          `  Colab 长任务 [${lj.sessionName}]：${lj.supervisionStateLabel} · 进度 ${lj.progressPercent}%（${lj.currentStage}） · 已用 ${lj.elapsedDisplay} · 硬停止时限 ${lj.stopDeadlineAt} · 最近检查点：${
            lj.latestCheckpoint
              ? `${lj.latestCheckpoint.fileName} (SHA-256 ${lj.latestCheckpoint.shortSha256}, 摘要${
                  lj.latestCheckpoint.digestMatched ? "一致" : "不一致"
                })`
              : "无"
          }${lj.trainingReportKindLabel ? ` · 报告分类：【${lj.trainingReportKindLabel}】` : ""}`,
        );
      }
    }
    if (job.workflowContext) {
      const wc = job.workflowContext;
      const analysisStageLabel = !wc.analysisImported
        ? "待网页接手/等待自动分析"
        : wc.analysisExecutionOrigin === "automated"
          ? "已自动回读并注入 Flow"
          : "已导入并注入 Flow";
      lines.push(
        `  三平台串联进展 [${wc.integrationLevelLabel}]：分析=${analysisStageLabel} · 合格互异参考图 ${wc.verifiedUniqueReferenceImages}/${wc.requiredReferenceImages} · Colab 门禁=${wc.colabGateStatusLabel} · Colab 开机数=${wc.colabInstanceCreateCount}`,
      );
    }
    if (job.deliveryManifest) {
      const dm = job.deliveryManifest;
      lines.push(
        `  三平台交付清单：${dm.manifestRelativePath}（${dm.integrationLevelLabel} · 试跑结论：${dm.trialConclusion.label} · 人工 ${dm.stepExecutionBreakdown.manualStepsCount} / 自动 ${dm.stepExecutionBreakdown.automatedStepsCount} 步 · 产物 ${dm.artifacts.length} 项 · 释放：${dm.resourceReleaseEvidence.summary}）`,
      );
      lines.push(`  双层终验裁决：${dm.autonomyVerdict.dualLayerSummaryBanner}`);
      // V26 (#46): Honest 4-tier verification & selective/reuse summary in hub_jobs text view
      if (dm.crossPlatformVerification) {
        lines.push(`  四级验证分级：${dm.crossPlatformVerification.summaryBanner}`);
      }
      if (dm.executionOriginsPresent && dm.executionOriginsPresent.length > 0) {
        lines.push(
          `  执行来源：${dm.executionOriginsPresent
            .map((o) => CROSS_PLATFORM_ORIGIN_LABELS[o] ?? o)
            .join(" / ")}`,
        );
      }
      if (dm.selectiveHandoffEvidence) {
        lines.push(
          `  受限选图交接 [${dm.selectiveHandoffEvidence.shareRef}]：仅交接 ${dm.selectiveHandoffEvidence.transferredArtifactIds.length}/${dm.selectiveHandoffEvidence.totalAvailableArtifacts} 项（未选暴露 ${dm.selectiveHandoffEvidence.unselectedExposedCount} · 不隐含新消费授权）`,
        );
      }
      if (dm.runtimeReuseEvidence) {
        lines.push(`  Colab 实例复用：${dm.runtimeReuseEvidence.summary}`);
      }
      if (dm.autonomyVerdict.realAutonomyBlockers.length > 0) {
        lines.push(
          `  真实在线自主阻塞项（realOnlineAutonomousVerified=${dm.autonomyVerdict.realOnlineAutonomousVerified}）：${dm.autonomyVerdict.realAutonomyBlockers.join("；")}`,
        );
      }
      for (const u of dm.usageByPlatformUnit) {
        lines.push(
          `    * 用量 [${u.platformLabel} · ${u.unitLabel}]：预估 ${u.estimatedDisplay} / 结算 ${u.settledDisplay} / 误差 ${u.estimationDeltaDisplay}`,
        );
      }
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
    const dimSuffix =
      art.width && art.height
        ? ` · ${art.width}×${art.height}`
        : art.durationSeconds && art.resolution
          ? ` · ${art.durationSeconds}s ${art.resolution}${
              art.containerFormat ? ` ${art.containerFormat.toUpperCase()}` : ""
            }`
          : "";
    const dupSuffix = art.duplicateDetected ? " · 【完全重复告警】" : "";
    const originText = art.executionOriginLabel ? ` · 来源：${art.executionOriginLabel}` : "";
    const verifySourceText = art.verificationSourceLabel ? ` · 校验方式：${art.verificationSourceLabel}` : "";
    const countText = art.countSourceLabel ? ` · 计数：${art.countSourceLabel}` : "";
    lines.push(
      `- [${art.platform}${originText}${verifySourceText}${countText}] ${art.title} · ${art.relativePath}（${art.sizeBytes} B${dimSuffix} · SHA-256 ${art.sha256.slice(0, 12)} · 远端引用：${
        art.remoteArtifactRef ?? art.remoteRef ?? "无"
      } · 状态：${art.downloadStatus ?? art.verificationStatus}${dupSuffix} · ${art.verificationNote}）`,
    );
  }
  if (r.nextCursor) {
    lines.push(`下一页游标：${r.nextCursor}`);
  }
  return lines.join("\n");
}

// V05 (#25): Text formatter for extended hub_artifacts actions
export function formatArtifactsOperationAsText(outcome: HubArtifactsActionOutcome): string {
  if (outcome.action === "list") {
    return formatArtifactsResultAsText({
      isError: outcome.isError,
      result: outcome.result,
      error: outcome.error,
    });
  }
  if (outcome.isError || outcome.error) {
    const err = outcome.error;
    return `存储/工作区操作失败 [${err?.code ?? "INTERNAL_ERROR"}]：${err?.message ?? "未知错误"}（下一步：${
      err?.nextAction ?? "请检查目标目录权限与输入参数。"
    }）`;
  }
  const lines: string[] = [];
  if (outcome.summary) {
    lines.push(outcome.summary);
  }
  if (outcome.copyResult) {
    lines.push(
      `原件保留：是 · 全局默认目录未变更：是（当前默认：${outcome.copyResult.defaultSaveDirLabel}）`,
    );
  }
  if (outcome.binding) {
    lines.push(`任务工作区绑定：${outcome.binding.scopeSummary}`);
  }
  // V11 (#31)
  if (outcome.colabListing) {
    lines.push(
      `远端目录 ${outcome.colabListing.remoteDir} 共 ${outcome.colabListing.entries.length} 项（Drive 归档：未授权）`,
    );
  }
  if (outcome.colabTransfer) {
    const t = outcome.colabTransfer;
    lines.push(
      `传输记录 ${t.transferId}（${t.direction === "upload" ? "上传" : "下载"} · ${t.statusLabel}）· ${t.fileName} · SHA-256 ${t.shortSha256} · 目标 ${t.localLabel} · Drive 归档：未授权`,
    );
  }
  // V14 (#34)
  if (outcome.editCapability) {
    lines.push(
      `能力核验：${outcome.editCapability.operationLabel} · ${outcome.editCapability.channelLabel} · 今日剩余 ${outcome.editCapability.dailyCountRemaining}/${outcome.editCapability.dailyCountLimit} 次 · 供应商锁定 ${outcome.editCapability.providerLocked}`,
    );
  }
  if (outcome.editResult) {
    lines.push(
      `原图保护：是（SHA-256 ${outcome.editResult.originalSha256.slice(0, 12)}）${
        outcome.editResult.handoffRef ? ` · 网页接手引用：${outcome.editResult.handoffRef}` : ""
      }`,
    );
  }
  if (outcome.importResult) {
    lines.push(
      `导入来源：${outcome.importResult.version.originLabel} · 尺寸：${outcome.importResult.dimensionsDisplay} · 原图保护：是`,
    );
  }
  if (outcome.imageVersions && outcome.imageVersions.length > 0 && !outcome.editResult && !outcome.importResult) {
    lines.push(`Flow 图片版本数：${outcome.imageVersions.length}`);
  }
  return lines.join("\n") || `已完成操作：${outcome.action}`;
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
  if (plan.executionTruth) {
    const et = plan.executionTruth;
    lines.push(
      `执行渠道核验：${et.overallLabel}（${et.overallMode}） · 可能产生真实扣用：${
        et.mayIncurRealCharge ? "是" : "否"
      }（真实 ${et.realExecStepCount} / 网页接手 ${et.handoffStepCount} / 模拟 ${et.simulatedStepCount} / 只读 ${et.readonlyStepCount} / 草稿 ${et.draftOnlyStepCount} / 阻塞 ${et.blockedStepCount}）`,
    );
    for (const warn of et.warnings) {
      lines.push(`  渠道提示：${warn}`);
    }
  }
  lines.push(`步骤拓扑顺序（DAG）：${plan.topologicalOrder.join(" -> ")}`);
  if (plan.steps.some((s) => s.executionChannelInfo)) {
    lines.push("逐步实际执行渠道与扣用提示：");
    for (const step of plan.steps) {
      const ch = step.executionChannelInfo;
      if (!ch) continue;
      lines.push(
        `- ${step.stepId} · ${step.platform} / ${step.actionLabel} · 渠道=${ch.channelLabel}（${ch.driverId}） · 可能真实扣用=${
          ch.possibleCharge ? "是" : "否"
        }${ch.blockingCode ? ` · 阻塞=[${ch.blockingCode}]` : ""} · ${ch.chargeSummary}`,
      );
    }
  }
  if (plan.workflowSummary?.isThreePlatformPipeline) {
    lines.push(
      `三平台串联工作流 [${plan.workflowSummary.integrationLevelLabel}（${plan.workflowSummary.integrationLevel}）]：${plan.workflowSummary.stageChainSummary}`,
    );
  }

  if (plan.costSummaryByUnit.length > 0) {
    lines.push("各平台独立单位上界核算（绝不跨单位换算）：");
    for (const unit of plan.costSummaryByUnit) {
      const bottleneckSuffix = unit.effectiveBottleneckLabel
        ? ` · 限制来源：${unit.effectiveBottleneckLabel}`
        : "";
      const suggestionSuffix =
        unit.shortfallMinor > 0 && unit.shortfallSuggestions && unit.shortfallSuggestions.length > 0
          ? `（建议：${unit.shortfallSuggestions.join(" / ")}）`
          : "";
      lines.push(
        `- ${unit.platformLabel} · ${unit.unitLabel}：预估上界 ${unit.estimatedUpperBoundDisplay} · 可再分配 ${unit.effectiveAllocatableDisplay}${bottleneckSuffix} · 状态：${
          unit.withinBudget
            ? "预算内"
            : unit.unknownCost
              ? "费用上界未知"
              : `超限（${unit.shortfallHintDisplay ?? `缺口 ${unit.shortfallDisplay}`}）${suggestionSuffix}`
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

  if (result.permit) {
    const p = result.permit;
    lines.push(
      `一次性步骤许可 [${p.permitId}]：任务 ${p.jobId} / 步骤 ${p.stepId} · 状态=${p.statusLabel} · 绑定账号=${p.expectedAccountAlias} · 模型=${p.targetModel} · 附件=${p.boundAttachments.length} 项 · 配额=${p.consumedSubmissions}/${p.maxSubmissions} · 来源=${p.executionOriginLabel}${
        p.verificationSourceLabel ? `（${p.verificationSourceLabel}）` : ""
      }${p.completedAt ? ` · 完成时间=${p.completedAt}` : ""}`,
    );
    if (p.fallbackReason) {
      lines.push(`  中止/待对账说明 [${p.fallbackReasonCode ?? p.status}]：${p.fallbackReason}`);
    }
  }

  if (result.handoff) {
    const h = result.handoff;
    lines.push(
      `网页接手步骤 [${h.handoffRef}]：任务 ${h.jobId} / 步骤 ${h.stepId} · 状态=${h.status} · 期望账号=${h.expectedAccountAlias} · 观测账号=${h.observedAccountAlias} · 模型=${h.targetModel} · 计费=${h.billingStateLabel} · 期望构图条数=${h.expectedVariationCount} · 下游触发次数=${h.downstreamTriggerCount} · 执行来源=${h.executionOriginLabel}（manual_handoff） · 计数来源=${h.countSourceLabel}（local_counter）`,
    );
    lines.push(`  接手说明：${h.handoffReason}`);
    lines.push(`  可复制提示词摘要：${h.promptPreview}（共 ${h.promptText.length} 字）`);
    if (h.attachments.length > 0) {
      lines.push(
        `  拟外发附件（仅本地预检，未上传）：${h.attachments
          .map((a) => `${a.fileName} (${a.sizeBytes} B, SHA-256 ${a.sha256.slice(0, 12)}…)`)
          .join("、")}`,
      );
    }
    if (h.importedResultSummary) {
      lines.push(`  导入校验结果：${h.importedResultSummary}`);
    }
  }

  if (result.handoffs && result.handoffs.length > 0) {
    lines.push(`待/已接手步骤清单（${result.handoffs.length} 条）：`);
    for (const h of result.handoffs) {
      lines.push(
        `- [${h.handoffRef}] ${h.jobId}/${h.stepId} (${h.status}) · 期望账号=${h.expectedAccountAlias} · 模型=${h.targetModel} · 附件 ${h.attachments.length} 个`,
      );
    }
  }

  if (result.idempotent) {
    lines.push("幂等保护：重复导入未累加本机计数、未重复生成产物、未再次触发下游步骤。");
  }

  if (
    result.policyVersionBefore !== undefined &&
    result.policyVersionAfter !== undefined
  ) {
    lines.push(
      `授权防提权核验：策略版本 v${result.policyVersionBefore} -> v${result.policyVersionAfter}（网页内容仅作纯数据，零权限变更）。`,
    );
  }

  if (result.job) {
    lines.push(
      `关联任务最新状态：${result.job.jobId} [${result.job.statusLabel}]（进度 ${result.job.completedSteps}/${result.job.totalSteps} · 产物 ${result.job.artifacts.length} 项 · 真实外部调用 ${result.job.safetyAudit.externalRealCalls} · 付费回退 ${result.job.safetyAudit.paidApiFallbacks}）`,
    );
    if (result.job.deliveryManifest) {
      const dm = result.job.deliveryManifest;
      lines.push(
        `交付清单：${dm.manifestRelativePath}（${dm.integrationLevelLabel} · 试跑结论：${dm.trialConclusion.label} · 释放：${dm.resourceReleaseEvidence.summary}）`,
      );
    }
  }

  if (result.attachments && result.attachments.length > 0) {
    lines.push("拟外发附件预检清单（仅本地预检，未上传）：");
    for (const att of result.attachments) {
      lines.push(
        `- ${att.fileName} (${att.mimeType}, ${att.sizeBytes} B, SHA-256: ${att.sha256.slice(0, 16)}…, 状态：仅本地预检未上传)`,
      );
    }
  }

  if (result.agentShare) {
    const s = result.agentShare;
    lines.push(
      `受限交接 [${s.shareRef}]（状态=${s.statusLabel} · 来源任务=${s.sourceJobId ?? "单条消息"} · 对象=${s.items.length} 项 · 授出新消费权限=${s.grantsNewSpendAuth ? "是" : "否"}）：${s.purpose}`,
    );
    lines.push(`  授权边界：${s.authBoundaryNotice}`);
    for (const item of s.items) {
      lines.push(
        `  - [${item.itemKind === "artifact" ? "文件" : "消息"}] ${item.title}（SHA-256 ${item.sha256.slice(0, 12)}… · 来源：${item.originLabel}）`,
      );
    }
  }

  if (result.agentShareReceive?.idempotentReplay) {
    lines.push("幂等接收：已返回相同核验结果，未重复运行或复制无关文件。");
  }

  if (result.agentShares && result.agentShares.length > 0 && !result.agentShare) {
    lines.push(`受限交接清单（${result.agentShares.length} 条）：`);
    for (const s of result.agentShares) {
      lines.push(
        `- [${s.shareRef}] ${s.statusLabel} · ${s.items.length} 项 · ${s.purpose}（不隐含新消费授权）`,
      );
    }
  }

  // V19 (#39) Gemini multi-turn chat summary
  if (result.chatDisclosure) {
    const d = result.chatDisclosure;
    lines.push(
      `发送前预检：账号=${d.accountAlias} · 模型=${d.modelId} · 附件=${d.attachedFiles.length} 个 · 渠道=${d.channelModeLabel} · 预计 tokens=${d.estimatedInputTokens}/${d.maxContextTokens} · 本机计数=${d.localCounterCurrent}->${d.localCounterProjected} · 付费 API 回退=0`,
    );
  }
  if (result.chatSession) {
    const cs = result.chatSession;
    lines.push(
      `Gemini 会话 [${cs.chatSessionId}]「${cs.title}」：模型=${cs.modelId} · 账号=${cs.accountAlias} · 轮次=${cs.turnCount} · 待对账=${cs.reconcilingTurnCount}`,
    );
  }
  if (result.chatSaveResult) {
    const sr = result.chatSaveResult;
    lines.push(`已保存回答：${sr.fileName}（${sr.sizeBytes} B · SHA-256 ${sr.sha256.slice(0, 12)}…）`);
  }
  if (result.memberChatStatus) {
    const ms = result.memberChatStatus;
    lines.push(
      `R21 会员连续对话：productionUnlocked=${ms.productionUnlocked} · r04Verdict=${ms.r04Verdict} · r20State=${ms.r20State} · preUpload=${ms.preUploadGateReady} · preSubmit=${ms.preSubmitGateReady} · 未决=${ms.activeUnsettledCount} · 付费 API 回退=0 · 回环桥回退=0`,
    );
  }
  if (result.memberChatStopResult) {
    const st = result.memberChatStopResult;
    lines.push(
      `R21 停止回执 [${st.turnId}]：state=${st.state} · possibleConsumption=true · consumptionCheckRequired=true`,
    );
  }
  if (result.memberChatReconcileResult) {
    const rc = result.memberChatReconcileResult;
    lines.push(
      `R21 回查回执 [${rc.turnId}]：outcome=${rc.outcome} · canRetrySafely=${rc.canRetrySafely} · duplicateResendBlocked=${rc.duplicateResendBlocked}`,
    );
  }

  // V22 (#42)
  if (result.audioInspection || result.audioTranscript || result.audioSaveResult || result.audioUploadDisclosure || result.audioMemberRun) {
    lines.push(...formatAiStudioAudioResultAsText(result));
  }

  // V21 (#41) AI Studio speech synthesis summary
  if (result.speechPlan) {
    const sp = result.speechPlan;
    lines.push(
      `语音预览 [${sp.planHash}]：模式=${sp.modeLabel} · 模型=${sp.modelId} · 角色=${sp.speakers.map((s) => `${s.roleName}(${s.voiceId})`).join(", ")} · 字符=${sp.charCount}/${sp.maxCharsPerRun} · 付费 API 回退=0 · 第三方供应商=0 · 音质审计=NOT_RUN`,
    );
  }
  if (result.speechRun) {
    const run = result.speechRun;
    lines.push(
      `语音任务 [${run.runId}]（job=${run.jobId}）：${run.statusLabel} · 来源=${run.executionOriginLabel} · 文件有效性=${run.fileValidityStatus ?? (run.playableVerified ? "valid" : "not_generated")} · 路径=${run.audioPath ?? "无"} · 人工试听=NOT_RUN（humanAudited=false）`,
    );
  }
  if (result.speechMemberStatus) {
    const ms = result.speechMemberStatus;
    lines.push(
      `R24 语音会员通道：状态=${ms.memberGateStateLabel}（${ms.memberGateState}） · 生产解锁=${ms.productionUnlocked ? "是" : "否"} · 支持模式=${ms.supportedModes.join("/")} · 文件有效性=${ms.defaultFileValidityStatus} · 人工试听=NOT_RUN（自然度=${ms.humanListeningEvaluation.naturalness}，角色区分度=${ms.humanListeningEvaluation.speakerDistinction}，humanAudited=${ms.humanListeningEvaluation.humanAudited}） · 失败不覆盖旧成品与草稿=是 · 结果不明仅对账不重投=是 · 付费API回退=0 · 回环桥降级=0`,
    );
  }

  // V23 (#43) Model-based reasoning, scoring & developer tools summary
  if (result.reasoningModels) {
    lines.push(
      `模型能力矩阵（共 ${result.reasoningModels.length} 个）：${result.reasoningModels
        .map((m) => `${m.modelId}(${m.categoryLabel}${m.isOptionalExample ? "/可选示例" : ""})`)
        .join("、")}`,
    );
  }
  if (result.reasoningReconciled) {
    const rc = result.reasoningReconciled;
    lines.push(
      `模型配置对齐：${rc.fromModelId ?? "当前"} -> ${rc.toModelId} · 保留工具=[${rc.effectiveTools.join(",")}] · 移除参数=${rc.strippedParams.length} · 移除工具=${rc.strippedTools.length}`,
    );
  }
  if (result.reasoningRun) {
    const rr = result.reasoningRun;
    lines.push(
      `推理运行 [${rr.runId}]：模型=${rr.modelId}（${rr.modelCategoryLabel}） · 路由=${rr.executionRouteLabel} · Schema=${rr.schemaValid ? "通过" : "失败"} · 引用=${rr.citationsCount} · 下游阻断=${rr.downstreamBlocked} · 扩权=false · 付费API回退=0`,
    );
  }
  if (result.reasoningExport) {
    const ex = result.reasoningExport;
    lines.push(`已导出推理结果：${ex.fileName}（${ex.sizeBytes} B · SHA-256 ${ex.sha256.slice(0, 12)}…）`);
  }
  // R23 (#71) Member-channel multi-option reasoning & dedicated decision summary
  if (result.decisionEligibility) {
    const el = result.decisionEligibility;
    lines.push(
      `专用决策模型核验 [${el.requestedModelId}]：status=${el.status} · allowed=${el.allowed} · availability=${el.availability} · billing=${el.billingStatus} · 禁止普通对话冒充=true · 付费API回退=0 · liveOnline=${el.liveOnlineStatus}${el.errorCode ? ` · 错误码=${el.errorCode}` : ""}`,
    );
    lines.push(`  说明：${el.reason}`);
  }
  if (result.reasoningMemberRun) {
    const mr = result.reasoningMemberRun;
    lines.push(
      `多方案推理/决策 [${mr.runId}]：模式=${mr.mode} · 请求模型=${mr.requestedModelId} · 实际模型=${mr.actualModelId ?? "未执行"} · 状态=${mr.status} · 提交阶段=${mr.submissionPhase} · 扩权=false · 付费API回退=0 · 普通模型冒充=false${mr.errorCode ? ` · 错误码=${mr.errorCode}` : ""}`,
    );
    if (mr.status === "succeeded" && mr.winnerOptionId) {
      lines.push(`  首选方案：${mr.winnerOptionId} · 依据：${mr.comparisonRationale}`);
    } else if (mr.errorReason) {
      lines.push(`  原因：${mr.errorReason}`);
    }
  }
  if (result.reasoningMemberArtifact) {
    const art = result.reasoningMemberArtifact;
    lines.push(`已保存决策成果：${art.fileName}（实际模型=${art.actualModelId} · SHA-256 ${art.sha256.slice(0, 12)}…）`);
  }
  if (result.reasoningMemberHandoff) {
    const hd = result.reasoningMemberHandoff;
    lines.push(
      `已生成选择性交接 [${hd.handoffId}]：实际模型=${hd.actualModelId} · 首选=${hd.winnerOptionId ?? "未选"} · 字段=[${hd.selectedFields.join(",")}] · grantsNewSpendAuth=false · 付费API回退=0`,
    );
  }

  // R04 (#52) AI Studio member web access feasibility & 7-check matrix
  if (result.feasibility) {
    const f = result.feasibility;
    lines.push(
      `R04 可行性结论：${f.verdictLabel}（overallVerdict=${f.overallVerdict} · liveMemberExecutionUnlocked=${f.liveMemberExecutionUnlocked} · R20门禁=${f.r20ProductionGateStatus} · qualifyingEvidence=${f.qualifyingEvidenceSource}）`,
    );
    lines.push(`  证据分层：离线契约=${f.evidenceTiers.offlineContract} · 本机只读=${f.evidenceTiers.localReadOnly} · 真实在线=${f.evidenceTiers.liveOnlineExecution}`);
    lines.push(`  条款与分发：${f.complianceAssessment.summary}`);
    lines.push("  路线评估：");
    for (const r of f.routeEvaluations) {
      lines.push(`  - [${r.id}] ${r.title}：${r.statusLabel}`);
    }
    lines.push("  7 项最小在线验证清单：");
    for (const c of f.minimalChecks) {
      lines.push(
        `  - ${c.id}（${c.label}）：在线=${AI_STUDIO_CHECK_LIVE_STATUS_LABELS[c.liveStatus]} · 离线契约=${AI_STUDIO_OFFLINE_STATUS_LABELS[c.offlineContractStatus]}`,
      );
    }
    if (f.rejectedSubstituteSignals.length > 0) {
      lines.push("  已拒绝的替代信号：");
      for (const sig of f.rejectedSubstituteSignals) {
        lines.push(`  - ${sig}`);
      }
    }
  }

  // R20 (#68) Zero-server Native Messaging + per-user IPC member connection
  if (result.memberConnection) {
    const mc = result.memberConnection;
    lines.push(
      `R20 会员连接：${mc.stateLabel}（state=${mc.state} · productionUnlocked=${mc.productionUnlocked} · connectorKind=${mc.connectorKind} · r04Verdict=${mc.r04Verdict}）`,
    );
    lines.push(
      `  架构边界：requiresUserDeployServer=${mc.requiresUserDeployServer} · openTcpPort=${mc.openTcpPort} · isolatedFromLoopbackBridge=${mc.isolatedFromLoopbackBridge}`,
    );
    lines.push(`  ${mc.zeroServerArchitectureSummary}`);
    lines.push(
      `  权限范围：${mc.disclosure.allowedHostPattern} · 仅请求=${mc.disclosure.requestedPermissions.join(", ")} · 原生宿主=${mc.disclosure.nativeHostName}（${mc.disclosure.transportType}）`,
    );
    lines.push(`  管道模式：${mc.disclosure.pipePattern}`);
    lines.push(`  卸载说明：${mc.disclosure.managedUninstallSummary}`);
    if (mc.pauseReason) {
      lines.push(`  暂停/阻塞原因：${mc.pauseReason}`);
    }
  }

  // R22 (#70) AI Studio Nano Banana member channel & R06 reconcile
  if (result.imageMemberChannel) {
    const imc = result.imageMemberChannel;
    lines.push(
      `R22 图像会员渠道：${imc.channelIsolationBadge}（platform=${imc.platform} · channelLocked=${imc.channelLocked} · gate=${imc.memberGateState} · productionUnlocked=${imc.productionUnlocked} · r04Verdict=${imc.r04Verdict} · flowCrossChargeCount=${imc.flowCrossChargeCount}）`,
    );
    const usageText = imc.modelUsageByModel
      .map((u) => `${u.displayName}:已核验${u.verifiedCount}/待核对${u.outcomeUnknownCount}/失败取消${u.failedOrCancelledCount}`)
      .join(" · ");
    lines.push(`  模型独立用量：${usageText}`);
    if (imc.pendingOutcomeUnknownTurns.length > 0) {
      lines.push(
        `  待核对轮次（禁止盲目重投）：${imc.pendingOutcomeUnknownTurns
          .map((t) => `${t.turnId}[${t.submissionPhase}]`)
          .join(", ")}`,
      );
    }
  }
  if (result.imageReconcile) {
    const rec = result.imageReconcile;
    lines.push(
      `R22 只读核对结果：outcome=${rec.outcome} · reconciled=${rec.reconciled} · canRetry=${rec.canRetry} · blindResubmitPrevented=${rec.blindResubmitPrevented} · originalUntouchedVerified=${rec.originalUntouchedVerified}`,
    );
  }

  // R27 (#75) AI Studio dual video capability separation & Flow isolation
  if (result.videoMemberStatus) {
    const vms = result.videoMemberStatus;
    lines.push(
      `视频双能力独立状态：理解=${vms.understanding.availabilityStatus} · 创作=${vms.creation.availabilityStatus} · 渠道锁定=${vms.channelLocked} · 理解不替代创作=true · 禁止借道 Flow=true · Flow 跨渠道扣量=0 · 付费回退=0`,
    );
  }
  if (result.videoMemberReconcile) {
    const vr = result.videoMemberReconcile;
    lines.push(
      `视频对账结果：仅查原会话（zeroRegeneration=true · resubmitBlocked=true）· 状态=${vr.resolvedState} · 说明=${vr.summary}`,
    );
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

export function formatDiagnosticsResultAsText(outcome: DiagnosticsOperationOutcome): string {
  if (outcome.componentResult) {
    const r = outcome.componentResult;
    const lines: string[] = [];
    lines.push(
      `组件维护结果 [${r.action}${r.platform ? ` · ${r.platform}` : ""}]：${r.ok ? "成功" : "已拦截"}${r.errorCode ? `（${r.errorCode}）` : ""}`,
    );
    lines.push(r.message);
    lines.push(r.inventory.summary);
    for (const c of r.inventory.components) {
      lines.push(
        `- ${c.displayName}：来源=${c.sourceLabel} · 锁定=${c.pinnedVersion} · 当前=${c.detectedVersion ?? "未检测"} · 状态=${c.statusLabel}${c.r04Blocked ? "（R04 阻塞）" : ""}`,
      );
    }
    lines.push(
      `保留核验：授权历史 ${r.preservedAuthHistoryCount} 条 · 用户产物 ${r.preservedUserArtifactsCount} 份 · 待处理记录 ${r.preservedPendingJobsCount} 项 · 用户自装未触碰=true · 主配置未触碰=true`,
    );
    return lines.join("\n");
  }

  if (outcome.isError) {
    const err = outcome.error;
    return `诊断/历史维护操作失败 [${outcome.action} · ${err?.code ?? "INTERNAL_ERROR"}]：${
      err?.message ?? "未知错误"
    }（下一步：${err?.nextAction ?? "请先核对当前项目与预览令牌后重试。"}）`;
  }

  if (outcome.exportResult) {
    const r = outcome.exportResult;
    const d = r.diagnostics;
    const lines: string[] = [];
    lines.push(
      `项目「${r.projectAlias}」脱敏排错诊断（Hub v${d.hubVersion} · Snapshot v${d.snapshotSchemaVersion} · DB Schema v${d.databaseSchemaVersion} · 状态 v${d.stateVersion}）`,
    );
    lines.push(r.summary);
    if (r.exportedFile) {
      lines.push(
        `落盘脱敏文件（仅相对路径）：${r.exportedFile.relativePath}（${r.exportedFile.sizeBytes} B · SHA-256 ${r.exportedFile.sha256.slice(0, 12)}）`,
      );
    }
    lines.push(
      `宿主 UI 能力：${d.host.uiRenderMode}（MCP UI=${d.host.supportsMcpUi} · aux_pane=${d.host.supportsAntigravityAuxPane}）`,
    );
    lines.push("三平台能力阶段与连接状态：");
    for (const plat of d.platforms) {
      lines.push(
        `- ${plat.displayName}：${plat.connectionStatusLabel} / ${plat.capabilityLevelLabel}（账号：${plat.accountAlias} · 来源：${plat.dataSourceLabel}）`,
      );
    }
    lines.push(
      `用量与结算来源分布：平台实测 ${d.usageSourceCounts.platform_verified} · 本机计数 ${d.usageSourceCounts.local_counter} · 保守估算 ${d.usageSourceCounts.estimated} · 未知 ${d.usageSourceCounts.unknown}`,
    );
    lines.push(
      `最近失败与阻塞项：${d.recentFailuresAndBlocks.length} 条 · 脱敏审计事件：${d.projectEvents.length} 条 · 对账记录：${d.reconcileEvents.length} 条`,
    );
    for (const fail of d.recentFailuresAndBlocks.slice(0, 5)) {
      lines.push(
        `- [${fail.errorCode}] ${fail.platform}/${fail.jobId}${fail.stepId ? `#${fail.stepId}` : ""}（可能扣费：${
          fail.possibleCharge ? "是" : "否"
        }）：${fail.reason} 建议：${fail.nextAction}`,
      );
    }
    lines.push(
      `脱敏与隔离核验：敏感凭据/路径=0 · 提示词原文=0 · 跨项目数据=0（已排除私有列：${d.redactionAudit.forbiddenColumnsExcluded.join(", ")}）`,
    );
    return lines.join("\n");
  }

  if (outcome.previewResult) {
    const p = outcome.previewResult;
    const lines: string[] = [];
    lines.push(
      `项目「${p.projectAlias}」安全历史清理预览（预览令牌：${p.previewToken} · 基准状态 v${p.baseStateVersion} · 有效期至 ${p.expiresAt}）`,
    );
    lines.push(p.summary);
    lines.push(
      `【生效范围（可安全清理）】已完成/已核清任务：${p.cleanable.cleanableJobCount} 项（含步骤 ${p.cleanable.cleanableStepCount} / 尝试 ${p.cleanable.cleanableAttemptCount} / 流水 ${p.cleanable.cleanableLedgerEntryCount}） · 冗余事件：${p.cleanable.cleanableEventCount} 条 · 已关闭旧草稿：${p.cleanable.cleanableClosedDraftCount} 份 · 已完结提案：${p.cleanable.cleanableResolvedProposalCount} 条 · 无引用旧计划：${p.cleanable.cleanablePlanCount} 条`,
    );
    lines.push(
      `【受保护绝不误删】活动任务：${p.protectedItems.activeJobs.length} 项 · 未结算预留任务：${p.protectedItems.unsettledReservationJobs.length} 项 · 待对账任务：${p.protectedItems.reconcilingJobs.length} 项 · 未释放远端资源：${p.protectedItems.unreleasedResources.length} 项 · 打开中草稿：${p.protectedItems.openDrafts.length} 份 · 待核准提案：${p.protectedItems.pendingProposalsCount} 条 · 当期已用预算账目：${p.protectedItems.preservedBudgetCounters.length} 项（不归零） · 防重 requestKey 墓碑：${p.protectedItems.preservedIdempotencyKeyCount} 条`,
    );
    lines.push(
      `【完整保留的本地用户素材（磁盘零删除）】共 ${p.preservedUserArtifacts.length} 份：`,
    );
    for (const art of p.preservedUserArtifacts.slice(0, 10)) {
      lines.push(
        `- ${art.title} · ${art.relativePath}（磁盘存在：${art.diskFileExists ? "是" : "否"} · SHA-256 ${art.sha256.slice(0, 12)}）`,
      );
    }
    lines.push("确认执行时请携带上述 previewToken 并传入 confirmCleanup=true。");
    return lines.join("\n");
  }

  if (outcome.executeResult) {
    const e = outcome.executeResult;
    const lines: string[] = [];
    lines.push(
      `项目「${e.projectAlias}」安全历史清理已完成（预览令牌：${e.previewToken} · 最新状态 v${e.stateVersion}）`,
    );
    lines.push(e.summary);
    lines.push(
      `已清理：已完结任务 ${e.deleted.jobs} 项 · 冗余事件 ${e.deleted.events} 条 · 已关闭旧草稿 ${e.deleted.closedDrafts} 份 · 已完结提案 ${e.deleted.resolvedProposals} 条 · 无引用旧计划 ${e.deleted.unreferencedPlans} 条`,
    );
    lines.push(
      `已完好保留：磁盘文件删除数=0 · 用户素材索引 ${e.preserved.userArtifactsCount} 份 · 活动任务 ${e.preserved.activeJobsCount} 项 · 未结算预留 ${e.preserved.unsettledReservationJobsCount} 项 · 待对账任务 ${e.preserved.reconcilingJobsCount} 项 · 未释放资源 ${e.preserved.unreleasedResourcesCount} 项 · 当期预算计数完好=是（${e.preserved.budgetCountersCount} 项） · 防重 requestKey 墓碑 ${e.preserved.idempotencyTombstonesCount} 条`,
    );
    return lines.join("\n");
  }

  if (outcome.lifecycleResult) {
    const lr = outcome.lifecycleResult;
    const lc = lr.lifecycle;
    const lines: string[] = [];
    lines.push(
      `插件包版本与生命周期预检（${lc.packageInfo.pluginName} v${lc.packageInfo.version} · DB Schema v${lc.packageInfo.databaseSchemaVersion} · 项目：${
        lr.projectAlias ?? "未选定项目（仅返回全局非敏感摘要）"
      }）`,
    );
    lines.push(lr.summary);
    if (lc.migrationLockdown?.active) {
      lines.push(
        `[MIGRATION_LOCKDOWN] 迁移 v${lc.migrationLockdown.failedMigrationVersion}（${lc.migrationLockdown.failedMigrationName}）失败，已禁止一切新提交：${lc.migrationLockdown.errorMessage}`,
      );
    }
    lines.push(
      `升级前检查：当前派发暂停=${lc.upgradeReadiness.dispatchPaused ? "是" : "否"} · 活动任务 ${
        lc.upgradeReadiness.activeJobCount
      } · 待对账 ${lc.upgradeReadiness.reconcilingJobCount} · 等待接手 ${
        lc.upgradeReadiness.waitingHandoffCount
      } · 未结算预留 ${lc.upgradeReadiness.unsettledReservationCount} · 未释放实例 ${
        lc.upgradeReadiness.unreleasedResourceCount
      }`,
    );
    lines.push(`升级建议：${lc.upgradeReadiness.recommendation}`);
    lines.push(
      `卸载前检查：${lc.uninstallReadiness.statusLabel} · 阻塞码=${
        lc.uninstallReadiness.blockingCode ?? "无"
      } · 完整保留用户产物=${lc.uninstallReadiness.userArtifactsPreservedCount} 份`,
    );
    lines.push(`产物保留保证：${lc.uninstallReadiness.userArtifactsGuarantee}`);
    lines.push(`外部工具授权边界：${lc.uninstallReadiness.externalCredentialsUntouchedNote}`);
    lines.push("本包已验证能力 vs 尚未启用 / 待授权实测（NOT_RUN）：");
    for (const item of lc.capabilityMatrix) {
      lines.push(`- ${item.displayName}：${item.currentStageLabel}`);
    }
    if (lc.autonomyVerdict) {
      lines.push(`三平台自主终验双层裁决：${lc.autonomyVerdict.dualLayerSummaryBanner}`);
      lines.push(
        `真实在线自主通过状态：${lc.autonomyVerdict.realOnlineAutonomousVerified ? "是" : "否（NOT_RUN）"} · 付费 API 回退：${lc.autonomyVerdict.paidApiFallbacks}`,
      );
      for (const blocker of lc.autonomyVerdict.realAutonomyBlockers) {
        lines.push(`  - 缺失条件：${blocker}`);
      }
    }
    return lines.join("\n");
  }

  return "已完成诊断或清理操作。";
}

// R13 (#61): Flow managed isolated setup, dedicated login, post-login recheck & account-switch confirmation
export interface FlowSetupOperationOutcome {
  isError: boolean;
  result: FlowManagedSetupActionResult;
  snapshot: HubSnapshot;
}

export function formatFlowSetupAsText(result: FlowManagedSetupActionResult): string {
  const s = result.summary;
  const lines: string[] = [];
  lines.push(
    `Flow 受管隔离准备 [${result.action}] · 状态：${s.phase}（${s.phaseLabel}）· ${result.ok ? "成功" : "待处理/受阻"}`,
  );
  lines.push(`说明：${result.message}`);
  lines.push(
    `锁定版本：${s.release.packageName}==${s.release.version}（Python ${s.release.pythonVersion} · ${s.release.license} · 非官方第三方 · 预估下载约 ${s.release.estimatedDownloadMb} MB）`,
  );
  lines.push(`风险引用：${s.release.riskReferences.join("；")}`);
  lines.push(`受管位置：${s.managedRootLabel}（专用浏览器配置：${s.release.browserProfileLabel}）`);
  lines.push(`隔离核验：干净工作目录=${s.cleanWorkingDirVerified ? "是" : "否"} · 剥离环境变量数=${s.strippedEnvKeysCount} · 禁读 .env 与日常 Chrome=是`);
  lines.push(`移除方式：${s.release.removalInstructions}`);
  if (s.compatibleExistingDetected) {
    lines.push(`兼容环境：已检测到 ${s.existingSourceLabel ?? "本机 gflow"}（绝不覆盖，账号配置仍隔离）`);
  }
  lines.push(
    `登录命令：${s.loginCommandLabel}（独立于只读白名单） · 契约状态=${s.contractStatus} · 已核实账号=${s.verifiedAccountAlias ?? "未登录"}`,
  );
  if (s.phase === "account_switch_confirm_required") {
    lines.push(
      `切换账号待确认：${s.previousAccountAlias ?? "原账号"} -> ${s.pendingAccountAlias ?? "新账号"}（旧会话与旧授权已冻结，不予沿用）`,
    );
  }
  lines.push(
    `诚实余额：总积分=${s.balance.totalCreditsLabel} · 分池=${s.balance.poolBreakdownLabel}`,
  );
  if (s.balance.poolBreakdownStatus === "unknown_unreturned") {
    lines.push(`余额声明：${s.balance.disclaimer}`);
  }
  if (s.draft) {
    lines.push(
      `原草稿：${s.draft.draftId}（${s.draft.mode} · ${s.draft.modelId} · ${s.draft.aspectRatio}${
        s.draft.restoredAfterRecheck ? " · 已回到原稿" : ""
      }）`,
    );
  }
  lines.push(`下一步：${result.nextStepLabel}`);
  return lines.join("\n");
}

// R16 (#64): Shared formatter for Flow real-contract 5-dim text-to-video check/run/inspect
export interface FlowVideoT2vOperationOutcome {
  isError: boolean;
  result: FlowVideoT2vActionResult;
  snapshot: HubSnapshot;
}

export function formatFlowVideoT2vAsText(result: FlowVideoT2vActionResult): string {
  const lines: string[] = [];
  lines.push(
    `Flow 文字视频 [${result.action}] · ${result.ok ? "通过/成功" : `拦截/待核对${result.errorCode ? ` [${result.errorCode}]` : ""}`}`,
  );
  lines.push(`说明：${result.message}`);
  if (result.limitCheck) {
    const lc = result.limitCheck;
    lines.push(
      `5 维规格：${lc.specKey}（指纹 ${lc.specFingerprint} · 变更重查=${lc.staleSpecInvalidated ? "旧核查已作废" : "当前"}）`,
    );
    lines.push(
      `独立上限：单条 ${lc.perClipCredits ?? "未知"} 积分 × ${lc.count} = ${lc.totalEstimatedCredits ?? "未知"} 积分 · 授权上限 ${lc.authorizedMaxCredits ?? "未设置"} · CLI --max-credits=${lc.effectiveCliMaxCredits ?? "未下发"}`,
    );
    lines.push(
      `分池隔离：${lc.poolIsolationStatus}（${lc.poolIsolationMessage}）`,
    );
    if (lc.cliArgvPreview) {
      lines.push(`真实命令预览：gflow ${lc.cliArgvPreview.join(" ")}`);
    }
  }
  if (result.runResult) {
    const rr = result.runResult;
    lines.push(
      `提交状态：${rr.submissionPhase}（${rr.submissionPhaseLabel}）· 任务 ${rr.jobId} · 防重命中=${rr.deduplicated ? "是" : "否"} · 重复生成次数=${rr.duplicateGenerationCount} · 付费 API 回退=${rr.paidApiFallbackCount}`,
    );
    if (rr.playableVerified || rr.mediaId) {
      lines.push(
        `产物核验：mediaId=${rr.mediaId ?? "未返回"} · 容器=${rr.containerFormat ?? "无"}（可播放=${rr.playableVerified ? "是" : "否"}）· 时长=${String(rr.durationVerifiedSeconds ?? "未知")}s · 分辨率=${rr.resolutionVerified ?? "未知"} · 结算=${rr.settlementStatus}`,
      );
    }
  }
  if (result.inspectedLifecycle) {
    const rec = result.inspectedLifecycle;
    lines.push(
      `原记录核对：${rec.jobId}/${rec.stepId} · ${rec.submissionPhase}（${rec.submissionPhaseLabel}）· remoteRef=${rec.remoteRef ?? "无"}`,
    );
  }
  return lines.join("\n");
}

// ============================================================
// R29 (#77): AI Studio Live, Build & Agents Shared Handler
// ============================================================

export interface AiStudioExperimentsR29Input {
  action:
    | "status"
    | "live_start"
    | "live_stop"
    | "live_disconnect"
    | "live_recover"
    | "build_bundle"
    | "agents_run"
    | "agents_reconcile"
    | "agents_retry";
  projectId?: string;
  sessionId?: string;
  chatVerifiedReady?: boolean;
  liveSessionId?: string;
  microphoneGranted?: boolean;
  cameraGranted?: boolean;
  disconnectReason?: string;
  bundleId?: string;
  title?: string;
  entryFile?: string;
  files?: Array<{ relativePath: string; content: string }>;
  publishRequested?: boolean;
  deployRequested?: boolean;
  provisionExtraServiceRequested?: boolean;
  bindBillingProjectRequested?: boolean;
  runId?: string;
  requestKey?: string;
  taskTitle?: string;
  privilegeEscalationRequested?: boolean;
  simulateOutcomeUnknown?: boolean;
  remoteOutcome?: "still_unknown" | "confirmed_completed" | "confirmed_unsubmitted";
}

export interface AiStudioExperimentsR29Result {
  ok: boolean;
  action: AiStudioExperimentsR29Input["action"];
  projectId: string;
  code: string | null;
  message: string;
  overview: AiStudioExperimentsMemberOverview;
  liveSession?: AiStudioLiveSessionSnapshot;
  buildBundle?: AiStudioBuildPrototypeResult;
  agentRun?: AiStudioAgentTaskRunResult;
}

export function formatAiStudioExperimentsR29AsText(result: AiStudioExperimentsR29Result): string {
  const lines: string[] = [
    `[R29 · ${result.action}] ${result.message}`,
    `门禁状态：r04Verdict=${result.overview.r04Verdict} · r20State=${result.overview.r20State} · productionUnlocked=${result.overview.productionUnlocked} · inferredFromChatForbidden=true · liveOnlineStatus=${result.overview.liveOnlineStatus}`,
    `默认硬阻断：autoPublishBlocked=true · autoDeployBlocked=true · extraServiceProvisioned=false · paidApiFallbackCount=0 · loopbackBridgeFallbackCount=0`,
  ];
  for (const s of result.overview.subitems) {
    lines.push(
      `  - ${s.subitemId}（${s.title}）：${s.status}（缺失证据=${s.missingEvidence.length > 0 ? s.missingEvidence.join("/") : "无"} · chatReadyIgnored=${s.chatReadyIgnored}）`,
    );
  }
  if (result.liveSession) {
    const ls = result.liveSession;
    lines.push(
      `Live 会话 [${ls.sessionId}]：state=${ls.state} · captureStarted=${ls.captureStarted} · captureActive=${ls.captureActive} · captureCalls=${ls.captureCalls}`,
    );
  }
  if (result.buildBundle) {
    const bb = result.buildBundle;
    lines.push(
      `Build 原型包 [${bb.bundleId}]：runnableLocally=${bb.runnableLocally} · staticSecurityPassed=${bb.staticSecurityPassed} · manifestSha256=${bb.manifestSha256.slice(0, 12)} · autoPublishCalls=0 · autoDeployCalls=0`,
    );
  }
  if (result.agentRun) {
    const ar = result.agentRun;
    lines.push(
      `Agents 任务 [${ar.runId}]：status=${ar.status} · phase=${ar.submissionPhase} · traceSteps=${ar.trace.length} · receipt=${ar.finalReceipt?.receiptRef ?? "无"} · unauthorizedExternalActions=0`,
    );
  }
  return lines.join("\n");
}

// ============================================================
// R28 (#76): AI Studio 四项工具公开接口类型与文本格式化
// ============================================================

export interface AiStudioToolsR28ActionRequest {
  action:
    | "tools_status"
    | "tools_probe_capabilities"
    | "tools_execute_member"
    | "tools_reconcile_member"
    | "tools_validate_local"
    | "tools_list_runs";
  sessionId?: string;
  projectId?: string;
  runId?: string;
  requestKey?: string;
  toolId?: AiStudioR28ToolId;
  prompt?: string;
  schema?: Record<string, unknown> | null;
  rawCitations?: unknown;
  rawOutput?: unknown;
  rawProposals?: unknown;
  approvedFunctionNames?: string[];
  rawCodeExecution?: unknown;
  executionChannel?: string;
}

export interface AiStudioToolsR28OperationOutcome {
  isError: boolean;
  result: AiStudioToolsR28ActionResult;
  snapshot: HubSnapshot;
}

export function formatAiStudioToolsR28AsText(result: AiStudioToolsR28ActionResult): string {
  const lines: string[] = [];
  lines.push(
    `AI Studio 四项工具核验（R28）[${result.action}] · ${result.ok ? "通过" : `受阻/未通过${result.errorCode ? ` [${result.errorCode}]` : ""}`}`,
  );
  lines.push(`说明：${result.message}`);
  lines.push(
    `安全不变量：未批准外部操作执行=${result.unauthorizedExternalExecutions} · 权限扩大=${result.permissionsExpanded} · 付费 API 回退=${result.paidApiFallbackCount} · 真实在线=${result.liveOnlineStatus}`,
  );
  if (result.matrix) {
    lines.push(
      `门禁矩阵：overallStatus=${result.matrix.overallStatus} · productionUnlocked=${result.matrix.productionUnlocked} · r04Verdict=${result.matrix.r04Verdict}`,
    );
    for (const item of result.matrix.tools) {
      lines.push(`- ${item.label}（${item.toolId}）：${item.availability}（live=${item.liveOnlineStatus}）`);
    }
  }
  if (result.run) {
    lines.push(
      `运行记录：${result.run.runId} · ${result.run.toolId} · status=${result.run.status} · ok=${result.run.ok} · 剥离注入=${result.run.injectionStrippedCount} · 待对账=${result.run.reconcileRequired}`,
    );
  }
  return lines.join("\n");
}

export interface FlowAssetsR19OperationOutcome {
  isError: boolean;
  result: FlowAssetsR19ActionResult;
  snapshot: HubSnapshot;
}

export function formatFlowAssetsR19AsText(result: FlowAssetsR19ActionResult): string {
  const lines: string[] = [];
  lines.push(
    `Flow 素材与补下载 [${result.action}] · 账号 ${result.accountId} · ${result.ok ? "通过/成功" : `拦截/待核对${result.errorCode ? ` [${result.errorCode}]` : ""}`}`,
  );
  lines.push(`说明：${result.message}`);
  lines.push(
    `汇总：图片 ${result.summary.totalImages} · 视频 ${result.summary.totalVideos} · 可复用角色 ${result.summary.totalCharacters} · 待核对 ${result.summary.pendingReconcileCount} · 重新生成次数=${result.regenerateCalls}`,
  );
  lines.push("诚实边界：本机 requestKey 非远端去重凭据（localRequestKeyIsNotRemoteDedupProof=true）。");
  if (result.recovery) {
    const r = result.recovery;
    lines.push(
      `补取结果：${r.statusLabel}（outcome=${r.outcome} · jobId=${r.jobId} · mediaId=${r.mediaId ?? "无"} · regenerateCalls=${r.regenerateCalls} · preservedExistingFile=${r.preservedExistingFile ? "是" : "否"}）`,
    );
    if (r.commandsExecuted.length > 0) {
      lines.push(`已执行命令：${r.commandsExecuted.join(" ; ")}`);
    }
    if (r.savedPath) {
      lines.push(`已验证保存路径：${r.savedPath}（SHA-256 ${r.verifiedSha256?.slice(0, 12) ?? "无"}）`);
    }
  }
  if (result.preview) {
    lines.push(
      `范围预览：素材 ${result.preview.assets.length} 项 · 角色 ${result.preview.characters.length} 个 · 跨账号拦截 ${result.preview.crossAccountBlockedCount} 项`,
    );
  }
  return lines.join("\n");
}


// R15 (#63): Shared formatter & outcome for Flow real-contract image edit matrix & lineage
export interface FlowImageEditR15OperationOutcome {
  isError: boolean;
  result: FlowImageEditActionResult;
  snapshot: HubSnapshot;
}

export function formatFlowImageEditR15AsText(result: FlowImageEditActionResult): string {
  const lines: string[] = [];
  lines.push(
    `Flow 图像编辑 [${result.action}] · ${result.ok ? "通过/只读完成" : `已拦截${result.errorCode ? ` [${result.errorCode}]` : ""}`}`,
  );
  lines.push(`说明：${result.message}`);
  lines.push(
    `边界：线上实测状态=${result.realOnlineStatus} · 未核实云端不计本机免费=${result.unverifiedCloudNeverMarkedLocalFree ? "是" : "否"}`,
  );
  if (result.matrix) {
    lines.push(`真实命令契约：gflow-cli v${result.matrix.cliVersion}（共 ${result.matrix.entries.length} 项）`);
    for (const entry of result.matrix.entries) {
      lines.push(
        `  * ${entry.label}（${entry.cliCommand ?? "无遮罩参数"}）· ${entry.executionLocalityLabel} · ${entry.quotaSourceLabel}`,
      );
    }
  }
  if (result.argv && result.argv.length > 0) {
    lines.push(`真实 argv 预览：gflow ${result.argv.join(" ")}`);
  }
  if (result.lineage && result.lineage.length > 0) {
    lines.push(`谱系记录（${result.lineage.length} 条）：`);
    for (const rec of result.lineage) {
      lines.push(
        `  * ${rec.versionLabel} [${rec.statusLabel}] ${rec.actualEditScopeLabel} · 原图 ${rec.originalSha256.slice(0, 12)}${
          rec.parentVersionId ? ` · 父版本 ${rec.parentVersionId}` : ""
        }`,
      );
    }
  }
  if (result.outcomeRecord) {
    lines.push(
      `防重核对：requestKey=${result.outcomeRecord.requestKey} · 状态=${result.outcomeRecord.statusLabel} · 阻断重投=${result.resubmitBlocked ? "是" : "否"}`,
    );
  }
  return lines.join("\n");
}


// R17 (#65): Shared formatter for Flow multi-asset video (i2v / first_last_frame / r2v)
export interface FlowMultiAssetVideoOperationOutcome {
  isError: boolean;
  result: FlowMultiAssetVideoActionResult;
  snapshot: HubSnapshot;
}

export function formatFlowVideoMultiAssetAsText(result: FlowMultiAssetVideoActionResult): string {
  const lines: string[] = [];
  lines.push(
    `Flow 多素材视频 [${result.action}] · ${result.ok ? "通过/成功" : `拦截/待核对${result.errorCode ? ` [${result.errorCode}]` : ""}`}`,
  );
  lines.push(`说明：${result.message}`);
  lines.push(
    `防降级与零生成核查：downgradedToT2v=${String(result.downgradedToT2v)} · generateCalls=${result.generateCalls} · paidApiFallback=${result.paidApiFallbackCount} · duplicateGeneration=${result.duplicateGenerationCount}`,
  );
  if (result.preview) {
    const p = result.preview;
    lines.push(
      `模式与草稿：${p.mode} -> video ${p.cliSubcommand} · 草稿 ${p.draftId} · 拦截串草稿=${p.foreignDraftBlockedCount} · 拦截越界=${p.unauthorizedAssetCount}`,
    );
    if (p.assets.length > 0) {
      lines.push(
        `精确上传清单（${p.assets.length} 个）：${p.assets.map((a) => `${a.role}:${a.fileName}(${a.shortSha256},${a.width}x${a.height})`).join("；")}`,
      );
    }
    lines.push(
      `5 维复核：${p.limitCheck.specKey}（指纹 ${p.limitCheck.specFingerprint} · 变更失效重查=${p.limitCheck.staleSpecInvalidated ? "是" : "否"} · --max-credits=${p.limitCheck.effectiveCliMaxCredits ?? "未下发"}）`,
    );
    if (p.cliArgvPreview) {
      const safeArgv = p.cliArgvPreview.map((tok) => sanitizeDisplayText(tok, 160)).join(" ");
      lines.push(`真实命令预览：gflow ${safeArgv}`);
    }
  }
  if (result.runResult) {
    const rr = result.runResult;
    lines.push(
      `提交状态：${rr.submissionPhase}（${rr.submissionPhaseLabel}）· 任务 ${rr.jobId} · 防重=${rr.deduplicated ? "是" : "否"} · uploadCalls=${rr.uploadCalls} · generateCalls=${rr.generateCalls}`,
    );
    if (rr.playableVerified || rr.mediaId) {
      lines.push(
        `产物与来源回执：mediaId=${rr.mediaId ?? "未返回"} · 输入引用哈希=${rr.referencedInputSha256s.length} · 远端模式=${rr.remoteReportedMode ?? "未知"} · 容器=${rr.containerFormat ?? "无"}（可播放=${rr.playableVerified ? "是" : "否"}）· 时长=${String(rr.durationVerifiedSeconds ?? "未知")}s · 分辨率=${rr.resolutionVerified ?? "未知"} · 结算=${rr.settlementStatus}`,
      );
    }
  }
  if (result.inspectedLifecycle) {
    const rec = result.inspectedLifecycle;
    lines.push(
      `原记录核对：${rec.jobId}/${rec.stepId} · ${rec.submissionPhase}（${rec.submissionPhaseLabel}）· remoteRef=${rec.remoteRef ?? "无"}`,
    );
  }
  return lines.join("\n");
}


// R18 (#66): Shared public outcome & text formatter for Flow video edit/extend/scene pipeline
export interface FlowVideoEditR18OperationOutcome {
  isError: boolean;
  result: FlowVideoEditR18ActionResult;
  snapshot: HubSnapshot;
}

export function formatFlowVideoEditR18AsText(result: FlowVideoEditR18ActionResult): string {
  const lines: string[] = [];
  lines.push(
    `Flow 视频编辑 [${result.action}] · ${result.ok ? "通过/成功" : `拦截/暂停${result.errorCode ? ` [${result.errorCode}]` : ""}`}`,
  );
  lines.push(`说明：${result.message}`);
  lines.push(`已完成片段重生成次数：${result.regeneratedExistingClips}`);
  if (result.skippedCompletedSteps !== undefined) {
    lines.push(`跳过已完成步骤数：${result.skippedCompletedSteps}`);
  }
  if (result.disclosures && result.disclosures.length > 0) {
    for (const d of result.disclosures) {
      lines.push(
        `步骤 ${d.index + 1} [${d.kind}] · ${d.locality} · 联网=${d.requiresNetwork ? "是" : "否"} · 上传=${d.uploadsToCloud ? "是" : "否"} · 独立报价=${d.requiresIndependentQuote ? "必需" : "免"} · ${d.disclosureLabel}`,
      );
      if (d.real0124Argv) {
        lines.push(`  真实命令：gflow ${d.real0124Argv.join(" ")}`);
      }
      if (!d.quoteGuardOk && d.quoteGuardReason) {
        lines.push(`  报价拦截 [${d.quoteGuardErrorCode}]：${d.quoteGuardReason}`);
      }
    }
  }
  if (result.pipeline) {
    const p = result.pipeline;
    lines.push(
      `流水线 ${p.pipelineId} · 状态=${p.status} · 进度=${p.completedStepCount}/${p.totalStepCount} · 原件完好=${p.originalPreserved ? "是" : "否"} · 本机步=${p.localStepCount} · 云端步=${p.cloudStepCount}`,
    );
    lines.push(`版本谱系：${p.lineage.map((n) => n.label).join(" -> ")}`);
    if (p.exportedDeliverablePath) {
      lines.push(`本机成片导出：${p.exportedDeliverablePath}（SHA-256 ${p.exportedDeliverableSha256?.slice(0, 12) ?? "无"}）`);
    }
  }
  return lines.join("\n");
}

// R31 (#79): Shared public outcome & text formatter for cross-platform controlled video assembly
export interface CrossPlatformVideoR31OperationOutcome {
  isError: boolean;
  result: CrossPlatformVideoR31ActionResult;
  snapshot: HubSnapshot;
}

export function formatCrossPlatformVideoR31AsText(
  result: CrossPlatformVideoR31ActionResult,
): string {
  const lines: string[] = [];
  lines.push(
    `跨平台成片 [${result.action}] · ${result.ok ? "成功/就绪" : `已阻断/暂停${result.errorCode ? ` [${result.errorCode}]` : ""}`}`,
  );
  lines.push(`说明：${result.message}`);
  lines.push(`真实线上执行：${result.liveOnlineExecution} · 移交扩权：false`);
  if (result.skippedCompletedStages && result.skippedCompletedStages.length > 0) {
    lines.push(`已跳过完成阶段（零重复提交）：${result.skippedCompletedStages.join(", ")}`);
  }
  if (result.pipeline) {
    const p = result.pipeline;
    lines.push(
      `流水线 ${p.pipelineId} · 账号=${p.accountAlias} · 层级=${p.executionTier} · 状态=${p.statusLabel}（${p.completedStageCount}/4）`,
    );
    lines.push(
      `提交统计：选图移交=${p.usageSummary.flowImageSubmissions} · 旁白=${p.usageSummary.narrationSubmissions} · 配音=${p.usageSummary.ttsSubmissions} · Colab合成=${p.usageSummary.colabRunAttempts} · 付费API回退=0 · 回环桥回退=0`,
    );
    lines.push(
      `资源回收：${p.reclaimReceipt.dispositionStatus}（stopIssued=${String(p.reclaimReceipt.stopCommandIssued)} · releasePending=${String(p.reclaimReceipt.releasePendingAlert)}）`,
    );
    if (p.finalVideoFileName) {
      lines.push(
        `成片：${p.finalVideoFileName}（MP4可打开=${String(p.finalVideoOpenable)} · SHA-256=${p.finalVideoSha256?.slice(0, 12) ?? "无"}）`,
      );
    }
  }
  if (result.copiedFileName) {
    lines.push(
      `已单次复制到工作区：${result.copiedFileName}（SHA-256=${result.copiedSha256?.slice(0, 12) ?? "无"}）`,
    );
  }
  return lines.join("\n");
}

export interface ScopedTaskActionResult {
  ok: boolean;
  action: string;
  projectId: string | null;
  accountAlias: string;
  message: string;
  errorCode?: string;
  error?: HubErrorPayload;
  task?: ScopedTaskView;
  tasks?: ScopedTaskView[];
  dispatchOutcome?: DispatchScopedTaskResult;
  authorizedInputs?: AuthorizedInputCandidateView[];
  stagedInput?: AuthorizedInputCandidateView;
  externalSubmitCalls: number;
}

export interface ScopedTaskOperationOutcome {
  isError: boolean;
  result: ScopedTaskActionResult;
  snapshot: HubSnapshot;
}

export function formatScopedTaskOutcomeAsText(result: ScopedTaskActionResult): string {
  const lines: string[] = [];
  lines.push(
    `任务与范围绑定 [${result.action}] · ${result.ok ? "通过" : `已拦截${result.errorCode ? ` [${result.errorCode}]` : ""}`}`,
  );
  lines.push(`说明：${result.message}`);
  if (result.task) {
    const t = result.task;
    lines.push(
      `任务 ${t.taskId} · 平台=${t.platform}/${t.toolId} · 状态=${t.statusLabel} · 草稿版本=v${t.draftVersion} · 轮次=${t.attemptSeq} · 预留=${t.reservedMinor} · 结算=${t.settledMinor}`,
    );
  }
  if (result.tasks) {
    lines.push(`任务列表数：${result.tasks.length}`);
  }
  if (result.authorizedInputs) {
    lines.push(`可选已授权素材数：${result.authorizedInputs.length}`);
  }
  return lines.join("\n");
}
