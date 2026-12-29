import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  AI_STUDIO_BILLING_LABELS,
  AI_STUDIO_IMAGE_ASPECT_RATIOS,
  AI_STUDIO_IMAGE_ORIGIN_LABELS,
  AI_STUDIO_SURFACE_STATE_LABELS,
  HUB_ERROR_CODES,
  HubError,
  detectSensitivePatterns,
  sanitizeAccountAlias,
  sanitizeDisplayText,
  sanitizeMultilineText,
  validateProjectId,
  type AiStudioAttachmentManifestItem,
  type AiStudioBillingState,
  type AiStudioImageAspectRatio,
  type AiStudioImageChannelKind,
  type AiStudioImageExecutionOrigin,
  type AiStudioImageInspectResult,
  type AiStudioImageModelId,
  type AiStudioImageModelSpec,
  type AiStudioImagePreviewResult,
  type AiStudioImageProviderLock,
  type AiStudioImageRunMode,
  type AiStudioImageVersionView,
  type AiStudioOverviewDetail,
} from "../../shared/index.js";
import { inspectFlowImageBytes } from "../flow/image-inspector.js";
import { inspectLocalAttachment, inspectLocalAttachments } from "./attachments.js";
import { assertNoSensitiveLeakage, getSanitizedEntryUrlForTool } from "./sanitizer.js";
import type { AiStudioStore } from "./store.js";

// V20 (#40): AI Studio Nano Banana image generation & iterative editing module

const CHANNEL_KIND: AiStudioImageChannelKind = "ai_studio_web";
const PROVIDER_LOCK: AiStudioImageProviderLock = "aistudio_web";
const MAX_PROMPT_CHARS = 4_000;
const MAX_IMAGE_BYTES = 16 * 1024 * 1024; // 16 MiB hard cap for generated/imported images
const MAX_PREVIEW_BYTES = 2 * 1024 * 1024; // 2 MiB cap for inline data URL preview
const ALLOWED_REF_EXTENSIONS = new Set<string>([".png", ".jpg", ".jpeg", ".webp"]);
const ALLOWED_REF_MIMES = new Set<string>(["image/png", "image/jpeg", "image/webp"]);
const EXT_BY_FORMAT: Readonly<Record<"png" | "jpeg" | "webp", string>> = {
  png: ".png",
  jpeg: ".jpg",
  webp: ".webp",
};

export const AI_STUDIO_IMAGE_DEFAULT_MODEL: AiStudioImageModelId = "nano-banana";

export const AI_STUDIO_IMAGE_MODEL_SPECS: Readonly<
  Record<AiStudioImageModelId, AiStudioImageModelSpec>
> = {
  "nano-banana": {
    modelId: "nano-banana",
    displayName: "Nano Banana",
    supportsReferenceImages: true,
    maxReferenceImages: 4,
    maxCountPerRun: 4,
    supportedAspectRatios: [...AI_STUDIO_IMAGE_ASPECT_RATIOS],
    channelKind: CHANNEL_KIND,
    providerLocked: PROVIDER_LOCK,
    limitsSummary: "最多 4 张参考图 · 单次 1–4 张 · 支持 1:1 / 16:9 / 9:16 / 4:3 / 3:4",
    description: "AI Studio 网页图像模型（轻量快速文生图与连续改图，仅走 ai_studio_web）。",
  },
  "nano-banana-pro": {
    modelId: "nano-banana-pro",
    displayName: "Nano Banana Pro",
    supportsReferenceImages: true,
    maxReferenceImages: 8,
    maxCountPerRun: 4,
    supportedAspectRatios: [...AI_STUDIO_IMAGE_ASPECT_RATIOS],
    channelKind: CHANNEL_KIND,
    providerLocked: PROVIDER_LOCK,
    limitsSummary: "最多 8 张参考图 · 单次 1–4 张 · 支持 1:1 / 16:9 / 9:16 / 4:3 / 3:4",
    description: "AI Studio 网页高阶图像模型（适合复杂参考图合成与精细连续改图，仅走 ai_studio_web）。",
  },
};

const initializedImageDbs = new WeakSet<DatabaseSync>();

interface ImageVersionRow {
  version_id: string;
  project_id: string;
  chain_id: string;
  parent_version_id: string | null;
  revision_index: number;
  model_id: AiStudioImageModelId;
  prompt: string;
  aspect_ratio: AiStudioImageAspectRatio;
  count: number;
  reference_inputs_json: string;
  channel_kind: AiStudioImageChannelKind;
  execution_origin: AiStudioImageExecutionOrigin;
  account_alias: string;
  billing_state: AiStudioBillingState;
  original_sha256: string | null;
  artifact_path: string | null;
  file_name: string | null;
  sha256: string | null;
  mime_type: string | null;
  format: "png" | "jpeg" | "webp" | "unknown";
  width: number | null;
  height: number | null;
  size_bytes: number | null;
  is_verified_real: number;
  is_selected: number;
  error_code: string | null;
  error_message: string | null;
  created_at: string;
}

export interface AiStudioImageDriverRequest {
  operation: "generate" | "edit";
  projectId: string;
  versionId: string;
  chainId: string;
  parentVersionId: string | null;
  parentImageBytes: Uint8Array | null;
  parentSha256: string | null;
  revisionIndex: number;
  modelId: AiStudioImageModelId;
  prompt: string;
  aspectRatio: AiStudioImageAspectRatio;
  count: number;
  referenceInputs: AiStudioAttachmentManifestItem[];
  accountAlias: string;
  channelKind: AiStudioImageChannelKind;
  providerLocked: AiStudioImageProviderLock;
}

export interface AiStudioImageDriverResponse {
  imageBytes: Uint8Array;
  fileNameHint?: string;
  remoteRef?: string;
}

export type AiStudioImageControlledDriver = (
  req: AiStudioImageDriverRequest,
) => Promise<AiStudioImageDriverResponse> | AiStudioImageDriverResponse;

export function ensureAiStudioImageSchema(db: DatabaseSync): void {
  if (initializedImageDbs.has(db)) {
    return;
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS aistudio_image_versions (
      version_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      chain_id TEXT NOT NULL,
      parent_version_id TEXT NULL,
      revision_index INTEGER NOT NULL,
      model_id TEXT NOT NULL,
      prompt TEXT NOT NULL,
      aspect_ratio TEXT NOT NULL,
      count INTEGER NOT NULL DEFAULT 1,
      reference_inputs_json TEXT NOT NULL DEFAULT '[]',
      channel_kind TEXT NOT NULL DEFAULT 'ai_studio_web',
      execution_origin TEXT NOT NULL,
      account_alias TEXT NOT NULL,
      billing_state TEXT NOT NULL,
      original_sha256 TEXT NULL,
      artifact_path TEXT NULL,
      file_name TEXT NULL,
      sha256 TEXT NULL,
      mime_type TEXT NULL,
      format TEXT NOT NULL DEFAULT 'unknown',
      width INTEGER NULL,
      height INTEGER NULL,
      size_bytes INTEGER NULL,
      is_verified_real INTEGER NOT NULL DEFAULT 0,
      is_selected INTEGER NOT NULL DEFAULT 0,
      error_code TEXT NULL,
      error_message TEXT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_aistudio_image_versions_project
      ON aistudio_image_versions (project_id, created_at DESC);

    CREATE INDEX IF NOT EXISTS idx_aistudio_image_versions_chain
      ON aistudio_image_versions (chain_id, revision_index ASC);
  `);
  initializedImageDbs.add(db);
}

export function assertProviderLockedToAiStudioWeb(rawProvider?: string | null): AiStudioImageProviderLock {
  if (rawProvider === undefined || rawProvider === null || rawProvider.trim() === "") {
    return PROVIDER_LOCK;
  }
  const normalized = rawProvider.trim().toLowerCase();
  if (normalized === "aistudio_web" || normalized === "ai_studio_web") {
    return PROVIDER_LOCK;
  }
  throw new HubError({
    code: HUB_ERROR_CODES.POLICY_CONFLICT,
    message: `渠道已锁定为 AI Studio 网页（ai_studio_web），严禁切换或回退至「${sanitizeDisplayText(rawProvider, 48)}」（Flow 回退 0，开发者付费 API 回退 0）。`,
    retryable: false,
    possibleCharge: false,
    nextAction: "请移除跨渠道切换请求，仅使用 AI Studio 网页（aistudio_web）进行生图、改图或网页接手导入。",
  });
}

export function normalizeImageModelId(rawModel?: string | null): AiStudioImageModelId {
  if (!rawModel || !rawModel.trim()) {
    return AI_STUDIO_IMAGE_DEFAULT_MODEL;
  }
  const normalized = rawModel.trim().toLowerCase().replace(/\s+/g, "-");
  if (normalized === "nano-banana" || normalized === "nanobanana") {
    return "nano-banana";
  }
  if (normalized === "nano-banana-pro" || normalized === "nanobananapro") {
    return "nano-banana-pro";
  }
  throw new HubError({
    code: HUB_ERROR_CODES.INVALID_INPUT,
    message: `不支持的 AI Studio 图像型号「${sanitizeDisplayText(rawModel, 64)}」。可选型号：Nano Banana（nano-banana）、Nano Banana Pro（nano-banana-pro）。`,
    retryable: false,
    possibleCharge: false,
    nextAction: "请选择实际可用的 AI Studio 图像型号（严禁回退至 Flow 或开发者付费 API）。",
  });
}

export function normalizeAspectRatio(rawRatio?: string | null): AiStudioImageAspectRatio {
  if (!rawRatio || !rawRatio.trim()) {
    return "1:1";
  }
  const trimmed = rawRatio.trim();
  if ((AI_STUDIO_IMAGE_ASPECT_RATIOS as readonly string[]).includes(trimmed)) {
    return trimmed as AiStudioImageAspectRatio;
  }
  throw new HubError({
    code: HUB_ERROR_CODES.INVALID_INPUT,
    message: `不支持的画幅比例「${sanitizeDisplayText(rawRatio, 24)}」。可选画幅：${AI_STUDIO_IMAGE_ASPECT_RATIOS.join("、")}。`,
    retryable: false,
    possibleCharge: false,
    nextAction: "请选择受支持的画幅比例（1:1、16:9、9:16、4:3 或 3:4）。",
  });
}

export function normalizeImageCount(rawCount: number | undefined, spec: AiStudioImageModelSpec): number {
  const count = rawCount ?? 1;
  if (!Number.isInteger(count) || count < 1 || count > spec.maxCountPerRun) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: `${spec.displayName} 单次张数必须为 1–${spec.maxCountPerRun} 的整数（当前：${String(rawCount)}）。`,
      retryable: false,
      possibleCharge: false,
      nextAction: `请将张数调整至 1–${spec.maxCountPerRun} 之间。`,
    });
  }
  return count;
}

export function listAiStudioImageModelSpecs(): AiStudioImageModelSpec[] {
  return Object.values(AI_STUDIO_IMAGE_MODEL_SPECS).map((spec) => ({
    ...spec,
    supportedAspectRatios: [...spec.supportedAspectRatios],
  }));
}

export function validateImageVersionId(rawId: string): string {
  const trimmed = rawId.trim();
  if (!/^imgv_[a-f0-9]{12}$/.test(trimmed)) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "无效的图片版本编号（versionId）格式。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请从当前项目图片版本列表中选择有效的 versionId。",
    });
  }
  return trimmed;
}

export function validateImageChainId(rawId: string): string {
  const trimmed = rawId.trim();
  if (!/^imgc_[a-f0-9]{12}$/.test(trimmed)) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "无效的图片链路编号（chainId）格式。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请使用有效的图片链路编号。",
    });
  }
  return trimmed;
}

function sanitizeImagePrompt(rawPrompt: string): string {
  const cleaned = sanitizeMultilineText(rawPrompt, MAX_PROMPT_CHARS);
  if (!cleaned) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "生图或改图提示词不能为空。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请输入画面描述或修改要求。",
    });
  }
  if (detectSensitivePatterns(cleaned).length > 0) {
    throw new HubError({
      code: HUB_ERROR_CODES.SENSITIVE_ATTACHMENT_BLOCKED,
      message: "提示词疑似包含敏感凭据或私钥，已阻止保存与提交。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请移除密钥、Cookie、令牌等敏感内容后重试。",
    });
  }
  return cleaned;
}

function validateReferenceInputs(
  spec: AiStudioImageModelSpec,
  rawPaths?: readonly string[],
): AiStudioAttachmentManifestItem[] {
  if (!rawPaths || rawPaths.length === 0) {
    return [];
  }
  const cleaned = rawPaths.map((p) => p.trim()).filter(Boolean);
  if (cleaned.length === 0) {
    return [];
  }
  if (cleaned.length > spec.maxReferenceImages) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: `${spec.displayName} 最多支持 ${spec.maxReferenceImages} 张参考图（当前 ${cleaned.length} 张）。`,
      retryable: false,
      possibleCharge: false,
      nextAction: `请精简参考图至 ${spec.maxReferenceImages} 张以内，或改用 Nano Banana Pro。`,
    });
  }
  // Reuse strict AI Studio local attachment guard (blocks .env/keys/cookies/traversal/URLs/symlinks)
  const manifest = inspectLocalAttachments(cleaned);
  for (const att of manifest) {
    const ext = att.extension.toLowerCase();
    const mime = att.mimeType.toLowerCase();
    if (!ALLOWED_REF_EXTENSIONS.has(ext) || !ALLOWED_REF_MIMES.has(mime)) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: `${spec.displayName} 参考输入仅支持 PNG / JPEG / WebP 图片（检测到 ${att.fileName}）。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请移除非图片文件，仅添加 PNG、JPEG 或 WebP 参考图。",
      });
    }
  }
  return manifest;
}

function decodeBase64ImageBytes(rawBase64: string): Uint8Array {
  const trimmed = rawBase64.trim();
  if (!trimmed) {
    throw new HubError({
      code: HUB_ERROR_CODES.HANDOFF_VALIDATION_FAILED,
      message: "导入的图片数据为空，已拒绝标记为已生成或已导入。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请提供有效的 PNG / JPEG / WebP 图片文件或 Base64 内容。",
    });
  }
  const payload = trimmed.startsWith("data:")
    ? trimmed.replace(/^data:[^;,]+;base64,/i, "")
    : trimmed;
  if (!/^[A-Za-z0-9+/=\r\n]+$/.test(payload)) {
    throw new HubError({
      code: HUB_ERROR_CODES.HANDOFF_VALIDATION_FAILED,
      message: "图片 Base64 编码格式无效，已拒绝导入。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请重新导出真实 PNG / JPEG / WebP 图片后再导入。",
    });
  }
  const buf = Buffer.from(payload, "base64");
  if (buf.byteLength === 0) {
    throw new HubError({
      code: HUB_ERROR_CODES.HANDOFF_VALIDATION_FAILED,
      message: "解码后的图片字节为空，已拒绝导入。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请核对导入文件内容是否完整。",
    });
  }
  if (buf.byteLength > MAX_IMAGE_BYTES) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: `图片体积超出上限（16 MiB），当前 ${buf.byteLength} 字节。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请压缩图片后再导入。",
    });
  }
  return new Uint8Array(buf);
}

function computeSha256(bytes: Uint8Array): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function mapVersionRow(row: ImageVersionRow): AiStudioImageVersionView {
  let referenceInputs: AiStudioAttachmentManifestItem[] = [];
  try {
    referenceInputs = JSON.parse(row.reference_inputs_json) as AiStudioAttachmentManifestItem[];
  } catch {
    referenceInputs = [];
  }
  const executionOrigin = row.execution_origin;
  const billingState = row.billing_state;
  return {
    versionId: row.version_id,
    projectId: row.project_id,
    chainId: row.chain_id,
    parentVersionId: row.parent_version_id,
    revisionIndex: row.revision_index,
    modelId: row.model_id,
    prompt: row.prompt,
    aspectRatio: row.aspect_ratio,
    count: row.count,
    referenceInputs,
    channelKind: CHANNEL_KIND,
    providerLocked: PROVIDER_LOCK,
    flowFallbackCount: 0,
    paidApiFallbackCount: 0,
    executionOrigin,
    executionOriginLabel: AI_STUDIO_IMAGE_ORIGIN_LABELS[executionOrigin] ?? executionOrigin,
    accountAlias: row.account_alias,
    billingState,
    billingStateLabel: AI_STUDIO_BILLING_LABELS[billingState] ?? billingState,
    originalSha256: row.original_sha256,
    artifactPath: row.artifact_path,
    fileName: row.file_name,
    sha256: row.sha256,
    mimeType: row.mime_type,
    format: row.format,
    width: row.width,
    height: row.height,
    sizeBytes: row.size_bytes,
    isVerifiedReal: Boolean(row.is_verified_real),
    isSelected: Boolean(row.is_selected),
    errorCode: row.error_code,
    errorMessage: row.error_message,
    createdAt: row.created_at,
  };
}

export interface InspectAiStudioImageInput {
  projectId: string;
  modelId?: string;
  aspectRatio?: string;
  count?: number;
  referencePaths?: readonly string[];
  provider?: string;
}

export interface GenerateAiStudioImageInput {
  projectId: string;
  modelId?: string;
  prompt: string;
  aspectRatio?: string;
  count?: number;
  referencePaths?: readonly string[];
  accountAlias?: string;
  mode?: AiStudioImageRunMode;
  provider?: string;
  verifyAspectRatio?: boolean;
}

export interface EditAiStudioImageInput {
  projectId: string;
  parentVersionId: string;
  modelId?: string;
  prompt: string;
  aspectRatio?: string;
  count?: number;
  referencePaths?: readonly string[];
  accountAlias?: string;
  mode?: AiStudioImageRunMode;
  provider?: string;
  verifyAspectRatio?: boolean;
}

export interface ImportAiStudioImageInput {
  projectId: string;
  targetVersionId?: string;
  parentVersionId?: string;
  modelId?: string;
  prompt?: string;
  aspectRatio?: string;
  referencePaths?: readonly string[];
  accountAlias?: string;
  imageBytesBase64?: string;
  localImagePath?: string;
  provider?: string;
  verifyAspectRatio?: boolean;
}

export interface AiStudioImageActionOutcome {
  version: AiStudioImageVersionView;
  parentVersion?: AiStudioImageVersionView | null;
  originalUntouchedVerified: boolean;
  flowFallbackCount: 0;
  paidApiFallbackCount: 0;
  providerLocked: AiStudioImageProviderLock;
  blockedByBilling: boolean;
  errorMessage?: string | null;
}

export class AiStudioNanoBananaStudio {
  private readonly store: AiStudioStore;
  private readonly db: DatabaseSync;
  private readonly clock: () => Date;
  private readonly artifactDir: string;
  private controlledDriver: AiStudioImageControlledDriver | null = null;

  constructor(
    store: AiStudioStore,
    options?: { clock?: () => Date; artifactDir?: string },
  ) {
    this.store = store;
    this.db = store.getDatabase();
    this.clock = options?.clock ?? (() => new Date());
    if (options?.artifactDir) {
      this.artifactDir = path.resolve(options.artifactDir);
    } else if (store.dbPath === ":memory:") {
      this.artifactDir = path.join(
        os.tmpdir(),
        `ai-hub-aistudio-images-${crypto.randomBytes(6).toString("hex")}`,
      );
    } else {
      this.artifactDir = path.join(path.dirname(store.dbPath), "aistudio-images");
    }
    ensureAiStudioImageSchema(this.db);
  }

  getArtifactDir(): string {
    return this.artifactDir;
  }

  setControlledDriver(driver: AiStudioImageControlledDriver | null): void {
    this.controlledDriver = driver;
  }

  hasControlledDriver(): boolean {
    return this.controlledDriver !== null;
  }

  private resolveAccountAlias(
    projectId: string,
    overview: AiStudioOverviewDetail,
    explicit?: string,
  ): string {
    if (explicit && explicit.trim().length > 0) {
      return sanitizeAccountAlias(explicit);
    }
    if (
      overview.hasObservation &&
      overview.accountAlias &&
      overview.accountAlias !== "未绑定" &&
      overview.accountAlias !== "未知"
    ) {
      return sanitizeAccountAlias(overview.accountAlias);
    }
    const stored = this.store.getProjectState(projectId);
    if (stored?.expectedAccountAlias) {
      return sanitizeAccountAlias(stored.expectedAccountAlias);
    }
    return "未绑定";
  }

  private evaluateBlockingReasons(overview: AiStudioOverviewDetail): {
    billingBlocked: boolean;
    reasons: string[];
  } {
    const reasons: string[] = [];
    let billingBlocked = false;

    if (!overview.hasObservation) {
      billingBlocked = true;
      reasons.push("尚未同步 AI Studio 网页观测快照，计费状态未知，已阻止自动提交（不切 Flow / 不切付费 API）。");
    } else if (overview.billingState === "paid_key_detected") {
      billingBlocked = true;
      reasons.push("检测到已绑定付费 API Key（paid_key_detected），已阻止自动提交以防误扣费。");
    } else if (overview.billingState !== "free_tier_verified") {
      billingBlocked = true;
      reasons.push("当前计费或账号状态未核实为非付费网页权益，已阻止自动提交。");
    }

    if (overview.riskBlocks.length > 0) {
      billingBlocked = true;
      for (const b of overview.riskBlocks) {
        reasons.push(`${b.title}：${b.reason}`);
      }
    }

    return { billingBlocked, reasons };
  }

  private resolveArtifactDiskPath(projectId: string, fileName: string): string {
    const safeProject = validateProjectId(projectId);
    const safeName = path.basename(fileName);
    if (!safeName || safeName !== fileName || safeName.includes("..")) {
      throw new HubError({
        code: HUB_ERROR_CODES.PATH_FORBIDDEN,
        message: "检测到非法的图片文件名路径。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请使用系统生成的版本文件。",
      });
    }
    const baseDir = path.resolve(this.artifactDir, safeProject);
    const resolved = path.resolve(baseDir, safeName);
    if (!resolved.startsWith(baseDir + path.sep)) {
      throw new HubError({
        code: HUB_ERROR_CODES.PATH_FORBIDDEN,
        message: "图片文件路径超出允许的存储目录。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请勿篡改版本存储路径。",
      });
    }
    return resolved;
  }

  private resolveRowDiskPath(row: Pick<ImageVersionRow, "project_id" | "file_name" | "artifact_path">): string {
    if (row.file_name) {
      return this.resolveArtifactDiskPath(row.project_id, row.file_name);
    }
    if (!row.artifact_path) {
      throw new HubError({
        code: HUB_ERROR_CODES.HANDOFF_VALIDATION_FAILED,
        message: "版本记录缺少图片文件引用。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请先生成或导入真实图片。",
      });
    }
    return this.resolveArtifactDiskPath(row.project_id, path.basename(row.artifact_path));
  }

  getArtifactDiskPath(rawProjectId: string, rawVersionId: string): string | null {
    const projectId = validateProjectId(rawProjectId);
    const versionId = validateImageVersionId(rawVersionId);
    const row = this.loadVersionRow(projectId, versionId);
    if (!row || !row.file_name) {
      return null;
    }
    return this.resolveRowDiskPath(row);
  }

  private writeArtifactAtomically(params: {
    projectId: string;
    chainId: string;
    revisionIndex: number;
    versionId: string;
    format: "png" | "jpeg" | "webp";
    bytes: Uint8Array;
    expectedSha256: string;
  }): { artifactPath: string; fileName: string } {
    const projectDir = path.join(this.artifactDir, params.projectId);
    fs.mkdirSync(projectDir, { recursive: true });
    const ext = EXT_BY_FORMAT[params.format];
    const fileName = `${params.chainId}_v${params.revisionIndex}_${params.versionId}${ext}`;
    const targetPath = path.join(projectDir, fileName);

    // Strictly forbid overwriting an existing file (preserves original and earlier revisions!)
    if (fs.existsSync(targetPath)) {
      throw new HubError({
        code: HUB_ERROR_CODES.IDEMPOTENCY_CONFLICT,
        message: `目标版本文件已存在（${fileName}），严禁覆盖原件或历史版本。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请使用新版本编号生成或改图，保留原件完整性。",
      });
    }

    const tmpPath = `${targetPath}.tmp.${crypto.randomBytes(4).toString("hex")}`;
    try {
      fs.writeFileSync(tmpPath, params.bytes, { flag: "wx" });
      fs.renameSync(tmpPath, targetPath);
    } catch (err) {
      if (fs.existsSync(tmpPath)) {
        try {
          fs.unlinkSync(tmpPath);
        } catch {
          // ignore cleanup failure
        }
      }
      throw err;
    }

    const writtenBytes = new Uint8Array(fs.readFileSync(targetPath));
    const writtenSha = computeSha256(writtenBytes);
    if (writtenSha !== params.expectedSha256) {
      throw new HubError({
        code: HUB_ERROR_CODES.INTERNAL_ERROR,
        message: "落盘文件 SHA-256 与校验摘要不一致，已中止标记为已核验。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请检查本地磁盘可用空间后重试。",
      });
    }

    // Store & return strictly sanitized relative path (never leaks absolute user home paths!)
    return {
      artifactPath: `aistudio-images/${params.projectId}/${fileName}`,
      fileName,
    };
  }

  private verifyRealImage(
    bytes: Uint8Array,
    options: { expectedAspectRatio?: AiStudioImageAspectRatio | null; verifyAspectRatio?: boolean },
  ) {
    if (bytes.byteLength > MAX_IMAGE_BYTES) {
      throw new HubError({
        code: HUB_ERROR_CODES.HANDOFF_VALIDATION_FAILED,
        message: `图片字节体积超过上限（16 MiB）：${bytes.byteLength} B。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请压缩图片后再试。",
      });
    }
    const inspection = inspectFlowImageBytes(bytes, {
      expectedAspectRatio: options.verifyAspectRatio ? options.expectedAspectRatio : null,
      aspectTolerance: 0.08,
    });
    const isAllowedFormat =
      inspection.format === "png" ||
      inspection.format === "jpeg" ||
      inspection.format === "webp";
    if (!inspection.ok || !inspection.decodable || !isAllowedFormat) {
      throw new HubError({
        code: HUB_ERROR_CODES.HANDOFF_VALIDATION_FAILED,
        message: `图片真伪与可解码校验未通过：${inspection.issues.join("；") || inspection.summary}`,
        retryable: false,
        possibleCharge: false,
        nextAction: "仅接受可解码的真实 PNG / JPEG / WebP 图片字节；草稿、HTML 错误页或损坏文件不会标为已生成。",
      });
    }
    return {
      ...inspection,
      format: inspection.format as "png" | "jpeg" | "webp",
    };
  }

  private assertFileMatchesSha256(filePath: string, expectedSha256: string, label: string): Uint8Array {
    if (!fs.existsSync(filePath)) {
      throw new HubError({
        code: HUB_ERROR_CODES.HANDOFF_VALIDATION_FAILED,
        message: `${label}文件缺失，无法确认原件完整性。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请勿手动删除或移动历史版本图片文件。",
      });
    }
    const bytes = new Uint8Array(fs.readFileSync(filePath));
    const actualSha = computeSha256(bytes);
    if (actualSha !== expectedSha256) {
      throw new HubError({
        code: HUB_ERROR_CODES.HANDOFF_VALIDATION_FAILED,
        message: `${label}文件 SHA-256 已变化（预期 ${expectedSha256.slice(0, 12)}，实测 ${actualSha.slice(0, 12)}），已拒绝继续覆盖或伪造溯源。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请核对原件文件是否被外部篡改。",
      });
    }
    return bytes;
  }

  private loadVersionRow(projectId: string, versionId: string): ImageVersionRow | null {
    const row = this.db
      .prepare(
        `SELECT * FROM aistudio_image_versions WHERE project_id = ? AND version_id = ?`,
      )
      .get(projectId, versionId) as ImageVersionRow | undefined;
    return row ?? null;
  }

  private nextRevisionIndexForChain(projectId: string, chainId: string): number {
    const row = this.db
      .prepare(
        `SELECT COALESCE(MAX(revision_index), -1) AS max_rev
         FROM aistudio_image_versions
         WHERE project_id = ? AND chain_id = ?`,
      )
      .get(projectId, chainId) as { max_rev: number } | undefined;
    return Number(row?.max_rev ?? -1) + 1;
  }

  private insertVersionRow(row: ImageVersionRow): void {
    this.db
      .prepare(
        `INSERT INTO aistudio_image_versions (
          version_id, project_id, chain_id, parent_version_id, revision_index,
          model_id, prompt, aspect_ratio, count, reference_inputs_json,
          channel_kind, execution_origin, account_alias, billing_state,
          original_sha256, artifact_path, file_name, sha256, mime_type,
          format, width, height, size_bytes, is_verified_real, is_selected,
          error_code, error_message, created_at
        ) VALUES (
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?
        )`,
      )
      .run(
        row.version_id,
        row.project_id,
        row.chain_id,
        row.parent_version_id,
        row.revision_index,
        row.model_id,
        row.prompt,
        row.aspect_ratio,
        row.count,
        row.reference_inputs_json,
        row.channel_kind,
        row.execution_origin,
        row.account_alias,
        row.billing_state,
        row.original_sha256,
        row.artifact_path,
        row.file_name,
        row.sha256,
        row.mime_type,
        row.format,
        row.width,
        row.height,
        row.size_bytes,
        row.is_verified_real,
        row.is_selected,
        row.error_code,
        row.error_message,
        row.created_at,
      );
  }

  private setChainSelectedVersion(projectId: string, chainId: string, selectedVersionId: string): void {
    this.db
      .prepare(
        `UPDATE aistudio_image_versions
         SET is_selected = CASE WHEN version_id = ? THEN 1 ELSE 0 END
         WHERE project_id = ? AND chain_id = ?`,
      )
      .run(selectedVersionId, projectId, chainId);
  }

  private findOriginalVersionInChain(projectId: string, chainId: string): ImageVersionRow | null {
    const row = this.db
      .prepare(
        `SELECT * FROM aistudio_image_versions
         WHERE project_id = ? AND chain_id = ? AND is_verified_real = 1
         ORDER BY revision_index ASC, created_at ASC
         LIMIT 1`,
      )
      .get(projectId, chainId) as ImageVersionRow | undefined;
    return row ?? null;
  }

  inspectCapabilities(
    input: InspectAiStudioImageInput,
    overview: AiStudioOverviewDetail,
  ): AiStudioImageInspectResult {
    validateProjectId(input.projectId);
    assertProviderLockedToAiStudioWeb(input.provider);

    const modelId = normalizeImageModelId(input.modelId);
    const activeModel = AI_STUDIO_IMAGE_MODEL_SPECS[modelId];
    const aspectRatio = normalizeAspectRatio(input.aspectRatio);
    const count = normalizeImageCount(input.count, activeModel);
    const referenceInputs = validateReferenceInputs(activeModel, input.referencePaths);
    const { billingBlocked, reasons } = this.evaluateBlockingReasons(overview);
    const driverAvailable = this.hasControlledDriver();
    const blockingReasons = [...reasons];
    if (!driverAvailable) {
      blockingReasons.push("未接入受控本地图像执行驱动：当前默认进入草稿或网页接手模式（不会伪造已生成图片）。");
    }

    const surfaceVerificationState =
      overview.surfaceVerificationState ?? "billing_or_identity_unknown";
    const result: AiStudioImageInspectResult = {
      models: listAiStudioImageModelSpecs(),
      activeModel: {
        ...activeModel,
        supportedAspectRatios: [...activeModel.supportedAspectRatios],
      },
      accountAlias: this.resolveAccountAlias(input.projectId, overview),
      billingState: overview.billingState,
      billingStateLabel: AI_STUDIO_BILLING_LABELS[overview.billingState] ?? overview.billingState,
      surfaceVerificationState,
      surfaceVerificationLabel:
        overview.surfaceVerificationLabel ??
        AI_STUDIO_SURFACE_STATE_LABELS[surfaceVerificationState],
      channelKind: CHANNEL_KIND,
      providerLocked: PROVIDER_LOCK,
      sanitizedEntryUrl: getSanitizedEntryUrlForTool("image"),
      aspectRatio,
      count,
      referenceInputs,
      controlledDriverAvailable: driverAvailable,
      canAutoSubmit: !billingBlocked && driverAvailable,
      blockingReasons,
      flowFallbackCount: 0,
      paidApiFallbackCount: 0,
    };
    assertNoSensitiveLeakage(result);
    return result;
  }

  async generateInitial(
    input: GenerateAiStudioImageInput,
    overview: AiStudioOverviewDetail,
  ): Promise<AiStudioImageActionOutcome> {
    const projectId = validateProjectId(input.projectId);
    assertProviderLockedToAiStudioWeb(input.provider);

    const modelId = normalizeImageModelId(input.modelId);
    const spec = AI_STUDIO_IMAGE_MODEL_SPECS[modelId];
    const prompt = sanitizeImagePrompt(input.prompt);
    const aspectRatio = normalizeAspectRatio(input.aspectRatio);
    const count = normalizeImageCount(input.count, spec);
    const referenceInputs = validateReferenceInputs(spec, input.referencePaths);
    const accountAlias = this.resolveAccountAlias(projectId, overview, input.accountAlias);
    const { billingBlocked, reasons } = this.evaluateBlockingReasons(overview);
    const requestedMode = input.mode ?? "controlled";
    const now = this.clock().toISOString();
    const versionId = `imgv_${crypto.randomBytes(6).toString("hex")}`;
    const chainId = `imgc_${crypto.randomBytes(6).toString("hex")}`;

    // Explicit local draft, explicit web handoff, billing block, or no controlled driver -> NEVER pretend generated!
    if (
      requestedMode === "local_draft" ||
      requestedMode === "web_handoff" ||
      billingBlocked ||
      !this.controlledDriver
    ) {
      const origin: AiStudioImageExecutionOrigin =
        requestedMode === "web_handoff" ||
        (billingBlocked && overview.hasObservation && overview.billingState !== "free_tier_verified") ||
        (billingBlocked && overview.billingState === "paid_key_detected")
          ? "waiting_web_handoff"
          : "draft";
      const errorCode = billingBlocked ? HUB_ERROR_CODES.BILLING_RISK_BLOCKED : null;
      const errorMessage = billingBlocked ? reasons.join("；") : null;
      const row: ImageVersionRow = {
        version_id: versionId,
        project_id: projectId,
        chain_id: chainId,
        parent_version_id: null,
        revision_index: 0,
        model_id: modelId,
        prompt,
        aspect_ratio: aspectRatio,
        count,
        reference_inputs_json: JSON.stringify(referenceInputs),
        channel_kind: CHANNEL_KIND,
        execution_origin: origin,
        account_alias: accountAlias,
        billing_state: overview.billingState,
        original_sha256: null,
        artifact_path: null,
        file_name: null,
        sha256: null,
        mime_type: null,
        format: "unknown",
        width: null,
        height: null,
        size_bytes: null,
        is_verified_real: 0,
        is_selected: 0,
        error_code: errorCode,
        error_message: errorMessage,
        created_at: now,
      };
      this.insertVersionRow(row);
      const version = mapVersionRow(row);
      assertNoSensitiveLeakage(version);
      return {
        version,
        parentVersion: null,
        originalUntouchedVerified: true,
        flowFallbackCount: 0,
        paidApiFallbackCount: 0,
        providerLocked: PROVIDER_LOCK,
        blockedByBilling: billingBlocked,
        errorMessage,
      };
    }

    // Controlled execution path
    let driverResponse: AiStudioImageDriverResponse;
    try {
      driverResponse = await this.controlledDriver({
        operation: "generate",
        projectId,
        versionId,
        chainId,
        parentVersionId: null,
        parentImageBytes: null,
        parentSha256: null,
        revisionIndex: 0,
        modelId,
        prompt,
        aspectRatio,
        count,
        referenceInputs,
        accountAlias,
        channelKind: CHANNEL_KIND,
        providerLocked: PROVIDER_LOCK,
      });
    } catch (err) {
      const message = sanitizeDisplayText(
        err instanceof Error ? err.message : "受控图像生成执行失败。",
        240,
      );
      const code =
        err instanceof HubError ? err.code : HUB_ERROR_CODES.ADAPTER_UNAVAILABLE;
      const failedRow: ImageVersionRow = {
        version_id: versionId,
        project_id: projectId,
        chain_id: chainId,
        parent_version_id: null,
        revision_index: 0,
        model_id: modelId,
        prompt,
        aspect_ratio: aspectRatio,
        count,
        reference_inputs_json: JSON.stringify(referenceInputs),
        channel_kind: CHANNEL_KIND,
        execution_origin: "failed",
        account_alias: accountAlias,
        billing_state: overview.billingState,
        original_sha256: null,
        artifact_path: null,
        file_name: null,
        sha256: null,
        mime_type: null,
        format: "unknown",
        width: null,
        height: null,
        size_bytes: null,
        is_verified_real: 0,
        is_selected: 0,
        error_code: code,
        error_message: message,
        created_at: now,
      };
      this.insertVersionRow(failedRow);
      return {
        version: mapVersionRow(failedRow),
        parentVersion: null,
        originalUntouchedVerified: true,
        flowFallbackCount: 0,
        paidApiFallbackCount: 0,
        providerLocked: PROVIDER_LOCK,
        blockedByBilling: false,
        errorMessage: message,
      };
    }

    let inspected;
    try {
      inspected = this.verifyRealImage(driverResponse.imageBytes, {
        expectedAspectRatio: aspectRatio,
        verifyAspectRatio: input.verifyAspectRatio ?? false,
      });
    } catch (err) {
      const message = sanitizeDisplayText(
        err instanceof Error ? err.message : "返回图像字节未通过可解码核验。",
        240,
      );
      const failedRow: ImageVersionRow = {
        version_id: versionId,
        project_id: projectId,
        chain_id: chainId,
        parent_version_id: null,
        revision_index: 0,
        model_id: modelId,
        prompt,
        aspect_ratio: aspectRatio,
        count,
        reference_inputs_json: JSON.stringify(referenceInputs),
        channel_kind: CHANNEL_KIND,
        execution_origin: "failed",
        account_alias: accountAlias,
        billing_state: overview.billingState,
        original_sha256: null,
        artifact_path: null,
        file_name: null,
        sha256: null,
        mime_type: null,
        format: "unknown",
        width: null,
        height: null,
        size_bytes: null,
        is_verified_real: 0,
        is_selected: 0,
        error_code: HUB_ERROR_CODES.HANDOFF_VALIDATION_FAILED,
        error_message: message,
        created_at: now,
      };
      this.insertVersionRow(failedRow);
      throw err;
    }

    const { artifactPath, fileName } = this.writeArtifactAtomically({
      projectId,
      chainId,
      revisionIndex: 0,
      versionId,
      format: inspected.format,
      bytes: driverResponse.imageBytes,
      expectedSha256: inspected.sha256,
    });

    const row: ImageVersionRow = {
      version_id: versionId,
      project_id: projectId,
      chain_id: chainId,
      parent_version_id: null,
      revision_index: 0,
      model_id: modelId,
      prompt,
      aspect_ratio: aspectRatio,
      count,
      reference_inputs_json: JSON.stringify(referenceInputs),
      channel_kind: CHANNEL_KIND,
      execution_origin: "generated_controlled",
      account_alias: accountAlias,
      billing_state: overview.billingState,
      original_sha256: inspected.sha256,
      artifact_path: artifactPath,
      file_name: fileName,
      sha256: inspected.sha256,
      mime_type: inspected.mimeType,
      format: inspected.format,
      width: inspected.width,
      height: inspected.height,
      size_bytes: inspected.sizeBytes,
      is_verified_real: 1,
      is_selected: 1,
      error_code: null,
      error_message: null,
      created_at: now,
    };
    this.insertVersionRow(row);
    const version = mapVersionRow(row);
    assertNoSensitiveLeakage(version);
    return {
      version,
      parentVersion: null,
      originalUntouchedVerified: true,
      flowFallbackCount: 0,
      paidApiFallbackCount: 0,
      providerLocked: PROVIDER_LOCK,
      blockedByBilling: false,
      errorMessage: null,
    };
  }

  async editFromVersion(
    input: EditAiStudioImageInput,
    overview: AiStudioOverviewDetail,
  ): Promise<AiStudioImageActionOutcome> {
    const projectId = validateProjectId(input.projectId);
    assertProviderLockedToAiStudioWeb(input.provider);

    const parentVersionId = validateImageVersionId(input.parentVersionId);
    const parentRow = this.loadVersionRow(projectId, parentVersionId);
    if (!parentRow) {
      throw new HubError({
        code: HUB_ERROR_CODES.DRAFT_NOT_FOUND,
        message: "当前项目中未找到指定的父版本图片（严禁跨项目改图）。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请先生成或导入原图，并从本项目版本列表中选择有效的 parentVersionId。",
      });
    }
    if (!parentRow.is_verified_real || !parentRow.artifact_path || !parentRow.sha256) {
      throw new HubError({
        code: HUB_ERROR_CODES.HANDOFF_VALIDATION_FAILED,
        message: "父版本不是已核验的真实图片（草稿/待接手/失败记录不可作为连续改图原件）。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请先完成原图生成或通过网页接手导入真实可解码图片。",
      });
    }

    // Verify parent bytes on disk are completely untouched before editing
    const parentDiskPath = this.resolveRowDiskPath(parentRow);
    const parentBytes = this.assertFileMatchesSha256(
      parentDiskPath,
      parentRow.sha256,
      `父版本（v${parentRow.revision_index}）`,
    );

    const originalRow = this.findOriginalVersionInChain(projectId, parentRow.chain_id);
    const originalSha256 =
      parentRow.original_sha256 ?? originalRow?.sha256 ?? parentRow.sha256;
    const originalDiskPath =
      originalRow?.file_name || originalRow?.artifact_path
        ? this.resolveRowDiskPath(originalRow)
        : null;
    if (originalDiskPath && originalRow?.sha256) {
      this.assertFileMatchesSha256(
        originalDiskPath,
        originalRow.sha256,
        `链首原图（v${originalRow.revision_index}）`,
      );
    }

    const modelId = normalizeImageModelId(input.modelId ?? parentRow.model_id);
    const spec = AI_STUDIO_IMAGE_MODEL_SPECS[modelId];
    const prompt = sanitizeImagePrompt(input.prompt);
    const aspectRatio = normalizeAspectRatio(input.aspectRatio ?? parentRow.aspect_ratio);
    const count = normalizeImageCount(input.count ?? 1, spec);
    const referenceInputs = validateReferenceInputs(spec, input.referencePaths);
    const accountAlias = this.resolveAccountAlias(
      projectId,
      overview,
      input.accountAlias ?? parentRow.account_alias,
    );
    const { billingBlocked, reasons } = this.evaluateBlockingReasons(overview);
    const requestedMode = input.mode ?? "controlled";
    const revisionIndex = this.nextRevisionIndexForChain(projectId, parentRow.chain_id);
    const versionId = `imgv_${crypto.randomBytes(6).toString("hex")}`;
    const now = this.clock().toISOString();

    // If billing changed, explicit draft/handoff, or no driver -> preserve original untouched & record pending/draft
    if (
      requestedMode === "local_draft" ||
      requestedMode === "web_handoff" ||
      billingBlocked ||
      !this.controlledDriver
    ) {
      const origin: AiStudioImageExecutionOrigin =
        requestedMode === "web_handoff" ||
        (billingBlocked && overview.hasObservation && overview.billingState !== "free_tier_verified") ||
        (billingBlocked && overview.billingState === "paid_key_detected")
          ? "waiting_web_handoff"
          : "draft";
      const errorCode = billingBlocked ? HUB_ERROR_CODES.BILLING_RISK_BLOCKED : null;
      const errorMessage = billingBlocked ? reasons.join("；") : null;
      const row: ImageVersionRow = {
        version_id: versionId,
        project_id: projectId,
        chain_id: parentRow.chain_id,
        parent_version_id: parentRow.version_id,
        revision_index: revisionIndex,
        model_id: modelId,
        prompt,
        aspect_ratio: aspectRatio,
        count,
        reference_inputs_json: JSON.stringify(referenceInputs),
        channel_kind: CHANNEL_KIND,
        execution_origin: origin,
        account_alias: accountAlias,
        billing_state: overview.billingState,
        original_sha256: originalSha256,
        artifact_path: null,
        file_name: null,
        sha256: null,
        mime_type: null,
        format: "unknown",
        width: null,
        height: null,
        size_bytes: null,
        is_verified_real: 0,
        is_selected: 0,
        error_code: errorCode,
        error_message: errorMessage,
        created_at: now,
      };
      this.insertVersionRow(row);
      return {
        version: mapVersionRow(row),
        parentVersion: mapVersionRow(parentRow),
        originalUntouchedVerified: true,
        flowFallbackCount: 0,
        paidApiFallbackCount: 0,
        providerLocked: PROVIDER_LOCK,
        blockedByBilling: billingBlocked,
        errorMessage,
      };
    }

    let driverResponse: AiStudioImageDriverResponse;
    try {
      driverResponse = await this.controlledDriver({
        operation: "edit",
        projectId,
        versionId,
        chainId: parentRow.chain_id,
        parentVersionId: parentRow.version_id,
        parentImageBytes: parentBytes,
        parentSha256: parentRow.sha256,
        revisionIndex,
        modelId,
        prompt,
        aspectRatio,
        count,
        referenceInputs,
        accountAlias,
        channelKind: CHANNEL_KIND,
        providerLocked: PROVIDER_LOCK,
      });
    } catch (err) {
      const message = sanitizeDisplayText(
        err instanceof Error ? err.message : "受控改图执行失败（原件已完整保留）。",
        240,
      );
      const code =
        err instanceof HubError ? err.code : HUB_ERROR_CODES.ADAPTER_UNAVAILABLE;
      const failedRow: ImageVersionRow = {
        version_id: versionId,
        project_id: projectId,
        chain_id: parentRow.chain_id,
        parent_version_id: parentRow.version_id,
        revision_index: revisionIndex,
        model_id: modelId,
        prompt,
        aspect_ratio: aspectRatio,
        count,
        reference_inputs_json: JSON.stringify(referenceInputs),
        channel_kind: CHANNEL_KIND,
        execution_origin: "failed",
        account_alias: accountAlias,
        billing_state: overview.billingState,
        original_sha256: originalSha256,
        artifact_path: null,
        file_name: null,
        sha256: null,
        mime_type: null,
        format: "unknown",
        width: null,
        height: null,
        size_bytes: null,
        is_verified_real: 0,
        is_selected: 0,
        error_code: code,
        error_message: message,
        created_at: now,
      };
      this.insertVersionRow(failedRow);
      // Confirm original & parent stayed untouched even after failure
      if (originalDiskPath && originalRow?.sha256) {
        this.assertFileMatchesSha256(originalDiskPath, originalRow.sha256, "链首原图");
      }
      return {
        version: mapVersionRow(failedRow),
        parentVersion: mapVersionRow(parentRow),
        originalUntouchedVerified: true,
        flowFallbackCount: 0,
        paidApiFallbackCount: 0,
        providerLocked: PROVIDER_LOCK,
        blockedByBilling: false,
        errorMessage: message,
      };
    }

    const inspected = this.verifyRealImage(driverResponse.imageBytes, {
      expectedAspectRatio: aspectRatio,
      verifyAspectRatio: input.verifyAspectRatio ?? false,
    });

    const { artifactPath, fileName } = this.writeArtifactAtomically({
      projectId,
      chainId: parentRow.chain_id,
      revisionIndex,
      versionId,
      format: inspected.format,
      bytes: driverResponse.imageBytes,
      expectedSha256: inspected.sha256,
    });

    // Re-verify original and parent files on disk remain completely untouched after write!
    this.assertFileMatchesSha256(parentDiskPath, parentRow.sha256, "父版本");
    if (originalDiskPath && originalRow?.sha256) {
      this.assertFileMatchesSha256(originalDiskPath, originalRow.sha256, "链首原图");
    }

    const row: ImageVersionRow = {
      version_id: versionId,
      project_id: projectId,
      chain_id: parentRow.chain_id,
      parent_version_id: parentRow.version_id,
      revision_index: revisionIndex,
      model_id: modelId,
      prompt,
      aspect_ratio: aspectRatio,
      count,
      reference_inputs_json: JSON.stringify(referenceInputs),
      channel_kind: CHANNEL_KIND,
      execution_origin: "generated_controlled",
      account_alias: accountAlias,
      billing_state: overview.billingState,
      original_sha256: originalSha256,
      artifact_path: artifactPath,
      file_name: fileName,
      sha256: inspected.sha256,
      mime_type: inspected.mimeType,
      format: inspected.format,
      width: inspected.width,
      height: inspected.height,
      size_bytes: inspected.sizeBytes,
      is_verified_real: 1,
      is_selected: 1,
      error_code: null,
      error_message: null,
      created_at: now,
    };
    this.insertVersionRow(row);
    this.setChainSelectedVersion(projectId, parentRow.chain_id, versionId);

    const version = mapVersionRow(row);
    assertNoSensitiveLeakage(version);
    return {
      version,
      parentVersion: mapVersionRow(parentRow),
      originalUntouchedVerified: true,
      flowFallbackCount: 0,
      paidApiFallbackCount: 0,
      providerLocked: PROVIDER_LOCK,
      blockedByBilling: false,
      errorMessage: null,
    };
  }

  importWebHandoffImage(
    input: ImportAiStudioImageInput,
    overview: AiStudioOverviewDetail,
  ): AiStudioImageActionOutcome {
    const projectId = validateProjectId(input.projectId);
    assertProviderLockedToAiStudioWeb(input.provider);

    let rawBytes: Uint8Array;
    if (input.imageBytesBase64 && input.imageBytesBase64.trim().length > 0) {
      rawBytes = decodeBase64ImageBytes(input.imageBytesBase64);
    } else if (input.localImagePath && input.localImagePath.trim().length > 0) {
      // Reuse strict local attachment guard (rejects URLs, traversals, .env/keys/cookies, symlinks)
      const checked = inspectLocalAttachment(input.localImagePath);
      const ext = checked.extension.toLowerCase();
      if (!ALLOWED_REF_EXTENSIONS.has(ext)) {
        throw new HubError({
          code: HUB_ERROR_CODES.HANDOFF_VALIDATION_FAILED,
          message: `导入文件扩展名不支持（${checked.fileName}），仅接受真实 PNG / JPEG / WebP 图片。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请提供真实 PNG / JPEG / WebP 图片文件。",
        });
      }
      if (checked.sizeBytes > MAX_IMAGE_BYTES) {
        throw new HubError({
          code: HUB_ERROR_CODES.INVALID_INPUT,
          message: `导入图片体积超出上限（16 MiB）：${checked.fileName}。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请压缩图片后再导入。",
        });
      }
      rawBytes = new Uint8Array(fs.readFileSync(fs.realpathSync(input.localImagePath.trim())));
    } else {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "请提供网页导出的图片文件（localImagePath 或 imageBytesBase64）。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请选择真实 PNG / JPEG / WebP 图像后执行网页接手导入。",
      });
    }

    const now = this.clock().toISOString();

    // Case A: Fulfilling an existing unverified waiting_web_handoff / draft version
    if (input.targetVersionId) {
      const targetVersionId = validateImageVersionId(input.targetVersionId);
      const targetRow = this.loadVersionRow(projectId, targetVersionId);
      if (!targetRow) {
        throw new HubError({
          code: HUB_ERROR_CODES.DRAFT_NOT_FOUND,
          message: "当前项目中未找到待导入的目标版本记录。",
          retryable: false,
          possibleCharge: false,
          nextAction: "请从当前项目版本列表中选择有效的 targetVersionId。",
        });
      }
      if (targetRow.is_verified_real === 1) {
        throw new HubError({
          code: HUB_ERROR_CODES.IDEMPOTENCY_CONFLICT,
          message: "目标版本已归档为已核验真实图片，严禁覆盖既有版本文件。",
          retryable: false,
          possibleCharge: false,
          nextAction: "请基于该版本发起改图，或省略 targetVersionId 导入为新版本。",
        });
      }

      const inspected = this.verifyRealImage(rawBytes, {
        expectedAspectRatio: targetRow.aspect_ratio,
        verifyAspectRatio: input.verifyAspectRatio ?? false,
      });
      const { artifactPath, fileName } = this.writeArtifactAtomically({
        projectId,
        chainId: targetRow.chain_id,
        revisionIndex: targetRow.revision_index,
        versionId: targetRow.version_id,
        format: inspected.format,
        bytes: rawBytes,
        expectedSha256: inspected.sha256,
      });
      const originalSha256 = targetRow.original_sha256 ?? inspected.sha256;

      this.db
        .prepare(
          `UPDATE aistudio_image_versions
           SET execution_origin = 'imported_web_handoff',
               original_sha256 = ?,
               artifact_path = ?,
               file_name = ?,
               sha256 = ?,
               mime_type = ?,
               format = ?,
               width = ?,
               height = ?,
               size_bytes = ?,
               is_verified_real = 1,
               error_code = NULL,
               error_message = NULL
           WHERE project_id = ? AND version_id = ?`,
        )
        .run(
          originalSha256,
          artifactPath,
          fileName,
          inspected.sha256,
          inspected.mimeType,
          inspected.format,
          inspected.width,
          inspected.height,
          inspected.sizeBytes,
          projectId,
          targetRow.version_id,
        );
      this.setChainSelectedVersion(projectId, targetRow.chain_id, targetRow.version_id);

      const updated = this.loadVersionRow(projectId, targetRow.version_id)!;
      return {
        version: mapVersionRow(updated),
        parentVersion: targetRow.parent_version_id
          ? (() => {
              const p = this.loadVersionRow(projectId, targetRow.parent_version_id!);
              return p ? mapVersionRow(p) : null;
            })()
          : null,
        originalUntouchedVerified: true,
        flowFallbackCount: 0,
        paidApiFallbackCount: 0,
        providerLocked: PROVIDER_LOCK,
        blockedByBilling: false,
        errorMessage: null,
      };
    }

    // Case B: Importing a new web-handoff image (standalone original OR linked child edit)
    let parentRow: ImageVersionRow | null = null;
    if (input.parentVersionId) {
      const parentVersionId = validateImageVersionId(input.parentVersionId);
      parentRow = this.loadVersionRow(projectId, parentVersionId);
      if (!parentRow) {
        throw new HubError({
          code: HUB_ERROR_CODES.DRAFT_NOT_FOUND,
          message: "当前项目中未找到指定的父版本图片。",
          retryable: false,
          possibleCharge: false,
          nextAction: "请先选择有效的 parentVersionId。",
        });
      }
      if ((parentRow.file_name || parentRow.artifact_path) && parentRow.sha256) {
        this.assertFileMatchesSha256(this.resolveRowDiskPath(parentRow), parentRow.sha256, "父版本");
      }
    }

    const modelId = normalizeImageModelId(input.modelId ?? parentRow?.model_id);
    const spec = AI_STUDIO_IMAGE_MODEL_SPECS[modelId];
    const prompt = sanitizeImagePrompt(input.prompt?.trim() || "网页接手导入图片");
    const aspectRatio = normalizeAspectRatio(input.aspectRatio ?? parentRow?.aspect_ratio);
    const referenceInputs = validateReferenceInputs(spec, input.referencePaths);
    const accountAlias = this.resolveAccountAlias(
      projectId,
      overview,
      input.accountAlias ?? parentRow?.account_alias,
    );

    const inspected = this.verifyRealImage(rawBytes, {
      expectedAspectRatio: aspectRatio,
      verifyAspectRatio: input.verifyAspectRatio ?? false,
    });

    const chainId = parentRow?.chain_id ?? `imgc_${crypto.randomBytes(6).toString("hex")}`;
    const revisionIndex = parentRow
      ? this.nextRevisionIndexForChain(projectId, parentRow.chain_id)
      : 0;
    const versionId = `imgv_${crypto.randomBytes(6).toString("hex")}`;
    const originalSha256 = parentRow?.original_sha256 ?? parentRow?.sha256 ?? inspected.sha256;

    const { artifactPath, fileName } = this.writeArtifactAtomically({
      projectId,
      chainId,
      revisionIndex,
      versionId,
      format: inspected.format,
      bytes: rawBytes,
      expectedSha256: inspected.sha256,
    });

    const row: ImageVersionRow = {
      version_id: versionId,
      project_id: projectId,
      chain_id: chainId,
      parent_version_id: parentRow?.version_id ?? null,
      revision_index: revisionIndex,
      model_id: modelId,
      prompt,
      aspect_ratio: aspectRatio,
      count: 1,
      reference_inputs_json: JSON.stringify(referenceInputs),
      channel_kind: CHANNEL_KIND,
      execution_origin: "imported_web_handoff",
      account_alias: accountAlias,
      billing_state: overview.billingState,
      original_sha256: originalSha256,
      artifact_path: artifactPath,
      file_name: fileName,
      sha256: inspected.sha256,
      mime_type: inspected.mimeType,
      format: inspected.format,
      width: inspected.width,
      height: inspected.height,
      size_bytes: inspected.sizeBytes,
      is_verified_real: 1,
      is_selected: 1,
      error_code: null,
      error_message: null,
      created_at: now,
    };
    this.insertVersionRow(row);
    this.setChainSelectedVersion(projectId, chainId, versionId);

    return {
      version: mapVersionRow(row),
      parentVersion: parentRow ? mapVersionRow(parentRow) : null,
      originalUntouchedVerified: true,
      flowFallbackCount: 0,
      paidApiFallbackCount: 0,
      providerLocked: PROVIDER_LOCK,
      blockedByBilling: false,
      errorMessage: null,
    };
  }

  listVersions(
    rawProjectId: string,
    options?: { chainId?: string; limit?: number },
  ): AiStudioImageVersionView[] {
    const projectId = validateProjectId(rawProjectId);
    const limit = Math.max(1, Math.min(100, Math.floor(options?.limit ?? 30)));
    let rows: ImageVersionRow[];
    if (options?.chainId) {
      const chainId = validateImageChainId(options.chainId);
      rows = this.db
        .prepare(
          `SELECT * FROM aistudio_image_versions
           WHERE project_id = ? AND chain_id = ?
           ORDER BY revision_index ASC, created_at ASC
           LIMIT ?`,
        )
        .all(projectId, chainId, limit) as unknown as ImageVersionRow[];
    } else {
      rows = this.db
        .prepare(
          `SELECT * FROM aistudio_image_versions
           WHERE project_id = ?
           ORDER BY created_at DESC, revision_index DESC
           LIMIT ?`,
        )
        .all(projectId, limit) as unknown as ImageVersionRow[];
    }
    const views = rows.map(mapVersionRow);
    assertNoSensitiveLeakage(views);
    return views;
  }

  getVersion(rawProjectId: string, rawVersionId: string): AiStudioImageVersionView {
    const projectId = validateProjectId(rawProjectId);
    const versionId = validateImageVersionId(rawVersionId);
    const row = this.loadVersionRow(projectId, versionId);
    if (!row) {
      throw new HubError({
        code: HUB_ERROR_CODES.DRAFT_NOT_FOUND,
        message: "当前项目中未找到指定的图片版本。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请确认 versionId 属于当前项目。",
      });
    }
    return mapVersionRow(row);
  }

  selectVersion(rawProjectId: string, rawVersionId: string): AiStudioImageVersionView {
    const projectId = validateProjectId(rawProjectId);
    const versionId = validateImageVersionId(rawVersionId);
    const row = this.loadVersionRow(projectId, versionId);
    if (!row) {
      throw new HubError({
        code: HUB_ERROR_CODES.DRAFT_NOT_FOUND,
        message: "当前项目中未找到指定的图片版本。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请从当前项目版本列表中选择。",
      });
    }
    if (!row.is_verified_real || !row.artifact_path || !row.sha256) {
      throw new HubError({
        code: HUB_ERROR_CODES.HANDOFF_VALIDATION_FAILED,
        message: "仅允许选用已核验的真实图片版本（草稿、待网页接手或失败记录不能标为已选用成品）。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请先完成生成或通过网页接手导入真实图片。",
      });
    }
    this.assertFileMatchesSha256(this.resolveRowDiskPath(row), row.sha256, `版本 v${row.revision_index}`);
    this.setChainSelectedVersion(projectId, row.chain_id, row.version_id);
    const updated = this.loadVersionRow(projectId, row.version_id)!;
    return mapVersionRow(updated);
  }

  getPreviewDataUrl(rawProjectId: string, rawVersionId: string): AiStudioImagePreviewResult {
    const projectId = validateProjectId(rawProjectId);
    const versionId = validateImageVersionId(rawVersionId);
    const row = this.loadVersionRow(projectId, versionId);
    if (!row || !row.is_verified_real || !row.artifact_path || !row.sha256 || !row.mime_type) {
      throw new HubError({
        code: HUB_ERROR_CODES.HANDOFF_VALIDATION_FAILED,
        message: "当前版本尚未生成或未通过真实图片校验，无法提供原图预览。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请先生成或导入可解码的真实图片。",
      });
    }
    const bytes = this.assertFileMatchesSha256(this.resolveRowDiskPath(row), row.sha256, `版本 v${row.revision_index}`);
    if (bytes.byteLength > MAX_PREVIEW_BYTES) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: `图片超过内联预览上限（2 MiB），请直接从本地路径打开：${row.file_name ?? row.version_id}。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请使用本地图片查看器打开原件。",
      });
    }
    const dataUrl = `data:${row.mime_type};base64,${Buffer.from(bytes).toString("base64")}`;
    return {
      versionId: row.version_id,
      chainId: row.chain_id,
      revisionIndex: row.revision_index,
      fileName: row.file_name ?? `${row.version_id}.png`,
      mimeType: row.mime_type,
      width: row.width ?? 0,
      height: row.height ?? 0,
      sizeBytes: row.size_bytes ?? bytes.byteLength,
      sha256: row.sha256,
      originalSha256: row.original_sha256,
      executionOrigin: row.execution_origin,
      dataUrl,
    };
  }
}
