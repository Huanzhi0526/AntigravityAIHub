import type { PlanStepInput } from "../policy/index.js";
import type {
  AiStudioBillingStatus,
  BudgetLedgerEntryView,
  FlowCreditPool,
  HubControlAction,
  HubControlResult,
  HubErrorCode,
  JobArtifactKind,
  JobArtifactView,
  JobDetailView,
  JobStatus,
  PlatformId,
  PolicyUnitBudgetView,
  ProjectAuditEvent,
  RuntimeOwnership,
  StepUnitCostView,
  SupervisionStatusSummary,
  TaskOverviewSummary,
} from "../shared/index.js";

export interface WorkerStatusProvider {
  getOverview(projectId: string | null, recentEvents: ProjectAuditEvent[]): TaskOverviewSummary;
}

export interface StepSimulationOverride {
  liveFlowCreditsPerItem?: number;
  liveColabCuPerHour?: number;
  liveBillingStatus?: AiStudioBillingStatus;
  liveCreditPool?: FlowCreditPool;
  livePlatformVerifiedAvailable?: number;
  outcome?: "succeed" | "fail_before_submit" | "unknown_submission";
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
}

export interface SubmitSimulationOptions {
  stepOverrides?: Record<string, StepSimulationOverride>;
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

export interface StepExecutionContext {
  jobId: string;
  projectId: string;
  stepId: string;
  attemptId: string;
  attemptNo: number;
  idempotencyToken: string;
  step: PlanStepInput;
  accountAlias: string;
  outputDir: string;
  reservedCosts: StepUnitCostView[];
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
  isSimulated: boolean;
}

export interface StepActualCostItem {
  platform: PlatformId;
  unitKey: string;
  actualMinor: number | null;
  basis?: "actual_simulated" | "actual_verified";
}

export type StepExecutionOutcome =
  | {
      outcome: "succeeded";
      remoteRef: string;
      actualCosts: StepActualCostItem[];
      artifacts: SimulatedArtifactDraft[];
      summary: string;
    }
  | {
      outcome: "cancelled";
      remoteRef: string | null;
      confirmed: boolean;
      possibleCharge: boolean;
      actualCosts?: StepActualCostItem[];
      reason: string;
    }
  | {
      outcome: "failed_before_submit";
      code: HubErrorCode;
      reason: string;
      nextAction: string;
    }
  | {
      outcome: "failed_after_submit";
      code: HubErrorCode;
      reason: string;
      nextAction: string;
      remoteRef?: string;
      actualCosts?: StepActualCostItem[];
    }
  | {
      outcome: "unknown_submission";
      code: HubErrorCode;
      reason: string;
      nextAction: string;
      remoteRef?: string;
    };

export interface StepExecutionDriver {
  readonly mode: "simulated" | "real";
  quoteStep(ctx: StepQuoteContext): Promise<StepLiveQuote>;
  executeStep(ctx: StepExecutionContext): Promise<StepExecutionOutcome>;
  cancelStep?(ctx: StepCancelContext): Promise<StepCancelResult>;
  stopRuntime?(ctx: RuntimeStopContext): Promise<RuntimeStopResult>;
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
  commandId?: string;
  reason?: string;
  confirmedTargetRuntimeId?: string;
  confirmUnsavedDataLoss?: boolean;
  dispatchMode?: DispatchMode;
  simulation?: SubmitSimulationOptions;
}

export type HubControlActor = "agent" | "panel" | "host";

export type ReservedControlActionHandler = (
  input: HubControlInput,
  actor: HubControlActor,
) => Promise<HubControlResult>;

export interface HubJobsQueryInput {
  projectId: string;
  jobId?: string;
  status?: JobStatus;
  cursor?: string;
  limit?: number;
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
  settledEntries: BudgetLedgerEntryView[];
}

export interface ReleaseAttemptResult {
  attemptId: string;
  alreadyReleased: boolean;
  releasedEntries: BudgetLedgerEntryView[];
}
