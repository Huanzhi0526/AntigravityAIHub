import { createHash } from "node:crypto";
import path from "node:path";
import type { PolicyEngine } from "../../policy/index.js";
import {
  HUB_ERROR_CODES,
  type ColabHardware,
  type ColabReleasePendingAlertView,
  type ColabVerificationEvidenceMode,
  type HubErrorCode,
} from "../../shared/index.js";
import type { HubDatabase } from "../../storage/index.js";
import { COLAB_OFFICIAL_URL } from "./adapter.js";
import { parseColabVersionOutput } from "./parser.js";
import { isColabAccountAliasConsistent } from "./short-job-driver.js";
import { ensureColabSupervisedVerifySchema } from "./supervised-verify.js";
import type { ColabCliRunner } from "./types.js";

export type ColabEvidenceApplicability =
  | "valid"
  | "missing"
  | "legacy_flag_only"
  | "test_evidence_rejected"
  | "project_mismatch"
  | "account_mismatch"
  | "env_drifted"
  | "incomplete_fields";

export type ColabGrantEligibilityStatus =
  | "valid"
  | "not_required"
  | "revoked"
  | "expired"
  | "mismatch"
  | "missing";

export interface ColabStartEligibilityEvaluation {
  projectId: string;
  checkedAt: string;
  cliAvailable: boolean;
  cliVersion: string | null;
  cliPathFingerprint: string | null;
  cliSource: string | null;
  isFakeTestBinary: boolean;
  loggedIn: boolean;
  accountAlias: string | null;
  readonlyReady: boolean;
  verificationEvidence: {
    valid: boolean;
    evidenceId: string | null;
    verificationMode: ColabVerificationEvidenceMode | null;
    applicability: ColabEvidenceApplicability;
    legacyWindowsBooleanFlag: boolean;
    manualBooleanBypassDetected: boolean;
    cliVersion: string | null;
    cliPathFingerprint: string | null;
    accountAlias: string | null;
    reason: string;
  };
  releasePending: {
    blocked: boolean;
    alertCount: number;
    alerts: ColabReleasePendingAlertView[];
    sources: string[];
  };
  authorization: {
    authorized: boolean;
    policyRevoked: boolean;
    platformAllowed: boolean;
    actionAllowed: boolean;
    hardwareAllowed: boolean;
    grantStatus: ColabGrantEligibilityStatus;
    reason: string;
  };
  canLaunchNormal: boolean;
  canReconcileOrReleaseOwned: true;
  blockingCode: HubErrorCode | null;
  blockingReason: string | null;
  nextAction: string;
}

export interface ColabStartEligibilityInput {
  projectId: string;
  /** Optional explicit action being evaluated (e.g. colab:provision_runtime, colab:run_script). */
  requiredAction?: "colab:provision_runtime" | "colab:run_script" | "colab:daily_runtime";
  requestedHardware?: ColabHardware;
  /** Optional live `whoami` alias verified just before launch. */
  liveAccountAlias?: string | null;
  /** Optional explicit login state (defaults true if unknown during offline summary). */
  loggedIn?: boolean;
  /** Optional pre-located CLI metadata (when already probed by caller). */
  locatedCli?: {
    found: boolean;
    executablePath?: string | null;
    pathFingerprint?: string | null;
    version?: string | null;
    source?: string | null;
    /** False only during synchronous planning when no version probe has run yet. */
    versionProbeAttempted?: boolean;
  } | null;
  /** Optional explicit legacy boolean flag override (defaults to policy.colab.windowsExecutionVerified). */
  legacyWindowsBooleanFlag?: boolean;
  /** Optional grantId to check against authorization_grants before launch. */
  grantId?: string | null;
  /** Optional extra already-collected RELEASE_PENDING alerts to merge. */
  extraReleasePendingAlerts?: readonly ColabReleasePendingAlertView[];
  /** Explicit allow-list flag for controlled_fake_cli test evidence (default false in production!). */
  allowControlledTestEvidence?: boolean;
  now?: Date;
}

export interface ColabStartEligibilityEvaluatorOptions {
  db: HubDatabase;
  policyEngine?: PolicyEngine | null;
  runner?: ColabCliRunner | null;
  /**
   * Default `false` in production entry (`src/server/index.ts`).
   * Even when `true`, `controlled_fake_cli` evidence is ONLY accepted when the
   * currently located CLI is itself a fake/injected test binary — NEVER for a real binary!
   */
  allowControlledTestEvidence?: boolean;
  clock?: () => Date;
}

interface StoredEvidenceRow {
  evidence_id: string;
  verification_id: string;
  project_id: string;
  account_alias: string;
  session_name: string;
  endpoint: string | null;
  hardware_matched: number;
  rate_within_cap: number;
  ownership_verified: number;
  release_confirmed: number;
  verification_mode: ColabVerificationEvidenceMode;
  cli_version: string | null;
  cli_path_fingerprint: string | null;
  verified_at: string;
}

interface StoredGrantRow {
  grant_id: string;
  project_id: string;
  account_alias: string;
  platform: string;
  status: string;
  expires_at: string;
  max_uses: number | null;
  used_count: number;
  revoked_at: string | null;
}

export function computeColabCliPathFingerprint(executablePath: string): string {
  const normalized = process.platform === "win32" ? executablePath.toLowerCase() : executablePath;
  return createHash("sha256").update(normalized).digest("hex").slice(0, 12);
}

export function isColabFakeTestExecutable(
  executablePath: string | null | undefined,
  source?: string | null,
): boolean {
  if (source === "injected") {
    return true;
  }
  if (!executablePath) {
    return false;
  }
  const ext = path.extname(executablePath).toLowerCase();
  return ext === ".mjs" || ext === ".js" || ext === ".cjs";
}

function tableExists(db: HubDatabase, tableName: string): boolean {
  try {
    const row = db
      .getConnection()
      .prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
      .get(tableName) as { found: number } | undefined;
    return Boolean(row);
  } catch {
    return false;
  }
}

export function collectColabReleasePendingAcrossAllTables(
  db: HubDatabase,
  projectId: string,
  extraAlerts: readonly ColabReleasePendingAlertView[] = [],
): { blocked: boolean; alertCount: number; alerts: ColabReleasePendingAlertView[]; sources: string[] } {
  const conn = db.getConnection();
  const alerts: ColabReleasePendingAlertView[] = [...extraAlerts];
  const seenIds = new Set<string>(extraAlerts.map((a) => `${a.sessionName}:${a.runtimeId}`));
  const sourcesSet = new Set<string>();

  const pushAlert = (source: string, alert: ColabReleasePendingAlertView): void => {
    const key = `${alert.sessionName}:${alert.runtimeId}`;
    if (seenIds.has(key)) return;
    seenIds.add(key);
    sourcesSet.add(source);
    alerts.push(alert);
  };

  if (tableExists(db, "colab_supervised_verifications")) {
    const rows = conn
      .prepare(
        `SELECT verification_id, session_name, server_endpoint, last_error, updated_at
         FROM colab_supervised_verifications
         WHERE project_id = ? AND status = 'release_pending'`,
      )
      .all(projectId) as Array<{
      verification_id: string;
      session_name: string;
      server_endpoint: string | null;
      last_error: string | null;
      updated_at: string;
    }>;
    for (const r of rows) {
      pushAlert("colab_supervised_verifications", {
        runtimeId: r.verification_id,
        jobId: r.verification_id,
        stepId: "supervised_verify",
        sessionName: r.session_name,
        endpoint: r.server_endpoint,
        hardware: "unknown",
        message: r.last_error ?? "首次受监督验证实例尚未确认释放。",
        officialManageUrl: COLAB_OFFICIAL_URL,
        manualVerifySteps: ["colab sessions", `colab stop -s ${r.session_name}`],
        detectedAt: r.updated_at,
      });
    }
  }

  if (tableExists(db, "colab_daily_runtimes")) {
    const rows = conn
      .prepare(
        `SELECT runtime_id, session_name, server_endpoint, requested_hardware, last_error, updated_at
         FROM colab_daily_runtimes
         WHERE project_id = ? AND status = 'release_pending'`,
      )
      .all(projectId) as Array<{
      runtime_id: string;
      session_name: string;
      server_endpoint: string | null;
      requested_hardware: string;
      last_error: string | null;
      updated_at: string;
    }>;
    for (const r of rows) {
      pushAlert("colab_daily_runtimes", {
        runtimeId: r.runtime_id,
        jobId: r.runtime_id,
        stepId: "daily_runtime",
        sessionName: r.session_name,
        endpoint: r.server_endpoint,
        hardware: r.requested_hardware || "unknown",
        message: r.last_error ?? "日常 Colab 实例尚未确认释放。",
        officialManageUrl: COLAB_OFFICIAL_URL,
        manualVerifySteps: ["colab sessions", `colab stop -s ${r.session_name}`],
        detectedAt: r.updated_at,
      });
    }
  }

  if (tableExists(db, "colab_standalone_runtimes")) {
    const rows = conn
      .prepare(
        `SELECT runtime_id, job_id, step_id, session_name, endpoint, hardware, last_error, updated_at
         FROM colab_standalone_runtimes
         WHERE project_id = ? AND status = 'release_pending'`,
      )
      .all(projectId) as Array<{
      runtime_id: string;
      job_id: string | null;
      step_id: string | null;
      session_name: string;
      endpoint: string | null;
      hardware: string;
      last_error: string | null;
      updated_at: string;
    }>;
    for (const r of rows) {
      pushAlert("colab_standalone_runtimes", {
        runtimeId: r.runtime_id,
        jobId: r.job_id ?? r.runtime_id,
        stepId: r.step_id ?? "standalone_runtime",
        sessionName: r.session_name,
        endpoint: r.endpoint,
        hardware: r.hardware || "unknown",
        message: r.last_error ?? "独立启动的 Colab 实例尚未确认释放。",
        officialManageUrl: COLAB_OFFICIAL_URL,
        manualVerifySteps: ["colab sessions", `colab stop -s ${r.session_name}`],
        detectedAt: r.updated_at,
      });
    }
  }

  if (tableExists(db, "colab_owned_runtimes")) {
    const rows = conn
      .prepare(
        `SELECT runtime_id, job_id, step_id, session_name, endpoint, hardware, last_error, updated_at
         FROM colab_owned_runtimes
         WHERE project_id = ? AND status = 'release_pending'`,
      )
      .all(projectId) as Array<{
      runtime_id: string;
      job_id: string | null;
      step_id: string | null;
      session_name: string;
      endpoint: string | null;
      hardware: string | null;
      last_error: string | null;
      updated_at: string;
    }>;
    for (const r of rows) {
      pushAlert("colab_owned_runtimes", {
        runtimeId: r.runtime_id,
        jobId: r.job_id ?? r.runtime_id,
        stepId: r.step_id ?? "owned_runtime",
        sessionName: r.session_name,
        endpoint: r.endpoint,
        hardware: r.hardware ?? "unknown",
        message: r.last_error ?? "Hub 自建 Colab 实例尚未确认释放。",
        officialManageUrl: COLAB_OFFICIAL_URL,
        manualVerifySteps: ["colab sessions", `colab stop -s ${r.session_name}`],
        detectedAt: r.updated_at,
      });
    }
  }

  if (tableExists(db, "colab_script_notebook_runs_r11")) {
    const rows = conn
      .prepare(
        `SELECT run_id, session_name, endpoint, hardware, error_excerpt, updated_at
         FROM colab_script_notebook_runs_r11
         WHERE project_id = ? AND status = 'release_pending'`,
      )
      .all(projectId) as Array<{
      run_id: string;
      session_name: string;
      endpoint: string | null;
      hardware: string;
      error_excerpt: string | null;
      updated_at: string;
    }>;
    for (const r of rows) {
      pushAlert("colab_script_notebook_runs_r11", {
        runtimeId: r.run_id,
        jobId: r.run_id,
        stepId: "script_r11",
        sessionName: r.session_name,
        endpoint: r.endpoint,
        hardware: r.hardware || "unknown",
        message: r.error_excerpt ?? "脚本运行关联的 Colab 实例尚未确认释放。",
        officialManageUrl: COLAB_OFFICIAL_URL,
        manualVerifySteps: ["colab sessions", `colab stop -s ${r.session_name}`],
        detectedAt: r.updated_at,
      });
    }
  }

  if (tableExists(db, "colab_long_jobs_r12")) {
    const rows = conn
      .prepare(
        `SELECT job_id, runtime_id, session_name, endpoint, hardware, last_event_summary, updated_at
         FROM colab_long_jobs_r12
         WHERE project_id = ? AND status = 'release_pending'`,
      )
      .all(projectId) as Array<{
      job_id: string;
      runtime_id: string;
      session_name: string;
      endpoint: string | null;
      hardware: string;
      last_event_summary: string | null;
      updated_at: string;
    }>;
    for (const r of rows) {
      pushAlert("colab_long_jobs_r12", {
        runtimeId: r.runtime_id,
        jobId: r.job_id,
        stepId: "long_job_r12",
        sessionName: r.session_name,
        endpoint: r.endpoint,
        hardware: r.hardware || "unknown",
        message: r.last_event_summary ?? "长任务关联的 Colab 实例尚未确认释放。",
        officialManageUrl: COLAB_OFFICIAL_URL,
        manualVerifySteps: ["colab sessions", `colab stop -s ${r.session_name}`],
        detectedAt: r.updated_at,
      });
    }
  }

  if (tableExists(db, "job_runtimes")) {
    const rows = conn
      .prepare(
        `SELECT runtime_id, job_id, step_id, session_name, hardware, updated_at
         FROM job_runtimes
         WHERE project_id = ? AND platform = 'colab' AND status = 'release_pending'`,
      )
      .all(projectId) as Array<{
      runtime_id: string;
      job_id: string;
      step_id: string;
      session_name: string | null;
      hardware: string | null;
      updated_at: string;
    }>;
    for (const r of rows) {
      const safeSession = r.session_name || r.runtime_id;
      pushAlert("job_runtimes", {
        runtimeId: r.runtime_id,
        jobId: r.job_id,
        stepId: r.step_id,
        sessionName: safeSession,
        endpoint: null,
        hardware: r.hardware ?? "unknown",
        message: "任务运行时记录仍处于待释放状态（RELEASE_PENDING）。",
        officialManageUrl: COLAB_OFFICIAL_URL,
        manualVerifySteps: ["colab sessions", `colab stop -s ${safeSession}`],
        detectedAt: r.updated_at,
      });
    }
  }

  return {
    blocked: alerts.length > 0,
    alertCount: alerts.length,
    alerts,
    sources: Array.from(sourcesSet),
  };
}

/**
 * Single authoritative evaluator for Colab normal runtime start eligibility (Issue #81 Stage 02).
 *
 * Shared by:
 * - `ColabDailyRuntimeManager` (R09)
 * - `ColabStandaloneRuntimeDriver` (V10)
 * - `ColabShortJobDriver` (T09) & `ColabLongJobDriver` (T10)
 * - `PolicyEngine.previewPlan` & `CompositeStepDriver.resolveChannelInfo`
 * - `HubService.buildSnapshot` & `capabilities/next-step-router` & panel views
 */
export class ColabStartEligibilityEvaluator {
  private readonly db: HubDatabase;
  private readonly policyEngine: PolicyEngine | null;
  private readonly runner: ColabCliRunner | null;
  private readonly allowControlledTestEvidence: boolean;
  private readonly clock: () => Date;

  constructor(options: ColabStartEligibilityEvaluatorOptions) {
    this.db = options.db;
    this.policyEngine = options.policyEngine ?? null;
    this.runner = options.runner ?? null;
    this.allowControlledTestEvidence = Boolean(options.allowControlledTestEvidence);
    this.clock = options.clock ?? (() => new Date());
  }

  isControlledTestEvidenceAllowed(): boolean {
    return this.allowControlledTestEvidence;
  }

  evaluateSync(input: ColabStartEligibilityInput): ColabStartEligibilityEvaluation {
    const now = input.now ?? this.clock();
    const checkedAt = now.toISOString();

    const policyState = this.readPolicyState(input.projectId, now);
    const legacyWindowsBooleanFlag =
      input.legacyWindowsBooleanFlag !== undefined
        ? Boolean(input.legacyWindowsBooleanFlag)
        : Boolean(policyState?.colab.windowsExecutionVerified);

    const cliAvailable = input.locatedCli ? input.locatedCli.found : true;
    const cliSource = input.locatedCli?.source ?? null;
    const cliPath = input.locatedCli?.executablePath ?? null;
    const cliPathFingerprint =
      input.locatedCli?.pathFingerprint?.trim() ||
      (cliPath ? computeColabCliPathFingerprint(cliPath) : null);
    const cliVersion = input.locatedCli?.version ?? null;
    const isFakeTestBinary = isColabFakeTestExecutable(cliPath, cliSource);
    const hasVerifiableBinaryKind = Boolean(cliPath) || cliSource === "injected";
    const loggedIn = input.loggedIn !== undefined ? input.loggedIn : true;
    const effectiveAccountAlias =
      input.liveAccountAlias?.trim() || policyState?.accountAlias?.trim() || null;

    // 1. Collect RELEASE_PENDING across ALL 7 Colab tables
    const releasePending = collectColabReleasePendingAcrossAllTables(
      this.db,
      input.projectId,
      input.extraReleasePendingAlerts,
    );

    // 2. Evaluate verification evidence applicability (never accepts legacy boolean alone!)
    const allowTestEvidence =
      input.allowControlledTestEvidence !== undefined
        ? input.allowControlledTestEvidence
        : this.allowControlledTestEvidence;

    const evidence = this.evaluateEvidence({
      projectId: input.projectId,
      legacyWindowsBooleanFlag,
      allowTestEvidence,
      isFakeTestBinary,
      hasVerifiableBinaryKind,
      hasLocatedCli: Boolean(input.locatedCli?.found),
      cliVersion,
      versionProbeAttempted: input.locatedCli?.versionProbeAttempted,
      cliPathFingerprint,
      currentAccountAlias: effectiveAccountAlias,
    });

    // 3. Evaluate authorization (policy revocation, allowed platforms/actions/hardware, grant)
    const authorization = this.evaluateAuthorization({
      projectId: input.projectId,
      policyState,
      requiredAction: input.requiredAction,
      requestedHardware: input.requestedHardware,
      grantId: input.grantId ?? null,
      now,
    });

    // 4. Determine final decision & single clearest blockingCode/reason/nextAction
    let blockingCode: HubErrorCode | null = null;
    let blockingReason: string | null = null;
    let nextAction = "已具备普通开机资格；提交前仍将复核最新账号、预算与实时会话。";

    if (!cliAvailable) {
      blockingCode = HUB_ERROR_CODES.ADAPTER_UNAVAILABLE;
      blockingReason = "未检测到本机兼容的 Colab 命令行工具，无法创建新实例。";
      nextAction = "请先检查本机 Colab CLI 安装状态后再尝试开机。";
    } else if (!loggedIn) {
      blockingCode = HUB_ERROR_CODES.AUTH_REQUIRED;
      blockingReason = "Colab 账号尚未登录或会话已失效，无法创建新实例。";
      nextAction = "请先完成 Colab 账号登录并重新检查连接。";
    } else if (releasePending.blocked) {
      blockingCode = HUB_ERROR_CODES.RELEASE_PENDING;
      blockingReason = `存在 ${releasePending.alertCount} 条尚未经服务端确认释放的 Colab 实例（RELEASE_PENDING），已暂停新增开机。`;
      nextAction = "请先核对并释放自己的待回收实例，直至服务端确认已回收。";
    } else if (!evidence.valid) {
      blockingCode =
        evidence.applicability === "account_mismatch"
          ? HUB_ERROR_CODES.ACCOUNT_MISMATCH
          : HUB_ERROR_CODES.READ_ONLY_BLOCKED;
      blockingReason = evidence.reason;
      nextAction =
        evidence.applicability === "env_drifted" || evidence.applicability === "account_mismatch"
          ? "账号或执行环境已变化，请在 Colab 右栏重新执行一次「首次受监督开停验证」。"
          : "请在 Colab 右栏点击「首次受监督开停验证」由本人单次批准完成开停与释放复查。";
    } else if (!authorization.authorized) {
      blockingCode =
        authorization.grantStatus === "revoked" || authorization.grantStatus === "expired"
          ? HUB_ERROR_CODES.AUTH_REQUIRED
          : authorization.policyRevoked || (policyState !== null && policyState.policyVersion <= 0)
            ? HUB_ERROR_CODES.AUTH_REQUIRED
            : HUB_ERROR_CODES.POLICY_CONFLICT;
      blockingReason = authorization.reason;
      nextAction = "请在「设置 → 预算与授权」确认当前策略与授权仍有效后再重试。";
    }

    const canLaunchNormal =
      cliAvailable &&
      loggedIn &&
      evidence.valid &&
      !releasePending.blocked &&
      authorization.authorized;

    return {
      projectId: input.projectId,
      checkedAt,
      cliAvailable,
      cliVersion,
      cliPathFingerprint,
      cliSource,
      isFakeTestBinary,
      loggedIn,
      accountAlias: effectiveAccountAlias,
      readonlyReady: cliAvailable && loggedIn,
      verificationEvidence: evidence,
      releasePending,
      authorization,
      canLaunchNormal,
      canReconcileOrReleaseOwned: true,
      blockingCode,
      blockingReason,
      nextAction,
    };
  }

  async evaluate(input: ColabStartEligibilityInput): Promise<ColabStartEligibilityEvaluation> {
    let locatedCli = input.locatedCli ?? null;
    if (!locatedCli && this.runner) {
      try {
        const probe = await this.runner.locate();
        locatedCli = probe.found
          ? {
              found: true,
              executablePath: probe.executablePath,
              source: probe.source ?? null,
              version: null,
            }
          : {
              found: false,
              executablePath: null,
              source: null,
              version: null,
            };
      } catch {
        locatedCli = { found: false, executablePath: null, source: null, version: null };
      }
    }
    if (locatedCli?.found && locatedCli.executablePath && !locatedCli.version && this.runner) {
      const probedExecPath = locatedCli.executablePath;
      locatedCli = { ...locatedCli, versionProbeAttempted: true };
      try {
        const verRes = await this.runner.exec(probedExecPath, ["version"], {
          timeoutMs: 5_000,
        });
        if (!verRes.timedOut && verRes.exitCode === 0) {
          const parsedVer = parseColabVersionOutput(verRes.stdout, verRes.stderr);
          if (parsedVer) {
            locatedCli = { ...locatedCli, version: parsedVer, versionProbeAttempted: true };
          }
        }
      } catch {
        // Leave version null (versionProbeAttempted=true) so evaluateEvidence fails closed
      }
    } else if (locatedCli?.found) {
      locatedCli = { ...locatedCli, versionProbeAttempted: true };
    }
    return this.evaluateSync({ ...input, locatedCli });
  }

  private readPolicyState(projectId: string, now: Date) {
    if (!this.policyEngine) return null;
    try {
      return this.policyEngine.getStoredPolicyState(projectId, now);
    } catch {
      return null;
    }
  }

  private evaluateEvidence(params: {
    projectId: string;
    legacyWindowsBooleanFlag: boolean;
    allowTestEvidence: boolean;
    isFakeTestBinary: boolean;
    hasVerifiableBinaryKind: boolean;
    hasLocatedCli: boolean;
    cliVersion: string | null;
    versionProbeAttempted?: boolean;
    cliPathFingerprint: string | null;
    currentAccountAlias: string | null;
  }): ColabStartEligibilityEvaluation["verificationEvidence"] {
    if (!tableExists(this.db, "colab_verification_evidence")) {
      const manualBypass = params.legacyWindowsBooleanFlag;
      return {
        valid: false,
        evidenceId: null,
        verificationMode: null,
        applicability: manualBypass ? "legacy_flag_only" : "missing",
        legacyWindowsBooleanFlag: params.legacyWindowsBooleanFlag,
        manualBooleanBypassDetected: manualBypass,
        cliVersion: null,
        cliPathFingerprint: null,
        accountAlias: null,
        reason: manualBypass
          ? "检测到旧版手工开关 windowsExecutionVerified=true，但缺少独立的首次开停释放证据，已拒绝放行。"
          : "尚未完成一次受监督开停并取得独立的释放成功证据。",
      };
    }

    const rows = this.db
      .getConnection()
      .prepare(
        `SELECT * FROM colab_verification_evidence
         WHERE project_id = ?
         ORDER BY verified_at DESC
         LIMIT 10`,
      )
      .all(params.projectId) as unknown as StoredEvidenceRow[];

    const completeRow = rows.find(
      (r) =>
        r.hardware_matched === 1 &&
        r.rate_within_cap === 1 &&
        r.ownership_verified === 1 &&
        r.release_confirmed === 1,
    );

    if (!completeRow) {
      if (rows.length > 0) {
        return {
          valid: false,
          evidenceId: rows[0]!.evidence_id,
          verificationMode: rows[0]!.verification_mode,
          applicability: "incomplete_fields",
          legacyWindowsBooleanFlag: params.legacyWindowsBooleanFlag,
          manualBooleanBypassDetected: params.legacyWindowsBooleanFlag,
          cliVersion: rows[0]!.cli_version,
          cliPathFingerprint: rows[0]!.cli_path_fingerprint,
          accountAlias: rows[0]!.account_alias,
          reason: "已有验证记录未通过全部四项核对（硬件、费率、归属、服务端释放），不可用于普通开机。",
        };
      }
      const manualBypass = params.legacyWindowsBooleanFlag;
      return {
        valid: false,
        evidenceId: null,
        verificationMode: null,
        applicability: manualBypass ? "legacy_flag_only" : "missing",
        legacyWindowsBooleanFlag: params.legacyWindowsBooleanFlag,
        manualBooleanBypassDetected: manualBypass,
        cliVersion: null,
        cliPathFingerprint: null,
        accountAlias: null,
        reason: manualBypass
          ? "检测到旧版手工开关 windowsExecutionVerified=true，但缺少独立的首次开停释放证据，已拒绝放行。"
          : "尚未完成一次受监督开停并取得独立的释放成功证据。",
      };
    }

    // HARD RULE: Isolated test evidence NEVER unlocks real startup or default production mode!
    if (completeRow.verification_mode === "controlled_fake_cli") {
      const realBinaryDetected =
        params.hasLocatedCli && params.hasVerifiableBinaryKind && !params.isFakeTestBinary;
      if (!params.allowTestEvidence || realBinaryDetected) {
        return {
          valid: false,
          evidenceId: completeRow.evidence_id,
          verificationMode: completeRow.verification_mode,
          applicability: "test_evidence_rejected",
          legacyWindowsBooleanFlag: params.legacyWindowsBooleanFlag,
          manualBooleanBypassDetected: false,
          cliVersion: completeRow.cli_version,
          cliPathFingerprint: completeRow.cli_path_fingerprint,
          accountAlias: completeRow.account_alias,
          reason: "隔离测试产生的验证记录（controlled_fake_cli）不能用于真实 Colab 开机，请先完成真实受监督首次验证。",
        };
      }
    }

    // Account applicability check (reject missing/placeholder evidence account, and check mismatch)
    const PLACEHOLDER_ACCOUNTS = new Set([
      "已绑定账号",
      "已绑定账号（未公开）",
      "已绑定账号（待核对）",
      "未核实",
      "未核实账号",
      "未绑定",
    ]);
    const storedAccountAlias = completeRow.account_alias?.trim() || null;
    if (!storedAccountAlias || PLACEHOLDER_ACCOUNTS.has(storedAccountAlias)) {
      return {
        valid: false,
        evidenceId: completeRow.evidence_id,
        verificationMode: completeRow.verification_mode,
        applicability: "incomplete_fields",
        legacyWindowsBooleanFlag: params.legacyWindowsBooleanFlag,
        manualBooleanBypassDetected: false,
        cliVersion: completeRow.cli_version,
        cliPathFingerprint: completeRow.cli_path_fingerprint,
        accountAlias: completeRow.account_alias,
        reason: "历史验证证据缺少已核实的账号归属记录，请重新完成首次受监督开停验证。",
      };
    }
    if (
      params.currentAccountAlias &&
      !PLACEHOLDER_ACCOUNTS.has(params.currentAccountAlias.trim()) &&
      !isColabAccountAliasConsistent(params.currentAccountAlias, storedAccountAlias)
    ) {
      return {
        valid: false,
        evidenceId: completeRow.evidence_id,
        verificationMode: completeRow.verification_mode,
        applicability: "account_mismatch",
        legacyWindowsBooleanFlag: params.legacyWindowsBooleanFlag,
        manualBooleanBypassDetected: false,
        cliVersion: completeRow.cli_version,
        cliPathFingerprint: completeRow.cli_path_fingerprint,
        accountAlias: completeRow.account_alias,
        reason: "当前绑定或登录账号与验证证据记录的账号不一致，请重新完成受监督验证。",
      };
    }

    // Environment drift check (CLI path fingerprint & version)
    // Issue #81 Round 2 (Finding C): Fail-closed when current CLI version cannot be verified
    // OR when historical evidence row is missing `cli_version`!
    if (
      params.hasLocatedCli &&
      !params.cliVersion &&
      params.versionProbeAttempted !== false
    ) {
      return {
        valid: false,
        evidenceId: completeRow.evidence_id,
        verificationMode: completeRow.verification_mode,
        applicability: "env_drifted",
        legacyWindowsBooleanFlag: params.legacyWindowsBooleanFlag,
        manualBooleanBypassDetected: false,
        cliVersion: completeRow.cli_version,
        cliPathFingerprint: completeRow.cli_path_fingerprint,
        accountAlias: completeRow.account_alias,
        reason: `无法核实当前 Colab CLI 版本（探测超时、失败或输出不可解析${
          completeRow.cli_version ? `；证据版本=${completeRow.cli_version}` : "；历史证据版本亦缺失"
        }），已阻止普通开机，请重新完成首次受监督开停验证（仍可核对与释放自建实例）。`,
      };
    }
    const storedCliVersion = completeRow.cli_version?.trim() || null;
    if (!storedCliVersion) {
      return {
        valid: false,
        evidenceId: completeRow.evidence_id,
        verificationMode: completeRow.verification_mode,
        applicability: "env_drifted",
        legacyWindowsBooleanFlag: params.legacyWindowsBooleanFlag,
        manualBooleanBypassDetected: false,
        cliVersion: null,
        cliPathFingerprint: completeRow.cli_path_fingerprint,
        accountAlias: completeRow.account_alias,
        reason:
          "历史验证证据缺少 Colab CLI 版本记录（cli_version 为空），无法确定当前执行环境是否一致，已阻止普通开机，请重新完成首次受监督开停验证（仍可核对与释放自建实例）。",
      };
    }
    const storedPathFingerprint = completeRow.cli_path_fingerprint?.trim() || null;
    if (!storedPathFingerprint) {
      return {
        valid: false,
        evidenceId: completeRow.evidence_id,
        verificationMode: completeRow.verification_mode,
        applicability: "env_drifted",
        legacyWindowsBooleanFlag: params.legacyWindowsBooleanFlag,
        manualBooleanBypassDetected: false,
        cliVersion: storedCliVersion,
        cliPathFingerprint: null,
        accountAlias: completeRow.account_alias,
        reason:
          "历史验证证据缺少 Colab CLI 路径指纹记录（cli_path_fingerprint 为空），无法确认当前执行环境是否一致，已阻止普通开机，请重新完成首次受监督开停验证。",
      };
    }
    if (
      params.cliPathFingerprint &&
      params.cliPathFingerprint !== storedPathFingerprint
    ) {
      return {
        valid: false,
        evidenceId: completeRow.evidence_id,
        verificationMode: completeRow.verification_mode,
        applicability: "env_drifted",
        legacyWindowsBooleanFlag: params.legacyWindowsBooleanFlag,
        manualBooleanBypassDetected: false,
        cliVersion: storedCliVersion,
        cliPathFingerprint: completeRow.cli_path_fingerprint,
        accountAlias: completeRow.account_alias,
        reason: "检测到 Colab CLI 安装位置指纹已变化，原有验证证据已失效，请重新验证。",
      };
    }
    if (params.cliVersion && params.cliVersion !== storedCliVersion) {
      return {
        valid: false,
        evidenceId: completeRow.evidence_id,
        verificationMode: completeRow.verification_mode,
        applicability: "env_drifted",
        legacyWindowsBooleanFlag: params.legacyWindowsBooleanFlag,
        manualBooleanBypassDetected: false,
        cliVersion: storedCliVersion,
        cliPathFingerprint: completeRow.cli_path_fingerprint,
        accountAlias: completeRow.account_alias,
        reason: `检测到 Colab CLI 版本已变化（证据=${storedCliVersion}，当前=${params.cliVersion}），请重新验证。`,
      };
    }

    return {
      valid: true,
      evidenceId: completeRow.evidence_id,
      verificationMode: completeRow.verification_mode,
      applicability: "valid",
      legacyWindowsBooleanFlag: params.legacyWindowsBooleanFlag,
      manualBooleanBypassDetected: false,
      cliVersion: completeRow.cli_version,
      cliPathFingerprint: completeRow.cli_path_fingerprint,
      accountAlias: completeRow.account_alias,
      reason: "已有适用于当前项目、账号与执行环境的有效受监督验证证据。",
    };
  }

  private evaluateAuthorization(params: {
    projectId: string;
    policyState: ReturnType<ColabStartEligibilityEvaluator["readPolicyState"]>;
    requiredAction?: ColabStartEligibilityInput["requiredAction"];
    requestedHardware?: ColabHardware;
    grantId: string | null;
    now: Date;
  }): ColabStartEligibilityEvaluation["authorization"] {
    let policyRevoked = false;
    let platformAllowed = true;
    let actionAllowed = true;
    let hardwareAllowed = true;
    let reason = "授权有效。";

    if (params.policyState) {
      if (params.policyState.revokedAt) {
        policyRevoked = true;
        return {
          authorized: false,
          policyRevoked: true,
          platformAllowed: false,
          actionAllowed: false,
          hardwareAllowed: false,
          grantStatus: params.grantId ? "revoked" : "not_required",
          reason: "当前项目策略授权已被撤销，已阻止新建 Colab 实例。",
        };
      }
      if (params.policyState.policyVersion <= 0) {
        return {
          authorized: false,
          policyRevoked: false,
          platformAllowed: false,
          actionAllowed: false,
          hardwareAllowed: false,
          grantStatus: "not_required",
          reason: "当前上下文尚未经本人审批生效任何 Colab 策略与预算授权（policyVersion=0），已阻止新建 Colab 实例。",
        };
      }
      platformAllowed = params.policyState.allowedPlatforms.includes("colab");
      if (!platformAllowed) {
        return {
          authorized: false,
          policyRevoked: false,
          platformAllowed: false,
          actionAllowed: false,
          hardwareAllowed: false,
          grantStatus: "not_required",
          reason: "当前项目策略未启用 Colab 平台权限。",
        };
      }
      if (params.requiredAction) {
        const isAllowedAction =
          params.requiredAction === "colab:daily_runtime"
            ? params.policyState.allowedActions.includes("colab:provision_runtime") ||
              params.policyState.allowedActions.includes("colab:run_script")
            : params.policyState.allowedActions.includes(params.requiredAction);
        if (!isAllowedAction) {
          actionAllowed = false;
          return {
            authorized: false,
            policyRevoked: false,
            platformAllowed: true,
            actionAllowed: false,
            hardwareAllowed: true,
            grantStatus: "not_required",
            reason:
              params.requiredAction === "colab:daily_runtime"
                ? "当前项目策略未允许 Colab 开机或运行动作（需授予 colab:provision_runtime 或 colab:run_script）。"
                : `当前项目策略未允许动作「${params.requiredAction}」。`,
          };
        }
      }
      if (
        params.requestedHardware &&
        params.policyState.colab.allowedHardware &&
        params.policyState.colab.allowedHardware.length > 0 &&
        !params.policyState.colab.allowedHardware.includes(params.requestedHardware)
      ) {
        hardwareAllowed = false;
        return {
          authorized: false,
          policyRevoked: false,
          platformAllowed: true,
          actionAllowed: true,
          hardwareAllowed: false,
          grantStatus: "not_required",
          reason: `请求硬件「${params.requestedHardware}」不在当前策略允许的硬件白名单内。`,
        };
      }
    }

    let grantStatus: ColabGrantEligibilityStatus = "not_required";
    if (params.grantId) {
      if (!tableExists(this.db, "authorization_grants")) {
        return {
          authorized: false,
          policyRevoked,
          platformAllowed,
          actionAllowed,
          hardwareAllowed,
          grantStatus: "missing",
          reason: "未找到指定的授权记录（authorization_grants 表不存在）。",
        };
      }
      const row = this.db
        .getConnection()
        .prepare(
          `SELECT grant_id, project_id, account_alias, platform, status, expires_at,
                  max_uses, used_count, revoked_at
           FROM authorization_grants
           WHERE grant_id = ?`,
        )
        .get(params.grantId) as StoredGrantRow | undefined;
      if (!row || row.project_id !== params.projectId || row.platform !== "colab") {
        grantStatus = "missing";
        return {
          authorized: false,
          policyRevoked,
          platformAllowed,
          actionAllowed,
          hardwareAllowed,
          grantStatus,
          reason: "未找到适用于当前项目和 Colab 的授权记录。",
        };
      }
      if (row.revoked_at || row.status === "revoked") {
        grantStatus = "revoked";
        return {
          authorized: false,
          policyRevoked,
          platformAllowed,
          actionAllowed,
          hardwareAllowed,
          grantStatus,
          reason: "本次 Colab 授权已被撤销，禁止继续创建实例。",
        };
      }
      const expMs = Date.parse(row.expires_at);
      if (Number.isFinite(expMs) && expMs <= params.now.getTime()) {
        grantStatus = "expired";
        return {
          authorized: false,
          policyRevoked,
          platformAllowed,
          actionAllowed,
          hardwareAllowed,
          grantStatus,
          reason: "本次 Colab 授权已过期，请重新确认授权。",
        };
      }
      if (row.status !== "active") {
        grantStatus = "mismatch";
        return {
          authorized: false,
          policyRevoked,
          platformAllowed,
          actionAllowed,
          hardwareAllowed,
          grantStatus,
          reason: `授权状态为「${row.status}」，不可用于开机。`,
        };
      }
      if (row.max_uses !== null && row.used_count >= row.max_uses) {
        grantStatus = "expired";
        return {
          authorized: false,
          policyRevoked,
          platformAllowed,
          actionAllowed,
          hardwareAllowed,
          grantStatus,
          reason: "本次 Colab 授权次数已用尽。",
        };
      }
      grantStatus = "valid";
      reason = "验证证据与指定授权均有效。";
    }

    return {
      authorized: true,
      policyRevoked,
      platformAllowed,
      actionAllowed,
      hardwareAllowed,
      grantStatus,
      reason,
    };
  }
}

/**
 * Helper for tests & controlled verification harnesses to seed an authentic-shaped
 * `colab_verification_evidence` record without weakening production eligibility rules.
 */
export function recordControlledVerificationEvidenceForTest(
  db: HubDatabase,
  params: {
    projectId: string;
    accountAlias: string;
    executablePath?: string | null;
    cliVersion?: string | null;
    hardware?: ColabHardware;
    verificationMode?: ColabVerificationEvidenceMode;
    verifiedAt?: string;
    verificationId?: string;
    evidenceId?: string;
  },
): { evidenceId: string; verificationId: string } {
  const conn = db.getConnection();
  const verificationId = params.verificationId ?? `cver_seed_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const evidenceId = params.evidenceId ?? `cevid_seed_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const nowIso = params.verifiedAt ?? new Date().toISOString();
  const hw = params.hardware ?? "t4";
  const fp = params.executablePath ? computeColabCliPathFingerprint(params.executablePath) : null;
  const mode = params.verificationMode ?? "controlled_fake_cli";

  ensureColabSupervisedVerifySchema(db);
  if (tableExists(db, "colab_supervised_verifications") && tableExists(db, "colab_verification_evidence")) {
    conn
      .prepare(
        `INSERT OR IGNORE INTO colab_supervised_verifications (
          verification_id, project_id, session_name, status, disclosure_json,
          challenge_token, created_at, expires_at, approved_at, approved_by_role,
          pre_launch_baseline_json, hardware_matched, rate_within_cap, ownership_verified,
          release_confirmed, evidence_id, next_action, updated_at,
          launch_cli_version, launch_cli_path_fingerprint, launch_account_alias, launch_verification_mode
        ) VALUES (?, ?, ?, 'verified_released', '{}', 'seed_tok', ?, ?, ?, 'panel', '[]', 1, 1, 1, 1, ?, 'ok', ?, ?, ?, ?, ?)`,
      )
      .run(
        verificationId,
        params.projectId,
        `aihub-verify-s${verificationId.slice(-6)}`,
        nowIso,
        nowIso,
        nowIso,
        evidenceId,
        nowIso,
        params.cliVersion ?? null,
        fp,
        params.accountAlias,
        mode,
      );

    conn
      .prepare(
        `INSERT OR REPLACE INTO colab_verification_evidence (
          evidence_id, verification_id, project_id, account_alias, session_name,
          endpoint, requested_hardware, actual_hardware, requested_high_mem,
          cu_cap, cu_rate_upper_bound, actual_burn_rate_cu_per_hour,
          usage_before_cu, usage_after_cu, hardware_matched, rate_within_cap,
          ownership_verified, release_confirmed, external_sessions_count_before,
          external_sessions_preserved_count, verification_mode, cli_version,
          cli_path_fingerprint, verified_at, summary
        ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, 0, 1.0, 2.0, 1.0, 10.0, 10.0, 1, 1, 1, 1, 0, 0, ?, ?, ?, ?, '受控测试验证证据')`,
      )
      .run(
        evidenceId,
        verificationId,
        params.projectId,
        params.accountAlias,
        `aihub-verify-s${verificationId.slice(-6)}`,
        hw,
        hw,
        mode,
        params.cliVersion ?? null,
        fp,
        nowIso,
      );
  }

  return { evidenceId, verificationId };
}
