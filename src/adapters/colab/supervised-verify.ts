import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import path from "node:path";
import {
  COLAB_SUPERVISED_VERIFY_STATUS_LABELS,
  COLAB_VERIFICATION_EVIDENCE_MODE_LABELS,
  HUB_ERROR_CODES,
  HubError,
  detectSensitivePatterns,
  sanitizeDisplayText,
  type ColabHardware,
  type ColabReleaseEvidenceView,
  type ColabReleasePendingAlertView,
  type ColabSupervisedVerifyDisclosure,
  type ColabSupervisedVerifyProposalView,
  type ColabSupervisedVerifySessionBaselineEntry,
  type ColabSupervisedVerifyStatus,
  type ColabSupervisedVerifySummary,
  type ColabVerificationEvidenceMode,
  type ColabVerificationEvidenceView,
  type ColabVerifyOperationResult,
} from "../../shared/index.js";
import type { HubDatabase } from "../../storage/index.js";
import {
  SubmissionGuardLedger,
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
  parseColabVersionOutput,
  parseColabWhoamiOutput,
  stripAnsi,
} from "./parser.js";
import { ColabRuntimeLedger, buildDefaultManualVerifySteps } from "./runtime-ledger.js";
import { isColabAccountAliasConsistent } from "./short-job-driver.js";
import { collectColabReleasePendingAcrossAllTables } from "./start-eligibility.js";
import { getDefaultColabCuRateUpperBound } from "./standalone-runtime.js";
import type { ColabCliExecResult, ColabCliRunner } from "./types.js";

const DEFAULT_CONTROL_TIMEOUT_MS = 15_000;
const DEFAULT_PROVISION_TIMEOUT_MS = 60_000;
const DEFAULT_STOP_TIMEOUT_MS = 20_000;
const DEFAULT_PROPOSAL_TTL_MS = 10 * 60 * 1000;
const DEFAULT_MAX_DURATION_MINUTES = 10;
const RATE_TOLERANCE_MULTIPLIER = 1.15;
const ENDPOINT_RE = /\b(m-s-[A-Za-z0-9_-]{3,64})\b/;

const PLACEHOLDER_VERIFY_ACCOUNTS = new Set([
  "已绑定账号",
  "已绑定账号（未公开）",
  "已绑定账号（待核对）",
  "未核实",
  "未核实账号",
  "未绑定",
]);

const HARDWARE_ALIAS_MAP: Record<ColabHardware, readonly string[]> = {
  cpu: ["cpu", "none"],
  t4: ["t4"],
  l4: ["l4"],
  a100: ["a100"],
  tpu: ["v5e1", "v6e1", "tpu"],
  v100: [],
  unknown: [],
};

/**
 * Hard-blocks `stop --all` / `-a` / `--all=*` before any CLI runner invocation.
 * Aligns with google-colab-cli 0.8.1 `session.py` where `stop` accepts `--all`.
 */
export function assertNoStopAllFlag(args: readonly string[]): void {
  for (const arg of args) {
    const lower = arg.trim().toLowerCase();
    if (lower === "--all" || lower === "-a" || lower.startsWith("--all=")) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message:
          "已硬性拦截 `colab stop --all`：首次受监督验证与日常受控停机严禁停止全部会话，仅允许停止 Hub 自建唯一测试实例！",
        retryable: false,
        possibleCharge: false,
        nextAction: "仅使用 `stop -s <aihub-verify-*>` 停止本次自建测试实例。",
      });
    }
  }
}

/**
 * Builds strict google-colab-cli 0.8.1 `session.py` argv for `new`.
 * Note: 0.8.1 ignores `--high-mem` for L4/v5e1/v6e1.
 */
export function buildSupervisedColabNewArgs(
  sessionName: string,
  hardware: ColabHardware,
  highMem = false,
): string[] {
  const safeSession = validateHubColabSessionName(sessionName);
  const effectiveHighMem = highMem && hardware !== "l4" && hardware !== "tpu";
  const hwFlags = mapStandaloneColabHardwareToCliFlags(hardware, effectiveHighMem);
  const args = ["new", "-s", safeSession, ...hwFlags];
  assertNoStopAllFlag(args);
  assertControlledColabExecArgs(args);
  return args;
}

/**
 * Builds strict google-colab-cli 0.8.1 `session.py` argv for `stop -s <hubSessionName>`.
 */
export function buildSupervisedColabStopArgs(sessionName: string): string[] {
  const safeSession = validateHubColabSessionName(sessionName);
  const args = ["stop", "-s", safeSession];
  assertNoStopAllFlag(args);
  assertControlledColabExecArgs(args);
  return args;
}

/**
 * Checks whether backend `sessions` reported hardware matches requested hardware.
 * Prevents silent fallback (e.g., requesting T4 but getting A100).
 */
export function doesActualHardwareMatch(
  requested: ColabHardware,
  actualHardware: string | null | undefined,
): boolean {
  if (!actualHardware) return false;
  const normalized = actualHardware.trim().toLowerCase();
  const allowed = HARDWARE_ALIAS_MAP[requested];
  if (!allowed || allowed.length === 0) return false;
  return allowed.includes(normalized);
}

function generateVerifySessionName(): string {
  const tag = randomBytes(4).toString("hex");
  return validateHubColabSessionName(`aihub-verify-${tag}`);
}

function generateChallengeToken(): string {
  return randomBytes(24).toString("hex");
}

function constantTimeTokenMatch(expected: string, provided: string): boolean {
  const a = Buffer.from(expected, "utf-8");
  const b = Buffer.from(provided, "utf-8");
  if (a.byteLength === 0 || a.byteLength !== b.byteLength) {
    return false;
  }
  return timingSafeEqual(a, b);
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function sanitizeAlias(raw: string | null | undefined, fallback = "已绑定账号（未公开）"): string {
  const cleaned = sanitizeDisplayText(raw ?? "", 80).trim();
  if (!cleaned || detectSensitivePatterns(cleaned).length > 0) {
    return fallback;
  }
  return cleaned;
}

function computePathFingerprint(executablePath: string): string {
  const normalized =
    process.platform === "win32" ? executablePath.toLowerCase() : executablePath;
  return createHash("sha256").update(normalized).digest("hex").slice(0, 12);
}

function isScriptFakeBinary(executablePath: string): boolean {
  const ext = path.extname(executablePath).toLowerCase();
  return ext === ".mjs" || ext === ".js" || ext === ".cjs";
}

interface StoredVerificationRow {
  verification_id: string;
  project_id: string;
  session_name: string;
  status: ColabSupervisedVerifyStatus;
  disclosure_json: string;
  challenge_token: string;
  created_at: string;
  expires_at: string;
  approved_at: string | null;
  approved_by_role: "panel" | null;
  pre_launch_baseline_json: string;
  server_endpoint: string | null;
  actual_hardware: string | null;
  actual_burn_rate_cu_per_hour: number | null;
  usage_before_cu: number | null;
  usage_after_cu: number | null;
  burn_rate_before: number | null;
  hardware_matched: number | null;
  rate_within_cap: number | null;
  ownership_verified: number | null;
  release_confirmed: number;
  reconciled_after_timeout: number;
  new_command_count: number;
  stop_command_count: number;
  stop_all_blocked_count: number;
  evidence_id: string | null;
  last_error: string | null;
  next_action: string;
  updated_at: string;
  launch_cli_version?: string | null;
  launch_cli_path_fingerprint?: string | null;
  launch_account_alias?: string | null;
  launch_verification_mode?: ColabVerificationEvidenceMode | null;
}

interface StoredEvidenceRow {
  evidence_id: string;
  verification_id: string;
  project_id: string;
  account_alias: string;
  session_name: string;
  endpoint: string | null;
  requested_hardware: ColabHardware;
  actual_hardware: string;
  requested_high_mem: number;
  cu_cap: number;
  cu_rate_upper_bound: number;
  actual_burn_rate_cu_per_hour: number | null;
  usage_before_cu: number | null;
  usage_after_cu: number | null;
  hardware_matched: number;
  rate_within_cap: number;
  ownership_verified: number;
  release_confirmed: number;
  external_sessions_count_before: number;
  external_sessions_preserved_count: number;
  verification_mode: ColabVerificationEvidenceMode;
  cli_version: string | null;
  cli_path_fingerprint: string | null;
  verified_at: string;
  summary: string;
}

/**
 * R08 (#56): Idempotent SQLite bootstrap for supervised verification scope & separate evidence.
 * Deliberately outside `src/storage/migrations.ts` to keep parallel branch merges conflict-free.
 */
export function ensureColabSupervisedVerifySchema(db: HubDatabase): void {
  const conn = db.getConnection();
  conn.exec(`
    CREATE TABLE IF NOT EXISTS colab_supervised_verifications (
      verification_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      session_name TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL,
      disclosure_json TEXT NOT NULL,
      challenge_token TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      approved_at TEXT NULL,
      approved_by_role TEXT NULL,
      pre_launch_baseline_json TEXT NOT NULL DEFAULT '[]',
      server_endpoint TEXT NULL,
      actual_hardware TEXT NULL,
      actual_burn_rate_cu_per_hour REAL NULL,
      usage_before_cu REAL NULL,
      usage_after_cu REAL NULL,
      burn_rate_before REAL NULL,
      hardware_matched INTEGER NULL,
      rate_within_cap INTEGER NULL,
      ownership_verified INTEGER NULL,
      release_confirmed INTEGER NOT NULL DEFAULT 0,
      reconciled_after_timeout INTEGER NOT NULL DEFAULT 0,
      new_command_count INTEGER NOT NULL DEFAULT 0,
      stop_command_count INTEGER NOT NULL DEFAULT 0,
      stop_all_blocked_count INTEGER NOT NULL DEFAULT 0,
      evidence_id TEXT NULL,
      last_error TEXT NULL,
      next_action TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL,
      launch_cli_version TEXT NULL,
      launch_cli_path_fingerprint TEXT NULL,
      launch_account_alias TEXT NULL,
      launch_verification_mode TEXT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_colab_sv_project_updated
      ON colab_supervised_verifications (project_id, updated_at DESC);

    CREATE INDEX IF NOT EXISTS idx_colab_sv_project_status
      ON colab_supervised_verifications (project_id, status);

    CREATE TABLE IF NOT EXISTS colab_verification_evidence (
      evidence_id TEXT PRIMARY KEY,
      verification_id TEXT NOT NULL UNIQUE REFERENCES colab_supervised_verifications(verification_id),
      project_id TEXT NOT NULL,
      account_alias TEXT NOT NULL,
      session_name TEXT NOT NULL,
      endpoint TEXT NULL,
      requested_hardware TEXT NOT NULL,
      actual_hardware TEXT NOT NULL,
      requested_high_mem INTEGER NOT NULL DEFAULT 0,
      cu_cap REAL NOT NULL,
      cu_rate_upper_bound REAL NOT NULL,
      actual_burn_rate_cu_per_hour REAL NULL,
      usage_before_cu REAL NULL,
      usage_after_cu REAL NULL,
      hardware_matched INTEGER NOT NULL,
      rate_within_cap INTEGER NOT NULL,
      ownership_verified INTEGER NOT NULL,
      release_confirmed INTEGER NOT NULL,
      external_sessions_count_before INTEGER NOT NULL DEFAULT 0,
      external_sessions_preserved_count INTEGER NOT NULL DEFAULT 0,
      verification_mode TEXT NOT NULL
        CHECK(verification_mode IN ('controlled_fake_cli', 'real_live_verified')),
      cli_version TEXT NULL,
      cli_path_fingerprint TEXT NULL,
      verified_at TEXT NOT NULL,
      summary TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_colab_ve_project_verified
      ON colab_verification_evidence (project_id, verified_at DESC);
  `);

  const svCols = conn
    .prepare("PRAGMA table_info(colab_supervised_verifications)")
    .all() as Array<{ name: string }>;
  const existingSvColNames = new Set(svCols.map((c) => c.name));
  for (const colName of [
    "launch_cli_version",
    "launch_cli_path_fingerprint",
    "launch_account_alias",
    "launch_verification_mode",
  ]) {
    if (!existingSvColNames.has(colName)) {
      conn.exec(`ALTER TABLE colab_supervised_verifications ADD COLUMN ${colName} TEXT NULL`);
    }
  }
}

function mapVerificationRow(row: StoredVerificationRow): ColabSupervisedVerifyProposalView {
  const disclosure = safeJsonParse<ColabSupervisedVerifyDisclosure>(row.disclosure_json, {
    accountAlias: "未核实账号",
    hardware: "cpu",
    highMem: false,
    maxDurationMinutes: DEFAULT_MAX_DURATION_MINUTES,
    cuRateUpperBound: 0.07,
    cuCap: 0.5,
    reclaimPlan: "验证完毕后仅释放本次自建实例并复查后端 sessions。",
    failureDisposition: "异常或超时先查 sessions 对账，绝不重发第二次 new，绝不执行 stop --all。",
    cliCommandPreview: `colab new -s ${row.session_name} -> 最小探测 -> colab stop -s ${row.session_name} -> colab sessions`,
    upstreamPlatformNote: "上游 google-colab-cli 0.8.1 仅声明支持 Linux/macOS。",
    zeroLaunchBeforeApproval: true,
    banStopAll: true,
    externalSessionsProtected: true,
  });

  const baseline = safeJsonParse<ColabSupervisedVerifySessionBaselineEntry[]>(
    row.pre_launch_baseline_json,
    [],
  );

  return {
    verificationId: row.verification_id,
    projectId: row.project_id,
    sessionName: row.session_name,
    status: row.status,
    statusLabel: COLAB_SUPERVISED_VERIFY_STATUS_LABELS[row.status] ?? row.status,
    disclosure,
    challengeToken: row.challenge_token,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    approvedAt: row.approved_at,
    approvedByRole: row.approved_by_role,
    preLaunchBaseline: baseline,
    serverEndpoint: row.server_endpoint,
    actualHardware: row.actual_hardware,
    actualBurnRateCuPerHour: row.actual_burn_rate_cu_per_hour,
    usageBeforeCu: row.usage_before_cu,
    usageAfterCu: row.usage_after_cu,
    hardwareMatched: row.hardware_matched === null ? null : row.hardware_matched === 1,
    rateWithinCap: row.rate_within_cap === null ? null : row.rate_within_cap === 1,
    ownershipVerified: row.ownership_verified === null ? null : row.ownership_verified === 1,
    releaseConfirmed: row.release_confirmed === 1,
    reconciledAfterTimeout: row.reconciled_after_timeout === 1,
    newCommandCount: Number(row.new_command_count),
    stopCommandCount: Number(row.stop_command_count),
    stopAllBlockedCount: Number(row.stop_all_blocked_count),
    evidenceId: row.evidence_id,
    lastError: row.last_error,
    nextAction: row.next_action,
    updatedAt: row.updated_at,
  };
}

function mapEvidenceRow(row: StoredEvidenceRow): ColabVerificationEvidenceView {
  return {
    evidenceId: row.evidence_id,
    verificationId: row.verification_id,
    projectId: row.project_id,
    accountAlias: row.account_alias,
    sessionName: row.session_name,
    endpoint: row.endpoint,
    requestedHardware: row.requested_hardware,
    actualHardware: row.actual_hardware,
    requestedHighMem: row.requested_high_mem === 1,
    cuCap: Number(row.cu_cap),
    cuRateUpperBound: Number(row.cu_rate_upper_bound),
    actualBurnRateCuPerHour:
      row.actual_burn_rate_cu_per_hour === null ? null : Number(row.actual_burn_rate_cu_per_hour),
    usageBeforeCu: row.usage_before_cu === null ? null : Number(row.usage_before_cu),
    usageAfterCu: row.usage_after_cu === null ? null : Number(row.usage_after_cu),
    hardwareMatched: row.hardware_matched === 1,
    rateWithinCap: row.rate_within_cap === 1,
    ownershipVerified: row.ownership_verified === 1,
    releaseConfirmed: row.release_confirmed === 1,
    externalSessionsCountBefore: Number(row.external_sessions_count_before),
    externalSessionsPreservedCount: Number(row.external_sessions_preserved_count),
    verificationMode: row.verification_mode,
    verificationModeLabel:
      COLAB_VERIFICATION_EVIDENCE_MODE_LABELS[row.verification_mode] ?? row.verification_mode,
    cliVersion: row.cli_version,
    cliPathFingerprint: row.cli_path_fingerprint,
    verifiedAt: row.verified_at,
    summary: row.summary,
  };
}

export interface ColabSupervisedVerifyServiceOptions {
  db: HubDatabase;
  runner: ColabCliRunner;
  runtimeLedger?: ColabRuntimeLedger;
  submissionGuard?: SubmissionGuardLedger;
  targetPlatform?: NodeJS.Platform;
  verificationMode?: ColabVerificationEvidenceMode;
  controlTimeoutMs?: number;
  provisionTimeoutMs?: number;
  stopTimeoutMs?: number;
  proposalTtlMs?: number;
  clock?: () => Date;
}

export interface ProposeFirstVerificationInput {
  projectId: string;
  accountAlias?: string | null;
  hardware?: ColabHardware;
  highMem?: boolean;
  maxDurationMinutes?: number;
  cuCap?: number;
  legacyWindowsBooleanFlag?: boolean;
}

export interface ApproveAndRunVerificationInput {
  projectId: string;
  verificationId: string;
  callerRole: "panel" | "agent";
  userConfirmed: boolean;
  challengeToken: string;
  legacyWindowsBooleanFlag?: boolean;
}

export interface ReconcileVerificationInput {
  projectId: string;
  verificationId: string;
  callerRole: "panel" | "agent";
  legacyWindowsBooleanFlag?: boolean;
}

export interface CancelVerificationInput {
  projectId: string;
  verificationId: string;
  callerRole: "panel" | "agent";
  legacyWindowsBooleanFlag?: boolean;
}

/**
 * R08 (#56): One-time supervised Colab first-launch verification service.
 *
 * Key invariants:
 * - Zero `new` / `stop` / `exec` before explicit one-time user approval in the right sidebar (`callerRole === "panel"`).
 * - Resolves the 0.2 chicken-and-egg deadlock WITHOUT requiring users to toggle `windowsExecutionVerified`.
 * - Persists authorization scope (`colab_supervised_verifications`) and success evidence
 *   (`colab_verification_evidence`) in separate tables.
 * - Pre-launch `sessions` baseline permanently protects external instances; `stop --all` is hard-blocked.
 * - Creation timeout (`outcome_unknown`) reconciles via `sessions` ONCE and NEVER retries a second `new`.
 * - Unconfirmed release keeps `RELEASE_PENDING` active and keeps normal execution strictly LOCKED.
 * - Manual boolean toggle or read-only query success NEVER substitutes for verified release evidence.
 */
export class ColabSupervisedVerifyService {
  private readonly db: HubDatabase;
  private readonly runner: ColabCliRunner;
  private readonly runtimeLedger: ColabRuntimeLedger;
  private readonly submissionGuard: SubmissionGuardLedger;
  private readonly targetPlatform: NodeJS.Platform;
  private readonly configuredVerificationMode: ColabVerificationEvidenceMode;
  private readonly controlTimeoutMs: number;
  private readonly provisionTimeoutMs: number;
  private readonly stopTimeoutMs: number;
  private readonly proposalTtlMs: number;
  private readonly clock: () => Date;

  constructor(options: ColabSupervisedVerifyServiceOptions) {
    this.db = options.db;
    this.runner = options.runner;
    this.runtimeLedger = options.runtimeLedger ?? new ColabRuntimeLedger(options.db);
    this.submissionGuard = options.submissionGuard ?? new SubmissionGuardLedger(options.db);
    this.targetPlatform = options.targetPlatform ?? process.platform;
    this.configuredVerificationMode = options.verificationMode ?? "real_live_verified";
    this.controlTimeoutMs = options.controlTimeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS;
    this.provisionTimeoutMs = options.provisionTimeoutMs ?? DEFAULT_PROVISION_TIMEOUT_MS;
    this.stopTimeoutMs = options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
    this.proposalTtlMs = options.proposalTtlMs ?? DEFAULT_PROPOSAL_TTL_MS;
    this.clock = options.clock ?? (() => new Date());
    ensureColabSupervisedVerifySchema(this.db);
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

  private getLatestVerificationRow(projectId: string): StoredVerificationRow | null {
    const row = this.db
      .getConnection()
      .prepare(
        `SELECT * FROM colab_supervised_verifications
         WHERE project_id = ?
         ORDER BY CASE status
           WHEN 'release_pending' THEN 0
           WHEN 'reconciling' THEN 1
           WHEN 'running' THEN 2
           WHEN 'verifying_release' THEN 3
           WHEN 'proposed' THEN 4
           ELSE 5
         END, updated_at DESC, created_at DESC
         LIMIT 1`,
      )
      .get(projectId) as StoredVerificationRow | undefined;
    return row ?? null;
  }

  private getVerificationRowById(
    projectId: string,
    verificationId: string,
  ): StoredVerificationRow | null {
    const row = this.db
      .getConnection()
      .prepare(
        `SELECT * FROM colab_supervised_verifications
         WHERE project_id = ? AND verification_id = ?`,
      )
      .get(projectId, verificationId) as StoredVerificationRow | undefined;
    return row ?? null;
  }

  private hasReleasePending(projectId: string): boolean {
    const row = this.db
      .getConnection()
      .prepare(
        `SELECT 1 AS found FROM colab_supervised_verifications
         WHERE project_id = ? AND status = 'release_pending'
         LIMIT 1`,
      )
      .get(projectId) as { found: number } | undefined;
    return Boolean(row);
  }

  getLatestVerifiedEvidence(projectId: string): ColabVerificationEvidenceView | null {
    const row = this.db
      .getConnection()
      .prepare(
        `SELECT * FROM colab_verification_evidence
         WHERE project_id = ?
           AND hardware_matched = 1
           AND rate_within_cap = 1
           AND ownership_verified = 1
           AND release_confirmed = 1
           AND cli_version IS NOT NULL
           AND TRIM(cli_version) != ''
         ORDER BY verified_at DESC
         LIMIT 1`,
      )
      .get(projectId) as StoredEvidenceRow | undefined;
    return row ? mapEvidenceRow(row) : null;
  }

  /**
   * Authoritative R08 check: true ONLY when a valid `colab_verification_evidence` record exists
   * AND no verification is stuck in `release_pending`. Manual `windowsExecutionVerified=true`
   * boolean toggles or read-only checks NEVER satisfy this gate.
   */
  hasVerifiedExecutionEvidence(projectId: string): boolean {
    if (this.hasReleasePending(projectId)) {
      return false;
    }
    return this.getLatestVerifiedEvidence(projectId) !== null;
  }

  isManualBooleanBypassDetected(projectId: string, legacyWindowsBooleanFlag: boolean): boolean {
    return Boolean(legacyWindowsBooleanFlag) && !this.hasVerifiedExecutionEvidence(projectId);
  }

  /**
   * Guard helper for R09 (#57) and other downstream callers requiring genuine R08 evidence.
   */
  assertEvidenceForExecution(projectId: string, legacyWindowsBooleanFlag = false): void {
    if (this.hasReleasePending(projectId)) {
      throw new HubError({
        code: HUB_ERROR_CODES.RELEASE_PENDING,
        message:
          "存在尚未经服务端 sessions 确认释放的 Colab 测试实例（RELEASE_PENDING），正常执行入口保持锁定！",
        retryable: true,
        possibleCharge: true,
        nextAction: "请先在右栏点击「核对并释放自建测试实例」，直至服务端 sessions 证实已回收。",
      });
    }
    if (!this.hasVerifiedExecutionEvidence(projectId)) {
      const bypassNote = legacyWindowsBooleanFlag
        ? "检测到手工勾选 windowsExecutionVerified=true，但缺少独立的首次开停释放证据（colab_verification_evidence），已拒绝绕过！"
        : "尚未完成一次受监督开停并取得独立的释放成功证据（colab_verification_evidence）。";
      throw new HubError({
        code: HUB_ERROR_CODES.READ_ONLY_BLOCKED,
        message: bypassNote,
        retryable: false,
        possibleCharge: false,
        nextAction: "请在 Colab 右栏点击「首次受监督开停验证」由本人单次批准完成开停与释放复查。",
      });
    }
  }

  listReleasePendingAlertsForProject(projectId: string): ColabReleasePendingAlertView[] {
    const rows = this.db
      .getConnection()
      .prepare(
        `SELECT * FROM colab_supervised_verifications
         WHERE project_id = ? AND status = 'release_pending'
         ORDER BY updated_at DESC`,
      )
      .all(projectId) as unknown as StoredVerificationRow[];

    return rows.map((row) => {
      const disclosure = safeJsonParse<Partial<ColabSupervisedVerifyDisclosure>>(
        row.disclosure_json,
        {},
      );
      const runtimeId = `rt_colab_verify_${row.verification_id.slice(-8)}`;
      return {
        runtimeId,
        jobId: `verify_${row.verification_id}`,
        stepId: "supervised_first_launch",
        sessionName: row.session_name,
        endpoint: row.server_endpoint,
        hardware: row.actual_hardware ?? disclosure.hardware ?? "unknown",
        message:
          row.last_error ??
          `[RELEASE_PENDING] 首次受监督验证实例 [${row.session_name}] 停机未经后端 sessions 确认，正常执行入口持续锁定，请立即核对并回收！`,
        officialManageUrl: COLAB_OFFICIAL_URL,
        manualVerifySteps: buildDefaultManualVerifySteps(row.session_name, row.server_endpoint),
        detectedAt: row.updated_at,
      };
    });
  }

  getSummary(
    projectId: string,
    options: { legacyWindowsBooleanFlag?: boolean } = {},
  ): ColabSupervisedVerifySummary {
    const nowIso = this.clock().toISOString();
    const activeRow = this.getLatestVerificationRow(projectId);
    const activeVerification = activeRow ? mapVerificationRow(activeRow) : null;
    const latestEvidence = this.getLatestVerifiedEvidence(projectId);
    const releasePendingLocked = this.hasReleasePending(projectId);
    const hasVerifiedEvidence = latestEvidence !== null;
    const evidenceSatisfiedForExecution = hasVerifiedEvidence && !releasePendingLocked;
    const manualBooleanBypassRejected =
      Boolean(options.legacyWindowsBooleanFlag) && !evidenceSatisfiedForExecution;

    const status: ColabSupervisedVerifyStatus = releasePendingLocked
      ? "release_pending"
      : activeVerification
        ? activeVerification.status
        : hasVerifiedEvidence
          ? "verified_released"
          : "idle";

    let nextAction = "点击「首次受监督开停验证」生成本次单实例授权披露；授权前绝不开机。";
    if (releasePendingLocked) {
      nextAction =
        "存在未确认释放的自建测试实例（RELEASE_PENDING），正常执行入口持续锁定；请点击「核对并释放自建测试实例」并复查后端 sessions。";
    } else if (status === "proposed") {
      nextAction = "请核对账号、硬件、最长时长、CU 上限、回收安排与失败处置风险，仅本人在右栏批准一次。";
    } else if (status === "verified_released" && latestEvidence) {
      nextAction = `已完成首次受监督开停并取得验证证据（${latestEvidence.verificationModeLabel}）。`;
    } else if (status === "failed_mismatch") {
      nextAction =
        activeVerification?.nextAction?.trim() ||
        "检测到硬件规格/费率/归属或环境一致性核验未通过，自建实例已回收，未解锁正常执行；可核查配置后重新发起。";
    } else if (status === "failed_not_created") {
      nextAction =
        activeVerification?.nextAction?.trim() ||
        "服务端确认本次未创建测试实例，零遗留资源；可检查网络或配额后重新发起。";
    } else if (manualBooleanBypassRejected) {
      nextAction =
        "检测到手工布尔标志（windowsExecutionVerified=true），但缺少独立释放成功证据；请完成一次受监督开停验证。";
    }

    return {
      status,
      statusLabel: COLAB_SUPERVISED_VERIFY_STATUS_LABELS[status] ?? status,
      hasVerifiedEvidence,
      evidenceSatisfiedForExecution,
      manualBooleanBypassRejected,
      releasePendingLocked,
      activeVerification,
      latestEvidence,
      normalExecutionUnlocked: evidenceSatisfiedForExecution,
      nextAction,
      updatedAt: activeVerification?.updatedAt ?? latestEvidence?.verifiedAt ?? nowIso,
    };
  }

  /**
   * Step 1 (Agent or Panel safe): Creates an explicit one-time disclosure proposal.
   * Strictly performs ZERO `new` / `stop` / `exec` calls.
   */
  async proposeFirstVerification(
    input: ProposeFirstVerificationInput,
  ): Promise<ColabVerifyOperationResult> {
    const hardware: ColabHardware = input.hardware ?? "t4";
    const highMem = Boolean(input.highMem) && hardware !== "l4" && hardware !== "tpu";

    if (!SUPPORTED_COLAB_EXEC_HARDWARE.has(hardware)) {
      return {
        action: "propose",
        ok: false,
        summary: this.getSummary(input.projectId, {
          legacyWindowsBooleanFlag: input.legacyWindowsBooleanFlag,
        }),
        executionUnlocked: false,
        errorCode: HUB_ERROR_CODES.INVALID_INPUT,
        message: `硬件规格「${hardware}」不在受控支持白名单内（支持：cpu / t4 / l4 / a100 / tpu），已拒绝生成验证提案。`,
      };
    }

    const defaultRate = getDefaultColabCuRateUpperBound(hardware, highMem) ?? 1.96;
    const maxDurationMinutes = Math.max(
      2,
      Math.min(30, Math.round(input.maxDurationMinutes ?? DEFAULT_MAX_DURATION_MINUTES)),
    );
    const computedDefaultCap = Number(((defaultRate * maxDurationMinutes) / 60 * 1.2).toFixed(2));
    const cuCap =
      typeof input.cuCap === "number" && Number.isFinite(input.cuCap) && input.cuCap > 0
        ? Number(input.cuCap.toFixed(2))
        : Math.max(0.2, computedDefaultCap);

    // Optional read-only identity probe (never runs `new`, `stop`, or `exec`)
    let accountAlias = sanitizeAlias(input.accountAlias, "已绑定账号（待核对）");
    try {
      const located = await this.runner.locate();
      if (located.found) {
        const whoamiRes = await this.execSafe(located.executablePath, ["whoami"], this.controlTimeoutMs);
        if (!whoamiRes.timedOut && whoamiRes.exitCode === 0) {
          const parsedWhoami = parseColabWhoamiOutput(whoamiRes.stdout);
          if (parsedWhoami.ok) {
            accountAlias = sanitizeAlias(parsedWhoami.data.maskedAccountAlias, accountAlias);
          }
        }
      }
    } catch {
      // Read-only probe failure does not block generating a zero-launch disclosure proposal
    }

    const now = this.clock();
    const nowIso = now.toISOString();
    const expiresAt = new Date(now.getTime() + this.proposalTtlMs).toISOString();
    const verificationId = `cverify_${randomBytes(6).toString("hex")}`;
    const sessionName = generateVerifySessionName();
    const challengeToken = generateChallengeToken();

    const previewNewArgs = buildSupervisedColabNewArgs(sessionName, hardware, highMem);
    const previewStopArgs = buildSupervisedColabStopArgs(sessionName);

    const disclosure: ColabSupervisedVerifyDisclosure = {
      accountAlias,
      hardware,
      highMem,
      maxDurationMinutes,
      cuRateUpperBound: defaultRate,
      cuCap,
      reclaimPlan: `创建前记录现有会话基线并永久保护外部实例；最小探测后立即执行 \`colab ${previewStopArgs.join(" ")}\` 并向后端 \`sessions\` 复查确认该唯一测试实例已彻底消失。`,
      failureDisposition:
        "若创建超时（outcome_unknown）仅查后端 `sessions` 对账原请求，绝不重发第二次 `new`；若硬件错配或费率超限立即停机回收自建实例且不解锁执行；若无法证实已释放将持续保持 `RELEASE_PENDING` 告警并锁定正常执行；严禁执行 `stop --all`。",
      cliCommandPreview: `colab ${previewNewArgs.join(" ")} -> 最小核对(sessions/usage) -> colab ${previewStopArgs.join(" ")} -> colab sessions`,
      upstreamPlatformNote:
        "上游 google-colab-cli 0.8.1 仅声明支持 Linux/macOS；本受监督通道仅限本次唯一测试实例，无需手工修改 windowsExecutionVerified 布尔值。",
      zeroLaunchBeforeApproval: true,
      banStopAll: true,
      externalSessionsProtected: true,
    };

    const nextAction =
      "授权前绝不开机。请本人在右侧栏核对账号、硬件、最长时长、CU 上限、回收安排与失败处置风险，并勾选确认后仅批准这一次验证。";

    // Cancel any stale unapproved `proposed` records for this project so only one active proposal remains
    this.db.runInTransaction((conn) => {
      conn
        .prepare(
          `UPDATE colab_supervised_verifications
           SET status = 'cancelled', next_action = '已被新的验证提案取代（零开机）。', updated_at = ?
           WHERE project_id = ? AND status = 'proposed'`,
        )
        .run(nowIso, input.projectId);

      conn
        .prepare(
          `INSERT INTO colab_supervised_verifications (
            verification_id, project_id, session_name, status, disclosure_json,
            challenge_token, created_at, expires_at, pre_launch_baseline_json,
            release_confirmed, reconciled_after_timeout,
            new_command_count, stop_command_count, stop_all_blocked_count,
            next_action, updated_at
          ) VALUES (?, ?, ?, 'proposed', ?, ?, ?, ?, '[]', 0, 0, 0, 0, 0, ?, ?)`,
        )
        .run(
          verificationId,
          input.projectId,
          sessionName,
          JSON.stringify(disclosure),
          challengeToken,
          nowIso,
          expiresAt,
          nextAction,
          nowIso,
        );
      this.db.bumpStateVersionInTx();
    });

    const row = this.getVerificationRowById(input.projectId, verificationId)!;
    const verification = mapVerificationRow(row);
    const summary = this.getSummary(input.projectId, {
      legacyWindowsBooleanFlag: input.legacyWindowsBooleanFlag,
    });

    return {
      action: "propose",
      ok: true,
      summary,
      verification,
      executionUnlocked: summary.normalExecutionUnlocked,
      message: `已生成首次受监督开停验证披露（实例名 ${sessionName} · 硬件 ${hardware.toUpperCase()} · 最长 ${maxDurationMinutes} 分钟 · CU 上限 ${cuCap} CU）。授权前绝不开机，请仅由本人在右栏批准一次。`,
    };
  }

  getConfiguredVerificationMode(): ColabVerificationEvidenceMode {
    return this.configuredVerificationMode;
  }

  private resolveEffectiveVerificationMode(executablePath: string, source: string): ColabVerificationEvidenceMode {
    if (this.configuredVerificationMode === "controlled_fake_cli") {
      return "controlled_fake_cli";
    }
    if (source === "injected" || isScriptFakeBinary(executablePath)) {
      return "controlled_fake_cli";
    }
    return "real_live_verified";
  }

  private registerRuntimeReleasePending(params: {
    projectId: string;
    verificationId: string;
    sessionName: string;
    endpoint: string | null;
    hardware: string;
    accountAlias: string;
    errorMessage: string;
    usageBeforeCu: number | null;
    usageAfterCu: number | null;
    nowIso: string;
  }): void {
    const runtimeId = `rt_colab_verify_${params.verificationId.slice(-8)}`;
    const evidence: ColabReleaseEvidenceView = {
      verified: false,
      status: "release_pending",
      verifiedAt: null,
      runtimeId,
      sessionName: params.sessionName,
      endpoint: params.endpoint,
      hardware: params.hardware,
      stopExitCode: null,
      stopTimedOut: false,
      remainingBackendSessionsCount: null,
      unrelatedSessionsPreservedCount: null,
      usageBeforeCu: params.usageBeforeCu,
      usageAfterCu: params.usageAfterCu,
      usageAfterBurnRateCuPerHour: null,
      summary: params.errorMessage,
      officialManageUrl: COLAB_OFFICIAL_URL,
      manualVerifySteps: buildDefaultManualVerifySteps(params.sessionName, params.endpoint),
    };
    this.runtimeLedger.recordRuntimePreProvision({
      runtimeId,
      sessionName: params.sessionName,
      projectId: params.projectId,
      jobId: `verify_${params.verificationId}`,
      stepId: "supervised_first_launch",
      attemptId: `att_${params.verificationId}`,
      accountAlias: params.accountAlias,
      hardware: params.hardware,
      reservedCuMinor: 0,
      nowIso: params.nowIso,
    });
    if (params.endpoint) {
      this.runtimeLedger.bindRuntimeEndpoint({
        runtimeId,
        endpoint: params.endpoint,
        status: "active",
        phase: "provision",
        nowIso: params.nowIso,
      });
    }
    this.runtimeLedger.recordReleasePending({
      runtimeId,
      evidence,
      errorMessage: params.errorMessage,
      nowIso: params.nowIso,
    });
  }

  private markRuntimeReleasedIfPresent(params: {
    verificationId: string;
    sessionName: string;
    endpoint: string | null;
    hardware: string;
    summary: string;
    remainingCount: number | null;
    unrelatedCount: number | null;
    usageBeforeCu: number | null;
    usageAfterCu: number | null;
    nowIso: string;
  }): void {
    const runtimeId = `rt_colab_verify_${params.verificationId.slice(-8)}`;
    const existing = this.runtimeLedger.getByRuntimeId(runtimeId);
    if (!existing) return;
    const evidence: ColabReleaseEvidenceView = {
      verified: true,
      status: "released_verified",
      verifiedAt: params.nowIso,
      runtimeId,
      sessionName: params.sessionName,
      endpoint: params.endpoint,
      hardware: params.hardware,
      stopExitCode: 0,
      stopTimedOut: false,
      remainingBackendSessionsCount: params.remainingCount,
      unrelatedSessionsPreservedCount: params.unrelatedCount,
      usageBeforeCu: params.usageBeforeCu,
      usageAfterCu: params.usageAfterCu,
      usageAfterBurnRateCuPerHour: null,
      summary: params.summary,
      officialManageUrl: COLAB_OFFICIAL_URL,
      manualVerifySteps: [],
    };
    this.runtimeLedger.recordReleaseVerified({ runtimeId, evidence, nowIso: params.nowIso });
  }

  /**
   * Step 2 (PANEL-ONLY): Executes the single supervised launch-verify-stop-recheck lifecycle.
   * Agent self-approval is strictly rejected with zero CLI execution.
   */
  async approveAndRunFirstVerification(
    input: ApproveAndRunVerificationInput,
  ): Promise<ColabVerifyOperationResult> {
    const legacyFlag = input.legacyWindowsBooleanFlag;

    // 1. Hard role gate: ONLY the human user in the right sidebar may approve!
    if (input.callerRole !== "panel") {
      return {
        action: "approve_and_run",
        ok: false,
        summary: this.getSummary(input.projectId, { legacyWindowsBooleanFlag: legacyFlag }),
        executionUnlocked: this.hasVerifiedExecutionEvidence(input.projectId),
        errorCode: HUB_ERROR_CODES.AUTH_REQUIRED,
        message: "Agent 严禁代为批准首次受监督开停验证；仅本人在右侧栏核对披露后可批准一次（已拦截，零开机）。",
      };
    }

    if (!input.userConfirmed) {
      return {
        action: "approve_and_run",
        ok: false,
        summary: this.getSummary(input.projectId, { legacyWindowsBooleanFlag: legacyFlag }),
        executionUnlocked: this.hasVerifiedExecutionEvidence(input.projectId),
        errorCode: HUB_ERROR_CODES.AUTH_REQUIRED,
        message: "请先勾选确认已阅读本次账号、硬件、最长时长、CU 上限、回收安排与失败处置风险。",
      };
    }

    // Issue #81 Stage 02: Block new supervised launch while ANY Colab table has RELEASE_PENDING
    const pendingAll = collectColabReleasePendingAcrossAllTables(this.db, input.projectId);
    if (pendingAll.blocked) {
      return {
        action: "approve_and_run",
        ok: false,
        summary: this.getSummary(input.projectId, { legacyWindowsBooleanFlag: legacyFlag }),
        executionUnlocked: false,
        errorCode: HUB_ERROR_CODES.RELEASE_PENDING,
        message: `存在 ${pendingAll.alertCount} 条尚未确认释放的 Colab 实例（RELEASE_PENDING），请先核对并释放后再发起新的验证开机。`,
      };
    }

    const row = this.getVerificationRowById(input.projectId, input.verificationId);
    if (!row) {
      return {
        action: "approve_and_run",
        ok: false,
        summary: this.getSummary(input.projectId, { legacyWindowsBooleanFlag: legacyFlag }),
        executionUnlocked: this.hasVerifiedExecutionEvidence(input.projectId),
        errorCode: HUB_ERROR_CODES.INVALID_INPUT,
        message: "未找到指定的首次受监督开停验证提案，已拒绝执行（零开机）。",
      };
    }

    if (row.status !== "proposed") {
      return {
        action: "approve_and_run",
        ok: false,
        summary: this.getSummary(input.projectId, { legacyWindowsBooleanFlag: legacyFlag }),
        verification: mapVerificationRow(row),
        executionUnlocked: this.hasVerifiedExecutionEvidence(input.projectId),
        errorCode: HUB_ERROR_CODES.POLICY_CONFLICT,
        message: `该验证提案当前状态为「${COLAB_SUPERVISED_VERIFY_STATUS_LABELS[row.status]}」，单次授权不可重复使用（零额外开机）。`,
      };
    }

    if (!constantTimeTokenMatch(row.challenge_token, input.challengeToken ?? "")) {
      return {
        action: "approve_and_run",
        ok: false,
        summary: this.getSummary(input.projectId, { legacyWindowsBooleanFlag: legacyFlag }),
        verification: mapVerificationRow(row),
        executionUnlocked: this.hasVerifiedExecutionEvidence(input.projectId),
        errorCode: HUB_ERROR_CODES.AUTH_REQUIRED,
        message: "一次性批准令牌不匹配或缺失，已拒绝执行（零开机）。",
      };
    }

    const now = this.clock();
    const nowIso = now.toISOString();
    if (Date.parse(row.expires_at) < now.getTime()) {
      this.db.runInTransaction((conn) => {
        conn
          .prepare(
            `UPDATE colab_supervised_verifications
             SET status = 'cancelled', last_error = '验证提案已过期（零开机）。', updated_at = ?
             WHERE verification_id = ?`,
          )
          .run(nowIso, row.verification_id);
        this.db.bumpStateVersionInTx();
      });
      return {
        action: "approve_and_run",
        ok: false,
        summary: this.getSummary(input.projectId, { legacyWindowsBooleanFlag: legacyFlag }),
        executionUnlocked: this.hasVerifiedExecutionEvidence(input.projectId),
        errorCode: HUB_ERROR_CODES.POLICY_CONFLICT,
        message: "本次验证提案已过期，请重新生成披露后再批准（零开机）。",
      };
    }

    const disclosure = safeJsonParse<ColabSupervisedVerifyDisclosure>(row.disclosure_json, {
      accountAlias: "未核实账号",
      hardware: "cpu",
      highMem: false,
      maxDurationMinutes: DEFAULT_MAX_DURATION_MINUTES,
      cuRateUpperBound: 0.07,
      cuCap: 0.5,
      reclaimPlan: "",
      failureDisposition: "",
      cliCommandPreview: "",
      upstreamPlatformNote: "",
      zeroLaunchBeforeApproval: true,
      banStopAll: true,
      externalSessionsProtected: true,
    });
    const sessionName = validateHubColabSessionName(row.session_name);

    // 2. Locate CLI
    const located = await this.runner.locate();
    if (!located.found) {
      return {
        action: "approve_and_run",
        ok: false,
        summary: this.getSummary(input.projectId, { legacyWindowsBooleanFlag: legacyFlag }),
        verification: mapVerificationRow(row),
        executionUnlocked: this.hasVerifiedExecutionEvidence(input.projectId),
        errorCode: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        message: `未检测到本机 Colab CLI（${located.locationLabel}），已中止首次验证（零开机）。`,
      };
    }
    const executablePath = located.executablePath;
    const verificationMode = this.resolveEffectiveVerificationMode(executablePath, located.source);
    const cliPathFingerprint = computePathFingerprint(executablePath);

    // Mandatory read-only `version` probe BEFORE launching a verification VM (never write NULL cli_version!)
    let cliVersion: string | null = null;
    try {
      const verRes = await this.execSafe(executablePath, ["version"], this.controlTimeoutMs);
      if (!verRes.timedOut && verRes.exitCode === 0) {
        cliVersion = parseColabVersionOutput(verRes.stdout, verRes.stderr);
      }
    } catch {
      cliVersion = null;
    }
    if (!cliVersion) {
      return {
        action: "approve_and_run",
        ok: false,
        summary: this.getSummary(input.projectId, { legacyWindowsBooleanFlag: legacyFlag }),
        verification: mapVerificationRow(row),
        executionUnlocked: this.hasVerifiedExecutionEvidence(input.projectId),
        errorCode: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        message:
          "开机前无法核实本机 Colab CLI 版本（探测超时、失败或输出不可解析），已中止首次受监督验证（零开机）。请先检查 CLI 版本后重试。",
      };
    }

    // Mandatory read-only `whoami` probe BEFORE launching a verification VM so launch account
    // identity is verified and durably bound to this run!
    let launchAccountAlias: string | null = null;
    try {
      const whoamiRes = await this.execSafe(executablePath, ["whoami"], this.controlTimeoutMs);
      const whoamiAuthErr = detectColabAuthFailure(
        whoamiRes.stdout,
        whoamiRes.stderr,
        whoamiRes.exitCode,
      );
      if (whoamiAuthErr.isAuthError) {
        return {
          action: "approve_and_run",
          ok: false,
          summary: this.getSummary(input.projectId, { legacyWindowsBooleanFlag: legacyFlag }),
          verification: mapVerificationRow(row),
          executionUnlocked: this.hasVerifiedExecutionEvidence(input.projectId),
          errorCode: HUB_ERROR_CODES.AUTH_REQUIRED,
          message: whoamiAuthErr.reason,
        };
      }
      if (!whoamiRes.timedOut && whoamiRes.exitCode === 0) {
        const parsedWhoami = parseColabWhoamiOutput(whoamiRes.stdout);
        if (parsedWhoami.ok) {
          const cleanedAlias = sanitizeAlias(parsedWhoami.data.maskedAccountAlias, "");
          if (cleanedAlias && !PLACEHOLDER_VERIFY_ACCOUNTS.has(cleanedAlias)) {
            launchAccountAlias = cleanedAlias;
          }
        }
      }
    } catch {
      launchAccountAlias = null;
    }
    if (!launchAccountAlias) {
      return {
        action: "approve_and_run",
        ok: false,
        summary: this.getSummary(input.projectId, { legacyWindowsBooleanFlag: legacyFlag }),
        verification: mapVerificationRow(row),
        executionUnlocked: this.hasVerifiedExecutionEvidence(input.projectId),
        errorCode: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        message:
          "开机前无法核实当前 Colab 登录账号（colab whoami 超时、失败或输出不可解析），已中止首次受监督验证（零开机）。",
      };
    }
    const disclosedAlias = disclosure.accountAlias?.trim() || "";
    if (
      disclosedAlias &&
      !PLACEHOLDER_VERIFY_ACCOUNTS.has(disclosedAlias) &&
      !isColabAccountAliasConsistent(launchAccountAlias, disclosedAlias)
    ) {
      return {
        action: "approve_and_run",
        ok: false,
        summary: this.getSummary(input.projectId, { legacyWindowsBooleanFlag: legacyFlag }),
        verification: mapVerificationRow(row),
        executionUnlocked: this.hasVerifiedExecutionEvidence(input.projectId),
        errorCode: HUB_ERROR_CODES.ACCOUNT_MISMATCH,
        message:
          "批准执行前检测到当前 Colab 登录账号与生成验证披露时的账号不一致，已中止首次验证（零开机），请重新生成验证提案。",
      };
    }

    // 3. Snapshot pre-launch `sessions` baseline (ALL pre-existing sessions become permanently protected `external_owned`)
    const baselineRes = await this.execSafe(executablePath, ["sessions"], this.controlTimeoutMs);
    if (baselineRes.timedOut || baselineRes.exitCode !== 0) {
      const authErr = detectColabAuthFailure(
        baselineRes.stdout,
        baselineRes.stderr,
        baselineRes.exitCode,
      );
      return {
        action: "approve_and_run",
        ok: false,
        summary: this.getSummary(input.projectId, { legacyWindowsBooleanFlag: legacyFlag }),
        verification: mapVerificationRow(row),
        executionUnlocked: this.hasVerifiedExecutionEvidence(input.projectId),
        errorCode: authErr.isAuthError
          ? HUB_ERROR_CODES.AUTH_REQUIRED
          : HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        message: authErr.isAuthError
          ? authErr.reason
          : "开机前无法读取现有会话基线（colab sessions），已中止首次验证以保护外部实例（零开机）。",
      };
    }

    const parsedBaseline = parseColabSessionsOutput(baselineRes.stdout);
    if (!parsedBaseline.ok) {
      return {
        action: "approve_and_run",
        ok: false,
        summary: this.getSummary(input.projectId, { legacyWindowsBooleanFlag: legacyFlag }),
        verification: mapVerificationRow(row),
        executionUnlocked: this.hasVerifiedExecutionEvidence(input.projectId),
        errorCode: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        message: `无法解析开机前会话基线（${parsedBaseline.reason}），已中止首次验证（零开机）。`,
      };
    }

    const preLaunchBaseline: ColabSupervisedVerifySessionBaselineEntry[] = parsedBaseline.data.map(
      (s) => ({
        sessionName: s.sessionName,
        endpoint: s.endpoint,
        hardware: s.hardware,
        ownership: "external_owned",
      }),
    );
    const protectedEndpoints = new Set(preLaunchBaseline.map((s) => s.endpoint));
    const protectedNames = new Set(
      preLaunchBaseline.map((s) => s.sessionName).filter((n) => n !== "?"),
    );

    if (protectedNames.has(sessionName)) {
      return {
        action: "approve_and_run",
        ok: false,
        summary: this.getSummary(input.projectId, { legacyWindowsBooleanFlag: legacyFlag }),
        executionUnlocked: this.hasVerifiedExecutionEvidence(input.projectId),
        errorCode: HUB_ERROR_CODES.POLICY_CONFLICT,
        message: `生成的验证会话名 [${sessionName}] 与已有外部实例冲突，已中止开机。`,
      };
    }

    // 4. Pre-launch `usage` snapshot (for honest CU delta & burn-rate verification)
    let usageBeforeCu: number | null = null;
    let burnRateBefore = 0;
    const usageBeforeRes = await this.execSafe(executablePath, ["usage"], this.controlTimeoutMs);
    if (!usageBeforeRes.timedOut && usageBeforeRes.exitCode === 0) {
      const parsedUsageBefore = parseColabUsageOutput(usageBeforeRes.stdout);
      if (parsedUsageBefore.ok) {
        usageBeforeCu = parsedUsageBefore.data.totalCu;
        burnRateBefore = parsedUsageBefore.data.burnRateCuPerHour;
      }
    }

    // 5. Persist approval, pre-launch baseline, AND R06 pre-submit durable commitment BEFORE `new`!
    const submitJobId = `verify_${row.verification_id}`;
    const submitStepId = "supervised_first_launch";
    const submitRequestKey = `colab_verify:${row.verification_id}`;
    const newArgs = buildSupervisedColabNewArgs(sessionName, disclosure.hardware, disclosure.highMem);

    // A different panel can cancel or replace the proposal while CLI probes are pending.
    const committed = this.db.runInTransaction((conn) => {
      const change = conn
        .prepare(
          `UPDATE colab_supervised_verifications
           SET status = 'running',
               approved_at = ?,
               approved_by_role = 'panel',
               pre_launch_baseline_json = ?,
               usage_before_cu = ?,
               burn_rate_before = ?,
               new_command_count = 1,
               launch_cli_version = ?,
               launch_cli_path_fingerprint = ?,
               launch_account_alias = ?,
               launch_verification_mode = ?,
               next_action = '正在创建专属测试实例并等待服务端确认。',
               updated_at = ?
           WHERE verification_id = ? AND project_id = ? AND status = 'proposed'
             AND approved_at IS NULL AND new_command_count = 0 AND expires_at >= ?`,
        )
        .run(
          nowIso,
          JSON.stringify(preLaunchBaseline),
          usageBeforeCu,
          burnRateBefore,
          cliVersion,
          cliPathFingerprint,
          launchAccountAlias,
          verificationMode,
          nowIso,
          row.verification_id,
          input.projectId,
          this.clock().toISOString(),
        );
      if (!change.changes) return false;

      recordPreSubmitCommitmentInTx(conn, {
        jobId: submitJobId,
        stepId: submitStepId,
        attemptId: `att_${row.verification_id}`,
        projectId: input.projectId,
        requestKey: submitRequestKey,
        platform: "colab",
        submissionPhase: "outcome_unknown",
        resourceState: "active",
        remoteRef: sessionName,
        evidenceSummary: `已获本人单次批准，准备执行 colab ${newArgs.join(" ")}（基线保护 ${preLaunchBaseline.length} 个外部实例）。`,
        updatedAt: nowIso,
      });
      this.db.bumpStateVersionInTx();
      return true;
    });
    if (!committed) {
      return {
        action: "approve_and_run", ok: false,
        summary: this.getSummary(input.projectId, { legacyWindowsBooleanFlag: legacyFlag }),
        executionUnlocked: this.hasVerifiedExecutionEvidence(input.projectId),
        errorCode: HUB_ERROR_CODES.POLICY_CONFLICT,
        message: "提案已取消、过期或已处理，未发出新的开机命令。请刷新核对。",
      };
    }

    // 6. Execute real 0.8.1 `new -s <hubSessionName> ...` ONCE (never send a second `new`!)
    const newRes = await this.execSafe(executablePath, newArgs, this.provisionTimeoutMs);
    let reconciledAfterTimeout = false;
    let boundEndpoint: string | null = null;
    let actualHardware: string | null = null;
    let createdOnServer = false;

    if (!newRes.timedOut && newRes.exitCode === 0) {
      const combined = stripAnsi(`${newRes.stdout}\n${newRes.stderr}`);
      boundEndpoint = ENDPOINT_RE.exec(combined)?.[1] ?? null;
    } else {
      reconciledAfterTimeout = true;
      const reconIso = this.clock().toISOString();
      this.db.runInTransaction((conn) => {
        conn
          .prepare(
            `UPDATE colab_supervised_verifications
             SET status = 'reconciling', reconciled_after_timeout = 1,
                 next_action = '创建请求超时或异常退出，正在查服务端 sessions 对账原请求（绝不重发第二次 new）。',
                 updated_at = ?
             WHERE verification_id = ?`,
          )
          .run(reconIso, row.verification_id);
        this.db.bumpStateVersionInTx();
      });
    }

    // 7. Always query backend `sessions` to verify created instance, hardware, endpoint & ownership
    const checkSessionsRes = await this.execSafe(
      executablePath,
      ["sessions"],
      this.controlTimeoutMs,
    );
    const checkIso = this.clock().toISOString();

    if (checkSessionsRes.timedOut || checkSessionsRes.exitCode !== 0) {
      const errMsg = `[RELEASE_PENDING] ${
        reconciledAfterTimeout ? "创建超时后" : "创建后"
      }无法查询服务端 sessions 对账 [${sessionName}]，无法证实实例是否已创建或释放，禁止重发第二次 new，正常执行入口持续锁定！`;
      this.persistReleasePendingVerification({
        verificationId: row.verification_id,
        projectId: input.projectId,
        sessionName,
        endpoint: boundEndpoint,
        hardware: disclosure.hardware,
        accountAlias: disclosure.accountAlias,
        usageBeforeCu,
        usageAfterCu: null,
        actualHardware: null,
        actualBurnRate: null,
        hardwareMatched: null,
        rateWithinCap: null,
        ownershipVerified: null,
        reconciledAfterTimeout,
        stopCommandCount: 0,
        errorMessage: errMsg,
        nowIso: checkIso,
        submitJobId,
        submitStepId,
      });
      const updated = mapVerificationRow(
        this.getVerificationRowById(input.projectId, row.verification_id)!,
      );
      const summary = this.getSummary(input.projectId, { legacyWindowsBooleanFlag: legacyFlag });
      return {
        action: "approve_and_run",
        ok: false,
        summary,
        verification: updated,
        executionUnlocked: false,
        errorCode: HUB_ERROR_CODES.RELEASE_PENDING,
        message: errMsg,
      };
    }

    const parsedAfterNew = parseColabSessionsOutput(checkSessionsRes.stdout);
    if (!parsedAfterNew.ok) {
      const errMsg = `[RELEASE_PENDING] 服务端 sessions 输出无法解析（${parsedAfterNew.reason}），无法确认 [${sessionName}] 状态，正常执行入口持续锁定！`;
      this.persistReleasePendingVerification({
        verificationId: row.verification_id,
        projectId: input.projectId,
        sessionName,
        endpoint: boundEndpoint,
        hardware: disclosure.hardware,
        accountAlias: disclosure.accountAlias,
        usageBeforeCu,
        usageAfterCu: null,
        actualHardware: null,
        actualBurnRate: null,
        hardwareMatched: null,
        rateWithinCap: null,
        ownershipVerified: null,
        reconciledAfterTimeout,
        stopCommandCount: 0,
        errorMessage: errMsg,
        nowIso: checkIso,
        submitJobId,
        submitStepId,
      });
      const updated = mapVerificationRow(
        this.getVerificationRowById(input.projectId, row.verification_id)!,
      );
      const summary = this.getSummary(input.projectId, { legacyWindowsBooleanFlag: legacyFlag });
      return {
        action: "approve_and_run",
        ok: false,
        summary,
        verification: updated,
        executionUnlocked: false,
        errorCode: HUB_ERROR_CODES.RELEASE_PENDING,
        message: errMsg,
      };
    }

    const createdEntry = parsedAfterNew.data.find(
      (s) =>
        s.sessionName === sessionName ||
        (boundEndpoint !== null && s.endpoint === boundEndpoint),
    );

    if (!createdEntry) {
      const failMsg = reconciledAfterTimeout
        ? `创建请求${
            newRes.timedOut ? "超时" : `退出码 ${newRes.exitCode ?? "unknown"}`
          }，已向服务端 sessions 对账原请求（未重发第二次 new）：确认实例 [${sessionName}] 未创建，零遗留资源。`
        : `服务端 sessions 未找到新创建的 [${sessionName}]，未产出验证证据，正常执行入口保持锁定。`;
      this.db.runInTransaction((conn) => {
        conn
          .prepare(
            `UPDATE colab_supervised_verifications
             SET status = 'failed_not_created',
                 reconciled_after_timeout = ?,
                 last_error = ?,
                 next_action = '服务端已确认未创建该实例，可排查网络/配额后重新发起验证。',
                 updated_at = ?
             WHERE verification_id = ?`,
          )
          .run(reconciledAfterTimeout ? 1 : 0, failMsg, checkIso, row.verification_id);

        transitionSubmissionLifecycleInTx(conn, {
          jobId: submitJobId,
          stepId: submitStepId,
          submissionPhase: "unsubmitted",
          resourceState: "none",
          remoteRef: null,
          evidenceSummary: failMsg,
          updatedAt: checkIso,
        });
        this.db.bumpStateVersionInTx();
      });
      const updated = mapVerificationRow(
        this.getVerificationRowById(input.projectId, row.verification_id)!,
      );
      const summary = this.getSummary(input.projectId, { legacyWindowsBooleanFlag: legacyFlag });
      return {
        action: "approve_and_run",
        ok: false,
        summary,
        verification: updated,
        executionUnlocked: false,
        errorCode: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        message: failMsg,
      };
    }

    createdOnServer = true;
    boundEndpoint = createdEntry.endpoint;
    actualHardware = createdEntry.hardware;

    // 8. Verify ownership, hardware match & burn rate
    const ownershipVerified =
      createdEntry.sessionName === sessionName &&
      !protectedEndpoints.has(createdEntry.endpoint) &&
      !protectedNames.has(createdEntry.sessionName);
    const hardwareMatched = doesActualHardwareMatch(disclosure.hardware, actualHardware);

    let actualBurnRate: number | null = null;
    let usageMidCu: number | null = usageBeforeCu;
    let rateWithinCap = true;

    const usageMidRes = await this.execSafe(executablePath, ["usage"], this.controlTimeoutMs);
    if (!usageMidRes.timedOut && usageMidRes.exitCode === 0) {
      const parsedMid = parseColabUsageOutput(usageMidRes.stdout);
      if (parsedMid.ok) {
        usageMidCu = parsedMid.data.totalCu;
        const deltaRate = Math.max(0, parsedMid.data.burnRateCuPerHour - burnRateBefore);
        actualBurnRate =
          deltaRate > 0 ? Number(deltaRate.toFixed(2)) : parsedMid.data.burnRateCuPerHour;
        const rateLimit = disclosure.cuRateUpperBound * RATE_TOLERANCE_MULTIPLIER;
        const projectedCu = (actualBurnRate * disclosure.maxDurationMinutes) / 60;
        if (actualBurnRate > rateLimit || projectedCu > disclosure.cuCap * RATE_TOLERANCE_MULTIPLIER) {
          rateWithinCap = false;
        }
      }
    }

    const allChecksPassed = createdOnServer && ownershipVerified && hardwareMatched && rateWithinCap;

    // 9. ALWAYS stop ONLY our unique Hub-owned sessionName (NEVER external sessions, NEVER `stop --all`)
    let stopCommandCount = 0;
    let stopRes: ColabCliExecResult | null = null;
    if (ownershipVerified && !protectedEndpoints.has(boundEndpoint)) {
      const stopArgs = buildSupervisedColabStopArgs(sessionName);
      stopCommandCount = 1;
      this.db.runInTransaction((conn) => {
        conn
          .prepare(
            `UPDATE colab_supervised_verifications
             SET status = 'verifying_release',
                 server_endpoint = ?,
                 actual_hardware = ?,
                 actual_burn_rate_cu_per_hour = ?,
                 hardware_matched = ?,
                 rate_within_cap = ?,
                 ownership_verified = ?,
                 stop_command_count = 1,
                 next_action = '正在停止本次自建测试实例并复查服务端 sessions 确认释放。',
                 updated_at = ?
             WHERE verification_id = ?`,
          )
          .run(
            boundEndpoint,
            actualHardware,
            actualBurnRate,
            hardwareMatched ? 1 : 0,
            rateWithinCap ? 1 : 0,
            ownershipVerified ? 1 : 0,
            this.clock().toISOString(),
            row.verification_id,
          );
        this.db.bumpStateVersionInTx();
      });
      stopRes = await this.execSafe(executablePath, stopArgs, this.stopTimeoutMs);
    }

    // 10. Recheck backend `sessions` and `usage` to confirm release!
    const [verifySessionsRes, usageAfterRes] = await Promise.all([
      this.execSafe(executablePath, ["sessions"], this.controlTimeoutMs),
      this.execSafe(executablePath, ["usage"], this.controlTimeoutMs),
    ]);
    const doneIso = this.clock().toISOString();

    let usageAfterCu: number | null = usageMidCu;
    if (!usageAfterRes.timedOut && usageAfterRes.exitCode === 0) {
      const parsedAfter = parseColabUsageOutput(usageAfterRes.stdout);
      if (parsedAfter.ok) {
        usageAfterCu = parsedAfter.data.totalCu;
      }
    }

    let releaseConfirmed = false;
    let externalSessionsPreservedCount = 0;

    if (!verifySessionsRes.timedOut && verifySessionsRes.exitCode === 0) {
      const parsedVerify = parseColabSessionsOutput(verifySessionsRes.stdout);
      if (parsedVerify.ok) {
        const stillAlive = parsedVerify.data.find(
          (s) =>
            s.sessionName === sessionName ||
            (boundEndpoint !== null && s.endpoint === boundEndpoint),
        );
        releaseConfirmed = !stillAlive;
        const afterEndpoints = new Set(parsedVerify.data.map((s) => s.endpoint));
        externalSessionsPreservedCount = preLaunchBaseline.filter((b) =>
          afterEndpoints.has(b.endpoint),
        ).length;
      }
    }

    if (!releaseConfirmed) {
      const errMsg = `[RELEASE_PENDING] ${
        stopRes?.timedOut ? "stop 超时" : stopRes ? `stop 退出码 ${stopRes.exitCode ?? "unknown"}` : "未确认归属"
      }，复查服务端 sessions 未能证实 [${sessionName}] 已释放！正常执行入口持续锁定，请立即核对并回收。`;
      this.persistReleasePendingVerification({
        verificationId: row.verification_id,
        projectId: input.projectId,
        sessionName,
        endpoint: boundEndpoint,
        hardware: actualHardware ?? disclosure.hardware,
        accountAlias: disclosure.accountAlias,
        usageBeforeCu,
        usageAfterCu,
        actualHardware,
        actualBurnRate,
        hardwareMatched,
        rateWithinCap,
        ownershipVerified,
        reconciledAfterTimeout,
        stopCommandCount,
        errorMessage: errMsg,
        nowIso: doneIso,
        submitJobId,
        submitStepId,
      });
      const updated = mapVerificationRow(
        this.getVerificationRowById(input.projectId, row.verification_id)!,
      );
      const summary = this.getSummary(input.projectId, { legacyWindowsBooleanFlag: legacyFlag });
      return {
        action: "approve_and_run",
        ok: false,
        summary,
        verification: updated,
        executionUnlocked: false,
        errorCode: HUB_ERROR_CODES.RELEASE_PENDING,
        message: errMsg,
      };
    }

    // 11. Released & verified absent on backend! Now check whether hardware/rate/ownership ALL passed.
    if (!allChecksPassed) {
      const mismatchReasons: string[] = [];
      if (!hardwareMatched) {
        mismatchReasons.push(
          `硬件不符（申请 ${disclosure.hardware.toUpperCase()}，服务端返回 ${actualHardware ?? "未知"}）`,
        );
      }
      if (!rateWithinCap) {
        mismatchReasons.push(
          `费率超出上限（实测 ${actualBurnRate ?? "未知"} CU/h，申请上界 ${disclosure.cuRateUpperBound} CU/h / 总上限 ${disclosure.cuCap} CU）`,
        );
      }
      if (!ownershipVerified) {
        mismatchReasons.push("实例归属校验未通过");
      }
      const mismatchMsg = `${mismatchReasons.join("；")}。已立即停止自建实例 [${sessionName}] 并经服务端 sessions 确认释放（保留外部实例 ${externalSessionsPreservedCount}/${preLaunchBaseline.length} 个）；未产出验证证据，正常执行保持锁定。`;

      this.db.runInTransaction((conn) => {
        conn
          .prepare(
            `UPDATE colab_supervised_verifications
             SET status = 'failed_mismatch',
                 server_endpoint = ?,
                 actual_hardware = ?,
                 actual_burn_rate_cu_per_hour = ?,
                 usage_after_cu = ?,
                 hardware_matched = ?,
                 rate_within_cap = ?,
                 ownership_verified = ?,
                 release_confirmed = 1,
                 reconciled_after_timeout = ?,
                 stop_command_count = ?,
                 last_error = ?,
                 next_action = '自建实例已安全回收且未解锁执行；请核对硬件规格与费率上限后重新发起。',
                 updated_at = ?
             WHERE verification_id = ?`,
          )
          .run(
            boundEndpoint,
            actualHardware,
            actualBurnRate,
            usageAfterCu,
            hardwareMatched ? 1 : 0,
            rateWithinCap ? 1 : 0,
            ownershipVerified ? 1 : 0,
            reconciledAfterTimeout ? 1 : 0,
            stopCommandCount,
            mismatchMsg,
            doneIso,
            row.verification_id,
          );

        transitionSubmissionLifecycleInTx(conn, {
          jobId: submitJobId,
          stepId: submitStepId,
          submissionPhase: "saved",
          resourceState: "released_verified",
          remoteRef: boundEndpoint ?? sessionName,
          evidenceSummary: mismatchMsg,
          updatedAt: doneIso,
        });
        this.db.bumpStateVersionInTx();
      });

      const updated = mapVerificationRow(
        this.getVerificationRowById(input.projectId, row.verification_id)!,
      );
      const summary = this.getSummary(input.projectId, { legacyWindowsBooleanFlag: legacyFlag });
      return {
        action: "approve_and_run",
        ok: false,
        summary,
        verification: updated,
        executionUnlocked: false,
        errorCode: HUB_ERROR_CODES.POLICY_CONFLICT,
        message: mismatchMsg,
      };
    }

    // 12. ALL CHECKS PASSED -> Persist SEPARATE `colab_verification_evidence` record!
    const evidenceId = `cve_${randomBytes(6).toString("hex")}`;
    const modeLabel = COLAB_VERIFICATION_EVIDENCE_MODE_LABELS[verificationMode];
    const evidenceSummary = `已通过首次受监督开停验证（${modeLabel}）：实例 [${sessionName}]${
      boundEndpoint ? `（${boundEndpoint}）` : ""
    } 硬件 ${actualHardware} 与申请 ${disclosure.hardware.toUpperCase()} 一致，归属已核实，费率在上限内，服务端 sessions 已确认释放且外部实例保留 ${externalSessionsPreservedCount}/${preLaunchBaseline.length} 个。`;

    this.db.runInTransaction((conn) => {
      conn
        .prepare(
          `INSERT INTO colab_verification_evidence (
            evidence_id, verification_id, project_id, account_alias, session_name, endpoint,
            requested_hardware, actual_hardware, requested_high_mem, cu_cap, cu_rate_upper_bound,
            actual_burn_rate_cu_per_hour, usage_before_cu, usage_after_cu,
            hardware_matched, rate_within_cap, ownership_verified, release_confirmed,
            external_sessions_count_before, external_sessions_preserved_count,
            verification_mode, cli_version, cli_path_fingerprint, verified_at, summary
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, 1, 1, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          evidenceId,
          row.verification_id,
          input.projectId,
          launchAccountAlias,
          sessionName,
          boundEndpoint,
          disclosure.hardware,
          actualHardware,
          disclosure.highMem ? 1 : 0,
          disclosure.cuCap,
          disclosure.cuRateUpperBound,
          actualBurnRate,
          usageBeforeCu,
          usageAfterCu,
          preLaunchBaseline.length,
          externalSessionsPreservedCount,
          verificationMode,
          cliVersion,
          cliPathFingerprint,
          doneIso,
          evidenceSummary,
        );

      conn
        .prepare(
          `UPDATE colab_supervised_verifications
           SET status = 'verified_released',
               server_endpoint = ?,
               actual_hardware = ?,
               actual_burn_rate_cu_per_hour = ?,
               usage_after_cu = ?,
               hardware_matched = 1,
               rate_within_cap = 1,
               ownership_verified = 1,
               release_confirmed = 1,
               reconciled_after_timeout = ?,
               stop_command_count = ?,
               evidence_id = ?,
               last_error = NULL,
               next_action = ?,
               updated_at = ?
           WHERE verification_id = ?`,
        )
        .run(
          boundEndpoint,
          actualHardware,
          actualBurnRate,
          usageAfterCu,
          reconciledAfterTimeout ? 1 : 0,
          stopCommandCount,
          evidenceId,
          `验证成功证据已独立落盘（${evidenceId} · ${modeLabel}）。`,
          doneIso,
          row.verification_id,
        );

      transitionSubmissionLifecycleInTx(conn, {
        jobId: submitJobId,
        stepId: submitStepId,
        submissionPhase: "saved",
        resourceState: "released_verified",
        remoteRef: boundEndpoint ?? sessionName,
        evidenceSummary,
        updatedAt: doneIso,
      });
      this.db.bumpStateVersionInTx();
    });

    this.markRuntimeReleasedIfPresent({
      verificationId: row.verification_id,
      sessionName,
      endpoint: boundEndpoint,
      hardware: actualHardware ?? disclosure.hardware,
      summary: evidenceSummary,
      remainingCount: externalSessionsPreservedCount,
      unrelatedCount: externalSessionsPreservedCount,
      usageBeforeCu,
      usageAfterCu,
      nowIso: doneIso,
    });

    const updated = mapVerificationRow(
      this.getVerificationRowById(input.projectId, row.verification_id)!,
    );
    const evidenceRow = this.db
      .getConnection()
      .prepare("SELECT * FROM colab_verification_evidence WHERE evidence_id = ?")
      .get(evidenceId) as unknown as StoredEvidenceRow;
    const evidence = mapEvidenceRow(evidenceRow);
    const summary = this.getSummary(input.projectId, { legacyWindowsBooleanFlag: legacyFlag });

    return {
      action: "approve_and_run",
      ok: true,
      summary,
      verification: updated,
      evidence,
      executionUnlocked: summary.normalExecutionUnlocked,
      message: evidenceSummary,
    };
  }

  private persistReleasePendingVerification(params: {
    verificationId: string;
    projectId: string;
    sessionName: string;
    endpoint: string | null;
    hardware: string;
    accountAlias: string;
    usageBeforeCu: number | null;
    usageAfterCu: number | null;
    actualHardware: string | null;
    actualBurnRate: number | null;
    hardwareMatched: boolean | null;
    rateWithinCap: boolean | null;
    ownershipVerified: boolean | null;
    reconciledAfterTimeout: boolean;
    stopCommandCount: number;
    errorMessage: string;
    nowIso: string;
    submitJobId: string;
    submitStepId: string;
  }): void {
    this.db.runInTransaction((conn) => {
      conn
        .prepare(
          `UPDATE colab_supervised_verifications
           SET status = 'release_pending',
               server_endpoint = COALESCE(?, server_endpoint),
               actual_hardware = COALESCE(?, actual_hardware),
               actual_burn_rate_cu_per_hour = COALESCE(?, actual_burn_rate_cu_per_hour),
               usage_after_cu = COALESCE(?, usage_after_cu),
               hardware_matched = COALESCE(?, hardware_matched),
               rate_within_cap = COALESCE(?, rate_within_cap),
               ownership_verified = COALESCE(?, ownership_verified),
               release_confirmed = 0,
               reconciled_after_timeout = ?,
               stop_command_count = ?,
               last_error = ?,
               next_action = '请点击「核对并释放自建测试实例」复查服务端 sessions；未证实释放前正常执行保持锁定。',
               updated_at = ?
           WHERE verification_id = ?`,
        )
        .run(
          params.endpoint,
          params.actualHardware,
          params.actualBurnRate,
          params.usageAfterCu,
          params.hardwareMatched === null ? null : params.hardwareMatched ? 1 : 0,
          params.rateWithinCap === null ? null : params.rateWithinCap ? 1 : 0,
          params.ownershipVerified === null ? null : params.ownershipVerified ? 1 : 0,
          params.reconciledAfterTimeout ? 1 : 0,
          params.stopCommandCount,
          sanitizeDisplayText(params.errorMessage, 260),
          params.nowIso,
          params.verificationId,
        );

      transitionSubmissionLifecycleInTx(conn, {
        jobId: params.submitJobId,
        stepId: params.submitStepId,
        submissionPhase: "outcome_unknown",
        resourceState: "release_pending",
        remoteRef: params.endpoint ?? params.sessionName,
        evidenceSummary: params.errorMessage,
        updatedAt: params.nowIso,
      });
      this.db.bumpStateVersionInTx();
    });

    this.registerRuntimeReleasePending({
      projectId: params.projectId,
      verificationId: params.verificationId,
      sessionName: params.sessionName,
      endpoint: params.endpoint,
      hardware: params.hardware,
      accountAlias: params.accountAlias,
      errorMessage: params.errorMessage,
      usageBeforeCu: params.usageBeforeCu,
      usageAfterCu: params.usageAfterCu,
      nowIso: params.nowIso,
    });
  }

  /**
   * Recovery for `release_pending`: queries backend `sessions` first; if the Hub-owned test session
   * is still alive and caller is panel, stops ONLY that session and re-verifies absence via `sessions`.
   * Never touches any session from `pre_launch_baseline` (`external_owned`), never calls `new`!
   */
  async reconcileAndStopVerification(
    input: ReconcileVerificationInput,
  ): Promise<ColabVerifyOperationResult> {
    const legacyFlag = input.legacyWindowsBooleanFlag;
    const row = this.getVerificationRowById(input.projectId, input.verificationId);
    if (!row) {
      return {
        action: "reconcile_and_stop",
        ok: false,
        summary: this.getSummary(input.projectId, { legacyWindowsBooleanFlag: legacyFlag }),
        executionUnlocked: this.hasVerifiedExecutionEvidence(input.projectId),
        errorCode: HUB_ERROR_CODES.INVALID_INPUT,
        message: "未找到指定的验证记录。",
      };
    }

    const sessionName = validateHubColabSessionName(row.session_name);
    const baseline = safeJsonParse<ColabSupervisedVerifySessionBaselineEntry[]>(
      row.pre_launch_baseline_json,
      [],
    );
    const protectedEndpoints = new Set(baseline.map((b) => b.endpoint));
    const disclosure = safeJsonParse<ColabSupervisedVerifyDisclosure>(row.disclosure_json, {
      accountAlias: "未核实账号",
      hardware: "cpu",
      highMem: false,
      maxDurationMinutes: DEFAULT_MAX_DURATION_MINUTES,
      cuRateUpperBound: 0.07,
      cuCap: 0.5,
      reclaimPlan: "",
      failureDisposition: "",
      cliCommandPreview: "",
      upstreamPlatformNote: "",
      zeroLaunchBeforeApproval: true,
      banStopAll: true,
      externalSessionsProtected: true,
    });

    const located = await this.runner.locate();
    if (!located.found) {
      return {
        action: "reconcile_and_stop",
        ok: false,
        summary: this.getSummary(input.projectId, { legacyWindowsBooleanFlag: legacyFlag }),
        verification: mapVerificationRow(row),
        executionUnlocked: false,
        errorCode: HUB_ERROR_CODES.RELEASE_PENDING,
        message: "无法定位本机 Colab CLI，保持 RELEASE_PENDING 与执行锁定。",
      };
    }

    const probeRes = await this.execSafe(located.executablePath, ["sessions"], this.controlTimeoutMs);
    if (probeRes.timedOut || probeRes.exitCode !== 0) {
      return {
        action: "reconcile_and_stop",
        ok: false,
        summary: this.getSummary(input.projectId, { legacyWindowsBooleanFlag: legacyFlag }),
        verification: mapVerificationRow(row),
        executionUnlocked: false,
        errorCode: HUB_ERROR_CODES.RELEASE_PENDING,
        message: "复查服务端 sessions 失败，保持 RELEASE_PENDING 与执行锁定。",
      };
    }
    const parsedProbe = parseColabSessionsOutput(probeRes.stdout);
    if (!parsedProbe.ok) {
      return {
        action: "reconcile_and_stop",
        ok: false,
        summary: this.getSummary(input.projectId, { legacyWindowsBooleanFlag: legacyFlag }),
        verification: mapVerificationRow(row),
        executionUnlocked: false,
        errorCode: HUB_ERROR_CODES.RELEASE_PENDING,
        message: `无法解析服务端 sessions（${parsedProbe.reason}），保持 RELEASE_PENDING 与执行锁定。`,
      };
    }

    let alive = parsedProbe.data.find(
      (s) =>
        s.sessionName === sessionName ||
        (row.server_endpoint !== null && s.endpoint === row.server_endpoint),
    );
    let stopCount = Number(row.stop_command_count);

    if (alive) {
      if (input.callerRole !== "panel") {
        return {
          action: "reconcile_and_stop",
          ok: false,
          summary: this.getSummary(input.projectId, { legacyWindowsBooleanFlag: legacyFlag }),
          verification: mapVerificationRow(row),
          executionUnlocked: false,
          errorCode: HUB_ERROR_CODES.RELEASE_PENDING,
          message: `对账确认测试实例 [${sessionName}]（${alive.endpoint}）仍处于活动状态，请由本人在右栏点击「核对并释放自建测试实例」执行回收。`,
        };
      }
      if (protectedEndpoints.has(alive.endpoint)) {
        return {
          action: "reconcile_and_stop",
          ok: false,
          summary: this.getSummary(input.projectId, { legacyWindowsBooleanFlag: legacyFlag }),
          verification: mapVerificationRow(row),
          executionUnlocked: false,
          errorCode: HUB_ERROR_CODES.POLICY_CONFLICT,
          message: `安全拦截：目标端点 ${alive.endpoint} 属于开机前受保护的外部实例基线，严禁停止！`,
        };
      }

      stopCount += 1;
      await this.execSafe(
        located.executablePath,
        buildSupervisedColabStopArgs(sessionName),
        this.stopTimeoutMs,
      );
      const recheckRes = await this.execSafe(
        located.executablePath,
        ["sessions"],
        this.controlTimeoutMs,
      );
      if (recheckRes.timedOut || recheckRes.exitCode !== 0) {
        return {
          action: "reconcile_and_stop",
          ok: false,
          summary: this.getSummary(input.projectId, { legacyWindowsBooleanFlag: legacyFlag }),
          verification: mapVerificationRow(row),
          executionUnlocked: false,
          errorCode: HUB_ERROR_CODES.RELEASE_PENDING,
          message: "执行回收后复查服务端 sessions 失败，保持 RELEASE_PENDING 与执行锁定。",
        };
      }
      const parsedRecheck = parseColabSessionsOutput(recheckRes.stdout);
      if (!parsedRecheck.ok) {
        return {
          action: "reconcile_and_stop",
          ok: false,
          summary: this.getSummary(input.projectId, { legacyWindowsBooleanFlag: legacyFlag }),
          verification: mapVerificationRow(row),
          executionUnlocked: false,
          errorCode: HUB_ERROR_CODES.RELEASE_PENDING,
          message: `回收后无法解析服务端 sessions（${parsedRecheck.reason}），保持 RELEASE_PENDING 与执行锁定。`,
        };
      }
      alive = parsedRecheck.data.find(
        (s) =>
          s.sessionName === sessionName ||
          (row.server_endpoint !== null && s.endpoint === row.server_endpoint),
      );
      if (alive) {
        return {
          action: "reconcile_and_stop",
          ok: false,
          summary: this.getSummary(input.projectId, { legacyWindowsBooleanFlag: legacyFlag }),
          verification: mapVerificationRow(row),
          executionUnlocked: false,
          errorCode: HUB_ERROR_CODES.RELEASE_PENDING,
          message: `[RELEASE_PENDING] 回收后服务端 sessions 仍显示 [${sessionName}]（${alive.endpoint}）处于活动状态，保持执行锁定！`,
        };
      }
    }

    // Confirmed absent from backend `sessions`!
    // Probe `version` and `whoami` only AFTER confirming release so releasing an owned instance
    // is NEVER blocked by CLI version, executable path, mode, or account drift!
    let reconciledCliVersion: string | null = null;
    try {
      const verRes = await this.execSafe(located.executablePath, ["version"], this.controlTimeoutMs);
      if (!verRes.timedOut && verRes.exitCode === 0) {
        reconciledCliVersion = parseColabVersionOutput(verRes.stdout, verRes.stderr);
      }
    } catch {
      reconciledCliVersion = null;
    }

    let reconciledAccountAlias: string | null = null;
    try {
      const whoamiRes = await this.execSafe(located.executablePath, ["whoami"], this.controlTimeoutMs);
      const whoamiAuthErr = detectColabAuthFailure(
        whoamiRes.stdout,
        whoamiRes.stderr,
        whoamiRes.exitCode,
      );
      if (!whoamiAuthErr.isAuthError && !whoamiRes.timedOut && whoamiRes.exitCode === 0) {
        const parsedWhoami = parseColabWhoamiOutput(whoamiRes.stdout);
        if (parsedWhoami.ok) {
          const cleaned = sanitizeAlias(parsedWhoami.data.maskedAccountAlias, "");
          if (cleaned && !PLACEHOLDER_VERIFY_ACCOUNTS.has(cleaned)) {
            reconciledAccountAlias = cleaned;
          }
        }
      }
    } catch {
      reconciledAccountAlias = null;
    }

    const reconciledPathFingerprint = computePathFingerprint(located.executablePath);
    const reconciledVerificationMode = this.resolveEffectiveVerificationMode(
      located.executablePath,
      located.source,
    );

    const origCliVersion = row.launch_cli_version?.trim() || null;
    const origPathFingerprint = row.launch_cli_path_fingerprint?.trim() || null;
    const origAccountAlias = row.launch_account_alias?.trim() || null;
    const origVerificationMode: ColabVerificationEvidenceMode | null =
      row.launch_verification_mode === "controlled_fake_cli" ||
      row.launch_verification_mode === "real_live_verified"
        ? row.launch_verification_mode
        : null;

    const hasOriginalLaunchRecord = Boolean(
      origCliVersion &&
        origPathFingerprint &&
        origAccountAlias &&
        !PLACEHOLDER_VERIFY_ACCOUNTS.has(origAccountAlias) &&
        origVerificationMode,
    );

    let envDriftBlockReason: string | null = null;
    if (!hasOriginalLaunchRecord) {
      envDriftBlockReason =
        "缺少开机前持久化的原始执行环境或账号归属记录，无法确认旧验证适用于当前环境，普通开机保持锁定，请在当前环境重新执行首次受监督开停验证。";
    } else if (!reconciledCliVersion) {
      envDriftBlockReason =
        "当前无法核实 Colab CLI 版本，未写入缺版本解锁证据，普通开机保持锁定直至重新验证。";
    } else if (reconciledCliVersion !== origCliVersion) {
      envDriftBlockReason = `当前 Colab CLI 版本（${reconciledCliVersion}）与开机时版本（${origCliVersion}）不一致，禁止把旧开机的证据记到新版本环境，普通开机保持锁定，请在当前环境重新执行首次受监督开停验证。`;
    } else if (reconciledPathFingerprint !== origPathFingerprint) {
      envDriftBlockReason = `当前 Colab CLI 执行路径指纹（${reconciledPathFingerprint}）与开机时（${origPathFingerprint}）不一致，禁止把旧开机的证据记到新路径环境，普通开机保持锁定，请在当前环境重新执行首次受监督开停验证。`;
    } else if (
      !reconciledAccountAlias ||
      !isColabAccountAliasConsistent(reconciledAccountAlias, origAccountAlias!)
    ) {
      envDriftBlockReason =
        "当前 Colab 登录账号与开机时核实的账号不一致或无法核实，禁止跨账号补发验证证据，普通开机保持锁定，请重新执行首次受监督开停验证。";
    } else if (reconciledVerificationMode !== origVerificationMode) {
      envDriftBlockReason = `当前验证模式（${reconciledVerificationMode}）与开机时模式（${origVerificationMode}）不一致，严禁跨隔离测试与真实环境混用验证证据，请重新执行首次受监督开停验证。`;
    }

    const doneIso = this.clock().toISOString();
    const allChecksPreviouslyPassed =
      row.hardware_matched === 1 && row.rate_within_cap === 1 && row.ownership_verified === 1;
    const canRecordEvidence = allChecksPreviouslyPassed && envDriftBlockReason === null;
    const finalStatus: ColabSupervisedVerifyStatus = canRecordEvidence
      ? "verified_released"
      : allChecksPreviouslyPassed || row.server_endpoint !== null
        ? "failed_mismatch"
        : "failed_not_created";
    const summaryText = canRecordEvidence
      ? `复查服务端 sessions 已确认 [${sessionName}] 彻底释放，且当前环境与开机时完全一致，已补全独立验证证据（CLI ${origCliVersion}）。`
      : allChecksPreviouslyPassed
        ? `复查服务端 sessions 已确认测试实例 [${sessionName}] 不再活动（已解除 RELEASE_PENDING），但${envDriftBlockReason}`
        : `复查服务端 sessions 已确认测试实例 [${sessionName}] 不再活动（已解除 RELEASE_PENDING），但因此前硬件/费率/归属核验未完整通过，未产出解锁证据。`;

    let evidence: ColabVerificationEvidenceView | null = null;
    this.db.runInTransaction((conn) => {
      let evidenceId = row.evidence_id;
      if (
        canRecordEvidence &&
        origCliVersion &&
        origPathFingerprint &&
        origAccountAlias &&
        origVerificationMode &&
        !evidenceId
      ) {
        evidenceId = `cve_${randomBytes(6).toString("hex")}`;
        conn
          .prepare(
            `INSERT INTO colab_verification_evidence (
              evidence_id, verification_id, project_id, account_alias, session_name, endpoint,
              requested_hardware, actual_hardware, requested_high_mem, cu_cap, cu_rate_upper_bound,
              actual_burn_rate_cu_per_hour, usage_before_cu, usage_after_cu,
              hardware_matched, rate_within_cap, ownership_verified, release_confirmed,
              external_sessions_count_before, external_sessions_preserved_count,
              verification_mode, cli_version, cli_path_fingerprint, verified_at, summary
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, 1, 1, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            evidenceId,
            row.verification_id,
            input.projectId,
            origAccountAlias,
            sessionName,
            row.server_endpoint,
            disclosure.hardware,
            row.actual_hardware ?? disclosure.hardware.toUpperCase(),
            disclosure.highMem ? 1 : 0,
            disclosure.cuCap,
            disclosure.cuRateUpperBound,
            row.actual_burn_rate_cu_per_hour,
            row.usage_before_cu,
            row.usage_after_cu,
            baseline.length,
            baseline.length,
            origVerificationMode,
            origCliVersion,
            origPathFingerprint,
            doneIso,
            summaryText,
          );
      }

      conn
        .prepare(
          `UPDATE colab_supervised_verifications
           SET status = ?,
               release_confirmed = 1,
               stop_command_count = ?,
               evidence_id = ?,
               last_error = ?,
               next_action = ?,
               updated_at = ?
           WHERE verification_id = ?`,
        )
        .run(
          finalStatus,
          stopCount,
          evidenceId,
          canRecordEvidence ? null : summaryText,
          summaryText,
          doneIso,
          row.verification_id,
        );

      transitionSubmissionLifecycleInTx(conn, {
        jobId: `verify_${row.verification_id}`,
        stepId: "supervised_first_launch",
        submissionPhase: "saved",
        resourceState: "released_verified",
        remoteRef: row.server_endpoint ?? sessionName,
        evidenceSummary: summaryText,
        updatedAt: doneIso,
      });
      this.db.bumpStateVersionInTx();
    });

    this.markRuntimeReleasedIfPresent({
      verificationId: row.verification_id,
      sessionName,
      endpoint: row.server_endpoint,
      hardware: row.actual_hardware ?? disclosure.hardware,
      summary: summaryText,
      remainingCount: baseline.length,
      unrelatedCount: baseline.length,
      usageBeforeCu: row.usage_before_cu,
      usageAfterCu: row.usage_after_cu,
      nowIso: doneIso,
    });

    if (canRecordEvidence) {
      evidence = this.getLatestVerifiedEvidence(input.projectId);
    }

    const updated = mapVerificationRow(
      this.getVerificationRowById(input.projectId, row.verification_id)!,
    );
    const rawSummary = this.getSummary(input.projectId, { legacyWindowsBooleanFlag: legacyFlag });
    const summary: ColabSupervisedVerifySummary = canRecordEvidence
      ? rawSummary
      : {
          ...rawSummary,
          evidenceSatisfiedForExecution: false,
          normalExecutionUnlocked: false,
          nextAction: summaryText,
        };

    return {
      action: "reconcile_and_stop",
      ok: allChecksPreviouslyPassed,
      summary,
      verification: updated,
      evidence,
      executionUnlocked: canRecordEvidence ? summary.normalExecutionUnlocked : false,
      message: summaryText,
    };
  }

  /**
   * Cancels an unapproved `proposed` verification with ZERO CLI calls.
   * Refuses cancelling an active or `release_pending` verification.
   */
  cancelVerification(input: CancelVerificationInput): ColabVerifyOperationResult {
    const legacyFlag = input.legacyWindowsBooleanFlag;
    const row = this.getVerificationRowById(input.projectId, input.verificationId);
    if (!row) {
      return {
        action: "cancel",
        ok: false,
        summary: this.getSummary(input.projectId, { legacyWindowsBooleanFlag: legacyFlag }),
        executionUnlocked: this.hasVerifiedExecutionEvidence(input.projectId),
        errorCode: HUB_ERROR_CODES.INVALID_INPUT,
        message: "未找到指定的验证提案。",
      };
    }

    if (row.status === "release_pending" || row.status === "running" || row.status === "reconciling") {
      return {
        action: "cancel",
        ok: false,
        summary: this.getSummary(input.projectId, { legacyWindowsBooleanFlag: legacyFlag }),
        verification: mapVerificationRow(row),
        executionUnlocked: false,
        errorCode: HUB_ERROR_CODES.RELEASE_PENDING,
        message: "验证实例已进入执行或待释放核实状态，不可直接取消；请先对账并核实释放。",
      };
    }

    const nowIso = this.clock().toISOString();
    const cancelled = this.db.runInTransaction((conn) => {
      const change = conn
        .prepare(
          `UPDATE colab_supervised_verifications
           SET status = 'cancelled',
               last_error = NULL,
               next_action = '已取消本次验证（零开机、零消费）。',
               updated_at = ?
           WHERE verification_id = ? AND project_id = ? AND status = 'proposed'
             AND approved_at IS NULL AND new_command_count = 0`,
        )
        .run(nowIso, row.verification_id, input.projectId);
      if (!change.changes) return false;
      this.db.bumpStateVersionInTx();
      return true;
    });

    const summary = this.getSummary(input.projectId, { legacyWindowsBooleanFlag: legacyFlag });
    if (!cancelled) {
      return {
        action: "cancel", ok: false, summary,
        executionUnlocked: this.hasVerifiedExecutionEvidence(input.projectId),
        errorCode: HUB_ERROR_CODES.POLICY_CONFLICT,
        message: "提案已变化，未执行取消。请刷新核对原验证记录。",
      };
    }
    return {
      action: "cancel",
      ok: true,
      summary,
      verification: mapVerificationRow(
        this.getVerificationRowById(input.projectId, row.verification_id)!,
      ),
      executionUnlocked: summary.normalExecutionUnlocked,
      message: "已取消首次受监督开停验证提案（零开机、零消费）。",
    };
  }
}
