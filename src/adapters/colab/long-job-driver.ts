import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_COLAB_MIN_RECLAIM_MARGIN_MINUTES,
  UNIT_SCALES,
  isColabLongJobStep,
  isSensitiveFilePath,
  resolveAndValidateAttachmentFile,
  toEstimateMinorCeil,
  type PlanStepInput,
  type PolicyEngine,
} from "../../policy/index.js";
import {
  COLAB_TRAINING_REPORT_KIND_LABELS,
  HUB_ERROR_CODES,
  sanitizeDisplayText,
  type ColabCheckpointView,
  type ColabHardware,
  type ColabLongJobStopReason,
  type ColabReleaseEvidenceView,
  type ColabTemplateKind,
  type ColabTrainingReportKind,
  type SupervisionStatusSummary,
} from "../../shared/index.js";
import type { HubDatabase } from "../../storage/index.js";
import { resolveSupervisionConfigFromEnv } from "../../worker/control.js";
import { materializeArtifactAtomically } from "../../worker/reconcile.js";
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
  StepSimulationOverride,
} from "../../worker/types.js";
import { COLAB_OFFICIAL_URL } from "./adapter.js";
import {
  buildColabLongJobDeliveryReport,
  inspectAndCommitDownloadedCheckpoint,
  sha256Buffer,
  validateColabTemplateFile,
} from "./checkpoint-inspector.js";
import { ProcessColabExecRunner } from "./exec-runner.js";
// V10 (#30)
import type { ColabStandaloneRuntimeDriver } from "./standalone-runtime.js";
// V12 (#32)
import { isColabReuseStep, type ColabRuntimeReuseDriver } from "./runtime-reuse.js";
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
  type StoredColabLongJobMonitorRow,
} from "./runtime-ledger.js";
import { ColabStartEligibilityEvaluator } from "./start-eligibility.js";
import {
  ColabShortJobDriver,
  derivePolicyBindableAccountAlias,
  isColabAccountAliasConsistent,
} from "./short-job-driver.js";
import type {
  ColabAuthMode,
  ColabCliExecResult,
  ColabCliRunner,
  ColabParsedUsage,
} from "./types.js";

const DEFAULT_CONTROL_TIMEOUT_MS = 15_000;
const DEFAULT_PROVISION_TIMEOUT_MS = 60_000;
const DEFAULT_TRANSFER_TIMEOUT_MS = 30_000;
const DEFAULT_STOP_TIMEOUT_MS = 20_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 2_500;
const DEFAULT_GRACEFUL_SAVE_WINDOW_MS = 10_000;
const DEFAULT_BOUNDED_DOWNLOAD_WINDOW_MS = 20_000;
const DEFAULT_MAX_HEARTBEAT_RETRIES = 3;
const DEFAULT_MAX_DOWNLOAD_RETRIES = 2;

const ENDPOINT_FROM_NEW_RE = /\b(m-s-[A-Za-z0-9_-]{3,64})\b/;
const PROGRESS_MARKER_PREFIX = "AIHUB_PROGRESS_JSON:";
const CHECKPOINT_MARKER_PREFIX = "AIHUB_CHECKPOINT_JSON:";
const LOG_MARKER_PREFIX = "AIHUB_LOG:";

export interface ColabLongJobDriverStats {
  whoamiCalls: number;
  usageCalls: number;
  sessionsCalls: number;
  statusCalls: number;
  newCalls: number;
  uploadCalls: number;
  execCalls: number;
  downloadCalls: number;
  stopCalls: number;
  stoppedSessionNames: string[];
  unrelatedStopAttempts: number;
  timeoutDedupReuses: number;
  proactiveTimeStops: number;
  proactiveCuStops: number;
  gracefulSaveFlagsUploaded: number;
  checkpointsDownloaded: number;
  checkpointsFailed: number;
  boundedDownloadTeardowns: number;
  clockJumpWakeChecks: number;
  heartbeatReconnects: number;
  heartbeatLossTeardowns: number;
  restartReconcileChecks: number;
  manualEarlyStops: number;
}

export interface ColabLongJobDriverOptions {
  db: HubDatabase;
  policyEngine: PolicyEngine;
  runtimeLedger: ColabRuntimeLedger;
  eligibilityEvaluator?: ColabStartEligibilityEvaluator | null;
  runner?: ColabCliRunner;
  authMode?: ColabAuthMode;
  configPath?: string;
  stagingRootDir?: string;
  targetPlatform?: NodeJS.Platform;
  getSupervisionStatus?: () => SupervisionStatusSummary;
  controlTimeoutMs?: number;
  provisionTimeoutMs?: number;
  transferTimeoutMs?: number;
  stopTimeoutMs?: number;
  heartbeatIntervalMs?: number;
  gracefulSaveWindowMs?: number;
  boundedDownloadWindowMs?: number;
  maxHeartbeatRetries?: number;
  maxDownloadRetries?: number;
  sleepJumpThresholdMs?: number;
  clock?: () => Date;
}

interface ParsedCheckpointMarker {
  remotePath: string;
  fileName: string;
  epoch: number | null;
  trainStep: number | null;
  sha256: string | null;
  sizeBytes: number | null;
  isFinal: boolean;
}

interface ParsedProgressMarker {
  epoch?: number;
  totalEpochs?: number;
  trainStep?: number;
  progressPercent?: number;
  stage?: string;
  loss?: number;
  unsavedNote?: string;
}

interface ActiveLongJobContext {
  attemptId: string;
  runtimeId: string;
  jobId: string;
  stepId: string;
  projectId: string;
  sessionName: string;
  endpoint: string | null;
  hardware: ColabHardware;
  executablePath: string;
  outputDir: string;
  templateKind: ColabTemplateKind;
  templateLabel: string;
  templateSha256: string;
  jobMode: "long_smoke_trial" | "long_full_training";
  startedMs: number;
  startedAt: string;
  stopDeadlineMs: number;
  stopDeadlineAt: string;
  proactiveStopMs: number;
  proactiveStopAt: string;
  provisionMarginMinutes: number;
  downloadMarginMinutes: number;
  reclaimMarginMinutes: number;
  reservedCuMinor: number;
  rateUpperBound: number;
  usageBefore: ColabParsedUsage;
  abortController: AbortController;
  pendingCheckpoints: ParsedCheckpointMarker[];
  processedRemotePaths: Set<string>;
  archivedCheckpointArtifacts: SimulatedArtifactDraft[];
  currentEpoch: number;
  totalEpochs: number | null;
  currentTrainStep: number;
  progressPercent: number;
  currentStage: string;
  latestLogSummary: string;
  recentLogs: string[];
  estimatedRemainingCuMinor: number;
  lastHeartbeatAt: string | null;
  heartbeatMissedCount: number;
  clockJumpDetected: boolean;
  downloadFailureBoundedTeardown: boolean;
  optionalDriveArchiveSkipped: boolean;
  pausePreservesSupervisionNote: string | null;
  unsavedProgressSummary: string;
  stopTriggerReason: ColabLongJobStopReason | null;
  proactiveStopInitiated: boolean;
  manualEarlyStopRequested: boolean;
  jobCancelRequested: boolean;
  simulatedWriteFailure?: "none" | "disk_full" | "corrupt_hash" | "corrupt_length" | "write_error";
  execDone: boolean;
  execPromise: Promise<ColabCliExecResult> | null;
  drainCheckpoints: (reasonLabel: string) => Promise<void>;
}

function normalizeRelativeDir(raw: string): string {
  return raw.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "") || "AIHub/outputs";
}

function buildLongJobSessionName(jobId: string, stepId: string, attemptNo: number): string {
  const clean = (s: string, maxLen: number): string =>
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, maxLen) || "x";
  const jobPart = clean(jobId.replace(/^job_/, ""), 10);
  const stepPart = clean(stepId, 12);
  const candidate = `aihub-lj-${jobPart}-${stepPart}-a${attemptNo}`.slice(0, 48).replace(/-+$/, "");
  return validateHubColabSessionName(candidate);
}

function parseProgressMarker(line: string): ParsedProgressMarker | null {
  const cleaned = stripAnsi(line).trim();
  if (!cleaned.startsWith(PROGRESS_MARKER_PREFIX)) {
    return null;
  }
  try {
    const obj = JSON.parse(cleaned.slice(PROGRESS_MARKER_PREFIX.length).trim()) as Record<
      string,
      unknown
    >;
    return {
      epoch: typeof obj.epoch === "number" && Number.isFinite(obj.epoch) ? obj.epoch : undefined,
      totalEpochs:
        typeof obj.totalEpochs === "number" && Number.isFinite(obj.totalEpochs)
          ? obj.totalEpochs
          : undefined,
      trainStep:
        typeof obj.trainStep === "number" && Number.isFinite(obj.trainStep)
          ? obj.trainStep
          : undefined,
      progressPercent:
        typeof obj.progressPercent === "number" && Number.isFinite(obj.progressPercent)
          ? obj.progressPercent
          : undefined,
      stage: typeof obj.stage === "string" ? sanitizeDisplayText(obj.stage, 120) : undefined,
      loss: typeof obj.loss === "number" && Number.isFinite(obj.loss) ? obj.loss : undefined,
      unsavedNote:
        typeof obj.unsavedNote === "string" ? sanitizeDisplayText(obj.unsavedNote, 180) : undefined,
    };
  } catch {
    return null;
  }
}

function parseCheckpointMarker(line: string): ParsedCheckpointMarker | null {
  const cleaned = stripAnsi(line).trim();
  if (!cleaned.startsWith(CHECKPOINT_MARKER_PREFIX)) {
    return null;
  }
  try {
    const obj = JSON.parse(cleaned.slice(CHECKPOINT_MARKER_PREFIX.length).trim()) as Record<
      string,
      unknown
    >;
    if (typeof obj.remotePath !== "string" || !obj.remotePath.trim().startsWith("/content/")) {
      return null;
    }
    const remotePath = assertSafeColabRemotePath(obj.remotePath.trim());
    const fileName =
      typeof obj.fileName === "string" && obj.fileName.trim()
        ? path.basename(obj.fileName.trim())
        : path.basename(remotePath);
    return {
      remotePath,
      fileName,
      epoch: typeof obj.epoch === "number" && Number.isFinite(obj.epoch) ? obj.epoch : null,
      trainStep:
        typeof obj.trainStep === "number" && Number.isFinite(obj.trainStep) ? obj.trainStep : null,
      sha256:
        typeof obj.sha256 === "string" && /^[0-9a-f]{64}$/i.test(obj.sha256.trim())
          ? obj.sha256.trim().toLowerCase()
          : null,
      sizeBytes:
        typeof obj.sizeBytes === "number" && Number.isInteger(obj.sizeBytes) && obj.sizeBytes > 0
          ? obj.sizeBytes
          : null,
      isFinal: obj.isFinal === true,
    };
  } catch {
    return null;
  }
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, Math.max(0, ms));
    t.unref();
  });
}

export class ColabLongJobDriver implements StepExecutionDriver {
  readonly mode = "real" as const;

  readonly stats: ColabLongJobDriverStats = {
    whoamiCalls: 0,
    usageCalls: 0,
    sessionsCalls: 0,
    statusCalls: 0,
    newCalls: 0,
    uploadCalls: 0,
    execCalls: 0,
    downloadCalls: 0,
    stopCalls: 0,
    stoppedSessionNames: [],
    unrelatedStopAttempts: 0,
    timeoutDedupReuses: 0,
    proactiveTimeStops: 0,
    proactiveCuStops: 0,
    gracefulSaveFlagsUploaded: 0,
    checkpointsDownloaded: 0,
    checkpointsFailed: 0,
    boundedDownloadTeardowns: 0,
    clockJumpWakeChecks: 0,
    heartbeatReconnects: 0,
    heartbeatLossTeardowns: 0,
    restartReconcileChecks: 0,
    manualEarlyStops: 0,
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
  private readonly getSupervisionStatus: () => SupervisionStatusSummary;
  private readonly controlTimeoutMs: number;
  private readonly provisionTimeoutMs: number;
  private readonly transferTimeoutMs: number;
  private readonly stopTimeoutMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly gracefulSaveWindowMs: number;
  private readonly boundedDownloadWindowMs: number;
  private readonly maxHeartbeatRetries: number;
  private readonly maxDownloadRetries: number;
  private readonly sleepJumpThresholdMs: number;
  private readonly clock: () => Date;

  private readonly activeContextsByAttempt = new Map<string, ActiveLongJobContext>();
  private readonly activeContextsByRuntime = new Map<string, ActiveLongJobContext>();
  private readonly releaseInFlight = new Map<string, Promise<ColabReleaseEvidenceView>>();
  private readonly takeoverWatchdogs = new Map<string, NodeJS.Timeout>();
  private readonly memoryStagingBytes = new Map<string, Uint8Array>();

  constructor(options: ColabLongJobDriverOptions) {
    this.db = options.db;
    this.policyEngine = options.policyEngine;
    this.runtimeLedger = options.runtimeLedger;
    this.eligibilityEvaluator = options.eligibilityEvaluator ?? null;
    this.runner = options.runner ?? new ProcessColabExecRunner();
    this.authMode = options.authMode;
    this.configPath = options.configPath;
    this.targetPlatform = options.targetPlatform ?? process.platform;
    this.getSupervisionStatus =
      options.getSupervisionStatus ??
      (() => {
        const cfg = resolveSupervisionConfigFromEnv();
        return {
          reliableSupervisionAvailable: cfg.reliableSupervisionAvailable,
          supervisionReason:
            cfg.supervisionReason ??
            (cfg.reliableSupervisionAvailable
              ? "当前本地任务监管就绪"
              : "当前运行环境缺少可靠的后台监管保证，禁止启动 Colab 长任务。"),
          hostExiting: false,
          longTaskDurationThresholdMinutes: cfg.longTaskDurationThresholdMinutes,
        };
      });
    this.controlTimeoutMs = options.controlTimeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS;
    this.provisionTimeoutMs = options.provisionTimeoutMs ?? DEFAULT_PROVISION_TIMEOUT_MS;
    this.transferTimeoutMs = options.transferTimeoutMs ?? DEFAULT_TRANSFER_TIMEOUT_MS;
    this.stopTimeoutMs = options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.gracefulSaveWindowMs = options.gracefulSaveWindowMs ?? DEFAULT_GRACEFUL_SAVE_WINDOW_MS;
    this.boundedDownloadWindowMs =
      options.boundedDownloadWindowMs ?? DEFAULT_BOUNDED_DOWNLOAD_WINDOW_MS;
    this.maxHeartbeatRetries = options.maxHeartbeatRetries ?? DEFAULT_MAX_HEARTBEAT_RETRIES;
    this.maxDownloadRetries = options.maxDownloadRetries ?? DEFAULT_MAX_DOWNLOAD_RETRIES;
    this.sleepJumpThresholdMs =
      options.sleepJumpThresholdMs ?? Math.max(30_000, this.heartbeatIntervalMs * 5);
    this.clock = options.clock ?? options.policyEngine.getClock();

    if (options.stagingRootDir) {
      this.stagingRootDir = options.stagingRootDir;
    } else if (options.db.dbPath !== ":memory:") {
      this.stagingRootDir = path.join(path.dirname(options.db.dbPath), "colab-long-staging");
    } else {
      this.stagingRootDir = path.join(
        os.tmpdir(),
        `ai-hub-colab-long-staging-${process.pid}-${crypto.randomBytes(4).toString("hex")}`,
      );
    }
  }

  close(): void {
    for (const timer of this.takeoverWatchdogs.values()) {
      clearTimeout(timer);
    }
    this.takeoverWatchdogs.clear();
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
    options?: {
      signal?: AbortSignal;
      onStdoutLine?: (line: string) => void;
      onStderrLine?: (line: string) => void;
    },
  ): Promise<ColabCliExecResult> {
    const fullArgs = this.withGlobalFlags(subcommandArgs);
    const safeArgs = assertControlledColabExecArgs(fullArgs);
    const sub = subcommandArgs[0]?.toLowerCase();
    if (sub === "whoami") this.stats.whoamiCalls += 1;
    else if (sub === "usage") this.stats.usageCalls += 1;
    else if (sub === "sessions") this.stats.sessionsCalls += 1;
    else if (sub === "status") this.stats.statusCalls += 1;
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
    return this.runner.exec(executablePath, safeArgs, {
      timeoutMs,
      signal: options?.signal,
      onStdoutLine: options?.onStdoutLine,
      onStderrLine: options?.onStderrLine,
    });
  }

  async quoteStep(ctx: StepQuoteContext): Promise<StepLiveQuote> {
    if (ctx.step.action === "colab:inspect") {
      return { known: true, note: "Colab 只读检查步骤（0 CU）" };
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
        note: "Colab 长任务缺少保守费率上界（cuRateUpperBound），禁止创建算力实例。",
      };
    }

    const provM = ctx.step.provisionMarginMinutes ?? 1;
    const dlM = ctx.step.downloadMarginMinutes ?? 1;
    const recM = ctx.step.reclaimMarginMinutes ?? DEFAULT_COLAB_MIN_RECLAIM_MARGIN_MINUTES;
    return {
      known: true,
      colabCuPerHourMinor,
      platformVerifiedAvailableMinor,
      note: `Colab 长任务全周期核价：费率上界 ${rateMajor} CU/h（含启动 ${provM}m + 运行 + 下载 ${dlM}m + 回收余量 ${recM}m）${
        platformVerifiedAvailableMinor !== null
          ? ` · 平台实测总 CU ${(platformVerifiedAvailableMinor / 100).toFixed(2)} CU`
          : ""
      }`,
    };
  }

  async executeStep(ctx: StepExecutionContext): Promise<StepExecutionOutcome> {
    const startedMs = this.clock().getTime();
    const startedAt = new Date(startedMs).toISOString();
    const policy = this.policyEngine.getStoredPolicyState(ctx.projectId, new Date(startedMs));
    const reservedCuCost = ctx.reservedCosts.find(
      (c) => c.platform === "colab" && c.unitKey === "cu",
    );
    const reservedCuMinor = reservedCuCost?.minorUnits ?? 0;

    // =========================================================================
    // PHASE 1: STRICT SUPERVISION, HARDWARE, TEMPLATE, ASSETS & BUDGET GATES
    // Zero cloud VMs provisioned (`newCalls === 0`) if ANY gate fails!
    // =========================================================================

    // 1.1 Reliable Supervision Gate
    const sup = this.getSupervisionStatus();
    if (!sup.reliableSupervisionAvailable || sup.hostExiting) {
      return {
        outcome: "failed_before_submit",
        code: HUB_ERROR_CODES.SUPERVISION_UNAVAILABLE,
        reason: `无法可靠监管 Colab 长任务（${sup.supervisionReason}），已拦截开机（创建实例数 = 0）。`,
        nextAction: "仅在可靠后台监管就绪且宿主未退出的环境中允许启动带检查点的长任务。",
      };
    }

    // 1.2 Unified Colab start eligibility gate (0 `colab new` calls!)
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
          "当前不具备普通 Colab 开机资格，已拦截长任务开机（创建实例数 = 0）。",
        nextAction: eligibility.nextAction,
      };
    }

    // 1.3 Reliable-Supervision Hardware Whitelist Gate
    const hardware: ColabHardware | undefined = ctx.step.hardware;
    const allowedHardware = policy.colab.allowedHardware ?? [];
    if (!hardware || !SUPPORTED_COLAB_EXEC_HARDWARE.has(hardware)) {
      return {
        outcome: "failed_before_submit",
        code: HUB_ERROR_CODES.AUTH_REQUIRED,
        reason: `Colab 硬件「${hardware ?? "未指定"}」不在可可靠监管的受支持硬件白名单内（cpu / t4 / l4 / a100 / tpu），已拒绝开机。`,
        nextAction: "请指定受支持且本人已核准的硬件类型。",
      };
    }
    if (allowedHardware.length === 0 || !allowedHardware.includes(hardware)) {
      return {
        outcome: "failed_before_submit",
        code: HUB_ERROR_CODES.AUTH_REQUIRED,
        reason: `Colab 硬件「${hardware}」未在当前项目允许硬件白名单内（允许：${
          allowedHardware.length > 0 ? allowedHardware.join("、") : "未授权"
        }），已拒绝开机。`,
        nextAction: "请切换为已核准硬件或在「预算」页由本人核准。",
      };
    }

    // 1.4 Full-Lifecycle Budget Margin Check (provision + run + download + reclaim)
    const minReclaimMargin =
      policy.colab.minReclaimMarginMinutes ?? DEFAULT_COLAB_MIN_RECLAIM_MARGIN_MINUTES;
    const provisionMarginMinutes = ctx.step.provisionMarginMinutes ?? 1;
    const downloadMarginMinutes = ctx.step.downloadMarginMinutes ?? 1;
    const reclaimMarginMinutes = ctx.step.reclaimMarginMinutes ?? minReclaimMargin;
    const maxDurationMinutes = ctx.step.maxDurationMinutes ?? 0;
    const rateUpperBound = ctx.step.cuRateUpperBound ?? 0;
    const totalLifecycleOverhead =
      provisionMarginMinutes + downloadMarginMinutes + reclaimMarginMinutes;

    if (rateUpperBound <= 0 || maxDurationMinutes <= 0) {
      return {
        outcome: "failed_before_submit",
        code: HUB_ERROR_CODES.COST_UNKNOWN,
        reason: "Colab 长任务缺少保守费率上界（cuRateUpperBound）或最长占用时长（maxDurationMinutes），禁止开机。",
        nextAction: "请提供完整覆盖启动、运行、检查点下载与回收余量的时长与保守费率上界。",
      };
    }

    if (
      reclaimMarginMinutes < minReclaimMargin ||
      maxDurationMinutes <= totalLifecycleOverhead ||
      (ctx.step.scriptTimeoutMinutes !== undefined &&
        ctx.step.scriptTimeoutMinutes + totalLifecycleOverhead > maxDurationMinutes)
    ) {
      return {
        outcome: "failed_before_submit",
        code: HUB_ERROR_CODES.BUDGET_BLOCKED,
        reason: `Colab 长任务全周期预算余量不足：最长占用 ${maxDurationMinutes} 分钟必须严格覆盖启动（${provisionMarginMinutes}m）+ 运行（>0m）+ 检查点下载（${downloadMarginMinutes}m）+ 回收余量（${reclaimMarginMinutes}m ≥ ${minReclaimMargin}m），已拒绝开机。`,
        nextAction: `请将 maxDurationMinutes 提高至大于 ${totalLifecycleOverhead} 分钟并确认 CU 预算充足。`,
      };
    }

    // 1.5 Upstream / Dataset Assets 100% Ready & Readable Gate (NEVER open VM before assets ready!)
    const rawInputs = ctx.step.inputs ?? [];
    if (
      ctx.step.requiredInputsCount !== undefined &&
      rawInputs.length < ctx.step.requiredInputsCount
    ) {
      return {
        outcome: "failed_before_submit",
        code: HUB_ERROR_CODES.POLICY_CONFLICT,
        reason: `依赖数据集素材未齐：要求至少 ${ctx.step.requiredInputsCount} 份已授权可读素材，当前仅提供 ${rawInputs.length} 份；素材未齐前严禁开启云端算力实例（创建实例数 = 0）。`,
        nextAction: "请等待全部上游素材生成校验齐全后再启动训练或试跑。",
      };
    }

    const validatedInputs: Array<{ realPath: string; fileName: string; remotePath: string }> = [];
    for (const rawInputPath of rawInputs) {
      const check = resolveAndValidateAttachmentFile(rawInputPath, policy.allowedInputDirs);
      if (!check.allowed) {
        return {
          outcome: "failed_before_submit",
          code: HUB_ERROR_CODES.PATH_FORBIDDEN,
          reason: `待上传素材「${check.label}」未通过授权目录真实路径校验或文件不可读：${check.reason}（素材未齐绝不开机）。`,
          nextAction: "请确认所有素材均已落盘、非敏感且位于当前项目已授权目录内。",
        };
      }
      const realPath = fs.realpathSync(rawInputPath);
      const stat = fs.statSync(realPath);
      if (!stat.isFile() || stat.size === 0) {
        return {
          outcome: "failed_before_submit",
          code: HUB_ERROR_CODES.PATH_FORBIDDEN,
          reason: `待上传素材「${check.label}」为空文件或不可读（0 B），已拦截防止浪费算力。`,
          nextAction: "请确保素材文件完整非空后再启动。",
        };
      }
      const fileName = path.basename(realPath).replace(/[^A-Za-z0-9._-]/g, "_");
      const remotePath = assertSafeColabRemotePath(
        `/content/aihub/${ctx.jobId}/${ctx.stepId}/inputs/${fileName}`,
      );
      validatedInputs.push({ realPath, fileName, remotePath });
    }

    // 1.5b Controlled Cross-Stage Upstream Workflow Artifacts (strictly scoped to THIS project's job output dir!)
    if (ctx.workflowStageUploads && ctx.workflowStageUploads.length > 0) {
      const usedRemoteNames = new Set(validatedInputs.map((v) => v.fileName.toLowerCase()));
      const wsRealPath = this.db.getProjectWorkspaceRealPath(ctx.projectId);
      const normOutDir = ctx.outputDir.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "") || "AIHub/outputs";
      const allowedJobOutputBase = wsRealPath
        ? path.resolve(wsRealPath, ...normOutDir.split("/"), ctx.jobId)
        : this.db.dbPath !== ":memory:"
          ? path.resolve(
              path.dirname(this.db.dbPath),
              "artifacts",
              ctx.projectId,
              ...normOutDir.split("/"),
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
        if (lstat.isSymbolicLink() || !lstat.isFile() || lstat.size === 0) {
          return {
            outcome: "failed_before_submit",
            code: HUB_ERROR_CODES.PATH_FORBIDDEN,
            reason: `跨阶段上游产物「${sanitizeDisplayText(stageItem.fileName, 64)}」为符号链接、非普通文件或空文件，已拦截。`,
            nextAction: "仅允许上传本项目输出目录内非空的真实实体产物文件。",
          };
        }
        const resolvedReal = fs.realpathSync(stageItem.realPath);
        const relCheck = path.relative(allowedJobOutputReal, resolvedReal);
        if (relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
          return {
            outcome: "failed_before_submit",
            code: HUB_ERROR_CODES.PATH_FORBIDDEN,
            reason: `跨阶段上游产物「${sanitizeDisplayText(stageItem.fileName, 64)}」越出本任务安全输出目录边界，已拦截创建实例。`,
            nextAction: "跨阶段上传仅允许引用当前任务已核验归档的本地产物。",
          };
        }
        const liveSha = crypto.createHash("sha256").update(fs.readFileSync(resolvedReal)).digest("hex");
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

    // 1.6 Approved Python Script OR `.ipynb` Notebook Template Integrity Gate
    const scriptId = ctx.step.scriptId?.trim() ?? "";
    const approvedScript = policy.approvedScripts.find((s) => s.scriptId === scriptId);
    if (!approvedScript) {
      return {
        outcome: "failed_before_submit",
        code: HUB_ERROR_CODES.AUTH_REQUIRED,
        reason: `Colab 长任务引用的模板（${sanitizeDisplayText(
          scriptId || "未指定",
          32,
        )}）未在当前项目核准，已拒绝开机。`,
        nextAction: "请先在项目策略中由本人核准该 Python 脚本或 .ipynb Notebook 模板。",
      };
    }
    const templateValidation = validateColabTemplateFile(approvedScript, ctx.step.templateKind);
    if (!templateValidation.ok) {
      return {
        outcome: "failed_before_submit",
        code: templateValidation.code ?? HUB_ERROR_CODES.SCRIPT_CHANGED,
        reason: templateValidation.reason ?? "已核准模板校验失败，已拒绝开机。",
        nextAction: templateValidation.nextAction ?? "请本人复查模板并重新核准。",
      };
    }

    // 1.7 Locate Local CLI + Live `whoami` + Live `usage` Balance Baseline
    const located = await this.runner.locate();
    if (!located.found) {
      return {
        outcome: "failed_before_submit",
        code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        reason: `未检测到本机 Colab CLI 可执行文件（${located.locationLabel}），无法监管长任务。`,
        nextAction: "请先安装并授权本机 google-colab-cli。",
      };
    }
    const executablePath = located.executablePath;

    const whoamiRes = await this.execControlled(
      executablePath,
      ["whoami"],
      this.controlTimeoutMs,
      { signal: ctx.signal },
    );
    if (whoamiRes.timedOut) {
      return {
        outcome: "failed_before_submit",
        code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        reason: "执行前核查本机 Colab 账号身份超时，已拦截开机。",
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
        reason: whoamiAuth.reason || "本机 Colab CLI 尚未授权或身份查询失败，已拦截开机。",
        nextAction: whoamiAuth.nextAction || "请在本机终端完成官方授权后再试。",
      };
    }
    const parsedWhoami = parseColabWhoamiOutput(whoamiRes.stdout);
    if (!parsedWhoami.ok || !parsedWhoami.data.accountVerified) {
      return {
        outcome: "failed_before_submit",
        code: HUB_ERROR_CODES.AUTH_REQUIRED,
        reason: "无法核实本机 Colab CLI 登录账号，已拦截开机。",
        nextAction: "请核对本机 `colab whoami` 输出。",
      };
    }
    if (!isColabAccountAliasConsistent(policy.accountAlias, parsedWhoami.data.maskedAccountAlias)) {
      const suggested = derivePolicyBindableAccountAlias(parsedWhoami.data.maskedAccountAlias);
      return {
        outcome: "failed_before_submit",
        code: HUB_ERROR_CODES.ACCOUNT_MISMATCH,
        reason: `账号不一致：项目策略绑定账号为「${
          policy.accountAlias ?? "未绑定"
        }」，本机 Colab CLI 核实账号为「${
          parsedWhoami.data.maskedAccountAlias
        }」，已拦截防止向错误账号扣用 CU。`,
        nextAction: `请核对账号或由本人在右侧栏「预算」页更新为「${suggested}」。`,
      };
    }

    const usageBeforeRes = await this.execControlled(
      executablePath,
      ["usage"],
      this.controlTimeoutMs,
      { signal: ctx.signal },
    );
    if (usageBeforeRes.timedOut || usageBeforeRes.exitCode !== 0) {
      return {
        outcome: "failed_before_submit",
        code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        reason: "执行前核查 Colab 实时账户 CU 余额失败或超时，已拦截开机。",
        nextAction: "请稍后刷新 Colab 状态后重试。",
      };
    }
    const parsedUsageBefore = parseColabUsageOutput(usageBeforeRes.stdout);
    if (!parsedUsageBefore.ok) {
      return {
        outcome: "failed_before_submit",
        code: HUB_ERROR_CODES.COST_UNKNOWN,
        reason: `执行前无法解析 Colab 余额：${parsedUsageBefore.reason}`,
        nextAction: "请到 Colab 官网核对余额。",
      };
    }
    const usageBefore = parsedUsageBefore.data;
    const availableCuMinor = Math.max(0, Math.floor(usageBefore.totalCu * 100));
    const requiredWithSafety = reservedCuMinor + policy.colab.cu.safetyMarginMinor;
    if (availableCuMinor < requiredWithSafety) {
      return {
        outcome: "failed_before_submit",
        code: HUB_ERROR_CODES.BUDGET_BLOCKED,
        reason: `Colab 实时总余额（${usageBefore.totalCu.toFixed(
          2,
        )} CU）不足以覆盖全周期预留与安全余量（需要 ${(requiredWithSafety / 100).toFixed(
          2,
        )} CU，含启动+运行+检查点下载+回收余量），已拦截开机。`,
        nextAction: "请缩短最长时长或切换较低费率硬件后重新预检。",
      };
    }

    if (ctx.signal?.aborted) {
      return {
        outcome: "failed_before_submit",
        code: HUB_ERROR_CODES.POLICY_CONFLICT,
        reason: "开机前任务已取消，未创建云端实例（已退回预留）。",
        nextAction: "未产生云端算力扣费。",
      };
    }

    // =========================================================================
    // PHASE 2: PRE-PERSIST HUB RUNTIME ID & MONITOR + `colab new` + TIMEOUT DEDUP
    // =========================================================================
    const sessionName = buildLongJobSessionName(ctx.jobId, ctx.stepId, ctx.attemptNo);
    const runtimeId = `rt_colab_${ctx.attemptId.slice(-8)}`;
    const jobMode: "long_smoke_trial" | "long_full_training" =
      ctx.step.colabJobMode === "long_full_training" ? "long_full_training" : "long_smoke_trial";
    const stopDeadlineMs = startedMs + maxDurationMinutes * 60_000;
    const stopDeadlineAt = new Date(stopDeadlineMs).toISOString();
    const proactiveStopMs =
      stopDeadlineMs - (downloadMarginMinutes + reclaimMarginMinutes) * 60_000;
    const proactiveStopAt = new Date(proactiveStopMs).toISOString();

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
      nowIso: startedAt,
    });

    this.runtimeLedger.recordPhaseEvent({
      runtimeId,
      jobId: ctx.jobId,
      stepId: ctx.stepId,
      attemptId: ctx.attemptId,
      phase: "prepare",
      status: "completed",
      summary: `长任务门禁通过：可靠监管就绪 · 硬件 ${hardware} · 模板「${templateValidation.templateLabel}」（${templateValidation.templateKind}）SHA-256 一致 · 素材 ${validatedInputs.length} 份齐全 · 全周期预留含启动 ${provisionMarginMinutes}m + 下载 ${downloadMarginMinutes}m + 回收 ${reclaimMarginMinutes}m。`,
      nowIso: startedAt,
    });

    const newArgs = ["new", "-s", sessionName, ...mapColabHardwareToCliFlags(hardware)];
    const newRes = await this.execControlled(executablePath, newArgs, this.provisionTimeoutMs, {
      signal: ctx.signal,
    });

    let boundEndpoint: string | null = null;
    let provisioned = false;

    if (!newRes.timedOut && newRes.exitCode === 0) {
      const combined = stripAnsi(`${newRes.stdout}\n${newRes.stderr}`);
      boundEndpoint = ENDPOINT_FROM_NEW_RE.exec(combined)?.[1] ?? null;
      if (!boundEndpoint) {
        const probe = await this.execControlled(
          executablePath,
          ["sessions"],
          this.controlTimeoutMs,
        );
        if (!probe.timedOut && probe.exitCode === 0) {
          const parsed = parseColabSessionsOutput(probe.stdout);
          if (parsed.ok) {
            boundEndpoint = parsed.data.find((s) => s.sessionName === sessionName)?.endpoint ?? null;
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
        summary: `已创建并绑定长任务自建实例 [${sessionName}]${
          boundEndpoint ? `（${boundEndpoint}）` : ""
        }（${hardware.toUpperCase()}）。`,
        nowIso: provIso,
      });
    } else {
      // Mandatory timeout/failure dedup via backend `sessions`!
      const dedupIso = this.clock().toISOString();
      const dedupRes = await this.execControlled(
        executablePath,
        ["sessions"],
        this.controlTimeoutMs,
      );
      if (!dedupRes.timedOut && dedupRes.exitCode === 0) {
        const parsed = parseColabSessionsOutput(dedupRes.stdout);
        if (parsed.ok) {
          const existing = parsed.data.find((s) => s.sessionName === sessionName);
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
          } else {
            const failDetail = `colab new ${
              newRes.timedOut ? "超时" : `退出码 ${newRes.exitCode ?? "unknown"}`
            }，经后端 sessions 查重确认未创建实例，已安全退回预留。`;
            this.runtimeLedger.recordNotCreated({ runtimeId, reason: failDetail, nowIso: dedupIso });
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
        const unknownReason = `colab new 异常且 sessions 查重未能确认实例是否创建，已保持待对账（严禁重复开第二台实例）。`;
        this.runtimeLedger.recordReleasePending({
          runtimeId,
          evidence: {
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
          },
          errorMessage: unknownReason,
          nowIso: dedupIso,
        });
        return {
          outcome: "unknown_submission",
          code: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
          remoteRef: sessionName,
          reason: unknownReason,
          nextAction: `请先调用「核对原任务」执行 sessions 查重，或访问 ${COLAB_OFFICIAL_URL} 核查实例 [${sessionName}]。`,
          externalRealCallsDelta: 1,
        };
      }
    }

    const remoteRef = boundEndpoint ?? sessionName;
    const attemptAbortController = new AbortController();

    const activeCtx: ActiveLongJobContext = {
      attemptId: ctx.attemptId,
      runtimeId,
      jobId: ctx.jobId,
      stepId: ctx.stepId,
      projectId: ctx.projectId,
      sessionName,
      endpoint: boundEndpoint,
      hardware,
      executablePath,
      outputDir: ctx.outputDir,
      templateKind: templateValidation.templateKind,
      templateLabel: templateValidation.templateLabel,
      templateSha256: templateValidation.sha256!,
      jobMode,
      startedMs,
      startedAt,
      stopDeadlineMs,
      stopDeadlineAt,
      proactiveStopMs,
      proactiveStopAt,
      provisionMarginMinutes,
      downloadMarginMinutes,
      reclaimMarginMinutes,
      reservedCuMinor,
      rateUpperBound,
      usageBefore,
      abortController: attemptAbortController,
      pendingCheckpoints: [],
      processedRemotePaths: new Set<string>(),
      archivedCheckpointArtifacts: [],
      currentEpoch: 0,
      totalEpochs: ctx.step.expectedTotalEpochs ?? null,
      currentTrainStep: 0,
      progressPercent: 5,
      currentStage: "实例就绪，准备上传素材",
      latestLogSummary: `已绑定自建实例 [${sessionName}]，硬停止时限 ${stopDeadlineAt}，主动保存线 ${proactiveStopAt}。`,
      recentLogs: [
        `[${startedAt}] 已创建并绑定自建实例 [${sessionName}]（${hardware.toUpperCase()}）`,
      ],
      estimatedRemainingCuMinor: Math.min(
        reservedCuMinor,
        Math.max(0, Math.floor(usageBefore.totalCu * 100)),
      ),
      lastHeartbeatAt: this.clock().toISOString(),
      heartbeatMissedCount: 0,
      clockJumpDetected: false,
      downloadFailureBoundedTeardown: false,
      optionalDriveArchiveSkipped: false,
      pausePreservesSupervisionNote: null,
      unsavedProgressSummary: "尚无已归档检查点；当前进度均处于云端易失内存/临时磁盘。",
      stopTriggerReason: null,
      proactiveStopInitiated: false,
      manualEarlyStopRequested: false,
      jobCancelRequested: false,
      simulatedWriteFailure: ctx.simulationOverride?.artifactWriteFailure,
      execDone: false,
      execPromise: null,
      drainCheckpoints: async () => undefined,
    };

    activeCtx.drainCheckpoints = async (reasonLabel: string) => {
      await this.drainPendingCheckpointsBounded(activeCtx, reasonLabel);
    };

    this.activeContextsByAttempt.set(ctx.attemptId, activeCtx);
    this.activeContextsByRuntime.set(runtimeId, activeCtx);
    this.persistMonitorSnapshot(activeCtx, "running");

    ctx.onSubmitted?.({
      remoteRef,
      runtime: {
        runtimeId,
        sessionName,
        hardware,
        ownership: "hub_owned",
        ownershipReason: `由长任务 ${ctx.jobId}（步骤 ${ctx.stepId} / 尝试 ${ctx.attemptId}）创建并绑定于 colab_owned_runtimes 与 colab_long_job_monitors，仅允许受控回收。`,
        unsavedFiles: ["尚未归档任何检查点（全部训练进度仍在云端运行态）"],
        checkpointNote: `硬停止时限 ${stopDeadlineAt}，主动收敛线 ${proactiveStopAt}；提前停止将优先尝试抓取最新可用检查点，但未落盘进度存在丢失风险。`,
        scheduledStopAt: stopDeadlineAt,
      },
    });

    const onParentAbort = (): void => {
      if (!attemptAbortController.signal.aborted) {
        attemptAbortController.abort(ctx.signal?.reason);
      }
    };
    ctx.signal?.addEventListener("abort", onParentAbort, { once: true });
    if (ctx.signal?.aborted) {
      attemptAbortController.abort(ctx.signal.reason);
    }

    let execExitCode: number | null = null;
    let execTimedOut = false;
    let uploadFailedReason: string | null = null;

    try {
      // =========================================================================
      // PHASE 3: UPLOAD AUTHORIZED INPUTS
      // =========================================================================
      if (validatedInputs.length > 0 && !attemptAbortController.signal.aborted) {
        activeCtx.currentStage = `正在上传 ${validatedInputs.length} 份授权数据集素材`;
        this.persistMonitorSnapshot(activeCtx, "running");
        for (const item of validatedInputs) {
          if (attemptAbortController.signal.aborted) {
            break;
          }
          const upRes = await this.execControlled(
            executablePath,
            ["upload", "-s", sessionName, item.realPath, item.remotePath],
            this.transferTimeoutMs,
            { signal: attemptAbortController.signal },
          );
          if (attemptAbortController.signal.aborted) {
            break;
          }
          if (upRes.timedOut || upRes.exitCode !== 0) {
            uploadFailedReason = `上传授权素材「${item.fileName}」失败或超时，立即停止并强制回收实例。`;
            break;
          }
        }
        this.runtimeLedger.recordPhaseEvent({
          runtimeId,
          jobId: ctx.jobId,
          stepId: ctx.stepId,
          attemptId: ctx.attemptId,
          phase: "upload",
          status: uploadFailedReason ? "failed" : "completed",
          summary:
            uploadFailedReason ??
            `已完成 ${validatedInputs.length} 份授权数据集素材上传。`,
          nowIso: this.clock().toISOString(),
        });
      }

      // =========================================================================
      // PHASE 4: SUPERVISED LONG EXECUTION + HEARTBEAT / CHECKPOINT / THRESHOLD LOOP
      // =========================================================================
      if (!uploadFailedReason && !attemptAbortController.signal.aborted) {
        // TOCTOU defense: re-verify template SHA-256 right before `colab exec`!
        const preExecCheck = validateColabTemplateFile(approvedScript, ctx.step.templateKind);
        if (!preExecCheck.ok) {
          uploadFailedReason = preExecCheck.reason ?? "执行前模板二次 SHA-256 核验失败。";
        }
      }

      if (!uploadFailedReason && !attemptAbortController.signal.aborted) {
        const execCount = this.runtimeLedger.incrementExecCount(runtimeId, this.clock().toISOString());
        activeCtx.currentStage =
          jobMode === "long_smoke_trial" ? "受控训练试跑运行中" : "受控周期训练运行中";
        activeCtx.progressPercent = Math.max(activeCtx.progressPercent, 10);
        this.appendMonitorLog(
          activeCtx,
          `启动已核准模板「${templateValidation.templateLabel}」（第 ${execCount} 次执行，硬停止时限 ${stopDeadlineAt}）。`,
        );
        this.runtimeLedger.recordPhaseEvent({
          runtimeId,
          jobId: ctx.jobId,
          stepId: ctx.stepId,
          attemptId: ctx.attemptId,
          phase: "exec",
          status: "running",
          summary: `已在自建实例 [${sessionName}] 启动长任务监管循环（硬停止时限 ${stopDeadlineAt}）。`,
          nowIso: this.clock().toISOString(),
        });

        const maxExecWallMs = Math.max(
          2_000,
          proactiveStopMs - this.clock().getTime() + this.gracefulSaveWindowMs + 2_000,
        );

        const execPromise = this.execControlled(
          executablePath,
          ["exec", "-s", sessionName, "-f", approvedScript.realPath],
          maxExecWallMs,
          {
            signal: attemptAbortController.signal,
            onStdoutLine: (line) => this.handleExecStdoutLine(activeCtx, line),
            onStderrLine: (line) => {
              const trimmed = stripAnsi(line).trim();
              if (trimmed) {
                this.appendMonitorLog(activeCtx, `[stderr] ${sanitizeDisplayText(trimmed, 180)}`);
              }
            },
          },
        ).finally(() => {
          activeCtx.execDone = true;
        });

        activeCtx.execPromise = execPromise;

        // Concurrent supervision loop: heartbeats, clock-jump detection, checkpoint downloads,
        // pause-preserves-supervision check, and proactive time/CU threshold save & release!
        const supervisionPromise = this.runSupervisionLoop(activeCtx, ctx.step);

        const [execRes] = await Promise.all([execPromise, supervisionPromise]);
        execExitCode = execRes.exitCode;
        execTimedOut = execRes.timedOut;

        // If project/job was paused near the end of execution (before the next heartbeat tick),
        // still record the pause-preserves-supervision audit note!
        if (
          !activeCtx.pausePreservesSupervisionNote &&
          this.isProjectOrJobPaused(ctx.projectId, ctx.jobId)
        ) {
          activeCtx.pausePreservesSupervisionNote =
            "项目/任务已暂停新派发；运行中的 Colab 长任务继续保持心跳监控、检查点拉取与按时自动回收释放。";
          this.appendMonitorLog(activeCtx, activeCtx.pausePreservesSupervisionNote);
        }

        // Perform one final strictly bounded checkpoint download drain for any late markers
        await this.drainPendingCheckpointsBounded(activeCtx, "运行结束前最终检查点取回");

        // Optional Drive archive handling: NEVER retain compute if optional external archive fails!
        if (ctx.step.allowOptionalDriveArchive) {
          activeCtx.optionalDriveArchiveSkipped = true;
          this.appendMonitorLog(
            activeCtx,
            "可选外部归档（Drive）受非阻塞约束保护：本地项目产物已保留，绝不因外部归档滞留云端算力。",
          );
        }

        if (activeCtx.stopTriggerReason === null) {
          if (activeCtx.manualEarlyStopRequested) {
            activeCtx.stopTriggerReason = "manual_early_stop";
          } else if (activeCtx.jobCancelRequested || attemptAbortController.signal.aborted) {
            activeCtx.stopTriggerReason = "job_cancelled";
          } else if (execTimedOut) {
            activeCtx.stopTriggerReason = "time_threshold_proactive_save";
          } else if (execExitCode !== 0) {
            activeCtx.stopTriggerReason = "script_failed";
          } else {
            activeCtx.stopTriggerReason =
              jobMode === "long_smoke_trial"
                ? "completed_smoke_trial"
                : "completed_full_training";
          }
        }

        this.runtimeLedger.recordPhaseEvent({
          runtimeId,
          jobId: ctx.jobId,
          stepId: ctx.stepId,
          attemptId: ctx.attemptId,
          phase: "exec",
          status:
            activeCtx.stopTriggerReason === "script_failed"
              ? "failed"
              : activeCtx.stopTriggerReason === "completed_smoke_trial" ||
                  activeCtx.stopTriggerReason === "completed_full_training"
                ? "completed"
                : "warning",
          summary: `执行阶段结束（触发原因：${activeCtx.stopTriggerReason} · 进度 ${activeCtx.progressPercent}% · 轮次 ${activeCtx.currentEpoch}${
            activeCtx.totalEpochs ? `/${activeCtx.totalEpochs}` : ""
          }）。`,
          nowIso: this.clock().toISOString(),
        });
      } else {
        activeCtx.stopTriggerReason = activeCtx.manualEarlyStopRequested
          ? "manual_early_stop"
          : activeCtx.jobCancelRequested || attemptAbortController.signal.aborted
            ? "job_cancelled"
            : "script_failed";
      }
    } finally {
      ctx.signal?.removeEventListener("abort", onParentAbort);
    }

    // =========================================================================
    // PHASE 6: UNCONDITIONAL BOUNDED TEARDOWN (`stop`) + BACKEND `sessions` VERIFY
    // IRON LAW: Runs unconditionally even when disk is full or downloads fail!
    // =========================================================================
    activeCtx.currentStage = "正在执行停机并向后端 sessions 核实释放";
    this.persistMonitorSnapshot(activeCtx, "stopping");

    const releaseEvidence = await this.releaseOwnedRuntimeAndVerify({
      executablePath,
      runtimeId,
      projectId: ctx.projectId,
      jobId: ctx.jobId,
      stepId: ctx.stepId,
      attemptId: ctx.attemptId,
      sessionName,
      endpoint: activeCtx.endpoint,
      hardware,
      usageBefore,
      reason: `长任务收敛（${activeCtx.stopTriggerReason ?? "completed"}），强制停止自建实例 [${sessionName}] 并核实后端释放`,
    });

    // Clean up active maps AFTER release verification completes
    if (this.activeContextsByAttempt.get(ctx.attemptId) === activeCtx) {
      this.activeContextsByAttempt.delete(ctx.attemptId);
    }
    if (this.activeContextsByRuntime.get(runtimeId) === activeCtx) {
      this.activeContextsByRuntime.delete(runtimeId);
    }

    // =========================================================================
    // PHASE 7: THREE-STATE REPORT CLASSIFICATION & CHECKPOINT DIGEST COMPARISON
    // =========================================================================
    const finishedMs = this.clock().getTime();
    const finishedAt = new Date(finishedMs).toISOString();
    const elapsedSeconds = Math.max(1, Math.round((finishedMs - startedMs) / 1000));
    const elapsedMinutes = Math.max(
      1,
      Math.min(maxDurationMinutes, Math.ceil((finishedMs - startedMs) / 60_000)),
    );

    const { actualCosts, settlementSource, externalBalanceNote, settledCuMinor } =
      this.computeColabSettlement({
        reservedCosts: ctx.reservedCosts,
        elapsedMinutes,
        rateUpperBound,
        usageBefore,
        releaseEvidence,
      });

    if (releaseEvidence.verified && settledCuMinor !== null) {
      this.runtimeLedger.recordSettledCu(runtimeId, settledCuMinor, finishedAt);
    }

    const trigger = activeCtx.stopTriggerReason ?? "completed_smoke_trial";
    const isCleanSuccess =
      !uploadFailedReason &&
      !activeCtx.downloadFailureBoundedTeardown &&
      (trigger === "completed_smoke_trial" || trigger === "completed_full_training") &&
      execExitCode === 0;

    const trainingReportKind: ColabTrainingReportKind = isCleanSuccess
      ? jobMode === "long_smoke_trial"
        ? "smoke_trial_passed"
        : "full_training_completed"
      : "interrupted_checkpoint_recovered";

    const checkpoints = this.runtimeLedger.listCheckpointsForRuntime(runtimeId);
    const verifiedCheckpoints = checkpoints.filter(
      (c) => c.archiveStatus === "archived_verified" && c.digestMatched,
    );

    if (isCleanSuccess) {
      activeCtx.progressPercent = 100;
      activeCtx.currentStage =
        trainingReportKind === "smoke_trial_passed" ? "训练试跑通过并已核实释放" : "完整训练完成并已核实释放";
    } else if (!releaseEvidence.verified) {
      activeCtx.currentStage = "停机未获后端证实（RELEASE_PENDING）";
    } else {
      activeCtx.currentStage = `已中断收敛并核实释放（保留 ${verifiedCheckpoints.length} 个校验通过检查点）`;
    }

    const { bytes: reportBytes, sha256: reportSha256 } = buildColabLongJobDeliveryReport({
      trainingReportKind,
      stopTriggerReason: trigger,
      jobId: ctx.jobId,
      stepId: ctx.stepId,
      runtimeId,
      sessionName,
      endpoint: activeCtx.endpoint,
      hardware,
      templateKind: activeCtx.templateKind,
      templateLabel: activeCtx.templateLabel,
      templateSha256: activeCtx.templateSha256,
      startedAt,
      finishedAt,
      elapsedSeconds,
      stopDeadlineAt,
      proactiveStopAt,
      provisionMarginMinutes,
      downloadMarginMinutes,
      reclaimMarginMinutes,
      reservedCuDisplay: `${(reservedCuMinor / 100).toFixed(2)} CU`,
      settledCuDisplay: settledCuMinor !== null ? `${(settledCuMinor / 100).toFixed(2)} CU` : null,
      progressPercent: activeCtx.progressPercent,
      currentEpoch: activeCtx.currentEpoch,
      totalEpochs: activeCtx.totalEpochs,
      currentTrainStep: activeCtx.currentTrainStep,
      currentStage: activeCtx.currentStage,
      heartbeatMissedCount: activeCtx.heartbeatMissedCount,
      clockJumpDetected: activeCtx.clockJumpDetected,
      downloadFailureBoundedTeardown: activeCtx.downloadFailureBoundedTeardown,
      optionalDriveArchiveSkipped: activeCtx.optionalDriveArchiveSkipped,
      checkpoints,
      releaseEvidence,
    });

    const baseRelDir = `${normalizeRelativeDir(ctx.outputDir)}/${ctx.jobId}/${ctx.stepId}`;
    const reportRelPath = `${baseRelDir}/colab-long-job-report.json`;
    const reportRemoteRef = `colab://${sessionName}/content/aihub/${ctx.jobId}/${ctx.stepId}/colab-long-job-report.json`;
    const reportLabel = COLAB_TRAINING_REPORT_KIND_LABELS[trainingReportKind];

    const reportArtifact: SimulatedArtifactDraft = {
      kind: "training_report",
      title: `Colab 长任务交付报告（${reportLabel}）`,
      relativePath: reportRelPath,
      mimeType: "application/json",
      sizeBytes: reportBytes.byteLength,
      sha256: reportSha256,
      verificationStatus: "verified",
      verificationNote: `【${reportLabel}】检查点摘要核对一致 ${verifiedCheckpoints.length}/${checkpoints.length} · 后端释放：${
        releaseEvidence.verified ? "已核实释放" : "RELEASE_PENDING 待释放"
      }。`,
      remoteRef,
      remoteArtifactRef: reportRemoteRef,
      contentBytes: reportBytes,
      isSimulated: false,
    };

    // Persist staging copy of report for future artifact recovery
    try {
      const reportStageDir = path.join(this.stagingRootDir, ctx.jobId, ctx.stepId);
      fs.mkdirSync(reportStageDir, { recursive: true });
      fs.writeFileSync(path.join(reportStageDir, "colab-long-job-report.json"), reportBytes);
    } catch {
      // Best-effort staging copy
    }
    this.memoryStagingBytes.set(reportRemoteRef, reportBytes);

    const allArtifacts: SimulatedArtifactDraft[] = [
      ...activeCtx.archivedCheckpointArtifacts,
      reportArtifact,
    ];

    const finalSupervisionState = !releaseEvidence.verified
      ? "release_pending"
      : isCleanSuccess
        ? "completed"
        : trigger === "script_failed" && verifiedCheckpoints.length === 0
          ? "failed"
          : "interrupted_recovered";

    this.persistMonitorSnapshot(activeCtx, finalSupervisionState, trainingReportKind, trigger);

    // Sync outputs manifest on `colab_owned_runtimes` for redownload support
    const remoteOutputRecords: ColabRemoteOutputRecord[] = allArtifacts.map((a) => ({
      remotePath: `/content/aihub/${ctx.jobId}/${ctx.stepId}/${path.basename(a.relativePath)}`,
      localFileName: path.basename(a.relativePath),
      relativePath: a.relativePath,
      remoteArtifactRef: a.remoteArtifactRef ?? reportRemoteRef,
      kind: a.kind === "checkpoint" ? "checkpoint" : "training_report",
      title: a.title,
      mimeType: a.mimeType,
      expectedSizeBytes: a.sizeBytes,
      expectedSha256: a.sha256,
      stagingFilePath: path.join(this.stagingRootDir, ctx.jobId, ctx.stepId, path.basename(a.relativePath)),
    }));
    this.runtimeLedger.recordExecCompleted({
      runtimeId,
      outputs: remoteOutputRecords,
      nowIso: finishedAt,
    });

    // CRITICAL INVARIANT: Never mark completed if backend release is NOT confirmed!
    if (!releaseEvidence.verified) {
      return {
        outcome: "unknown_submission",
        code: HUB_ERROR_CODES.RELEASE_PENDING,
        remoteRef,
        reason: `[RELEASE_PENDING] ${releaseEvidence.summary}`,
        nextAction: `严禁将长任务标为已完成或速率归零！请立即打开 Colab 官方管理页（${COLAB_OFFICIAL_URL}）核实并手动终止自建实例 [${sessionName}]，随后点击「核对原任务」。`,
        artifacts: allArtifacts,
        externalRealCallsDelta: 1,
      };
    }

    if (trigger === "manual_early_stop" || trigger === "job_cancelled") {
      return {
        outcome: "cancelled",
        remoteRef,
        confirmed: true,
        possibleCharge: true,
        actualCosts,
        artifacts: allArtifacts,
        reason: `【${reportLabel}】自建实例 [${sessionName}] 已提前停止并经后端 sessions 核实释放（保留已校验检查点 ${verifiedCheckpoints.length} 个）。${releaseEvidence.summary}`,
        externalRealCallsDelta: 1,
      };
    }

    if (uploadFailedReason || trigger === "script_failed") {
      return {
        outcome: "failed_after_submit",
        code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        remoteRef,
        actualCosts,
        artifacts: allArtifacts,
        reason: `【${reportLabel}】${
          uploadFailedReason ?? `长任务模板执行异常退出（退出码 ${execExitCode ?? "unknown"}）`
        }，已保留 ${verifiedCheckpoints.length} 个已校验检查点并核实释放自建实例。${releaseEvidence.summary}`,
        nextAction: "已安全回收云端算力，可检查已保留检查点与交付报告后决定是否重新规划。",
        externalRealCallsDelta: 1,
      };
    }

    if (trigger === "heartbeat_lost") {
      return {
        outcome: "failed_after_submit",
        code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        remoteRef,
        actualCosts,
        artifacts: allArtifacts,
        reason: `【${reportLabel}】长任务心跳失联超安全重连阈值，已主动停机并经后端 sessions 核实释放（保留 ${verifiedCheckpoints.length} 个已校验检查点）。${releaseEvidence.summary}`,
        nextAction: "请查看已归档检查点与释放证据，确认网络恢复后再继续。",
        externalRealCallsDelta: 1,
      };
    }

    if (activeCtx.downloadFailureBoundedTeardown) {
      return {
        outcome: "failed_after_submit",
        code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        remoteRef,
        actualCosts,
        artifacts: allArtifacts,
        reason: `【${reportLabel}】检查点下载受本地磁盘不足或持续下载失败影响，已在受限回收窗口内中止下载重试并无条件释放自建实例 [${sessionName}]（绝不无限占用云端算力；保留先前已落盘有效检查点 ${verifiedCheckpoints.length} 个）。${releaseEvidence.summary}`,
        nextAction: "云端实例已安全释放，请清理本地磁盘空间后核对已保留的检查点与报告。",
        externalRealCallsDelta: 1,
      };
    }

    // Succeeded: smoke_trial_passed, full_training_completed, OR proactive time/CU / sleep checkpoint recovery!
    const disclaimerSuffix =
      trainingReportKind === "smoke_trial_passed"
        ? "（仅证实受限训练试跑通过，不推断完整训练收敛效果或最终成品质量）"
        : "";
    return {
      outcome: "succeeded",
      remoteRef,
      actualCosts,
      artifacts: allArtifacts,
      settlementSource,
      externalBalanceNote,
      summary: `【${reportLabel}】Colab 长任务自建实例 [${sessionName}]${
        activeCtx.endpoint ? `（${activeCtx.endpoint}）` : ""
      } 已完成收敛（检查点 SHA-256 摘要一致 ${verifiedCheckpoints.length}/${checkpoints.length} · ${
        releaseEvidence.summary
      }）${disclaimerSuffix}。`,
      externalRealCallsDelta: 1,
    };
  }

  private handleExecStdoutLine(activeCtx: ActiveLongJobContext, rawLine: string): void {
    const cleaned = stripAnsi(rawLine).trim();
    if (!cleaned) {
      return;
    }

    const progress = parseProgressMarker(cleaned);
    if (progress) {
      if (progress.epoch !== undefined) activeCtx.currentEpoch = progress.epoch;
      if (progress.totalEpochs !== undefined) activeCtx.totalEpochs = progress.totalEpochs;
      if (progress.trainStep !== undefined) activeCtx.currentTrainStep = progress.trainStep;
      if (progress.progressPercent !== undefined) {
        activeCtx.progressPercent = Math.max(0, Math.min(100, Math.round(progress.progressPercent)));
      } else if (activeCtx.totalEpochs && activeCtx.totalEpochs > 0) {
        activeCtx.progressPercent = Math.min(
          99,
          Math.round((activeCtx.currentEpoch / activeCtx.totalEpochs) * 100),
        );
      }
      if (progress.stage) activeCtx.currentStage = progress.stage;
      const lossPart = progress.loss !== undefined ? ` · loss=${progress.loss.toFixed(4)}` : "";
      this.appendMonitorLog(
        activeCtx,
        `进度 ${activeCtx.progressPercent}%（第 ${activeCtx.currentEpoch}${
          activeCtx.totalEpochs ? `/${activeCtx.totalEpochs}` : ""
        } 轮 · step ${activeCtx.currentTrainStep}${lossPart}）`,
      );
      this.syncRuntimeUnsavedRiskNote(activeCtx, progress.unsavedNote);
      this.persistMonitorSnapshot(
        activeCtx,
        activeCtx.proactiveStopInitiated ? "saving_checkpoint" : "running",
      );
      return;
    }

    const ckpt = parseCheckpointMarker(cleaned);
    if (ckpt) {
      if (!activeCtx.processedRemotePaths.has(ckpt.remotePath)) {
        activeCtx.pendingCheckpoints.push(ckpt);
      }
      this.appendMonitorLog(
        activeCtx,
        `远端写出检查点 ${ckpt.fileName}（第 ${ckpt.epoch ?? "?"} 轮 · step ${
          ckpt.trainStep ?? "?"
        }${ckpt.sha256 ? ` · 远端 SHA-256 ${ckpt.sha256.slice(0, 12)}…` : ""}）`,
      );
      this.persistMonitorSnapshot(
        activeCtx,
        activeCtx.proactiveStopInitiated ? "saving_checkpoint" : "running",
      );
      return;
    }

    if (cleaned.startsWith(LOG_MARKER_PREFIX)) {
      const msg = sanitizeDisplayText(cleaned.slice(LOG_MARKER_PREFIX.length).trim(), 200);
      if (msg) {
        this.appendMonitorLog(activeCtx, msg);
        this.persistMonitorSnapshot(
          activeCtx,
          activeCtx.proactiveStopInitiated ? "saving_checkpoint" : "running",
        );
      }
    }
  }

  private async runSupervisionLoop(
    activeCtx: ActiveLongJobContext,
    step: PlanStepInput,
  ): Promise<void> {
    const effectiveHeartbeatMs = Math.max(
      40,
      Math.min(5_000, step.heartbeatIntervalMs ?? this.heartbeatIntervalMs),
    );
    const reclaimCuFloor =
      Math.ceil(
        ((activeCtx.rateUpperBound *
          (activeCtx.downloadMarginMinutes + activeCtx.reclaimMarginMinutes)) /
          60) *
          100,
      ) / 100;
    const cuThresholdMajor = Math.max(step.minRemainingCuThreshold ?? 0, reclaimCuFloor);

    let lastTickMs = this.clock().getTime();
    let consecutiveHeartbeatFailures = 0;
    let pauseLoggedOnce = false;

    while (!activeCtx.execDone && !activeCtx.abortController.signal.aborted) {
      await sleepMs(effectiveHeartbeatMs);
      if (activeCtx.execDone || activeCtx.abortController.signal.aborted) {
        break;
      }

      const nowMs = this.clock().getTime();
      const nowIso = new Date(nowMs).toISOString();
      const tickDeltaMs = nowMs - lastTickMs;
      lastTickMs = nowMs;

      // 1. Check Pause State (Pause MUST NOT stop running Colab supervision!)
      const isPaused = this.isProjectOrJobPaused(activeCtx.projectId, activeCtx.jobId);
      if (isPaused) {
        activeCtx.pausePreservesSupervisionNote =
          "项目/任务已暂停新派发；运行中的 Colab 长任务继续保持心跳监控、检查点拉取与按时自动回收释放。";
        if (!pauseLoggedOnce) {
          pauseLoggedOnce = true;
          this.appendMonitorLog(activeCtx, activeCtx.pausePreservesSupervisionNote);
          this.appendJobLog(
            activeCtx,
            "info",
            "supervision",
            activeCtx.pausePreservesSupervisionNote,
          );
        }
      } else {
        activeCtx.pausePreservesSupervisionNote = null;
      }

      // 2. Sleep / Clock-Jump Detection!
      if (tickDeltaMs >= this.sleepJumpThresholdMs) {
        activeCtx.clockJumpDetected = true;
        this.stats.clockJumpWakeChecks += 1;
        const jumpSec = Math.round(tickDeltaMs / 1000);
        const jumpMsg = `检测到系统休眠或时钟跳变（+${jumpSec}s），唤醒第一步立即查询后端 sessions 核实原自建实例 [${activeCtx.sessionName}] 状态。`;
        this.appendMonitorLog(activeCtx, jumpMsg);
        this.appendJobLog(activeCtx, "warn", "supervision", jumpMsg);

        const wakeSessions = await this.execControlled(
          activeCtx.executablePath,
          ["sessions"],
          this.controlTimeoutMs,
        );
        let aliveOnWake = false;
        if (!wakeSessions.timedOut && wakeSessions.exitCode === 0) {
          const parsedWake = parseColabSessionsOutput(wakeSessions.stdout);
          if (parsedWake.ok) {
            aliveOnWake = parsedWake.data.some(
              (s) =>
                s.sessionName === activeCtx.sessionName ||
                (activeCtx.endpoint !== null && s.endpoint === activeCtx.endpoint),
            );
          }
        }

        if (!aliveOnWake && !wakeSessions.timedOut && wakeSessions.exitCode === 0) {
          activeCtx.stopTriggerReason = "sleep_clock_jump";
          this.appendMonitorLog(
            activeCtx,
            `休眠唤醒核查后端 sessions 显示原自建实例 [${activeCtx.sessionName}] 已终止，将保留已归档检查点并完成释放核对。`,
          );
          activeCtx.abortController.abort({ kind: "sleep_clock_jump" });
          break;
        }

        if (nowMs >= activeCtx.proactiveStopMs) {
          activeCtx.stopTriggerReason = "sleep_clock_jump";
          activeCtx.proactiveStopInitiated = true;
          this.appendMonitorLog(
            activeCtx,
            `休眠唤醒后时钟已逼近或越过停止时限（${activeCtx.stopDeadlineAt}），原实例仍在运行，立即尝试抢救最后可读检查点并执行强制停机！`,
          );
          await this.drainPendingCheckpointsBounded(activeCtx, "休眠唤醒后抢救最后检查点");
          await this.triggerGracefulSaveAndConverge(activeCtx, "sleep_clock_jump", true);
          break;
        }
      }

      // 3. Drain any checkpoints emitted so far (bounded!)
      if (activeCtx.pendingCheckpoints.length > 0) {
        await this.drainPendingCheckpointsBounded(activeCtx, "周期检查点增量归档");
      }

      // 4. Live Heartbeat (`sessions` + `usage`)
      const [sessRes, usageRes] = await Promise.all([
        this.execControlled(activeCtx.executablePath, ["sessions"], this.controlTimeoutMs),
        this.execControlled(activeCtx.executablePath, ["usage"], this.controlTimeoutMs),
      ]);

      const sessionsOk = !sessRes.timedOut && sessRes.exitCode === 0;
      if (!sessionsOk) {
        consecutiveHeartbeatFailures += 1;
        activeCtx.heartbeatMissedCount += 1;
        const hbWarn = `长任务心跳失联（第 ${consecutiveHeartbeatFailures}/${this.maxHeartbeatRetries} 次）：后端 sessions 查询超时或异常，将在安全窗口内重连核实原自建实例。`;
        this.appendMonitorLog(activeCtx, hbWarn);
        this.appendJobLog(activeCtx, "warn", "supervision", hbWarn);
        this.persistMonitorSnapshot(activeCtx, "running");

        if (
          consecutiveHeartbeatFailures >= this.maxHeartbeatRetries ||
          nowMs >= activeCtx.proactiveStopMs
        ) {
          this.stats.heartbeatLossTeardowns += 1;
          activeCtx.stopTriggerReason = "heartbeat_lost";
          this.appendJobLog(
            activeCtx,
            "error",
            "supervision",
            `心跳连续失联 ${consecutiveHeartbeatFailures} 次或已逼近停止时限，立即触发强制停机与释放核验（无法确认释放时将保持 RELEASE_PENDING 持续告警）。`,
          );
          activeCtx.abortController.abort({ kind: "heartbeat_lost" });
          break;
        }
        continue;
      }

      if (consecutiveHeartbeatFailures > 0) {
        this.stats.heartbeatReconnects += 1;
        this.appendMonitorLog(
          activeCtx,
          `断网重连成功：已在后端 sessions 核实原自建实例 [${activeCtx.sessionName}] 存活，继续监管（未重开新实例）。`,
        );
        consecutiveHeartbeatFailures = 0;
      }
      activeCtx.lastHeartbeatAt = nowIso;

      // Update remaining CU estimate from elapsed upper bound & live usage
      const elapsedHours = Math.max(0, (nowMs - activeCtx.startedMs) / 3_600_000);
      const reservedCuMajor = activeCtx.reservedCuMinor / 100;
      let effectiveRemainingCu = Math.max(0, reservedCuMajor - elapsedHours * activeCtx.rateUpperBound);

      if (!usageRes.timedOut && usageRes.exitCode === 0) {
        const parsedUsage = parseColabUsageOutput(usageRes.stdout);
        if (parsedUsage.ok) {
          const observedDrop = Math.max(0, activeCtx.usageBefore.totalCu - parsedUsage.data.totalCu);
          effectiveRemainingCu = Math.min(
            effectiveRemainingCu,
            Math.max(0, reservedCuMajor - observedDrop),
            parsedUsage.data.totalCu,
          );
        }
      }
      activeCtx.estimatedRemainingCuMinor = Math.max(0, Math.round(effectiveRemainingCu * 100));

      // 5. Proactive Threshold Convergence (Approaching Deadline OR Low Remaining CU!)
      const hitTimeThreshold = nowMs >= activeCtx.proactiveStopMs;
      const hitCuThreshold = effectiveRemainingCu <= cuThresholdMajor;

      if ((hitTimeThreshold || hitCuThreshold) && !activeCtx.proactiveStopInitiated) {
        activeCtx.proactiveStopInitiated = true;
        const reason: ColabLongJobStopReason = hitTimeThreshold
          ? "time_threshold_proactive_save"
          : "cu_threshold_proactive_save";
        activeCtx.stopTriggerReason = reason;
        if (hitTimeThreshold) {
          this.stats.proactiveTimeStops += 1;
        } else {
          this.stats.proactiveCuStops += 1;
        }
        const thresholdMsg = hitTimeThreshold
          ? `已逼近硬停止时限（主动收敛线 ${activeCtx.proactiveStopAt}，保留下载 ${activeCtx.downloadMarginMinutes}m + 回收 ${activeCtx.reclaimMarginMinutes}m），主动下发优雅保存检查点指令并准备安全释放算力！`
          : `本任务估算剩余可用 CU（${effectiveRemainingCu.toFixed(
              2,
            )} CU）已触及安全回收阈值（≤ ${cuThresholdMajor.toFixed(
              2,
            )} CU），主动下发优雅保存检查点指令并准备安全释放算力！`;
        this.appendMonitorLog(activeCtx, thresholdMsg);
        this.appendJobLog(activeCtx, "warn", "supervision", thresholdMsg);

        await this.triggerGracefulSaveAndConverge(activeCtx, reason, false);
        break;
      }

      this.persistMonitorSnapshot(activeCtx, "running");
    }
  }

  private async triggerGracefulSaveAndConverge(
    activeCtx: ActiveLongJobContext,
    reason: ColabLongJobStopReason,
    fastMode: boolean,
  ): Promise<void> {
    activeCtx.currentStage = "正在主动保存最后可用检查点并收敛停机";
    this.persistMonitorSnapshot(activeCtx, "saving_checkpoint");

    // Upload lightweight graceful checkpoint trigger flag using strictly whitelisted `colab upload`
    const flagDir = path.join(this.stagingRootDir, activeCtx.jobId, activeCtx.stepId);
    fs.mkdirSync(flagDir, { recursive: true });
    const localFlagPath = path.join(flagDir, `save_flag_${crypto.randomBytes(4).toString("hex")}.json`);
    const remoteFlagPath = assertSafeColabRemotePath(
      `/content/aihub/${activeCtx.jobId}/${activeCtx.stepId}/aihub_save_checkpoint.flag`,
    );
    try {
      fs.writeFileSync(
        localFlagPath,
        JSON.stringify({ action: "save_checkpoint_and_stop", reason, at: this.clock().toISOString() }),
        "utf-8",
      );
      const upFlagRes = await this.execControlled(
        activeCtx.executablePath,
        ["upload", "-s", activeCtx.sessionName, localFlagPath, remoteFlagPath],
        Math.min(this.transferTimeoutMs, 3_000),
      );
      if (!upFlagRes.timedOut && upFlagRes.exitCode === 0) {
        this.stats.gracefulSaveFlagsUploaded += 1;
      }
    } catch {
      // Best-effort flag upload; bounded teardown still proceeds unconditionally!
    } finally {
      if (fs.existsSync(localFlagPath)) {
        try {
          fs.unlinkSync(localFlagPath);
        } catch {
          // Ignore cleanup failure
        }
      }
    }

    // Bounded wait for training script to flush its final checkpoint & exit cleanly
    const graceMs = fastMode
      ? Math.min(this.gracefulSaveWindowMs, 600)
      : this.gracefulSaveWindowMs;
    if (activeCtx.execPromise && !activeCtx.execDone) {
      await Promise.race([activeCtx.execPromise.catch(() => undefined), sleepMs(graceMs)]);
    }

    // If script has not exited within the bounded grace window, abort it cleanly to protect reclaim margin!
    if (!activeCtx.execDone && !activeCtx.abortController.signal.aborted) {
      activeCtx.abortController.abort({ kind: reason });
    }
  }

  /**
   * Strictly bounded checkpoint download & verification:
   *  - Enforces BOTH `maxDownloadRetries` AND `boundedDownloadWindowMs` AND remaining time before reclaim margin!
   *  - On `disk_full`, persistent download failure, or digest mismatch: preserves all previously archived
   *    valid checkpoints, records failure diagnostics, marks `downloadFailureBoundedTeardown = true`,
   *    and returns promptly so cloud VM teardown NEVER stalls!
   */
  private async drainPendingCheckpointsBounded(
    activeCtx: ActiveLongJobContext,
    reasonLabel: string,
  ): Promise<void> {
    if (activeCtx.pendingCheckpoints.length === 0) {
      return;
    }

    const windowStartRealMs = Date.now();
    const effectiveWindowMs = Math.min(
      this.boundedDownloadWindowMs,
      Math.max(300, activeCtx.downloadMarginMinutes * 60_000),
    );
    const stagingJobDir = path.join(this.stagingRootDir, activeCtx.jobId, activeCtx.stepId);
    fs.mkdirSync(stagingJobDir, { recursive: true });
    const baseRelDir = `${normalizeRelativeDir(activeCtx.outputDir)}/${activeCtx.jobId}/${activeCtx.stepId}/checkpoints`;

    while (activeCtx.pendingCheckpoints.length > 0) {
      const ckpt = activeCtx.pendingCheckpoints.shift()!;
      if (activeCtx.processedRemotePaths.has(ckpt.remotePath)) {
        continue;
      }
      activeCtx.processedRemotePaths.add(ckpt.remotePath);

      const relPath = `${baseRelDir}/${ckpt.fileName}`;
      const remoteArtifactRef = `colab://${activeCtx.sessionName}${ckpt.remotePath}`;
      const stagingFinalPath = path.join(stagingJobDir, ckpt.fileName);

      // Check bounded window BEFORE attempting download
      if (Date.now() - windowStartRealMs >= effectiveWindowMs) {
        activeCtx.downloadFailureBoundedTeardown = true;
        this.stats.checkpointsFailed += 1;
        this.stats.boundedDownloadTeardowns += 1;
        this.runtimeLedger.recordCheckpoint({
          checkpointId: `ckpt_${crypto.randomBytes(6).toString("hex")}`,
          runtimeId: activeCtx.runtimeId,
          projectId: activeCtx.projectId,
          jobId: activeCtx.jobId,
          stepId: activeCtx.stepId,
          fileName: ckpt.fileName,
          remotePath: ckpt.remotePath,
          relativePath: null,
          stagingFilePath: null,
          epoch: ckpt.epoch,
          trainStep: ckpt.trainStep,
          sizeBytes: ckpt.sizeBytes ?? 0,
          remoteSha256: ckpt.sha256,
          localSha256: null,
          digestMatched: false,
          archiveStatus: "download_failed",
          note: `${reasonLabel}超出受限下载回收窗口（${effectiveWindowMs}ms），已中止拉取以按时释放云端算力。`,
          savedAt: this.clock().toISOString(),
        });
        continue;
      }

      let archivedOk = false;
      let lastArchiveStatus: "download_failed" | "disk_full" | "corrupted" = "download_failed";
      let lastNote = "下载检查点失败";
      let lastLocalSha: string | null = null;
      let lastSizeBytes = 0;

      for (let attempt = 0; attempt <= this.maxDownloadRetries; attempt += 1) {
        const remainingWindowMs = effectiveWindowMs - (Date.now() - windowStartRealMs);
        if (remainingWindowMs <= 50) {
          lastNote = `已耗尽受限下载窗口（${effectiveWindowMs}ms），中止重试以按时释放云端算力。`;
          break;
        }

        const tempPartPath = path.join(
          stagingJobDir,
          `${ckpt.fileName}.${crypto.randomBytes(4).toString("hex")}.part`,
        );

        try {
          if (activeCtx.simulatedWriteFailure === "disk_full") {
            lastArchiveStatus = "disk_full";
            lastNote = `本地磁盘空间不足（ENOSPC），无法写入检查点 ${ckpt.fileName}；保留先前已落盘有效检查点并立即进入受限回收停机。`;
            break;
          }

          const dlRes = await this.execControlled(
            activeCtx.executablePath,
            ["download", "-s", activeCtx.sessionName, ckpt.remotePath, tempPartPath],
            Math.min(this.transferTimeoutMs, remainingWindowMs),
          );

          if (dlRes.timedOut || dlRes.exitCode !== 0) {
            const stderrClean = stripAnsi(dlRes.stderr || dlRes.stdout || "").trim();
            if (/ENOSPC|disk full|no space/i.test(stderrClean)) {
              lastArchiveStatus = "disk_full";
              lastNote = `磁盘空间不足（ENOSPC）导致检查点 ${ckpt.fileName} 落盘失败；已保留先前有效检查点并将按时释放云端实例。`;
              break;
            }
            lastArchiveStatus = "download_failed";
            lastNote = dlRes.timedOut
              ? `下载检查点 ${ckpt.fileName} 超时（受限窗口内第 ${attempt + 1} 次尝试）`
              : `下载检查点 ${ckpt.fileName} 失败（退出码 ${dlRes.exitCode ?? "unknown"}）：${sanitizeDisplayText(
                  stderrClean || "下载中断",
                  120,
                )}`;
            continue;
          }

          const inspection = inspectAndCommitDownloadedCheckpoint({
            tempPartPath,
            stagingFinalPath,
            fileName: ckpt.fileName,
            remoteSha256: ckpt.sha256,
            expectedSizeBytes: ckpt.sizeBytes,
            simulatedWriteFailure: activeCtx.simulatedWriteFailure,
          });

          if (!inspection.ok) {
            lastArchiveStatus =
              inspection.archiveStatus === "archived_verified"
                ? "download_failed"
                : inspection.archiveStatus;
            lastNote = inspection.note;
            lastLocalSha = inspection.localSha256;
            lastSizeBytes = inspection.sizeBytes;
            if (lastArchiveStatus === "disk_full") {
              break;
            }
            continue;
          }

          // Also atomically materialize directly into the project's safe output workspace!
          const mat = materializeArtifactAtomically({
            db: this.db,
            projectId: activeCtx.projectId,
            relativePath: relPath,
            contentBytes: inspection.bytes!,
            expectedSizeBytes: inspection.sizeBytes,
            expectedSha256: inspection.localSha256!,
          });

          if (!mat.ok) {
            lastArchiveStatus = /ENOSPC|磁盘空间不足/i.test(mat.errorMessage ?? "")
              ? "disk_full"
              : "download_failed";
            lastNote = mat.errorMessage ?? "检查点落盘至项目输出目录失败";
            if (lastArchiveStatus === "disk_full") {
              break;
            }
            continue;
          }

          // Verified & archived cleanly!
          archivedOk = true;
          this.stats.checkpointsDownloaded += 1;
          this.memoryStagingBytes.set(remoteArtifactRef, inspection.bytes!);
          const savedAt = this.clock().toISOString();

          this.runtimeLedger.recordCheckpoint({
            checkpointId: `ckpt_${crypto.randomBytes(6).toString("hex")}`,
            runtimeId: activeCtx.runtimeId,
            projectId: activeCtx.projectId,
            jobId: activeCtx.jobId,
            stepId: activeCtx.stepId,
            fileName: ckpt.fileName,
            remotePath: ckpt.remotePath,
            relativePath: relPath,
            stagingFilePath: stagingFinalPath,
            epoch: ckpt.epoch,
            trainStep: ckpt.trainStep,
            sizeBytes: inspection.sizeBytes,
            remoteSha256: inspection.remoteSha256,
            localSha256: inspection.localSha256,
            digestMatched: inspection.digestMatched,
            archiveStatus: "archived_verified",
            note: inspection.note,
            savedAt,
          });

          activeCtx.archivedCheckpointArtifacts.push({
            kind: "checkpoint",
            title: `Colab 检查点 ${ckpt.fileName}（第 ${ckpt.epoch ?? "?"} 轮 · step ${
              ckpt.trainStep ?? "?"
            }）`,
            relativePath: relPath,
            mimeType: ckpt.fileName.endsWith(".json") ? "application/json" : "application/octet-stream",
            sizeBytes: inspection.sizeBytes,
            sha256: inspection.localSha256!,
            verificationStatus: "verified",
            verificationNote: inspection.note,
            remoteRef: activeCtx.endpoint ?? activeCtx.sessionName,
            remoteArtifactRef,
            contentBytes: inspection.bytes!,
            isSimulated: false,
          });

          this.appendMonitorLog(
            activeCtx,
            `已归档检查点 ${ckpt.fileName}（${inspection.sizeBytes} B · SHA-256 ${inspection.localSha256!.slice(
              0,
              12,
            )}… · 远端/本地摘要一致）。`,
          );
          this.syncRuntimeUnsavedRiskNote(activeCtx);
          this.persistMonitorSnapshot(
            activeCtx,
            activeCtx.proactiveStopInitiated ? "saving_checkpoint" : "running",
          );
          break;
        } finally {
          if (fs.existsSync(tempPartPath)) {
            try {
              fs.unlinkSync(tempPartPath);
            } catch {
              // Ignore cleanup failure
            }
          }
        }
      }

      if (!archivedOk) {
        this.stats.checkpointsFailed += 1;
        activeCtx.downloadFailureBoundedTeardown = true;
        this.stats.boundedDownloadTeardowns += 1;
        this.runtimeLedger.recordCheckpoint({
          checkpointId: `ckpt_${crypto.randomBytes(6).toString("hex")}`,
          runtimeId: activeCtx.runtimeId,
          projectId: activeCtx.projectId,
          jobId: activeCtx.jobId,
          stepId: activeCtx.stepId,
          fileName: ckpt.fileName,
          remotePath: ckpt.remotePath,
          relativePath: null,
          stagingFilePath: null,
          epoch: ckpt.epoch,
          trainStep: ckpt.trainStep,
          sizeBytes: lastSizeBytes,
          remoteSha256: ckpt.sha256,
          localSha256: lastLocalSha,
          digestMatched: false,
          archiveStatus: lastArchiveStatus,
          note: lastNote,
          savedAt: this.clock().toISOString(),
        });
        this.appendMonitorLog(activeCtx, `[受限回收保护] ${lastNote}`);
        this.appendJobLog(activeCtx, "error", "supervision", `[受限回收保护] ${lastNote}`);

        // CRITICAL IRON LAW: If disk is full or download persistently fails mid-run, do NOT keep burning cloud GPU!
        if (!activeCtx.proactiveStopInitiated) {
          activeCtx.proactiveStopInitiated = true;
          activeCtx.stopTriggerReason = "download_bounded_teardown";
          if (!activeCtx.execDone && !activeCtx.abortController.signal.aborted) {
            activeCtx.abortController.abort({ kind: "download_bounded_teardown" });
          }
        }
        break;
      }
    }
  }

  private syncRuntimeUnsavedRiskNote(activeCtx: ActiveLongJobContext, extraNote?: string): void {
    const checkpoints = this.runtimeLedger.listCheckpointsForRuntime(activeCtx.runtimeId);
    const verified = checkpoints.filter((c) => c.archiveStatus === "archived_verified");
    const latest = verified.length > 0 ? verified[verified.length - 1]! : null;

    let unsavedFiles: string[];
    let checkpointNote: string;
    let summary: string;

    if (!latest) {
      unsavedFiles = [
        `第 ${activeCtx.currentEpoch} 轮（step ${activeCtx.currentTrainStep}）尚未落盘的训练权重与临时状态`,
      ];
      summary = `尚未归档任何检查点；当前已推进至第 ${activeCtx.currentEpoch} 轮（step ${activeCtx.currentTrainStep}），提前停止将优先尝试保存但存在未落盘进度丢失风险。`;
      checkpointNote = summary;
    } else {
      const deltaSteps = Math.max(0, activeCtx.currentTrainStep - (latest.trainStep ?? 0));
      const deltaEpochs = Math.max(0, activeCtx.currentEpoch - (latest.epoch ?? 0));
      unsavedFiles =
        deltaSteps > 0 || deltaEpochs > 0
          ? [
              `自最近检查点 ${latest.fileName}（第 ${latest.epoch ?? "?"} 轮 · step ${
                latest.trainStep ?? "?"
              }）以来新增的 ${deltaSteps} 步未保存权重增量`,
              ...(extraNote ? [extraNote] : []),
            ]
          : [`最新检查点 ${latest.fileName} 已归档，当前仅存在运行态内存缓冲`];
      summary = `最近已归档检查点：${latest.fileName}（第 ${latest.epoch ?? "?"} 轮 · step ${
        latest.trainStep ?? "?"
      } · SHA-256 ${latest.shortSha256}）；之后新增 ${deltaSteps} 步尚未落盘，提前停止可能丢失该段未保存进度。`;
      checkpointNote = summary;
    }

    activeCtx.unsavedProgressSummary = summary;

    try {
      this.db.runInTransaction((conn) => {
        conn
          .prepare(
            `UPDATE job_runtimes
             SET unsaved_files_json = ?,
                 checkpoint_note = ?,
                 updated_at = ?
             WHERE runtime_id = ? AND status = 'running'`,
          )
          .run(
            JSON.stringify(unsavedFiles.map((s) => sanitizeDisplayText(s, 140))),
            sanitizeDisplayText(checkpointNote, 220),
            this.clock().toISOString(),
            activeCtx.runtimeId,
          );
      });
    } catch {
      // Non-fatal if job_runtimes hasn't registered yet
    }
  }

  private persistMonitorSnapshot(
    activeCtx: ActiveLongJobContext,
    supervisionState:
      | "preparing"
      | "running"
      | "saving_checkpoint"
      | "stopping"
      | "completed"
      | "interrupted_recovered"
      | "release_pending"
      | "failed",
    trainingReportKind: ColabTrainingReportKind | null = null,
    stopTriggerReason: ColabLongJobStopReason | null = null,
  ): void {
    const nowMs = this.clock().getTime();
    const nowIso = new Date(nowMs).toISOString();
    const elapsedSeconds = Math.max(0, Math.round((nowMs - activeCtx.startedMs) / 1000));
    this.runtimeLedger.upsertLongJobMonitor({
      runtimeId: activeCtx.runtimeId,
      sessionName: activeCtx.sessionName,
      endpoint: activeCtx.endpoint,
      projectId: activeCtx.projectId,
      jobId: activeCtx.jobId,
      stepId: activeCtx.stepId,
      attemptId: activeCtx.attemptId,
      hardware: activeCtx.hardware,
      templateKind: activeCtx.templateKind,
      templateLabel: activeCtx.templateLabel,
      templateSha256: activeCtx.templateSha256,
      jobMode: activeCtx.jobMode,
      supervisionState,
      progressPercent: activeCtx.progressPercent,
      currentStage: activeCtx.currentStage,
      currentEpoch: activeCtx.currentEpoch,
      totalEpochs: activeCtx.totalEpochs,
      currentTrainStep: activeCtx.currentTrainStep,
      latestLogSummary: activeCtx.latestLogSummary,
      recentLogs: activeCtx.recentLogs,
      startedAt: activeCtx.startedAt,
      elapsedSeconds,
      stopDeadlineAt: activeCtx.stopDeadlineAt,
      proactiveStopAt: activeCtx.proactiveStopAt,
      provisionMarginMinutes: activeCtx.provisionMarginMinutes,
      downloadMarginMinutes: activeCtx.downloadMarginMinutes,
      reclaimMarginMinutes: activeCtx.reclaimMarginMinutes,
      reservedCuMinor: activeCtx.reservedCuMinor,
      estimatedRemainingCuMinor: activeCtx.estimatedRemainingCuMinor,
      lastHeartbeatAt: activeCtx.lastHeartbeatAt,
      heartbeatMissedCount: activeCtx.heartbeatMissedCount,
      clockJumpDetected: activeCtx.clockJumpDetected,
      downloadFailureBoundedTeardown: activeCtx.downloadFailureBoundedTeardown,
      pausePreservesSupervisionNote: activeCtx.pausePreservesSupervisionNote,
      unsavedProgressSummary: activeCtx.unsavedProgressSummary,
      trainingReportKind,
      stopTriggerReason: stopTriggerReason ?? activeCtx.stopTriggerReason,
      nowIso,
    });
  }

  private appendMonitorLog(activeCtx: ActiveLongJobContext, msg: string): void {
    const clean = sanitizeDisplayText(msg, 220);
    activeCtx.latestLogSummary = clean;
    activeCtx.recentLogs.push(clean);
    if (activeCtx.recentLogs.length > 12) {
      activeCtx.recentLogs.splice(0, activeCtx.recentLogs.length - 12);
    }
  }

  private appendJobLog(
    activeCtx: Pick<ActiveLongJobContext, "jobId" | "projectId" | "stepId">,
    level: "info" | "warn" | "error",
    category: "supervision" | "runtime" | "step",
    message: string,
  ): void {
    try {
      this.db.runInTransaction((conn) => {
        conn
          .prepare(
            `INSERT INTO job_logs (job_id, project_id, step_id, level, category, message, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            activeCtx.jobId,
            activeCtx.projectId,
            activeCtx.stepId,
            level,
            category,
            sanitizeDisplayText(message, 260),
            this.clock().toISOString(),
          );
      });
    } catch {
      // Ignore if job row is not present
    }
  }

  private isProjectOrJobPaused(projectId: string, jobId: string): boolean {
    const conn = this.db.getConnection();
    const proj = conn
      .prepare("SELECT dispatch_paused FROM project_dispatch_controls WHERE project_id = ?")
      .get(projectId) as { dispatch_paused: number } | undefined;
    if (proj && Boolean(proj.dispatch_paused)) {
      return true;
    }
    const job = conn
      .prepare("SELECT pause_requested_at FROM jobs WHERE job_id = ?")
      .get(jobId) as { pause_requested_at: string | null } | undefined;
    return Boolean(job?.pause_requested_at);
  }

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
    const ownedRow = this.runtimeLedger.isHubOwnedForJob({
      runtimeId: params.runtimeId,
      projectId: params.projectId,
      jobId: params.jobId,
      sessionName: params.sessionName,
    });
    if (!ownedRow) {
      this.stats.unrelatedStopAttempts += 1;
      return {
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
        summary: `已硬性拦截停机请求：实例 [${params.sessionName}] 不属于当前项目的 Hub 自建台账，严禁触碰无关实例。`,
        officialManageUrl: COLAB_OFFICIAL_URL,
        manualVerifySteps: buildDefaultManualVerifySteps(params.sessionName, params.endpoint),
      };
    }

    if (ownedRow.status === "released_verified") {
      const existing = this.runtimeLedger.getReleaseEvidence(ownedRow);
      if (existing?.verified) {
        return existing;
      }
    }

    const inFlight = this.releaseInFlight.get(params.runtimeId);
    if (inFlight) {
      return inFlight;
    }

    const work = this.executeReleaseAndVerifyInternal(
      params,
      ownedRow.endpoint ?? params.endpoint,
    ).finally(() => {
      if (this.releaseInFlight.get(params.runtimeId) === work) {
        this.releaseInFlight.delete(params.runtimeId);
      }
    });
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
      summary: `正在停止自建长任务实例 [${params.sessionName}] 并向后端 sessions 核实释放…`,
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
      const noCli: ColabReleaseEvidenceView = {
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
        summary: `无法定位 Colab CLI，实例 [${params.sessionName}] 保持 RELEASE_PENDING 持续告警。`,
        officialManageUrl: COLAB_OFFICIAL_URL,
        manualVerifySteps: buildDefaultManualVerifySteps(params.sessionName, knownEndpoint),
      };
      this.runtimeLedger.recordReleasePending({
        runtimeId: params.runtimeId,
        evidence: noCli,
        errorMessage: noCli.summary,
        nowIso: this.clock().toISOString(),
      });
      return noCli;
    }

    const safeSession = validateHubColabSessionName(params.sessionName);
    const stopRes = await this.execControlled(
      executablePath,
      ["stop", "-s", safeSession],
      this.stopTimeoutMs,
    );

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
          const unrelatedCount = parsedSessions.data.length;
          const summary = `后端 sessions 已于 ${verifiedIso} 证实长任务自建实例 [${safeSession}]${
            knownEndpoint ? `（${knownEndpoint}）` : ""
          } 已彻底释放；其余 ${unrelatedCount} 个无关实例完全保持原状${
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

        const aliveSummary = `停机未获后端证实（RELEASE_PENDING）：执行 stop 后，后端 sessions 仍显示自建长任务实例 [${safeSession}]（${stillAlive.endpoint} · ${stillAlive.hardware}）处于活动状态！消耗速率未归零，严禁标为已完成。`;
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

    const unconfirmedSummary = `停机后后端 sessions 核实失败（RELEASE_PENDING）：stop ${
      stopRes.timedOut ? "超时" : `退出码 ${stopRes.exitCode ?? "unknown"}`
    }，且后端 sessions 不可核实，无法确认长任务自建实例 [${safeSession}] 是否已释放！持续保持高优告警。`;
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
        const conservativeElapsedCu = Math.ceil(
          (toEstimateMinorCeil(params.rateUpperBound, UNIT_SCALES.colabCu) *
            params.elapsedMinutes) /
            60,
        );
        settledCuMinor = Math.min(reservedCu, Math.max(1, conservativeElapsedCu));
        settlementSource = "estimated";
        if (hasUnrelatedActive && deltaMinor > settledCuMinor) {
          externalBalanceNote = `账户存在其他无关活动实例（总变动 ${(deltaMinor / 100).toFixed(
            2,
          )} CU），已按隔离规则仅对本长任务采用保守估算。`;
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
    const activeCtx = this.activeContextsByAttempt.get(ctx.attemptId);
    if (activeCtx) {
      activeCtx.jobCancelRequested = true;
      activeCtx.stopTriggerReason = "job_cancelled";
      await this.triggerGracefulSaveAndConverge(activeCtx, "job_cancelled", true);
      await activeCtx.drainCheckpoints("任务取消前抢救检查点");
    }

    const ownedRow = this.runtimeLedger.getByAttemptId(ctx.attemptId);
    if (!ownedRow || ownedRow.status === "not_created") {
      return {
        attempted: true,
        cancellable: true,
        confirmed: true,
        possibleCharge: false,
        message: `步骤「${ctx.step.title}」在创建实例前已中止，无活动实例需要释放。`,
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
      reason: `取消任务触发强制回收：${ctx.reason}`,
    });

    if (evidence.verified) {
      return {
        attempted: true,
        cancellable: true,
        confirmed: true,
        possibleCharge: true,
        actualCosts: ctx.reservedCosts.map((c) => ({
          platform: c.platform,
          unitKey: c.unitKey,
          actualMinor:
            c.unitKey === "cu"
              ? Math.max(1, Math.round((c.minorUnits ?? 0) * 0.25))
              : c.unitKey === "duration_minutes"
                ? 1
                : c.minorUnits,
          basis: "estimated_conservative_settle",
        })),
        message: `已取消 Colab 长任务步骤「${ctx.step.title}」并经后端 sessions 核实释放自建实例 [${ownedRow.session_name}]。${evidence.summary}`,
      };
    }

    return {
      attempted: true,
      cancellable: true,
      confirmed: false,
      possibleCharge: true,
      message: `[RELEASE_PENDING] 取消长任务时停机尚未获后端 sessions 证实：${evidence.summary}`,
    };
  }

  async stopRuntime(ctx: RuntimeStopContext): Promise<RuntimeStopResult> {
    // 1. Strict ownership check: NEVER stop external or ownership-unknown runtimes!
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
        message: `已硬性拒绝停机：实例 ${ctx.runtimeId}（[${ctx.sessionName}]）不在当前项目的 Hub 自建台账中，严禁触碰无关实例。`,
      };
    }

    // Clear any takeover watchdog for this runtime
    const watchdog = this.takeoverWatchdogs.get(ctx.runtimeId);
    if (watchdog) {
      clearTimeout(watchdog);
      this.takeoverWatchdogs.delete(ctx.runtimeId);
    }

    if (ctx.mode === "manual_early_stop") {
      this.stats.manualEarlyStops += 1;
    }

    // 2. If active in-process, perform bounded best-effort graceful checkpoint save & retrieval before stopping!
    const activeCtx =
      this.activeContextsByRuntime.get(ctx.runtimeId) ??
      this.activeContextsByAttempt.get(ctx.attemptId);
    if (activeCtx) {
      activeCtx.manualEarlyStopRequested = ctx.mode === "manual_early_stop";
      activeCtx.stopTriggerReason =
        ctx.mode === "host_exiting"
          ? "host_exiting"
          : ctx.mode === "manual_early_stop"
            ? "manual_early_stop"
            : activeCtx.stopTriggerReason ?? "time_threshold_proactive_save";
      await this.triggerGracefulSaveAndConverge(activeCtx, activeCtx.stopTriggerReason, true);
      await activeCtx.drainCheckpoints("手动提前结束前抓取最后可用检查点");
    }

    // 3. Unconditional single-flight `stop -s <aihub-*>` + backend `sessions` verification!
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

    // Update long-job monitor status ONLY when not already finalized & release-verified!
    // (When executeStep already completed Phase 6 & 7 and WorkerEngine triggers post-step
    // completeScheduledRuntimeStop(mode='scheduled'), we MUST preserve the exact report kind,
    // supervision state, and stop trigger reason written by executeStep!)
    if (activeCtx) {
      activeCtx.currentStage = evidence.verified
        ? "已手动提前停止并核实释放（保留已归档检查点）"
        : "提前停止未获后端证实（RELEASE_PENDING）";
      this.persistMonitorSnapshot(
        activeCtx,
        evidence.verified ? "interrupted_recovered" : "release_pending",
        "interrupted_checkpoint_recovered",
        activeCtx.stopTriggerReason ?? "manual_early_stop",
      );
    } else {
      const monRow = this.runtimeLedger.getLongJobMonitorRowByRuntimeId(ctx.runtimeId);
      const alreadyFinalizedAndVerified =
        monRow !== null &&
        evidence.verified &&
        (monRow.supervision_state === "completed" ||
          monRow.supervision_state === "interrupted_recovered" ||
          monRow.supervision_state === "failed");
      if (monRow && !alreadyFinalizedAndVerified) {
        const nextTrigger: ColabLongJobStopReason =
          ctx.mode === "manual_early_stop"
            ? "manual_early_stop"
            : ctx.mode === "host_exiting"
              ? "host_exiting"
              : monRow.stop_trigger_reason ?? "time_threshold_proactive_save";
        this.updateMonitorAfterRecovery(
          monRow,
          evidence.verified ? "interrupted_recovered" : "release_pending",
          monRow.training_report_kind ?? "interrupted_checkpoint_recovered",
          nextTrigger,
          evidence.summary,
        );
      }
    }

    return {
      confirmed: evidence.verified,
      possibleCharge: !evidence.verified,
      stoppedAt: evidence.verifiedAt ?? undefined,
      message: evidence.summary,
    };
  }

  /**
   * Process-restart & manual reconciliation (`reconcileOnStartup` / `hub_control(reconcile)`):
   *  - Step 1 ALWAYS queries backend `colab sessions` for the original `aihub-...` instance!
   *  - NEVER creates a second VM!
   *  - If still alive & past proactive stop deadline (or release_pending/stopping): immediately
   *    reclaims & verifies release (or persists `RELEASE_PENDING` alert).
   *  - If still alive & within remaining deadline: takes over remaining supervision with a
   *    bounded watchdog timer so deadline reclamation is guaranteed even after restart!
   *  - If absent from `sessions`: verifies release, recovers archived checkpoints + report!
   */
  async lookupRemoteAttempt(ctx: RemoteAttemptLookupContext): Promise<RemoteAttemptLookupResult> {
    this.stats.restartReconcileChecks += 1;

    const ownedRow =
      this.runtimeLedger.getByAttemptId(ctx.attemptId) ??
      this.runtimeLedger.getByJobAndStep(ctx.jobId, ctx.stepId);
    const monRow =
      this.runtimeLedger.getLongJobMonitorRowByAttemptId(ctx.attemptId) ??
      this.runtimeLedger.getLongJobMonitorRowByJobAndStep(ctx.jobId, ctx.stepId);

    if (!ownedRow) {
      return {
        state: "unknown",
        remoteTaskId: ctx.remoteRef,
        note: "未在 colab_owned_runtimes 中找到原长任务实例记录，请前往 Colab 官方管理页核查。",
      };
    }

    const located = await this.runner.locate();
    if (!located.found) {
      return {
        state: "unknown",
        remoteTaskId: ownedRow.endpoint ?? ownedRow.session_name,
        note: `[RELEASE_PENDING] 重启恢复未检测到本机 Colab CLI，无法核实原实例 [${ownedRow.session_name}] 状态。`,
      };
    }

    const sessionsRes = await this.execControlled(
      located.executablePath,
      ["sessions"],
      this.controlTimeoutMs,
    );
    if (sessionsRes.timedOut || sessionsRes.exitCode !== 0) {
      const isReleasePending =
        ownedRow.status === "release_pending" ||
        monRow?.supervision_state === "release_pending" ||
        monRow?.supervision_state === "stopping" ||
        (monRow ? this.clock().getTime() >= Date.parse(monRow.proactive_stop_at) : false);
      return {
        state: "unknown",
        remoteTaskId: ownedRow.endpoint ?? ownedRow.session_name,
        note: isReleasePending
          ? `[RELEASE_PENDING] 进程重启核查后端 sessions 失败/超时，无法确认原长任务实例 [${ownedRow.session_name}] 是否已释放，持续保持高优告警！`
          : `进程重启核查后端 sessions 超时/失败，保持待对账与预留冻结（绝不重开新实例）。`,
      };
    }

    const parsedSessions = parseColabSessionsOutput(sessionsRes.stdout);
    if (!parsedSessions.ok) {
      return {
        state: "unknown",
        remoteTaskId: ownedRow.endpoint ?? ownedRow.session_name,
        note: `对账解析后端 sessions 失败：${parsedSessions.reason}`,
      };
    }

    const matched = parsedSessions.data.find(
      (s) =>
        s.sessionName === ownedRow.session_name ||
        (ownedRow.endpoint !== null && s.endpoint === ownedRow.endpoint),
    );
    const nowMs = this.clock().getTime();
    const nowIso = new Date(nowMs).toISOString();

    if (matched) {
      const proactiveStopMs = monRow ? Date.parse(monRow.proactive_stop_at) : 0;
      const shouldReclaimNow =
        ownedRow.status === "release_pending" ||
        monRow?.supervision_state === "release_pending" ||
        monRow?.supervision_state === "stopping" ||
        monRow?.supervision_state === "saving_checkpoint" ||
        (Number.isFinite(proactiveStopMs) && nowMs >= proactiveStopMs);

      if (shouldReclaimNow) {
        // Past deadline or previously stopping/release_pending -> stop & verify release NOW!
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
          reason: "进程重启对账发现原长任务实例已达停止线或待释放状态，立即执行受控停机并核实释放",
        });

        if (!retryEvidence.verified) {
          if (monRow) {
            this.updateMonitorAfterRecovery(
              monRow,
              "release_pending",
              "interrupted_checkpoint_recovered",
              "sleep_clock_jump",
              retryEvidence.summary,
            );
          }
          return {
            state: "unknown",
            remoteTaskId: matched.endpoint,
            note: `[RELEASE_PENDING] ${retryEvidence.summary}`,
          };
        }

        // Release verified after restart! Build recovered checkpoints & delivery report!
        return this.buildRecoveredLookupSucceeded({
          ctx,
          ownedRow,
          monRow,
          evidence: retryEvidence,
          nowIso,
        });
      }

      // Still alive AND within remaining time window -> take over remaining deadline supervision!
      this.runtimeLedger.bindRuntimeEndpoint({
        runtimeId: ownedRow.runtime_id,
        endpoint: matched.endpoint,
        status: "active",
        nowIso,
      });
      if (monRow) {
        this.updateMonitorAfterRecovery(
          monRow,
          "running",
          null,
          null,
          `进程重启后已通过后端 sessions 找回原自建实例 [${ownedRow.session_name}]（${matched.endpoint}）仍在运行，已接管剩余时限监管（绝不重开新实例）。`,
        );
        this.scheduleRecoveredRuntimeWatchdog({
          executablePath: located.executablePath,
          monRow,
          ownedEndpoint: matched.endpoint,
          delayMs: Math.max(50, proactiveStopMs - nowMs),
        });
      }
      return {
        state: "found_running",
        remoteTaskId: matched.endpoint,
        note: `进程重启后经后端 sessions 核实原长任务自建实例 [${ownedRow.session_name}]（${matched.endpoint}）仍在运行中，已接管剩余时限监管（硬停止时限：${
          monRow?.stop_deadline_at ?? "未知"
        }；绝不重复创建实例）。`,
      };
    }

    // Backend sessions confirms original instance is NO LONGER active!
    if (ownedRow.exec_count === 0 && ownedRow.status === "creating") {
      this.runtimeLedger.recordNotCreated({
        runtimeId: ownedRow.runtime_id,
        reason: "对账核实原长任务自建实例从未创建，已安全退回预留。",
        nowIso,
      });
      return {
        state: "confirmed_not_submitted",
        note: `后端 sessions 已核实自建会话 [${ownedRow.session_name}] 从未创建实例，可安全退回预留。`,
      };
    }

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
      summary: `进程重启对账查询后端 sessions 已于 ${nowIso} 证实原长任务自建实例 [${ownedRow.session_name}] 已释放（无关实例 ${parsedSessions.data.length} 个保持原状）。`,
      officialManageUrl: COLAB_OFFICIAL_URL,
      manualVerifySteps: [],
    };
    this.runtimeLedger.recordReleaseVerified({
      runtimeId: ownedRow.runtime_id,
      evidence: verifiedEvidence,
      nowIso,
    });

    return this.buildRecoveredLookupSucceeded({
      ctx,
      ownedRow,
      monRow,
      evidence: verifiedEvidence,
      nowIso,
    });
  }

  private scheduleRecoveredRuntimeWatchdog(params: {
    executablePath: string;
    monRow: StoredColabLongJobMonitorRow;
    ownedEndpoint: string;
    delayMs: number;
  }): void {
    const runtimeId = params.monRow.runtime_id;
    const prev = this.takeoverWatchdogs.get(runtimeId);
    if (prev) {
      clearTimeout(prev);
    }
    // Cap timer delay to safe 32-bit signed int range
    const safeDelay = Math.min(Math.max(50, params.delayMs), 2_147_000_000);
    const timer = setTimeout(() => {
      this.takeoverWatchdogs.delete(runtimeId);
      void this.releaseOwnedRuntimeAndVerify({
        executablePath: params.executablePath,
        runtimeId,
        projectId: params.monRow.project_id,
        jobId: params.monRow.job_id,
        stepId: params.monRow.step_id,
        attemptId: params.monRow.attempt_id,
        sessionName: params.monRow.session_name,
        endpoint: params.ownedEndpoint,
        hardware: params.monRow.hardware,
        reason: "重启接管监管到期，自动触发自建长任务实例停机并核实后端释放",
      }).then((ev) => {
        this.updateMonitorAfterRecovery(
          params.monRow,
          ev.verified ? "interrupted_recovered" : "release_pending",
          "interrupted_checkpoint_recovered",
          "time_threshold_proactive_save",
          ev.summary,
        );
      });
    }, safeDelay);
    timer.unref();
    this.takeoverWatchdogs.set(runtimeId, timer);
  }

  private buildRecoveredLookupSucceeded(params: {
    ctx: RemoteAttemptLookupContext;
    ownedRow: NonNullable<ReturnType<ColabRuntimeLedger["getByAttemptId"]>>;
    monRow: StoredColabLongJobMonitorRow | null;
    evidence: ColabReleaseEvidenceView;
    nowIso: string;
  }): RemoteAttemptLookupResult {
    const { ctx, ownedRow, monRow, evidence, nowIso } = params;

    // Update job_runtimes to stopped_scheduled so RELEASE_PENDING clears cleanly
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
      ).run(nowIso, evidence.summary, nowIso, ownedRow.runtime_id);
      this.db.bumpStateVersionInTx();
    });

    const checkpoints = this.runtimeLedger.listCheckpointsForRuntime(ownedRow.runtime_id);
    const storedCkpts = this.runtimeLedger.listStoredCheckpointRowsForRuntime(ownedRow.runtime_id);
    const recoveredArtifacts: SimulatedArtifactDraft[] = [];

    for (const row of storedCkpts) {
      if (row.archive_status !== "archived_verified" || !row.relative_path) {
        continue;
      }
      const bytes = this.readStagedBytesByPath(
        `colab://${ownedRow.session_name}${row.remote_path}`,
        row.staging_file_path,
      );
      if (bytes && bytes.byteLength > 0) {
        const sha = sha256Buffer(bytes);
        recoveredArtifacts.push({
          kind: "checkpoint",
          title: `Colab 检查点 ${row.file_name}（重启恢复）`,
          relativePath: row.relative_path,
          mimeType: row.file_name.endsWith(".json") ? "application/json" : "application/octet-stream",
          sizeBytes: bytes.byteLength,
          sha256: sha,
          verificationStatus: "verified",
          verificationNote: `重启恢复校验通过（SHA-256 ${sha.slice(0, 12)}…，未重跑脚本）。`,
          remoteRef: ownedRow.endpoint ?? ownedRow.session_name,
          remoteArtifactRef: `colab://${ownedRow.session_name}${row.remote_path}`,
          contentBytes: bytes,
          isSimulated: false,
        });
      }
    }

    const reportKind: ColabTrainingReportKind =
      monRow?.training_report_kind ?? "interrupted_checkpoint_recovered";
    if (monRow) {
      this.updateMonitorAfterRecovery(
        monRow,
        reportKind === "interrupted_checkpoint_recovered" ? "interrupted_recovered" : "completed",
        reportKind,
        monRow.stop_trigger_reason ?? "sleep_clock_jump",
        evidence.summary,
      );
      const { bytes: reportBytes, sha256: reportSha } = buildColabLongJobDeliveryReport({
        trainingReportKind: reportKind,
        stopTriggerReason: monRow.stop_trigger_reason ?? "sleep_clock_jump",
        jobId: ctx.jobId,
        stepId: ctx.stepId,
        runtimeId: ownedRow.runtime_id,
        sessionName: ownedRow.session_name,
        endpoint: ownedRow.endpoint,
        hardware: ownedRow.hardware,
        templateKind: monRow.template_kind,
        templateLabel: monRow.template_label,
        templateSha256: monRow.template_sha256,
        startedAt: monRow.started_at,
        finishedAt: nowIso,
        elapsedSeconds: Number(monRow.elapsed_seconds),
        stopDeadlineAt: monRow.stop_deadline_at,
        proactiveStopAt: monRow.proactive_stop_at,
        provisionMarginMinutes: Number(monRow.provision_margin_minutes),
        downloadMarginMinutes: Number(monRow.download_margin_minutes),
        reclaimMarginMinutes: Number(monRow.reclaim_margin_minutes),
        reservedCuDisplay: `${(Number(monRow.reserved_cu_minor) / 100).toFixed(2)} CU`,
        settledCuDisplay: `${(Number(ownedRow.reserved_cu_minor) / 100).toFixed(2)} CU`,
        progressPercent: Number(monRow.progress_percent),
        currentEpoch: Number(monRow.current_epoch),
        totalEpochs: monRow.total_epochs !== null ? Number(monRow.total_epochs) : null,
        currentTrainStep: Number(monRow.current_train_step),
        currentStage: "进程重启后已核实释放并恢复检查点",
        heartbeatMissedCount: Number(monRow.heartbeat_missed_count),
        clockJumpDetected: Boolean(monRow.clock_jump_detected),
        downloadFailureBoundedTeardown: Boolean(monRow.download_failure_bounded_teardown),
        optionalDriveArchiveSkipped: false,
        checkpoints,
        releaseEvidence: evidence,
      });
      const baseRelDir = `${normalizeRelativeDir(ctx.outputDir)}/${ctx.jobId}/${ctx.stepId}`;
      recoveredArtifacts.push({
        kind: "training_report",
        title: `Colab 长任务交付报告（${COLAB_TRAINING_REPORT_KIND_LABELS[reportKind]}）`,
        relativePath: `${baseRelDir}/colab-long-job-report.json`,
        mimeType: "application/json",
        sizeBytes: reportBytes.byteLength,
        sha256: reportSha,
        verificationStatus: "verified",
        verificationNote: `【${COLAB_TRAINING_REPORT_KIND_LABELS[reportKind]}】进程重启后已核实后端释放并保留检查点摘要。`,
        remoteRef: ownedRow.endpoint ?? ownedRow.session_name,
        remoteArtifactRef: `colab://${ownedRow.session_name}/content/aihub/${ctx.jobId}/${ctx.stepId}/colab-long-job-report.json`,
        contentBytes: reportBytes,
        isSimulated: false,
      });
    }

    return {
      state: "found_succeeded",
      remoteTaskId: ownedRow.endpoint ?? ownedRow.session_name,
      settlementSource: "estimated",
      actualCosts: ctx.reservedCosts.map((c) => ({
        platform: c.platform,
        unitKey: c.unitKey,
        actualMinor: c.minorUnits,
        basis: "estimated_conservative_settle",
      })),
      artifacts: recoveredArtifacts,
      note: evidence.summary,
    };
  }

  private updateMonitorAfterRecovery(
    monRow: StoredColabLongJobMonitorRow,
    supervisionState:
      | "running"
      | "completed"
      | "interrupted_recovered"
      | "release_pending",
    trainingReportKind: ColabTrainingReportKind | null,
    stopTriggerReason: ColabLongJobStopReason | null,
    summaryNote: string,
  ): void {
    const nowIso = this.clock().toISOString();
    let logs: string[] = [];
    try {
      logs = JSON.parse(monRow.recent_logs_json) as string[];
    } catch {
      logs = [];
    }
    logs.push(sanitizeDisplayText(summaryNote, 220));
    this.runtimeLedger.upsertLongJobMonitor({
      runtimeId: monRow.runtime_id,
      sessionName: monRow.session_name,
      endpoint: monRow.endpoint,
      projectId: monRow.project_id,
      jobId: monRow.job_id,
      stepId: monRow.step_id,
      attemptId: monRow.attempt_id,
      hardware: monRow.hardware,
      templateKind: monRow.template_kind,
      templateLabel: monRow.template_label,
      templateSha256: monRow.template_sha256,
      jobMode: monRow.job_mode,
      supervisionState,
      progressPercent: Number(monRow.progress_percent),
      currentStage:
        supervisionState === "release_pending"
          ? "待释放核实（RELEASE_PENDING）"
          : supervisionState === "running"
            ? "进程重启后接管监管运行中"
            : "已核实释放并完成检查点恢复",
      currentEpoch: Number(monRow.current_epoch),
      totalEpochs: monRow.total_epochs !== null ? Number(monRow.total_epochs) : null,
      currentTrainStep: Number(monRow.current_train_step),
      latestLogSummary: sanitizeDisplayText(summaryNote, 240),
      recentLogs: logs.slice(-12),
      startedAt: monRow.started_at,
      elapsedSeconds: Math.max(
        Number(monRow.elapsed_seconds),
        Math.round((this.clock().getTime() - Date.parse(monRow.started_at)) / 1000),
      ),
      stopDeadlineAt: monRow.stop_deadline_at,
      proactiveStopAt: monRow.proactive_stop_at,
      provisionMarginMinutes: Number(monRow.provision_margin_minutes),
      downloadMarginMinutes: Number(monRow.download_margin_minutes),
      reclaimMarginMinutes: Number(monRow.reclaim_margin_minutes),
      reservedCuMinor: Number(monRow.reserved_cu_minor),
      estimatedRemainingCuMinor: Number(monRow.estimated_remaining_cu_minor),
      lastHeartbeatAt: nowIso,
      heartbeatMissedCount: Number(monRow.heartbeat_missed_count),
      clockJumpDetected: Boolean(monRow.clock_jump_detected),
      downloadFailureBoundedTeardown: Boolean(monRow.download_failure_bounded_teardown),
      pausePreservesSupervisionNote: monRow.pause_preserves_supervision_note,
      unsavedProgressSummary: monRow.unsaved_progress_summary,
      trainingReportKind: trainingReportKind ?? monRow.training_report_kind,
      stopTriggerReason: stopTriggerReason ?? monRow.stop_trigger_reason,
      nowIso,
    });
  }

  async downloadRemoteArtifact(
    ctx: RemoteArtifactDownloadContext,
  ): Promise<RemoteArtifactDownloadResult> {
    const ownedRow =
      this.runtimeLedger.getByAttemptId(ctx.attemptId) ??
      this.runtimeLedger.getByJobAndStep(ctx.jobId, ctx.stepId);
    if (!ownedRow) {
      return {
        ok: false,
        code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        reason: "未找到对应的 Colab 长任务自建运行时记录，禁止用重跑训练代替补下载。",
        nextAction: "请核对任务记录与已保留检查点。",
      };
    }

    const storedCkpts = this.runtimeLedger.listStoredCheckpointRowsForRuntime(ownedRow.runtime_id);
    const matchedCkpt = storedCkpts.find(
      (c) =>
        `colab://${ownedRow.session_name}${c.remote_path}` === ctx.remoteArtifactRef ||
        c.relative_path === ctx.relativePath,
    );
    if (matchedCkpt) {
      const bytes = this.readStagedBytesByPath(ctx.remoteArtifactRef, matchedCkpt.staging_file_path);
      if (bytes && bytes.byteLength > 0) {
        const sha = sha256Buffer(bytes);
        if (!ctx.expectedSha256 || sha === ctx.expectedSha256) {
          return {
            ok: true,
            contentBytes: bytes,
            expectedSizeBytes: bytes.byteLength,
            expectedSha256: sha,
            artifactWriteFailure: ctx.simulation?.artifactWriteFailure ?? "none",
            note: `已从本地暂存校验副本补取原检查点 ${matchedCkpt.file_name}（绝未重新执行训练脚本）。`,
          };
        }
      }
    }

    const outputs = this.runtimeLedger.getRemoteOutputs(ownedRow);
    const matchedOut = outputs.find(
      (o) => o.remoteArtifactRef === ctx.remoteArtifactRef || o.relativePath === ctx.relativePath,
    );
    if (matchedOut) {
      const bytes = this.readStagedBytesByPath(ctx.remoteArtifactRef, matchedOut.stagingFilePath ?? null);
      if (bytes && bytes.byteLength > 0) {
        const sha = sha256Buffer(bytes);
        return {
          ok: true,
          contentBytes: bytes,
          expectedSizeBytes: bytes.byteLength,
          expectedSha256: sha,
          artifactWriteFailure: ctx.simulation?.artifactWriteFailure ?? "none",
          note: `已从本地暂存校验副本补取原长任务报告（绝未重新执行训练脚本）。`,
        };
      }
    }

    return {
      ok: false,
      code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
      reason: `未能补取原产物 ${ctx.remoteArtifactRef}（已拒绝重跑训练脚本）。`,
      nextAction: "请确认本地磁盘空间充足并核查已保留的检查点归档。",
    };
  }

  private readStagedBytesByPath(ref: string, stagingPath: string | null): Uint8Array | null {
    const inMem = this.memoryStagingBytes.get(ref);
    if (inMem && inMem.byteLength > 0) {
      return inMem;
    }
    if (stagingPath && fs.existsSync(stagingPath)) {
      try {
        return fs.readFileSync(stagingPath);
      } catch {
        return null;
      }
    }
    return null;
  }
}

export interface ColabCombinedStepDriverOptions {
  shortDriver: ColabShortJobDriver;
  longDriver: ColabLongJobDriver;
  runtimeLedger: ColabRuntimeLedger;
  // V10 (#30)
  standaloneDriver?: ColabStandaloneRuntimeDriver;
  // V12 (#32)
  reuseDriver?: ColabRuntimeReuseDriver;
}

/**
 * Facade driver cleanly routing Colab steps between T09 `ColabShortJobDriver` (100% preserved!),
 * T10 `ColabLongJobDriver` (long supervised training/trial jobs with checkpoints),
 * V10 `ColabStandaloneRuntimeDriver` (script-less standalone runtime launch & release verification), and
 * V12 `ColabRuntimeReuseDriver` (manual runtime reuse for scripts & notebooks),
 * including cold-restart persistence routing via ledger tables.
 */
export class ColabCombinedStepDriver implements StepExecutionDriver {
  readonly mode = "real" as const;
  private readonly shortDriver: ColabShortJobDriver;
  private readonly longDriver: ColabLongJobDriver;
  private readonly runtimeLedger: ColabRuntimeLedger;
  // V10 (#30)
  private readonly standaloneDriver?: ColabStandaloneRuntimeDriver;
  // V12 (#32)
  private readonly reuseDriver?: ColabRuntimeReuseDriver;

  constructor(options: ColabCombinedStepDriverOptions) {
    this.shortDriver = options.shortDriver;
    this.longDriver = options.longDriver;
    this.runtimeLedger = options.runtimeLedger;
    this.standaloneDriver = options.standaloneDriver;
    this.reuseDriver = options.reuseDriver;
  }

  // V12 (#32): Route reuseRuntimeId steps & cold-restart lookups cleanly to ColabRuntimeReuseDriver
  private isReuseByStepOrLedger(params: {
    step?: PlanStepInput;
    attemptId?: string;
    jobId?: string;
    stepId?: string;
  }): boolean {
    if (!this.reuseDriver) return false;
    if (isColabReuseStep(params.step)) return true;
    if (params.attemptId && this.reuseDriver.handoffLedger.getByAttemptId(params.attemptId)) {
      return true;
    }
    if (
      params.jobId &&
      params.stepId &&
      this.reuseDriver.handoffLedger.getByJobAndStep(params.jobId, params.stepId)
    ) {
      return true;
    }
    return false;
  }

  // V10 (#30)
  private isStandaloneByStepOrLedger(params: {
    step?: PlanStepInput;
    attemptId?: string;
    runtimeId?: string;
    jobId?: string;
    stepId?: string;
  }): boolean {
    if (!this.standaloneDriver) return false;
    if (params.step?.action === "colab:provision_runtime") return true;
    if (params.runtimeId && params.runtimeId.startsWith("rt_colab_std_")) return true;
    if (
      params.runtimeId &&
      this.standaloneDriver.standaloneLedger.getByRuntimeId(params.runtimeId)
    ) {
      return true;
    }
    if (
      params.attemptId &&
      this.standaloneDriver.standaloneLedger.getByAttemptId(params.attemptId)
    ) {
      return true;
    }
    if (
      params.jobId &&
      params.stepId &&
      this.standaloneDriver.standaloneLedger.getByJobAndStep(params.jobId, params.stepId)
    ) {
      return true;
    }
    return false;
  }

  private isLongJobByStepOrLedger(params: {
    step?: PlanStepInput;
    attemptId?: string;
    runtimeId?: string;
    jobId?: string;
    stepId?: string;
  }): boolean {
    if (params.step && isColabLongJobStep(params.step)) {
      return true;
    }
    if (params.runtimeId && this.runtimeLedger.getLongJobMonitorRowByRuntimeId(params.runtimeId)) {
      return true;
    }
    if (params.attemptId && this.runtimeLedger.getLongJobMonitorRowByAttemptId(params.attemptId)) {
      return true;
    }
    if (
      params.jobId &&
      params.stepId &&
      this.runtimeLedger.getLongJobMonitorRowByJobAndStep(params.jobId, params.stepId)
    ) {
      return true;
    }
    return false;
  }

  resolveStepMode(
    _projectId: string,
    _step: PlanStepInput,
    _simulationOverride?: StepSimulationOverride,
  ): "simulated" | "real" {
    return "real";
  }

  async quoteStep(ctx: StepQuoteContext): Promise<StepLiveQuote> {
    if (this.isReuseByStepOrLedger({ step: ctx.step })) {
      return this.reuseDriver!.quoteStep(ctx);
    }
    if (this.isStandaloneByStepOrLedger({ step: ctx.step })) {
      return this.standaloneDriver!.quoteStep(ctx);
    }
    return this.isLongJobByStepOrLedger({ step: ctx.step })
      ? this.longDriver.quoteStep(ctx)
      : this.shortDriver.quoteStep(ctx);
  }

  async executeStep(ctx: StepExecutionContext): Promise<StepExecutionOutcome> {
    if (this.isReuseByStepOrLedger({ step: ctx.step, attemptId: ctx.attemptId })) {
      return this.reuseDriver!.executeStep(ctx);
    }
    if (this.isStandaloneByStepOrLedger({ step: ctx.step, attemptId: ctx.attemptId })) {
      return this.standaloneDriver!.executeStep(ctx);
    }
    return this.isLongJobByStepOrLedger({ step: ctx.step, attemptId: ctx.attemptId })
      ? this.longDriver.executeStep(ctx)
      : this.shortDriver.executeStep(ctx);
  }

  async cancelStep(ctx: StepCancelContext): Promise<StepCancelResult> {
    if (
      this.isReuseByStepOrLedger({
        step: ctx.step,
        attemptId: ctx.attemptId,
        jobId: ctx.jobId,
        stepId: ctx.stepId,
      })
    ) {
      return this.reuseDriver!.cancelStep(ctx);
    }
    if (
      this.isStandaloneByStepOrLedger({
        step: ctx.step,
        attemptId: ctx.attemptId,
        jobId: ctx.jobId,
        stepId: ctx.stepId,
      })
    ) {
      return this.standaloneDriver!.cancelStep(ctx);
    }
    return this.isLongJobByStepOrLedger({
      step: ctx.step,
      attemptId: ctx.attemptId,
      jobId: ctx.jobId,
      stepId: ctx.stepId,
    })
      ? this.longDriver.cancelStep(ctx)
      : this.shortDriver.cancelStep(ctx);
  }

  async stopRuntime(ctx: RuntimeStopContext): Promise<RuntimeStopResult> {
    if (
      this.isReuseByStepOrLedger({
        attemptId: ctx.attemptId,
        jobId: ctx.jobId,
        stepId: ctx.stepId,
      })
    ) {
      return this.reuseDriver!.stopRuntime(ctx);
    }
    if (
      this.isStandaloneByStepOrLedger({
        runtimeId: ctx.runtimeId,
        attemptId: ctx.attemptId,
        jobId: ctx.jobId,
        stepId: ctx.stepId,
      })
    ) {
      return this.standaloneDriver!.stopRuntime(ctx);
    }
    return this.isLongJobByStepOrLedger({
      runtimeId: ctx.runtimeId,
      attemptId: ctx.attemptId,
      jobId: ctx.jobId,
      stepId: ctx.stepId,
    })
      ? this.longDriver.stopRuntime(ctx)
      : this.shortDriver.stopRuntime(ctx);
  }

  async lookupRemoteAttempt(ctx: RemoteAttemptLookupContext): Promise<RemoteAttemptLookupResult> {
    if (
      this.isReuseByStepOrLedger({
        step: ctx.step,
        attemptId: ctx.attemptId,
        jobId: ctx.jobId,
        stepId: ctx.stepId,
      })
    ) {
      return this.reuseDriver!.lookupRemoteAttempt(ctx);
    }
    if (
      this.isStandaloneByStepOrLedger({
        step: ctx.step,
        attemptId: ctx.attemptId,
        jobId: ctx.jobId,
        stepId: ctx.stepId,
      })
    ) {
      return this.standaloneDriver!.lookupRemoteAttempt(ctx);
    }
    return this.isLongJobByStepOrLedger({
      step: ctx.step,
      attemptId: ctx.attemptId,
      jobId: ctx.jobId,
      stepId: ctx.stepId,
    })
      ? this.longDriver.lookupRemoteAttempt(ctx)
      : this.shortDriver.lookupRemoteAttempt(ctx);
  }

  async downloadRemoteArtifact(
    ctx: RemoteArtifactDownloadContext,
  ): Promise<RemoteArtifactDownloadResult> {
    if (
      this.isReuseByStepOrLedger({
        attemptId: ctx.attemptId,
        jobId: ctx.jobId,
        stepId: ctx.stepId,
      })
    ) {
      return this.reuseDriver!.downloadRemoteArtifact(ctx);
    }
    return this.isLongJobByStepOrLedger({
      attemptId: ctx.attemptId,
      jobId: ctx.jobId,
      stepId: ctx.stepId,
    })
      ? this.longDriver.downloadRemoteArtifact(ctx)
      : this.shortDriver.downloadRemoteArtifact(ctx);
  }

  close(): void {
    this.longDriver.close();
  }
}
