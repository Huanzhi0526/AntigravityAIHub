import type { HubErrorPayload } from "./errors.js";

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

export interface PlatformDependencyInfo {
  name: string;
  installed: boolean;
  version: string | null;
  locationLabel: string;
  installGuide?: string;
}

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
  note?: string;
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
  tasks: TaskOverviewSummary;
  policy: PolicyOverviewSummary;
  host: HostDiagnostics;
  warnings: string[];
  error?: HubErrorPayload;
}
