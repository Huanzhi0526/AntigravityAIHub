import type { HubErrorCode, HubErrorPayload } from "./errors.js";

export type PlatformId = "colab" | "flow" | "aistudio";

export type CapabilityLevel =
  | "unconfigured"
  | "readonly"
  | "handoff_required"
  | "supervised_exec"
  | "autonomous_ready";

export const CAPABILITY_LEVEL_LABELS: Record<CapabilityLevel, string> = {
  unconfigured: "未连接",
  readonly: "仅只读",
  handoff_required: "需网页接手",
  supervised_exec: "受监督执行",
  autonomous_ready: "预算内自主",
};

export type ConnectionStatus =
  | "unconfigured"
  | "disconnected"
  | "degraded"
  | "connected";

export const CONNECTION_STATUS_LABELS: Record<ConnectionStatus, string> = {
  unconfigured: "未连接",
  disconnected: "已断开",
  degraded: "部分受限",
  connected: "已连接",
};

export type MetricSource =
  | "platform_verified"
  | "local_counter"
  | "estimated"
  | "unknown";

export const METRIC_SOURCE_LABELS: Record<MetricSource, string> = {
  platform_verified: "平台实测",
  local_counter: "本机计数",
  estimated: "保守估算",
  unknown: "未核实",
};

export type MetricFreshness = "verified" | "stale" | "unverified";

export const METRIC_FRESHNESS_LABELS: Record<MetricFreshness, string> = {
  verified: "已核实",
  stale: "陈旧数据",
  unverified: "未核实",
};

export type RuntimeOwnership = "hub_owned" | "external_owned" | "ownership_unknown";

export const RUNTIME_OWNERSHIP_LABELS: Record<RuntimeOwnership, string> = {
  hub_owned: "本任务自建",
  external_owned: "其他来源",
  ownership_unknown: "归属未知（禁停）",
};

export interface PlatformRuntimeSummary {
  id: string;
  sessionName: string;
  hardware: string;
  machineShape: string;
  variant: string;
  status: string;
  ownership: RuntimeOwnership;
  ownershipLabel: string;
  ownershipReason: string;
  hasLocalRecord: boolean;
  stopAllowed: boolean;
  lastExecution?: string;
}

export interface PlatformMetric {
  key: string;
  label: string;
  value: number | null;
  displayValue: string;
  unit: string;
  source: MetricSource;
  freshness: MetricFreshness;
  resetAt?: string | null;
  resetDisplay?: string;
  note?: string;
  autoFallbackAllowed?: boolean;
}

export type PlatformDependencyVersionStatus =
  | "pinned_match"
  | "version_mismatch"
  | "version_unknown"
  | "not_installed"
  | "disabled";

export interface PlatformDependencyInfo {
  name?: string;
  toolName?: string;
  installed: boolean;
  version?: string | null;
  expectedVersion?: string;
  detectedVersion?: string | null;
  versionStatus?: PlatformDependencyVersionStatus;
  locationLabel: string;
  installGuide?: string;
  installHint?: string;
}

export interface PlatformVerificationBoundary {
  cliVerifiedItems: string[];
  officialWebOnlyItems: string[];
  note: string;
}

export type PlatformGuardState =
  | "normal"
  | "stale_snapshot"
  | "rate_limited"
  | "verification_halted"
  | "disabled";

export interface PlatformStatusSummary {
  id: PlatformId;
  displayName: string;
  connectionStatus: ConnectionStatus;
  connectionStatusLabel: string;
  capabilityLevel: CapabilityLevel;
  capabilityLevelLabel: string;
  accountAlias: string;
  sampledAt: string | null;
  dataSourceLabel: string;
  freshness?: MetricFreshness;
  staleReason?: string;
  dependency?: PlatformDependencyInfo;
  balanceDisclosure?: string;
  capabilityDisclaimer?: string;
  runtimes?: PlatformRuntimeSummary[];
  runtimeListStatus?: "verified" | "stale" | "unknown";
  metrics: PlatformMetric[];
  missingPreconditions: string[];
  nextStep: string;
  officialUrl: string;
  error?: HubErrorPayload;
  riskNotice?: string;
  verificationBoundary?: PlatformVerificationBoundary;
  disabled?: boolean;
  guardState?: PlatformGuardState;
}

export type ProjectResolution = "resolved" | "selection_required";

export type HubTabId = "overview" | "tasks" | "budget";

export interface SelectableProject {
  projectId: string;
  alias: string;
  updatedAt: string;
}

export interface ActiveProjectSummary {
  projectId: string;
  alias: string;
  outputDirLabel: string;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectAuditEvent {
  id: number;
  eventType: string;
  summary: string;
  createdAt: string;
}

export type UiRenderMode = "aux_pane_capable" | "mcp_ui_only" | "text_only";

export interface HostDiagnostics {
  clientName: string;
  clientVersion: string;
  protocolVersion: string;
  supportsMcpUi: boolean;
  supportsAntigravityAuxPane: boolean;
  uiRenderMode: UiRenderMode;
  uiRenderNote: string;
}

export type PlanAction =
  | "colab:inspect"
  | "colab:run_script"
  | "flow:generate_image"
  | "flow:generate_video"
  | "aistudio:analyze";

export const PLAN_ACTION_LABELS: Record<PlanAction, string> = {
  "colab:inspect": "Colab 检查资源",
  "colab:run_script": "Colab 运行已核准脚本",
  "flow:generate_image": "Flow 生成图片",
  "flow:generate_video": "Flow 生成视频",
  "aistudio:analyze": "AI Studio 普通网页分析",
};

export type BudgetCycleType = "daily" | "monthly";

export type FlowCreditPool = "daily_flow_credits" | "monthly_flow_credits" | "ai_credits";

export const FLOW_CREDIT_POOL_LABELS: Record<FlowCreditPool, string> = {
  daily_flow_credits: "每日 Flow 积分",
  monthly_flow_credits: "月度 Flow 积分",
  ai_credits: "未授权 AI credits",
};

export type ColabHardware = "cpu" | "t4" | "l4" | "a100" | "v100" | "tpu" | "unknown";

export type AiStudioBillingStatus = "free_playground_verified" | "paid_key" | "unknown";

export interface PolicyBudgetSlot {
  platform: PlatformId;
  platformLabel: string;
  unitSummary: string;
  configured: boolean;
  limitDisplay: string;
  usedDisplay: string;
  reservedDisplay: string;
  availableDisplay: string;
}

export interface PolicyUnitBudgetView {
  platform: PlatformId;
  platformLabel: string;
  unitKey: string;
  unitLabel: string;
  scale: number;
  minorUnitLabel: string;
  configured: boolean;
  accountCycleLimitMinor: number | null;
  accountCycleLimitDisplay: string;
  projectLimitMinor: number | null;
  projectLimitDisplay: string;
  taskLimitMinor: number | null;
  taskLimitDisplay: string;
  safetyMarginMinor: number;
  safetyMarginDisplay: string;
  accountUsedMinor: number;
  accountUsedDisplay: string;
  accountReservedMinor: number;
  accountReservedDisplay: string;
  projectUsedMinor: number;
  projectUsedDisplay: string;
  projectReservedMinor: number;
  projectReservedDisplay: string;
  allocatableMinor: number;
  allocatableDisplay: string;
  poolNote?: string;
}

export interface SanitizedAllowedDir {
  dirId: string;
  label: string;
  pathFingerprint: string;
  createdAt: string;
}

export type ApprovedScriptStatus = "verified" | "changed" | "missing";

export interface SanitizedApprovedScript {
  scriptId: string;
  label: string;
  platform: PlatformId;
  sha256: string;
  status: ApprovedScriptStatus;
  statusNote: string;
  approvedAt: string;
}

export interface PolicyDiffItem {
  field: string;
  label: string;
  before: string;
  after: string;
  riskLevel: "widening" | "tightening";
}

export type PolicyProposalStatus =
  | "pending"
  | "approved"
  | "rejected"
  | "superseded"
  | "expired";

export interface PendingPolicyProposalView {
  proposalId: string;
  projectId: string;
  basePolicyVersion: number;
  challengeToken: string;
  diffHash: string;
  classification: "widening" | "tightening";
  reason: string;
  createdBy: "agent" | "panel";
  status: PolicyProposalStatus;
  diffs: PolicyDiffItem[];
  createdAt: string;
  expiresAt: string;
  resolvedAt: string | null;
}

export interface PolicyChangeHistoryEntry {
  id: number;
  policyVersion: number;
  changeKind: "proposal_approved" | "proposal_rejected" | "tightened" | "revoked";
  actor: "human_panel" | "agent" | "panel";
  proposalId: string | null;
  summary: string;
  diffs: PolicyDiffItem[];
  createdAt: string;
}

export interface PlanBlocker {
  code: HubErrorCode;
  stepId?: string;
  message: string;
  nextAction: string;
}

export interface PlanStepCostEstimate {
  platform: PlatformId;
  unitKey: string;
  unitLabel: string;
  scale: number;
  minorUnits: number | null;
  displayValue: string;
  source: "quote_verified" | "caller_upper_bound" | "unknown";
  formula: string;
}

export interface PlanStepInputCheck {
  label: string;
  allowed: boolean;
  reason: string;
}

export interface PlanStepScriptCheck {
  scriptId: string;
  label: string;
  status: ApprovedScriptStatus | "unapproved";
  expectedSha256?: string;
  actualSha256?: string;
  reason: string;
}

export interface PlanStepPreview {
  stepId: string;
  title: string;
  platform: PlatformId;
  action: PlanAction;
  actionLabel: string;
  dependsOn: string[];
  estimatedCosts: PlanStepCostEstimate[];
  inputChecks: PlanStepInputCheck[];
  scriptCheck?: PlanStepScriptCheck;
  blockers: PlanBlocker[];
}

export interface PlanUnitBudgetCheck {
  platform: PlatformId;
  platformLabel: string;
  unitKey: string;
  unitLabel: string;
  scale: number;
  estimatedUpperBoundMinor: number | null;
  estimatedUpperBoundDisplay: string;
  unknownCost: boolean;
  accountCycleRemainingMinor: number | null;
  projectRemainingMinor: number | null;
  taskLimitMinor: number | null;
  platformVerifiedAvailableMinor: number | null;
  safetyMarginMinor: number;
  effectiveAllocatableMinor: number;
  effectiveAllocatableDisplay: string;
  withinBudget: boolean;
  shortfallMinor: number;
  shortfallDisplay: string;
}

export interface ZeroSpendAudit {
  jobCreated: false;
  reservedDelta: 0;
  externalGenerateCalls: 0;
  externalUploadCalls: 0;
  externalRuntimeCreateCalls: 0;
}

export interface PlanPreviewResult {
  planId: string;
  projectId: string;
  projectAlias: string;
  policyVersion: number;
  goal: string;
  outputDir: string;
  createdAt: string;
  canDispatch: boolean;
  topologicalOrder: string[];
  edges: Array<{ from: string; to: string }>;
  steps: PlanStepPreview[];
  costSummaryByUnit: PlanUnitBudgetCheck[];
  unknownItems: string[];
  stopConditions: string[];
  blockers: PlanBlocker[];
  zeroSpendAudit: ZeroSpendAudit;
}

export interface PolicyOverviewSummary {
  policyVersion: number;
  budgetConfigured: boolean;
  autonomousModeLabel: string;
  extraBillingDisabled: boolean;
  paidApiFallbackBlocked: boolean;
  unauthorizedAiCreditsBlocked: boolean;
  notice: string;
  slots: PolicyBudgetSlot[];
  accountAlias: string | null;
  timeZone: string;
  cycleType: BudgetCycleType;
  cycleKey: string;
  outputDirScope: string;
  allowedPlatforms: PlatformId[];
  allowedActions: PlanAction[];
  colabMaxConcurrentRuntimes: number | null;
  colabAllowMixedBalancePool: boolean;
  flowAllowedCreditPools: Array<"daily_flow_credits" | "monthly_flow_credits">;
  revoked: boolean;
  budgets: PolicyUnitBudgetView[];
  allowedInputDirs: SanitizedAllowedDir[];
  approvedScripts: SanitizedApprovedScript[];
  pendingProposals: PendingPolicyProposalView[];
  changeHistory: PolicyChangeHistoryEntry[];
  recentPlans: PlanPreviewResult[];
}

export interface TaskOverviewSummary {
  activeCount: number;
  waitingHandoffCount: number;
  reconcilingCount: number;
  externalSubmissionCount: number;
  notice: string;
  recentEvents: ProjectAuditEvent[];
}

export interface HubSessionSummary {
  sessionId: string;
  openCount: number;
  reusedExistingSession: boolean;
  activeTab: HubTabId;
}

export type AiStudioBillingState =
  | "free_tier_verified"
  | "paid_key_detected"
  | "billing_unknown";

export const AI_STUDIO_BILLING_LABELS: Record<AiStudioBillingState, string> = {
  free_tier_verified: "普通非付费网页",
  paid_key_detected: "付费风险已拦截",
  billing_unknown: "未知（计费未核实）",
};

export type AiStudioPageMode =
  | "playground_normal"
  | "api_key_page"
  | "agents_mode"
  | "login_challenge"
  | "dom_changed"
  | "unknown";

export const AI_STUDIO_PAGE_MODE_LABELS: Record<AiStudioPageMode, string> = {
  playground_normal: "普通 Playground 对话页",
  api_key_page: "API Key / 付费结算页（禁止）",
  agents_mode: "AI Studio Agents 未核实计费页（禁止）",
  login_challenge: "登录 / 二次验证挑战页",
  dom_changed: "页面结构变化（无法可靠识别）",
  unknown: "尚未核实页面模式",
};

export type AiStudioRiskCategory =
  | "paid_key_detected"
  | "page_structure_changed"
  | "account_mismatch"
  | "login_challenge"
  | "billing_unknown";

export interface AiStudioRiskBlock {
  category: AiStudioRiskCategory;
  code: HubErrorCode;
  title: string;
  reason: string;
  possibleCharge: boolean;
  nextAction: string;
}

export interface AiStudioWebVisibleLimit {
  available: boolean;
  dailyLimit: number | null;
  remaining: number | null;
  unit: string;
  displayText: string;
  source: "platform_verified" | "unknown";
  note: string;
}

export interface AiStudioLocalModelCounter {
  dateKey: string;
  model: string;
  count: number;
  source: "local_counter";
  note: string;
}

export interface AiStudioActionCounters {
  externalUploadCount: number;
  webRunCount: number;
  paidApiFallbackCount: number;
}

export interface AiStudioAttachmentManifestItem {
  attachmentId: string;
  fileName: string;
  extension: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  pathFingerprint: string;
  displayLocation: string;
  uploadState: "local_only_not_uploaded";
  verifiedAt: string;
}

export type AiStudioDraftViewState = "open" | "closed";

export interface AiStudioDraftSummary {
  draftId: string;
  projectId: string;
  title: string;
  targetModel: string;
  promptPreview: string;
  promptCharCount: number;
  promptSha256: string;
  attachmentCount: number;
  attachments: AiStudioAttachmentManifestItem[];
  viewState: AiStudioDraftViewState;
  createdAt: string;
  updatedAt: string;
}

export interface AiStudioDraftDetail extends AiStudioDraftSummary {
  promptText: string;
}

export interface AiStudioOverviewDetail {
  projectBound: boolean;
  hasObservation: boolean;
  expectedAccountAlias: string | null;
  accountAlias: string;
  selectedModel: string | null;
  selectedModelDisplay: string;
  billingState: AiStudioBillingState;
  billingStateLabel: string;
  pageMode: AiStudioPageMode;
  pageModeLabel: string;
  dataSourceLabel: string;
  sampledAt: string | null;
  webVisibleLimit: AiStudioWebVisibleLimit;
  localDailyCountForModel: AiStudioLocalModelCounter;
  localDailyCountsByModel: AiStudioLocalModelCounter[];
  riskBlocks: AiStudioRiskBlock[];
  canProceedToWebSubmit: boolean;
  purePlaygroundUrl: string;
  draftCount: number;
  activeDraftId: string | null;
  drafts: AiStudioDraftSummary[];
  counters: AiStudioActionCounters;
}

export interface HubSnapshot {
  schemaVersion: 1;
  hubVersion: string;
  generatedAt: string;
  stateVersion: number;
  session: HubSessionSummary;
  projectResolution: ProjectResolution;
  projectResolutionReason: string;
  activeProject: ActiveProjectSummary | null;
  availableProjects: SelectableProject[];
  platforms: PlatformStatusSummary[];
  aistudio?: AiStudioOverviewDetail;
  tasks: TaskOverviewSummary;
  policy: PolicyOverviewSummary;
  host: HostDiagnostics;
  warnings: string[];
  error?: HubErrorPayload;
}
