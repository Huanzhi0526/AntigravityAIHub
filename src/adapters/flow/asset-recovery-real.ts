import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  FLOW_ASSET_RECOVERY_STATUS_LABELS_R19,
  HUB_ERROR_CODES,
  HubError,
  sanitizeDisplayText,
  type FlowAssetCatalogEntryR19,
  type FlowAssetKindR19,
  type FlowAssetRecoveryOutcomeR19,
  type FlowAssetRecoveryResultR19,
  type FlowAssetRecoveryStatusR19,
  type FlowAssetScopePreviewR19,
  type FlowAssetsRecoverySummary,
  type FlowReusableCharacterR19,
  type SubmissionPhase,
} from "../../shared/index.js";
import type { HubDatabase } from "../../storage/index.js";
import { assertFlowArgsMatchRealContract } from "./command-contract.js";
import { GFLOW_BASELINE_VERSION, GFLOW_DEFAULT_TIMEOUT_MS } from "./constants.js";
import { inspectFlowImageBytes } from "./image-inspector.js";
import { buildIsolatedFlowEnv } from "./managed-setup.js";
import {
  NodeFlowRealCliExecutor,
  type FlowRealCliExecutor,
} from "./video-contract-driver.js";
import { inspectFlowVideoBytes } from "./video-inspector.js";

/**
 * R19 (#67): 基于 R03 (#51) 真实未登录隔离版 gflow-cli 0.124.0 帮助契约核对的
 * 素材查询、可复用角色与零重生成补下载模块。
 */
export const FLOW_ASSETS_R19_CLI_VERSION = GFLOW_BASELINE_VERSION;

export const FLOW_ASSETS_R19_IMAGE_DOWNLOAD_LIMITATION =
  "真实 gflow-cli 0.124.0 的 data download 仅支持视频 media_id，不支持图片补下载；图片缺失原件时仅通过 data media --check 核对状态或读取本地已归档文件，绝不伪造下载命令或重新生成。";

export const FLOW_ASSETS_R19_REQUEST_KEY_HONESTY =
  "本机 requestKey 仅用于本地记录与防双击识别，绝不是远端平台已去重的凭据；无 mediaId 且提交结果不明时必须保持待核对，严禁重跑整批。";

const SHELL_META_RE = /(?:[;&|`$<>]|\r|\n|\u0000)/;
const SAFE_ID_RE = /^[A-Za-z0-9._:@/-]+$/;

interface AssetCatalogRow {
  asset_id: string;
  account_id: string;
  profile: string | null;
  job_id: string;
  media_id: string | null;
  request_key: string | null;
  asset_kind: FlowAssetKindR19;
  title: string;
  aspect_ratio: string | null;
  model_id: string | null;
  relative_path: string | null;
  expected_size_bytes: number | null;
  expected_sha256: string | null;
  remote_url: string | null;
  remote_status: string | null;
  submission_phase: SubmissionPhase;
  recovery_status: FlowAssetRecoveryStatusR19;
  character_id: string | null;
  reusable: number;
  created_at: string;
  updated_at: string;
}

interface ReusableCharacterRow {
  character_id: string;
  account_id: string;
  name: string;
  description: string;
  source_job_id: string;
  source_media_id: string;
  reference_relative_path: string | null;
  reference_sha256: string | null;
  tags_json: string;
  created_at: string;
  updated_at: string;
}

function resolveConnection(dbOrConn: HubDatabase | DatabaseSync): DatabaseSync {
  return "getConnection" in dbOrConn && typeof dbOrConn.getConnection === "function"
    ? dbOrConn.getConnection()
    : (dbOrConn as DatabaseSync);
}

/**
 * R19 (#67): 幂等建表，严格不修改 src/storage/migrations.ts，便于并行分支干净合入。
 */
export function ensureFlowAssetsR19Schema(dbOrConn: HubDatabase | DatabaseSync): void {
  const conn = resolveConnection(dbOrConn);
  conn.exec(`
    CREATE TABLE IF NOT EXISTS flow_asset_catalog_r19 (
      asset_id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      profile TEXT NULL,
      job_id TEXT NOT NULL,
      media_id TEXT NULL,
      request_key TEXT NULL,
      asset_kind TEXT NOT NULL CHECK(asset_kind IN ('image', 'video', 'character')),
      title TEXT NOT NULL DEFAULT '',
      aspect_ratio TEXT NULL,
      model_id TEXT NULL,
      relative_path TEXT NULL,
      expected_size_bytes INTEGER NULL,
      expected_sha256 TEXT NULL,
      remote_url TEXT NULL,
      remote_status TEXT NULL,
      submission_phase TEXT NOT NULL DEFAULT 'saved'
        CHECK(submission_phase IN ('unsubmitted', 'outcome_unknown', 'accepted', 'saved', 'pending_settlement')),
      recovery_status TEXT NOT NULL DEFAULT 'saved_verified'
        CHECK(recovery_status IN (
          'saved_verified',
          'missing_local',
          'corrupted_local',
          'expired_remote',
          'pending_reconcile',
          'redownload_recovered',
          'image_download_unsupported',
          'preserved_existing'
        )),
      character_id TEXT NULL,
      reusable INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_flow_asset_catalog_r19_account
      ON flow_asset_catalog_r19 (account_id, updated_at DESC);

    CREATE INDEX IF NOT EXISTS idx_flow_asset_catalog_r19_media
      ON flow_asset_catalog_r19 (account_id, media_id);

    CREATE INDEX IF NOT EXISTS idx_flow_asset_catalog_r19_job
      ON flow_asset_catalog_r19 (account_id, job_id);

    CREATE TABLE IF NOT EXISTS flow_reusable_characters_r19 (
      character_id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      source_job_id TEXT NOT NULL,
      source_media_id TEXT NOT NULL,
      reference_relative_path TEXT NULL,
      reference_sha256 TEXT NULL,
      tags_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_flow_reusable_characters_r19_account
      ON flow_reusable_characters_r19 (account_id, updated_at DESC);
  `);
}

function assertSafeArgToken(value: string, fieldName: string): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith("-") || SHELL_META_RE.test(trimmed) || !SAFE_ID_RE.test(trimmed)) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: `${fieldName} 含非法字符或为空，已阻止构造 gflow 命令。`,
      retryable: false,
      possibleCharge: false,
      nextAction: `请提供合法的 ${fieldName}（不含空白或 shell 元字符）。`,
    });
  }
  return trimmed;
}

function assertSafeOutDir(outDir: string): string {
  const trimmed = outDir.trim();
  if (!trimmed || trimmed.startsWith("-") || SHELL_META_RE.test(trimmed)) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "补下载输出目录非法，已阻止构造 data download 命令。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请使用安全的临时或受管目录路径。",
    });
  }
  return trimmed;
}

function assertSafeAccountId(accountId: string): string {
  const trimmed = accountId.trim();
  if (!trimmed || SHELL_META_RE.test(trimmed)) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "accountId 不能为空或含非法字符，无法执行按账号隔离的素材查询。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请明确指定当前已核实的 Flow 账号标识。",
    });
  }
  return trimmed;
}

/**
 * 构造真实 gflow-cli 0.124.0 `data list <images|videos>` 参数并强制经过 R03 契约守卫校验。
 */
export function buildRealFlowDataListArgv(params: {
  kind: "images" | "videos";
  profile?: string | null;
  limit?: number;
  offset?: number;
}): string[] {
  const argv: string[] = ["data", "list", params.kind];
  if (params.profile && params.profile.trim()) {
    argv.push("--profile", assertSafeArgToken(params.profile, "profile"));
  }
  if (typeof params.limit === "number" && Number.isInteger(params.limit) && params.limit > 0) {
    argv.push("--limit", String(Math.min(params.limit, 200)));
  }
  if (typeof params.offset === "number" && Number.isInteger(params.offset) && params.offset >= 0) {
    argv.push("--offset", String(params.offset));
  }
  argv.push("--json");
  assertFlowArgsMatchRealContract(argv);
  return argv;
}

/**
 * 构造真实 gflow-cli 0.124.0 `data media <MEDIA_ID> --check --json` 参数并强制经过 R03 契约守卫校验。
 * 严格替代 0.2 虚构的 `media status`。
 */
export function buildRealFlowDataMediaCheckArgv(params: {
  mediaId: string;
  profile?: string | null;
}): string[] {
  const safeMediaId = assertSafeArgToken(params.mediaId, "mediaId");
  const argv: string[] = ["data", "media", safeMediaId, "--check"];
  if (params.profile && params.profile.trim()) {
    argv.push("--profile", assertSafeArgToken(params.profile, "profile"));
  }
  argv.push("--json");
  assertFlowArgsMatchRealContract(argv);
  return argv;
}

/**
 * 构造真实 gflow-cli 0.124.0 `data download <MEDIA_ID> --out <DIR> --json` 参数并强制经过 R03 契约守卫校验。
 * 注意：R03 已核实 `data download` 仅支持视频，严禁对图片调用！
 */
export function buildRealFlowDataDownloadArgv(params: {
  mediaId: string;
  outDir: string;
  assetKind?: FlowAssetKindR19;
  profile?: string | null;
}): string[] {
  if (params.assetKind && params.assetKind !== "video") {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: FLOW_ASSETS_R19_IMAGE_DOWNLOAD_LIMITATION,
      retryable: false,
      possibleCharge: false,
      nextAction: "图片仅允许调用 data media <MEDIA_ID> --check --json 核对状态或校验本地归档，禁止调用 data download。",
    });
  }
  const safeMediaId = assertSafeArgToken(params.mediaId, "mediaId");
  const safeOutDir = assertSafeOutDir(params.outDir);
  const argv: string[] = ["data", "download", safeMediaId, "--out", safeOutDir];
  if (params.profile && params.profile.trim()) {
    argv.push("--profile", assertSafeArgToken(params.profile, "profile"));
  }
  argv.push("--json");
  assertFlowArgsMatchRealContract(argv);
  return argv;
}

function mapAssetRow(row: AssetCatalogRow): FlowAssetCatalogEntryR19 {
  return {
    assetId: row.asset_id,
    accountId: row.account_id,
    profile: row.profile,
    jobId: row.job_id,
    mediaId: row.media_id,
    requestKey: row.request_key,
    assetKind: row.asset_kind,
    title: row.title,
    aspectRatio: row.aspect_ratio,
    modelId: row.model_id,
    relativePath: row.relative_path,
    expectedSizeBytes: row.expected_size_bytes,
    expectedSha256: row.expected_sha256,
    remoteUrl: row.remote_url,
    remoteStatus: row.remote_status,
    submissionPhase: row.submission_phase,
    recoveryStatus: row.recovery_status,
    recoveryStatusLabel: FLOW_ASSET_RECOVERY_STATUS_LABELS_R19[row.recovery_status],
    characterId: row.character_id,
    reusable: row.reusable === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapCharacterRow(row: ReusableCharacterRow): FlowReusableCharacterR19 {
  let tags: string[] = [];
  try {
    const parsed: unknown = JSON.parse(row.tags_json);
    if (Array.isArray(parsed)) {
      tags = parsed.filter((t): t is string => typeof t === "string");
    }
  } catch {
    tags = [];
  }
  return {
    characterId: row.character_id,
    accountId: row.account_id,
    name: row.name,
    description: row.description,
    sourceJobId: row.source_job_id,
    sourceMediaId: row.source_media_id,
    referenceRelativePath: row.reference_relative_path,
    referenceSha256: row.reference_sha256,
    tags,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function parseJsonObjectLenient(raw: string): Record<string, unknown> | null {
  const cleaned = raw.replace(/^\uFEFF/, "").trim();
  if (!cleaned) return null;
  try {
    const parsed: unknown = JSON.parse(cleaned);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    const first = cleaned.indexOf("{");
    const last = cleaned.lastIndexOf("}");
    if (first >= 0 && last > first) {
      try {
        const parsed: unknown = JSON.parse(cleaned.slice(first, last + 1));
        return parsed && typeof parsed === "object" && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : null;
      } catch {
        return null;
      }
    }
    return null;
  }
}

function normalizeRelativeAssetPath(rel: string | null | undefined): string | null {
  if (!rel) return null;
  const cleaned = rel.replace(/\\/g, "/").replace(/^\/+/, "").trim();
  if (!cleaned) return null;
  const parts = cleaned.split("/");
  if (parts.some((p) => p === "" || p === "." || p === ".." || p.includes(":"))) {
    return null;
  }
  return parts.join("/");
}

function resolveContainedPath(baseDir: string, relativePath: string | null | undefined): string | null {
  const normalized = normalizeRelativeAssetPath(relativePath);
  if (!normalized) return null;
  const resolvedBase = path.resolve(baseDir);
  const candidate = path.resolve(resolvedBase, ...normalized.split("/"));
  const relBack = path.relative(resolvedBase, candidate);
  if (!relBack || relBack.startsWith("..") || path.isAbsolute(relBack)) {
    return null;
  }
  return candidate;
}

function sha256OfBuffer(buf: Buffer): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function sanitizeAccountDirSegment(accountId: string): string {
  return crypto.createHash("sha256").update(accountId, "utf8").digest("hex").slice(0, 12);
}

function isRemoteExpiredPayload(payload: Record<string, unknown> | null, stderr: string, exitCode: number | null): boolean {
  const statusStr = String(payload?.status ?? payload?.state ?? payload?.error ?? "").toLowerCase();
  const combined = `${statusStr} ${stderr.toLowerCase()}`;
  if (
    combined.includes("expired") ||
    combined.includes("gone") ||
    combined.includes("410") ||
    combined.includes("no longer available") ||
    combined.includes("not_available") ||
    combined.includes("retention")
  ) {
    return true;
  }
  return exitCode === 410;
}

function isRemoteMissingPayload(payload: Record<string, unknown> | null, stderr: string, exitCode: number | null): boolean {
  const statusStr = String(payload?.status ?? payload?.state ?? payload?.error ?? "").toLowerCase();
  const combined = `${statusStr} ${stderr.toLowerCase()}`;
  if (
    combined.includes("not_found") ||
    combined.includes("not found") ||
    combined.includes("missing") ||
    combined.includes("404") ||
    combined.includes("deleted")
  ) {
    return true;
  }
  return exitCode === 404 || payload?.exists === false || payload?.available === false;
}

function findFirstDownloadedFile(dir: string, payload: Record<string, unknown> | null): string | null {
  const candidateKeys = ["path", "file", "file_path", "saved_path", "out_file", "output_path"];
  if (payload) {
    for (const key of candidateKeys) {
      const val = payload[key];
      if (typeof val === "string" && val.trim()) {
        const resolved = path.isAbsolute(val) ? val : path.resolve(dir, val);
        const rel = path.relative(path.resolve(dir), path.resolve(resolved));
        if (!rel.startsWith("..") && !path.isAbsolute(rel) && fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
          return resolved;
        }
      }
    }
  }
  if (!fs.existsSync(dir)) return null;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isFile() && !entry.name.endsWith(".json") && !entry.name.endsWith(".tmp")) {
      return path.join(dir, entry.name);
    }
  }
  return null;
}

function safeRemoveFile(filePath: string): boolean {
  try {
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
    return true;
  } catch {
    return false;
  }
}

function safeRemoveDir(dirPath: string): boolean {
  try {
    if (fs.existsSync(dirPath)) {
      fs.rmSync(dirPath, { recursive: true, force: true });
    }
    return true;
  } catch {
    return false;
  }
}

export interface UpsertFlowAssetR19Input {
  assetId?: string;
  accountId: string;
  profile?: string | null;
  jobId: string;
  mediaId?: string | null;
  requestKey?: string | null;
  assetKind: FlowAssetKindR19;
  title?: string;
  aspectRatio?: string | null;
  modelId?: string | null;
  relativePath?: string | null;
  expectedSizeBytes?: number | null;
  expectedSha256?: string | null;
  remoteUrl?: string | null;
  remoteStatus?: string | null;
  submissionPhase?: SubmissionPhase;
  recoveryStatus?: FlowAssetRecoveryStatusR19;
  characterId?: string | null;
  reusable?: boolean;
}

export interface RegisterReusableCharacterR19Input {
  characterId?: string;
  accountId: string;
  name: string;
  description?: string;
  sourceJobId: string;
  sourceMediaId: string;
  referenceRelativePath?: string | null;
  referenceSha256?: string | null;
  tags?: string[];
}

export interface FlowRealAssetRecoveryServiceOptions {
  db: HubDatabase;
  artifactsRootDir?: string;
  managedRootDir?: string;
  executablePath?: string | null;
  executor?: FlowRealCliExecutor;
  timeoutMs?: number;
  clock?: () => Date;
}

export interface RecoverMediaByOriginalIdInput {
  accountId: string;
  profile?: string | null;
  assetId?: string | null;
  jobId?: string | null;
  mediaId?: string | null;
  requestKey?: string | null;
  assetKind?: FlowAssetKindR19;
  submissionPhase?: SubmissionPhase;
  targetRelativePath?: string | null;
  expectedSizeBytes?: number | null;
  expectedSha256?: string | null;
}

/**
 * R19 (#67): 按账号隔离的 Flow 素材目录、可复用角色与零重生成补下载服务。
 *
 * 严格遵循以下不变量：
 * 1. 所有查询与范围预览严格按 accountId 隔离，绝不跨账号混用素材或角色。
 * 2. 所有外部命令严格使用 R03 核实的 gflow-cli 0.124.0 真实契约（data list / data media --check / data download --out），
 *    全部经由 assertFlowArgsMatchRealContract 校验，绝不调用不存在的 media status / media download。
 * 3. data download 仅用于视频；图片缺失原件时仅查 data media --check，绝不假装调用只支持视频的 data download。
 * 4. 补下载先写临时 .part 文件并严格核对容器/魔数和 SHA-256；缺失、损坏或远端过期绝不覆盖已保存完好文件。
 * 5. 全程零重新生成（regenerateCalls = 0）；无 mediaId 且结果不明（outcome_unknown）时保持待核对，
 *    且明确声明 localRequestKeyIsNotRemoteDedupProof = true。
 */
export class FlowRealAssetRecoveryService {
  private readonly db: HubDatabase;
  private readonly artifactsRootDir: string;
  private readonly managedRootDir: string;
  private executablePath: string | null;
  private executor: FlowRealCliExecutor;
  private readonly timeoutMs: number;
  private readonly clock: () => Date;
  private lastRecoveryResult: FlowAssetRecoveryResultR19 | null = null;

  constructor(options: FlowRealAssetRecoveryServiceOptions) {
    this.db = options.db;
    ensureFlowAssetsR19Schema(this.db);
    this.artifactsRootDir =
      options.artifactsRootDir ??
      (options.db.dbPath === ":memory:"
        ? path.join(os.tmpdir(), "ai-hub-r19-ephemeral-assets")
        : path.join(path.dirname(options.db.dbPath), "artifacts", "flow-assets-r19"));
    this.managedRootDir =
      options.managedRootDir ??
      (options.db.dbPath === ":memory:"
        ? path.join(os.tmpdir(), "ai-hub-r19-managed-flow")
        : path.join(path.dirname(options.db.dbPath), "managed", "flow"));
    this.executablePath = options.executablePath ?? null;
    this.executor = options.executor ?? new NodeFlowRealCliExecutor();
    this.timeoutMs = options.timeoutMs ?? GFLOW_DEFAULT_TIMEOUT_MS;
    this.clock = options.clock ?? (() => new Date());
  }

  getArtifactsRootDir(): string {
    return this.artifactsRootDir;
  }

  rebindCliExecutor(executablePath: string | null, executor?: FlowRealCliExecutor | null): void {
    this.executablePath = executablePath;
    if (executor) {
      this.executor = executor;
    }
  }

  getLastRecoveryResult(): FlowAssetRecoveryResultR19 | null {
    return this.lastRecoveryResult;
  }

  upsertAssetRecord(input: UpsertFlowAssetR19Input): FlowAssetCatalogEntryR19 {
    const accountId = assertSafeAccountId(input.accountId);
    const jobId = input.jobId.trim();
    if (!jobId) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "jobId 不能为空，必须完整持久化任务编号。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请传入有效的 task/job 编号。",
      });
    }
    const nowIso = this.clock().toISOString();
    const assetId = input.assetId?.trim() || `asset_${crypto.randomBytes(6).toString("hex")}`;
    const mediaId = input.mediaId?.trim() || null;
    const requestKey = input.requestKey?.trim() || null;
    const submissionPhase: SubmissionPhase =
      input.submissionPhase ?? (mediaId ? "saved" : "outcome_unknown");
    const recoveryStatus: FlowAssetRecoveryStatusR19 =
      input.recoveryStatus ??
      (mediaId
        ? input.relativePath
          ? "saved_verified"
          : "missing_local"
        : "pending_reconcile");
    const normalizedRel = normalizeRelativeAssetPath(input.relativePath);
    const conn = this.db.getConnection();

    conn
      .prepare(
        `INSERT INTO flow_asset_catalog_r19 (
          asset_id, account_id, profile, job_id, media_id, request_key, asset_kind,
          title, aspect_ratio, model_id, relative_path, expected_size_bytes,
          expected_sha256, remote_url, remote_status, submission_phase, recovery_status,
          character_id, reusable, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(asset_id) DO UPDATE SET
          account_id = CASE
            WHEN flow_asset_catalog_r19.account_id = excluded.account_id THEN excluded.account_id
            ELSE flow_asset_catalog_r19.account_id
          END,
          profile = COALESCE(excluded.profile, flow_asset_catalog_r19.profile),
          job_id = excluded.job_id,
          media_id = COALESCE(excluded.media_id, flow_asset_catalog_r19.media_id),
          request_key = COALESCE(excluded.request_key, flow_asset_catalog_r19.request_key),
          title = excluded.title,
          aspect_ratio = COALESCE(excluded.aspect_ratio, flow_asset_catalog_r19.aspect_ratio),
          model_id = COALESCE(excluded.model_id, flow_asset_catalog_r19.model_id),
          relative_path = COALESCE(excluded.relative_path, flow_asset_catalog_r19.relative_path),
          expected_size_bytes = COALESCE(excluded.expected_size_bytes, flow_asset_catalog_r19.expected_size_bytes),
          expected_sha256 = COALESCE(excluded.expected_sha256, flow_asset_catalog_r19.expected_sha256),
          remote_url = COALESCE(excluded.remote_url, flow_asset_catalog_r19.remote_url),
          remote_status = COALESCE(excluded.remote_status, flow_asset_catalog_r19.remote_status),
          submission_phase = excluded.submission_phase,
          recovery_status = excluded.recovery_status,
          character_id = COALESCE(excluded.character_id, flow_asset_catalog_r19.character_id),
          reusable = excluded.reusable,
          updated_at = excluded.updated_at`,
      )
      .run(
        assetId,
        accountId,
        input.profile?.trim() || null,
        jobId,
        mediaId,
        requestKey,
        input.assetKind,
        sanitizeDisplayText(input.title ?? "", 120),
        input.aspectRatio?.trim() || null,
        input.modelId?.trim() || null,
        normalizedRel,
        typeof input.expectedSizeBytes === "number" ? Math.max(0, Math.floor(input.expectedSizeBytes)) : null,
        input.expectedSha256?.trim().toLowerCase() || null,
        input.remoteUrl?.trim() || null,
        input.remoteStatus?.trim() || null,
        submissionPhase,
        recoveryStatus,
        input.characterId?.trim() || null,
        input.reusable ? 1 : 0,
        nowIso,
        nowIso,
      );

    const row = conn
      .prepare("SELECT * FROM flow_asset_catalog_r19 WHERE asset_id = ?")
      .get(assetId) as unknown as AssetCatalogRow | undefined;
    if (!row) {
      throw new HubError({
        code: HUB_ERROR_CODES.INTERNAL_ERROR,
        message: "写入素材目录后未能回读记录。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请稍后重试。",
      });
    }
    if (row.account_id !== accountId) {
      throw new HubError({
        code: HUB_ERROR_CODES.POLICY_CONFLICT,
        message: `素材 ${assetId} 归属其他账号，已禁止跨账号覆盖。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请切换回该素材所属账号或使用新的 assetId。",
      });
    }
    return mapAssetRow(row);
  }

  registerReusableCharacter(input: RegisterReusableCharacterR19Input): FlowReusableCharacterR19 {
    const accountId = assertSafeAccountId(input.accountId);
    const name = sanitizeDisplayText(input.name.trim(), 80);
    const sourceJobId = input.sourceJobId.trim();
    const sourceMediaId = input.sourceMediaId.trim();
    if (!name || !sourceJobId || !sourceMediaId) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "注册可复用角色必须提供名称、源任务编号（sourceJobId）与远端媒体编号（sourceMediaId）。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请补全角色名称及来源编号后重试。",
      });
    }
    const nowIso = this.clock().toISOString();
    const characterId = input.characterId?.trim() || `char_${crypto.randomBytes(6).toString("hex")}`;
    const tags = Array.isArray(input.tags)
      ? input.tags.map((t) => sanitizeDisplayText(t.trim(), 32)).filter(Boolean).slice(0, 12)
      : [];
    const normalizedRel = normalizeRelativeAssetPath(input.referenceRelativePath);
    const conn = this.db.getConnection();

    const existing = conn
      .prepare("SELECT account_id FROM flow_reusable_characters_r19 WHERE character_id = ?")
      .get(characterId) as { account_id: string } | undefined;
    if (existing && existing.account_id !== accountId) {
      throw new HubError({
        code: HUB_ERROR_CODES.POLICY_CONFLICT,
        message: `可复用角色 ${characterId} 归属其他账号，已禁止跨账号覆盖或混用。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请仅在角色所属账号下管理或复用。",
      });
    }

    conn
      .prepare(
        `INSERT INTO flow_reusable_characters_r19 (
          character_id, account_id, name, description, source_job_id, source_media_id,
          reference_relative_path, reference_sha256, tags_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(character_id) DO UPDATE SET
          name = excluded.name,
          description = excluded.description,
          source_job_id = excluded.source_job_id,
          source_media_id = excluded.source_media_id,
          reference_relative_path = COALESCE(excluded.reference_relative_path, flow_reusable_characters_r19.reference_relative_path),
          reference_sha256 = COALESCE(excluded.reference_sha256, flow_reusable_characters_r19.reference_sha256),
          tags_json = excluded.tags_json,
          updated_at = excluded.updated_at`,
      )
      .run(
        characterId,
        accountId,
        name,
        sanitizeDisplayText(input.description ?? "", 200),
        sourceJobId,
        sourceMediaId,
        normalizedRel,
        input.referenceSha256?.trim().toLowerCase() || null,
        JSON.stringify(tags),
        nowIso,
        nowIso,
      );

    // 同步写入一条可复用角色素材目录项，便于统一检索与编号追踪
    this.upsertAssetRecord({
      assetId: `asset_char_${characterId}`,
      accountId,
      jobId: sourceJobId,
      mediaId: sourceMediaId,
      assetKind: "character",
      title: name,
      relativePath: normalizedRel,
      expectedSha256: input.referenceSha256 ?? null,
      submissionPhase: "saved",
      recoveryStatus: "saved_verified",
      characterId,
      reusable: true,
    });

    const row = conn
      .prepare("SELECT * FROM flow_reusable_characters_r19 WHERE character_id = ?")
      .get(characterId) as unknown as ReusableCharacterRow;
    return mapCharacterRow(row);
  }

  listAssetsByAccount(
    accountId: string,
    options?: { assetKind?: FlowAssetKindR19; limit?: number },
  ): FlowAssetCatalogEntryR19[] {
    const safeAccount = assertSafeAccountId(accountId);
    const conn = this.db.getConnection();
    const limit = Math.max(1, Math.min(options?.limit ?? 100, 500));
    const rows = options?.assetKind
      ? (conn
          .prepare(
            `SELECT * FROM flow_asset_catalog_r19
             WHERE account_id = ? AND asset_kind = ?
             ORDER BY updated_at DESC, asset_id ASC
             LIMIT ?`,
          )
          .all(safeAccount, options.assetKind, limit) as unknown as AssetCatalogRow[])
      : (conn
          .prepare(
            `SELECT * FROM flow_asset_catalog_r19
             WHERE account_id = ?
             ORDER BY updated_at DESC, asset_id ASC
             LIMIT ?`,
          )
          .all(safeAccount, limit) as unknown as AssetCatalogRow[]);
    return rows.map(mapAssetRow);
  }

  listReusableCharactersByAccount(accountId: string): FlowReusableCharacterR19[] {
    const safeAccount = assertSafeAccountId(accountId);
    const conn = this.db.getConnection();
    const rows = conn
      .prepare(
        `SELECT * FROM flow_reusable_characters_r19
         WHERE account_id = ?
         ORDER BY updated_at DESC, character_id ASC`,
      )
      .all(safeAccount) as unknown as ReusableCharacterRow[];
    return rows.map(mapCharacterRow);
  }

  /**
   * 预览用户所选素材与可复用角色范围：严格阻止跨账号混用。
   */
  previewSelectedAssetScope(params: {
    accountId: string;
    assetIds?: readonly string[];
    characterIds?: readonly string[];
    throwOnCrossAccount?: boolean;
  }): FlowAssetScopePreviewR19 {
    const safeAccount = assertSafeAccountId(params.accountId);
    const throwOnCrossAccount = params.throwOnCrossAccount ?? true;
    const requestedAssetIds = [...new Set((params.assetIds ?? []).map((id) => id.trim()).filter(Boolean))];
    const requestedCharacterIds = [
      ...new Set((params.characterIds ?? []).map((id) => id.trim()).filter(Boolean)),
    ];
    const conn = this.db.getConnection();

    const matchedAssets: FlowAssetCatalogEntryR19[] = [];
    const matchedChars: FlowReusableCharacterR19[] = [];
    const blockedAccounts = new Set<string>();
    let crossAccountBlockedCount = 0;

    for (const id of requestedAssetIds) {
      const row = conn
        .prepare("SELECT * FROM flow_asset_catalog_r19 WHERE asset_id = ?")
        .get(id) as unknown as AssetCatalogRow | undefined;
      if (!row) continue;
      if (row.account_id !== safeAccount) {
        crossAccountBlockedCount += 1;
        blockedAccounts.add(row.account_id);
        continue;
      }
      matchedAssets.push(mapAssetRow(row));
    }

    for (const id of requestedCharacterIds) {
      const row = conn
        .prepare("SELECT * FROM flow_reusable_characters_r19 WHERE character_id = ?")
        .get(id) as unknown as ReusableCharacterRow | undefined;
      if (!row) continue;
      if (row.account_id !== safeAccount) {
        crossAccountBlockedCount += 1;
        blockedAccounts.add(row.account_id);
        continue;
      }
      matchedChars.push(mapCharacterRow(row));
    }

    if (crossAccountBlockedCount > 0 && throwOnCrossAccount) {
      throw new HubError({
        code: HUB_ERROR_CODES.POLICY_CONFLICT,
        message: `检测到 ${crossAccountBlockedCount} 项所选素材或角色归属其他账号，已硬性拒绝跨账号混用。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请仅选择当前账号下的图片、视频与可复用角色素材。",
      });
    }

    const ok = crossAccountBlockedCount === 0;
    return {
      ok,
      accountId: safeAccount,
      requestedAssetIds,
      requestedCharacterIds,
      assets: matchedAssets,
      characters: matchedChars,
      crossAccountBlockedCount,
      blockedAccountIds: [...blockedAccounts],
      localRequestKeyIsNotRemoteDedupProof: true,
      message: ok
        ? `已按账号隔离预览所选范围：素材 ${matchedAssets.length} 项、可复用角色 ${matchedChars.length} 个（零跨账号混用）。`
        : `已拦截 ${crossAccountBlockedCount} 项跨账号素材/角色，绝不允许跨账号混用。`,
    };
  }

  /**
   * 通过真实 gflow-cli 0.124.0 `data list <images|videos> --json` 同步当前账号的素材记录。
   */
  async syncCatalogFromCli(params: {
    accountId: string;
    profile?: string | null;
    kind?: "images" | "videos" | "both";
    limit?: number;
  }): Promise<{
    ok: boolean;
    accountId: string;
    syncedCount: number;
    commandsExecuted: string[];
    message: string;
  }> {
    const accountId = assertSafeAccountId(params.accountId);
    if (!this.executablePath) {
      return {
        ok: false,
        accountId,
        syncedCount: 0,
        commandsExecuted: [],
        message: "尚未配置可用的 gflow-cli 可执行文件，未发起素材列表同步（当前仅读取本地已持久化记录）。",
      };
    }

    const kinds: ("images" | "videos")[] =
      params.kind === "images" ? ["images"] : params.kind === "videos" ? ["videos"] : ["images", "videos"];
    const iso = buildIsolatedFlowEnv({ managedRootDir: this.managedRootDir, ensureDirs: true });
    const commandsExecuted: string[] = [];
    let syncedCount = 0;

    for (const kind of kinds) {
      const argv = buildRealFlowDataListArgv({
        kind,
        profile: params.profile,
        limit: params.limit ?? 50,
      });
      commandsExecuted.push(`gflow ${argv.join(" ")}`);
      const res = await this.executor.run({
        executablePath: this.executablePath,
        argv,
        cwd: iso.cleanCwd,
        env: iso.env,
        timeoutMs: this.timeoutMs,
      });
      if (res.timedOut || res.exitCode !== 0) {
        return {
          ok: false,
          accountId,
          syncedCount,
          commandsExecuted,
          message: `执行 data list ${kind} 失败（退出码 ${res.exitCode ?? "超时"}），已保留本地既有素材记录。`,
        };
      }

      const payload = parseJsonObjectLenient(res.stdout);
      const rawItems = Array.isArray(payload?.items)
        ? payload.items
        : Array.isArray(payload?.results)
          ? payload.results
          : [];

      for (const item of rawItems) {
        if (!item || typeof item !== "object") continue;
        const rec = item as Record<string, unknown>;
        const mediaId =
          typeof rec.media_id === "string"
            ? rec.media_id
            : typeof rec.mediaId === "string"
              ? rec.mediaId
              : typeof rec.id === "string"
                ? rec.id
                : null;
        const jobId =
          typeof rec.job_id === "string"
            ? rec.job_id
            : typeof rec.jobId === "string"
              ? rec.jobId
              : mediaId
                ? `sync_${mediaId}`
                : "";
        if (!jobId) continue;
        this.upsertAssetRecord({
          assetId: mediaId ? `synced_${sanitizeAccountDirSegment(accountId)}_${mediaId}` : undefined,
          accountId,
          profile: params.profile ?? null,
          jobId,
          mediaId,
          assetKind: kind === "videos" ? "video" : "image",
          title:
            typeof rec.title === "string"
              ? rec.title
              : typeof rec.prompt === "string"
                ? rec.prompt.slice(0, 60)
                : `${kind === "videos" ? "视频" : "图片"}素材`,
          aspectRatio: typeof rec.aspect === "string" ? rec.aspect : null,
          modelId: typeof rec.model === "string" ? rec.model : null,
          expectedSha256: typeof rec.sha256 === "string" ? rec.sha256 : null,
          remoteStatus: typeof rec.status === "string" ? rec.status : "synced",
          submissionPhase: mediaId ? "saved" : "outcome_unknown",
          recoveryStatus: mediaId ? "missing_local" : "pending_reconcile",
        });
        syncedCount += 1;
      }
    }

    return {
      ok: true,
      accountId,
      syncedCount,
      commandsExecuted,
      message: `已按账号同步 ${syncedCount} 条真实 Flow 素材记录（零生成、零消费）。`,
    };
  }

  private verifyLocalAssetFile(params: {
    filePath: string;
    assetKind: FlowAssetKindR19;
    expectedSizeBytes: number | null;
    expectedSha256: string | null;
  }): { valid: boolean; format: string | null; sha256: string | null; sizeBytes: number | null } {
    if (!fs.existsSync(params.filePath)) {
      return { valid: false, format: null, sha256: null, sizeBytes: null };
    }
    try {
      const buf = fs.readFileSync(params.filePath);
      if (buf.length === 0) {
        return { valid: false, format: null, sha256: null, sizeBytes: 0 };
      }
      const actualSha = sha256OfBuffer(buf);
      if (params.expectedSizeBytes !== null && buf.length !== params.expectedSizeBytes) {
        return { valid: false, format: null, sha256: actualSha, sizeBytes: buf.length };
      }
      if (params.expectedSha256 && actualSha !== params.expectedSha256.toLowerCase()) {
        return { valid: false, format: null, sha256: actualSha, sizeBytes: buf.length };
      }
      if (params.assetKind === "video") {
        const inspect = inspectFlowVideoBytes(buf, {
          expectedSizeBytes: params.expectedSizeBytes,
          expectedSha256: params.expectedSha256,
        });
        return {
          valid: inspect.ok,
          format: inspect.format,
          sha256: inspect.sha256,
          sizeBytes: inspect.sizeBytes,
        };
      }
      const inspectImg = inspectFlowImageBytes(buf, {
        expectedSizeBytes: params.expectedSizeBytes,
        expectedSha256: params.expectedSha256,
      });
      return {
        valid: inspectImg.ok,
        format: inspectImg.format,
        sha256: inspectImg.sha256,
        sizeBytes: inspectImg.sizeBytes,
      };
    } catch {
      return { valid: false, format: null, sha256: null, sizeBytes: null };
    }
  }

  private updateAssetRecoveryState(
    assetId: string | null,
    status: FlowAssetRecoveryStatusR19,
    extras?: {
      remoteStatus?: string | null;
      remoteUrl?: string | null;
      relativePath?: string | null;
      expectedSha256?: string | null;
      expectedSizeBytes?: number | null;
    },
  ): void {
    if (!assetId) return;
    const conn = this.db.getConnection();
    const nowIso = this.clock().toISOString();
    conn
      .prepare(
        `UPDATE flow_asset_catalog_r19
         SET recovery_status = ?,
             remote_status = COALESCE(?, remote_status),
             remote_url = COALESCE(?, remote_url),
             relative_path = COALESCE(?, relative_path),
             expected_sha256 = COALESCE(?, expected_sha256),
             expected_size_bytes = COALESCE(?, expected_size_bytes),
             updated_at = ?
         WHERE asset_id = ?`,
      )
      .run(
        status,
        extras?.remoteStatus ?? null,
        extras?.remoteUrl ?? null,
        extras?.relativePath ?? null,
        extras?.expectedSha256 ?? null,
        extras?.expectedSizeBytes ?? null,
        nowIso,
        assetId,
      );
  }

  private finalizeRecoveryResult(result: FlowAssetRecoveryResultR19): FlowAssetRecoveryResultR19 {
    this.lastRecoveryResult = result;
    return result;
  }

  /**
   * 核心入口：按原 `mediaId` 零重生成找回与补下载素材。
   * - 绝不跨账号
   * - 无 `mediaId` 且 `outcome_unknown` 保持待核对，明确声明本机 `requestKey` 非远端去重凭据
   * - 已有完好本地文件绝不覆盖替换
   * - 视频走真实 `data media --check --json` + `data download --out <tmpDir> --json` + `.part` 临时校验与原子落盘
   * - 图片诚实走 `data media --check --json`（不伪造调用仅支持视频的 `data download`）
   * - 全程 `regenerateCalls === 0`、`usedFakeCommand === false`
   */
  async recoverMediaByOriginalId(
    input: RecoverMediaByOriginalIdInput,
  ): Promise<FlowAssetRecoveryResultR19> {
    const accountId = assertSafeAccountId(input.accountId);
    const conn = this.db.getConnection();

    let storedRow: AssetCatalogRow | undefined;
    if (input.assetId?.trim()) {
      storedRow = conn
        .prepare("SELECT * FROM flow_asset_catalog_r19 WHERE asset_id = ?")
        .get(input.assetId.trim()) as unknown as AssetCatalogRow | undefined;
    } else if (input.mediaId?.trim()) {
      storedRow = conn
        .prepare(
          "SELECT * FROM flow_asset_catalog_r19 WHERE account_id = ? AND media_id = ? ORDER BY updated_at DESC LIMIT 1",
        )
        .get(accountId, input.mediaId.trim()) as unknown as AssetCatalogRow | undefined;
    } else if (input.jobId?.trim()) {
      storedRow = conn
        .prepare(
          "SELECT * FROM flow_asset_catalog_r19 WHERE account_id = ? AND job_id = ? ORDER BY updated_at DESC LIMIT 1",
        )
        .get(accountId, input.jobId.trim()) as unknown as AssetCatalogRow | undefined;
    }

    // 严格阻止跨账号补下载/查询
    if (storedRow && storedRow.account_id !== accountId) {
      return this.finalizeRecoveryResult({
        ok: false,
        outcome: "cross_account_blocked",
        status: "pending_reconcile",
        statusLabel: FLOW_ASSET_RECOVERY_STATUS_LABELS_R19.pending_reconcile,
        assetKind: storedRow.asset_kind,
        accountId,
        assetId: storedRow.asset_id,
        jobId: storedRow.job_id,
        mediaId: storedRow.media_id,
        requestKey: storedRow.request_key,
        localRequestKeyIsNotRemoteDedupProof: true,
        regenerateCalls: 0,
        commandsExecuted: [],
        usedFakeCommand: false,
        imageDownloadUnsupportedHonest: false,
        preservedExistingFile: true,
        savedPath: null,
        partFileCleaned: true,
        verifiedFormat: null,
        verifiedSha256: null,
        sizeBytes: null,
        remoteCheckPayload: null,
        reason: "所选素材归属其他账号，已硬性阻止跨账号查询与补下载。",
        nextAction: "请切换回该素材所属账号后再执行补取。",
      });
    }

    const assetId = storedRow?.asset_id ?? input.assetId?.trim() ?? null;
    const jobId = storedRow?.job_id ?? input.jobId?.trim() ?? "unknown_job";
    const mediaId = storedRow?.media_id ?? input.mediaId?.trim() ?? null;
    const requestKey = storedRow?.request_key ?? input.requestKey?.trim() ?? null;
    const assetKind: FlowAssetKindR19 = storedRow?.asset_kind ?? input.assetKind ?? "video";
    const profile = input.profile?.trim() || storedRow?.profile || null;
    const submissionPhase: SubmissionPhase =
      input.submissionPhase ?? storedRow?.submission_phase ?? (mediaId ? "saved" : "outcome_unknown");
    const relativePath =
      normalizeRelativeAssetPath(input.targetRelativePath) ??
      storedRow?.relative_path ??
      `${sanitizeAccountDirSegment(accountId)}/${mediaId ? mediaId.replace(/[^A-Za-z0-9._-]/g, "_") : jobId.replace(/[^A-Za-z0-9._-]/g, "_")}.${assetKind === "video" ? "mp4" : "png"}`;
    const expectedSizeBytes = input.expectedSizeBytes ?? storedRow?.expected_size_bytes ?? null;
    const expectedSha256 = input.expectedSha256?.trim().toLowerCase() ?? storedRow?.expected_sha256 ?? null;

    // 边界 1：无 mediaId（尤其 outcome_unknown）必须保持待核对，严禁重跑整批，且本机 requestKey 非远端去重凭据！
    if (!mediaId) {
      if (assetId) {
        this.updateAssetRecoveryState(assetId, "pending_reconcile", {
          remoteStatus: submissionPhase,
        });
      }
      return this.finalizeRecoveryResult({
        ok: false,
        outcome: "pending_reconcile",
        status: "pending_reconcile",
        statusLabel: FLOW_ASSET_RECOVERY_STATUS_LABELS_R19.pending_reconcile,
        assetKind,
        accountId,
        assetId,
        jobId,
        mediaId: null,
        requestKey,
        localRequestKeyIsNotRemoteDedupProof: true,
        regenerateCalls: 0,
        commandsExecuted: [],
        usedFakeCommand: false,
        imageDownloadUnsupportedHonest: assetKind === "image",
        preservedExistingFile: true,
        savedPath: null,
        partFileCleaned: true,
        verifiedFormat: null,
        verifiedSha256: null,
        sizeBytes: null,
        remoteCheckPayload: null,
        reason:
          submissionPhase === "outcome_unknown"
            ? `缺少远端媒体编号（mediaId）且提交结果不明（outcome_unknown），已保持待核对，严禁重跑整批或重新生成。${FLOW_ASSETS_R19_REQUEST_KEY_HONESTY}`
            : `缺少远端媒体编号（mediaId），无法按原编号补取，已保持待核对。${FLOW_ASSETS_R19_REQUEST_KEY_HONESTY}`,
        nextAction:
          "请先通过 Flow 官网或后续对账确认远端是否已受理并取得 mediaId；切勿把本机 requestKey 当作平台去重凭据。",
      });
    }

    // 边界 2：先检查本地是否已有通过魔数/容器与 SHA-256 校验的完好文件——绝不覆盖替换！
    const finalFilePath = resolveContainedPath(this.artifactsRootDir, relativePath);
    let existingFileIsValid = false;
    if (finalFilePath && fs.existsSync(finalFilePath)) {
      const localCheck = this.verifyLocalAssetFile({
        filePath: finalFilePath,
        assetKind,
        expectedSizeBytes,
        expectedSha256,
      });
      if (localCheck.valid) {
        existingFileIsValid = true;
        this.updateAssetRecoveryState(assetId, "preserved_existing", {
          relativePath,
          expectedSha256: localCheck.sha256,
          expectedSizeBytes: localCheck.sizeBytes,
        });
        return this.finalizeRecoveryResult({
          ok: true,
          outcome: "preserved_existing",
          status: "preserved_existing",
          statusLabel: FLOW_ASSET_RECOVERY_STATUS_LABELS_R19.preserved_existing,
          assetKind,
          accountId,
          assetId,
          jobId,
          mediaId,
          requestKey,
          localRequestKeyIsNotRemoteDedupProof: true,
          regenerateCalls: 0,
          commandsExecuted: [],
          usedFakeCommand: false,
          imageDownloadUnsupportedHonest: false,
          preservedExistingFile: true,
          savedPath: relativePath,
          partFileCleaned: true,
          verifiedFormat: localCheck.format,
          verifiedSha256: localCheck.sha256,
          sizeBytes: localCheck.sizeBytes,
          remoteCheckPayload: null,
          reason: "本地已保存完好原件并通过格式与 SHA-256 校验，已完整保留，未执行覆盖下载或重新生成。",
          nextAction: "可直接预览或复用该本地原件。",
        });
      }
    }

    if (!this.executablePath) {
      return this.finalizeRecoveryResult({
        ok: false,
        outcome: "download_failed",
        status: existingFileIsValid ? "preserved_existing" : "missing_local",
        statusLabel: FLOW_ASSET_RECOVERY_STATUS_LABELS_R19[existingFileIsValid ? "preserved_existing" : "missing_local"],
        assetKind,
        accountId,
        assetId,
        jobId,
        mediaId,
        requestKey,
        localRequestKeyIsNotRemoteDedupProof: true,
        regenerateCalls: 0,
        commandsExecuted: [],
        usedFakeCommand: false,
        imageDownloadUnsupportedHonest: assetKind === "image",
        preservedExistingFile: existingFileIsValid,
        savedPath: null,
        partFileCleaned: true,
        verifiedFormat: null,
        verifiedSha256: null,
        sizeBytes: null,
        remoteCheckPayload: null,
        reason: "尚未配置可用的 gflow-cli 可执行文件，未发起远端查询或补下载（零重新生成）。",
        nextAction: "请先完成 Flow 受管工具连接后，再按原 mediaId 执行补取。",
      });
    }

    const iso = buildIsolatedFlowEnv({ managedRootDir: this.managedRootDir, ensureDirs: true });
    const commandsExecuted: string[] = [];

    // 第一步：统一使用真实 gflow-cli 0.124.0 `data media <MEDIA_ID> --check --json`（绝不调用虚构 media status）
    const checkArgv = buildRealFlowDataMediaCheckArgv({ mediaId, profile });
    commandsExecuted.push(`gflow ${checkArgv.join(" ")}`);
    const checkRes = await this.executor.run({
      executablePath: this.executablePath,
      argv: checkArgv,
      cwd: iso.cleanCwd,
      env: iso.env,
      timeoutMs: this.timeoutMs,
    });
    const checkPayload = parseJsonObjectLenient(checkRes.stdout);

    if (isRemoteExpiredPayload(checkPayload, checkRes.stderr, checkRes.exitCode)) {
      this.updateAssetRecoveryState(assetId, "expired_remote", {
        remoteStatus: "expired",
      });
      return this.finalizeRecoveryResult({
        ok: false,
        outcome: "expired_remote",
        status: "expired_remote",
        statusLabel: FLOW_ASSET_RECOVERY_STATUS_LABELS_R19.expired_remote,
        assetKind,
        accountId,
        assetId,
        jobId,
        mediaId,
        requestKey,
        localRequestKeyIsNotRemoteDedupProof: true,
        regenerateCalls: 0,
        commandsExecuted,
        usedFakeCommand: false,
        imageDownloadUnsupportedHonest: assetKind === "image",
        preservedExistingFile: existingFileIsValid,
        savedPath: null,
        partFileCleaned: true,
        verifiedFormat: null,
        verifiedSha256: null,
        sizeBytes: null,
        remoteCheckPayload: checkPayload,
        reason: "远端媒体已过期，已完整保留批次内其他已成功文件且未覆盖任何完好原件，零重新生成。",
        nextAction: "如需新结果请由本人重新发起独立任务；切勿自动重新生成覆盖原记录。",
      });
    }

    if (checkRes.timedOut || isRemoteMissingPayload(checkPayload, checkRes.stderr, checkRes.exitCode)) {
      const status: FlowAssetRecoveryStatusR19 = existingFileIsValid
        ? "preserved_existing"
        : "missing_local";
      this.updateAssetRecoveryState(assetId, status, {
        remoteStatus: checkRes.timedOut ? "check_timeout" : "missing",
      });
      return this.finalizeRecoveryResult({
        ok: false,
        outcome: checkRes.timedOut ? "download_failed" : "missing_remote",
        status,
        statusLabel: FLOW_ASSET_RECOVERY_STATUS_LABELS_R19[status],
        assetKind,
        accountId,
        assetId,
        jobId,
        mediaId,
        requestKey,
        localRequestKeyIsNotRemoteDedupProof: true,
        regenerateCalls: 0,
        commandsExecuted,
        usedFakeCommand: false,
        imageDownloadUnsupportedHonest: assetKind === "image",
        preservedExistingFile: existingFileIsValid,
        savedPath: null,
        partFileCleaned: true,
        verifiedFormat: null,
        verifiedSha256: null,
        sizeBytes: null,
        remoteCheckPayload: checkPayload,
        reason: checkRes.timedOut
          ? "调用 data media --check 超时，已保留全部已成功既有文件，零重新生成。"
          : "远端未找到该 mediaId 对应媒体，已完整保留既有文件，零重新生成。",
        nextAction: "请稍后重试核对原编号，或前往 Flow 官网确认该记录。",
      });
    }

    // 边界 3：图片诚实处理——gflow-cli 0.124.0 的 `data download` 仅支持视频，绝不假装调用或重新生成！
    if (assetKind !== "video") {
      const remoteUrl =
        typeof checkPayload?.url === "string"
          ? checkPayload.url
          : typeof checkPayload?.download_url === "string"
            ? checkPayload.download_url
            : null;
      this.updateAssetRecoveryState(assetId, "image_download_unsupported", {
        remoteStatus: typeof checkPayload?.status === "string" ? checkPayload.status : "checked",
        remoteUrl,
      });
      return this.finalizeRecoveryResult({
        ok: false,
        outcome: "image_download_unsupported",
        status: "image_download_unsupported",
        statusLabel: FLOW_ASSET_RECOVERY_STATUS_LABELS_R19.image_download_unsupported,
        assetKind,
        accountId,
        assetId,
        jobId,
        mediaId,
        requestKey,
        localRequestKeyIsNotRemoteDedupProof: true,
        regenerateCalls: 0,
        commandsExecuted,
        usedFakeCommand: false,
        imageDownloadUnsupportedHonest: true,
        preservedExistingFile: existingFileIsValid,
        savedPath: null,
        partFileCleaned: true,
        verifiedFormat: null,
        verifiedSha256: null,
        sizeBytes: null,
        remoteCheckPayload: checkPayload,
        reason: `${FLOW_ASSETS_R19_IMAGE_DOWNLOAD_LIMITATION}（已完成 data media --check 状态核对，零重新生成。）`,
        nextAction:
          "请从本地已归档目录核验原图，或在 Flow 官网按原 mediaId 查看；系统绝不会假装调用仅支持视频的 data download 或重新生成图片。",
      });
    }

    // 第二步（仅视频）：创建临时目录，调用真实 `data download <MEDIA_ID> --out <DIR> --json`
    if (!finalFilePath) {
      return this.finalizeRecoveryResult({
        ok: false,
        outcome: "download_failed",
        status: "missing_local",
        statusLabel: FLOW_ASSET_RECOVERY_STATUS_LABELS_R19.missing_local,
        assetKind,
        accountId,
        assetId,
        jobId,
        mediaId,
        requestKey,
        localRequestKeyIsNotRemoteDedupProof: true,
        regenerateCalls: 0,
        commandsExecuted,
        usedFakeCommand: false,
        imageDownloadUnsupportedHonest: false,
        preservedExistingFile: false,
        savedPath: null,
        partFileCleaned: true,
        verifiedFormat: null,
        verifiedSha256: null,
        sizeBytes: null,
        remoteCheckPayload: checkPayload,
        reason: "目标保存路径越界或非法，已阻止写入（零重新生成）。",
        nextAction: "请使用安全的相对保存路径。",
      });
    }

    fs.mkdirSync(path.dirname(finalFilePath), { recursive: true });
    const tempOutDir = fs.mkdtempSync(path.join(os.tmpdir(), "aihub-flow-r19-dl-"));
    const partPath = `${finalFilePath}.${crypto.randomBytes(4).toString("hex")}.part`;
    let partFileCleaned = false;

    try {
      const downloadArgv = buildRealFlowDataDownloadArgv({
        mediaId,
        outDir: tempOutDir,
        assetKind: "video",
        profile,
      });
      commandsExecuted.push(`gflow ${downloadArgv.join(" ")}`);
      const dlRes = await this.executor.run({
        executablePath: this.executablePath,
        argv: downloadArgv,
        cwd: iso.cleanCwd,
        env: iso.env,
        timeoutMs: Math.max(this.timeoutMs, 15_000),
      });
      const dlPayload = parseJsonObjectLenient(dlRes.stdout);

      if (dlRes.timedOut || dlRes.exitCode !== 0) {
        const outcome: FlowAssetRecoveryOutcomeR19 = isRemoteExpiredPayload(
          dlPayload,
          dlRes.stderr,
          dlRes.exitCode,
        )
          ? "expired_remote"
          : "download_failed";
        const nextStatus: FlowAssetRecoveryStatusR19 =
          outcome === "expired_remote" ? "expired_remote" : "missing_local";
        this.updateAssetRecoveryState(assetId, nextStatus, {
          remoteStatus: outcome,
        });
        partFileCleaned = safeRemoveFile(partPath);
        return this.finalizeRecoveryResult({
          ok: false,
          outcome,
          status: nextStatus,
          statusLabel: FLOW_ASSET_RECOVERY_STATUS_LABELS_R19[nextStatus],
          assetKind,
          accountId,
          assetId,
          jobId,
          mediaId,
          requestKey,
          localRequestKeyIsNotRemoteDedupProof: true,
          regenerateCalls: 0,
          commandsExecuted,
          usedFakeCommand: false,
          imageDownloadUnsupportedHonest: false,
          preservedExistingFile: existingFileIsValid,
          savedPath: null,
          partFileCleaned,
          verifiedFormat: null,
          verifiedSha256: null,
          sizeBytes: null,
          remoteCheckPayload: checkPayload,
          reason: `data download 补下载未成功（退出码 ${dlRes.exitCode ?? "超时"}），已保留既有已成功文件且未覆盖任何文件，零重新生成。`,
          nextAction: "请稍后按原 mediaId 重试补下载，切勿重新生成。",
        });
      }

      const downloadedFile = findFirstDownloadedFile(tempOutDir, dlPayload);
      if (!downloadedFile) {
        this.updateAssetRecoveryState(assetId, "missing_local", {
          remoteStatus: "download_empty",
        });
        partFileCleaned = safeRemoveFile(partPath);
        return this.finalizeRecoveryResult({
          ok: false,
          outcome: "download_failed",
          status: "missing_local",
          statusLabel: FLOW_ASSET_RECOVERY_STATUS_LABELS_R19.missing_local,
          assetKind,
          accountId,
          assetId,
          jobId,
          mediaId,
          requestKey,
          localRequestKeyIsNotRemoteDedupProof: true,
          regenerateCalls: 0,
          commandsExecuted,
          usedFakeCommand: false,
          imageDownloadUnsupportedHonest: false,
          preservedExistingFile: existingFileIsValid,
          savedPath: null,
          partFileCleaned,
          verifiedFormat: null,
          verifiedSha256: null,
          sizeBytes: null,
          remoteCheckPayload: checkPayload,
          reason: "data download 返回成功但未在临时目录找到视频文件，已保留既有文件，零重新生成。",
          nextAction: "请核对原 mediaId 与远端状态。",
        });
      }

      // 先写入临时 .part 文件，再做魔数/容器格式与 SHA-256 完整性校验！
      const downloadedBytes = fs.readFileSync(downloadedFile);
      fs.writeFileSync(partPath, downloadedBytes);

      const videoInspect = inspectFlowVideoBytes(downloadedBytes, {
        expectedSizeBytes,
        expectedSha256,
      });

      if (!videoInspect.ok) {
        partFileCleaned = safeRemoveFile(partPath);
        this.updateAssetRecoveryState(assetId, "corrupted_local", {
          remoteStatus: "corrupt_download",
        });
        return this.finalizeRecoveryResult({
          ok: false,
          outcome: "corrupt_rejected",
          status: "corrupted_local",
          statusLabel: FLOW_ASSET_RECOVERY_STATUS_LABELS_R19.corrupted_local,
          assetKind,
          accountId,
          assetId,
          jobId,
          mediaId,
          requestKey,
          localRequestKeyIsNotRemoteDedupProof: true,
          regenerateCalls: 0,
          commandsExecuted,
          usedFakeCommand: false,
          imageDownloadUnsupportedHonest: false,
          preservedExistingFile: existingFileIsValid,
          savedPath: null,
          partFileCleaned,
          verifiedFormat: videoInspect.format,
          verifiedSha256: videoInspect.sha256,
          sizeBytes: videoInspect.sizeBytes,
          remoteCheckPayload: checkPayload,
          reason: `临时 .part 文件未通过视频容器/SHA-256 校验（${videoInspect.issues.join("；") || videoInspect.summary}），已清理临时文件并完整保留既有已成功文件，未执行覆盖，零重新生成。`,
          nextAction: "请稍后再次按原 mediaId 补下载并复核远端完整性。",
        });
      }

      // 二次确认：若最终目标此刻已存在且校验完好，绝不覆盖！
      if (fs.existsSync(finalFilePath)) {
        const recheckExisting = this.verifyLocalAssetFile({
          filePath: finalFilePath,
          assetKind: "video",
          expectedSizeBytes,
          expectedSha256,
        });
        if (recheckExisting.valid) {
          partFileCleaned = safeRemoveFile(partPath);
          this.updateAssetRecoveryState(assetId, "preserved_existing", {
            relativePath,
            expectedSha256: recheckExisting.sha256,
            expectedSizeBytes: recheckExisting.sizeBytes,
          });
          return this.finalizeRecoveryResult({
            ok: true,
            outcome: "preserved_existing",
            status: "preserved_existing",
            statusLabel: FLOW_ASSET_RECOVERY_STATUS_LABELS_R19.preserved_existing,
            assetKind,
            accountId,
            assetId,
            jobId,
            mediaId,
            requestKey,
            localRequestKeyIsNotRemoteDedupProof: true,
            regenerateCalls: 0,
            commandsExecuted,
            usedFakeCommand: false,
            imageDownloadUnsupportedHonest: false,
            preservedExistingFile: true,
            savedPath: relativePath,
            partFileCleaned,
            verifiedFormat: recheckExisting.format,
            verifiedSha256: recheckExisting.sha256,
            sizeBytes: recheckExisting.sizeBytes,
            remoteCheckPayload: checkPayload,
            reason: "目标路径已存在完好视频原件，已放弃覆盖并清理临时 .part 文件，零重新生成。",
            nextAction: "可直接使用已保留的完好视频原件。",
          });
        }
      }

      // 校验通过后原子移动 .part -> 正式目标路径
      fs.renameSync(partPath, finalFilePath);
      partFileCleaned = true;

      this.updateAssetRecoveryState(assetId, "redownload_recovered", {
        relativePath,
        remoteStatus: "recovered",
        expectedSha256: videoInspect.sha256,
        expectedSizeBytes: videoInspect.sizeBytes,
      });

      return this.finalizeRecoveryResult({
        ok: true,
        outcome: "recovered",
        status: "redownload_recovered",
        statusLabel: FLOW_ASSET_RECOVERY_STATUS_LABELS_R19.redownload_recovered,
        assetKind,
        accountId,
        assetId,
        jobId,
        mediaId,
        requestKey,
        localRequestKeyIsNotRemoteDedupProof: true,
        regenerateCalls: 0,
        commandsExecuted,
        usedFakeCommand: false,
        imageDownloadUnsupportedHonest: false,
        preservedExistingFile: false,
        savedPath: relativePath,
        partFileCleaned,
        verifiedFormat: videoInspect.format,
        verifiedSha256: videoInspect.sha256,
        sizeBytes: videoInspect.sizeBytes,
        remoteCheckPayload: checkPayload,
        reason: `已按原 mediaId（${mediaId}）通过临时 .part 文件校验（${videoInspect.format.toUpperCase()} / SHA-256 ${videoInspect.shortSha256}）并原子恢复保存，零重新生成。`,
        nextAction: "视频已恢复完好，可直接预览、复用或交付。",
      });
    } finally {
      if (!partFileCleaned) {
        safeRemoveFile(partPath);
      }
      safeRemoveDir(tempOutDir);
    }
  }

  getSummary(accountId: string): FlowAssetsRecoverySummary {
    const safeAccount = assertSafeAccountId(accountId);
    const assets = this.listAssetsByAccount(safeAccount, { limit: 100 });
    const characters = this.listReusableCharactersByAccount(safeAccount);
    const totalImages = assets.filter((a) => a.assetKind === "image").length;
    const totalVideos = assets.filter((a) => a.assetKind === "video").length;
    const savedCount = assets.filter(
      (a) =>
        a.recoveryStatus === "saved_verified" ||
        a.recoveryStatus === "redownload_recovered" ||
        a.recoveryStatus === "preserved_existing",
    ).length;
    const pendingReconcileCount = assets.filter(
      (a) => a.recoveryStatus === "pending_reconcile",
    ).length;
    const imageDownloadUnsupportedCount = assets.filter(
      (a) => a.recoveryStatus === "image_download_unsupported",
    ).length;

    return {
      accountId: safeAccount,
      totalImages,
      totalVideos,
      totalCharacters: characters.length,
      savedCount,
      pendingReconcileCount,
      imageDownloadUnsupportedCount,
      imageDownloadUnsupportedNotice: FLOW_ASSETS_R19_IMAGE_DOWNLOAD_LIMITATION,
      localRequestKeyHonestyNotice: FLOW_ASSETS_R19_REQUEST_KEY_HONESTY,
      localRequestKeyIsNotRemoteDedupProof: true,
      zeroRegenerationPolicy: true,
      cliContractVersion: FLOW_ASSETS_R19_CLI_VERSION,
      assets,
      characters,
      lastRecoveryResult:
        this.lastRecoveryResult && this.lastRecoveryResult.accountId === safeAccount
          ? this.lastRecoveryResult
          : null,
    };
  }
}
