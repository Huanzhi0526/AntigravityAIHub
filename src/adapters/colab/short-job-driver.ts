import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_COLAB_MIN_RECLAIM_MARGIN_MINUTES,
  UNIT_SCALES,
  isPathInsideRealDir,
  isSensitiveFilePath,
  resolveAndValidateAttachmentFile,
  toEstimateMinorCeil,
  verifyApprovedScriptIntegrity,
  type PolicyEngine,
} from "../../policy/index.js";
import {
  HUB_ERROR_CODES,
  sanitizeDisplayText,
  type ColabHardware,
  type ColabReleaseEvidenceView,
  type JobArtifactKind,
} from "../../shared/index.js";
import type { HubDatabase } from "../../storage/index.js";
import type {
  RemoteArtifactDownloadContext,
  RemoteArtifactDownloadResult,
  RemoteAttemptLookupContext,
  RemoteAttemptLookupResult,
  RuntimeStopContext,
  RuntimeStopResult,
  SimulatedArtifactDraft,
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
  assertSafeColabRemotePath,
  mapColabHardwareToCliFlags,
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
  type ColabRemoteOutputRecord,
} from "./runtime-ledger.js";
import { ColabStartEligibilityEvaluator } from "./start-eligibility.js";
import type { ColabAuthMode, ColabCliExecResult, ColabCliRunner, ColabParsedUsage } from "./types.js";

const DEFAULT_CONTROL_TIMEOUT_MS = 15_000;
const DEFAULT_PROVISION_TIMEOUT_MS = 60_000;
const DEFAULT_TRANSFER_TIMEOUT_MS = 30_000;
const DEFAULT_STOP_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_DOWNLOAD_RETRIES = 2;

const ENDPOINT_FROM_NEW_RE = /\b(m-s-[A-Za-z0-9_-]{3,64})\b/;
const AIHUB_OUTPUT_MARKER_PREFIX = "AIHUB_OUTPUT_JSON:";

export interface ColabShortJobDriverStats {
  whoamiCalls: number;
  usageCalls: number;
  sessionsCalls: number;
  newCalls: number;
  uploadCalls: number;
  execCalls: number;
  downloadCalls: number;
  stopCalls: number;
  stoppedSessionNames: string[];
  unrelatedStopAttempts: number;
  timeoutDedupReuses: number;
  downloadOnlyRetries: number;
  redownloadCalls: number;
}

export interface ColabShortJobDriverOptions {
  db: HubDatabase;
  policyEngine: PolicyEngine;
  runtimeLedger: ColabRuntimeLedger;
  eligibilityEvaluator?: ColabStartEligibilityEvaluator | null;
  runner?: ColabCliRunner;
  authMode?: ColabAuthMode;
  configPath?: string;
  stagingRootDir?: string;
  targetPlatform?: NodeJS.Platform;
  /** Test/environment timeout overrides (ms) so unit & stdio tests run fast deterministically. */
  controlTimeoutMs?: number;
  provisionTimeoutMs?: number;
  transferTimeoutMs?: number;
  execTimeoutMsOverride?: number;
  stopTimeoutMs?: number;
  maxDownloadRetries?: number;
  clock?: () => Date;
}

interface ParsedScriptOutputMarker {
  remotePath: string;
  localFileName?: string;
  sha256?: string;
  sizeBytes?: number;
  title?: string;
  kind?: "training_report" | "checkpoint" | "manifest";
  mimeType?: string;
}

function sha256Bytes(bytes: Uint8Array): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function normalizeRelativeDir(raw: string): string {
  return raw.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "") || "AIHub/outputs";
}

function buildHubSessionName(jobId: string, stepId: string, attemptNo: number): string {
  const clean = (s: string, maxLen: number): string =>
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, maxLen) || "x";

  const jobPart = clean(jobId.replace(/^job_/, ""), 10);
  const stepPart = clean(stepId, 14);
  const candidate = `aihub-${jobPart}-${stepPart}-a${attemptNo}`.slice(0, 48).replace(/-+$/, "");
  return validateHubColabSessionName(candidate);
}

/**
 * Checks whether the policy-bound account alias matches the live `colab whoami` masked account alias.
 * Never exposes or stores raw emails.
 */
export function isColabAccountAliasConsistent(
  policyAccountAlias: string | null | undefined,
  liveMaskedAlias: string,
): boolean {
  const bound = (policyAccountAlias ?? "").trim();
  const live = liveMaskedAlias.trim();
  if (!bound || !live) {
    return false;
  }
  if (bound === live) {
    return true;
  }

  // Extract 4-hex short hash tags if present (e.g., "#a1b2")
  const boundTagMatch = /#([0-9a-f]{4,6})\b/i.exec(bound);
  const liveTagMatch = /#([0-9a-f]{4,6})\b/i.exec(live);
  if (boundTagMatch && liveTagMatch) {
    return boundTagMatch[1]!.toLowerCase() === liveTagMatch[1]!.toLowerCase();
  }

  // Compare masked email prefix without auth provider parenthetical (e.g. "sa***@e***")
  const stripParens = (s: string): string => s.replace(/[（(][^）)]*[）)]/g, "").trim().toLowerCase();
  const boundCore = stripParens(bound);
  const liveCore = stripParens(live);
  if (boundCore.length >= 4 && boundCore === liveCore) {
    return true;
  }

  return false;
}

/**
 * Derives a policy-compatible (no `@`, fully redacted) account alias from a live masked Colab alias.
 * Example: `"sa***@e***（#a1b2 · oauth2）"` -> `"Colab主号 #a1b2"`
 */
export function derivePolicyBindableAccountAlias(
  liveMaskedAlias: string,
  prefix = "Colab主号",
): string {
  const tagMatch = /#([0-9a-f]{4,6})\b/i.exec(liveMaskedAlias);
  if (tagMatch) {
    return `${prefix} #${tagMatch[1]!.toLowerCase()}`;
  }
  return prefix;
}

function parseScriptOutputMarkers(stdout: string): ParsedScriptOutputMarker[] {
  const markers: ParsedScriptOutputMarker[] = [];
  const cleaned = stripAnsi(stdout);
  for (const rawLine of cleaned.split("\n")) {
    const line = rawLine.trim();
    if (!line.startsWith(AIHUB_OUTPUT_MARKER_PREFIX)) {
      continue;
    }
    const jsonPart = line.slice(AIHUB_OUTPUT_MARKER_PREFIX.length).trim();
    try {
      const parsed = JSON.parse(jsonPart) as {
        outputs?: Array<Record<string, unknown>>;
        remotePath?: unknown;
        sha256?: unknown;
        sizeBytes?: unknown;
        localFileName?: unknown;
        title?: unknown;
        kind?: unknown;
        mimeType?: unknown;
      };
      const items = Array.isArray(parsed.outputs)
        ? parsed.outputs
        : typeof parsed.remotePath === "string"
          ? [parsed]
          : [];
      for (const item of items) {
        if (typeof item.remotePath !== "string" || !item.remotePath.trim().startsWith("/content/")) {
          continue;
        }
        markers.push({
          remotePath: item.remotePath.trim(),
          localFileName:
            typeof item.localFileName === "string" && item.localFileName.trim()
              ? path.basename(item.localFileName.trim())
              : undefined,
          sha256:
            typeof item.sha256 === "string" && /^[0-9a-f]{64}$/i.test(item.sha256.trim())
              ? item.sha256.trim().toLowerCase()
              : undefined,
          sizeBytes:
            typeof item.sizeBytes === "number" && Number.isInteger(item.sizeBytes) && item.sizeBytes > 0
              ? item.sizeBytes
              : undefined,
          title: typeof item.title === "string" ? sanitizeDisplayText(item.title, 100) : undefined,
          kind:
            item.kind === "checkpoint" || item.kind === "manifest" || item.kind === "training_report"
              ? item.kind
              : undefined,
          mimeType: typeof item.mimeType === "string" ? sanitizeDisplayText(item.mimeType, 64) : undefined,
        });
      }
    } catch {
      // Ignore malformed marker lines safely
    }
  }
  return markers;
}

function inferMimeType(fileName: string): string {
  const ext = path.extname(fileName).toLowerCase();
  if (ext === ".json") return "application/json";
  if (ext === ".txt" || ext === ".log" || ext === ".md") return "text/plain";
  if (ext === ".csv") return "text/csv";
  if (ext === ".png") return "image/png";
  return "application/octet-stream";
}

function normalizeArtifactKind(raw?: JobArtifactKind): "training_report" | "checkpoint" | "manifest" {
  if (raw === "checkpoint" || raw === "manifest") {
    return raw;
  }
  return "training_report";
}

export class ColabShortJobDriver implements StepExecutionDriver {
  readonly mode = "real" as const;

  readonly stats: ColabShortJobDriverStats = {
    whoamiCalls: 0,
    usageCalls: 0,
    sessionsCalls: 0,
    newCalls: 0,
    uploadCalls: 0,
    execCalls: 0,
    downloadCalls: 0,
    stopCalls: 0,
    stoppedSessionNames: [],
    unrelatedStopAttempts: 0,
    timeoutDedupReuses: 0,
    downloadOnlyRetries: 0,
    redownloadCalls: 0,
  };

  private readonly db: HubDatabase;
  private readonly policyEngine: PolicyEngine;
  private readonly runtimeLedger: ColabRuntimeLedger;
  private readonly eligibilityEvaluator: ColabStartEligibilityEvaluator | null;
  private readonly runner: ColabCliRunner;
  private readonly authMode?: ColabAuthMode;
  private readonly configPath?: string;
  private readonly stagingRootDir: string;
  private readonly targetPlatform: NodeJS.Platform;
  private readonly controlTimeoutMs: number;
  private readonly provisionTimeoutMs: number;
  private readonly transferTimeoutMs: number;
  private readonly execTimeoutMsOverride?: number;
  private readonly stopTimeoutMs: number;
  private readonly maxDownloadRetries: number;
  private readonly clock: () => Date;

  /** Active AbortControllers keyed by attemptId so cancelStep/stopRuntime immediately kills active exec subprocess. */
  private readonly activeExecControllers = new Map<string, AbortController>();
  /** Single-flight release verification promises keyed by runtimeId (guarantees exact 1 stop + 1 sessions verify). */
  private readonly releaseInFlight = new Map<string, Promise<ColabReleaseEvidenceView>>();
  /** In-memory staging fallback for `:memory:` SQLite tests. */
  private readonly memoryStagingBytes = new Map<string, Uint8Array>();

  constructor(options: ColabShortJobDriverOptions) {
    this.db = options.db;
    this.policyEngine = options.policyEngine;
    this.runtimeLedger = options.runtimeLedger;
    this.eligibilityEvaluator = options.eligibilityEvaluator ?? null;
    this.runner = options.runner ?? new ProcessColabExecRunner();
    this.authMode = options.authMode;
    this.configPath = options.configPath;
    this.targetPlatform = options.targetPlatform ?? process.platform;
    this.controlTimeoutMs = options.controlTimeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS;
    this.provisionTimeoutMs = options.provisionTimeoutMs ?? DEFAULT_PROVISION_TIMEOUT_MS;
    this.transferTimeoutMs = options.transferTimeoutMs ?? DEFAULT_TRANSFER_TIMEOUT_MS;
    this.execTimeoutMsOverride = options.execTimeoutMsOverride;
    this.stopTimeoutMs = options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
    this.maxDownloadRetries = options.maxDownloadRetries ?? DEFAULT_MAX_DOWNLOAD_RETRIES;
    this.clock = options.clock ?? options.policyEngine.getClock();

    if (options.stagingRootDir) {
      this.stagingRootDir = options.stagingRootDir;
    } else if (options.db.dbPath !== ":memory:") {
      this.stagingRootDir = path.join(path.dirname(options.db.dbPath), "colab-staging");
    } else {
      this.stagingRootDir = path.join(
        os.tmpdir(),
        `ai-hub-colab-staging-${process.pid}-${crypto.randomBytes(4).toString("hex")}`,
      );
    }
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
    else if (sub === "upload") this.stats.uploadCalls += 1;
    else if (sub === "exec") this.stats.execCalls += 1;
    else if (sub === "download") this.stats.downloadCalls += 1;
    else if (sub === "stop") {
      this.stats.stopCalls += 1;
      const targetSession = subcommandArgs[2];
      if (targetSession) {
        this.stats.stoppedSessionNames.push(targetSession);
      }
    }
    return this.runner.exec(executablePath, safeArgs, { timeoutMs, signal });
  }

  async quoteStep(ctx: StepQuoteContext): Promise<StepLiveQuote> {
    if (ctx.step.action === "colab:inspect") {
      return {
        known: true,
        note: "Colab 只读检查步骤（0 CU）",
      };
    }

    const rateMajor =
      ctx.simulationOverride?.liveColabCuPerHour !== undefined
        ? ctx.simulationOverride.liveColabCuPerHour
        : ctx.step.cuRateUpperBound !== undefined
          ? ctx.step.cuRateUpperBound
          : null;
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

    // Best-effort read-only `colab usage` probe to enforce live platform balance ceiling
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
        note: "Colab 短任务缺少保守费率上界（cuRateUpperBound），禁止创建算力实例。",
      };
    }

    return {
      known: true,
      colabCuPerHourMinor,
      platformVerifiedAvailableMinor,
      note:
        platformVerifiedAvailableMinor !== null
          ? `Colab 短任务核价：费率上界 ${rateMajor} CU/h · 平台实测总 CU ${(
              platformVerifiedAvailableMinor / 100
            ).toFixed(2)} CU`
          : `Colab 短任务核价：费率上界 ${rateMajor} CU/h`,
    };
  }

  async executeStep(ctx: StepExecutionContext): Promise<StepExecutionOutcome> {
    const startedMs = this.clock().getTime();
    const policy = this.policyEngine.getStoredPolicyState(ctx.projectId, this.clock());
    const reservedCuCost = ctx.reservedCosts.find(
      (c) => c.platform === "colab" && c.unitKey === "cu",
    );
    const reservedCuMinor = reservedCuCost?.minorUnits ?? 0;

    // =========================================================================
    // PHASE 1: STRICT ADMISSION & WINDOWS EXECUTION GATE (0 `colab new` calls!)
    // =========================================================================

    // 1.1 Unified Colab start eligibility gate (0 `colab new` calls!)
    const eligibility = await (
      this.eligibilityEvaluator ??
      new ColabStartEligibilityEvaluator({
        db: this.db,
        policyEngine: this.policyEngine,
        runner: this.runner,
        clock: this.clock,
      })
    ).evaluate({
      projectId: ctx.projectId,
      requiredAction: "colab:run_script",
      requestedHardware: ctx.step.hardware,
      legacyWindowsBooleanFlag: Boolean(policy.colab.windowsExecutionVerified),
    });
    if (!eligibility.canLaunchNormal) {
      return {
        outcome: "failed_before_submit",
        code: eligibility.blockingCode ?? HUB_ERROR_CODES.READ_ONLY_BLOCKED,
        reason:
          eligibility.blockingReason ??
          "当前不具备普通 Colab 开机资格（缺少有效首次开停验证证据、存在待释放实例或授权已撤销），已安全拦截创建算力实例（创建实例次数 = 0）。",
        nextAction: eligibility.nextAction,
      };
    }

    // 1.2 Hardware Allowlist Check
    const hardware: ColabHardware | undefined = ctx.step.hardware;
    const allowedHardware = policy.colab.allowedHardware ?? [];
    if (!hardware || !SUPPORTED_COLAB_EXEC_HARDWARE.has(hardware)) {
      return {
        outcome: "failed_before_submit",
        code: HUB_ERROR_CODES.AUTH_REQUIRED,
        reason: `Colab 硬件类型「${hardware ?? "未指定"}」不在受控短任务支持白名单内（支持：cpu / t4 / l4 / a100 / tpu），已拦截防止隐式回退至高费率加速器。`,
        nextAction: "请明确指定受支持的硬件类型并在项目策略中由本人核准。",
      };
    }
    if (allowedHardware.length === 0 || !allowedHardware.includes(hardware)) {
      return {
        outcome: "failed_before_submit",
        code: HUB_ERROR_CODES.AUTH_REQUIRED,
        reason: `Colab 硬件类型「${hardware}」未在当前项目允许硬件白名单内（当前允许：${
          allowedHardware.length > 0 ? allowedHardware.join("、") : "未授权"
        }），已拦截创建实例。`,
        nextAction: "请切换为已授权硬件，或由本人在右侧栏「预算」页核准允许硬件类型。",
      };
    }

    // 1.3 Rate Upper Bound, Max Duration, and Reclaim Margin Check
    const minReclaimMarginMinutes =
      policy.colab.minReclaimMarginMinutes ?? DEFAULT_COLAB_MIN_RECLAIM_MARGIN_MINUTES;
    const maxDurationMinutes = ctx.step.maxDurationMinutes ?? 0;
    const rateUpperBound = ctx.step.cuRateUpperBound ?? 0;
    const reclaimMarginMinutes = ctx.step.reclaimMarginMinutes ?? minReclaimMarginMinutes;

    if (rateUpperBound <= 0 || maxDurationMinutes <= 0) {
      return {
        outcome: "failed_before_submit",
        code: HUB_ERROR_CODES.COST_UNKNOWN,
        reason: "Colab 短任务缺少保守费率上界（cuRateUpperBound）或最长运行时长（maxDurationMinutes），禁止创建云端实例。",
        nextAction: "请明确提供保守费率上界（CU/h）与包含回收余量的最长运行分钟数。",
      };
    }

    if (
      reclaimMarginMinutes < minReclaimMarginMinutes ||
      maxDurationMinutes <= reclaimMarginMinutes ||
      (ctx.step.scriptTimeoutMinutes !== undefined &&
        maxDurationMinutes - ctx.step.scriptTimeoutMinutes < minReclaimMarginMinutes)
    ) {
      return {
        outcome: "failed_before_submit",
        code: HUB_ERROR_CODES.BUDGET_BLOCKED,
        reason: `Colab 回收余量不足：最长占用时长 ${maxDurationMinutes} 分钟需为启动、下载与停机释放保留至少 ${minReclaimMarginMinutes} 分钟回收余量（当前余量不足），已拦截避免超时滞留计费。`,
        nextAction: `请增大 maxDurationMinutes 或缩短 scriptTimeoutMinutes，确保留足至少 ${minReclaimMarginMinutes} 分钟回收余量。`,
      };
    }

    // 1.4 Authorized Upload Inputs (realpath anti-traversal + sensitive block)
    const validatedInputs: Array<{ realPath: string; fileName: string; remotePath: string }> = [];
    const usedRemoteNames = new Set<string>();
    for (const rawInputPath of ctx.step.inputs ?? []) {
      const check = resolveAndValidateAttachmentFile(rawInputPath, policy.allowedInputDirs);
      if (!check.allowed) {
        return {
          outcome: "failed_before_submit",
          code: HUB_ERROR_CODES.PATH_FORBIDDEN,
          reason: `待上传素材「${check.label}」未通过授权目录真实路径（realpath）校验：${check.reason}`,
          nextAction: "请仅引用当前项目已授权目录中的非敏感真实文件。",
        };
      }
      const realPath = fs.realpathSync(rawInputPath);
      const baseName = path.basename(realPath).replace(/[^A-Za-z0-9._-]/g, "_") || "input";
      let fileName = baseName;
      let dedupSeq = 2;
      while (usedRemoteNames.has(fileName.toLowerCase())) {
        fileName = `${dedupSeq}_${baseName}`;
        dedupSeq += 1;
      }
      usedRemoteNames.add(fileName.toLowerCase());
      const remotePath = assertSafeColabRemotePath(
        `/content/aihub/${ctx.jobId}/${ctx.stepId}/inputs/${fileName}`,
      );
      validatedInputs.push({ realPath, fileName, remotePath });
    }

    // 1.4b Controlled Cross-Stage Upstream Workflow Artifacts (strictly scoped to THIS project's job output dir!)
    if (ctx.workflowStageUploads && ctx.workflowStageUploads.length > 0) {
      const wsRealPath = this.db.getProjectWorkspaceRealPath(ctx.projectId);
      const allowedJobOutputBase = wsRealPath
        ? path.resolve(wsRealPath, ...normalizeRelativeDir(ctx.outputDir).split("/"), ctx.jobId)
        : this.db.dbPath !== ":memory:"
          ? path.resolve(
              path.dirname(this.db.dbPath),
              "artifacts",
              ctx.projectId,
              ...normalizeRelativeDir(ctx.outputDir).split("/"),
              ctx.jobId,
            )
          : null;

      if (!allowedJobOutputBase || !fs.existsSync(allowedJobOutputBase)) {
        return {
          outcome: "failed_before_submit",
          code: HUB_ERROR_CODES.PATH_FORBIDDEN,
          reason: "跨阶段上游产物输出目录不存在或无法确认安全边界，已拦截上传与创建实例。",
          nextAction: "请核对上游阶段产物是否已完整落盘在本项目输出目录内。",
        };
      }
      const allowedJobOutputReal = fs.realpathSync(allowedJobOutputBase);

      for (const stageItem of ctx.workflowStageUploads) {
        const sensitiveCheck = isSensitiveFilePath(stageItem.realPath);
        if (sensitiveCheck.sensitive) {
          return {
            outcome: "failed_before_submit",
            code: HUB_ERROR_CODES.PATH_FORBIDDEN,
            reason: `跨阶段待上传文件命中敏感路径拦截规则：${sensitiveCheck.reason}`,
            nextAction: "严禁上传敏感文件。",
          };
        }
        let lstat: fs.Stats;
        try {
          lstat = fs.lstatSync(stageItem.realPath);
        } catch {
          return {
            outcome: "failed_before_submit",
            code: HUB_ERROR_CODES.PATH_FORBIDDEN,
            reason: `跨阶段上游产物「${sanitizeDisplayText(stageItem.fileName, 64)}」不存在或不可读，已拦截创建实例。`,
            nextAction: "请重新核对并补齐上游阶段产物后再启动 Colab。",
          };
        }
        if (lstat.isSymbolicLink() || !lstat.isFile()) {
          return {
            outcome: "failed_before_submit",
            code: HUB_ERROR_CODES.PATH_FORBIDDEN,
            reason: `跨阶段上游产物「${sanitizeDisplayText(stageItem.fileName, 64)}」为符号链接或非普通文件，已拦截。`,
            nextAction: "仅允许上传本项目输出目录内的真实实体产物文件。",
          };
        }
        const resolvedReal = fs.realpathSync(stageItem.realPath);
        if (!isPathInsideRealDir(resolvedReal, allowedJobOutputReal)) {
          return {
            outcome: "failed_before_submit",
            code: HUB_ERROR_CODES.PATH_FORBIDDEN,
            reason: `跨阶段上游产物「${sanitizeDisplayText(stageItem.fileName, 64)}」越出本任务安全输出目录边界，已拦截创建实例。`,
            nextAction: "跨阶段上传仅允许引用当前任务已核验归档的本地产物。",
          };
        }
        const liveSha = sha256Bytes(fs.readFileSync(resolvedReal));
        if (liveSha !== stageItem.sha256) {
          return {
            outcome: "failed_before_submit",
            code: HUB_ERROR_CODES.PATH_FORBIDDEN,
            reason: `跨阶段上游产物「${sanitizeDisplayText(stageItem.fileName, 64)}」上传前 SHA-256 复核不一致（疑似被篡改或截断），已拦截创建实例。`,
            nextAction: "请重新核对上游产物完整性后再启动 Colab。",
          };
        }

        const safeNameBase =
          path.basename(stageItem.fileName).replace(/[^A-Za-z0-9._-]/g, "_") || "stage_input";
        let fileName = safeNameBase;
        let dedupSeq = 2;
        while (usedRemoteNames.has(fileName.toLowerCase())) {
          fileName = `${dedupSeq}_${safeNameBase}`;
          dedupSeq += 1;
        }
        usedRemoteNames.add(fileName.toLowerCase());
        const remotePath = assertSafeColabRemotePath(
          `/content/aihub/${ctx.jobId}/${ctx.stepId}/inputs/${fileName}`,
        );
        validatedInputs.push({ realPath: resolvedReal, fileName, remotePath });
      }
    }

    // 1.5 Approved Script Template & Live SHA-256 Verification
    const scriptId = ctx.step.scriptId?.trim() ?? "";
    const approvedScript = policy.approvedScripts.find((s) => s.scriptId === scriptId);
    if (!approvedScript) {
      return {
        outcome: "failed_before_submit",
        code: HUB_ERROR_CODES.AUTH_REQUIRED,
        reason: `Colab 短任务引用的脚本模板（${sanitizeDisplayText(scriptId || "未指定", 32)}）未在当前项目核准，已拒绝创建实例。`,
        nextAction: "请先在项目策略中由本人核准该脚本模板后再执行。",
      };
    }
    const scriptIntegrity = verifyApprovedScriptIntegrity(approvedScript);
    if (scriptIntegrity.status !== "verified") {
      return {
        outcome: "failed_before_submit",
        code: HUB_ERROR_CODES.SCRIPT_CHANGED,
        reason: `脚本「${approvedScript.label}」执行前 SHA-256 实时校验失败：${scriptIntegrity.statusNote}`,
        nextAction: "脚本内容已被篡改或文件缺失，请本人复查后重新核准。",
      };
    }

    // 1.6 Locate Local Colab CLI
    const located = await this.runner.locate();
    if (!located.found) {
      return {
        outcome: "failed_before_submit",
        code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        reason: `未检测到本机 Colab CLI 可执行文件（${located.locationLabel}），无法执行受控短任务。`,
        nextAction: "请先安装官方 google-colab-cli 并完成本机授权后再重试。",
      };
    }
    const executablePath = located.executablePath;

    // 1.7 Live Account Consistency Check (`colab whoami`)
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
        reason: "执行前核对本机 Colab 账号身份（colab whoami）超时，已中止以防向错误账号计费。",
        nextAction: "请检查网络连通性后重试。",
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
        reason:
          whoamiAuth.reason ||
          "本机 Colab CLI 尚未授权或身份查询失败（whoami 返回非零），已拦截创建实例。",
        nextAction:
          whoamiAuth.nextAction ||
          "请在本机终端由本人完成 Colab CLI 官方授权后再重试。",
      };
    }
    const parsedWhoami = parseColabWhoamiOutput(whoamiRes.stdout);
    if (!parsedWhoami.ok || !parsedWhoami.data.accountVerified) {
      return {
        outcome: "failed_before_submit",
        code: HUB_ERROR_CODES.AUTH_REQUIRED,
        reason: "无法核实本机 Colab CLI 当前登录账号身份，已拦截防止错号计费。",
        nextAction: "请在本机终端核实 `colab whoami` 输出后再试。",
      };
    }
    if (!isColabAccountAliasConsistent(policy.accountAlias, parsedWhoami.data.maskedAccountAlias)) {
      const suggestedAlias = derivePolicyBindableAccountAlias(parsedWhoami.data.maskedAccountAlias);
      return {
        outcome: "failed_before_submit",
        code: HUB_ERROR_CODES.ACCOUNT_MISMATCH,
        reason: `账号不一致：项目策略绑定账号为「${policy.accountAlias ?? "未绑定"}」，但本机 Colab CLI 当前核实登录账号为「${parsedWhoami.data.maskedAccountAlias}」，已拦截创建实例，严禁向错误账号扣用 CU。`,
        nextAction: `请核对本机 Colab CLI 登录账号，或由本人在右侧栏「预算」页确认将项目绑定账号更新为包含当前核实标识的脱敏别名（例如「${suggestedAlias}」）。`,
      };
    }

    // 1.8 Live Pre-Run Usage Baseline (`colab usage`) & Balance Sufficiency
    const usageBeforeRes = await this.execControlled(
      executablePath,
      ["usage"],
      this.controlTimeoutMs,
      ctx.signal,
    );
    if (usageBeforeRes.timedOut || usageBeforeRes.exitCode !== 0) {
      const authErr = detectColabAuthFailure(
        usageBeforeRes.stdout,
        usageBeforeRes.stderr,
        usageBeforeRes.exitCode,
      );
      return {
        outcome: "failed_before_submit",
        code: authErr.isAuthError ? HUB_ERROR_CODES.AUTH_REQUIRED : HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        reason: authErr.isAuthError
          ? authErr.reason
          : "执行前核查 Colab 实时账户 CU 余额（colab usage）失败或超时，已拦截创建实例。",
        nextAction: authErr.nextAction || "请稍后刷新 Colab 状态后重试。",
      };
    }
    const parsedUsageBefore = parseColabUsageOutput(usageBeforeRes.stdout);
    if (!parsedUsageBefore.ok) {
      return {
        outcome: "failed_before_submit",
        code: HUB_ERROR_CODES.COST_UNKNOWN,
        reason: `执行前无法解析 Colab 账户 CU 余额：${parsedUsageBefore.reason}`,
        nextAction: "请到 Colab 官网核对余额并检查 google-colab-cli 输出格式。",
      };
    }
    const usageBefore: ColabParsedUsage = parsedUsageBefore.data;
    const availableCuMinor = Math.max(0, Math.floor(usageBefore.totalCu * 100));
    const requiredWithSafety = reservedCuMinor + policy.colab.cu.safetyMarginMinor;
    if (availableCuMinor < requiredWithSafety) {
      return {
        outcome: "failed_before_submit",
        code: HUB_ERROR_CODES.BUDGET_BLOCKED,
        reason: `Colab 账户实时总余额（${usageBefore.totalCu.toFixed(2)} CU）不足以覆盖本次预留与安全余量（需要 ${(
          requiredWithSafety / 100
        ).toFixed(2)} CU），已拦截创建实例。`,
        nextAction: "请缩短最长运行时长或切换较低费率硬件（如 CPU）后重新预检。",
      };
    }

    if (ctx.signal?.aborted) {
      return {
        outcome: "failed_before_submit",
        code: HUB_ERROR_CODES.POLICY_CONFLICT,
        reason: "在尚未创建云端实例前任务已被取消，未创建实例（已退回预留）。",
        nextAction: "任务已安全取消，未产生任何云端扣费。",
      };
    }

    // =========================================================================
    // PHASE 2: PRE-PERSIST HUB RUNTIME ID + `colab new` + TIMEOUT DEDUP
    // =========================================================================
    const sessionName = buildHubSessionName(ctx.jobId, ctx.stepId, ctx.attemptNo);
    const runtimeId = `rt_colab_${ctx.attemptId.slice(-8)}`;
    const prepNowIso = this.clock().toISOString();

    this.runtimeLedger.recordRuntimePreProvision({
      runtimeId,
      sessionName,
      projectId: ctx.projectId,
      jobId: ctx.jobId,
      stepId: ctx.stepId,
      attemptId: ctx.attemptId,
      accountAlias: parsedWhoami.data.maskedAccountAlias,
      hardware,
      reservedCuMinor,
      nowIso: prepNowIso,
    });

    this.runtimeLedger.recordPhaseEvent({
      runtimeId,
      jobId: ctx.jobId,
      stepId: ctx.stepId,
      attemptId: ctx.attemptId,
      phase: "prepare",
      status: "completed",
      summary: `准入核验通过：账号 ${parsedWhoami.data.maskedAccountAlias} 一致 · 硬件 ${hardware} · 费率上界 ${rateUpperBound} CU/h · 回收余量 ${reclaimMarginMinutes} 分钟 · 脚本 SHA-256 一致 · 账户总余额 ${usageBefore.totalCu.toFixed(2)} CU。`,
      nowIso: prepNowIso,
    });

    this.runtimeLedger.recordPhaseEvent({
      runtimeId,
      jobId: ctx.jobId,
      stepId: ctx.stepId,
      attemptId: ctx.attemptId,
      phase: "provision",
      status: "running",
      summary: `已预登记自建会话标识 [${sessionName}]（${runtimeId}），正在申请 ${hardware.toUpperCase()} 实例…`,
      nowIso: prepNowIso,
    });

    const newArgs = ["new", "-s", sessionName, ...mapColabHardwareToCliFlags(hardware)];
    const newRes = await this.execControlled(
      executablePath,
      newArgs,
      this.provisionTimeoutMs,
      ctx.signal,
    );

    let boundEndpoint: string | null = null;
    let provisioned = false;

    if (!newRes.timedOut && newRes.exitCode === 0) {
      const combinedNew = stripAnsi(`${newRes.stdout}\n${newRes.stderr}`);
      const epMatch = ENDPOINT_FROM_NEW_RE.exec(combinedNew);
      boundEndpoint = epMatch?.[1] ?? null;

      // Confirm backend endpoint via `sessions` if not directly printed by `new`
      if (!boundEndpoint) {
        const probeSessions = await this.execControlled(
          executablePath,
          ["sessions"],
          this.controlTimeoutMs,
        );
        if (!probeSessions.timedOut && probeSessions.exitCode === 0) {
          const parsedSess = parseColabSessionsOutput(probeSessions.stdout);
          if (parsedSess.ok) {
            const matched = parsedSess.data.find((s) => s.sessionName === sessionName);
            if (matched) {
              boundEndpoint = matched.endpoint;
            }
          }
        }
      }

      provisioned = true;
      const provIso = this.clock().toISOString();
      this.runtimeLedger.bindRuntimeEndpoint({
        runtimeId,
        endpoint: boundEndpoint,
        status: "active",
        phase: "provision",
        nowIso: provIso,
      });
      this.runtimeLedger.recordPhaseEvent({
        runtimeId,
        jobId: ctx.jobId,
        stepId: ctx.stepId,
        attemptId: ctx.attemptId,
        phase: "provision",
        status: "completed",
        summary: `已创建并绑定自建实例 [${sessionName}]${boundEndpoint ? `（${boundEndpoint}）` : ""}（${hardware.toUpperCase()}）。`,
        nowIso: provIso,
      });
    } else {
      // MANDATORY TIMEOUT / FAILURE DEDUP: ALWAYS query `colab sessions` BEFORE deciding!
      const dedupIso = this.clock().toISOString();
      const dedupSessionsRes = await this.execControlled(
        executablePath,
        ["sessions"],
        this.controlTimeoutMs,
      );

      if (!dedupSessionsRes.timedOut && dedupSessionsRes.exitCode === 0) {
        const parsedDedup = parseColabSessionsOutput(dedupSessionsRes.stdout);
        if (parsedDedup.ok) {
          const existing = parsedDedup.data.find((s) => s.sessionName === sessionName);
          if (existing) {
            // Original instance WAS created on backend -> bind & REUSE (NEVER create a second VM!)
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
            this.runtimeLedger.recordPhaseEvent({
              runtimeId,
              jobId: ctx.jobId,
              stepId: ctx.stepId,
              attemptId: ctx.attemptId,
              phase: "provision",
              status: "warning",
              summary: `创建请求${
                newRes.timedOut ? "超时" : "返回异常"
              }，经后端 sessions 查重已找回原自建实例 [${sessionName}]（${boundEndpoint}），直接绑定复用（严禁重复创建第二台计费实例）。`,
              nowIso: dedupIso,
            });
          } else {
            // Backend sessions explicitly confirmed instance does NOT exist -> safe pre-submit release!
            const failDetail = newRes.timedOut
              ? `colab new 超时（${this.provisionTimeoutMs}ms），经后端 sessions 查重确认未创建实例，已安全退回预留。`
              : `colab new 失败（退出码 ${newRes.exitCode ?? "unknown"}），经后端 sessions 查重确认未创建实例：${sanitizeDisplayText(
                  newRes.stderr.trim() || newRes.stdout.trim() || "未知错误",
                  140,
                )}`;
            this.runtimeLedger.recordNotCreated({
              runtimeId,
              reason: failDetail,
              nowIso: dedupIso,
            });
            this.runtimeLedger.recordPhaseEvent({
              runtimeId,
              jobId: ctx.jobId,
              stepId: ctx.stepId,
              attemptId: ctx.attemptId,
              phase: "provision",
              status: "failed",
              summary: failDetail,
              nowIso: dedupIso,
            });
            return {
              outcome: "failed_before_submit",
              code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
              reason: failDetail,
              nextAction: "后端已确认未创建计费实例且预留已退回，核查配额或网络后可安全重试。",
            };
          }
        }
      }

      if (!provisioned) {
        // Could NOT confirm via sessions whether VM was created -> NEVER blind-retry `new`!
        const unknownReason = `colab new ${
          newRes.timedOut ? "超时" : "异常退出"
        }，且随后后端 sessions 查重也未能确认实例是否已创建（禁止重复创建第二台计费实例），已保持待对账并冻结预留。`;
        const unknownEvidence: ColabReleaseEvidenceView = {
          verified: false,
          status: "release_pending",
          verifiedAt: null,
          runtimeId,
          sessionName,
          endpoint: null,
          hardware,
          stopExitCode: null,
          stopTimedOut: false,
          remainingBackendSessionsCount: null,
          unrelatedSessionsPreservedCount: null,
          usageBeforeCu: usageBefore.totalCu,
          usageAfterCu: null,
          usageAfterBurnRateCuPerHour: null,
          summary: unknownReason,
          officialManageUrl: COLAB_OFFICIAL_URL,
          manualVerifySteps: buildDefaultManualVerifySteps(sessionName, null),
        };
        this.runtimeLedger.recordReleasePending({
          runtimeId,
          evidence: unknownEvidence,
          errorMessage: unknownReason,
          nowIso: dedupIso,
        });
        this.runtimeLedger.recordPhaseEvent({
          runtimeId,
          jobId: ctx.jobId,
          stepId: ctx.stepId,
          attemptId: ctx.attemptId,
          phase: "provision",
          status: "warning",
          summary: unknownReason,
          nowIso: dedupIso,
        });
        return {
          outcome: "unknown_submission",
          code: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
          remoteRef: sessionName,
          reason: unknownReason,
          nextAction: `请先调用「核对原任务」执行 sessions 查重，或打开 Colab 官方管理页（${COLAB_OFFICIAL_URL}）核查实例 [${sessionName}]，切勿重复创建新实例。`,
          externalRealCallsDelta: 1,
        };
      }
    }

    // Notify engine that a real Hub-owned Colab runtime is now active & must be tracked/released
    const scheduledStopAt = new Date(startedMs + maxDurationMinutes * 60_000).toISOString();
    const remoteRef = boundEndpoint ?? sessionName;
    ctx.onSubmitted?.({
      remoteRef,
      runtime: {
        runtimeId,
        sessionName,
        hardware,
        ownership: "hub_owned",
        ownershipReason: `由任务 ${ctx.jobId}（步骤 ${ctx.stepId} / 尝试 ${ctx.attemptId}）创建并持久化于 colab_owned_runtimes，允许受控回收。`,
        unsavedFiles: validatedInputs.map((i) => i.fileName),
        checkpointNote: "短任务运行完成、失败、取消或超时均将强制触发 stop 并通过后端 sessions 核实释放。",
        scheduledStopAt,
      },
    });

    // Combine parent AbortSignal with per-attempt local AbortController (for cancelStep/stopRuntime)
    const attemptAbortController = new AbortController();
    this.activeExecControllers.set(ctx.attemptId, attemptAbortController);
    const onParentAbort = (): void => {
      if (!attemptAbortController.signal.aborted) {
        attemptAbortController.abort(ctx.signal?.reason);
      }
    };
    ctx.signal?.addEventListener("abort", onParentAbort, { once: true });
    if (ctx.signal?.aborted) {
      attemptAbortController.abort(ctx.signal.reason);
    }

    let stepStageError: {
      kind: "cancelled" | "failed" | "timeout" | "download_failed";
      code: typeof HUB_ERROR_CODES[keyof typeof HUB_ERROR_CODES];
      reason: string;
      nextAction: string;
    } | null = null;
    let downloadedArtifacts: SimulatedArtifactDraft[] = [];
    let execSucceeded = false;

    try {
      // =========================================================================
      // PHASE 3: UPLOAD AUTHORIZED INPUTS (`colab upload`)
      // =========================================================================
      if (attemptAbortController.signal.aborted) {
        stepStageError = {
          kind: "cancelled",
          code: HUB_ERROR_CODES.POLICY_CONFLICT,
          reason: "实例创建后收到取消/提前停机指令，跳过上传并立即回收自建实例。",
          nextAction: "已触发自建实例停机回收并核实释放。",
        };
      } else if (validatedInputs.length > 0) {
        this.runtimeLedger.recordPhaseEvent({
          runtimeId,
          jobId: ctx.jobId,
          stepId: ctx.stepId,
          attemptId: ctx.attemptId,
          phase: "upload",
          status: "running",
          summary: `正在向 [${sessionName}] 上传 ${validatedInputs.length} 个已授权输入素材…`,
          nowIso: this.clock().toISOString(),
        });

        for (const item of validatedInputs) {
          if (attemptAbortController.signal.aborted) {
            stepStageError = {
              kind: "cancelled",
              code: HUB_ERROR_CODES.POLICY_CONFLICT,
              reason: "上传阶段收到取消指令，即将强制回收自建实例。",
              nextAction: "已触发自建实例停机回收。",
            };
            break;
          }
          const uploadRes = await this.execControlled(
            executablePath,
            ["upload", "-s", sessionName, item.realPath, item.remotePath],
            this.transferTimeoutMs,
            attemptAbortController.signal,
          );
          if (attemptAbortController.signal.aborted) {
            stepStageError = {
              kind: "cancelled",
              code: HUB_ERROR_CODES.POLICY_CONFLICT,
              reason: "上传阶段已中止，即将强制回收自建实例。",
              nextAction: "已触发自建实例停机回收。",
            };
            break;
          }
          if (uploadRes.timedOut || uploadRes.exitCode !== 0) {
            const detail = uploadRes.timedOut
              ? `上传素材「${item.fileName}」超时（${this.transferTimeoutMs}ms）`
              : `上传素材「${item.fileName}」失败（退出码 ${uploadRes.exitCode ?? "unknown"}）：${sanitizeDisplayText(
                  uploadRes.stderr.trim() || uploadRes.stdout.trim() || "未知错误",
                  120,
                )}`;
            stepStageError = {
              kind: "failed",
              code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
              reason: detail,
              nextAction: "已强制回收自建实例并核验释放，不无限保留云端算力。",
            };
            break;
          }
        }

        this.runtimeLedger.recordPhaseEvent({
          runtimeId,
          jobId: ctx.jobId,
          stepId: ctx.stepId,
          attemptId: ctx.attemptId,
          phase: "upload",
          status: stepStageError ? "failed" : "completed",
          summary: stepStageError
            ? stepStageError.reason
            : `已完成 ${validatedInputs.length} 个已授权输入素材上传（${validatedInputs
                .map((i) => i.fileName)
                .join("、")}）。`,
          nowIso: this.clock().toISOString(),
        });
      } else {
        this.runtimeLedger.recordPhaseEvent({
          runtimeId,
          jobId: ctx.jobId,
          stepId: ctx.stepId,
          attemptId: ctx.attemptId,
          phase: "upload",
          status: "completed",
          summary: "本次短任务无需额外上传本地素材（0 个输入文件）。",
          nowIso: this.clock().toISOString(),
        });
      }

      // =========================================================================
      // PHASE 4: EXECUTE APPROVED SCRIPT (`colab exec -s <session> -f <script>`)
      // =========================================================================
      let outputMarkers: ParsedScriptOutputMarker[] = [];

      if (!stepStageError) {
        // Re-verify script live SHA-256 immediately prior to `colab exec` (TOCTOU defense!)
        const preExecIntegrity = verifyApprovedScriptIntegrity(approvedScript);
        if (preExecIntegrity.status !== "verified") {
          stepStageError = {
            kind: "failed",
            code: HUB_ERROR_CODES.SCRIPT_CHANGED,
            reason: `执行前二次核验发现脚本「${approvedScript.label}」已被修改或缺失（${preExecIntegrity.statusNote}），已中止运行并强制回收实例。`,
            nextAction: "请本人复查脚本后重新核准。",
          };
        }
      }

      if (!stepStageError) {
        const execBudgetMinutes =
          ctx.step.scriptTimeoutMinutes !== undefined
            ? Math.min(ctx.step.scriptTimeoutMinutes, maxDurationMinutes - reclaimMarginMinutes)
            : maxDurationMinutes - reclaimMarginMinutes;
        const effectiveExecTimeoutMs =
          this.execTimeoutMsOverride ?? Math.max(1000, Math.floor(execBudgetMinutes * 60_000));

        const execStartIso = this.clock().toISOString();
        const execCount = this.runtimeLedger.incrementExecCount(runtimeId, execStartIso);
        this.runtimeLedger.recordPhaseEvent({
          runtimeId,
          jobId: ctx.jobId,
          stepId: ctx.stepId,
          attemptId: ctx.attemptId,
          phase: "exec",
          status: "running",
          summary: `正在自建实例 [${sessionName}] 运行已核准脚本「${approvedScript.label}」（第 ${execCount} 次执行，超时上限 ${Math.round(
            effectiveExecTimeoutMs / 1000,
          )}s，预留回收余量 ${reclaimMarginMinutes} 分钟）…`,
          nowIso: execStartIso,
        });

        const execRes = await this.execControlled(
          executablePath,
          ["exec", "-s", sessionName, "-f", approvedScript.realPath],
          effectiveExecTimeoutMs,
          attemptAbortController.signal,
        );

        const execEndIso = this.clock().toISOString();
        if (attemptAbortController.signal.aborted) {
          stepStageError = {
            kind: "cancelled",
            code: HUB_ERROR_CODES.POLICY_CONFLICT,
            reason: `脚本「${approvedScript.label}」在运行期间收到取消/提前停机信号，已终止子进程并触发强制回收。`,
            nextAction: "已触发自建实例停机回收并查询后端 sessions 确认释放。",
          };
          this.runtimeLedger.recordPhaseEvent({
            runtimeId,
            jobId: ctx.jobId,
            stepId: ctx.stepId,
            attemptId: ctx.attemptId,
            phase: "exec",
            status: "warning",
            summary: stepStageError.reason,
            nowIso: execEndIso,
          });
        } else if (execRes.timedOut) {
          stepStageError = {
            kind: "timeout",
            code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
            reason: `短脚本「${approvedScript.label}」运行超时（超过 ${effectiveExecTimeoutMs}ms，已触及回收余量保护线），已强行中止并立即触发自建实例停机回收。`,
            nextAction: "已按回收保护机制释放自建实例，请核对脚本耗时或缩小任务规模。",
          };
          this.runtimeLedger.recordPhaseEvent({
            runtimeId,
            jobId: ctx.jobId,
            stepId: ctx.stepId,
            attemptId: ctx.attemptId,
            phase: "exec",
            status: "failed",
            summary: stepStageError.reason,
            nowIso: execEndIso,
          });
        } else if (execRes.exitCode !== 0) {
          const errSnippet = sanitizeDisplayText(
            execRes.stderr.trim() || execRes.stdout.trim() || "脚本返回非零退出码",
            140,
          );
          stepStageError = {
            kind: "failed",
            code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
            reason: `短脚本「${approvedScript.label}」运行失败（退出码 ${execRes.exitCode ?? "unknown"}）：${errSnippet}；已立即触发强制停机回收。`,
            nextAction: "自建实例将强制停机并由后端 sessions 核实释放，请根据错误修正脚本后重新核准。",
          };
          this.runtimeLedger.recordPhaseEvent({
            runtimeId,
            jobId: ctx.jobId,
            stepId: ctx.stepId,
            attemptId: ctx.attemptId,
            phase: "exec",
            status: "failed",
            summary: stepStageError.reason,
            nowIso: execEndIso,
          });
        } else {
          execSucceeded = true;
          outputMarkers = parseScriptOutputMarkers(execRes.stdout);
          this.runtimeLedger.recordPhaseEvent({
            runtimeId,
            jobId: ctx.jobId,
            stepId: ctx.stepId,
            attemptId: ctx.attemptId,
            phase: "exec",
            status: "completed",
            summary: `脚本「${approvedScript.label}」在 [${sessionName}] 执行完成（退出码 0 · 耗时 ${execRes.durationMs}ms · 执行次数 ${execCount}）。`,
            nowIso: execEndIso,
          });
        }
      }

      // =========================================================================
      // PHASE 5: DOWNLOAD & VERIFY OUTPUTS (`colab download`, NEVER re-runs `exec`!)
      // =========================================================================
      if (!stepStageError && execSucceeded) {
        const baseRelDir = `${normalizeRelativeDir(ctx.outputDir)}/${ctx.jobId}/${ctx.stepId}`;
        const markerByRemote = new Map(outputMarkers.map((m) => [m.remotePath, m]));

        const requestedOutputs: ColabRemoteOutputRecord[] = [];
        if (ctx.step.expectedRemoteOutputs && ctx.step.expectedRemoteOutputs.length > 0) {
          for (const spec of ctx.step.expectedRemoteOutputs) {
            const safeRemote = assertSafeColabRemotePath(spec.remotePath);
            const marker = markerByRemote.get(safeRemote);
            const localFileName = path.basename(
              spec.localFileName?.trim() ||
                marker?.localFileName ||
                path.basename(safeRemote) ||
                "result.json",
            );
            requestedOutputs.push({
              remotePath: safeRemote,
              localFileName,
              relativePath: `${baseRelDir}/${localFileName}`,
              remoteArtifactRef: `colab://${sessionName}${safeRemote}`,
              kind: normalizeArtifactKind(spec.kind ?? marker?.kind),
              title: sanitizeDisplayText(
                spec.title ?? marker?.title ?? `Colab 短任务产物（${localFileName}）`,
                100,
              ),
              mimeType: spec.mimeType ?? marker?.mimeType ?? inferMimeType(localFileName),
              expectedSizeBytes: marker?.sizeBytes ?? null,
              expectedSha256: marker?.sha256 ?? null,
              stagingFilePath: null,
            });
          }
        } else if (outputMarkers.length > 0) {
          for (const marker of outputMarkers) {
            const safeRemote = assertSafeColabRemotePath(marker.remotePath);
            const localFileName = path.basename(
              marker.localFileName || path.basename(safeRemote) || "result.json",
            );
            requestedOutputs.push({
              remotePath: safeRemote,
              localFileName,
              relativePath: `${baseRelDir}/${localFileName}`,
              remoteArtifactRef: `colab://${sessionName}${safeRemote}`,
              kind: normalizeArtifactKind(marker.kind),
              title: sanitizeDisplayText(
                marker.title ?? `Colab 短任务产物（${localFileName}）`,
                100,
              ),
              mimeType: marker.mimeType ?? inferMimeType(localFileName),
              expectedSizeBytes: marker.sizeBytes ?? null,
              expectedSha256: marker.sha256 ?? null,
              stagingFilePath: null,
            });
          }
        } else {
          const defaultRemote = "/content/aihub_result.json";
          const localFileName = "colab-short-job-result.json";
          requestedOutputs.push({
            remotePath: defaultRemote,
            localFileName,
            relativePath: `${baseRelDir}/${localFileName}`,
            remoteArtifactRef: `colab://${sessionName}${defaultRemote}`,
            kind: "training_report",
            title: "Colab 短任务输出结果",
            mimeType: "application/json",
            expectedSizeBytes: null,
            expectedSha256: null,
            stagingFilePath: null,
          });
        }

        this.runtimeLedger.recordExecCompleted({
          runtimeId,
          outputs: requestedOutputs,
          nowIso: this.clock().toISOString(),
        });

        this.runtimeLedger.recordPhaseEvent({
          runtimeId,
          jobId: ctx.jobId,
          stepId: ctx.stepId,
          attemptId: ctx.attemptId,
          phase: "download",
          status: "running",
          summary: `正在从 [${sessionName}] 取回 ${requestedOutputs.length} 个输出文件并执行 SHA-256 摘要校验…`,
          nowIso: this.clock().toISOString(),
        });

        const stagingJobDir = path.join(this.stagingRootDir, ctx.jobId, ctx.stepId);
        fs.mkdirSync(stagingJobDir, { recursive: true });

        for (const outItem of requestedOutputs) {
          let retrievedBytes: Buffer | null = null;
          let lastDownloadError = "";

          for (let dlAttempt = 0; dlAttempt <= this.maxDownloadRetries; dlAttempt += 1) {
            if (dlAttempt > 0) {
              this.stats.downloadOnlyRetries += 1;
            }
            if (attemptAbortController.signal.aborted) {
              lastDownloadError = "取回结果期间收到取消信号";
              break;
            }

            const tempPartPath = path.join(
              stagingJobDir,
              `${outItem.localFileName}.${crypto.randomBytes(4).toString("hex")}.part`,
            );

            try {
              const dlRes = await this.execControlled(
                executablePath,
                ["download", "-s", sessionName, outItem.remotePath, tempPartPath],
                this.transferTimeoutMs,
                attemptAbortController.signal,
              );

              if (dlRes.timedOut || dlRes.exitCode !== 0) {
                lastDownloadError = dlRes.timedOut
                  ? `下载远端文件 ${outItem.remotePath} 超时`
                  : `下载远端文件 ${outItem.remotePath} 失败（退出码 ${dlRes.exitCode ?? "unknown"}）：${sanitizeDisplayText(
                      dlRes.stderr.trim() || dlRes.stdout.trim() || "未知错误",
                      120,
                    )}`;
                continue;
              }

              if (!fs.existsSync(tempPartPath)) {
                lastDownloadError = `colab download 返回 0 但未生成临时文件 ${outItem.localFileName}`;
                continue;
              }

              const buf = fs.readFileSync(tempPartPath);
              if (buf.byteLength === 0) {
                lastDownloadError = `下载的文件 ${outItem.localFileName} 为空（0 B）`;
                continue;
              }

              const actualSha = sha256Bytes(buf);
              if (outItem.expectedSizeBytes !== null && buf.byteLength !== outItem.expectedSizeBytes) {
                lastDownloadError = `文件长度校验不匹配（预期 ${outItem.expectedSizeBytes} B，实测 ${buf.byteLength} B）`;
                continue;
              }
              if (outItem.expectedSha256 !== null && actualSha !== outItem.expectedSha256) {
                lastDownloadError = `文件 SHA-256 校验不匹配（预期 ${outItem.expectedSha256.slice(
                  0,
                  12,
                )}，实测 ${actualSha.slice(0, 12)}）`;
                continue;
              }

              // Readability check for JSON / text outputs
              if (outItem.mimeType === "application/json") {
                try {
                  JSON.parse(buf.toString("utf-8"));
                } catch {
                  lastDownloadError = `下载的 JSON 输出文件 ${outItem.localFileName} 不可解析，疑似传输截断或损坏`;
                  continue;
                }
              }

              // Persist verified staging copy atomically so future redownload_artifact NEVER re-runs `exec`!
              const stagingFinalPath = path.join(stagingJobDir, outItem.localFileName);
              fs.renameSync(tempPartPath, stagingFinalPath);
              outItem.expectedSizeBytes = buf.byteLength;
              outItem.expectedSha256 = actualSha;
              outItem.stagingFilePath = stagingFinalPath;
              this.memoryStagingBytes.set(outItem.remoteArtifactRef, buf);
              retrievedBytes = buf;
              break;
            } finally {
              if (fs.existsSync(tempPartPath)) {
                try {
                  fs.unlinkSync(tempPartPath);
                } catch {
                  // Ignore cleanup error
                }
              }
            }
          }

          if (!retrievedBytes) {
            stepStageError = {
              kind: "download_failed",
              code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
              reason: `短脚本已执行完成（执行次数仍为 1），但远端输出 ${outItem.remotePath} 取回或摘要校验失败：${lastDownloadError}（绝不重新执行脚本，即将先释放自建实例以防持续计费）。`,
              nextAction: "请检查磁盘空间/网络后仅调用补下载（redownload_artifact），切勿重跑脚本。",
            };
            break;
          }

          downloadedArtifacts.push({
            kind: outItem.kind,
            title: outItem.title,
            relativePath: outItem.relativePath,
            mimeType: outItem.mimeType,
            sizeBytes: retrievedBytes.byteLength,
            sha256: outItem.expectedSha256!,
            verificationStatus: "verified",
            verificationNote: `已从 Colab 自建实例 [${sessionName}] 取回并验证可读性与 SHA-256（${outItem.expectedSha256!.slice(
              0,
              12,
            )}…；脚本执行次数 1）。`,
            remoteRef,
            remoteArtifactRef: outItem.remoteArtifactRef,
            contentBytes: retrievedBytes,
            isSimulated: false,
          });
        }

        this.runtimeLedger.updateRemoteOutputs(runtimeId, requestedOutputs, this.clock().toISOString());
        this.runtimeLedger.recordPhaseEvent({
          runtimeId,
          jobId: ctx.jobId,
          stepId: ctx.stepId,
          attemptId: ctx.attemptId,
          phase: "download",
          status: stepStageError ? "failed" : "completed",
          summary: stepStageError
            ? stepStageError.reason
            : `已取回并核验 ${downloadedArtifacts.length} 个输出文件（可读且 SHA-256 全部匹配，脚本未重跑）。`,
          nowIso: this.clock().toISOString(),
        });
      }
    } finally {
      ctx.signal?.removeEventListener("abort", onParentAbort);
      if (this.activeExecControllers.get(ctx.attemptId) === attemptAbortController) {
        this.activeExecControllers.delete(ctx.attemptId);
      }
    }

    // =========================================================================
    // PHASE 6: MANDATORY TEARDOWN (`stop`) + BACKEND `sessions` RELEASE VERIFY
    // Runs unconditionally across normal / script-fail / download-fail / cancel / timeout!
    // =========================================================================
    const releaseReason = stepStageError
      ? `步骤因 ${stepStageError.kind} 结束，强制回收本任务自建实例 [${sessionName}] 并向后端 sessions 核实释放`
      : `短任务已完成并取回产物，自动回收本任务自建实例 [${sessionName}] 并向后端 sessions 核实释放`;

    const releaseEvidence = await this.releaseOwnedRuntimeAndVerify({
      executablePath,
      runtimeId,
      projectId: ctx.projectId,
      jobId: ctx.jobId,
      stepId: ctx.stepId,
      attemptId: ctx.attemptId,
      sessionName,
      endpoint: boundEndpoint,
      hardware,
      usageBefore,
      reason: releaseReason,
    });

    // Compute incurred CU & duration costs from before/after usage (or conservative elapsed/upper bound)
    const elapsedMinutes = Math.max(
      1,
      Math.min(maxDurationMinutes, Math.ceil((this.clock().getTime() - startedMs) / 60_000)),
    );
    const { actualCosts, settlementSource, externalBalanceNote, settledCuMinor } =
      this.computeColabSettlement({
        reservedCosts: ctx.reservedCosts,
        elapsedMinutes,
        rateUpperBound,
        usageBefore,
        releaseEvidence,
      });

    // CRITICAL INVARIANT: If backend release is NOT verified (`RELEASE_PENDING`),
    // NEVER mark job/step completed and NEVER pretend burn rate is zero!
    if (!releaseEvidence.verified) {
      return {
        outcome: "unknown_submission",
        code: HUB_ERROR_CODES.RELEASE_PENDING,
        remoteRef,
        reason: `[RELEASE_PENDING] ${releaseEvidence.summary}${
          stepStageError ? `（前置异常：${stepStageError.reason}）` : ""
        }`,
        nextAction: `严禁将任务视为已完成或将消耗速率视为归零！请立即打开 Colab 官方管理页（${COLAB_OFFICIAL_URL}）核实并手动终止自建实例 [${sessionName}]${
          boundEndpoint ? `（${boundEndpoint}）` : ""
        }，随后点击「核对原任务」重新确认释放。`,
        ...(downloadedArtifacts.length > 0 ? { artifacts: downloadedArtifacts } : {}),
        externalRealCallsDelta: 1,
      };
    }

    // Record settled CU in ledger now that backend release is verified!
    if (settledCuMinor !== null) {
      this.runtimeLedger.recordSettledCu(runtimeId, settledCuMinor, this.clock().toISOString());
    }

    if (stepStageError) {
      if (stepStageError.kind === "cancelled") {
        return {
          outcome: "cancelled",
          remoteRef,
          confirmed: true,
          possibleCharge: true,
          actualCosts,
          reason: `${stepStageError.reason} ${releaseEvidence.summary}`,
          externalRealCallsDelta: 1,
        };
      }
      return {
        outcome: "failed_after_submit",
        code: stepStageError.code,
        remoteRef,
        actualCosts,
        reason: `${stepStageError.reason} ${releaseEvidence.summary}`,
        nextAction: stepStageError.nextAction,
        externalRealCallsDelta: 1,
      };
    }

    return {
      outcome: "succeeded",
      remoteRef,
      actualCosts,
      artifacts: downloadedArtifacts,
      settlementSource,
      artifactWriteFailure: ctx.simulationOverride?.artifactWriteFailure,
      externalBalanceNote,
      summary: `Colab 受控短任务已完成（实例 [${sessionName}]${
        boundEndpoint ? ` / ${boundEndpoint}` : ""
      } · 产物 ${downloadedArtifacts.length} 项 SHA-256 核验通过 · ${releaseEvidence.summary}）。`,
      externalRealCallsDelta: 1,
    };
  }

  /**
   * Single-flight mandatory release & backend `sessions` verification for Hub-owned Colab runtimes.
   * - STRICTLY verifies `hub_owned` record in `colab_owned_runtimes` before calling `stop`.
   * - NEVER stops any external or ownership-unknown session!
   * - ALWAYS queries backend `colab sessions` after `stop` to confirm disappearance.
   * - If `stop` fails OR target still appears in `sessions` OR `sessions` cannot be verified,
   *   records persistent `RELEASE_PENDING` status with official Colab manage URL & manual steps.
   */
  async releaseOwnedRuntimeAndVerify(params: {
    executablePath?: string;
    runtimeId: string;
    projectId: string;
    jobId: string;
    stepId: string;
    attemptId: string;
    sessionName: string;
    endpoint: string | null;
    hardware: string;
    usageBefore?: ColabParsedUsage | null;
    reason: string;
  }): Promise<ColabReleaseEvidenceView> {
    // 1. Strict ownership check against persistent `colab_owned_runtimes` ledger!
    const ownedRow = this.runtimeLedger.isHubOwnedForJob({
      runtimeId: params.runtimeId,
      projectId: params.projectId,
      jobId: params.jobId,
      sessionName: params.sessionName,
    });
    if (!ownedRow) {
      this.stats.unrelatedStopAttempts += 1;
      const forbiddenEvidence: ColabReleaseEvidenceView = {
        verified: false,
        status: "release_pending",
        verifiedAt: null,
        runtimeId: params.runtimeId,
        sessionName: params.sessionName,
        endpoint: params.endpoint,
        hardware: params.hardware,
        stopExitCode: null,
        stopTimedOut: false,
        remainingBackendSessionsCount: null,
        unrelatedSessionsPreservedCount: null,
        usageBeforeCu: params.usageBefore?.totalCu ?? null,
        usageAfterCu: null,
        usageAfterBurnRateCuPerHour: null,
        summary: `已硬性拦截停机请求：实例 [${params.sessionName}]（${params.runtimeId}）不在当前项目的 Hub 自建运行时台账（colab_owned_runtimes）中，严禁误停无关或归属未知实例！`,
        officialManageUrl: COLAB_OFFICIAL_URL,
        manualVerifySteps: buildDefaultManualVerifySteps(params.sessionName, params.endpoint),
      };
      return forbiddenEvidence;
    }

    // If already verified released, return persisted evidence idempotently (0 duplicate stop calls!)
    if (ownedRow.status === "released_verified") {
      const existingEvidence = this.runtimeLedger.getReleaseEvidence(ownedRow);
      if (existingEvidence?.verified) {
        return existingEvidence;
      }
    }

    // Single-flight deduplication across concurrent cancel/early-stop/finally calls
    const existingPromise = this.releaseInFlight.get(params.runtimeId);
    if (existingPromise) {
      return existingPromise;
    }

    const work = this.executeReleaseAndVerifyInternal(params, ownedRow.endpoint ?? params.endpoint).finally(
      () => {
        if (this.releaseInFlight.get(params.runtimeId) === work) {
          this.releaseInFlight.delete(params.runtimeId);
        }
      },
    );
    this.releaseInFlight.set(params.runtimeId, work);
    return work;
  }

  private async executeReleaseAndVerifyInternal(
    params: {
      executablePath?: string;
      runtimeId: string;
      projectId: string;
      jobId: string;
      stepId: string;
      attemptId: string;
      sessionName: string;
      endpoint: string | null;
      hardware: string;
      usageBefore?: ColabParsedUsage | null;
      reason: string;
    },
    knownEndpoint: string | null,
  ): Promise<ColabReleaseEvidenceView> {
    const startIso = this.clock().toISOString();
    this.runtimeLedger.recordPhaseEvent({
      runtimeId: params.runtimeId,
      jobId: params.jobId,
      stepId: params.stepId,
      attemptId: params.attemptId,
      phase: "release_verify",
      status: "running",
      summary: `正在停止自建实例 [${params.sessionName}] 并向后端 sessions 核实释放…`,
      nowIso: startIso,
    });

    let executablePath = params.executablePath;
    if (!executablePath) {
      const located = await this.runner.locate();
      if (located.found) {
        executablePath = located.executablePath;
      }
    }

    if (!executablePath) {
      const noCliEvidence: ColabReleaseEvidenceView = {
        verified: false,
        status: "release_pending",
        verifiedAt: null,
        runtimeId: params.runtimeId,
        sessionName: params.sessionName,
        endpoint: knownEndpoint,
        hardware: params.hardware,
        stopExitCode: null,
        stopTimedOut: false,
        remainingBackendSessionsCount: null,
        unrelatedSessionsPreservedCount: null,
        usageBeforeCu: params.usageBefore?.totalCu ?? null,
        usageAfterCu: null,
        usageAfterBurnRateCuPerHour: null,
        summary: `无法定位本机 Colab CLI 执行停机回收，自建实例 [${params.sessionName}] 进入待释放核实（RELEASE_PENDING）。`,
        officialManageUrl: COLAB_OFFICIAL_URL,
        manualVerifySteps: buildDefaultManualVerifySteps(params.sessionName, knownEndpoint),
      };
      this.runtimeLedger.recordReleasePending({
        runtimeId: params.runtimeId,
        evidence: noCliEvidence,
        errorMessage: noCliEvidence.summary,
        nowIso: this.clock().toISOString(),
      });
      return noCliEvidence;
    }

    // 1. Issue explicit `colab stop -s <hub-session-name>` ONLY (no AbortSignal so cancel never aborts teardown!)
    const safeSession = validateHubColabSessionName(params.sessionName);
    const stopRes = await this.execControlled(
      executablePath,
      ["stop", "-s", safeSession],
      this.stopTimeoutMs,
    );

    // 2. ALWAYS query backend `colab sessions` AND best-effort `colab usage` AFTER `stop`!
    const [sessionsRes, usageAfterRes] = await Promise.all([
      this.execControlled(executablePath, ["sessions"], this.controlTimeoutMs),
      this.execControlled(executablePath, ["usage"], this.controlTimeoutMs),
    ]);

    let usageAfter: ColabParsedUsage | null = null;
    if (!usageAfterRes.timedOut && usageAfterRes.exitCode === 0) {
      const parsedAfter = parseColabUsageOutput(usageAfterRes.stdout);
      if (parsedAfter.ok) {
        usageAfter = parsedAfter.data;
      }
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
          // VERIFIED RELEASED! Target runtime is definitively gone from backend active sessions!
          const unrelatedCount = parsedSessions.data.length;
          const summary = `后端 sessions 已于 ${verifiedIso} 证实自建实例 [${safeSession}]${
            knownEndpoint ? `（${knownEndpoint}）` : ""
          } 已彻底释放（不在活动列表中）；后端其余 ${unrelatedCount} 个无关实例完全保持原状${
            usageAfter !== null
              ? `；释放后余额 ${usageAfter.totalCu.toFixed(2)} CU、速率 ${usageAfter.burnRateCuPerHour.toFixed(2)} CU/h`
              : ""
          }。`;
          const evidence: ColabReleaseEvidenceView = {
            verified: true,
            status: "released_verified",
            verifiedAt: verifiedIso,
            runtimeId: params.runtimeId,
            sessionName: safeSession,
            endpoint: knownEndpoint,
            hardware: params.hardware,
            stopExitCode: stopRes.exitCode,
            stopTimedOut: stopRes.timedOut,
            remainingBackendSessionsCount: parsedSessions.data.length,
            unrelatedSessionsPreservedCount: unrelatedCount,
            usageBeforeCu: params.usageBefore?.totalCu ?? null,
            usageAfterCu: usageAfter?.totalCu ?? null,
            usageAfterBurnRateCuPerHour: usageAfter?.burnRateCuPerHour ?? null,
            summary,
            officialManageUrl: COLAB_OFFICIAL_URL,
            manualVerifySteps: [],
          };
          this.runtimeLedger.recordReleaseVerified({
            runtimeId: params.runtimeId,
            evidence,
            nowIso: verifiedIso,
          });
          this.runtimeLedger.recordPhaseEvent({
            runtimeId: params.runtimeId,
            jobId: params.jobId,
            stepId: params.stepId,
            attemptId: params.attemptId,
            phase: "release_verify",
            status: "completed",
            summary,
            nowIso: verifiedIso,
          });
          return evidence;
        }

        // Target is STILL ALIVE on backend after stop -> RELEASE_PENDING!
        const aliveSummary = `停机未获后端证实（RELEASE_PENDING）：执行 stop${
          stopRes.timedOut ? " 超时" : `（退出码 ${stopRes.exitCode ?? "unknown"}）`
        } 后，后端 sessions 仍显示自建实例 [${safeSession}]（${stillAlive.endpoint} · ${stillAlive.hardware}）处于活动状态！消耗速率未归零，严禁标记任务已完成。`;
        const pendingEvidence: ColabReleaseEvidenceView = {
          verified: false,
          status: "release_pending",
          verifiedAt: null,
          runtimeId: params.runtimeId,
          sessionName: safeSession,
          endpoint: stillAlive.endpoint,
          hardware: params.hardware,
          stopExitCode: stopRes.exitCode,
          stopTimedOut: stopRes.timedOut,
          remainingBackendSessionsCount: parsedSessions.data.length,
          unrelatedSessionsPreservedCount: Math.max(0, parsedSessions.data.length - 1),
          usageBeforeCu: params.usageBefore?.totalCu ?? null,
          usageAfterCu: usageAfter?.totalCu ?? null,
          usageAfterBurnRateCuPerHour: usageAfter?.burnRateCuPerHour ?? null,
          summary: aliveSummary,
          officialManageUrl: COLAB_OFFICIAL_URL,
          manualVerifySteps: buildDefaultManualVerifySteps(safeSession, stillAlive.endpoint),
        };
        this.runtimeLedger.recordReleasePending({
          runtimeId: params.runtimeId,
          evidence: pendingEvidence,
          errorMessage: aliveSummary,
          nowIso: verifiedIso,
        });
        this.runtimeLedger.recordPhaseEvent({
          runtimeId: params.runtimeId,
          jobId: params.jobId,
          stepId: params.stepId,
          attemptId: params.attemptId,
          phase: "release_verify",
          status: "warning",
          summary: aliveSummary,
          nowIso: verifiedIso,
        });
        return pendingEvidence;
      }
    }

    // `sessions` failed, timed out, or unparseable -> CANNOT confirm release -> RELEASE_PENDING!
    const unconfirmedSummary = `停机后后端 sessions 核实失败（RELEASE_PENDING）：stop ${
      stopRes.timedOut ? "超时" : `退出码 ${stopRes.exitCode ?? "unknown"}`
    }，且随后后端 sessions ${
      sessionsRes.timedOut ? "超时" : `退出码 ${sessionsRes.exitCode ?? "unknown"}/格式异常`
    }，无法确认自建实例 [${safeSession}] 是否已释放！消耗速率未证实归零，严禁标记任务已完成。`;
    const unconfirmedEvidence: ColabReleaseEvidenceView = {
      verified: false,
      status: "release_pending",
      verifiedAt: null,
      runtimeId: params.runtimeId,
      sessionName: safeSession,
      endpoint: knownEndpoint,
      hardware: params.hardware,
      stopExitCode: stopRes.exitCode,
      stopTimedOut: stopRes.timedOut,
      remainingBackendSessionsCount: null,
      unrelatedSessionsPreservedCount: null,
      usageBeforeCu: params.usageBefore?.totalCu ?? null,
      usageAfterCu: usageAfter?.totalCu ?? null,
      usageAfterBurnRateCuPerHour: usageAfter?.burnRateCuPerHour ?? null,
      summary: unconfirmedSummary,
      officialManageUrl: COLAB_OFFICIAL_URL,
      manualVerifySteps: buildDefaultManualVerifySteps(safeSession, knownEndpoint),
    };
    this.runtimeLedger.recordReleasePending({
      runtimeId: params.runtimeId,
      evidence: unconfirmedEvidence,
      errorMessage: unconfirmedSummary,
      nowIso: verifiedIso,
    });
    this.runtimeLedger.recordPhaseEvent({
      runtimeId: params.runtimeId,
      jobId: params.jobId,
      stepId: params.stepId,
      attemptId: params.attemptId,
      phase: "release_verify",
      status: "warning",
      summary: unconfirmedSummary,
      nowIso: verifiedIso,
    });
    return unconfirmedEvidence;
  }

  private computeColabSettlement(params: {
    reservedCosts: StepExecutionContext["reservedCosts"];
    elapsedMinutes: number;
    rateUpperBound: number;
    usageBefore: ColabParsedUsage;
    releaseEvidence: ColabReleaseEvidenceView;
  }): {
    actualCosts: StepActualCostItem[];
    settlementSource: "platform_verified" | "estimated";
    externalBalanceNote: string | null;
    settledCuMinor: number | null;
  } {
    const reservedCu =
      params.reservedCosts.find((c) => c.platform === "colab" && c.unitKey === "cu")?.minorUnits ?? 0;
    const hasUnrelatedActive =
      params.usageBefore.activeAssignmentsCount > 0 ||
      (params.releaseEvidence.unrelatedSessionsPreservedCount ?? 0) > 0;

    let settledCuMinor: number;
    let settlementSource: "platform_verified" | "estimated";
    let externalBalanceNote: string | null = null;

    if (
      params.releaseEvidence.usageBeforeCu !== null &&
      params.releaseEvidence.usageAfterCu !== null
    ) {
      const deltaCu = params.releaseEvidence.usageBeforeCu - params.releaseEvidence.usageAfterCu;
      const deltaMinor = Math.max(0, Math.round(deltaCu * 100));
      if (!hasUnrelatedActive && deltaMinor > 0 && deltaMinor <= reservedCu) {
        settledCuMinor = deltaMinor;
        settlementSource = "platform_verified";
      } else {
        // Unrelated concurrent sessions or delayed billing -> conservative elapsed/upper-bound estimate
        const conservativeElapsedCu = Math.ceil(
          (toEstimateMinorCeil(params.rateUpperBound, UNIT_SCALES.colabCu) *
            params.elapsedMinutes) /
            60,
        );
        settledCuMinor = Math.min(reservedCu, Math.max(1, conservativeElapsedCu));
        settlementSource = "estimated";
        if (hasUnrelatedActive && deltaMinor > settledCuMinor) {
          externalBalanceNote = `账户在本次任务期间存在其他无关活动实例（共观测到账户总余额变动 ${(
            deltaMinor / 100
          ).toFixed(2)} CU），已按隔离规则仅对本任务采用保守估算，未将外部实例消耗归因给本任务。`;
        }
      }
    } else {
      const conservativeElapsedCu = Math.ceil(
        (toEstimateMinorCeil(params.rateUpperBound, UNIT_SCALES.colabCu) * params.elapsedMinutes) /
          60,
      );
      settledCuMinor = Math.min(reservedCu, Math.max(1, conservativeElapsedCu));
      settlementSource = "estimated";
    }

    const actualCosts: StepActualCostItem[] = params.reservedCosts.map((c) => {
      if (c.unitKey === "cu") {
        return {
          platform: "colab",
          unitKey: "cu",
          actualMinor: settledCuMinor,
          basis:
            settlementSource === "platform_verified"
              ? "actual_verified"
              : "estimated_conservative_settle",
        };
      }
      if (c.unitKey === "duration_minutes") {
        return {
          platform: "colab",
          unitKey: "duration_minutes",
          actualMinor: params.elapsedMinutes,
          basis: "actual_verified",
        };
      }
      return {
        platform: c.platform,
        unitKey: c.unitKey,
        actualMinor: c.minorUnits,
        basis: "actual_verified",
      };
    });

    return { actualCosts, settlementSource, externalBalanceNote, settledCuMinor };
  }

  async cancelStep(ctx: StepCancelContext): Promise<StepCancelResult> {
    // 1. Abort active CLI subprocess immediately
    const activeCtrl = this.activeExecControllers.get(ctx.attemptId);
    if (activeCtrl && !activeCtrl.signal.aborted) {
      activeCtrl.abort({ kind: "cancelled", reason: ctx.reason });
    }

    // 2. Locate Hub-owned runtime for this attempt and run single-flight `stop` + `sessions` verification!
    const ownedRow = this.runtimeLedger.getByAttemptId(ctx.attemptId);
    if (!ownedRow || ownedRow.status === "not_created") {
      return {
        attempted: true,
        cancellable: true,
        confirmed: true,
        possibleCharge: false,
        message: `步骤「${ctx.step.title}」在创建云端实例前已中止，无活动自建实例需要释放。`,
      };
    }

    const evidence = await this.releaseOwnedRuntimeAndVerify({
      runtimeId: ownedRow.runtime_id,
      projectId: ctx.projectId,
      jobId: ctx.jobId,
      stepId: ctx.stepId,
      attemptId: ctx.attemptId,
      sessionName: ownedRow.session_name,
      endpoint: ownedRow.endpoint,
      hardware: ownedRow.hardware,
      reason: `用户/Agent 取消任务触发强制回收：${ctx.reason}`,
    });

    if (evidence.verified) {
      const actualCosts: StepActualCostItem[] = ctx.reservedCosts.map((c) => ({
        platform: c.platform,
        unitKey: c.unitKey,
        actualMinor:
          c.unitKey === "cu"
            ? Math.max(1, Math.round((c.minorUnits ?? 0) * 0.25))
            : c.unitKey === "duration_minutes"
              ? 1
              : c.minorUnits,
        basis: "estimated_conservative_settle",
      }));
      return {
        attempted: true,
        cancellable: true,
        confirmed: true,
        possibleCharge: true,
        actualCosts,
        message: `已取消 Colab 步骤「${ctx.step.title}」并经后端 sessions 核实自建实例 [${ownedRow.session_name}] 释放。${evidence.summary}`,
      };
    }

    return {
      attempted: true,
      cancellable: true,
      confirmed: false,
      possibleCharge: true,
      message: `[RELEASE_PENDING] 取消步骤「${ctx.step.title}」时停机尚未获后端 sessions 证实：${evidence.summary}`,
    };
  }

  async stopRuntime(ctx: RuntimeStopContext): Promise<RuntimeStopResult> {
    // 1. Abort active CLI subprocess if running
    const activeCtrl = this.activeExecControllers.get(ctx.attemptId);
    if (activeCtrl && !activeCtrl.signal.aborted) {
      activeCtrl.abort({ kind: "early_stopped", reason: ctx.reason });
    }

    // 2. Strict ownership verification + single-flight `stop` + `sessions` verification
    const ownedRow = this.runtimeLedger.isHubOwnedForJob({
      runtimeId: ctx.runtimeId,
      projectId: ctx.projectId,
      jobId: ctx.jobId,
      sessionName: ctx.sessionName,
    });

    if (!ownedRow) {
      this.stats.unrelatedStopAttempts += 1;
      return {
        confirmed: false,
        possibleCharge: false,
        message: `已硬性拒绝停机：实例 ${ctx.runtimeId}（[${ctx.sessionName}]）不在当前项目的 Hub 自建运行时台账（colab_owned_runtimes）中，严禁误停无关或归属未知实例。`,
      };
    }

    const evidence = await this.releaseOwnedRuntimeAndVerify({
      runtimeId: ownedRow.runtime_id,
      projectId: ctx.projectId,
      jobId: ctx.jobId,
      stepId: ctx.stepId,
      attemptId: ctx.attemptId,
      sessionName: ownedRow.session_name,
      endpoint: ownedRow.endpoint,
      hardware: ownedRow.hardware,
      reason: ctx.reason,
    });

    return {
      confirmed: evidence.verified,
      possibleCharge: !evidence.verified,
      stoppedAt: evidence.verifiedAt ?? undefined,
      message: evidence.summary,
    };
  }

  async lookupRemoteAttempt(ctx: RemoteAttemptLookupContext): Promise<RemoteAttemptLookupResult> {
    const ownedRow =
      this.runtimeLedger.getByAttemptId(ctx.attemptId) ??
      this.runtimeLedger.getByJobAndStep(ctx.jobId, ctx.stepId);

    if (!ownedRow) {
      return {
        state: "unknown",
        remoteTaskId: ctx.remoteRef,
        note: "未在本地 colab_owned_runtimes 台账中找到该尝试记录，请前往 Colab 官方管理页核查。",
      };
    }

    const located = await this.runner.locate();
    if (!located.found) {
      return {
        state: "unknown",
        remoteTaskId: ownedRow.endpoint ?? ownedRow.session_name,
        note: "未检测到本机 Colab CLI，无法向后端 sessions 核对自建实例状态。",
      };
    }

    const sessionsRes = await this.execControlled(
      located.executablePath,
      ["sessions"],
      this.controlTimeoutMs,
    );
    if (sessionsRes.timedOut || sessionsRes.exitCode !== 0) {
      return {
        state: "unknown",
        remoteTaskId: ownedRow.endpoint ?? ownedRow.session_name,
        note: "对账期间查询后端 colab sessions 超时或失败，继续保持待对账/待释放告警（绝不重复创建实例）。",
      };
    }

    const parsedSessions = parseColabSessionsOutput(sessionsRes.stdout);
    if (!parsedSessions.ok) {
      return {
        state: "unknown",
        remoteTaskId: ownedRow.endpoint ?? ownedRow.session_name,
        note: `对账期间解析 colab sessions 失败：${parsedSessions.reason}`,
      };
    }

    const matched = parsedSessions.data.find(
      (s) =>
        s.sessionName === ownedRow.session_name ||
        (ownedRow.endpoint !== null && s.endpoint === ownedRow.endpoint),
    );

    if (matched) {
      // If runtime was in release_pending, retry controlled `stop` + `sessions` verification!
      if (ownedRow.status === "release_pending") {
        const retryEvidence = await this.releaseOwnedRuntimeAndVerify({
          executablePath: located.executablePath,
          runtimeId: ownedRow.runtime_id,
          projectId: ctx.projectId,
          jobId: ctx.jobId,
          stepId: ctx.stepId,
          attemptId: ctx.attemptId,
          sessionName: ownedRow.session_name,
          endpoint: matched.endpoint,
          hardware: ownedRow.hardware,
          reason: "对账核查发现待释放自建实例仍存活，重试受控停机并核实释放",
        });

        if (!retryEvidence.verified) {
          return {
            state: "unknown",
            remoteTaskId: matched.endpoint,
            note: `[RELEASE_PENDING] ${retryEvidence.summary}`,
          };
        }
        // Now verified released! Fall through to build recovered outcome below.
      } else {
        // Instance is actively running (e.g. after `new` timeout + restart) -> NEVER double-create!
        this.runtimeLedger.bindRuntimeEndpoint({
          runtimeId: ownedRow.runtime_id,
          endpoint: matched.endpoint,
          status: "active",
          nowIso: this.clock().toISOString(),
        });
        return {
          state: "found_running",
          remoteTaskId: matched.endpoint,
          note: `后端 sessions 查重找回原自建实例 [${ownedRow.session_name}]（${matched.endpoint}）仍在运行中，未重复创建第二台实例。`,
        };
      }
    }

    // Backend sessions explicitly shows this runtime is NOT present!
    const nowIso = this.clock().toISOString();
    if (ownedRow.exec_count === 0 && ownedRow.status === "creating") {
      this.runtimeLedger.recordNotCreated({
        runtimeId: ownedRow.runtime_id,
        reason: "对账查询后端 sessions 证实原自建实例从未创建，可安全退回预留并重试。",
        nowIso,
      });
      return {
        state: "confirmed_not_submitted",
        note: `后端 sessions 已核实自建会话 [${ownedRow.session_name}] 未创建任何实例，可安全退回预留。`,
      };
    }

    // Runtime previously ran and is now confirmed absent from backend sessions (e.g. user manually stopped it on Colab web UI!)
    const verifiedEvidence: ColabReleaseEvidenceView = {
      verified: true,
      status: "released_verified",
      verifiedAt: nowIso,
      runtimeId: ownedRow.runtime_id,
      sessionName: ownedRow.session_name,
      endpoint: ownedRow.endpoint,
      hardware: ownedRow.hardware,
      stopExitCode: 0,
      stopTimedOut: false,
      remainingBackendSessionsCount: parsedSessions.data.length,
      unrelatedSessionsPreservedCount: parsedSessions.data.length,
      usageBeforeCu: this.runtimeLedger.getReleaseEvidence(ownedRow)?.usageBeforeCu ?? null,
      usageAfterCu: null,
      usageAfterBurnRateCuPerHour: null,
      summary: `对账查询后端 sessions 已于 ${nowIso} 证实自建实例 [${ownedRow.session_name}]${
        ownedRow.endpoint ? `（${ownedRow.endpoint}）` : ""
      } 已从活动列表中消失（无关实例 ${parsedSessions.data.length} 个保持原状），待释放告警已解除。`,
      officialManageUrl: COLAB_OFFICIAL_URL,
      manualVerifySteps: [],
    };
    this.runtimeLedger.recordReleaseVerified({
      runtimeId: ownedRow.runtime_id,
      evidence: verifiedEvidence,
      nowIso,
    });
    this.runtimeLedger.recordPhaseEvent({
      runtimeId: ownedRow.runtime_id,
      jobId: ctx.jobId,
      stepId: ctx.stepId,
      attemptId: ctx.attemptId,
      phase: "release_verify",
      status: "completed",
      summary: verifiedEvidence.summary,
      nowIso,
    });

    // Also update job_runtimes to stopped_scheduled so UI immediately clears release_pending!
    this.db.runInTransaction((tx) => {
      tx.prepare(
        `UPDATE job_runtimes
         SET status = 'stopped_scheduled',
             stop_confirmed = 1,
             stopped_at = COALESCE(stopped_at, ?),
             stop_reason = ?,
             control_version = control_version + 1,
             updated_at = ?
         WHERE runtime_id = ?`,
      ).run(nowIso, verifiedEvidence.summary, nowIso, ownedRow.runtime_id);
      this.db.bumpStateVersionInTx();
    });

    // Recover any staged artifacts (ZERO script re-execution!)
    const outputs = this.runtimeLedger.getRemoteOutputs(ownedRow);
    const recoveredArtifacts: SimulatedArtifactDraft[] = [];
    for (const outItem of outputs) {
      const staged = this.readStagedOutputBytes(outItem);
      if (staged) {
        const sha = sha256Bytes(staged);
        recoveredArtifacts.push({
          kind: outItem.kind,
          title: outItem.title,
          relativePath: outItem.relativePath,
          mimeType: outItem.mimeType,
          sizeBytes: staged.byteLength,
          sha256: sha,
          verificationStatus: "verified",
          verificationNote: `对账核实自建实例已释放并保留原校验产物（SHA-256 ${sha.slice(0, 12)}…，脚本未重跑）。`,
          remoteRef: ownedRow.endpoint ?? ownedRow.session_name,
          remoteArtifactRef: outItem.remoteArtifactRef,
          contentBytes: staged,
          isSimulated: false,
        });
      }
    }

    const actualCosts: StepActualCostItem[] = ctx.reservedCosts.map((c) => ({
      platform: c.platform,
      unitKey: c.unitKey,
      actualMinor: c.minorUnits,
      basis: "estimated_conservative_settle",
    }));

    return {
      state: "found_succeeded",
      remoteTaskId: ownedRow.endpoint ?? ownedRow.session_name,
      settlementSource: "estimated",
      actualCosts,
      artifacts: recoveredArtifacts,
      note: verifiedEvidence.summary,
    };
  }

  /**
   * Re-downloads or restores the original Colab short-job output file WITHOUT EVER re-running `colab exec`!
   */
  async downloadRemoteArtifact(
    ctx: RemoteArtifactDownloadContext,
  ): Promise<RemoteArtifactDownloadResult> {
    this.stats.redownloadCalls += 1;

    const ownedRow =
      this.runtimeLedger.getByAttemptId(ctx.attemptId) ??
      this.runtimeLedger.getByJobAndStep(ctx.jobId, ctx.stepId);
    if (!ownedRow) {
      return {
        ok: false,
        code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        reason: "未找到对应的 Colab 自建运行时与远端输出清单，无法补下载（拒绝重跑脚本）。",
        nextAction: "请核对任务记录，绝不通过重新执行脚本替代补下载。",
      };
    }

    const outputs = this.runtimeLedger.getRemoteOutputs(ownedRow);
    const matched = outputs.find(
      (o) => o.remoteArtifactRef === ctx.remoteArtifactRef || o.relativePath === ctx.relativePath,
    );

    // 1. Prefer verified local staging copy captured right after `exec` (zero re-exec, works even after VM stop!)
    if (matched) {
      const stagedBytes = this.readStagedOutputBytes(matched);
      if (stagedBytes && stagedBytes.byteLength > 0) {
        const sha = sha256Bytes(stagedBytes);
        if (!ctx.expectedSha256 || sha === ctx.expectedSha256) {
          return {
            ok: true,
            contentBytes: stagedBytes,
            expectedSizeBytes: stagedBytes.byteLength,
            expectedSha256: sha,
            artifactWriteFailure: ctx.simulation?.artifactWriteFailure ?? "none",
            note: `已从原短任务已校验远端拉取缓存补取原始产物（${ctx.remoteArtifactRef}，脚本执行次数恒为 ${ownedRow.exec_count}，未重跑 exec）。`,
          };
        }
      }
    }

    // 2. Fallback: if runtime is still active on backend, invoke `colab download` ONLY (NEVER `colab exec`!)
    if (matched && ownedRow.status === "active") {
      const located = await this.runner.locate();
      if (located.found) {
        const stagingJobDir = path.join(this.stagingRootDir, ctx.jobId, ctx.stepId);
        fs.mkdirSync(stagingJobDir, { recursive: true });
        const tempPart = path.join(
          stagingJobDir,
          `${matched.localFileName}.redl.${crypto.randomBytes(4).toString("hex")}.part`,
        );
        try {
          const dlRes = await this.execControlled(
            located.executablePath,
            ["download", "-s", ownedRow.session_name, matched.remotePath, tempPart],
            this.transferTimeoutMs,
          );
          if (!dlRes.timedOut && dlRes.exitCode === 0 && fs.existsSync(tempPart)) {
            const bytes = fs.readFileSync(tempPart);
            const sha = sha256Bytes(bytes);
            if (bytes.byteLength > 0 && (!ctx.expectedSha256 || sha === ctx.expectedSha256)) {
              const finalStage = path.join(stagingJobDir, matched.localFileName);
              fs.renameSync(tempPart, finalStage);
              matched.stagingFilePath = finalStage;
              this.memoryStagingBytes.set(matched.remoteArtifactRef, bytes);
              this.runtimeLedger.updateRemoteOutputs(
                ownedRow.runtime_id,
                outputs,
                this.clock().toISOString(),
              );
              return {
                ok: true,
                contentBytes: bytes,
                expectedSizeBytes: bytes.byteLength,
                expectedSha256: sha,
                artifactWriteFailure: ctx.simulation?.artifactWriteFailure ?? "none",
                note: `已通过 colab download 重新拉取原远端输出 ${matched.remotePath}（未重新执行 exec）。`,
              };
            }
          }
        } finally {
          if (fs.existsSync(tempPart)) {
            try {
              fs.unlinkSync(tempPart);
            } catch {
              // Ignore
            }
          }
        }
      }
    }

    return {
      ok: false,
      code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
      reason: `未能补取原远端输出 ${ctx.remoteArtifactRef}（已拒绝重跑脚本替代下载）。`,
      nextAction: "请确认原始产物或缓存可用，禁止用重新执行脚本冒充补下载。",
    };
  }

  private readStagedOutputBytes(outItem: ColabRemoteOutputRecord): Uint8Array | null {
    const inMem = this.memoryStagingBytes.get(outItem.remoteArtifactRef);
    if (inMem && inMem.byteLength > 0) {
      return inMem;
    }
    if (outItem.stagingFilePath && fs.existsSync(outItem.stagingFilePath)) {
      try {
        return fs.readFileSync(outItem.stagingFilePath);
      } catch {
        return null;
      }
    }
    return null;
  }
}
