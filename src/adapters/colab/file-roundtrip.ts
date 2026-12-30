import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isPathInsideRealDir, isSensitiveFilePath, type PolicyEngine } from "../../policy/index.js";
import {
  COLAB_REAL_ROUNDTRIP_STATUS_LABELS,
  HUB_ERROR_CODES,
  HubError,
  sanitizeDisplayText,
  type ColabRealDriveAuthState,
  type ColabRealFileRoundtripSummary,
  type ColabRealIntegrityBasis,
  type ColabRealLsListingResult,
  type ColabRealRemoteFileEntry,
  type ColabRealRoundtripDirection,
  type ColabRealRoundtripStatus,
  type ColabRealRuntimeOption,
  type ColabRealTransferRecord,
} from "../../shared/index.js";
import type { HubDatabase } from "../../storage/index.js";
import {
  assertNoSymlinkSegmentsUnderRoot,
  assertSafeLocalPathShape,
  deriveSafeDirLabel,
  resolveDefaultSaveDir,
  validateAndPrepareTargetDirectory,
} from "../../workspace/storage-manager.js";
import {
  ensureWorkspaceSchema,
  type StoredAllowedInputEntry,
  type TaskWorkspaceBindingRow,
} from "../../workspace/schema.js";
import { ProcessColabExecRunner } from "./exec-runner.js";
import {
  assertControlledColabExecArgs,
  assertSafeColabLocalFileArg,
  assertSafeColabRemoteDirPath,
  assertSafeColabRemotePath,
  validateHubColabSessionName,
} from "./exec-whitelist.js";
import {
  detectColabAuthFailure,
  parseColabSessionsOutput,
  parseColabWhoamiOutput,
  stripAnsi,
} from "./parser.js";
import { isColabAccountAliasConsistent } from "./short-job-driver.js";
import type { ColabAuthMode, ColabCliExecResult, ColabCliRunner } from "./types.js";

const DEFAULT_CONTROL_TIMEOUT_MS = 15_000;
const DEFAULT_TRANSFER_TIMEOUT_MS = 45_000;
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;
const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const LEGACY_FAKE_JSON_PREFIX = "AIHUB_FILES_JSON:";
const COLAB_CLI_ERROR_PREFIX = "[colab] Error:";

export const COLAB_REAL_CLI_FILES_CONTRACT =
  "ls / upload / download (google-colab-cli 0.8.1)";

export const COLAB_REAL_LS_HONESTY_NOTE =
  "colab ls 0.8.1 仅返回名称与目录标记，大小/哈希/软链接状态为未知，不伪造完整性";

/**
 * R10 (#58): Idempotent SQLite bootstrap for real 0.8.1 Colab file roundtrip & independent Drive auth.
 * Deliberately placed outside `src/storage/migrations.ts` to keep parallel merges conflict-free.
 */
export function ensureColabRealFileRoundtripSchema(db: HubDatabase): void {
  const conn = db.getConnection();
  conn.exec(`
    CREATE TABLE IF NOT EXISTS colab_r10_transfers (
      record_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      runtime_id TEXT NOT NULL,
      session_name TEXT NOT NULL,
      account_alias TEXT NOT NULL,
      direction TEXT NOT NULL,
      remote_path TEXT NOT NULL,
      local_label TEXT NOT NULL,
      file_name TEXT NOT NULL,
      size_bytes INTEGER NULL,
      expected_sha256 TEXT NULL,
      actual_sha256 TEXT NULL,
      digest_matched INTEGER NOT NULL DEFAULT 0,
      integrity_basis TEXT NOT NULL DEFAULT 'none',
      status TEXT NOT NULL,
      conflict_strategy TEXT NOT NULL DEFAULT 'fail',
      renamed_on_conflict INTEGER NOT NULL DEFAULT 0,
      part_cleaned_up INTEGER NOT NULL DEFAULT 0,
      existing_file_preserved INTEGER NOT NULL DEFAULT 1,
      drive_archive_authorized INTEGER NOT NULL DEFAULT 0,
      error_code TEXT NULL,
      error_message TEXT NULL,
      actor TEXT NOT NULL DEFAULT 'panel',
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_colab_r10_transfers_project
      ON colab_r10_transfers (project_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS colab_r10_drive_auth (
      project_id TEXT PRIMARY KEY,
      authorized INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL,
      updated_by TEXT NOT NULL
    );
  `);
}

function normalizeRemoteDirInput(rawDir: string): string {
  const trimmed = rawDir.trim();
  if (!trimmed) return "/content";
  if (trimmed === "content") return "/content";
  if (trimmed.startsWith("content/")) return `/${trimmed}`;
  return trimmed;
}

/**
 * Builds validated real google-colab-cli 0.8.1 `ls -s <session> <remoteDir>` argv.
 */
export function buildRealColabLsArgv(sessionName: string, remoteDir = "/content"): string[] {
  const safeSession = validateHubColabSessionName(sessionName);
  const safeDir = assertSafeColabRemoteDirPath(normalizeRemoteDirInput(remoteDir));
  return [...assertControlledColabExecArgs(["ls", "-s", safeSession, safeDir])];
}

/**
 * Builds validated real google-colab-cli 0.8.1 `upload -s <session> <localFile> <remoteDest>` argv.
 */
export function buildRealColabUploadArgv(
  sessionName: string,
  localFilePath: string,
  remoteDestPath: string,
): string[] {
  const safeSession = validateHubColabSessionName(sessionName);
  const safeLocal = assertSafeColabLocalFileArg(localFilePath, "待上传文件");
  const safeRemote = assertSafeColabRemotePath(remoteDestPath);
  return [...assertControlledColabExecArgs(["upload", "-s", safeSession, safeLocal, safeRemote])];
}

/**
 * Builds validated real google-colab-cli 0.8.1 `download -s <session> <remoteFile> <localDest>` argv.
 */
export function buildRealColabDownloadArgv(
  sessionName: string,
  remoteFilePath: string,
  localDestPath: string,
): string[] {
  const safeSession = validateHubColabSessionName(sessionName);
  const safeRemote = assertSafeColabRemotePath(remoteFilePath);
  const safeLocal = assertSafeColabLocalFileArg(localDestPath, "下载落盘");
  return [...assertControlledColabExecArgs(["download", "-s", safeSession, safeRemote, safeLocal])];
}

/**
 * Parses authentic `google-colab-cli 0.8.1` `files.py:ls` plain-text output.
 * Real 0.8.1 prints one filename per line (directories end with `/`) and provides NO size,
 * SHA-256 hash, mtime, or symlink metadata. Missing metadata MUST stay `null` / `"unknown"`.
 */
export function parseRealColabLsPlainText(
  stdout: string,
  remoteDir = "/content",
): ColabRealRemoteFileEntry[] {
  const safeDir = assertSafeColabRemoteDirPath(normalizeRemoteDirInput(remoteDir));
  const cleaned = stripAnsi(stdout);
  const entries: ColabRealRemoteFileEntry[] = [];

  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line.startsWith(LEGACY_FAKE_JSON_PREFIX)) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message:
          "检测到旧版模拟 JSON 标记（AIHUB_FILES_JSON:），真实 google-colab-cli 0.8.1 `colab ls` 仅返回逐行纯文本名称，已拒绝伪造结构化元数据。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请使用真实 0.8.1 `colab ls -s <会话> <目录>` 纯文本输出。",
      });
    }

    if (line.startsWith(COLAB_CLI_ERROR_PREFIX)) {
      const detail = sanitizeDisplayText(line.slice(COLAB_CLI_ERROR_PREFIX.length).trim(), 160);
      throw new HubError({
        code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        message: `远端目录「${safeDir}」读取失败：${detail || "CLI 返回错误"}。`,
        retryable: true,
        possibleCharge: false,
        nextAction: "请确认会话仍在运行且目录路径正确后重试。",
      });
    }

    const isDir = line.endsWith("/");
    const rawName = isDir ? line.slice(0, -1) : line;
    if (
      !rawName ||
      rawName === "." ||
      rawName === ".." ||
      rawName.includes("..") ||
      rawName.includes("/") ||
      rawName.includes("\\") ||
      CONTROL_CHAR_RE.test(rawName)
    ) {
      // Strictly drop traversal or malformed entries from remote stdout
      continue;
    }

    const entryPath = safeDir === "/content" ? `/content/${rawName}` : `${safeDir}/${rawName}`;
    if (entryPath.split("/").includes("..")) {
      continue;
    }

    const sensitiveCheck = isSensitiveFilePath(entryPath);
    entries.push({
      path: entryPath,
      name: sanitizeDisplayText(rawName, 128),
      isDir,
      sizeBytes: null,
      sizeStatus: "unknown",
      sha256: null,
      sha256Status: "unknown",
      isSymlink: null,
      symlinkStatus: "unknown",
      modifiedAt: null,
      mtimeStatus: "unknown",
      sensitiveBlocked: sensitiveCheck.sensitive,
      sensitiveReason: sensitiveCheck.sensitive
        ? `敏感文件已拦截：${sensitiveCheck.reason}`
        : null,
      metadataHonestyNote: COLAB_REAL_LS_HONESTY_NOTE,
    });
  }

  return entries;
}

interface StoredR10TransferRow {
  record_id: string;
  project_id: string;
  runtime_id: string;
  session_name: string;
  account_alias: string;
  direction: ColabRealRoundtripDirection;
  remote_path: string;
  local_label: string;
  file_name: string;
  size_bytes: number | null;
  expected_sha256: string | null;
  actual_sha256: string | null;
  digest_matched: number;
  integrity_basis: ColabRealIntegrityBasis;
  status: ColabRealRoundtripStatus;
  conflict_strategy: "fail" | "rename";
  renamed_on_conflict: number;
  part_cleaned_up: number;
  existing_file_preserved: number;
  drive_archive_authorized: number;
  error_code: string | null;
  error_message: string | null;
  actor: "agent" | "panel";
  created_at: string;
}

function mapR10TransferRow(row: StoredR10TransferRow): ColabRealTransferRecord {
  const hashForShort = row.actual_sha256 || row.expected_sha256 || "";
  return {
    recordId: row.record_id,
    projectId: row.project_id,
    runtimeId: row.runtime_id,
    sessionName: row.session_name,
    accountAlias: row.account_alias,
    direction: row.direction,
    remotePath: row.remote_path,
    localLabel: row.local_label,
    fileName: row.file_name,
    sizeBytes: row.size_bytes === null ? null : Number(row.size_bytes),
    expectedSha256: row.expected_sha256,
    actualSha256: row.actual_sha256,
    shortSha256: hashForShort ? hashForShort.slice(0, 12) : "—",
    digestMatched: row.digest_matched === 1,
    integrityBasis: row.integrity_basis,
    status: row.status,
    statusLabel: COLAB_REAL_ROUNDTRIP_STATUS_LABELS[row.status] ?? row.status,
    conflictStrategy: row.conflict_strategy === "rename" ? "rename" : "fail",
    renamedOnConflict: row.renamed_on_conflict === 1,
    partCleanedUp: row.part_cleaned_up === 1,
    existingFilePreserved: row.existing_file_preserved === 1,
    driveArchiveAuthorized: row.drive_archive_authorized === 1,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    actor: row.actor === "agent" ? "agent" : "panel",
    createdAt: row.created_at,
  };
}

function sha256Buffer(bytes: Buffer): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function safeParseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function sanitizeLocalTargetFileName(rawFileName: string): string {
  const trimmed = rawFileName.trim();
  if (
    !trimmed ||
    trimmed.length > 160 ||
    CONTROL_CHAR_RE.test(trimmed) ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes(":") ||
    trimmed === "." ||
    trimmed === ".."
  ) {
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: "目标文件名非法（禁止路径分隔符、控制字符或 ..），未写入本地文件。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请提供不含路径分隔符的常规文件名。",
    });
  }
  if (WINDOWS_RESERVED_NAME_RE.test(trimmed)) {
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: "目标文件名命中系统保留设备名，已拒绝。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请更换为常规文件名。",
    });
  }
  const sensitive = isSensitiveFilePath(trimmed);
  if (sensitive.sensitive) {
    throw new HubError({
      code: HUB_ERROR_CODES.SENSITIVE_ATTACHMENT_BLOCKED,
      message: `拒绝下载或写入敏感文件名：${sensitive.reason}。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "禁止传输凭据、密钥或环境变量文件。",
    });
  }
  return trimmed;
}

function resolveNoOverwriteTarget(
  targetDirReal: string,
  baseFileName: string,
  strategy: "fail" | "rename",
): { targetPath: string; finalFileName: string; renamedOnConflict: boolean } {
  const initialPath = path.join(targetDirReal, baseFileName);
  if (!fs.existsSync(initialPath)) {
    return { targetPath: initialPath, finalFileName: baseFileName, renamedOnConflict: false };
  }
  if (strategy === "fail") {
    throw new ColabRoundtripError({
      hubCode: HUB_ERROR_CODES.INVALID_INPUT,
      errorCode: "OVERWRITE_BLOCKED",
      message: `目标目录已存在同名文件「${sanitizeDisplayText(baseFileName, 64)}」，已禁止静默覆盖并完整保留原文件。`,
      retryable: false,
      nextAction: "请更换目标文件名，或显式选择重命名冲突策略（rename）后再下载。",
    });
  }
  const parsed = path.parse(baseFileName);
  for (let i = 1; i <= 1000; i += 1) {
    const candidateName = `${parsed.name} (${i})${parsed.ext}`;
    const candidatePath = path.join(targetDirReal, candidateName);
    if (!fs.existsSync(candidatePath)) {
      return { targetPath: candidatePath, finalFileName: candidateName, renamedOnConflict: true };
    }
  }
  throw new HubError({
    code: HUB_ERROR_CODES.INTERNAL_ERROR,
    message: "目标目录同名文件过多（超过 1000 份），已保留原文件。",
    retryable: false,
    possibleCharge: false,
    nextAction: "请切换新的输出目录或指定独立文件名。",
  });
}

export class ColabRoundtripError extends HubError {
  readonly roundtripErrorCode: string;

  constructor(params: {
    hubCode: HubError["code"];
    errorCode: string;
    message: string;
    retryable: boolean;
    nextAction: string;
  }) {
    super({
      code: params.hubCode,
      message: params.message,
      retryable: params.retryable,
      possibleCharge: false,
      nextAction: params.nextAction,
    });
    this.roundtripErrorCode = params.errorCode;
  }
}

interface ResolvedRuntimeRecord {
  runtimeId: string;
  projectId: string;
  sessionName: string;
  accountAlias: string;
  hardware: string;
  ownership: string;
  status: string;
  source: "daily" | "standalone";
}

interface VerifiedRuntimeContext {
  runtime: ResolvedRuntimeRecord;
  sessionName: string;
  verifiedAccountAlias: string;
  executablePath: string;
}

export interface ColabRealFileRoundtripServiceOptions {
  db: HubDatabase;
  policyEngine: PolicyEngine;
  runner?: ColabCliRunner;
  authMode?: ColabAuthMode;
  configPath?: string;
  controlTimeoutMs?: number;
  transferTimeoutMs?: number;
  /** Optional explicit extra authorized local directories (used by R31 orchestration or controlled tests). */
  authorizedRoots?: readonly string[];
  clock?: () => Date;
}

export interface RealListFilesInput {
  projectId: string;
  runtimeId: string;
  remoteDir?: string;
  actor?: "agent" | "panel";
}

export interface RealUploadFileInput {
  projectId: string;
  runtimeId: string;
  localFilePath: string;
  remotePath: string;
  jobId?: string;
  actor?: "agent" | "panel";
}

export interface RealDownloadFileInput {
  projectId: string;
  runtimeId: string;
  remotePath: string;
  targetKind?: "toolbox_default" | "workspace_bound" | "custom_authorized";
  targetDir?: string;
  targetFileName?: string;
  jobId?: string;
  /** Default is strictly `"fail"` to guarantee zero silent same-name overwrite. */
  conflictStrategy?: "fail" | "rename";
  expectedSha256?: string;
  expectedSizeBytes?: number;
  actor?: "agent" | "panel";
}

export interface RealRoundtripInput {
  projectId: string;
  runtimeId: string;
  localFilePath: string;
  remotePath: string;
  targetKind?: "toolbox_default" | "workspace_bound" | "custom_authorized";
  targetDir?: string;
  targetFileName?: string;
  jobId?: string;
  conflictStrategy?: "fail" | "rename";
  actor?: "agent" | "panel";
}

export interface RealDriveArchiveInput {
  projectId: string;
  runtimeId: string;
  remotePath: string;
  driveTargetLabel?: string;
  actor?: "agent" | "panel";
}

export interface RealUploadResult {
  record: ColabRealTransferRecord;
  driveArchiveAuthorized: boolean;
}

export interface RealDownloadResult {
  record: ColabRealTransferRecord;
  localFilePath: string;
  driveArchiveAuthorized: boolean;
}

export interface RealRoundtripResult {
  uploadRecord: ColabRealTransferRecord;
  downloadRecord: ColabRealTransferRecord;
  localFilePath: string;
  roundtripVerified: true;
  sha256: string;
  sizeBytes: number;
  driveArchiveAuthorized: boolean;
}

const EXPIRED_RUNTIME_STATUSES = new Set([
  "released_verified",
  "released",
  "failed_mismatch_stopped",
  "due_for_release",
  "stopping",
  "release_pending",
  "expired",
  "failed",
  "stopped",
]);

function tableExists(db: HubDatabase, tableName: string): boolean {
  const row = db
    .getConnection()
    .prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName) as { found: number } | undefined;
  return Boolean(row);
}

/**
 * R10 (#58): Real google-colab-cli 0.8.1 file roundtrip service.
 * - Uses top-level `ls -s <session> <path>`, `upload -s <session> <local> <remote>`,
 *   and `download -s <session> <remote> <local>` matching upstream `files.py`.
 * - Reports missing `size`, `sha256`, `isSymlink`, `mtime` honestly as `null` / `"unknown"`.
 * - Hard-blocks traversal (`..`), unauthorized dirs, symlink escapes, and silent overwrites.
 * - Atomic `.part` download ensures interrupted/corrupted transfers never overwrite existing files.
 * - Keeps Google Drive archive authorization strictly independent from local transfer.
 * - Exported cleanly for R31 (#79 跨平台成片) reuse.
 */
export class ColabRealFileRoundtripService {
  private readonly db: HubDatabase;
  private readonly policyEngine: PolicyEngine;
  private readonly runner: ColabCliRunner;
  private readonly authMode?: ColabAuthMode;
  private readonly configPath?: string;
  private readonly controlTimeoutMs: number;
  private readonly transferTimeoutMs: number;
  private readonly extraAuthorizedRoots: readonly string[];
  private readonly clock: () => Date;

  constructor(options: ColabRealFileRoundtripServiceOptions) {
    this.db = options.db;
    this.policyEngine = options.policyEngine;
    this.runner = options.runner ?? new ProcessColabExecRunner();
    this.authMode = options.authMode;
    this.configPath = options.configPath;
    this.controlTimeoutMs = options.controlTimeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS;
    this.transferTimeoutMs = options.transferTimeoutMs ?? DEFAULT_TRANSFER_TIMEOUT_MS;
    this.extraAuthorizedRoots = options.authorizedRoots ?? [];
    this.clock = options.clock ?? options.policyEngine.getClock();
    ensureColabRealFileRoundtripSchema(this.db);
    ensureWorkspaceSchema(this.db);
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
  ): Promise<ColabCliExecResult> {
    const safeArgs = assertControlledColabExecArgs(this.withGlobalFlags(subcommandArgs));
    return this.runner.exec(executablePath, safeArgs, { timeoutMs });
  }

  private recordTransfer(params: {
    projectId: string;
    runtimeId: string;
    sessionName: string;
    accountAlias: string;
    direction: ColabRealRoundtripDirection;
    remotePath: string;
    localLabel: string;
    fileName: string;
    sizeBytes: number | null;
    expectedSha256?: string | null;
    actualSha256?: string | null;
    digestMatched: boolean;
    integrityBasis: ColabRealIntegrityBasis;
    status: ColabRealRoundtripStatus;
    conflictStrategy: "fail" | "rename";
    renamedOnConflict?: boolean;
    partCleanedUp?: boolean;
    existingFilePreserved?: boolean;
    driveArchiveAuthorized?: boolean;
    errorCode?: string | null;
    errorMessage?: string | null;
    actor: "agent" | "panel";
  }): ColabRealTransferRecord {
    const recordId = `cr10_${crypto.randomBytes(6).toString("hex")}`;
    const createdAt = this.clock().toISOString();
    return this.db.runInTransaction((conn) => {
      conn
        .prepare(
          `INSERT INTO colab_r10_transfers (
            record_id, project_id, runtime_id, session_name, account_alias,
            direction, remote_path, local_label, file_name, size_bytes,
            expected_sha256, actual_sha256, digest_matched, integrity_basis, status,
            conflict_strategy, renamed_on_conflict, part_cleaned_up, existing_file_preserved,
            drive_archive_authorized, error_code, error_message, actor, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          recordId,
          params.projectId,
          params.runtimeId,
          params.sessionName,
          sanitizeDisplayText(params.accountAlias, 80),
          params.direction,
          sanitizeDisplayText(params.remotePath, 240),
          sanitizeDisplayText(params.localLabel, 180),
          sanitizeDisplayText(params.fileName, 160),
          params.sizeBytes === null ? null : Math.max(0, Math.floor(params.sizeBytes)),
          params.expectedSha256 ?? null,
          params.actualSha256 ?? null,
          params.digestMatched ? 1 : 0,
          params.integrityBasis,
          params.status,
          params.conflictStrategy,
          params.renamedOnConflict ? 1 : 0,
          params.partCleanedUp ? 1 : 0,
          params.existingFilePreserved === false ? 0 : 1,
          params.driveArchiveAuthorized ? 1 : 0,
          params.errorCode ? sanitizeDisplayText(params.errorCode, 48) : null,
          params.errorMessage ? sanitizeDisplayText(params.errorMessage, 240) : null,
          params.actor,
          createdAt,
        );
      this.db.bumpStateVersionInTx();
      const row = conn
        .prepare("SELECT * FROM colab_r10_transfers WHERE record_id = ?")
        .get(recordId) as unknown as StoredR10TransferRow;
      return mapR10TransferRow(row);
    });
  }

  getDriveArchiveAuth(projectId: string): ColabRealDriveAuthState {
    const row = this.db
      .getConnection()
      .prepare("SELECT authorized, updated_at, updated_by FROM colab_r10_drive_auth WHERE project_id = ?")
      .get(projectId) as
      | { authorized: number; updated_at: string; updated_by: string }
      | undefined;

    if (!row) {
      return {
        authorized: false,
        updatedAt: null,
        updatedBy: "default",
        note: "Google Drive 归档需独立显式授权，默认关闭；拒绝不影响本机上传、下载与校验。",
      };
    }

    const authorized = row.authorized === 1;
    return {
      authorized,
      updatedAt: row.updated_at,
      updatedBy: row.updated_by === "panel" ? "panel" : row.updated_by === "agent" ? "agent" : "default",
      note: authorized
        ? "已记录云盘归档独立授权（真实 Drive 挂载仍需单独确认，不会绕过命令行白名单）。"
        : "已拒绝或撤销 Google Drive 归档授权；本机上传、下载与校验仍完全可用。",
    };
  }

  setDriveArchiveAuthorization(input: {
    projectId: string;
    authorized: boolean;
    callerRole: "panel" | "agent";
  }): ColabRealDriveAuthState {
    if (input.callerRole === "agent" && input.authorized) {
      throw new ColabRoundtripError({
        hubCode: HUB_ERROR_CODES.CONFIRMATION_REQUIRED,
        errorCode: "DRIVE_AUTH_PANEL_ONLY",
        message: "Agent 不可自行开启 Google Drive 归档授权，必须由用户在右栏独立显式确认。",
        retryable: false,
        nextAction: "请用户在 Colab 右栏独立开启云盘归档授权，或继续使用本机上传下载交付。",
      });
    }

    const nowIso = this.clock().toISOString();
    this.db.runInTransaction((conn) => {
      conn
        .prepare(
          `INSERT INTO colab_r10_drive_auth (project_id, authorized, updated_at, updated_by)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(project_id) DO UPDATE SET
             authorized = excluded.authorized,
             updated_at = excluded.updated_at,
             updated_by = excluded.updated_by`,
        )
        .run(input.projectId, input.authorized ? 1 : 0, nowIso, input.callerRole);
      this.db.bumpStateVersionInTx();
    });

    return this.getDriveArchiveAuth(input.projectId);
  }

  private lookupRuntime(projectId: string, runtimeId: string): ResolvedRuntimeRecord | null {
    const conn = this.db.getConnection();
    if (tableExists(this.db, "colab_daily_runtimes")) {
      const daily = conn
        .prepare(
          `SELECT runtime_id, project_id, session_name, account_alias,
                  COALESCE(actual_hardware, requested_hardware) AS hardware,
                  ownership, status
           FROM colab_daily_runtimes WHERE runtime_id = ?`,
        )
        .get(runtimeId) as
        | {
            runtime_id: string;
            project_id: string;
            session_name: string;
            account_alias: string;
            hardware: string;
            ownership: string;
            status: string;
          }
        | undefined;
      if (daily) {
        return {
          runtimeId: daily.runtime_id,
          projectId: daily.project_id,
          sessionName: daily.session_name,
          accountAlias: daily.account_alias,
          hardware: daily.hardware,
          ownership: daily.ownership,
          status: daily.status,
          source: "daily",
        };
      }
    }

    if (tableExists(this.db, "colab_standalone_runtimes")) {
      const std = conn
        .prepare(
          `SELECT runtime_id, project_id, session_name, account_alias, hardware, ownership, status
           FROM colab_standalone_runtimes WHERE runtime_id = ?`,
        )
        .get(runtimeId) as
        | {
            runtime_id: string;
            project_id: string;
            session_name: string;
            account_alias: string;
            hardware: string;
            ownership: string;
            status: string;
          }
        | undefined;
      if (std) {
        return {
          runtimeId: std.runtime_id,
          projectId: std.project_id,
          sessionName: std.session_name,
          accountAlias: std.account_alias,
          hardware: std.hardware,
          ownership: std.ownership,
          status: std.status,
          source: "standalone",
        };
      }
    }

    return null;
  }

  private listAvailableRuntimes(projectId: string): ColabRealRuntimeOption[] {
    const conn = this.db.getConnection();
    const out: ColabRealRuntimeOption[] = [];
    const seen = new Set<string>();

    if (tableExists(this.db, "colab_daily_runtimes")) {
      const rows = conn
        .prepare(
          `SELECT runtime_id, session_name, COALESCE(actual_hardware, requested_hardware) AS hardware, status
           FROM colab_daily_runtimes
           WHERE project_id = ? AND ownership = 'hub_owned' AND status = 'active'
           ORDER BY updated_at DESC LIMIT 20`,
        )
        .all(projectId) as Array<{
        runtime_id: string;
        session_name: string;
        hardware: string;
        status: string;
      }>;
      for (const r of rows) {
        seen.add(r.runtime_id);
        out.push({
          runtimeId: r.runtime_id,
          sessionName: r.session_name,
          hardware: r.hardware,
          status: r.status,
          source: "daily",
        });
      }
    }

    if (tableExists(this.db, "colab_standalone_runtimes")) {
      const rows = conn
        .prepare(
          `SELECT runtime_id, session_name, hardware, status
           FROM colab_standalone_runtimes
           WHERE project_id = ? AND ownership = 'hub_owned' AND status = 'active'
           ORDER BY updated_at DESC LIMIT 20`,
        )
        .all(projectId) as Array<{
        runtime_id: string;
        session_name: string;
        hardware: string;
        status: string;
      }>;
      for (const r of rows) {
        if (seen.has(r.runtime_id)) continue;
        out.push({
          runtimeId: r.runtime_id,
          sessionName: r.session_name,
          hardware: r.hardware,
          status: r.status,
          source: "standalone",
        });
      }
    }

    return out;
  }

  private async verifyActiveHubOwnedRuntime(
    projectId: string,
    runtimeId: string,
  ): Promise<VerifiedRuntimeContext> {
    const trimmedId = runtimeId.trim();
    if (!trimmedId) {
      throw new HubError({
        code: HUB_ERROR_CODES.RUNTIME_NOT_FOUND,
        message: "未指定目标 Colab 实例编号（runtimeId）。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请先选择一个运行中的 Hub 自建实例。",
      });
    }

    const found = this.lookupRuntime(projectId, trimmedId);
    if (!found) {
      const legacy = this.db
        .getConnection()
        .prepare("SELECT runtime_id, project_id, ownership FROM job_runtimes WHERE runtime_id = ?")
        .get(trimmedId) as
        | { runtime_id: string; project_id: string; ownership: string }
        | undefined;
      if (legacy && legacy.project_id === projectId && legacy.ownership !== "hub_owned") {
        throw new HubError({
          code: HUB_ERROR_CODES.RUNTIME_OWNERSHIP_FORBIDDEN,
          message: `拒绝操作非 Hub 自建实例「${sanitizeDisplayText(trimmedId, 48)}」（归属：${sanitizeDisplayText(legacy.ownership, 32)}）。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "仅允许在当前项目下的 Hub 自建活动实例上执行文件往返。",
        });
      }
      throw new HubError({
        code: HUB_ERROR_CODES.RUNTIME_NOT_FOUND,
        message: `未找到指定的 Hub 自建实例「${sanitizeDisplayText(trimmedId, 48)}」。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请刷新实例列表后选择运行中的 Hub 自建实例。",
      });
    }

    if (found.projectId !== projectId) {
      throw new HubError({
        code: HUB_ERROR_CODES.RUNTIME_NOT_FOUND,
        message: `实例「${sanitizeDisplayText(trimmedId, 48)}」不属于当前上下文（严格隔离）。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请切换到对应上下文后操作。",
      });
    }

    if (found.ownership !== "hub_owned") {
      throw new HubError({
        code: HUB_ERROR_CODES.RUNTIME_OWNERSHIP_FORBIDDEN,
        message: `实例「${sanitizeDisplayText(trimmedId, 48)}」不是 Hub 自建实例，禁止浏览或传输文件。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请仅选择归属为 hub_owned 的实例。",
      });
    }

    if (EXPIRED_RUNTIME_STATUSES.has(found.status) || found.status !== "active") {
      throw new ColabRoundtripError({
        hubCode: HUB_ERROR_CODES.RUNTIME_NOT_FOUND,
        errorCode: "RUNTIME_EXPIRED",
        message: `目标实例「${sanitizeDisplayText(trimmedId, 48)}」状态为「${sanitizeDisplayText(found.status, 32)}」（已过期或已释放），拒绝文件传输。`,
        retryable: false,
        nextAction: "请重新选择运行中的自建实例，或按需启动新实例后再执行文件往返。",
      });
    }

    const sessionName = validateHubColabSessionName(found.sessionName);
    const located = await this.runner.locate();
    if (!located.found) {
      throw new HubError({
        code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        message: `未检测到本机 Colab CLI 可执行文件（${located.locationLabel}），无法执行文件操作。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请确认已安装或复用 google-colab-cli 0.8.1。",
      });
    }

    const whoRes = await this.execControlled(
      located.executablePath,
      ["whoami"],
      this.controlTimeoutMs,
    );
    if (whoRes.timedOut) {
      throw new HubError({
        code: HUB_ERROR_CODES.AUTH_REQUIRED,
        message: "核实当前 Colab 账号超时（whoami），已拒绝文件传输。",
        retryable: true,
        possibleCharge: false,
        nextAction: "请稍后重试或核对登录状态。",
      });
    }
    const authFail = detectColabAuthFailure(whoRes.stdout, whoRes.stderr, whoRes.exitCode);
    if (authFail.isAuthError || whoRes.exitCode !== 0) {
      throw new HubError({
        code: HUB_ERROR_CODES.AUTH_REQUIRED,
        message: authFail.reason || "无法核实 Colab 登录状态，已拒绝文件传输。",
        retryable: false,
        possibleCharge: false,
        nextAction: authFail.nextAction || "请先完成 Colab 账号登录后再试。",
      });
    }
    const parsedWho = parseColabWhoamiOutput(whoRes.stdout);
    if (!parsedWho.ok || !parsedWho.data.accountVerified) {
      throw new HubError({
        code: HUB_ERROR_CODES.AUTH_REQUIRED,
        message: "无法解析 Colab 身份响应，已拒绝文件传输。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请人工核对 `colab whoami` 输出后重试。",
      });
    }

    const liveAlias = parsedWho.data.maskedAccountAlias;
    const policy = this.policyEngine.getStoredPolicyState(projectId, this.clock());
    if (
      policy.policyVersion <= 0 ||
      Boolean(policy.revokedAt) ||
      !policy.allowedPlatforms.includes("colab")
    ) {
      throw new HubError({
        code: HUB_ERROR_CODES.AUTH_REQUIRED,
        message: policy.revokedAt
          ? "当前项目的 Colab 策略已被撤销，所有文件浏览、上传与下载授权已立即失效。"
          : "当前项目尚未授权使用 Colab 平台，已拒绝文件操作。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请先在策略中由本人重新批准 Colab 授权后再执行文件往返。",
      });
    }
    if (
      !policy.accountAlias ||
      !isColabAccountAliasConsistent(policy.accountAlias, liveAlias) ||
      !isColabAccountAliasConsistent(found.accountAlias, liveAlias)
    ) {
      throw new HubError({
        code: HUB_ERROR_CODES.ACCOUNT_MISMATCH,
        message: `账号绑定不一致：当前登录「${liveAlias}」，策略绑定「${policy.accountAlias ?? "未绑定"}」，实例归属「${found.accountAlias}」，已拒绝传输。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请核对当前登录账号与目标实例归属一致。",
      });
    }

    const sessRes = await this.execControlled(
      located.executablePath,
      ["sessions"],
      this.controlTimeoutMs,
    );
    if (sessRes.timedOut || sessRes.exitCode !== 0) {
      throw new HubError({
        code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        message: "无法查询远端活动会话列表（colab sessions 失败或超时），已保守拒绝传输。",
        retryable: true,
        possibleCharge: false,
        nextAction: "请检查网络后刷新实例状态重试。",
      });
    }
    const parsedSessions = parseColabSessionsOutput(sessRes.stdout);
    if (!parsedSessions.ok) {
      throw new HubError({
        code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        message: `无法解析远端会话列表：${parsedSessions.reason}`,
        retryable: true,
        possibleCharge: false,
        nextAction: "请核对 Colab 活动会话后重试。",
      });
    }

    const liveMatch = parsedSessions.data.find((s) => s.sessionName === sessionName);
    if (!liveMatch) {
      throw new ColabRoundtripError({
        hubCode: HUB_ERROR_CODES.RUNTIME_NOT_FOUND,
        errorCode: "RUNTIME_EXPIRED",
        message: `远端已无活动会话「${sessionName}」（可能已过期或被释放），拒绝文件传输。`,
        retryable: false,
        nextAction: "请刷新实例状态；如需继续，请确认是否启动新实例。",
      });
    }

    return {
      runtime: found,
      sessionName,
      verifiedAccountAlias: liveAlias,
      executablePath: located.executablePath,
    };
  }

  private validateAuthorizedUploadSource(
    projectId: string,
    rawLocalFilePath: string,
    jobId?: string,
  ): { realPath: string; fileName: string; localLabel: string; bytes: Buffer; sha256: string } {
    const trimmed = assertSafeLocalPathShape(rawLocalFilePath, "待上传文件");
    const rawSensitive = isSensitiveFilePath(trimmed);
    if (rawSensitive.sensitive) {
      throw new HubError({
        code: HUB_ERROR_CODES.SENSITIVE_ATTACHMENT_BLOCKED,
        message: `拒绝上传敏感文件：${rawSensitive.reason}。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "禁止上传密钥、凭据、Cookie 或 .env 等敏感文件。",
      });
    }

    let lstat: fs.Stats;
    try {
      lstat = fs.lstatSync(trimmed);
    } catch {
      throw new HubError({
        code: HUB_ERROR_CODES.PATH_FORBIDDEN,
        message: "待上传本地文件不存在或无法访问。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请确认文件路径正确且具有读取权限。",
      });
    }
    if (lstat.isSymbolicLink()) {
      throw new ColabRoundtripError({
        hubCode: HUB_ERROR_CODES.PATH_FORBIDDEN,
        errorCode: "SYMLINK_ESCAPE_BLOCKED",
        message: "拒绝上传软链接/目录联接文件，防止软链接逃逸越界读取。",
        retryable: false,
        nextAction: "请选择授权目录内的真实实体文件。",
      });
    }
    if (!lstat.isFile()) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "上传源必须是普通文件，不能是目录。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请选择单个要上传的文件。",
      });
    }

    const realPath = fs.realpathSync(trimmed);
    const realSensitive = isSensitiveFilePath(realPath);
    if (realSensitive.sensitive) {
      throw new HubError({
        code: HUB_ERROR_CODES.SENSITIVE_ATTACHMENT_BLOCKED,
        message: `待上传文件真实路径命中敏感规则：${realSensitive.reason}。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请更换为非敏感的授权文件。",
      });
    }

    const policy = this.policyEngine.getStoredPolicyState(projectId, this.clock());
    if (
      policy.policyVersion <= 0 ||
      Boolean(policy.revokedAt) ||
      !policy.allowedPlatforms.includes("colab")
    ) {
      throw new HubError({
        code: HUB_ERROR_CODES.AUTH_REQUIRED,
        message: policy.revokedAt
          ? "当前项目的 Colab 策略已被撤销，所有文件上传授权已立即失效（传输调用=0）。"
          : "当前项目尚未授权使用 Colab 平台，已拒绝文件上传。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请先在策略中由本人重新批准 Colab 授权后再上传。",
      });
    }
    let authorizedLabel: string | null = null;

    // 1. Policy allowedInputDirs (strictly invalid when policy is revoked or unapproved)
    for (const dir of policy.allowedInputDirs) {
      let dirReal: string;
      try {
        dirReal = fs.realpathSync(dir.realPath);
      } catch {
        continue;
      }
      if (isPathInsideRealDir(realPath, dirReal)) {
        assertNoSymlinkSegmentsUnderRoot(dirReal, trimmed, "待上传文件");
        const rel = path.relative(dirReal, realPath).split(path.sep).join("/");
        authorizedLabel = sanitizeDisplayText(`${dir.label}/${rel}`, 160);
        break;
      }
    }

    // 2. Explicit extraAuthorizedRoots (for R31 orchestration / controlled callers)
    if (!authorizedLabel) {
      for (const root of this.extraAuthorizedRoots) {
        let rootReal: string;
        try {
          rootReal = fs.realpathSync(root);
        } catch {
          continue;
        }
        if (isPathInsideRealDir(realPath, rootReal)) {
          assertNoSymlinkSegmentsUnderRoot(rootReal, trimmed, "待上传文件");
          const rel = path.relative(rootReal, realPath).split(path.sep).join("/");
          authorizedLabel = sanitizeDisplayText(`<authorized>/${rel}`, 160);
          break;
        }
      }
    }

    // 3. Active task_workspace_bindings allowed_input_paths (strictly isolated by jobId; planId-only rows never bleed!)
    if (!authorizedLabel) {
      const conn = this.db.getConnection();
      const trimmedJobId = jobId?.trim() ?? "";
      const bindingRows = trimmedJobId
        ? (conn
            .prepare(
              `SELECT * FROM task_workspace_bindings
               WHERE project_id = ? AND status = 'active' AND job_id = ?
               ORDER BY updated_at DESC`,
            )
            .all(projectId, trimmedJobId) as unknown as TaskWorkspaceBindingRow[])
        : (conn
            .prepare(
              `SELECT * FROM task_workspace_bindings
               WHERE project_id = ? AND status = 'active' AND job_id IS NULL AND plan_id IS NULL
               ORDER BY updated_at DESC`,
            )
            .all(projectId) as unknown as TaskWorkspaceBindingRow[]);

      for (const bRow of bindingRows) {
        let wsReal: string;
        try {
          wsReal = fs.realpathSync(bRow.workspace_real_path);
        } catch {
          continue;
        }
        const entries = safeParseJson<StoredAllowedInputEntry[]>(
          bRow.allowed_input_paths_json,
          [],
        );
        for (const entry of entries) {
          let entryReal: string;
          try {
            entryReal = fs.realpathSync(entry.realPath);
          } catch {
            continue;
          }
          if (!isPathInsideRealDir(entryReal, wsReal)) continue;
          if (entry.kind === "file" && path.resolve(realPath) === path.resolve(entryReal)) {
            assertNoSymlinkSegmentsUnderRoot(wsReal, trimmed, "待上传文件");
            authorizedLabel = sanitizeDisplayText(entry.label, 160);
            break;
          }
          if (entry.kind === "dir" && isPathInsideRealDir(realPath, entryReal)) {
            assertNoSymlinkSegmentsUnderRoot(entryReal, trimmed, "待上传文件");
            const rel = path.relative(entryReal, realPath).split(path.sep).join("/");
            authorizedLabel = sanitizeDisplayText(`${entry.label}/${rel}`, 160);
            break;
          }
        }
        if (authorizedLabel) break;
      }
    }

    if (!authorizedLabel) {
      throw new ColabRoundtripError({
        hubCode: HUB_ERROR_CODES.PATH_FORBIDDEN,
        errorCode: "UNAUTHORIZED_DIR",
        message: "待上传文件不在已授权目录或任务显式输入清单内，已硬性拦截越界读取。",
        retryable: false,
        nextAction: "请先在策略或工作区关联中明确授权该目录后再上传。",
      });
    }

    const bytes = fs.readFileSync(realPath);
    return {
      realPath,
      fileName: path.basename(realPath),
      localLabel: authorizedLabel,
      bytes,
      sha256: sha256Buffer(bytes),
    };
  }

  private resolveDownloadTargetDirectory(params: {
    projectId: string;
    targetKind: "toolbox_default" | "workspace_bound" | "custom_authorized";
    targetDir?: string;
    jobId?: string;
    actor?: "agent" | "panel";
  }): { realPath: string; displayLabel: string } {
    const policyGate = this.policyEngine.getStoredPolicyState(params.projectId, this.clock());
    if (
      policyGate.policyVersion <= 0 ||
      Boolean(policyGate.revokedAt) ||
      !policyGate.allowedPlatforms.includes("colab")
    ) {
      throw new HubError({
        code: HUB_ERROR_CODES.AUTH_REQUIRED,
        message: policyGate.revokedAt
          ? "当前项目的 Colab 策略已被撤销，所有文件下载授权已立即失效（传输调用=0）。"
          : "当前项目尚未授权使用 Colab 平台，已拒绝文件下载。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请先在策略中由本人重新批准 Colab 授权后再下载。",
      });
    }
    if (params.targetKind === "toolbox_default") {
      const def = resolveDefaultSaveDir(this.db);
      if (!def.absolutePath) {
        throw new HubError({
          code: HUB_ERROR_CODES.PATH_FORBIDDEN,
          message: "工具箱默认保存目录不可用（当前为纯内存模式）。",
          retryable: false,
          possibleCharge: false,
          nextAction: "请配置可写的默认保存目录。",
        });
      }
      const prepared = validateAndPrepareTargetDirectory(def.absolutePath, "工具箱默认保存目录", {
        createIfMissing: true,
        verifyWritable: true,
      });
      return {
        realPath: prepared.realPath,
        displayLabel: def.configuredCustomDir
          ? deriveSafeDirLabel(prepared.realPath, "<custom-dir>")
          : "<toolbox-default>/toolbox-outputs",
      };
    }

    if (params.targetKind === "custom_authorized") {
      const rawTarget = params.targetDir?.trim();
      if (!rawTarget) {
        throw new HubError({
          code: HUB_ERROR_CODES.PATH_FORBIDDEN,
          message: "未提供目标输出目录。",
          retryable: false,
          possibleCharge: false,
          nextAction: "请指定已授权的本地输出目录。",
        });
      }
      const safeTarget = assertSafeLocalPathShape(rawTarget, "下载目标目录");
      const policy = this.policyEngine.getStoredPolicyState(params.projectId, this.clock());
      const roots: string[] = [
        ...policy.allowedInputDirs.map((d) => d.realPath),
        ...this.extraAuthorizedRoots,
      ];
      for (const root of roots) {
        let rootReal: string;
        try {
          rootReal = fs.realpathSync(root);
        } catch {
          continue;
        }
        try {
          const prepared = validateAndPrepareTargetDirectory(safeTarget, "授权下载目标目录", {
            createIfMissing: true,
            boundaryRealPath: rootReal,
            verifyWritable: true,
          });
          return { realPath: prepared.realPath, displayLabel: prepared.displayLabel };
        } catch {
          // Try next authorized root
        }
      }
      throw new ColabRoundtripError({
        hubCode: HUB_ERROR_CODES.PATH_FORBIDDEN,
        errorCode: "UNAUTHORIZED_DIR",
        message: "指定下载目标目录不在已授权目录范围内，已拦截写入。",
        retryable: false,
        nextAction: "请改选默认工具箱目录、已关联工作区或已授权输出目录。",
      });
    }

    // workspace_bound (strictly isolated by jobId; planId-only rows with job_id IS NULL never bleed!)
    const conn = this.db.getConnection();
    const trimmedJobId = params.jobId?.trim() ?? "";
    const bindingRow = trimmedJobId
      ? (conn
          .prepare(
            `SELECT * FROM task_workspace_bindings
             WHERE project_id = ? AND status = 'active' AND job_id = ?
             ORDER BY updated_at DESC LIMIT 1`,
          )
          .get(params.projectId, trimmedJobId) as TaskWorkspaceBindingRow | undefined)
      : (conn
          .prepare(
            `SELECT * FROM task_workspace_bindings
             WHERE project_id = ? AND status = 'active' AND job_id IS NULL AND plan_id IS NULL
             ORDER BY updated_at DESC LIMIT 1`,
          )
          .get(params.projectId) as TaskWorkspaceBindingRow | undefined);

    const rawProjectWsReal = this.db.getProjectWorkspaceRealPath(params.projectId);
    const policyForWs = this.policyEngine.getStoredPolicyState(params.projectId, this.clock());
    const projectWsApprovedForAgent =
      Boolean(rawProjectWsReal) &&
      !policyForWs.revokedAt &&
      policyForWs.allowedInputDirs.some((d) => {
        try {
          return isPathInsideRealDir(fs.realpathSync(rawProjectWsReal!), fs.realpathSync(d.realPath));
        } catch {
          return false;
        }
      });
    const projectWsReal =
      params.actor === "agent" && !projectWsApprovedForAgent ? null : rawProjectWsReal;
    const boundaryReal = bindingRow?.workspace_real_path || projectWsReal || null;
    if (!boundaryReal) {
      throw new HubError({
        code: HUB_ERROR_CODES.PATH_FORBIDDEN,
        message: "当前尚未关联可信本地工作区，无法下载到工作区。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请改选「工具箱默认目录」，或先关联本地工作区。",
      });
    }

    const chosenTargetDir = params.targetDir?.trim()
      ? params.targetDir.trim()
      : bindingRow
        ? path.join(bindingRow.workspace_real_path, ...bindingRow.output_subdir.split("/"))
        : path.join(boundaryReal, "AIHub", "outputs");

    const prepared = validateAndPrepareTargetDirectory(chosenTargetDir, "工作区下载目标目录", {
      createIfMissing: true,
      boundaryRealPath: boundaryReal,
      verifyWritable: true,
    });
    return { realPath: prepared.realPath, displayLabel: prepared.displayLabel };
  }

  async listRemoteFiles(input: RealListFilesInput): Promise<ColabRealLsListingResult> {
    const safeDir = assertSafeColabRemoteDirPath(normalizeRemoteDirInput(input.remoteDir ?? "/content"));
    const verified = await this.verifyActiveHubOwnedRuntime(input.projectId, input.runtimeId);
    const lsArgv = buildRealColabLsArgv(verified.sessionName, safeDir);
    const lsRes = await this.execControlled(
      verified.executablePath,
      lsArgv,
      this.controlTimeoutMs,
    );
    if (lsRes.timedOut || lsRes.exitCode !== 0) {
      const detail = sanitizeDisplayText(stripAnsi(lsRes.stderr || lsRes.stdout).trim(), 160);
      throw new HubError({
        code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        message: `浏览远端目录「${safeDir}」失败${detail ? `：${detail}` : "（超时或网络异常）"}。`,
        retryable: true,
        possibleCharge: false,
        nextAction: "请确认实例仍在运行后重试浏览。",
      });
    }

    const entries = parseRealColabLsPlainText(lsRes.stdout, safeDir);
    const driveAuth = this.getDriveArchiveAuth(input.projectId);
    return {
      runtimeId: verified.runtime.runtimeId,
      sessionName: verified.sessionName,
      accountAlias: verified.verifiedAccountAlias,
      remoteDir: safeDir,
      cliCommand: "ls",
      outputFormat: "plain_text",
      entries,
      metadataHonestyNote: COLAB_REAL_LS_HONESTY_NOTE,
      driveArchiveAuthorized: driveAuth.authorized,
      listedAt: this.clock().toISOString(),
    };
  }

  async uploadFile(input: RealUploadFileInput): Promise<RealUploadResult> {
    const actor = input.actor ?? "panel";
    const remotePath = assertSafeColabRemotePath(input.remotePath);
    const remoteSensitive = isSensitiveFilePath(remotePath);
    if (remoteSensitive.sensitive) {
      throw new HubError({
        code: HUB_ERROR_CODES.SENSITIVE_ATTACHMENT_BLOCKED,
        message: `拒绝上传至敏感远端文件名：${remoteSensitive.reason}。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请更换为非敏感的目标路径。",
      });
    }

    const source = this.validateAuthorizedUploadSource(
      input.projectId,
      input.localFilePath,
      input.jobId,
    );
    const verified = await this.verifyActiveHubOwnedRuntime(input.projectId, input.runtimeId);
    const driveAuth = this.getDriveArchiveAuth(input.projectId);
    const uploadArgv = buildRealColabUploadArgv(verified.sessionName, source.realPath, remotePath);
    const upRes = await this.execControlled(
      verified.executablePath,
      uploadArgv,
      this.transferTimeoutMs,
    );
    if (upRes.timedOut || upRes.exitCode !== 0) {
      const detail = sanitizeDisplayText(stripAnsi(upRes.stderr || upRes.stdout).trim(), 180);
      this.recordTransfer({
        projectId: input.projectId,
        runtimeId: verified.runtime.runtimeId,
        sessionName: verified.sessionName,
        accountAlias: verified.verifiedAccountAlias,
        direction: "upload",
        remotePath,
        localLabel: source.localLabel,
        fileName: source.fileName,
        sizeBytes: source.bytes.byteLength,
        expectedSha256: source.sha256,
        actualSha256: null,
        digestMatched: false,
        integrityBasis: "none",
        status: upRes.timedOut ? "interrupted" : "failed",
        conflictStrategy: "fail",
        existingFilePreserved: true,
        driveArchiveAuthorized: driveAuth.authorized,
        errorCode: upRes.timedOut ? "UPLOAD_TIMEOUT" : "UPLOAD_FAILED",
        errorMessage: detail || "远端上传中断或失败",
        actor,
      });
      throw new ColabRoundtripError({
        hubCode: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        errorCode: upRes.timedOut ? "UPLOAD_TIMEOUT" : "UPLOAD_FAILED",
        message: `上传文件「${source.fileName}」失败${detail ? `：${detail}` : "（超时或连接断开）"}。`,
        retryable: true,
        nextAction: "请确认实例运行中后重试上传（不会触发额外算力脚本）。",
      });
    }

    const record = this.recordTransfer({
      projectId: input.projectId,
      runtimeId: verified.runtime.runtimeId,
      sessionName: verified.sessionName,
      accountAlias: verified.verifiedAccountAlias,
      direction: "upload",
      remotePath,
      localLabel: source.localLabel,
      fileName: source.fileName,
      sizeBytes: source.bytes.byteLength,
      expectedSha256: source.sha256,
      actualSha256: null,
      digestMatched: false,
      integrityBasis: "unverified_remote_metadata",
      status: "verified",
      conflictStrategy: "fail",
      existingFilePreserved: true,
      driveArchiveAuthorized: driveAuth.authorized,
      actor,
    });

    return { record, driveArchiveAuthorized: driveAuth.authorized };
  }

  async downloadFile(input: RealDownloadFileInput): Promise<RealDownloadResult> {
    const actor = input.actor ?? "panel";
    const targetKind = input.targetKind ?? "toolbox_default";
    const conflictStrategy = input.conflictStrategy ?? "fail";
    const remotePath = assertSafeColabRemotePath(input.remotePath);
    const remoteBaseName = path.posix.basename(remotePath);
    const remoteSensitive = isSensitiveFilePath(remotePath);
    if (remoteSensitive.sensitive) {
      throw new HubError({
        code: HUB_ERROR_CODES.SENSITIVE_ATTACHMENT_BLOCKED,
        message: `拒绝下载敏感远端文件：${remoteSensitive.reason}。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "禁止下载凭据、密钥或环境变量文件。",
      });
    }

    const safeFileName = sanitizeLocalTargetFileName(
      input.targetFileName?.trim() ? input.targetFileName.trim() : remoteBaseName,
    );
    const targetDirInfo = this.resolveDownloadTargetDirectory({
      projectId: input.projectId,
      targetKind,
      targetDir: input.targetDir,
      jobId: input.jobId,
      actor,
    });
    const verified = await this.verifyActiveHubOwnedRuntime(input.projectId, input.runtimeId);
    const driveAuth = this.getDriveArchiveAuth(input.projectId);

    const { targetPath, finalFileName, renamedOnConflict } = resolveNoOverwriteTarget(
      targetDirInfo.realPath,
      safeFileName,
      conflictStrategy,
    );
    const localLabel = sanitizeDisplayText(`${targetDirInfo.displayLabel}/${finalFileName}`, 180);

    const expectedSha256 = input.expectedSha256?.trim().toLowerCase() || null;
    const expectedSizeBytes =
      typeof input.expectedSizeBytes === "number"
        ? Math.max(0, Math.floor(input.expectedSizeBytes))
        : null;

    // Atomic download via unique `.part` temp file: NEVER touches existing target file until verified.
    const partPath = `${targetPath}.${crypto.randomBytes(6).toString("hex")}.part`;
    const cleanupPart = (): boolean => {
      try {
        if (fs.existsSync(partPath)) {
          fs.unlinkSync(partPath);
          return true;
        }
        return false;
      } catch {
        return false;
      }
    };

    try {
      const dlArgv = buildRealColabDownloadArgv(verified.sessionName, remotePath, partPath);
      const dlRes = await this.execControlled(
        verified.executablePath,
        dlArgv,
        this.transferTimeoutMs,
      );
      if (dlRes.timedOut || dlRes.exitCode !== 0) {
        const stderrText = stripAnsi(`${dlRes.stderr}\n${dlRes.stdout}`);
        const isDiskFull = /ENOSPC|no space left on device|disk full/i.test(stderrText);
        const errorCode = isDiskFull
          ? "DISK_FULL"
          : dlRes.timedOut
            ? "DOWNLOAD_TIMEOUT"
            : "TRANSFER_INTERRUPTED";
        const detail = sanitizeDisplayText(stderrText.trim(), 180);
        const cleaned = cleanupPart();
        // `targetPath` is never touched until `.part` verification succeeds.
        const existingPreserved = true;
        this.recordTransfer({
          projectId: input.projectId,
          runtimeId: verified.runtime.runtimeId,
          sessionName: verified.sessionName,
          accountAlias: verified.verifiedAccountAlias,
          direction: "download",
          remotePath,
          localLabel,
          fileName: finalFileName,
          sizeBytes: expectedSizeBytes,
          expectedSha256,
          actualSha256: null,
          digestMatched: false,
          integrityBasis: "none",
          status: "interrupted",
          conflictStrategy,
          renamedOnConflict,
          partCleanedUp: cleaned,
          existingFilePreserved: existingPreserved,
          driveArchiveAuthorized: driveAuth.authorized,
          errorCode,
          errorMessage: detail || "下载中途中断，已清理临时 .part 文件并完整保留已有成品文件。",
          actor,
        });
        throw new ColabRoundtripError({
          hubCode: isDiskFull ? HUB_ERROR_CODES.PATH_FORBIDDEN : HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
          errorCode,
          message: `下载中断（${errorCode}）：已清理临时 .part 文件且绝不覆盖已有成品文件；可安全重试仅补下载。`,
          retryable: true,
          nextAction: isDiskFull
            ? "请释放磁盘空间后重新下载。"
            : "请检查网络或实例状态后重试下载（不会重跑计算）。",
        });
      }

      if (!fs.existsSync(partPath)) {
        throw new Error("DOWNLOAD_PART_MISSING");
      }

      const downloadedBytes = fs.readFileSync(partPath);
      const actualSizeBytes = downloadedBytes.byteLength;
      const actualSha256 = sha256Buffer(downloadedBytes);

      const sizeMismatch = expectedSizeBytes !== null && actualSizeBytes !== expectedSizeBytes;
      const shaMismatch = expectedSha256 !== null && actualSha256 !== expectedSha256;

      if (sizeMismatch || shaMismatch) {
        const cleaned = cleanupPart();
        const errorCode = shaMismatch ? "SHA256_MISMATCH" : "SIZE_MISMATCH";
        const reason = shaMismatch
          ? `SHA-256 校验不一致（期望 ${expectedSha256!.slice(0, 12)}，实际 ${actualSha256.slice(0, 12)}）`
          : `文件大小不一致（期望 ${expectedSizeBytes} B，实际 ${actualSizeBytes} B）`;
        this.recordTransfer({
          projectId: input.projectId,
          runtimeId: verified.runtime.runtimeId,
          sessionName: verified.sessionName,
          accountAlias: verified.verifiedAccountAlias,
          direction: "download",
          remotePath,
          localLabel,
          fileName: finalFileName,
          sizeBytes: actualSizeBytes,
          expectedSha256,
          actualSha256,
          digestMatched: false,
          integrityBasis: expectedSha256 ? "expected_sha256" : "size_only",
          status: "corrupted",
          conflictStrategy,
          renamedOnConflict,
          partCleanedUp: cleaned,
          existingFilePreserved: true,
          driveArchiveAuthorized: driveAuth.authorized,
          errorCode,
          errorMessage: `${reason}；已清理损坏 .part 临时文件且未覆盖已有成品文件。`,
          actor,
        });
        throw new ColabRoundtripError({
          hubCode: HUB_ERROR_CODES.HANDOFF_VALIDATION_FAILED,
          errorCode,
          message: `下载校验失败：${reason}。已清理 .part 临时文件且未替换任何已有成品文件。`,
          retryable: true,
          nextAction: "请重试下载以重新拉取完整字节。",
        });
      }

      // Final atomic no-overwrite guard before rename
      if (fs.existsSync(targetPath)) {
        const cleaned = cleanupPart();
        throw new ColabRoundtripError({
          hubCode: HUB_ERROR_CODES.INVALID_INPUT,
          errorCode: "OVERWRITE_BLOCKED",
          message: "原子切换前检测到目标路径已出现同名文件，已中止覆盖并保留原件。",
          retryable: false,
          nextAction: `临时文件清理状态：${cleaned ? "已清理" : "无需清理"}；请更换文件名或使用 rename 策略。`,
        });
      }

      fs.renameSync(partPath, targetPath);

      const integrityBasis: ColabRealIntegrityBasis = expectedSha256
        ? "expected_sha256"
        : expectedSizeBytes !== null
          ? "size_only"
          : "unverified_remote_metadata";

      const record = this.recordTransfer({
        projectId: input.projectId,
        runtimeId: verified.runtime.runtimeId,
        sessionName: verified.sessionName,
        accountAlias: verified.verifiedAccountAlias,
        direction: "download",
        remotePath,
        localLabel,
        fileName: finalFileName,
        sizeBytes: actualSizeBytes,
        expectedSha256: expectedSha256 ?? null,
        actualSha256,
        digestMatched: expectedSha256 ? actualSha256 === expectedSha256 : true,
        integrityBasis,
        status: "verified",
        conflictStrategy,
        renamedOnConflict,
        partCleanedUp: false,
        existingFilePreserved: true,
        driveArchiveAuthorized: driveAuth.authorized,
        actor,
      });

      return {
        record,
        localFilePath: targetPath,
        driveArchiveAuthorized: driveAuth.authorized,
      };
    } catch (error) {
      cleanupPart();
      if (error instanceof HubError) {
        throw error;
      }
      const errCode = (error as NodeJS.ErrnoException | undefined)?.code ?? "WRITE_ERROR";
      this.recordTransfer({
        projectId: input.projectId,
        runtimeId: verified.runtime.runtimeId,
        sessionName: verified.sessionName,
        accountAlias: verified.verifiedAccountAlias,
        direction: "download",
        remotePath,
        localLabel,
        fileName: finalFileName,
        sizeBytes: expectedSizeBytes,
        expectedSha256,
        actualSha256: null,
        digestMatched: false,
        integrityBasis: "none",
        status: "interrupted",
        conflictStrategy,
        renamedOnConflict,
        partCleanedUp: true,
        existingFilePreserved: true,
        driveArchiveAuthorized: driveAuth.authorized,
        errorCode: errCode,
        errorMessage: `下载落盘中断（${sanitizeDisplayText(errCode, 32)}），已保留原文件。`,
        actor,
      });
      throw new ColabRoundtripError({
        hubCode: HUB_ERROR_CODES.PATH_FORBIDDEN,
        errorCode: errCode,
        message: `下载落盘中断（${sanitizeDisplayText(errCode, 32)}），已清理 .part 文件并完整保留已有成品文件。`,
        retryable: true,
        nextAction: "请检查目标目录权限与磁盘空间后重试下载。",
      });
    }
  }

  /**
   * Verified upload + download roundtrip comparing real downloaded bytes & SHA-256 against the
   * original authorized local source file. Works 100% independently of Google Drive authorization.
   */
  async verifyRoundtrip(input: RealRoundtripInput): Promise<RealRoundtripResult> {
    const actor = input.actor ?? "panel";
    const source = this.validateAuthorizedUploadSource(
      input.projectId,
      input.localFilePath,
      input.jobId,
    );
    const uploadRes = await this.uploadFile({
      projectId: input.projectId,
      runtimeId: input.runtimeId,
      localFilePath: source.realPath,
      remotePath: input.remotePath,
      jobId: input.jobId,
      actor,
    });
    const downloadRes = await this.downloadFile({
      projectId: input.projectId,
      runtimeId: input.runtimeId,
      remotePath: input.remotePath,
      targetKind: input.targetKind ?? "toolbox_default",
      targetDir: input.targetDir,
      targetFileName: input.targetFileName ?? source.fileName,
      jobId: input.jobId,
      conflictStrategy: input.conflictStrategy ?? "fail",
      expectedSha256: source.sha256,
      expectedSizeBytes: source.bytes.byteLength,
      actor,
    });

    // Mark download record with local_roundtrip_sha256 honesty basis
    this.db.runInTransaction((conn) => {
      conn
        .prepare(
          "UPDATE colab_r10_transfers SET direction = 'roundtrip', integrity_basis = 'local_roundtrip_sha256' WHERE record_id = ?",
        )
        .run(downloadRes.record.recordId);
      this.db.bumpStateVersionInTx();
    });

    const updatedDownload: ColabRealTransferRecord = {
      ...downloadRes.record,
      direction: "roundtrip",
      integrityBasis: "local_roundtrip_sha256",
    };

    return {
      uploadRecord: uploadRes.record,
      downloadRecord: updatedDownload,
      localFilePath: downloadRes.localFilePath,
      roundtripVerified: true,
      sha256: source.sha256,
      sizeBytes: source.bytes.byteLength,
      driveArchiveAuthorized: downloadRes.driveArchiveAuthorized,
    };
  }

  /**
   * Independent Google Drive archive gate.
   * Refusing Drive authorization NEVER blocks local upload/download/roundtrip delivery.
   */
  async archiveToDrive(input: RealDriveArchiveInput): Promise<ColabRealTransferRecord> {
    const actor = input.actor ?? "panel";
    const remotePath = assertSafeColabRemotePath(input.remotePath);
    const driveAuth = this.getDriveArchiveAuth(input.projectId);
    const targetLabel = sanitizeDisplayText(input.driveTargetLabel ?? "Google Drive/AIHub", 120);

    if (!driveAuth.authorized) {
      this.recordTransfer({
        projectId: input.projectId,
        runtimeId: input.runtimeId || "unbound",
        sessionName: "drive-gate",
        accountAlias: "未调用云端",
        direction: "drive_archive",
        remotePath,
        localLabel: targetLabel,
        fileName: path.posix.basename(remotePath),
        sizeBytes: null,
        expectedSha256: null,
        actualSha256: null,
        digestMatched: false,
        integrityBasis: "none",
        status: "drive_denied",
        conflictStrategy: "fail",
        existingFilePreserved: true,
        driveArchiveAuthorized: false,
        errorCode: "DRIVE_ARCHIVE_UNAUTHORIZED",
        errorMessage:
          "Google Drive 归档未获独立授权，已拦截云盘归档；本机上传、下载与校验交付仍 100% 可用。",
        actor,
      });
      throw new ColabRoundtripError({
        hubCode: HUB_ERROR_CODES.CONFIRMATION_REQUIRED,
        errorCode: "DRIVE_ARCHIVE_UNAUTHORIZED",
        message:
          "Google Drive 归档需要独立显式授权；当前已拒绝云盘归档，本机上传/下载交付仍完全可用。",
        retryable: false,
        nextAction: "可继续直接下载到本机工具箱或工作区；如需云盘归档请在右栏独立开启授权。",
      });
    }

    const verified = await this.verifyActiveHubOwnedRuntime(input.projectId, input.runtimeId);
    // Honest boundary: real `colab drivemount` is strictly excluded from CLI exec whitelist.
    const record = this.recordTransfer({
      projectId: input.projectId,
      runtimeId: verified.runtime.runtimeId,
      sessionName: verified.sessionName,
      accountAlias: verified.verifiedAccountAlias,
      direction: "drive_archive",
      remotePath,
      localLabel: targetLabel,
      fileName: path.posix.basename(remotePath),
      sizeBytes: null,
      expectedSha256: null,
      actualSha256: null,
      digestMatched: false,
      integrityBasis: "none",
      status: "blocked",
      conflictStrategy: "fail",
      existingFilePreserved: true,
      driveArchiveAuthorized: true,
      errorCode: "DRIVE_CHANNEL_NOT_WIRED",
      errorMessage:
        "已记录云盘独立授权，但真实云盘挂载（drivemount）不在当前受控命令行白名单内，未执行云盘写入；请先使用本机下载交付。",
      actor,
    });
    throw new ColabRoundtripError({
      hubCode: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
      errorCode: "DRIVE_CHANNEL_NOT_WIRED",
      message: `已记录云盘独立授权，但当前受控通道尚未接入真实 Google Drive 归档（未伪造成功）；记录编号 ${record.recordId}，本机下载仍完全可用。`,
      retryable: false,
      nextAction: "请先通过本机下载完成交付校验。",
    });
  }

  listTransfers(
    projectId: string,
    opts?: { runtimeId?: string; limit?: number },
  ): ColabRealTransferRecord[] {
    const limit = Math.max(1, Math.min(50, Math.floor(opts?.limit ?? 20)));
    const conn = this.db.getConnection();
    const rows = opts?.runtimeId
      ? (conn
          .prepare(
            `SELECT * FROM colab_r10_transfers
             WHERE project_id = ? AND runtime_id = ?
             ORDER BY created_at DESC LIMIT ?`,
          )
          .all(projectId, opts.runtimeId, limit) as unknown as StoredR10TransferRow[])
      : (conn
          .prepare(
            `SELECT * FROM colab_r10_transfers
             WHERE project_id = ?
             ORDER BY created_at DESC LIMIT ?`,
          )
          .all(projectId, limit) as unknown as StoredR10TransferRow[]);
    return rows.map(mapR10TransferRow);
  }

  getSummary(projectId: string): ColabRealFileRoundtripSummary {
    const driveAuth = this.getDriveArchiveAuth(projectId);
    const availableRuntimes = this.listAvailableRuntimes(projectId);
    const recentRecords = this.listTransfers(projectId, { limit: 15 });
    const nextAction =
      availableRuntimes.length === 0
        ? "暂无运行中的 Hub 自建实例；开机后可浏览远端纯文本目录并执行上传下载往返校验。"
        : driveAuth.authorized
          ? "可浏览远端目录、执行上传下载校验；云盘归档独立授权已开启（实际挂载仍受安全白名单约束）。"
          : "可浏览远端目录并执行本机上传下载校验；云盘归档独立授权默认关闭，不影响本机交付。";

    return {
      cliCommandContract: COLAB_REAL_CLI_FILES_CONTRACT,
      metadataHonestyNote: COLAB_REAL_LS_HONESTY_NOTE,
      driveAuth,
      availableRuntimes,
      recentRecords,
      localTransferAvailableWithoutDrive: true,
      nextAction,
      updatedAt: this.clock().toISOString(),
    };
  }
}
