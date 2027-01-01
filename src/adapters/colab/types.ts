// V09 (#29): Shared official verification URL to avoid circular imports across Colab adapter modules
export const COLAB_OFFICIAL_VERIFY_URL = "https://colab.research.google.com/";

export type ColabAuthMode = "oauth2" | "adc";

export type ColabCliLocateResult =
  | {
      found: true;
      executablePath: string;
      locationLabel: string;
      source: "injected" | "path" | "user_local" | "managed";
    }
  | {
      found: false;
      locationLabel: string;
      checkedHints: string[];
    };

export interface ColabCliExecOptions {
  timeoutMs: number;
  signal?: AbortSignal;
  /** Optional streaming line callbacks for incremental long-job progress/log/checkpoint supervision. */
  onStdoutLine?: (line: string) => void;
  onStderrLine?: (line: string) => void;
}

export interface ColabCliExecResult {
  args: readonly string[];
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
  signal?: NodeJS.Signals | null;
  spawnErrorCode?: string;
}

export interface ColabCliRunner {
  locate(): Promise<ColabCliLocateResult>;
  exec(
    executablePath: string,
    args: readonly string[],
    options: ColabCliExecOptions,
  ): Promise<ColabCliExecResult>;
}

export interface KnownOwnedRuntimeRecord {
  endpoint?: string;
  sessionName?: string;
  projectId?: string | null;
  jobId?: string;
  origin: "hub_owned" | "external_owned";
  reason?: string;
}

export interface KnownOwnedRuntimeQuery {
  projectId: string | null;
  endpoint: string;
  sessionName: string;
  hasLocalRecord: boolean;
}

/**
 * Extensible runtime ownership lookup hook.
 * T02 defaults to an empty lookup; T09 (#10) will plug in the Hub-created runtime registry.
 */
export interface KnownOwnedRuntimeLookup {
  lookup(
    query: KnownOwnedRuntimeQuery,
  ): Promise<KnownOwnedRuntimeRecord | null> | KnownOwnedRuntimeRecord | null;
}

export interface ColabParsedUsage {
  totalCu: number;
  burnRateCuPerHour: number;
  activeAssignmentsCount: number;
}

export interface ColabParsedSessionEntry {
  sessionName: string;
  endpoint: string;
  hardware: string;
  machineShape: string;
  variant: string;
  hasLocalRecord: boolean;
  statusText?: string;
}

export interface ColabParsedLocalStatus {
  sessionName: string;
  endpoint: string;
  status: "IDLE" | "BUSY" | "UNKNOWN";
  runningTask: string | null;
  lastExecution: string | null;
}

export interface ColabParsedWhoami {
  authProvider: string;
  maskedAccountAlias: string;
  accountVerified: boolean;
  expiresIn: string | null;
  hasColaboratoryScope: boolean;
  hasEmailScope: boolean;
}

export interface ColabReadOnlyAdapterOptions {
  runner?: ColabCliRunner;
  ownedRuntimeLookup?: KnownOwnedRuntimeLookup;
  cacheFilePath?: string;
  commandTimeoutMs?: number;
  freshTtlMs?: number;
  authMode?: ColabAuthMode;
  expectedVersion?: string;
  platform?: NodeJS.Platform;
  readFileBytes?: (filePath: string) => Buffer;
  now?: () => Date;
}
