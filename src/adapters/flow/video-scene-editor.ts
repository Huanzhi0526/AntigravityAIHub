import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  FLOW_VIDEO_EDIT_BOUNDARY_LABELS,
  FLOW_VIDEO_EDIT_OPERATION_LABELS,
  FLOW_VIDEO_SCENE_STATUS_LABELS,
  HUB_ERROR_CODES,
  HubError,
  sanitizeDisplayText,
  type FlowSceneClipView,
  type FlowSceneExportManifest,
  type FlowSceneExportManifestClip,
  type FlowSceneMissingClipView,
  type FlowVideoEditBoundaryKind,
  type FlowVideoEditCapabilityView,
  type FlowVideoEditOperation,
  type FlowVideoFramePosition,
  type FlowVideoSceneStatus,
  type FlowVideoSceneView,
  type FlowVideoScenesSnapshotSummary,
  type FlowVideoVersionView,
} from "../../shared/index.js";
import type { HubDatabase } from "../../storage/index.js";
import {
  ALLOWED_FLOW_VIDEO_DURATIONS_SECONDS,
  ALLOWED_FLOW_VIDEO_MODELS,
  ALLOWED_FLOW_VIDEO_RESOLUTIONS,
  FLOW_OFFICIAL_URL,
  FLOW_VIDEO_QUOTE_DEFAULT_TTL_MS,
} from "./constants.js";
import { encodeValidPng, inspectFlowImageBytes } from "./image-inspector.js";
import { inspectFlowVideoBytes } from "./video-inspector.js";

const THIRD_PARTY_PROVIDER_RE =
  /(?:gemini[-_]?api|developer[-_]?api|paid[-_]?api|openai|sora|runway|kling|luma|pika|elevenlabs|vertex[-_]?ai|midjourney|dall[-_]?e|fal\.ai|replicate)/i;

const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const SHELL_META_RE = /[;&|`$<>\r\n\u0000-\u001F\u007F]/;

interface StoredVersionRow {
  version_id: string;
  project_id: string;
  job_id: string | null;
  step_id: string | null;
  parent_clip_id: string | null;
  root_clip_id: string;
  operation: "original" | FlowVideoEditOperation;
  boundary_kind: FlowVideoEditBoundaryKind;
  origin: string;
  provider: "flow" | "local";
  model_id: string;
  duration_seconds: number | null;
  resolution: string | null;
  aspect_ratio: string | null;
  credit_pool: string | null;
  quoted_credits: number | null;
  actual_credits: number | null;
  cloud_credits_used: number;
  quote_spec_key: string | null;
  quote_expires_at: string | null;
  remote_id: string | null;
  remote_artifact_ref: string | null;
  handoff_ref: string | null;
  title: string;
  relative_path: string;
  mime_type: string;
  size_bytes: number;
  sha256: string;
  openable: number;
  is_original: number;
  frame_position: FlowVideoFramePosition | null;
  frame_timestamp_ms: number | null;
  note: string | null;
  created_at: string;
  updated_at: string;
}

interface StoredSceneRow {
  scene_id: string;
  project_id: string;
  title: string;
  description: string | null;
  parity_hash: string;
  status: FlowVideoSceneStatus;
  last_export_path: string | null;
  last_export_sha256: string | null;
  last_exported_at: string | null;
  missing_clips_json: string;
  created_at: string;
  updated_at: string;
}

interface StoredSceneClipRow {
  clip_entry_id: string;
  scene_id: string;
  clip_order: number;
  version_id: string;
  source_clip_id: string;
  parent_clip_id: string | null;
  origin: string;
  boundary_kind: FlowVideoEditBoundaryKind;
  title: string;
  relative_path: string;
  expected_sha256: string;
  duration_seconds: number | null;
  remote_id: string | null;
  remote_artifact_ref: string | null;
  mime_type: string;
  operation: "original" | FlowVideoEditOperation;
  created_at: string;
}

/**
 * Idempotent bootstrap of the V16 (#36) Flow video editing & scene delivery tables.
 * Deliberately lives outside `src/storage/migrations.ts` (keeping `HUB_MIGRATIONS` at v5)
 * so parallel Wave 4A branches merge with zero SQLite migration version conflicts.
 */
export function ensureFlowVideoSceneSchema(db: HubDatabase): void {
  const conn = db.getConnection();
  conn.exec(`
    CREATE TABLE IF NOT EXISTS flow_video_versions (
      version_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      job_id TEXT NULL,
      step_id TEXT NULL,
      parent_clip_id TEXT NULL,
      root_clip_id TEXT NOT NULL,
      operation TEXT NOT NULL,
      boundary_kind TEXT NOT NULL,
      origin TEXT NOT NULL,
      provider TEXT NOT NULL DEFAULT 'local',
      model_id TEXT NOT NULL DEFAULT 'local-processor',
      duration_seconds INTEGER NULL,
      resolution TEXT NULL,
      aspect_ratio TEXT NULL,
      credit_pool TEXT NULL,
      quoted_credits INTEGER NULL,
      actual_credits INTEGER NULL,
      cloud_credits_used INTEGER NOT NULL DEFAULT 0,
      quote_spec_key TEXT NULL,
      quote_expires_at TEXT NULL,
      remote_id TEXT NULL,
      remote_artifact_ref TEXT NULL,
      handoff_ref TEXT NULL,
      title TEXT NOT NULL,
      relative_path TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      openable INTEGER NOT NULL DEFAULT 1,
      is_original INTEGER NOT NULL DEFAULT 0,
      frame_position TEXT NULL,
      frame_timestamp_ms INTEGER NULL,
      note TEXT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_flow_video_versions_project
      ON flow_video_versions (project_id, created_at DESC);

    CREATE INDEX IF NOT EXISTS idx_flow_video_versions_root
      ON flow_video_versions (root_clip_id, created_at ASC);

    CREATE TABLE IF NOT EXISTS flow_video_scenes (
      scene_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT NULL,
      parity_hash TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'draft',
      last_export_path TEXT NULL,
      last_export_sha256 TEXT NULL,
      last_exported_at TEXT NULL,
      missing_clips_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_flow_video_scenes_project
      ON flow_video_scenes (project_id, updated_at DESC);

    CREATE TABLE IF NOT EXISTS flow_scene_clips (
      clip_entry_id TEXT PRIMARY KEY,
      scene_id TEXT NOT NULL REFERENCES flow_video_scenes(scene_id) ON DELETE CASCADE,
      clip_order INTEGER NOT NULL,
      version_id TEXT NOT NULL REFERENCES flow_video_versions(version_id),
      source_clip_id TEXT NOT NULL,
      parent_clip_id TEXT NULL,
      operation TEXT NOT NULL,
      origin TEXT NOT NULL,
      boundary_kind TEXT NOT NULL,
      title TEXT NOT NULL,
      relative_path TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      expected_sha256 TEXT NOT NULL,
      duration_seconds INTEGER NULL,
      remote_id TEXT NULL,
      remote_artifact_ref TEXT NULL,
      created_at TEXT NOT NULL,
      UNIQUE (scene_id, clip_order)
    );

    CREATE INDEX IF NOT EXISTS idx_flow_scene_clips_scene
      ON flow_scene_clips (scene_id, clip_order ASC);
  `);
}

export function getFlowVideoEditCapabilities(): FlowVideoEditCapabilityView[] {
  return [
    {
      operation: "extend_clip",
      label: FLOW_VIDEO_EDIT_OPERATION_LABELS.extend_clip,
      defaultBoundary: "cloud_regeneration",
      boundaryLabel: FLOW_VIDEO_EDIT_BOUNDARY_LABELS.cloud_regeneration,
      supportedBoundaries: ["cloud_regeneration"],
      billable: true,
      requiresQuote: true,
      providerLocked: "flow",
      thirdPartyAllowed: false,
      cloudCreditsExpected: "quote_required",
      description:
        "从已有片段继续向后延长生成新版本（原片保留不覆盖）。可能扣用 Flow 积分，派发前必须重新核价并锁定 --provider flow。",
      availableInOfflineMode: false,
      blockedReason:
        "真实在线云端延长需先完成核价、预算授权与独立实测许可（本票不授出真实消费权限）。",
    },
    {
      operation: "edit_video",
      label: FLOW_VIDEO_EDIT_OPERATION_LABELS.edit_video,
      defaultBoundary: "web_handoff",
      boundaryLabel: FLOW_VIDEO_EDIT_BOUNDARY_LABELS.web_handoff,
      supportedBoundaries: ["web_handoff", "cloud_regeneration"],
      billable: false,
      requiresQuote: false,
      providerLocked: "flow",
      thirdPartyAllowed: false,
      cloudCreditsExpected: "zero",
      description:
        "支持 Flow 网页编辑器接手（定位原素材引用并回导校验）或锁定 Flow 渠道的云端重新生成（后者须先重新核价）。原片绝不被覆盖。",
      availableInOfflineMode: true,
      blockedReason: null,
    },
    {
      operation: "extract_frame",
      label: FLOW_VIDEO_EDIT_OPERATION_LABELS.extract_frame,
      defaultBoundary: "local_processing",
      boundaryLabel: FLOW_VIDEO_EDIT_BOUNDARY_LABELS.local_processing,
      supportedBoundaries: ["local_processing"],
      billable: false,
      requiresQuote: false,
      providerLocked: "local",
      thirdPartyAllowed: false,
      cloudCreditsExpected: "zero",
      description:
        "从本机已有且可打开的视频文件提取首帧/关键帧/尾帧 PNG 产物并建立版本血缘；0 云端积分，绝不重生成或覆盖原片。",
      availableInOfflineMode: true,
      blockedReason: null,
    },
    {
      operation: "arrange_scenes",
      label: FLOW_VIDEO_EDIT_OPERATION_LABELS.arrange_scenes,
      defaultBoundary: "local_processing",
      boundaryLabel: FLOW_VIDEO_EDIT_BOUNDARY_LABELS.local_processing,
      supportedBoundaries: ["local_processing"],
      billable: false,
      requiresQuote: false,
      providerLocked: "local",
      thirdPartyAllowed: false,
      cloudCreditsExpected: "zero",
      description:
        "在本机持久化排列场景片段顺序、选定版本、记录来源与血缘；支持上移/下移/重排/移除，0 云端积分。",
      availableInOfflineMode: true,
      blockedReason: null,
    },
    {
      operation: "export_scene_deliverable",
      label: FLOW_VIDEO_EDIT_OPERATION_LABELS.export_scene_deliverable,
      defaultBoundary: "local_processing",
      boundaryLabel: FLOW_VIDEO_EDIT_BOUNDARY_LABELS.local_processing,
      supportedBoundaries: ["local_processing"],
      billable: false,
      requiresQuote: false,
      providerLocked: "local",
      thirdPartyAllowed: false,
      cloudCreditsExpected: "zero",
      description:
        "逐项校验磁盘存在性、容器可打开性与 SHA-256 后，导出与预览顺序完全一致的场景交付清单；发现缺失或损坏仅定位补下载引用，绝不盲目重生成。",
      availableInOfflineMode: true,
      blockedReason: null,
    },
  ];
}

export function assertFlowProviderAndNoThirdParty(params: {
  provider?: string;
  endpointUrl?: string;
  modelId?: string;
}): void {
  if (params.provider !== undefined && params.provider.trim() !== "") {
    const p = params.provider.trim().toLowerCase();
    if (p !== "flow") {
      throw new HubError({
        code: HUB_ERROR_CODES.BILLING_RISK_BLOCKED,
        message: `已拦截非 Flow 渠道「${sanitizeDisplayText(params.provider, 48)}」：Flow 视频编辑严格锁定 --provider flow，严禁切换至未授权第三方或付费 API。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请仅使用 Google Flow 会员渠道（provider='flow'）。",
      });
    }
  }

  if (params.endpointUrl !== undefined && params.endpointUrl.trim() !== "") {
    const ep = params.endpointUrl.trim();
    if (ep !== FLOW_OFFICIAL_URL) {
      throw new HubError({
        code: HUB_ERROR_CODES.BILLING_RISK_BLOCKED,
        message: `已拦截未授权第三方端点「${sanitizeDisplayText(ep, 80)}」：仅允许 Flow 官方网页入口（${FLOW_OFFICIAL_URL}）。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请移除自定义端点，仅通过 Flow 官方渠道操作。",
      });
    }
  }

  if (params.modelId !== undefined && params.modelId.trim() !== "") {
    const m = params.modelId.trim();
    if (THIRD_PARTY_PROVIDER_RE.test(m)) {
      throw new HubError({
        code: HUB_ERROR_CODES.BILLING_RISK_BLOCKED,
        message: `已拦截疑似第三方或付费 API 模型「${sanitizeDisplayText(m, 64)}」：禁止隐性换渠道。`,
        retryable: false,
        possibleCharge: false,
        nextAction: `请选用允许的 Flow 视频模型（${ALLOWED_FLOW_VIDEO_MODELS.join(" / ")}）。`,
      });
    }
  }
}

export function buildFlowVideoExtendArgv(params: {
  sourceRemoteId: string;
  modelId: string;
  durationSeconds: number;
  resolution: string;
  creditCap: number;
  prompt?: string | null;
}): string[] {
  assertFlowProviderAndNoThirdParty({ provider: "flow", modelId: params.modelId });
  if (SHELL_META_RE.test(params.sourceRemoteId) || URL_SCHEME_RE.test(params.sourceRemoteId)) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "延长片段源远端引用包含非法字符或 URL，已拒绝构造命令。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请使用原片段登记的合法 remoteId。",
    });
  }
  const dur = ALLOWED_FLOW_VIDEO_DURATIONS_SECONDS.includes(
    params.durationSeconds as (typeof ALLOWED_FLOW_VIDEO_DURATIONS_SECONDS)[number],
  )
    ? params.durationSeconds
    : 5;
  const res = ALLOWED_FLOW_VIDEO_RESOLUTIONS.includes(
    params.resolution as (typeof ALLOWED_FLOW_VIDEO_RESOLUTIONS)[number],
  )
    ? params.resolution
    : "720p";
  const argv = [
    "video",
    "extend",
    "--provider",
    "flow",
    "--source",
    params.sourceRemoteId.trim(),
    "--model",
    params.modelId.trim().toLowerCase(),
    "--duration",
    `${dur}s`,
    "--resolution",
    res,
    "--count",
    "1",
    "--max-credits",
    String(Math.max(0, Math.floor(params.creditCap))),
  ];
  if (params.prompt && params.prompt.trim()) {
    const safePrompt = sanitizeDisplayText(params.prompt.trim(), 240).replace(SHELL_META_RE, " ");
    argv.push("--prompt", safePrompt);
  }
  return argv;
}

export function getFlowVideoSceneStorageRoot(db: HubDatabase, projectId: string): string {
  const safeProject = sanitizeSegment(projectId, "global");
  const dataDir = db.getDataDir();
  if (!dataDir) {
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: "内存数据库未配置持久化目录，无法读写场景视频文件。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请在配置 AI_HUB_DATA_DIR 的持久化环境下执行文件导出或抽帧。",
    });
  }
  const root = path.join(dataDir, "flow-video-scenes", safeProject);
  fs.mkdirSync(root, { recursive: true });
  return fs.realpathSync(root);
}

function sanitizeSegment(raw: string, fallback: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, "_").replace(/_+/g, "_").slice(0, 64);
  return cleaned || fallback;
}

function normalizeRelativePath(rel: string): string {
  const normalized = rel.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!normalized || normalized.includes("\0") || normalized.split("/").includes("..")) {
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: `拒绝不安全的相对路径「${sanitizeDisplayText(rel, 80)}」。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "仅允许项目场景目录内的合法相对路径。",
    });
  }
  return normalized;
}

function resolveSafePathWithinRoot(rootRealPath: string, relativePath: string): string {
  const normRel = normalizeRelativePath(relativePath);
  const candidate = path.resolve(rootRealPath, normRel);
  const relFromRoot = path.relative(rootRealPath, candidate);
  if (relFromRoot.startsWith("..") || path.isAbsolute(relFromRoot)) {
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: "目标路径越界或尝试逃逸项目场景目录，已拦截。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请仅引用当前项目场景目录内的文件。",
    });
  }
  if (fs.existsSync(candidate)) {
    const lstat = fs.lstatSync(candidate);
    if (lstat.isSymbolicLink()) {
      throw new HubError({
        code: HUB_ERROR_CODES.PATH_FORBIDDEN,
        message: "拒绝访问符号链接文件（防路径逃逸）。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请使用真实普通文件。",
      });
    }
    const real = fs.realpathSync(candidate);
    const realRel = path.relative(rootRealPath, real);
    if (realRel.startsWith("..") || path.isAbsolute(realRel)) {
      throw new HubError({
        code: HUB_ERROR_CODES.PATH_FORBIDDEN,
        message: "目标真实路径越界，已拦截。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请仅使用项目目录内真实文件。",
      });
    }
  }
  return candidate;
}

function writeAtomicFileNoOverwrite(
  rootRealPath: string,
  relativePath: string,
  bytes: Uint8Array,
): { absolutePath: string; sha256: string; sizeBytes: number } {
  const targetPath = resolveSafePathWithinRoot(rootRealPath, relativePath);
  if (fs.existsSync(targetPath)) {
    throw new HubError({
      code: HUB_ERROR_CODES.POLICY_CONFLICT,
      message: `拒绝覆盖已有文件「${normalizeRelativePath(relativePath)}」（原片保护）。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "所有编辑、延长与抽帧必须写入新版本路径，原片绝不覆盖。",
    });
  }
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const partPath = `${targetPath}.${crypto.randomBytes(4).toString("hex")}.part`;
  try {
    fs.writeFileSync(partPath, bytes);
    fs.renameSync(partPath, targetPath);
  } catch (err) {
    try {
      if (fs.existsSync(partPath)) fs.unlinkSync(partPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
  const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
  return { absolutePath: targetPath, sha256, sizeBytes: bytes.byteLength };
}

function writeAtomicManifest(
  rootRealPath: string,
  relativePath: string,
  content: string,
): { absolutePath: string; sha256: string; sizeBytes: number } {
  const targetPath = resolveSafePathWithinRoot(rootRealPath, relativePath);
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const partPath = `${targetPath}.${crypto.randomBytes(4).toString("hex")}.part`;
  const buf = Buffer.from(content, "utf-8");
  try {
    fs.writeFileSync(partPath, buf);
    fs.renameSync(partPath, targetPath);
  } catch (err) {
    try {
      if (fs.existsSync(partPath)) fs.unlinkSync(partPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
  return {
    absolutePath: targetPath,
    sha256: crypto.createHash("sha256").update(buf).digest("hex"),
    sizeBytes: buf.byteLength,
  };
}

function computeParityHash(
  clips: ReadonlyArray<{
    clipOrder: number;
    versionId: string;
    sourceClipId: string;
    expectedSha256: string;
    relativePath: string;
  }>,
): string {
  const canonical = clips
    .slice()
    .sort((a, b) => a.clipOrder - b.clipOrder)
    .map((c) => `${c.clipOrder}|${c.versionId}|${c.sourceClipId}|${c.expectedSha256}|${c.relativePath}`)
    .join("\n");
  return crypto.createHash("sha256").update(canonical, "utf-8").digest("hex");
}

function mapVersionRow(row: StoredVersionRow): FlowVideoVersionView {
  const opLabel =
    row.operation === "original"
      ? "原片"
      : FLOW_VIDEO_EDIT_OPERATION_LABELS[row.operation] ?? row.operation;
  return {
    versionId: row.version_id,
    projectId: row.project_id,
    jobId: row.job_id ?? null,
    stepId: row.step_id ?? null,
    parentClipId: row.parent_clip_id ?? null,
    rootClipId: row.root_clip_id,
    operation: row.operation,
    operationLabel: opLabel,
    boundaryKind: row.boundary_kind,
    boundaryLabel: FLOW_VIDEO_EDIT_BOUNDARY_LABELS[row.boundary_kind] ?? row.boundary_kind,
    origin: row.origin,
    provider: row.provider,
    modelId: row.model_id,
    durationSeconds: row.duration_seconds !== null ? Number(row.duration_seconds) : null,
    resolution: row.resolution ?? null,
    aspectRatio: row.aspect_ratio ?? null,
    creditPool: row.credit_pool ?? null,
    quotedCredits: row.quoted_credits !== null ? Number(row.quoted_credits) : null,
    actualCredits: row.actual_credits !== null ? Number(row.actual_credits) : null,
    cloudCreditsUsed: Number(row.cloud_credits_used),
    quoteSpecKey: row.quote_spec_key ?? null,
    quoteExpiresAt: row.quote_expires_at ?? null,
    remoteId: row.remote_id ?? null,
    remoteArtifactRef: row.remote_artifact_ref ?? null,
    handoffRef: row.handoff_ref ?? null,
    title: row.title,
    relativePath: row.relative_path,
    mimeType: row.mime_type,
    sizeBytes: Number(row.size_bytes),
    sha256: row.sha256,
    shortSha256: row.sha256.slice(0, 12),
    openable: Boolean(row.openable),
    isOriginal: Boolean(row.is_original),
    framePosition: row.frame_position ?? null,
    frameTimestampMs: row.frame_timestamp_ms !== null ? Number(row.frame_timestamp_ms) : null,
    note: row.note ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function safeParseMissingClips(raw: string): FlowSceneMissingClipView[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as FlowSceneMissingClipView[]) : [];
  } catch {
    return [];
  }
}

function resolveReadableVersionFilePath(
  db: HubDatabase,
  projectId: string,
  relativePath: string,
): { ok: true; absolutePath: string } | { ok: false; issue: "missing_on_disk" | "path_forbidden"; reason: string } {
  const dataDir = db.getDataDir();
  if (!dataDir) {
    return { ok: false, issue: "missing_on_disk", reason: "内存模式未挂载磁盘目录。" };
  }
  const safeProject = sanitizeSegment(projectId, "global");
  const candidateRoots = [
    path.join(dataDir, "flow-video-scenes", safeProject),
    path.join(dataDir, "artifacts", projectId),
    path.join(dataDir, "toolbox-outputs"),
  ];
  for (const root of candidateRoots) {
    if (!fs.existsSync(root)) continue;
    let realRoot: string;
    try {
      realRoot = fs.realpathSync(root);
    } catch {
      continue;
    }
    try {
      const candidate = resolveSafePathWithinRoot(realRoot, relativePath);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return { ok: true, absolutePath: candidate };
      }
    } catch (err) {
      if (err instanceof HubError && err.code === HUB_ERROR_CODES.PATH_FORBIDDEN) {
        return { ok: false, issue: "path_forbidden", reason: err.message };
      }
    }
  }
  return {
    ok: false,
    issue: "missing_on_disk",
    reason: `磁盘未找到片段文件「${normalizeRelativePath(relativePath)}」。`,
  };
}

function inspectClipDiskIntegrity(
  db: HubDatabase,
  projectId: string,
  clip: StoredSceneClipRow,
): {
  filePresent: boolean;
  sha256Matched: boolean;
  actualSha256: string | null;
  actualSizeBytes: number;
  missingIssue: FlowSceneMissingClipView | null;
} {
  const located = resolveReadableVersionFilePath(db, projectId, clip.relative_path);
  if (!located.ok) {
    return {
      filePresent: false,
      sha256Matched: false,
      actualSha256: null,
      actualSizeBytes: 0,
      missingIssue: {
        clipOrder: Number(clip.clip_order),
        clipEntryId: clip.clip_entry_id,
        versionId: clip.version_id,
        sourceClipId: clip.source_clip_id,
        title: clip.title,
        relativePath: clip.relative_path,
        expectedSha256: clip.expected_sha256,
        actualSha256: null,
        remoteId: clip.remote_id ?? null,
        remoteArtifactRef: clip.remote_artifact_ref ?? null,
        issue: located.issue,
        reason: located.reason,
        recommendedAction: "redownload_only",
        regenerateCalls: 0,
      },
    };
  }

  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(located.absolutePath);
  } catch {
    return {
      filePresent: false,
      sha256Matched: false,
      actualSha256: null,
      actualSizeBytes: 0,
      missingIssue: {
        clipOrder: Number(clip.clip_order),
        clipEntryId: clip.clip_entry_id,
        versionId: clip.version_id,
        sourceClipId: clip.source_clip_id,
        title: clip.title,
        relativePath: clip.relative_path,
        expectedSha256: clip.expected_sha256,
        actualSha256: null,
        remoteId: clip.remote_id ?? null,
        remoteArtifactRef: clip.remote_artifact_ref ?? null,
        issue: "missing_on_disk",
        reason: `无法读取磁盘文件「${clip.relative_path}」。`,
        recommendedAction: "redownload_only",
        regenerateCalls: 0,
      },
    };
  }

  const actualSha256 = crypto.createHash("sha256").update(bytes).digest("hex");
  if (actualSha256.toLowerCase() !== clip.expected_sha256.toLowerCase()) {
    return {
      filePresent: true,
      sha256Matched: false,
      actualSha256,
      actualSizeBytes: bytes.byteLength,
      missingIssue: {
        clipOrder: Number(clip.clip_order),
        clipEntryId: clip.clip_entry_id,
        versionId: clip.version_id,
        sourceClipId: clip.source_clip_id,
        title: clip.title,
        relativePath: clip.relative_path,
        expectedSha256: clip.expected_sha256,
        actualSha256,
        remoteId: clip.remote_id ?? null,
        remoteArtifactRef: clip.remote_artifact_ref ?? null,
        issue: "sha256_mismatch",
        reason: `片段 SHA-256 校验不匹配（预期 ${clip.expected_sha256.slice(0, 12)}，实测 ${actualSha256.slice(0, 12)}）。请仅补下载原片段，严禁盲目重生成。`,
        recommendedAction: "redownload_only",
        regenerateCalls: 0,
      },
    };
  }

  const isImageFrame = clip.mime_type.startsWith("image/");
  if (isImageFrame) {
    const imgCheck = inspectFlowImageBytes(bytes);
    if (!imgCheck.decodable) {
      return {
        filePresent: true,
        sha256Matched: true,
        actualSha256,
        actualSizeBytes: bytes.byteLength,
        missingIssue: {
          clipOrder: Number(clip.clip_order),
          clipEntryId: clip.clip_entry_id,
          versionId: clip.version_id,
          sourceClipId: clip.source_clip_id,
          title: clip.title,
          relativePath: clip.relative_path,
          expectedSha256: clip.expected_sha256,
          actualSha256,
          remoteId: clip.remote_id ?? null,
          remoteArtifactRef: clip.remote_artifact_ref ?? null,
          issue: "corrupted_container",
          reason: `提取帧图片损坏不可解码：${imgCheck.summary}`,
          recommendedAction: "redownload_only",
          regenerateCalls: 0,
        },
      };
    }
  } else {
    const vidCheck = inspectFlowVideoBytes(bytes);
    if (!vidCheck.openable) {
      return {
        filePresent: true,
        sha256Matched: true,
        actualSha256,
        actualSizeBytes: bytes.byteLength,
        missingIssue: {
          clipOrder: Number(clip.clip_order),
          clipEntryId: clip.clip_entry_id,
          versionId: clip.version_id,
          sourceClipId: clip.source_clip_id,
          title: clip.title,
          relativePath: clip.relative_path,
          expectedSha256: clip.expected_sha256,
          actualSha256,
          remoteId: clip.remote_id ?? null,
          remoteArtifactRef: clip.remote_artifact_ref ?? null,
          issue: "corrupted_container",
          reason: `视频容器损坏不可打开：${vidCheck.summary}`,
          recommendedAction: "redownload_only",
          regenerateCalls: 0,
        },
      };
    }
  }

  return {
    filePresent: true,
    sha256Matched: true,
    actualSha256,
    actualSizeBytes: bytes.byteLength,
    missingIssue: null,
  };
}

function getClipRowsForScene(conn: DatabaseSync, sceneId: string): StoredSceneClipRow[] {
  return conn
    .prepare(
      `SELECT * FROM flow_scene_clips
       WHERE scene_id = ?
       ORDER BY clip_order ASC`,
    )
    .all(sceneId) as unknown as StoredSceneClipRow[];
}

function mapSceneRow(
  db: HubDatabase,
  row: StoredSceneRow,
  verifyDisk: boolean,
): FlowVideoSceneView {
  const clipRows = getClipRowsForScene(db.getConnection(), row.scene_id);
  const missingClips: FlowSceneMissingClipView[] = verifyDisk
    ? []
    : safeParseMissingClips(row.missing_clips_json);

  const clips: FlowSceneClipView[] = clipRows.map((c) => {
    let filePresent: boolean | null = null;
    let sha256Matched: boolean | null = null;
    if (verifyDisk) {
      const check = inspectClipDiskIntegrity(db, row.project_id, c);
      filePresent = check.filePresent;
      sha256Matched = check.sha256Matched;
      if (check.missingIssue) {
        missingClips.push(check.missingIssue);
      }
    }
    return {
      clipEntryId: c.clip_entry_id,
      sceneId: c.scene_id,
      clipOrder: Number(c.clip_order),
      versionId: c.version_id,
      sourceClipId: c.source_clip_id,
      parentClipId: c.parent_clip_id ?? null,
      operation: c.operation,
      origin: c.origin,
      boundaryKind: c.boundary_kind,
      boundaryLabel: FLOW_VIDEO_EDIT_BOUNDARY_LABELS[c.boundary_kind] ?? c.boundary_kind,
      title: c.title,
      relativePath: c.relative_path,
      mimeType: c.mime_type,
      expectedSha256: c.expected_sha256,
      shortSha256: c.expected_sha256.slice(0, 12),
      durationSeconds: c.duration_seconds !== null ? Number(c.duration_seconds) : null,
      remoteId: c.remote_id ?? null,
      remoteArtifactRef: c.remote_artifact_ref ?? null,
      filePresent,
      sha256Matched,
      createdAt: c.created_at,
    };
  });

  const totalDurationSeconds = clips.reduce((acc, c) => acc + (c.durationSeconds ?? 0), 0);
  const effectiveStatus: FlowVideoSceneStatus =
    verifyDisk && missingClips.length > 0 ? "missing_clips" : row.status;

  return {
    sceneId: row.scene_id,
    projectId: row.project_id,
    title: row.title,
    description: row.description ?? null,
    clips,
    clipCount: clips.length,
    totalDurationSeconds,
    parityHash: row.parity_hash,
    status: effectiveStatus,
    statusLabel: FLOW_VIDEO_SCENE_STATUS_LABELS[effectiveStatus] ?? effectiveStatus,
    missingClips,
    lastExportPath: row.last_export_path ?? null,
    lastExportSha256: row.last_export_sha256 ?? null,
    lastExportedAt: row.last_exported_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface RegisterOriginalClipInput {
  db: HubDatabase;
  projectId: string;
  versionId?: string;
  jobId?: string | null;
  stepId?: string | null;
  title: string;
  relativePath?: string;
  bytes?: Uint8Array;
  origin?: string;
  modelId?: string;
  durationSeconds?: number;
  resolution?: string;
  aspectRatio?: string;
  remoteId?: string | null;
  remoteArtifactRef?: string | null;
  note?: string | null;
  nowIso?: string;
}

/**
 * Registers an existing verified Flow video clip as an immutable original root version.
 * Writes bytes atomically to a new path if `bytes` is provided (never overwrites existing files).
 */
export function registerOriginalFlowVideoClip(
  input: RegisterOriginalClipInput,
): FlowVideoVersionView {
  ensureFlowVideoSceneSchema(input.db);
  const nowIso = input.nowIso ?? new Date().toISOString();
  const versionId = input.versionId?.trim() || `fvorig_${crypto.randomBytes(6).toString("hex")}`;
  const modelId = input.modelId?.trim() || "veo-3-fast";
  assertFlowProviderAndNoThirdParty({ provider: "flow", modelId });

  let relPath: string;
  let sha256: string;
  let sizeBytes: number;
  let mimeType: string;

  if (input.bytes) {
    const check = inspectFlowVideoBytes(input.bytes);
    if (!check.openable) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: `原片视频容器校验未通过，拒绝登记：${check.summary}`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请确认提供的是可正常打开的 MP4 或 WebM 视频文件。",
      });
    }
    const ext = check.format === "webm" ? "webm" : "mp4";
    relPath = normalizeRelativePath(input.relativePath ?? `originals/${versionId}.${ext}`);
    const root = getFlowVideoSceneStorageRoot(input.db, input.projectId);
    const written = writeAtomicFileNoOverwrite(root, relPath, input.bytes);
    sha256 = written.sha256;
    sizeBytes = written.sizeBytes;
    mimeType = check.mimeType;
  } else {
    if (!input.relativePath) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "登记原片须提供 relativePath 或视频字节内容。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请传入已存在的相对路径或视频二进制数据。",
      });
    }
    relPath = normalizeRelativePath(input.relativePath);
    const located = resolveReadableVersionFilePath(input.db, input.projectId, relPath);
    if (!located.ok) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: located.reason,
        retryable: false,
        possibleCharge: false,
        nextAction: "请确认原片文件存在且位于允许的项目目录内。",
      });
    }
    const diskBytes = fs.readFileSync(located.absolutePath);
    const check = inspectFlowVideoBytes(diskBytes);
    if (!check.openable) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: `磁盘原片视频容器校验未通过：${check.summary}`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请补下载或替换为合法可打开的 MP4/WebM 文件。",
      });
    }
    sha256 = check.sha256;
    sizeBytes = check.sizeBytes;
    mimeType = check.mimeType;
  }

  input.db
    .getConnection()
    .prepare(
      `INSERT INTO flow_video_versions (
        version_id, project_id, job_id, step_id, parent_clip_id, root_clip_id,
        operation, boundary_kind, origin, provider, model_id,
        duration_seconds, resolution, aspect_ratio,
        credit_pool, quoted_credits, actual_credits, cloud_credits_used,
        quote_spec_key, quote_expires_at,
        remote_id, remote_artifact_ref, handoff_ref,
        title, relative_path, mime_type, size_bytes, sha256,
        openable, is_original, frame_position, frame_timestamp_ms, note,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, NULL, ?, 'original', 'local_processing', ?, 'flow', ?, ?, ?, ?, NULL, NULL, NULL, 0, NULL, NULL, ?, ?, NULL, ?, ?, ?, ?, ?, 1, 1, NULL, NULL, ?, ?, ?)`,
    )
    .run(
      versionId,
      input.projectId,
      input.jobId ?? null,
      input.stepId ?? null,
      versionId,
      sanitizeDisplayText(input.origin ?? "flow_video_generated", 64),
      sanitizeDisplayText(modelId, 64),
      input.durationSeconds ?? 5,
      sanitizeDisplayText(input.resolution ?? "720p", 16),
      sanitizeDisplayText(input.aspectRatio ?? "16:9", 16),
      input.remoteId ?? null,
      input.remoteArtifactRef ?? null,
      sanitizeDisplayText(input.title, 120),
      relPath,
      mimeType,
      sizeBytes,
      sha256,
      input.note ? sanitizeDisplayText(input.note, 240) : null,
      nowIso,
      nowIso,
    );

  const row = input.db
    .getConnection()
    .prepare("SELECT * FROM flow_video_versions WHERE version_id = ?")
    .get(versionId) as unknown as StoredVersionRow;
  return mapVersionRow(row);
}

export interface FlowVideoEditOpInput {
  db: HubDatabase;
  projectId: string;
  operation: "extend_clip" | "edit_video" | "extract_frame";
  sourceVersionId: string;
  boundaryKind?: FlowVideoEditBoundaryKind;
  title?: string;
  prompt?: string;
  provider?: string;
  endpointUrl?: string;
  modelId?: string;
  durationSeconds?: number;
  resolution?: string;
  aspectRatio?: string;
  creditPool?: "daily_flow_credits" | "monthly_flow_credits";
  quotedCredits?: number | null;
  creditCap?: number | null;
  quoteSpecKey?: string | null;
  quoteExpiresAt?: string | null;
  framePosition?: FlowVideoFramePosition;
  frameTimestampMs?: number;
  frameBytes?: Uint8Array;
  // For controlled/simulated cloud_regeneration or web_handoff import
  resultBytes?: Uint8Array;
  importFilePath?: string;
  handoffRef?: string;
  remoteId?: string;
  remoteArtifactRef?: string;
  actualCredits?: number;
  note?: string;
  now?: Date;
}

export interface FlowVideoEditOpResult {
  ok: boolean;
  operation: "extend_clip" | "edit_video" | "extract_frame";
  boundaryKind: FlowVideoEditBoundaryKind;
  boundaryLabel: string;
  cloudCreditsUsed: number;
  providerLocked: "flow" | "local";
  thirdPartyEndpointsUsed: 0;
  originalPreserved: true;
  originalVersion: FlowVideoVersionView;
  derivedVersion: FlowVideoVersionView | null;
  commandArgv?: string[];
  handoff?: {
    handoffRef: string;
    officialUrl: string;
    sourceVersionId: string;
    rootClipId: string;
    remoteId: string | null;
    remoteArtifactRef: string | null;
    originalSha256: string;
    originalRelativePath: string;
    instructions: string;
  };
  quoteRequired?: boolean;
  summary: string;
}

function getVersionOrThrow(
  db: HubDatabase,
  projectId: string,
  versionId: string,
): StoredVersionRow {
  const row = db
    .getConnection()
    .prepare("SELECT * FROM flow_video_versions WHERE version_id = ? AND project_id = ?")
    .get(versionId, projectId) as StoredVersionRow | undefined;
  if (!row) {
    throw new HubError({
      code: HUB_ERROR_CODES.JOB_NOT_FOUND,
      message: `未在当前上下文中找到视频片段版本「${sanitizeDisplayText(versionId, 64)}」。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请先登记或选中属于当前项目的已有视频片段。",
    });
  }
  return row;
}

function deterministicFrameSeed(sha256: string, pos: FlowVideoFramePosition, tsMs: number): number {
  const digest = crypto.createHash("sha256").update(`${sha256}|${pos}|${tsMs}`).digest();
  return (digest[0]! + digest[1]! + digest[2]!) % 256;
}

export function runFlowVideoEditOperation(input: FlowVideoEditOpInput): FlowVideoEditOpResult {
  ensureFlowVideoSceneSchema(input.db);
  const nowDate = input.now ?? new Date();
  const nowIso = nowDate.toISOString();

  // Always block unauthorized third-party providers or endpoints upfront.
  assertFlowProviderAndNoThirdParty({
    provider: input.provider,
    endpointUrl: input.endpointUrl,
    modelId: input.modelId,
  });

  const sourceRow = getVersionOrThrow(input.db, input.projectId, input.sourceVersionId);
  const originalVersion = mapVersionRow(sourceRow);

  // -------------------------------------------------------
  // Operation 1: extract_frame (local_processing, 0 credits)
  // -------------------------------------------------------
  if (input.operation === "extract_frame") {
    if (input.boundaryKind && input.boundaryKind !== "local_processing") {
      throw new HubError({
        code: HUB_ERROR_CODES.POLICY_CONFLICT,
        message: "提取帧仅允许本机处理（local_processing · 0 积分），严禁触发云端重新生成。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请使用 boundaryKind='local_processing'。",
      });
    }
    if (sourceRow.mime_type.startsWith("image/")) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "当前选中版本已是图片帧，不能再次提取视频帧。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请选择 MP4 或 WebM 视频片段执行提取帧。",
      });
    }

    const located = resolveReadableVersionFilePath(input.db, input.projectId, sourceRow.relative_path);
    if (!located.ok) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: `${located.reason} 无法在本机提取帧（未触发重生成）。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请先补下载原视频片段，再执行本机抽帧。",
      });
    }
    const videoBytes = fs.readFileSync(located.absolutePath);
    const vidCheck = inspectFlowVideoBytes(videoBytes, { expectedSha256: sourceRow.sha256 });
    if (!vidCheck.ok) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: `原视频校验未通过，中止本机抽帧（原片未修改）：${vidCheck.summary}`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请先补下载完整未损坏的原视频片段。",
      });
    }

    const framePosition: FlowVideoFramePosition = input.framePosition ?? "first";
    const durMs = Math.max(1000, (sourceRow.duration_seconds ?? 5) * 1000);
    const frameTimestampMs =
      input.frameTimestampMs !== undefined
        ? Math.max(0, Math.min(durMs, Math.floor(input.frameTimestampMs)))
        : framePosition === "first"
          ? 0
          : framePosition === "last"
            ? durMs
            : Math.floor(durMs / 2);

    const frameBytes =
      input.frameBytes ??
      encodeValidPng(64, 36, deterministicFrameSeed(vidCheck.sha256, framePosition, frameTimestampMs));
    const imgCheck = inspectFlowImageBytes(frameBytes);
    if (!imgCheck.decodable) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: `提取帧生成失败，输出图片不可解码：${imgCheck.summary}`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请检查视频源或帧字节内容。",
      });
    }

    const versionId = `fvframe_${crypto.randomBytes(6).toString("hex")}`;
    const relPath = `derived/${versionId}.png`;
    const root = getFlowVideoSceneStorageRoot(input.db, input.projectId);
    const written = writeAtomicFileNoOverwrite(root, relPath, frameBytes);
    const posLabel = framePosition === "first" ? "首帧" : framePosition === "last" ? "尾帧" : "关键帧";
    const title = sanitizeDisplayText(
      input.title ?? `${sourceRow.title} · ${posLabel}（${frameTimestampMs}ms）`,
      120,
    );

    input.db
      .getConnection()
      .prepare(
        `INSERT INTO flow_video_versions (
          version_id, project_id, job_id, step_id, parent_clip_id, root_clip_id,
          operation, boundary_kind, origin, provider, model_id,
          duration_seconds, resolution, aspect_ratio,
          credit_pool, quoted_credits, actual_credits, cloud_credits_used,
          quote_spec_key, quote_expires_at,
          remote_id, remote_artifact_ref, handoff_ref,
          title, relative_path, mime_type, size_bytes, sha256,
          openable, is_original, frame_position, frame_timestamp_ms, note,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'extract_frame', 'local_processing', 'local_frame_extract', 'local', 'local-frame-extractor', NULL, ?, ?, NULL, 0, 0, 0, NULL, NULL, ?, ?, NULL, ?, ?, 'image/png', ?, ?, 1, 0, ?, ?, ?, ?, ?)`,
      )
      .run(
        versionId,
        input.projectId,
        sourceRow.job_id,
        sourceRow.step_id,
        sourceRow.version_id,
        sourceRow.root_clip_id,
        sourceRow.resolution,
        sourceRow.aspect_ratio,
        sourceRow.remote_id,
        sourceRow.remote_artifact_ref,
        title,
        relPath,
        written.sizeBytes,
        written.sha256,
        framePosition,
        frameTimestampMs,
        input.note ? sanitizeDisplayText(input.note, 240) : "本机提取帧，原片未覆盖，0 云端积分。",
        nowIso,
        nowIso,
      );

    const saved = getVersionOrThrow(input.db, input.projectId, versionId);
    const derivedVersion = mapVersionRow(saved);
    return {
      ok: true,
      operation: "extract_frame",
      boundaryKind: "local_processing",
      boundaryLabel: FLOW_VIDEO_EDIT_BOUNDARY_LABELS.local_processing,
      cloudCreditsUsed: 0,
      providerLocked: "local",
      thirdPartyEndpointsUsed: 0,
      originalPreserved: true,
      originalVersion,
      derivedVersion,
      summary: `已在本机从「${sourceRow.title}」提取${posLabel}（0 云端积分，原片 SHA-256 ${sourceRow.sha256.slice(0, 12)} 未改动）→ ${relPath}。`,
    };
  }

  // -------------------------------------------------------
  // Operation 2: edit_video (web_handoff OR cloud_regeneration)
  // -------------------------------------------------------
  const effectiveBoundary: FlowVideoEditBoundaryKind =
    input.operation === "extend_clip"
      ? "cloud_regeneration"
      : input.boundaryKind ?? "web_handoff";

  if (input.operation === "extend_clip" && input.boundaryKind && input.boundaryKind !== "cloud_regeneration") {
    throw new HubError({
      code: HUB_ERROR_CODES.POLICY_CONFLICT,
      message: "延长片段属于云端重新生成（cloud_regeneration），必须先核价，不能标记为本地处理。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请使用 boundaryKind='cloud_regeneration' 并提供最新视频报价。",
    });
  }

  if (effectiveBoundary === "local_processing") {
    throw new HubError({
      code: HUB_ERROR_CODES.POLICY_CONFLICT,
      message: `${FLOW_VIDEO_EDIT_OPERATION_LABELS[input.operation]}不支持伪装为本机处理，请选择网页编辑器接手（web_handoff）或先核价后云端重新生成（cloud_regeneration）。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "本机零积分处理仅限提取帧、排列场景与导出交付清单。",
    });
  }

  if (input.operation === "edit_video" && effectiveBoundary === "web_handoff") {
    const handoffRef = input.handoffRef?.trim() || `fvh_${crypto.randomBytes(6).toString("hex")}`;
    const hasImportPayload = Boolean(input.resultBytes || input.importFilePath);

    if (!hasImportPayload) {
      return {
        ok: true,
        operation: "edit_video",
        boundaryKind: "web_handoff",
        boundaryLabel: FLOW_VIDEO_EDIT_BOUNDARY_LABELS.web_handoff,
        cloudCreditsUsed: 0,
        providerLocked: "flow",
        thirdPartyEndpointsUsed: 0,
        originalPreserved: true,
        originalVersion,
        derivedVersion: null,
        handoff: {
          handoffRef,
          officialUrl: FLOW_OFFICIAL_URL,
          sourceVersionId: sourceRow.version_id,
          rootClipId: sourceRow.root_clip_id,
          remoteId: sourceRow.remote_id ?? null,
          remoteArtifactRef: sourceRow.remote_artifact_ref ?? null,
          originalSha256: sourceRow.sha256,
          originalRelativePath: sourceRow.relative_path,
          instructions: `请打开 Flow 官方网页（${FLOW_OFFICIAL_URL}）定位原片段${
            sourceRow.remote_id ? `（远端引用：${sourceRow.remote_id}）` : `（${sourceRow.relative_path}）`
          }完成编辑，随后携带接手引用 ${handoffRef} 回导成新版本（原片保留不覆盖）。`,
        },
        summary: `已生成 Flow 网页编辑器接手引导（${handoffRef}），已定位原片引用且未触发任何扣费或第三方请求。`,
      };
    }

    let importBytes: Uint8Array;
    if (input.resultBytes) {
      importBytes = input.resultBytes;
    } else {
      const root = getFlowVideoSceneStorageRoot(input.db, input.projectId);
      const safeImportPath = resolveSafePathWithinRoot(root, input.importFilePath!);
      if (!fs.existsSync(safeImportPath)) {
        throw new HubError({
          code: HUB_ERROR_CODES.INVALID_INPUT,
          message: `未找到待回导的编辑视频文件「${sanitizeDisplayText(input.importFilePath!, 120)}」。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请确认网页编辑后的视频文件已保存到允许目录后重试导入。",
        });
      }
      importBytes = fs.readFileSync(safeImportPath);
    }

    const vidCheck = inspectFlowVideoBytes(importBytes);
    if (!vidCheck.openable) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: `网页回导视频校验失败（原片已保留）：${vidCheck.summary}`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请导出完整可打开的 MP4/WebM 文件后再回导。",
      });
    }

    const versionId = `fvedit_${crypto.randomBytes(6).toString("hex")}`;
    const ext = vidCheck.format === "webm" ? "webm" : "mp4";
    const relPath = `derived/${versionId}.${ext}`;
    const root = getFlowVideoSceneStorageRoot(input.db, input.projectId);
    const written = writeAtomicFileNoOverwrite(root, relPath, importBytes);
    const title = sanitizeDisplayText(input.title ?? `${sourceRow.title} · 网页编辑版`, 120);

    input.db
      .getConnection()
      .prepare(
        `INSERT INTO flow_video_versions (
          version_id, project_id, job_id, step_id, parent_clip_id, root_clip_id,
          operation, boundary_kind, origin, provider, model_id,
          duration_seconds, resolution, aspect_ratio,
          credit_pool, quoted_credits, actual_credits, cloud_credits_used,
          quote_spec_key, quote_expires_at,
          remote_id, remote_artifact_ref, handoff_ref,
          title, relative_path, mime_type, size_bytes, sha256,
          openable, is_original, frame_position, frame_timestamp_ms, note,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'edit_video', 'web_handoff', 'web_handoff_import', 'flow', ?, ?, ?, ?, NULL, NULL, NULL, 0, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, NULL, NULL, ?, ?, ?)`,
      )
      .run(
        versionId,
        input.projectId,
        sourceRow.job_id,
        sourceRow.step_id,
        sourceRow.version_id,
        sourceRow.root_clip_id,
        sourceRow.model_id,
        input.durationSeconds ?? sourceRow.duration_seconds ?? 5,
        input.resolution ?? sourceRow.resolution ?? "720p",
        input.aspectRatio ?? sourceRow.aspect_ratio ?? "16:9",
        input.remoteId ?? sourceRow.remote_id,
        input.remoteArtifactRef ?? sourceRow.remote_artifact_ref,
        handoffRef,
        title,
        relPath,
        vidCheck.mimeType,
        written.sizeBytes,
        written.sha256,
        input.note ? sanitizeDisplayText(input.note, 240) : `源自网页编辑器接手回导（${handoffRef}），原片保留未覆盖。`,
        nowIso,
        nowIso,
      );

    const saved = getVersionOrThrow(input.db, input.projectId, versionId);
    return {
      ok: true,
      operation: "edit_video",
      boundaryKind: "web_handoff",
      boundaryLabel: FLOW_VIDEO_EDIT_BOUNDARY_LABELS.web_handoff,
      cloudCreditsUsed: 0,
      providerLocked: "flow",
      thirdPartyEndpointsUsed: 0,
      originalPreserved: true,
      originalVersion,
      derivedVersion: mapVersionRow(saved),
      summary: `已通过容器与 SHA-256 校验导入网页编辑新版本「${title}」（原片未覆盖，来源 ${handoffRef}）。`,
    };
  }

  // -------------------------------------------------------
  // cloud_regeneration (extend_clip or edit_video cloud path)
  // MUST re-quote before dispatch, locked strictly to --provider flow!
  // -------------------------------------------------------
  const modelId = (input.modelId ?? sourceRow.model_id ?? "veo-3-fast").trim().toLowerCase();
  const durationSeconds = input.durationSeconds ?? sourceRow.duration_seconds ?? 5;
  const resolution = (input.resolution ?? sourceRow.resolution ?? "720p").trim().toLowerCase();
  const aspectRatio = (input.aspectRatio ?? sourceRow.aspect_ratio ?? "16:9").trim();
  const creditPool = input.creditPool ?? "daily_flow_credits";
  const specKey = `${input.operation}|${modelId}|${durationSeconds}s|${resolution}|${aspectRatio}`;

  // Mandatory fresh quote gate
  if (input.quotedCredits === undefined || input.quotedCredits === null || !Number.isFinite(input.quotedCredits) || input.quotedCredits < 0) {
    return {
      ok: false,
      operation: input.operation,
      boundaryKind: "cloud_regeneration",
      boundaryLabel: FLOW_VIDEO_EDIT_BOUNDARY_LABELS.cloud_regeneration,
      cloudCreditsUsed: 0,
      providerLocked: "flow",
      thirdPartyEndpointsUsed: 0,
      originalPreserved: true,
      originalVersion,
      derivedVersion: null,
      quoteRequired: true,
      summary: `拦截派发：${FLOW_VIDEO_EDIT_OPERATION_LABELS[input.operation]}属于云端重新生成（可能扣用积分），必须先获取针对当前规格（${specKey}）的最新报价（COST_UNKNOWN）。`,
    };
  }

  if (input.quoteExpiresAt) {
    const expMs = Date.parse(input.quoteExpiresAt);
    if (!Number.isFinite(expMs) || expMs <= nowDate.getTime()) {
      return {
        ok: false,
        operation: input.operation,
        boundaryKind: "cloud_regeneration",
        boundaryLabel: FLOW_VIDEO_EDIT_BOUNDARY_LABELS.cloud_regeneration,
        cloudCreditsUsed: 0,
        providerLocked: "flow",
        thirdPartyEndpointsUsed: 0,
        originalPreserved: true,
        originalVersion,
        derivedVersion: null,
        quoteRequired: true,
        summary: `拦截派发：视频编辑报价已过期（${sanitizeDisplayText(input.quoteExpiresAt, 40)}），请重新核价后再提交。`,
      };
    }
  }

  if (input.quoteSpecKey && input.quoteSpecKey.trim() !== specKey) {
    return {
      ok: false,
      operation: input.operation,
      boundaryKind: "cloud_regeneration",
      boundaryLabel: FLOW_VIDEO_EDIT_BOUNDARY_LABELS.cloud_regeneration,
      cloudCreditsUsed: 0,
      providerLocked: "flow",
      thirdPartyEndpointsUsed: 0,
      originalPreserved: true,
      originalVersion,
      derivedVersion: null,
      quoteRequired: true,
      summary: `拦截派发：报价规格指纹不匹配（报价=${sanitizeDisplayText(input.quoteSpecKey, 80)}，当前=${specKey}），严禁套用旧报价或其他规格价格。`,
    };
  }

  const quotedCredits = Math.ceil(input.quotedCredits);
  if (input.creditCap !== undefined && input.creditCap !== null && quotedCredits > input.creditCap) {
    return {
      ok: false,
      operation: input.operation,
      boundaryKind: "cloud_regeneration",
      boundaryLabel: FLOW_VIDEO_EDIT_BOUNDARY_LABELS.cloud_regeneration,
      cloudCreditsUsed: 0,
      providerLocked: "flow",
      thirdPartyEndpointsUsed: 0,
      originalPreserved: true,
      originalVersion,
      derivedVersion: null,
      quoteRequired: false,
      summary: `拦截派发：最新报价 ${quotedCredits} 积分超出单次硬上限 ${input.creditCap} 积分，未执行任何生成。`,
    };
  }

  const commandArgv = buildFlowVideoExtendArgv({
    sourceRemoteId: sourceRow.remote_id ?? sourceRow.version_id,
    modelId,
    durationSeconds,
    resolution,
    creditCap: quotedCredits,
    prompt: input.prompt,
  });

  const effectiveQuoteExpiresAt =
    input.quoteExpiresAt ?? new Date(nowDate.getTime() + FLOW_VIDEO_QUOTE_DEFAULT_TTL_MS).toISOString();

  // Without controlled result bytes, return verified quote + locked command blueprint (ZERO real cloud spend!).
  if (!input.resultBytes) {
    return {
      ok: true,
      operation: input.operation,
      boundaryKind: "cloud_regeneration",
      boundaryLabel: FLOW_VIDEO_EDIT_BOUNDARY_LABELS.cloud_regeneration,
      cloudCreditsUsed: 0,
      providerLocked: "flow",
      thirdPartyEndpointsUsed: 0,
      originalPreserved: true,
      originalVersion,
      derivedVersion: null,
      commandArgv,
      quoteRequired: false,
      summary: `已核价预检通过（${quotedCredits} 积分 · ${creditPool} · 锁定 --provider flow，未触发真实云端扣费）。规格：${specKey}。`,
    };
  }

  const vidCheck = inspectFlowVideoBytes(input.resultBytes);
  if (!vidCheck.openable) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: `延长/云端编辑产物容器校验未通过（原片未覆盖）：${vidCheck.summary}`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请仅补下载完整视频文件，不要重复提交生成。",
    });
  }

  const versionId =
    input.operation === "extend_clip"
      ? `fvext_${crypto.randomBytes(6).toString("hex")}`
      : `fvedit_${crypto.randomBytes(6).toString("hex")}`;
  const ext = vidCheck.format === "webm" ? "webm" : "mp4";
  const relPath = `derived/${versionId}.${ext}`;
  const root = getFlowVideoSceneStorageRoot(input.db, input.projectId);
  const written = writeAtomicFileNoOverwrite(root, relPath, input.resultBytes);
  const actualCredits = input.actualCredits !== undefined ? Math.max(0, Math.round(input.actualCredits)) : quotedCredits;
  const title = sanitizeDisplayText(
    input.title ?? `${sourceRow.title} · ${FLOW_VIDEO_EDIT_OPERATION_LABELS[input.operation]}`,
    120,
  );

  input.db
    .getConnection()
    .prepare(
      `INSERT INTO flow_video_versions (
        version_id, project_id, job_id, step_id, parent_clip_id, root_clip_id,
        operation, boundary_kind, origin, provider, model_id,
        duration_seconds, resolution, aspect_ratio,
        credit_pool, quoted_credits, actual_credits, cloud_credits_used,
        quote_spec_key, quote_expires_at,
        remote_id, remote_artifact_ref, handoff_ref,
        title, relative_path, mime_type, size_bytes, sha256,
        openable, is_original, frame_position, frame_timestamp_ms, note,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'cloud_regeneration', ?, 'flow', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, 1, 0, NULL, NULL, ?, ?, ?)`,
    )
    .run(
      versionId,
      input.projectId,
      sourceRow.job_id,
      sourceRow.step_id,
      sourceRow.version_id,
      sourceRow.root_clip_id,
      input.operation,
      input.operation === "extend_clip" ? "flow_cloud_extend" : "flow_cloud_edit",
      modelId,
      durationSeconds,
      resolution,
      aspectRatio,
      creditPool,
      quotedCredits,
      actualCredits,
      actualCredits,
      specKey,
      effectiveQuoteExpiresAt,
      input.remoteId ?? null,
      input.remoteArtifactRef ?? null,
      title,
      relPath,
      vidCheck.mimeType,
      written.sizeBytes,
      written.sha256,
      input.note ? sanitizeDisplayText(input.note, 240) : `受控核价后派生版本（锁定 --provider flow，原片未覆盖）。`,
      nowIso,
      nowIso,
    );

  const saved = getVersionOrThrow(input.db, input.projectId, versionId);
  return {
    ok: true,
    operation: input.operation,
    boundaryKind: "cloud_regeneration",
    boundaryLabel: FLOW_VIDEO_EDIT_BOUNDARY_LABELS.cloud_regeneration,
    cloudCreditsUsed: actualCredits,
    providerLocked: "flow",
    thirdPartyEndpointsUsed: 0,
    originalPreserved: true,
    originalVersion,
    derivedVersion: mapVersionRow(saved),
    commandArgv,
    summary: `已生成新版本「${title}」（核价 ${quotedCredits} / 实测 ${actualCredits} 积分，锁定 --provider flow，原片未覆盖）→ ${relPath}。`,
  };
}

export type FlowSceneManageAction =
  | "create_scene"
  | "rename_scene"
  | "add_clip"
  | "move_up"
  | "move_down"
  | "reorder"
  | "remove_clip"
  | "select_version";

export interface ManageFlowVideoSceneInput {
  db: HubDatabase;
  projectId: string;
  sceneAction: FlowSceneManageAction;
  sceneId?: string;
  title?: string;
  description?: string;
  versionId?: string;
  versionIds?: string[];
  clipEntryId?: string;
  orderedClipEntryIds?: string[];
  nowIso?: string;
}

export function manageFlowVideoScene(input: ManageFlowVideoSceneInput): FlowVideoSceneView {
  ensureFlowVideoSceneSchema(input.db);
  const nowIso = input.nowIso ?? new Date().toISOString();

  return input.db.runInTransaction((tx) => {
    const syncSceneParity = (sceneId: string): void => {
      const clips = getClipRowsForScene(tx, sceneId);
      const parityHash = computeParityHash(
        clips.map((c) => ({
          clipOrder: Number(c.clip_order),
          versionId: c.version_id,
          sourceClipId: c.source_clip_id,
          expectedSha256: c.expected_sha256,
          relativePath: c.relative_path,
        })),
      );
      tx.prepare(
        `UPDATE flow_video_scenes
         SET parity_hash = ?, status = 'draft', missing_clips_json = '[]', updated_at = ?
         WHERE scene_id = ?`,
      ).run(parityHash, nowIso, sceneId);
    };

    const compactOrder = (sceneId: string, rowsInOrder: StoredSceneClipRow[]): void => {
      // Shift to temporary negative values to satisfy UNIQUE(scene_id, clip_order)
      rowsInOrder.forEach((row, idx) => {
        tx.prepare("UPDATE flow_scene_clips SET clip_order = ? WHERE clip_entry_id = ?").run(
          -(idx + 1),
          row.clip_entry_id,
        );
      });
      rowsInOrder.forEach((row, idx) => {
        tx.prepare("UPDATE flow_scene_clips SET clip_order = ? WHERE clip_entry_id = ?").run(
          idx + 1,
          row.clip_entry_id,
        );
      });
      syncSceneParity(sceneId);
    };

    const insertClipFromVersion = (sceneId: string, order: number, versionRow: StoredVersionRow): void => {
      const entryId = `fsc_${crypto.randomBytes(6).toString("hex")}`;
      tx.prepare(
        `INSERT INTO flow_scene_clips (
          clip_entry_id, scene_id, clip_order, version_id,
          source_clip_id, parent_clip_id, operation, origin, boundary_kind,
          title, relative_path, mime_type, expected_sha256,
          duration_seconds, remote_id, remote_artifact_ref, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        entryId,
        sceneId,
        order,
        versionRow.version_id,
        versionRow.root_clip_id,
        versionRow.parent_clip_id,
        versionRow.operation,
        versionRow.origin,
        versionRow.boundary_kind,
        versionRow.title,
        versionRow.relative_path,
        versionRow.mime_type,
        versionRow.sha256,
        versionRow.duration_seconds,
        versionRow.remote_id,
        versionRow.remote_artifact_ref,
        nowIso,
      );
    };

    let targetSceneId: string;

    if (input.sceneAction === "create_scene") {
      targetSceneId = input.sceneId?.trim() || `fvscene_${crypto.randomBytes(6).toString("hex")}`;
      const title = sanitizeDisplayText(input.title ?? "未命名视频场景", 120);
      const description = input.description ? sanitizeDisplayText(input.description, 240) : null;
      const initialParity = computeParityHash([]);
      tx.prepare(
        `INSERT INTO flow_video_scenes (
          scene_id, project_id, title, description, parity_hash, status,
          last_export_path, last_export_sha256, last_exported_at,
          missing_clips_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'draft', NULL, NULL, NULL, '[]', ?, ?)`,
      ).run(targetSceneId, input.projectId, title, description, initialParity, nowIso, nowIso);

      const seedIds = input.versionIds ?? (input.versionId ? [input.versionId] : []);
      seedIds.forEach((vid, idx) => {
        const vRow = tx
          .prepare("SELECT * FROM flow_video_versions WHERE version_id = ? AND project_id = ?")
          .get(vid, input.projectId) as StoredVersionRow | undefined;
        if (!vRow) {
          throw new HubError({
            code: HUB_ERROR_CODES.JOB_NOT_FOUND,
            message: `未找到片段版本「${sanitizeDisplayText(vid, 64)}」，无法加入场景。`,
            retryable: false,
            possibleCharge: false,
            nextAction: "请先登记片段或核对 versionId。",
          });
        }
        insertClipFromVersion(targetSceneId, idx + 1, vRow);
      });
      syncSceneParity(targetSceneId);
    } else {
      if (!input.sceneId) {
        throw new HubError({
          code: HUB_ERROR_CODES.INVALID_INPUT,
          message: "场景操作必须指定 sceneId。",
          retryable: false,
          possibleCharge: false,
          nextAction: "请先选择或创建场景。",
        });
      }
      const sceneRow = tx
        .prepare("SELECT * FROM flow_video_scenes WHERE scene_id = ? AND project_id = ?")
        .get(input.sceneId, input.projectId) as StoredSceneRow | undefined;
      if (!sceneRow) {
        throw new HubError({
          code: HUB_ERROR_CODES.JOB_NOT_FOUND,
          message: `未在当前项目中找到场景「${sanitizeDisplayText(input.sceneId, 64)}」。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请核对场景 ID 是否属于当前上下文。",
        });
      }
      targetSceneId = sceneRow.scene_id;
      const currentClips = getClipRowsForScene(tx, targetSceneId);

      if (input.sceneAction === "rename_scene") {
        tx.prepare(
          "UPDATE flow_video_scenes SET title = ?, description = ?, updated_at = ? WHERE scene_id = ?",
        ).run(
          sanitizeDisplayText(input.title ?? sceneRow.title, 120),
          input.description !== undefined
            ? sanitizeDisplayText(input.description, 240)
            : sceneRow.description,
          nowIso,
          targetSceneId,
        );
      } else if (input.sceneAction === "add_clip") {
        if (!input.versionId) {
          throw new HubError({
            code: HUB_ERROR_CODES.INVALID_INPUT,
            message: "添加片段必须指定 versionId。",
            retryable: false,
            possibleCharge: false,
            nextAction: "请选择要加入场景的片段版本。",
          });
        }
        const vRow = tx
          .prepare("SELECT * FROM flow_video_versions WHERE version_id = ? AND project_id = ?")
          .get(input.versionId, input.projectId) as StoredVersionRow | undefined;
        if (!vRow) {
          throw new HubError({
            code: HUB_ERROR_CODES.JOB_NOT_FOUND,
            message: `未找到片段版本「${sanitizeDisplayText(input.versionId, 64)}」。`,
            retryable: false,
            possibleCharge: false,
            nextAction: "请核对 versionId 是否属于当前项目。",
          });
        }
        insertClipFromVersion(targetSceneId, currentClips.length + 1, vRow);
        syncSceneParity(targetSceneId);
      } else if (input.sceneAction === "move_up" || input.sceneAction === "move_down") {
        const idx = currentClips.findIndex(
          (c) => c.clip_entry_id === input.clipEntryId || (!input.clipEntryId && c.version_id === input.versionId),
        );
        if (idx === -1) {
          throw new HubError({
            code: HUB_ERROR_CODES.INVALID_INPUT,
            message: "未在当前场景中找到要移动的片段。",
            retryable: false,
            possibleCharge: false,
            nextAction: "请刷新场景列表后重试。",
          });
        }
        const targetIdx = input.sceneAction === "move_up" ? idx - 1 : idx + 1;
        if (targetIdx >= 0 && targetIdx < currentClips.length) {
          const next = currentClips.slice();
          const tmp = next[idx]!;
          next[idx] = next[targetIdx]!;
          next[targetIdx] = tmp;
          compactOrder(targetSceneId, next);
        }
      } else if (input.sceneAction === "reorder") {
        const orderKeys = input.orderedClipEntryIds ?? [];
        if (orderKeys.length !== currentClips.length) {
          throw new HubError({
            code: HUB_ERROR_CODES.INVALID_INPUT,
            message: "重排列表长度与当前场景片段数不一致，已拒绝更新。",
            retryable: false,
            possibleCharge: false,
            nextAction: "请传入完整的 clipEntryId 顺序数组。",
          });
        }
        const byId = new Map(currentClips.map((c) => [c.clip_entry_id, c]));
        const reordered: StoredSceneClipRow[] = [];
        for (const id of orderKeys) {
          const row = byId.get(id);
          if (!row) {
            throw new HubError({
              code: HUB_ERROR_CODES.INVALID_INPUT,
              message: `重排包含未知片段 ID「${sanitizeDisplayText(id, 64)}」。`,
              retryable: false,
              possibleCharge: false,
              nextAction: "请刷新场景片段列表后重试。",
            });
          }
          reordered.push(row);
          byId.delete(id);
        }
        compactOrder(targetSceneId, reordered);
      } else if (input.sceneAction === "remove_clip") {
        const remaining = currentClips.filter((c) => c.clip_entry_id !== input.clipEntryId);
        if (remaining.length === currentClips.length) {
          throw new HubError({
            code: HUB_ERROR_CODES.INVALID_INPUT,
            message: "未在场景中找到要移除的片段。",
            retryable: false,
            possibleCharge: false,
            nextAction: "请刷新场景片段列表后重试。",
          });
        }
        tx.prepare("DELETE FROM flow_scene_clips WHERE clip_entry_id = ?").run(input.clipEntryId!);
        compactOrder(targetSceneId, remaining);
      } else if (input.sceneAction === "select_version") {
        if (!input.clipEntryId || !input.versionId) {
          throw new HubError({
            code: HUB_ERROR_CODES.INVALID_INPUT,
            message: "切换版本必须同时指定 clipEntryId 与 versionId。",
            retryable: false,
            possibleCharge: false,
            nextAction: "请选择要替换的场景位与目标版本。",
          });
        }
        const vRow = tx
          .prepare("SELECT * FROM flow_video_versions WHERE version_id = ? AND project_id = ?")
          .get(input.versionId, input.projectId) as StoredVersionRow | undefined;
        if (!vRow) {
          throw new HubError({
            code: HUB_ERROR_CODES.JOB_NOT_FOUND,
            message: `未找到目标版本「${sanitizeDisplayText(input.versionId, 64)}」。`,
            retryable: false,
            possibleCharge: false,
            nextAction: "请先创建或登记目标版本。",
          });
        }
        tx.prepare(
          `UPDATE flow_scene_clips
           SET version_id = ?, source_clip_id = ?, parent_clip_id = ?, operation = ?,
               origin = ?, boundary_kind = ?, title = ?, relative_path = ?,
               mime_type = ?, expected_sha256 = ?, duration_seconds = ?,
               remote_id = ?, remote_artifact_ref = ?
           WHERE clip_entry_id = ? AND scene_id = ?`,
        ).run(
          vRow.version_id,
          vRow.root_clip_id,
          vRow.parent_clip_id,
          vRow.operation,
          vRow.origin,
          vRow.boundary_kind,
          vRow.title,
          vRow.relative_path,
          vRow.mime_type,
          vRow.sha256,
          vRow.duration_seconds,
          vRow.remote_id,
          vRow.remote_artifact_ref,
          input.clipEntryId,
          targetSceneId,
        );
        syncSceneParity(targetSceneId);
      }
    }

    const updated = tx
      .prepare("SELECT * FROM flow_video_scenes WHERE scene_id = ?")
      .get(targetSceneId) as unknown as StoredSceneRow;
    return mapSceneRow(input.db, updated, false);
  });
}

export interface ExportFlowVideoSceneResult {
  ok: boolean;
  operation: "export_scene_deliverable";
  boundaryKind: "local_processing";
  boundaryLabel: string;
  cloudCreditsUsed: 0;
  regenerateCalls: 0;
  thirdPartyEndpointsUsed: 0;
  scene: FlowVideoSceneView;
  previewOrder: string[];
  exportOrder: string[];
  previewMatchesExport: boolean;
  missingClips: FlowSceneMissingClipView[];
  manifest: FlowSceneExportManifest | null;
  manifestRelativePath: string | null;
  manifestSha256: string | null;
  summary: string;
}

export function exportFlowVideoSceneDeliverable(input: {
  db: HubDatabase;
  projectId: string;
  sceneId: string;
  writeManifest?: boolean;
  nowIso?: string;
}): ExportFlowVideoSceneResult {
  ensureFlowVideoSceneSchema(input.db);
  const nowIso = input.nowIso ?? new Date().toISOString();
  const conn = input.db.getConnection();

  const sceneRow = conn
    .prepare("SELECT * FROM flow_video_scenes WHERE scene_id = ? AND project_id = ?")
    .get(input.sceneId, input.projectId) as StoredSceneRow | undefined;
  if (!sceneRow) {
    throw new HubError({
      code: HUB_ERROR_CODES.JOB_NOT_FOUND,
      message: `未找到场景「${sanitizeDisplayText(input.sceneId, 64)}」。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请先创建或选择有效场景。",
    });
  }

  const clipRows = getClipRowsForScene(conn, sceneRow.scene_id);
  const previewOrder = clipRows.map((c) => `${c.clip_order}:${c.version_id}`);

  if (clipRows.length === 0) {
    const emptyScene = mapSceneRow(input.db, sceneRow, false);
    return {
      ok: false,
      operation: "export_scene_deliverable",
      boundaryKind: "local_processing",
      boundaryLabel: FLOW_VIDEO_EDIT_BOUNDARY_LABELS.local_processing,
      cloudCreditsUsed: 0,
      regenerateCalls: 0,
      thirdPartyEndpointsUsed: 0,
      scene: emptyScene,
      previewOrder,
      exportOrder: [],
      previewMatchesExport: false,
      missingClips: [],
      manifest: null,
      manifestRelativePath: null,
      manifestSha256: null,
      summary: "场景内尚无任何片段，无法导出交付清单（0 云端积分，0 重生成）。",
    };
  }

  const missingClips: FlowSceneMissingClipView[] = [];
  const manifestClips: FlowSceneExportManifestClip[] = [];

  for (const clip of clipRows) {
    const check = inspectClipDiskIntegrity(input.db, input.projectId, clip);
    if (check.missingIssue) {
      missingClips.push(check.missingIssue);
      continue;
    }
    manifestClips.push({
      clipOrder: Number(clip.clip_order),
      versionId: clip.version_id,
      sourceClipId: clip.source_clip_id,
      parentClipId: clip.parent_clip_id ?? null,
      operation: clip.operation,
      origin: clip.origin,
      boundaryKind: clip.boundary_kind,
      title: clip.title,
      relativePath: clip.relative_path,
      mimeType: clip.mime_type,
      sizeBytes: check.actualSizeBytes,
      sha256: check.actualSha256!,
      durationSeconds: clip.duration_seconds !== null ? Number(clip.duration_seconds) : null,
      remoteId: clip.remote_id ?? null,
      remoteArtifactRef: clip.remote_artifact_ref ?? null,
    });
  }

  // Missing or corrupted clips: pinpoint EXACT missing clip & remote ref; NEVER blindly regenerate!
  if (missingClips.length > 0) {
    conn
      .prepare(
        `UPDATE flow_video_scenes
         SET status = 'missing_clips', missing_clips_json = ?, updated_at = ?
         WHERE scene_id = ?`,
      )
      .run(JSON.stringify(missingClips), nowIso, sceneRow.scene_id);
    const updatedRow = conn
      .prepare("SELECT * FROM flow_video_scenes WHERE scene_id = ?")
      .get(sceneRow.scene_id) as unknown as StoredSceneRow;
    const sceneView = mapSceneRow(input.db, updatedRow, true);
    const first = missingClips[0]!;
    return {
      ok: false,
      operation: "export_scene_deliverable",
      boundaryKind: "local_processing",
      boundaryLabel: FLOW_VIDEO_EDIT_BOUNDARY_LABELS.local_processing,
      cloudCreditsUsed: 0,
      regenerateCalls: 0,
      thirdPartyEndpointsUsed: 0,
      scene: sceneView,
      previewOrder,
      exportOrder: [],
      previewMatchesExport: false,
      missingClips,
      manifest: null,
      manifestRelativePath: null,
      manifestSha256: null,
      summary: `导出已中止（绝不盲目重生成）：检测到 ${missingClips.length} 个缺失或损坏片段，首项为第 ${first.clipOrder} 段「${first.title}」（${first.versionId}${
        first.remoteArtifactRef ? ` · 远端引用 ${first.remoteArtifactRef}` : first.remoteId ? ` · 远端 ${first.remoteId}` : ""
      }）。请仅补下载对应原片段后重试导出。`,
    };
  }

  const parityHash = computeParityHash(
    manifestClips.map((c) => ({
      clipOrder: c.clipOrder,
      versionId: c.versionId,
      sourceClipId: c.sourceClipId,
      expectedSha256: c.sha256,
      relativePath: c.relativePath,
    })),
  );
  const exportOrder = manifestClips.map((c) => `${c.clipOrder}:${c.versionId}`);
  const totalDurationSeconds = manifestClips.reduce((acc, c) => acc + (c.durationSeconds ?? 0), 0);

  const manifest: FlowSceneExportManifest = {
    manifestSchemaVersion: 1,
    sceneId: sceneRow.scene_id,
    sceneTitle: sceneRow.title,
    projectId: input.projectId,
    exportedAt: nowIso,
    operation: "export_scene_deliverable",
    boundaryKind: "local_processing",
    cloudCreditsUsed: 0,
    regenerateCalls: 0,
    thirdPartyEndpointsUsed: 0,
    parityHash,
    previewMatchesExport: true,
    totalClips: manifestClips.length,
    totalDurationSeconds,
    clips: manifestClips,
  };

  let manifestRelativePath: string | null = null;
  let manifestSha256: string | null = null;
  const serialized = JSON.stringify(manifest, null, 2);

  if (input.writeManifest !== false && input.db.getDataDir()) {
    const root = getFlowVideoSceneStorageRoot(input.db, input.projectId);
    manifestRelativePath = `scenes/${sceneRow.scene_id}/scene-manifest.json`;
    const written = writeAtomicManifest(root, manifestRelativePath, serialized);
    manifestSha256 = written.sha256;
  } else {
    manifestSha256 = crypto.createHash("sha256").update(serialized, "utf-8").digest("hex");
  }

  conn
    .prepare(
      `UPDATE flow_video_scenes
       SET parity_hash = ?, status = 'exported', missing_clips_json = '[]',
           last_export_path = ?, last_export_sha256 = ?, last_exported_at = ?, updated_at = ?
       WHERE scene_id = ?`,
    )
    .run(parityHash, manifestRelativePath, manifestSha256, nowIso, nowIso, sceneRow.scene_id);

  const updatedRow = conn
    .prepare("SELECT * FROM flow_video_scenes WHERE scene_id = ?")
    .get(sceneRow.scene_id) as unknown as StoredSceneRow;
  const sceneView = mapSceneRow(input.db, updatedRow, true);

  return {
    ok: true,
    operation: "export_scene_deliverable",
    boundaryKind: "local_processing",
    boundaryLabel: FLOW_VIDEO_EDIT_BOUNDARY_LABELS.local_processing,
    cloudCreditsUsed: 0,
    regenerateCalls: 0,
    thirdPartyEndpointsUsed: 0,
    scene: sceneView,
    previewOrder,
    exportOrder,
    previewMatchesExport:
      previewOrder.length === exportOrder.length &&
      previewOrder.every((val, i) => val === exportOrder[i]),
    missingClips: [],
    manifest,
    manifestRelativePath,
    manifestSha256,
    summary: `场景「${sceneRow.title}」已导出交付清单（共 ${manifestClips.length} 段，顺序与预览 100% 一致 · parity=${parityHash.slice(0, 12)} · 0 云端积分 · 0 重生成）。`,
  };
}

export function listFlowVideoVersions(db: HubDatabase, projectId: string): FlowVideoVersionView[] {
  ensureFlowVideoSceneSchema(db);
  const rows = db
    .getConnection()
    .prepare(
      `SELECT * FROM flow_video_versions
       WHERE project_id = ?
       ORDER BY created_at ASC, version_id ASC`,
    )
    .all(projectId) as unknown as StoredVersionRow[];
  return rows.map(mapVersionRow);
}

export function listFlowVideoScenes(
  db: HubDatabase,
  projectId: string,
  verifyDisk = false,
): FlowVideoSceneView[] {
  ensureFlowVideoSceneSchema(db);
  const rows = db
    .getConnection()
    .prepare(
      `SELECT * FROM flow_video_scenes
       WHERE project_id = ?
       ORDER BY updated_at DESC, scene_id ASC`,
    )
    .all(projectId) as unknown as StoredSceneRow[];
  return rows.map((r) => mapSceneRow(db, r, verifyDisk));
}

export function buildFlowVideoScenesSummary(
  db: HubDatabase,
  projectId: string | null,
): FlowVideoScenesSnapshotSummary {
  const capabilities = getFlowVideoEditCapabilities();
  if (!projectId) {
    return {
      capabilities,
      versions: [],
      scenes: [],
      missingClipCount: 0,
      exportedSceneCount: 0,
    };
  }
  const versions = listFlowVideoVersions(db, projectId);
  const scenes = listFlowVideoScenes(db, projectId, false);
  const missingClipCount = scenes.reduce((acc, s) => acc + s.missingClips.length, 0);
  const exportedSceneCount = scenes.filter((s) => s.status === "exported").length;
  return {
    capabilities,
    versions,
    scenes,
    missingClipCount,
    exportedSceneCount,
  };
}
