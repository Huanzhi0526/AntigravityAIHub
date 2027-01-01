import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolveAndValidateAttachmentFile } from "../../policy/security.js";
import type { StoredAllowedDir } from "../../policy/types.js";
import {
  FLOW_IMAGE_EDIT_CHANNEL_LABELS,
  FLOW_IMAGE_EDIT_OPERATIONS,
  FLOW_IMAGE_EDIT_OPERATION_LABELS,
  FLOW_IMAGE_VERSION_ORIGIN_LABELS,
  FLOW_IMAGE_VERSION_STATUS_LABELS,
  HUB_ERROR_CODES,
  HubError,
  sanitizeDisplayText,
  type FlowImageEditCapabilityView,
  type FlowImageEditChannel,
  type FlowImageEditExecuteResult,
  type FlowImageEditImportResult,
  type FlowImageEditOperation,
  type FlowImageVersionOrigin,
  type FlowImageVersionStatus,
  type FlowImageVersionView,
} from "../../shared/index.js";
import type { HubDatabase } from "../../storage/index.js";
import { resolveDefaultSaveDir } from "../../workspace/storage-manager.js";
import { FLOW_OFFICIAL_URL } from "./constants.js";
import { inspectFlowImageBytes } from "./image-inspector.js";

// V14 (#34): Flow Image Edit, Upscale & Asset Extraction lineage engine.
// Deliberately lives outside `src/storage/migrations.ts` using idempotent DDL
// so parallel Wave 4A branches merge with zero SQLite migration version conflicts.

const ALLOWED_IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|svg)$/i;
const MAX_IMPORT_BYTES = 20 * 1024 * 1024;
const DEFAULT_DAILY_EDIT_LIMIT = 10;

const OPERATION_DEFAULT_CREDITS: Record<FlowImageEditOperation, number> = {
  reference_edit: 2,
  inpaint_local: 2,
  upscale: 1,
  extract_asset: 1,
  svg_edit: 0,
};

const OPERATION_EXT_MAP = new Map<string, string>([
  ["png", ".png"],
  ["jpeg", ".jpg"],
  ["webp", ".webp"],
  ["svg", ".svg"],
]);

const UNSAFE_SVG_PATTERNS: ReadonlyArray<{ pattern: RegExp; reason: string }> = [
  { pattern: /<\s*script\b/i, reason: "检测到 <script> 可执行脚本标签" },
  { pattern: /<\s*foreignObject\b/i, reason: "检测到 <foreignObject> 嵌入 HTML 标签" },
  { pattern: /<\s*iframe\b/i, reason: "检测到 <iframe> 标签" },
  { pattern: /<\s*object\b/i, reason: "检测到 <object> 标签" },
  { pattern: /<\s*embed\b/i, reason: "检测到 <embed> 标签" },
  { pattern: /<\s*link\b/i, reason: "检测到 <link> 外部资源标签" },
  { pattern: /<\s*meta\b[^>]*http-equiv/i, reason: "检测到 <meta http-equiv> 指令" },
  { pattern: /\bon[a-z0-9_-]+\s*=/i, reason: "检测到内联事件处理器属性（on*）" },
  { pattern: /(?:javascript|vbscript)\s*:/i, reason: "检测到 javascript:/vbscript: 危险协议" },
  { pattern: /data\s*:\s*text\/html/i, reason: "检测到 data:text/html 危险协议" },
  {
    pattern: /(?:xlink:)?href\s*=\s*["']\s*(?:https?:)?\/\//i,
    reason: "检测到外部 URL 引用（可能引发外发或追踪）",
  },
];

export interface FlowImageEditDriverRequest {
  operation: FlowImageEditOperation;
  provider: "flow";
  accountAlias: string;
  sourceArtifactId: string;
  sourcePath: string;
  sourceSha256: string;
  parentVersionId: string;
  versionNumber: number;
  instruction: string;
  extraRefPaths: string[];
  outputPath: string;
  upscaleFactor?: number;
  creditPool: "daily_flow_credits" | "monthly_flow_credits";
}

export interface FlowImageEditDriverResult {
  bytes: Uint8Array;
  format?: "png" | "jpeg" | "webp" | "svg";
  creditsCharged?: number;
  remoteRef?: string | null;
}

export interface FlowImageEditDriver {
  readonly supportsDirectEdit?: boolean;
  readonly supportsInpaint?: boolean;
  readonly supportsUpscale?: boolean;
  readonly supportsExtractAsset?: boolean;
  executeEdit(request: FlowImageEditDriverRequest): Promise<FlowImageEditDriverResult>;
}

export interface FlowImageEditorOptions {
  db: HubDatabase;
  editDriver?: FlowImageEditDriver;
  flowDisabled?: () => boolean;
  clock?: () => Date;
  dailyLimitByOperation?: Partial<Record<FlowImageEditOperation, number>>;
}

export interface EditedImageInspectionResult {
  ok: boolean;
  format: "png" | "jpeg" | "webp" | "svg" | "unknown";
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  shortSha256: string;
  width: number | null;
  height: number | null;
  decodable: boolean;
  issues: string[];
  summary: string;
}

export interface InspectFlowImageEditInput {
  projectId: string;
  operation: FlowImageEditOperation;
  sourceArtifactId?: string;
  provider?: string;
  accountAlias?: string;
  extraReferencePaths?: string[];
  creditPool?: "daily_flow_credits" | "monthly_flow_credits";
  availableCredits?: number | null;
  dailyCountLimit?: number;
}

export interface ExecuteFlowImageEditInput {
  projectId: string;
  sourceArtifactId: string;
  parentVersionId?: string;
  operation: FlowImageEditOperation;
  instruction: string;
  provider?: string;
  accountAlias?: string;
  extraReferencePaths?: string[];
  creditPool?: "daily_flow_credits" | "monthly_flow_credits";
  availableCredits?: number | null;
  dailyCountLimit?: number;
  upscaleFactor?: number;
  jobId?: string;
}

export interface ImportFlowEditedImageInput {
  projectId: string;
  sourceArtifactId?: string;
  parentVersionId?: string;
  handoffRef?: string;
  jobId?: string;
  operation?: FlowImageEditOperation;
  instruction?: string;
  filePath?: string;
  base64Data?: string;
  fileName?: string;
  accountAlias?: string;
  provider?: string;
}

export interface ListFlowImageVersionsOptions {
  sourceArtifactId?: string;
  jobId?: string;
  limit?: number;
}

interface StoredFlowImageVersionRow {
  version_id: string;
  version_number: number;
  project_id: string;
  job_id: string | null;
  source_artifact_id: string;
  source_image_id: string;
  parent_version_id: string | null;
  source_sha256: string;
  operation: FlowImageEditOperation | "original";
  origin: FlowImageVersionOrigin;
  instruction: string;
  extra_ref_labels_json: string;
  provider: string;
  account_alias: string;
  credit_pool: string | null;
  credits_charged: number;
  relative_path: string | null;
  mime_type: string | null;
  size_bytes: number | null;
  sha256: string | null;
  width: number | null;
  height: number | null;
  status: FlowImageVersionStatus;
  decodable: number | null;
  error_reason: string | null;
  handoff_ref: string | null;
  created_at: string;
  updated_at: string;
}

interface ResolvedSourceImage {
  sourceArtifactId: string;
  sourceImageId: string;
  jobId: string | null;
  parentVersionId: string;
  parentVersionNumber: number;
  sourceOriginalSha256: string;
  activeSourcePath: string;
  activeSourceSha256: string;
  activeRelativePath: string;
  format: "png" | "jpeg" | "webp" | "svg";
  mimeType: string;
  width: number | null;
  height: number | null;
  sizeBytes: number;
  accountAlias: string;
  outputRootDir: string;
  outputScopePrefix: string;
}

export function ensureFlowImageVersionsSchema(db: HubDatabase): void {
  const conn = db.getConnection();
  conn.exec(`
    CREATE TABLE IF NOT EXISTS flow_image_versions (
      version_id TEXT PRIMARY KEY,
      version_number INTEGER NOT NULL,
      project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
      job_id TEXT NULL,
      source_artifact_id TEXT NOT NULL,
      source_image_id TEXT NOT NULL,
      parent_version_id TEXT NULL,
      source_sha256 TEXT NOT NULL,
      operation TEXT NOT NULL,
      origin TEXT NOT NULL,
      instruction TEXT NOT NULL DEFAULT '',
      extra_ref_labels_json TEXT NOT NULL DEFAULT '[]',
      provider TEXT NOT NULL DEFAULT 'flow',
      account_alias TEXT NOT NULL DEFAULT '',
      credit_pool TEXT NULL,
      credits_charged REAL NOT NULL DEFAULT 0,
      relative_path TEXT NULL,
      mime_type TEXT NULL,
      size_bytes INTEGER NULL,
      sha256 TEXT NULL,
      width INTEGER NULL,
      height INTEGER NULL,
      status TEXT NOT NULL DEFAULT 'completed',
      decodable INTEGER NULL,
      error_reason TEXT NULL,
      handoff_ref TEXT NULL UNIQUE,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_flow_image_versions_source
      ON flow_image_versions (project_id, source_artifact_id, version_number ASC);

    CREATE INDEX IF NOT EXISTS idx_flow_image_versions_project
      ON flow_image_versions (project_id, updated_at DESC, version_number DESC);

    CREATE INDEX IF NOT EXISTS idx_flow_image_versions_parent
      ON flow_image_versions (parent_version_id);
  `);
}

function isValidOperation(op: string): op is FlowImageEditOperation {
  return (FLOW_IMAGE_EDIT_OPERATIONS as readonly string[]).includes(op);
}

export function assertFlowEditProvider(provider?: string | null): "flow" {
  if (provider === undefined || provider === null || provider.trim() === "") {
    return "flow";
  }
  const normalized = provider.trim().toLowerCase();
  if (normalized !== "flow") {
    throw new HubError({
      code: HUB_ERROR_CODES.POLICY_CONFLICT,
      message: `已拦截非 Flow 第三方供应商（${sanitizeDisplayText(provider, 48)}）：图片编辑严格锁定 --provider flow，禁止隐性切换其他服务商。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请移除第三方供应商参数或改为 provider='flow'。",
    });
  }
  return "flow";
}

function decodeXmlEntitiesLight(raw: string): string {
  return raw
    .replace(/&#x([0-9a-f]+);?/gi, (_m, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : "";
    })
    .replace(/&#(\d+);?/g, (_m, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : "";
    })
    .replace(/&colon;/gi, ":")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'");
}

function parseSvgNumericAttr(tag: string, attr: string): number | null {
  const re = new RegExp(`\\b${attr}\\s*=\\s*["']\\s*(\\d+(?:\\.\\d+)?)(?:px)?\\s*["']`, "i");
  const match = re.exec(tag);
  if (!match) return null;
  const n = Math.round(Number(match[1]));
  return Number.isFinite(n) && n > 0 && n <= 65535 ? n : null;
}

function parseSvgViewBox(tag: string): { width: number | null; height: number | null } {
  const match = /\bviewBox\s*=\s*["']\s*[-+]?\d*\.?\d+[\s,]+[-+]?\d*\.?\d+[\s,]+(\d*\.?\d+)[\s,]+(\d*\.?\d+)\s*["']/i.exec(
    tag,
  );
  if (!match) return { width: null, height: null };
  const w = Math.round(Number(match[1]));
  const h = Math.round(Number(match[2]));
  return {
    width: Number.isFinite(w) && w > 0 && w <= 65535 ? w : null,
    height: Number.isFinite(h) && h > 0 && h <= 65535 ? h : null,
  };
}

function looksLikeSvg(bytes: Uint8Array): boolean {
  const head = Buffer.from(bytes.subarray(0, Math.min(bytes.length, 512)))
    .toString("utf-8")
    .replace(/^\uFEFF/, "")
    .trimStart()
    .toLowerCase();
  if (head.startsWith("<svg")) return true;
  if (head.startsWith("<?xml") && head.includes("<svg")) return true;
  if (head.startsWith("<!doctype svg")) return true;
  return false;
}

function inspectSvgBytes(bytes: Uint8Array): EditedImageInspectionResult {
  const sizeBytes = bytes.byteLength;
  const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
  const shortSha256 = sha256.slice(0, 12);
  const issues: string[] = [];

  if (bytes.includes(0x00)) {
    issues.push("SVG 包含非法空字节（NUL），已拒绝导入。");
  }

  const text = Buffer.from(bytes).toString("utf-8").replace(/^\uFEFF/, "");
  const normalized = decodeXmlEntitiesLight(text);

  const openSvgMatch = /<svg\b[^>]*>/i.exec(text);
  const hasCloseSvg = /<\/svg\s*>/i.test(text);
  if (!openSvgMatch || !hasCloseSvg) {
    issues.push("SVG 缺少完整的 <svg>...</svg> 根元素结构。");
  }

  for (const rule of UNSAFE_SVG_PATTERNS) {
    if (rule.pattern.test(text) || rule.pattern.test(normalized)) {
      issues.push(`SVG 安全校验未通过：${rule.reason}。`);
    }
  }

  let width: number | null = null;
  let height: number | null = null;
  if (openSvgMatch) {
    const tag = openSvgMatch[0];
    width = parseSvgNumericAttr(tag, "width");
    height = parseSvgNumericAttr(tag, "height");
    if (width === null || height === null) {
      const vb = parseSvgViewBox(tag);
      width = width ?? vb.width;
      height = height ?? vb.height;
    }
  }

  const ok = issues.length === 0;
  const dimText = width !== null && height !== null ? `${width}×${height}` : "矢量尺寸";
  return {
    ok,
    format: "svg",
    mimeType: "image/svg+xml",
    sizeBytes,
    sha256,
    shortSha256,
    width,
    height,
    decodable: ok,
    issues,
    summary: ok
      ? `SVG 安全与结构校验通过：${dimText} · ${sizeBytes} B · SHA-256 ${shortSha256}。`
      : issues.join(" "),
  };
}

/**
 * Inspects edited/imported image bytes:
 * - PNG / JPEG / WebP: reuses strict binary decodability, CRC/zlib/SOF/RIFF, dimensions & SHA-256 checks.
 * - SVG: validates well-formed `<svg>...</svg>` root and strictly blocks XSS / active content / external URLs.
 */
export function inspectEditedImageBytes(bytes: Uint8Array): EditedImageInspectionResult {
  if (bytes.byteLength === 0) {
    const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
    return {
      ok: false,
      format: "unknown",
      mimeType: "application/octet-stream",
      sizeBytes: 0,
      sha256,
      shortSha256: sha256.slice(0, 12),
      width: null,
      height: null,
      decodable: false,
      issues: ["图像文件为空（0 字节），无法解码。"],
      summary: "图像文件为空（0 字节），无法解码。",
    };
  }

  if (bytes.byteLength > MAX_IMPORT_BYTES) {
    const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
    return {
      ok: false,
      format: "unknown",
      mimeType: "application/octet-stream",
      sizeBytes: bytes.byteLength,
      sha256,
      shortSha256: sha256.slice(0, 12),
      width: null,
      height: null,
      decodable: false,
      issues: [`图像文件超出上限（${MAX_IMPORT_BYTES} B），已拒绝导入。`],
      summary: "图像文件超出 20 MB 安全上限，已拒绝导入。",
    };
  }

  if (looksLikeSvg(bytes)) {
    return inspectSvgBytes(bytes);
  }

  const bin = inspectFlowImageBytes(bytes);
  return {
    ok: bin.ok,
    format: bin.format,
    mimeType: bin.mimeType,
    sizeBytes: bin.sizeBytes,
    sha256: bin.sha256,
    shortSha256: bin.shortSha256,
    width: bin.width,
    height: bin.height,
    decodable: bin.decodable,
    issues: bin.issues,
    summary: bin.summary,
  };
}

function safeParseStringArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((x): x is string => typeof x === "string")
      : [];
  } catch {
    return [];
  }
}

function computeFileSha256(filePath: string): string {
  const bytes = fs.readFileSync(filePath);
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function isPathInsideRoot(candidateReal: string, rootReal: string): boolean {
  const rel = path.relative(rootReal, candidateReal);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function normalizeRelativeDisplayPath(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\/+/, "");
}

function mapRowToView(row: StoredFlowImageVersionRow): FlowImageVersionView {
  const op = row.operation;
  const opLabel =
    op === "original" ? "原图" : FLOW_IMAGE_EDIT_OPERATION_LABELS[op] ?? String(op);
  const origin = row.origin;
  const status = row.status;
  const sha256 = row.sha256 ?? null;
  const width = row.width !== null ? Number(row.width) : null;
  const height = row.height !== null ? Number(row.height) : null;

  return {
    versionId: row.version_id,
    versionNumber: Number(row.version_number),
    projectId: row.project_id,
    jobId: row.job_id ?? null,
    sourceArtifactId: row.source_artifact_id,
    sourceImageId: row.source_image_id,
    parentVersionId: row.parent_version_id ?? null,
    sourceSha256: row.source_sha256,
    operation: op,
    operationLabel: opLabel,
    origin,
    originLabel: FLOW_IMAGE_VERSION_ORIGIN_LABELS[origin] ?? origin,
    instruction: row.instruction,
    extraRefLabels: safeParseStringArray(row.extra_ref_labels_json),
    provider: "flow",
    accountAlias: row.account_alias,
    creditPool: row.credit_pool ?? null,
    creditsCharged: Number(row.credits_charged),
    relativePath: row.relative_path ?? null,
    mimeType: row.mime_type ?? null,
    sizeBytes: row.size_bytes !== null ? Number(row.size_bytes) : null,
    sha256,
    shortSha256: sha256 ? sha256.slice(0, 12) : null,
    width,
    height,
    dimensionsDisplay:
      width !== null && height !== null ? `${width}×${height}` : "未核验",
    status,
    statusLabel: FLOW_IMAGE_VERSION_STATUS_LABELS[status] ?? status,
    decodable: row.decodable === null ? null : Boolean(row.decodable),
    errorReason: row.error_reason ?? null,
    handoffRef: row.handoff_ref ?? null,
    officialUrl: FLOW_OFFICIAL_URL,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function writeFileAtomically(targetPath: string, bytes: Uint8Array): void {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.part-${crypto.randomBytes(6).toString("hex")}`;
  try {
    fs.writeFileSync(tmpPath, bytes, { flag: "wx" });
    fs.renameSync(tmpPath, targetPath);
  } catch (error) {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {
      // ignore cleanup errors
    }
    throw error;
  }
}

export class FlowImageEditor {
  private readonly db: HubDatabase;
  private editDriver?: FlowImageEditDriver;
  private readonly flowDisabled: () => boolean;
  private readonly clock: () => Date;
  private readonly dailyLimitByOperation: Partial<Record<FlowImageEditOperation, number>>;

  constructor(options: FlowImageEditorOptions) {
    this.db = options.db;
    this.editDriver = options.editDriver;
    this.flowDisabled =
      options.flowDisabled ??
      (() => {
        const disabled = process.env.AI_HUB_FLOW_DISABLED?.trim().toLowerCase();
        const enabled = process.env.AI_HUB_FLOW_ENABLED?.trim().toLowerCase();
        return disabled === "true" || disabled === "1" || enabled === "false" || enabled === "0";
      });
    this.clock = options.clock ?? (() => new Date());
    this.dailyLimitByOperation = options.dailyLimitByOperation ?? {};
    ensureFlowImageVersionsSchema(this.db);
  }

  setEditDriver(driver?: FlowImageEditDriver): void {
    this.editDriver = driver;
  }

  private getAllowedInputDirs(projectId: string): StoredAllowedDir[] {
    const policyRow = this.db
      .getConnection()
      .prepare("SELECT policy_version, revoked_at FROM project_policies WHERE project_id = ?")
      .get(projectId) as { policy_version: number; revoked_at: string | null } | undefined;
    if (!policyRow || policyRow.policy_version <= 0 || Boolean(policyRow.revoked_at)) {
      return [];
    }
    const rows = this.db
      .getConnection()
      .prepare(
        `SELECT dir_id, label, real_path, path_fingerprint, created_at
         FROM project_allowed_dirs
         WHERE project_id = ?
         ORDER BY created_at ASC, dir_id ASC`,
      )
      .all(projectId) as Array<{
      dir_id: string;
      label: string;
      real_path: string;
      path_fingerprint: string;
      created_at: string;
    }>;

    return rows.map((r) => ({
      dirId: r.dir_id,
      label: r.label,
      realPath: r.real_path,
      pathFingerprint: r.path_fingerprint,
      createdAt: r.created_at,
    }));
  }

  private getPolicyAccountAlias(projectId: string): string {
    const row = this.db
      .getConnection()
      .prepare("SELECT account_alias FROM project_policies WHERE project_id = ?")
      .get(projectId) as { account_alias: string | null } | undefined;
    return row?.account_alias?.trim() || "";
  }

  private getProjectOutputRoot(
    projectId: string,
    relativePathHint?: string | null,
  ): { rootDir: string; scopePrefix: string } {
    const wsRoot = this.db.getProjectWorkspaceRealPath(projectId);
    const row = this.db
      .getConnection()
      .prepare("SELECT output_dir_scope FROM project_policies WHERE project_id = ?")
      .get(projectId) as { output_dir_scope: string | null } | undefined;
    const scopePrefix = normalizeRelativeDisplayPath(row?.output_dir_scope || "AIHub/outputs");

    if (wsRoot) {
      return { rootDir: wsRoot, scopePrefix };
    }
    const cleanHint = relativePathHint ? normalizeRelativeDisplayPath(relativePathHint) : "";
    const def = resolveDefaultSaveDir(this.db);
    if (
      def.absolutePath &&
      cleanHint &&
      !cleanHint.split("/").includes("..") &&
      fs.existsSync(path.resolve(def.absolutePath, cleanHint))
    ) {
      return { rootDir: def.absolutePath, scopePrefix: "edits" };
    }
    if (this.db.dbPath !== ":memory:") {
      const perProjectArtifactsDir = path.join(
        path.dirname(this.db.dbPath),
        "artifacts",
        projectId,
      );
      if (
        (cleanHint &&
          !cleanHint.split("/").includes("..") &&
          fs.existsSync(path.resolve(perProjectArtifactsDir, cleanHint))) ||
        fs.existsSync(perProjectArtifactsDir) ||
        !def.absolutePath
      ) {
        fs.mkdirSync(perProjectArtifactsDir, { recursive: true });
        return { rootDir: perProjectArtifactsDir, scopePrefix };
      }
    }
    if (def.absolutePath) {
      return { rootDir: def.absolutePath, scopePrefix: "edits" };
    }
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: "未能确定当前项目或工具箱的输出目录，无法安全读写图片版本。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请先配置工具箱默认保存目录或绑定有效工作区。",
    });
  }

  private validateExtraReferencePaths(
    projectId: string,
    extraReferencePaths: readonly string[] | undefined,
  ): { resolvedPaths: string[]; labels: string[] } {
    if (!extraReferencePaths || extraReferencePaths.length === 0) {
      return { resolvedPaths: [], labels: [] };
    }

    const allowedDirs = this.getAllowedInputDirs(projectId);
    const resolvedPaths: string[] = [];
    const labels: string[] = [];

    for (const raw of extraReferencePaths) {
      const trimmed = raw.trim();
      if (!trimmed) continue;

      if (!ALLOWED_IMAGE_EXT_RE.test(trimmed)) {
        throw new HubError({
          code: HUB_ERROR_CODES.PATH_FORBIDDEN,
          message: `额外参考图格式不受支持（${sanitizeDisplayText(path.basename(trimmed), 64)}）：仅允许 PNG / JPEG / WebP / SVG 图片。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请选择受支持的图片文件作为参考图。",
        });
      }

      const check = resolveAndValidateAttachmentFile(trimmed, allowedDirs);
      if (!check.allowed) {
        throw new HubError({
          code: HUB_ERROR_CODES.PATH_FORBIDDEN,
          message: `已拦截未授权额外参考图「${check.label}」：${check.reason}`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请先在策略设置中授权该参考图所在目录，或移除未经授权的参考图。",
        });
      }
      resolvedPaths.push(fs.realpathSync(trimmed));
      labels.push(check.label);
    }

    return { resolvedPaths, labels };
  }

  private resolveSafeLocalFile(rootDir: string, relativePath: string): string {
    const cleanRel = normalizeRelativeDisplayPath(relativePath);
    if (!cleanRel || cleanRel.split("/").includes("..")) {
      throw new HubError({
        code: HUB_ERROR_CODES.PATH_FORBIDDEN,
        message: "原图相对路径非法，已阻止目录穿越访问。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请仅选择当前项目输出目录内的 Flow 图片。",
      });
    }

    const rootReal = fs.existsSync(rootDir) ? fs.realpathSync(rootDir) : path.resolve(rootDir);
    const candidate = path.resolve(rootReal, cleanRel);
    let candidateReal: string;
    try {
      const lstat = fs.lstatSync(candidate);
      if (lstat.isSymbolicLink() || !lstat.isFile()) {
        throw new HubError({
          code: HUB_ERROR_CODES.PATH_FORBIDDEN,
          message: "原图路径指向符号链接或非普通文件，已拒绝读取。",
          retryable: false,
          possibleCharge: false,
          nextAction: "请使用当前输出目录内的实体图片文件。",
        });
      }
      candidateReal = fs.realpathSync(candidate);
    } catch (err) {
      if (err instanceof HubError) throw err;
      throw new HubError({
        code: HUB_ERROR_CODES.JOB_NOT_FOUND,
        message: `未找到原图文件（${sanitizeDisplayText(cleanRel, 120)}），无法执行编辑。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请确认原图已成功下载，或先执行补下载原图后再编辑。",
      });
    }

    if (!isPathInsideRoot(candidateReal, rootReal)) {
      throw new HubError({
        code: HUB_ERROR_CODES.PATH_FORBIDDEN,
        message: "原图真实路径超出当前项目允许目录，已拒绝读取。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请仅基于当前项目输出目录内的图片执行编辑。",
      });
    }

    return candidateReal;
  }

  private countDailyUsage(projectId: string, operation: FlowImageEditOperation, now: Date): number {
    const dayPrefix = now.toISOString().slice(0, 10);
    const row = this.db
      .getConnection()
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM flow_image_versions
         WHERE project_id = ?
           AND operation = ?
           AND origin != 'original'
           AND status IN ('completed', 'waiting_web_handoff')
           AND created_at LIKE ?`,
      )
      .get(projectId, operation, `${dayPrefix}%`) as { cnt: number };
    return Number(row?.cnt ?? 0);
  }

  private resolveSourceAndEnsureOriginal(
    projectId: string,
    sourceArtifactId: string,
    parentVersionId?: string,
  ): ResolvedSourceImage {
    const cleanSourceId = sourceArtifactId.trim();
    if (!cleanSourceId) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "请指定要编辑的原图标识（sourceArtifactId）。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请先从 Flow 图片列表或已有版本中选择一张图片。",
      });
    }

    const { rootDir, scopePrefix } = this.getProjectOutputRoot(projectId);
    const conn = this.db.getConnection();
    const nowIso = this.clock().toISOString();

    // 1. Check if caller passed a versionId from flow_image_versions (e.g. continuing from v2)
    let parentRow = parentVersionId?.trim()
      ? (conn
          .prepare(
            "SELECT * FROM flow_image_versions WHERE project_id = ? AND version_id = ?",
          )
          .get(projectId, parentVersionId.trim()) as StoredFlowImageVersionRow | undefined)
      : undefined;

    const directVersionRow = conn
      .prepare(
        "SELECT * FROM flow_image_versions WHERE project_id = ? AND version_id = ?",
      )
      .get(projectId, cleanSourceId) as StoredFlowImageVersionRow | undefined;

    if (directVersionRow) {
      if (!parentRow) {
        parentRow = directVersionRow;
      }
      const rootOriginalRow = conn
        .prepare(
          `SELECT * FROM flow_image_versions
           WHERE project_id = ? AND source_artifact_id = ? AND version_number = 1
           LIMIT 1`,
        )
        .get(projectId, directVersionRow.source_artifact_id) as
        | StoredFlowImageVersionRow
        | undefined;

      const activeRow = parentRow;
      if (!activeRow.relative_path || activeRow.status !== "completed") {
        throw new HubError({
          code: HUB_ERROR_CODES.INVALID_INPUT,
          message: `所选基础版本 ${activeRow.version_id} 尚未完成或缺少本地文件，无法继续编辑。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请选择已完成且可解码的原图或衍生版本继续编辑。",
        });
      }
      const activeOutput = this.getProjectOutputRoot(projectId, activeRow.relative_path);
      const activePath = this.resolveSafeLocalFile(activeOutput.rootDir, activeRow.relative_path);
      const bytes = fs.readFileSync(activePath);
      const inspected = inspectEditedImageBytes(bytes);
      if (!inspected.ok || inspected.format === "unknown") {
        throw new HubError({
          code: HUB_ERROR_CODES.INVALID_INPUT,
          message: `基础图片校验失败：${inspected.summary}`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请先修复或重新选择有效的图片版本。",
        });
      }
      const origSha = rootOriginalRow?.source_sha256 ?? activeRow.source_sha256;
      return {
        sourceArtifactId: activeRow.source_artifact_id,
        sourceImageId: activeRow.source_image_id,
        jobId: activeRow.job_id,
        parentVersionId: activeRow.version_id,
        parentVersionNumber: Number(activeRow.version_number),
        sourceOriginalSha256: origSha,
        activeSourcePath: activePath,
        activeSourceSha256: inspected.sha256,
        activeRelativePath: activeRow.relative_path,
        format: inspected.format,
        mimeType: inspected.mimeType,
        width: inspected.width,
        height: inspected.height,
        sizeBytes: inspected.sizeBytes,
        accountAlias: activeRow.account_alias || this.getPolicyAccountAlias(projectId) || "未绑定",
        outputRootDir: activeOutput.rootDir,
        outputScopePrefix: activeOutput.scopePrefix,
      };
    }

    // 2. Otherwise look up original in flow_image_versions by source_artifact_id / source_image_id
    let origRow = conn
      .prepare(
        `SELECT * FROM flow_image_versions
         WHERE project_id = ?
           AND (source_artifact_id = ? OR source_image_id = ?)
           AND version_number = 1
         LIMIT 1`,
      )
      .get(projectId, cleanSourceId, cleanSourceId) as StoredFlowImageVersionRow | undefined;

    if (!origRow) {
      // 3. Look up in job_artifacts (strictly within project)
      const artRow = conn
        .prepare(
          `SELECT artifact_id, job_id, step_id, relative_path, mime_type, sha256, size_bytes
           FROM job_artifacts
           WHERE project_id = ? AND artifact_id = ? AND platform = 'flow'
           LIMIT 1`,
        )
        .get(projectId, cleanSourceId) as
        | {
            artifact_id: string;
            job_id: string;
            step_id: string;
            relative_path: string;
            mime_type: string;
            sha256: string;
            size_bytes: number;
          }
        | undefined;

      // 4. Or look up in flow_image_items (by item_id or step_id)
      let flowItemRow:
        | {
            item_id: string;
            job_id: string;
            step_id: string;
            relative_path: string | null;
            mime_type: string | null;
            sha256: string | null;
            size_bytes: number | null;
          }
        | undefined;

      if (!artRow) {
        try {
          flowItemRow = conn
            .prepare(
              `SELECT item_id, job_id, step_id, relative_path, mime_type, sha256, size_bytes
               FROM flow_image_items
               WHERE project_id = ? AND (item_id = ? OR step_id = ?)
               ORDER BY updated_at DESC
               LIMIT 1`,
            )
            .get(projectId, cleanSourceId, cleanSourceId) as typeof flowItemRow;
        } catch {
          flowItemRow = undefined;
        }
      }

      const relPath = artRow?.relative_path ?? flowItemRow?.relative_path ?? null;
      if (!relPath) {
        throw new HubError({
          code: HUB_ERROR_CODES.JOB_NOT_FOUND,
          message: `未在当前项目中找到 Flow 原图「${sanitizeDisplayText(cleanSourceId, 64)}」。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请先选择已生成并归档到本地的 Flow 图片（禁止跨项目引用）。",
        });
      }

      const artOutput = this.getProjectOutputRoot(projectId, relPath);
      const realPath = this.resolveSafeLocalFile(artOutput.rootDir, relPath);
      const bytes = fs.readFileSync(realPath);
      const inspected = inspectEditedImageBytes(bytes);
      if (!inspected.ok || inspected.format === "unknown") {
        throw new HubError({
          code: HUB_ERROR_CODES.INVALID_INPUT,
          message: `原图校验未通过：${inspected.summary}`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请先补下载或修复损坏原图后再编辑。",
        });
      }

      const expectedSha = artRow?.sha256 ?? flowItemRow?.sha256 ?? null;
      if (expectedSha && expectedSha.toLowerCase() !== inspected.sha256.toLowerCase()) {
        throw new HubError({
          code: HUB_ERROR_CODES.INVALID_INPUT,
          message: `原图 SHA-256 与归档记录不一致（记录 ${expectedSha.slice(0, 12)}，实测 ${inspected.shortSha256}），已阻止编辑以保护原件。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请核对原图文件完整性或执行补下载。",
        });
      }

      const sourceArtifact = artRow?.artifact_id ?? flowItemRow!.item_id;
      const sourceImageId = flowItemRow?.item_id ?? artRow!.step_id;
      const jobId = artRow?.job_id ?? flowItemRow!.job_id;
      const acct = this.getPolicyAccountAlias(projectId) || "未绑定";
      const v1Id = `fiv_${crypto.randomBytes(6).toString("hex")}`;

      conn.prepare(
        `INSERT INTO flow_image_versions (
          version_id, version_number, project_id, job_id,
          source_artifact_id, source_image_id, parent_version_id, source_sha256,
          operation, origin, instruction, extra_ref_labels_json,
          provider, account_alias, credit_pool, credits_charged,
          relative_path, mime_type, size_bytes, sha256, width, height,
          status, decodable, error_reason, handoff_ref, created_at, updated_at
        ) VALUES (?, 1, ?, ?, ?, ?, NULL, ?, 'original', 'original', '', '[]', 'flow', ?, NULL, 0, ?, ?, ?, ?, ?, ?, 'completed', 1, NULL, NULL, ?, ?)`,
      ).run(
        v1Id,
        projectId,
        jobId,
        sourceArtifact,
        sourceImageId,
        inspected.sha256,
        acct,
        normalizeRelativeDisplayPath(relPath),
        inspected.mimeType,
        inspected.sizeBytes,
        inspected.sha256,
        inspected.width,
        inspected.height,
        nowIso,
        nowIso,
      );

      origRow = conn
        .prepare("SELECT * FROM flow_image_versions WHERE version_id = ?")
        .get(v1Id) as unknown as StoredFlowImageVersionRow;
    }

    const activeRow = parentRow ?? origRow;
    if (parentRow && parentRow.source_artifact_id !== origRow.source_artifact_id) {
      throw new HubError({
        code: HUB_ERROR_CODES.POLICY_CONFLICT,
        message: "父版本与原图引用不属于同一谱系树，已阻止错链编辑。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请选择属于同一原图谱系的版本作为 parentVersionId。",
      });
    }

    if (!activeRow.relative_path || activeRow.status !== "completed") {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: `所选版本 ${activeRow.version_id} 尚未完成或缺少本地文件。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请选择已完成且可解码的版本继续编辑。",
      });
    }

    const finalOutput = this.getProjectOutputRoot(projectId, activeRow.relative_path);
    const activePath = this.resolveSafeLocalFile(finalOutput.rootDir, activeRow.relative_path);
    const bytes = fs.readFileSync(activePath);
    const inspected = inspectEditedImageBytes(bytes);
    if (!inspected.ok || inspected.format === "unknown") {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: `原图/父版本文件校验未通过：${inspected.summary}`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请先修复或重新选择有效的图片版本。",
      });
    }

    return {
      sourceArtifactId: origRow.source_artifact_id,
      sourceImageId: origRow.source_image_id,
      jobId: activeRow.job_id ?? origRow.job_id,
      parentVersionId: activeRow.version_id,
      parentVersionNumber: Number(activeRow.version_number),
      sourceOriginalSha256: origRow.source_sha256,
      activeSourcePath: activePath,
      activeSourceSha256: inspected.sha256,
      activeRelativePath: activeRow.relative_path,
      format: inspected.format,
      mimeType: inspected.mimeType,
      width: inspected.width,
      height: inspected.height,
      sizeBytes: inspected.sizeBytes,
      accountAlias: activeRow.account_alias || this.getPolicyAccountAlias(projectId) || "未绑定",
      outputRootDir: finalOutput.rootDir,
      outputScopePrefix: finalOutput.scopePrefix,
    };
  }

  inspectCapability(input: InspectFlowImageEditInput): FlowImageEditCapabilityView {
    assertFlowEditProvider(input.provider);
    if (!isValidOperation(input.operation)) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: `不支持的 Flow 图片编辑操作：${sanitizeDisplayText(String(input.operation), 48)}`,
        retryable: false,
        possibleCharge: false,
        nextAction: `请使用以下操作之一：${FLOW_IMAGE_EDIT_OPERATIONS.join(" / ")}`,
      });
    }

    const now = this.clock();
    const nowIso = now.toISOString();
    const op = input.operation;
    const opLabel = FLOW_IMAGE_EDIT_OPERATION_LABELS[op];
    const acct =
      input.accountAlias?.trim() || this.getPolicyAccountAlias(input.projectId) || "未绑定";
    const dailyLimit =
      input.dailyCountLimit ?? this.dailyLimitByOperation[op] ?? DEFAULT_DAILY_EDIT_LIMIT;
    const dailyUsed = this.countDailyUsage(input.projectId, op, now);
    const dailyRemaining = Math.max(0, dailyLimit - dailyUsed);
    const estimatedCredits = OPERATION_DEFAULT_CREDITS[op];
    const creditPool = input.creditPool ?? "daily_flow_credits";

    let sourceArtifactId: string | null = input.sourceArtifactId?.trim() || null;
    let sourceSha256: string | null = null;
    let sourceFormat: string | null = null;
    let sourceDimensions: string | null = null;

    if (sourceArtifactId) {
      const resolved = this.resolveSourceAndEnsureOriginal(input.projectId, sourceArtifactId);
      sourceArtifactId = resolved.sourceArtifactId;
      sourceSha256 = resolved.activeSourceSha256;
      sourceFormat = resolved.format;
      sourceDimensions =
        resolved.width !== null && resolved.height !== null
          ? `${resolved.width}×${resolved.height}`
          : "矢量尺寸";
    }

    // Check extra reference authorization before declaring executable
    if (input.extraReferencePaths && input.extraReferencePaths.length > 0) {
      try {
        this.validateExtraReferencePaths(input.projectId, input.extraReferencePaths);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          operation: op,
          operationLabel: opLabel,
          supported: false,
          channel: "blocked",
          channelLabel: FLOW_IMAGE_EDIT_CHANNEL_LABELS.blocked,
          accountAlias: acct,
          providerLocked: "flow",
          dailyCountLimit: dailyLimit,
          dailyCountUsed: dailyUsed,
          dailyCountRemaining: dailyRemaining,
          estimatedCredits,
          creditPool,
          requiresWebMaskEditor: op === "inpaint_local",
          supportsExtraReferences: op === "reference_edit" || op === "inpaint_local",
          sourceArtifactId,
          sourceSha256,
          sourceFormat,
          sourceDimensions,
          reason: msg,
          nextAction: "请移除未经授权的参考图，或在策略设置中授权对应目录后重试。",
          checkedAt: nowIso,
        };
      }
    }

    // 1. Flow disabled globally
    if (this.flowDisabled()) {
      return {
        operation: op,
        operationLabel: opLabel,
        supported: false,
        channel: "blocked",
        channelLabel: FLOW_IMAGE_EDIT_CHANNEL_LABELS.blocked,
        accountAlias: acct,
        providerLocked: "flow",
        dailyCountLimit: dailyLimit,
        dailyCountUsed: dailyUsed,
        dailyCountRemaining: dailyRemaining,
        estimatedCredits,
        creditPool,
        requiresWebMaskEditor: op === "inpaint_local",
        supportsExtraReferences: op === "reference_edit" || op === "inpaint_local",
        sourceArtifactId,
        sourceSha256,
        sourceFormat,
        sourceDimensions,
        reason: "Flow 接入已单独禁用，当前不可执行图片编辑。",
        nextAction: "如需使用请取消禁用 AI_HUB_FLOW_DISABLED，或前往 Flow 官方网页操作。",
        checkedAt: nowIso,
      };
    }

    // 2. Daily count limit reached
    if (dailyUsed >= dailyLimit) {
      return {
        operation: op,
        operationLabel: opLabel,
        supported: true,
        channel: "blocked",
        channelLabel: FLOW_IMAGE_EDIT_CHANNEL_LABELS.blocked,
        accountAlias: acct,
        providerLocked: "flow",
        dailyCountLimit: dailyLimit,
        dailyCountUsed: dailyUsed,
        dailyCountRemaining: 0,
        estimatedCredits,
        creditPool,
        requiresWebMaskEditor: op === "inpaint_local",
        supportsExtraReferences: op === "reference_edit" || op === "inpaint_local",
        sourceArtifactId,
        sourceSha256,
        sourceFormat,
        sourceDimensions,
        reason: `今日「${opLabel}」次数已达上限（${dailyUsed}/${dailyLimit} 次），已阻止继续提交。`,
        nextAction: "请等待次日重置，或由本人在设置中核对并调整单日次数上限。",
        checkedAt: nowIso,
      };
    }

    // 3. Incompatible input format checks
    if (op === "upscale" && sourceFormat === "svg") {
      return {
        operation: op,
        operationLabel: opLabel,
        supported: false,
        channel: "blocked",
        channelLabel: FLOW_IMAGE_EDIT_CHANNEL_LABELS.blocked,
        accountAlias: acct,
        providerLocked: "flow",
        dailyCountLimit: dailyLimit,
        dailyCountUsed: dailyUsed,
        dailyCountRemaining: dailyRemaining,
        estimatedCredits: 0,
        creditPool,
        requiresWebMaskEditor: false,
        supportsExtraReferences: false,
        sourceArtifactId,
        sourceSha256,
        sourceFormat,
        sourceDimensions,
        reason: "SVG 为矢量格式，无需执行像素放大（upscale）。",
        nextAction: "请选择 PNG / JPEG / WebP 位图进行放大，或改用「SVG 编辑」操作。",
        checkedAt: nowIso,
      };
    }

    // 4. Credit sufficiency check when caller reports available balance
    if (
      typeof input.availableCredits === "number" &&
      Number.isFinite(input.availableCredits) &&
      estimatedCredits > 0 &&
      input.availableCredits < estimatedCredits
    ) {
      return {
        operation: op,
        operationLabel: opLabel,
        supported: true,
        channel: "blocked",
        channelLabel: FLOW_IMAGE_EDIT_CHANNEL_LABELS.blocked,
        accountAlias: acct,
        providerLocked: "flow",
        dailyCountLimit: dailyLimit,
        dailyCountUsed: dailyUsed,
        dailyCountRemaining: dailyRemaining,
        estimatedCredits,
        creditPool,
        requiresWebMaskEditor: op === "inpaint_local",
        supportsExtraReferences: op === "reference_edit" || op === "inpaint_local",
        sourceArtifactId,
        sourceSha256,
        sourceFormat,
        sourceDimensions,
        reason: `当前所选积分池可用余额不足（需 ${estimatedCredits} 积分，可用 ${input.availableCredits} 积分；绝不自动补扣其他 AI 积分）。`,
        nextAction: "请切换至有余额的已授权积分池，或等待积分重置后重试。",
        checkedAt: nowIso,
      };
    }

    // 5. Honest per-operation execution channel routing
    let channel: FlowImageEditChannel;
    let reason: string;
    let nextAction: string;

    if (op === "svg_edit") {
      channel = "web_handoff";
      reason =
        "Flow / 隔离版 gflow-cli 不提供直接矢量 SVG 编辑接口，已诚实路由至网页接手，导入结果时将执行严格 SVG 安全（防脚本/XSS）与结构校验。";
      nextAction = "准备网页接手引用后在 Flow 或矢量编辑器中修改，再将结果导回当前原图谱系。";
    } else if (op === "inpaint_local") {
      if (this.editDriver?.supportsInpaint) {
        channel = "direct";
        reason = `账号「${acct}」已就绪，当前受控编辑驱动支持局部修改（锁定 --provider flow，原图只读保护）。`;
        nextAction = "可执行局部修改并自动生成新版本。";
      } else {
        channel = "web_handoff";
        reason =
          "当前隔离版 gflow-cli 缺乏交互式局部蒙版编辑器，已诚实路由至 Flow 网页接手（绝不伪造局部编辑能力）。";
        nextAction = "点击准备网页接手，在 Flow 网页完成局部修改后导回结果并校验归属。";
      }
    } else if (op === "upscale") {
      if (this.editDriver && this.editDriver.supportsUpscale !== false) {
        channel = "direct";
        reason = `账号「${acct}」可执行放大（锁定 --provider flow，预计 ${estimatedCredits} 积分，今日剩余 ${dailyRemaining}/${dailyLimit} 次）。`;
        nextAction = "可执行放大并保留原图对照版本。";
      } else {
        channel = "web_handoff";
        reason =
          "当前未连接支持直连放大的隔离版 Flow 编辑驱动，已路由至网页接手以保留原图与版本归属。";
        nextAction = "准备网页接手并在 Flow 网页放大后导回结果。";
      }
    } else if (op === "extract_asset") {
      if (this.editDriver && this.editDriver.supportsExtractAsset !== false) {
        channel = "direct";
        reason = `账号「${acct}」可执行素材提取（锁定 --provider flow，预计 ${estimatedCredits} 积分，今日剩余 ${dailyRemaining}/${dailyLimit} 次）。`;
        nextAction = "可执行素材提取并写入独立衍生版本。";
      } else {
        channel = "web_handoff";
        reason =
          "当前未连接支持直连提取素材的隔离版 Flow 编辑驱动，已路由至网页接手。";
        nextAction = "准备网页接手并在 Flow 网页提取素材后导回结果。";
      }
    } else {
      // reference_edit
      if (this.editDriver && this.editDriver.supportsDirectEdit !== false) {
        channel = "direct";
        reason = `账号「${acct}」可执行参考改图（锁定 --provider flow，预计 ${estimatedCredits} 积分，今日剩余 ${dailyRemaining}/${dailyLimit} 次）。`;
        nextAction = "可执行参考改图并保留原图及父版本链。";
      } else {
        channel = "web_handoff";
        reason =
          "当前未连接支持直连改图的隔离版 Flow 编辑驱动，已路由至网页接手。";
        nextAction = "准备网页接手并在 Flow 网页完成改图后导回结果。";
      }
    }

    return {
      operation: op,
      operationLabel: opLabel,
      supported: true,
      channel,
      channelLabel: FLOW_IMAGE_EDIT_CHANNEL_LABELS[channel],
      accountAlias: acct,
      providerLocked: "flow",
      dailyCountLimit: dailyLimit,
      dailyCountUsed: dailyUsed,
      dailyCountRemaining: dailyRemaining,
      estimatedCredits,
      creditPool,
      requiresWebMaskEditor: op === "inpaint_local",
      supportsExtraReferences: op === "reference_edit" || op === "inpaint_local",
      sourceArtifactId,
      sourceSha256,
      sourceFormat,
      sourceDimensions,
      reason,
      nextAction,
      checkedAt: nowIso,
    };
  }

  private getNextVersionNumber(projectId: string, sourceArtifactId: string): number {
    const row = this.db
      .getConnection()
      .prepare(
        `SELECT MAX(version_number) AS max_ver
         FROM flow_image_versions
         WHERE project_id = ? AND source_artifact_id = ?`,
      )
      .get(projectId, sourceArtifactId) as { max_ver: number | null };
    return Number(row?.max_ver ?? 1) + 1;
  }

  private buildVersionOutputPath(
    source: ResolvedSourceImage,
    versionNumber: number,
    operation: string,
    format: string,
  ): { absolutePath: string; relativePath: string } {
    const ext = OPERATION_EXT_MAP.get(format) ?? ".png";
    const shortId = crypto.randomBytes(4).toString("hex");
    const safeBase = source.sourceImageId
      .replace(/[^a-zA-Z0-9._-]/g, "_")
      .slice(0, 32) || "flow_img";
    const fileName = `${safeBase}-v${versionNumber}-${operation}-${shortId}${ext}`;
    const relDir = normalizeRelativeDisplayPath(
      path.posix.join(source.outputScopePrefix, "edits"),
    );
    const relativePath = `${relDir}/${fileName}`;
    const absolutePath = path.resolve(source.outputRootDir, relativePath);

    // Absolute safety guarantee: never collide with original source path
    if (path.resolve(absolutePath) === path.resolve(source.activeSourcePath)) {
      const altName = `${safeBase}-v${versionNumber}-${operation}-${crypto.randomBytes(6).toString("hex")}${ext}`;
      const altRel = `${relDir}/${altName}`;
      return {
        relativePath: altRel,
        absolutePath: path.resolve(source.outputRootDir, altRel),
      };
    }
    return { absolutePath, relativePath };
  }

  private assertOriginalUntouched(sourcePath: string, expectedSha256: string): void {
    if (!fs.existsSync(sourcePath)) {
      throw new HubError({
        code: HUB_ERROR_CODES.INTERNAL_ERROR,
        message: "严重告警：检测到原图文件缺失，已中止版本写入。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请检查输出目录文件权限与备份。",
      });
    }
    const currentSha = computeFileSha256(sourcePath);
    if (currentSha.toLowerCase() !== expectedSha256.toLowerCase()) {
      throw new HubError({
        code: HUB_ERROR_CODES.INTERNAL_ERROR,
        message: "严重告警：检测到原图 SHA-256 发生变化，已拒绝覆盖原件。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请立即核对原图完整性。",
      });
    }
  }

  async executeOrPrepareEdit(
    input: ExecuteFlowImageEditInput,
  ): Promise<FlowImageEditExecuteResult> {
    // 1. Strict provider lock BEFORE anything else
    assertFlowEditProvider(input.provider);

    if (!isValidOperation(input.operation)) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: `不支持的 Flow 图片编辑操作：${sanitizeDisplayText(String(input.operation), 48)}`,
        retryable: false,
        possibleCharge: false,
        nextAction: `请使用以下操作之一：${FLOW_IMAGE_EDIT_OPERATIONS.join(" / ")}`,
      });
    }

    // 2. Strict extra reference authorization check (throws PATH_FORBIDDEN on unauthorized ref)
    const validatedRefs = this.validateExtraReferencePaths(
      input.projectId,
      input.extraReferencePaths,
    );

    // 3. Resolve source image & ensure immutable v1 original row exists
    const source = this.resolveSourceAndEnsureOriginal(
      input.projectId,
      input.sourceArtifactId,
      input.parentVersionId,
    );

    // 4. Per-operation capability & limit check
    const capability = this.inspectCapability({
      projectId: input.projectId,
      operation: input.operation,
      sourceArtifactId: source.parentVersionId,
      provider: "flow",
      accountAlias: input.accountAlias ?? source.accountAlias,
      creditPool: input.creditPool,
      availableCredits: input.availableCredits,
      dailyCountLimit: input.dailyCountLimit,
    });

    const nowIso = this.clock().toISOString();
    const safeInstruction = sanitizeDisplayText(input.instruction.trim(), 500);
    const conn = this.db.getConnection();

    // Blocked -> zero file writes, original 100% untouched
    if (capability.channel === "blocked") {
      this.assertOriginalUntouched(source.activeSourcePath, source.activeSourceSha256);
      return {
        ok: false,
        operation: input.operation,
        channel: "blocked",
        channelLabel: FLOW_IMAGE_EDIT_CHANNEL_LABELS.blocked,
        reason: capability.reason,
        nextAction: capability.nextAction,
        capability,
        originalPreserved: true,
        originalSha256: source.sourceOriginalSha256,
        provider: "flow",
        officialUrl: FLOW_OFFICIAL_URL,
      };
    }

    const versionNumber = this.getNextVersionNumber(input.projectId, source.sourceArtifactId);
    const versionId = `fiv_${crypto.randomBytes(6).toString("hex")}`;

    // Web handoff -> persist pending version record attributed to original image & lineage
    if (capability.channel === "web_handoff") {
      const handoffRef = `flow_edit_${crypto.randomBytes(6).toString("hex")}`;
      conn.prepare(
        `INSERT INTO flow_image_versions (
          version_id, version_number, project_id, job_id,
          source_artifact_id, source_image_id, parent_version_id, source_sha256,
          operation, origin, instruction, extra_ref_labels_json,
          provider, account_alias, credit_pool, credits_charged,
          relative_path, mime_type, size_bytes, sha256, width, height,
          status, decodable, error_reason, handoff_ref, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'web_handoff_import', ?, ?, 'flow', ?, ?, 0, NULL, NULL, NULL, NULL, NULL, NULL, 'waiting_web_handoff', NULL, NULL, ?, ?, ?)`,
      ).run(
        versionId,
        versionNumber,
        input.projectId,
        input.jobId ?? source.jobId,
        source.sourceArtifactId,
        source.sourceImageId,
        source.parentVersionId,
        source.sourceOriginalSha256,
        input.operation,
        safeInstruction,
        JSON.stringify(validatedRefs.labels),
        capability.accountAlias,
        capability.creditPool,
        handoffRef,
        nowIso,
        nowIso,
      );

      this.assertOriginalUntouched(source.activeSourcePath, source.activeSourceSha256);
      const saved = conn
        .prepare("SELECT * FROM flow_image_versions WHERE version_id = ?")
        .get(versionId) as unknown as StoredFlowImageVersionRow;

      return {
        ok: true,
        operation: input.operation,
        channel: "web_handoff",
        channelLabel: FLOW_IMAGE_EDIT_CHANNEL_LABELS.web_handoff,
        reason: capability.reason,
        nextAction: capability.nextAction,
        capability,
        version: mapRowToView(saved),
        handoffRef,
        originalPreserved: true,
        originalSha256: source.sourceOriginalSha256,
        provider: "flow",
        officialUrl: FLOW_OFFICIAL_URL,
      };
    }

    // Direct execution via controlled/CLI edit driver
    const plannedOut = this.buildVersionOutputPath(
      source,
      versionNumber,
      input.operation,
      source.format,
    );

    try {
      const driverResult = await this.editDriver!.executeEdit({
        operation: input.operation,
        provider: "flow",
        accountAlias: capability.accountAlias,
        sourceArtifactId: source.sourceArtifactId,
        sourcePath: source.activeSourcePath,
        sourceSha256: source.activeSourceSha256,
        parentVersionId: source.parentVersionId,
        versionNumber,
        instruction: safeInstruction,
        extraRefPaths: validatedRefs.resolvedPaths,
        outputPath: plannedOut.absolutePath,
        upscaleFactor: input.upscaleFactor,
        creditPool: capability.creditPool,
      });

      // Verify original NEVER mutated during driver run
      this.assertOriginalUntouched(source.activeSourcePath, source.activeSourceSha256);

      const inspected = inspectEditedImageBytes(driverResult.bytes);
      if (!inspected.ok || inspected.format === "unknown") {
        throw new HubError({
          code: HUB_ERROR_CODES.INVALID_INPUT,
          message: `编辑结果校验失败（原图未受影响）：${inspected.summary}`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请重试或改用网页接手导入合法图片。",
        });
      }

      const finalOut =
        inspected.format === source.format
          ? plannedOut
          : this.buildVersionOutputPath(
              source,
              versionNumber,
              input.operation,
              inspected.format,
            );

      writeFileAtomically(finalOut.absolutePath, driverResult.bytes);
      this.assertOriginalUntouched(source.activeSourcePath, source.activeSourceSha256);

      const charged =
        typeof driverResult.creditsCharged === "number" &&
        Number.isFinite(driverResult.creditsCharged) &&
        driverResult.creditsCharged >= 0
          ? driverResult.creditsCharged
          : capability.estimatedCredits;

      conn.prepare(
        `INSERT INTO flow_image_versions (
          version_id, version_number, project_id, job_id,
          source_artifact_id, source_image_id, parent_version_id, source_sha256,
          operation, origin, instruction, extra_ref_labels_json,
          provider, account_alias, credit_pool, credits_charged,
          relative_path, mime_type, size_bytes, sha256, width, height,
          status, decodable, error_reason, handoff_ref, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'direct_exec', ?, ?, 'flow', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'completed', 1, NULL, NULL, ?, ?)`,
      ).run(
        versionId,
        versionNumber,
        input.projectId,
        input.jobId ?? source.jobId,
        source.sourceArtifactId,
        source.sourceImageId,
        source.parentVersionId,
        source.sourceOriginalSha256,
        input.operation,
        safeInstruction,
        JSON.stringify(validatedRefs.labels),
        capability.accountAlias,
        capability.creditPool,
        charged,
        finalOut.relativePath,
        inspected.mimeType,
        inspected.sizeBytes,
        inspected.sha256,
        inspected.width,
        inspected.height,
        nowIso,
        nowIso,
      );

      const saved = conn
        .prepare("SELECT * FROM flow_image_versions WHERE version_id = ?")
        .get(versionId) as unknown as StoredFlowImageVersionRow;

      return {
        ok: true,
        operation: input.operation,
        channel: "direct",
        channelLabel: FLOW_IMAGE_EDIT_CHANNEL_LABELS.direct,
        reason: `已完成「${FLOW_IMAGE_EDIT_OPERATION_LABELS[input.operation]}」并生成新版本 v${versionNumber}（原图 SHA-256 ${source.sourceOriginalSha256.slice(0, 12)} 完好保留）。`,
        nextAction: "可对照原图与新版本，或基于此版本继续编辑。",
        capability,
        version: mapRowToView(saved),
        originalPreserved: true,
        originalSha256: source.sourceOriginalSha256,
        provider: "flow",
        officialUrl: FLOW_OFFICIAL_URL,
      };
    } catch (error) {
      // Ensure original image is intact even after failure!
      this.assertOriginalUntouched(source.activeSourcePath, source.activeSourceSha256);
      const errMsg = sanitizeDisplayText(
        error instanceof Error ? error.message : String(error),
        260,
      );

      conn.prepare(
        `INSERT INTO flow_image_versions (
          version_id, version_number, project_id, job_id,
          source_artifact_id, source_image_id, parent_version_id, source_sha256,
          operation, origin, instruction, extra_ref_labels_json,
          provider, account_alias, credit_pool, credits_charged,
          relative_path, mime_type, size_bytes, sha256, width, height,
          status, decodable, error_reason, handoff_ref, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'direct_exec', ?, ?, 'flow', ?, ?, 0, NULL, NULL, NULL, NULL, NULL, NULL, 'failed', NULL, ?, NULL, ?, ?)`,
      ).run(
        versionId,
        versionNumber,
        input.projectId,
        input.jobId ?? source.jobId,
        source.sourceArtifactId,
        source.sourceImageId,
        source.parentVersionId,
        source.sourceOriginalSha256,
        input.operation,
        safeInstruction,
        JSON.stringify(validatedRefs.labels),
        capability.accountAlias,
        capability.creditPool,
        errMsg,
        nowIso,
        nowIso,
      );

      const savedFailed = conn
        .prepare("SELECT * FROM flow_image_versions WHERE version_id = ?")
        .get(versionId) as unknown as StoredFlowImageVersionRow;

      return {
        ok: false,
        operation: input.operation,
        channel: "direct",
        channelLabel: FLOW_IMAGE_EDIT_CHANNEL_LABELS.direct,
        reason: `编辑失败（原图未受影响）：${errMsg}`,
        nextAction: "原图已完整保留，可调整参数重试或改用网页接手。",
        capability,
        version: mapRowToView(savedFailed),
        originalPreserved: true,
        originalSha256: source.sourceOriginalSha256,
        provider: "flow",
        officialUrl: FLOW_OFFICIAL_URL,
      };
    }
  }

  importEditedImage(input: ImportFlowEditedImageInput): FlowImageEditImportResult {
    assertFlowEditProvider(input.provider);

    const conn = this.db.getConnection();
    const nowIso = this.clock().toISOString();

    // 1. Resolve pending handoff record if handoffRef is provided
    let pendingRow: StoredFlowImageVersionRow | undefined;
    if (input.handoffRef?.trim()) {
      const ref = input.handoffRef.trim();
      pendingRow = conn
        .prepare(
          "SELECT * FROM flow_image_versions WHERE project_id = ? AND handoff_ref = ?",
        )
        .get(input.projectId, ref) as StoredFlowImageVersionRow | undefined;

      if (!pendingRow) {
        throw new HubError({
          code: HUB_ERROR_CODES.HANDOFF_NOT_FOUND,
          message: `未在当前项目中找到网页编辑接手记录（${sanitizeDisplayText(ref, 64)}）。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请先通过「执行或准备编辑」生成网页接手引用，再导入对应结果。",
        });
      }

      if (pendingRow.status === "completed") {
        throw new HubError({
          code: HUB_ERROR_CODES.IDEMPOTENCY_CONFLICT,
          message: `网页接手引用 ${sanitizeDisplayText(ref, 64)} 已完成导入，拒绝重复覆盖。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请直接查看已导入的新版本，或重新发起新的编辑接手。",
        });
      }

      // Strict attribution check
      if (
        input.sourceArtifactId?.trim() &&
        input.sourceArtifactId.trim() !== pendingRow.source_artifact_id &&
        input.sourceArtifactId.trim() !== pendingRow.source_image_id &&
        input.sourceArtifactId.trim() !== pendingRow.parent_version_id
      ) {
        throw new HubError({
          code: HUB_ERROR_CODES.HANDOFF_ATTRIBUTION_MISMATCH,
          message: "导入结果指定的原图引用与该网页接手任务不匹配，已拒绝导入。",
          retryable: false,
          possibleCharge: false,
          nextAction: "请核对原图 ID 与接手引用 handoffRef 是否属于同一任务。",
        });
      }

      if (
        input.jobId?.trim() &&
        pendingRow.job_id &&
        input.jobId.trim() !== pendingRow.job_id
      ) {
        throw new HubError({
          code: HUB_ERROR_CODES.HANDOFF_ATTRIBUTION_MISMATCH,
          message: "导入结果指定的 jobId 与原网页编辑任务不匹配，已拒绝导入。",
          retryable: false,
          possibleCharge: false,
          nextAction: "请核对导入结果所属任务，避免跨任务误挂。",
        });
      }
    }

    const effectiveSourceId =
      pendingRow?.parent_version_id ??
      pendingRow?.source_artifact_id ??
      input.parentVersionId?.trim() ??
      input.sourceArtifactId?.trim() ??
      "";

    if (!effectiveSourceId) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "导入网页编辑结果必须指定 handoffRef 或 sourceArtifactId。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请提供要归属的原图标识或接手引用。",
      });
    }

    const source = this.resolveSourceAndEnsureOriginal(
      input.projectId,
      effectiveSourceId,
      pendingRow?.parent_version_id ?? input.parentVersionId,
    );

    if (input.jobId?.trim() && source.jobId && input.jobId.trim() !== source.jobId) {
      throw new HubError({
        code: HUB_ERROR_CODES.HANDOFF_ATTRIBUTION_MISMATCH,
        message: "导入结果指定的 jobId 与原图所属任务不一致，已拒绝导入。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请仅将网页编辑结果导入其对应的原图任务。",
      });
    }

    // 2. Read imported image bytes from authorized filePath OR base64Data
    let bytes: Buffer;
    if (input.filePath?.trim()) {
      const allowedDirs = this.getAllowedInputDirs(input.projectId);
      const check = resolveAndValidateAttachmentFile(input.filePath.trim(), allowedDirs);
      if (!check.allowed) {
        throw new HubError({
          code: HUB_ERROR_CODES.PATH_FORBIDDEN,
          message: `导入文件未通过目录授权校验：${check.reason}`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请将网页下载的编辑图放入已授权输入目录后导入，或通过受控内容传入。",
        });
      }
      const realImportPath = fs.realpathSync(input.filePath.trim());
      if (path.resolve(realImportPath) === path.resolve(source.activeSourcePath)) {
        throw new HubError({
          code: HUB_ERROR_CODES.INVALID_INPUT,
          message: "导入文件不能指向原图自身路径，已保护原图不被覆盖。",
          retryable: false,
          possibleCharge: false,
          nextAction: "请选择在网页编辑后保存的新图片文件。",
        });
      }
      const stat = fs.statSync(realImportPath);
      if (stat.size > MAX_IMPORT_BYTES) {
        throw new HubError({
          code: HUB_ERROR_CODES.HANDOFF_VALIDATION_FAILED,
          message: "导入文件超出 20 MB 安全上限，已拒绝。",
          retryable: false,
          possibleCharge: false,
          nextAction: "请压缩或重新导出符合大小的编辑结果。",
        });
      }
      bytes = fs.readFileSync(realImportPath);
    } else if (input.base64Data?.trim()) {
      const rawB64 = input.base64Data.trim().replace(/^data:[^;]+;base64,/i, "");
      if (!/^[A-Za-z0-9+/=\r\n]+$/.test(rawB64)) {
        throw new HubError({
          code: HUB_ERROR_CODES.HANDOFF_VALIDATION_FAILED,
          message: "导入数据不是合法的 Base64 编码内容。",
          retryable: false,
          possibleCharge: false,
          nextAction: "请重新导出图片或提供有效 Base64 数据。",
        });
      }
      bytes = Buffer.from(rawB64, "base64");
    } else {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "导入网页编辑结果需要提供 filePath 或 base64Data。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请先选择网页导出的图片文件再执行导入。",
      });
    }

    // 3. Strict decodability, format & SVG XSS safety validation
    const inspected = inspectEditedImageBytes(bytes);
    if (!inspected.ok || inspected.format === "unknown") {
      throw new HubError({
        code: HUB_ERROR_CODES.HANDOFF_VALIDATION_FAILED,
        message: `网页导入图片校验未通过：${inspected.summary}`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请确认导入的是完整可解码的 PNG / JPEG / WebP 图片或无脚本的安全 SVG。",
      });
    }

    const op: FlowImageEditOperation =
      pendingRow && pendingRow.operation !== "original"
        ? pendingRow.operation
        : input.operation && isValidOperation(input.operation)
          ? input.operation
          : "reference_edit";

    const versionNumber = pendingRow
      ? Number(pendingRow.version_number)
      : this.getNextVersionNumber(input.projectId, source.sourceArtifactId);
    const out = this.buildVersionOutputPath(source, versionNumber, `${op}-web`, inspected.format);

    // 4. Verify original untouched, write atomically, verify original untouched again
    this.assertOriginalUntouched(source.activeSourcePath, source.activeSourceSha256);
    writeFileAtomically(out.absolutePath, bytes);
    this.assertOriginalUntouched(source.activeSourcePath, source.activeSourceSha256);

    const safeInstruction = sanitizeDisplayText(
      input.instruction?.trim() || pendingRow?.instruction || "网页编辑结果导入",
      500,
    );
    const acct =
      input.accountAlias?.trim() ||
      pendingRow?.account_alias ||
      source.accountAlias ||
      "未绑定";

    let finalVersionId: string;
    if (pendingRow) {
      finalVersionId = pendingRow.version_id;
      conn.prepare(
        `UPDATE flow_image_versions
         SET origin = 'web_handoff_import',
             instruction = ?,
             account_alias = ?,
             relative_path = ?,
             mime_type = ?,
             size_bytes = ?,
             sha256 = ?,
             width = ?,
             height = ?,
             status = 'completed',
             decodable = 1,
             error_reason = NULL,
             updated_at = ?
         WHERE version_id = ?`,
      ).run(
        safeInstruction,
        acct,
        out.relativePath,
        inspected.mimeType,
        inspected.sizeBytes,
        inspected.sha256,
        inspected.width,
        inspected.height,
        nowIso,
        pendingRow.version_id,
      );
    } else {
      finalVersionId = `fiv_${crypto.randomBytes(6).toString("hex")}`;
      const generatedRef = `flow_web_import_${crypto.randomBytes(6).toString("hex")}`;
      conn.prepare(
        `INSERT INTO flow_image_versions (
          version_id, version_number, project_id, job_id,
          source_artifact_id, source_image_id, parent_version_id, source_sha256,
          operation, origin, instruction, extra_ref_labels_json,
          provider, account_alias, credit_pool, credits_charged,
          relative_path, mime_type, size_bytes, sha256, width, height,
          status, decodable, error_reason, handoff_ref, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'web_handoff_import', ?, '[]', 'flow', ?, NULL, 0, ?, ?, ?, ?, ?, ?, 'completed', 1, NULL, ?, ?, ?)`,
      ).run(
        finalVersionId,
        versionNumber,
        input.projectId,
        input.jobId ?? source.jobId,
        source.sourceArtifactId,
        source.sourceImageId,
        source.parentVersionId,
        source.sourceOriginalSha256,
        op,
        safeInstruction,
        acct,
        out.relativePath,
        inspected.mimeType,
        inspected.sizeBytes,
        inspected.sha256,
        inspected.width,
        inspected.height,
        generatedRef,
        nowIso,
        nowIso,
      );
    }

    const saved = conn
      .prepare("SELECT * FROM flow_image_versions WHERE version_id = ?")
      .get(finalVersionId) as unknown as StoredFlowImageVersionRow;
    const view = mapRowToView(saved);

    return {
      ok: true,
      version: view,
      originalPreserved: true,
      originalSha256: source.sourceOriginalSha256,
      origin: "web_handoff_import",
      format: inspected.format,
      dimensionsDisplay: view.dimensionsDisplay,
      sha256: inspected.sha256,
      summary: `已校验并导入网页编辑结果 v${view.versionNumber}（来源：网页导入 · ${inspected.format.toUpperCase()} · ${view.dimensionsDisplay} · SHA-256 ${inspected.shortSha256}；原图完好保留）。`,
    };
  }

  listVersions(
    projectId: string,
    options: ListFlowImageVersionsOptions = {},
  ): FlowImageVersionView[] {
    const conn = this.db.getConnection();
    const limit = Math.max(1, Math.min(100, Math.floor(options.limit ?? 30)));
    const conditions: string[] = ["project_id = ?"];
    const params: Array<string | number> = [projectId];

    if (options.sourceArtifactId?.trim()) {
      conditions.push("(source_artifact_id = ? OR source_image_id = ?)");
      params.push(options.sourceArtifactId.trim(), options.sourceArtifactId.trim());
    }
    if (options.jobId?.trim()) {
      conditions.push("job_id = ?");
      params.push(options.jobId.trim());
    }

    params.push(limit);
    const rows = conn
      .prepare(
        `SELECT * FROM flow_image_versions
         WHERE ${conditions.join(" AND ")}
         ORDER BY source_artifact_id ASC, version_number ASC, created_at ASC
         LIMIT ?`,
      )
      .all(...params) as unknown as StoredFlowImageVersionRow[];

    return rows.map(mapRowToView);
  }
}
