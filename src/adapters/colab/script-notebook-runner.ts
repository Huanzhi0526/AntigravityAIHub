import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  isPathInsideRealDir,
  isSensitiveFilePath,
} from "../../policy/index.js";
import {
  COLAB_SCRIPT_DISPOSITION_LABELS_R11,
  COLAB_SCRIPT_DISPOSITION_STATUS_LABELS_R11,
  COLAB_SCRIPT_KIND_LABELS_R11,
  COLAB_SCRIPT_R11_ERROR_CODES,
  COLAB_SCRIPT_RUN_STATUS_LABELS_R11,
  detectSensitivePatterns,
  sanitizeDisplayText,
  type ColabApprovedScriptEntryR11,
  type ColabReleaseEvidenceView,
  type ColabReleasePendingAlertView,
  type ColabScriptDispositionR11,
  type ColabScriptDispositionStatusR11,
  type ColabScriptKindR11,
  type ColabScriptLogLineR11,
  type ColabScriptNotebookSummaryR11,
  type ColabScriptOutputArtifactR11,
  type ColabScriptR11OperationResult,
  type ColabScriptRunStatusR11,
  type ColabScriptRunViewR11,
} from "../../shared/index.js";
import type { HubDatabase } from "../../storage/index.js";
import { COLAB_OFFICIAL_URL } from "./adapter.js";
import {
  assertControlledColabExecArgs,
  assertSafeColabRemotePath,
  validateHubColabSessionName,
} from "./exec-whitelist.js";
import { parseColabSessionsOutput, stripAnsi } from "./parser.js";
import { ColabRuntimeLedger, buildDefaultManualVerifySteps } from "./runtime-ledger.js";
import { assertNoStopAllFlag } from "./supervised-verify.js";
import type { ColabCliExecResult, ColabCliRunner } from "./types.js";

const DEFAULT_CONTROL_TIMEOUT_MS = 15_000;
const DEFAULT_TRANSFER_TIMEOUT_MS = 30_000;
const DEFAULT_EXEC_TIMEOUT_MS = 120_000;
const DEFAULT_STOP_TIMEOUT_MS = 20_000;
const DEFAULT_RECLAIM_MARGIN_SECONDS = 120;
const DEFAULT_MAX_LOG_LINES = 500;

const STEP_MARKER_PREFIX = "AIHUB_STEP_JSON:";
const CELL_MARKER_PREFIX = "AIHUB_CELL_JSON:";
const ERROR_MARKER_PREFIX = "AIHUB_ERROR_JSON:";
const OUTPUT_MARKER_PREFIX = "AIHUB_OUTPUT_JSON:";

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function sha256Bytes(bytes: Uint8Array): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function generateId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(6).toString("hex")}`;
}

function inferMimeType(fileName: string): string {
  const ext = path.extname(fileName).toLowerCase();
  if (ext === ".json") return "application/json";
  if (ext === ".txt" || ext === ".log" || ext === ".md") return "text/plain";
  if (ext === ".csv") return "text/csv";
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".mp4") return "video/mp4";
  if (ext === ".wav") return "audio/wav";
  if (ext === ".ipynb") return "application/x-ipynb+json";
  return "application/octet-stream";
}

function tableExists(db: HubDatabase, tableName: string): boolean {
  const row = db
    .getConnection()
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName) as { name: string } | undefined;
  return Boolean(row);
}

/**
 * Strictly sanitizes a single live log line or error excerpt so that
 * `detectSensitivePatterns(...)` ALWAYS returns `[]` (0 hits).
 */
export function strictSanitizeLogLineR11(raw: string, maxLength = 320): string {
  const noAnsi = stripAnsi(raw);
  let cleaned = sanitizeDisplayText(noAnsi, maxLength);
  // Extra defense-in-depth scrub if any pattern somehow survives truncation/spacing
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
    return "<redacted-sensitive-log-line>";
  }
  return cleaned;
}

/**
 * Validates a `.py` script or `.ipynb` Notebook structure on disk.
 * Does NOT allow symlinks or non-regular files.
 */
export function inspectAndValidateScriptFileR11(filePath: string): {
  ok: boolean;
  kind?: ColabScriptKindR11;
  realPath?: string;
  fileName?: string;
  sha256?: string;
  cellCount?: number | null;
  errorCode?: string;
  message?: string;
} {
  if (!filePath || typeof filePath !== "string" || !filePath.trim()) {
    return {
      ok: false,
      errorCode: COLAB_SCRIPT_R11_ERROR_CODES.SCRIPT_NOT_APPROVED,
      message: "未提供有效的脚本或 Notebook 文件路径。",
    };
  }
  if (isSensitiveFilePath(filePath).sensitive) {
    return {
      ok: false,
      errorCode: COLAB_SCRIPT_R11_ERROR_CODES.INPUT_PATH_FORBIDDEN,
      message: "目标文件命中敏感路径保护规则，已拒绝读取或执行。",
    };
  }
  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(filePath);
  } catch {
    return {
      ok: false,
      errorCode: COLAB_SCRIPT_R11_ERROR_CODES.SCRIPT_HASH_MISMATCH,
      message: "找不到指定的脚本或 Notebook 文件，无法完成校验。",
    };
  }
  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    return {
      ok: false,
      errorCode: COLAB_SCRIPT_R11_ERROR_CODES.SCRIPT_HASH_MISMATCH,
      message: "脚本或 Notebook 不能是符号链接或目录，已拒绝执行。",
    };
  }
  const realPath = fs.realpathSync(filePath);
  const ext = path.extname(realPath).toLowerCase();
  if (ext !== ".py" && ext !== ".ipynb") {
    return {
      ok: false,
      errorCode: COLAB_SCRIPT_R11_ERROR_CODES.INVALID_NOTEBOOK,
      message: `仅支持批准的 Python 脚本（.py）或 Notebook（.ipynb），当前扩展名「${ext || "无"}」不受支持。`,
    };
  }

  let rawBytes: Buffer;
  try {
    rawBytes = fs.readFileSync(realPath);
  } catch {
    return {
      ok: false,
      errorCode: COLAB_SCRIPT_R11_ERROR_CODES.SCRIPT_HASH_MISMATCH,
      message: "无法读取脚本或 Notebook 文件内容。",
    };
  }
  if (rawBytes.byteLength === 0) {
    return {
      ok: false,
      errorCode: ext === ".ipynb"
        ? COLAB_SCRIPT_R11_ERROR_CODES.INVALID_NOTEBOOK
        : COLAB_SCRIPT_R11_ERROR_CODES.SCRIPT_HASH_MISMATCH,
      message: "脚本或 Notebook 文件为空，已拒绝批准与执行。",
    };
  }

  const sha256 = sha256Bytes(rawBytes);
  const fileName = path.basename(realPath);

  if (ext === ".ipynb") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBytes.toString("utf-8"));
    } catch {
      return {
        ok: false,
        errorCode: COLAB_SCRIPT_R11_ERROR_CODES.INVALID_NOTEBOOK,
        message: `Notebook「${fileName}」不是合法的 JSON 结构，已拒绝批准与执行。`,
      };
    }
    const nb = parsed as { nbformat?: unknown; cells?: unknown };
    if (
      !nb ||
      typeof nb !== "object" ||
      typeof nb.nbformat !== "number" ||
      nb.nbformat < 4 ||
      !Array.isArray(nb.cells) ||
      nb.cells.length === 0
    ) {
      return {
        ok: false,
        errorCode: COLAB_SCRIPT_R11_ERROR_CODES.INVALID_NOTEBOOK,
        message: `Notebook「${fileName}」缺少有效的 nbformat（>=4）或非空 cells 数组。`,
      };
    }
    let codeCellCount = 0;
    for (const cell of nb.cells) {
      if (
        !cell ||
        typeof cell !== "object" ||
        typeof (cell as { cell_type?: unknown }).cell_type !== "string" ||
        !("source" in (cell as Record<string, unknown>))
      ) {
        return {
          ok: false,
          errorCode: COLAB_SCRIPT_R11_ERROR_CODES.INVALID_NOTEBOOK,
          message: `Notebook「${fileName}」包含结构不完整的单元格，已拒绝。`,
        };
      }
      if ((cell as { cell_type: string }).cell_type === "code") {
        codeCellCount += 1;
      }
    }
    if (codeCellCount === 0) {
      return {
        ok: false,
        errorCode: COLAB_SCRIPT_R11_ERROR_CODES.INVALID_NOTEBOOK,
        message: `Notebook「${fileName}」不包含任何可执行代码单元格，已拒绝。`,
      };
    }
    return {
      ok: true,
      kind: "notebook_ipynb",
      realPath,
      fileName,
      sha256,
      cellCount: nb.cells.length,
    };
  }

  return {
    ok: true,
    kind: "python_script",
    realPath,
    fileName,
    sha256,
    cellCount: null,
  };
}

function validateOutputArtifactContent(
  bytes: Buffer,
  fileName: string,
  expectedSha256?: string | null,
  expectedSizeBytes?: number | null,
): { ok: boolean; sha256: string; formatVerified: boolean; reason: string } {
  if (bytes.byteLength === 0) {
    return {
      ok: false,
      sha256: "",
      formatVerified: false,
      reason: `输出文件「${fileName}」为空（0 字节），校验未通过。`,
    };
  }
  const actualSha = sha256Bytes(bytes);
  if (expectedSizeBytes && expectedSizeBytes > 0 && bytes.byteLength !== expectedSizeBytes) {
    return {
      ok: false,
      sha256: actualSha,
      formatVerified: false,
      reason: `输出文件「${fileName}」字节大小不匹配（预期 ${expectedSizeBytes} B，实测 ${bytes.byteLength} B）。`,
    };
  }
  if (expectedSha256 && expectedSha256.trim()) {
    const normalizedExpected = expectedSha256.trim().toLowerCase();
    if (actualSha !== normalizedExpected) {
      return {
        ok: false,
        sha256: actualSha,
        formatVerified: false,
        reason: `输出文件「${fileName}」SHA-256 校验不一致（预期 ${normalizedExpected.slice(0, 12)}…，实测 ${actualSha.slice(0, 12)}…）。`,
      };
    }
  }
  const ext = path.extname(fileName).toLowerCase();
  if (ext === ".json") {
    try {
      JSON.parse(bytes.toString("utf-8"));
    } catch {
      return {
        ok: false,
        sha256: actualSha,
        formatVerified: false,
        reason: `输出 JSON 文件「${fileName}」格式损坏，无法解析。`,
      };
    }
  } else if (ext === ".png") {
    if (bytes.byteLength < PNG_MAGIC.byteLength || !bytes.subarray(0, 8).equals(PNG_MAGIC)) {
      return {
        ok: false,
        sha256: actualSha,
        formatVerified: false,
        reason: `输出 PNG 文件「${fileName}」文件头校验失败。`,
      };
    }
  } else if (ext === ".txt" || ext === ".csv" || ext === ".log" || ext === ".md") {
    const text = bytes.toString("utf-8");
    if (text.trim().length === 0) {
      return {
        ok: false,
        sha256: actualSha,
        formatVerified: false,
        reason: `输出文本文件「${fileName}」内容为空白。`,
      };
    }
  }
  return {
    ok: true,
    sha256: actualSha,
    formatVerified: true,
    reason: `输出文件「${fileName}」已通过非空、格式与 SHA-256 校验（${actualSha.slice(0, 12)}…）。`,
  };
}

interface ParsedOutputSpecR11 {
  remotePath: string;
  localFileName?: string;
  sha256?: string | null;
  sizeBytes?: number | null;
  mimeType?: string;
}

function parseOutputMarkersR11(stdout: string): ParsedOutputSpecR11[] {
  const results: ParsedOutputSpecR11[] = [];
  for (const rawLine of stripAnsi(stdout).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith(OUTPUT_MARKER_PREFIX)) continue;
    try {
      const parsed = JSON.parse(line.slice(OUTPUT_MARKER_PREFIX.length).trim()) as {
        outputs?: Array<Record<string, unknown>>;
        remotePath?: unknown;
        localFileName?: unknown;
        sha256?: unknown;
        sizeBytes?: unknown;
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
        results.push({
          remotePath: item.remotePath.trim(),
          localFileName:
            typeof item.localFileName === "string" && item.localFileName.trim()
              ? path.basename(item.localFileName.trim())
              : undefined,
          sha256:
            typeof item.sha256 === "string" && /^[0-9a-f]{64}$/i.test(item.sha256.trim())
              ? item.sha256.trim().toLowerCase()
              : null,
          sizeBytes:
            typeof item.sizeBytes === "number" && Number.isInteger(item.sizeBytes) && item.sizeBytes > 0
              ? item.sizeBytes
              : null,
          mimeType: typeof item.mimeType === "string" ? sanitizeDisplayText(item.mimeType, 64) : undefined,
        });
      }
    } catch {
      // Ignore malformed markers safely
    }
  }
  return results;
}

function extractFailureLocationFromText(
  kind: ColabScriptKindR11,
  combinedText: string,
): { failedStep: string | null; failedCellIndex: number | null; errorExcerpt: string | null } {
  const cleanedLines = stripAnsi(combinedText)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  let failedCellIndex: number | null = null;
  let failedStep: string | null = null;
  let errorExcerpt: string | null = null;

  // 1. Prefer structured AIHUB_ERROR_JSON marker
  for (const line of cleanedLines) {
    if (!line.startsWith(ERROR_MARKER_PREFIX)) continue;
    try {
      const obj = JSON.parse(line.slice(ERROR_MARKER_PREFIX.length).trim()) as {
        cellIndex?: unknown;
        step?: unknown;
        message?: unknown;
      };
      if (typeof obj.cellIndex === "number" && Number.isInteger(obj.cellIndex) && obj.cellIndex >= 0) {
        failedCellIndex = obj.cellIndex;
      }
      if (typeof obj.step === "string" && obj.step.trim()) {
        failedStep = strictSanitizeLogLineR11(obj.step.trim(), 80);
      }
      if (typeof obj.message === "string" && obj.message.trim()) {
        errorExcerpt = strictSanitizeLogLineR11(obj.message.trim(), 240);
      }
    } catch {
      // Fallback below
    }
  }

  // 2. Fallback regex localization for Notebook cell index & step
  const joined = cleanedLines.join("\n");
  if (kind === "notebook_ipynb" && failedCellIndex === null) {
    const cellMatch =
      /(?:cell[_\s#-]*|In\s*\[)(\d+)(?:\]|\b)/i.exec(joined);
    if (cellMatch) {
      const idx = Number.parseInt(cellMatch[1]!, 10);
      if (Number.isInteger(idx) && idx >= 0) {
        failedCellIndex = idx;
      }
    }
  }

  if (!failedStep) {
    const stepMatch = /(?:step[=:\s]+|步骤[：:\s]*)([A-Za-z0-9_\u4e00-\u9fa5-]{1,40})/i.exec(joined);
    if (stepMatch) {
      failedStep = strictSanitizeLogLineR11(stepMatch[1]!, 60);
    } else if (kind === "notebook_ipynb" && failedCellIndex !== null) {
      failedStep = `Cell #${failedCellIndex}`;
    }
  }

  if (!errorExcerpt) {
    // Pick the most informative error line (Python exception or last non-marker stderr/stdout line)
    const errLine =
      [...cleanedLines]
        .reverse()
        .find((l) =>
          /(?:Error|Exception|Traceback|FAILED|失败|异常)/i.test(l) &&
          !l.startsWith(STEP_MARKER_PREFIX) &&
          !l.startsWith(CELL_MARKER_PREFIX),
        ) ??
      cleanedLines[cleanedLines.length - 1] ??
      null;
    if (errLine) {
      errorExcerpt = strictSanitizeLogLineR11(errLine, 240);
    }
  }

  return { failedStep, failedCellIndex, errorExcerpt };
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

interface StoredApprovedScriptRowR11 {
  script_id: string;
  project_id: string;
  label: string;
  kind: ColabScriptKindR11;
  file_name: string;
  real_path: string;
  sha256: string;
  cell_count: number | null;
  status: "approved" | "revoked";
  approved_at: string;
  approved_by: string;
  updated_at: string;
}

interface StoredRunRowR11 {
  run_id: string;
  project_id: string;
  runtime_id: string;
  session_name: string;
  endpoint: string | null;
  hardware: string;
  script_id: string;
  script_label: string;
  script_kind: ColabScriptKindR11;
  script_sha256: string;
  disposition: ColabScriptDispositionR11;
  status: ColabScriptRunStatusR11;
  disposition_status: ColabScriptDispositionStatusR11;
  current_step: string;
  progress_percent: number;
  total_cells: number | null;
  failed_step: string | null;
  failed_cell_index: number | null;
  error_excerpt: string | null;
  logs_json: string;
  log_count: number;
  outputs_json: string;
  uploaded_input_count: number;
  blocked_extra_upload_count: number;
  stop_command_count: number;
  release_verified: number;
  external_sessions_protected_count: number;
  output_dir_label: string;
  error_code: string | null;
  started_at: string;
  finished_at: string | null;
  updated_at: string;
  summary: string;
}

/**
 * R11 (#59): Idempotent SQLite bootstrap for approved scripts/notebooks and runs.
 * Deliberately kept outside `src/storage/migrations.ts` for conflict-free parallel merges.
 */
export function ensureColabScriptNotebookSchemaR11(db: HubDatabase): void {
  const conn = db.getConnection();
  conn.exec(`
    CREATE TABLE IF NOT EXISTS colab_approved_scripts_r11 (
      script_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      label TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('python_script', 'notebook_ipynb')),
      file_name TEXT NOT NULL,
      real_path TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      cell_count INTEGER NULL,
      status TEXT NOT NULL DEFAULT 'approved' CHECK(status IN ('approved', 'revoked')),
      approved_at TEXT NOT NULL,
      approved_by TEXT NOT NULL DEFAULT 'user',
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_colab_scripts_r11_project
      ON colab_approved_scripts_r11 (project_id, status, updated_at DESC);

    CREATE TABLE IF NOT EXISTS colab_script_notebook_runs_r11 (
      run_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      runtime_id TEXT NOT NULL,
      session_name TEXT NOT NULL,
      endpoint TEXT NULL,
      hardware TEXT NOT NULL,
      script_id TEXT NOT NULL,
      script_label TEXT NOT NULL,
      script_kind TEXT NOT NULL,
      script_sha256 TEXT NOT NULL,
      disposition TEXT NOT NULL CHECK(disposition IN ('release_after_run', 'keep_for_user')),
      status TEXT NOT NULL,
      disposition_status TEXT NOT NULL,
      current_step TEXT NOT NULL DEFAULT '',
      progress_percent INTEGER NOT NULL DEFAULT 0,
      total_cells INTEGER NULL,
      failed_step TEXT NULL,
      failed_cell_index INTEGER NULL,
      error_excerpt TEXT NULL,
      logs_json TEXT NOT NULL DEFAULT '[]',
      log_count INTEGER NOT NULL DEFAULT 0,
      outputs_json TEXT NOT NULL DEFAULT '[]',
      uploaded_input_count INTEGER NOT NULL DEFAULT 0,
      blocked_extra_upload_count INTEGER NOT NULL DEFAULT 0,
      stop_command_count INTEGER NOT NULL DEFAULT 0,
      release_verified INTEGER NOT NULL DEFAULT 0,
      external_sessions_protected_count INTEGER NOT NULL DEFAULT 0,
      output_dir_label TEXT NOT NULL DEFAULT '',
      error_code TEXT NULL,
      started_at TEXT NOT NULL,
      finished_at TEXT NULL,
      updated_at TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT ''
    );

    CREATE INDEX IF NOT EXISTS idx_colab_runs_r11_project_updated
      ON colab_script_notebook_runs_r11 (project_id, updated_at DESC);

    CREATE INDEX IF NOT EXISTS idx_colab_runs_r11_project_status
      ON colab_script_notebook_runs_r11 (project_id, status, disposition_status);
  `);
}

function mapApprovedRow(row: StoredApprovedScriptRowR11): ColabApprovedScriptEntryR11 {
  return {
    scriptId: row.script_id,
    projectId: row.project_id,
    label: row.label,
    kind: row.kind,
    kindLabel: COLAB_SCRIPT_KIND_LABELS_R11[row.kind] ?? row.kind,
    fileName: row.file_name,
    sha256: row.sha256,
    shortSha256: row.sha256.slice(0, 12),
    cellCount: row.cell_count,
    approvedAt: row.approved_at,
    approvedBy: row.approved_by,
    status: row.status,
  };
}

function mapRunRow(row: StoredRunRowR11): ColabScriptRunViewR11 {
  const logs = safeJsonParse<ColabScriptLogLineR11[]>(row.logs_json, []);
  const outputs = safeJsonParse<ColabScriptOutputArtifactR11[]>(row.outputs_json, []);
  return {
    runId: row.run_id,
    projectId: row.project_id,
    runtimeId: row.runtime_id,
    sessionName: row.session_name,
    endpoint: row.endpoint,
    hardware: row.hardware,
    scriptId: row.script_id,
    scriptLabel: row.script_label,
    scriptKind: row.script_kind,
    scriptKindLabel: COLAB_SCRIPT_KIND_LABELS_R11[row.script_kind] ?? row.script_kind,
    scriptSha256: row.script_sha256,
    scriptShortSha256: row.script_sha256.slice(0, 12),
    disposition: row.disposition,
    dispositionLabel: COLAB_SCRIPT_DISPOSITION_LABELS_R11[row.disposition] ?? row.disposition,
    status: row.status,
    statusLabel: COLAB_SCRIPT_RUN_STATUS_LABELS_R11[row.status] ?? row.status,
    dispositionStatus: row.disposition_status,
    dispositionStatusLabel:
      COLAB_SCRIPT_DISPOSITION_STATUS_LABELS_R11[row.disposition_status] ?? row.disposition_status,
    currentStep: row.current_step,
    progressPercent: Number(row.progress_percent),
    totalCells: row.total_cells,
    failedStep: row.failed_step,
    failedCellIndex: row.failed_cell_index,
    errorExcerpt: row.error_excerpt,
    logs,
    logCount: Number(row.log_count),
    outputs,
    uploadedInputCount: Number(row.uploaded_input_count),
    blockedExtraUploadCount: Number(row.blocked_extra_upload_count),
    stopCommandCount: Number(row.stop_command_count),
    releaseVerified: row.release_verified === 1,
    externalSessionsProtectedCount: Number(row.external_sessions_protected_count),
    outputDirLabel: row.output_dir_label,
    errorCode: row.error_code,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    updatedAt: row.updated_at,
    summary: row.summary,
  };
}

export interface TargetRuntimeDescriptorR11 {
  runtimeId: string;
  sessionName: string;
  endpoint: string | null;
  hardware: string;
  ownership: "hub_owned" | "external_owned";
  releasePolicy?: "keep_for_user" | "release_after_run";
  status: string;
  remainingSeconds: number;
  reclaimMarginSeconds?: number;
  externalBaselineSessionNames?: string[];
  sourceTable?: "colab_daily_runtimes" | "colab_standalone_runtimes" | "explicit";
}

export interface ExpectedOutputSpecR11 {
  remotePath: string;
  localFileName?: string;
  sha256?: string | null;
  sizeBytes?: number | null;
  mimeType?: string;
}

export interface ApproveColabScriptInputR11 {
  projectId: string;
  scriptId?: string;
  label: string;
  filePath: string;
  approvedBy?: string;
  allowedScriptDirs?: readonly string[];
}

export interface RunColabScriptInputR11 {
  projectId: string;
  runId?: string;
  scriptId: string;
  runtimeId?: string;
  /** Optional explicit runtime descriptor (used cleanly by R12 #60 & R31 #79 or isolated tests). */
  runtimeRef?: TargetRuntimeDescriptorR11;
  /** Authorized input directories. Empty means no input files may be uploaded. */
  authorizedInputDirs?: readonly string[];
  /** Explicitly selected input files to upload. Each must reside inside authorizedInputDirs. */
  inputPaths?: readonly string[];
  /** Local directory where downloaded output artifacts are saved & verified. */
  outputDir: string;
  /** Optional expected outputs fallback if script emits no AIHUB_OUTPUT_JSON marker. */
  expectedOutputs?: readonly ExpectedOutputSpecR11[];
  /** Estimated execution time in seconds used to verify remaining runtime duration. */
  estimatedRunSeconds?: number;
  /** Optional hardware requirement check. */
  expectedHardware?: string;
  /** Mandatory post-run resource disposition policy. */
  disposition: ColabScriptDispositionR11;
  /** Optional live sanitized log callback for streaming UI / R12 / R31. */
  onLogLine?: (line: ColabScriptLogLineR11) => void;
  /** Optional caller metadata. */
  callerRole?: "panel" | "agent";
}

export interface ColabScriptNotebookRunnerOptions {
  db: HubDatabase;
  runner: ColabCliRunner;
  runtimeLedger?: ColabRuntimeLedger;
  controlTimeoutMs?: number;
  transferTimeoutMs?: number;
  execTimeoutMs?: number;
  stopTimeoutMs?: number;
  reclaimMarginSeconds?: number;
  maxLogLines?: number;
  clock?: () => Date;
}

/**
 * R11 (#59): Reusable Colab approved Python script (.py) & Notebook (.ipynb) runner.
 * Designed for direct reuse by R12 (#60) and R31 (#79 cross-platform assembly).
 *
 * Guarantees:
 * - Strictly approves & verifies SHA-256 fingerprints before execution (`SCRIPT_NOT_APPROVED` / `SCRIPT_HASH_MISMATCH`).
 * - Strictly blocks unapproved/tampered scripts, invalid notebooks, unauthorized dir files, and symlinks (0 extra uploads).
 * - Verifies target `hub_owned` runtime status, hardware, remaining duration & reclaim margin.
 * - Streams strictly sanitized live logs (`detectSensitivePatterns` = 0 on every line).
 * - Pinpoints failure step / Notebook cell index (`failedCellIndex` / `failedStep`) and supports active stop (`stopExecution`).
 * - Downloads and validates real output artifacts (non-empty, format, SHA-256) via atomic `.part` rename.
 * - Enforces mandatory post-run disposition (`release_after_run` with `sessions` verification / `RELEASE_PENDING`,
 *   vs `keep_for_user` with zero stop calls) on ALL exit paths: `succeeded`, `failed`, `cancelled`, `download_failed`.
 */
export class ColabScriptNotebookRunner {
  private readonly db: HubDatabase;
  private readonly runner: ColabCliRunner;
  private readonly runtimeLedger: ColabRuntimeLedger;
  private readonly controlTimeoutMs: number;
  private readonly transferTimeoutMs: number;
  private readonly execTimeoutMs: number;
  private readonly stopTimeoutMs: number;
  private readonly reclaimMarginSeconds: number;
  private readonly maxLogLines: number;
  private readonly clock: () => Date;

  private readonly activeControllers = new Map<string, AbortController>();
  private readonly cancelRequestedRuns = new Set<string>();

  constructor(options: ColabScriptNotebookRunnerOptions) {
    this.db = options.db;
    this.runner = options.runner;
    this.runtimeLedger = options.runtimeLedger ?? new ColabRuntimeLedger(options.db);
    this.controlTimeoutMs = options.controlTimeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS;
    this.transferTimeoutMs = options.transferTimeoutMs ?? DEFAULT_TRANSFER_TIMEOUT_MS;
    this.execTimeoutMs = options.execTimeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;
    this.stopTimeoutMs = options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
    this.reclaimMarginSeconds = options.reclaimMarginSeconds ?? DEFAULT_RECLAIM_MARGIN_SECONDS;
    this.maxLogLines = options.maxLogLines ?? DEFAULT_MAX_LOG_LINES;
    this.clock = options.clock ?? (() => new Date());
    ensureColabScriptNotebookSchemaR11(this.db);
  }

  private async execSafe(
    executablePath: string,
    args: readonly string[],
    timeoutMs: number,
    options?: {
      signal?: AbortSignal;
      onStdoutLine?: (line: string) => void;
      onStderrLine?: (line: string) => void;
    },
  ): Promise<ColabCliExecResult> {
    assertNoStopAllFlag(args);
    const safeArgs = assertControlledColabExecArgs(args);
    return this.runner.exec(executablePath, safeArgs, {
      timeoutMs,
      signal: options?.signal,
      onStdoutLine: options?.onStdoutLine,
      onStderrLine: options?.onStderrLine,
    });
  }

  approveScript(input: ApproveColabScriptInputR11): {
    ok: boolean;
    entry?: ColabApprovedScriptEntryR11;
    errorCode?: string;
    message: string;
  } {
    const validated = inspectAndValidateScriptFileR11(input.filePath);
    if (!validated.ok || !validated.kind || !validated.realPath || !validated.sha256 || !validated.fileName) {
      return {
        ok: false,
        errorCode: validated.errorCode,
        message: validated.message ?? "脚本或 Notebook 未通过批准前校验。",
      };
    }

    if (input.allowedScriptDirs && input.allowedScriptDirs.length > 0) {
      const insideAny = input.allowedScriptDirs.some((dir) => {
        try {
          if (!fs.existsSync(dir)) return false;
          const dirReal = fs.realpathSync(dir);
          return isPathInsideRealDir(validated.realPath!, dirReal);
        } catch {
          return false;
        }
      });
      if (!insideAny) {
        return {
          ok: false,
          errorCode: COLAB_SCRIPT_R11_ERROR_CODES.INPUT_PATH_FORBIDDEN,
          message: "待批准的脚本或 Notebook 不在已授权目录内，已拒绝批准。",
        };
      }
    }

    const nowIso = this.clock().toISOString();
    const scriptId = input.scriptId?.trim() || generateId("scr11");
    const label = strictSanitizeLogLineR11(input.label || validated.fileName, 120);
    const approvedBy = strictSanitizeLogLineR11(input.approvedBy || "user", 40);

    this.db.runInTransaction((conn) => {
      conn
        .prepare(
          `INSERT INTO colab_approved_scripts_r11 (
            script_id, project_id, label, kind, file_name, real_path,
            sha256, cell_count, status, approved_at, approved_by, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'approved', ?, ?, ?)
          ON CONFLICT(script_id) DO UPDATE SET
            label = excluded.label,
            kind = excluded.kind,
            file_name = excluded.file_name,
            real_path = excluded.real_path,
            sha256 = excluded.sha256,
            cell_count = excluded.cell_count,
            status = 'approved',
            approved_at = excluded.approved_at,
            approved_by = excluded.approved_by,
            updated_at = excluded.updated_at`,
        )
        .run(
          scriptId,
          input.projectId,
          label,
          validated.kind!,
          validated.fileName!,
          validated.realPath!,
          validated.sha256!,
          validated.cellCount ?? null,
          nowIso,
          approvedBy,
          nowIso,
        );
      this.db.bumpStateVersionInTx();
    });

    const row = this.db
      .getConnection()
      .prepare("SELECT * FROM colab_approved_scripts_r11 WHERE script_id = ?")
      .get(scriptId) as unknown as StoredApprovedScriptRowR11;
    const entry = mapApprovedRow(row);
    return {
      ok: true,
      entry,
      message: `已批准 ${entry.kindLabel}「${entry.label}」（SHA-256 指纹 ${entry.shortSha256}…）。`,
    };
  }

  revokeScript(projectId: string, scriptId: string): boolean {
    const nowIso = this.clock().toISOString();
    let changed = 0;
    this.db.runInTransaction((conn) => {
      const info = conn
        .prepare(
          "UPDATE colab_approved_scripts_r11 SET status = 'revoked', updated_at = ? WHERE project_id = ? AND script_id = ?",
        )
        .run(nowIso, projectId, scriptId);
      changed = Number(info.changes ?? 0);
      if (changed > 0) {
        this.db.bumpStateVersionInTx();
      }
    });
    return changed > 0;
  }

  listApprovedScripts(projectId: string): ColabApprovedScriptEntryR11[] {
    const rows = this.db
      .getConnection()
      .prepare(
        `SELECT * FROM colab_approved_scripts_r11
         WHERE project_id = ? AND status = 'approved'
         ORDER BY updated_at DESC`,
      )
      .all(projectId) as unknown as StoredApprovedScriptRowR11[];
    return rows.map(mapApprovedRow);
  }

  private getApprovedScriptRow(projectId: string, scriptId: string): StoredApprovedScriptRowR11 | null {
    const row = this.db
      .getConnection()
      .prepare(
        "SELECT * FROM colab_approved_scripts_r11 WHERE project_id = ? AND script_id = ?",
      )
      .get(projectId, scriptId) as unknown as StoredApprovedScriptRowR11 | undefined;
    return row ?? null;
  }

  verifyApprovedScriptBeforeRun(
    projectId: string,
    scriptId: string,
  ): {
    ok: boolean;
    row?: StoredApprovedScriptRowR11;
    liveCellCount?: number | null;
    errorCode?: string;
    message?: string;
  } {
    const row = this.getApprovedScriptRow(projectId, scriptId);
    if (!row || row.status !== "approved") {
      return {
        ok: false,
        errorCode: COLAB_SCRIPT_R11_ERROR_CODES.SCRIPT_NOT_APPROVED,
        message: "目标脚本或 Notebook 尚未获得批准或已被撤销，已阻止执行。",
      };
    }

    const live = inspectAndValidateScriptFileR11(row.real_path);
    if (!live.ok || !live.sha256) {
      return {
        ok: false,
        errorCode: live.errorCode ?? COLAB_SCRIPT_R11_ERROR_CODES.SCRIPT_HASH_MISMATCH,
        message: live.message ?? "执行前复核脚本或 Notebook 文件失败。",
      };
    }

    if (live.sha256 !== row.sha256) {
      return {
        ok: false,
        errorCode: COLAB_SCRIPT_R11_ERROR_CODES.SCRIPT_HASH_MISMATCH,
        message: `脚本或 Notebook「${row.label}」内容已发生变更（批准指纹 ${row.sha256.slice(0, 12)}…，当前 ${live.sha256.slice(0, 12)}…），已阻止执行以防运行被篡改文件。`,
      };
    }

    return {
      ok: true,
      row,
      liveCellCount: live.cellCount ?? null,
    };
  }

  private resolveTargetRuntime(
    projectId: string,
    runtimeId?: string,
    runtimeRef?: TargetRuntimeDescriptorR11,
    callerRole?: "panel" | "agent",
  ): TargetRuntimeDescriptorR11 | null {
    // Issue #81 Round-2 Security: Agent (`hub_colab_script_r11`) MUST NEVER supply an unverified
    // runtimeRef (spoofed sessionName / ownership). Look up strictly from Hub's server-side ledgers!
    if (runtimeRef && callerRole !== "agent") {
      return runtimeRef;
    }
    const effectiveRuntimeId = runtimeId?.trim() || runtimeRef?.runtimeId?.trim() || undefined;
    const nowMs = this.clock().getTime();

    const verifyRefMatch = (resolved: TargetRuntimeDescriptorR11): TargetRuntimeDescriptorR11 | null => {
      if (
        runtimeRef?.sessionName &&
        runtimeRef.sessionName.trim().length > 0 &&
        runtimeRef.sessionName.trim() !== resolved.sessionName
      ) {
        return null;
      }
      return resolved;
    };

    // 1. Check R09 colab_daily_runtimes
    if (tableExists(this.db, "colab_daily_runtimes")) {
      const row = (effectiveRuntimeId
        ? this.db
            .getConnection()
            .prepare(
              "SELECT * FROM colab_daily_runtimes WHERE project_id = ? AND runtime_id = ?",
            )
            .get(projectId, effectiveRuntimeId)
        : this.db
            .getConnection()
            .prepare(
              "SELECT * FROM colab_daily_runtimes WHERE project_id = ? AND status = 'active' ORDER BY updated_at DESC LIMIT 1",
            )
            .get(projectId)) as
        | {
            runtime_id: string;
            session_name: string;
            server_endpoint: string | null;
            requested_hardware: string;
            actual_hardware: string | null;
            ownership: "hub_owned";
            status: string;
            scheduled_stop_at: string;
            reclaim_margin_minutes: number;
            pre_launch_baseline_json: string;
          }
        | undefined;
      if (row) {
        const stopMs = Date.parse(row.scheduled_stop_at);
        const remainingSeconds = Number.isFinite(stopMs)
          ? Math.max(0, Math.floor((stopMs - nowMs) / 1000))
          : 0;
        const baseline = safeJsonParse<Array<{ sessionName?: string }>>(
          row.pre_launch_baseline_json,
          [],
        );
        return verifyRefMatch({
          runtimeId: row.runtime_id,
          sessionName: row.session_name,
          endpoint: row.server_endpoint,
          hardware: (row.actual_hardware ?? row.requested_hardware).toLowerCase(),
          ownership: row.ownership ?? "hub_owned",
          status: row.status,
          remainingSeconds,
          reclaimMarginSeconds: Math.max(
            this.reclaimMarginSeconds,
            Math.round((row.reclaim_margin_minutes ?? 2) * 60),
          ),
          externalBaselineSessionNames: baseline
            .map((e) => e.sessionName)
            .filter((s): s is string => typeof s === "string" && s.length > 0),
          sourceTable: "colab_daily_runtimes",
        });
      }
    }

    // 2. Fallback: V10 colab_standalone_runtimes
    if (tableExists(this.db, "colab_standalone_runtimes")) {
      const row = (effectiveRuntimeId
        ? this.db
            .getConnection()
            .prepare(
              "SELECT * FROM colab_standalone_runtimes WHERE project_id = ? AND runtime_id = ?",
            )
            .get(projectId, effectiveRuntimeId)
        : this.db
            .getConnection()
            .prepare(
              "SELECT * FROM colab_standalone_runtimes WHERE project_id = ? AND status = 'active' ORDER BY updated_at DESC LIMIT 1",
            )
            .get(projectId)) as
        | {
            runtime_id: string;
            session_name: string;
            endpoint: string | null;
            hardware: string;
            status: string;
            scheduled_stop_at: string;
            reclaim_margin_minutes: number;
          }
        | undefined;
      if (row) {
        const stopMs = Date.parse(row.scheduled_stop_at);
        const remainingSeconds = Number.isFinite(stopMs)
          ? Math.max(0, Math.floor((stopMs - nowMs) / 1000))
          : 0;
        return verifyRefMatch({
          runtimeId: row.runtime_id,
          sessionName: row.session_name,
          endpoint: row.endpoint,
          hardware: row.hardware.toLowerCase(),
          ownership: "hub_owned",
          status: row.status,
          remainingSeconds,
          reclaimMarginSeconds: Math.max(
            this.reclaimMarginSeconds,
            Math.round((row.reclaim_margin_minutes ?? 2) * 60),
          ),
          sourceTable: "colab_standalone_runtimes",
        });
      }
    }

    // 3. Fallback: R12 panel-approved selective runtime reuse handoffs (`colab_reuse_handoffs_r12`)
    if (tableExists(this.db, "colab_reuse_handoffs_r12")) {
      const row = (effectiveRuntimeId
        ? this.db
            .getConnection()
            .prepare(
              `SELECT * FROM colab_reuse_handoffs_r12
               WHERE project_id = ? AND status = 'active' AND (runtime_id = ? OR handoff_id = ?)
               ORDER BY updated_at DESC LIMIT 1`,
            )
            .get(projectId, effectiveRuntimeId, effectiveRuntimeId)
        : this.db
            .getConnection()
            .prepare(
              `SELECT * FROM colab_reuse_handoffs_r12
               WHERE project_id = ? AND status = 'active'
               ORDER BY updated_at DESC LIMIT 1`,
            )
            .get(projectId)) as
        | {
            handoff_id: string;
            runtime_id: string;
            session_name: string;
            endpoint: string | null;
            hardware: string;
            ownership: "hub_owned" | "external_user_owned";
            release_policy: "keep_for_user" | "release_after_run";
            health_state: string;
          }
        | undefined;
      if (row) {
        const effectiveOwnership: "hub_owned" | "external_owned" =
          row.ownership === "hub_owned" ? "hub_owned" : "external_owned";
        return verifyRefMatch({
          runtimeId: row.runtime_id,
          sessionName: row.session_name,
          endpoint: row.endpoint,
          hardware: (row.hardware || "t4").toLowerCase(),
          ownership: effectiveOwnership,
          releasePolicy: row.release_policy,
          status: row.health_state === "healthy" || row.health_state === "idle" ? "active" : row.health_state,
          remainingSeconds: 3600,
          reclaimMarginSeconds: this.reclaimMarginSeconds,
        });
      }
    }

    return null;
  }

  private validateInputsAndOutput(params: {
    authorizedInputDirs: readonly string[];
    inputPaths: readonly string[];
    outputDir: string;
  }): {
    ok: boolean;
    validatedInputs: Array<{ realPath: string; fileName: string }>;
    outputDirReal?: string;
    outputDirLabel: string;
    blockedExtraUploadCount: number;
    errorCode?: string;
    message?: string;
  } {
    const outputDirRaw = params.outputDir?.trim() ?? "";
    const outputDirLabel = outputDirRaw
      ? strictSanitizeLogLineR11(path.basename(outputDirRaw) || "output", 48)
      : "未指定";

    if (!outputDirRaw || isSensitiveFilePath(outputDirRaw).sensitive) {
      return {
        ok: false,
        validatedInputs: [],
        outputDirLabel,
        blockedExtraUploadCount: 0,
        errorCode: COLAB_SCRIPT_R11_ERROR_CODES.OUTPUT_DIR_FORBIDDEN,
        message: "输出保存位置未指定或命中敏感路径保护规则，已阻止执行。",
      };
    }
    if (outputDirRaw.split(/[\\/]+/).includes("..")) {
      return {
        ok: false,
        validatedInputs: [],
        outputDirLabel,
        blockedExtraUploadCount: 0,
        errorCode: COLAB_SCRIPT_R11_ERROR_CODES.OUTPUT_DIR_FORBIDDEN,
        message: "输出保存位置包含上级目录穿越，已阻止执行。",
      };
    }

    // Resolve authorized real dirs
    const authorizedRealDirs: string[] = [];
    for (const dir of params.authorizedInputDirs) {
      if (!dir || !dir.trim()) continue;
      try {
        if (fs.existsSync(dir) && fs.lstatSync(dir).isDirectory()) {
          authorizedRealDirs.push(fs.realpathSync(dir));
        }
      } catch {
        // Ignore unreadable dirs cleanly
      }
    }

    const validatedInputs: Array<{ realPath: string; fileName: string }> = [];
    const usedNames = new Set<string>();
    for (const rawInput of params.inputPaths) {
      if (!rawInput || typeof rawInput !== "string") continue;
      if (isSensitiveFilePath(rawInput).sensitive) {
        return {
          ok: false,
          validatedInputs: [],
          outputDirLabel,
          blockedExtraUploadCount: 1,
          errorCode: COLAB_SCRIPT_R11_ERROR_CODES.INPUT_PATH_FORBIDDEN,
          message: `授权输入清单中的文件「${path.basename(rawInput)}」命中敏感路径规则，已拦截上传（0 个额外文件上传）。`,
        };
      }
      if (rawInput.split(/[\\/]+/).includes("..")) {
        return {
          ok: false,
          validatedInputs: [],
          outputDirLabel,
          blockedExtraUploadCount: 1,
          errorCode: COLAB_SCRIPT_R11_ERROR_CODES.INPUT_PATH_FORBIDDEN,
          message: `授权输入清单包含路径穿越（..），已拦截上传（0 个额外文件上传）。`,
        };
      }
      if (authorizedRealDirs.length === 0) {
        return {
          ok: false,
          validatedInputs: [],
          outputDirLabel,
          blockedExtraUploadCount: 1,
          errorCode: COLAB_SCRIPT_R11_ERROR_CODES.INPUT_PATH_FORBIDDEN,
          message: "未配置已授权输入目录，已拦截上传未授权文件（0 个额外文件上传）。",
        };
      }
      let lstat: fs.Stats;
      try {
        lstat = fs.lstatSync(rawInput);
      } catch {
        return {
          ok: false,
          validatedInputs: [],
          outputDirLabel,
          blockedExtraUploadCount: 1,
          errorCode: COLAB_SCRIPT_R11_ERROR_CODES.INPUT_PATH_FORBIDDEN,
          message: `输入文件「${path.basename(rawInput)}」不存在，已拦截。`,
        };
      }
      if (lstat.isSymbolicLink() || !lstat.isFile()) {
        return {
          ok: false,
          validatedInputs: [],
          outputDirLabel,
          blockedExtraUploadCount: 1,
          errorCode: COLAB_SCRIPT_R11_ERROR_CODES.INPUT_PATH_FORBIDDEN,
          message: `输入文件「${path.basename(rawInput)}」为符号链接或非普通文件，已拦截以防越权读取（0 个额外文件上传）。`,
        };
      }
      const realPath = fs.realpathSync(rawInput);
      const insideAuthorized = authorizedRealDirs.some((dirReal) =>
        isPathInsideRealDir(realPath, dirReal),
      );
      if (!insideAuthorized) {
        return {
          ok: false,
          validatedInputs: [],
          outputDirLabel,
          blockedExtraUploadCount: 1,
          errorCode: COLAB_SCRIPT_R11_ERROR_CODES.INPUT_PATH_FORBIDDEN,
          message: `输入文件「${path.basename(rawInput)}」越出已授权目录范围，已拦截上传（0 个额外文件上传）。`,
        };
      }

      const safeBase = path.basename(realPath).replace(/[^A-Za-z0-9._-]/g, "_") || "input";
      let fileName = safeBase;
      let seq = 2;
      while (usedNames.has(fileName.toLowerCase())) {
        fileName = `${seq}_${safeBase}`;
        seq += 1;
      }
      usedNames.add(fileName.toLowerCase());
      validatedInputs.push({ realPath, fileName });
    }

    let outputDirReal: string;
    try {
      fs.mkdirSync(outputDirRaw, { recursive: true });
      outputDirReal = fs.realpathSync(outputDirRaw);
    } catch {
      return {
        ok: false,
        validatedInputs: [],
        outputDirLabel,
        blockedExtraUploadCount: 0,
        errorCode: COLAB_SCRIPT_R11_ERROR_CODES.OUTPUT_DIR_FORBIDDEN,
        message: "无法创建或访问指定的输出保存位置，已阻止执行。",
      };
    }

    return {
      ok: true,
      validatedInputs,
      outputDirReal,
      outputDirLabel,
      blockedExtraUploadCount: 0,
    };
  }

  private persistRunRow(params: {
    runId: string;
    projectId: string;
    runtimeId: string;
    sessionName: string;
    endpoint: string | null;
    hardware: string;
    scriptId: string;
    scriptLabel: string;
    scriptKind: ColabScriptKindR11;
    scriptSha256: string;
    disposition: ColabScriptDispositionR11;
    status: ColabScriptRunStatusR11;
    dispositionStatus: ColabScriptDispositionStatusR11;
    currentStep: string;
    progressPercent: number;
    totalCells: number | null;
    failedStep: string | null;
    failedCellIndex: number | null;
    errorExcerpt: string | null;
    logs: ColabScriptLogLineR11[];
    outputs: ColabScriptOutputArtifactR11[];
    uploadedInputCount: number;
    blockedExtraUploadCount: number;
    stopCommandCount: number;
    releaseVerified: boolean;
    externalSessionsProtectedCount: number;
    outputDirLabel: string;
    errorCode: string | null;
    startedAt: string;
    finishedAt: string | null;
    updatedAt: string;
    summary: string;
  }): void {
    this.db.runInTransaction((conn) => {
      conn
        .prepare(
          `INSERT INTO colab_script_notebook_runs_r11 (
            run_id, project_id, runtime_id, session_name, endpoint, hardware,
            script_id, script_label, script_kind, script_sha256,
            disposition, status, disposition_status,
            current_step, progress_percent, total_cells,
            failed_step, failed_cell_index, error_excerpt,
            logs_json, log_count, outputs_json,
            uploaded_input_count, blocked_extra_upload_count,
            stop_command_count, release_verified, external_sessions_protected_count,
            output_dir_label, error_code, started_at, finished_at, updated_at, summary
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(run_id) DO UPDATE SET
            status = excluded.status,
            disposition_status = excluded.disposition_status,
            current_step = excluded.current_step,
            progress_percent = excluded.progress_percent,
            total_cells = excluded.total_cells,
            failed_step = excluded.failed_step,
            failed_cell_index = excluded.failed_cell_index,
            error_excerpt = excluded.error_excerpt,
            logs_json = excluded.logs_json,
            log_count = excluded.log_count,
            outputs_json = excluded.outputs_json,
            uploaded_input_count = excluded.uploaded_input_count,
            blocked_extra_upload_count = excluded.blocked_extra_upload_count,
            stop_command_count = excluded.stop_command_count,
            release_verified = excluded.release_verified,
            external_sessions_protected_count = excluded.external_sessions_protected_count,
            output_dir_label = excluded.output_dir_label,
            error_code = excluded.error_code,
            finished_at = excluded.finished_at,
            updated_at = excluded.updated_at,
            summary = excluded.summary`,
        )
        .run(
          params.runId,
          params.projectId,
          params.runtimeId,
          params.sessionName,
          params.endpoint,
          params.hardware,
          params.scriptId,
          params.scriptLabel,
          params.scriptKind,
          params.scriptSha256,
          params.disposition,
          params.status,
          params.dispositionStatus,
          strictSanitizeLogLineR11(params.currentStep, 120),
          Math.max(0, Math.min(100, Math.round(params.progressPercent))),
          params.totalCells,
          params.failedStep ? strictSanitizeLogLineR11(params.failedStep, 80) : null,
          params.failedCellIndex,
          params.errorExcerpt ? strictSanitizeLogLineR11(params.errorExcerpt, 240) : null,
          JSON.stringify(params.logs),
          params.logs.length,
          JSON.stringify(params.outputs),
          params.uploadedInputCount,
          params.blockedExtraUploadCount,
          params.stopCommandCount,
          params.releaseVerified ? 1 : 0,
          params.externalSessionsProtectedCount,
          strictSanitizeLogLineR11(params.outputDirLabel, 64),
          params.errorCode,
          params.startedAt,
          params.finishedAt,
          params.updatedAt,
          strictSanitizeLogLineR11(params.summary, 280),
        );
      this.db.bumpStateVersionInTx();
    });
  }

  private syncExternalRuntimeReleaseState(params: {
    runtime: TargetRuntimeDescriptorR11;
    projectId: string;
    runId: string;
    releaseVerified: boolean;
    errorMessage: string | null;
    nowIso: string;
  }): void {
    const { runtime, releaseVerified, nowIso } = params;
    if (
      runtime.sourceTable === "colab_daily_runtimes" &&
      tableExists(this.db, "colab_daily_runtimes")
    ) {
      this.db.runInTransaction((conn) => {
        if (releaseVerified) {
          conn
            .prepare(
              `UPDATE colab_daily_runtimes
               SET status = 'released_verified',
                   release_confirmed = 1,
                   released_at = ?,
                   last_error = NULL,
                   next_action = '运行结束并已核实实例安全释放。',
                   updated_at = ?
               WHERE project_id = ? AND runtime_id = ?`,
            )
            .run(nowIso, nowIso, params.projectId, runtime.runtimeId);
        } else {
          conn
            .prepare(
              `UPDATE colab_daily_runtimes
               SET status = 'release_pending',
                   release_confirmed = 0,
                   last_error = ?,
                   next_action = '停机尚未经服务端确认，请立即复查会话列表。',
                   updated_at = ?
               WHERE project_id = ? AND runtime_id = ?`,
            )
            .run(
              strictSanitizeLogLineR11(
                params.errorMessage ?? "运行结束后停机未经服务端确认，保持待确认释放。",
                220,
              ),
              nowIso,
              params.projectId,
              runtime.runtimeId,
            );
        }
        this.db.bumpStateVersionInTx();
      });
    }

    if (!releaseVerified) {
      const evidence: ColabReleaseEvidenceView = {
        verified: false,
        status: "release_pending",
        verifiedAt: null,
        runtimeId: runtime.runtimeId,
        sessionName: runtime.sessionName,
        endpoint: runtime.endpoint,
        hardware: runtime.hardware,
        stopExitCode: null,
        stopTimedOut: false,
        remainingBackendSessionsCount: null,
        unrelatedSessionsPreservedCount: null,
        usageBeforeCu: null,
        usageAfterCu: null,
        usageAfterBurnRateCuPerHour: null,
        summary: strictSanitizeLogLineR11(
          params.errorMessage ?? `实例 [${runtime.sessionName}] 停机未经服务端会话列表确认。`,
          220,
        ),
        officialManageUrl: COLAB_OFFICIAL_URL,
        manualVerifySteps: buildDefaultManualVerifySteps(runtime.sessionName, runtime.endpoint),
      };
      this.runtimeLedger.recordRuntimePreProvision({
        runtimeId: runtime.runtimeId,
        sessionName: runtime.sessionName,
        projectId: params.projectId,
        jobId: `r11_${params.runId}`,
        stepId: "script_notebook_run",
        attemptId: `att_${params.runId}`,
        accountAlias: "已绑定账号",
        hardware: runtime.hardware,
        reservedCuMinor: 0,
        nowIso,
      });
      this.runtimeLedger.recordReleasePending({
        runtimeId: runtime.runtimeId,
        evidence,
        errorMessage: evidence.summary,
        nowIso,
      });
    } else if (this.runtimeLedger.getByRuntimeId(runtime.runtimeId)) {
      const evidence: ColabReleaseEvidenceView = {
        verified: true,
        status: "released_verified",
        verifiedAt: nowIso,
        runtimeId: runtime.runtimeId,
        sessionName: runtime.sessionName,
        endpoint: runtime.endpoint,
        hardware: runtime.hardware,
        stopExitCode: 0,
        stopTimedOut: false,
        remainingBackendSessionsCount: 0,
        unrelatedSessionsPreservedCount: null,
        usageBeforeCu: null,
        usageAfterCu: null,
        usageAfterBurnRateCuPerHour: null,
        summary: `实例 [${runtime.sessionName}] 已按运行后释放策略停止并经服务端 sessions 确认消失。`,
        officialManageUrl: COLAB_OFFICIAL_URL,
        manualVerifySteps: [],
      };
      this.runtimeLedger.recordReleaseVerified({
        runtimeId: runtime.runtimeId,
        evidence,
        nowIso,
      });
    }
  }

  private async executePostRunDisposition(params: {
    executablePath: string;
    projectId: string;
    runId: string;
    runtime: TargetRuntimeDescriptorR11;
    disposition: ColabScriptDispositionR11;
    appendLog: (stream: "stdout" | "stderr" | "system", text: string, step?: string | null) => void;
  }): Promise<{
    dispositionStatus: ColabScriptDispositionStatusR11;
    stopCommandCount: number;
    releaseVerified: boolean;
    externalProtectedCount: number;
    errorMessage: string | null;
  }> {
    const { runtime, disposition, executablePath } = params;
    const baselineSet = new Set(runtime.externalBaselineSessionNames ?? []);

    if (disposition === "keep_for_user") {
      params.appendLog(
        "system",
        `已按资源去向约定保留自建实例 [${runtime.sessionName}]（未执行 stop），方便继续使用。`,
        "资源处置",
      );
      return {
        dispositionStatus: "kept_for_user",
        stopCommandCount: 0,
        releaseVerified: false,
        externalProtectedCount: baselineSet.size,
        errorMessage: null,
      };
    }

    // Strict ownership & external session protection check before ANY stop!
    if (runtime.ownership !== "hub_owned" || baselineSet.has(runtime.sessionName)) {
      const msg = `目标实例 [${runtime.sessionName}] 非 Hub 自建或位于外部基线保护清单内，已拒绝执行停机。`;
      params.appendLog("system", msg, "资源处置");
      return {
        dispositionStatus: "blocked_external",
        stopCommandCount: 0,
        releaseVerified: false,
        externalProtectedCount: Math.max(1, baselineSet.size),
        errorMessage: msg,
      };
    }

    let safeSession: string;
    try {
      safeSession = validateHubColabSessionName(runtime.sessionName);
    } catch {
      const msg = `会话名不符合自建命名规范，已拒绝执行停机以保护外部实例。`;
      params.appendLog("system", msg, "资源处置");
      return {
        dispositionStatus: "blocked_external",
        stopCommandCount: 0,
        releaseVerified: false,
        externalProtectedCount: Math.max(1, baselineSet.size),
        errorMessage: msg,
      };
    }

    params.appendLog("system", `正在按约定安全停止自建实例 [${safeSession}] 并核实释放…`, "资源处置");
    const stopArgs = ["stop", "-s", safeSession];
    assertNoStopAllFlag(stopArgs);
    let stopRes: ColabCliExecResult;
    try {
      stopRes = await this.execSafe(executablePath, stopArgs, this.stopTimeoutMs);
    } catch (err) {
      const errMsg = strictSanitizeLogLineR11(
        `停止自建实例 [${safeSession}] 异常：${err instanceof Error ? err.message : String(err)}`,
        220,
      );
      params.appendLog("stderr", errMsg, "资源处置");
      this.syncExternalRuntimeReleaseState({
        runtime,
        projectId: params.projectId,
        runId: params.runId,
        releaseVerified: false,
        errorMessage: errMsg,
        nowIso: this.clock().toISOString(),
      });
      return {
        dispositionStatus: "release_pending",
        stopCommandCount: 1,
        releaseVerified: false,
        externalProtectedCount: baselineSet.size,
        errorMessage: errMsg,
      };
    }

    if (stopRes.timedOut || stopRes.exitCode !== 0) {
      const errMsg = stopRes.timedOut
        ? `停止自建实例 [${safeSession}] 超时，尚未确认停机，保持待确认释放告警。`
        : `停止自建实例 [${safeSession}] 返回非零退出码（${stopRes.exitCode}），保持待确认释放告警。`;
      params.appendLog("stderr", errMsg, "资源处置");
      this.syncExternalRuntimeReleaseState({
        runtime,
        projectId: params.projectId,
        runId: params.runId,
        releaseVerified: false,
        errorMessage: errMsg,
        nowIso: this.clock().toISOString(),
      });
      return {
        dispositionStatus: "release_pending",
        stopCommandCount: 1,
        releaseVerified: false,
        externalProtectedCount: baselineSet.size,
        errorMessage: errMsg,
      };
    }

    // Verify absence via backend `sessions`
    let sessionsRes: ColabCliExecResult;
    try {
      sessionsRes = await this.execSafe(executablePath, ["sessions"], this.controlTimeoutMs);
    } catch {
      const errMsg = `停机后复查服务端 sessions 异常，无法确认 [${safeSession}] 已释放，保持待确认释放告警。`;
      params.appendLog("stderr", errMsg, "资源处置");
      this.syncExternalRuntimeReleaseState({
        runtime,
        projectId: params.projectId,
        runId: params.runId,
        releaseVerified: false,
        errorMessage: errMsg,
        nowIso: this.clock().toISOString(),
      });
      return {
        dispositionStatus: "release_pending",
        stopCommandCount: 1,
        releaseVerified: false,
        externalProtectedCount: baselineSet.size,
        errorMessage: errMsg,
      };
    }

    if (sessionsRes.timedOut || sessionsRes.exitCode !== 0) {
      const errMsg = `停机后复查服务端 sessions 失败或超时，保持 [${safeSession}] 待确认释放告警。`;
      params.appendLog("stderr", errMsg, "资源处置");
      this.syncExternalRuntimeReleaseState({
        runtime,
        projectId: params.projectId,
        runId: params.runId,
        releaseVerified: false,
        errorMessage: errMsg,
        nowIso: this.clock().toISOString(),
      });
      return {
        dispositionStatus: "release_pending",
        stopCommandCount: 1,
        releaseVerified: false,
        externalProtectedCount: baselineSet.size,
        errorMessage: errMsg,
      };
    }

    const parsedSessions = parseColabSessionsOutput(sessionsRes.stdout);
    if (!parsedSessions.ok) {
      const errMsg = `停机后无法解析服务端 sessions 输出，保持 [${safeSession}] 待确认释放告警。`;
      params.appendLog("stderr", errMsg, "资源处置");
      this.syncExternalRuntimeReleaseState({
        runtime,
        projectId: params.projectId,
        runId: params.runId,
        releaseVerified: false,
        errorMessage: errMsg,
        nowIso: this.clock().toISOString(),
      });
      return {
        dispositionStatus: "release_pending",
        stopCommandCount: 1,
        releaseVerified: false,
        externalProtectedCount: baselineSet.size,
        errorMessage: errMsg,
      };
    }

    const stillAlive = parsedSessions.data.some(
      (s) =>
        s.sessionName === safeSession ||
        (runtime.endpoint && s.endpoint === runtime.endpoint),
    );
    const otherSessionsCount = parsedSessions.data.filter(
      (s) => s.sessionName !== safeSession,
    ).length;

    if (stillAlive) {
      const errMsg = `服务端 sessions 仍可见 [${safeSession}]，停机未确认生效，保持待确认释放告警。`;
      params.appendLog("stderr", errMsg, "资源处置");
      this.syncExternalRuntimeReleaseState({
        runtime,
        projectId: params.projectId,
        runId: params.runId,
        releaseVerified: false,
        errorMessage: errMsg,
        nowIso: this.clock().toISOString(),
      });
      return {
        dispositionStatus: "release_pending",
        stopCommandCount: 1,
        releaseVerified: false,
        externalProtectedCount: otherSessionsCount,
        errorMessage: errMsg,
      };
    }

    params.appendLog(
      "system",
      `已确认自建实例 [${safeSession}] 从服务端 sessions 消失（其余 ${otherSessionsCount} 个外部会话未触碰）。`,
      "资源处置",
    );
    this.syncExternalRuntimeReleaseState({
      runtime,
      projectId: params.projectId,
      runId: params.runId,
      releaseVerified: true,
      errorMessage: null,
      nowIso: this.clock().toISOString(),
    });
    return {
      dispositionStatus: "released_verified",
      stopCommandCount: 1,
      releaseVerified: true,
      externalProtectedCount: otherSessionsCount,
      errorMessage: null,
    };
  }

  async runScriptOrNotebook(input: RunColabScriptInputR11): Promise<ColabScriptR11OperationResult> {
    const startedAt = this.clock().toISOString();
    const runId = input.runId?.trim() || generateId("r11run");
    const disposition: ColabScriptDispositionR11 = input.disposition ?? "release_after_run";
    const logs: ColabScriptLogLineR11[] = [];
    const outputs: ColabScriptOutputArtifactR11[] = [];

    let currentStep = "执行前核对";
    let progressPercent = 5;
    let totalCells: number | null = null;
    let currentCellIndex: number | null = null;
    let failedStep: string | null = null;
    let failedCellIndex: number | null = null;
    let errorExcerpt: string | null = null;
    let uploadedInputCount = 0;
    let blockedExtraUploadCount = 0;
    let stopCommandCount = 0;
    let releaseVerified = false;
    let externalProtectedCount = 0;
    let status: ColabScriptRunStatusR11 = "pending";
    let dispositionStatus: ColabScriptDispositionStatusR11 = "not_started";
    let errorCode: string | null = null;
    let summaryText = "";

    const appendLog = (
      stream: "stdout" | "stderr" | "system",
      rawText: string,
      stepLabel: string | null = currentStep,
      cellIndex: number | null = currentCellIndex,
    ): void => {
      const sanitized = strictSanitizeLogLineR11(rawText, 320);
      if (!sanitized) return;
      const entry: ColabScriptLogLineR11 = {
        seq: logs.length + 1,
        timestamp: this.clock().toISOString(),
        stream,
        stepLabel: stepLabel ? strictSanitizeLogLineR11(stepLabel, 60) : null,
        cellIndex,
        text: sanitized,
      };
      if (logs.length < this.maxLogLines) {
        logs.push(entry);
      }
      input.onLogLine?.(entry);
    };

    const rawOutputDirLabel = input.outputDir?.trim()
      ? strictSanitizeLogLineR11(path.basename(input.outputDir.trim()) || "output", 48)
      : "未指定";

    // Helper for pre-execution fail-closed return (0 uploads, 0 execs, 0 stops!)
    const finishBlocked = (params: {
      code: string;
      message: string;
      runtime?: TargetRuntimeDescriptorR11 | null;
      scriptRow?: StoredApprovedScriptRowR11 | null;
      dispositionOverride?: ColabScriptDispositionStatusR11;
    }): ColabScriptR11OperationResult => {
      const finishedAt = this.clock().toISOString();
      appendLog("system", params.message, "预检拦截");
      this.persistRunRow({
        runId,
        projectId: input.projectId,
        runtimeId: params.runtime?.runtimeId ?? input.runtimeId ?? "unverified",
        sessionName: params.runtime?.sessionName ?? "unverified",
        endpoint: params.runtime?.endpoint ?? null,
        hardware: params.runtime?.hardware ?? "unknown",
        scriptId: params.scriptRow?.script_id ?? input.scriptId,
        scriptLabel: params.scriptRow?.label ?? "未批准文件",
        scriptKind: params.scriptRow?.kind ?? "python_script",
        scriptSha256: params.scriptRow?.sha256 ?? "",
        disposition,
        status: "blocked_precheck",
        dispositionStatus: params.dispositionOverride ?? "skipped_blocked",
        currentStep: "预检已拦截",
        progressPercent: 0,
        totalCells,
        failedStep: "执行前核对",
        failedCellIndex: null,
        errorExcerpt: params.message,
        logs,
        outputs: [],
        uploadedInputCount: 0,
        blockedExtraUploadCount,
        stopCommandCount: 0,
        releaseVerified: false,
        externalSessionsProtectedCount: params.runtime?.ownership === "external_owned" ? 1 : 0,
        outputDirLabel: rawOutputDirLabel,
        errorCode: params.code,
        startedAt,
        finishedAt,
        updatedAt: finishedAt,
        summary: params.message,
      });
      return {
        action: "run",
        ok: false,
        summary: this.getSummary(input.projectId),
        run: this.getRun(input.projectId, runId),
        errorCode: params.code,
        message: params.message,
      };
    };

    // 1. Verify approved script / notebook & live SHA-256 fingerprint
    const scriptCheck = this.verifyApprovedScriptBeforeRun(input.projectId, input.scriptId);
    if (!scriptCheck.ok || !scriptCheck.row) {
      return finishBlocked({
        code: scriptCheck.errorCode ?? COLAB_SCRIPT_R11_ERROR_CODES.SCRIPT_NOT_APPROVED,
        message: scriptCheck.message ?? "脚本或 Notebook 未获批准或指纹不一致，已阻止执行。",
      });
    }
    const scriptRow = scriptCheck.row;
    totalCells = scriptCheck.liveCellCount ?? scriptRow.cell_count ?? null;

    // 2. Verify authorized input files manifest & output directory
    const pathCheck = this.validateInputsAndOutput({
      authorizedInputDirs: input.authorizedInputDirs ?? [],
      inputPaths: input.inputPaths ?? [],
      outputDir: input.outputDir,
    });
    blockedExtraUploadCount = pathCheck.blockedExtraUploadCount;
    if (!pathCheck.ok || !pathCheck.outputDirReal) {
      return finishBlocked({
        code: pathCheck.errorCode ?? COLAB_SCRIPT_R11_ERROR_CODES.INPUT_PATH_FORBIDDEN,
        message: pathCheck.message ?? "输入或输出目录未通过安全授权校验，已阻止执行。",
        scriptRow,
      });
    }

    // 3. Verify target runtime ownership, status, hardware & remaining duration
    const runtime = this.resolveTargetRuntime(
      input.projectId,
      input.runtimeId,
      input.runtimeRef,
      input.callerRole,
    );
    if (!runtime) {
      return finishBlocked({
        code: COLAB_SCRIPT_R11_ERROR_CODES.RUNTIME_NOT_VERIFIED,
        message: "未找到已核实的运行中目标实例，请先开机或指定有效自建实例。",
        scriptRow,
      });
    }
    if (runtime.ownership !== "hub_owned") {
      return finishBlocked({
        code: COLAB_SCRIPT_R11_ERROR_CODES.RUNTIME_OWNERSHIP_FORBIDDEN,
        message: `目标实例 [${runtime.sessionName}] 归属为外部实例，已拒绝运行并保护不予触碰。`,
        runtime,
        scriptRow,
        dispositionOverride: "blocked_external",
      });
    }
    if (runtime.releasePolicy === "keep_for_user" && disposition === "release_after_run") {
      return finishBlocked({
        code: COLAB_SCRIPT_R11_ERROR_CODES.RUNTIME_OWNERSHIP_FORBIDDEN,
        message: `目标移交实例 [${runtime.sessionName}] 仅授权保留使用（keep_for_user），禁止执行完成后自动释放。`,
        runtime,
        scriptRow,
        dispositionOverride: "blocked_external",
      });
    }
    if (runtime.status !== "active") {
      return finishBlocked({
        code: COLAB_SCRIPT_R11_ERROR_CODES.RUNTIME_NOT_VERIFIED,
        message: `目标实例 [${runtime.sessionName}] 当前状态为「${runtime.status}」（非运行中），已阻止执行。`,
        runtime,
        scriptRow,
      });
    }
    let safeSession: string;
    try {
      safeSession = validateHubColabSessionName(runtime.sessionName);
    } catch {
      return finishBlocked({
        code: COLAB_SCRIPT_R11_ERROR_CODES.RUNTIME_OWNERSHIP_FORBIDDEN,
        message: "目标实例会话名不符合 Hub 自建规范，已阻止执行。",
        runtime,
        scriptRow,
        dispositionOverride: "blocked_external",
      });
    }
    if (
      input.expectedHardware &&
      runtime.hardware.toLowerCase() !== input.expectedHardware.toLowerCase()
    ) {
      return finishBlocked({
        code: COLAB_SCRIPT_R11_ERROR_CODES.RUNTIME_HARDWARE_MISMATCH,
        message: `目标实例硬件规格不匹配（需要 ${input.expectedHardware.toUpperCase()}，当前 ${runtime.hardware.toUpperCase()}），已阻止执行。`,
        runtime,
        scriptRow,
      });
    }
    const marginSec = runtime.reclaimMarginSeconds ?? this.reclaimMarginSeconds;
    const estRunSec = Math.max(0, Math.round(input.estimatedRunSeconds ?? 60));
    if (runtime.remainingSeconds < estRunSec + marginSec) {
      return finishBlocked({
        code: COLAB_SCRIPT_R11_ERROR_CODES.RUNTIME_DURATION_INSUFFICIENT,
        message: `目标实例剩余时长不足（剩余 ${runtime.remainingSeconds} 秒，预计运行加回收余量需 ${estRunSec + marginSec} 秒），已阻止执行。`,
        runtime,
        scriptRow,
      });
    }

    // 4. Locate Colab CLI executable
    const located = await this.runner.locate();
    if (!located.found) {
      return finishBlocked({
        code: COLAB_SCRIPT_R11_ERROR_CODES.CLI_UNAVAILABLE,
        message: "未检测到本机可用的 Colab 命令行工具，无法执行脚本或 Notebook。",
        runtime,
        scriptRow,
      });
    }
    const executablePath = located.executablePath;

    // Persist running record before any remote mutation
    status = "running";
    currentStep = "准备与上传授权输入";
    progressPercent = 10;
    appendLog(
      "system",
      `预检通过：${COLAB_SCRIPT_KIND_LABELS_R11[scriptRow.kind]}「${scriptRow.label}」（SHA-256 ${scriptRow.sha256.slice(0, 12)}…）· 实例 ${safeSession}（${runtime.hardware.toUpperCase()} · 剩余 ${runtime.remainingSeconds}s）。`,
      currentStep,
    );

    const persistNow = (finishedAt: string | null = null): void => {
      this.persistRunRow({
        runId,
        projectId: input.projectId,
        runtimeId: runtime.runtimeId,
        sessionName: safeSession,
        endpoint: runtime.endpoint,
        hardware: runtime.hardware,
        scriptId: scriptRow.script_id,
        scriptLabel: scriptRow.label,
        scriptKind: scriptRow.kind,
        scriptSha256: scriptRow.sha256,
        disposition,
        status,
        dispositionStatus,
        currentStep,
        progressPercent,
        totalCells,
        failedStep,
        failedCellIndex,
        errorExcerpt,
        logs,
        outputs,
        uploadedInputCount,
        blockedExtraUploadCount,
        stopCommandCount,
        releaseVerified,
        externalSessionsProtectedCount: externalProtectedCount,
        outputDirLabel: pathCheck.outputDirLabel,
        errorCode,
        startedAt,
        finishedAt,
        updatedAt: this.clock().toISOString(),
        summary: summaryText || currentStep,
      });
    };

    persistNow(null);

    const controller = new AbortController();
    this.activeControllers.set(runId, controller);
    const stdoutBuffer: string[] = [];
    const stderrBuffer: string[] = [];

    try {
      // 5. Upload ONLY explicitly authorized input files
      for (let i = 0; i < pathCheck.validatedInputs.length; i += 1) {
        if (controller.signal.aborted || this.cancelRequestedRuns.has(runId)) {
          status = "cancelled";
          errorCode = COLAB_SCRIPT_R11_ERROR_CODES.EXECUTION_CANCELLED;
          failedStep = "上传授权输入";
          errorExcerpt = "用户已主动停止执行。";
          appendLog("system", "已收到停止请求，中止上传阶段。", failedStep);
          break;
        }
        const item = pathCheck.validatedInputs[i]!;
        const remotePath = assertSafeColabRemotePath(
          `/content/aihub/${runId}/inputs/${item.fileName}`,
        );
        appendLog("system", `上传授权输入 ${i + 1}/${pathCheck.validatedInputs.length}：${item.fileName}`, "上传授权输入");
        const upRes = await this.execSafe(
          executablePath,
          ["upload", "-s", safeSession, item.realPath, remotePath],
          this.transferTimeoutMs,
          { signal: controller.signal },
        );
        if (upRes.timedOut || upRes.exitCode !== 0) {
          status = this.cancelRequestedRuns.has(runId) || controller.signal.aborted ? "cancelled" : "failed";
          errorCode = status === "cancelled"
            ? COLAB_SCRIPT_R11_ERROR_CODES.EXECUTION_CANCELLED
            : COLAB_SCRIPT_R11_ERROR_CODES.EXECUTION_FAILED;
          failedStep = "上传授权输入";
          errorExcerpt = strictSanitizeLogLineR11(
            upRes.stderr || `上传输入文件 ${item.fileName} 失败或超时。`,
            220,
          );
          appendLog("stderr", errorExcerpt, failedStep);
          break;
        }
        uploadedInputCount += 1;
      }

      // 6. Execute approved script / notebook with live sanitized log streaming
      if (status === "running") {
        currentStep = scriptRow.kind === "notebook_ipynb" ? "执行 Notebook 单元格" : "执行 Python 脚本";
        progressPercent = 25;
        persistNow(null);

        const handleLine = (stream: "stdout" | "stderr", rawLine: string): void => {
          const clean = stripAnsi(rawLine).trim();
          if (!clean) return;
          if (stream === "stdout") stdoutBuffer.push(rawLine);
          else stderrBuffer.push(rawLine);

          if (clean.startsWith(STEP_MARKER_PREFIX)) {
            try {
              const obj = JSON.parse(clean.slice(STEP_MARKER_PREFIX.length).trim()) as {
                step?: unknown;
                progress?: unknown;
              };
              if (typeof obj.step === "string" && obj.step.trim()) {
                currentStep = strictSanitizeLogLineR11(obj.step.trim(), 80);
              }
              if (typeof obj.progress === "number" && Number.isFinite(obj.progress)) {
                progressPercent = Math.max(progressPercent, Math.min(90, Math.round(obj.progress)));
              }
              appendLog("system", `步骤进度：${currentStep}（${progressPercent}%）`, currentStep);
              return;
            } catch {
              // fall through to raw sanitized log
            }
          }

          if (clean.startsWith(CELL_MARKER_PREFIX)) {
            try {
              const obj = JSON.parse(clean.slice(CELL_MARKER_PREFIX.length).trim()) as {
                cellIndex?: unknown;
                totalCells?: unknown;
                step?: unknown;
                progress?: unknown;
              };
              if (typeof obj.cellIndex === "number" && Number.isInteger(obj.cellIndex) && obj.cellIndex >= 0) {
                currentCellIndex = obj.cellIndex;
              }
              if (typeof obj.totalCells === "number" && Number.isInteger(obj.totalCells) && obj.totalCells > 0) {
                totalCells = obj.totalCells;
              }
              if (typeof obj.step === "string" && obj.step.trim()) {
                currentStep = strictSanitizeLogLineR11(obj.step.trim(), 80);
              } else if (currentCellIndex !== null) {
                currentStep = `Cell #${currentCellIndex}`;
              }
              if (typeof obj.progress === "number" && Number.isFinite(obj.progress)) {
                progressPercent = Math.max(progressPercent, Math.min(90, Math.round(obj.progress)));
              } else if (currentCellIndex !== null && totalCells && totalCells > 0) {
                progressPercent = Math.max(
                  progressPercent,
                  Math.min(88, 25 + Math.round(((currentCellIndex + 1) / totalCells) * 60)),
                );
              }
              appendLog("system", `正在执行单元格 #${currentCellIndex ?? "?"}（${progressPercent}%）`, currentStep, currentCellIndex);
              return;
            } catch {
              // fall through
            }
          }

          appendLog(stream, rawLine, currentStep, currentCellIndex);
        };

        const execRes = await this.execSafe(
          executablePath,
          ["exec", "-s", safeSession, "-f", scriptRow.real_path],
          this.execTimeoutMs,
          {
            signal: controller.signal,
            onStdoutLine: (line) => handleLine("stdout", line),
            onStderrLine: (line) => handleLine("stderr", line),
          },
        );

        // If the runner didn't emit streaming callbacks, process buffered stdout/stderr cleanly
        if (stdoutBuffer.length === 0 && execRes.stdout.trim()) {
          for (const line of execRes.stdout.split(/\r?\n/)) {
            handleLine("stdout", line);
          }
        }
        if (stderrBuffer.length === 0 && execRes.stderr.trim()) {
          for (const line of execRes.stderr.split(/\r?\n/)) {
            handleLine("stderr", line);
          }
        }

        if (this.cancelRequestedRuns.has(runId) || controller.signal.aborted) {
          status = "cancelled";
          errorCode = COLAB_SCRIPT_R11_ERROR_CODES.EXECUTION_CANCELLED;
          failedStep = currentStep;
          failedCellIndex = scriptRow.kind === "notebook_ipynb" ? currentCellIndex : null;
          errorExcerpt = "已按用户请求主动停止执行。";
          appendLog("system", errorExcerpt, failedStep, failedCellIndex);
        } else if (execRes.timedOut || execRes.exitCode !== 0) {
          status = "failed";
          errorCode = COLAB_SCRIPT_R11_ERROR_CODES.EXECUTION_FAILED;
          const combined = `${stdoutBuffer.join("\n")}\n${stderrBuffer.join("\n")}`;
          const loc = extractFailureLocationFromText(scriptRow.kind, combined);
          failedCellIndex =
            scriptRow.kind === "notebook_ipynb"
              ? (loc.failedCellIndex ?? currentCellIndex)
              : null;
          failedStep =
            loc.failedStep ??
            (failedCellIndex !== null ? `Cell #${failedCellIndex}` : currentStep);
          errorExcerpt =
            loc.errorExcerpt ??
            (execRes.timedOut
              ? "远程脚本或 Notebook 执行超时。"
              : `远程执行退出码异常（${execRes.exitCode}）。`);
          appendLog(
            "stderr",
            `定位错误：${failedCellIndex !== null ? `Cell #${failedCellIndex} · ` : ""}${failedStep} — ${errorExcerpt}`,
            failedStep,
            failedCellIndex,
          );
        } else {
          progressPercent = 90;
          currentStep = "取回并校验结果文件";
          persistNow(null);

          // 7. Download & validate real output artifacts
          const combinedStdout = stdoutBuffer.join("\n");
          const parsedOutputs = parseOutputMarkersR11(combinedStdout);
          const outputSpecs: ParsedOutputSpecR11[] =
            parsedOutputs.length > 0
              ? parsedOutputs
              : (input.expectedOutputs ?? []).map((o) => ({
                  remotePath: o.remotePath,
                  localFileName: o.localFileName,
                  sha256: o.sha256 ?? null,
                  sizeBytes: o.sizeBytes ?? null,
                  mimeType: o.mimeType,
                }));

          if (outputSpecs.length === 0) {
            status = "succeeded";
            progressPercent = 100;
            currentStep = "已完成（无额外落盘产物声明）";
            appendLog("system", "执行成功完成。", currentStep);
          } else {
            const runOutputDir = path.join(pathCheck.outputDirReal, runId);
            fs.mkdirSync(runOutputDir, { recursive: true });
            let downloadFailedMsg: string | null = null;

            for (const spec of outputSpecs) {
              if (this.cancelRequestedRuns.has(runId) || controller.signal.aborted) {
                status = "cancelled";
                errorCode = COLAB_SCRIPT_R11_ERROR_CODES.EXECUTION_CANCELLED;
                errorExcerpt = "结果取回阶段已按停止请求中止。";
                break;
              }
              let safeRemote: string;
              try {
                safeRemote = assertSafeColabRemotePath(spec.remotePath);
              } catch {
                downloadFailedMsg = `输出远端路径不合法，已拒绝下载。`;
                break;
              }
              const targetFileName =
                path.basename(spec.localFileName || safeRemote).replace(/[^A-Za-z0-9._-]/g, "_") ||
                "artifact.bin";
              const partPath = path.join(runOutputDir, `${targetFileName}.part`);
              const finalPath = path.join(runOutputDir, targetFileName);

              appendLog("system", `正在下载并校验结果：${targetFileName}`, "取回结果");
              const dlRes = await this.execSafe(
                executablePath,
                ["download", "-s", safeSession, safeRemote, partPath],
                this.transferTimeoutMs,
                { signal: controller.signal },
              );
              if (dlRes.timedOut || dlRes.exitCode !== 0 || !fs.existsSync(partPath)) {
                try {
                  if (fs.existsSync(partPath)) fs.unlinkSync(partPath);
                } catch {
                  // ignore cleanup error
                }
                downloadFailedMsg = dlRes.timedOut
                  ? `下载结果文件「${targetFileName}」超时。`
                  : `下载结果文件「${targetFileName}」失败（退出码 ${dlRes.exitCode}）。`;
                break;
              }

              const bytes = fs.readFileSync(partPath);
              const check = validateOutputArtifactContent(
                bytes,
                targetFileName,
                spec.sha256,
                spec.sizeBytes,
              );
              if (!check.ok) {
                try {
                  fs.unlinkSync(partPath);
                } catch {
                  // ignore cleanup error
                }
                downloadFailedMsg = check.reason;
                break;
              }

              fs.renameSync(partPath, finalPath);
              const savedAt = this.clock().toISOString();
              outputs.push({
                fileName: targetFileName,
                remotePath: safeRemote,
                relativePath: `${pathCheck.outputDirLabel}/${runId}/${targetFileName}`,
                sizeBytes: bytes.byteLength,
                sha256: check.sha256,
                shortSha256: check.sha256.slice(0, 12),
                remoteSha256: spec.sha256 ?? null,
                digestMatched: true,
                mimeType: spec.mimeType || inferMimeType(targetFileName),
                formatVerified: check.formatVerified,
                savedAt,
                note: check.reason,
              });
              appendLog("system", check.reason, "取回结果");
            }

            if (status === "running") {
              if (downloadFailedMsg) {
                status = "download_failed";
                errorCode = COLAB_SCRIPT_R11_ERROR_CODES.DOWNLOAD_FAILED;
                failedStep = "取回并校验结果文件";
                errorExcerpt = strictSanitizeLogLineR11(downloadFailedMsg, 220);
                appendLog("stderr", errorExcerpt, failedStep);
              } else {
                status = "succeeded";
                progressPercent = 100;
                currentStep = "已完成并校验落盘产物";
              }
            }
          }
        }
      }
    } catch (err) {
      if (this.cancelRequestedRuns.has(runId) || controller.signal.aborted) {
        status = "cancelled";
        errorCode = COLAB_SCRIPT_R11_ERROR_CODES.EXECUTION_CANCELLED;
        failedStep = currentStep;
        errorExcerpt = "已按用户请求停止执行。";
      } else {
        status = "failed";
        errorCode = COLAB_SCRIPT_R11_ERROR_CODES.EXECUTION_FAILED;
        failedStep = currentStep;
        errorExcerpt = strictSanitizeLogLineR11(
          err instanceof Error ? err.message : String(err),
          220,
        );
      }
      appendLog("stderr", errorExcerpt, failedStep, currentCellIndex);
    } finally {
      this.activeControllers.delete(runId);
      this.cancelRequestedRuns.delete(runId);

      // 8. MANDATORY post-run resource disposition on ALL exit paths
      // (succeeded / failed / cancelled / download_failed)!
      const disp = await this.executePostRunDisposition({
        executablePath,
        projectId: input.projectId,
        runId,
        runtime,
        disposition,
        appendLog,
      });
      dispositionStatus = disp.dispositionStatus;
      stopCommandCount = disp.stopCommandCount;
      releaseVerified = disp.releaseVerified;
      externalProtectedCount = disp.externalProtectedCount;
      if (disp.dispositionStatus === "release_pending" && !errorCode) {
        errorCode = COLAB_SCRIPT_R11_ERROR_CODES.RELEASE_PENDING;
      }

      const statusLabel = COLAB_SCRIPT_RUN_STATUS_LABELS_R11[status];
      const dispLabel = COLAB_SCRIPT_DISPOSITION_STATUS_LABELS_R11[dispositionStatus];
      summaryText = `${scriptRow.label} · ${statusLabel}（产物 ${outputs.length} 个 · 资源处置：${dispLabel}）`;
      persistNow(this.clock().toISOString());
    }

    const ok = status === "succeeded" && dispositionStatus !== "release_pending";
    return {
      action: "run",
      ok,
      summary: this.getSummary(input.projectId),
      run: this.getRun(input.projectId, runId),
      ...(errorCode ? { errorCode } : {}),
      message: summaryText,
    };
  }

  async stopExecution(projectId: string, runId: string): Promise<ColabScriptR11OperationResult> {
    const existing = this.getRunRow(projectId, runId);
    if (!existing) {
      return {
        action: "stop",
        ok: false,
        summary: this.getSummary(projectId),
        errorCode: COLAB_SCRIPT_R11_ERROR_CODES.EXECUTION_FAILED,
        message: "未找到对应的脚本或 Notebook 运行记录。",
      };
    }
    if (existing.status !== "running" && existing.status !== "pending") {
      return {
        action: "stop",
        ok: true,
        summary: this.getSummary(projectId),
        run: mapRunRow(existing),
        message: `该运行已结束（${COLAB_SCRIPT_RUN_STATUS_LABELS_R11[existing.status]}），无需重复停止。`,
      };
    }

    const controller = this.activeControllers.get(runId);
    if (controller) {
      this.cancelRequestedRuns.add(runId);
      controller.abort();
      return {
        action: "stop",
        ok: true,
        summary: this.getSummary(projectId),
        run: this.getRun(projectId, runId),
        message: "已发送停止信号，正在终止运行并按约定处置资源。",
      };
    }

    // No in-memory controller (e.g., recovered after restart): transition to cancelled and enforce disposition
    const logs = safeJsonParse<ColabScriptLogLineR11[]>(existing.logs_json, []);
    const outputs = safeJsonParse<ColabScriptOutputArtifactR11[]>(existing.outputs_json, []);
    const appendLog = (
      stream: "stdout" | "stderr" | "system",
      text: string,
      stepLabel: string | null = "主动停止",
    ): void => {
      logs.push({
        seq: logs.length + 1,
        timestamp: this.clock().toISOString(),
        stream,
        stepLabel,
        cellIndex: existing.failed_cell_index,
        text: strictSanitizeLogLineR11(text, 320),
      });
    };

    appendLog("system", "已按停止请求终止挂起运行并触发资源处置。", "主动停止");

    let dispStatus: ColabScriptDispositionStatusR11 = existing.disposition_status;
    let stopCount = existing.stop_command_count;
    let releaseVerified = existing.release_verified === 1;
    let extProtected = existing.external_sessions_protected_count;
    let errCode: string | null = COLAB_SCRIPT_R11_ERROR_CODES.EXECUTION_CANCELLED;

    const located = await this.runner.locate();
    const runtime = this.resolveTargetRuntime(projectId, existing.runtime_id);
    if (located.found && runtime) {
      const disp = await this.executePostRunDisposition({
        executablePath: located.executablePath,
        projectId,
        runId,
        runtime,
        disposition: existing.disposition,
        appendLog,
      });
      dispStatus = disp.dispositionStatus;
      stopCount += disp.stopCommandCount;
      releaseVerified = disp.releaseVerified;
      extProtected = disp.externalProtectedCount;
      if (disp.dispositionStatus === "release_pending") {
        errCode = COLAB_SCRIPT_R11_ERROR_CODES.RELEASE_PENDING;
      }
    } else if (existing.disposition === "keep_for_user") {
      dispStatus = "kept_for_user";
    } else {
      dispStatus = "release_pending";
      errCode = COLAB_SCRIPT_R11_ERROR_CODES.RELEASE_PENDING;
    }

    const finishedAt = this.clock().toISOString();
    const summaryText = `${existing.script_label} · 已停止（资源处置：${COLAB_SCRIPT_DISPOSITION_STATUS_LABELS_R11[dispStatus]}）`;
    this.persistRunRow({
      runId: existing.run_id,
      projectId: existing.project_id,
      runtimeId: existing.runtime_id,
      sessionName: existing.session_name,
      endpoint: existing.endpoint,
      hardware: existing.hardware,
      scriptId: existing.script_id,
      scriptLabel: existing.script_label,
      scriptKind: existing.script_kind,
      scriptSha256: existing.script_sha256,
      disposition: existing.disposition,
      status: "cancelled",
      dispositionStatus: dispStatus,
      currentStep: "已停止",
      progressPercent: existing.progress_percent,
      totalCells: existing.total_cells,
      failedStep: existing.current_step || "主动停止",
      failedCellIndex: existing.failed_cell_index,
      errorExcerpt: "已按用户请求停止执行。",
      logs,
      outputs,
      uploadedInputCount: existing.uploaded_input_count,
      blockedExtraUploadCount: existing.blocked_extra_upload_count,
      stopCommandCount: stopCount,
      releaseVerified,
      externalSessionsProtectedCount: extProtected,
      outputDirLabel: existing.output_dir_label,
      errorCode: errCode,
      startedAt: existing.started_at,
      finishedAt,
      updatedAt: finishedAt,
      summary: summaryText,
    });

    return {
      action: "stop",
      ok: dispStatus !== "release_pending",
      summary: this.getSummary(projectId),
      run: this.getRun(projectId, runId),
      ...(errCode ? { errorCode: errCode } : {}),
      message: summaryText,
    };
  }

  async verifyReleaseForRun(
    projectId: string,
    runId: string,
  ): Promise<ColabScriptR11OperationResult> {
    const existing = this.getRunRow(projectId, runId);
    if (!existing) {
      return {
        action: "verify_release",
        ok: false,
        summary: this.getSummary(projectId),
        errorCode: COLAB_SCRIPT_R11_ERROR_CODES.EXECUTION_FAILED,
        message: "未找到对应的运行记录。",
      };
    }

    const located = await this.runner.locate();
    if (!located.found) {
      return {
        action: "verify_release",
        ok: false,
        summary: this.getSummary(projectId),
        run: mapRunRow(existing),
        errorCode: COLAB_SCRIPT_R11_ERROR_CODES.CLI_UNAVAILABLE,
        message: "未检测到可用的 Colab 命令行工具，无法复查释放状态。",
      };
    }

    const sessionsRes = await this.execSafe(
      located.executablePath,
      ["sessions"],
      this.controlTimeoutMs,
    );
    if (sessionsRes.timedOut || sessionsRes.exitCode !== 0) {
      return {
        action: "verify_release",
        ok: false,
        summary: this.getSummary(projectId),
        run: mapRunRow(existing),
        errorCode: COLAB_SCRIPT_R11_ERROR_CODES.RELEASE_PENDING,
        message: "复查服务端 sessions 失败或超时，继续保持待确认释放告警。",
      };
    }

    const parsed = parseColabSessionsOutput(sessionsRes.stdout);
    if (!parsed.ok) {
      return {
        action: "verify_release",
        ok: false,
        summary: this.getSummary(projectId),
        run: mapRunRow(existing),
        errorCode: COLAB_SCRIPT_R11_ERROR_CODES.RELEASE_PENDING,
        message: "无法解析服务端 sessions 输出，继续保持待确认释放告警。",
      };
    }

    const stillAlive = parsed.data.some(
      (s) =>
        s.sessionName === existing.session_name ||
        (existing.endpoint && s.endpoint === existing.endpoint),
    );
    if (stillAlive) {
      return {
        action: "verify_release",
        ok: false,
        summary: this.getSummary(projectId),
        run: mapRunRow(existing),
        errorCode: COLAB_SCRIPT_R11_ERROR_CODES.RELEASE_PENDING,
        message: `服务端仍可见 [${existing.session_name}]，尚未确认释放。`,
      };
    }

    const nowIso = this.clock().toISOString();
    const runtime = this.resolveTargetRuntime(projectId, existing.runtime_id);
    if (runtime) {
      this.syncExternalRuntimeReleaseState({
        runtime,
        projectId,
        runId,
        releaseVerified: true,
        errorMessage: null,
        nowIso,
      });
    }

    const logs = safeJsonParse<ColabScriptLogLineR11[]>(existing.logs_json, []);
    logs.push({
      seq: logs.length + 1,
      timestamp: nowIso,
      stream: "system",
      stepLabel: "释放复查",
      cellIndex: null,
      text: `复查服务端 sessions 成功，已确认 [${existing.session_name}] 已释放。`,
    });

    this.db.runInTransaction((conn) => {
      conn
        .prepare(
          `UPDATE colab_script_notebook_runs_r11
           SET disposition_status = 'released_verified',
               release_verified = 1,
               error_code = CASE WHEN error_code = 'RELEASE_PENDING' THEN NULL ELSE error_code END,
               logs_json = ?,
               log_count = ?,
               updated_at = ?,
               summary = ?
           WHERE project_id = ? AND run_id = ?`,
        )
        .run(
          JSON.stringify(logs),
          logs.length,
          nowIso,
          `${existing.script_label} · ${COLAB_SCRIPT_RUN_STATUS_LABELS_R11[existing.status]}（已复查确认释放）`,
          projectId,
          runId,
        );
      this.db.bumpStateVersionInTx();
    });

    return {
      action: "verify_release",
      ok: true,
      summary: this.getSummary(projectId),
      run: this.getRun(projectId, runId),
      message: `已确认实例 [${existing.session_name}] 已从服务端释放。`,
    };
  }

  private getRunRow(projectId: string, runId: string): StoredRunRowR11 | null {
    const row = this.db
      .getConnection()
      .prepare(
        "SELECT * FROM colab_script_notebook_runs_r11 WHERE project_id = ? AND run_id = ?",
      )
      .get(projectId, runId) as unknown as StoredRunRowR11 | undefined;
    return row ?? null;
  }

  getRun(projectId: string, runId: string): ColabScriptRunViewR11 | null {
    const row = this.getRunRow(projectId, runId);
    return row ? mapRunRow(row) : null;
  }

  listRuns(projectId: string, limit = 15): ColabScriptRunViewR11[] {
    const rows = this.db
      .getConnection()
      .prepare(
        `SELECT * FROM colab_script_notebook_runs_r11
         WHERE project_id = ?
         ORDER BY CASE status WHEN 'running' THEN 0 ELSE 1 END,
                  CASE disposition_status WHEN 'release_pending' THEN 0 ELSE 1 END,
                  updated_at DESC
         LIMIT ?`,
      )
      .all(projectId, Math.max(1, Math.min(50, limit))) as unknown as StoredRunRowR11[];
    return rows.map(mapRunRow);
  }

  listReleasePendingAlertsForProject(projectId: string): ColabReleasePendingAlertView[] {
    const rows = this.db
      .getConnection()
      .prepare(
        `SELECT * FROM colab_script_notebook_runs_r11
         WHERE project_id = ? AND disposition_status = 'release_pending'
         ORDER BY updated_at DESC`,
      )
      .all(projectId) as unknown as StoredRunRowR11[];
    return rows.map((row) => ({
      runtimeId: row.runtime_id,
      jobId: `r11_${row.run_id}`,
      stepId: "script_notebook_run",
      sessionName: row.session_name,
      endpoint: row.endpoint,
      hardware: row.hardware,
      message: `脚本/Notebook [${row.script_label}] 运行后实例 [${row.session_name}] 停机未经服务端确认，请立即复查释放状态。`,
      officialManageUrl: COLAB_OFFICIAL_URL,
      manualVerifySteps: buildDefaultManualVerifySteps(row.session_name, row.endpoint),
      detectedAt: row.updated_at,
    }));
  }

  getSummary(projectId: string): ColabScriptNotebookSummaryR11 {
    const approvedScripts = this.listApprovedScripts(projectId);
    const recentRuns = this.listRuns(projectId, 15);
    const activeRun = recentRuns.find((r) => r.status === "running" || r.status === "pending");
    const pendingReleaseCount = recentRuns.filter(
      (r) => r.dispositionStatus === "release_pending",
    ).length;

    let nextAction = "选择已批准的脚本（.py）或 Notebook（.ipynb），核对输入与资源去向后即可运行。";
    if (pendingReleaseCount > 0) {
      nextAction = "存在未确认释放的实例，请先复查服务端会话状态直至确认已回收。";
    } else if (activeRun) {
      nextAction = `正在运行「${activeRun.scriptLabel}」，可查看实时脱敏日志或随时停止执行。`;
    } else if (approvedScripts.length === 0) {
      nextAction = "请先批准一个 Python 脚本（.py）或 Notebook（.ipynb）文件。";
    }

    return {
      approvedScripts,
      recentRuns,
      activeRunId: activeRun?.runId ?? null,
      pendingReleaseCount,
      nextAction,
      updatedAt: this.clock().toISOString(),
    };
  }
}
