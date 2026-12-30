import { randomBytes } from "node:crypto";
import {
  HUB_ERROR_CODES,
  HubError,
  COLAB_DAILY_RUNTIME_STATUS_LABELS,
  detectSensitivePatterns,
  sanitizeDisplayText,
  type ColabDailyHardwareOption,
  type ColabDailyLaunchPrecheckView,
  type ColabDailyRecoveryReason,
  type ColabDailyRuntimeOperationResult,
  type ColabDailyRuntimeStatus,
  type ColabDailyRuntimeSummary,
  type ColabDailyRuntimeView,
  type ColabHardware,
  type ColabMemoryTier,
  type ColabReleaseEvidenceView,
  type ColabReleasePendingAlertView,
  type ColabSupervisedVerifySessionBaselineEntry,
} from "../../shared/index.js";
import type { HubDatabase } from "../../storage/index.js";
import {
  SubmissionGuardLedger,
  acquireOrDeduplicateSubmissionInTx,
  recordPreSubmitCommitmentInTx,
  transitionSubmissionLifecycleInTx,
} from "../../worker/submission-guard.js";
import { COLAB_OFFICIAL_URL } from "./adapter.js";
import {
  SUPPORTED_COLAB_EXEC_HARDWARE,
  assertControlledColabExecArgs,
  mapStandaloneColabHardwareToCliFlags,
  validateHubColabSessionName,
} from "./exec-whitelist.js";
import {
  detectColabAuthFailure,
  parseColabSessionsOutput,
  parseColabUsageOutput,
  parseColabWhoamiOutput,
  stripAnsi,
} from "./parser.js";
import { ColabRuntimeLedger, buildDefaultManualVerifySteps } from "./runtime-ledger.js";
import {
  ColabSupervisedVerifyService,
  assertNoStopAllFlag,
  doesActualHardwareMatch,
} from "./supervised-verify.js";
import { ColabStartEligibilityEvaluator } from "./start-eligibility.js";
import { DirectBudgetCoordinator, type PolicyEngine } from "../../policy/index.js";
import type { ColabCliExecResult, ColabCliRunner } from "./types.js";

const DEFAULT_CONTROL_TIMEOUT_MS = 15_000;
const DEFAULT_PROVISION_TIMEOUT_MS = 60_000;
const DEFAULT_STOP_TIMEOUT_MS = 20_000;
const DEFAULT_RECLAIM_MARGIN_MINUTES = 2;
const DEFAULT_MAX_ALLOWED_DURATION_MINUTES = 120;
const DEFAULT_DURATION_MINUTES = 30;
const RATE_TOLERANCE_MULTIPLIER = 1.15;
const ENDPOINT_RE = /\b(m-s-[A-Za-z0-9_-]{3,64})\b/;

export const UNATTENDED_DISABLED_REASON =
  "当前缺少服务端硬限时自动回收机制；当电脑关机、睡眠、断网或宿主退出时，无法保证独立监督并按时自动释放，已禁用无人值守长任务。";

export const UNSAVED_FILES_WARNING_TEXT =
  "提前释放将立即终止该自建实例，实例内存及未下载的临时文件将丢失且无法恢复。请确认重要文件已下载后再继续。";

/**
 * R09 (#57) hardware catalog aligned with google-colab-cli 0.8.1 `session.py`:
 * - L4 and TPU do NOT support `--high-mem` in 0.8.1 -> automatically coerced to `standard`.
 * - V100 is rejected to prevent silent fallback to higher-cost A100.
 */
export const COLAB_DAILY_HARDWARE_CATALOG: readonly {
  hardware: ColabHardware;
  label: string;
  cliSupported: boolean;
  highMemSupported: boolean;
  standardCuRateUpperBound: number | null;
  highMemCuRateUpperBound: number | null;
}[] = [
  {
    hardware: "cpu",
    label: "CPU",
    cliSupported: true,
    highMemSupported: true,
    standardCuRateUpperBound: 0.07,
    highMemCuRateUpperBound: 0.14,
  },
  {
    hardware: "t4",
    label: "T4 GPU",
    cliSupported: true,
    highMemSupported: true,
    standardCuRateUpperBound: 1.96,
    highMemCuRateUpperBound: 2.6,
  },
  {
    hardware: "l4",
    label: "L4 GPU",
    cliSupported: true,
    highMemSupported: false,
    standardCuRateUpperBound: 4.0,
    highMemCuRateUpperBound: null,
  },
  {
    hardware: "a100",
    label: "A100 GPU",
    cliSupported: true,
    highMemSupported: true,
    standardCuRateUpperBound: 13.0,
    highMemCuRateUpperBound: 16.0,
  },
  {
    hardware: "v100",
    label: "V100 GPU",
    cliSupported: false,
    highMemSupported: false,
    standardCuRateUpperBound: null,
    highMemCuRateUpperBound: null,
  },
  {
    hardware: "tpu",
    label: "TPU (v6e1)",
    cliSupported: true,
    highMemSupported: false,
    standardCuRateUpperBound: 5.0,
    highMemCuRateUpperBound: null,
  },
] as const;

export function resolveEffectiveMemoryTier(
  hardware: ColabHardware,
  requested: ColabMemoryTier = "standard",
): {
  effectiveMemoryTier: ColabMemoryTier;
  highMemAutoDisabled: boolean;
  highMemNotice: string | null;
} {
  const entry = COLAB_DAILY_HARDWARE_CATALOG.find((item) => item.hardware === hardware);
  if (requested === "high_mem" && (!entry || !entry.highMemSupported)) {
    const notice =
      hardware === "l4" || hardware === "tpu"
        ? `当前命令行版本下 ${hardware.toUpperCase()} 不支持高内存选项，已自动切换为标准内存。`
        : `当前 ${hardware.toUpperCase()} 规格不支持高内存选项，已自动切换为标准内存。`;
    return {
      effectiveMemoryTier: "standard",
      highMemAutoDisabled: true,
      highMemNotice: notice,
    };
  }
  return {
    effectiveMemoryTier: requested,
    highMemAutoDisabled: false,
    highMemNotice: null,
  };
}

export function getDailyCuRateUpperBound(
  hardware: ColabHardware,
  memoryTier: ColabMemoryTier,
): number | null {
  const entry = COLAB_DAILY_HARDWARE_CATALOG.find((item) => item.hardware === hardware);
  if (!entry || !entry.cliSupported) return null;
  if (memoryTier === "high_mem") {
    return entry.highMemSupported ? entry.highMemCuRateUpperBound : entry.standardCuRateUpperBound;
  }
  return entry.standardCuRateUpperBound;
}

export function buildDailyColabNewArgs(
  sessionName: string,
  hardware: ColabHardware,
  memoryTier: ColabMemoryTier = "standard",
): string[] {
  const safeSession = validateHubColabSessionName(sessionName);
  const { effectiveMemoryTier } = resolveEffectiveMemoryTier(hardware, memoryTier);
  const hwFlags = mapStandaloneColabHardwareToCliFlags(
    hardware,
    effectiveMemoryTier === "high_mem",
  );
  const args = ["new", "-s", safeSession, ...hwFlags];
  assertNoStopAllFlag(args);
  assertControlledColabExecArgs(args);
  return args;
}

export function buildDailyColabStopArgs(sessionName: string): string[] {
  const safeSession = validateHubColabSessionName(sessionName);
  const args = ["stop", "-s", safeSession];
  assertNoStopAllFlag(args);
  assertControlledColabExecArgs(args);
  return args;
}

export function listDailyColabHardwareOptions(params: {
  eligibleHardware?: readonly ColabHardware[];
  allowedHardware?: readonly ColabHardware[];
  evidenceReady: boolean;
}): ColabDailyHardwareOption[] {
  const hasExplicitEligible =
    Array.isArray(params.eligibleHardware) && params.eligibleHardware.length > 0;
  const hasExplicitAllowed =
    Array.isArray(params.allowedHardware) && params.allowedHardware.length > 0;

  return COLAB_DAILY_HARDWARE_CATALOG.map((item) => {
    const accountEligible = hasExplicitEligible
      ? params.eligibleHardware!.includes(item.hardware)
      : item.cliSupported;
    const withinAllowed = hasExplicitAllowed
      ? params.allowedHardware!.includes(item.hardware)
      : true;

    if (!item.cliSupported) {
      return {
        hardware: item.hardware,
        label: item.label,
        cliSupported: false,
        accountEligible: false,
        highMemSupported: false,
        standardCuRateUpperBound: null,
        highMemCuRateUpperBound: null,
        available: false,
        reason: "当前命令行工具不支持该硬件规格，已禁用以防静默切换为高费率实例。",
      };
    }
    if (!accountEligible) {
      return {
        hardware: item.hardware,
        label: item.label,
        cliSupported: true,
        accountEligible: false,
        highMemSupported: item.highMemSupported,
        standardCuRateUpperBound: item.standardCuRateUpperBound,
        highMemCuRateUpperBound: item.highMemCuRateUpperBound,
        available: false,
        reason: "当前账号暂无该硬件使用资格。",
      };
    }
    if (!withinAllowed) {
      return {
        hardware: item.hardware,
        label: item.label,
        cliSupported: true,
        accountEligible: true,
        highMemSupported: item.highMemSupported,
        standardCuRateUpperBound: item.standardCuRateUpperBound,
        highMemCuRateUpperBound: item.highMemCuRateUpperBound,
        available: false,
        reason: "不在当前授权允许的硬件范围内。",
      };
    }
    if (!params.evidenceReady) {
      return {
        hardware: item.hardware,
        label: item.label,
        cliSupported: true,
        accountEligible: true,
        highMemSupported: item.highMemSupported,
        standardCuRateUpperBound: item.standardCuRateUpperBound,
        highMemCuRateUpperBound: item.highMemCuRateUpperBound,
        available: false,
        reason: "需先完成首次受监督开停并取得释放确认证据，当前仅可预估用量。",
      };
    }
    return {
      hardware: item.hardware,
      label: item.label,
      cliSupported: true,
      accountEligible: true,
      highMemSupported: item.highMemSupported,
      standardCuRateUpperBound: item.standardCuRateUpperBound,
      highMemCuRateUpperBound: item.highMemCuRateUpperBound,
      available: true,
      reason: item.highMemSupported
        ? "可用（支持标准内存与高内存）"
        : "可用（仅标准内存，已自动禁用高内存）",
    };
  });
}

function generateDailySessionName(): string {
  const tag = randomBytes(4).toString("hex");
  return validateHubColabSessionName(`aihub-daily-${tag}`);
}

function sanitizeAlias(raw: string | null | undefined, fallback = "已绑定账号"): string {
  const cleaned = sanitizeDisplayText(raw ?? "", 80).trim();
  if (!cleaned || detectSensitivePatterns(cleaned).length > 0) {
    return fallback;
  }
  return cleaned;
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

interface StoredDailyRuntimeRow {
  runtime_id: string;
  project_id: string;
  request_key: string;
  session_name: string;
  server_endpoint: string | null;
  account_alias: string;
  requested_hardware: ColabHardware;
  actual_hardware: string | null;
  requested_memory_tier: ColabMemoryTier;
  effective_memory_tier: ColabMemoryTier;
  ownership: "hub_owned";
  status: ColabDailyRuntimeStatus;
  duration_minutes: number;
  reclaim_margin_minutes: number;
  cu_rate_upper_bound: number;
  actual_burn_rate_cu_per_hour: number | null;
  estimated_cu_upper_bound: number;
  usage_before_cu: number | null;
  usage_after_cu: number | null;
  burn_rate_before: number;
  pre_launch_baseline_json: string;
  hardware_matched: number | null;
  rate_within_cap: number | null;
  ownership_verified: number | null;
  release_confirmed: number;
  recovered_from_reason: ColabDailyRecoveryReason | null;
  reconciled_count: number;
  new_command_count: number;
  stop_command_count: number;
  started_at: string;
  scheduled_stop_at: string;
  released_at: string | null;
  budget_reservation_id: string | null;
  last_error: string | null;
  next_action: string;
  updated_at: string;
}

/**
 * R09 (#57): Idempotent SQLite bootstrap for daily Colab runtimes.
 * Kept deliberately outside `src/storage/migrations.ts` for conflict-free parallel merges.
 */
export function ensureColabDailyRuntimeSchema(db: HubDatabase): void {
  const conn = db.getConnection();
  conn.exec(`
    CREATE TABLE IF NOT EXISTS colab_daily_runtimes (
      runtime_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      request_key TEXT NOT NULL,
      session_name TEXT NOT NULL UNIQUE,
      server_endpoint TEXT NULL,
      account_alias TEXT NOT NULL,
      requested_hardware TEXT NOT NULL,
      actual_hardware TEXT NULL,
      requested_memory_tier TEXT NOT NULL DEFAULT 'standard',
      effective_memory_tier TEXT NOT NULL DEFAULT 'standard',
      ownership TEXT NOT NULL DEFAULT 'hub_owned',
      status TEXT NOT NULL,
      duration_minutes INTEGER NOT NULL,
      reclaim_margin_minutes INTEGER NOT NULL DEFAULT 2,
      cu_rate_upper_bound REAL NOT NULL,
      actual_burn_rate_cu_per_hour REAL NULL,
      estimated_cu_upper_bound REAL NOT NULL,
      usage_before_cu REAL NULL,
      usage_after_cu REAL NULL,
      burn_rate_before REAL NOT NULL DEFAULT 0,
      pre_launch_baseline_json TEXT NOT NULL DEFAULT '[]',
      hardware_matched INTEGER NULL,
      rate_within_cap INTEGER NULL,
      ownership_verified INTEGER NULL,
      release_confirmed INTEGER NOT NULL DEFAULT 0,
      recovered_from_reason TEXT NULL,
      reconciled_count INTEGER NOT NULL DEFAULT 0,
      new_command_count INTEGER NOT NULL DEFAULT 0,
      stop_command_count INTEGER NOT NULL DEFAULT 0,
      started_at TEXT NOT NULL,
      scheduled_stop_at TEXT NOT NULL,
      released_at TEXT NULL,
      budget_reservation_id TEXT NULL,
      last_error TEXT NULL,
      next_action TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_colab_daily_project_updated
      ON colab_daily_runtimes (project_id, updated_at DESC);

    CREATE INDEX IF NOT EXISTS idx_colab_daily_project_status
      ON colab_daily_runtimes (project_id, status);

    CREATE UNIQUE INDEX IF NOT EXISTS idx_colab_daily_project_request_key
      ON colab_daily_runtimes (project_id, request_key);
  `);
}

function mapDailyRow(row: StoredDailyRuntimeRow, nowMs: number): ColabDailyRuntimeView {
  const stopMs = Date.parse(row.scheduled_stop_at);
  const remainingSeconds =
    row.status === "active" && Number.isFinite(stopMs)
      ? Math.max(0, Math.floor((stopMs - nowMs) / 1000))
      : 0;
  const baseline = safeJsonParse<ColabSupervisedVerifySessionBaselineEntry[]>(
    row.pre_launch_baseline_json,
    [],
  );

  return {
    runtimeId: row.runtime_id,
    projectId: row.project_id,
    requestKey: row.request_key,
    sessionName: row.session_name,
    serverEndpoint: row.server_endpoint,
    accountAlias: row.account_alias,
    requestedHardware: row.requested_hardware,
    actualHardware: row.actual_hardware,
    requestedMemoryTier: row.requested_memory_tier,
    effectiveMemoryTier: row.effective_memory_tier,
    ownership: "hub_owned",
    status: row.status,
    statusLabel: COLAB_DAILY_RUNTIME_STATUS_LABELS[row.status] ?? row.status,
    durationMinutes: Number(row.duration_minutes),
    reclaimMarginMinutes: Number(row.reclaim_margin_minutes),
    cuRateUpperBound: Number(row.cu_rate_upper_bound),
    actualBurnRateCuPerHour:
      row.actual_burn_rate_cu_per_hour === null ? null : Number(row.actual_burn_rate_cu_per_hour),
    estimatedCuUpperBound: Number(row.estimated_cu_upper_bound),
    usageBeforeCu: row.usage_before_cu === null ? null : Number(row.usage_before_cu),
    usageAfterCu: row.usage_after_cu === null ? null : Number(row.usage_after_cu),
    hardwareMatched: row.hardware_matched === null ? null : row.hardware_matched === 1,
    rateWithinCap: row.rate_within_cap === null ? null : row.rate_within_cap === 1,
    ownershipVerified: row.ownership_verified === null ? null : row.ownership_verified === 1,
    releaseConfirmed: row.release_confirmed === 1,
    unattendedLongTaskDisabled: true,
    unattendedDisabledReason: UNATTENDED_DISABLED_REASON,
    recoveredFromReason: row.recovered_from_reason,
    reconciledCount: Number(row.reconciled_count),
    newCommandCount: Number(row.new_command_count),
    stopCommandCount: Number(row.stop_command_count),
    externalSessionsProtectedCount: baseline.length,
    startedAt: row.started_at,
    scheduledStopAt: row.scheduled_stop_at,
    remainingSeconds,
    releasedAt: row.released_at,
    lastError: row.last_error,
    nextAction: row.next_action,
    updatedAt: row.updated_at,
  };
}

export interface ColabDailyRuntimeManagerOptions {
  db: HubDatabase;
  runner: ColabCliRunner;
  supervisedVerifyService: ColabSupervisedVerifyService;
  policyEngine?: PolicyEngine | null;
  budgetCoordinator?: DirectBudgetCoordinator | null;
  eligibilityEvaluator?: ColabStartEligibilityEvaluator | null;
  runtimeLedger?: ColabRuntimeLedger;
  submissionGuard?: SubmissionGuardLedger;
  controlTimeoutMs?: number;
  provisionTimeoutMs?: number;
  stopTimeoutMs?: number;
  reclaimMarginMinutes?: number;
  maxAllowedDurationMinutes?: number;
  clock?: () => Date;
}

export interface DailyPrecheckInput {
  projectId: string;
  accountAlias?: string | null;
  hardware?: ColabHardware;
  memoryTier?: ColabMemoryTier;
  durationMinutes?: number;
  eligibleHardware?: readonly ColabHardware[];
  allowedHardware?: readonly ColabHardware[];
  reclaimMarginMinutes?: number;
  maxAllowedDurationMinutes?: number;
  legacyWindowsBooleanFlag?: boolean;
  includeLiveUsage?: boolean;
}

export interface DailyLaunchInput extends DailyPrecheckInput {
  requestKey?: string;
  callerRole: "panel" | "agent";
  allowUnattended?: boolean;
  cuCapOverride?: number;
  grantId?: string | null;
}

export interface DailyReconcileInput {
  projectId: string;
  runtimeId?: string;
  requestKey?: string;
  reason?: ColabDailyRecoveryReason;
  legacyWindowsBooleanFlag?: boolean;
}

export interface DailyReleaseInput {
  projectId: string;
  runtimeId: string;
  trigger: "early" | "due" | "verify_only";
  callerRole: "panel" | "agent";
  acknowledgeUnsavedFiles?: boolean;
  reason?: string;
  legacyWindowsBooleanFlag?: boolean;
}

/**
 * R09 (#57): Daily Colab runtime launch, timeout/sleep/disconnect recovery, and verified release manager.
 *
 * Key invariants:
 * - No script required to launch (`requiresScript: false`).
 * - Strictly requires R08 independent verification evidence (`colab_verification_evidence`);
 *   manual boolean `windowsExecutionVerified=true` is rejected.
 * - L4 & TPU automatically disable `high_mem` (aligned with google-colab-cli 0.8.1).
 * - V100 never silently falls back to A100.
 * - Post-launch hardware/rate/ownership check: mismatch or over-rate immediately auto-stops ONLY
 *   this Hub-owned session (never external sessions, never `stop --all`).
 * - Reuses R06 `SubmissionGuardLedger` to guarantee ZERO duplicate `new` across timeout,
 *   host exit, system sleep, disconnect, or reopen.
 * - Disables unattended long tasks honestly when reliable server-side hard timeout is unavailable.
 * - Early release requires explicit unsaved-file loss acknowledgment.
 * - Both early and due release MUST confirm absence via backend `sessions` before marking released;
 *   unconfirmed stops persist `RELEASE_PENDING` alerts synced to Overview P1.
 */
export class ColabDailyRuntimeManager {
  private readonly db: HubDatabase;
  private readonly runner: ColabCliRunner;
  private readonly supervisedVerifyService: ColabSupervisedVerifyService;
  private readonly policyEngine: PolicyEngine | null;
  private readonly budgetCoordinator: DirectBudgetCoordinator | null;
  private readonly eligibilityEvaluator: ColabStartEligibilityEvaluator;
  private readonly runtimeLedger: ColabRuntimeLedger;
  private readonly submissionGuard: SubmissionGuardLedger;
  private readonly controlTimeoutMs: number;
  private readonly provisionTimeoutMs: number;
  private readonly stopTimeoutMs: number;
  private readonly defaultReclaimMarginMinutes: number;
  private readonly defaultMaxAllowedDurationMinutes: number;
  private readonly clock: () => Date;

  constructor(options: ColabDailyRuntimeManagerOptions) {
    this.db = options.db;
    this.runner = options.runner;
    this.supervisedVerifyService = options.supervisedVerifyService;
    this.policyEngine = options.policyEngine ?? null;
    this.runtimeLedger = options.runtimeLedger ?? new ColabRuntimeLedger(options.db);
    this.submissionGuard = options.submissionGuard ?? new SubmissionGuardLedger(options.db);
    this.controlTimeoutMs = options.controlTimeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS;
    this.provisionTimeoutMs = options.provisionTimeoutMs ?? DEFAULT_PROVISION_TIMEOUT_MS;
    this.stopTimeoutMs = options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
    this.defaultReclaimMarginMinutes =
      options.reclaimMarginMinutes ?? DEFAULT_RECLAIM_MARGIN_MINUTES;
    this.defaultMaxAllowedDurationMinutes =
      options.maxAllowedDurationMinutes ?? DEFAULT_MAX_ALLOWED_DURATION_MINUTES;
    this.clock = options.clock ?? (() => new Date());
    this.budgetCoordinator =
      options.budgetCoordinator !== undefined
        ? options.budgetCoordinator
        : this.policyEngine
          ? new DirectBudgetCoordinator({
              db: options.db,
              policyEngine: this.policyEngine,
              clock: this.clock,
            })
          : null;
    this.eligibilityEvaluator =
      options.eligibilityEvaluator ??
      new ColabStartEligibilityEvaluator({
        db: options.db,
        policyEngine: options.policyEngine ?? null,
        runner: options.runner,
        allowControlledTestEvidence:
          options.supervisedVerifyService.getConfiguredVerificationMode() ===
          "controlled_fake_cli",
        clock: this.clock,
      });
    ensureColabDailyRuntimeSchema(this.db);
    const cols = this.db
      .getConnection()
      .prepare("PRAGMA table_info(colab_daily_runtimes)")
      .all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === "budget_reservation_id")) {
      this.db
        .getConnection()
        .exec("ALTER TABLE colab_daily_runtimes ADD COLUMN budget_reservation_id TEXT NULL");
    }
  }

  private countActiveProjectRuntimes(projectId: string): number {
    const conn = this.db.getConnection();
    const hasTable = (name: string): boolean => {
      const row = conn
        .prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
        .get(name) as { found: number } | undefined;
      return Boolean(row);
    };
    const activeIds = new Set<string>();
    if (hasTable("colab_daily_runtimes")) {
      const dailyActive = conn
        .prepare(
          `SELECT runtime_id FROM colab_daily_runtimes
           WHERE project_id = ?
             AND status IN ('creating', 'active', 'reconciling', 'due_for_release', 'stopping', 'release_pending')`,
        )
        .all(projectId) as Array<{ runtime_id: string }>;
      for (const r of dailyActive) {
        activeIds.add(r.runtime_id);
      }
    }
    if (hasTable("colab_owned_runtimes")) {
      const ownedRows = conn
        .prepare(
          `SELECT runtime_id FROM colab_owned_runtimes
           WHERE project_id = ?
             AND status IN ('creating', 'active', 'stopping', 'release_pending')`,
        )
        .all(projectId) as Array<{ runtime_id: string }>;
      for (const r of ownedRows) {
        activeIds.add(r.runtime_id);
      }
    }
    if (hasTable("colab_standalone_runtimes")) {
      const stdRows = conn
        .prepare(
          `SELECT runtime_id FROM colab_standalone_runtimes
           WHERE project_id = ?
             AND status IN ('starting', 'running', 'stopping', 'release_pending')`,
        )
        .all(projectId) as Array<{ runtime_id: string }>;
      for (const r of stdRows) {
        activeIds.add(r.runtime_id);
      }
    }
    if (hasTable("job_runtimes")) {
      const jobRows = conn
        .prepare(
          `SELECT runtime_id FROM job_runtimes
           WHERE project_id = ?
             AND status IN ('starting', 'running', 'stopping', 'release_pending')`,
        )
        .all(projectId) as Array<{ runtime_id: string }>;
      for (const r of jobRows) {
        activeIds.add(r.runtime_id);
      }
    }
    return activeIds.size;
  }

  private computeSettledUnitsForDailyRow(
    row: StoredDailyRuntimeRow,
    usageAfterCu: number | null,
    doneIso: string,
  ): { cu: number; duration_minutes: number } {
    const startMs = Date.parse(row.started_at);
    const endMs = Date.parse(doneIso);
    const rawElapsedMin =
      Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs
        ? Math.ceil((endMs - startMs) / 60_000)
        : 1;
    const settledDurationMin = Math.max(
      1,
      Math.min(Math.max(1, Math.round(Number(row.duration_minutes))), Math.max(1, rawElapsedMin)),
    );
    let settledCuMinor: number;
    if (
      row.usage_before_cu !== null &&
      usageAfterCu !== null &&
      Number.isFinite(row.usage_before_cu) &&
      Number.isFinite(usageAfterCu) &&
      row.usage_before_cu > usageAfterCu
    ) {
      settledCuMinor = Math.max(1, Math.round((row.usage_before_cu - usageAfterCu) * 100));
    } else {
      const effectiveRate =
        row.actual_burn_rate_cu_per_hour !== null && Number.isFinite(row.actual_burn_rate_cu_per_hour)
          ? Number(row.actual_burn_rate_cu_per_hour)
          : Number(row.cu_rate_upper_bound);
      settledCuMinor = Math.max(
        1,
        Math.ceil(((Math.max(0, effectiveRate) * settledDurationMin) / 60) * 100),
      );
    }
    return { cu: settledCuMinor, duration_minutes: settledDurationMin };
  }

  private async execSafe(
    executablePath: string,
    args: readonly string[],
    timeoutMs: number,
  ): Promise<ColabCliExecResult> {
    assertNoStopAllFlag(args);
    const safeArgs = assertControlledColabExecArgs(args);
    return this.runner.exec(executablePath, safeArgs, { timeoutMs });
  }

  private getRowById(projectId: string, runtimeId: string): StoredDailyRuntimeRow | null {
    const row = this.db
      .getConnection()
      .prepare(
        "SELECT * FROM colab_daily_runtimes WHERE project_id = ? AND runtime_id = ?",
      )
      .get(projectId, runtimeId) as StoredDailyRuntimeRow | undefined;
    return row ?? null;
  }

  private getRowByRequestKey(projectId: string, requestKey: string): StoredDailyRuntimeRow | null {
    const row = this.db
      .getConnection()
      .prepare(
        "SELECT * FROM colab_daily_runtimes WHERE project_id = ? AND request_key = ?",
      )
      .get(projectId, requestKey) as StoredDailyRuntimeRow | undefined;
    return row ?? null;
  }

  private listRowsForProject(projectId: string, limit = 20): StoredDailyRuntimeRow[] {
    return this.db
      .getConnection()
      .prepare(
        `SELECT * FROM colab_daily_runtimes
         WHERE project_id = ?
         ORDER BY CASE status
           WHEN 'release_pending' THEN 0
           WHEN 'due_for_release' THEN 1
           WHEN 'reconciling' THEN 2
           WHEN 'stopping' THEN 3
           WHEN 'active' THEN 4
           WHEN 'creating' THEN 5
           ELSE 6
         END, updated_at DESC
         LIMIT ?`,
      )
      .all(projectId, limit) as unknown as StoredDailyRuntimeRow[];
  }

  private hasDailyReleasePending(projectId: string): boolean {
    const row = this.db
      .getConnection()
      .prepare(
        "SELECT 1 AS found FROM colab_daily_runtimes WHERE project_id = ? AND status = 'release_pending' LIMIT 1",
      )
      .get(projectId) as { found: number } | undefined;
    return Boolean(row);
  }

  private registerLedgerReleasePending(params: {
    row: StoredDailyRuntimeRow;
    errorMessage: string;
    usageAfterCu?: number | null;
    nowIso: string;
  }): void {
    const { row } = params;
    const evidence: ColabReleaseEvidenceView = {
      verified: false,
      status: "release_pending",
      verifiedAt: null,
      runtimeId: row.runtime_id,
      sessionName: row.session_name,
      endpoint: row.server_endpoint,
      hardware: row.actual_hardware ?? row.requested_hardware,
      stopExitCode: null,
      stopTimedOut: false,
      remainingBackendSessionsCount: null,
      unrelatedSessionsPreservedCount: null,
      usageBeforeCu: row.usage_before_cu,
      usageAfterCu: params.usageAfterCu ?? row.usage_after_cu,
      usageAfterBurnRateCuPerHour: null,
      summary: params.errorMessage,
      officialManageUrl: COLAB_OFFICIAL_URL,
      manualVerifySteps: buildDefaultManualVerifySteps(row.session_name, row.server_endpoint),
    };
    this.runtimeLedger.recordRuntimePreProvision({
      runtimeId: row.runtime_id,
      sessionName: row.session_name,
      projectId: row.project_id,
      jobId: `daily_${row.runtime_id}`,
      stepId: "daily_runtime",
      attemptId: `att_${row.runtime_id}`,
      accountAlias: row.account_alias,
      hardware: row.actual_hardware ?? row.requested_hardware,
      reservedCuMinor: Math.round(row.estimated_cu_upper_bound * 100),
      nowIso: row.started_at,
    });
    if (row.server_endpoint) {
      this.runtimeLedger.bindRuntimeEndpoint({
        runtimeId: row.runtime_id,
        endpoint: row.server_endpoint,
        status: "active",
        phase: "provision",
        nowIso: params.nowIso,
      });
    }
    this.runtimeLedger.recordReleasePending({
      runtimeId: row.runtime_id,
      evidence,
      errorMessage: params.errorMessage,
      nowIso: params.nowIso,
    });
  }

  private markLedgerReleasedIfPresent(params: {
    row: StoredDailyRuntimeRow;
    summary: string;
    usageAfterCu: number | null;
    unrelatedCount: number;
    nowIso: string;
  }): void {
    const existing = this.runtimeLedger.getByRuntimeId(params.row.runtime_id);
    if (!existing) return;
    const evidence: ColabReleaseEvidenceView = {
      verified: true,
      status: "released_verified",
      verifiedAt: params.nowIso,
      runtimeId: params.row.runtime_id,
      sessionName: params.row.session_name,
      endpoint: params.row.server_endpoint,
      hardware: params.row.actual_hardware ?? params.row.requested_hardware,
      stopExitCode: 0,
      stopTimedOut: false,
      remainingBackendSessionsCount: unrelatedSafeCount(params.unrelatedCount),
      unrelatedSessionsPreservedCount: unrelatedSafeCount(params.unrelatedCount),
      usageBeforeCu: params.row.usage_before_cu,
      usageAfterCu: params.usageAfterCu,
      usageAfterBurnRateCuPerHour: null,
      summary: params.summary,
      officialManageUrl: COLAB_OFFICIAL_URL,
      manualVerifySteps: [],
    };
    this.runtimeLedger.recordReleaseVerified({
      runtimeId: params.row.runtime_id,
      evidence,
      nowIso: params.nowIso,
    });
  }

  listReleasePendingAlertsForProject(projectId: string): ColabReleasePendingAlertView[] {
    const rows = this.db
      .getConnection()
      .prepare(
        `SELECT * FROM colab_daily_runtimes
         WHERE project_id = ? AND status = 'release_pending'
         ORDER BY updated_at DESC`,
      )
      .all(projectId) as unknown as StoredDailyRuntimeRow[];

    return rows.map((row) => ({
      runtimeId: row.runtime_id,
      jobId: `daily_${row.runtime_id}`,
      stepId: "daily_runtime",
      sessionName: row.session_name,
      endpoint: row.server_endpoint,
      hardware: row.actual_hardware ?? row.requested_hardware,
      message:
        row.last_error ??
        `日常实例 [${row.session_name}] 停机尚未经服务端会话列表确认，可能仍在计费，请立即核对并释放。`,
      officialManageUrl: COLAB_OFFICIAL_URL,
      manualVerifySteps: buildDefaultManualVerifySteps(row.session_name, row.server_endpoint),
      detectedAt: row.updated_at,
    }));
  }

  getSummary(
    projectId: string,
    options: {
      eligibleHardware?: readonly ColabHardware[];
      allowedHardware?: readonly ColabHardware[];
      reclaimMarginMinutes?: number;
      maxAllowedDurationMinutes?: number;
      legacyWindowsBooleanFlag?: boolean;
    } = {},
  ): ColabDailyRuntimeSummary {
    const now = this.clock();
    const nowMs = now.getTime();
    const nowIso = now.toISOString();

    const verifySummary = this.supervisedVerifyService.getSummary(projectId, {
      legacyWindowsBooleanFlag: options.legacyWindowsBooleanFlag,
    });
    const eligibility = this.eligibilityEvaluator.evaluateSync({
      projectId,
      requiredAction: "colab:daily_runtime",
      legacyWindowsBooleanFlag: options.legacyWindowsBooleanFlag,
    });
    const dailyPending = this.hasDailyReleasePending(projectId);
    const releasePendingLocked =
      verifySummary.releasePendingLocked || dailyPending || eligibility.releasePending.blocked;
    const evidenceReady = eligibility.canLaunchNormal;
    const manualBooleanBypassRejected = eligibility.verificationEvidence.manualBooleanBypassDetected;

    const hardwareOptions = listDailyColabHardwareOptions({
      eligibleHardware: options.eligibleHardware,
      allowedHardware: options.allowedHardware,
      evidenceReady,
    });
    const allowedHardwareRange = hardwareOptions
      .filter((o) => o.cliSupported && o.accountEligible && (options.allowedHardware?.length ? options.allowedHardware.includes(o.hardware) : true))
      .map((o) => o.hardware);

    const rows = this.listRowsForProject(projectId, 20);
    const views = rows.map((row) => mapDailyRow(row, nowMs));
    const activeRuntimes = views.filter((v) =>
      v.status === "creating" ||
      v.status === "active" ||
      v.status === "reconciling" ||
      v.status === "due_for_release" ||
      v.status === "stopping" ||
      v.status === "release_pending",
    );
    const pendingReleaseCount = views.filter((v) => v.status === "release_pending").length;

    let nextAction = "可直接选择硬件、内存与时长，确认用量依据后启动日常实例（无需先写脚本）。";
    if (dailyPending) {
      nextAction = "存在未确认释放的日常实例，请先复查服务端会话状态直至确认已回收。";
    } else if (verifySummary.releasePendingLocked) {
      nextAction = "首次受监督验证存在未确认释放实例，请先完成核对释放后再开启日常实例。";
    } else if (!eligibility.canLaunchNormal) {
      nextAction = eligibility.nextAction || eligibility.blockingReason || "请先完成一次受监督开停并取得释放确认证据，当前仍可查看用量预估。";
    } else if (activeRuntimes.some((r) => r.status === "due_for_release")) {
      nextAction = "已有日常实例到达计划时长，请立即执行到期回收并复查服务端释放状态。";
    } else if (activeRuntimes.some((r) => r.status === "reconciling")) {
      nextAction = "检测到待核对的日常实例，请先查服务端会话列表找回原实例（不会重复开机）。";
    }

    return {
      evidenceReady,
      manualBooleanBypassRejected,
      releasePendingLocked,
      requiresScript: false,
      serverSideHardTimeoutAvailable: false,
      unattendedLongTaskDisabled: true,
      unattendedDisabledReason: UNATTENDED_DISABLED_REASON,
      reclaimMarginMinutes: options.reclaimMarginMinutes ?? this.defaultReclaimMarginMinutes,
      maxAllowedDurationMinutes:
        options.maxAllowedDurationMinutes ?? this.defaultMaxAllowedDurationMinutes,
      allowedHardwareRange,
      hardwareOptions,
      activeRuntimes,
      recentRuntimes: views,
      pendingReleaseCount,
      nextAction,
      updatedAt: views[0]?.updatedAt ?? nowIso,
    };
  }

  /**
   * Step 1: Script-less pre-launch check exposing rate upper bound, estimated CU usage,
   * reclaim margin, allowed range, R08 evidence gate, and honest unattended-task disabling.
   */
  async buildDailyLaunchPrecheck(
    input: DailyPrecheckInput,
  ): Promise<ColabDailyLaunchPrecheckView> {
    const hardware: ColabHardware = input.hardware ?? "t4";
    const requestedMemoryTier: ColabMemoryTier = input.memoryTier ?? "standard";
    const { effectiveMemoryTier, highMemAutoDisabled, highMemNotice } =
      resolveEffectiveMemoryTier(hardware, requestedMemoryTier);

    const reclaimMarginMinutes = Math.max(
      1,
      Math.round(input.reclaimMarginMinutes ?? this.defaultReclaimMarginMinutes),
    );
    const maxAllowedDurationMinutes = Math.max(
      reclaimMarginMinutes + 1,
      Math.round(input.maxAllowedDurationMinutes ?? this.defaultMaxAllowedDurationMinutes),
    );
    const durationMinutes = Math.round(input.durationMinutes ?? DEFAULT_DURATION_MINUTES);

    const verifySummary = this.supervisedVerifyService.getSummary(input.projectId, {
      legacyWindowsBooleanFlag: input.legacyWindowsBooleanFlag,
    });
    const eligibility = await this.eligibilityEvaluator.evaluate({
      projectId: input.projectId,
      requiredAction: "colab:daily_runtime",
      requestedHardware: hardware,
      liveAccountAlias: input.accountAlias ?? null,
      legacyWindowsBooleanFlag: input.legacyWindowsBooleanFlag,
    });
    const dailyPending = this.hasDailyReleasePending(input.projectId);
    const releasePendingLocked =
      verifySummary.releasePendingLocked || dailyPending || eligibility.releasePending.blocked;
    const evidenceReady = eligibility.canLaunchNormal;
    const manualBooleanBypassRejected = eligibility.verificationEvidence.manualBooleanBypassDetected;

    const hardwareOptions = listDailyColabHardwareOptions({
      eligibleHardware: input.eligibleHardware,
      allowedHardware: input.allowedHardware,
      evidenceReady,
    });
    const selectedOpt = hardwareOptions.find((o) => o.hardware === hardware);
    const allowedHardwareRange = hardwareOptions
      .filter(
        (o) =>
          o.cliSupported &&
          o.accountEligible &&
          (input.allowedHardware?.length ? input.allowedHardware.includes(o.hardware) : true),
      )
      .map((o) => o.hardware);

    const cuRateUpperBound = getDailyCuRateUpperBound(hardware, effectiveMemoryTier);
    const estimatedCuUpperBound =
      cuRateUpperBound !== null && durationMinutes > 0
        ? Math.ceil(((cuRateUpperBound * durationMinutes) / 60) * 100) / 100
        : null;

    let usageBeforeCu: number | null = null;
    if (input.includeLiveUsage !== false) {
      try {
        const located = await this.runner.locate();
        if (located.found) {
          const usageRes = await this.execSafe(
            located.executablePath,
            ["usage"],
            this.controlTimeoutMs,
          );
          if (!usageRes.timedOut && usageRes.exitCode === 0) {
            const parsed = parseColabUsageOutput(usageRes.stdout);
            if (parsed.ok) usageBeforeCu = parsed.data.totalCu;
          }
        }
      } catch {
        usageBeforeCu = null;
      }
    }

    let blockReason: string | null = null;
    let nextAction = "用量依据与允许范围已就绪，可直接点击启动日常实例（无需先写脚本）。";

    if (releasePendingLocked) {
      blockReason = "存在尚未确认释放的实例，为防持续计费已暂停新开机。";
      nextAction = "请先核对并确认原实例已在服务端彻底释放。";
    } else if (!eligibility.canLaunchNormal) {
      blockReason =
        eligibility.blockingReason ??
        (manualBooleanBypassRejected
          ? "检测到旧版手工开关为开启状态，但缺少独立的首次开停释放证据，已拒绝绕过。"
          : "尚未完成首次受监督开停并取得独立释放确认证据。");
      nextAction = eligibility.nextAction || "请先在 Colab 页完成一次受监督开停验证，再进行日常开机。";
    } else if (!selectedOpt || !selectedOpt.cliSupported || !SUPPORTED_COLAB_EXEC_HARDWARE.has(hardware)) {
      blockReason =
        hardware === "v100"
          ? "当前命令行工具不支持 V100 规格，已阻止启动以防静默切换为 A100。"
          : `所选硬件「${hardware.toUpperCase()}」不受支持。`;
      nextAction = "请切换为 CPU、T4、L4、A100 或 TPU 中当前账号有资格的规格。";
    } else if (!selectedOpt.accountEligible) {
      blockReason = `当前账号暂无 ${selectedOpt.label} 使用资格。`;
      nextAction = "请选择当前账号有资格的硬件规格。";
    } else if (!selectedOpt.available) {
      blockReason = selectedOpt.reason;
      nextAction = "请选择允许范围内的硬件规格。";
    } else if (durationMinutes <= reclaimMarginMinutes) {
      blockReason = `运行时长（${durationMinutes} 分钟）必须大于回收余量（${reclaimMarginMinutes} 分钟）。`;
      nextAction = `请将时长调整为至少 ${reclaimMarginMinutes + 1} 分钟。`;
    } else if (durationMinutes > maxAllowedDurationMinutes) {
      blockReason = `运行时长（${durationMinutes} 分钟）超出允许上限（${maxAllowedDurationMinutes} 分钟）。`;
      nextAction = `请将时长调整至 ${maxAllowedDurationMinutes} 分钟以内。`;
    }

    const previewSession = "aihub-daily-preview";
    const cliCommandPreview =
      selectedOpt?.cliSupported && SUPPORTED_COLAB_EXEC_HARDWARE.has(hardware)
        ? `colab ${buildDailyColabNewArgs(previewSession, hardware, effectiveMemoryTier).join(" ")}`
        : null;

    return {
      allowed: blockReason === null,
      requiresScript: false,
      evidenceReady,
      manualBooleanBypassRejected,
      releasePendingLocked,
      accountAlias: sanitizeAlias(input.accountAlias, "已绑定账号"),
      hardware,
      requestedMemoryTier,
      effectiveMemoryTier,
      highMemAutoDisabled,
      highMemNotice,
      durationMinutes,
      maxAllowedDurationMinutes,
      reclaimMarginMinutes,
      cuRateUpperBound,
      estimatedCuUpperBound,
      usageBeforeCu,
      allowedHardwareRange,
      serverSideHardTimeoutAvailable: false,
      unattendedLongTaskDisabled: true,
      unattendedDisabledReason: UNATTENDED_DISABLED_REASON,
      cliCommandPreview,
      blockReason,
      nextAction,
      hardwareOptions,
    };
  }

  /**
   * Step 2: Launches a daily script-less Colab runtime safely with R08 evidence gate,
   * R06 durable pre-submit lock, pre-launch external session protection, post-launch
   * hardware/rate/ownership check (auto-stopping ONLY our session on mismatch), and
   * honest unattended-task disabling.
   */
  async launchDailyRuntime(
    input: DailyLaunchInput,
  ): Promise<ColabDailyRuntimeOperationResult> {
    const hardware: ColabHardware = input.hardware ?? "t4";
    const requestedMemoryTier: ColabMemoryTier = input.memoryTier ?? "standard";
    const { effectiveMemoryTier } = resolveEffectiveMemoryTier(hardware, requestedMemoryTier);
    const reclaimMarginMinutes = Math.max(
      1,
      Math.round(input.reclaimMarginMinutes ?? this.defaultReclaimMarginMinutes),
    );
    const maxAllowedDurationMinutes = Math.max(
      reclaimMarginMinutes + 1,
      Math.round(input.maxAllowedDurationMinutes ?? this.defaultMaxAllowedDurationMinutes),
    );
    const durationMinutes = Math.round(input.durationMinutes ?? DEFAULT_DURATION_MINUTES);
    const summaryOpts = {
      eligibleHardware: input.eligibleHardware,
      allowedHardware: input.allowedHardware,
      reclaimMarginMinutes,
      maxAllowedDurationMinutes,
      legacyWindowsBooleanFlag: input.legacyWindowsBooleanFlag,
    };

    // 1. Honest unattended mode hard-block when server-side hard timeout is unavailable
    if (input.allowUnattended) {
      return {
        action: "launch",
        ok: false,
        summary: this.getSummary(input.projectId, summaryOpts),
        message: UNATTENDED_DISABLED_REASON,
        errorCode: HUB_ERROR_CODES.POLICY_CONFLICT,
      };
    }

    // 2. Unified Colab start eligibility check (refuses legacy boolean bypass,
    //    test evidence in real mode, env drift, RELEASE_PENDING across all 7 tables,
    //    revoked policy/grant, and account mismatch!)
    const located = await this.runner.locate();
    if (!located.found) {
      return {
        action: "launch",
        ok: false,
        summary: this.getSummary(input.projectId, summaryOpts),
        message: "未检测到本机可用的 Colab 命令行工具，已阻止开机。",
        errorCode: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
      };
    }
    const executablePath = located.executablePath;

    let liveAccountAlias: string | null = null;
    let loggedIn = true;
    try {
      const whoamiRes = await this.execSafe(executablePath, ["whoami"], this.controlTimeoutMs);
      if (!whoamiRes.timedOut && whoamiRes.exitCode === 0) {
        const parsedWho = parseColabWhoamiOutput(whoamiRes.stdout);
        if (parsedWho.ok) {
          liveAccountAlias = parsedWho.data.maskedAccountAlias;
        }
      } else if (detectColabAuthFailure(whoamiRes.stdout, whoamiRes.stderr, whoamiRes.exitCode)) {
        loggedIn = false;
      }
    } catch {
      liveAccountAlias = null;
    }

    const eligibility = await this.eligibilityEvaluator.evaluate({
      projectId: input.projectId,
      requiredAction: "colab:daily_runtime",
      requestedHardware: hardware,
      liveAccountAlias: liveAccountAlias ?? input.accountAlias ?? null,
      loggedIn,
      locatedCli: {
        found: true,
        executablePath,
        source: located.source ?? null,
        version: null,
      },
      legacyWindowsBooleanFlag: Boolean(input.legacyWindowsBooleanFlag),
      grantId: input.grantId ?? null,
    });

    if (!eligibility.canLaunchNormal) {
      return {
        action: "launch",
        ok: false,
        summary: this.getSummary(input.projectId, summaryOpts),
        message: eligibility.blockingReason ?? "当前不具备普通开机资格，已阻止创建实例。",
        errorCode: eligibility.blockingCode ?? HUB_ERROR_CODES.READ_ONLY_BLOCKED,
      };
    }

    // 3. Precheck hardware, eligibility, duration & rate upper bound
    const precheck = await this.buildDailyLaunchPrecheck({
      ...input,
      includeLiveUsage: false,
    });
    if (!precheck.allowed || precheck.cuRateUpperBound === null || precheck.estimatedCuUpperBound === null) {
      return {
        action: "launch",
        ok: false,
        summary: this.getSummary(input.projectId, summaryOpts),
        precheck,
        message: precheck.blockReason ?? "当前参数未通过启动前检查，已阻止开机。",
        errorCode:
          hardware === "v100"
            ? HUB_ERROR_CODES.CHANNEL_UNAVAILABLE
            : HUB_ERROR_CODES.INVALID_INPUT,
      };
    }

    // 3b. Enforce policy maxConcurrentRuntimes & reclaim margin BEFORE external `colab new`
    if (this.policyEngine) {
      const storedPolicy = this.policyEngine.getStoredPolicyState(input.projectId, this.clock());
      if (
        storedPolicy.colab.minReclaimMarginMinutes !== undefined &&
        storedPolicy.colab.minReclaimMarginMinutes > reclaimMarginMinutes
      ) {
        return {
          action: "launch",
          ok: false,
          summary: this.getSummary(input.projectId, summaryOpts),
          precheck,
          message: `回收安全余量（${reclaimMarginMinutes} 分钟）低于当前项目策略要求的最小余量（${storedPolicy.colab.minReclaimMarginMinutes} 分钟），已阻止开机。`,
          errorCode: HUB_ERROR_CODES.POLICY_CONFLICT,
        };
      }
      if (
        storedPolicy.colab.maxConcurrentRuntimes !== null &&
        storedPolicy.colab.maxConcurrentRuntimes !== undefined
      ) {
        const activeCount = this.countActiveProjectRuntimes(input.projectId);
        if (activeCount >= storedPolicy.colab.maxConcurrentRuntimes) {
          return {
            action: "launch",
            ok: false,
            summary: this.getSummary(input.projectId, summaryOpts),
            precheck,
            message: `当前活动 Colab 自建实例数（${activeCount}）已达项目策略并发上限（${storedPolicy.colab.maxConcurrentRuntimes}），已阻止开机。`,
            errorCode: HUB_ERROR_CODES.BUDGET_BLOCKED,
          };
        }
      }
    }

    // 4. R06 durable pre-submit deduplication (NEVER send a second `new` for same requestKey!)
    const requestKey =
      input.requestKey?.trim() ||
      `colab_daily:${input.projectId}:${hardware}:${effectiveMemoryTier}:${durationMinutes}:${randomBytes(3).toString("hex")}`;

    const existingSameReq = this.getRowByRequestKey(input.projectId, requestKey);
    if (existingSameReq) {
      const recon = await this.reconcileDailyRuntimeOnRecovery({
        projectId: input.projectId,
        runtimeId: existingSameReq.runtime_id,
        reason: "timeout",
        legacyWindowsBooleanFlag: input.legacyWindowsBooleanFlag,
      });
      return {
        action: "launch",
        ok: recon.ok,
        summary: recon.summary,
        precheck,
        runtime: recon.runtime,
        duplicateNewPrevented: true,
        message: `检测到相同的开机请求已记录（${existingSameReq.session_name}），已先查服务端会话列表对账找回，未重复创建实例。${recon.message}`,
        errorCode: recon.errorCode,
      };
    }

    let accountAlias = sanitizeAlias(liveAccountAlias ?? input.accountAlias, "已绑定账号");

    // Pre-launch `sessions` baseline: ALL pre-existing sessions are permanently protected!
    const baselineRes = await this.execSafe(executablePath, ["sessions"], this.controlTimeoutMs);
    if (baselineRes.timedOut || baselineRes.exitCode !== 0) {
      const authErr = detectColabAuthFailure(
        baselineRes.stdout,
        baselineRes.stderr,
        baselineRes.exitCode,
      );
      return {
        action: "launch",
        ok: false,
        summary: this.getSummary(input.projectId, summaryOpts),
        precheck,
        message: authErr.isAuthError
          ? authErr.reason
          : "开机前无法读取现有会话列表，已中止开机以保护外部实例。",
        errorCode: authErr.isAuthError
          ? HUB_ERROR_CODES.AUTH_REQUIRED
          : HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
      };
    }
    const parsedBaseline = parseColabSessionsOutput(baselineRes.stdout);
    if (!parsedBaseline.ok) {
      return {
        action: "launch",
        ok: false,
        summary: this.getSummary(input.projectId, summaryOpts),
        precheck,
        message: `无法解析开机前会话列表（${parsedBaseline.reason}），已中止开机。`,
        errorCode: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
      };
    }

    const baseline: ColabSupervisedVerifySessionBaselineEntry[] = parsedBaseline.data.map((s) => ({
      sessionName: s.sessionName,
      endpoint: s.endpoint,
      hardware: s.hardware,
      ownership: "external_owned",
    }));
    const protectedEndpoints = new Set(baseline.map((b) => b.endpoint));
    const protectedNames = new Set(baseline.map((b) => b.sessionName).filter((n) => n !== "?"));

    let usageBeforeCu: number | null = null;
    let burnRateBefore = 0;
    const usageSampledAt = this.clock().toISOString();
    const usageBeforeRes = await this.execSafe(executablePath, ["usage"], this.controlTimeoutMs);
    if (!usageBeforeRes.timedOut && usageBeforeRes.exitCode === 0) {
      const parsedUsage = parseColabUsageOutput(usageBeforeRes.stdout);
      if (parsedUsage.ok) {
        usageBeforeCu = parsedUsage.data.totalCu;
        burnRateBefore = parsedUsage.data.burnRateCuPerHour;
      }
    }
    const platformVerifiedAvailableCuMinor =
      usageBeforeCu !== null && Number.isFinite(usageBeforeCu)
        ? Math.max(0, Math.floor(usageBeforeCu * 100))
        : null;

    // 6. Durable pre-submit commitment via R06 SubmissionGuardLedger BEFORE calling `new`
    const now = this.clock();
    const nowIso = now.toISOString();
    const scheduledStopAt = new Date(now.getTime() + durationMinutes * 60_000).toISOString();
    const runtimeId = `rt_daily_${randomBytes(5).toString("hex")}`;
    const sessionName = generateDailySessionName();
    const newArgs = buildDailyColabNewArgs(sessionName, hardware, effectiveMemoryTier);
    const submitJobId = `daily_${runtimeId}`;
    const submitStepId = "daily_runtime";
    const payloadFingerprint = `${hardware}:${effectiveMemoryTier}:${durationMinutes}:${reclaimMarginMinutes}`;
    const cuCap =
      typeof input.cuCapOverride === "number" && Number.isFinite(input.cuCapOverride) && input.cuCapOverride > 0
        ? input.cuCapOverride
        : precheck.estimatedCuUpperBound;

    let budgetReservationId: string | null = null;
    let deduplicatedHit = false;
    try {
      this.db.runInTransaction((conn) => {
        const lock = acquireOrDeduplicateSubmissionInTx(conn, {
          projectId: input.projectId,
          requestKey,
          payloadFingerprint,
          jobId: submitJobId,
          createdAt: nowIso,
        });
        if (lock.deduplicated) {
          deduplicatedHit = true;
          throw new HubError({
            code: HUB_ERROR_CODES.IDEMPOTENCY_CONFLICT,
            message: "相同的开机请求正在处理或已记录，禁止重复创建实例。",
            retryable: false,
            possibleCharge: true,
            nextAction: "请先查服务端会话列表对账找回原实例。",
          });
        }

        if (this.budgetCoordinator) {
          const reservedCuMinor = Math.max(1, Math.ceil(precheck.estimatedCuUpperBound! * 100));
          const reservedDurationMinor = Math.max(1, Math.ceil(durationMinutes));
          const resv = this.budgetCoordinator.reserveInTx(conn, {
            projectId: input.projectId,
            actionSource: "colab_daily_runtime",
            requestKey,
            now,
            units: [
              {
                platform: "colab",
                unitKey: "cu",
                unitLabel: "CU",
                scale: 100,
                requiredMinor: reservedCuMinor,
                platformVerifiedAvailableMinor: platformVerifiedAvailableCuMinor,
                platformSampledAt: usageSampledAt,
              },
              {
                platform: "colab",
                unitKey: "duration_minutes",
                unitLabel: "分钟",
                scale: 1,
                requiredMinor: reservedDurationMinor,
              },
            ],
          });
          if (!resv.ok) {
            throw new HubError({
              code: resv.code,
              message: resv.message,
              retryable: false,
              possibleCharge: false,
              nextAction: resv.nextAction,
            });
          }
          budgetReservationId = resv.reservationId;
        }

        conn
          .prepare(
            `INSERT INTO colab_daily_runtimes (
              runtime_id, project_id, request_key, session_name, server_endpoint,
              account_alias, requested_hardware, actual_hardware,
              requested_memory_tier, effective_memory_tier, ownership, status,
              duration_minutes, reclaim_margin_minutes, cu_rate_upper_bound,
              actual_burn_rate_cu_per_hour, estimated_cu_upper_bound,
              usage_before_cu, usage_after_cu, burn_rate_before,
              pre_launch_baseline_json, release_confirmed,
              reconciled_count, new_command_count, stop_command_count,
              started_at, scheduled_stop_at, budget_reservation_id, next_action, updated_at
            ) VALUES (?, ?, ?, ?, NULL, ?, ?, NULL, ?, ?, 'hub_owned', 'creating', ?, ?, ?, NULL, ?, ?, NULL, ?, ?, 0, 0, 1, 0, ?, ?, ?, ?, ?)`,
          )
          .run(
            runtimeId,
            input.projectId,
            requestKey,
            sessionName,
            accountAlias,
            hardware,
            requestedMemoryTier,
            effectiveMemoryTier,
            durationMinutes,
            reclaimMarginMinutes,
            precheck.cuRateUpperBound,
            precheck.estimatedCuUpperBound,
            usageBeforeCu,
            burnRateBefore,
            JSON.stringify(baseline),
            nowIso,
            scheduledStopAt,
            budgetReservationId,
            "正在向服务端申请创建自建实例并核对规格。",
            nowIso,
          );

        recordPreSubmitCommitmentInTx(conn, {
          jobId: submitJobId,
          stepId: submitStepId,
          attemptId: `att_${runtimeId}`,
          projectId: input.projectId,
          requestKey,
          platform: "colab",
          submissionPhase: "outcome_unknown",
          resourceState: "active",
          remoteRef: sessionName,
          evidenceSummary: `已固化开机请求 ${requestKey}（会话 ${sessionName}，基线保护 ${baseline.length} 个外部实例）。`,
          updatedAt: nowIso,
        });
        this.db.bumpStateVersionInTx();
      });
    } catch (err) {
      const hubErr = err as HubError;
      return {
        action: "launch",
        ok: false,
        summary: this.getSummary(input.projectId, summaryOpts),
        precheck,
        duplicateNewPrevented: deduplicatedHit,
        message: hubErr.message,
        errorCode: hubErr.code ?? HUB_ERROR_CODES.IDEMPOTENCY_CONFLICT,
      };
    }

    // 7. Execute real 0.8.1 `new -s <aihub-daily-*> ...` ONCE (never retry a second `new`!)
    const newRes = await this.execSafe(executablePath, newArgs, this.provisionTimeoutMs);
    const timedOutOrFailed = newRes.timedOut || newRes.exitCode !== 0;
    let boundEndpoint =
      !timedOutOrFailed
        ? (ENDPOINT_RE.exec(stripAnsi(`${newRes.stdout}\n${newRes.stderr}`))?.[1] ?? null)
        : null;

    if (timedOutOrFailed) {
      this.db.runInTransaction((conn) => {
        conn
          .prepare(
            `UPDATE colab_daily_runtimes
             SET status = 'reconciling',
                 reconciled_count = reconciled_count + 1,
                 recovered_from_reason = 'timeout',
                 next_action = '创建请求超时或异常退出，正在核对服务端会话列表（绝不重复开机）。',
                 updated_at = ?
             WHERE runtime_id = ?`,
          )
          .run(this.clock().toISOString(), runtimeId);
        this.db.bumpStateVersionInTx();
      });
    }

    // 8. Query backend `sessions` to verify created instance, actual hardware & ownership
    const checkSessRes = await this.execSafe(executablePath, ["sessions"], this.controlTimeoutMs);
    const checkIso = this.clock().toISOString();

    if (checkSessRes.timedOut || checkSessRes.exitCode !== 0) {
      const msg = `创建${timedOutOrFailed ? "超时" : "后"}无法核对服务端会话列表，暂不确定 [${sessionName}] 是否已开机；严禁重复开机，已标记待确认释放。`;
      this.persistReleasePending({
        runtimeId,
        projectId: input.projectId,
        errorMessage: msg,
        nowIso: checkIso,
      });
      const row = this.getRowById(input.projectId, runtimeId)!;
      return {
        action: "launch",
        ok: false,
        summary: this.getSummary(input.projectId, summaryOpts),
        precheck,
        runtime: mapDailyRow(row, this.clock().getTime()),
        duplicateNewPrevented: timedOutOrFailed,
        message: msg,
        errorCode: HUB_ERROR_CODES.RELEASE_PENDING,
      };
    }

    const parsedAfter = parseColabSessionsOutput(checkSessRes.stdout);
    if (!parsedAfter.ok) {
      const msg = `服务端会话列表解析失败（${parsedAfter.reason}），无法核实 [${sessionName}] 状态；已标记待确认释放，禁止重复开机。`;
      this.persistReleasePending({
        runtimeId,
        projectId: input.projectId,
        errorMessage: msg,
        nowIso: checkIso,
      });
      const row = this.getRowById(input.projectId, runtimeId)!;
      return {
        action: "launch",
        ok: false,
        summary: this.getSummary(input.projectId, summaryOpts),
        precheck,
        runtime: mapDailyRow(row, this.clock().getTime()),
        message: msg,
        errorCode: HUB_ERROR_CODES.RELEASE_PENDING,
      };
    }

    const createdEntry = parsedAfter.data.find(
      (s) =>
        s.sessionName === sessionName ||
        (boundEndpoint !== null && s.endpoint === boundEndpoint),
    );

    if (!createdEntry) {
      const msg = timedOutOrFailed
        ? `创建请求${newRes.timedOut ? "超时" : "异常退出"}，已查服务端会话列表确认 [${sessionName}] 未创建（未重复开机，无遗留资源）。`
        : `服务端会话列表中未发现新建实例 [${sessionName}]，未进入运行状态。`;
      this.db.runInTransaction((conn) => {
        if (budgetReservationId) {
          this.budgetCoordinator?.releaseReservationInTx(conn, budgetReservationId, msg);
        }
        conn
          .prepare(
            `UPDATE colab_daily_runtimes
             SET status = 'not_created', last_error = ?, next_action = '确认未创建实例，可排查网络或配额后重新发起。', updated_at = ?
             WHERE runtime_id = ?`,
          )
          .run(sanitizeDisplayText(msg, 240), checkIso, runtimeId);
        transitionSubmissionLifecycleInTx(conn, {
          jobId: submitJobId,
          stepId: submitStepId,
          submissionPhase: "unsubmitted",
          resourceState: "none",
          remoteRef: null,
          evidenceSummary: msg,
          updatedAt: checkIso,
        });
        this.db.bumpStateVersionInTx();
      });
      const row = this.getRowById(input.projectId, runtimeId)!;
      return {
        action: "launch",
        ok: false,
        summary: this.getSummary(input.projectId, summaryOpts),
        precheck,
        runtime: mapDailyRow(row, this.clock().getTime()),
        duplicateNewPrevented: timedOutOrFailed,
        message: msg,
        errorCode: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
      };
    }

    boundEndpoint = createdEntry.endpoint;
    const actualHardware = createdEntry.hardware;
    const ownershipVerified =
      createdEntry.sessionName === sessionName &&
      !protectedEndpoints.has(createdEntry.endpoint) &&
      !protectedNames.has(createdEntry.sessionName);
    const hardwareMatched = doesActualHardwareMatch(hardware, actualHardware);

    let actualBurnRate: number | null = null;
    let rateWithinCap = true;
    const usageMidRes = await this.execSafe(executablePath, ["usage"], this.controlTimeoutMs);
    if (!usageMidRes.timedOut && usageMidRes.exitCode === 0) {
      const parsedMid = parseColabUsageOutput(usageMidRes.stdout);
      if (parsedMid.ok) {
        const deltaRate = Math.max(0, parsedMid.data.burnRateCuPerHour - burnRateBefore);
        actualBurnRate =
          deltaRate > 0 ? Number(deltaRate.toFixed(2)) : parsedMid.data.burnRateCuPerHour;
        const allowedRate = precheck.cuRateUpperBound * RATE_TOLERANCE_MULTIPLIER;
        const projectedCu = (actualBurnRate * durationMinutes) / 60;
        if (actualBurnRate > allowedRate || projectedCu > cuCap * RATE_TOLERANCE_MULTIPLIER) {
          rateWithinCap = false;
        }
      }
    }

    // 9. Post-launch safety check: hardware mismatch OR rate overrun OR ownership anomaly -> STOP ONLY our own session!
    if (!ownershipVerified || !hardwareMatched || !rateWithinCap) {
      const reasons: string[] = [];
      if (!hardwareMatched) {
        reasons.push(`硬件规格不符（申请 ${hardware.toUpperCase()}，服务端实际返回 ${actualHardware}）`);
      }
      if (!rateWithinCap) {
        reasons.push(`费率超出上限（实测 ${actualBurnRate ?? "未知"} CU/h，允许上界 ${precheck.cuRateUpperBound} CU/h）`);
      }
      if (!ownershipVerified) {
        reasons.push("实例归属核对未通过");
      }

      let stopConfirmed = false;
      let stopCount = 0;
      let usageAfterCu: number | null = null;
      let preservedCount = 0;

      if (ownershipVerified && !protectedEndpoints.has(boundEndpoint)) {
        stopCount = 1;
        await this.execSafe(
          executablePath,
          buildDailyColabStopArgs(sessionName),
          this.stopTimeoutMs,
        );
        const [recheckRes, usageAfterRes] = await Promise.all([
          this.execSafe(executablePath, ["sessions"], this.controlTimeoutMs),
          this.execSafe(executablePath, ["usage"], this.controlTimeoutMs),
        ]);
        if (!usageAfterRes.timedOut && usageAfterRes.exitCode === 0) {
          const parsedAfterUsage = parseColabUsageOutput(usageAfterRes.stdout);
          if (parsedAfterUsage.ok) usageAfterCu = parsedAfterUsage.data.totalCu;
        }
        if (!recheckRes.timedOut && recheckRes.exitCode === 0) {
          const parsedRecheck = parseColabSessionsOutput(recheckRes.stdout);
          if (parsedRecheck.ok) {
            const stillThere = parsedRecheck.data.find(
              (s) => s.sessionName === sessionName || s.endpoint === boundEndpoint,
            );
            stopConfirmed = !stillThere;
            const remainingEps = new Set(parsedRecheck.data.map((s) => s.endpoint));
            preservedCount = baseline.filter((b) => remainingEps.has(b.endpoint)).length;
          }
        }
      }

      const doneIso = this.clock().toISOString();
      if (stopConfirmed) {
        const msg = `${reasons.join("；")}。已立即停止本次自建实例 [${sessionName}] 并复查确认释放（保留外部实例 ${preservedCount}/${baseline.length} 个）。`;
        const currentRow = this.getRowById(input.projectId, runtimeId);
        this.db.runInTransaction((conn) => {
          if (budgetReservationId && currentRow) {
            const settled = this.computeSettledUnitsForDailyRow(
              { ...currentRow, actual_burn_rate_cu_per_hour: actualBurnRate },
              usageAfterCu,
              doneIso,
            );
            this.budgetCoordinator?.settleReservationInTx(conn, budgetReservationId, settled, msg);
          }
          conn
            .prepare(
              `UPDATE colab_daily_runtimes
               SET status = 'failed_mismatch_stopped',
                   server_endpoint = ?, actual_hardware = ?, actual_burn_rate_cu_per_hour = ?,
                   usage_after_cu = ?, hardware_matched = ?, rate_within_cap = ?,
                   ownership_verified = ?, release_confirmed = 1,
                   stop_command_count = ?, released_at = ?, last_error = ?,
                   next_action = '自建实例已安全停止且未触碰外部实例，请核对硬件规格或费率后重试。',
                   updated_at = ?
               WHERE runtime_id = ?`,
            )
            .run(
              boundEndpoint,
              actualHardware,
              actualBurnRate,
              usageAfterCu,
              hardwareMatched ? 1 : 0,
              rateWithinCap ? 1 : 0,
              ownershipVerified ? 1 : 0,
              stopCount,
              doneIso,
              sanitizeDisplayText(msg, 240),
              doneIso,
              runtimeId,
            );
          transitionSubmissionLifecycleInTx(conn, {
            jobId: submitJobId,
            stepId: submitStepId,
            submissionPhase: "saved",
            resourceState: "released_verified",
            remoteRef: boundEndpoint,
            evidenceSummary: msg,
            updatedAt: doneIso,
          });
          this.db.bumpStateVersionInTx();
        });
        const row = this.getRowById(input.projectId, runtimeId)!;
        return {
          action: "launch",
          ok: false,
          summary: this.getSummary(input.projectId, summaryOpts),
          precheck,
          runtime: mapDailyRow(row, this.clock().getTime()),
          message: msg,
          errorCode: HUB_ERROR_CODES.POLICY_CONFLICT,
        };
      }

      const pendingMsg = `${reasons.join("；")}。自动停止自建实例 [${sessionName}] 后未能在服务端确认已释放，已保持待确认释放告警。`;
      this.db.runInTransaction((conn) => {
        conn
          .prepare(
            `UPDATE colab_daily_runtimes
             SET server_endpoint = ?, actual_hardware = ?, actual_burn_rate_cu_per_hour = ?,
                 hardware_matched = ?, rate_within_cap = ?, ownership_verified = ?,
                 stop_command_count = ?, updated_at = ?
             WHERE runtime_id = ?`,
          )
          .run(
            boundEndpoint,
            actualHardware,
            actualBurnRate,
            hardwareMatched ? 1 : 0,
            rateWithinCap ? 1 : 0,
            ownershipVerified ? 1 : 0,
            stopCount,
            doneIso,
            runtimeId,
          );
        this.db.bumpStateVersionInTx();
      });
      this.persistReleasePending({
        runtimeId,
        projectId: input.projectId,
        errorMessage: pendingMsg,
        usageAfterCu,
        nowIso: doneIso,
      });
      const row = this.getRowById(input.projectId, runtimeId)!;
      return {
        action: "launch",
        ok: false,
        summary: this.getSummary(input.projectId, summaryOpts),
        precheck,
        runtime: mapDailyRow(row, this.clock().getTime()),
        message: pendingMsg,
        errorCode: HUB_ERROR_CODES.RELEASE_PENDING,
      };
    }

    // 10. Verified active runtime! Persist and register in `ColabRuntimeLedger`.
    const activeIso = this.clock().toISOString();
    const okMsg = timedOutOrFailed
      ? `创建请求曾超时或中断，已先查服务端会话列表找回原自建实例 [${sessionName}]（${boundEndpoint} · ${actualHardware}），未重复开机。`
      : `已启动日常自建实例 [${sessionName}]（${boundEndpoint} · ${actualHardware}），计划最长运行 ${durationMinutes} 分钟（含 ${reclaimMarginMinutes} 分钟回收余量）。`;

    this.db.runInTransaction((conn) => {
      conn
        .prepare(
          `UPDATE colab_daily_runtimes
           SET status = 'active',
               server_endpoint = ?, actual_hardware = ?, actual_burn_rate_cu_per_hour = ?,
               hardware_matched = 1, rate_within_cap = 1, ownership_verified = 1,
               release_confirmed = 0, last_error = NULL,
               next_action = '可在右栏继续操作，或随时提前释放；到期后须复查服务端确认释放。',
               updated_at = ?
           WHERE runtime_id = ?`,
        )
        .run(boundEndpoint, actualHardware, actualBurnRate, activeIso, runtimeId);

      transitionSubmissionLifecycleInTx(conn, {
        jobId: submitJobId,
        stepId: submitStepId,
        submissionPhase: "accepted",
        resourceState: "active",
        remoteRef: boundEndpoint,
        evidenceSummary: okMsg,
        updatedAt: activeIso,
      });
      this.db.bumpStateVersionInTx();
    });

    this.runtimeLedger.recordRuntimePreProvision({
      runtimeId,
      sessionName,
      projectId: input.projectId,
      jobId: submitJobId,
      stepId: submitStepId,
      attemptId: `att_${runtimeId}`,
      accountAlias,
      hardware: actualHardware,
      reservedCuMinor: Math.round(precheck.estimatedCuUpperBound * 100),
      nowIso,
    });
    this.runtimeLedger.bindRuntimeEndpoint({
      runtimeId,
      endpoint: boundEndpoint,
      status: "active",
      phase: "provision",
      nowIso: activeIso,
    });

    const row = this.getRowById(input.projectId, runtimeId)!;
    return {
      action: "launch",
      ok: true,
      summary: this.getSummary(input.projectId, summaryOpts),
      precheck,
      runtime: mapDailyRow(row, this.clock().getTime()),
      duplicateNewPrevented: timedOutOrFailed,
      message: okMsg,
    };
  }

  private persistReleasePending(params: {
    runtimeId: string;
    projectId: string;
    errorMessage: string;
    usageAfterCu?: number | null;
    nowIso: string;
  }): void {
    const safeMsg = sanitizeDisplayText(params.errorMessage, 260);
    this.db.runInTransaction((conn) => {
      conn
        .prepare(
          `UPDATE colab_daily_runtimes
           SET status = 'release_pending',
               release_confirmed = 0,
               usage_after_cu = COALESCE(?, usage_after_cu),
               last_error = ?,
               next_action = '请点击「复查服务端释放状态」确认释放；未确认前告警持续保留。',
               updated_at = ?
           WHERE runtime_id = ?`,
        )
        .run(params.usageAfterCu ?? null, safeMsg, params.nowIso, params.runtimeId);

      const row = conn
        .prepare("SELECT server_endpoint, session_name, budget_reservation_id FROM colab_daily_runtimes WHERE runtime_id = ?")
        .get(params.runtimeId) as
        | { server_endpoint: string | null; session_name: string; budget_reservation_id: string | null }
        | undefined;

      transitionSubmissionLifecycleInTx(conn, {
        jobId: `daily_${params.runtimeId}`,
        stepId: "daily_runtime",
        submissionPhase: "outcome_unknown",
        resourceState: "release_pending",
        remoteRef: row?.server_endpoint ?? row?.session_name ?? null,
        evidenceSummary: safeMsg,
        updatedAt: params.nowIso,
      });
      this.db.bumpStateVersionInTx();
    });
    const pendingRow = this.getRowById(params.projectId, params.runtimeId);
    if (pendingRow?.budget_reservation_id) {
      this.budgetCoordinator?.markPendingReconcile(pendingRow.budget_reservation_id, safeMsg);
    }

    const updatedRow = this.getRowById(params.projectId, params.runtimeId);
    if (updatedRow) {
      this.registerLedgerReleasePending({
        row: updatedRow,
        errorMessage: safeMsg,
        usageAfterCu: params.usageAfterCu,
        nowIso: params.nowIso,
      });
    }
  }

  /**
   * Step 3: Recovers daily runtime state on timeout, host exit, sleep jump, disconnect, or reopen.
   * Queries backend `sessions` FIRST and strictly executes ZERO `new` calls!
   */
  async reconcileDailyRuntimeOnRecovery(
    input: DailyReconcileInput,
  ): Promise<ColabDailyRuntimeOperationResult> {
    const reason: ColabDailyRecoveryReason = input.reason ?? "reopen";
    const summaryOpts = { legacyWindowsBooleanFlag: input.legacyWindowsBooleanFlag };
    const candidates: StoredDailyRuntimeRow[] = input.runtimeId
      ? (() => {
          const r = this.getRowById(input.projectId, input.runtimeId);
          return r ? [r] : [];
        })()
      : input.requestKey
        ? (() => {
            const r = this.getRowByRequestKey(input.projectId, input.requestKey);
            return r ? [r] : [];
          })()
        : this.listRowsForProject(input.projectId, 20).filter((r) =>
            r.status === "creating" ||
            r.status === "active" ||
            r.status === "reconciling" ||
            r.status === "due_for_release" ||
            r.status === "stopping" ||
            r.status === "release_pending",
          );

    if (candidates.length === 0) {
      return {
        action: "reconcile",
        ok: true,
        summary: this.getSummary(input.projectId, summaryOpts),
        reconciledRuntimes: [],
        duplicateNewPrevented: true,
        message: "当前没有需要核对找回的日常实例。",
      };
    }

    const located = await this.runner.locate();
    if (!located.found) {
      return {
        action: "reconcile",
        ok: false,
        summary: this.getSummary(input.projectId, summaryOpts),
        reconciledRuntimes: candidates.map((c) => mapDailyRow(c, this.clock().getTime())),
        duplicateNewPrevented: true,
        message: "暂未定位到命令行工具，保留现有待核对状态且未重复开机。",
        errorCode: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
      };
    }

    const sessRes = await this.execSafe(located.executablePath, ["sessions"], this.controlTimeoutMs);
    const now = this.clock();
    const nowIso = now.toISOString();
    const nowMs = now.getTime();

    if (sessRes.timedOut || sessRes.exitCode !== 0) {
      for (const row of candidates) {
        this.persistReleasePending({
          runtimeId: row.runtime_id,
          projectId: input.projectId,
          errorMessage: `恢复核对（${reason}）期间无法读取服务端会话列表，保留待确认释放告警且未重复开机。`,
          nowIso,
        });
      }
      const updated = candidates.map((c) =>
        mapDailyRow(this.getRowById(input.projectId, c.runtime_id)!, nowMs),
      );
      return {
        action: "reconcile",
        ok: false,
        summary: this.getSummary(input.projectId, summaryOpts),
        runtime: updated[0] ?? null,
        reconciledRuntimes: updated,
        duplicateNewPrevented: true,
        message: "暂时无法读取服务端会话列表，已保留原记录与待确认释放告警，绝不重复开机。",
        errorCode: HUB_ERROR_CODES.RELEASE_PENDING,
      };
    }

    const parsed = parseColabSessionsOutput(sessRes.stdout);
    if (!parsed.ok) {
      for (const row of candidates) {
        this.persistReleasePending({
          runtimeId: row.runtime_id,
          projectId: input.projectId,
          errorMessage: `恢复核对（${reason}）时服务端会话输出解析失败，保持待确认释放告警且未重复开机。`,
          nowIso,
        });
      }
      const updated = candidates.map((c) =>
        mapDailyRow(this.getRowById(input.projectId, c.runtime_id)!, nowMs),
      );
      return {
        action: "reconcile",
        ok: false,
        summary: this.getSummary(input.projectId, summaryOpts),
        runtime: updated[0] ?? null,
        reconciledRuntimes: updated,
        duplicateNewPrevented: true,
        message: `服务端会话输出无法解析（${parsed.reason}），已保留待确认释放告警且未重复开机。`,
        errorCode: HUB_ERROR_CODES.RELEASE_PENDING,
      };
    }

    const reconciledViews: ColabDailyRuntimeView[] = [];
    for (const row of candidates) {
      const matched = parsed.data.find(
        (s) =>
          s.sessionName === row.session_name ||
          (row.server_endpoint !== null && s.endpoint === row.server_endpoint),
      );
      const baseline = safeJsonParse<ColabSupervisedVerifySessionBaselineEntry[]>(
        row.pre_launch_baseline_json,
        [],
      );
      const stopMs = Date.parse(row.scheduled_stop_at);
      const isDue = Number.isFinite(stopMs) && nowMs >= stopMs;

      if (matched) {
        const nextStatus: ColabDailyRuntimeStatus =
          row.status === "release_pending"
            ? "release_pending"
            : isDue
              ? "due_for_release"
              : "active";
        const note =
          nextStatus === "release_pending"
            ? `对账确认原自建实例 [${row.session_name}]（${matched.endpoint}）仍在运行，请立即执行释放并复查。`
            : nextStatus === "due_for_release"
              ? `已找回原自建实例 [${row.session_name}]（${matched.endpoint}），已超过计划时长，请立即回收释放。`
              : `已通过服务端会话列表找回原自建实例 [${row.session_name}]（${matched.endpoint} · ${matched.hardware}），未重复开机；无人值守长任务仍保持禁用。`;

        this.db.runInTransaction((conn) => {
          conn
            .prepare(
              `UPDATE colab_daily_runtimes
               SET status = ?,
                   server_endpoint = ?,
                   actual_hardware = ?,
                   ownership_verified = 1,
                   recovered_from_reason = ?,
                   reconciled_count = reconciled_count + 1,
                   next_action = ?,
                   updated_at = ?
               WHERE runtime_id = ?`,
            )
            .run(
              nextStatus,
              matched.endpoint,
              matched.hardware,
              reason,
              sanitizeDisplayText(note, 240),
              nowIso,
              row.runtime_id,
            );
          transitionSubmissionLifecycleInTx(conn, {
            jobId: `daily_${row.runtime_id}`,
            stepId: "daily_runtime",
            submissionPhase: nextStatus === "release_pending" ? "outcome_unknown" : "accepted",
            resourceState: nextStatus === "release_pending" ? "release_pending" : "active",
            remoteRef: matched.endpoint,
            evidenceSummary: note,
            updatedAt: nowIso,
          });
          this.db.bumpStateVersionInTx();
        });
      } else {
        const wasPreCreate = row.status === "creating" || row.status === "reconciling";
        const finalStatus: ColabDailyRuntimeStatus = wasPreCreate
          ? "not_created"
          : "released_verified";
        const note = wasPreCreate
          ? `对账服务端会话列表确认 [${row.session_name}] 未创建（无遗留资源，未重复开机）。`
          : `复查服务端会话列表确认原自建实例 [${row.session_name}] 已彻底释放。`;

        this.db.runInTransaction((conn) => {
          if (row.budget_reservation_id) {
            if (finalStatus === "not_created") {
              this.budgetCoordinator?.releaseReservationInTx(conn, row.budget_reservation_id, note);
            } else {
              const settled = this.computeSettledUnitsForDailyRow(row, row.usage_after_cu, nowIso);
              this.budgetCoordinator?.settleReservationInTx(conn, row.budget_reservation_id, settled, note);
            }
          }
          conn
            .prepare(
              `UPDATE colab_daily_runtimes
               SET status = ?,
                   release_confirmed = ?,
                   recovered_from_reason = ?,
                   reconciled_count = reconciled_count + 1,
                   released_at = ?,
                   last_error = NULL,
                   next_action = ?,
                   updated_at = ?
               WHERE runtime_id = ?`,
            )
            .run(
              finalStatus,
              finalStatus === "released_verified" ? 1 : 0,
              reason,
              finalStatus === "released_verified" ? nowIso : null,
              note,
              nowIso,
              row.runtime_id,
            );
          transitionSubmissionLifecycleInTx(conn, {
            jobId: `daily_${row.runtime_id}`,
            stepId: "daily_runtime",
            submissionPhase: finalStatus === "not_created" ? "unsubmitted" : "saved",
            resourceState: finalStatus === "not_created" ? "none" : "released_verified",
            remoteRef: row.server_endpoint ?? row.session_name,
            evidenceSummary: note,
            updatedAt: nowIso,
          });
          this.db.bumpStateVersionInTx();
        });

        if (finalStatus === "released_verified") {
          const afterEps = new Set(parsed.data.map((s) => s.endpoint));
          const preserved = baseline.filter((b) => afterEps.has(b.endpoint)).length;
          this.markLedgerReleasedIfPresent({
            row,
            summary: note,
            usageAfterCu: row.usage_after_cu,
            unrelatedCount: preserved,
            nowIso,
          });
        }
      }
      reconciledViews.push(mapDailyRow(this.getRowById(input.projectId, row.runtime_id)!, nowMs));
    }

    const anyPending = reconciledViews.some((r) => r.status === "release_pending");
    return {
      action: "reconcile",
      ok: !anyPending,
      summary: this.getSummary(input.projectId, summaryOpts),
      runtime: reconciledViews[0] ?? null,
      reconciledRuntimes: reconciledViews,
      duplicateNewPrevented: true,
      message: anyPending
        ? "已先查服务端会话列表对账（未重复开机），但仍有实例尚未确认释放，告警继续保留。"
        : `已完成恢复对账（共 ${reconciledViews.length} 项），全程未重复开机。`,
      ...(anyPending ? { errorCode: HUB_ERROR_CODES.RELEASE_PENDING } : {}),
    };
  }

  /**
   * Step 4: Manual early release or scheduled due release with mandatory backend `sessions` confirmation.
   * Early release requires explicit `acknowledgeUnsavedFiles: true`!
   * Strictly refuses touching any non-`hub_owned` or baseline external session.
   */
  async requestEarlyOrDueRelease(
    input: DailyReleaseInput,
  ): Promise<ColabDailyRuntimeOperationResult> {
    const summaryOpts = { legacyWindowsBooleanFlag: input.legacyWindowsBooleanFlag };
    const row = this.getRowById(input.projectId, input.runtimeId);
    if (!row || row.ownership !== "hub_owned") {
      return {
        action: "release",
        ok: false,
        summary: this.getSummary(input.projectId, summaryOpts),
        message: "未找到属于当前项目的已核实自建实例，已拒绝释放以防误停外部实例。",
        errorCode: HUB_ERROR_CODES.POLICY_CONFLICT,
      };
    }

    if (row.status === "released_verified" || row.status === "failed_mismatch_stopped") {
      return {
        action: "release",
        ok: true,
        summary: this.getSummary(input.projectId, summaryOpts),
        runtime: mapDailyRow(row, this.clock().getTime()),
        message: `实例 [${row.session_name}] 已确认释放。`,
      };
    }

    // Explicit unsaved-file loss warning gate before early manual stop!
    if (input.trigger === "early" && !input.acknowledgeUnsavedFiles) {
      return {
        action: "release",
        ok: false,
        requiresUnsavedAck: true,
        summary: this.getSummary(input.projectId, summaryOpts),
        runtime: mapDailyRow(row, this.clock().getTime()),
        message: UNSAVED_FILES_WARNING_TEXT,
        errorCode: HUB_ERROR_CODES.AUTH_REQUIRED,
      };
    }

    const safeSession = validateHubColabSessionName(row.session_name);
    const baseline = safeJsonParse<ColabSupervisedVerifySessionBaselineEntry[]>(
      row.pre_launch_baseline_json,
      [],
    );
    const protectedEndpoints = new Set(baseline.map((b) => b.endpoint));
    if (row.server_endpoint && protectedEndpoints.has(row.server_endpoint)) {
      return {
        action: "release",
        ok: false,
        summary: this.getSummary(input.projectId, summaryOpts),
        runtime: mapDailyRow(row, this.clock().getTime()),
        message: "安全拦截：目标端点属于开机前受保护的外部实例基线，严禁停止。",
        errorCode: HUB_ERROR_CODES.POLICY_CONFLICT,
      };
    }

    const located = await this.runner.locate();
    const nowIso = this.clock().toISOString();
    if (!located.found) {
      const msg = `无法定位命令行工具，未能向服务端核实 [${safeSession}] 是否已释放，保持待确认释放告警。`;
      this.persistReleasePending({
        runtimeId: row.runtime_id,
        projectId: input.projectId,
        errorMessage: msg,
        nowIso,
      });
      const updated = this.getRowById(input.projectId, row.runtime_id)!;
      return {
        action: "release",
        ok: false,
        summary: this.getSummary(input.projectId, summaryOpts),
        runtime: mapDailyRow(updated, this.clock().getTime()),
        message: msg,
        errorCode: HUB_ERROR_CODES.RELEASE_PENDING,
      };
    }

    let stopCount = Number(row.stop_command_count);
    let stopFailedNote: string | null = null;

    if (input.trigger !== "verify_only") {
      stopCount += 1;
      this.db.runInTransaction((conn) => {
        conn
          .prepare(
            "UPDATE colab_daily_runtimes SET status = 'stopping', stop_command_count = ?, updated_at = ? WHERE runtime_id = ?",
          )
          .run(stopCount, nowIso, row.runtime_id);
        this.db.bumpStateVersionInTx();
      });

      const stopRes = await this.execSafe(
        located.executablePath,
        buildDailyColabStopArgs(safeSession),
        this.stopTimeoutMs,
      );
      if (stopRes.timedOut || stopRes.exitCode !== 0) {
        stopFailedNote = stopRes.timedOut
          ? "停止命令超时"
          : `停止命令异常退出（码 ${stopRes.exitCode ?? "unknown"}）`;
      }
    }

    // MANDATORY backend `sessions` verification before ever marking released!
    const [verifyRes, usageAfterRes] = await Promise.all([
      this.execSafe(located.executablePath, ["sessions"], this.controlTimeoutMs),
      this.execSafe(located.executablePath, ["usage"], this.controlTimeoutMs),
    ]);
    const doneIso = this.clock().toISOString();

    let usageAfterCu: number | null = row.usage_after_cu;
    if (!usageAfterRes.timedOut && usageAfterRes.exitCode === 0) {
      const parsedUsage = parseColabUsageOutput(usageAfterRes.stdout);
      if (parsedUsage.ok) usageAfterCu = parsedUsage.data.totalCu;
    }

    if (verifyRes.timedOut || verifyRes.exitCode !== 0) {
      const msg = `${stopFailedNote ? `${stopFailedNote}，且` : ""}复查服务端会话列表失败，无法确认 [${safeSession}] 已释放，保持待确认释放告警。`;
      this.persistReleasePending({
        runtimeId: row.runtime_id,
        projectId: input.projectId,
        errorMessage: msg,
        usageAfterCu,
        nowIso: doneIso,
      });
      const updated = this.getRowById(input.projectId, row.runtime_id)!;
      return {
        action: "release",
        ok: false,
        summary: this.getSummary(input.projectId, summaryOpts),
        runtime: mapDailyRow(updated, this.clock().getTime()),
        message: msg,
        errorCode: HUB_ERROR_CODES.RELEASE_PENDING,
      };
    }

    const parsedVerify = parseColabSessionsOutput(verifyRes.stdout);
    if (!parsedVerify.ok) {
      const msg = `复查服务端会话列表时输出无法解析（${parsedVerify.reason}），无法确认 [${safeSession}] 已释放，保持待确认释放告警。`;
      this.persistReleasePending({
        runtimeId: row.runtime_id,
        projectId: input.projectId,
        errorMessage: msg,
        usageAfterCu,
        nowIso: doneIso,
      });
      const updated = this.getRowById(input.projectId, row.runtime_id)!;
      return {
        action: "release",
        ok: false,
        summary: this.getSummary(input.projectId, summaryOpts),
        runtime: mapDailyRow(updated, this.clock().getTime()),
        message: msg,
        errorCode: HUB_ERROR_CODES.RELEASE_PENDING,
      };
    }

    const stillAlive = parsedVerify.data.find(
      (s) =>
        s.sessionName === safeSession ||
        (row.server_endpoint !== null && s.endpoint === row.server_endpoint),
    );
    if (stillAlive) {
      const msg = `${stopFailedNote ? `${stopFailedNote}，` : ""}服务端会话列表仍显示自建实例 [${safeSession}]（${stillAlive.endpoint}）处于活动状态，保持待确认释放告警。`;
      this.persistReleasePending({
        runtimeId: row.runtime_id,
        projectId: input.projectId,
        errorMessage: msg,
        usageAfterCu,
        nowIso: doneIso,
      });
      const updated = this.getRowById(input.projectId, row.runtime_id)!;
      return {
        action: "release",
        ok: false,
        summary: this.getSummary(input.projectId, summaryOpts),
        runtime: mapDailyRow(updated, this.clock().getTime()),
        message: msg,
        errorCode: HUB_ERROR_CODES.RELEASE_PENDING,
      };
    }

    // Confirmed absent from backend `sessions` -> update to `released_verified`!
    const afterEps = new Set(parsedVerify.data.map((s) => s.endpoint));
    const preservedCount = baseline.filter((b) => afterEps.has(b.endpoint)).length;
    const okMsg =
      input.trigger === "due"
        ? `实例 [${safeSession}] 已到期自动回收，并经服务端会话列表复查确认释放（保留外部实例 ${preservedCount}/${baseline.length} 个）。`
        : `已提前释放自建实例 [${safeSession}]，并经服务端会话列表复查确认释放（保留外部实例 ${preservedCount}/${baseline.length} 个）。`;

    this.db.runInTransaction((conn) => {
      if (row.budget_reservation_id) {
        const settled = this.computeSettledUnitsForDailyRow(row, usageAfterCu, doneIso);
        this.budgetCoordinator?.settleReservationInTx(conn, row.budget_reservation_id, settled, okMsg);
      }
      conn
        .prepare(
          `UPDATE colab_daily_runtimes
           SET status = 'released_verified',
               release_confirmed = 1,
               usage_after_cu = ?,
               stop_command_count = ?,
               released_at = ?,
               last_error = NULL,
               next_action = '已在服务端确认释放。',
               updated_at = ?
           WHERE runtime_id = ?`,
        )
        .run(usageAfterCu, stopCount, doneIso, doneIso, row.runtime_id);

      transitionSubmissionLifecycleInTx(conn, {
        jobId: `daily_${row.runtime_id}`,
        stepId: "daily_runtime",
        submissionPhase: "saved",
        resourceState: "released_verified",
        remoteRef: row.server_endpoint ?? safeSession,
        evidenceSummary: okMsg,
        updatedAt: doneIso,
      });
      this.db.bumpStateVersionInTx();
    });

    this.markLedgerReleasedIfPresent({
      row,
      summary: okMsg,
      usageAfterCu,
      unrelatedCount: preservedCount,
      nowIso: doneIso,
    });

    const updated = this.getRowById(input.projectId, row.runtime_id)!;
    return {
      action: "release",
      ok: true,
      summary: this.getSummary(input.projectId, summaryOpts),
      runtime: mapDailyRow(updated, this.clock().getTime()),
      message: okMsg,
    };
  }

  /**
   * Scans active daily runtimes whose scheduled duration has elapsed and triggers due release
   * with mandatory backend `sessions` confirmation.
   */
  async tickScheduledReclaims(
    projectId: string,
    callerRole: "panel" | "agent" = "agent",
    legacyWindowsBooleanFlag = false,
  ): Promise<ColabDailyRuntimeOperationResult> {
    const nowMs = this.clock().getTime();
    const dueRows = this.listRowsForProject(projectId, 20).filter((r) => {
      if (r.status !== "active" && r.status !== "due_for_release") return false;
      const stopMs = Date.parse(r.scheduled_stop_at);
      return Number.isFinite(stopMs) && nowMs >= stopMs;
    });

    const released: ColabDailyRuntimeView[] = [];
    let anyPending = false;
    for (const row of dueRows) {
      const res = await this.requestEarlyOrDueRelease({
        projectId,
        runtimeId: row.runtime_id,
        trigger: "due",
        callerRole,
        legacyWindowsBooleanFlag,
      });
      if (res.runtime) released.push(res.runtime);
      if (!res.ok) anyPending = true;
    }

    return {
      action: "tick_due",
      ok: !anyPending,
      summary: this.getSummary(projectId, { legacyWindowsBooleanFlag }),
      releasedRuntimes: released,
      message:
        dueRows.length === 0
          ? "当前暂无到期的日常自建实例。"
          : anyPending
            ? `已处理 ${dueRows.length} 台到期实例，但部分尚未在服务端确认释放，已保留待确认释放告警。`
            : `已将 ${dueRows.length} 台到期实例全部回收并经服务端确认释放。`,
      ...(anyPending ? { errorCode: HUB_ERROR_CODES.RELEASE_PENDING } : {}),
    };
  }
}

function unrelatedSafeCount(value: number): number {
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}
