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

export interface PlatformMetric {
  key: string;
  label: string;
  value: number | null;
  displayValue: string;
  unit: string;
  source: MetricSource;
  freshness: MetricFreshness;
}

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
  metrics: PlatformMetric[];
  missingPreconditions: string[];
  nextStep: string;
  officialUrl: string;
  error?: HubErrorPayload;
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

export interface PolicyOverviewSummary {
  policyVersion: number;
  budgetConfigured: boolean;
  autonomousModeLabel: string;
  extraBillingDisabled: boolean;
  paidApiFallbackBlocked: boolean;
  notice: string;
  slots: PolicyBudgetSlot[];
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
