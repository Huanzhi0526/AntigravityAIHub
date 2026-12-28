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
  verified: "实测有效",
  stale: "陈旧快照",
  unverified: "未核实",
};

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
  toolName: string;
  installed: boolean;
  expectedVersion: string;
  detectedVersion: string | null;
  versionStatus: PlatformDependencyVersionStatus;
  locationLabel: string;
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
  metrics: PlatformMetric[];
  missingPreconditions: string[];
  nextStep: string;
  officialUrl: string;
  error?: HubErrorPayload;
  dependency?: PlatformDependencyInfo;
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
