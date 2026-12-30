import type {
  AiStudioBillingStatus,
  BudgetCycleType,
  ColabHardware,
  ColabJobMode,
  // V12 (#32)
  ColabPostRunPolicy,
  ColabTemplateKind,
  FlowCreditPool,
  JobArtifactKind,
  PendingPolicyProposalView,
  PlanAction,
  PlanPreviewResult,
  PlatformId,
  PolicyDiffItem,
  PolicyOverviewSummary,
} from "../shared/index.js";

export interface PolicyProvider {
  getOverview(projectId: string | null): PolicyOverviewSummary;
}

export const UNIT_SCALES = {
  colabCu: 100, // 1 CU = 100 minor units (0.01 CU)
  colabDurationMinutes: 1,
  flowCredits: 1,
  flowImageCount: 1,
  flowVideoCount: 1,
  aistudioSubmissions: 1,
} as const;

export const PLATFORM_LABELS: Record<PlatformId, string> = {
  colab: "Google Colab",
  flow: "Google Flow",
  aistudio: "Google AI Studio",
};

export const ALLOWED_PLAN_ACTIONS: readonly PlanAction[] = [
  "colab:inspect",
  "colab:run_script",
  // V10 (#30)
  "colab:provision_runtime",
  "flow:generate_image",
  "flow:generate_video",
  "aistudio:analyze",
] as const;

export const ACTION_PLATFORM_MAP: Record<PlanAction, PlatformId> = {
  "colab:inspect": "colab",
  "colab:run_script": "colab",
  // V10 (#30)
  "colab:provision_runtime": "colab",
  "flow:generate_image": "flow",
  "flow:generate_video": "flow",
  "aistudio:analyze": "aistudio",
};

export interface TierLimitsMinor {
  accountCycleLimitMinor: number | null;
  projectLimitMinor: number | null;
  taskLimitMinor: number | null;
  safetyMarginMinor: number;
}

export interface TierLimitsInput {
  accountCycleLimit?: number | null;
  projectLimit?: number | null;
  taskLimit?: number | null;
  safetyMargin?: number;
}

export const DEFAULT_COLAB_MIN_RECLAIM_MARGIN_MINUTES = 2;

export interface ColabPolicyConfig {
  cu: TierLimitsMinor;
  durationMinutes: TierLimitsMinor;
  maxConcurrentRuntimes: number | null;
  allowMixedBalancePool: boolean;
  allowedHardware?: ColabHardware[];
  windowsExecutionVerified?: boolean;
  minReclaimMarginMinutes?: number;
}

export interface FlowPolicyConfig {
  flowCredits: TierLimitsMinor;
  imageCount: TierLimitsMinor;
  videoCount: TierLimitsMinor;
  allowedCreditPools: Array<"daily_flow_credits" | "monthly_flow_credits">;
  allowUnauthorizedAiCredits: false;
}

export interface AiStudioPolicyConfig {
  modelLimits: Record<string, TierLimitsMinor>;
  requireNonPaidPlayground: true;
}

export interface StoredAllowedDir {
  dirId: string;
  label: string;
  realPath: string;
  pathFingerprint: string;
  createdAt: string;
}

export interface StoredApprovedScript {
  scriptId: string;
  label: string;
  platform: PlatformId;
  realPath: string;
  sha256: string;
  approvedAt: string;
}

export interface StoredProjectPolicyState {
  projectId: string;
  policyVersion: number;
  accountAlias: string | null;
  timeZone: string;
  cycleType: BudgetCycleType;
  outputDirScope: string;
  allowedPlatforms: PlatformId[];
  allowedActions: PlanAction[];
  colab: ColabPolicyConfig;
  flow: FlowPolicyConfig;
  aistudio: AiStudioPolicyConfig;
  allowedInputDirs: StoredAllowedDir[];
  approvedScripts: StoredApprovedScript[];
  revokedAt: string | null;
  updatedAt: string;
}

export interface PolicyChangesInput {
  accountAlias?: string | null;
  timeZone?: string;
  cycleType?: BudgetCycleType;
  outputDirScope?: string;
  allowedPlatforms?: PlatformId[];
  allowedActions?: PlanAction[];
  addAllowedInputDirs?: Array<{ path: string; label?: string }>;
  removeAllowedInputDirIds?: string[];
  addApprovedScripts?: Array<{ path: string; label?: string; platform?: "colab" }>;
  removeApprovedScriptIds?: string[];
  colab?: {
    cu?: TierLimitsInput;
    durationMinutes?: TierLimitsInput;
    maxConcurrentRuntimes?: number | null;
    allowMixedBalancePool?: boolean;
    allowedHardware?: ColabHardware[];
    windowsExecutionVerified?: boolean;
    minReclaimMarginMinutes?: number;
  };
  flow?: {
    flowCredits?: TierLimitsInput;
    imageCount?: TierLimitsInput;
    videoCount?: TierLimitsInput;
    allowedCreditPools?: Array<"daily_flow_credits" | "monthly_flow_credits">;
  };
  aistudio?: {
    modelLimits?: Record<string, TierLimitsInput>;
  };
}

export type PolicyActionType = "get" | "propose" | "tighten" | "revoke";

export interface HubPolicyRequestInput {
  action?: PolicyActionType;
  projectId?: string;
  sessionId?: string;
  reason?: string;
  changes?: PolicyChangesInput;
}

export interface HubPolicyActionResult {
  projectId: string;
  projectAlias: string;
  action: PolicyActionType;
  status:
    | "read"
    | "no_change"
    | "applied_tightening"
    | "revoked"
    | "pending_confirmation";
  applied: boolean;
  policyVersion: number;
  message: string;
  diffs: PolicyDiffItem[];
  proposal?: PendingPolicyProposalView;
  policy: PolicyOverviewSummary;
}

export interface ConfirmPolicyInput {
  projectId: string;
  proposalId: string;
  basePolicyVersion: number;
  decision: "approve" | "reject";
  challengeToken?: string;
}

export interface ConfirmPolicyResult {
  projectId: string;
  projectAlias: string;
  decision: "approve" | "reject";
  applied: boolean;
  policyVersion: number;
  message: string;
  proposal: PendingPolicyProposalView;
  policy: PolicyOverviewSummary;
}

export interface ColabExpectedOutputSpec {
  remotePath: string;
  localFileName?: string;
  kind?: JobArtifactKind;
  title?: string;
  mimeType?: string;
}

export interface PlanStepInput {
  stepId: string;
  title: string;
  platform: PlatformId;
  action: PlanAction;
  dependsOn?: string[];
  inputs?: string[];
  scriptId?: string;
  hardware?: ColabHardware;
  // V10 (#30): Optional high-memory toggle for standalone Colab runtime launch
  highMem?: boolean;
  maxDurationMinutes?: number;
  cuRateUpperBound?: number;
  concurrency?: number;
  executionChannel?:
    | "simulated"
    | "readonly"
    | "draft_only"
    | "web_handoff"
    | "colab_cli"
    | "playground_auto";
  reclaimMarginMinutes?: number;
  scriptTimeoutMinutes?: number;
  expectedRemoteOutputs?: ColabExpectedOutputSpec[];
  /** T10: Colab long-job supervision & checkpoint configuration */
  colabJobMode?: ColabJobMode;
  templateKind?: ColabTemplateKind;
  // V12 (#32): Manual runtime reuse handoff & bounded post-run policy
  reuseRuntimeId?: string;
  postRunPolicy?: ColabPostRunPolicy;
  expectedTotalEpochs?: number;
  checkpointIntervalSeconds?: number;
  heartbeatIntervalMs?: number;
  minRemainingCuThreshold?: number;
  provisionMarginMinutes?: number;
  downloadMarginMinutes?: number;
  requiredInputsCount?: number;
  allowOptionalDriveArchive?: boolean;
  modelId?: string;
  count?: number;
  creditPool?: FlowCreditPool;
  creditsPerItemUpperBound?: number;
  // R14 (#62): Verified 0-credit Flow image path (requires no video quote or credit pool)
  zeroCreditVerified?: boolean;
  aspectRatio?: string;
  outputWidth?: number;
  outputHeight?: number;
  prompt?: string;
  provider?: string;
  expandPerImage?: boolean;
  flowImageIndex?: number;
  flowImageTotal?: number;
  flowBatchGroupId?: string;
  /** T12: Flow video 4D parameters (independently quoted; never reuse image quotes) */
  durationSeconds?: number;
  resolution?: string;
  expandPerVideo?: boolean;
  flowVideoIndex?: number;
  flowVideoTotal?: number;
  flowVideoBatchGroupId?: string;
  // V15 (#35): 4 video input modes & spec-bound quote fingerprint/expiry
  videoInputMode?: "text_to_video" | "image_to_video" | "first_last_frame" | "reference_assets";
  startFramePath?: string;
  endFramePath?: string;
  referenceAssetPaths?: string[];
  quoteSpecFingerprint?: string;
  quoteExpiresAt?: string;
  submissionCount?: number;
  billingStatus?: AiStudioBillingStatus;
  /** T13: explicit AI Studio manual web handoff mode & local draft/result contract */
  handoffMode?: "manual_handoff" | "auto_or_handoff";
  draftId?: string;
  promptText?: string;
  expectedVariationCount?: number;
  requiredResultFields?: string[];
}

export interface HubPlanInput {
  projectId: string;
  goal: string;
  outputDir?: string;
  steps: PlanStepInput[];
  stopConditions?: string[];
  expandPerImage?: boolean;
  expandPerVideo?: boolean;
  // R05 (#53): Quote-only task barrier & workspace fingerprint
  quoteOnly?: boolean;
  awaitingSetup?: boolean;
  workspaceFingerprint?: string;
}

export interface StepQuoteRequest {
  projectId: string;
  platform: PlatformId;
  action: PlanAction;
  modelId?: string;
  hardware?: ColabHardware;
  // V10 (#30)
  highMem?: boolean;
  count?: number;
  maxDurationMinutes?: number;
  creditPool?: FlowCreditPool;
  durationSeconds?: number;
  resolution?: string;
  aspectRatio?: string;
  // V15 (#35)
  videoInputMode?: "text_to_video" | "image_to_video" | "first_last_frame" | "reference_assets";
}

export interface StepQuoteResult {
  known: boolean;
  colabCuPerHourMinor?: number | null;
  flowCreditsPerItem?: number | null;
  platformVerifiedAvailableMinor?: number | null;
  creditPool?: FlowCreditPool;
  billingStatus?: AiStudioBillingStatus;
  mediaType?: "image" | "video";
  videoQuoteVerified?: boolean;
  // R14 (#62): Verified 0-credit Flow image rule (never applies to video)
  zeroCreditVerified?: boolean;
  // V15 (#35)
  quoteSpecFingerprint?: string;
  quoteExpiresAt?: string;
  note: string;
}

export interface PlanQuoteProvider {
  getStepQuote(request: StepQuoteRequest): Promise<StepQuoteResult>;
}

export function createEmptyTierLimits(): TierLimitsMinor {
  return {
    accountCycleLimitMinor: null,
    projectLimitMinor: null,
    taskLimitMinor: null,
    safetyMarginMinor: 0,
  };
}

export function createDefaultPolicyState(projectId: string, now: string): StoredProjectPolicyState {
  return {
    projectId,
    policyVersion: 0,
    accountAlias: null,
    timeZone: "Asia/Shanghai",
    cycleType: "daily",
    outputDirScope: "AIHub/outputs",
    allowedPlatforms: [],
    allowedActions: [],
    colab: {
      cu: createEmptyTierLimits(),
      durationMinutes: createEmptyTierLimits(),
      maxConcurrentRuntimes: null,
      allowMixedBalancePool: false,
      allowedHardware: [],
      windowsExecutionVerified: false,
      minReclaimMarginMinutes: DEFAULT_COLAB_MIN_RECLAIM_MARGIN_MINUTES,
    },
    flow: {
      flowCredits: createEmptyTierLimits(),
      imageCount: createEmptyTierLimits(),
      videoCount: createEmptyTierLimits(),
      allowedCreditPools: [],
      allowUnauthorizedAiCredits: false,
    },
    aistudio: {
      modelLimits: {},
      requireNonPaidPlayground: true,
    },
    allowedInputDirs: [],
    approvedScripts: [],
    revokedAt: null,
    updatedAt: now,
  };
}

export function isColabLongJobStep(step?: PlanStepInput): boolean {
  if (!step || step.platform !== "colab" || step.action !== "colab:run_script") {
    return false;
  }
  return (
    step.colabJobMode === "long_smoke_trial" ||
    step.colabJobMode === "long_full_training" ||
    step.templateKind === "notebook_ipynb" ||
    step.expectedTotalEpochs !== undefined ||
    step.checkpointIntervalSeconds !== undefined ||
    step.minRemainingCuThreshold !== undefined ||
    step.provisionMarginMinutes !== undefined ||
    step.downloadMarginMinutes !== undefined
  );
}

export type PlanPreviewRecord = PlanPreviewResult;
