import { isProjectDispatchPaused } from "../storage/dispatch-state.js";
import { CHECK_CHANNEL } from "../adapters/aistudio/builtin-browser.js";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  type AuthorizationGrantManager,
  type DirectBudgetCoordinator,
  type DirectBudgetUnitRequest,
  type PolicyEngine,
  isPaidChannelForbidden,
  isPathInsideRealDir,
  isSensitiveFilePath,
  normalizeWorkspaceFingerprint,
} from "../policy/index.js";
import {
  HUB_ERROR_CODES,
  HubError,
  sanitizeAccountAlias,
  sanitizeDisplayText,
  sanitizeMultilineText,
  validateProjectId,
  type PlanAction,
  type PlatformId,
  type ScopedTaskSelectedFileSnapshotView,
  type ScopedTaskSnapshotStatus,
  type ScopedTaskSnapshotView,
} from "../shared/index.js";
import type { HubDatabase } from "../storage/index.js";

export type ScopedTaskStatus = ScopedTaskSnapshotStatus;

export const SCOPED_TASK_STATUS_LABELS: Record<ScopedTaskStatus, string> = {
  draft: "草稿",
  queued: "排队",
  running: "执行",
  reconciling: "等待核对",
  succeeded: "成功",
  failed: "失败",
};

export type ScopedTaskSelectedFile = ScopedTaskSelectedFileSnapshotView;
export type ScopedTaskView = ScopedTaskSnapshotView;

export interface AuthorizedInputCandidateView {
  fileId: string;
  fileName: string;
  sizeBytes: number;
  mediaKind: ScopedTaskSelectedFile["mediaKind"];
  sha256Short: string;
  sourceLabel: string;
  authorizedPath: string;
  previewDataUri: string | null;
}

interface StoredScopedTaskRow {
  task_id: string;
  project_id: string;
  workspace_fingerprint: string | null;
  account_alias: string;
  session_id: string;
  platform: PlatformId;
  tool_id: string;
  plan_action: PlanAction;
  channel: string;
  model_id: string;
  draft_version: number;
  attempt_seq: number;
  receipt_nonce: string | null;
  request_key: string | null;
  payload_fingerprint: string | null;
  status: ScopedTaskStatus;
  shared_with_agent: number;
  prompt_text: string;
  params_json: string;
  selected_files_json: string;
  grant_id: string | null;
  policy_version: number | null;
  budget_reservation_id: string | null;
  budget_unit_key: string | null;
  budget_unit_scale: number;
  budget_unit_label: string | null;
  reserved_minor: number;
  settled_minor: number;
  host_model_calls_used: number;
  external_request_ref: string | null;
  result_text: string | null;
  result_artifact_path: string | null;
  result_sha256: string | null;
  error_code: string | null;
  error_message: string | null;
  expires_at: string | null;
  caller_role: "panel" | "agent";
  created_at: string;
  updated_at: string;
}

const initializedScopedTaskDbs = new WeakSet<HubDatabase>();

const WINDOWS_RESERVED_DEVICE_RE = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\..*)?$/i;
const UNC_OR_DEVICE_PATH_RE = /^(?:\\\\|\/\/)/;

const SCOPED_TASK_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS hub_scoped_tasks (
    task_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
    workspace_fingerprint TEXT,
    account_alias TEXT NOT NULL,
    session_id TEXT NOT NULL,
    platform TEXT NOT NULL CHECK (platform IN ('colab', 'flow', 'aistudio')),
    tool_id TEXT NOT NULL,
    plan_action TEXT NOT NULL,
    channel TEXT NOT NULL,
    model_id TEXT NOT NULL,
    draft_version INTEGER NOT NULL DEFAULT 1,
    attempt_seq INTEGER NOT NULL DEFAULT 0,
    receipt_nonce TEXT,
    request_key TEXT,
    payload_fingerprint TEXT,
    status TEXT NOT NULL CHECK (status IN ('draft', 'queued', 'running', 'reconciling', 'succeeded', 'failed')),
    shared_with_agent INTEGER NOT NULL DEFAULT 0 CHECK (shared_with_agent IN (0, 1)),
    prompt_text TEXT NOT NULL DEFAULT '',
    params_json TEXT NOT NULL DEFAULT '{}',
    selected_files_json TEXT NOT NULL DEFAULT '[]',
    grant_id TEXT,
    policy_version INTEGER,
    budget_reservation_id TEXT,
    budget_unit_key TEXT,
    budget_unit_scale INTEGER NOT NULL DEFAULT 1,
    budget_unit_label TEXT,
    reserved_minor INTEGER NOT NULL DEFAULT 0,
    settled_minor INTEGER NOT NULL DEFAULT 0,
    host_model_calls_used INTEGER NOT NULL DEFAULT 0,
    external_request_ref TEXT,
    result_text TEXT,
    result_artifact_path TEXT,
    result_sha256 TEXT,
    error_code TEXT,
    error_message TEXT,
    expires_at TEXT,
    caller_role TEXT NOT NULL CHECK (caller_role IN ('panel', 'agent')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_hub_scoped_tasks_scope
    ON hub_scoped_tasks (project_id, account_alias, updated_at DESC);

  CREATE UNIQUE INDEX IF NOT EXISTS idx_hub_scoped_tasks_req_key
    ON hub_scoped_tasks (project_id, account_alias, request_key)
    WHERE request_key IS NOT NULL;

  CREATE TABLE IF NOT EXISTS hub_scoped_task_receipts (
    receipt_id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES hub_scoped_tasks(task_id) ON DELETE CASCADE,
    attempt_seq INTEGER NOT NULL,
    draft_version INTEGER NOT NULL,
    external_request_ref TEXT,
    result_sha256 TEXT,
    settled_minor INTEGER NOT NULL DEFAULT 0,
    recorded_at TEXT NOT NULL,
    UNIQUE(task_id, attempt_seq)
  );
`;

export function ensureScopedTaskLedgerSchema(dbOrConn: HubDatabase | DatabaseSync): void {
  if ("getConnection" in dbOrConn && typeof dbOrConn.getConnection === "function") {
    if (initializedScopedTaskDbs.has(dbOrConn)) {
      return;
    }
    dbOrConn.getConnection().exec(SCOPED_TASK_SCHEMA_SQL);
    initializedScopedTaskDbs.add(dbOrConn);
    return;
  }
  (dbOrConn as DatabaseSync).exec(SCOPED_TASK_SCHEMA_SQL);
}

export function classifyInputMediaKind(fileName: string): ScopedTaskSelectedFile["mediaKind"] {
  const ext = path.extname(fileName).toLowerCase();
  if ([".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg"].includes(ext)) return "image";
  if ([".mp4", ".webm", ".mov"].includes(ext)) return "video";
  if ([".wav", ".mp3", ".ogg", ".m4a", ".flac"].includes(ext)) return "audio";
  if ([".py", ".ipynb"].includes(ext)) return "script";
  if ([".md", ".txt", ".pdf", ".json", ".csv"].includes(ext)) return "document";
  return "other";
}

export function computeScopedAccountDirSegment(accountAlias: string): string {
  const normalized = normalizeAccountScopeKey(accountAlias);
  return `acct_${crypto.createHash("sha256").update(`acct:${normalized}`).digest("hex").slice(0, 16)}`;
}

export function normalizeAccountScopeKey(raw?: string | null): string {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed || trimmed === "未绑定" || trimmed === "未知" || trimmed === "未登录") {
    return "unbound";
  }
  return sanitizeAccountAlias(trimmed);
}

function timingSafeMatch(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(actual, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function parseJsonObject(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function parseStoredRawSelectedPaths(raw: string): {
  hasEntries: boolean;
  paths: string[];
} {
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length === 0) {
      return { hasEntries: false, paths: [] };
    }
    const paths = parsed
      .map((item) =>
        item && typeof item === "object" && typeof (item as { authorizedPath?: unknown }).authorizedPath === "string"
          ? ((item as { authorizedPath: string }).authorizedPath || "").trim()
          : "",
      )
      .filter((p) => p.length > 0);
    return { hasEntries: true, paths };
  } catch {
    return { hasEntries: false, paths: [] };
  }
}

function parseSelectedFiles(
  raw: string,
  includeAuthorizedPath: boolean,
): ScopedTaskSelectedFile[] {
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((x): x is ScopedTaskSelectedFile => Boolean(x && typeof x === "object"))
      .map((item) => ({
        fileId: String(item.fileId ?? ""),
        fileName: sanitizeDisplayText(String(item.fileName ?? "file"), 120),
        sizeBytes: Math.max(0, Number(item.sizeBytes) || 0),
        mediaKind: item.mediaKind ?? classifyInputMediaKind(String(item.fileName ?? "")),
        sha256: String(item.sha256 ?? ""),
        sourceLabel: sanitizeDisplayText(String(item.sourceLabel ?? "已选素材"), 80),
        ...(includeAuthorizedPath && typeof item.authorizedPath === "string"
          ? { authorizedPath: item.authorizedPath }
          : {}),
      }));
  } catch {
    return [];
  }
}

function sanitizeStoredArtifactPath(raw?: string | null): string | null {
  if (!raw || !raw.trim()) return null;
  const trimmed = raw.trim();
  if (/[\u0000-\u001F\u007F]/.test(trimmed)) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "产物路径包含非法控制字符。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请提供合法产物文件路径。",
    });
  }
  return trimmed.slice(0, 512);
}

function formatArtifactPathForCaller(
  storedPath: string | null,
  includeAuthorizedPaths: boolean,
): string | null {
  if (!storedPath) return null;
  if (includeAuthorizedPaths) {
    return storedPath;
  }
  const baseName = sanitizeDisplayText(path.basename(storedPath), 120) || "artifact";
  return `<artifact>/${baseName}`;
}

function mapTaskRow(
  row: StoredScopedTaskRow,
  options: { includeAuthorizedPaths?: boolean } = {},
): ScopedTaskView {
  const includeAuth = Boolean(options.includeAuthorizedPaths);
  const status = row.status;
  return {
    taskId: row.task_id,
    projectId: row.project_id,
    workspaceFingerprint: row.workspace_fingerprint,
    accountAlias: row.account_alias,
    sessionId: row.session_id,
    platform: row.platform,
    toolId: row.tool_id,
    action: row.plan_action,
    channel: row.channel,
    modelId: row.model_id,
    draftVersion: Number(row.draft_version),
    attemptSeq: Number(row.attempt_seq),
    requestKey: row.request_key,
    status,
    statusLabel: SCOPED_TASK_STATUS_LABELS[status] ?? status,
    sharedWithAgent: row.shared_with_agent === 1,
    promptText: row.prompt_text,
    params: parseJsonObject(row.params_json),
    selectedFiles: parseSelectedFiles(row.selected_files_json, includeAuth),
    grantId: row.grant_id,
    policyVersion: row.policy_version === null ? null : Number(row.policy_version),
    budgetReservationId: row.budget_reservation_id,
    budgetUnitKey: row.budget_unit_key,
    reservedMinor: Number(row.reserved_minor),
    settledMinor: Number(row.settled_minor),
    hostModelCallsUsed: Number(row.host_model_calls_used),
    externalRequestRef: row.external_request_ref,
    resultText: row.result_text,
    resultArtifactPath: formatArtifactPathForCaller(row.result_artifact_path, includeAuth),
    resultSha256: row.result_sha256,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    expiresAt: row.expires_at,
    callerRole: row.caller_role,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function defaultActionForPlatform(platform: PlatformId, toolId: string): PlanAction {
  if (platform === "colab") {
    return toolId === "usage"
      ? "colab:inspect"
      : toolId === "script"
        ? "colab:run_script"
        : "colab:provision_runtime";
  }
  if (platform === "flow") {
    return toolId.includes("video") ? "flow:generate_video" : "flow:generate_image";
  }
  return "aistudio:analyze";
}

function assertNoSymlinkAncestorUpToRoot(filePath: string, realRoot: string): void {
  let cursor = path.resolve(filePath);
  for (let depth = 0; depth < 48; depth += 1) {
    let st: fs.Stats;
    try {
      st = fs.lstatSync(cursor);
    } catch {
      throw new HubError({
        code: HUB_ERROR_CODES.PATH_FORBIDDEN,
        message: "无法核验素材所在目录层级，已拒绝读取。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请直接从已批准的实体目录选取普通文件。",
      });
    }
    if (st.isSymbolicLink()) {
      throw new HubError({
        code: HUB_ERROR_CODES.PATH_FORBIDDEN,
        message: "检测到软链接或目录联接（symlink/junction），已拒绝读取。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请移除路径联接后直接访问实体文件。",
      });
    }
    const realCursor = fs.realpathSync(cursor);
    if (
      process.platform === "win32"
        ? realCursor.toLowerCase() === realRoot.toLowerCase()
        : realCursor === realRoot
    ) {
      return;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      break;
    }
    cursor = parent;
  }
  throw new HubError({
    code: HUB_ERROR_CODES.PATH_FORBIDDEN,
    message: "检测到路径联接绕过或越界访问，已拦截。",
    retryable: false,
    possibleCharge: false,
    nextAction: "请直接选择已批准输入目录内的实体文件。",
  });
}

function buildImagePreviewDataUri(extLower: string, bytes: Buffer): string | null {
  if (bytes.byteLength > 128 * 1024) return null;
  const mime =
    extLower === ".png"
      ? "image/png"
      : extLower === ".webp"
        ? "image/webp"
        : extLower === ".gif"
          ? "image/gif"
          : extLower === ".jpg" || extLower === ".jpeg"
            ? "image/jpeg"
            : null;
  return mime ? `data:${mime};base64,${bytes.toString("base64")}` : null;
}

export interface ScopedTaskLedgerOptions {
  db: HubDatabase;
  policyEngine: PolicyEngine;
  directBudget: DirectBudgetCoordinator;
  grantManager?: AuthorizationGrantManager;
  clock?: () => Date;
}

export interface SaveScopedTaskDraftInput {
  taskId?: string;
  projectId: string;
  workspaceFingerprint?: string | null;
  accountAlias: string;
  sessionId: string;
  callerRole: "panel" | "agent";
  platform: PlatformId;
  toolId: string;
  action?: PlanAction;
  channel: string;
  modelId: string;
  promptText: string;
  params?: Record<string, unknown>;
  selectedFilePaths?: readonly string[];
  trustedInputRoots: readonly string[];
  sharedWithAgent?: boolean;
}

export interface DispatchScopedTaskInput {
  taskId?: string;
  projectId: string;
  workspaceFingerprint?: string | null;
  accountAlias: string;
  sessionId: string;
  callerRole: "panel" | "agent";
  platform: PlatformId;
  toolId: string;
  action?: PlanAction;
  channel: string;
  modelId: string;
  promptText?: string;
  params?: Record<string, unknown>;
  selectedFilePaths?: readonly string[];
  trustedInputRoots: readonly string[];
  requestKey: string;
  quoteOnly?: boolean;
  initialDispatchStatus?: "queued" | "running";
  grantId?: string;
  budgetUnit?: DirectBudgetUnitRequest;
  ttlMs?: number;
  sharedWithAgent?: boolean;
}

export interface DispatchScopedTaskResult {
  quoteOnly: boolean;
  deduplicated: boolean;
  canDispatch: boolean;
  externalSubmitAllowed: boolean;
  task: ScopedTaskView | null;
  receiptNonce: string | null;
}

export interface CommitScopedTaskReceiptInput {
  taskId: string;
  projectId: string;
  accountAlias: string;
  callerRole?: "panel" | "agent";
  receiptNonce: string;
  expectedDraftVersion?: number;
  expectedAttemptSeq?: number;
  channel?: string;
  externalRequestRef?: string;
  resultText?: string;
  resultArtifactPath?: string;
  resultSha256?: string;
  settledMinor?: number;
  hostModelCallsDelta?: number;
}

export interface ReconcileScopedTaskInput {
  taskId: string;
  projectId: string;
  accountAlias: string;
  callerRole?: "panel" | "agent";
  resolution: "confirmed_unsubmitted" | "verified_completed";
  externalRequestRef?: string;
  resultText?: string;
  resultArtifactPath?: string;
  resultSha256?: string;
  settledMinor?: number;
}

export class ScopedTaskLedger {
  private readonly db: HubDatabase;
  private readonly policyEngine: PolicyEngine;
  private readonly directBudget: DirectBudgetCoordinator;
  private readonly grantManager?: AuthorizationGrantManager;
  private readonly clock: () => Date;

  constructor(options: ScopedTaskLedgerOptions) {
    this.db = options.db;
    this.policyEngine = options.policyEngine;
    this.directBudget = options.directBudget;
    this.grantManager = options.grantManager;
    this.clock = options.clock ?? (() => new Date());
    ensureScopedTaskLedgerSchema(this.db);
  }

  /**
   * Validates explicit local file paths OR Agent-safe candidate tokens (`cand_<hex>`, `sel_<hex>`,
   * `<authorized>/<fileName>`) against `trustedInputRoots` (rejecting UNC/device paths, symlinks/junctions,
   * directory traversal, sensitive files, and out-of-root paths).
   */
  resolveValidatedSelectedFiles(
    rawPaths: readonly string[] | undefined,
    trustedInputRoots: readonly string[],
  ): ScopedTaskSelectedFile[] {
    if (!rawPaths || rawPaths.length === 0) {
      return [];
    }

    const realRoots: string[] = [];
    for (const root of trustedInputRoots) {
      if (!root || !root.trim()) continue;
      if (UNC_OR_DEVICE_PATH_RE.test(root.trim())) continue;
      try {
        if (fs.existsSync(root)) {
          const st = fs.lstatSync(root);
          if (!st.isSymbolicLink() && st.isDirectory()) {
            realRoots.push(fs.realpathSync(root));
          }
        }
      } catch {
        // Skip inaccessible root
      }
    }

    let lazyPickerCandidates: AuthorizedInputCandidateView[] | null = null;
    const getPickerCandidates = (): AuthorizedInputCandidateView[] => {
      if (!lazyPickerCandidates) {
        lazyPickerCandidates = this.listAuthorizedInputsForPicker({
          trustedInputRoots,
          limit: 80,
        });
      }
      return lazyPickerCandidates;
    };

    const results: ScopedTaskSelectedFile[] = [];
    const seenReal = new Set<string>();

    for (const raw of rawPaths.slice(0, 24)) {
      let trimmed = raw.trim();
      if (!trimmed) continue;

      // Support Agent-safe candidate references (`cand_*`, `sel_*`, `<authorized>/<fileName>`)
      if (/^(?:cand|sel)_[0-9a-f]{12}$/i.test(trimmed)) {
        const suffix = trimmed.slice(trimmed.indexOf("_") + 1).toLowerCase();
        const matched = getPickerCandidates().find((c) =>
          c.sha256Short.toLowerCase().startsWith(suffix),
        );
        if (!matched) {
          throw new HubError({
            code: HUB_ERROR_CODES.PATH_FORBIDDEN,
            message: `未在当前获准范围内找到素材标识（${sanitizeDisplayText(trimmed, 40)}）。`,
            retryable: false,
            possibleCharge: false,
            nextAction: "请先通过 list_authorized_inputs 查询当前范围可用的素材标识。",
          });
        }
        trimmed = matched.authorizedPath;
      } else if (trimmed.startsWith("<authorized>/")) {
        const reqName = trimmed.slice("<authorized>/".length).trim();
        const matches = getPickerCandidates().filter((c) => c.fileName === reqName);
        if (matches.length !== 1) {
          throw new HubError({
            code: HUB_ERROR_CODES.PATH_FORBIDDEN,
            message:
              matches.length > 1
                ? `当前获准范围内存在多个同名文件（${sanitizeDisplayText(reqName, 48)}），请改用唯一 fileId 选取。`
                : `未在当前获准范围内找到素材（${sanitizeDisplayText(reqName, 48)}）。`,
            retryable: false,
            possibleCharge: false,
            nextAction: "请使用 list_authorized_inputs 返回的唯一 fileId（cand_*）。",
          });
        }
        trimmed = matches[0]!.authorizedPath;
      }

      if (UNC_OR_DEVICE_PATH_RE.test(trimmed)) {
        throw new HubError({
          code: HUB_ERROR_CODES.PATH_FORBIDDEN,
          message: "严禁读取 UNC 网络共享或设备路径素材。",
          retryable: false,
          possibleCharge: false,
          nextAction: "请选择本机已批准输入目录内的普通文件。",
        });
      }

      if (trimmed.split(/[\\/]+/).includes("..") || /[\u0000-\u001F\u007F]/.test(trimmed)) {
        throw new HubError({
          code: HUB_ERROR_CODES.PATH_FORBIDDEN,
          message: "所选素材路径包含上级目录穿越或非法字符，已拦截。",
          retryable: false,
          possibleCharge: false,
          nextAction: "请通过来源选择器选取已授权目录内的真实文件。",
        });
      }

      const baseStem = path.basename(trimmed);
      if (WINDOWS_RESERVED_DEVICE_RE.test(baseStem)) {
        throw new HubError({
          code: HUB_ERROR_CODES.PATH_FORBIDDEN,
          message: "拒绝读取 Windows 保留设备名。",
          retryable: false,
          possibleCharge: false,
          nextAction: "请选择普通实体文件。",
        });
      }

      const rawSens = isSensitiveFilePath(trimmed);
      if (rawSens.sensitive) {
        throw new HubError({
          code: HUB_ERROR_CODES.SENSITIVE_ATTACHMENT_BLOCKED,
          message: `所选文件命中敏感保护规则（${rawSens.reason}），严禁读取或上传。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请移除凭据、密钥、Cookie 或 .env 等敏感文件。",
        });
      }

      if (!path.isAbsolute(trimmed)) {
        throw new HubError({
          code: HUB_ERROR_CODES.PATH_FORBIDDEN,
          message: "所选素材必须为已批准输入目录内的完整路径或已授权 fileId。",
          retryable: false,
          possibleCharge: false,
          nextAction: "请使用来源选择器或 list_authorized_inputs 返回的素材标识。",
        });
      }

      let lstat: fs.Stats;
      try {
        lstat = fs.lstatSync(trimmed);
      } catch {
        throw new HubError({
          code: HUB_ERROR_CODES.PATH_FORBIDDEN,
          message: `所选素材文件不存在或不可读（${sanitizeDisplayText(baseStem, 48)}）。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请确认文件存在且位于已批准输入目录中。",
        });
      }

      if (lstat.isSymbolicLink() || !lstat.isFile()) {
        throw new HubError({
          code: HUB_ERROR_CODES.PATH_FORBIDDEN,
          message: "拒绝读取软链接、目录联接（symlink/junction）或非普通文件。",
          retryable: false,
          possibleCharge: false,
          nextAction: "请直接选择普通实体文件。",
        });
      }

      const realFile = fs.realpathSync(trimmed);
      const realSens = isSensitiveFilePath(realFile);
      if (realSens.sensitive) {
        throw new HubError({
          code: HUB_ERROR_CODES.SENSITIVE_ATTACHMENT_BLOCKED,
          message: `所选文件真实路径命中敏感保护规则（${realSens.reason}），已拦截。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请选择非敏感的普通素材文件。",
        });
      }

      const matchingRoot = realRoots.find((r) => isPathInsideRealDir(realFile, r));
      if (!matchingRoot) {
        throw new HubError({
          code: HUB_ERROR_CODES.PATH_FORBIDDEN,
          message: "所选文件不在当前项目与账号获准的输入目录范围内（关联工作区或默认保存目录不自动扩权）。",
          retryable: false,
          possibleCharge: false,
          nextAction: "请在设置中批准输入目录，或使用右栏来源选择器显式添加该文件。",
        });
      }

      assertNoSymlinkAncestorUpToRoot(trimmed, matchingRoot);

      if (seenReal.has(realFile)) continue;
      seenReal.add(realFile);

      const bytes = fs.readFileSync(realFile);
      const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
      const baseName = path.basename(realFile);
      results.push({
        fileId: `sel_${sha256.slice(0, 12)}`,
        fileName: sanitizeDisplayText(baseName, 120),
        sizeBytes: bytes.byteLength,
        mediaKind: classifyInputMediaKind(baseName),
        sha256,
        sourceLabel: realFile.includes(`${path.sep}staged-inputs${path.sep}`)
          ? "本人选取/拖放暂存"
          : "已批准输入目录",
        authorizedPath: realFile,
      });
    }

    return results;
  }

  listAuthorizedInputsForPicker(params: {
    trustedInputRoots: readonly string[];
    mediaFilter?: ScopedTaskSelectedFile["mediaKind"] | "all";
    limit?: number;
  }): AuthorizedInputCandidateView[] {
    const maxItems = Math.max(1, Math.min(80, params.limit ?? 40));
    const items: AuthorizedInputCandidateView[] = [];
    const seenReal = new Set<string>();

    const walkDir = (dirReal: string, sourceLabel: string, depth: number): void => {
      if (items.length >= maxItems || depth > 2) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dirReal, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));

      for (const entry of entries) {
        if (items.length >= maxItems) break;
        if (WINDOWS_RESERVED_DEVICE_RE.test(entry.name)) continue;
        const full = path.join(dirReal, entry.name);
        if (isSensitiveFilePath(full).sensitive) continue;
        let lstat: fs.Stats;
        try {
          lstat = fs.lstatSync(full);
        } catch {
          continue;
        }
        if (lstat.isSymbolicLink()) continue;

        if (lstat.isDirectory()) {
          walkDir(full, sourceLabel, depth + 1);
          continue;
        }
        if (!lstat.isFile()) continue;
        if (lstat.size > 32 * 1024 * 1024) continue;

        let realFile: string;
        try {
          realFile = fs.realpathSync(full);
        } catch {
          continue;
        }
        if (!isPathInsideRealDir(realFile, dirReal) || isSensitiveFilePath(realFile).sensitive) {
          continue;
        }
        if (seenReal.has(realFile)) continue;

        const mediaKind = classifyInputMediaKind(entry.name);
        if (params.mediaFilter && params.mediaFilter !== "all" && mediaKind !== params.mediaFilter) {
          continue;
        }

        let sha256Short = "";
        let previewDataUri: string | null = null;
        try {
          const buf = fs.readFileSync(realFile);
          sha256Short = crypto.createHash("sha256").update(buf).digest("hex").slice(0, 16);
          if (mediaKind === "image") {
            previewDataUri = buildImagePreviewDataUri(path.extname(entry.name).toLowerCase(), buf);
          }
        } catch {
          continue;
        }

        seenReal.add(realFile);
        items.push({
          fileId: `cand_${sha256Short.slice(0, 12)}`,
          fileName: sanitizeDisplayText(entry.name, 120),
          sizeBytes: lstat.size,
          mediaKind,
          sha256Short,
          sourceLabel,
          authorizedPath: realFile,
          previewDataUri,
        });
      }
    };

    for (const root of params.trustedInputRoots) {
      if (!root || !root.trim() || items.length >= maxItems) continue;
      if (UNC_OR_DEVICE_PATH_RE.test(root.trim())) continue;
      try {
        if (!fs.existsSync(root)) continue;
        const st = fs.lstatSync(root);
        if (st.isSymbolicLink() || !st.isDirectory()) continue;
        const realRoot = fs.realpathSync(root);
        if (isSensitiveFilePath(realRoot).sensitive) continue;
        const label = realRoot.includes(`${path.sep}staged-inputs${path.sep}`)
          ? "本人选取/拖放暂存"
          : "已批准输入目录";
        walkDir(realRoot, label, 0);
      } catch {
        // Ignore unreadable root
      }
    }

    return items;
  }

  stageDroppedOrPastedInput(params: {
    dataDir: string;
    projectId: string;
    accountAlias: string;
    fileName: string;
    contentBase64: string;
  }): AuthorizedInputCandidateView {
    const projectId = validateProjectId(params.projectId);
    const rawBaseName = path
      .basename(params.fileName.trim())
      .replace(/[<>:"/\\|?*\u0000-\u001F]/g, "_")
      .replace(/[. ]+$/g, "");
    if (
      !rawBaseName ||
      rawBaseName === "." ||
      rawBaseName === ".." ||
      WINDOWS_RESERVED_DEVICE_RE.test(rawBaseName)
    ) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "待添加的素材文件名无效或命中系统保留设备名。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请选择普通的图片、音视频、文档或脚本文件。",
      });
    }
    const sens = isSensitiveFilePath(rawBaseName);
    if (sens.sensitive) {
      throw new HubError({
        code: HUB_ERROR_CODES.SENSITIVE_ATTACHMENT_BLOCKED,
        message: `拒绝导入敏感文件（${sens.reason}）。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "严禁导入密钥、凭据、Cookie 或 .env 文件。",
      });
    }

    const bytes = Buffer.from(params.contentBase64, "base64");
    if (bytes.byteLength === 0 || bytes.byteLength > 8 * 1024 * 1024) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "拖放或粘贴的单个素材大小须在 1 B 至 8 MiB 之间。",
        retryable: false,
        possibleCharge: false,
        nextAction: "较大文件请将所在目录加入已批准输入目录后直接选取。",
      });
    }

    const acctSeg = computeScopedAccountDirSegment(params.accountAlias);
    const targetDir = path.join(params.dataDir, "staged-inputs", projectId, acctSeg);
    fs.mkdirSync(targetDir, { recursive: true });

    const ext = path.extname(rawBaseName);
    const stem = path.basename(rawBaseName, ext) || "asset";
    let finalPath = path.join(targetDir, `${stem}${ext}`);
    let version = 2;
    while (fs.existsSync(finalPath)) {
      finalPath = path.join(targetDir, `${stem}-v${version}${ext}`);
      version += 1;
    }

    const partPath = `${finalPath}.${crypto.randomBytes(4).toString("hex")}.part`;
    try {
      fs.writeFileSync(partPath, bytes);
      fs.renameSync(partPath, finalPath);
    } catch (err) {
      try {
        if (fs.existsSync(partPath)) fs.unlinkSync(partPath);
      } catch {
        // Ignore cleanup failure
      }
      throw err;
    }

    const realFinal = fs.realpathSync(finalPath);
    const sha256Short = crypto.createHash("sha256").update(bytes).digest("hex").slice(0, 16);
    const mediaKind = classifyInputMediaKind(finalPath);
    const previewDataUri =
      mediaKind === "image" ? buildImagePreviewDataUri(ext.toLowerCase(), bytes) : null;

    return {
      fileId: `cand_${sha256Short.slice(0, 12)}`,
      fileName: sanitizeDisplayText(path.basename(realFinal), 120),
      sizeBytes: bytes.byteLength,
      mediaKind,
      sha256Short,
      sourceLabel: "本人选取/拖放暂存",
      authorizedPath: realFinal,
      previewDataUri,
    };
  }

  saveDraft(input: SaveScopedTaskDraftInput): ScopedTaskView {
    const projectId = validateProjectId(input.projectId);
    const accountAlias = normalizeAccountScopeKey(input.accountAlias);
    if (isPaidChannelForbidden(input.channel)) {
      throw new HubError({
        code: HUB_ERROR_CODES.POLICY_CONFLICT,
        message: `渠道「${sanitizeDisplayText(input.channel, 48)}」属于禁止使用的开发者付费 API 渠道。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请使用平台受控会员网页、Colab 或 Flow 渠道。",
      });
    }

    const selectedFiles = this.resolveValidatedSelectedFiles(
      input.selectedFilePaths,
      input.trustedInputRoots,
    );
    const action = input.action ?? defaultActionForPlatform(input.platform, input.toolId);
    const wsFp = normalizeWorkspaceFingerprint(input.workspaceFingerprint);
    const nowIso = this.clock().toISOString();
    const promptText = sanitizeMultilineText(input.promptText, 8000);
    const paramsJson = JSON.stringify(input.params ?? {});
    const filesJson = JSON.stringify(selectedFiles);

    return this.db.runInTransaction((conn) => {
      ensureScopedTaskLedgerSchema(conn);
      const taskId = input.taskId?.trim() || `stask_${crypto.randomBytes(8).toString("hex")}`;
      const existing = conn
        .prepare("SELECT * FROM hub_scoped_tasks WHERE task_id = ?")
        .get(taskId) as StoredScopedTaskRow | undefined;

      if (existing) {
        if (existing.project_id !== projectId) {
          throw new HubError({
            code: HUB_ERROR_CODES.PROJECT_NOT_FOUND,
            message: "无权跨工作区修改其他项目的任务草稿。",
            retryable: false,
            possibleCharge: false,
            nextAction: "请先切换到该草稿所属工作区。",
          });
        }
        if (existing.account_alias !== accountAlias) {
          throw new HubError({
            code: HUB_ERROR_CODES.ACCOUNT_MISMATCH,
            message: "无权跨账号修改其他账号的任务草稿。",
            retryable: false,
            possibleCharge: false,
            nextAction: "切号后草稿严格隔离，请在当前账号新建草稿。",
          });
        }
        if (existing.channel === CHECK_CHANNEL || existing.status === "running" || existing.status === "reconciling") {
          throw new HubError({
            code: HUB_ERROR_CODES.POLICY_CONFLICT,
            message: "该任务正在执行或等待核对原结果，请勿直接覆盖原任务记录。",
            retryable: false,
            possibleCharge: existing.status === "reconciling",
            nextAction: "请先等待完成、停止任务或核对原结果。",
          });
        }
        if (existing.status === "succeeded") {
          throw new HubError({
            code: HUB_ERROR_CODES.POLICY_CONFLICT,
            message: "该任务已完成并结算，不可原地覆盖为草稿。",
            retryable: false,
            possibleCharge: false,
            nextAction: "请基于原结果新建草稿，保留已完成任务账本与回执记录。",
          });
        }
        if (input.callerRole === "agent" && existing.shared_with_agent !== 1) {
          throw new HubError({
            code: HUB_ERROR_CODES.DRAFT_NOT_FOUND,
            message: "未共享的私有草稿不允许 Agent 读取或编辑。",
            retryable: false,
            possibleCharge: false,
            nextAction: "请先由本人在右侧栏显式勾选共享给 Agent。",
          });
        }

        // Release any queued budget reservation before reverting a queued task back to draft!
        if (existing.status === "queued" && existing.budget_reservation_id) {
          this.directBudget.releaseReservationInTx(
            conn,
            existing.budget_reservation_id,
            `draft_edited_while_queued:${taskId}`,
          );
        }

        const nextDraftVersion = Number(existing.draft_version) + 1;
        conn
          .prepare(
            `UPDATE hub_scoped_tasks
             SET workspace_fingerprint = ?, session_id = ?, platform = ?, tool_id = ?,
                 plan_action = ?, channel = ?, model_id = ?, draft_version = ?,
                 receipt_nonce = NULL, request_key = NULL, payload_fingerprint = NULL,
                 grant_id = NULL, budget_reservation_id = NULL, reserved_minor = 0,
                 status = 'draft', shared_with_agent = ?,
                 prompt_text = ?, params_json = ?, selected_files_json = ?,
                 error_code = NULL, error_message = NULL, expires_at = NULL, updated_at = ?
             WHERE task_id = ?`,
          )
          .run(
            wsFp,
            sanitizeDisplayText(input.sessionId, 64) || "session_primary",
            input.platform,
            sanitizeDisplayText(input.toolId, 48),
            action,
            sanitizeDisplayText(input.channel, 48),
            sanitizeDisplayText(input.modelId, 64),
            nextDraftVersion,
            input.sharedWithAgent !== undefined
              ? input.sharedWithAgent
                ? 1
                : 0
              : existing.shared_with_agent,
            promptText,
            paramsJson,
            filesJson,
            nowIso,
            taskId,
          );
      } else {
        conn
          .prepare(
            `INSERT INTO hub_scoped_tasks (
              task_id, project_id, workspace_fingerprint, account_alias, session_id,
              platform, tool_id, plan_action, channel, model_id, draft_version, attempt_seq,
              receipt_nonce, request_key, payload_fingerprint, status, shared_with_agent,
              prompt_text, params_json, selected_files_json, caller_role, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, NULL, NULL, NULL, 'draft', ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            taskId,
            projectId,
            wsFp,
            accountAlias,
            sanitizeDisplayText(input.sessionId, 64) || "session_primary",
            input.platform,
            sanitizeDisplayText(input.toolId, 48),
            action,
            sanitizeDisplayText(input.channel, 48),
            sanitizeDisplayText(input.modelId, 64),
            input.sharedWithAgent ? 1 : 0,
            promptText,
            paramsJson,
            filesJson,
            input.callerRole,
            nowIso,
            nowIso,
          );
      }

      this.db.bumpStateVersionInTx();
      const updated = conn
        .prepare("SELECT * FROM hub_scoped_tasks WHERE task_id = ?")
        .get(taskId) as unknown as StoredScopedTaskRow;
      return mapTaskRow(updated, { includeAuthorizedPaths: input.callerRole === "panel" });
    });
  }

  private resolveEffectiveFilesForTask(
    explicitFilePaths: readonly string[] | undefined,
    existingRow: StoredScopedTaskRow | undefined,
    trustedInputRoots: readonly string[],
  ): ScopedTaskSelectedFile[] {
    if (explicitFilePaths !== undefined) {
      return this.resolveValidatedSelectedFiles(explicitFilePaths, trustedInputRoots);
    }
    if (!existingRow) {
      return [];
    }
    const stored = parseStoredRawSelectedPaths(existingRow.selected_files_json);
    if (!stored.hasEntries) {
      return [];
    }
    if (stored.paths.length === 0) {
      throw new HubError({
        code: HUB_ERROR_CODES.PATH_FORBIDDEN,
        message: "原草稿关联的素材缺少有效授权路径，无法续派。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请重新在来源选择器中确认要提交的素材文件。",
      });
    }
    // Always re-verify inherited draft files against current trustedInputRoots!
    return this.resolveValidatedSelectedFiles(stored.paths, trustedInputRoots);
  }

  previewOrDispatch(input: DispatchScopedTaskInput): DispatchScopedTaskResult {
    const projectId = validateProjectId(input.projectId);
    const accountAlias = normalizeAccountScopeKey(input.accountAlias);
    const requestKey = input.requestKey.trim();
    if (!requestKey) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "派发任务必须提供非空 requestKey 以保障幂等防重。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请传入稳定的任务请求键 requestKey。",
      });
    }

    if (isPaidChannelForbidden(input.channel)) {
      throw new HubError({
        code: HUB_ERROR_CODES.BILLING_RISK_BLOCKED,
        message: `已拦截付费 API 渠道「${sanitizeDisplayText(input.channel, 48)}」，预估与拒绝期间外部提交为 0。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请切换回受控会员网页、Colab 或 Flow 渠道。",
      });
    }

    const action = input.action ?? defaultActionForPlatform(input.platform, input.toolId);
    const wsFp = normalizeWorkspaceFingerprint(input.workspaceFingerprint);
    const now = this.clock();
    const nowIso = now.toISOString();

    const policy = this.policyEngine.getStoredPolicyState(projectId, now);
    if (!policy || policy.policyVersion <= 0 || policy.revokedAt !== null) {
      throw new HubError({
        code: HUB_ERROR_CODES.AUTH_REQUIRED,
        message: "当前范围尚未批准有效策略或授权已被撤销，外部提交次数为 0。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请先在右侧栏「设置 → 预算与授权」确认授权。",
      });
    }
    if (policy.accountAlias && normalizeAccountScopeKey(policy.accountAlias) !== accountAlias) {
      throw new HubError({
        code: HUB_ERROR_CODES.ACCOUNT_MISMATCH,
        message: `请求账号（${accountAlias}）与当前授权绑定账号（${policy.accountAlias}）不一致，已拦截。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "切换账号后不可沿用旧账号授权，请重新确认当前账号策略。",
      });
    }
    if (!policy.allowedPlatforms.includes(input.platform) || !policy.allowedActions.includes(action)) {
      throw new HubError({
        code: HUB_ERROR_CODES.AUTH_REQUIRED,
        message: `当前策略未允许执行 ${input.platform} / ${action}，外部提交次数为 0。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请在右侧栏批准包含该平台与动作的授权策略。",
      });
    }

    // Zero-spend preview barrier (`quoteOnly === true`): verify existing task ownership, inherited files, grant & shared budget read-only with ZERO DB mutations!
    if (input.quoteOnly) {
      ensureScopedTaskLedgerSchema(this.db);
      const preRow = input.taskId?.trim()
        ? (this.db
            .getConnection()
            .prepare("SELECT * FROM hub_scoped_tasks WHERE task_id = ?")
            .get(input.taskId.trim()) as StoredScopedTaskRow | undefined)
        : undefined;
      if (preRow) {
        if (preRow.project_id !== projectId) {
          throw new HubError({
            code: HUB_ERROR_CODES.PROJECT_NOT_FOUND,
            message: "无权跨项目预估其他工作区的任务。",
            retryable: false,
            possibleCharge: false,
            nextAction: "请先切换到该任务所属工作区。",
          });
        }
        if (preRow.account_alias !== accountAlias) {
          throw new HubError({
            code: HUB_ERROR_CODES.ACCOUNT_MISMATCH,
            message: "无权跨账号预估其他账号的任务。",
            retryable: false,
            possibleCharge: false,
            nextAction: "请核对当前账号。",
          });
        }
      }

      const previewFiles = this.resolveEffectiveFilesForTask(
        input.selectedFilePaths,
        preRow,
        input.trustedInputRoots,
      );

      if (input.grantId && this.grantManager) {
        const grantCheck = this.grantManager.verifyGrantForSubmission({
          projectId,
          grantId: input.grantId,
          accountAlias,
          workspaceFingerprint: wsFp ?? undefined,
          platform: input.platform,
          action,
          channel: input.channel,
          filePaths: previewFiles.map((f) => f.authorizedPath ?? f.fileName),
          estimatedCostMinor: input.budgetUnit?.requiredMinor ?? 0,
          now,
        });
        if (!grantCheck.ok) {
          throw new HubError({
            code: grantCheck.hubErrorCode,
            message: grantCheck.reason,
            retryable: false,
            possibleCharge: false,
            nextAction: grantCheck.nextAction,
          });
        }
      }

      if (input.budgetUnit && input.budgetUnit.requiredMinor > 0) {
        const avail = this.directBudget.checkAvailability({
          projectId,
          units: [input.budgetUnit],
          now,
        });
        if (!avail.ok) {
          throw new HubError({
            code: avail.code,
            message: avail.message,
            retryable: false,
            possibleCharge: false,
            nextAction: avail.nextAction,
          });
        }
      }

      return {
        quoteOnly: true,
        deduplicated: false,
        canDispatch: true,
        externalSubmitAllowed: false,
        task: null,
        receiptNonce: null,
      };
    }

    return this.db.runInTransaction((conn) => {
      ensureScopedTaskLedgerSchema(conn);

      if (isProjectDispatchPaused(conn, projectId)) {
        throw new HubError({
          code: HUB_ERROR_CODES.POLICY_CONFLICT, message: "项目已暂停派发，未创建新请求。",
          retryable: false, possibleCharge: false, nextAction: "请先核对在途任务并恢复项目派发。",
        });
      }
      let existingRow: StoredScopedTaskRow | undefined;
      if (input.taskId?.trim()) {
        existingRow = conn
          .prepare("SELECT * FROM hub_scoped_tasks WHERE task_id = ?")
          .get(input.taskId.trim()) as StoredScopedTaskRow | undefined;
        if (existingRow) {
          if (existingRow.status === "draft" && input.callerRole === "agent" && existingRow.shared_with_agent !== 1) {
            throw new HubError({
              code: HUB_ERROR_CODES.DRAFT_NOT_FOUND,
              message: "未共享的草稿不能被 Agent 派发。",
              retryable: false, possibleCharge: false, nextAction: "请先显式共享草稿。",
            });
          }
          if (existingRow.project_id !== projectId) {
            throw new HubError({
              code: HUB_ERROR_CODES.PROJECT_NOT_FOUND,
              message: "无权跨项目派发其他工作区的任务。",
              retryable: false,
              possibleCharge: false,
              nextAction: "请先切换到该任务所属工作区。",
            });
          }
          if (existingRow.account_alias !== accountAlias) {
            throw new HubError({
              code: HUB_ERROR_CODES.ACCOUNT_MISMATCH,
              message: "无权跨账号派发上一账号的任务。",
              retryable: false,
              possibleCharge: false,
              nextAction: "请切回原账号或在当前账号新建任务。",
            });
          }
          if (existingRow.status === "succeeded") {
            throw new HubError({
              code: HUB_ERROR_CODES.POLICY_CONFLICT,
              message: "该任务已完成并结算，禁止原地覆盖重投。",
              retryable: false,
              possibleCharge: false,
              nextAction: "请新建任务以避免覆盖已完成回执记录。",
            });
          }
        }
      }

      const selectedFiles = this.resolveEffectiveFilesForTask(
        input.selectedFilePaths,
        existingRow,
        input.trustedInputRoots,
      );
      const effectivePrompt =
        input.promptText !== undefined
          ? sanitizeMultilineText(input.promptText, 8000)
          : (existingRow?.prompt_text ?? "");
      const effectiveParamsJson = input.params
        ? JSON.stringify(input.params)
        : (existingRow?.params_json ?? "{}");
      const filesJson = JSON.stringify(selectedFiles);

      const payloadFingerprint = crypto
        .createHash("sha256")
        .update(
          JSON.stringify({
            projectId,
            accountAlias,
            platform: input.platform,
            toolId: input.toolId,
            action,
            channel: input.channel,
            modelId: input.modelId,
            promptText: effectivePrompt,
            paramsJson: effectiveParamsJson,
            fileHashes: selectedFiles.map((f) => f.sha256),
            requiredMinor: input.budgetUnit?.requiredMinor ?? 0,
          }),
        )
        .digest("hex");

      // 1. Idempotency deduplication by (project_id, account_alias, request_key)
      const byReqKey = conn
        .prepare(
          `SELECT * FROM hub_scoped_tasks
           WHERE project_id = ? AND account_alias = ? AND request_key = ?`,
        )
        .get(projectId, accountAlias, requestKey) as StoredScopedTaskRow | undefined;

      if (byReqKey) {
        if (byReqKey.payload_fingerprint !== payloadFingerprint) {
          throw new HubError({
            code: HUB_ERROR_CODES.IDEMPOTENCY_CONFLICT,
            message: `检测到相同 requestKey（${sanitizeDisplayText(requestKey, 48)}）但任务参数不一致，已阻止重复扣费。`,
            retryable: false,
            possibleCharge: false,
            nextAction: "若发起新任务请使用新的 requestKey；若继续原任务请保持参数一致。",
          });
        }
        return {
          quoteOnly: false,
          deduplicated: true,
          canDispatch: false,
          externalSubmitAllowed: false,
          task: mapTaskRow(byReqKey, { includeAuthorizedPaths: input.callerRole === "panel" }),
          receiptNonce: null,
        };
      }

      if (input.channel === CHECK_CHANNEL) {
        const pending = conn.prepare(`SELECT * FROM hub_scoped_tasks
          WHERE project_id = ? AND account_alias = ? AND channel = ?
          AND status IN ('running','reconciling','queued') LIMIT 1`)
          .get(projectId, accountAlias, CHECK_CHANNEL) as StoredScopedTaskRow | undefined;
        if (pending) return {
          quoteOnly: false, deduplicated: true, canDispatch: false, externalSubmitAllowed: false,
          task: mapTaskRow(pending), receiptNonce: null,
        };
      }

      // 2. Block blind retry when reconciling or already active!
      if (existingRow) {
        if (existingRow.status === "reconciling") {
          throw new HubError({
            code: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
            message: "原任务提交状态尚未明朗（等待核对），禁止盲目重新生成以免重复扣费。",
            retryable: false,
            possibleCharge: true,
            nextAction: "请先执行核对原任务；仅在确认未提交后才允许重试。",
          });
        }
        if (existingRow.status === "running" || existingRow.status === "queued") {
          return {
            quoteOnly: false,
            deduplicated: true,
            canDispatch: false,
            externalSubmitAllowed: false,
            task: mapTaskRow(existingRow, { includeAuthorizedPaths: input.callerRole === "panel" }),
            receiptNonce: null,
          };
        }
      }

      // 3. Optional AuthorizationGrantManager atomic consumption (checking effectiveSelectedFiles!)
      if (input.grantId && this.grantManager) {
        const consumed = this.grantManager.consumeGrantInTx(conn, {
          projectId,
          grantId: input.grantId,
          requestKey,
          payloadFingerprint,
          callerRole: input.callerRole,
          accountAlias,
          workspaceFingerprint: wsFp ?? undefined,
          platform: input.platform,
          action,
          channel: input.channel,
          filePaths: selectedFiles.map((f) => f.authorizedPath ?? f.fileName),
          estimatedCostMinor: input.budgetUnit?.requiredMinor ?? 0,
          now,
        });
        if (!consumed.ok) {
          throw new HubError({
            code: consumed.hubErrorCode,
            message: consumed.reason,
            retryable: false,
            possibleCharge: false,
            nextAction: consumed.nextAction,
          });
        }
      }

      // 4. Shared DirectBudgetCoordinator reservation in the same transaction
      let reservationId: string | null = null;
      let reservedMinor = 0;
      if (input.budgetUnit && input.budgetUnit.requiredMinor > 0) {
        const resOutcome = this.directBudget.reserveInTx(conn, {
          projectId,
          actionSource: `scoped_task:${input.platform}:${input.toolId}`,
          requestKey,
          units: [input.budgetUnit],
          now,
        });
        if (!resOutcome.ok) {
          throw new HubError({
            code: resOutcome.code,
            message: resOutcome.message,
            retryable: false,
            possibleCharge: false,
            nextAction: resOutcome.nextAction,
          });
        }
        reservationId = resOutcome.reservationId;
        reservedMinor = Math.ceil(input.budgetUnit.requiredMinor);
      }

      const taskId =
        existingRow?.task_id ?? input.taskId?.trim() ?? `stask_${crypto.randomBytes(8).toString("hex")}`;
      const draftVersion = existingRow ? Number(existingRow.draft_version) : 1;
      const attemptSeq = (existingRow ? Number(existingRow.attempt_seq) : 0) + 1;
      const receiptNonce = `rcpt_${crypto.randomBytes(16).toString("hex")}`;
      const ttlMs = Math.max(50, Math.min(3_600_000, input.ttlMs ?? 300_000));
      const expiresAt = new Date(now.getTime() + ttlMs).toISOString();
      const targetStatus: ScopedTaskStatus = input.initialDispatchStatus ?? "running";

      if (existingRow) {
        conn
          .prepare(
            `UPDATE hub_scoped_tasks
             SET workspace_fingerprint = ?, session_id = ?, platform = ?, tool_id = ?,
                 plan_action = ?, channel = ?, model_id = ?, attempt_seq = ?,
                 receipt_nonce = ?, request_key = ?, payload_fingerprint = ?,
                 status = ?, prompt_text = ?, params_json = ?, selected_files_json = ?,
                 grant_id = ?, policy_version = ?, budget_reservation_id = ?,
                 budget_unit_key = ?, budget_unit_scale = ?, budget_unit_label = ?,
                 reserved_minor = ?, settled_minor = 0, error_code = NULL,
                 error_message = NULL, expires_at = ?, caller_role = ?, updated_at = ?
             WHERE task_id = ?`,
          )
          .run(
            wsFp,
            sanitizeDisplayText(input.sessionId, 64) || "session_primary",
            input.platform,
            sanitizeDisplayText(input.toolId, 48),
            action,
            sanitizeDisplayText(input.channel, 48),
            sanitizeDisplayText(input.modelId, 64),
            attemptSeq,
            receiptNonce,
            requestKey,
            payloadFingerprint,
            targetStatus,
            effectivePrompt,
            effectiveParamsJson,
            filesJson,
            input.grantId ?? null,
            policy.policyVersion,
            reservationId,
            input.budgetUnit?.unitKey ?? null,
            input.budgetUnit?.scale ?? 1,
            input.budgetUnit?.unitLabel ?? null,
            reservedMinor,
            expiresAt,
            input.callerRole,
            nowIso,
            taskId,
          );
      } else {
        conn
          .prepare(
            `INSERT INTO hub_scoped_tasks (
              task_id, project_id, workspace_fingerprint, account_alias, session_id,
              platform, tool_id, plan_action, channel, model_id, draft_version, attempt_seq,
              receipt_nonce, request_key, payload_fingerprint, status, shared_with_agent,
              prompt_text, params_json, selected_files_json, grant_id, policy_version,
              budget_reservation_id, budget_unit_key, budget_unit_scale, budget_unit_label,
              reserved_minor, settled_minor, host_model_calls_used, expires_at,
              caller_role, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?)`,
          )
          .run(
            taskId,
            projectId,
            wsFp,
            accountAlias,
            sanitizeDisplayText(input.sessionId, 64) || "session_primary",
            input.platform,
            sanitizeDisplayText(input.toolId, 48),
            action,
            sanitizeDisplayText(input.channel, 48),
            sanitizeDisplayText(input.modelId, 64),
            draftVersion,
            attemptSeq,
            receiptNonce,
            requestKey,
            payloadFingerprint,
            targetStatus,
            input.sharedWithAgent ? 1 : 0,
            effectivePrompt,
            effectiveParamsJson,
            filesJson,
            input.grantId ?? null,
            policy.policyVersion,
            reservationId,
            input.budgetUnit?.unitKey ?? null,
            input.budgetUnit?.scale ?? 1,
            input.budgetUnit?.unitLabel ?? null,
            reservedMinor,
            expiresAt,
            input.callerRole,
            nowIso,
            nowIso,
          );
      }

      this.db.bumpStateVersionInTx();
      const row = conn
        .prepare("SELECT * FROM hub_scoped_tasks WHERE task_id = ?")
        .get(taskId) as unknown as StoredScopedTaskRow;
      return {
        quoteOnly: false,
        deduplicated: false,
        canDispatch: true,
        externalSubmitAllowed: true,
        task: mapTaskRow(row, { includeAuthorizedPaths: input.callerRole === "panel" }),
        receiptNonce,
      };
    });
  }

  promoteQueuedToRunning(params: {
    taskId: string;
    projectId: string;
    accountAlias: string;
    callerRole?: "panel" | "agent";
  }): ScopedTaskView {
    const projectId = validateProjectId(params.projectId);
    const accountAlias = normalizeAccountScopeKey(params.accountAlias);
    const includeAuth = params.callerRole === "panel";
    const now = this.clock();
    const nowIso = now.toISOString();

    const txOutcome = this.db.runInTransaction(
      (conn): { revoked: true } | { revoked: false; view: ScopedTaskView } => {
        ensureScopedTaskLedgerSchema(conn);
        const row = conn
          .prepare("SELECT * FROM hub_scoped_tasks WHERE task_id = ?")
          .get(params.taskId.trim()) as StoredScopedTaskRow | undefined;
        if (!row || row.project_id !== projectId) {
          throw new HubError({
            code: HUB_ERROR_CODES.PROJECT_NOT_FOUND,
            message: "未找到属于当前项目的排队任务。",
            retryable: false,
            possibleCharge: false,
            nextAction: "请核对任务编号与当前工作区。",
          });
        }
        if (row.account_alias !== accountAlias) {
          throw new HubError({
            code: HUB_ERROR_CODES.ACCOUNT_MISMATCH,
            message: "账号不匹配，禁止跨账号启动排队任务。",
            retryable: false,
            possibleCharge: false,
            nextAction: "请核对当前账号范围。",
          });
        }
        if (row.status !== "queued") {
          throw new HubError({
            code: HUB_ERROR_CODES.STALE_COMMAND,
            message: `任务当前状态为「${SCOPED_TASK_STATUS_LABELS[row.status]}」，无法作为排队任务启动。`,
            retryable: false,
            possibleCharge: false,
            nextAction: "请刷新查看最新任务状态。",
          });
        }

        const policy = this.policyEngine.getStoredPolicyState(projectId, now);
        const actionDisallowed =
          !policy ||
          !policy.allowedPlatforms.includes(row.platform) ||
          !policy.allowedActions.includes(row.plan_action);
        let grantRevokedOrExpired = false;
        if (row.grant_id) {
          const grantRow = conn
            .prepare(
              "SELECT status, expires_at FROM authorization_grants WHERE grant_id = ? AND project_id = ?",
            )
            .get(row.grant_id, projectId) as { status: string; expires_at: string } | undefined;
          if (
            !grantRow ||
            grantRow.status === "revoked" ||
            grantRow.status === "expired" ||
            Date.parse(grantRow.expires_at) <= now.getTime()
          ) {
            grantRevokedOrExpired = true;
          }
        }
        if (
          !policy ||
          policy.policyVersion <= 0 ||
          policy.revokedAt !== null ||
          actionDisallowed ||
          grantRevokedOrExpired
        ) {
          if (row.budget_reservation_id) {
            this.directBudget.releaseReservationInTx(
              conn,
              row.budget_reservation_id,
              "revoked_before_run",
            );
          }
          conn
            .prepare(
              `UPDATE hub_scoped_tasks
               SET status = 'failed', receipt_nonce = NULL, request_key = NULL,
                   payload_fingerprint = NULL, budget_reservation_id = NULL, reserved_minor = 0,
                   error_code = ?, error_message = ?, updated_at = ?
               WHERE task_id = ?`,
            )
            .run(
              HUB_ERROR_CODES.AUTH_REQUIRED,
              "排队期间授权已被撤销，已阻止提交并退回预留额度。",
              nowIso,
              row.task_id,
            );
          this.db.bumpStateVersionInTx();
          return { revoked: true };
        }

        conn
          .prepare("UPDATE hub_scoped_tasks SET status = 'running', updated_at = ? WHERE task_id = ?")
          .run(nowIso, row.task_id);
        this.db.bumpStateVersionInTx();
        const updated = conn
          .prepare("SELECT * FROM hub_scoped_tasks WHERE task_id = ?")
          .get(row.task_id) as unknown as StoredScopedTaskRow;
        return { revoked: false, view: mapTaskRow(updated, { includeAuthorizedPaths: includeAuth }) };
      },
    );

    if (txOutcome.revoked) {
      throw new HubError({
        code: HUB_ERROR_CODES.AUTH_REQUIRED,
        message: "授权已被撤销，排队任务已立即停止并退回预留额度（外部提交为 0）。",
        retryable: false,
        possibleCharge: false,
        nextAction: "如需继续请重新确认授权。",
      });
    }
    return txOutcome.view;
  }

  commitReceipt(input: CommitScopedTaskReceiptInput): ScopedTaskView {
    const projectId = validateProjectId(input.projectId);
    const accountAlias = normalizeAccountScopeKey(input.accountAlias);
    const includeAuth = input.callerRole === "panel";
    const trimmedTaskId = input.taskId.trim();
    const incomingNonce = input.receiptNonce.trim();

    if (!trimmedTaskId || !incomingNonce) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "回写任务结果必须同时提供有效的 taskId 与绑定回执令牌。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请仅回传当前在途任务分配的绑定令牌。",
      });
    }
    if (input.channel && isPaidChannelForbidden(input.channel)) {
      throw new HubError({
        code: HUB_ERROR_CODES.BILLING_RISK_BLOCKED,
        message: "回执检测到付费 API 渠道标记，已拒绝写入。",
        retryable: false,
        possibleCharge: false,
        nextAction: "严禁用开发者付费 API 结果冒充会员渠道回执。",
      });
    }

    const validArtifactPath = sanitizeStoredArtifactPath(input.resultArtifactPath);
    const now = this.clock();
    const nowIso = now.toISOString();

    const txOutcome = this.db.runInTransaction(
      (conn): { expiredTransitioned: true } | { expiredTransitioned: false; view: ScopedTaskView } => {
        ensureScopedTaskLedgerSchema(conn);
        const row = conn
          .prepare("SELECT * FROM hub_scoped_tasks WHERE task_id = ?")
          .get(trimmedTaskId) as StoredScopedTaskRow | undefined;

        if (!row) {
          throw new HubError({
            code: HUB_ERROR_CODES.JOB_NOT_FOUND,
            message: `未找到匹配的任务编号（${sanitizeDisplayText(trimmedTaskId, 48)}），错号回执已拒绝写回。`,
            retryable: false,
            possibleCharge: false,
            nextAction: "请核对原任务编号，切勿跨任务写入结果。",
          });
        }
        if (row.project_id !== projectId) {
          throw new HubError({
            code: HUB_ERROR_CODES.PROJECT_NOT_FOUND,
            message: "回执工作区与任务归属不一致，拒绝跨项目写回。",
            retryable: false,
            possibleCharge: false,
            nextAction: "请确认任务所属工作区。",
          });
        }
        if (row.account_alias !== accountAlias) {
          throw new HubError({
            code: HUB_ERROR_CODES.ACCOUNT_MISMATCH,
            message: "回执账号与任务绑定账号不一致，拒绝跨账号写回。",
            retryable: false,
            possibleCharge: false,
            nextAction: "切号后迟到的旧账号结果不会覆盖当前账号状态。",
          });
        }

        const dupReceipt = conn
          .prepare("SELECT receipt_id FROM hub_scoped_task_receipts WHERE task_id = ? AND attempt_seq = ?")
          .get(row.task_id, row.attempt_seq) as { receipt_id: string } | undefined;
        if (dupReceipt || row.status === "succeeded") {
          throw new HubError({
            code: HUB_ERROR_CODES.IDEMPOTENCY_CONFLICT,
            message: "该任务本轮回执已持久化，重复回执已拒绝（零重复结算、零覆盖）。",
            retryable: false,
            possibleCharge: false,
            nextAction: "无需重复提交回执，可直接读取已保存结果。",
          });
        }

        if (
          input.expectedDraftVersion !== undefined &&
          input.expectedDraftVersion !== Number(row.draft_version)
        ) {
          throw new HubError({
            code: HUB_ERROR_CODES.STALE_COMMAND,
            message: "草稿版本已更新，旧版本的迟到响应已丢弃。",
            retryable: false,
            possibleCharge: false,
            nextAction: "请以最新草稿版本为准。",
          });
        }
        if (
          input.expectedAttemptSeq !== undefined &&
          input.expectedAttemptSeq !== Number(row.attempt_seq)
        ) {
          throw new HubError({
            code: HUB_ERROR_CODES.STALE_COMMAND,
            message: "执行轮次已变更，旧轮次迟到回执已拒绝覆盖。",
            retryable: false,
            possibleCharge: false,
            nextAction: "请读取最新任务状态。",
          });
        }

        if (!row.receipt_nonce || !timingSafeMatch(row.receipt_nonce, incomingNonce)) {
          throw new HubError({
            code: HUB_ERROR_CODES.PERMIT_INVALID,
            message: "回执绑定令牌无效或因任务停止/编辑已失效，拒绝迟到或伪造写回。",
            retryable: false,
            possibleCharge: false,
            nextAction: "已停止或已改动的任务不接受旧回执覆盖。",
          });
        }

        if (row.status !== "running" && row.status !== "queued") {
          throw new HubError({
            code: HUB_ERROR_CODES.STALE_COMMAND,
            message: `任务当前状态为「${SCOPED_TASK_STATUS_LABELS[row.status]}」，不接受普通在途回执覆盖。`,
            retryable: false,
            possibleCharge: false,
            nextAction: "若任务处于等待核对状态，请走对账恢复流程。",
          });
        }

        // M3: If TTL expired, atomically transition task to `reconciling` and hold reservation in `pending_reconcile` BEFORE returning!
        if (row.expires_at && Date.parse(row.expires_at) < now.getTime()) {
          if (row.budget_reservation_id) {
            conn
              .prepare(
                `UPDATE direct_budget_reservations
                 SET status = 'pending_reconcile', settlement_note = 'receipt_ttl_expired', updated_at = ?
                 WHERE reservation_id = ? AND status = 'reserved'`,
              )
              .run(nowIso, row.budget_reservation_id);
          }
          conn
            .prepare(
              `UPDATE hub_scoped_tasks
               SET status = 'reconciling', receipt_nonce = NULL,
                   error_code = ?, error_message = ?, updated_at = ?
               WHERE task_id = ?`,
            )
            .run(
              HUB_ERROR_CODES.STALE_COMMAND,
              "回执超过任务绑定有效期，已转入等待核对并锁定在途预留。",
              nowIso,
              row.task_id,
            );
          this.db.bumpStateVersionInTx();
          return { expiredTransitioned: true };
        }

        const settledMinor =
          input.settledMinor !== undefined && Number.isFinite(input.settledMinor)
            ? Math.max(0, Math.ceil(input.settledMinor))
            : Number(row.reserved_minor);

        const receiptId = `rcptrow_${crypto.randomBytes(8).toString("hex")}`;
        conn
          .prepare(
            `INSERT INTO hub_scoped_task_receipts (
              receipt_id, task_id, attempt_seq, draft_version, external_request_ref,
              result_sha256, settled_minor, recorded_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            receiptId,
            row.task_id,
            row.attempt_seq,
            row.draft_version,
            input.externalRequestRef ? sanitizeDisplayText(input.externalRequestRef, 128) : null,
            input.resultSha256 ? sanitizeDisplayText(input.resultSha256, 128) : null,
            settledMinor,
            nowIso,
          );

        if (row.budget_reservation_id && row.budget_unit_key) {
          this.directBudget.settleReservationInTx(
            conn,
            row.budget_reservation_id,
            { [row.budget_unit_key]: settledMinor },
            `settled_task:${row.task_id}`,
          );
        }

        const nextHostCalls =
          Number(row.host_model_calls_used) +
          Math.max(0, Math.trunc(input.hostModelCallsDelta ?? 0));
        conn
          .prepare(
            `UPDATE hub_scoped_tasks
             SET status = 'succeeded', receipt_nonce = NULL, settled_minor = ?,
                 host_model_calls_used = ?, external_request_ref = COALESCE(?, external_request_ref),
                 result_text = ?, result_artifact_path = ?, result_sha256 = ?,
                 error_code = NULL, error_message = NULL, updated_at = ?
             WHERE task_id = ?`,
          )
          .run(
            settledMinor,
            nextHostCalls,
            input.externalRequestRef ? sanitizeDisplayText(input.externalRequestRef, 128) : null,
            input.resultText !== undefined ? sanitizeMultilineText(input.resultText, 24000) : null,
            validArtifactPath,
            input.resultSha256 ? sanitizeDisplayText(input.resultSha256, 128) : null,
            nowIso,
            row.task_id,
          );

        this.db.bumpStateVersionInTx();
        const updated = conn
          .prepare("SELECT * FROM hub_scoped_tasks WHERE task_id = ?")
          .get(row.task_id) as unknown as StoredScopedTaskRow;
        return {
          expiredTransitioned: false,
          view: mapTaskRow(updated, { includeAuthorizedPaths: includeAuth }),
        };
      },
    );

    if (txOutcome.expiredTransitioned) {
      throw new HubError({
        code: HUB_ERROR_CODES.STALE_COMMAND,
        message: "回执已超过任务绑定有效期，拒绝过期迟到覆盖（任务已转入等待核对）。",
        retryable: false,
        possibleCharge: true,
        nextAction: "请先通过任务核对（reconcile）找回原记录，切勿盲目重投。",
      });
    }
    return txOutcome.view;
  }

  stopTask(params: {
    taskId: string;
    projectId: string;
    accountAlias: string;
    callerRole?: "panel" | "agent";
    confirmedUnsubmitted?: boolean;
    reason?: string;
  }): ScopedTaskView {
    const projectId = validateProjectId(params.projectId);
    const accountAlias = normalizeAccountScopeKey(params.accountAlias);
    const includeAuth = params.callerRole === "panel";
    const nowIso = this.clock().toISOString();

    return this.db.runInTransaction((conn) => {
      ensureScopedTaskLedgerSchema(conn);
      const row = conn
        .prepare("SELECT * FROM hub_scoped_tasks WHERE task_id = ?")
        .get(params.taskId.trim()) as StoredScopedTaskRow | undefined;
      if (!row || row.project_id !== projectId) {
        throw new HubError({
          code: HUB_ERROR_CODES.PROJECT_NOT_FOUND,
          message: "未找到属于当前工作区的任务。",
          retryable: false,
          possibleCharge: false,
          nextAction: "请核对任务编号。",
        });
      }
      if (row.account_alias !== accountAlias) {
        throw new HubError({
          code: HUB_ERROR_CODES.ACCOUNT_MISMATCH,
          message: "无权跨账号停止其他账号的任务。",
          retryable: false,
          possibleCharge: false,
          nextAction: "请核对当前账号。",
        });
      }

      // Terminal states (`succeeded` / `failed`) return idempotently — never resurrect `failed` into `reconciling`!
      if (row.status === "succeeded" || row.status === "failed") {
        return mapTaskRow(row, { includeAuthorizedPaths: includeAuth });
      }

      const readOnlyCheck = row.platform === "aistudio" && row.channel === CHECK_CHANNEL;
      const wasUnsubmitted = readOnlyCheck ||
        row.status === "queued" || row.status === "draft" || Boolean(params.confirmedUnsubmitted);
      const nextStatus: ScopedTaskStatus = wasUnsubmitted ? "failed" : "reconciling";

      if (wasUnsubmitted && row.budget_reservation_id) {
        this.directBudget.releaseReservationInTx(
          conn,
          row.budget_reservation_id,
          "stopped_unsubmitted",
        );
      }

      conn
        .prepare(
          `UPDATE hub_scoped_tasks
           SET status = ?, receipt_nonce = NULL, attempt_seq = attempt_seq + 1,
               request_key = CASE WHEN ? = 1 THEN NULL ELSE request_key END,
               payload_fingerprint = CASE WHEN ? = 1 THEN NULL ELSE payload_fingerprint END,
               budget_reservation_id = CASE WHEN ? = 1 THEN NULL ELSE budget_reservation_id END,
               reserved_minor = CASE WHEN ? = 1 THEN 0 ELSE reserved_minor END,
               error_code = ?, error_message = ?, updated_at = ?
           WHERE task_id = ?`,
        )
        .run(
          nextStatus,
          wasUnsubmitted ? 1 : 0,
          wasUnsubmitted ? 1 : 0,
          wasUnsubmitted ? 1 : 0,
          wasUnsubmitted ? 1 : 0,
          wasUnsubmitted ? "STOPPED_BY_USER" : HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
          sanitizeDisplayText(
            params.reason ?? (readOnlyCheck ? "已停止接收只读检查，宿主用量未知。" :
              (wasUnsubmitted
                ? "任务已停止（未提交，预留额度已退回）。"
                : "任务已发出停止请求，因外部结果未明已转入等待核对，迟到回执已锁定。")),
            240,
          ),
          nowIso,
          row.task_id,
        );
      this.db.bumpStateVersionInTx();

      if (!wasUnsubmitted && row.budget_reservation_id) {
        conn
          .prepare(
            `UPDATE direct_budget_reservations
             SET status = 'pending_reconcile', settlement_note = 'stopped_outcome_unknown', updated_at = ?
             WHERE reservation_id = ? AND status = 'reserved'`,
          )
          .run(nowIso, row.budget_reservation_id);
      }

      const updated = conn
        .prepare("SELECT * FROM hub_scoped_tasks WHERE task_id = ?")
        .get(row.task_id) as unknown as StoredScopedTaskRow;
      return mapTaskRow(updated, { includeAuthorizedPaths: includeAuth });
    });
  }

  markInterrupted(params: {
    taskId: string;
    projectId: string;
    accountAlias: string;
    callerRole?: "panel" | "agent";
    externalRequestRef?: string;
    reason?: string;
  }): ScopedTaskView {
    const projectId = validateProjectId(params.projectId);
    const accountAlias = normalizeAccountScopeKey(params.accountAlias);
    const includeAuth = params.callerRole === "panel";
    const nowIso = this.clock().toISOString();

    return this.db.runInTransaction((conn) => {
      ensureScopedTaskLedgerSchema(conn);
      const row = conn
        .prepare("SELECT * FROM hub_scoped_tasks WHERE task_id = ?")
        .get(params.taskId.trim()) as StoredScopedTaskRow | undefined;
      if (!row || row.project_id !== projectId) {
        throw new HubError({
          code: HUB_ERROR_CODES.PROJECT_NOT_FOUND,
          message: "未找到属于当前工作区的在途任务。",
          retryable: false,
          possibleCharge: false,
          nextAction: "请核对任务归属。",
        });
      }
      if (row.account_alias !== accountAlias) {
        throw new HubError({
          code: HUB_ERROR_CODES.ACCOUNT_MISMATCH,
          message: "账号不匹配，无法修改其他账号任务状态。",
          retryable: false,
          possibleCharge: false,
          nextAction: "请核对当前账号。",
        });
      }

      if (row.status === "reconciling") {
        return mapTaskRow(row, { includeAuthorizedPaths: includeAuth });
      }
      if (row.status !== "running") {
        throw new HubError({
          code: HUB_ERROR_CODES.STALE_COMMAND,
          message: `仅正在执行的任务可标记为断线待核对（当前状态：${SCOPED_TASK_STATUS_LABELS[row.status]}）。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "草稿、已失败或已完成任务不可标记为断线待核对。",
        });
      }

      if (row.budget_reservation_id) {
        conn
          .prepare(
            `UPDATE direct_budget_reservations
             SET status = 'pending_reconcile', settlement_note = 'interrupted_pending_reconcile', updated_at = ?
             WHERE reservation_id = ? AND status = 'reserved'`,
          )
          .run(nowIso, row.budget_reservation_id);
      }

      conn
        .prepare(
          `UPDATE hub_scoped_tasks
           SET status = 'reconciling', receipt_nonce = NULL,
               external_request_ref = COALESCE(?, external_request_ref),
               error_code = ?, error_message = ?, updated_at = ?
           WHERE task_id = ?`,
        )
        .run(
          params.externalRequestRef ? sanitizeDisplayText(params.externalRequestRef, 128) : null,
          HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
          sanitizeDisplayText(params.reason ?? "连接中断，请先核对原请求状态，切勿重复生成。", 240),
          nowIso,
          row.task_id,
        );
      this.db.bumpStateVersionInTx();

      const updated = conn
        .prepare("SELECT * FROM hub_scoped_tasks WHERE task_id = ?")
        .get(row.task_id) as unknown as StoredScopedTaskRow;
      return mapTaskRow(updated, { includeAuthorizedPaths: includeAuth });
    });
  }

  reconcileTask(input: ReconcileScopedTaskInput): ScopedTaskView {
    const projectId = validateProjectId(input.projectId);
    const accountAlias = normalizeAccountScopeKey(input.accountAlias);
    const includeAuth = input.callerRole === "panel";
    const validArtifactPath = sanitizeStoredArtifactPath(input.resultArtifactPath);
    const nowIso = this.clock().toISOString();

    return this.db.runInTransaction((conn) => {
      ensureScopedTaskLedgerSchema(conn);
      const row = conn
        .prepare("SELECT * FROM hub_scoped_tasks WHERE task_id = ?")
        .get(input.taskId.trim()) as StoredScopedTaskRow | undefined;
      if (!row || row.project_id !== projectId) {
        throw new HubError({
          code: HUB_ERROR_CODES.PROJECT_NOT_FOUND,
          message: "未找到属于当前工作区的待核对任务。",
          retryable: false,
          possibleCharge: false,
          nextAction: "请核对任务编号与工作区。",
        });
      }
      if (row.account_alias !== accountAlias) {
        throw new HubError({
          code: HUB_ERROR_CODES.ACCOUNT_MISMATCH,
          message: "账号不匹配，无法跨账号对账。",
          retryable: false,
          possibleCharge: false,
          nextAction: "请切回原任务所属账号。",
        });
      }

      if (row.status === "succeeded" && input.resolution === "verified_completed") {
        return mapTaskRow(row, { includeAuthorizedPaths: includeAuth });
      }
      if (row.status !== "reconciling") {
        throw new HubError({
          code: HUB_ERROR_CODES.STALE_COMMAND,
          message: `任务当前状态为「${SCOPED_TASK_STATUS_LABELS[row.status]}」，无需重复对账。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请读取最新任务记录。",
        });
      }

      if (input.resolution === "confirmed_unsubmitted") {
        if (row.budget_reservation_id) {
          this.directBudget.releaseReservationInTx(
            conn,
            row.budget_reservation_id,
            `reconciled_unsubmitted:${row.task_id}`,
          );
        }
        conn
          .prepare(
            `UPDATE hub_scoped_tasks
             SET status = 'draft', receipt_nonce = NULL, request_key = NULL,
                 payload_fingerprint = NULL, budget_reservation_id = NULL,
                 reserved_minor = 0, settled_minor = 0,
                 error_code = NULL, error_message = NULL, updated_at = ?
             WHERE task_id = ?`,
          )
          .run(nowIso, row.task_id);
      } else {
        if (Number(row.attempt_seq) <= 0) {
          throw new HubError({
            code: HUB_ERROR_CODES.STALE_COMMAND,
            message: "该任务从未实际派发，禁止通过对账标记为已完成。",
            retryable: false,
            possibleCharge: false,
            nextAction: "请通过正式授权派发执行任务。",
          });
        }
        const settledMinor =
          input.settledMinor !== undefined && Number.isFinite(input.settledMinor)
            ? Math.max(0, Math.ceil(input.settledMinor))
            : Number(row.reserved_minor);

        const existingReceipt = conn
          .prepare("SELECT receipt_id FROM hub_scoped_task_receipts WHERE task_id = ? AND attempt_seq = ?")
          .get(row.task_id, row.attempt_seq) as { receipt_id: string } | undefined;
        if (!existingReceipt) {
          conn
            .prepare(
              `INSERT INTO hub_scoped_task_receipts (
                receipt_id, task_id, attempt_seq, draft_version, external_request_ref,
                result_sha256, settled_minor, recorded_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              `rcptrow_${crypto.randomBytes(8).toString("hex")}`,
              row.task_id,
              row.attempt_seq,
              row.draft_version,
              input.externalRequestRef
                ? sanitizeDisplayText(input.externalRequestRef, 128)
                : row.external_request_ref,
              input.resultSha256 ? sanitizeDisplayText(input.resultSha256, 128) : null,
              settledMinor,
              nowIso,
            );
        }

        if (row.budget_reservation_id && row.budget_unit_key) {
          this.directBudget.settleReservationInTx(
            conn,
            row.budget_reservation_id,
            { [row.budget_unit_key]: settledMinor },
            `reconciled_completed:${row.task_id}`,
          );
        }

        conn
          .prepare(
            `UPDATE hub_scoped_tasks
             SET status = 'succeeded', receipt_nonce = NULL, settled_minor = ?,
                 external_request_ref = COALESCE(?, external_request_ref),
                 result_text = COALESCE(?, result_text),
                 result_artifact_path = COALESCE(?, result_artifact_path),
                 result_sha256 = COALESCE(?, result_sha256),
                 error_code = NULL, error_message = NULL, updated_at = ?
             WHERE task_id = ?`,
          )
          .run(
            settledMinor,
            input.externalRequestRef ? sanitizeDisplayText(input.externalRequestRef, 128) : null,
            input.resultText !== undefined ? sanitizeMultilineText(input.resultText, 24000) : null,
            validArtifactPath,
            input.resultSha256 ? sanitizeDisplayText(input.resultSha256, 128) : null,
            nowIso,
            row.task_id,
          );
      }

      this.db.bumpStateVersionInTx();
      const updated = conn
        .prepare("SELECT * FROM hub_scoped_tasks WHERE task_id = ?")
        .get(row.task_id) as unknown as StoredScopedTaskRow;
      return mapTaskRow(updated, { includeAuthorizedPaths: includeAuth });
    });
  }

  hasTask(taskId: string): boolean {
    return Boolean(this.db.getConnection().prepare(
      "SELECT 1 FROM hub_scoped_tasks WHERE task_id = ?",
    ).get(taskId.trim()));
  }

  getTask(params: {
    taskId: string;
    projectId: string;
    accountAlias: string;
    sessionId: string;
    callerRole: "panel" | "agent";
  }): ScopedTaskView {
    ensureScopedTaskLedgerSchema(this.db);
    const projectId = validateProjectId(params.projectId);
    const accountAlias = normalizeAccountScopeKey(params.accountAlias);
    const row = this.db
      .getConnection()
      .prepare("SELECT * FROM hub_scoped_tasks WHERE task_id = ?")
      .get(params.taskId.trim()) as StoredScopedTaskRow | undefined;

    if (!row || row.project_id !== projectId) {
      throw new HubError({
        code: HUB_ERROR_CODES.PROJECT_NOT_FOUND,
        message: "未找到属于当前工作区的指定任务。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请确认任务所属工作区。",
      });
    }
    if (row.account_alias !== accountAlias) {
      throw new HubError({
        code: HUB_ERROR_CODES.ACCOUNT_MISMATCH,
        message: "任务归属其他账号，当前账号无权读取。",
        retryable: false,
        possibleCharge: false,
        nextAction: "切号后草稿与任务严格隔离。",
      });
    }
    if (row.status === "draft" && params.callerRole === "agent" && row.shared_with_agent !== 1) {
      throw new HubError({
        code: HUB_ERROR_CODES.DRAFT_NOT_FOUND,
        message: "未共享的私有任务草稿不对 Agent 暴露。",
        retryable: false,
        possibleCharge: false,
        nextAction: "仅显式共享或已提交的任务允许 Agent 查看接续。",
      });
    }

    return mapTaskRow(row, { includeAuthorizedPaths: params.callerRole === "panel" });
  }

  listTasks(params: {
    projectId: string;
    accountAlias: string;
    sessionId: string;
    callerRole: "panel" | "agent";
    platform?: PlatformId;
    status?: ScopedTaskStatus;
    limit?: number;
  }): ScopedTaskView[] {
    ensureScopedTaskLedgerSchema(this.db);
    const projectId = validateProjectId(params.projectId);
    const accountAlias = normalizeAccountScopeKey(params.accountAlias);
    const clauses: string[] = ["project_id = ?", "account_alias = ?"];
    const args: Array<string | number> = [projectId, accountAlias];

    if (params.callerRole === "agent") {
      clauses.push("(status != 'draft' OR shared_with_agent = 1)");
    } else {
      clauses.push("(status != 'draft' OR session_id = ? OR shared_with_agent = 1)");
      args.push(sanitizeDisplayText(params.sessionId, 64) || "session_primary");
    }
    if (params.platform) {
      clauses.push("platform = ?");
      args.push(params.platform);
    }
    if (params.status) {
      clauses.push("status = ?");
      args.push(params.status);
    }

    const max = Math.max(1, Math.min(100, params.limit ?? 30));
    args.push(max);

    const rows = this.db
      .getConnection()
      .prepare(
        `SELECT * FROM hub_scoped_tasks
         WHERE ${clauses.join(" AND ")}
         ORDER BY updated_at DESC, task_id ASC
         LIMIT ?`,
      )
      .all(...args) as unknown as StoredScopedTaskRow[];

    return rows.map((r) =>
      mapTaskRow(r, { includeAuthorizedPaths: params.callerRole === "panel" }),
    );
  }
}
