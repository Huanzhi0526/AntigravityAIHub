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
  type PolicyEngine,
} from "../../policy/index.js";
import {
  COLAB_POST_RUN_POLICY_LABELS,
  COLAB_RUNTIME_HANDOFF_STATUS_LABELS,
  COLAB_RUNTIME_RELEASE_STATUS_LABELS,
  HUB_ERROR_CODES,
  sanitizeDisplayText,
  type ColabApprovedScriptSummary,
  type ColabPostRunPolicy,
  type ColabReleaseEvidenceView,
  type ColabRuntimeControlCapability,
  type ColabRuntimeHandoffStatus,
  type ColabRuntimeHandoffView,
  type ColabRuntimeReleaseStatus,
  type ColabTemplateKind,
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
import {
  inferColabTemplateKind,
  sha256Buffer,
  validateColabTemplateFile,
} from "./checkpoint-inspector.js";
import { ProcessColabExecRunner } from "./exec-runner.js";
import {
  assertControlledColabExecArgs,
  assertSafeColabRemotePath,
  validateHubColabSessionName,
} from "./exec-whitelist.js";
import {
  detectColabAuthFailure,
  parseColabSessionsOutput,
  parseColabUsageOutput,
  parseColabWhoamiOutput,
  stripAnsi,
} from "./parser.js";
import { ColabRuntimeLedger } from "./runtime-ledger.js";
import {
  derivePolicyBindableAccountAlias,
  isColabAccountAliasConsistent,
} from "./short-job-driver.js";
import {
  ColabStandaloneRuntimeDriver,
  ColabStandaloneRuntimeLedger,
  getDefaultColabCuRateUpperBound,
  type StoredColabStandaloneRuntimeRow,
} from "./standalone-runtime.js";
import type { ColabAuthMode, ColabCliExecResult, ColabCliRunner } from "./types.js";

const DEFAULT_CONTROL_TIMEOUT_MS = 15_000;
const DEFAULT_TRANSFER_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_DOWNLOAD_RETRIES = 2;
const OUTPUT_MARKER_PREFIX = "AIHUB_OUTPUT_JSON:";
const CHECKPOINT_MARKER_PREFIX = "AIHUB_CHECKPOINT_JSON:";
const PROGRESS_MARKER_PREFIX = "AIHUB_PROGRESS_JSON:";
const LOG_MARKER_PREFIX = "AIHUB_LOG:";

export interface StoredColabRuntimeHandoffRow {
  handoff_id: string;
  project_id: string;
  runtime_id: string;
  session_name: string;
  endpoint: string | null;
  script_id: string;
  script_label: string;
  script_sha256: string;
  template_kind: ColabTemplateKind;
  post_run_policy: ColabPostRunPolicy;
  original_scheduled_stop_at: string;
  job_id: string | null;
  step_id: string | null;
  attempt_id: string | null;
  status: ColabRuntimeHandoffStatus;
  task_result_status: string;
  release_status: ColabRuntimeReleaseStatus;
  checkpoint_count: number;
  latest_checkpoint_note: string | null;
  log_summary: string;
  pause_preserves_supervision_note: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * V12 (#32): Idempotent schema bootstrap for manual Colab runtime -> Agent reuse handoffs.
 * Lives outside `src/storage/migrations.ts` to keep core schema strictly at v5.
 */
export function ensureColabRuntimeHandoffSchema(db: HubDatabase): void {
  const conn = db.getConnection();
  conn.exec(`
    CREATE TABLE IF NOT EXISTS colab_runtime_handoffs (
      handoff_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      runtime_id TEXT NOT NULL,
      session_name TEXT NOT NULL,
      endpoint TEXT NULL,
      script_id TEXT NOT NULL,
      script_label TEXT NOT NULL,
      script_sha256 TEXT NOT NULL,
      template_kind TEXT NOT NULL,
      post_run_policy TEXT NOT NULL,
      original_scheduled_stop_at TEXT NOT NULL,
      job_id TEXT NULL,
      step_id TEXT NULL,
      attempt_id TEXT NULL,
      status TEXT NOT NULL,
      task_result_status TEXT NOT NULL,
      release_status TEXT NOT NULL,
      checkpoint_count INTEGER NOT NULL DEFAULT 0,
      latest_checkpoint_note TEXT NULL,
      log_summary TEXT NOT NULL DEFAULT '',
      pause_preserves_supervision_note TEXT NULL,
      last_error TEXT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_colab_runtime_handoffs_project
      ON colab_runtime_handoffs (project_id, updated_at DESC);

    CREATE INDEX IF NOT EXISTS idx_colab_runtime_handoffs_runtime
      ON colab_runtime_handoffs (runtime_id, updated_at DESC);

    CREATE INDEX IF NOT EXISTS idx_colab_runtime_handoffs_job_step
      ON colab_runtime_handoffs (job_id, step_id, updated_at DESC);
  `);
}

function mapHandoffRow(row: StoredColabRuntimeHandoffRow): ColabRuntimeHandoffView {
  return {
    handoffId: row.handoff_id,
    projectId: row.project_id,
    runtimeId: row.runtime_id,
    sessionName: row.session_name,
    endpoint: row.endpoint,
    scriptId: row.script_id,
    scriptLabel: row.script_label,
    scriptSha256: row.script_sha256,
    templateKind: row.template_kind,
    postRunPolicy: row.post_run_policy,
    postRunPolicyLabel: COLAB_POST_RUN_POLICY_LABELS[row.post_run_policy] ?? row.post_run_policy,
    originalScheduledStopAt: row.original_scheduled_stop_at,
    jobId: row.job_id,
    stepId: row.step_id,
    attemptId: row.attempt_id,
    status: row.status,
    statusLabel: COLAB_RUNTIME_HANDOFF_STATUS_LABELS[row.status] ?? row.status,
    taskResultStatus: row.task_result_status,
    releaseStatus: row.release_status,
    releaseStatusLabel:
      COLAB_RUNTIME_RELEASE_STATUS_LABELS[row.release_status] ?? row.release_status,
    checkpointCount: Number(row.checkpoint_count),
    latestCheckpointNote: row.latest_checkpoint_note,
    logSummary: row.log_summary,
    pausePreservesSupervisionNote: row.pause_preserves_supervision_note,
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class ColabRuntimeHandoffLedger {
  private readonly db: HubDatabase;

  constructor(db: HubDatabase) {
    this.db = db;
    ensureColabRuntimeHandoffSchema(db);
  }

  recordHandoff(params: {
    handoffId: string;
    projectId: string;
    runtimeId: string;
    sessionName: string;
    endpoint: string | null;
    scriptId: string;
    scriptLabel: string;
    scriptSha256: string;
    templateKind: ColabTemplateKind;
    postRunPolicy: ColabPostRunPolicy;
    originalScheduledStopAt: string;
    jobId: string | null;
    stepId: string | null;
    attemptId: string | null;
    status: ColabRuntimeHandoffStatus;
    taskResultStatus: string;
    releaseStatus: ColabRuntimeReleaseStatus;
    logSummary: string;
    nowIso: string;
  }): ColabRuntimeHandoffView {
    this.db.runInTransaction((conn) => {
      conn
        .prepare(
          `INSERT OR REPLACE INTO colab_runtime_handoffs (
            handoff_id, project_id, runtime_id, session_name, endpoint,
            script_id, script_label, script_sha256, template_kind,
            post_run_policy, original_scheduled_stop_at,
            job_id, step_id, attempt_id,
            status, task_result_status, release_status,
            checkpoint_count, latest_checkpoint_note, log_summary,
            pause_preserves_supervision_note, last_error, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, NULL, NULL, ?, ?)`,
        )
        .run(
          params.handoffId,
          params.projectId,
          params.runtimeId,
          sanitizeDisplayText(params.sessionName, 64),
          params.endpoint ? sanitizeDisplayText(params.endpoint, 96) : null,
          sanitizeDisplayText(params.scriptId, 64),
          sanitizeDisplayText(params.scriptLabel, 120),
          params.scriptSha256,
          params.templateKind,
          params.postRunPolicy,
          params.originalScheduledStopAt,
          params.jobId,
          params.stepId,
          params.attemptId,
          params.status,
          sanitizeDisplayText(params.taskResultStatus, 100),
          params.releaseStatus,
          sanitizeDisplayText(params.logSummary, 240),
          params.nowIso,
          params.nowIso,
        );
      this.db.bumpStateVersionInTx();
    });
    return this.getByHandoffId(params.handoffId)!;
  }

  updateHandoff(params: {
    handoffId: string;
    status?: ColabRuntimeHandoffStatus;
    taskResultStatus?: string;
    releaseStatus?: ColabRuntimeReleaseStatus;
    checkpointCount?: number;
    latestCheckpointNote?: string | null;
    logSummary?: string;
    pausePreservesSupervisionNote?: string | null;
    lastError?: string | null;
    nowIso: string;
  }): void {
    this.db.runInTransaction((conn) => {
      conn
        .prepare(
          `UPDATE colab_runtime_handoffs
           SET status = COALESCE(?, status),
               task_result_status = COALESCE(?, task_result_status),
               release_status = COALESCE(?, release_status),
               checkpoint_count = COALESCE(?, checkpoint_count),
               latest_checkpoint_note = CASE WHEN ? THEN ? ELSE latest_checkpoint_note END,
               log_summary = COALESCE(?, log_summary),
               pause_preserves_supervision_note = CASE WHEN ? THEN ? ELSE pause_preserves_supervision_note END,
               last_error = CASE WHEN ? THEN ? ELSE last_error END,
               updated_at = ?
           WHERE handoff_id = ?`,
        )
        .run(
          params.status ?? null,
          params.taskResultStatus ? sanitizeDisplayText(params.taskResultStatus, 100) : null,
          params.releaseStatus ?? null,
          params.checkpointCount !== undefined ? Math.max(0, Math.floor(params.checkpointCount)) : null,
          params.latestCheckpointNote !== undefined ? 1 : 0,
          params.latestCheckpointNote ? sanitizeDisplayText(params.latestCheckpointNote, 180) : null,
          params.logSummary ? sanitizeDisplayText(params.logSummary, 240) : null,
          params.pausePreservesSupervisionNote !== undefined ? 1 : 0,
          params.pausePreservesSupervisionNote
            ? sanitizeDisplayText(params.pausePreservesSupervisionNote, 220)
            : null,
          params.lastError !== undefined ? 1 : 0,
          params.lastError ? sanitizeDisplayText(params.lastError, 240) : null,
          params.nowIso,
          params.handoffId,
        );
      this.db.bumpStateVersionInTx();
    });
  }

  getByHandoffId(handoffId: string): ColabRuntimeHandoffView | null {
    const row = this.db
      .getConnection()
      .prepare("SELECT * FROM colab_runtime_handoffs WHERE handoff_id = ?")
      .get(handoffId) as StoredColabRuntimeHandoffRow | undefined;
    return row ? mapHandoffRow(row) : null;
  }

  getByAttemptId(attemptId: string): StoredColabRuntimeHandoffRow | null {
    const row = this.db
      .getConnection()
      .prepare(
        "SELECT * FROM colab_runtime_handoffs WHERE attempt_id = ? ORDER BY updated_at DESC LIMIT 1",
      )
      .get(attemptId) as StoredColabRuntimeHandoffRow | undefined;
    return row ?? null;
  }

  getByJobAndStep(jobId: string, stepId: string): StoredColabRuntimeHandoffRow | null {
    const row = this.db
      .getConnection()
      .prepare(
        "SELECT * FROM colab_runtime_handoffs WHERE job_id = ? AND step_id = ? ORDER BY updated_at DESC LIMIT 1",
      )
      .get(jobId, stepId) as StoredColabRuntimeHandoffRow | undefined;
    return row ?? null;
  }

  getActiveByRuntimeId(runtimeId: string): StoredColabRuntimeHandoffRow | null {
    const row = this.db
      .getConnection()
      .prepare(
        `SELECT * FROM colab_runtime_handoffs
         WHERE runtime_id = ? AND status IN ('queued', 'running')
         ORDER BY updated_at DESC LIMIT 1`,
      )
      .get(runtimeId) as StoredColabRuntimeHandoffRow | undefined;
    return row ?? null;
  }

  getLatestByRuntimeId(runtimeId: string): StoredColabRuntimeHandoffRow | null {
    const row = this.db
      .getConnection()
      .prepare(
        "SELECT * FROM colab_runtime_handoffs WHERE runtime_id = ? ORDER BY updated_at DESC LIMIT 1",
      )
      .get(runtimeId) as StoredColabRuntimeHandoffRow | undefined;
    return row ?? null;
  }

  listRowsForJob(projectId: string, jobId: string): StoredColabRuntimeHandoffRow[] {
    return this.db
      .getConnection()
      .prepare(
        `SELECT * FROM colab_runtime_handoffs
         WHERE project_id = ? AND job_id = ?
         ORDER BY updated_at DESC`,
      )
      .all(projectId, jobId) as unknown as StoredColabRuntimeHandoffRow[];
  }

  listForProject(projectId: string, limit = 15): ColabRuntimeHandoffView[] {
    const rows = this.db
      .getConnection()
      .prepare(
        `SELECT * FROM colab_runtime_handoffs
         WHERE project_id = ?
         ORDER BY CASE status
           WHEN 'running' THEN 0
           WHEN 'queued' THEN 1
           ELSE 2
         END,
         CASE release_status
           WHEN 'release_pending' THEN 0
           WHEN 'kept_active' THEN 1
           ELSE 2
         END,
         updated_at DESC
         LIMIT ?`,
      )
      .all(projectId, Math.max(1, Math.min(50, limit))) as unknown as StoredColabRuntimeHandoffRow[];
    return rows.map(mapHandoffRow);
  }
}

export interface ColabRuntimeControlCapabilityConfig {
  supportsInterrupt?: boolean;
  supportsRestartKernel?: boolean;
  interruptUnsupportedReason?: string;
  restartKernelUnsupportedReason?: string;
}

/**
 * Resolves the 3 distinct Colab runtime control capabilities honestly:
 * - `interrupt_job`: stops running execution only, keeps VM & memory state.
 * - `restart_kernel`: resets kernel/notebook state only, keeps VM & disk files.
 * - `early_stop_runtime`: terminates VM and stops CU billing (irreversible).
 *
 * Per google-colab-cli 0.8.1, `interrupt` and `restart-kernel` are NOT enabled by default
 * in the controlled CLI whitelist, so they honestly report `supported: false` unless explicitly
 * enabled via verified environment/test capability config.
 */
export function probeColabRuntimeControlCapabilities(
  config?: ColabRuntimeControlCapabilityConfig,
): ColabRuntimeControlCapability[] {
  const envInterrupt = process.env.AI_HUB_COLAB_CAPABILITY_INTERRUPT?.trim();
  const envRestart = process.env.AI_HUB_COLAB_CAPABILITY_RESTART_KERNEL?.trim();
  const supportsInterrupt =
    config?.supportsInterrupt ??
    (envInterrupt === "1" || envInterrupt?.toLowerCase() === "true");
  const supportsRestartKernel =
    config?.supportsRestartKernel ??
    (envRestart === "1" || envRestart?.toLowerCase() === "true");

  return [
    {
      action: "interrupt_job",
      label: "中断作业",
      supported: supportsInterrupt,
      impactSummary: "仅停止当前正在执行的脚本/Notebook 作业，保留虚拟机、内存与已挂载文件，不停止 CU 计费。",
      fallbackSuggestion: supportsInterrupt
        ? null
        : "当前 google-colab-cli 尚未提供远端中断命令；可先等待检查点落盘或暂停后续派发，如需彻底止损请使用「释放实例」。",
      reason: supportsInterrupt
        ? "当前受控环境支持中止在途执行进程且保留运行中实例。"
        : (config?.interruptUnsupportedReason ??
          "当前 google-colab-cli（0.8.1）未提供受控远端 interrupt 子命令，已拒绝伪造成功。"),
    },
    {
      action: "restart_kernel",
      label: "重启内核",
      supported: supportsRestartKernel,
      impactSummary: "重置 Notebook/Python 内核内存变量与执行状态，保留虚拟机与磁盘文件，不停止 CU 计费。",
      fallbackSuggestion: supportsRestartKernel
        ? null
        : "当前受控 CLI 白名单未开放 restart-kernel 子命令；请在 Colab 网页端手动重启内核，或释放实例后重新开机。",
      reason: supportsRestartKernel
        ? "当前受控环境已验证支持 restart-kernel 子命令（保留虚拟机）。"
        : (config?.restartKernelUnsupportedReason ??
          "当前受控 CLI 白名单未放行 restart-kernel 子命令（遵循安全只读与受控命令约束），已拒绝伪造成功。"),
    },
    {
      action: "early_stop_runtime",
      label: "释放实例",
      supported: true,
      impactSummary: "彻底终止 Hub 自建虚拟机并停止 CU 计费；实例内未下载文件与内存状态将永久丢失。",
      fallbackSuggestion: null,
      reason: "支持对已核实归属为 hub_owned 的自建实例执行 stop 并经后端 sessions 核实释放。",
    },
  ];
}

export function listApprovedColabScriptSummaries(
  policyEngine: PolicyEngine,
  projectId: string,
): ColabApprovedScriptSummary[] {
  try {
    const policy = policyEngine.getStoredPolicyState(projectId);
    return policy.approvedScripts
      .filter((s) => s.platform === "colab")
      .map((s) => ({
        scriptId: s.scriptId,
        label: s.label,
        platform: s.platform,
        fileName: path.basename(s.realPath),
        templateKind: inferColabTemplateKind(s.realPath),
        shortSha256: s.sha256.slice(0, 12),
        approvedAt: s.approvedAt,
      }));
  } catch {
    return [];
  }
}

export interface ColabRuntimeReuseDriverStats {
  whoamiCalls: number;
  sessionsCalls: number;
  newCalls: number;
  uploadCalls: number;
  execCalls: number;
  downloadCalls: number;
  interruptCalls: number;
  restartKernelCalls: number;
  releaseCalls: number;
  checkpointsSaved: number;
  blockedBeforeExec: number;
  downloadOnlyRetries: number;
}

export interface ColabRuntimeReuseDriverOptions {
  db: HubDatabase;
  policyEngine: PolicyEngine;
  runtimeLedger: ColabRuntimeLedger;
  standaloneDriver: ColabStandaloneRuntimeDriver;
  standaloneLedger?: ColabStandaloneRuntimeLedger;
  handoffLedger?: ColabRuntimeHandoffLedger;
  runner?: ColabCliRunner;
  authMode?: ColabAuthMode;
  configPath?: string;
  stagingRootDir?: string;
  targetPlatform?: NodeJS.Platform;
  controlTimeoutMs?: number;
  transferTimeoutMs?: number;
  execTimeoutMsOverride?: number;
  maxDownloadRetries?: number;
  capabilities?: ColabRuntimeControlCapabilityConfig;
  // V12 (#32): Optional isolated executor for opt-in restart-kernel capability tests without weakening exec-whitelist.ts
  restartKernelExecutor?: (
    executablePath: string,
    args: readonly string[],
    timeoutMs: number,
  ) => Promise<ColabCliExecResult>;
  clock?: () => Date;
}

export interface ColabRuntimeControlOutcome {
  supported: boolean;
  applied: boolean;
  runtimePreserved: boolean;
  impactSummary: string;
  fallbackSuggestion: string | null;
  message: string;
  handoff?: ColabRuntimeHandoffView;
}

interface ParsedOutputMarker {
  remotePath: string;
  localFileName?: string;
  sha256?: string;
  sizeBytes?: number;
  title?: string;
  kind?: "training_report" | "checkpoint" | "manifest";
  mimeType?: string;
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

function normalizeRelativeDir(raw: string): string {
  return raw.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "") || "AIHub/outputs";
}

function inferMimeType(fileName: string): string {
  const ext = path.extname(fileName).toLowerCase();
  if (ext === ".json") return "application/json";
  if (ext === ".txt" || ext === ".log" || ext === ".md") return "text/plain";
  if (ext === ".csv") return "text/csv";
  if (ext === ".ipynb") return "application/x-ipynb+json";
  return "application/octet-stream";
}

function parseOutputMarkers(stdout: string): ParsedOutputMarker[] {
  const out: ParsedOutputMarker[] = [];
  for (const rawLine of stripAnsi(stdout).split("\n")) {
    const line = rawLine.trim();
    if (!line.startsWith(OUTPUT_MARKER_PREFIX)) continue;
    try {
      const parsed = JSON.parse(line.slice(OUTPUT_MARKER_PREFIX.length).trim()) as {
        outputs?: Array<Record<string, unknown>>;
        remotePath?: unknown;
        localFileName?: unknown;
        sha256?: unknown;
        sizeBytes?: unknown;
        title?: unknown;
        kind?: unknown;
        mimeType?: unknown;
      };
      const items: Array<Record<string, unknown>> = Array.isArray(parsed.outputs)
        ? parsed.outputs
        : typeof parsed.remotePath === "string"
          ? [parsed]
          : [];
      for (const item of items) {
        if (typeof item.remotePath !== "string" || !item.remotePath.trim().startsWith("/content/")) {
          continue;
        }
        out.push({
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
      // ignore malformed markers
    }
  }
  return out;
}

function parseCheckpointMarker(line: string): ParsedCheckpointMarker | null {
  const cleaned = stripAnsi(line).trim();
  if (!cleaned.startsWith(CHECKPOINT_MARKER_PREFIX)) return null;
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

export class ColabRuntimeReuseDriver implements StepExecutionDriver {
  readonly mode = "real" as const;

  readonly stats: ColabRuntimeReuseDriverStats = {
    whoamiCalls: 0,
    sessionsCalls: 0,
    newCalls: 0,
    uploadCalls: 0,
    execCalls: 0,
    downloadCalls: 0,
    interruptCalls: 0,
    restartKernelCalls: 0,
    releaseCalls: 0,
    checkpointsSaved: 0,
    blockedBeforeExec: 0,
    downloadOnlyRetries: 0,
  };

  readonly handoffLedger: ColabRuntimeHandoffLedger;
  private readonly db: HubDatabase;
  private readonly policyEngine: PolicyEngine;
  private readonly runtimeLedger: ColabRuntimeLedger;
  private readonly standaloneDriver: ColabStandaloneRuntimeDriver;
  private readonly standaloneLedger: ColabStandaloneRuntimeLedger;
  private readonly runner: ColabCliRunner;
  private readonly authMode?: ColabAuthMode;
  private readonly configPath?: string;
  private readonly stagingRootDir: string;
  private readonly targetPlatform: NodeJS.Platform;
  private readonly controlTimeoutMs: number;
  private readonly transferTimeoutMs: number;
  private readonly execTimeoutMsOverride?: number;
  private readonly maxDownloadRetries: number;
  private readonly capabilitiesConfig?: ColabRuntimeControlCapabilityConfig;
  private readonly restartKernelExecutor?: (
    executablePath: string,
    args: readonly string[],
    timeoutMs: number,
  ) => Promise<ColabCliExecResult>;
  private readonly clock: () => Date;

  private readonly activeControllersByRuntime = new Map<string, AbortController>();
  private readonly activeControllersByAttempt = new Map<string, AbortController>();
  private readonly interruptedAttemptIds = new Set<string>();
  private readonly memoryStagingBytes = new Map<string, Uint8Array>();

  constructor(options: ColabRuntimeReuseDriverOptions) {
    this.db = options.db;
    this.policyEngine = options.policyEngine;
    this.runtimeLedger = options.runtimeLedger;
    this.standaloneDriver = options.standaloneDriver;
    this.standaloneLedger = options.standaloneLedger ?? options.standaloneDriver.standaloneLedger;
    this.handoffLedger = options.handoffLedger ?? new ColabRuntimeHandoffLedger(options.db);
    this.runner = options.runner ?? new ProcessColabExecRunner();
    this.authMode = options.authMode;
    this.configPath = options.configPath;
    this.targetPlatform = options.targetPlatform ?? process.platform;
    this.controlTimeoutMs = options.controlTimeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS;
    this.transferTimeoutMs = options.transferTimeoutMs ?? DEFAULT_TRANSFER_TIMEOUT_MS;
    this.execTimeoutMsOverride = options.execTimeoutMsOverride;
    this.maxDownloadRetries = options.maxDownloadRetries ?? DEFAULT_MAX_DOWNLOAD_RETRIES;
    this.capabilitiesConfig = options.capabilities;
    this.restartKernelExecutor = options.restartKernelExecutor;
    this.clock = options.clock ?? options.policyEngine.getClock();

    if (options.stagingRootDir) {
      this.stagingRootDir = options.stagingRootDir;
    } else if (options.db.dbPath !== ":memory:") {
      this.stagingRootDir = path.join(path.dirname(options.db.dbPath), "colab-reuse-staging");
    } else {
      this.stagingRootDir = path.join(
        os.tmpdir(),
        `ai-hub-colab-reuse-staging-${process.pid}-${crypto.randomBytes(4).toString("hex")}`,
      );
    }
  }

  getControlCapabilities(): ColabRuntimeControlCapability[] {
    return probeColabRuntimeControlCapabilities(this.capabilitiesConfig);
  }

  private withGlobalFlags(subcommandArgs: readonly string[]): string[] {
    const prefix: string[] = [];
    if (this.authMode) prefix.push(`--auth=${this.authMode}`);
    if (this.configPath) prefix.push("--config", this.configPath);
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
    else if (sub === "sessions") this.stats.sessionsCalls += 1;
    else if (sub === "new") this.stats.newCalls += 1;
    else if (sub === "upload") this.stats.uploadCalls += 1;
    else if (sub === "exec") this.stats.execCalls += 1;
    else if (sub === "download") this.stats.downloadCalls += 1;
    return this.runner.exec(executablePath, safeArgs, {
      timeoutMs,
      signal: options?.signal,
      onStdoutLine: options?.onStdoutLine,
      onStderrLine: options?.onStderrLine,
    });
  }

  async quoteStep(ctx: StepQuoteContext): Promise<StepLiveQuote> {
    const stdRow = ctx.step.reuseRuntimeId
      ? this.standaloneLedger.getByRuntimeId(ctx.step.reuseRuntimeId)
      : null;
    const hw = stdRow?.hardware ?? ctx.step.hardware ?? "cpu";
    const highMem = stdRow ? stdRow.high_mem === 1 : Boolean(ctx.step.highMem);
    const rateMajor =
      ctx.simulationOverride?.liveColabCuPerHour ??
      (stdRow && stdRow.cu_rate_upper_bound > 0 ? stdRow.cu_rate_upper_bound : null) ??
      ctx.step.cuRateUpperBound ??
      getDefaultColabCuRateUpperBound(hw as Parameters<typeof getDefaultColabCuRateUpperBound>[0], highMem);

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
        note: "无法确定被复用实例的保守费率上界（CU/h），禁止执行。",
      };
    }

    return {
      known: true,
      colabCuPerHourMinor,
      platformVerifiedAvailableMinor,
      note: `复用手动实例 ${ctx.step.reuseRuntimeId ?? "未知"}（零新开机）：按原实例保守费率 ${rateMajor} CU/h 估算${
        stdRow ? ` · 原回收期限 ${stdRow.scheduled_stop_at}` : ""
      }`,
    };
  }

  private blockBeforeExec(params: {
    code: typeof HUB_ERROR_CODES[keyof typeof HUB_ERROR_CODES];
    reason: string;
    nextAction: string;
    handoff?: {
      handoffId: string;
      projectId: string;
      runtimeId: string;
      sessionName: string;
      endpoint: string | null;
      scriptId: string;
      scriptLabel: string;
      scriptSha256: string;
      templateKind: ColabTemplateKind;
      postRunPolicy: ColabPostRunPolicy;
      originalScheduledStopAt: string;
      jobId: string;
      stepId: string;
      attemptId: string;
    };
  }): StepExecutionOutcome {
    this.stats.blockedBeforeExec += 1;
    if (params.handoff) {
      this.handoffLedger.recordHandoff({
        ...params.handoff,
        status: "blocked",
        taskResultStatus: `已拦截（${params.code}）`,
        releaseStatus: "not_applicable",
        logSummary: params.reason,
        nowIso: this.clock().toISOString(),
      });
    }
    return {
      outcome: "failed_before_submit",
      code: params.code,
      reason: `${params.reason}（新建实例次数 = 0）`,
      nextAction: params.nextAction,
    };
  }

  async executeStep(ctx: StepExecutionContext): Promise<StepExecutionOutcome> {
    const nowStart = this.clock();
    const nowStartMs = nowStart.getTime();
    const policy = this.policyEngine.getStoredPolicyState(ctx.projectId, nowStart);
    const reuseRuntimeId = ctx.step.reuseRuntimeId?.trim() ?? "";
    const postRunPolicy: ColabPostRunPolicy = ctx.step.postRunPolicy ?? "release_after_run";

    // =========================================================================
    // PHASE 1: STRICT PRE-EXECUTION VERIFICATION (ZERO SILENT `colab new`!)
    // =========================================================================
    if (!reuseRuntimeId) {
      return this.blockBeforeExec({
        code: HUB_ERROR_CODES.RUNTIME_NOT_FOUND,
        reason: "未提供待复用的手动实例编号（reuseRuntimeId），已拦截（绝不偷偷新建实例）。",
        nextAction: "请选择一个运行中的 Hub 自建实例。",
      });
    }

    // 1.1 Windows execution verification gate
    if (this.targetPlatform === "win32" && !policy.colab.windowsExecutionVerified) {
      return this.blockBeforeExec({
        code: HUB_ERROR_CODES.READ_ONLY_BLOCKED,
        reason:
          "Windows 环境下 Colab 执行渠道尚未核验（windowsExecutionVerified=false），已拦截复用执行。",
        nextAction: "请先在「设置 → 预算」完成受监督最小校准核验。",
      });
    }

    // 1.2 Target runtime existence & ownership check (NEVER fallback to `colab new`!)
    const stdRow = this.standaloneLedger.getByRuntimeId(reuseRuntimeId);
    const ownedRow = this.runtimeLedger.getByRuntimeId(reuseRuntimeId);
    if (!stdRow) {
      return this.blockBeforeExec({
        code: HUB_ERROR_CODES.RUNTIME_NOT_FOUND,
        reason: `未找到指定的手动实例 ${reuseRuntimeId}（已禁止自动新建替代实例）。`,
        nextAction: "请刷新 Colab 状态并选择当前运行中的 Hub 自建实例。",
      });
    }
    if (
      stdRow.project_id !== ctx.projectId ||
      stdRow.ownership !== "hub_owned" ||
      (ownedRow && ownedRow.origin !== "hub_owned")
    ) {
      return this.blockBeforeExec({
        code: HUB_ERROR_CODES.RUNTIME_OWNERSHIP_FORBIDDEN,
        reason: `实例 ${reuseRuntimeId}（${stdRow.session_name}）不属于当前项目或非 Hub 自建（ownership=${stdRow.ownership}），严禁复用或控制。`,
        nextAction: "仅允许交接当前项目中已核实为 hub_owned 的手动实例。",
      });
    }

    if (stdRow.status !== "active") {
      return this.blockBeforeExec({
        code: HUB_ERROR_CODES.RUNTIME_NOT_FOUND,
        reason: `实例 ${reuseRuntimeId}（${stdRow.session_name}）当前状态为「${stdRow.status}」，并非运行中（active）；已拦截且绝不偷偷新开实例。`,
        nextAction: "请先手动启动新实例，或核实待释放实例状态。",
      });
    }

    // 1.3 Hardware match check
    if (ctx.step.hardware && ctx.step.hardware !== stdRow.hardware) {
      return this.blockBeforeExec({
        code: HUB_ERROR_CODES.AUTH_REQUIRED,
        reason: `硬件不匹配：步骤要求 ${ctx.step.hardware.toUpperCase()}，但指定手动实例 ${reuseRuntimeId} 实际为 ${stdRow.hardware.toUpperCase()}（已禁止静默换机或新开实例）。`,
        nextAction: "请调整步骤硬件要求与目标实例一致，或手动启动匹配规格的新实例。",
      });
    }

    // 1.4 Original reclaim deadline cap check (NEVER extend `scheduled_stop_at`!)
    const originalScheduledStopAt = stdRow.scheduled_stop_at;
    const deadlineMs = Date.parse(originalScheduledStopAt);
    const minReclaimMarginMinutes = Math.max(
      policy.colab.minReclaimMarginMinutes ?? DEFAULT_COLAB_MIN_RECLAIM_MARGIN_MINUTES,
      Number(stdRow.reclaim_margin_minutes ?? 0),
    );
    const reclaimMarginMs = minReclaimMarginMinutes * 60_000;
    const remainingMs = Number.isFinite(deadlineMs) ? deadlineMs - nowStartMs : -1;

    if (!Number.isFinite(deadlineMs) || remainingMs <= reclaimMarginMs) {
      return this.blockBeforeExec({
        code: HUB_ERROR_CODES.BUDGET_BLOCKED,
        reason: `实例 ${reuseRuntimeId} 已临近或超过原回收期限（${originalScheduledStopAt}），剩余时间不足回收余量（${minReclaimMarginMinutes} 分钟）；已硬性拦截（绝不延长回收期限或新开实例）。`,
        nextAction: "请先核实释放当前实例；如需继续执行请重新评估时长并手动开机。",
      });
    }
    if (
      ctx.step.scriptTimeoutMinutes !== undefined &&
      remainingMs < (ctx.step.scriptTimeoutMinutes + minReclaimMarginMinutes) * 60_000
    ) {
      return this.blockBeforeExec({
        code: HUB_ERROR_CODES.BUDGET_BLOCKED,
        reason: `实例 ${reuseRuntimeId} 距原回收期限（${originalScheduledStopAt}）剩余 ${Math.max(
          0,
          Math.floor(remainingMs / 60_000),
        )} 分钟，不足以覆盖脚本时长 ${ctx.step.scriptTimeoutMinutes} 分钟 + 回收余量 ${minReclaimMarginMinutes} 分钟；已拦截且不会延长原回收期限。`,
        nextAction: "请缩短 scriptTimeoutMinutes 或手动准备新实例。",
      });
    }

    // 1.5 Approved `.py` script OR `.ipynb` Notebook & live SHA-256 verification
    const scriptId = ctx.step.scriptId?.trim() ?? "";
    const approvedScript = policy.approvedScripts.find((s) => s.scriptId === scriptId);
    if (!approvedScript) {
      return this.blockBeforeExec({
        code: HUB_ERROR_CODES.AUTH_REQUIRED,
        reason: `待执行脚本/Notebook（${sanitizeDisplayText(scriptId || "未指定", 32)}）未在当前项目核准列表内。`,
        nextAction: "请先由本人在策略中核准该 .py 脚本或 .ipynb Notebook 后再交给 Agent。",
      });
    }
    const templateValidation = validateColabTemplateFile(approvedScript, ctx.step.templateKind);
    if (!templateValidation.ok) {
      return this.blockBeforeExec({
        code: templateValidation.code ?? HUB_ERROR_CODES.SCRIPT_CHANGED,
        reason: templateValidation.reason ?? "脚本或 Notebook 执行前 SHA-256 校验失败（SCRIPT_CHANGED）。",
        nextAction: templateValidation.nextAction ?? "脚本内容已被修改或缺失，请本人复查并重新核准。",
      });
    }

    // 1.6 Authorized local input files check
    const validatedInputs: Array<{ realPath: string; fileName: string; remotePath: string }> = [];
    const usedNames = new Set<string>();
    for (const rawInput of ctx.step.inputs ?? []) {
      const check = resolveAndValidateAttachmentFile(rawInput, policy.allowedInputDirs);
      if (!check.allowed) {
        return this.blockBeforeExec({
          code: HUB_ERROR_CODES.PATH_FORBIDDEN,
          reason: `待上传输入「${check.label}」未通过授权目录校验：${check.reason}`,
          nextAction: "请仅引用已授权目录内的非敏感实体文件。",
        });
      }
      const realPath = fs.realpathSync(rawInput);
      const baseName = path.basename(realPath).replace(/[^A-Za-z0-9._-]/g, "_") || "input";
      let fileName = baseName;
      let seq = 2;
      while (usedNames.has(fileName.toLowerCase())) {
        fileName = `${seq}_${baseName}`;
        seq += 1;
      }
      usedNames.add(fileName.toLowerCase());
      const remotePath = assertSafeColabRemotePath(
        `/content/aihub/${ctx.jobId}/${ctx.stepId}/inputs/${fileName}`,
      );
      validatedInputs.push({ realPath, fileName, remotePath });
    }

    // 1.6b Optional cross-stage uploads scoped to THIS project's job output dir
    if (ctx.workflowStageUploads && ctx.workflowStageUploads.length > 0) {
      const wsRealPath = this.db.getProjectWorkspaceRealPath(ctx.projectId);
      const normOutDir = normalizeRelativeDir(ctx.outputDir);
      const allowedJobOut = wsRealPath
        ? path.resolve(wsRealPath, ...normOutDir.split("/"), ctx.jobId)
        : this.db.dbPath !== ":memory:"
          ? path.resolve(path.dirname(this.db.dbPath), "artifacts", ctx.projectId, ...normOutDir.split("/"), ctx.jobId)
          : null;
      if (!allowedJobOut || !fs.existsSync(allowedJobOut)) {
        return this.blockBeforeExec({
          code: HUB_ERROR_CODES.PATH_FORBIDDEN,
          reason: "跨阶段上游产物输出目录不存在或无法确认安全边界。",
          nextAction: "请核对上游产物是否已落盘。",
        });
      }
      const allowedJobOutReal = fs.realpathSync(allowedJobOut);
      for (const stageItem of ctx.workflowStageUploads) {
        const sensitive = isSensitiveFilePath(stageItem.realPath);
        if (sensitive.sensitive) {
          return this.blockBeforeExec({
            code: HUB_ERROR_CODES.PATH_FORBIDDEN,
            reason: `跨阶段文件命中敏感路径拦截：${sensitive.reason}`,
            nextAction: "严禁上传敏感文件。",
          });
        }
        const resolved = fs.realpathSync(stageItem.realPath);
        if (!isPathInsideRealDir(resolved, allowedJobOutReal)) {
          return this.blockBeforeExec({
            code: HUB_ERROR_CODES.PATH_FORBIDDEN,
            reason: `跨阶段文件越出本任务安全输出目录边界。`,
            nextAction: "仅允许上传当前任务已核验产物。",
          });
        }
        const liveSha = sha256Buffer(fs.readFileSync(resolved));
        if (liveSha !== stageItem.sha256) {
          return this.blockBeforeExec({
            code: HUB_ERROR_CODES.PATH_FORBIDDEN,
            reason: "跨阶段上游产物 SHA-256 校验不一致。",
            nextAction: "请核对产物完整性。",
          });
        }
        const fileName = path.basename(stageItem.fileName).replace(/[^A-Za-z0-9._-]/g, "_") || "stage_input";
        const remotePath = assertSafeColabRemotePath(
          `/content/aihub/${ctx.jobId}/${ctx.stepId}/inputs/${fileName}`,
        );
        validatedInputs.push({ realPath: resolved, fileName, remotePath });
      }
    }

    // 1.7 Locate CLI & verify account identity (`whoami`)
    const located = await this.runner.locate();
    if (!located.found) {
      return this.blockBeforeExec({
        code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        reason: `未检测到本机 Colab CLI（${located.locationLabel}），无法复用执行。`,
        nextAction: "请确认官方 google-colab-cli 已安装可用。",
      });
    }
    const executablePath = located.executablePath;

    const whoamiRes = await this.execControlled(
      executablePath,
      ["whoami"],
      this.controlTimeoutMs,
      { signal: ctx.signal },
    );
    if (whoamiRes.timedOut || whoamiRes.exitCode !== 0) {
      const authFail = detectColabAuthFailure(whoamiRes.stdout, whoamiRes.stderr, whoamiRes.exitCode);
      return this.blockBeforeExec({
        code: HUB_ERROR_CODES.AUTH_REQUIRED,
        reason: authFail.reason || "无法核实当前 Colab CLI 登录账号身份。",
        nextAction: authFail.nextAction || "请在本机完成 Colab CLI 登录。",
      });
    }
    const parsedWhoami = parseColabWhoamiOutput(whoamiRes.stdout);
    if (!parsedWhoami.ok || !parsedWhoami.data.accountVerified) {
      return this.blockBeforeExec({
        code: HUB_ERROR_CODES.AUTH_REQUIRED,
        reason: "无法解析当前 Colab 登录账号身份。",
        nextAction: "请核对 `colab whoami` 输出。",
      });
    }
    if (!isColabAccountAliasConsistent(policy.accountAlias, parsedWhoami.data.maskedAccountAlias)) {
      const suggested = derivePolicyBindableAccountAlias(parsedWhoami.data.maskedAccountAlias);
      return this.blockBeforeExec({
        code: HUB_ERROR_CODES.ACCOUNT_MISMATCH,
        reason: `账号不一致：策略绑定为「${policy.accountAlias ?? "未绑定"}」，当前登录为「${parsedWhoami.data.maskedAccountAlias}」，已拦截复用执行。`,
        nextAction: `请核对账号，或在「设置 → 预算」更新为「${suggested}」。`,
      });
    }

    // 1.8 Live backend `sessions` check — confirm EXACT target session still alive!
    const safeSession = validateHubColabSessionName(stdRow.session_name);
    const sessionsRes = await this.execControlled(
      executablePath,
      ["sessions"],
      this.controlTimeoutMs,
      { signal: ctx.signal },
    );
    if (sessionsRes.timedOut || sessionsRes.exitCode !== 0) {
      return this.blockBeforeExec({
        code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        reason: "复用前查询后端 sessions 失败或超时，已拦截（绝不偷偷新建替代实例）。",
        nextAction: "请检查网络并刷新 Colab 实例状态后重试。",
      });
    }
    const parsedSessions = parseColabSessionsOutput(sessionsRes.stdout);
    if (!parsedSessions.ok) {
      return this.blockBeforeExec({
        code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        reason: `解析后端 sessions 失败：${parsedSessions.reason}`,
        nextAction: "请核对 Colab CLI 输出格式。",
      });
    }
    const liveMatch = parsedSessions.data.find(
      (s) => s.sessionName === safeSession || (stdRow.endpoint !== null && s.endpoint === stdRow.endpoint),
    );
    if (!liveMatch) {
      return this.blockBeforeExec({
        code: HUB_ERROR_CODES.RUNTIME_NOT_FOUND,
        reason: `后端 sessions 中已不存在手动实例 [${safeSession}]（可能已过期或已在外部终止）；已硬性拦截且绝不偷偷新开实例。`,
        nextAction: "请刷新 Colab 状态；如需重新运行请手动启动新实例并重新交接。",
      });
    }

    // =========================================================================
    // PHASE 2: RECORD HANDOFF & REUSE EXACT RUNTIME (0 `colab new` calls!)
    // =========================================================================
    const handoffId = `hof_colab_${ctx.attemptId.slice(-8)}_${crypto.randomBytes(2).toString("hex")}`;
    const boundEndpoint = liveMatch.endpoint ?? stdRow.endpoint;
    const remoteRef = boundEndpoint ?? safeSession;
    const prepIso = this.clock().toISOString();

    this.standaloneLedger.linkJob(reuseRuntimeId, ctx.jobId, prepIso);
    this.handoffLedger.recordHandoff({
      handoffId,
      projectId: ctx.projectId,
      runtimeId: reuseRuntimeId,
      sessionName: safeSession,
      endpoint: boundEndpoint,
      scriptId: approvedScript.scriptId,
      scriptLabel: approvedScript.label,
      scriptSha256: approvedScript.sha256,
      templateKind: templateValidation.templateKind,
      postRunPolicy,
      originalScheduledStopAt,
      jobId: ctx.jobId,
      stepId: ctx.stepId,
      attemptId: ctx.attemptId,
      status: "running",
      taskResultStatus: "复用执行中",
      releaseStatus: "not_applicable",
      logSummary: `已复用手动实例 [${safeSession}]${boundEndpoint ? `（${boundEndpoint}）` : ""}（新建实例 0），用后策略：${COLAB_POST_RUN_POLICY_LABELS[postRunPolicy]}，原回收期限 ${originalScheduledStopAt}。`,
      nowIso: prepIso,
    });

    ctx.onSubmitted?.({
      remoteRef,
      runtime: {
        runtimeId: reuseRuntimeId,
        sessionName: safeSession,
        hardware: stdRow.high_mem === 1 ? `${stdRow.hardware.toUpperCase()} · 高内存` : stdRow.hardware.toUpperCase(),
        ownership: "hub_owned",
        ownershipReason: `复用手动启动的 Hub 自建实例 [${safeSession}]（用后策略：${COLAB_POST_RUN_POLICY_LABELS[postRunPolicy]}，原回收期限不变）。`,
        unsavedFiles: validatedInputs.map((i) => i.fileName),
        checkpointNote: `原回收期限严格保持 ${originalScheduledStopAt}，绝不因保留选项延长。`,
        scheduledStopAt: originalScheduledStopAt,
      },
    });

    const controller = new AbortController();
    this.activeControllersByRuntime.set(reuseRuntimeId, controller);
    this.activeControllersByAttempt.set(ctx.attemptId, controller);
    const onParentAbort = (): void => {
      if (!controller.signal.aborted) controller.abort(ctx.signal?.reason);
    };
    ctx.signal?.addEventListener("abort", onParentAbort, { once: true });
    if (ctx.signal?.aborted) controller.abort(ctx.signal.reason);

    const observedCheckpoints: ParsedCheckpointMarker[] = [];
    const seenCkptPaths = new Set<string>();
    const recentLogs: string[] = [];
    let outputMarkers: ParsedOutputMarker[] = [];
    let stepError: {
      kind: "interrupted" | "cancelled" | "failed" | "timeout" | "download_failed";
      code: typeof HUB_ERROR_CODES[keyof typeof HUB_ERROR_CODES];
      reason: string;
      nextAction: string;
    } | null = null;
    let execSucceeded = false;
    const downloadedArtifacts: SimulatedArtifactDraft[] = [];

    try {
      // =======================================================================
      // PHASE 3: UPLOAD AUTHORIZED INPUTS
      // =======================================================================
      if (validatedInputs.length > 0 && !controller.signal.aborted) {
        for (const item of validatedInputs) {
          const upRes = await this.execControlled(
            executablePath,
            ["upload", "-s", safeSession, item.realPath, item.remotePath],
            this.transferTimeoutMs,
            { signal: controller.signal },
          );
          if (controller.signal.aborted) {
            stepError = this.interruptedAttemptIds.has(ctx.attemptId)
              ? {
                  kind: "interrupted",
                  code: HUB_ERROR_CODES.POLICY_CONFLICT,
                  reason: "已按指令中断当前作业，虚拟机保持运行且未被删除。",
                  nextAction: "可查看日志/检查点后继续操作，或手动释放实例。",
                }
              : {
                  kind: "cancelled",
                  code: HUB_ERROR_CODES.POLICY_CONFLICT,
                  reason: "上传阶段收到取消信号，已中止后续执行。",
                  nextAction: "请核对实例释放状态。",
                };
            break;
          }
          if (upRes.timedOut || upRes.exitCode !== 0) {
            stepError = {
              kind: "failed",
              code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
              reason: `上传输入「${item.fileName}」失败或超时（新建实例 = 0）。`,
              nextAction: "请检查网络或文件可读性后重试。",
            };
            break;
          }
        }
      }

      // =======================================================================
      // PHASE 4: RE-VERIFY SHA-256 (TOCTOU) & EXECUTE ON REUSED RUNTIME
      // =======================================================================
      if (!stepError) {
        const recheck = validateColabTemplateFile(approvedScript, ctx.step.templateKind);
        if (!recheck.ok) {
          stepError = {
            kind: "failed",
            code: HUB_ERROR_CODES.SCRIPT_CHANGED,
            reason: `执行前复核发现脚本/Notebook 已被修改：${recheck.reason ?? "SHA-256 不一致"}`,
            nextAction: "请本人复查后重新核准。",
          };
        }
      }

      if (!stepError) {
        const remainingForExecMs = Math.max(
          500,
          deadlineMs - reclaimMarginMs - this.clock().getTime(),
        );
        const requestedExecMs =
          ctx.step.scriptTimeoutMinutes !== undefined
            ? ctx.step.scriptTimeoutMinutes * 60_000
            : remainingForExecMs;
        const effectiveExecTimeoutMs =
          this.execTimeoutMsOverride ?? Math.max(500, Math.min(remainingForExecMs, requestedExecMs));

        this.runtimeLedger.incrementExecCount(reuseRuntimeId, this.clock().toISOString());
        this.handoffLedger.updateHandoff({
          handoffId,
          logSummary: `正在复用实例 [${safeSession}] 运行「${approvedScript.label}」（${templateValidation.templateKind}，超时上限 ${Math.round(
            effectiveExecTimeoutMs / 1000,
          )}s）…`,
          nowIso: this.clock().toISOString(),
        });

        const handleStdoutLine = (line: string): void => {
          const cleaned = stripAnsi(line).trim();
          if (!cleaned) return;
          if (cleaned.startsWith(LOG_MARKER_PREFIX)) {
            recentLogs.push(sanitizeDisplayText(cleaned.slice(LOG_MARKER_PREFIX.length).trim(), 200));
            if (recentLogs.length > 10) recentLogs.shift();
          } else if (cleaned.startsWith(PROGRESS_MARKER_PREFIX)) {
            try {
              const p = JSON.parse(cleaned.slice(PROGRESS_MARKER_PREFIX.length).trim()) as {
                stage?: string;
                progressPercent?: number;
              };
              if (p.stage) {
                recentLogs.push(
                  sanitizeDisplayText(
                    `${p.stage}${typeof p.progressPercent === "number" ? `（${p.progressPercent}%）` : ""}`,
                    200,
                  ),
                );
              }
            } catch {
              // ignore
            }
          }
          const ckpt = parseCheckpointMarker(cleaned);
          if (ckpt && !seenCkptPaths.has(ckpt.remotePath)) {
            seenCkptPaths.add(ckpt.remotePath);
            observedCheckpoints.push(ckpt);
            this.stats.checkpointsSaved += 1;
            const ckptId = `ckpt_r_${crypto.createHash("sha256").update(`${reuseRuntimeId}:${ckpt.remotePath}`).digest("hex").slice(0, 12)}`;
            this.runtimeLedger.recordCheckpoint({
              checkpointId: ckptId,
              runtimeId: reuseRuntimeId,
              projectId: ctx.projectId,
              jobId: ctx.jobId,
              stepId: ctx.stepId,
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
              note: `运行中发现检查点 ${ckpt.fileName}（待下载校验归档）`,
              savedAt: this.clock().toISOString(),
            });
            this.handoffLedger.updateHandoff({
              handoffId,
              checkpointCount: observedCheckpoints.length,
              latestCheckpointNote: `${ckpt.fileName}${ckpt.epoch !== null ? ` · 第 ${ckpt.epoch} 轮` : ""}`,
              logSummary: recentLogs[recentLogs.length - 1] ?? `已记录检查点 ${ckpt.fileName}`,
              nowIso: this.clock().toISOString(),
            });
          }
        };

        const execRes = await this.execControlled(
          executablePath,
          ["exec", "-s", safeSession, "-f", approvedScript.realPath],
          effectiveExecTimeoutMs,
          {
            signal: controller.signal,
            onStdoutLine: handleStdoutLine,
          },
        );

        // Also scan full stdout in case runner didn't invoke line callback
        for (const l of stripAnsi(execRes.stdout).split("\n")) {
          handleStdoutLine(l);
        }

        if (this.interruptedAttemptIds.has(ctx.attemptId)) {
          stepError = {
            kind: "interrupted",
            code: HUB_ERROR_CODES.POLICY_CONFLICT,
            reason: `已中断实例 [${safeSession}] 上的当前作业，虚拟机保持运行且未被删除（已保留检查点 ${observedCheckpoints.length} 份）。`,
            nextAction: "检查日志与检查点后可继续操作，或按需释放实例。",
          };
        } else if (controller.signal.aborted) {
          stepError = {
            kind: "cancelled",
            code: HUB_ERROR_CODES.POLICY_CONFLICT,
            reason: `复用作业在运行期间收到取消指令（已保留检查点 ${observedCheckpoints.length} 份）。`,
            nextAction: "请查看实例释放状态（若未确认释放请继续核实）。",
          };
        } else if (execRes.timedOut) {
          stepError = {
            kind: "timeout",
            code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
            reason: `复用作业超时（超过 ${effectiveExecTimeoutMs}ms，受原回收期限 ${originalScheduledStopAt} 约束），已中止执行并保留 ${observedCheckpoints.length} 份检查点记录。`,
            nextAction: "可下载/恢复已保存检查点，切勿无限延长回收期限。",
          };
        } else if (execRes.exitCode !== 0) {
          const snippet = sanitizeDisplayText(
            execRes.stderr.trim() || execRes.stdout.trim() || "脚本返回非零退出码",
            140,
          );
          stepError = {
            kind: "failed",
            code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
            reason: `复用脚本「${approvedScript.label}」执行失败（退出码 ${execRes.exitCode ?? "unknown"}）：${snippet}。`,
            nextAction: "请核对日志与检查点；实例将严格按用后策略处理。",
          };
        } else {
          execSucceeded = true;
          outputMarkers = parseOutputMarkers(execRes.stdout);
        }
      }

      // =======================================================================
      // PHASE 5: DOWNLOAD CHECKPOINTS & OUTPUTS (ATOMIC `.part` + SHA-256!)
      // Downloads available checkpoints even after timeout/interrupt/failure!
      // =======================================================================
      const baseRelDir = `${normalizeRelativeDir(ctx.outputDir)}/${ctx.jobId}/${ctx.stepId}`;
      const stagingJobDir = path.join(this.stagingRootDir, ctx.jobId, ctx.stepId);
      fs.mkdirSync(stagingJobDir, { recursive: true });

      for (const ckpt of observedCheckpoints) {
        const dl = await this.downloadAndVerifyFile({
          executablePath,
          sessionName: safeSession,
          remotePath: ckpt.remotePath,
          localFileName: ckpt.fileName,
          stagingJobDir,
          expectedSizeBytes: ckpt.sizeBytes,
          expectedSha256: ckpt.sha256,
        });
        const ckptId = `ckpt_r_${crypto.createHash("sha256").update(`${reuseRuntimeId}:${ckpt.remotePath}`).digest("hex").slice(0, 12)}`;
        if (dl.ok && dl.bytes && dl.sha256) {
          const relPath = `${baseRelDir}/checkpoints/${ckpt.fileName}`;
          const ref = `colab://${safeSession}${ckpt.remotePath}`;
          this.memoryStagingBytes.set(ref, dl.bytes);
          this.runtimeLedger.recordCheckpoint({
            checkpointId: ckptId,
            runtimeId: reuseRuntimeId,
            projectId: ctx.projectId,
            jobId: ctx.jobId,
            stepId: ctx.stepId,
            fileName: ckpt.fileName,
            remotePath: ckpt.remotePath,
            relativePath: relPath,
            stagingFilePath: dl.stagingPath ?? null,
            epoch: ckpt.epoch,
            trainStep: ckpt.trainStep,
            sizeBytes: dl.bytes.byteLength,
            remoteSha256: ckpt.sha256,
            localSha256: dl.sha256,
            digestMatched: ckpt.sha256 ? dl.sha256 === ckpt.sha256 : true,
            archiveStatus: "archived_verified",
            note: `检查点已下载并校验一致（SHA-256 ${dl.sha256.slice(0, 12)}…，可恢复）。`,
            savedAt: this.clock().toISOString(),
          });
          downloadedArtifacts.push({
            kind: "checkpoint",
            title: `Colab 复用检查点 ${ckpt.fileName}`,
            relativePath: relPath,
            mimeType: inferMimeType(ckpt.fileName),
            sizeBytes: dl.bytes.byteLength,
            sha256: dl.sha256,
            verificationStatus: "verified",
            verificationNote: `来自复用实例 [${safeSession}]，SHA-256 校验通过（可恢复，新建实例 0）。`,
            remoteRef,
            remoteArtifactRef: ref,
            contentBytes: dl.bytes,
            isSimulated: false,
          });
        }
      }

      if (!stepError && execSucceeded) {
        const targets =
          ctx.step.expectedRemoteOutputs && ctx.step.expectedRemoteOutputs.length > 0
            ? ctx.step.expectedRemoteOutputs.map((spec) => ({
                remotePath: assertSafeColabRemotePath(spec.remotePath),
                localFileName: path.basename(spec.localFileName ?? spec.remotePath),
                title: spec.title ?? `Colab 复用输出结果（${path.basename(spec.remotePath)}）`,
                kind: spec.kind ?? "training_report",
                mimeType: spec.mimeType ?? inferMimeType(spec.remotePath),
                expectedSizeBytes: null as number | null,
                expectedSha256: null as string | null,
              }))
            : outputMarkers.length > 0
              ? outputMarkers.map((m) => ({
                  remotePath: assertSafeColabRemotePath(m.remotePath),
                  localFileName: path.basename(m.localFileName ?? m.remotePath),
                  title: m.title ?? `Colab 复用输出结果（${path.basename(m.remotePath)}）`,
                  kind: m.kind ?? "training_report",
                  mimeType: m.mimeType ?? inferMimeType(m.remotePath),
                  expectedSizeBytes: m.sizeBytes ?? null,
                  expectedSha256: m.sha256 ?? null,
                }))
              : [
                  {
                    remotePath: "/content/aihub_result.json",
                    localFileName: "colab-reuse-result.json",
                    title: "Colab 复用执行结果报告",
                    kind: "training_report" as const,
                    mimeType: "application/json",
                    expectedSizeBytes: null,
                    expectedSha256: null,
                  },
                ];

        for (const t of targets) {
          const dl = await this.downloadAndVerifyFile({
            executablePath,
            sessionName: safeSession,
            remotePath: t.remotePath,
            localFileName: t.localFileName,
            stagingJobDir,
            expectedSizeBytes: t.expectedSizeBytes,
            expectedSha256: t.expectedSha256,
          });
          if (!dl.ok || !dl.bytes || !dl.sha256) {
            stepError = {
              kind: "download_failed",
              code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
              reason: `脚本已完成（未重跑），但输出 ${t.remotePath} 下载校验失败：${dl.error ?? "未知错误"}。`,
              nextAction: "请检查网络/磁盘后仅补下载产物，切勿重跑脚本。",
            };
            break;
          }
          const relPath = `${baseRelDir}/${t.localFileName}`;
          const ref = `colab://${safeSession}${t.remotePath}`;
          this.memoryStagingBytes.set(ref, dl.bytes);
          downloadedArtifacts.push({
            kind: t.kind === "checkpoint" || t.kind === "manifest" ? t.kind : "training_report",
            title: sanitizeDisplayText(t.title, 100),
            relativePath: relPath,
            mimeType: t.mimeType,
            sizeBytes: dl.bytes.byteLength,
            sha256: dl.sha256,
            verificationStatus: "verified",
            verificationNote: `已从复用手动实例 [${safeSession}] 下载并验证 SHA-256（${dl.sha256.slice(0, 12)}…；新建实例 0）。`,
            remoteRef,
            remoteArtifactRef: ref,
            contentBytes: dl.bytes,
            isSimulated: false,
          });
        }
      }
    } finally {
      ctx.signal?.removeEventListener("abort", onParentAbort);
      if (this.activeControllersByRuntime.get(reuseRuntimeId) === controller) {
        this.activeControllersByRuntime.delete(reuseRuntimeId);
      }
      if (this.activeControllersByAttempt.get(ctx.attemptId) === controller) {
        this.activeControllersByAttempt.delete(ctx.attemptId);
      }
      this.interruptedAttemptIds.delete(ctx.attemptId);
    }

    // =========================================================================
    // PHASE 6: POST-RUN POLICY (STRICTLY BOUNDED BY ORIGINAL RECLAIM DEADLINE!)
    // Task result status and runtime release status are persisted & surfaced INDEPENDENTLY!
    // =========================================================================
    const taskResultStatus = !stepError
      ? "脚本已完成"
      : stepError.kind === "interrupted"
        ? "已中断作业"
        : stepError.kind === "cancelled"
          ? "已取消"
          : stepError.kind === "timeout"
            ? "运行超时（已保留检查点）"
            : stepError.kind === "download_failed"
              ? "脚本已完成但下载失败"
              : "脚本失败";

    const handoffStatus: ColabRuntimeHandoffStatus = !stepError
      ? "completed"
      : stepError.kind === "interrupted"
        ? "interrupted"
        : stepError.kind === "cancelled"
          ? "cancelled"
          : "failed";

    const nowAfterMs = this.clock().getTime();
    const deadlineReached = Number.isFinite(deadlineMs) && nowAfterMs >= deadlineMs;
    const mustReleaseNow = postRunPolicy === "release_after_run" || deadlineReached;

    let releaseStatus: ColabRuntimeReleaseStatus = "kept_active";
    let releaseEvidence: ColabReleaseEvidenceView | null = null;

    if (mustReleaseNow && stepError?.kind !== "interrupted") {
      this.stats.releaseCalls += 1;
      releaseEvidence = await this.standaloneDriver.releaseOwnedRuntimeAndVerify({
        runtimeId: reuseRuntimeId,
        projectId: ctx.projectId,
        sessionName: safeSession,
        stopIfAlive: true,
        reason: deadlineReached
          ? `已到达原回收期限（${originalScheduledStopAt}），强制释放（留给我继续用不越过原期限）`
          : `复用作业结束（${taskResultStatus}），按用后策略「用完释放」执行停机并经后端 sessions 核实`,
      });
      releaseStatus = releaseEvidence.verified ? "released_verified" : "release_pending";
    } else {
      releaseStatus = "kept_active";
    }

    const endIso = this.clock().toISOString();
    const finalLogSummary = sanitizeDisplayText(
      [
        `任务结果：${taskResultStatus}`,
        `实例状态：${COLAB_RUNTIME_RELEASE_STATUS_LABELS[releaseStatus]}`,
        `新建实例：0`,
        `原回收期限：${originalScheduledStopAt}`,
        observedCheckpoints.length > 0 ? `检查点：${observedCheckpoints.length} 份` : null,
      ]
        .filter(Boolean)
        .join(" · "),
      240,
    );

    this.handoffLedger.updateHandoff({
      handoffId,
      status: handoffStatus,
      taskResultStatus,
      releaseStatus,
      checkpointCount: observedCheckpoints.length,
      latestCheckpointNote:
        observedCheckpoints.length > 0
          ? `${observedCheckpoints[observedCheckpoints.length - 1]!.fileName}`
          : null,
      logSummary: finalLogSummary,
      lastError: stepError
        ? stepError.reason
        : releaseStatus === "release_pending"
          ? releaseEvidence?.summary ?? "停机未获后端 sessions 证实（RELEASE_PENDING）"
          : null,
      nowIso: endIso,
    });

    const elapsedMinutes = Math.max(1, Math.ceil((nowAfterMs - nowStartMs) / 60_000));
    const actualCosts: StepActualCostItem[] = ctx.reservedCosts.map((c) => ({
      platform: c.platform,
      unitKey: c.unitKey,
      actualMinor:
        c.unitKey === "duration_minutes" && c.minorUnits !== null
          ? Math.min(c.minorUnits, elapsedMinutes)
          : c.minorUnits,
      basis: "estimated_conservative_settle",
    }));

    // CRITICAL INVARIANT: Unconfirmed release MUST surface `RELEASE_PENDING` independently,
    // even when the script itself completed!
    if (releaseStatus === "release_pending") {
      return {
        outcome: "unknown_submission",
        code: HUB_ERROR_CODES.RELEASE_PENDING,
        remoteRef,
        reason: `[RELEASE_PENDING] 任务结果：${taskResultStatus}；但实例 [${safeSession}] 释放未获后端 sessions 证实：${
          releaseEvidence?.summary ?? "仍可能持续计费"
        }`,
        nextAction: `切勿隐藏计费风险！请前往 Colab 管理页（${COLAB_OFFICIAL_URL}）核实并终止 [${safeSession}]，随后点击「核实释放结果」。`,
        ...(downloadedArtifacts.length > 0 ? { artifacts: downloadedArtifacts } : {}),
        externalRealCallsDelta: 1,
      };
    }

    if (stepError) {
      if (stepError.kind === "cancelled" || stepError.kind === "interrupted") {
        return {
          outcome: "cancelled",
          remoteRef,
          confirmed: true,
          possibleCharge: releaseStatus === "kept_active",
          actualCosts,
          reason: `任务结果：${taskResultStatus} · 实例状态：${COLAB_RUNTIME_RELEASE_STATUS_LABELS[releaseStatus]}。${stepError.reason}`,
          externalRealCallsDelta: 1,
        };
      }
      return {
        outcome: "failed_after_submit",
        code: stepError.code,
        remoteRef,
        actualCosts,
        reason: `任务结果：${taskResultStatus} · 实例状态：${COLAB_RUNTIME_RELEASE_STATUS_LABELS[releaseStatus]}。${stepError.reason}`,
        nextAction: stepError.nextAction,
        externalRealCallsDelta: 1,
      };
    }

    return {
      outcome: "succeeded",
      remoteRef,
      actualCosts,
      artifacts: downloadedArtifacts,
      settlementSource: "estimated",
      summary: `已复用手动实例 [${safeSession}] 完成「${approvedScript.label}」（新建实例 0）· 任务结果：${taskResultStatus} · 实例状态：${COLAB_RUNTIME_RELEASE_STATUS_LABELS[releaseStatus]} · 原回收期限：${originalScheduledStopAt}（未延长）${
        observedCheckpoints.length > 0 ? ` · 检查点 ${observedCheckpoints.length} 份` : ""
      }。`,
      externalRealCallsDelta: 1,
    };
  }

  private async downloadAndVerifyFile(params: {
    executablePath: string;
    sessionName: string;
    remotePath: string;
    localFileName: string;
    stagingJobDir: string;
    expectedSizeBytes: number | null;
    expectedSha256: string | null;
  }): Promise<{ ok: boolean; bytes?: Buffer; sha256?: string; stagingPath?: string; error?: string }> {
    let lastError = "";
    for (let attempt = 0; attempt <= this.maxDownloadRetries; attempt += 1) {
      if (attempt > 0) this.stats.downloadOnlyRetries += 1;
      const partPath = path.join(
        params.stagingJobDir,
        `${params.localFileName}.${crypto.randomBytes(4).toString("hex")}.part`,
      );
      try {
        const res = await this.execControlled(
          params.executablePath,
          ["download", "-s", params.sessionName, params.remotePath, partPath],
          this.transferTimeoutMs,
        );
        if (res.timedOut || res.exitCode !== 0 || !fs.existsSync(partPath)) {
          lastError = res.timedOut ? "下载超时" : `下载失败（退出码 ${res.exitCode ?? "unknown"}）`;
          continue;
        }
        const buf = fs.readFileSync(partPath);
        if (buf.byteLength === 0) {
          lastError = "下载文件为空（0 B）";
          continue;
        }
        if (params.expectedSizeBytes !== null && buf.byteLength !== params.expectedSizeBytes) {
          lastError = `大小不一致（预期 ${params.expectedSizeBytes} B，实测 ${buf.byteLength} B）`;
          continue;
        }
        const actualSha = sha256Buffer(buf);
        if (params.expectedSha256 !== null && actualSha !== params.expectedSha256) {
          lastError = "SHA-256 校验不一致";
          continue;
        }
        const finalPath = path.join(params.stagingJobDir, params.localFileName);
        fs.renameSync(partPath, finalPath);
        return { ok: true, bytes: buf, sha256: actualSha, stagingPath: finalPath };
      } finally {
        if (fs.existsSync(partPath)) {
          try {
            fs.unlinkSync(partPath);
          } catch {
            // ignore
          }
        }
      }
    }
    return { ok: false, error: lastError };
  }

  /**
   * Distinct control verb #1: `interrupt_job`
   * Stops ONLY the currently running execution; NEVER terminates the VM!
   * Honestly reports `supported: false` when the CLI/runtime lacks interrupt support.
   */
  async interruptJob(params: {
    projectId: string;
    runtimeId: string;
    jobId?: string;
    reason?: string;
  }): Promise<ColabRuntimeControlOutcome> {
    const cap = this.getControlCapabilities().find((c) => c.action === "interrupt_job")!;
    if (!cap.supported) {
      return {
        supported: false,
        applied: false,
        runtimePreserved: true,
        impactSummary: cap.impactSummary,
        fallbackSuggestion: cap.fallbackSuggestion,
        message: `未执行中断作业：${cap.reason}（虚拟机保持原状，未伪造成功）。${cap.fallbackSuggestion ?? ""}`,
      };
    }

    const stdRow = this.standaloneLedger.getByRuntimeId(params.runtimeId);
    if (!stdRow || stdRow.project_id !== params.projectId || stdRow.ownership !== "hub_owned") {
      return {
        supported: true,
        applied: false,
        runtimePreserved: true,
        impactSummary: cap.impactSummary,
        fallbackSuggestion: "请仅对当前项目的 hub_owned 运行中实例执行中断作业。",
        message: `已拦截中断请求：实例 ${params.runtimeId} 不属于当前项目或非 hub_owned。`,
      };
    }

    this.stats.interruptCalls += 1;
    const active = this.handoffLedger.getActiveByRuntimeId(params.runtimeId);
    if (active?.attempt_id) {
      this.interruptedAttemptIds.add(active.attempt_id);
      const ctrl = this.activeControllersByAttempt.get(active.attempt_id);
      ctrl?.abort(params.reason ?? "用户/Agent 请求中断当前作业（保留虚拟机）");
    } else {
      const ctrl = this.activeControllersByRuntime.get(params.runtimeId);
      ctrl?.abort(params.reason ?? "用户/Agent 请求中断当前作业（保留虚拟机）");
    }

    const nowIso = this.clock().toISOString();
    let updatedView: ColabRuntimeHandoffView | undefined;
    if (active) {
      this.handoffLedger.updateHandoff({
        handoffId: active.handoff_id,
        status: "interrupted",
        taskResultStatus: "已中断作业",
        releaseStatus: stdRow.status === "active" ? "kept_active" : "not_applicable",
        logSummary: sanitizeDisplayText(
          `已中断当前作业（${params.reason ?? "保留虚拟机继续运行"}），实例 [${stdRow.session_name}] 未删除、原回收期限 ${stdRow.scheduled_stop_at} 不变。`,
          240,
        ),
        nowIso,
      });
      updatedView = this.handoffLedger.getByHandoffId(active.handoff_id) ?? undefined;
    }

    return {
      supported: true,
      applied: true,
      runtimePreserved: true,
      impactSummary: cap.impactSummary,
      fallbackSuggestion: null,
      message: `已对实例 [${stdRow.session_name}] 执行「中断作业」：仅停止当前运行作业，虚拟机保持 active（仍按原回收期限 ${stdRow.scheduled_stop_at} 计费与回收）。`,
      handoff: updatedView,
    };
  }

  /**
   * Distinct control verb #2: `restart_kernel`
   * Resets kernel/notebook state while keeping the VM & disk files intact!
   * Honestly reports `supported: false` when the CLI/whitelist lacks `restart-kernel`.
   */
  async restartKernel(params: {
    projectId: string;
    runtimeId: string;
    reason?: string;
  }): Promise<ColabRuntimeControlOutcome> {
    const cap = this.getControlCapabilities().find((c) => c.action === "restart_kernel")!;
    if (!cap.supported) {
      return {
        supported: false,
        applied: false,
        runtimePreserved: true,
        impactSummary: cap.impactSummary,
        fallbackSuggestion: cap.fallbackSuggestion,
        message: `未执行重启内核：${cap.reason}（虚拟机保持原状，未伪造成功）。${cap.fallbackSuggestion ?? ""}`,
      };
    }

    const stdRow = this.standaloneLedger.getByRuntimeId(params.runtimeId);
    if (!stdRow || stdRow.project_id !== params.projectId || stdRow.ownership !== "hub_owned") {
      return {
        supported: true,
        applied: false,
        runtimePreserved: true,
        impactSummary: cap.impactSummary,
        fallbackSuggestion: "请仅对当前项目的 hub_owned 运行中实例执行重启内核。",
        message: `已拦截重启内核请求：实例 ${params.runtimeId} 不属于当前项目或非 hub_owned。`,
      };
    }
    if (stdRow.status !== "active") {
      return {
        supported: true,
        applied: false,
        runtimePreserved: false,
        impactSummary: cap.impactSummary,
        fallbackSuggestion: "实例当前未运行，无需重启内核。",
        message: `实例 [${stdRow.session_name}] 当前状态为 ${stdRow.status}，无法重启内核。`,
      };
    }

    const located = await this.runner.locate();
    if (!located.found) {
      return {
        supported: false,
        applied: false,
        runtimePreserved: true,
        impactSummary: cap.impactSummary,
        fallbackSuggestion: cap.fallbackSuggestion,
        message: "未检测到本机 Colab CLI，无法执行重启内核。",
      };
    }

    const safeSession = validateHubColabSessionName(stdRow.session_name);
    this.stats.restartKernelCalls += 1;
    // Note: invoked strictly via optional capability-verified executor (or runner wrapped fail-closed)
    // without ever weakening read-only/exec whitelists.
    const args = this.withGlobalFlags(["restart-kernel", "-s", safeSession]);
    let res: ColabCliExecResult;
    try {
      res = this.restartKernelExecutor
        ? await this.restartKernelExecutor(located.executablePath, args, this.controlTimeoutMs)
        : await this.runner.exec(located.executablePath, args, {
            timeoutMs: this.controlTimeoutMs,
          });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        supported: false,
        applied: false,
        runtimePreserved: true,
        impactSummary: cap.impactSummary,
        fallbackSuggestion: cap.fallbackSuggestion,
        message: `未执行重启内核：${sanitizeDisplayText(msg, 180)}（虚拟机保持运行未被终止）。`,
      };
    }
    if (res.timedOut || res.exitCode !== 0) {
      return {
        supported: false,
        applied: false,
        runtimePreserved: true,
        impactSummary: cap.impactSummary,
        fallbackSuggestion:
          "当前 CLI 返回不支持或失败，请在 Colab 网页端手动重启内核，或释放实例后重新开机。",
        message: `重启内核失败或不受支持（退出码 ${res.exitCode ?? "timeout"}）：${sanitizeDisplayText(
          res.stderr.trim() || res.stdout.trim() || "未知错误",
          140,
        )}（虚拟机保持运行未被终止）。`,
      };
    }

    const latest = this.handoffLedger.getLatestByRuntimeId(params.runtimeId);
    let updatedView: ColabRuntimeHandoffView | undefined;
    if (latest) {
      this.handoffLedger.updateHandoff({
        handoffId: latest.handoff_id,
        logSummary: `已重启内核（${params.reason ?? "清空内存变量与执行状态"}），虚拟机 [${safeSession}] 与磁盘文件已保留。`,
        nowIso: this.clock().toISOString(),
      });
      updatedView = this.handoffLedger.getByHandoffId(latest.handoff_id) ?? undefined;
    }

    return {
      supported: true,
      applied: true,
      runtimePreserved: true,
      impactSummary: cap.impactSummary,
      fallbackSuggestion: null,
      message: `已重启实例 [${safeSession}] 的内核：内存变量与执行状态已重置，虚拟机与磁盘文件已保留（原回收期限 ${stdRow.scheduled_stop_at} 不变，仍继续计费）。`,
      handoff: updatedView,
    };
  }

  /**
   * Records explicit supervision preservation note when job/project is paused.
   * Pausing halts NEW dispatches ONLY; existing reuse supervision & checkpoints remain intact!
   */
  recordPausePreservesSupervision(projectId: string, jobId: string | undefined, reason?: string): void {
    const rows = jobId
      ? this.handoffLedger.listRowsForJob(projectId, jobId)
      : this.db
          .getConnection()
          .prepare(
            "SELECT * FROM colab_runtime_handoffs WHERE project_id = ? AND status IN ('running', 'queued')",
          )
          .all(projectId) as unknown as StoredColabRuntimeHandoffRow[];

    const nowIso = this.clock().toISOString();
    const note = sanitizeDisplayText(
      `已暂停新派发（${reason ?? "手动暂停"}），但复用实例的监管、检查点与原回收期限约束未放弃。`,
      220,
    );
    for (const row of rows) {
      if (row.status === "running" || row.status === "queued") {
        this.handoffLedger.updateHandoff({
          handoffId: row.handoff_id,
          pausePreservesSupervisionNote: note,
          nowIso,
        });
      }
    }
  }

  async cancelStep(ctx: StepCancelContext): Promise<StepCancelResult> {
    const hof = this.handoffLedger.getByAttemptId(ctx.attemptId);
    const ctrl = this.activeControllersByAttempt.get(ctx.attemptId);
    ctrl?.abort(ctx.reason);
    if (!hof) {
      return {
        attempted: true,
        cancellable: true,
        confirmed: true,
        possibleCharge: false,
        message: `复用步骤「${ctx.step.title}」在启动前已取消（新建实例 0）。`,
      };
    }
    const postPolicy = hof.post_run_policy;
    if (postPolicy === "release_after_run") {
      const ev = await this.standaloneDriver.releaseOwnedRuntimeAndVerify({
        runtimeId: hof.runtime_id,
        projectId: ctx.projectId,
        sessionName: hof.session_name,
        stopIfAlive: true,
        reason: `取消任务触发释放（用后策略：用完释放）：${ctx.reason}`,
      });
      this.handoffLedger.updateHandoff({
        handoffId: hof.handoff_id,
        status: "cancelled",
        taskResultStatus: "已取消",
        releaseStatus: ev.verified ? "released_verified" : "release_pending",
        logSummary: ev.verified
          ? `任务已取消并核实释放实例 [${hof.session_name}]`
          : `[RELEASE_PENDING] 任务已取消但释放未确认`,
        nowIso: this.clock().toISOString(),
      });
      return {
        attempted: true,
        cancellable: true,
        confirmed: ev.verified,
        possibleCharge: !ev.verified,
        message: ev.verified ? `已取消并核实释放：${ev.summary}` : `[RELEASE_PENDING] ${ev.summary}`,
      };
    }
    return {
      attempted: true,
      cancellable: true,
      confirmed: true,
      possibleCharge: true,
      message: `已取消复用作业；因策略为「留给我继续用」，实例 [${hof.session_name}] 保持运行（仍受原回收期限 ${hof.original_scheduled_stop_at} 约束）。`,
    };
  }

  async stopRuntime(ctx: RuntimeStopContext): Promise<RuntimeStopResult> {
    const ev = await this.standaloneDriver.releaseOwnedRuntimeAndVerify({
      runtimeId: ctx.runtimeId,
      projectId: ctx.projectId,
      sessionName: ctx.sessionName,
      stopIfAlive: true,
      reason: ctx.reason,
    });
    const latest = this.handoffLedger.getLatestByRuntimeId(ctx.runtimeId);
    if (latest) {
      this.handoffLedger.updateHandoff({
        handoffId: latest.handoff_id,
        releaseStatus: ev.verified ? "released_verified" : "release_pending",
        nowIso: this.clock().toISOString(),
      });
    }
    return {
      confirmed: ev.verified,
      possibleCharge: !ev.verified,
      stoppedAt: ev.verifiedAt ?? undefined,
      message: ev.summary,
    };
  }

  async lookupRemoteAttempt(ctx: RemoteAttemptLookupContext): Promise<RemoteAttemptLookupResult> {
    const hof =
      this.handoffLedger.getByAttemptId(ctx.attemptId) ??
      this.handoffLedger.getByJobAndStep(ctx.jobId, ctx.stepId);
    if (!hof) {
      return {
        state: "unknown",
        remoteTaskId: ctx.remoteRef,
        note: "未在本地 colab_runtime_handoffs 台账中找到复用记录（绝不新开实例）。",
      };
    }

    const storedCkpts = this.runtimeLedger.listStoredCheckpointRowsForRuntime(hof.runtime_id);
    const recoveredArtifacts: SimulatedArtifactDraft[] = [];
    for (const c of storedCkpts) {
      if (c.archive_status !== "archived_verified" || !c.relative_path) continue;
      const ref = `colab://${hof.session_name}${c.remote_path}`;
      const bytes =
        this.memoryStagingBytes.get(ref) ??
        (c.staging_file_path && fs.existsSync(c.staging_file_path)
          ? fs.readFileSync(c.staging_file_path)
          : null);
      if (bytes && bytes.byteLength > 0) {
        const sha = sha256Buffer(bytes);
        recoveredArtifacts.push({
          kind: "checkpoint",
          title: `Colab 复用检查点 ${c.file_name}（崩溃/重启恢复）`,
          relativePath: c.relative_path,
          mimeType: inferMimeType(c.file_name),
          sizeBytes: bytes.byteLength,
          sha256: sha,
          verificationStatus: "verified",
          verificationNote: `崩溃/重启后从已保存检查点恢复校验一致（SHA-256 ${sha.slice(0, 12)}…，未重跑、未新开实例）。`,
          remoteRef: hof.endpoint ?? hof.session_name,
          remoteArtifactRef: ref,
          contentBytes: bytes,
          isSimulated: false,
        });
      }
    }

    const stdRow = this.standaloneLedger.getByRuntimeId(hof.runtime_id);
    const deadlineMs = Date.parse(hof.original_scheduled_stop_at);
    const expired = Number.isFinite(deadlineMs) && deadlineMs <= this.clock().getTime();

    if (
      hof.post_run_policy === "release_after_run" ||
      hof.release_status === "release_pending" ||
      expired ||
      stdRow?.status === "release_pending"
    ) {
      const ev = await this.standaloneDriver.releaseOwnedRuntimeAndVerify({
        runtimeId: hof.runtime_id,
        projectId: ctx.projectId,
        sessionName: hof.session_name,
        stopIfAlive: true,
        reason: expired
          ? "崩溃/重启对账发现已到达原回收期限，执行停机并核实释放"
          : "崩溃/重启对账重试释放并核实后端 sessions",
      });
      this.handoffLedger.updateHandoff({
        handoffId: hof.handoff_id,
        releaseStatus: ev.verified ? "released_verified" : "release_pending",
        logSummary: ev.verified
          ? `崩溃/重启恢复：已核实释放并恢复 ${recoveredArtifacts.length} 份检查点`
          : `[RELEASE_PENDING] 崩溃/重启后仍未核实释放（已保留 ${recoveredArtifacts.length} 份检查点）`,
        nowIso: this.clock().toISOString(),
      });
      if (!ev.verified) {
        return {
          state: "unknown",
          remoteTaskId: hof.endpoint ?? hof.session_name,
          note: `[RELEASE_PENDING] ${ev.summary}（已保留检查点 ${recoveredArtifacts.length} 份）`,
        };
      }
      return {
        state: "found_succeeded",
        remoteTaskId: hof.endpoint ?? hof.session_name,
        settlementSource: "estimated",
        actualCosts: ctx.reservedCosts.map((c) => ({
          platform: c.platform,
          unitKey: c.unitKey,
          actualMinor: c.minorUnits,
          basis: "estimated_conservative_settle",
        })),
        artifacts: recoveredArtifacts,
        note: `崩溃/重启对账已核实释放并恢复 ${recoveredArtifacts.length} 份检查点（新建实例 0）。`,
      };
    }

    return {
      state: "found_running",
      remoteTaskId: hof.endpoint ?? hof.session_name,
      note: `监管未放弃：实例 [${hof.session_name}] 仍在运行（受原回收期限 ${hof.original_scheduled_stop_at} 约束，已保留检查点 ${recoveredArtifacts.length} 份）。`,
    };
  }

  async downloadRemoteArtifact(
    ctx: RemoteArtifactDownloadContext,
  ): Promise<RemoteArtifactDownloadResult> {
    const inMem = this.memoryStagingBytes.get(ctx.remoteArtifactRef);
    if (inMem && inMem.byteLength > 0) {
      return {
        ok: true,
        contentBytes: inMem,
        expectedSizeBytes: inMem.byteLength,
        expectedSha256: sha256Buffer(inMem),
        artifactWriteFailure: ctx.simulation?.artifactWriteFailure ?? "none",
        note: "已从本地暂存校验副本补取复用任务产物（未重跑脚本、未新开实例）。",
      };
    }
    return {
      ok: false,
      code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
      reason: `未能补取原复用产物 ${ctx.remoteArtifactRef}（禁止重跑脚本）。`,
      nextAction: "请核对已保留的检查点归档。",
    };
  }
}

export function isColabReuseStep(step?: { platform?: string; action?: string; reuseRuntimeId?: string }): boolean {
  return Boolean(
    step &&
      step.platform === "colab" &&
      step.action === "colab:run_script" &&
      typeof step.reuseRuntimeId === "string" &&
      step.reuseRuntimeId.trim().length > 0,
  );
}
