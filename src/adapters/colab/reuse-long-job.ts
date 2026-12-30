import crypto from "node:crypto";
import {
  COLAB_LONG_JOB_DISPOSITION_LABELS_R12,
  COLAB_LONG_JOB_STATUS_LABELS_R12,
  COLAB_RECLAIM_WARNING_LABELS_R12,
  COLAB_REUSE_HEALTH_LABELS_R12,
  COLAB_REUSE_OWNERSHIP_LABELS_R12,
  COLAB_REUSE_RELEASE_POLICY_LABELS_R12,
  COLAB_REUSE_R12_ERROR_CODES,
  detectSensitivePatterns,
  sanitizeDisplayText,
  type ColabLongJobActionR12,
  type ColabLongJobCheckpointR12,
  type ColabLongJobDispositionStatusR12,
  type ColabLongJobOperationResultR12,
  type ColabLongJobRecoveryModeR12,
  type ColabLongJobStageSpecR12,
  type ColabLongJobStatusR12,
  type ColabLongJobSummaryR12,
  type ColabLongJobViewR12,
  type ColabReclaimWarningLevelR12,
  type ColabReleaseEvidenceView,
  type ColabReleasePendingAlertView,
  type ColabReuseHandoffViewR12,
  type ColabReuseHealthStateR12,
  type ColabReuseOwnershipR12,
  type ColabReuseReleasePolicyR12,
} from "../../shared/index.js";
import type { HubDatabase } from "../../storage/index.js";
import { COLAB_OFFICIAL_URL } from "./adapter.js";
import {
  assertControlledColabExecArgs,
  validateHubColabSessionName,
} from "./exec-whitelist.js";
import {
  maskEmailToSafeAlias,
  parseColabSessionsOutput,
  parseColabWhoamiOutput,
  stripAnsi,
} from "./parser.js";
import { ColabRuntimeLedger, buildDefaultManualVerifySteps } from "./runtime-ledger.js";
import { assertNoStopAllFlag } from "./supervised-verify.js";
import type { ColabCliExecResult, ColabCliRunner } from "./types.js";

const DEFAULT_CONTROL_TIMEOUT_MS = 15_000;
const DEFAULT_STOP_TIMEOUT_MS = 20_000;
const DEFAULT_HEARTBEAT_LEASE_SECONDS = 90;
const DEFAULT_MAX_DURATION_SECONDS = 1800;
const DEFAULT_RECLAIM_MARGIN_SECONDS = 180;
const DEFAULT_SLEEP_JUMP_MULTIPLIER = 2;

const DEFAULT_STAGES: readonly ColabLongJobStageSpecR12[] = [
  { stageId: "prepare", label: "准备上下文与校验输入", estimatedSeconds: 60, producesCheckpoint: true },
  { stageId: "compute", label: "执行核心长任务阶段", estimatedSeconds: 300, producesCheckpoint: true },
  { stageId: "verify", label: "校核输出与整理归档", estimatedSeconds: 90, producesCheckpoint: true },
];

const REUSABLE_HEALTH_STATES = new Set<ColabReuseHealthStateR12>(["healthy"]);

function generateId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(6).toString("hex")}`;
}

function sha256Hex(content: string): string {
  return crypto.createHash("sha256").update(content, "utf-8").digest("hex");
}

function tableExists(db: HubDatabase, tableName: string): boolean {
  const row = db
    .getConnection()
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName) as { name: string } | undefined;
  return Boolean(row);
}

/**
 * Strictly sanitizes text stored or emitted by R12 so `detectSensitivePatterns` always returns [].
 */
export function strictSanitizeTextR12(raw: string, maxLength = 320): string {
  let cleaned = sanitizeDisplayText(stripAnsi(raw), maxLength);
  let guard = 0;
  while (detectSensitivePatterns(cleaned).length > 0 && guard < 3) {
    cleaned = cleaned
      .replace(/[A-Za-z]:[\\/]Users[\\/][^\s"'`]+/gi, "<redacted-user-path>")
      .replace(/\/(?:Users|home)\/[^\s"'`]+/gi, "<redacted-user-path>")
      .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "<redacted-email>")
      .replace(/\b(?:AIza|ya29\.|sk-|ghp_|eyJ)[A-Za-z0-9._~+/=-]+/g, "<redacted-token>")
      .replace(
        /\b(?:api_key|api-key|x-api-key|x-goog-api-key|access_token|refresh_token|session_token|auth_token|id_token|oauth_token|client_secret|cookie|set-cookie|authorization)\s*[:=]\s*[^\s;]+/gi,
        "<redacted-secret>",
      );
    guard += 1;
  }
  if (detectSensitivePatterns(cleaned).length > 0) {
    return "<redacted-sensitive-text>";
  }
  return cleaned;
}

/**
 * Normalizes an account identifier into a privacy-safe non-PII alias.
 * Never persists raw email addresses in SQLite or snapshots.
 */
function normalizeAccountAlias(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return "unknown_account";
  if (trimmed.includes("@")) {
    const digest = sha256Hex(trimmed).slice(0, 10);
    return `acct_${digest}`;
  }
  return strictSanitizeTextR12(trimmed, 64).replace(/[^a-zA-Z0-9._:-]/g, "_") || "unknown_account";
}

/**
 * Hard guard: R12 reuse handoff and long-job recovery must NEVER issue `colab new` / `--new`.
 */
export function assertNoNewRuntimeCommandR12(args: readonly string[]): void {
  const sub = (args[0] ?? "").toLowerCase();
  if (sub === "new") {
    throw new Error("R12 硬安全约束拦截：复用机器与长任务严禁调用 colab new 新建实例。");
  }
  for (const token of args) {
    if (token === "--new" || token.startsWith("--new=")) {
      throw new Error("R12 硬安全约束拦截：复用机器与长任务严禁携带 --new 参数。");
    }
  }
}

export function computeReclaimWarningLevelR12(
  remainingSeconds: number,
  reclaimMarginSeconds: number,
): ColabReclaimWarningLevelR12 {
  if (remainingSeconds <= 0) return "expired";
  if (remainingSeconds <= Math.max(0, reclaimMarginSeconds)) return "critical";
  if (remainingSeconds <= Math.max(0, reclaimMarginSeconds) * 2) return "caution";
  return "safe";
}

/**
 * Idempotent schema bootstrap for R12 (#60).
 * Deliberately kept outside `src/storage/migrations.ts` so schemaVersion stays strictly at 5.
 */
export function ensureColabReuseLongJobSchemaR12(db: HubDatabase): void {
  const conn = db.getConnection();
  conn.exec(`
    CREATE TABLE IF NOT EXISTS colab_reuse_handoffs_r12 (
      handoff_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      account_alias TEXT NOT NULL,
      runtime_id TEXT NOT NULL,
      session_name TEXT NOT NULL,
      endpoint TEXT NULL,
      hardware TEXT NOT NULL,
      ownership TEXT NOT NULL,
      release_policy TEXT NOT NULL,
      selected_content_summary TEXT NOT NULL DEFAULT '',
      selected_paths_json TEXT NOT NULL DEFAULT '[]',
      health_state TEXT NOT NULL DEFAULT 'healthy',
      status TEXT NOT NULL DEFAULT 'active',
      created_at TEXT NOT NULL,
      revoked_at TEXT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_colab_reuse_handoffs_r12_project
      ON colab_reuse_handoffs_r12 (project_id, updated_at DESC);

    CREATE INDEX IF NOT EXISTS idx_colab_reuse_handoffs_r12_runtime
      ON colab_reuse_handoffs_r12 (runtime_id, updated_at DESC);

    CREATE TABLE IF NOT EXISTS colab_long_jobs_r12 (
      job_id TEXT PRIMARY KEY,
      handoff_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      job_name TEXT NOT NULL,
      account_alias TEXT NOT NULL,
      runtime_id TEXT NOT NULL,
      session_name TEXT NOT NULL,
      endpoint TEXT NULL,
      hardware TEXT NOT NULL,
      ownership TEXT NOT NULL,
      release_policy TEXT NOT NULL,
      status TEXT NOT NULL,
      stages_json TEXT NOT NULL,
      current_stage TEXT NULL,
      last_heartbeat_at TEXT NULL,
      heartbeat_lease_seconds INTEGER NOT NULL DEFAULT 90,
      heartbeat_sequence INTEGER NOT NULL DEFAULT 0,
      started_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      finished_at TEXT NULL,
      max_duration_seconds INTEGER NOT NULL DEFAULT 1800,
      reclaim_margin_seconds INTEGER NOT NULL DEFAULT 180,
      disposition_status TEXT NOT NULL DEFAULT 'pending',
      disposition_notice TEXT NOT NULL DEFAULT '',
      release_evidence_json TEXT NULL,
      new_runtime_calls INTEGER NOT NULL DEFAULT 0,
      external_release_calls INTEGER NOT NULL DEFAULT 0,
      sleep_detected INTEGER NOT NULL DEFAULT 0,
      restart_recovered INTEGER NOT NULL DEFAULT 0,
      revocation_blocked INTEGER NOT NULL DEFAULT 0,
      last_event_summary TEXT NOT NULL DEFAULT '',
      error_code TEXT NULL,
      error_message TEXT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_colab_long_jobs_r12_project
      ON colab_long_jobs_r12 (project_id, updated_at DESC);

    CREATE INDEX IF NOT EXISTS idx_colab_long_jobs_r12_runtime
      ON colab_long_jobs_r12 (runtime_id, updated_at DESC);

    CREATE TABLE IF NOT EXISTS colab_long_job_checkpoints_r12 (
      checkpoint_id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL REFERENCES colab_long_jobs_r12(job_id) ON DELETE CASCADE,
      runtime_id TEXT NOT NULL,
      stage_id TEXT NOT NULL,
      stage_index INTEGER NOT NULL,
      artifact_name TEXT NOT NULL,
      artifact_sha256 TEXT NOT NULL,
      size_bytes INTEGER NOT NULL DEFAULT 0,
      saved_at TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      UNIQUE (job_id, stage_id)
    );

    CREATE INDEX IF NOT EXISTS idx_colab_long_job_checkpoints_r12_job
      ON colab_long_job_checkpoints_r12 (job_id, stage_index ASC);

    CREATE TABLE IF NOT EXISTS colab_long_job_stage_runs_r12 (
      job_id TEXT NOT NULL REFERENCES colab_long_jobs_r12(job_id) ON DELETE CASCADE,
      stage_id TEXT NOT NULL,
      stage_index INTEGER NOT NULL,
      status TEXT NOT NULL,
      execution_count INTEGER NOT NULL DEFAULT 0,
      completed_at TEXT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (job_id, stage_id)
    );
  `);
}

interface StoredHandoffRowR12 {
  handoff_id: string;
  project_id: string;
  account_alias: string;
  runtime_id: string;
  session_name: string;
  endpoint: string | null;
  hardware: string;
  ownership: ColabReuseOwnershipR12;
  release_policy: ColabReuseReleasePolicyR12;
  selected_content_summary: string;
  selected_paths_json: string;
  health_state: ColabReuseHealthStateR12;
  status: "active" | "revoked";
  created_at: string;
  revoked_at: string | null;
  updated_at: string;
}

interface StoredJobRowR12 {
  job_id: string;
  handoff_id: string;
  project_id: string;
  job_name: string;
  account_alias: string;
  runtime_id: string;
  session_name: string;
  endpoint: string | null;
  hardware: string;
  ownership: ColabReuseOwnershipR12;
  release_policy: ColabReuseReleasePolicyR12;
  status: ColabLongJobStatusR12;
  stages_json: string;
  current_stage: string | null;
  last_heartbeat_at: string | null;
  heartbeat_lease_seconds: number;
  heartbeat_sequence: number;
  started_at: string;
  updated_at: string;
  finished_at: string | null;
  max_duration_seconds: number;
  reclaim_margin_seconds: number;
  disposition_status: ColabLongJobDispositionStatusR12;
  disposition_notice: string;
  release_evidence_json: string | null;
  new_runtime_calls: number;
  external_release_calls: number;
  sleep_detected: number;
  restart_recovered: number;
  revocation_blocked: number;
  last_event_summary: string;
  error_code: string | null;
  error_message: string | null;
}

interface StoredCheckpointRowR12 {
  checkpoint_id: string;
  job_id: string;
  runtime_id: string;
  stage_id: string;
  stage_index: number;
  artifact_name: string;
  artifact_sha256: string;
  size_bytes: number;
  saved_at: string;
  note: string;
}

interface StoredStageRunRowR12 {
  job_id: string;
  stage_id: string;
  stage_index: number;
  status: string;
  execution_count: number;
  completed_at: string | null;
  updated_at: string;
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export interface ColabReuseLongJobStatsR12 {
  whoamiCalls: number;
  sessionsCalls: number;
  newRuntimeCalls: number;
  stopCalls: number;
  externalReleaseCalls: number;
  duplicateStageExecutions: number;
  sleepDetections: number;
  revocationBlocks: number;
}

export interface ColabReuseLongJobServiceOptionsR12 {
  db: HubDatabase;
  runner?: ColabCliRunner;
  runtimeLedger?: ColabRuntimeLedger;
  clock?: () => Date;
  controlTimeoutMs?: number;
  stopTimeoutMs?: number;
}

export interface HandoffRuntimeInputR12 {
  projectId: string;
  runtimeId: string;
  sessionName: string;
  endpoint?: string | null;
  hardware?: string;
  accountAlias?: string;
  expectedAccountAlias?: string;
  ownership: ColabReuseOwnershipR12;
  releasePolicy?: ColabReuseReleasePolicyR12;
  explicitReleaseAuthorized?: boolean;
  selectedContentSummary?: string;
  selectedPaths?: string[];
  healthState?: ColabReuseHealthStateR12;
  callerRole: "panel" | "agent";
}

export interface StartLongJobInputR12 {
  projectId: string;
  handoffId: string;
  jobId?: string;
  jobName?: string;
  stages?: ColabLongJobStageSpecR12[];
  maxDurationSeconds?: number;
  reclaimMarginSeconds?: number;
  heartbeatLeaseSeconds?: number;
  callerRole: "panel" | "agent";
}

export interface RunStageInputR12 {
  projectId: string;
  jobId: string;
  stageId?: string;
  artifactName?: string;
  artifactPayload?: string;
  skipCheckpoint?: boolean;
  callerRole: "panel" | "agent";
}

export interface ResumeLongJobInputR12 {
  projectId: string;
  jobId: string;
  runtimeId?: string;
  confirmRestartFromStart?: boolean;
  runRemainingStages?: boolean;
  callerRole: "panel" | "agent";
}

export class ColabReuseLongJobService {
  readonly stats: ColabReuseLongJobStatsR12 = {
    whoamiCalls: 0,
    sessionsCalls: 0,
    newRuntimeCalls: 0,
    stopCalls: 0,
    externalReleaseCalls: 0,
    duplicateStageExecutions: 0,
    sleepDetections: 0,
    revocationBlocks: 0,
  };

  private readonly db: HubDatabase;
  private readonly runner?: ColabCliRunner;
  private readonly runtimeLedger?: ColabRuntimeLedger;
  private readonly clock: () => Date;
  private readonly controlTimeoutMs: number;
  private readonly stopTimeoutMs: number;

  constructor(options: ColabReuseLongJobServiceOptionsR12) {
    this.db = options.db;
    this.runner = options.runner;
    this.runtimeLedger = options.runtimeLedger;
    this.clock = options.clock ?? (() => new Date());
    this.controlTimeoutMs = options.controlTimeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS;
    this.stopTimeoutMs = options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
    ensureColabReuseLongJobSchemaR12(this.db);
  }

  private now(): Date {
    return this.clock();
  }

  private nowIso(): string {
    return this.now().toISOString();
  }

  private async execControlledReadOrStop(
    subcommandArgs: readonly string[],
    timeoutMs: number,
  ): Promise<ColabCliExecResult | null> {
    if (!this.runner) return null;
    assertNoNewRuntimeCommandR12(subcommandArgs);
    assertNoStopAllFlag(subcommandArgs);
    const safeArgs = assertControlledColabExecArgs(subcommandArgs);
    const located = await this.runner.locate();
    if (!located.found) return null;
    const sub = safeArgs[0]?.toLowerCase();
    if (sub === "whoami") this.stats.whoamiCalls += 1;
    else if (sub === "sessions") this.stats.sessionsCalls += 1;
    else if (sub === "stop") this.stats.stopCalls += 1;
    return this.runner.exec(located.executablePath, safeArgs, { timeoutMs });
  }

  /**
   * Cross-checks existing local runtime ledgers to prevent an external instance
   * from ever being mislabeled as `hub_owned`.
   */
  private lookupLedgerOwnership(runtimeId: string, sessionName: string): ColabReuseOwnershipR12 | null {
    const conn = this.db.getConnection();
    if (tableExists(this.db, "colab_owned_runtimes")) {
      const owned = conn
        .prepare(
          "SELECT origin FROM colab_owned_runtimes WHERE runtime_id = ? OR session_name = ? LIMIT 1",
        )
        .get(runtimeId, sessionName) as { origin?: string } | undefined;
      if (owned?.origin === "hub_owned") return "hub_owned";
    }
    if (tableExists(this.db, "colab_daily_runtimes")) {
      const daily = conn
        .prepare(
          "SELECT ownership FROM colab_daily_runtimes WHERE runtime_id = ? OR session_name = ? LIMIT 1",
        )
        .get(runtimeId, sessionName) as { ownership?: string } | undefined;
      if (daily?.ownership === "hub_owned") return "hub_owned";
      if (daily?.ownership === "external_owned") return "external_user_owned";
    }
    if (tableExists(this.db, "colab_standalone_runtimes")) {
      const standalone = conn
        .prepare(
          "SELECT ownership FROM colab_standalone_runtimes WHERE runtime_id = ? OR session_name = ? LIMIT 1",
        )
        .get(runtimeId, sessionName) as { ownership?: string } | undefined;
      if (standalone?.ownership === "hub_owned") return "hub_owned";
      if (standalone?.ownership) return "external_user_owned";
    }
    return null;
  }

  private async verifyAccountAlias(input: {
    declared?: string;
    expected?: string;
  }): Promise<{ ok: true; accountAlias: string } | { ok: false; message: string }> {
    let liveAlias: string | null = null;
    const whoamiRes = await this.execControlledReadOrStop(["whoami"], this.controlTimeoutMs);
    if (whoamiRes && !whoamiRes.timedOut && whoamiRes.exitCode === 0) {
      const parsed = parseColabWhoamiOutput(whoamiRes.stdout);
      if (parsed.ok && parsed.data.accountVerified && parsed.data.maskedAccountAlias) {
        liveAlias = parsed.data.maskedAccountAlias;
      }
    }

    const toComparableAlias = (raw?: string): string | null => {
      if (!raw || !raw.trim()) return null;
      const trimmed = raw.trim();
      if (trimmed.includes("@")) {
        return maskEmailToSafeAlias(trimmed, "oauth2");
      }
      return normalizeAccountAlias(trimmed);
    };

    const declaredAlias = toComparableAlias(input.declared);
    const expectedAlias = toComparableAlias(input.expected);

    if (expectedAlias && liveAlias && expectedAlias !== liveAlias) {
      return {
        ok: false,
        message: "账号一致性核对失败：当前登录账号与预期复用账号不一致，已拒绝移交（不触发新建）。",
      };
    }
    if (declaredAlias && liveAlias && declaredAlias !== liveAlias) {
      return {
        ok: false,
        message: "账号一致性核对失败：指定移交账号与当前会话账号不一致，已拒绝移交（不触发新建）。",
      };
    }
    if (expectedAlias && declaredAlias && expectedAlias !== declaredAlias) {
      return {
        ok: false,
        message: "账号一致性核对失败：移交账号与预期账号不匹配，已阻断复用。",
      };
    }

    return {
      ok: true,
      accountAlias: liveAlias ?? declaredAlias ?? expectedAlias ?? "acct_unverified",
    };
  }

  private async checkSessionAlive(sessionName: string): Promise<{
    checked: boolean;
    alive: boolean;
    endpoint?: string | null;
    hardware?: string | null;
    remainingBackendSessionsCount?: number | null;
    reason?: string;
  }> {
    if (!this.runner) {
      return { checked: false, alive: true, remainingBackendSessionsCount: null };
    }
    const res = await this.execControlledReadOrStop(["sessions"], this.controlTimeoutMs);
    if (!res) {
      return { checked: false, alive: true, remainingBackendSessionsCount: null };
    }
    if (res.timedOut || res.exitCode !== 0) {
      return {
        checked: true,
        alive: false,
        remainingBackendSessionsCount: null,
        reason: "无法向服务端核实会话存活状态，保守按不可用处理（不新建实例）。",
      };
    }
    const parsed = parseColabSessionsOutput(res.stdout);
    if (!parsed.ok) {
      return {
        checked: true,
        alive: false,
        remainingBackendSessionsCount: null,
        reason: "服务端会话列表解析异常，保守按不可用处理（不新建实例）。",
      };
    }
    const found = parsed.data.find((s) => s.sessionName === sessionName);
    if (!found) {
      return {
        checked: true,
        alive: false,
        remainingBackendSessionsCount: parsed.data.length,
        reason: `服务端会话列表中未找到原实例「${strictSanitizeTextR12(sessionName, 48)}」，可能已被回收或释放。`,
      };
    }
    return {
      checked: true,
      alive: true,
      endpoint: found.endpoint || null,
      hardware: found.hardware || null,
      remainingBackendSessionsCount: parsed.data.length,
    };
  }

  private mapHandoffRow(row: StoredHandoffRowR12): ColabReuseHandoffViewR12 {
    return {
      handoffId: row.handoff_id,
      projectId: row.project_id,
      accountAlias: row.account_alias,
      runtimeId: row.runtime_id,
      sessionName: row.session_name,
      endpoint: row.endpoint,
      hardware: row.hardware,
      ownership: row.ownership,
      ownershipLabel: COLAB_REUSE_OWNERSHIP_LABELS_R12[row.ownership] ?? row.ownership,
      releasePolicy: row.release_policy,
      releasePolicyLabel:
        COLAB_REUSE_RELEASE_POLICY_LABELS_R12[row.release_policy] ?? row.release_policy,
      selectedContentSummary: row.selected_content_summary,
      selectedPaths: safeJsonParse<string[]>(row.selected_paths_json, []),
      healthState: row.health_state,
      healthLabel: COLAB_REUSE_HEALTH_LABELS_R12[row.health_state] ?? row.health_state,
      status: row.status,
      createdAt: row.created_at,
      revokedAt: row.revoked_at,
      updatedAt: row.updated_at,
    };
  }

  private mapCheckpointRow(row: StoredCheckpointRowR12): ColabLongJobCheckpointR12 {
    return {
      checkpointId: row.checkpoint_id,
      jobId: row.job_id,
      runtimeId: row.runtime_id,
      stageId: row.stage_id,
      stageIndex: Number(row.stage_index),
      artifactName: row.artifact_name,
      artifactSha256: row.artifact_sha256,
      shortSha256: row.artifact_sha256.slice(0, 12),
      sizeBytes: Number(row.size_bytes),
      savedAt: row.saved_at,
      note: row.note,
    };
  }

  private mapJobRow(row: StoredJobRowR12): ColabLongJobViewR12 {
    const conn = this.db.getConnection();
    const stages = safeJsonParse<ColabLongJobStageSpecR12[]>(row.stages_json, [...DEFAULT_STAGES]);
    const checkpointRows = conn
      .prepare(
        "SELECT * FROM colab_long_job_checkpoints_r12 WHERE job_id = ? ORDER BY stage_index ASC",
      )
      .all(row.job_id) as unknown as StoredCheckpointRowR12[];
    const checkpoints = checkpointRows.map((c) => this.mapCheckpointRow(c));
    const latestCheckpoint = checkpoints.length > 0 ? checkpoints[checkpoints.length - 1]! : null;

    const stageRunRows = conn
      .prepare(
        "SELECT * FROM colab_long_job_stage_runs_r12 WHERE job_id = ? ORDER BY stage_index ASC",
      )
      .all(row.job_id) as unknown as StoredStageRunRowR12[];

    const completedStages = stageRunRows
      .filter((r) => r.status === "completed")
      .map((r) => r.stage_id);
    const stageExecutionCounts: Record<string, number> = {};
    let duplicateStageExecutions = 0;
    for (const sr of stageRunRows) {
      const cnt = Number(sr.execution_count);
      stageExecutionCounts[sr.stage_id] = cnt;
      if (cnt > 1) {
        duplicateStageExecutions += cnt - 1;
      }
    }

    const totalStages = Math.max(1, stages.length);
    const progressPercent =
      row.status === "completed"
        ? 100
        : Math.min(99, Math.round((completedStages.length / totalStages) * 100));

    const nowMs = this.now().getTime();
    const startedMs = Date.parse(row.started_at);
    const finishedMs = row.finished_at ? Date.parse(row.finished_at) : nowMs;
    const elapsedSeconds = Number.isFinite(startedMs)
      ? Math.max(0, Math.floor((finishedMs - startedMs) / 1000))
      : 0;
    const maxDurationSeconds = Math.max(1, Number(row.max_duration_seconds));
    const remainingSeconds = Math.max(0, maxDurationSeconds - elapsedSeconds);
    const reclaimMarginSeconds = Math.max(0, Number(row.reclaim_margin_seconds));
    const reclaimWarningLevel = computeReclaimWarningLevelR12(
      remainingSeconds,
      reclaimMarginSeconds,
    );

    const lastHbMs = row.last_heartbeat_at ? Date.parse(row.last_heartbeat_at) : NaN;
    const heartbeatLeaseSeconds = Math.max(10, Number(row.heartbeat_lease_seconds));
    const heartbeatStale =
      row.status === "running" &&
      Number.isFinite(lastHbMs) &&
      (nowMs - lastHbMs) / 1000 > heartbeatLeaseSeconds;

    let recoveryMode: ColabLongJobRecoveryModeR12 = "resume_from_checkpoint";
    if (row.status === "completed") {
      recoveryMode = "completed";
    } else if (row.status === "paused_revoked" || row.revocation_blocked === 1) {
      recoveryMode = "revoked";
    } else if (row.status === "runtime_lost") {
      recoveryMode = "runtime_lost";
    } else if (checkpoints.length === 0) {
      recoveryMode = "no_checkpoint_recoverable_only_from_start";
    }

    return {
      jobId: row.job_id,
      handoffId: row.handoff_id,
      projectId: row.project_id,
      jobName: row.job_name,
      accountAlias: row.account_alias,
      runtimeId: row.runtime_id,
      sessionName: row.session_name,
      endpoint: row.endpoint,
      hardware: row.hardware,
      ownership: row.ownership,
      ownershipLabel: COLAB_REUSE_OWNERSHIP_LABELS_R12[row.ownership] ?? row.ownership,
      releasePolicy: row.release_policy,
      releasePolicyLabel:
        COLAB_REUSE_RELEASE_POLICY_LABELS_R12[row.release_policy] ?? row.release_policy,
      status: row.status,
      statusLabel: COLAB_LONG_JOB_STATUS_LABELS_R12[row.status] ?? row.status,
      stages,
      completedStages,
      currentStage: row.current_stage,
      stageExecutionCounts,
      duplicateStageExecutions,
      progressPercent,
      lastHeartbeatAt: row.last_heartbeat_at,
      heartbeatLeaseSeconds,
      heartbeatSequence: Number(row.heartbeat_sequence),
      heartbeatStale,
      latestCheckpoint,
      checkpoints,
      hasValidCheckpoint: checkpoints.length > 0,
      recoveryMode,
      startedAt: row.started_at,
      updatedAt: row.updated_at,
      finishedAt: row.finished_at,
      maxDurationSeconds,
      elapsedSeconds,
      remainingSeconds,
      reclaimMarginSeconds,
      reclaimWarningLevel,
      reclaimWarningLabel: COLAB_RECLAIM_WARNING_LABELS_R12[reclaimWarningLevel],
      dispositionStatus: row.disposition_status,
      dispositionStatusLabel:
        COLAB_LONG_JOB_DISPOSITION_LABELS_R12[row.disposition_status] ?? row.disposition_status,
      dispositionNotice: row.disposition_notice,
      releaseEvidence: safeJsonParse<ColabReleaseEvidenceView | null>(
        row.release_evidence_json,
        null,
      ),
      newRuntimeCalls: Number(row.new_runtime_calls),
      externalReleaseCalls: Number(row.external_release_calls),
      sleepDetected: row.sleep_detected === 1,
      restartRecovered: row.restart_recovered === 1,
      revocationBlocked: row.revocation_blocked === 1,
      lastEventSummary: row.last_event_summary,
      errorCode: row.error_code,
      errorMessage: row.error_message,
    };
  }

  getHandoff(projectId: string, handoffId: string): ColabReuseHandoffViewR12 | null {
    const row = this.db
      .getConnection()
      .prepare("SELECT * FROM colab_reuse_handoffs_r12 WHERE project_id = ? AND handoff_id = ?")
      .get(projectId, handoffId) as StoredHandoffRowR12 | undefined;
    return row ? this.mapHandoffRow(row) : null;
  }

  getJob(projectId: string, jobId: string): ColabLongJobViewR12 | null {
    const row = this.db
      .getConnection()
      .prepare("SELECT * FROM colab_long_jobs_r12 WHERE project_id = ? AND job_id = ?")
      .get(projectId, jobId) as StoredJobRowR12 | undefined;
    return row ? this.mapJobRow(row) : null;
  }

  listHandoffs(projectId: string, limit = 12): ColabReuseHandoffViewR12[] {
    const rows = this.db
      .getConnection()
      .prepare(
        "SELECT * FROM colab_reuse_handoffs_r12 WHERE project_id = ? ORDER BY updated_at DESC LIMIT ?",
      )
      .all(projectId, Math.max(1, Math.min(50, limit))) as unknown as StoredHandoffRowR12[];
    return rows.map((r) => this.mapHandoffRow(r));
  }

  listJobs(projectId: string, limit = 12): ColabLongJobViewR12[] {
    const rows = this.db
      .getConnection()
      .prepare(
        `SELECT * FROM colab_long_jobs_r12
         WHERE project_id = ?
         ORDER BY CASE disposition_status
           WHEN 'release_pending' THEN 0
           ELSE 1
         END,
         updated_at DESC
         LIMIT ?`,
      )
      .all(projectId, Math.max(1, Math.min(50, limit))) as unknown as StoredJobRowR12[];
    return rows.map((r) => this.mapJobRow(r));
  }

  getSummary(projectId: string): ColabLongJobSummaryR12 {
    const handoffs = this.listHandoffs(projectId, 12);
    const jobs = this.listJobs(projectId, 12);
    const activeJob = jobs.find(
      (j) =>
        j.status === "running" ||
        j.status === "suspended_sleep" ||
        j.status === "interrupted_disconnected" ||
        j.status === "interrupted_no_checkpoint",
    );
    const pendingReleaseCount = jobs.filter((j) => j.dispositionStatus === "release_pending").length;
    const newRuntimeCallsTotal = jobs.reduce((acc, j) => acc + j.newRuntimeCalls, 0);
    const externalReleaseCallsTotal = jobs.reduce((acc, j) => acc + j.externalReleaseCalls, 0);

    let nextAction = "先选择单个健康实例并完成选择性移交，再在复用实例上启动长任务。";
    if (pendingReleaseCount > 0) {
      nextAction = "有自建实例待确认释放，请立即点击「复查释放状态」核实已停止。";
    } else if (activeJob) {
      if (activeJob.status === "suspended_sleep") {
        nextAction = "检测到主机睡眠唤醒，请核验原实例存活后按原任务编号恢复。";
      } else if (activeJob.status === "interrupted_no_checkpoint") {
        nextAction = "任务中断前尚未写出检查点，需本人确认后才可从头重新运行。";
      } else if (activeJob.status === "interrupted_disconnected") {
        nextAction = "长任务已断线，可按原任务编号从最近检查点续跑（零重复执行已完成阶段）。";
      } else {
        nextAction = "长任务正在复用实例上受监督运行，可实时查看心跳、检查点与回收余量。";
      }
    } else if (handoffs.some((h) => h.status === "active")) {
      nextAction = "已存在可用移交实例，可直接启动受监督长任务（零新建实例）。";
    }

    return {
      handoffs,
      jobs,
      activeJobId: activeJob?.jobId ?? null,
      pendingReleaseCount,
      newRuntimeCallsTotal,
      externalReleaseCallsTotal,
      nextAction,
      updatedAt: this.nowIso(),
    };
  }

  listReleasePendingAlertsForProject(projectId: string): ColabReleasePendingAlertView[] {
    const rows = this.db
      .getConnection()
      .prepare(
        `SELECT * FROM colab_long_jobs_r12
         WHERE project_id = ? AND disposition_status = 'release_pending'
         ORDER BY updated_at DESC`,
      )
      .all(projectId) as unknown as StoredJobRowR12[];

    return rows.map((row) => {
      const evidence = safeJsonParse<ColabReleaseEvidenceView | null>(
        row.release_evidence_json,
        null,
      );
      return {
        runtimeId: row.runtime_id,
        jobId: row.job_id,
        stepId: "r12-long-job",
        sessionName: row.session_name,
        endpoint: row.endpoint,
        hardware: row.hardware,
        message:
          evidence?.summary ??
          row.disposition_notice ??
          `自建 Colab 复用实例 [${row.session_name}] 停机尚未经服务端会话列表证实，仍可能持续计费，请立即核对。`,
        officialManageUrl: evidence?.officialManageUrl ?? COLAB_OFFICIAL_URL,
        manualVerifySteps:
          evidence?.manualVerifySteps && evidence.manualVerifySteps.length > 0
            ? evidence.manualVerifySteps
            : buildDefaultManualVerifySteps(row.session_name, row.endpoint),
        detectedAt: row.updated_at,
      };
    });
  }

  private buildResult(params: {
    action: ColabLongJobActionR12;
    ok: boolean;
    projectId: string;
    handoff?: ColabReuseHandoffViewR12 | null;
    job?: ColabLongJobViewR12 | null;
    errorCode?: string;
    message: string;
  }): ColabLongJobOperationResultR12 {
    return {
      action: params.action,
      ok: params.ok,
      summary: this.getSummary(params.projectId),
      ...(params.handoff !== undefined ? { handoff: params.handoff } : {}),
      ...(params.job !== undefined ? { job: params.job } : {}),
      ...(params.errorCode ? { errorCode: params.errorCode } : {}),
      message: strictSanitizeTextR12(params.message, 320),
      liveVerificationStatus: "NOT_RUN",
    };
  }

  /**
   * 1. Selective runtime & content handoff (strictly NO escalation, NO new runtime creation).
   */
  async handoffRuntime(input: HandoffRuntimeInputR12): Promise<ColabLongJobOperationResultR12> {
    if (input.callerRole === "agent") {
      return this.buildResult({
        action: "handoff",
        ok: false,
        projectId: input.projectId,
        errorCode: COLAB_REUSE_R12_ERROR_CODES.PERMISSION_ESCALATION_DENIED,
        message:
          "权限边界拦截：选择性移交现有或外部 Colab 实例必须由本人在右栏显式发起，Agent 不得自行登记移交授权。",
      });
    }
    const runtimeId = strictSanitizeTextR12(input.runtimeId?.trim() ?? "", 64);
    const sessionNameRaw = input.sessionName?.trim() ?? "";
    if (!runtimeId || !sessionNameRaw) {
      return this.buildResult({
        action: "handoff",
        ok: false,
        projectId: input.projectId,
        errorCode: COLAB_REUSE_R12_ERROR_CODES.RUNTIME_UNAVAILABLE,
        message: "必须显式指定单个目标实例编号（runtimeId）与会话名（sessionName）。",
      });
    }

    let sessionName: string;
    try {
      sessionName = validateHubColabSessionName(sessionNameRaw);
    } catch {
      // Allow external user-owned session names with conservative safe characters
      if (input.ownership === "external_user_owned" && /^[A-Za-z0-9][A-Za-z0-9._-]{1,62}$/.test(sessionNameRaw)) {
        sessionName = sessionNameRaw;
      } else {
        return this.buildResult({
          action: "handoff",
          ok: false,
          projectId: input.projectId,
          errorCode: COLAB_REUSE_R12_ERROR_CODES.RUNTIME_NOT_REUSABLE,
          message: "会话名称格式不合法，已拒绝移交。",
        });
      }
    }

    // Account consistency check
    const acct = await this.verifyAccountAlias({
      declared: input.accountAlias,
      expected: input.expectedAccountAlias,
    });
    if (!acct.ok) {
      return this.buildResult({
        action: "handoff",
        ok: false,
        projectId: input.projectId,
        errorCode: COLAB_REUSE_R12_ERROR_CODES.ACCOUNT_MISMATCH,
        message: acct.message,
      });
    }

    // Ownership cross-check against local ledgers (never mislabel external as hub_owned)
    const ledgerOwnership = this.lookupLedgerOwnership(runtimeId, sessionName);
    let effectiveOwnership: ColabReuseOwnershipR12 = input.ownership;
    if (ledgerOwnership === "external_user_owned" && input.ownership === "hub_owned") {
      return this.buildResult({
        action: "handoff",
        ok: false,
        projectId: input.projectId,
        errorCode: COLAB_REUSE_R12_ERROR_CODES.PERMISSION_ESCALATION_DENIED,
        message: "归属核对失败：台账显示该实例为外部用户自建实例，禁止冒标为 Hub 自建实例。",
      });
    }
    if (ledgerOwnership === "external_user_owned") {
      effectiveOwnership = "external_user_owned";
    }

    // Health / reusability check
    const healthState: ColabReuseHealthStateR12 = input.healthState ?? "healthy";
    if (!REUSABLE_HEALTH_STATES.has(healthState)) {
      return this.buildResult({
        action: "handoff",
        ok: false,
        projectId: input.projectId,
        errorCode: COLAB_REUSE_R12_ERROR_CODES.RUNTIME_NOT_REUSABLE,
        message: `目标实例当前状态为「${COLAB_REUSE_HEALTH_LABELS_R12[healthState] ?? healthState}」，不可用于复用移交（零新建实例）。`,
      });
    }

    // Live session check when runner is available
    const sessionCheck = await this.checkSessionAlive(sessionName);
    if (sessionCheck.checked && !sessionCheck.alive) {
      return this.buildResult({
        action: "handoff",
        ok: false,
        projectId: input.projectId,
        errorCode: COLAB_REUSE_R12_ERROR_CODES.RUNTIME_UNAVAILABLE,
        message: sessionCheck.reason ?? "原实例在服务端已不可用，已拒绝移交（不触发新建）。",
      });
    }

    // Release permission guard (default NO escalation!)
    const requestedPolicy: ColabReuseReleasePolicyR12 = input.releasePolicy ?? "keep_for_user";
    if (requestedPolicy === "release_after_run") {
      if (effectiveOwnership === "external_user_owned") {
        return this.buildResult({
          action: "handoff",
          ok: false,
          projectId: input.projectId,
          errorCode: COLAB_REUSE_R12_ERROR_CODES.PERMISSION_ESCALATION_DENIED,
          message:
            "权限边界拦截：外部用户自建实例禁止授权完成后自动释放，已拒绝扩权（仅支持只读复用或保留实例）。",
        });
      }
      if (!input.explicitReleaseAuthorized) {
        return this.buildResult({
          action: "handoff",
          ok: false,
          projectId: input.projectId,
          errorCode: COLAB_REUSE_R12_ERROR_CODES.PERMISSION_ESCALATION_DENIED,
          message:
            "权限边界拦截：Agent 或未显式确认的移交请求无权开启完成后释放权限，请在右栏由本人显式授权。",
        });
      }
    }

    const safePaths = (input.selectedPaths ?? [])
      .map((p) => strictSanitizeTextR12(String(p).trim(), 180))
      .filter((p) => p.length > 0)
      .slice(0, 20);
    const contentSummary = strictSanitizeTextR12(
      input.selectedContentSummary?.trim() ||
        (safePaths.length > 0 ? `已选择 ${safePaths.length} 项上下文文件` : "仅移交指定实例上下文"),
      200,
    );
    const hardware = strictSanitizeTextR12(
      sessionCheck.hardware || input.hardware || "t4",
      32,
    ).toLowerCase();
    const endpoint = sessionCheck.endpoint ?? (input.endpoint ? strictSanitizeTextR12(input.endpoint, 96) : null);

    const handoffId = generateId("hof12");
    const nowIso = this.nowIso();

    this.db.runInTransaction((conn) => {
      conn
        .prepare(
          `INSERT INTO colab_reuse_handoffs_r12 (
            handoff_id, project_id, account_alias, runtime_id, session_name, endpoint,
            hardware, ownership, release_policy, selected_content_summary, selected_paths_json,
            health_state, status, created_at, revoked_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'healthy', 'active', ?, NULL, ?)`,
        )
        .run(
          handoffId,
          input.projectId,
          acct.accountAlias,
          runtimeId,
          sessionName,
          endpoint,
          hardware,
          effectiveOwnership,
          requestedPolicy,
          contentSummary,
          JSON.stringify(safePaths),
          nowIso,
          nowIso,
        );
      this.db.bumpStateVersionInTx();
    });

    const handoff = this.getHandoff(input.projectId, handoffId)!;
    return this.buildResult({
      action: "handoff",
      ok: true,
      projectId: input.projectId,
      handoff,
      message: `已完成选择性移交：实例 ${sessionName}（${COLAB_REUSE_OWNERSHIP_LABELS_R12[effectiveOwnership]} · ${COLAB_REUSE_RELEASE_POLICY_LABELS_R12[requestedPolicy]}），未新建任何实例。`,
    });
  }

  /**
   * Revokes a handoff authorization immediately. Any active/suspended long job bound
   * to this handoff is immediately paused with its checkpoints preserved.
   */
  revokeHandoff(projectId: string, handoffId: string): ColabLongJobOperationResultR12 {
    const existing = this.getHandoff(projectId, handoffId);
    if (!existing) {
      return this.buildResult({
        action: "revoke_handoff",
        ok: false,
        projectId,
        errorCode: COLAB_REUSE_R12_ERROR_CODES.HANDOFF_NOT_FOUND,
        message: "未找到对应的移交授权记录。",
      });
    }
    const nowIso = this.nowIso();
    this.db.runInTransaction((conn) => {
      conn
        .prepare(
          `UPDATE colab_reuse_handoffs_r12
           SET status = 'revoked', revoked_at = ?, updated_at = ?
           WHERE project_id = ? AND handoff_id = ?`,
        )
        .run(nowIso, nowIso, projectId, handoffId);

      // Immediately pause any non-terminal jobs bound to this handoff without releasing VM
      conn
        .prepare(
          `UPDATE colab_long_jobs_r12
           SET status = 'paused_revoked',
               revocation_blocked = 1,
               disposition_status = 'kept_for_user',
               disposition_notice = '授权已撤销：已立即拦截后续阶段与自动释放，保留已落盘检查点与原实例。',
               last_event_summary = '用户撤销移交授权，已立即暂停后续执行。',
               error_code = ?,
               error_message = '移交授权已撤销，禁止继续执行或自动释放。',
               updated_at = ?
           WHERE project_id = ? AND handoff_id = ?
             AND status IN ('handed_off', 'running', 'suspended_sleep', 'interrupted_disconnected', 'interrupted_no_checkpoint')`,
        )
        .run(COLAB_REUSE_R12_ERROR_CODES.PERMISSION_REVOKED, nowIso, projectId, handoffId);
      this.db.bumpStateVersionInTx();
    });

    this.stats.revocationBlocks += 1;
    const updated = this.getHandoff(projectId, handoffId)!;
    return this.buildResult({
      action: "revoke_handoff",
      ok: true,
      projectId,
      handoff: updated,
      message: "已撤销移交授权：关联长任务已立即暂停，保留已落盘检查点且未触发释放。",
    });
  }

  /**
   * 2. Start a supervised long job strictly bound to an active handoff (zero new runtimes).
   */
  async startLongJob(input: StartLongJobInputR12): Promise<ColabLongJobOperationResultR12> {
    const handoff = this.getHandoff(input.projectId, input.handoffId);
    if (!handoff) {
      return this.buildResult({
        action: "start",
        ok: false,
        projectId: input.projectId,
        errorCode: COLAB_REUSE_R12_ERROR_CODES.HANDOFF_NOT_FOUND,
        message: "未找到对应的实例移交授权，已拒绝启动长任务（零新建实例）。",
      });
    }
    if (handoff.status === "revoked") {
      this.stats.revocationBlocks += 1;
      return this.buildResult({
        action: "start",
        ok: false,
        projectId: input.projectId,
        handoff,
        errorCode: COLAB_REUSE_R12_ERROR_CODES.PERMISSION_REVOKED,
        message: "该移交授权已被撤销，禁止启动长任务。",
      });
    }
    if (!REUSABLE_HEALTH_STATES.has(handoff.healthState)) {
      return this.buildResult({
        action: "start",
        ok: false,
        projectId: input.projectId,
        handoff,
        errorCode: COLAB_REUSE_R12_ERROR_CODES.RUNTIME_NOT_REUSABLE,
        message: "移交实例状态不健康，无法启动长任务（零新建实例）。",
      });
    }

    // Verify runtime is still alive on server before starting
    const sessionCheck = await this.checkSessionAlive(handoff.sessionName);
    if (sessionCheck.checked && !sessionCheck.alive) {
      return this.buildResult({
        action: "start",
        ok: false,
        projectId: input.projectId,
        handoff,
        errorCode: COLAB_REUSE_R12_ERROR_CODES.RUNTIME_UNAVAILABLE,
        message: sessionCheck.reason ?? "原实例已不可用，拒绝启动长任务且不新建实例。",
      });
    }

    const stages: ColabLongJobStageSpecR12[] =
      input.stages && input.stages.length > 0
        ? input.stages.map((s, idx) => ({
            stageId: strictSanitizeTextR12(s.stageId.trim(), 48) || `stage_${idx + 1}`,
            label: strictSanitizeTextR12(s.label.trim(), 80) || `阶段 ${idx + 1}`,
            estimatedSeconds: Math.max(1, Math.floor(s.estimatedSeconds || 60)),
            producesCheckpoint: s.producesCheckpoint !== false,
          }))
        : [...DEFAULT_STAGES];

    const stageIds = new Set(stages.map((s) => s.stageId));
    if (stageIds.size !== stages.length) {
      return this.buildResult({
        action: "start",
        ok: false,
        projectId: input.projectId,
        errorCode: COLAB_REUSE_R12_ERROR_CODES.INVALID_STAGE_SPEC,
        message: "长任务阶段编号（stageId）不能重复。",
      });
    }

    const jobId = input.jobId?.trim()
      ? strictSanitizeTextR12(input.jobId.trim(), 64)
      : generateId("lj12");
    const jobName = strictSanitizeTextR12(input.jobName?.trim() || `复用长任务 ${handoff.sessionName}`, 96);
    const maxDurationSeconds = Math.max(60, Math.floor(input.maxDurationSeconds ?? DEFAULT_MAX_DURATION_SECONDS));
    const reclaimMarginSeconds = Math.max(
      30,
      Math.min(maxDurationSeconds - 10, Math.floor(input.reclaimMarginSeconds ?? DEFAULT_RECLAIM_MARGIN_SECONDS)),
    );
    const heartbeatLeaseSeconds = Math.max(
      10,
      Math.floor(input.heartbeatLeaseSeconds ?? DEFAULT_HEARTBEAT_LEASE_SECONDS),
    );
    const nowIso = this.nowIso();

    this.db.runInTransaction((conn) => {
      conn
        .prepare(
          `INSERT INTO colab_long_jobs_r12 (
            job_id, handoff_id, project_id, job_name, account_alias, runtime_id,
            session_name, endpoint, hardware, ownership, release_policy, status,
            stages_json, current_stage, last_heartbeat_at, heartbeat_lease_seconds,
            heartbeat_sequence, started_at, updated_at, finished_at,
            max_duration_seconds, reclaim_margin_seconds, disposition_status,
            disposition_notice, release_evidence_json, new_runtime_calls,
            external_release_calls, sleep_detected, restart_recovered, revocation_blocked,
            last_event_summary, error_code, error_message
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, ?, 1, ?, ?, NULL, ?, ?, 'pending', ?, NULL, 0, 0, 0, 0, 0, ?, NULL, NULL)`,
        )
        .run(
          jobId,
          handoff.handoffId,
          input.projectId,
          jobName,
          handoff.accountAlias,
          handoff.runtimeId,
          handoff.sessionName,
          handoff.endpoint,
          handoff.hardware,
          handoff.ownership,
          handoff.releasePolicy,
          JSON.stringify(stages),
          stages[0]!.stageId,
          nowIso,
          heartbeatLeaseSeconds,
          nowIso,
          nowIso,
          maxDurationSeconds,
          reclaimMarginSeconds,
          handoff.ownership === "external_user_owned"
            ? "外部用户实例：无论成功、失败、停止或中断，均严格保留机器不释放。"
            : handoff.releasePolicy === "release_after_run"
              ? "已获本人显式授权：仅在任务终态后停止该自建实例并复查释放。"
              : "已按策略设置为保留实例供本人继续使用。",
          `已在复用实例 ${handoff.sessionName} 上启动受监督长任务（零新建实例）。`,
        );
      this.db.bumpStateVersionInTx();
    });

    const job = this.getJob(input.projectId, jobId)!;
    return this.buildResult({
      action: "start",
      ok: true,
      projectId: input.projectId,
      handoff,
      job,
      message: `长任务 ${jobId} 已在复用实例 ${handoff.sessionName} 上启动（零新建实例）。`,
    });
  }

  /**
   * Checks whether a handoff has been revoked right before executing any stage.
   */
  private ensureNotRevoked(job: StoredJobRowR12): boolean {
    const handoff = this.db
      .getConnection()
      .prepare("SELECT status FROM colab_reuse_handoffs_r12 WHERE handoff_id = ?")
      .get(job.handoff_id) as { status?: string } | undefined;
    if (!handoff || handoff.status === "revoked" || job.revocation_blocked === 1) {
      const nowIso = this.nowIso();
      this.db.runInTransaction((conn) => {
        conn
          .prepare(
            `UPDATE colab_long_jobs_r12
             SET status = 'paused_revoked',
                 revocation_blocked = 1,
                 disposition_status = 'kept_for_user',
                 disposition_notice = '移交授权已撤销：已阻断后续阶段与自动释放，保留已落盘检查点。',
                 last_event_summary = '检测到授权撤销，已立即停止后续执行。',
                 error_code = ?,
                 error_message = '移交授权已撤销，禁止继续执行。',
                 updated_at = ?
             WHERE job_id = ?`,
          )
          .run(COLAB_REUSE_R12_ERROR_CODES.PERMISSION_REVOKED, nowIso, job.job_id);
        this.db.bumpStateVersionInTx();
      });
      this.stats.revocationBlocks += 1;
      return false;
    }
    return true;
  }

  /**
   * Records a heartbeat and automatically detects host sleep / clock-jump gaps.
   */
  async recordHeartbeat(projectId: string, jobId: string): Promise<ColabLongJobOperationResultR12> {
    const row = this.db
      .getConnection()
      .prepare("SELECT * FROM colab_long_jobs_r12 WHERE project_id = ? AND job_id = ?")
      .get(projectId, jobId) as StoredJobRowR12 | undefined;
    if (!row) {
      return this.buildResult({
        action: "heartbeat",
        ok: false,
        projectId,
        errorCode: COLAB_REUSE_R12_ERROR_CODES.JOB_NOT_FOUND,
        message: "未找到对应的长任务。",
      });
    }
    if (!this.ensureNotRevoked(row)) {
      return this.buildResult({
        action: "heartbeat",
        ok: false,
        projectId,
        job: this.getJob(projectId, jobId),
        errorCode: COLAB_REUSE_R12_ERROR_CODES.PERMISSION_REVOKED,
        message: "移交授权已撤销，已停止心跳续期与后续阶段。",
      });
    }

    const nowMs = this.now().getTime();
    const nowIso = new Date(nowMs).toISOString();
    const lastMs = row.last_heartbeat_at ? Date.parse(row.last_heartbeat_at) : nowMs;
    const sleepThresholdMs = Math.max(20, row.heartbeat_lease_seconds * DEFAULT_SLEEP_JUMP_MULTIPLIER) * 1000;

    if (row.status === "running" && nowMs - lastMs > sleepThresholdMs) {
      return this.handleSleepWake(projectId, jobId, Math.floor((nowMs - lastMs) / 1000));
    }

    const elapsedSeconds = Math.max(0, Math.floor((nowMs - Date.parse(row.started_at)) / 1000));
    const remainingSeconds = Math.max(0, row.max_duration_seconds - elapsedSeconds);
    const level = computeReclaimWarningLevelR12(remainingSeconds, row.reclaim_margin_seconds);

    this.db.runInTransaction((conn) => {
      conn
        .prepare(
          `UPDATE colab_long_jobs_r12
           SET last_heartbeat_at = ?,
               heartbeat_sequence = heartbeat_sequence + 1,
               last_event_summary = ?,
               updated_at = ?
           WHERE job_id = ?`,
        )
        .run(
          nowIso,
          `心跳正常（第 ${row.heartbeat_sequence + 1} 次）· 剩余 ${remainingSeconds}s · ${COLAB_RECLAIM_WARNING_LABELS_R12[level]}`,
          nowIso,
          jobId,
        );
      this.db.bumpStateVersionInTx();
    });

    const updated = this.getJob(projectId, jobId)!;
    return this.buildResult({
      action: "heartbeat",
      ok: true,
      projectId,
      job: updated,
      message: `已更新心跳（剩余 ${updated.remainingSeconds} 秒 · ${updated.reclaimWarningLabel}）。`,
    });
  }

  /**
   * Executes the next pending stage (or explicit uncompleted stage) idempotently.
   * Already-completed stages are NEVER re-executed (`duplicateStageExecutions === 0`).
   */
  async runStage(input: RunStageInputR12): Promise<ColabLongJobOperationResultR12> {
    const row = this.db
      .getConnection()
      .prepare("SELECT * FROM colab_long_jobs_r12 WHERE project_id = ? AND job_id = ?")
      .get(input.projectId, input.jobId) as StoredJobRowR12 | undefined;
    if (!row) {
      return this.buildResult({
        action: "run_stage",
        ok: false,
        projectId: input.projectId,
        errorCode: COLAB_REUSE_R12_ERROR_CODES.JOB_NOT_FOUND,
        message: "未找到对应的长任务。",
      });
    }

    if (!this.ensureNotRevoked(row)) {
      return this.buildResult({
        action: "run_stage",
        ok: false,
        projectId: input.projectId,
        job: this.getJob(input.projectId, input.jobId),
        errorCode: COLAB_REUSE_R12_ERROR_CODES.PERMISSION_REVOKED,
        message: "权限已撤销：已拦截阶段执行并保留已落盘检查点。",
      });
    }

    // Automatic sleep / clock-jump detection before running stage
    const nowMs = this.now().getTime();
    const lastMs = row.last_heartbeat_at ? Date.parse(row.last_heartbeat_at) : nowMs;
    const sleepThresholdMs = Math.max(20, row.heartbeat_lease_seconds * DEFAULT_SLEEP_JUMP_MULTIPLIER) * 1000;
    if (row.status === "running" && nowMs - lastMs > sleepThresholdMs) {
      return this.handleSleepWake(input.projectId, input.jobId, Math.floor((nowMs - lastMs) / 1000));
    }

    if (row.status === "runtime_lost") {
      return this.buildResult({
        action: "run_stage",
        ok: false,
        projectId: input.projectId,
        job: this.getJob(input.projectId, input.jobId),
        errorCode: COLAB_REUSE_R12_ERROR_CODES.RUNTIME_LOST_AFTER_DISCONNECT,
        message: "原实例已失活，禁止继续执行阶段且绝不静默新建实例。",
      });
    }

    if (row.status === "completed" || row.status === "stopped") {
      return this.buildResult({
        action: "run_stage",
        ok: true,
        projectId: input.projectId,
        job: this.getJob(input.projectId, input.jobId),
        message: `任务已处于「${COLAB_LONG_JOB_STATUS_LABELS_R12[row.status]}」状态，未重复执行阶段。`,
      });
    }

    const stages = safeJsonParse<ColabLongJobStageSpecR12[]>(row.stages_json, [...DEFAULT_STAGES]);
    const completedRows = this.db
      .getConnection()
      .prepare(
        "SELECT stage_id FROM colab_long_job_stage_runs_r12 WHERE job_id = ? AND status = 'completed'",
      )
      .all(row.job_id) as Array<{ stage_id: string }>;
    const completedSet = new Set(completedRows.map((r) => r.stage_id));

    let targetIndex = -1;
    if (input.stageId) {
      targetIndex = stages.findIndex((s) => s.stageId === input.stageId);
      if (targetIndex === -1) {
        return this.buildResult({
          action: "run_stage",
          ok: false,
          projectId: input.projectId,
          job: this.getJob(input.projectId, input.jobId),
          errorCode: COLAB_REUSE_R12_ERROR_CODES.INVALID_STAGE_SPEC,
          message: `未找到阶段「${strictSanitizeTextR12(input.stageId, 48)}」。`,
        });
      }
      if (completedSet.has(stages[targetIndex]!.stageId)) {
        // Strict idempotency: skip already-completed stage with ZERO re-execution!
        return this.buildResult({
          action: "run_stage",
          ok: true,
          projectId: input.projectId,
          job: this.getJob(input.projectId, input.jobId),
          message: `阶段「${stages[targetIndex]!.label}」已完成，已幂等跳过（零重复执行）。`,
        });
      }
    } else {
      targetIndex = stages.findIndex((s) => !completedSet.has(s.stageId));
    }

    if (targetIndex === -1) {
      return this.finalizeJobDisposition(input.projectId, input.jobId, "completed", "全部阶段已完成。");
    }

    const stage = stages[targetIndex]!;
    const nowIso = this.nowIso();

    this.db.runInTransaction((conn) => {
      conn
        .prepare(
          `INSERT INTO colab_long_job_stage_runs_r12 (
            job_id, stage_id, stage_index, status, execution_count, completed_at, updated_at
          ) VALUES (?, ?, ?, 'completed', 1, ?, ?)
          ON CONFLICT(job_id, stage_id) DO UPDATE SET
            status = 'completed',
            execution_count = execution_count + 1,
            completed_at = excluded.completed_at,
            updated_at = excluded.updated_at`,
        )
        .run(row.job_id, stage.stageId, targetIndex, nowIso, nowIso);

      if (stage.producesCheckpoint && !input.skipCheckpoint) {
        const artifactName = strictSanitizeTextR12(
          input.artifactName?.trim() || `ckpt-${stage.stageId}.bin`,
          96,
        );
        const payload =
          input.artifactPayload ?? `${row.job_id}:${row.runtime_id}:${stage.stageId}:${nowIso}`;
        const artifactSha = sha256Hex(payload);
        const ckptId = generateId("ckpt12");
        conn
          .prepare(
            `INSERT OR REPLACE INTO colab_long_job_checkpoints_r12 (
              checkpoint_id, job_id, runtime_id, stage_id, stage_index,
              artifact_name, artifact_sha256, size_bytes, saved_at, note
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            ckptId,
            row.job_id,
            row.runtime_id,
            stage.stageId,
            targetIndex,
            artifactName,
            artifactSha,
            Buffer.byteLength(payload, "utf-8"),
            nowIso,
            `阶段「${stage.label}」检查点已落盘并完成摘要校验。`,
          );
      }

      const nextStage = stages.find(
        (s, idx) => idx > targetIndex && !completedSet.has(s.stageId),
      );
      conn
        .prepare(
          `UPDATE colab_long_jobs_r12
           SET status = 'running',
               current_stage = ?,
               last_heartbeat_at = ?,
               heartbeat_sequence = heartbeat_sequence + 1,
               last_event_summary = ?,
               error_code = NULL,
               error_message = NULL,
               updated_at = ?
           WHERE job_id = ?`,
        )
        .run(
          nextStage?.stageId ?? null,
          nowIso,
          `阶段「${stage.label}」已完成${stage.producesCheckpoint && !input.skipCheckpoint ? "并保存检查点" : ""}。`,
          nowIso,
          row.job_id,
        );
      this.db.bumpStateVersionInTx();
    });

    completedSet.add(stage.stageId);
    if (completedSet.size >= stages.length) {
      return this.finalizeJobDisposition(
        input.projectId,
        input.jobId,
        "completed",
        `全部 ${stages.length} 个阶段已执行完毕。`,
      );
    }

    const updated = this.getJob(input.projectId, input.jobId)!;
    return this.buildResult({
      action: "run_stage",
      ok: true,
      projectId: input.projectId,
      job: updated,
      message: `阶段「${stage.label}」已完成（进度 ${updated.progressPercent}%）。`,
    });
  }

  /**
   * Handles host sleep / suspend / clock-jump wakeup safely without creating new VMs.
   */
  async handleSleepWake(
    projectId: string,
    jobId: string,
    gapSeconds = 600,
  ): Promise<ColabLongJobOperationResultR12> {
    const row = this.db
      .getConnection()
      .prepare("SELECT * FROM colab_long_jobs_r12 WHERE project_id = ? AND job_id = ?")
      .get(projectId, jobId) as StoredJobRowR12 | undefined;
    if (!row) {
      return this.buildResult({
        action: "simulate_sleep",
        ok: false,
        projectId,
        errorCode: COLAB_REUSE_R12_ERROR_CODES.JOB_NOT_FOUND,
        message: "未找到对应的长任务。",
      });
    }

    this.stats.sleepDetections += 1;
    const nowIso = this.nowIso();
    const sessionCheck = await this.checkSessionAlive(row.session_name);
    const hasCkpt =
      (
        this.db
          .getConnection()
          .prepare("SELECT COUNT(*) as cnt FROM colab_long_job_checkpoints_r12 WHERE job_id = ?")
          .get(jobId) as { cnt: number }
      ).cnt > 0;

    if (sessionCheck.checked && !sessionCheck.alive) {
      const disp: ColabLongJobDispositionStatusR12 =
        row.ownership === "external_user_owned" ? "kept_for_user" : "not_applicable";
      this.db.runInTransaction((conn) => {
        conn
          .prepare(
            `UPDATE colab_long_jobs_r12
             SET status = 'runtime_lost',
                 sleep_detected = 1,
                 disposition_status = ?,
                 disposition_notice = ?,
                 last_event_summary = ?,
                 error_code = ?,
                 error_message = ?,
                 updated_at = ?
             WHERE job_id = ?`,
          )
          .run(
            disp,
            row.ownership === "external_user_owned"
              ? "睡眠唤醒后原外部实例已不可见，未执行释放且未新建任何实例。"
              : "睡眠唤醒后原实例已失活，已保留历史检查点且未静默新建实例。",
            `检测到约 ${Math.max(1, gapSeconds)} 秒心跳中断，唤醒后原实例已失活。`,
            COLAB_REUSE_R12_ERROR_CODES.RUNTIME_LOST_AFTER_DISCONNECT,
            sessionCheck.reason ?? "原实例已失活，请重新选择或移交可用实例。",
            nowIso,
            jobId,
          );
        this.db.bumpStateVersionInTx();
      });

      const updated = this.getJob(projectId, jobId)!;
      return this.buildResult({
        action: "simulate_sleep",
        ok: false,
        projectId,
        job: updated,
        errorCode: COLAB_REUSE_R12_ERROR_CODES.RUNTIME_LOST_AFTER_DISCONNECT,
        message: "检测到主机睡眠唤醒，且原实例已失活；已保留检查点，绝不静默新建实例。",
      });
    }

    this.db.runInTransaction((conn) => {
      conn
        .prepare(
          `UPDATE colab_long_jobs_r12
           SET status = 'suspended_sleep',
               sleep_detected = 1,
               last_event_summary = ?,
               updated_at = ?
           WHERE job_id = ?`,
        )
        .run(
          hasCkpt
            ? `检测到主机睡眠唤醒（间隔约 ${Math.max(1, gapSeconds)} 秒），原实例仍存活，可按原任务编号断点续跑。`
            : `检测到主机睡眠唤醒（间隔约 ${Math.max(1, gapSeconds)} 秒），当前无检查点，需本人确认后重新开始。`,
          nowIso,
          jobId,
        );
      this.db.bumpStateVersionInTx();
    });

    const updated = this.getJob(projectId, jobId)!;
    return this.buildResult({
      action: "simulate_sleep",
      ok: true,
      projectId,
      job: updated,
      message: hasCkpt
        ? "检测到主机睡眠唤醒，已核实原实例仍存活，可按原任务编号继续恢复。"
        : "检测到主机睡眠唤醒，当前尚无检查点，请确认后决定是否重新开始。",
    });
  }

  /**
   * Simulates / records network disconnect cleanly (preserves checkpoints, never touches external VM).
   */
  recordDisconnect(projectId: string, jobId: string): ColabLongJobOperationResultR12 {
    const row = this.db
      .getConnection()
      .prepare("SELECT * FROM colab_long_jobs_r12 WHERE project_id = ? AND job_id = ?")
      .get(projectId, jobId) as StoredJobRowR12 | undefined;
    if (!row) {
      return this.buildResult({
        action: "simulate_disconnect",
        ok: false,
        projectId,
        errorCode: COLAB_REUSE_R12_ERROR_CODES.JOB_NOT_FOUND,
        message: "未找到对应的长任务。",
      });
    }
    const ckptCount = (
      this.db
        .getConnection()
        .prepare("SELECT COUNT(*) as cnt FROM colab_long_job_checkpoints_r12 WHERE job_id = ?")
        .get(jobId) as { cnt: number }
    ).cnt;
    const nowIso = this.nowIso();
    const nextStatus: ColabLongJobStatusR12 =
      ckptCount > 0 ? "interrupted_disconnected" : "interrupted_no_checkpoint";
    const notice =
      row.ownership === "external_user_owned"
        ? "外部实例已按授权保留（未执行释放）；待恢复核验。"
        : ckptCount > 0
          ? "已保留最近检查点，可按原任务编号恢复。"
          : "中断前未写出任何检查点，禁止伪造断点续跑，需明确确认从头开始。";

    this.db.runInTransaction((conn) => {
      conn
        .prepare(
          `UPDATE colab_long_jobs_r12
           SET status = ?,
               disposition_status = ?,
               disposition_notice = ?,
               last_event_summary = ?,
               updated_at = ?
           WHERE job_id = ?`,
        )
        .run(
          nextStatus,
          row.ownership === "external_user_owned" ? "kept_for_user" : "pending",
          notice,
          ckptCount > 0
            ? `连接中断，已保留 ${ckptCount} 个检查点，可按原编号断点恢复。`
            : "连接中断前尚未写出任何有效检查点，仅支持明确确认后从头开始。",
          nowIso,
          jobId,
        );
      this.db.bumpStateVersionInTx();
    });

    const updated = this.getJob(projectId, jobId)!;
    return this.buildResult({
      action: "simulate_disconnect",
      ok: true,
      projectId,
      job: updated,
      message:
        ckptCount > 0
          ? `任务 ${jobId} 已标记断线可恢复，已保留 ${ckptCount} 个检查点。`
          : `任务 ${jobId} 中断前无有效检查点（no_checkpoint_recoverable_only_from_start），需明确确认才可从头开始。`,
    });
  }

  /**
   * 3. Resumes a job strictly by original jobId & runtimeId.
   * - Never re-executes completed stages (`duplicateStageExecutions === 0`)
   * - Never silently creates a new runtime (`newRuntimeCalls === 0`)
   * - Refuses fake resume when no checkpoint exists unless `confirmRestartFromStart === true`
   * - Immediately blocks if handoff authorization was revoked
   */
  async resumeLongJob(input: ResumeLongJobInputR12): Promise<ColabLongJobOperationResultR12> {
    const row = this.db
      .getConnection()
      .prepare("SELECT * FROM colab_long_jobs_r12 WHERE project_id = ? AND job_id = ?")
      .get(input.projectId, input.jobId) as StoredJobRowR12 | undefined;
    if (!row) {
      return this.buildResult({
        action: "resume",
        ok: false,
        projectId: input.projectId,
        errorCode: COLAB_REUSE_R12_ERROR_CODES.JOB_NOT_FOUND,
        message: "未找到对应的原长任务编号，拒绝伪造恢复或新建实例。",
      });
    }

    if (input.runtimeId && input.runtimeId !== row.runtime_id) {
      return this.buildResult({
        action: "resume",
        ok: false,
        projectId: input.projectId,
        job: this.getJob(input.projectId, input.jobId),
        errorCode: COLAB_REUSE_R12_ERROR_CODES.RUNTIME_NOT_REUSABLE,
        message: "恢复请求指定的实例编号与原任务绑定实例不一致，已阻断（严禁跨机混跑或新建实例）。",
      });
    }

    if (!this.ensureNotRevoked(row)) {
      return this.buildResult({
        action: "resume",
        ok: false,
        projectId: input.projectId,
        job: this.getJob(input.projectId, input.jobId),
        errorCode: COLAB_REUSE_R12_ERROR_CODES.PERMISSION_REVOKED,
        message: "恢复被拦截：移交授权已撤销，已保留已落盘检查点且未触发释放。",
      });
    }

    if (row.status === "completed") {
      return this.buildResult({
        action: "resume",
        ok: true,
        projectId: input.projectId,
        job: this.getJob(input.projectId, input.jobId),
        message: "该任务已完成，无需恢复或重复执行。",
      });
    }

    const ckptCount = (
      this.db
        .getConnection()
        .prepare("SELECT COUNT(*) as cnt FROM colab_long_job_checkpoints_r12 WHERE job_id = ?")
        .get(row.job_id) as { cnt: number }
    ).cnt;

    if (ckptCount === 0 && !input.confirmRestartFromStart) {
      const nowIso = this.nowIso();
      this.db.runInTransaction((conn) => {
        conn
          .prepare(
            `UPDATE colab_long_jobs_r12
             SET status = 'interrupted_no_checkpoint',
                 error_code = ?,
                 error_message = '无有效检查点，仅支持明确确认后从头开始（no_checkpoint_recoverable_only_from_start）。',
                 last_event_summary = '拒绝伪造断点续跑：任务尚无有效检查点，等待本人明确确认。',
                 updated_at = ?
             WHERE job_id = ?`,
          )
          .run(COLAB_REUSE_R12_ERROR_CODES.NO_CHECKPOINT_CONFIRM_REQUIRED, nowIso, row.job_id);
        this.db.bumpStateVersionInTx();
      });
      const updated = this.getJob(input.projectId, input.jobId)!;
      return this.buildResult({
        action: "resume",
        ok: false,
        projectId: input.projectId,
        job: updated,
        errorCode: COLAB_REUSE_R12_ERROR_CODES.NO_CHECKPOINT_CONFIRM_REQUIRED,
        message:
          "该任务尚未写出任何有效检查点（no_checkpoint_recoverable_only_from_start），请明确确认后再从头开始，绝不伪造断点续跑。",
      });
    }

    // Re-verify original runtime is still alive on server
    const sessionCheck = await this.checkSessionAlive(row.session_name);
    if (sessionCheck.checked && !sessionCheck.alive) {
      const nowIso = this.nowIso();
      this.db.runInTransaction((conn) => {
        conn
          .prepare(
            `UPDATE colab_long_jobs_r12
             SET status = 'runtime_lost',
                 disposition_status = ?,
                 disposition_notice = ?,
                 error_code = ?,
                 error_message = ?,
                 last_event_summary = '恢复核验发现原实例已失活，已保留历史检查点且未新建实例。',
                 updated_at = ?
             WHERE job_id = ?`,
          )
          .run(
            row.ownership === "external_user_owned" ? "kept_for_user" : "not_applicable",
            row.ownership === "external_user_owned"
              ? "原外部实例已失活，未执行释放且未新建实例。"
              : "原实例已失活，已保留检查点，请重新移交实例。",
            COLAB_REUSE_R12_ERROR_CODES.RUNTIME_LOST_AFTER_DISCONNECT,
            sessionCheck.reason ?? "原实例已失活。",
            nowIso,
            row.job_id,
          );
        this.db.bumpStateVersionInTx();
      });
      const updated = this.getJob(input.projectId, input.jobId)!;
      return this.buildResult({
        action: "resume",
        ok: false,
        projectId: input.projectId,
        job: updated,
        errorCode: COLAB_REUSE_R12_ERROR_CODES.RUNTIME_LOST_AFTER_DISCONNECT,
        message: "原实例已失活，已保留检查点并停止恢复，绝不静默重开新机。",
      });
    }

    const nowIso = this.nowIso();
    this.db.runInTransaction((conn) => {
      conn
        .prepare(
          `UPDATE colab_long_jobs_r12
           SET status = 'running',
               restart_recovered = 1,
               last_heartbeat_at = ?,
               heartbeat_sequence = heartbeat_sequence + 1,
               error_code = NULL,
               error_message = NULL,
               last_event_summary = ?,
               updated_at = ?
           WHERE job_id = ?`,
        )
        .run(
          nowIso,
          ckptCount > 0
            ? `已按原任务编号 ${row.job_id} 从最近检查点恢复（已完成阶段将严格跳过）。`
            : `本人已明确确认从头开始恢复任务 ${row.job_id}（零新建实例）。`,
          nowIso,
          row.job_id,
        );
      this.db.bumpStateVersionInTx();
    });

    if (input.runRemainingStages) {
      const stages = safeJsonParse<ColabLongJobStageSpecR12[]>(row.stages_json, [...DEFAULT_STAGES]);
      for (const s of stages) {
        const current = this.getJob(input.projectId, input.jobId)!;
        if (current.completedStages.includes(s.stageId)) {
          continue;
        }
        const stageRes = await this.runStage({
          projectId: input.projectId,
          jobId: input.jobId,
          stageId: s.stageId,
          callerRole: input.callerRole,
        });
        if (!stageRes.ok) {
          return stageRes;
        }
      }
    }

    const resumed = this.getJob(input.projectId, input.jobId)!;
    return this.buildResult({
      action: "resume",
      ok: true,
      projectId: input.projectId,
      job: resumed,
      message:
        ckptCount > 0
          ? `已按原任务编号 ${resumed.jobId} 断点续跑（已完成 ${resumed.completedStages.length} 个阶段未重复执行，零新建实例）。`
          : `已按本人确认从头恢复任务 ${resumed.jobId}（零新建实例）。`,
    });
  }

  /**
   * Stops a long job and applies ownership-safe post-run disposition.
   * External user-owned instances are ALWAYS kept (`externalReleaseCalls === 0`).
   */
  async stopLongJob(projectId: string, jobId: string): Promise<ColabLongJobOperationResultR12> {
    const row = this.db
      .getConnection()
      .prepare("SELECT * FROM colab_long_jobs_r12 WHERE project_id = ? AND job_id = ?")
      .get(projectId, jobId) as StoredJobRowR12 | undefined;
    if (!row) {
      return this.buildResult({
        action: "stop",
        ok: false,
        projectId,
        errorCode: COLAB_REUSE_R12_ERROR_CODES.JOB_NOT_FOUND,
        message: "未找到对应的长任务。",
      });
    }
    return this.finalizeJobDisposition(projectId, jobId, "stopped", "已按请求主动停止长任务。");
  }

  /**
   * Applies terminal disposition strictly honoring ownership & releasePolicy:
   * - `external_user_owned` -> ALWAYS `kept_for_user`, ZERO stop calls!
   * - `read_only_reuse` / `keep_for_user` -> ALWAYS `kept_for_user`, ZERO stop calls!
   * - `hub_owned` + `release_after_run` + NOT revoked -> `colab stop -s <session>` + `sessions` verify.
   */
  async finalizeJobDisposition(
    projectId: string,
    jobId: string,
    terminalStatus: "completed" | "stopped" | "failed",
    reasonSummary: string,
  ): Promise<ColabLongJobOperationResultR12> {
    const row = this.db
      .getConnection()
      .prepare("SELECT * FROM colab_long_jobs_r12 WHERE project_id = ? AND job_id = ?")
      .get(projectId, jobId) as StoredJobRowR12 | undefined;
    if (!row) {
      return this.buildResult({
        action: "stop",
        ok: false,
        projectId,
        errorCode: COLAB_REUSE_R12_ERROR_CODES.JOB_NOT_FOUND,
        message: "未找到对应的长任务。",
      });
    }

    const handoffRow = this.db
      .getConnection()
      .prepare("SELECT status FROM colab_reuse_handoffs_r12 WHERE handoff_id = ?")
      .get(row.handoff_id) as { status?: string } | undefined;
    const isRevoked = handoffRow?.status === "revoked" || row.revocation_blocked === 1;
    const nowIso = this.nowIso();

    // External user-owned, revoked, or non-release policy: STRICTLY KEEP INSTANCE!
    if (
      row.ownership === "external_user_owned" ||
      row.release_policy !== "release_after_run" ||
      isRevoked
    ) {
      const notice =
        row.ownership === "external_user_owned"
          ? "已严格保留您的外部自建实例，未执行停止或释放（释放调用次数 = 0）。"
          : isRevoked
            ? "移交授权已撤销：未执行自动释放，已保留实例与已落盘检查点。"
            : "已按保留策略保留实例供本人继续使用，未执行停止或释放。";

      this.db.runInTransaction((conn) => {
        conn
          .prepare(
            `UPDATE colab_long_jobs_r12
             SET status = ?,
                 current_stage = NULL,
                 disposition_status = 'kept_for_user',
                 disposition_notice = ?,
                 finished_at = ?,
                 last_event_summary = ?,
                 updated_at = ?
             WHERE job_id = ?`,
          )
          .run(terminalStatus, notice, nowIso, strictSanitizeTextR12(reasonSummary, 200), nowIso, jobId);
        this.db.bumpStateVersionInTx();
      });

      const updated = this.getJob(projectId, jobId)!;
      return this.buildResult({
        action: terminalStatus === "stopped" ? "stop" : "run_stage",
        ok: true,
        projectId,
        job: updated,
        message: `${reasonSummary} ${notice}`,
      });
    }

    // Hub-owned + explicitly authorized release_after_run
    let stopConfirmed = false;
    let verifySummary = "";
    const stopRes = await this.execControlledReadOrStop(
      ["stop", "-s", row.session_name],
      this.stopTimeoutMs,
    );
    const stopSent = stopRes !== null && !stopRes.timedOut && stopRes.exitCode === 0;
    const verifyCheck = await this.checkSessionAlive(row.session_name);

    if (stopSent && verifyCheck.checked && !verifyCheck.alive) {
      stopConfirmed = true;
      verifySummary = `已停止自建实例 ${row.session_name}，并经服务端会话列表核实已释放。`;
    } else if (!this.runner) {
      stopConfirmed = false;
      verifySummary = `当前未连接受控 CLI，无法向服务端证实自建实例 ${row.session_name} 已停止，已标记待确认释放。`;
    } else {
      stopConfirmed = false;
      verifySummary = `自建实例 ${row.session_name} 停机尚未经服务端会话列表证实（仍可能持续计费），请立即复查释放状态。`;
    }

    const evidence: ColabReleaseEvidenceView = {
      verified: stopConfirmed,
      status: stopConfirmed ? "released_verified" : "release_pending",
      verifiedAt: stopConfirmed ? nowIso : null,
      runtimeId: row.runtime_id,
      sessionName: row.session_name,
      endpoint: row.endpoint,
      hardware: row.hardware,
      stopExitCode: stopRes?.exitCode ?? null,
      stopTimedOut: Boolean(stopRes?.timedOut),
      remainingBackendSessionsCount: verifyCheck.remainingBackendSessionsCount ?? null,
      unrelatedSessionsPreservedCount: null,
      usageBeforeCu: null,
      usageAfterCu: null,
      usageAfterBurnRateCuPerHour: null,
      summary: verifySummary,
      officialManageUrl: COLAB_OFFICIAL_URL,
      manualVerifySteps: buildDefaultManualVerifySteps(row.session_name, row.endpoint),
    };

    const dispStatus: ColabLongJobDispositionStatusR12 = stopConfirmed
      ? "released_verified"
      : "release_pending";

    this.db.runInTransaction((conn) => {
      conn
        .prepare(
          `UPDATE colab_long_jobs_r12
           SET status = ?,
               current_stage = NULL,
               disposition_status = ?,
               disposition_notice = ?,
               release_evidence_json = ?,
               finished_at = ?,
               last_event_summary = ?,
               error_code = ?,
               error_message = ?,
               updated_at = ?
           WHERE job_id = ?`,
        )
        .run(
          terminalStatus,
          dispStatus,
          verifySummary,
          JSON.stringify(evidence),
          nowIso,
          strictSanitizeTextR12(reasonSummary, 200),
          stopConfirmed ? null : COLAB_REUSE_R12_ERROR_CODES.RELEASE_PENDING,
          stopConfirmed ? null : verifySummary,
          nowIso,
          jobId,
        );
      this.db.bumpStateVersionInTx();
    });

    if (this.runtimeLedger && this.runtimeLedger.getByRuntimeId(row.runtime_id)) {
      if (stopConfirmed) {
        this.runtimeLedger.recordReleaseVerified({
          runtimeId: row.runtime_id,
          evidence,
          nowIso,
        });
      } else {
        this.runtimeLedger.recordReleasePending({
          runtimeId: row.runtime_id,
          evidence,
          errorMessage: verifySummary,
          nowIso,
        });
      }
    }

    const updated = this.getJob(projectId, jobId)!;
    return this.buildResult({
      action: terminalStatus === "stopped" ? "stop" : "run_stage",
      ok: stopConfirmed,
      projectId,
      job: updated,
      ...(stopConfirmed ? {} : { errorCode: COLAB_REUSE_R12_ERROR_CODES.RELEASE_PENDING }),
      message: `${reasonSummary} ${verifySummary}`,
    });
  }

  /**
   * Re-verifies release status of a `release_pending` Hub-owned runtime via read-only `sessions`.
   */
  async verifyRelease(projectId: string, jobId: string): Promise<ColabLongJobOperationResultR12> {
    const row = this.db
      .getConnection()
      .prepare("SELECT * FROM colab_long_jobs_r12 WHERE project_id = ? AND job_id = ?")
      .get(projectId, jobId) as StoredJobRowR12 | undefined;
    if (!row) {
      return this.buildResult({
        action: "verify_release",
        ok: false,
        projectId,
        errorCode: COLAB_REUSE_R12_ERROR_CODES.JOB_NOT_FOUND,
        message: "未找到对应的长任务。",
      });
    }

    if (row.ownership === "external_user_owned") {
      return this.buildResult({
        action: "verify_release",
        ok: false,
        projectId,
        job: this.getJob(projectId, jobId),
        errorCode: COLAB_REUSE_R12_ERROR_CODES.EXTERNAL_RELEASE_FORBIDDEN,
        message: "该实例为外部用户自建实例，禁止执行释放或篡改释放状态。",
      });
    }

    const nowIso = this.nowIso();
    const check = await this.checkSessionAlive(row.session_name);
    const verifiedAbsent = check.checked && !check.alive;
    const summary = verifiedAbsent
      ? `经服务端会话列表复查，自建实例 ${row.session_name} 已确认释放。`
      : check.checked
        ? `复查发现自建实例 ${row.session_name} 仍出现在服务端会话列表中，释放尚未确认！`
        : "当前无法连接服务端会话列表复查释放状态，继续保留待确认释放告警。";

    const evidence: ColabReleaseEvidenceView = {
      verified: verifiedAbsent,
      status: verifiedAbsent ? "released_verified" : "release_pending",
      verifiedAt: verifiedAbsent ? nowIso : null,
      runtimeId: row.runtime_id,
      sessionName: row.session_name,
      endpoint: row.endpoint,
      hardware: row.hardware,
      stopExitCode: null,
      stopTimedOut: false,
      remainingBackendSessionsCount: check.remainingBackendSessionsCount ?? null,
      unrelatedSessionsPreservedCount: null,
      usageBeforeCu: null,
      usageAfterCu: null,
      usageAfterBurnRateCuPerHour: null,
      summary,
      officialManageUrl: COLAB_OFFICIAL_URL,
      manualVerifySteps: buildDefaultManualVerifySteps(row.session_name, row.endpoint),
    };

    this.db.runInTransaction((conn) => {
      conn
        .prepare(
          `UPDATE colab_long_jobs_r12
           SET disposition_status = ?,
               disposition_notice = ?,
               release_evidence_json = ?,
               error_code = ?,
               error_message = ?,
               updated_at = ?
           WHERE job_id = ?`,
        )
        .run(
          verifiedAbsent ? "released_verified" : "release_pending",
          summary,
          JSON.stringify(evidence),
          verifiedAbsent ? null : COLAB_REUSE_R12_ERROR_CODES.RELEASE_PENDING,
          verifiedAbsent ? null : summary,
          nowIso,
          jobId,
        );
      this.db.bumpStateVersionInTx();
    });

    const updated = this.getJob(projectId, jobId)!;
    return this.buildResult({
      action: "verify_release",
      ok: verifiedAbsent,
      projectId,
      job: updated,
      ...(verifiedAbsent ? {} : { errorCode: COLAB_REUSE_R12_ERROR_CODES.RELEASE_PENDING }),
      message: summary,
    });
  }
}
