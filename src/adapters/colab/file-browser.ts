import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isPathInsideRealDir, isSensitiveFilePath, type PolicyEngine } from "../../policy/index.js";
import {
  COLAB_FILE_TRANSFER_STATUS_LABELS,
  HUB_ERROR_CODES,
  HubError,
  sanitizeDisplayText,
  type ColabFileTransferDirection,
  type ColabFileTransferStatus,
  type ColabFileTransferTargetKind,
  type ColabFileTransferView,
  type ColabRemoteDirListingResult,
  type ColabRemoteFileEntry,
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
import {
  ColabStandaloneRuntimeLedger,
  type StoredColabStandaloneRuntimeRow,
} from "./standalone-runtime.js";
import type { ColabAuthMode, ColabCliExecResult, ColabCliRunner } from "./types.js";

const DEFAULT_CONTROL_TIMEOUT_MS = 15_000;
const DEFAULT_TRANSFER_TIMEOUT_MS = 45_000;
const AIHUB_FILES_MARKER_PREFIX = "AIHUB_FILES_JSON:";
const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;

interface StoredColabFileTransferRow {
  transfer_id: string;
  project_id: string;
  runtime_id: string;
  session_name: string;
  account_alias: string;
  direction: ColabFileTransferDirection;
  target_kind: ColabFileTransferTargetKind;
  remote_path: string;
  local_label: string;
  file_name: string;
  size_bytes: number;
  expected_sha256: string | null;
  actual_sha256: string | null;
  digest_matched: number;
  status: ColabFileTransferStatus;
  renamed_on_conflict: number;
  drive_archive_authorized: number;
  error_code: string | null;
  error_message: string | null;
  exec_count_delta: number;
  actor: "agent" | "panel";
  created_at: string;
}

/**
 * V11 (#31): Idempotent schema bootstrap for verified Colab runtime file transfers.
 * Uses `CREATE TABLE IF NOT EXISTS` outside `src/storage/migrations.ts` to keep core schema at v5.
 */
export function ensureColabFileTransferSchema(db: HubDatabase): void {
  const conn = db.getConnection();
  conn.exec(`
    CREATE TABLE IF NOT EXISTS colab_file_transfers (
      transfer_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      runtime_id TEXT NOT NULL,
      session_name TEXT NOT NULL,
      account_alias TEXT NOT NULL,
      direction TEXT NOT NULL,
      target_kind TEXT NOT NULL,
      remote_path TEXT NOT NULL,
      local_label TEXT NOT NULL,
      file_name TEXT NOT NULL,
      size_bytes INTEGER NOT NULL DEFAULT 0,
      expected_sha256 TEXT NULL,
      actual_sha256 TEXT NULL,
      digest_matched INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL,
      renamed_on_conflict INTEGER NOT NULL DEFAULT 0,
      drive_archive_authorized INTEGER NOT NULL DEFAULT 0,
      error_code TEXT NULL,
      error_message TEXT NULL,
      exec_count_delta INTEGER NOT NULL DEFAULT 0,
      actor TEXT NOT NULL DEFAULT 'panel',
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_colab_file_transfers_project
      ON colab_file_transfers (project_id, created_at DESC);

    CREATE INDEX IF NOT EXISTS idx_colab_file_transfers_runtime
      ON colab_file_transfers (runtime_id, created_at DESC);
  `);
}

function mapTransferRow(row: StoredColabFileTransferRow): ColabFileTransferView {
  const hashForShort = row.actual_sha256 || row.expected_sha256 || "";
  return {
    transferId: row.transfer_id,
    projectId: row.project_id,
    runtimeId: row.runtime_id,
    sessionName: row.session_name,
    accountAlias: row.account_alias,
    direction: row.direction,
    targetKind: row.target_kind,
    remotePath: row.remote_path,
    localLabel: row.local_label,
    fileName: row.file_name,
    sizeBytes: Number(row.size_bytes),
    expectedSha256: row.expected_sha256,
    actualSha256: row.actual_sha256,
    shortSha256: hashForShort ? hashForShort.slice(0, 12) : "—",
    digestMatched: row.digest_matched === 1,
    status: row.status,
    statusLabel: COLAB_FILE_TRANSFER_STATUS_LABELS[row.status] ?? row.status,
    renamedOnConflict: row.renamed_on_conflict === 1,
    // Drive archive authorization is NEVER auto-enabled by local workspace binding.
    driveArchiveAuthorized: false,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    execCountDelta: Number(row.exec_count_delta),
    actor: row.actor === "agent" ? "agent" : "panel",
    createdAt: row.created_at,
  };
}

function safeParseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function sha256Buffer(bytes: Buffer): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function sanitizeDownloadFileName(rawFileName: string): string {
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
      nextAction: "请提供不含路径分隔符的普通文件名。",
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

function resolveCollisionSafeTarget(
  targetDirReal: string,
  baseFileName: string,
  strategy: "rename" | "fail",
): { targetPath: string; finalFileName: string; renamedOnConflict: boolean } {
  const initialPath = path.join(targetDirReal, baseFileName);
  if (!fs.existsSync(initialPath)) {
    return { targetPath: initialPath, finalFileName: baseFileName, renamedOnConflict: false };
  }
  if (strategy === "fail") {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: `目标目录已存在同名文件「${sanitizeDisplayText(baseFileName, 64)}」，已保留原有文件且未覆盖。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请改用冲突自动重命名策略（rename）或更换目标文件名。",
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
    message: "目标目录同名文件过多（超过 1000 份），已保留原有文件。",
    retryable: false,
    possibleCharge: false,
    nextAction: "请选择新的目标目录或指定独立文件名。",
  });
}

function isRemotePathSafeSymlinkTarget(target: string | null | undefined): boolean {
  if (!target || typeof target !== "string") return false;
  const normalized = path.posix.normalize(target);
  return (
    (normalized === "/content" || normalized.startsWith("/content/")) &&
    !normalized.split("/").includes("..")
  );
}

interface RawRemoteEntry {
  path?: unknown;
  name?: unknown;
  isDir?: unknown;
  sizeBytes?: unknown;
  sha256?: unknown;
  modifiedAt?: unknown;
  isSymlink?: unknown;
  symlinkTarget?: unknown;
}

function parseFilesLsOutput(stdout: string, remoteDir: string): ColabRemoteFileEntry[] {
  const cleaned = stripAnsi(stdout);
  for (const rawLine of cleaned.split("\n")) {
    const line = rawLine.trim();
    if (!line.startsWith(AIHUB_FILES_MARKER_PREFIX)) continue;
    const jsonPart = line.slice(AIHUB_FILES_MARKER_PREFIX.length).trim();
    let parsed: { entries?: unknown };
    try {
      parsed = JSON.parse(jsonPart) as { entries?: unknown };
    } catch {
      throw new HubError({
        code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        message: "远端目录列表返回格式异常，无法安全解析。",
        retryable: true,
        possibleCharge: false,
        nextAction: "请稍后重试浏览远端目录。",
      });
    }
    const rawEntries = Array.isArray(parsed.entries) ? (parsed.entries as RawRemoteEntry[]) : [];
    const out: ColabRemoteFileEntry[] = [];
    for (const item of rawEntries) {
      const entryPath = typeof item.path === "string" ? item.path.trim() : "";
      const entryName =
        typeof item.name === "string" && item.name.trim()
          ? item.name.trim()
          : path.posix.basename(entryPath);
      if (
        !entryPath ||
        !entryPath.startsWith("/content/") ||
        entryPath.split("/").includes("..") ||
        !entryName
      ) {
        // Ignore or block malformed / escaping entries silently
        continue;
      }
      const isDir = item.isDir === true;
      const isSymlink = item.isSymlink === true;
      const symlinkTarget = typeof item.symlinkTarget === "string" ? item.symlinkTarget : null;
      const sensitiveCheck = isSensitiveFilePath(entryPath);
      const symlinkEscaped = isSymlink && !isRemotePathSafeSymlinkTarget(symlinkTarget);
      const sensitiveBlocked = sensitiveCheck.sensitive || symlinkEscaped || isSymlink;
      const sensitiveReason = sensitiveCheck.sensitive
        ? `敏感文件已拦截：${sensitiveCheck.reason}`
        : isSymlink
          ? symlinkEscaped
            ? "远端软链接指向 /content/ 之外，可能越界读取，已拦截。"
            : "远端条目为软链接，已保守拦截以防越界读取。"
          : null;

      out.push({
        path: entryPath,
        name: sanitizeDisplayText(entryName, 128),
        isDir,
        sizeBytes: typeof item.sizeBytes === "number" && Number.isFinite(item.sizeBytes) ? Math.max(0, Math.floor(item.sizeBytes)) : 0,
        sha256:
          typeof item.sha256 === "string" && /^[0-9a-f]{16,64}$/i.test(item.sha256)
            ? item.sha256.toLowerCase()
            : null,
        modifiedAt: typeof item.modifiedAt === "string" ? item.modifiedAt : null,
        isSymlink,
        sensitiveBlocked,
        sensitiveReason,
      });
    }
    return out;
  }

  throw new HubError({
    code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
    message: `未收到远端目录「${sanitizeDisplayText(remoteDir, 80)}」的结构化列表响应。`,
    retryable: true,
    possibleCharge: false,
    nextAction: "请确认当前 Colab CLI 版本支持受控目录查询，或稍后重试。",
  });
}

export class ColabFileTransferStore {
  private readonly db: HubDatabase;

  constructor(db: HubDatabase) {
    this.db = db;
    ensureColabFileTransferSchema(db);
  }

  recordTransfer(params: {
    projectId: string;
    runtimeId: string;
    sessionName: string;
    accountAlias: string;
    direction: ColabFileTransferDirection;
    targetKind: ColabFileTransferTargetKind;
    remotePath: string;
    localLabel: string;
    fileName: string;
    sizeBytes: number;
    expectedSha256?: string | null;
    actualSha256?: string | null;
    digestMatched: boolean;
    status: ColabFileTransferStatus;
    renamedOnConflict?: boolean;
    errorCode?: string | null;
    errorMessage?: string | null;
    actor: "agent" | "panel";
    createdAt: string;
  }): ColabFileTransferView {
    const transferId = `cft_${crypto.randomBytes(6).toString("hex")}`;
    return this.db.runInTransaction((conn) => {
      conn
        .prepare(
          `INSERT INTO colab_file_transfers (
            transfer_id, project_id, runtime_id, session_name, account_alias,
            direction, target_kind, remote_path, local_label, file_name,
            size_bytes, expected_sha256, actual_sha256, digest_matched, status,
            renamed_on_conflict, drive_archive_authorized, error_code, error_message,
            exec_count_delta, actor, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 0, ?, ?)`,
        )
        .run(
          transferId,
          params.projectId,
          params.runtimeId,
          params.sessionName,
          sanitizeDisplayText(params.accountAlias, 80),
          params.direction,
          params.targetKind,
          sanitizeDisplayText(params.remotePath, 240),
          sanitizeDisplayText(params.localLabel, 180),
          sanitizeDisplayText(params.fileName, 160),
          Math.max(0, Math.floor(params.sizeBytes)),
          params.expectedSha256 ?? null,
          params.actualSha256 ?? null,
          params.digestMatched ? 1 : 0,
          params.status,
          params.renamedOnConflict ? 1 : 0,
          params.errorCode ? sanitizeDisplayText(params.errorCode, 48) : null,
          params.errorMessage ? sanitizeDisplayText(params.errorMessage, 240) : null,
          params.actor,
          params.createdAt,
        );
      this.db.bumpStateVersionInTx();
      const row = conn
        .prepare("SELECT * FROM colab_file_transfers WHERE transfer_id = ?")
        .get(transferId) as unknown as StoredColabFileTransferRow;
      return mapTransferRow(row);
    });
  }

  listTransfersForProject(
    projectId: string,
    opts?: { runtimeId?: string; limit?: number },
  ): ColabFileTransferView[] {
    const limit = Math.max(1, Math.min(50, Math.floor(opts?.limit ?? 20)));
    const conn = this.db.getConnection();
    const rows = opts?.runtimeId
      ? (conn
          .prepare(
            `SELECT * FROM colab_file_transfers
             WHERE project_id = ? AND runtime_id = ?
             ORDER BY created_at DESC LIMIT ?`,
          )
          .all(projectId, opts.runtimeId, limit) as unknown as StoredColabFileTransferRow[])
      : (conn
          .prepare(
            `SELECT * FROM colab_file_transfers
             WHERE project_id = ?
             ORDER BY created_at DESC LIMIT ?`,
          )
          .all(projectId, limit) as unknown as StoredColabFileTransferRow[]);
    return rows.map(mapTransferRow);
  }

  getTransferById(projectId: string, transferId: string): ColabFileTransferView | null {
    const row = this.db
      .getConnection()
      .prepare("SELECT * FROM colab_file_transfers WHERE project_id = ? AND transfer_id = ?")
      .get(projectId, transferId) as unknown as StoredColabFileTransferRow | undefined;
    return row ? mapTransferRow(row) : null;
  }
}

export interface ColabFileBrowserServiceOptions {
  db: HubDatabase;
  policyEngine: PolicyEngine;
  standaloneLedger?: ColabStandaloneRuntimeLedger;
  runner?: ColabCliRunner;
  authMode?: ColabAuthMode;
  configPath?: string;
  controlTimeoutMs?: number;
  transferTimeoutMs?: number;
  clock?: () => Date;
}

export interface ListRemoteFilesInput {
  projectId: string;
  runtimeId: string;
  remoteDir?: string;
  actor?: "agent" | "panel";
}

export interface UploadFileToRuntimeInput {
  projectId: string;
  runtimeId: string;
  localFilePath: string;
  remotePath: string;
  jobId?: string;
  actor?: "agent" | "panel";
}

export interface DownloadFileFromRuntimeInput {
  projectId: string;
  runtimeId: string;
  remotePath: string;
  targetKind?: "toolbox_default" | "workspace_bound";
  targetDir?: string;
  targetFileName?: string;
  jobId?: string;
  conflictStrategy?: "rename" | "fail";
  expectedSha256?: string;
  expectedSizeBytes?: number;
  actor?: "agent" | "panel";
}

export interface VerifiedUploadResult {
  transfer: ColabFileTransferView;
  driveArchiveAuthorized: false;
}

export interface VerifiedDownloadResult {
  transfer: ColabFileTransferView;
  localFilePath: string;
  driveArchiveAuthorized: false;
}

interface VerifiedRuntimeContext {
  runtimeRow: StoredColabStandaloneRuntimeRow;
  sessionName: string;
  verifiedAccountAlias: string;
  executablePath: string;
}

export class ColabFileBrowserService {
  readonly store: ColabFileTransferStore;
  private readonly db: HubDatabase;
  private readonly policyEngine: PolicyEngine;
  private readonly standaloneLedger: ColabStandaloneRuntimeLedger;
  private readonly runner: ColabCliRunner;
  private readonly authMode?: ColabAuthMode;
  private readonly configPath?: string;
  private readonly controlTimeoutMs: number;
  private readonly transferTimeoutMs: number;
  private readonly clock: () => Date;

  constructor(options: ColabFileBrowserServiceOptions) {
    this.db = options.db;
    this.policyEngine = options.policyEngine;
    this.standaloneLedger = options.standaloneLedger ?? new ColabStandaloneRuntimeLedger(options.db);
    this.store = new ColabFileTransferStore(options.db);
    ensureWorkspaceSchema(options.db);
    this.runner = options.runner ?? new ProcessColabExecRunner();
    this.authMode = options.authMode;
    this.configPath = options.configPath;
    this.controlTimeoutMs = options.controlTimeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS;
    this.transferTimeoutMs = options.transferTimeoutMs ?? DEFAULT_TRANSFER_TIMEOUT_MS;
    this.clock = options.clock ?? options.policyEngine.getClock();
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

  /**
   * Strict binding check run before EVERY list / upload / download operation:
   * 1. Runtime exists in this exact project scope (`RUNTIME_NOT_FOUND` on unknown/cross-project).
   * 2. Ownership is strictly `hub_owned` (`RUNTIME_OWNERSHIP_FORBIDDEN` otherwise).
   * 3. Runtime status is strictly `active` (`RUNTIME_NOT_FOUND` on stale/released/pending).
   * 4. Session name matches `aihub-*`.
   * 5. Live `whoami` verifies account identity matches BOTH policy & runtime owner
   *    (`AUTH_REQUIRED` if unverifiable -> prompt manual check; `ACCOUNT_MISMATCH` on drift).
   * 6. Live `sessions` confirms session is still alive on remote backend.
   */
  private async verifyAccountAndActiveRuntime(
    projectId: string,
    runtimeId: string,
  ): Promise<VerifiedRuntimeContext> {
    const trimmedId = runtimeId.trim();
    if (!trimmedId) {
      throw new HubError({
        code: HUB_ERROR_CODES.RUNTIME_NOT_FOUND,
        message: "未指定目标 Colab 运行时标识（runtimeId）。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请先选择一个运行中的 Hub 自建实例。",
      });
    }

    // Check job_runtimes too so we can give an explicit ownership refusal for external runtimes
    const conn = this.db.getConnection();
    const stdRow = this.standaloneLedger.getByRuntimeId(trimmedId);
    if (!stdRow) {
      const legacyRow = conn
        .prepare("SELECT runtime_id, project_id, ownership, status FROM job_runtimes WHERE runtime_id = ?")
        .get(trimmedId) as
        | { runtime_id: string; project_id: string; ownership: string; status: string }
        | undefined;
      if (legacyRow && legacyRow.project_id === projectId && legacyRow.ownership !== "hub_owned") {
        throw new HubError({
          code: HUB_ERROR_CODES.RUNTIME_OWNERSHIP_FORBIDDEN,
          message: `拒绝操作非 Hub 自建实例「${sanitizeDisplayText(trimmedId, 48)}」（归属：${sanitizeDisplayText(legacyRow.ownership, 32)}）。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "仅允许浏览和传输当前项目下的 Hub 自建（hub_owned）活动实例文件。",
        });
      }
      throw new HubError({
        code: HUB_ERROR_CODES.RUNTIME_NOT_FOUND,
        message: `未找到指定的 Hub 自建运行时「${sanitizeDisplayText(trimmedId, 48)}」，可能已过期或属于外部/其他上下文。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请刷新 Colab 状态并重新选择当前运行中的 Hub 自建实例。",
      });
    }

    if (stdRow.project_id !== projectId) {
      throw new HubError({
        code: HUB_ERROR_CODES.RUNTIME_NOT_FOUND,
        message: `运行时「${sanitizeDisplayText(trimmedId, 48)}」不属于当前上下文（严格隔离）。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请切换到对应工作上下文后操作。",
      });
    }

    if (stdRow.ownership !== "hub_owned") {
      throw new HubError({
        code: HUB_ERROR_CODES.RUNTIME_OWNERSHIP_FORBIDDEN,
        message: `运行时「${sanitizeDisplayText(trimmedId, 48)}」不是 Hub 自建实例，禁止浏览或传输文件。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请仅选择归属为 hub_owned 的实例。",
      });
    }

    if (stdRow.status !== "active") {
      throw new HubError({
        code: HUB_ERROR_CODES.RUNTIME_NOT_FOUND,
        message: `运行时「${sanitizeDisplayText(trimmedId, 48)}」当前状态为「${sanitizeDisplayText(stdRow.status, 32)}」（非运行中/已过期或已释放），拒绝文件传输。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请选择状态为「运行中」的 Hub 自建实例；若需重新分析，请先确认是否启动新实例。",
      });
    }

    const sessionName = validateHubColabSessionName(stdRow.session_name);
    const located = await this.runner.locate();
    if (!located.found) {
      throw new HubError({
        code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        message: `未检测到本机 Colab CLI 可执行文件（${located.locationLabel}），无法核实身份与传输文件。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请确认 google-colab-cli 已安装并可访问。",
      });
    }

    // Verify account identity via live `whoami`
    const whoRes = await this.execControlled(
      located.executablePath,
      ["whoami"],
      this.controlTimeoutMs,
    );
    if (whoRes.timedOut) {
      throw new HubError({
        code: HUB_ERROR_CODES.AUTH_REQUIRED,
        message: "无法核实当前 Colab 账号身份（whoami 超时），已拒绝传输，请人工核对登录状态。",
        retryable: true,
        possibleCharge: false,
        nextAction: "请手动核对 `colab whoami` 输出与网络状态后再试。",
      });
    }
    const authFail = detectColabAuthFailure(whoRes.stdout, whoRes.stderr, whoRes.exitCode);
    if (authFail.isAuthError || whoRes.exitCode !== 0) {
      throw new HubError({
        code: HUB_ERROR_CODES.AUTH_REQUIRED,
        message: authFail.reason || "无法核实当前 Colab 账号身份，已拒绝文件传输，请人工核对。",
        retryable: false,
        possibleCharge: false,
        nextAction: authFail.nextAction || "请在本机终端手动核对 Colab CLI 登录账号。",
      });
    }
    const parsedWho = parseColabWhoamiOutput(whoRes.stdout);
    if (!parsedWho.ok || !parsedWho.data.accountVerified) {
      throw new HubError({
        code: HUB_ERROR_CODES.AUTH_REQUIRED,
        message: "Colab 账号身份响应无法核实，已仅提示人工核对并拒绝文件传输。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请在终端执行 `colab whoami` 人工核对账号归属。",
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
          : "当前项目尚未授权使用 Colab 平台，已拒绝文件传输。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请先在策略中由本人重新批准 Colab 授权后再试。",
      });
    }
    if (
      !policy.accountAlias ||
      !isColabAccountAliasConsistent(policy.accountAlias, liveAlias) ||
      !isColabAccountAliasConsistent(stdRow.account_alias, liveAlias)
    ) {
      throw new HubError({
        code: HUB_ERROR_CODES.ACCOUNT_MISMATCH,
        message: `账号绑定不一致：当前登录「${liveAlias}」，策略绑定「${policy.accountAlias ?? "未绑定"}」，实例归属「${stdRow.account_alias}」，已拒绝文件传输。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请核对当前 Colab CLI 登录账号与目标实例归属账号一致。",
      });
    }

    // Verify live backend session still exists
    const sessRes = await this.execControlled(
      located.executablePath,
      ["sessions"],
      this.controlTimeoutMs,
    );
    if (sessRes.timedOut || sessRes.exitCode !== 0) {
      throw new HubError({
        code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        message: "无法核实远端活动实例列表（colab sessions 失败或超时），已保守拒绝传输。",
        retryable: true,
        possibleCharge: false,
        nextAction: "请检查网络或刷新 Colab 状态后重试。",
      });
    }
    const parsedSessions = parseColabSessionsOutput(sessRes.stdout);
    if (!parsedSessions.ok) {
      throw new HubError({
        code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        message: `无法解析远端实例列表：${parsedSessions.reason}`,
        retryable: true,
        possibleCharge: false,
        nextAction: "请人工核对 Colab 活动会话后再试。",
      });
    }
    const liveMatch = parsedSessions.data.find((s) => s.sessionName === sessionName);
    if (!liveMatch) {
      throw new HubError({
        code: HUB_ERROR_CODES.RUNTIME_NOT_FOUND,
        message: `远端后端已无活动会话「${sessionName}」（可能已回收或过期），拒绝传输文件。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请刷新 Colab 状态并确认实例真实状态。",
      });
    }

    return {
      runtimeRow: stdRow,
      sessionName,
      verifiedAccountAlias: liveAlias,
      executablePath: located.executablePath,
    };
  }

  /**
   * Validates that a local upload file is non-sensitive, non-symlink, and strictly inside
   * either `policy.allowedInputDirs` OR an explicit `task_workspace_bindings` allowed input path.
   */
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
      throw new HubError({
        code: HUB_ERROR_CODES.PATH_FORBIDDEN,
        message: "拒绝上传软链接/目录联接文件，防止链接逃逸。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请直接选择已授权目录中的真实实体文件。",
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
        nextAction: "请更换为非敏感的授权素材文件。",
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

    // 1. Check policy allowedInputDirs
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

    // 2. Check active task_workspace_bindings allowed_input_paths (strictly isolated by jobId; planId-only rows never bleed!)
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
          if (!isPathInsideRealDir(entryReal, wsReal)) {
            continue;
          }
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
      throw new HubError({
        code: HUB_ERROR_CODES.PATH_FORBIDDEN,
        message: "待上传文件不在已授权外发目录或当前任务的显式工作区授权输入清单内，已拦截（禁止越界读取）。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请先在策略或任务工作区关联中明确授权该输入文件/目录后再上传。",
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
    targetKind: "toolbox_default" | "workspace_bound";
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
          nextAction: "请在设置中配置可写的默认保存目录。",
        });
      }
      const prepared = validateAndPrepareTargetDirectory(
        def.absolutePath,
        "工具箱默认保存目录",
        { createIfMissing: true, verifyWritable: true },
      );
      return {
        realPath: prepared.realPath,
        displayLabel: def.configuredCustomDir
          ? deriveSafeDirLabel(prepared.realPath, "<custom-dir>")
          : "<toolbox-default>/toolbox-outputs",
      };
    }

    // targetKind === "workspace_bound" (strictly isolated by jobId; planId-only rows with job_id IS NULL never bleed!)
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
        message: "当前尚未关联任何可信本地工作区，无法下载到工作区（Google Drive 归档仍保持未授权）。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请先为本任务关联本地工作区，或改选「下载到工具箱」。",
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

  async listRemoteFiles(input: ListRemoteFilesInput): Promise<ColabRemoteDirListingResult> {
    const safeDir = assertSafeColabRemoteDirPath(input.remoteDir ?? "/content");
    const verified = await this.verifyAccountAndActiveRuntime(input.projectId, input.runtimeId);

    const lsRes = await this.execControlled(
      verified.executablePath,
      ["files", "ls", "-s", verified.sessionName, safeDir],
      this.controlTimeoutMs,
    );
    if (lsRes.timedOut || lsRes.exitCode !== 0) {
      const detail = sanitizeDisplayText(stripAnsi(lsRes.stderr || lsRes.stdout).trim(), 160);
      throw new HubError({
        code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        message: `浏览远端目录「${safeDir}」失败${detail ? `：${detail}` : "（网络或超时）"}。`,
        retryable: true,
        possibleCharge: false,
        nextAction: "请稍后重试，不会触发任何额外算力执行。",
      });
    }

    const entries = parseFilesLsOutput(lsRes.stdout, safeDir);
    return {
      runtimeId: verified.runtimeRow.runtime_id,
      sessionName: verified.sessionName,
      accountAlias: verified.verifiedAccountAlias,
      remoteDir: safeDir,
      entries,
      driveArchiveAuthorized: false,
      listedAt: this.clock().toISOString(),
    };
  }

  async uploadFileToRuntime(input: UploadFileToRuntimeInput): Promise<VerifiedUploadResult> {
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
    const verified = await this.verifyAccountAndActiveRuntime(input.projectId, input.runtimeId);

    const upRes = await this.execControlled(
      verified.executablePath,
      ["upload", "-s", verified.sessionName, source.realPath, remotePath],
      this.transferTimeoutMs,
    );
    if (upRes.timedOut || upRes.exitCode !== 0) {
      const detail = sanitizeDisplayText(stripAnsi(upRes.stderr || upRes.stdout).trim(), 180);
      this.store.recordTransfer({
        projectId: input.projectId,
        runtimeId: verified.runtimeRow.runtime_id,
        sessionName: verified.sessionName,
        accountAlias: verified.verifiedAccountAlias,
        direction: "upload",
        targetKind: "runtime",
        remotePath,
        localLabel: source.localLabel,
        fileName: source.fileName,
        sizeBytes: source.bytes.byteLength,
        expectedSha256: source.sha256,
        actualSha256: null,
        digestMatched: false,
        status: "failed",
        errorCode: upRes.timedOut ? "UPLOAD_TIMEOUT" : "UPLOAD_FAILED",
        errorMessage: detail || "远端上传失败",
        actor,
        createdAt: this.clock().toISOString(),
      });
      throw new HubError({
        code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        message: `上传文件「${source.fileName}」失败${detail ? `：${detail}` : "（超时或连接断开）"}。`,
        retryable: true,
        possibleCharge: false,
        nextAction: "请确认运行时仍在运行后重试上传（不会重跑任何计算）。",
      });
    }

    const transfer = this.store.recordTransfer({
      projectId: input.projectId,
      runtimeId: verified.runtimeRow.runtime_id,
      sessionName: verified.sessionName,
      accountAlias: verified.verifiedAccountAlias,
      direction: "upload",
      targetKind: "runtime",
      remotePath,
      localLabel: source.localLabel,
      fileName: source.fileName,
      sizeBytes: source.bytes.byteLength,
      expectedSha256: source.sha256,
      actualSha256: source.sha256,
      digestMatched: true,
      status: "verified",
      actor,
      createdAt: this.clock().toISOString(),
    });

    return {
      transfer,
      driveArchiveAuthorized: false,
    };
  }

  async downloadFileFromRuntime(
    input: DownloadFileFromRuntimeInput,
  ): Promise<VerifiedDownloadResult> {
    const actor = input.actor ?? "panel";
    const targetKind = input.targetKind ?? "toolbox_default";
    const conflictStrategy = input.conflictStrategy ?? "rename";
    const remotePath = assertSafeColabRemotePath(input.remotePath);
    const remoteBaseName = path.posix.basename(remotePath);
    const remoteSensitive = isSensitiveFilePath(remotePath);
    if (remoteSensitive.sensitive) {
      throw new HubError({
        code: HUB_ERROR_CODES.SENSITIVE_ATTACHMENT_BLOCKED,
        message: `拒绝从远端下载敏感文件：${remoteSensitive.reason}。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "禁止下载密钥、凭据、Cookie 或 .env 等敏感文件。",
      });
    }

    const safeFileName = sanitizeDownloadFileName(
      input.targetFileName?.trim() ? input.targetFileName.trim() : remoteBaseName,
    );
    const targetDirInfo = this.resolveDownloadTargetDirectory({
      projectId: input.projectId,
      targetKind,
      targetDir: input.targetDir,
      jobId: input.jobId,
      actor,
    });
    const verified = await this.verifyAccountAndActiveRuntime(input.projectId, input.runtimeId);

    // Inspect parent directory on the exact verified runtime first (metadata + symlink escape defense!)
    const parentDir = path.posix.dirname(remotePath);
    const listing = await this.execControlled(
      verified.executablePath,
      ["files", "ls", "-s", verified.sessionName, parentDir],
      this.controlTimeoutMs,
    );
    let remoteMeta: ColabRemoteFileEntry | undefined;
    if (!listing.timedOut && listing.exitCode === 0) {
      const entries = parseFilesLsOutput(listing.stdout, parentDir);
      remoteMeta = entries.find((e) => e.path === remotePath);
      if (remoteMeta?.isDir) {
        throw new HubError({
          code: HUB_ERROR_CODES.INVALID_INPUT,
          message: `远端路径「${remotePath}」是目录，仅支持下载单个文件。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请进入该目录并选择具体文件下载。",
        });
      }
      if (remoteMeta?.sensitiveBlocked) {
        throw new HubError({
          code: remoteMeta.isSymlink
            ? HUB_ERROR_CODES.PATH_FORBIDDEN
            : HUB_ERROR_CODES.SENSITIVE_ATTACHMENT_BLOCKED,
          message: remoteMeta.sensitiveReason ?? "远端文件命中安全拦截规则，已拒绝下载。",
          retryable: false,
          possibleCharge: false,
          nextAction: "仅可下载位于 /content/ 下的非敏感实体文件。",
        });
      }
      if (!remoteMeta) {
        throw new HubError({
          code: HUB_ERROR_CODES.INVALID_INPUT,
          message: `远端运行时「${verified.sessionName}」中未找到文件「${remotePath}」。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请刷新远端目录核对文件路径。",
        });
      }
    }

    // Resolve collision-safe target path without ever overwriting an existing local file!
    const { targetPath, finalFileName, renamedOnConflict } = resolveCollisionSafeTarget(
      targetDirInfo.realPath,
      safeFileName,
      conflictStrategy,
    );
    const localLabel = sanitizeDisplayText(`${targetDirInfo.displayLabel}/${finalFileName}`, 180);

    const expectedSha256 =
      input.expectedSha256?.trim().toLowerCase() || remoteMeta?.sha256 || null;
    const expectedSizeBytes =
      typeof input.expectedSizeBytes === "number"
        ? Math.max(0, Math.floor(input.expectedSizeBytes))
        : remoteMeta && remoteMeta.sizeBytes >= 0
          ? remoteMeta.sizeBytes
          : null;

    // Atomic download into unique `.part` temp file
    const partPath = `${targetPath}.${crypto.randomBytes(6).toString("hex")}.part`;
    const cleanupPart = (): void => {
      try {
        if (fs.existsSync(partPath)) {
          fs.unlinkSync(partPath);
        }
      } catch {
        // Ignore temp cleanup failure
      }
    };

    try {
      const dlRes = await this.execControlled(
        verified.executablePath,
        ["download", "-s", verified.sessionName, remotePath, partPath],
        this.transferTimeoutMs,
      );
      if (dlRes.timedOut || dlRes.exitCode !== 0) {
        const stderrText = stripAnsi(`${dlRes.stderr}\n${dlRes.stdout}`);
        const isDiskFull = /ENOSPC|no space left on device|disk full/i.test(stderrText);
        const detail = sanitizeDisplayText(stderrText.trim(), 180);
        const errorCode = isDiskFull
          ? "DISK_FULL"
          : dlRes.timedOut
            ? "DOWNLOAD_TIMEOUT"
            : "DOWNLOAD_DISCONNECTED";
        cleanupPart();
        this.store.recordTransfer({
          projectId: input.projectId,
          runtimeId: verified.runtimeRow.runtime_id,
          sessionName: verified.sessionName,
          accountAlias: verified.verifiedAccountAlias,
          direction: "download",
          targetKind,
          remotePath,
          localLabel,
          fileName: finalFileName,
          sizeBytes: expectedSizeBytes ?? 0,
          expectedSha256,
          actualSha256: null,
          digestMatched: false,
          status: "failed",
          renamedOnConflict,
          errorCode,
          errorMessage: isDiskFull
            ? "磁盘空间不足（ENOSPC），未损坏已有文件；重试仅补下载，不重跑计算。"
            : detail || "下载中断，未损坏已有文件；重试仅补下载，不重跑计算。",
          actor,
          createdAt: this.clock().toISOString(),
        });
        throw new HubError({
          code: isDiskFull ? HUB_ERROR_CODES.PATH_FORBIDDEN : HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
          message: isDiskFull
            ? `下载失败（磁盘空间不足 ENOSPC）：已清理临时文件并完整保留已有本地文件；释放空间后重试仅会补下载，不会重跑远端计算。`
            : `下载失败（${errorCode}）：${detail || "连接中断"}；已完整保留已有本地文件，重试仅会补下载，不会重跑远端计算。`,
          retryable: true,
          possibleCharge: false,
          nextAction: isDiskFull
            ? "请清理目标磁盘空间后重新点击下载（仅补下载，不重跑计算）。"
            : "请检查网络后重试下载（仅补下载，不重跑计算）。",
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
        cleanupPart();
        const reason = shaMismatch
          ? `SHA-256 校验不一致（期望 ${expectedSha256!.slice(0, 12)}，实际 ${actualSha256.slice(0, 12)}）`
          : `文件大小不一致（期望 ${expectedSizeBytes} B，实际 ${actualSizeBytes} B）`;
        this.store.recordTransfer({
          projectId: input.projectId,
          runtimeId: verified.runtimeRow.runtime_id,
          sessionName: verified.sessionName,
          accountAlias: verified.verifiedAccountAlias,
          direction: "download",
          targetKind,
          remotePath,
          localLabel,
          fileName: finalFileName,
          sizeBytes: actualSizeBytes,
          expectedSha256,
          actualSha256,
          digestMatched: false,
          status: "corrupted",
          renamedOnConflict,
          errorCode: shaMismatch ? "SHA256_MISMATCH" : "SIZE_MISMATCH",
          errorMessage: `${reason}；已丢弃损坏临时文件，未覆盖已有文件；重试仅补下载，不重跑计算。`,
          actor,
          createdAt: this.clock().toISOString(),
        });
        throw new HubError({
          code: HUB_ERROR_CODES.HANDOFF_VALIDATION_FAILED,
          message: `下载完整性校验失败：${reason}。已丢弃 .part 临时文件且未覆盖任何已有文件，重试仅会补下载，不会重跑远端计算。`,
          retryable: true,
          possibleCharge: false,
          nextAction: "请直接重新执行下载（仅补下载，不重跑计算）。",
        });
      }

      // Final collision guard immediately before atomic rename
      if (fs.existsSync(targetPath)) {
        cleanupPart();
        throw new HubError({
          code: HUB_ERROR_CODES.INVALID_INPUT,
          message: "落盘期间目标路径出现同名文件，已中止覆盖并完整保留原件。",
          retryable: true,
          possibleCharge: false,
          nextAction: "请重试下载以自动追加序号保存。",
        });
      }

      fs.renameSync(partPath, targetPath);

      const transfer = this.store.recordTransfer({
        projectId: input.projectId,
        runtimeId: verified.runtimeRow.runtime_id,
        sessionName: verified.sessionName,
        accountAlias: verified.verifiedAccountAlias,
        direction: "download",
        targetKind,
        remotePath,
        localLabel,
        fileName: finalFileName,
        sizeBytes: actualSizeBytes,
        expectedSha256: expectedSha256 ?? actualSha256,
        actualSha256,
        digestMatched: true,
        status: "verified",
        renamedOnConflict,
        actor,
        createdAt: this.clock().toISOString(),
      });

      return {
        transfer,
        localFilePath: targetPath,
        driveArchiveAuthorized: false,
      };
    } catch (error) {
      cleanupPart();
      if (error instanceof HubError) {
        throw error;
      }
      const errCode = (error as NodeJS.ErrnoException | undefined)?.code ?? "WRITE_ERROR";
      const isDiskFull = errCode === "ENOSPC";
      this.store.recordTransfer({
        projectId: input.projectId,
        runtimeId: verified.runtimeRow.runtime_id,
        sessionName: verified.sessionName,
        accountAlias: verified.verifiedAccountAlias,
        direction: "download",
        targetKind,
        remotePath,
        localLabel,
        fileName: finalFileName,
        sizeBytes: expectedSizeBytes ?? 0,
        expectedSha256,
        actualSha256: null,
        digestMatched: false,
        status: "failed",
        renamedOnConflict,
        errorCode: errCode,
        errorMessage: isDiskFull
          ? "本地磁盘空间不足（ENOSPC），已保留已有文件。"
          : `落盘失败（${sanitizeDisplayText(errCode, 32)}），已保留已有文件。`,
        actor,
        createdAt: this.clock().toISOString(),
      });
      throw new HubError({
        code: HUB_ERROR_CODES.PATH_FORBIDDEN,
        message: isDiskFull
          ? "本地磁盘空间不足（ENOSPC），已清理临时文件并保留已有文件；重试仅会补下载，不重跑计算。"
          : `下载落盘失败（${sanitizeDisplayText(errCode, 32)}），已清理临时文件并保留已有文件。`,
        retryable: true,
        possibleCharge: false,
        nextAction: "请检查目标目录权限与磁盘空间后重试下载。",
      });
    }
  }

  listTransfers(
    projectId: string,
    opts?: { runtimeId?: string; limit?: number },
  ): ColabFileTransferView[] {
    return this.store.listTransfersForProject(projectId, opts);
  }
}
