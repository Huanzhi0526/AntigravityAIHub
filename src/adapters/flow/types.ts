import type {
  FlowCommandContractSummary,
  HubErrorPayload,
  PlatformDependencyVersionStatus,
  PlatformMetric,
  PlatformStatusSummary,
} from "../../shared/index.js";
import type { FlowCommandContractInspector } from "./command-contract.js";

export type FlowReadOnlyAction = "version" | "auth_status" | "credits_user";

export type FlowExecutableSource =
  | "option_bin"
  | "env_bin"
  | "option_dir"
  | "env_dir"
  | "path"
  | "disabled"
  | "none";

export interface FlowExecutableProbeResult {
  found: boolean;
  disabled: boolean;
  executablePath: string | null;
  source: FlowExecutableSource;
  locationLabel: string;
  warning?: string;
}

export interface FlowCommandRequest {
  action: FlowReadOnlyAction;
  executablePath: string;
  argv: readonly string[];
  timeoutMs: number;
}

export interface FlowCommandResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  errorMessage?: string;
}

export interface FlowCommandExecutor {
  run(request: FlowCommandRequest): Promise<FlowCommandResult>;
}

export interface FlowVersionCheckResult {
  detectedVersion: string | null;
  versionStatus: PlatformDependencyVersionStatus;
  warning?: string;
}

export type FlowIssueKind =
  | "none"
  | "auth_required"
  | "verification_required"
  | "rate_limited"
  | "timeout"
  | "unsupported_provider"
  | "parse_error"
  | "command_failed";

export interface FlowIssueClassification {
  kind: FlowIssueKind;
  retryAfterSeconds?: number;
  detail: string;
}

export interface FlowParsedAuthStatus {
  authenticated: boolean;
  accountAlias: string;
  issue: FlowIssueClassification;
}

export interface FlowParsedCredits {
  metrics: PlatformMetric[];
  cliVerifiedItems: string[];
  officialWebOnlyItems: string[];
  missingPoolCount: number;
  hasAnyVerifiedMetric: boolean;
  schemaDriftWarnings: string[];
  accountAlias?: string;
  issue: FlowIssueClassification;
}

export interface FlowChallengeLockout {
  detectedAt: string;
  reason: string;
  error: HubErrorPayload;
}

export interface FlowRateLimitState {
  detectedAt: string;
  retryAfterSeconds: number;
  backoffUntilMs: number;
  error: HubErrorPayload;
}

export interface FlowReadOnlySnapshotCache {
  getLastVerified(): PlatformStatusSummary | null;
  setLastVerified(summary: PlatformStatusSummary): void;
  getChallengeLockout(): FlowChallengeLockout | null;
  setChallengeLockout(lockout: FlowChallengeLockout): void;
  clearChallengeLockout(): void;
  getRateLimitState(nowMs: number): FlowRateLimitState | null;
  setRateLimitState(state: FlowRateLimitState): void;
  clearRateLimitState(): void;
  clear(): void;
}

export interface FlowExecutableLocator {
  locate(): FlowExecutableProbeResult;
}

export interface FlowAdapterOptions {
  executablePath?: string;
  isolatedDir?: string;
  managedRootDir?: string;
  disabled?: boolean;
  allowPathFallback?: boolean;
  expectedVersion?: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  executor?: FlowCommandExecutor;
  locator?: FlowExecutableLocator;
  cache?: FlowReadOnlySnapshotCache;
  // R03 (#51): Optional real gflow-cli help contract inspector & pre-computed summary
  contractInspector?: FlowCommandContractInspector;
  contractSummary?: FlowCommandContractSummary;
  // Issue #81 Stage 03: Default gflow_0_124_0; legacy_0_2 only via explicit opt-in.
  contractMode?: "gflow_0_124_0" | "legacy_0_2";
  now?: () => Date;
}
