import {
  DEFAULT_COLAB_MIN_RECLAIM_MARGIN_MINUTES,
  formatMinorUnits,
  toEstimateMinorCeil,
  UNIT_SCALES,
  type PolicyEngine,
} from "../../policy/index.js";
import {
  COLAB_STANDALONE_STATUS_LABELS,
  HUB_ERROR_CODES,
  sanitizeDisplayText,
  type ColabHardware,
  type ColabHardwareAvailabilityOption,
  type ColabReleaseEvidenceView,
  type ColabStandaloneRuntimeStatus,
  type ColabStandaloneRuntimeView,
} from "../../shared/index.js";
import type { HubDatabase } from "../../storage/index.js";
import type {
  RemoteAttemptLookupContext,
  RemoteAttemptLookupResult,
  RuntimeStopContext,
  RuntimeStopResult,
  StepActualCostItem,
  StepCancelContext,
  StepCancelResult,
  StepExecutionContext,
  StepExecutionDriver,
  StepExecutionOutcome,
  StepLiveQuote,
  StepQuoteContext,
} from "../../worker/types.js";
import { COLAB_OFFICIAL_URL } from "./adapter.js";
import { ProcessColabExecRunner } from "./exec-runner.js";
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
import {
  ColabRuntimeLedger,
  buildDefaultManualVerifySteps,
} from "./runtime-ledger.js";
import {
  derivePolicyBindableAccountAlias,
  isColabAccountAliasConsistent,
} from "./short-job-driver.js";
import { ColabStartEligibilityEvaluator } from "./start-eligibility.js";
import type { ColabAuthMode, ColabCliExecResult, ColabCliRunner, ColabParsedUsage } from "./types.js";

const DEFAULT_CONTROL_TIMEOUT_MS = 15_000;
const DEFAULT_PROVISION_TIMEOUT_MS = 60_000;
const DEFAULT_STOP_TIMEOUT_MS = 20_000;
const ENDPOINT_FROM_NEW_RE = /\b(m-s-[A-Za-z0-9_-]{3,64})\b/;

// V10 (#30): Conservative CU/h upper bounds per hardware option (never silently fall back V100 -> A100).
export const COLAB_HARDWARE_CATALOG: readonly Omit<
  ColabHardwareAvailabilityOption,
  "available" | "reason"
>[] = [
  {
    hardware: "cpu",
    label: "CPU",
    cliSupported: true,
    highMemSupported: true,
    defaultCuRateUpperBound: 0.07,
    highMemCuRateUpperBound: 0.14,
  },
  {
    hardware: "t4",
    label: "T4 GPU",
    cliSupported: true,
    highMemSupported: true,
    defaultCuRateUpperBound: 1.96,
    highMemCuRateUpperBound: 2.6,
  },
  {
    hardware: "l4",
    label: "L4 GPU",
    cliSupported: true,
    highMemSupported: false,
    defaultCuRateUpperBound: 4.0,
    highMemCuRateUpperBound: null,
  },
  {
    hardware: "a100",
    label: "A100 GPU",
    cliSupported: true,
    highMemSupported: true,
    defaultCuRateUpperBound: 13.0,
    highMemCuRateUpperBound: 16.0,
  },
  {
    hardware: "v100",
    label: "V100 GPU",
    cliSupported: false,
    highMemSupported: false,
    defaultCuRateUpperBound: null,
    highMemCuRateUpperBound: null,
  },
  {
    hardware: "tpu",
    label: "TPU (v6e1)",
    cliSupported: true,
    highMemSupported: false,
    defaultCuRateUpperBound: 5.0,
    highMemCuRateUpperBound: null,
  },
] as const;

export function getDefaultColabCuRateUpperBound(
  hardware: ColabHardware | undefined,
  highMem = false,
): number | null {
  if (!hardware) return null;
  const entry = COLAB_HARDWARE_CATALOG.find((c) => c.hardware === hardware);
  if (!entry || !entry.cliSupported) return null;
  if (highMem) {
    return entry.highMemSupported ? entry.highMemCuRateUpperBound : null;
  }
  return entry.defaultCuRateUpperBound;
}

export function listColabHardwareOptions(params: {
  allowedHardware?: readonly ColabHardware[];
  windowsExecutionVerified: boolean;
  /** Issue #81 Stage 02: unified eligibility decision overrides legacy boolean when supplied. */
  eligibilityReady?: boolean;
  eligibilityReason?: string | null;
  targetPlatform?: NodeJS.Platform;
}): ColabHardwareAvailabilityOption[] {
  const allowed = params.allowedHardware ?? [];
  const blockedByEligibility =
    params.eligibilityReady !== undefined
      ? !params.eligibilityReady
      : (params.targetPlatform ?? process.platform) === "win32" && !params.windowsExecutionVerified;

  return COLAB_HARDWARE_CATALOG.map((item) => {
    if (!item.cliSupported) {
      return {
        ...item,
        available: false,
        reason: "当前 google-colab-cli 不支持该硬件参数，已禁用以防静默回退至 A100。",
      };
    }
    if (blockedByEligibility) {
      return {
        ...item,
        available: false,
        reason:
          params.eligibilityReason ??
          "尚未完成受监督首次开停验证并取得有效证据（仅允许预估用量）。",
      };
    }
    if (allowed.length > 0 && !allowed.includes(item.hardware)) {
      return {
        ...item,
        available: false,
        reason: "不在当前授权硬件白名单（allowedHardware）内。",
      };
    }
    return {
      ...item,
      available: true,
      reason: item.highMemSupported ? "可用（支持高内存选项）" : "可用（标准内存）",
    };
  });
}

export interface StoredColabStandaloneRuntimeRow {
  runtime_id: string;
  session_name: string;
  endpoint: string | null;
  project_id: string;
  job_id: string | null;
  step_id: string | null;
  attempt_id: string | null;
  account_alias: string;
  hardware: string;
  high_mem: number;
  ownership: "hub_owned";
  status: ColabStandaloneRuntimeStatus;
  max_duration_minutes: number;
  reclaim_margin_minutes: number;
  cu_rate_upper_bound: number;
  reserved_cu_minor: number;
  started_at: string;
  scheduled_stop_at: string;
  linked_job_ids_json: string;
  release_evidence_json: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * V10 (#30): Idempotent schema bootstrap for standalone script-less Colab runtimes.
 * Uses `CREATE TABLE IF NOT EXISTS` outside `src/storage/migrations.ts` to keep schema at v5.
 */
export function ensureColabStandaloneRuntimeSchema(db: HubDatabase): void {
  const conn = db.getConnection();
  conn.exec(`
    CREATE TABLE IF NOT EXISTS colab_standalone_runtimes (
      runtime_id TEXT PRIMARY KEY,
      session_name TEXT NOT NULL UNIQUE,
      endpoint TEXT NULL,
      project_id TEXT NOT NULL,
      job_id TEXT NULL,
      step_id TEXT NULL,
      attempt_id TEXT NULL,
      account_alias TEXT NOT NULL,
      hardware TEXT NOT NULL,
      high_mem INTEGER NOT NULL DEFAULT 0,
      ownership TEXT NOT NULL DEFAULT 'hub_owned',
      status TEXT NOT NULL,
      max_duration_minutes INTEGER NOT NULL,
      reclaim_margin_minutes INTEGER NOT NULL,
      cu_rate_upper_bound REAL NOT NULL,
      reserved_cu_minor INTEGER NOT NULL DEFAULT 0,
      started_at TEXT NOT NULL,
      scheduled_stop_at TEXT NOT NULL,
      linked_job_ids_json TEXT NOT NULL DEFAULT '[]',
      release_evidence_json TEXT NULL,
      last_error TEXT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_colab_standalone_runtimes_project
      ON colab_standalone_runtimes (project_id, updated_at DESC);

    CREATE INDEX IF NOT EXISTS idx_colab_standalone_runtimes_status
      ON colab_standalone_runtimes (status, scheduled_stop_at ASC);
  `);
}

function safeParseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function buildStandaloneSessionName(jobId: string, stepId: string, attemptNo: number): string {
  const clean = (s: string, maxLen: number): string =>
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, maxLen) || "x";
  const jobPart = clean(jobId.replace(/^job_/, ""), 10);
  const stepPart = clean(stepId, 12);
  const candidate = `aihub-std-${jobPart}-${stepPart}-a${attemptNo}`.slice(0, 48).replace(/-+$/, "");
  return validateHubColabSessionName(candidate);
}

export class ColabStandaloneRuntimeLedger {
  private readonly db: HubDatabase;

  constructor(db: HubDatabase) {
    this.db = db;
    ensureColabStandaloneRuntimeSchema(db);
  }

  recordPreProvision(params: {
    runtimeId: string;
    sessionName: string;
    projectId: string;
    jobId: string;
    stepId: string;
    attemptId: string;
    accountAlias: string;
    hardware: ColabHardware;
    highMem: boolean;
    maxDurationMinutes: number;
    reclaimMarginMinutes: number;
    cuRateUpperBound: number;
    reservedCuMinor: number;
    startedAt: string;
    scheduledStopAt: string;
  }): void {
    this.db.runInTransaction((conn) => {
      conn
        .prepare(
          `INSERT OR REPLACE INTO colab_standalone_runtimes (
            runtime_id, session_name, endpoint, project_id, job_id, step_id, attempt_id,
            account_alias, hardware, high_mem, ownership, status, max_duration_minutes,
            reclaim_margin_minutes, cu_rate_upper_bound, reserved_cu_minor,
            started_at, scheduled_stop_at, linked_job_ids_json, release_evidence_json,
            last_error, created_at, updated_at
          ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, 'hub_owned', 'creating', ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)`,
        )
        .run(
          params.runtimeId,
          params.sessionName,
          params.projectId,
          params.jobId,
          params.stepId,
          params.attemptId,
          sanitizeDisplayText(params.accountAlias, 80),
          params.hardware,
          params.highMem ? 1 : 0,
          Math.max(1, Math.round(params.maxDurationMinutes)),
          Math.max(0, Math.round(params.reclaimMarginMinutes)),
          params.cuRateUpperBound,
          Math.max(0, Math.round(params.reservedCuMinor)),
          params.startedAt,
          params.scheduledStopAt,
          JSON.stringify([params.jobId]),
          params.startedAt,
          params.startedAt,
        );
      this.db.bumpStateVersionInTx();
    });
  }

  updateStatus(params: {
    runtimeId: string;
    status: ColabStandaloneRuntimeStatus;
    endpoint?: string | null;
    releaseEvidence?: ColabReleaseEvidenceView | null;
    lastError?: string | null;
    nowIso: string;
  }): void {
    this.db.runInTransaction((conn) => {
      conn
        .prepare(
          `UPDATE colab_standalone_runtimes
           SET status = ?,
               endpoint = COALESCE(?, endpoint),
               release_evidence_json = CASE WHEN ? THEN ? ELSE release_evidence_json END,
               last_error = ?,
               updated_at = ?
           WHERE runtime_id = ?`,
        )
        .run(
          params.status,
          params.endpoint ? sanitizeDisplayText(params.endpoint, 96) : null,
          params.releaseEvidence !== undefined ? 1 : 0,
          params.releaseEvidence ? JSON.stringify(params.releaseEvidence) : null,
          params.lastError ? sanitizeDisplayText(params.lastError, 240) : null,
          params.nowIso,
          params.runtimeId,
        );
      this.db.bumpStateVersionInTx();
    });
  }

  linkJob(runtimeId: string, jobId: string, nowIso: string): void {
    this.db.runInTransaction((conn) => {
      const row = conn
        .prepare("SELECT linked_job_ids_json FROM colab_standalone_runtimes WHERE runtime_id = ?")
        .get(runtimeId) as { linked_job_ids_json: string } | undefined;
      if (!row) return;
      const list = safeParseJson<string[]>(row.linked_job_ids_json, []);
      if (!list.includes(jobId)) {
        list.push(jobId);
        conn
          .prepare(
            "UPDATE colab_standalone_runtimes SET linked_job_ids_json = ?, updated_at = ? WHERE runtime_id = ?",
          )
          .run(JSON.stringify(list), nowIso, runtimeId);
        this.db.bumpStateVersionInTx();
      }
    });
  }

  getByRuntimeId(runtimeId: string): StoredColabStandaloneRuntimeRow | null {
    const row = this.db
      .getConnection()
      .prepare("SELECT * FROM colab_standalone_runtimes WHERE runtime_id = ?")
      .get(runtimeId) as StoredColabStandaloneRuntimeRow | undefined;
    return row ?? null;
  }

  getByAttemptId(attemptId: string): StoredColabStandaloneRuntimeRow | null {
    const row = this.db
      .getConnection()
      .prepare(
        "SELECT * FROM colab_standalone_runtimes WHERE attempt_id = ? ORDER BY created_at DESC LIMIT 1",
      )
      .get(attemptId) as StoredColabStandaloneRuntimeRow | undefined;
    return row ?? null;
  }

  getByJobAndStep(jobId: string, stepId: string): StoredColabStandaloneRuntimeRow | null {
    const row = this.db
      .getConnection()
      .prepare(
        "SELECT * FROM colab_standalone_runtimes WHERE job_id = ? AND step_id = ? ORDER BY created_at DESC LIMIT 1",
      )
      .get(jobId, stepId) as StoredColabStandaloneRuntimeRow | undefined;
    return row ?? null;
  }

  listOpenRuntimesAllProjects(): StoredColabStandaloneRuntimeRow[] {
    return this.db
      .getConnection()
      .prepare(
        `SELECT * FROM colab_standalone_runtimes
         WHERE status IN ('creating', 'active', 'stopping', 'release_pending')
         ORDER BY updated_at DESC`,
      )
      .all() as unknown as StoredColabStandaloneRuntimeRow[];
  }

  listViewsForProject(projectId: string, now: Date): ColabStandaloneRuntimeView[] {
    const rows = this.db
      .getConnection()
      .prepare(
        `SELECT * FROM colab_standalone_runtimes
         WHERE project_id = ? AND status != 'not_created'
         ORDER BY CASE status
           WHEN 'release_pending' THEN 0
           WHEN 'active' THEN 1
           WHEN 'stopping' THEN 2
           WHEN 'creating' THEN 3
           ELSE 4
         END, updated_at DESC
         LIMIT 20`,
      )
      .all(projectId) as unknown as StoredColabStandaloneRuntimeRow[];

    const nowMs = now.getTime();
    return rows.map((row) => {
      const rtCtrl = this.db
        .getConnection()
        .prepare("SELECT control_version FROM job_runtimes WHERE runtime_id = ?")
        .get(row.runtime_id) as { control_version: number } | undefined;
      const stopMs = Date.parse(row.scheduled_stop_at);
      const remainingSeconds =
        row.status === "active" && Number.isFinite(stopMs)
          ? Math.max(0, Math.floor((stopMs - nowMs) / 1000))
          : 0;
      const linkedJobIds = safeParseJson<string[]>(row.linked_job_ids_json, []);
      if (row.job_id && !linkedJobIds.includes(row.job_id)) {
        linkedJobIds.unshift(row.job_id);
      }

      return {
        runtimeId: row.runtime_id,
        sessionName: row.session_name,
        endpoint: row.endpoint,
        projectId: row.project_id,
        jobId: row.job_id,
        stepId: row.step_id,
        attemptId: row.attempt_id,
        accountAlias: row.account_alias,
        hardware: (row.hardware as ColabHardware) ?? "unknown",
        highMem: row.high_mem === 1,
        ownership: "hub_owned",
        status: row.status,
        statusLabel: COLAB_STANDALONE_STATUS_LABELS[row.status] ?? row.status,
        maxDurationMinutes: Number(row.max_duration_minutes),
        reclaimMarginMinutes: Number(row.reclaim_margin_minutes),
        cuRateUpperBound: Number(row.cu_rate_upper_bound),
        estimatedCuDisplay: formatMinorUnits(
          Number(row.reserved_cu_minor),
          UNIT_SCALES.colabCu,
          "CU",
        ),
        startedAt: row.started_at,
        scheduledStopAt: row.scheduled_stop_at,
        remainingSeconds,
        linkedJobIds,
        controlVersion: Number(rtCtrl?.control_version ?? 1),
        releaseEvidence: safeParseJson<ColabReleaseEvidenceView | null>(
          row.release_evidence_json,
          null,
        ),
        lastError: row.last_error,
        updatedAt: row.updated_at,
      };
    });
  }
}

export interface ColabStandaloneRuntimeDriverStats {
  whoamiCalls: number;
  usageCalls: number;
  sessionsCalls: number;
  newCalls: number;
  stopCalls: number;
  timeoutDedupReuses: number;
  unrelatedStopAttempts: number;
  verifyReleaseCalls: number;
  expiryStops: number;
}

export interface ColabStandaloneRuntimeDriverOptions {
  db: HubDatabase;
  policyEngine: PolicyEngine;
  runtimeLedger: ColabRuntimeLedger;
  standaloneLedger?: ColabStandaloneRuntimeLedger;
  eligibilityEvaluator?: ColabStartEligibilityEvaluator | null;
  runner?: ColabCliRunner;
  authMode?: ColabAuthMode;
  configPath?: string;
  targetPlatform?: NodeJS.Platform;
  controlTimeoutMs?: number;
  provisionTimeoutMs?: number;
  stopTimeoutMs?: number;
  clock?: () => Date;
}

export class ColabStandaloneRuntimeDriver implements StepExecutionDriver {
  readonly mode = "real" as const;

  readonly stats: ColabStandaloneRuntimeDriverStats = {
    whoamiCalls: 0,
    usageCalls: 0,
    sessionsCalls: 0,
    newCalls: 0,
    stopCalls: 0,
    timeoutDedupReuses: 0,
    unrelatedStopAttempts: 0,
    verifyReleaseCalls: 0,
    expiryStops: 0,
  };

  readonly standaloneLedger: ColabStandaloneRuntimeLedger;
  private readonly db: HubDatabase;
  private readonly policyEngine: PolicyEngine;
  private readonly runtimeLedger: ColabRuntimeLedger;
  private readonly eligibilityEvaluator: ColabStartEligibilityEvaluator;
  private readonly runner: ColabCliRunner;
  private readonly authMode?: ColabAuthMode;
  private readonly configPath?: string;
  private readonly targetPlatform: NodeJS.Platform;
  private readonly controlTimeoutMs: number;
  private readonly provisionTimeoutMs: number;
  private readonly stopTimeoutMs: number;
  private readonly clock: () => Date;
  private readonly releaseInFlight = new Map<string, Promise<ColabReleaseEvidenceView>>();

  constructor(options: ColabStandaloneRuntimeDriverOptions) {
    this.db = options.db;
    this.policyEngine = options.policyEngine;
    this.runtimeLedger = options.runtimeLedger;
    this.standaloneLedger = options.standaloneLedger ?? new ColabStandaloneRuntimeLedger(options.db);
    this.runner = options.runner ?? new ProcessColabExecRunner();
    this.authMode = options.authMode;
    this.configPath = options.configPath;
    this.targetPlatform = options.targetPlatform ?? process.platform;
    this.controlTimeoutMs = options.controlTimeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS;
    this.provisionTimeoutMs = options.provisionTimeoutMs ?? DEFAULT_PROVISION_TIMEOUT_MS;
    this.stopTimeoutMs = options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
    this.clock = options.clock ?? options.policyEngine.getClock();
    this.eligibilityEvaluator =
      options.eligibilityEvaluator ??
      new ColabStartEligibilityEvaluator({
        db: options.db,
        policyEngine: options.policyEngine,
        runner: this.runner,
        clock: this.clock,
      });
  }

  private withGlobalFlags(subcommandArgs: readonly string[]): string[] {
    const prefix: string[] = [];
    if (this.authMode) {
      prefix.push(`--auth=${this.authMode}`);
    }
    if (this.configPath) {
      prefix.push("--config", this.configPath);
    }
    return [...prefix, ...subcommandArgs];
  }

  private async execControlled(
    executablePath: string,
    subcommandArgs: readonly string[],
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<ColabCliExecResult> {
    const fullArgs = this.withGlobalFlags(subcommandArgs);
    const safeArgs = assertControlledColabExecArgs(fullArgs);
    const sub = subcommandArgs[0]?.toLowerCase();
    if (sub === "whoami") this.stats.whoamiCalls += 1;
    else if (sub === "usage") this.stats.usageCalls += 1;
    else if (sub === "sessions") this.stats.sessionsCalls += 1;
    else if (sub === "new") this.stats.newCalls += 1;
    else if (sub === "stop") this.stats.stopCalls += 1;
    return this.runner.exec(executablePath, safeArgs, { timeoutMs, signal });
  }

  async quoteStep(ctx: StepQuoteContext): Promise<StepLiveQuote> {
    const hardware = ctx.step.hardware;
    const highMem = Boolean(ctx.step.highMem);
    const defaultRate = getDefaultColabCuRateUpperBound(hardware, highMem);
    const rateMajor =
      ctx.simulationOverride?.liveColabCuPerHour !== undefined
        ? ctx.simulationOverride.liveColabCuPerHour
        : ctx.step.cuRateUpperBound !== undefined
          ? ctx.step.cuRateUpperBound
          : defaultRate;
    const colabCuPerHourMinor =
      rateMajor !== null && rateMajor > 0
        ? toEstimateMinorCeil(rateMajor, UNIT_SCALES.colabCu)
        : null;

    let platformVerifiedAvailableMinor: number | null =
      ctx.simulationOverride?.livePlatformVerifiedAvailable !== undefined
        ? toEstimateMinorCeil(
            ctx.simulationOverride.livePlatformVerifiedAvailable,
            UNIT_SCALES.colabCu,
          )
        : null;

    if (platformVerifiedAvailableMinor === null) {
      const located = await this.runner.locate();
      if (located.found) {
        const usageRes = await this.execControlled(
          located.executablePath,
          ["usage"],
          this.controlTimeoutMs,
        );
        if (!usageRes.timedOut && usageRes.exitCode === 0) {
          const parsed = parseColabUsageOutput(usageRes.stdout);
          if (parsed.ok) {
            platformVerifiedAvailableMinor = Math.max(0, Math.floor(parsed.data.totalCu * 100));
          }
        }
      }
    }

    if (colabCuPerHourMinor === null) {
      return {
        known: false,
        colabCuPerHourMinor: null,
        platformVerifiedAvailableMinor,
        note: "当前硬件不支持或缺少保守费率上界（cuRateUpperBound），禁止独立开机。",
      };
    }

    return {
      known: true,
      colabCuPerHourMinor,
      platformVerifiedAvailableMinor,
      note: `独立运行时核价（${(hardware ?? "unknown").toUpperCase()}${highMem ? " · 高内存" : ""}）：保守费率上界 ${rateMajor} CU/h${
        platformVerifiedAvailableMinor !== null
          ? ` · 平台实测总 CU ${(platformVerifiedAvailableMinor / 100).toFixed(2)} CU`
          : ""
      }`,
    };
  }

  async executeStep(ctx: StepExecutionContext): Promise<StepExecutionOutcome> {
    const startedMs = this.clock().getTime();
    const policy = this.policyEngine.getStoredPolicyState(ctx.projectId, this.clock());
    const reservedCuMinor =
      ctx.reservedCosts.find((c) => c.platform === "colab" && c.unitKey === "cu")?.minorUnits ?? 0;

    // 1. Unified Colab start eligibility gate (0 `colab new` calls!)
    //    Replaces legacy windowsExecutionVerified boolean check across ALL platforms.
    const eligibility = await this.eligibilityEvaluator.evaluate({
      projectId: ctx.projectId,
      requiredAction: "colab:provision_runtime",
      requestedHardware: ctx.step.hardware,
      legacyWindowsBooleanFlag: Boolean(policy.colab.windowsExecutionVerified),
      liveAccountAlias: ctx.accountAlias,
    });
    if (!eligibility.canLaunchNormal) {
      return {
        outcome: "failed_before_submit",
        code: eligibility.blockingCode ?? HUB_ERROR_CODES.READ_ONLY_BLOCKED,
        reason:
          eligibility.blockingReason ??
          "当前不具备普通 Colab 开机资格（缺少有效首次开停验证证据、存在待释放实例或授权已撤销），已拦截独立开机（创建实例次数 = 0）。",
        nextAction: eligibility.nextAction,
      };
    }

    // 2. Strict Hardware & High-Mem Validation (no silent fallback V100 -> A100!)
    const hardware = ctx.step.hardware;
    const highMem = Boolean(ctx.step.highMem);
    if (!hardware || hardware === "unknown" || hardware === "v100" || !SUPPORTED_COLAB_EXEC_HARDWARE.has(hardware)) {
      return {
        outcome: "failed_before_submit",
        code:
          hardware === "v100" ? HUB_ERROR_CODES.CHANNEL_UNAVAILABLE : HUB_ERROR_CODES.AUTH_REQUIRED,
        reason:
          hardware === "v100"
            ? "当前 google-colab-cli 不支持 V100 参数，已拦截防止隐式回退至高费率 A100（创建实例次数 = 0）。"
            : `硬件类型「${hardware ?? "未指定"}」不在受控支持白名单内（支持：cpu / t4 / l4 / a100 / tpu），已拦截开机。`,
        nextAction: "请选择当前 CLI 明确支持的硬件类型（如 cpu / t4 / l4 / a100 / tpu）。",
      };
    }
    if (highMem && hardware === "tpu") {
      return {
        outcome: "failed_before_submit",
        code: HUB_ERROR_CODES.INVALID_INPUT,
        reason: "TPU 运行时当前不支持高内存（--high-mem）选项，已拦截开机。",
        nextAction: "请取消勾选高内存，或切换为 CPU / T4 / L4 / A100。",
      };
    }

    const allowedHardware = policy.colab.allowedHardware ?? [];
    if (allowedHardware.length === 0 || !allowedHardware.includes(hardware)) {
      return {
        outcome: "failed_before_submit",
        code: HUB_ERROR_CODES.AUTH_REQUIRED,
        reason: `硬件类型「${hardware}」不在当前授权硬件白名单内（当前允许：${
          allowedHardware.length > 0 ? allowedHardware.join("、") : "未授权"
        }），已拦截开机。`,
        nextAction: "请切换为已授权硬件，或在「设置 → 预算」中核准该硬件。",
      };
    }

    // 3. Conservative Rate Upper Bound, Duration, and Reclaim Margin Gate
    const minReclaimMarginMinutes =
      policy.colab.minReclaimMarginMinutes ?? DEFAULT_COLAB_MIN_RECLAIM_MARGIN_MINUTES;
    const maxDurationMinutes = ctx.step.maxDurationMinutes ?? 0;
    const rateUpperBound =
      ctx.step.cuRateUpperBound ?? getDefaultColabCuRateUpperBound(hardware, highMem) ?? 0;
    const reclaimMarginMinutes = ctx.step.reclaimMarginMinutes ?? minReclaimMarginMinutes;

    if (rateUpperBound <= 0 || maxDurationMinutes <= 0) {
      return {
        outcome: "failed_before_submit",
        code: HUB_ERROR_CODES.COST_UNKNOWN,
        reason: "独立开机缺少保守费率上界（cuRateUpperBound）或最长运行时长（maxDurationMinutes）。",
        nextAction: "请补充费率上界与最长运行分钟数后重试。",
      };
    }
    if (reclaimMarginMinutes < minReclaimMarginMinutes || maxDurationMinutes <= reclaimMarginMinutes) {
      return {
        outcome: "failed_before_submit",
        code: HUB_ERROR_CODES.BUDGET_BLOCKED,
        reason: `最长时长 ${maxDurationMinutes} 分钟必须大于回收余量 ${Math.max(
          reclaimMarginMinutes,
          minReclaimMarginMinutes,
        )} 分钟，已拦截避免无回收余量滞留计费。`,
        nextAction: `请增大 maxDurationMinutes 并保留至少 ${minReclaimMarginMinutes} 分钟回收余量。`,
      };
    }

    // 4. Locate CLI & Live Account Identity Check (`whoami`)
    const located = await this.runner.locate();
    if (!located.found) {
      return {
        outcome: "failed_before_submit",
        code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        reason: `未检测到本机 Colab CLI 可执行文件（${located.locationLabel}），无法独立开机。`,
        nextAction: "请先安装官方 google-colab-cli 并完成登录。",
      };
    }
    const executablePath = located.executablePath;

    const whoamiRes = await this.execControlled(
      executablePath,
      ["whoami"],
      this.controlTimeoutMs,
      ctx.signal,
    );
    if (whoamiRes.timedOut) {
      return {
        outcome: "failed_before_submit",
        code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        reason: "开机前核对 Colab 账号身份（whoami）超时，已中止防止错号计费。",
        nextAction: "请检查网络后重试。",
      };
    }
    const whoamiAuth = detectColabAuthFailure(
      whoamiRes.stdout,
      whoamiRes.stderr,
      whoamiRes.exitCode,
    );
    if (whoamiAuth.isAuthError || whoamiRes.exitCode !== 0) {
      return {
        outcome: "failed_before_submit",
        code: HUB_ERROR_CODES.AUTH_REQUIRED,
        reason: whoamiAuth.reason || "本机 Colab CLI 尚未授权或身份查询失败，已拦截开机。",
        nextAction: whoamiAuth.nextAction || "请在本机终端完成 Colab CLI 登录。",
      };
    }
    const parsedWhoami = parseColabWhoamiOutput(whoamiRes.stdout);
    if (!parsedWhoami.ok || !parsedWhoami.data.accountVerified) {
      return {
        outcome: "failed_before_submit",
        code: HUB_ERROR_CODES.AUTH_REQUIRED,
        reason: "无法核实当前 Colab CLI 登录账号身份，已拦截开机。",
        nextAction: "请核查 `colab whoami` 输出。",
      };
    }
    if (!isColabAccountAliasConsistent(policy.accountAlias, parsedWhoami.data.maskedAccountAlias)) {
      const suggested = derivePolicyBindableAccountAlias(parsedWhoami.data.maskedAccountAlias);
      return {
        outcome: "failed_before_submit",
        code: HUB_ERROR_CODES.ACCOUNT_MISMATCH,
        reason: `账号不一致：策略绑定为「${policy.accountAlias ?? "未绑定"}」，当前 Colab CLI 登录为「${parsedWhoami.data.maskedAccountAlias}」，已拦截开机。`,
        nextAction: `请核对登录账号，或在「设置 → 预算」确认更新为「${suggested}」。`,
      };
    }

    // 5. Live Balance Check (`usage`)
    const usageBeforeRes = await this.execControlled(
      executablePath,
      ["usage"],
      this.controlTimeoutMs,
      ctx.signal,
    );
    if (usageBeforeRes.timedOut || usageBeforeRes.exitCode !== 0) {
      return {
        outcome: "failed_before_submit",
        code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        reason: "开机前查询实时 CU 余额（colab usage）失败或超时，已拦截开机。",
        nextAction: "请稍后刷新 Colab 状态后重试。",
      };
    }
    const parsedUsage = parseColabUsageOutput(usageBeforeRes.stdout);
    if (!parsedUsage.ok) {
      return {
        outcome: "failed_before_submit",
        code: HUB_ERROR_CODES.COST_UNKNOWN,
        reason: `无法解析 Colab 余额：${parsedUsage.reason}`,
        nextAction: "请到 Colab 官网核对余额。",
      };
    }
    const availableCuMinor = Math.max(0, Math.floor(parsedUsage.data.totalCu * 100));
    const requiredWithSafety = reservedCuMinor + policy.colab.cu.safetyMarginMinor;
    if (availableCuMinor < requiredWithSafety) {
      return {
        outcome: "failed_before_submit",
        code: HUB_ERROR_CODES.BUDGET_BLOCKED,
        reason: `账户实时余额（${parsedUsage.data.totalCu.toFixed(2)} CU）不足以覆盖本次预留与安全余量（需要 ${(
          requiredWithSafety / 100
        ).toFixed(2)} CU），已拦截开机。`,
        nextAction: "请缩短最长时长或切换较低费率硬件。",
      };
    }

    if (ctx.signal?.aborted) {
      return {
        outcome: "failed_before_submit",
        code: HUB_ERROR_CODES.POLICY_CONFLICT,
        reason: "开机前收到取消指令，未创建任何云端实例。",
        nextAction: "已安全取消且无扣费。",
      };
    }

    // 6. Pre-persist Hub-owned standalone runtime BEFORE issuing `colab new`
    const sessionName = buildStandaloneSessionName(ctx.jobId, ctx.stepId, ctx.attemptNo);
    const runtimeId = `rt_colab_std_${ctx.attemptId.slice(-8)}`;
    const prepNowIso = new Date(startedMs).toISOString();
    const scheduledStopAt = new Date(startedMs + maxDurationMinutes * 60_000).toISOString();

    this.runtimeLedger.recordRuntimePreProvision({
      runtimeId,
      sessionName,
      projectId: ctx.projectId,
      jobId: ctx.jobId,
      stepId: ctx.stepId,
      attemptId: ctx.attemptId,
      accountAlias: parsedWhoami.data.maskedAccountAlias,
      hardware: highMem ? `${hardware}+highmem` : hardware,
      reservedCuMinor,
      nowIso: prepNowIso,
    });
    this.standaloneLedger.recordPreProvision({
      runtimeId,
      sessionName,
      projectId: ctx.projectId,
      jobId: ctx.jobId,
      stepId: ctx.stepId,
      attemptId: ctx.attemptId,
      accountAlias: parsedWhoami.data.maskedAccountAlias,
      hardware,
      highMem,
      maxDurationMinutes,
      reclaimMarginMinutes,
      cuRateUpperBound: rateUpperBound,
      reservedCuMinor,
      startedAt: prepNowIso,
      scheduledStopAt,
    });

    // 7. Provision via `colab new -s <aihub-std-*> [hwFlags] [--high-mem]`
    const hwFlags = mapStandaloneColabHardwareToCliFlags(hardware, highMem);
    const newRes = await this.execControlled(
      executablePath,
      ["new", "-s", sessionName, ...hwFlags],
      this.provisionTimeoutMs,
      ctx.signal,
    );

    let boundEndpoint: string | null = null;
    let provisioned = false;

    if (!newRes.timedOut && newRes.exitCode === 0) {
      const combined = stripAnsi(`${newRes.stdout}\n${newRes.stderr}`);
      boundEndpoint = ENDPOINT_FROM_NEW_RE.exec(combined)?.[1] ?? null;

      if (!boundEndpoint) {
        const probeRes = await this.execControlled(
          executablePath,
          ["sessions"],
          this.controlTimeoutMs,
        );
        if (!probeRes.timedOut && probeRes.exitCode === 0) {
          const parsedSess = parseColabSessionsOutput(probeRes.stdout);
          if (parsedSess.ok) {
            boundEndpoint =
              parsedSess.data.find((s) => s.sessionName === sessionName)?.endpoint ?? null;
          }
        }
      }
      provisioned = true;
      const nowIso = this.clock().toISOString();
      this.runtimeLedger.bindRuntimeEndpoint({
        runtimeId,
        endpoint: boundEndpoint,
        status: "active",
        phase: "provision",
        nowIso,
      });
      this.standaloneLedger.updateStatus({
        runtimeId,
        status: "active",
        endpoint: boundEndpoint,
        nowIso,
      });
    } else {
      // MANDATORY TIMEOUT / FAILURE DEDUP: query `sessions` BEFORE ever retrying!
      const dedupIso = this.clock().toISOString();
      const dedupRes = await this.execControlled(
        executablePath,
        ["sessions"],
        this.controlTimeoutMs,
      );

      if (!dedupRes.timedOut && dedupRes.exitCode === 0) {
        const parsedDedup = parseColabSessionsOutput(dedupRes.stdout);
        if (parsedDedup.ok) {
          const existing = parsedDedup.data.find((s) => s.sessionName === sessionName);
          if (existing) {
            this.stats.timeoutDedupReuses += 1;
            boundEndpoint = existing.endpoint;
            provisioned = true;
            this.runtimeLedger.bindRuntimeEndpoint({
              runtimeId,
              endpoint: boundEndpoint,
              status: "active",
              phase: "provision",
              nowIso: dedupIso,
            });
            this.standaloneLedger.updateStatus({
              runtimeId,
              status: "active",
              endpoint: boundEndpoint,
              lastError: null,
              nowIso: dedupIso,
            });
          } else {
            const failMsg = newRes.timedOut
              ? `colab new 超时（${this.provisionTimeoutMs}ms），经后端 sessions 查重确认未创建实例，已安全退回预留。`
              : `colab new 失败（退出码 ${newRes.exitCode ?? "unknown"}），经后端 sessions 查重确认未创建实例：${sanitizeDisplayText(
                  newRes.stderr.trim() || newRes.stdout.trim() || "未知错误",
                  140,
                )}`;
            this.runtimeLedger.recordNotCreated({ runtimeId, reason: failMsg, nowIso: dedupIso });
            this.standaloneLedger.updateStatus({
              runtimeId,
              status: "not_created",
              lastError: failMsg,
              nowIso: dedupIso,
            });
            return {
              outcome: "failed_before_submit",
              code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
              reason: failMsg,
              nextAction: "后端已确认未创建计费实例，可核查配额或网络后重试。",
            };
          }
        }
      }

      if (!provisioned) {
        const unknownMsg = `colab new ${
          newRes.timedOut ? "超时" : "异常退出"
        }，且后端 sessions 查重未能确认实例是否已创建（禁止重复开机），已标记 RELEASE_PENDING 保持告警。`;
        const evidence: ColabReleaseEvidenceView = {
          verified: false,
          status: "release_pending",
          verifiedAt: null,
          runtimeId,
          sessionName,
          endpoint: null,
          hardware: highMem ? `${hardware}+highmem` : hardware,
          stopExitCode: null,
          stopTimedOut: false,
          remainingBackendSessionsCount: null,
          unrelatedSessionsPreservedCount: null,
          usageBeforeCu: parsedUsage.data.totalCu,
          usageAfterCu: null,
          usageAfterBurnRateCuPerHour: null,
          summary: unknownMsg,
          officialManageUrl: COLAB_OFFICIAL_URL,
          manualVerifySteps: buildDefaultManualVerifySteps(sessionName, null),
        };
        this.runtimeLedger.recordReleasePending({
          runtimeId,
          evidence,
          errorMessage: unknownMsg,
          nowIso: dedupIso,
        });
        this.standaloneLedger.updateStatus({
          runtimeId,
          status: "release_pending",
          releaseEvidence: evidence,
          lastError: unknownMsg,
          nowIso: dedupIso,
        });
        return {
          outcome: "unknown_submission",
          code: HUB_ERROR_CODES.RELEASE_PENDING,
          remoteRef: sessionName,
          reason: `[RELEASE_PENDING] ${unknownMsg}`,
          nextAction: `请点击「核实释放结果」执行后端 sessions 查重，或打开 Colab 管理页（${COLAB_OFFICIAL_URL}）核对 [${sessionName}]，切勿重复创建新实例。`,
          externalRealCallsDelta: 1,
        };
      }
    }

    // 8. Notify engine to track this Hub-owned runtime in `job_runtimes` (for early-stop, countdown, restart)
    const remoteRef = boundEndpoint ?? sessionName;
    const hwLabel = `${hardware.toUpperCase()}${highMem ? " · 高内存" : ""}`;
    ctx.onSubmitted?.({
      remoteRef,
      runtime: {
        runtimeId,
        sessionName,
        hardware: hwLabel,
        ownership: "hub_owned",
        ownershipReason: `由独立开机任务 ${ctx.jobId} 创建并登记于 colab_standalone_runtimes / colab_owned_runtimes，允许受控提前释放与到期回收核实。`,
        unsavedFiles: ["运行时内存与 /content 临时文件（未主动下载前释放即丢失）"],
        checkpointNote: `到期时间 ${scheduledStopAt}（含 ${reclaimMarginMinutes} 分钟回收余量），到期/取消/失败/重启均须经后端 sessions 核实释放。`,
        scheduledStopAt,
      },
    });

    // Keep reservation-aligned conservative cost metadata while runtime stays active & tracked
    const actualCosts: StepActualCostItem[] = ctx.reservedCosts.map((c) => ({
      platform: c.platform,
      unitKey: c.unitKey,
      actualMinor: c.minorUnits,
      basis: "estimated_conservative_settle",
    }));

    return {
      outcome: "succeeded",
      remoteRef,
      actualCosts,
      artifacts: [],
      settlementSource: "estimated",
      summary: `已独立启动 Hub 自建 Colab 运行时 [${sessionName}]${
        boundEndpoint ? `（${boundEndpoint}）` : ""
      } · 规格 ${hwLabel} · 最长 ${maxDurationMinutes} 分钟（回收余量 ${reclaimMarginMinutes} 分钟，自动释放截止 ${scheduledStopAt}）。实例当前保持运行中，可提前释放或到期后核实释放。`,
      externalRealCallsDelta: 1,
    };
  }

  /**
   * Releases a verified `hub_owned` standalone runtime and queries backend `sessions` to confirm disappearance.
   * NEVER stops `external_owned` or `ownership_unknown` runtimes!
   */
  async releaseOwnedRuntimeAndVerify(params: {
    runtimeId: string;
    projectId: string;
    sessionName?: string;
    stopIfAlive?: boolean;
    reason: string;
  }): Promise<ColabReleaseEvidenceView> {
    const stdRow = this.standaloneLedger.getByRuntimeId(params.runtimeId);
    const ownedRow = this.runtimeLedger.getByRuntimeId(params.runtimeId);
    const effectiveSession = stdRow?.session_name ?? ownedRow?.session_name ?? params.sessionName ?? "";

    // Strict ownership guard: refuse anything not verified `hub_owned` in our project ledger!
    if (
      !stdRow ||
      stdRow.ownership !== "hub_owned" ||
      stdRow.project_id !== params.projectId ||
      !ownedRow ||
      ownedRow.origin !== "hub_owned" ||
      (params.sessionName && stdRow.session_name !== params.sessionName)
    ) {
      this.stats.unrelatedStopAttempts += 1;
      return {
        verified: false,
        status: "release_pending",
        verifiedAt: null,
        runtimeId: params.runtimeId,
        sessionName: effectiveSession,
        endpoint: stdRow?.endpoint ?? ownedRow?.endpoint ?? null,
        hardware: stdRow?.hardware ?? ownedRow?.hardware ?? "unknown",
        stopExitCode: null,
        stopTimedOut: false,
        remainingBackendSessionsCount: null,
        unrelatedSessionsPreservedCount: null,
        usageBeforeCu: null,
        usageAfterCu: null,
        usageAfterBurnRateCuPerHour: null,
        summary: `已硬性拦截停机请求：实例 [${effectiveSession || params.runtimeId}] 非当前项目的已核实 Hub 自建实例，严禁误停无关或归属未知实例！`,
        officialManageUrl: COLAB_OFFICIAL_URL,
        manualVerifySteps: buildDefaultManualVerifySteps(effectiveSession || params.runtimeId, null),
      };
    }

    if (stdRow.status === "released_verified") {
      const existing = safeParseJson<ColabReleaseEvidenceView | null>(
        stdRow.release_evidence_json,
        null,
      );
      if (existing?.verified) {
        return existing;
      }
    }

    const inFlight = this.releaseInFlight.get(params.runtimeId);
    if (inFlight) {
      return inFlight;
    }

    const work = this.executeReleaseInternal(stdRow, params.stopIfAlive !== false, params.reason).finally(
      () => {
        if (this.releaseInFlight.get(params.runtimeId) === work) {
          this.releaseInFlight.delete(params.runtimeId);
        }
      },
    );
    this.releaseInFlight.set(params.runtimeId, work);
    return work;
  }

  private async executeReleaseInternal(
    stdRow: StoredColabStandaloneRuntimeRow,
    stopIfAlive: boolean,
    reason: string,
  ): Promise<ColabReleaseEvidenceView> {
    const safeSession = validateHubColabSessionName(stdRow.session_name);
    const knownEndpoint = stdRow.endpoint;
    const hwLabel = stdRow.high_mem === 1 ? `${stdRow.hardware}+highmem` : stdRow.hardware;
    const nowStart = this.clock().toISOString();

    this.standaloneLedger.updateStatus({
      runtimeId: stdRow.runtime_id,
      status: "stopping",
      nowIso: nowStart,
    });

    const located = await this.runner.locate();
    if (!located.found) {
      const ev: ColabReleaseEvidenceView = {
        verified: false,
        status: "release_pending",
        verifiedAt: null,
        runtimeId: stdRow.runtime_id,
        sessionName: safeSession,
        endpoint: knownEndpoint,
        hardware: hwLabel,
        stopExitCode: null,
        stopTimedOut: false,
        remainingBackendSessionsCount: null,
        unrelatedSessionsPreservedCount: null,
        usageBeforeCu: null,
        usageAfterCu: null,
        usageAfterBurnRateCuPerHour: null,
        summary: `无法定位本机 Colab CLI，实例 [${safeSession}] 保持 RELEASE_PENDING 待核实。`,
        officialManageUrl: COLAB_OFFICIAL_URL,
        manualVerifySteps: buildDefaultManualVerifySteps(safeSession, knownEndpoint),
      };
      this.persistReleasePending(stdRow.runtime_id, ev);
      return ev;
    }

    let stopExitCode: number | null = null;
    let stopTimedOut = false;

    if (stopIfAlive) {
      const stopRes = await this.execControlled(
        located.executablePath,
        ["stop", "-s", safeSession],
        this.stopTimeoutMs,
      );
      stopExitCode = stopRes.exitCode;
      stopTimedOut = stopRes.timedOut;
    }

    const [sessionsRes, usageAfterRes] = await Promise.all([
      this.execControlled(located.executablePath, ["sessions"], this.controlTimeoutMs),
      this.execControlled(located.executablePath, ["usage"], this.controlTimeoutMs),
    ]);

    let usageAfter: ColabParsedUsage | null = null;
    if (!usageAfterRes.timedOut && usageAfterRes.exitCode === 0) {
      const parsedAfter = parseColabUsageOutput(usageAfterRes.stdout);
      if (parsedAfter.ok) usageAfter = parsedAfter.data;
    }

    const verifiedIso = this.clock().toISOString();

    if (!sessionsRes.timedOut && sessionsRes.exitCode === 0) {
      const parsedSessions = parseColabSessionsOutput(sessionsRes.stdout);
      if (parsedSessions.ok) {
        const stillAlive = parsedSessions.data.find(
          (s) =>
            s.sessionName === safeSession ||
            (knownEndpoint !== null && s.endpoint === knownEndpoint),
        );

        if (!stillAlive) {
          const unrelatedCount = parsedSessions.data.length;
          const summary = `后端 sessions 已于 ${verifiedIso} 证实独立运行时 [${safeSession}]${
            knownEndpoint ? `（${knownEndpoint}）` : ""
          } 已彻底释放（原因：${sanitizeDisplayText(reason, 80)}）；后端其余 ${unrelatedCount} 个无关实例完全保持原状${
            usageAfter !== null
              ? `；释放后余额 ${usageAfter.totalCu.toFixed(2)} CU、速率 ${usageAfter.burnRateCuPerHour.toFixed(2)} CU/h`
              : ""
          }。`;
          const ev: ColabReleaseEvidenceView = {
            verified: true,
            status: "released_verified",
            verifiedAt: verifiedIso,
            runtimeId: stdRow.runtime_id,
            sessionName: safeSession,
            endpoint: knownEndpoint,
            hardware: hwLabel,
            stopExitCode,
            stopTimedOut,
            remainingBackendSessionsCount: parsedSessions.data.length,
            unrelatedSessionsPreservedCount: unrelatedCount,
            usageBeforeCu: null,
            usageAfterCu: usageAfter?.totalCu ?? null,
            usageAfterBurnRateCuPerHour: usageAfter?.burnRateCuPerHour ?? null,
            summary,
            officialManageUrl: COLAB_OFFICIAL_URL,
            manualVerifySteps: [],
          };
          this.persistReleaseVerified(stdRow.runtime_id, ev);
          return ev;
        }

        const aliveSummary = `停机未获后端证实（RELEASE_PENDING）：${
          stopIfAlive
            ? stopTimedOut
              ? "stop 超时"
              : `stop 退出码 ${stopExitCode ?? "unknown"}`
            : "核实查询"
        } 后，后端 sessions 仍显示独立运行时 [${safeSession}]（${stillAlive.endpoint} · ${stillAlive.hardware}）处于活动状态！消耗速率未归零。`;
        const ev: ColabReleaseEvidenceView = {
          verified: false,
          status: "release_pending",
          verifiedAt: null,
          runtimeId: stdRow.runtime_id,
          sessionName: safeSession,
          endpoint: stillAlive.endpoint,
          hardware: hwLabel,
          stopExitCode,
          stopTimedOut,
          remainingBackendSessionsCount: parsedSessions.data.length,
          unrelatedSessionsPreservedCount: Math.max(0, parsedSessions.data.length - 1),
          usageBeforeCu: null,
          usageAfterCu: usageAfter?.totalCu ?? null,
          usageAfterBurnRateCuPerHour: usageAfter?.burnRateCuPerHour ?? null,
          summary: aliveSummary,
          officialManageUrl: COLAB_OFFICIAL_URL,
          manualVerifySteps: buildDefaultManualVerifySteps(safeSession, stillAlive.endpoint),
        };
        this.persistReleasePending(stdRow.runtime_id, ev);
        return ev;
      }
    }

    const failSummary = `停机后后端 sessions 核实失败（RELEASE_PENDING）：无法确认独立运行时 [${safeSession}] 是否已释放，消耗速率未证实归零。`;
    const ev: ColabReleaseEvidenceView = {
      verified: false,
      status: "release_pending",
      verifiedAt: null,
      runtimeId: stdRow.runtime_id,
      sessionName: safeSession,
      endpoint: knownEndpoint,
      hardware: hwLabel,
      stopExitCode,
      stopTimedOut,
      remainingBackendSessionsCount: null,
      unrelatedSessionsPreservedCount: null,
      usageBeforeCu: null,
      usageAfterCu: usageAfter?.totalCu ?? null,
      usageAfterBurnRateCuPerHour: usageAfter?.burnRateCuPerHour ?? null,
      summary: failSummary,
      officialManageUrl: COLAB_OFFICIAL_URL,
      manualVerifySteps: buildDefaultManualVerifySteps(safeSession, knownEndpoint),
    };
    this.persistReleasePending(stdRow.runtime_id, ev);
    return ev;
  }

  private persistReleaseVerified(runtimeId: string, evidence: ColabReleaseEvidenceView): void {
    const nowIso = evidence.verifiedAt ?? this.clock().toISOString();
    this.runtimeLedger.recordReleaseVerified({ runtimeId, evidence, nowIso });
    this.standaloneLedger.updateStatus({
      runtimeId,
      status: "released_verified",
      endpoint: evidence.endpoint,
      releaseEvidence: evidence,
      lastError: null,
      nowIso,
    });
    this.db.runInTransaction((tx) => {
      tx.prepare(
        `UPDATE job_runtimes
         SET status = CASE WHEN status = 'running' THEN 'stopped_scheduled' ELSE status END,
             stop_confirmed = 1,
             stopped_at = COALESCE(stopped_at, ?),
             stop_reason = ?,
             control_version = control_version + 1,
             updated_at = ?
         WHERE runtime_id = ?`,
      ).run(nowIso, sanitizeDisplayText(evidence.summary, 200), nowIso, runtimeId);
      this.db.bumpStateVersionInTx();
    });
  }

  private persistReleasePending(runtimeId: string, evidence: ColabReleaseEvidenceView): void {
    const nowIso = this.clock().toISOString();
    this.runtimeLedger.recordReleasePending({
      runtimeId,
      evidence,
      errorMessage: evidence.summary,
      nowIso,
    });
    this.standaloneLedger.updateStatus({
      runtimeId,
      status: "release_pending",
      endpoint: evidence.endpoint,
      releaseEvidence: evidence,
      lastError: evidence.summary,
      nowIso,
    });
    this.db.runInTransaction((tx) => {
      tx.prepare(
        `UPDATE job_runtimes
         SET status = 'release_pending',
             stop_confirmed = 0,
             stop_reason = ?,
             control_version = control_version + 1,
             updated_at = ?
         WHERE runtime_id = ?`,
      ).run(sanitizeDisplayText(evidence.summary, 200), nowIso, runtimeId);
      this.db.bumpStateVersionInTx();
    });
  }

  /**
   * Explicit release verification entry (`hub_control` `verify_release`).
   * Re-queries backend `sessions` (retrying `stop` when `stopIfAlive !== false` for `hub_owned` runtimes).
   */
  async verifyRelease(params: {
    projectId: string;
    runtimeId: string;
    stopIfAlive?: boolean;
    reason?: string;
  }): Promise<ColabReleaseEvidenceView> {
    this.stats.verifyReleaseCalls += 1;
    return this.releaseOwnedRuntimeAndVerify({
      runtimeId: params.runtimeId,
      projectId: params.projectId,
      stopIfAlive: params.stopIfAlive !== false,
      reason: params.reason ?? "用户/Agent 请求核实运行时释放结果",
    });
  }

  /**
   * Startup / periodic reconciliation across all open standalone runtimes:
   * - `creating`: resolve via backend `sessions` (never create duplicate VMs!).
   * - `active` AND expired (`scheduled_stop_at <= now`): auto-stop & verify via backend `sessions`!
   * - `stopping` / `release_pending`: re-verify via backend `sessions` (keep `RELEASE_PENDING` if unconfirmed!).
   */
  async reconcileStandaloneRuntimesOnStartup(): Promise<{
    checked: number;
    expiredStopped: number;
    verifiedReleased: number;
    stillPending: number;
  }> {
    const openRows = this.standaloneLedger.listOpenRuntimesAllProjects();
    let expiredStopped = 0;
    let verifiedReleased = 0;
    let stillPending = 0;
    const nowMs = this.clock().getTime();

    for (const row of openRows) {
      if (row.status === "creating") {
        const located = await this.runner.locate();
        if (!located.found) {
          stillPending += 1;
          continue;
        }
        const sessRes = await this.execControlled(
          located.executablePath,
          ["sessions"],
          this.controlTimeoutMs,
        );
        if (!sessRes.timedOut && sessRes.exitCode === 0) {
          const parsed = parseColabSessionsOutput(sessRes.stdout);
          if (parsed.ok) {
            const matched = parsed.data.find((s) => s.sessionName === row.session_name);
            const nowIso = this.clock().toISOString();
            if (matched) {
              this.stats.timeoutDedupReuses += 1;
              this.runtimeLedger.bindRuntimeEndpoint({
                runtimeId: row.runtime_id,
                endpoint: matched.endpoint,
                status: "active",
                nowIso,
              });
              this.standaloneLedger.updateStatus({
                runtimeId: row.runtime_id,
                status: "active",
                endpoint: matched.endpoint,
                nowIso,
              });
            } else {
              const msg = "重启对账确认创建期间后端未实际启动该实例，已标记为未创建。";
              this.runtimeLedger.recordNotCreated({
                runtimeId: row.runtime_id,
                reason: msg,
                nowIso,
              });
              this.standaloneLedger.updateStatus({
                runtimeId: row.runtime_id,
                status: "not_created",
                lastError: msg,
                nowIso,
              });
              verifiedReleased += 1;
            }
            continue;
          }
        }
        stillPending += 1;
        continue;
      }

      if (row.status === "active") {
        const deadlineMs = Date.parse(row.scheduled_stop_at);
        if (Number.isFinite(deadlineMs) && deadlineMs <= nowMs) {
          this.stats.expiryStops += 1;
          const ev = await this.releaseOwnedRuntimeAndVerify({
            runtimeId: row.runtime_id,
            projectId: row.project_id,
            sessionName: row.session_name,
            stopIfAlive: true,
            reason: "已到达自动释放截止时间，重启对账触发到期停机并核实释放",
          });
          if (ev.verified) {
            expiredStopped += 1;
            verifiedReleased += 1;
          } else {
            stillPending += 1;
          }
        }
        continue;
      }

      if (row.status === "stopping" || row.status === "release_pending") {
        const ev = await this.releaseOwnedRuntimeAndVerify({
          runtimeId: row.runtime_id,
          projectId: row.project_id,
          sessionName: row.session_name,
          stopIfAlive: true,
          reason: "重启对账重试停止待释放实例并核实后端 sessions",
        });
        if (ev.verified) {
          verifiedReleased += 1;
        } else {
          stillPending += 1;
        }
      }
    }

    return {
      checked: openRows.length,
      expiredStopped,
      verifiedReleased,
      stillPending,
    };
  }

  async cancelStep(ctx: StepCancelContext): Promise<StepCancelResult> {
    const stdRow = this.standaloneLedger.getByAttemptId(ctx.attemptId);
    if (!stdRow || stdRow.status === "not_created") {
      return {
        attempted: true,
        cancellable: true,
        confirmed: true,
        possibleCharge: false,
        message: `独立开机步骤「${ctx.step.title}」在创建实例前已取消，无活动实例需要释放。`,
      };
    }

    const ev = await this.releaseOwnedRuntimeAndVerify({
      runtimeId: stdRow.runtime_id,
      projectId: ctx.projectId,
      sessionName: stdRow.session_name,
      stopIfAlive: true,
      reason: `任务取消触发回收：${ctx.reason}`,
    });
    return {
      attempted: true,
      cancellable: true,
      confirmed: ev.verified,
      possibleCharge: true,
      message: ev.verified ? `已取消并核实释放：${ev.summary}` : `[RELEASE_PENDING] ${ev.summary}`,
    };
  }

  async stopRuntime(ctx: RuntimeStopContext): Promise<RuntimeStopResult> {
    const ev = await this.releaseOwnedRuntimeAndVerify({
      runtimeId: ctx.runtimeId,
      projectId: ctx.projectId,
      sessionName: ctx.sessionName,
      stopIfAlive: true,
      reason: ctx.reason,
    });
    return {
      confirmed: ev.verified,
      possibleCharge: !ev.verified,
      stoppedAt: ev.verifiedAt ?? undefined,
      message: ev.summary,
    };
  }

  async lookupRemoteAttempt(ctx: RemoteAttemptLookupContext): Promise<RemoteAttemptLookupResult> {
    const stdRow =
      this.standaloneLedger.getByAttemptId(ctx.attemptId) ??
      this.standaloneLedger.getByJobAndStep(ctx.jobId, ctx.stepId);
    if (!stdRow) {
      return {
        state: "unknown",
        remoteTaskId: ctx.remoteRef,
        note: "未在本地 colab_standalone_runtimes 台账中找到该独立运行时记录。",
      };
    }

    if (stdRow.status === "release_pending" || stdRow.status === "stopping") {
      const ev = await this.releaseOwnedRuntimeAndVerify({
        runtimeId: stdRow.runtime_id,
        projectId: ctx.projectId,
        sessionName: stdRow.session_name,
        stopIfAlive: true,
        reason: "对账核查待释放独立运行时并重新核实后端 sessions",
      });
      if (!ev.verified) {
        return {
          state: "unknown",
          remoteTaskId: ev.endpoint ?? stdRow.session_name,
          note: `[RELEASE_PENDING] ${ev.summary}`,
        };
      }
      return {
        state: "found_succeeded",
        remoteTaskId: ev.endpoint ?? stdRow.session_name,
        settlementSource: "estimated",
        actualCosts: ctx.reservedCosts.map((c) => ({
          platform: c.platform,
          unitKey: c.unitKey,
          actualMinor: c.minorUnits,
          basis: "estimated_conservative_settle",
        })),
        artifacts: [],
        note: ev.summary,
      };
    }

    const located = await this.runner.locate();
    if (!located.found) {
      return {
        state: "unknown",
        remoteTaskId: stdRow.endpoint ?? stdRow.session_name,
        note: "未检测到本机 Colab CLI，无法向后端 sessions 对账。",
      };
    }
    const sessRes = await this.execControlled(
      located.executablePath,
      ["sessions"],
      this.controlTimeoutMs,
    );
    if (sessRes.timedOut || sessRes.exitCode !== 0) {
      return {
        state: "unknown",
        remoteTaskId: stdRow.endpoint ?? stdRow.session_name,
        note: "对账查询后端 sessions 超时或失败，保持原状态（禁止重复开机）。",
      };
    }
    const parsed = parseColabSessionsOutput(sessRes.stdout);
    if (!parsed.ok) {
      return {
        state: "unknown",
        remoteTaskId: stdRow.endpoint ?? stdRow.session_name,
        note: `解析后端 sessions 输出失败：${parsed.reason}`,
      };
    }
    const matched = parsed.data.find(
      (s) =>
        s.sessionName === stdRow.session_name ||
        (stdRow.endpoint !== null && s.endpoint === stdRow.endpoint),
    );
    if (matched) {
      this.standaloneLedger.updateStatus({
        runtimeId: stdRow.runtime_id,
        status: "active",
        endpoint: matched.endpoint,
        nowIso: this.clock().toISOString(),
      });
      return {
        state: "found_running",
        remoteTaskId: matched.endpoint,
        note: `后端 sessions 查重确认独立运行时 [${stdRow.session_name}]（${matched.endpoint}）仍在运行中，未重复创建。`,
      };
    }

    if (stdRow.status === "creating") {
      this.runtimeLedger.recordNotCreated({
        runtimeId: stdRow.runtime_id,
        reason: "对账确认未创建任何实例。",
        nowIso: this.clock().toISOString(),
      });
      this.standaloneLedger.updateStatus({
        runtimeId: stdRow.runtime_id,
        status: "not_created",
        lastError: "对账确认未创建任何实例。",
        nowIso: this.clock().toISOString(),
      });
      return {
        state: "confirmed_not_submitted",
        note: `后端 sessions 证实独立运行时 [${stdRow.session_name}] 未创建，已安全退回预留。`,
      };
    }

    const nowIso = this.clock().toISOString();
    const ev: ColabReleaseEvidenceView = {
      verified: true,
      status: "released_verified",
      verifiedAt: nowIso,
      runtimeId: stdRow.runtime_id,
      sessionName: stdRow.session_name,
      endpoint: stdRow.endpoint,
      hardware: stdRow.high_mem === 1 ? `${stdRow.hardware}+highmem` : stdRow.hardware,
      stopExitCode: 0,
      stopTimedOut: false,
      remainingBackendSessionsCount: parsed.data.length,
      unrelatedSessionsPreservedCount: parsed.data.length,
      usageBeforeCu: null,
      usageAfterCu: null,
      usageAfterBurnRateCuPerHour: null,
      summary: `对账查询后端 sessions 已于 ${nowIso} 证实独立运行时 [${stdRow.session_name}] 已释放。`,
      officialManageUrl: COLAB_OFFICIAL_URL,
      manualVerifySteps: [],
    };
    this.persistReleaseVerified(stdRow.runtime_id, ev);
    return {
      state: "found_succeeded",
      remoteTaskId: stdRow.endpoint ?? stdRow.session_name,
      settlementSource: "estimated",
      actualCosts: ctx.reservedCosts.map((c) => ({
        platform: c.platform,
        unitKey: c.unitKey,
        actualMinor: c.minorUnits,
        basis: "estimated_conservative_settle",
      })),
      artifacts: [],
      note: ev.summary,
    };
  }
}
