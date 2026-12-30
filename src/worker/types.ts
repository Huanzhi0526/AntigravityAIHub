import type { PlanStepInput } from "../policy/index.js";
import type {
  AiStudioBillingStatus,
  AiStudioValidatedAnalysisResult,
  BudgetLedgerEntryView,
  FlowCreditPool,
  HubControlAction,
  HubControlResult as SharedHubControlResult,
  HubErrorCode,
  HubScopeMode,
  JobArtifactKind,
  JobArtifactView,
  JobDetailView,
  JobStatus,
  JobTriggerSource,
  PlatformId,
  PolicyUnitBudgetView,
  ProjectAuditEvent,
  RuntimeOwnership,
  SettlementSource,
  StepExecutionChannelInfo,
  StepUnitCostView,
  SupervisionStatusSummary,
  TaskListState,
  TaskOverviewSummary,
} from "../shared/index.js";
import type { StepChannelInspectContext } from "./execution-channel.js";

export interface WorkerStatusProvider {
  getOverview(projectId: string | null, recentEvents: ProjectAuditEvent[]): TaskOverviewSummary;
}

export type SimulatedRemoteDisconnectState =
  | "unknown"
  | "succeeded_verified"
  | "succeeded_estimated"
  | "running_then_succeeded"
  | "not_submitted";

export type ArtifactWriteFailureMode =
  | "none"
  | "disk_full"
  | "corrupt_hash"
  | "corrupt_length"
  | "write_error";

export interface ExternalDeviceSpendSimulation {
  unitKey: string;
  deltaMinor: number;
  observedBalanceMinor: number;
  note?: string;
}

export interface StepSimulationOverride {
  liveFlowCreditsPerItem?: number;
  liveColabCuPerHour?: number;
  liveBillingStatus?: AiStudioBillingStatus;
  liveCreditPool?: FlowCreditPool;
  livePlatformVerifiedAvailable?: number;
  outcome?: "succeed" | "fail_before_submit" | "unknown_submission" | "waiting_handoff";
  actualCostMultiplier?: number;
  delayMs?: number;
  beforeSubmitDelayMs?: number;
  failureReason?: string;
  cancellable?: boolean;
  cancelConfirmed?: boolean;
  cancelActualCostMultiplier?: number;
  spawnsRuntime?: boolean;
  runtimeOwnership?: RuntimeOwnership;
  runtimeSessionName?: string;
  unsavedFiles?: string[];
  checkpointNote?: string;
  stopConfirmed?: boolean;
  /** T08: simulated remote state after disconnect/crash (defaults to "unknown" when outcome === "unknown_submission") */
  remoteStateAfterDisconnect?: SimulatedRemoteDisconnectState;
  /** T08: settlement source returned on succeed or remote recovery */
  settlementSource?: "platform_verified" | "estimated";
  /** T08: simulated local disk/integrity write failure after remote generation succeeds */
  artifactWriteFailure?: ArtifactWriteFailureMode;
  /** T08: simulated external-device spend observed on account balance (MUST NOT be attributed to this job) */
  externalDeviceSpend?: ExternalDeviceSpendSimulation;
}

export interface SubmitSimulationOptions {
  stepOverrides?: Record<string, StepSimulationOverride>;
}

export interface ReconcileControlSimulation {
  remoteState?: "succeeded_verified" | "succeeded_estimated" | "running" | "not_submitted" | "unknown";
  actualCostMultiplier?: number;
  artifactWriteFailure?: ArtifactWriteFailureMode;
  externalDeviceSpend?: ExternalDeviceSpendSimulation;
}

export interface StepQuoteContext {
  jobId: string;
  projectId: string;
  stepId: string;
  stepOrder: number;
  step: PlanStepInput;
  policyVersion: number;
  accountAlias: string;
  simulationOverride?: StepSimulationOverride;
}

export interface StepLiveQuote {
  known: boolean;
  colabCuPerHourMinor?: number | null;
  flowCreditsPerItem?: number | null;
  platformVerifiedAvailableMinor?: number | null;
  creditPool?: FlowCreditPool;
  billingStatus?: AiStudioBillingStatus;
  blockCode?: HubErrorCode;
  blockReason?: string;
  blockNextAction?: string;
  // V15 (#35): spec-bound video quote metadata
  quoteSpecFingerprint?: string;
  quoteExpiresAt?: string;
  mediaType?: "image" | "video";
  videoQuoteVerified?: boolean;
  // R14 (#62): Verified 0-credit Flow image quote (never applies to video)
  zeroCreditVerified?: boolean;
  note: string;
}

export interface SimulatedRuntimeSpawnInfo {
  runtimeId: string;
  sessionName: string;
  hardware: string;
  ownership: RuntimeOwnership;
  ownershipReason: string;
  unsavedFiles: string[];
  checkpointNote: string;
  scheduledStopAt: string;
}

export interface WorkflowStageUploadItem {
  realPath: string;
  fileName: string;
  relativePath: string;
  sha256: string;
  kind: "analysis_report" | "image" | "manifest";
}

export interface StepExecutionContext {
  jobId: string;
  projectId: string;
  stepId: string;
  attemptId: string;
  attemptNo: number;
  idempotencyToken: string;
  requestFingerprint?: string;
  expectedRemoteRef?: string;
  submittedAt?: string;
  step: PlanStepInput;
  accountAlias: string;
  outputDir: string;
  reservedCosts: StepUnitCostView[];
  /** Hub-computed single-item credit cap enforced for Flow generation (NEVER accepted as caller override). */
  flowCreditCap?: number;
  /** Controlled upstream stage artifacts verified by Hub workflow gate for upload to Colab trial runtime. */
  workflowStageUploads?: WorkflowStageUploadItem[];
  simulationOverride?: StepSimulationOverride;
  signal?: AbortSignal;
  onSubmitted?: (info: {
    remoteRef: string;
    runtime?: SimulatedRuntimeSpawnInfo;
  }) => void;
}

export interface StepCancelContext {
  jobId: string;
  projectId: string;
  stepId: string;
  attemptId: string;
  remoteRef: string | null;
  step: PlanStepInput;
  reservedCosts: StepUnitCostView[];
  reason: string;
  simulationOverride?: StepSimulationOverride;
}

export interface StepCancelResult {
  attempted: boolean;
  cancellable: boolean;
  confirmed: boolean;
  possibleCharge: boolean;
  message: string;
  actualCosts?: StepActualCostItem[];
  /** T12: When true, cancel could NOT confirm refund/non-charge -> move step & job to `reconciling` and keep reservation frozen. */
  requiresReconcile?: boolean;
  reconcileCode?: HubErrorCode;
  /** T12: When true, remote task already finished & charged before cancel -> settle once & archive original artifact. */
  alreadyCompletedRemotely?: boolean;
  settlementSource?: "platform_verified" | "estimated";
  artifacts?: SimulatedArtifactDraft[];
}

export interface RuntimeStopContext {
  jobId: string;
  projectId: string;
  stepId: string;
  attemptId: string;
  runtimeId: string;
  sessionName: string;
  hardware: string;
  reason: string;
  mode: "scheduled" | "manual_early_stop" | "host_exiting";
  simulationOverride?: StepSimulationOverride;
}

export interface RuntimeStopResult {
  confirmed: boolean;
  possibleCharge: boolean;
  message: string;
  stoppedAt?: string;
}

export interface SimulatedArtifactDraft {
  kind: JobArtifactKind;
  title: string;
  relativePath: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  verificationStatus: "verified" | "simulated_verified" | "failed";
  verificationNote: string;
  remoteRef?: string | null;
  remoteArtifactRef?: string | null;
  contentBytes?: Uint8Array;
  isSimulated: boolean;
  /** Non-empty when binary image inspection (decodability, dimensions, digest, or exact duplicate) failed. */
  inspectionFailure?: string;
  width?: number | null;
  height?: number | null;
  duplicateDetected?: boolean;
  containerFormat?: "mp4" | "webm" | "unknown" | null;
  durationSeconds?: number | null;
  resolution?: string | null;
}

export interface StepActualCostItem {
  platform: PlatformId;
  unitKey: string;
  actualMinor: number | null;
  basis?:
    | "actual_simulated"
    | "actual_verified"
    | "estimated_conservative_settle"
    | "manual_handoff_local_counter"
    | "playground_auto_local_counter";
}

export type StepExecutionOutcome =
  | {
      outcome: "succeeded";
      remoteRef: string;
      actualCosts: StepActualCostItem[];
      artifacts: SimulatedArtifactDraft[];
      summary: string;
      settlementSource?: "platform_verified" | "estimated" | "local_counter";
      artifactWriteFailure?: ArtifactWriteFailureMode;
      externalBalanceNote?: string | null;
      externalRealCallsDelta?: number;
      validatedAnalysisResult?: AiStudioValidatedAnalysisResult;
    }
  | {
      /** T14: Safe pre-submit abort of automated Playground run -> lossless downgrade to T13 manual waiting_handoff! */
      outcome: "fallback_to_handoff";
      code: HubErrorCode;
      reason: string;
      nextAction: string;
      permitId?: string | null;
      riskBlockSummaries?: string[];
      externalRealCallsDelta?: number;
    }
  | {
      outcome: "cancelled";
      remoteRef: string | null;
      confirmed: boolean;
      possibleCharge: boolean;
      actualCosts?: StepActualCostItem[];
      artifacts?: SimulatedArtifactDraft[];
      reason: string;
      externalRealCallsDelta?: number;
    }
  | {
      outcome: "failed_before_submit";
      code: HubErrorCode;
      reason: string;
      nextAction: string;
      externalRealCallsDelta?: number;
    }
  | {
      outcome: "failed_after_submit";
      code: HubErrorCode;
      reason: string;
      nextAction: string;
      remoteRef?: string;
      actualCosts?: StepActualCostItem[];
      artifacts?: SimulatedArtifactDraft[];
      externalRealCallsDelta?: number;
    }
  | {
      outcome: "unknown_submission";
      code: HubErrorCode;
      reason: string;
      nextAction: string;
      remoteRef?: string;
      artifacts?: SimulatedArtifactDraft[];
      externalRealCallsDelta?: number;
    };

export interface RemoteAttemptLookupContext {
  jobId: string;
  projectId: string;
  stepId: string;
  attemptId: string;
  attemptNo: number;
  accountAlias: string;
  platform: PlatformId;
  idempotencyToken: string;
  requestFingerprint: string;
  remoteRef: string | null;
  expectedRemoteRef: string | null;
  submittedAt: string;
  windowStartAt: string;
  windowEndAt: string;
  step: PlanStepInput;
  outputDir: string;
  reservedCosts: StepUnitCostView[];
  simulation?: ReconcileControlSimulation;
}

export interface ExternalBalanceObservation {
  unitKey: string;
  deltaMinor: number;
  observedBalanceMinor: number;
  note: string;
}

export type RemoteAttemptLookupResult =
  | {
      state: "found_succeeded";
      remoteTaskId: string;
      settlementSource: "platform_verified" | "estimated" | "local_counter";
      actualCosts: StepActualCostItem[];
      artifacts: SimulatedArtifactDraft[];
      note: string;
      artifactWriteFailure?: ArtifactWriteFailureMode;
      externalBalanceObservation?: ExternalBalanceObservation;
      validatedAnalysisResult?: AiStudioValidatedAnalysisResult;
    }
  | {
      state: "found_running";
      remoteTaskId: string;
      note: string;
    }
  | {
      state: "confirmed_not_submitted";
      note: string;
    }
  | {
      state: "unknown";
      remoteTaskId?: string | null;
      note: string;
    };

export interface RemoteArtifactDownloadContext {
  jobId: string;
  projectId: string;
  stepId: string;
  attemptId: string;
  platform: PlatformId;
  remoteRef: string;
  remoteArtifactRef: string;
  relativePath: string;
  kind: JobArtifactKind;
  title: string;
  mimeType: string;
  expectedSizeBytes: number;
  expectedSha256: string;
  simulation?: ReconcileControlSimulation;
}

export type RemoteArtifactDownloadResult =
  | {
      ok: true;
      contentBytes: Uint8Array;
      expectedSizeBytes: number;
      expectedSha256: string;
      artifactWriteFailure?: ArtifactWriteFailureMode;
      note: string;
    }
  | {
      ok: false;
      code: HubErrorCode;
      reason: string;
      nextAction: string;
    };

export interface StepExecutionDriver {
  readonly mode: "simulated" | "real";
  resolveStepMode?(
    projectId: string,
    step: PlanStepInput,
    simulationOverride?: StepSimulationOverride,
  ): "simulated" | "real";
  inspectStepChannel?(ctx: StepChannelInspectContext): StepExecutionChannelInfo;
  supportsPerImageExpansionForStep?(step: PlanStepInput): boolean;
  supportsPerVideoExpansionForStep?(step: PlanStepInput): boolean;
  shouldHandleAiStudioAutoStep?(step: PlanStepInput): boolean;
  quoteStep(ctx: StepQuoteContext): Promise<StepLiveQuote>;
  executeStep(ctx: StepExecutionContext): Promise<StepExecutionOutcome>;
  cancelStep?(ctx: StepCancelContext): Promise<StepCancelResult>;
  stopRuntime?(ctx: RuntimeStopContext): Promise<RuntimeStopResult>;
  lookupRemoteAttempt?(ctx: RemoteAttemptLookupContext): Promise<RemoteAttemptLookupResult>;
  downloadRemoteArtifact?(ctx: RemoteArtifactDownloadContext): Promise<RemoteArtifactDownloadResult>;
  close?(): void;
}

export type DispatchMode = "sync" | "async";

export interface SupervisionConfig {
  reliableSupervisionAvailable: boolean;
  supervisionReason?: string;
  longTaskDurationThresholdMinutes: number;
}

export interface HostExitRecoverySummary {
  hostExiting: boolean;
  newDispatchBlocked: boolean;
  reason: string;
  reclaimedInFlightSteps: number;
  stoppedRuntimes: number;
  pausedJobIds: string[];
  pendingReleaseRuntimeIds: string[];
}

export interface HubSubmitInput {
  projectId: string;
  planId: string;
  policyVersion?: number;
  requestKey: string;
  dispatchMode?: DispatchMode;
  unattendedLongTask?: boolean;
  simulation?: SubmitSimulationOptions;
  // V07 (#27)
  triggerSource?: JobTriggerSource;
  // V06 (#26): one-shot manual execution flag — ONLY accepted from trusted panel caller role!
  manualSingleRun?: boolean;
  // R05 (#53): Optional authorization grant ID (once or standing) checked & consumed atomically
  grantId?: string;
}

export interface HubSubmitResult {
  job: JobDetailView;
  idempotentReplay: boolean;
  blocked: boolean;
  message: string;
  budgetSummary: PolicyUnitBudgetView[];
}

export interface HubControlInput {
  action: HubControlAction;
  projectId: string;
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
}

export type HubControlActor = "agent" | "panel" | "host";

export type ReservedControlActionHandler = (
  input: HubControlInput,
  actor: HubControlActor,
) => Promise<SharedHubControlResult>;

export interface HubControlResult extends SharedHubControlResult {
  jobs: JobDetailView[];
  reconciledCount: number;
  resubmitCount: number;
  regenerateCount: number;
  settlementSources: SettlementSource[];
  recoveredArtifacts: JobArtifactView[];
  officialVerifyUrls: Array<{ platform: PlatformId; url: string }>;
  externalBalanceNotes: string[];
  budgetSummary: PolicyUnitBudgetView[];
}

export interface StartupReconcileSummary {
  scannedJobs: number;
  reconciledAttempts: number;
  recoveredSucceeded: number;
  stillReconciling: number;
  confirmedNotSubmitted: number;
  artifactsRecovered: number;
  resubmitCount: number;
  regenerateCount: number;
  jobIds: string[];
}

export interface HubJobsQueryInput {
  projectId: string;
  jobId?: string;
  status?: JobStatus;
  cursor?: string;
  limit?: number;
  // V07 (#27)
  includeAllScopes?: boolean;
  triggerSource?: JobTriggerSource;
  platform?: PlatformId;
  scopeMode?: HubScopeMode;
}

export interface HubJobsQueryResult {
  projectId: string;
  projectAlias: string;
  job?: JobDetailView;
  jobs: JobDetailView[];
  nextCursor: string | null;
  totalCount: number;
  budgetSummary: PolicyUnitBudgetView[];
  supervision?: SupervisionStatusSummary;
  // V07 (#27)
  listState?: TaskListState;
  unfilteredTotalCount?: number;
  appliedFilters?: {
    includeAllScopes: boolean;
    status?: JobStatus;
    triggerSource?: JobTriggerSource;
    platform?: PlatformId;
    scopeMode?: HubScopeMode;
  };
}

export interface HubArtifactsQueryInput {
  projectId: string;
  jobId?: string;
  cursor?: string;
  limit?: number;
}

export interface HubArtifactsQueryResult {
  projectId: string;
  projectAlias: string;
  jobId?: string;
  artifacts: JobArtifactView[];
  nextCursor: string | null;
  totalCount: number;
}

export interface SettleAttemptResult {
  attemptId: string;
  alreadySettled: boolean;
  conservativeHold: boolean;
  settlementSource: SettlementSource;
  settledEntries: BudgetLedgerEntryView[];
}

export interface ReleaseAttemptResult {
  attemptId: string;
  alreadyReleased: boolean;
  releasedEntries: BudgetLedgerEntryView[];
}
