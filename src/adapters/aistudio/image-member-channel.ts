import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  AI_STUDIO_IMAGE_CHANNEL_ISOLATION_BADGE,
  AI_STUDIO_IMAGE_MEMBER_TURN_STATE_LABELS,
  AI_STUDIO_IMAGE_ORIGIN_LABELS,
  HUB_ERROR_CODES,
  HubError,
  SUBMISSION_PHASE_LABELS,
  detectSensitivePatterns,
  sanitizeAccountAlias,
  sanitizeDisplayText,
  sanitizeMultilineText,
  validateProjectId,
  type AiStudioAttachmentManifestItem,
  type AiStudioBillingState,
  type AiStudioImageAspectRatio,
  type AiStudioImageExecutionOrigin,
  type AiStudioImageLineageChain,
  type AiStudioImageLineageNode,
  type AiStudioImageMemberChannelStatus,
  type AiStudioImageMemberTurnState,
  type AiStudioImageMemberTurnView,
  type AiStudioImageModelId,
  type AiStudioImageModelUsageRecord,
  type AiStudioImageProviderLock,
  type AiStudioImageReconcileResult,
  type AiStudioImageVersionView,
  type SubmissionPhase,
} from "../../shared/index.js";
import type { HubDatabase } from "../../storage/index.js";
import {
  acquireOrDeduplicateSubmissionInTx,
  assertEligibleForUnsubmittedRetry,
  ensureSubmissionGuardSchema,
  recordPreSubmitCommitmentInTx,
  transitionSubmissionLifecycleInTx,
} from "../../worker/submission-guard.js";
import { inspectFlowImageBytes } from "../flow/image-inspector.js";
import { inspectLocalAttachments } from "./attachments.js";
import {
  AI_STUDIO_MEMBER_STATE_LABELS,
  type AiStudioMemberConnector,
} from "./member-connector.js";
import {
  AI_STUDIO_IMAGE_MODEL_SPECS,
  ensureAiStudioImageSchema,
  normalizeAspectRatio,
  normalizeImageCount,
  normalizeImageModelId,
  validateImageChainId,
  validateImageVersionId,
  type AiStudioNanoBananaStudio,
} from "./nano-banana-studio.js";
import type { PerUserIpcClient } from "./native-messaging-protocol.js";
import { assertNoSensitiveLeakage } from "./sanitizer.js";
import type { AiStudioStore } from "./store.js";

// ============================================================
// R22 (#70): AI Studio 生图改图（会员渠道隔离 · 谱系留版本 · R06 防重对账）
//
// 核心不变量：
// 1. 严格受 R04/R20 门禁约束：默认生产环境保持 r04_blocked，零假发送、零 Flow 混用、零付费 API 回退。
// 2. 渠道锁定 platform="aistudio", channelLocked="aistudio_web", flowCrossChargeCount=0。
// 3. v0 -> v1 -> v2 连续改图原子写盘（flag:"wx"），永不覆盖原件或历史版本；校验 PNG/JPEG/WebP 魔数 + 尺寸 + SHA-256。
// 4. 失败 / 取消 / 切换账号时 100% 完整保留全部前序版本与原图文件。
// 5. outcome_unknown 复用 R06 SubmissionGuardLedger，仅允许按原 remoteSessionRef 查原任务，绝不盲目重投。
// ============================================================

export const AI_STUDIO_IMAGE_MEMBER_TICKET_ID = "R22-issue-70" as const;

const CHANNEL_LOCKED: AiStudioImageProviderLock = "aistudio_web";
const PLATFORM_ID = "aistudio" as const;
const MAX_PROMPT_CHARS = 4_000;
const MAX_IMAGE_BYTES = 16 * 1024 * 1024;
const ALLOWED_REF_EXTENSIONS = new Set<string>([".png", ".jpg", ".jpeg", ".webp"]);
const ALLOWED_REF_MIMES = new Set<string>(["image/png", "image/jpeg", "image/webp"]);
const EXT_BY_FORMAT: Readonly<Record<"png" | "jpeg" | "webp", string>> = {
  png: ".png",
  jpeg: ".jpg",
  webp: ".webp",
};

const PROHIBITED_IMAGE_CHANNELS = new Set<string>([
  "flow",
  "gflow",
  "flow_web",
  "flow_image",
  "flow_nano_banana",
  "google_flow",
  "developer_api",
  "gemini_api",
  "api_key",
  "paid_api",
  "loopback_http_bridge",
  "local_mock_chromium",
  "manual_copy_paste",
  "manual_web_handoff",
  "test_double",
]);

const initializedMemberImageDbs = new WeakSet<DatabaseSync>();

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
  channel_kind: "ai_studio_web";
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

interface MemberImageTurnRow {
  turn_id: string;
  project_id: string;
  job_id: string;
  step_id: string;
  request_key: string;
  operation: "generate" | "edit";
  chain_id: string;
  parent_version_id: string | null;
  version_id: string | null;
  model_id: AiStudioImageModelId;
  prompt: string;
  aspect_ratio: AiStudioImageAspectRatio;
  count: number;
  reference_inputs_json: string;
  account_alias: string;
  remote_session_ref: string | null;
  remote_task_ref: string | null;
  submission_phase: SubmissionPhase;
  status: AiStudioImageMemberTurnState;
  platform: "aistudio";
  channel_locked: AiStudioImageProviderLock;
  flow_cross_charge_count: number;
  error_code: string | null;
  error_message: string | null;
  evidence_summary: string;
  created_at: string;
  updated_at: string;
}

interface ModelUsageAggRow {
  model_id: AiStudioImageModelId;
  verified_count: number;
  last_used_at: string | null;
}

/**
 * 幂等初始化 R22 专用表（绝不修改 src/storage/migrations.ts）。
 */
export function ensureAiStudioImageMemberSchema(db: DatabaseSync): void {
  if (initializedMemberImageDbs.has(db)) {
    return;
  }
  ensureAiStudioImageSchema(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS aistudio_image_member_turns (
      turn_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      job_id TEXT NOT NULL,
      step_id TEXT NOT NULL,
      request_key TEXT NOT NULL,
      operation TEXT NOT NULL CHECK(operation IN ('generate', 'edit')),
      chain_id TEXT NOT NULL,
      parent_version_id TEXT NULL,
      version_id TEXT NULL,
      model_id TEXT NOT NULL,
      prompt TEXT NOT NULL,
      aspect_ratio TEXT NOT NULL,
      count INTEGER NOT NULL DEFAULT 1,
      reference_inputs_json TEXT NOT NULL DEFAULT '[]',
      account_alias TEXT NOT NULL,
      remote_session_ref TEXT NULL,
      remote_task_ref TEXT NULL,
      submission_phase TEXT NOT NULL DEFAULT 'unsubmitted'
        CHECK(submission_phase IN ('unsubmitted', 'outcome_unknown', 'accepted', 'saved', 'pending_settlement')),
      status TEXT NOT NULL DEFAULT 'unsubmitted'
        CHECK(status IN ('unsubmitted', 'outcome_unknown', 'accepted', 'saved', 'failed', 'cancelled')),
      platform TEXT NOT NULL DEFAULT 'aistudio',
      channel_locked TEXT NOT NULL DEFAULT 'aistudio_web',
      flow_cross_charge_count INTEGER NOT NULL DEFAULT 0,
      error_code TEXT NULL,
      error_message TEXT NULL,
      evidence_summary TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_aistudio_img_turns_proj_req
      ON aistudio_image_member_turns (project_id, request_key);

    CREATE INDEX IF NOT EXISTS idx_aistudio_img_turns_chain
      ON aistudio_image_member_turns (project_id, chain_id, created_at DESC);

    CREATE INDEX IF NOT EXISTS idx_aistudio_img_turns_phase
      ON aistudio_image_member_turns (project_id, submission_phase);

    CREATE TABLE IF NOT EXISTS aistudio_image_model_usage (
      usage_id TEXT PRIMARY KEY,
      turn_id TEXT NOT NULL UNIQUE,
      project_id TEXT NOT NULL,
      version_id TEXT NOT NULL,
      chain_id TEXT NOT NULL,
      model_id TEXT NOT NULL,
      account_alias TEXT NOT NULL,
      platform TEXT NOT NULL DEFAULT 'aistudio',
      channel_locked TEXT NOT NULL DEFAULT 'aistudio_web',
      flow_cross_charge_count INTEGER NOT NULL DEFAULT 0,
      count INTEGER NOT NULL DEFAULT 1,
      sha256 TEXT NOT NULL,
      recorded_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_aistudio_img_usage_project_model
      ON aistudio_image_model_usage (project_id, model_id, recorded_at DESC);
  `);
  initializedMemberImageDbs.add(db);
}

/**
 * 强校验独占 AI Studio 网页渠道，硬性拦截 Flow 同名 Nano Banana 或开发者付费 API。
 */
export function assertExclusiveAiStudioImageChannel(
  rawChannel?: string | null,
): AiStudioImageProviderLock {
  if (rawChannel === undefined || rawChannel === null || rawChannel.trim() === "") {
    return CHANNEL_LOCKED;
  }
  const normalized = rawChannel.trim().toLowerCase();
  if (
    normalized === "aistudio_web" ||
    normalized === "ai_studio_web" ||
    normalized === "native_messaging_ipc"
  ) {
    return CHANNEL_LOCKED;
  }
  if (PROHIBITED_IMAGE_CHANNELS.has(normalized) || normalized.includes("flow") || normalized.includes("api")) {
    throw new HubError({
      code: HUB_ERROR_CODES.POLICY_CONFLICT,
      message: `已硬性拒绝跨渠道请求「${sanitizeDisplayText(rawChannel, 48)}」：本工具锁定 platform="aistudio" / channelLocked="aistudio_web"，严禁混用 Flow 同名 Nano Banana、开发者付费 API 或回环测试桥（flowCrossChargeCount=0）。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请移除 Flow 或付费 API 渠道参数，仅使用 AI Studio 会员独立渠道。",
    });
  }
  throw new HubError({
    code: HUB_ERROR_CODES.POLICY_CONFLICT,
    message: `不支持的图像渠道「${sanitizeDisplayText(rawChannel, 48)}」，仅允许 AI Studio 独立渠道（aistudio_web）。`,
    retryable: false,
    possibleCharge: false,
    nextAction: "请使用 aistudio_web 渠道执行 AI Studio 生图改图。",
  });
}

function runRawTransaction<T>(conn: DatabaseSync, fn: () => T): T {
  conn.exec("BEGIN IMMEDIATE");
  try {
    const out = fn();
    conn.exec("COMMIT");
    return out;
  } catch (err) {
    try {
      conn.exec("ROLLBACK");
    } catch {
      // ignore rollback failure
    }
    throw err;
  }
}

function computeSha256(bytes: Uint8Array): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function decodeBase64Strict(raw: string): Uint8Array {
  const payload = raw.trim().replace(/^data:[^;,]+;base64,/i, "");
  if (!payload || !/^[A-Za-z0-9+/=\r\n]+$/.test(payload)) {
    throw new HubError({
      code: HUB_ERROR_CODES.HANDOFF_VALIDATION_FAILED,
      message: "会员 IPC 返回的图片 Base64 编码无效，已拒绝保存或覆盖。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请按原会话重新核对产物数据。",
    });
  }
  const buf = Buffer.from(payload, "base64");
  if (buf.byteLength === 0 || buf.byteLength > MAX_IMAGE_BYTES) {
    throw new HubError({
      code: HUB_ERROR_CODES.HANDOFF_VALIDATION_FAILED,
      message: `图片字节长度异常（${buf.byteLength} B），允许范围 1 B–16 MiB。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请核对远端原图是否完整。",
    });
  }
  return new Uint8Array(buf);
}

function sanitizePrompt(rawPrompt: string): string {
  const cleaned = sanitizeMultilineText(rawPrompt, MAX_PROMPT_CHARS);
  if (!cleaned) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "生图或改图提示词不能为空。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请输入画面描述或编辑指令。",
    });
  }
  if (detectSensitivePatterns(cleaned).length > 0) {
    throw new HubError({
      code: HUB_ERROR_CODES.SENSITIVE_ATTACHMENT_BLOCKED,
      message: "提示词疑似包含敏感凭据，已阻止提交。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请移除密钥、Token 或 Cookie 后重试。",
    });
  }
  return cleaned;
}

function validateReferences(
  modelId: AiStudioImageModelId,
  rawPaths?: readonly string[],
): AiStudioAttachmentManifestItem[] {
  if (!rawPaths || rawPaths.length === 0) return [];
  const cleaned = rawPaths.map((p) => p.trim()).filter(Boolean);
  if (cleaned.length === 0) return [];
  const spec = AI_STUDIO_IMAGE_MODEL_SPECS[modelId];
  if (cleaned.length > spec.maxReferenceImages) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: `${spec.displayName} 最多支持 ${spec.maxReferenceImages} 张参考图（当前 ${cleaned.length} 张）。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请精简参考图或切换 Nano Banana Pro。",
    });
  }
  const manifest = inspectLocalAttachments(cleaned);
  for (const att of manifest) {
    if (
      !ALLOWED_REF_EXTENSIONS.has(att.extension.toLowerCase()) ||
      !ALLOWED_REF_MIMES.has(att.mimeType.toLowerCase())
    ) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: `参考图仅支持 PNG / JPEG / WebP（检测到 ${att.fileName}）。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请仅添加 PNG、JPEG 或 WebP 格式参考图。",
      });
    }
  }
  return manifest;
}

function mapVersionRow(row: ImageVersionRow): AiStudioImageVersionView {
  let referenceInputs: AiStudioAttachmentManifestItem[] = [];
  try {
    referenceInputs = JSON.parse(row.reference_inputs_json) as AiStudioAttachmentManifestItem[];
  } catch {
    referenceInputs = [];
  }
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
    channelKind: "ai_studio_web",
    providerLocked: CHANNEL_LOCKED,
    flowFallbackCount: 0,
    paidApiFallbackCount: 0,
    executionOrigin: row.execution_origin,
    executionOriginLabel: AI_STUDIO_IMAGE_ORIGIN_LABELS[row.execution_origin] ?? row.execution_origin,
    accountAlias: row.account_alias,
    billingState: row.billing_state,
    billingStateLabel:
      row.billing_state === "free_tier_verified"
        ? "已核实非付费网页额度"
        : row.billing_state === "paid_key_detected"
          ? "检测到付费 API Key（已阻断）"
          : "计费状态待核实",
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

function mapTurnRow(row: MemberImageTurnRow): AiStudioImageMemberTurnView {
  return {
    turnId: row.turn_id,
    projectId: row.project_id,
    jobId: row.job_id,
    stepId: row.step_id,
    requestKey: row.request_key,
    operation: row.operation,
    chainId: row.chain_id,
    parentVersionId: row.parent_version_id,
    versionId: row.version_id,
    modelId: row.model_id,
    accountAlias: row.account_alias,
    remoteSessionRef: row.remote_session_ref,
    remoteTaskRef: row.remote_task_ref,
    submissionPhase: row.submission_phase,
    submissionPhaseLabel: SUBMISSION_PHASE_LABELS[row.submission_phase],
    status: row.status,
    statusLabel: AI_STUDIO_IMAGE_MEMBER_TURN_STATE_LABELS[row.status],
    platform: PLATFORM_ID,
    channelLocked: CHANNEL_LOCKED,
    flowCrossChargeCount: 0,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    evidenceSummary: row.evidence_summary,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface AiStudioImageMemberChannelOptions {
  store: AiStudioStore;
  memberConnector: AiStudioMemberConnector;
  nanoBananaStudio: AiStudioNanoBananaStudio;
  /** 可选传入 HubDatabase 以将 R06 生命周期写入统一主账本；省略时在 store SQLite 上幂等建表。 */
  guardDb?: HubDatabase | null;
  /** 隔离协议测试时注入的本机命名管道/UDS IPC 客户端（零 TCP / 零 HTTP）。 */
  ipcClient?: PerUserIpcClient | null;
  clock?: () => Date;
}

export interface SubmitMemberImageTurnInput {
  projectId: string;
  operation: "generate" | "edit";
  prompt: string;
  modelId?: string;
  aspectRatio?: string;
  count?: number;
  referencePaths?: readonly string[];
  parentVersionId?: string;
  expectedAccountAlias?: string;
  requestKey?: string;
  executionChannel?: string;
  verifyAspectRatio?: boolean;
}

export interface SubmitMemberImageTurnResult {
  ok: boolean;
  deduplicated: boolean;
  blockedByGate: boolean;
  outcome: "saved" | "outcome_unknown" | "failed" | "cancelled" | "blocked";
  turn: AiStudioImageMemberTurnView | null;
  version: AiStudioImageVersionView | null;
  parentVersion: AiStudioImageVersionView | null;
  originalUntouchedVerified: boolean;
  platform: "aistudio";
  channelLocked: AiStudioImageProviderLock;
  flowCrossChargeCount: 0;
  flowFallbackCount: 0;
  paidApiFallbackCount: 0;
  errorCode: string | null;
  message: string;
}

export interface ReconcileMemberImageTurnInput {
  projectId: string;
  turnId?: string;
  requestKey?: string;
  remoteSessionRef?: string;
  versionId?: string;
}

/**
 * R22 (#70) AI Studio Nano Banana 会员渠道图像引擎。
 * 与 R04/R20 门禁、R06 SubmissionGuardLedger 及 V20 aistudio_image_versions 表严格协同。
 */
export class AiStudioImageMemberChannel {
  private readonly store: AiStudioStore;
  private readonly storeDb: DatabaseSync;
  private readonly guardDb: HubDatabase | null;
  private readonly memberConnector: AiStudioMemberConnector;
  private readonly nanoBananaStudio: AiStudioNanoBananaStudio;
  private ipcClient: PerUserIpcClient | null;
  private readonly clock: () => Date;

  constructor(options: AiStudioImageMemberChannelOptions) {
    this.store = options.store;
    this.storeDb = options.store.getDatabase();
    this.guardDb = options.guardDb ?? null;
    this.memberConnector = options.memberConnector;
    this.nanoBananaStudio = options.nanoBananaStudio;
    this.ipcClient = options.ipcClient ?? null;
    this.clock = options.clock ?? (() => new Date());

    if (this.ipcClient && this.ipcClient.isTcpOrHttp !== false) {
      throw new Error("R22 会员图像 IPC 客户端严禁使用 TCP 或 HTTP 协议。");
    }

    ensureAiStudioImageMemberSchema(this.storeDb);
    ensureSubmissionGuardSchema(this.getGuardConnection());
  }

  private getGuardConnection(): DatabaseSync {
    return this.guardDb ? this.guardDb.getConnection() : this.storeDb;
  }

  private runInGuardTx<T>(fn: (conn: DatabaseSync) => T): T {
    if (this.guardDb) {
      return this.guardDb.runInTransaction(fn);
    }
    return runRawTransaction(this.storeDb, () => fn(this.storeDb));
  }

  setIpcClient(client: PerUserIpcClient | null): void {
    if (client && client.isTcpOrHttp !== false) {
      throw new Error("R22 会员图像 IPC 客户端严禁使用 TCP 或 HTTP 协议。");
    }
    this.ipcClient = client;
  }

  private resolveArtifactDiskPath(projectId: string, fileName: string): string {
    const safeProject = validateProjectId(projectId);
    const safeName = path.basename(fileName);
    if (!safeName || safeName !== fileName || safeName.includes("..")) {
      throw new HubError({
        code: HUB_ERROR_CODES.PATH_FORBIDDEN,
        message: "检测到非法图片文件路径。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请使用系统生成的版本文件。",
      });
    }
    const baseDir = path.resolve(this.nanoBananaStudio.getArtifactDir(), safeProject);
    const resolved = path.resolve(baseDir, safeName);
    if (!resolved.startsWith(baseDir + path.sep)) {
      throw new HubError({
        code: HUB_ERROR_CODES.PATH_FORBIDDEN,
        message: "图片文件路径超出受管目录。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请勿篡改版本存储路径。",
      });
    }
    return resolved;
  }

  private verifyChainFilesUntouched(projectId: string, chainId: string): boolean {
    const rows = this.storeDb
      .prepare(
        `SELECT version_id, revision_index, file_name, artifact_path, sha256
         FROM aistudio_image_versions
         WHERE project_id = ? AND chain_id = ? AND is_verified_real = 1
         ORDER BY revision_index ASC`,
      )
      .all(projectId, chainId) as Array<{
      version_id: string;
      revision_index: number;
      file_name: string | null;
      artifact_path: string | null;
      sha256: string | null;
    }>;

    for (const r of rows) {
      if (!r.sha256) continue;
      const diskName = r.file_name ?? (r.artifact_path ? path.basename(r.artifact_path) : null);
      if (!diskName) continue;
      const fullPath = this.resolveArtifactDiskPath(projectId, diskName);
      if (!fs.existsSync(fullPath)) {
        throw new HubError({
          code: HUB_ERROR_CODES.HANDOFF_VALIDATION_FAILED,
          message: `历史版本 v${r.revision_index} 原图文件缺失，无法证实前序版本完整。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请勿删除或移动受管图片目录中的历史原图。",
        });
      }
      const actualSha = computeSha256(new Uint8Array(fs.readFileSync(fullPath)));
      if (actualSha !== r.sha256) {
        throw new HubError({
          code: HUB_ERROR_CODES.HANDOFF_VALIDATION_FAILED,
          message: `历史版本 v${r.revision_index} SHA-256 发生变化，已拒绝覆盖或伪造谱系。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请核查原图文件是否被外部篡改。",
        });
      }
    }
    return true;
  }

  private writeArtifactAtomicallyNoOverwrite(params: {
    projectId: string;
    chainId: string;
    revisionIndex: number;
    versionId: string;
    format: "png" | "jpeg" | "webp";
    bytes: Uint8Array;
    expectedSha256: string;
  }): { artifactPath: string; fileName: string } {
    const projectDir = path.join(this.nanoBananaStudio.getArtifactDir(), params.projectId);
    fs.mkdirSync(projectDir, { recursive: true });
    const fileName = `${params.chainId}_v${params.revisionIndex}_${params.versionId}${EXT_BY_FORMAT[params.format]}`;
    const targetPath = path.join(projectDir, fileName);

    if (fs.existsSync(targetPath)) {
      throw new HubError({
        code: HUB_ERROR_CODES.IDEMPOTENCY_CONFLICT,
        message: `版本文件已存在（${fileName}），严禁覆盖原件或历史版本。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请生成新版本编号，完整保留历史原件。",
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

    const writtenSha = computeSha256(new Uint8Array(fs.readFileSync(targetPath)));
    if (writtenSha !== params.expectedSha256) {
      throw new HubError({
        code: HUB_ERROR_CODES.INTERNAL_ERROR,
        message: "落盘文件 SHA-256 校验失败，已中止标记为已保存。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请检查本地磁盘状态后按原会话核对。",
      });
    }

    return {
      artifactPath: `aistudio-images/${params.projectId}/${fileName}`,
      fileName,
    };
  }

  private validateAndInspectRealImage(
    bytes: Uint8Array,
    options: { expectedAspectRatio?: AiStudioImageAspectRatio | null; verifyAspectRatio?: boolean },
  ) {
    if (bytes.byteLength > MAX_IMAGE_BYTES) {
      throw new HubError({
        code: HUB_ERROR_CODES.HANDOFF_VALIDATION_FAILED,
        message: `图片字节超出上限（16 MiB）：${bytes.byteLength} B。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请核对原图文件大小。",
      });
    }
    // Pure container magic/dimension/CRC/SHA-256 verification ONLY (zero Flow invocation or billing!)
    const inspection = inspectFlowImageBytes(bytes, {
      expectedAspectRatio: options.verifyAspectRatio ? options.expectedAspectRatio : null,
      aspectTolerance: 0.08,
    });
    const isAllowed =
      inspection.format === "png" ||
      inspection.format === "jpeg" ||
      inspection.format === "webp";
    if (!inspection.ok || !inspection.decodable || !isAllowed) {
      throw new HubError({
        code: HUB_ERROR_CODES.HANDOFF_VALIDATION_FAILED,
        message: `真实图片校验未通过：${inspection.issues.join("；") || inspection.summary}`,
        retryable: false,
        possibleCharge: false,
        nextAction: "仅保存真实可解码的 PNG / JPEG / WebP 原图。",
      });
    }
    return {
      ...inspection,
      format: inspection.format as "png" | "jpeg" | "webp",
    };
  }

  private loadVersionRow(projectId: string, versionId: string): ImageVersionRow | null {
    const row = this.storeDb
      .prepare(`SELECT * FROM aistudio_image_versions WHERE project_id = ? AND version_id = ?`)
      .get(projectId, versionId) as ImageVersionRow | undefined;
    return row ?? null;
  }

  private loadTurnRow(projectId: string, turnId: string): MemberImageTurnRow | null {
    const row = this.storeDb
      .prepare(`SELECT * FROM aistudio_image_member_turns WHERE project_id = ? AND turn_id = ?`)
      .get(projectId, turnId) as MemberImageTurnRow | undefined;
    return row ?? null;
  }

  private nextRevisionIndex(projectId: string, chainId: string): number {
    const row = this.storeDb
      .prepare(
        `SELECT COALESCE(MAX(revision_index), -1) AS max_rev
         FROM aistudio_image_versions
         WHERE project_id = ? AND chain_id = ?`,
      )
      .get(projectId, chainId) as { max_rev: number } | undefined;
    return Number(row?.max_rev ?? -1) + 1;
  }

  private persistVerifiedVersionAndUsage(params: {
    turn: MemberImageTurnRow;
    bytes: Uint8Array;
    originalSha256: string | null;
    verifyAspectRatio: boolean;
    nowIso: string;
    remoteSessionRef: string | null;
    remoteTaskRef: string | null;
    evidenceSummary: string;
  }): { version: AiStudioImageVersionView; updatedTurn: MemberImageTurnRow } {
    const inspected = this.validateAndInspectRealImage(params.bytes, {
      expectedAspectRatio: params.turn.aspect_ratio,
      verifyAspectRatio: params.verifyAspectRatio,
    });

    const versionId =
      params.turn.version_id && /^imgv_[a-f0-9]{12}$/.test(params.turn.version_id)
        ? params.turn.version_id
        : `imgv_${crypto.randomBytes(6).toString("hex")}`;
    const revisionIndex = this.nextRevisionIndex(params.turn.project_id, params.turn.chain_id);
    const { artifactPath, fileName } = this.writeArtifactAtomicallyNoOverwrite({
      projectId: params.turn.project_id,
      chainId: params.turn.chain_id,
      revisionIndex,
      versionId,
      format: inspected.format,
      bytes: params.bytes,
      expectedSha256: inspected.sha256,
    });
    const originalSha = params.originalSha256 ?? inspected.sha256;

    runRawTransaction(this.storeDb, () => {
      this.storeDb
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
            'ai_studio_web', 'generated_controlled', ?, 'free_tier_verified',
            ?, ?, ?, ?, ?,
            ?, ?, ?, ?, 1, 1,
            NULL, NULL, ?
          )`,
        )
        .run(
          versionId,
          params.turn.project_id,
          params.turn.chain_id,
          params.turn.parent_version_id,
          revisionIndex,
          params.turn.model_id,
          params.turn.prompt,
          params.turn.aspect_ratio,
          params.turn.count,
          params.turn.reference_inputs_json,
          params.turn.account_alias,
          originalSha,
          artifactPath,
          fileName,
          inspected.sha256,
          inspected.mimeType,
          inspected.format,
          inspected.width,
          inspected.height,
          inspected.sizeBytes,
          params.nowIso,
        );

      this.storeDb
        .prepare(
          `UPDATE aistudio_image_versions
           SET is_selected = CASE WHEN version_id = ? THEN 1 ELSE 0 END
           WHERE project_id = ? AND chain_id = ?`,
        )
        .run(versionId, params.turn.project_id, params.turn.chain_id);

      // Idempotent per-model usage ledger strictly locked to AI Studio (zero Flow cross-charge!)
      this.storeDb
        .prepare(
          `INSERT OR IGNORE INTO aistudio_image_model_usage (
            usage_id, turn_id, project_id, version_id, chain_id,
            model_id, account_alias, platform, channel_locked,
            flow_cross_charge_count, count, sha256, recorded_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'aistudio', 'aistudio_web', 0, ?, ?, ?)`,
        )
        .run(
          `imgu_${crypto.randomBytes(6).toString("hex")}`,
          params.turn.turn_id,
          params.turn.project_id,
          versionId,
          params.turn.chain_id,
          params.turn.model_id,
          params.turn.account_alias,
          params.turn.count,
          inspected.sha256,
          params.nowIso,
        );

      this.storeDb
        .prepare(
          `UPDATE aistudio_image_member_turns
           SET version_id = ?,
               remote_session_ref = COALESCE(?, remote_session_ref),
               remote_task_ref = COALESCE(?, remote_task_ref),
               submission_phase = 'saved',
               status = 'saved',
               error_code = NULL,
               error_message = NULL,
               evidence_summary = ?,
               updated_at = ?
           WHERE project_id = ? AND turn_id = ?`,
        )
        .run(
          versionId,
          params.remoteSessionRef,
          params.remoteTaskRef,
          sanitizeDisplayText(params.evidenceSummary, 240),
          params.nowIso,
          params.turn.project_id,
          params.turn.turn_id,
        );
    });

    this.runInGuardTx((conn) => {
      transitionSubmissionLifecycleInTx(conn, {
        jobId: params.turn.job_id,
        stepId: params.turn.step_id,
        attemptId: params.turn.turn_id,
        submissionPhase: "saved",
        resourceState: "none",
        remoteRef: params.remoteTaskRef ?? params.remoteSessionRef,
        evidenceSummary: params.evidenceSummary,
        updatedAt: params.nowIso,
      });
    });

    const versionRow = this.loadVersionRow(params.turn.project_id, versionId)!;
    const updatedTurn = this.loadTurnRow(params.turn.project_id, params.turn.turn_id)!;
    return {
      version: mapVersionRow(versionRow),
      updatedTurn,
    };
  }

  private markTurnOutcome(params: {
    turn: MemberImageTurnRow;
    submissionPhase: SubmissionPhase;
    status: AiStudioImageMemberTurnState;
    errorCode: string | null;
    errorMessage: string | null;
    remoteSessionRef?: string | null;
    remoteTaskRef?: string | null;
    evidenceSummary: string;
    nowIso: string;
  }): MemberImageTurnRow {
    this.storeDb
      .prepare(
        `UPDATE aistudio_image_member_turns
         SET remote_session_ref = COALESCE(?, remote_session_ref),
             remote_task_ref = COALESCE(?, remote_task_ref),
             submission_phase = ?,
             status = ?,
             error_code = ?,
             error_message = ?,
             evidence_summary = ?,
             updated_at = ?
         WHERE project_id = ? AND turn_id = ?`,
      )
      .run(
        params.remoteSessionRef ?? null,
        params.remoteTaskRef ?? null,
        params.submissionPhase,
        params.status,
        params.errorCode,
        params.errorMessage ? sanitizeDisplayText(params.errorMessage, 240) : null,
        sanitizeDisplayText(params.evidenceSummary, 240),
        params.nowIso,
        params.turn.project_id,
        params.turn.turn_id,
      );

    this.runInGuardTx((conn) => {
      transitionSubmissionLifecycleInTx(conn, {
        jobId: params.turn.job_id,
        stepId: params.turn.step_id,
        attemptId: params.turn.turn_id,
        submissionPhase: params.submissionPhase,
        resourceState: "none",
        remoteRef: params.remoteTaskRef ?? params.remoteSessionRef ?? params.turn.remote_session_ref,
        evidenceSummary: params.evidenceSummary,
        updatedAt: params.nowIso,
      });
    });

    return this.loadTurnRow(params.turn.project_id, params.turn.turn_id)!;
  }

  /**
   * 获取各图像模型独立用量账本（严禁混用 Flow 或开发者付费 API）。
   */
  listModelUsage(rawProjectId: string | null): AiStudioImageModelUsageRecord[] {
    const projectId = rawProjectId ? validateProjectId(rawProjectId) : null;
    const modelIds: AiStudioImageModelId[] = ["nano-banana", "nano-banana-pro"];

    const verifiedByModel = new Map<AiStudioImageModelId, { count: number; lastUsedAt: string | null }>();
    const draftByModel = new Map<AiStudioImageModelId, number>();
    const failedByModel = new Map<AiStudioImageModelId, number>();
    const unknownByModel = new Map<AiStudioImageModelId, number>();

    if (projectId) {
      const verifiedRows = this.storeDb
        .prepare(
          `SELECT model_id, COUNT(*) AS verified_count, MAX(created_at) AS last_used_at
           FROM aistudio_image_versions
           WHERE project_id = ? AND is_verified_real = 1 AND channel_kind = 'ai_studio_web'
           GROUP BY model_id`,
        )
        .all(projectId) as unknown as ModelUsageAggRow[];
      for (const r of verifiedRows) {
        verifiedByModel.set(r.model_id, {
          count: Number(r.verified_count),
          lastUsedAt: r.last_used_at,
        });
      }

      const draftRows = this.storeDb
        .prepare(
          `SELECT model_id, COUNT(*) AS cnt
           FROM aistudio_image_versions
           WHERE project_id = ? AND execution_origin IN ('draft', 'waiting_web_handoff')
           GROUP BY model_id`,
        )
        .all(projectId) as unknown as Array<{ model_id: AiStudioImageModelId; cnt: number }>;
      for (const r of draftRows) {
        draftByModel.set(r.model_id, Number(r.cnt));
      }

      const turnRows = this.storeDb
        .prepare(
          `SELECT model_id, status, COUNT(*) AS cnt
           FROM aistudio_image_member_turns
           WHERE project_id = ?
           GROUP BY model_id, status`,
        )
        .all(projectId) as unknown as Array<{
        model_id: AiStudioImageModelId;
        status: AiStudioImageMemberTurnState;
        cnt: number;
      }>;
      for (const r of turnRows) {
        if (r.status === "failed" || r.status === "cancelled") {
          failedByModel.set(r.model_id, (failedByModel.get(r.model_id) ?? 0) + Number(r.cnt));
        } else if (r.status === "outcome_unknown" || r.status === "accepted") {
          unknownByModel.set(r.model_id, (unknownByModel.get(r.model_id) ?? 0) + Number(r.cnt));
        }
      }
    }

    return modelIds.map((modelId) => {
      const spec = AI_STUDIO_IMAGE_MODEL_SPECS[modelId];
      const verified = verifiedByModel.get(modelId);
      return {
        modelId,
        displayName: spec.displayName,
        platform: PLATFORM_ID,
        channelLocked: CHANNEL_LOCKED,
        flowCrossChargeCount: 0,
        verifiedCount: verified?.count ?? 0,
        draftCount: draftByModel.get(modelId) ?? 0,
        failedOrCancelledCount: failedByModel.get(modelId) ?? 0,
        outcomeUnknownCount: unknownByModel.get(modelId) ?? 0,
        lastUsedAt: verified?.lastUsedAt ?? null,
      };
    });
  }

  /**
   * 获取指定项目（或指定链路）的完整父子版本谱系（v0 -> v1 -> v2）。
   */
  getVersionLineage(rawProjectId: string, rawChainId?: string): AiStudioImageLineageChain[] {
    const projectId = validateProjectId(rawProjectId);
    const rows = rawChainId
      ? (this.storeDb
          .prepare(
            `SELECT * FROM aistudio_image_versions
             WHERE project_id = ? AND chain_id = ?
             ORDER BY revision_index ASC, created_at ASC`,
          )
          .all(projectId, validateImageChainId(rawChainId)) as unknown as ImageVersionRow[])
      : (this.storeDb
          .prepare(
            `SELECT * FROM aistudio_image_versions
             WHERE project_id = ?
             ORDER BY chain_id ASC, revision_index ASC, created_at ASC`,
          )
          .all(projectId) as unknown as ImageVersionRow[]);

    const grouped = new Map<string, AiStudioImageLineageNode[]>();
    for (const row of rows) {
      const list = grouped.get(row.chain_id) ?? [];
      list.push({
        versionId: row.version_id,
        chainId: row.chain_id,
        parentVersionId: row.parent_version_id,
        revisionIndex: row.revision_index,
        modelId: row.model_id,
        accountAlias: row.account_alias,
        provenance: CHANNEL_LOCKED,
        isVerifiedReal: Boolean(row.is_verified_real),
        originalSha256: row.original_sha256,
        sha256: row.sha256,
        executionOrigin: row.execution_origin,
        createdAt: row.created_at,
      });
      grouped.set(row.chain_id, list);
    }

    const chains: AiStudioImageLineageChain[] = [];
    for (const [chainId, nodes] of grouped.entries()) {
      const root = nodes[0]!;
      const latest = nodes[nodes.length - 1]!;
      chains.push({
        chainId,
        rootVersionId: root.versionId,
        originalSha256: root.originalSha256 ?? root.sha256,
        latestRevisionIndex: latest.revisionIndex,
        nodeCount: nodes.length,
        nodes,
      });
    }
    return chains;
  }

  listMemberTurns(
    rawProjectId: string,
    options?: { pendingOnly?: boolean; chainId?: string; limit?: number },
  ): AiStudioImageMemberTurnView[] {
    const projectId = validateProjectId(rawProjectId);
    const limit = Math.max(1, Math.min(100, Math.floor(options?.limit ?? 30)));
    const conditions = ["project_id = ?"];
    const args: Array<string | number> = [projectId];

    if (options?.pendingOnly) {
      conditions.push("submission_phase IN ('outcome_unknown', 'accepted')");
    }
    if (options?.chainId) {
      conditions.push("chain_id = ?");
      args.push(validateImageChainId(options.chainId));
    }
    args.push(limit);

    const rows = this.storeDb
      .prepare(
        `SELECT * FROM aistudio_image_member_turns
         WHERE ${conditions.join(" AND ")}
         ORDER BY updated_at DESC, created_at DESC
         LIMIT ?`,
      )
      .all(...args) as unknown as MemberImageTurnRow[];
    return rows.map(mapTurnRow);
  }

  /**
   * 汇总 R22 会员图像渠道状态（诚实呈现 R04/R20 门禁、渠道隔离、模型独立用量与未决轮次）。
   */
  getMemberChannelStatus(
    rawProjectId: string | null,
    options?: { requiredModel?: string; expectedAccountAlias?: string },
  ): AiStudioImageMemberChannelStatus {
    const projectId = rawProjectId ? validateProjectId(rawProjectId) : null;
    const gate = this.memberConnector.assertReadyForToolExecution({
      projectId,
      toolId: "image",
      requiredModel: options?.requiredModel,
      expectedAccountAlias: options?.expectedAccountAlias,
    });
    const connStatus = this.memberConnector.getStatus(projectId);
    const modelUsageByModel = this.listModelUsage(projectId);
    const lineageChains = projectId ? this.getVersionLineage(projectId) : [];
    const pendingOutcomeUnknownTurns = projectId
      ? this.listMemberTurns(projectId, { pendingOnly: true, limit: 20 })
      : [];

    const totalVerifiedVersions = modelUsageByModel.reduce(
      (sum, item) => sum + item.verifiedCount,
      0,
    );
    const blockingReasons = [...gate.blockingReasons];
    if (!this.ipcClient && gate.allowed) {
      blockingReasons.push("尚未连接受管 Native Messaging 本机命名管道 IPC 客户端。");
    }

    const canSubmitMemberOnline = gate.allowed && this.ipcClient !== null;
    const status: AiStudioImageMemberChannelStatus = {
      ticketId: AI_STUDIO_IMAGE_MEMBER_TICKET_ID,
      platform: PLATFORM_ID,
      channelLocked: CHANNEL_LOCKED,
      providerLocked: CHANNEL_LOCKED,
      channelIsolationBadge: AI_STUDIO_IMAGE_CHANNEL_ISOLATION_BADGE,
      memberGateState: gate.state,
      memberGateLabel: AI_STUDIO_MEMBER_STATE_LABELS[gate.state],
      productionUnlocked: gate.productionUnlocked,
      r04Verdict: connStatus.r04Verdict,
      executionMode: connStatus.executionMode,
      canSubmitMemberOnline,
      flowCrossChargeCount: 0,
      flowFallbackCount: 0,
      paidApiFallbackCount: 0,
      blockingReasons,
      modelUsageByModel,
      lineageChains,
      pendingOutcomeUnknownTurns,
      totalVerifiedVersions,
      updatedAt: this.clock().toISOString(),
    };
    assertNoSensitiveLeakage(status);
    return status;
  }

  /**
   * 通过 R20 隔离 Native Messaging IPC 提交文生图/参考图/连续改图。
   * - 默认生产模式受 R04 阻塞：零 IPC 发送、零 Flow 混用、零付费 API 回退。
   * - 任何失败 / 取消 / 切号均 100% 保留前序全部版本与原图 SHA-256。
   * - outcome_unknown 写入 R06 SubmissionGuardLedger，硬性阻止盲目重投。
   */
  async submitMemberImageTurn(
    input: SubmitMemberImageTurnInput,
  ): Promise<SubmitMemberImageTurnResult> {
    const projectId = validateProjectId(input.projectId);
    // 1. Hard-reject Flow / developer API / prohibited channels BEFORE anything else
    assertExclusiveAiStudioImageChannel(input.executionChannel);

    const modelId = normalizeImageModelId(input.modelId);
    const prompt = sanitizePrompt(input.prompt);
    const aspectRatio = normalizeAspectRatio(input.aspectRatio);
    const spec = AI_STUDIO_IMAGE_MODEL_SPECS[modelId];
    const count = normalizeImageCount(input.count, spec);
    const referenceInputs = validateReferences(modelId, input.referencePaths);

    // 2. Enforce R04/R20 member-channel gate
    const gate = this.memberConnector.assertReadyForToolExecution({
      projectId,
      toolId: "image",
      requiredModel: modelId,
      expectedAccountAlias: input.expectedAccountAlias,
    });

    if (!gate.allowed || !gate.binding) {
      // If editing and prior versions exist, explicitly verify they remain untouched
      let parentVersion: AiStudioImageVersionView | null = null;
      let originalUntouchedVerified = true;
      if (input.operation === "edit" && input.parentVersionId) {
        const pRow = this.loadVersionRow(projectId, validateImageVersionId(input.parentVersionId));
        if (pRow) {
          parentVersion = mapVersionRow(pRow);
          originalUntouchedVerified = this.verifyChainFilesUntouched(projectId, pRow.chain_id);
        }
      }
      return {
        ok: false,
        deduplicated: false,
        blockedByGate: true,
        outcome: "blocked",
        turn: null,
        version: null,
        parentVersion,
        originalUntouchedVerified,
        platform: PLATFORM_ID,
        channelLocked: CHANNEL_LOCKED,
        flowCrossChargeCount: 0,
        flowFallbackCount: 0,
        paidApiFallbackCount: 0,
        errorCode: gate.code ?? HUB_ERROR_CODES.AUTO_RUN_UNAVAILABLE,
        message: gate.reason,
      };
    }

    if (!this.ipcClient) {
      return {
        ok: false,
        deduplicated: false,
        blockedByGate: true,
        outcome: "blocked",
        turn: null,
        version: null,
        parentVersion: null,
        originalUntouchedVerified: true,
        platform: PLATFORM_ID,
        channelLocked: CHANNEL_LOCKED,
        flowCrossChargeCount: 0,
        flowFallbackCount: 0,
        paidApiFallbackCount: 0,
        errorCode: "IPC_CLIENT_UNAVAILABLE",
        message: "缺少受管 Native Messaging 本机 IPC 客户端，禁止回退回环测试桥、Flow 或付费 API。",
      };
    }

    const activeAccount = sanitizeAccountAlias(gate.binding.accountAlias);
    const boundSessionRef = gate.binding.remoteSessionRef;

    // 3. Edit lineage & account switch preservation check
    let parentRow: ImageVersionRow | null = null;
    let chainId: string;
    let originalSha256: string | null = null;
    let parentImageBase64: string | null = null;

    if (input.operation === "edit") {
      if (!input.parentVersionId) {
        throw new HubError({
          code: HUB_ERROR_CODES.INVALID_INPUT,
          message: "连续改图必须指定 parentVersionId。",
          retryable: false,
          possibleCharge: false,
          nextAction: "请先选择要基于其修改的历史版本。",
        });
      }
      const parentVersionId = validateImageVersionId(input.parentVersionId);
      parentRow = this.loadVersionRow(projectId, parentVersionId);
      if (!parentRow || !parentRow.is_verified_real || !parentRow.sha256) {
        throw new HubError({
          code: HUB_ERROR_CODES.HANDOFF_VALIDATION_FAILED,
          message: "指定的父版本不存在或不是已核验的真实图片，严禁盲目覆盖或改图。",
          retryable: false,
          possibleCharge: false,
          nextAction: "请从当前项目已核验的版本列表中选择父版本。",
        });
      }
      // Verify ALL prior versions in chain are completely untouched on disk
      this.verifyChainFilesUntouched(projectId, parentRow.chain_id);

      // Account switch check: if bound account changed vs parent version account, STOP and preserve all prior versions!
      if (sanitizeAccountAlias(parentRow.account_alias) !== activeAccount) {
        return {
          ok: false,
          deduplicated: false,
          blockedByGate: true,
          outcome: "blocked",
          turn: null,
          version: null,
          parentVersion: mapVersionRow(parentRow),
          originalUntouchedVerified: true,
          platform: PLATFORM_ID,
          channelLocked: CHANNEL_LOCKED,
          flowCrossChargeCount: 0,
          flowFallbackCount: 0,
          paidApiFallbackCount: 0,
          errorCode: HUB_ERROR_CODES.ACCOUNT_MISMATCH,
          message: `检测到账号已从 ${parentRow.account_alias} 切换至 ${activeAccount}，已阻止跨账号续改并 100% 保留全部前序版本与原图。`,
        };
      }

      chainId = parentRow.chain_id;
      originalSha256 = parentRow.original_sha256 ?? parentRow.sha256;
      const diskName =
        parentRow.file_name ?? (parentRow.artifact_path ? path.basename(parentRow.artifact_path) : "");
      const diskBytes = fs.readFileSync(this.resolveArtifactDiskPath(projectId, diskName));
      parentImageBase64 = diskBytes.toString("base64");
    } else {
      chainId = `imgc_${crypto.randomBytes(6).toString("hex")}`;
    }

    // 4. Hard-block duplicate submit if chain already has an unresolved outcome_unknown/accepted turn!
    const existingPending = this.storeDb
      .prepare(
        `SELECT * FROM aistudio_image_member_turns
         WHERE project_id = ? AND chain_id = ? AND submission_phase IN ('outcome_unknown', 'accepted')
         ORDER BY updated_at DESC
         LIMIT 1`,
      )
      .get(projectId, chainId) as MemberImageTurnRow | undefined;
    if (existingPending) {
      assertEligibleForUnsubmittedRetry(
        this.getGuardConnection(),
        existingPending.job_id,
        existingPending.step_id,
      );
    }

    const requestKey =
      input.requestKey?.trim() ||
      `r22:${projectId}:${chainId}:${parentRow?.version_id ?? "root"}:${crypto.randomBytes(4).toString("hex")}`;
    const payloadFingerprint = crypto
      .createHash("sha256")
      .update(
        JSON.stringify({
          operation: input.operation,
          chainId,
          parentVersionId: parentRow?.version_id ?? null,
          modelId,
          prompt,
          aspectRatio,
          count,
          refs: referenceInputs.map((r) => r.sha256),
          accountAlias: activeAccount,
        }),
      )
      .digest("hex");

    // Check if an existing turn with the same requestKey already exists and is non-retryable
    const sameReqTurn = this.storeDb
      .prepare(
        `SELECT * FROM aistudio_image_member_turns WHERE project_id = ? AND request_key = ?`,
      )
      .get(projectId, requestKey) as MemberImageTurnRow | undefined;
    if (sameReqTurn) {
      if (sameReqTurn.submission_phase === "outcome_unknown" || sameReqTurn.submission_phase === "accepted") {
        assertEligibleForUnsubmittedRetry(
          this.getGuardConnection(),
          sameReqTurn.job_id,
          sameReqTurn.step_id,
        );
      }
      if (sameReqTurn.status === "saved" && sameReqTurn.version_id) {
        const existingVersion = this.loadVersionRow(projectId, sameReqTurn.version_id);
        return {
          ok: true,
          deduplicated: true,
          blockedByGate: false,
          outcome: "saved",
          turn: mapTurnRow(sameReqTurn),
          version: existingVersion ? mapVersionRow(existingVersion) : null,
          parentVersion: parentRow ? mapVersionRow(parentRow) : null,
          originalUntouchedVerified: this.verifyChainFilesUntouched(projectId, chainId),
          platform: PLATFORM_ID,
          channelLocked: CHANNEL_LOCKED,
          flowCrossChargeCount: 0,
          flowFallbackCount: 0,
          paidApiFallbackCount: 0,
          errorCode: null,
          message: "R06 幂等防重命中：已返回既有已保存版本（零重复提交、零双扣量）。",
        };
      }
    }

    // 5. Atomic R06 pre-submit lock & durable commitment BEFORE sending anything over IPC!
    const nowIso = this.clock().toISOString();
    const turnId = `imgt_${crypto.randomBytes(6).toString("hex")}`;
    const jobId = `job_r22_${crypto.randomBytes(5).toString("hex")}`;
    const stepId = `step_r22_${input.operation}`;
    const versionId = `imgv_${crypto.randomBytes(6).toString("hex")}`;

    const lockResult = this.runInGuardTx((conn) => {
      const acquired = acquireOrDeduplicateSubmissionInTx(conn, {
        projectId,
        requestKey,
        payloadFingerprint,
        jobId,
        createdAt: nowIso,
      });
      if (!acquired.deduplicated) {
        recordPreSubmitCommitmentInTx(conn, {
          jobId,
          stepId,
          attemptId: turnId,
          projectId,
          requestKey,
          platform: PLATFORM_ID,
          submissionPhase: "unsubmitted",
          resourceState: "none",
          remoteRef: boundSessionRef,
          evidenceSummary: "R22 会员图像提交前已固化 jobId / requestKey / remoteSessionRef（明确未提交）。",
          updatedAt: nowIso,
        });
      }
      return acquired;
    });

    if (lockResult.deduplicated) {
      throw new HubError({
        code: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
        message: `R06 原子防重锁已阻止重复提交（requestKey=${sanitizeDisplayText(requestKey, 48)}，既有任务 ${lockResult.existingJobId}）。`,
        retryable: false,
        possibleCharge: true,
        nextAction: "请仅按原 remoteSessionRef 调用 image_reconcile_turn 核对原任务，严禁盲目重投。",
      });
    }

    const turnRow: MemberImageTurnRow = {
      turn_id: turnId,
      project_id: projectId,
      job_id: jobId,
      step_id: stepId,
      request_key: requestKey,
      operation: input.operation,
      chain_id: chainId,
      parent_version_id: parentRow?.version_id ?? null,
      version_id: versionId,
      model_id: modelId,
      prompt,
      aspect_ratio: aspectRatio,
      count,
      reference_inputs_json: JSON.stringify(referenceInputs),
      account_alias: activeAccount,
      remote_session_ref: boundSessionRef,
      remote_task_ref: null,
      submission_phase: "unsubmitted",
      status: "unsubmitted",
      platform: PLATFORM_ID,
      channel_locked: CHANNEL_LOCKED,
      flow_cross_charge_count: 0,
      error_code: null,
      error_message: null,
      evidence_summary: "提交前已固化记录（明确未提交，准备经隔离 Native Messaging IPC 发送）。",
      created_at: nowIso,
      updated_at: nowIso,
    };

    this.storeDb
      .prepare(
        `INSERT INTO aistudio_image_member_turns (
          turn_id, project_id, job_id, step_id, request_key, operation,
          chain_id, parent_version_id, version_id, model_id, prompt, aspect_ratio,
          count, reference_inputs_json, account_alias, remote_session_ref,
          remote_task_ref, submission_phase, status, platform, channel_locked,
          flow_cross_charge_count, error_code, error_message, evidence_summary,
          created_at, updated_at
        ) VALUES (
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?,
          NULL, 'unsubmitted', 'unsubmitted', 'aistudio', 'aistudio_web',
          0, NULL, NULL, ?, ?, ?
        )`,
      )
      .run(
        turnRow.turn_id,
        turnRow.project_id,
        turnRow.job_id,
        turnRow.step_id,
        turnRow.request_key,
        turnRow.operation,
        turnRow.chain_id,
        turnRow.parent_version_id,
        turnRow.version_id,
        turnRow.model_id,
        turnRow.prompt,
        turnRow.aspect_ratio,
        turnRow.count,
        turnRow.reference_inputs_json,
        turnRow.account_alias,
        turnRow.remote_session_ref,
        turnRow.evidence_summary,
        turnRow.created_at,
        turnRow.updated_at,
      );

    // 6. Send over isolated PerUserIpcClient (Windows Named Pipe / Unix Domain Socket)
    let reply;
    try {
      reply = await this.ipcClient.sendRequest(
        input.operation === "edit" ? "image_edit" : "image_generate",
        {
          projectId,
          turnId,
          requestKey,
          chainId,
          parentVersionId: parentRow?.version_id ?? null,
          parentSha256: parentRow?.sha256 ?? null,
          parentImageBase64,
          remoteSessionRef: boundSessionRef,
          accountAlias: activeAccount,
          modelId,
          prompt,
          aspectRatio,
          count,
          referenceInputs,
          platform: PLATFORM_ID,
          channelLocked: CHANNEL_LOCKED,
        },
      );
    } catch (err) {
      // Network/IPC drop AFTER dispatch attempt -> STRICT outcome_unknown! Never blindly resubmit!
      const msg = err instanceof Error ? err.message : "IPC 通信中断，提交结果不明";
      const updated = this.markTurnOutcome({
        turn: turnRow,
        submissionPhase: "outcome_unknown",
        status: "outcome_unknown",
        errorCode: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
        errorMessage: msg,
        evidenceSummary: `提交后 IPC 中断（${sanitizeDisplayText(msg, 120)}），已标记 outcome_unknown；仅允许按原 remoteSessionRef 核对。`,
        nowIso: this.clock().toISOString(),
      });
      return {
        ok: false,
        deduplicated: false,
        blockedByGate: false,
        outcome: "outcome_unknown",
        turn: mapTurnRow(updated),
        version: null,
        parentVersion: parentRow ? mapVersionRow(parentRow) : null,
        originalUntouchedVerified: this.verifyChainFilesUntouched(projectId, chainId),
        platform: PLATFORM_ID,
        channelLocked: CHANNEL_LOCKED,
        flowCrossChargeCount: 0,
        flowFallbackCount: 0,
        paidApiFallbackCount: 0,
        errorCode: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
        message: "提交后结果不明（outcome_unknown），已保留全部前序版本并锁定防重；仅允许按原 remoteSessionRef 核对。",
      };
    }

    const payload = (reply.payload ?? {}) as Record<string, unknown>;
    const respNowIso = this.clock().toISOString();
    const remoteTaskRef =
      typeof payload.remoteTaskRef === "string" && payload.remoteTaskRef.trim()
        ? sanitizeDisplayText(payload.remoteTaskRef.trim(), 128)
        : null;
    const respSessionRef =
      typeof payload.remoteSessionRef === "string" && payload.remoteSessionRef.trim()
        ? sanitizeDisplayText(payload.remoteSessionRef.trim(), 128)
        : boundSessionRef;

    // Anti-Flow-crossover check on IPC response!
    const respChannel =
      typeof payload.channel === "string"
        ? payload.channel.trim().toLowerCase()
        : typeof payload.provider === "string"
          ? payload.provider.trim().toLowerCase()
          : "aistudio_web";
    const respFlowCharge =
      typeof payload.flowCrossChargeCount === "number" ? payload.flowCrossChargeCount : 0;
    if (
      (respChannel !== "aistudio_web" && respChannel !== "ai_studio_web") ||
      respFlowCharge > 0
    ) {
      const updated = this.markTurnOutcome({
        turn: turnRow,
        submissionPhase: "unsubmitted",
        status: "failed",
        errorCode: HUB_ERROR_CODES.POLICY_CONFLICT,
        errorMessage: "远端响应声明非 AI Studio 独立渠道或存在 Flow 跨渠道扣量，已拒绝保存产物。",
        remoteSessionRef: respSessionRef,
        remoteTaskRef,
        evidenceSummary: "已拦截非 aistudio_web 响应（Flow 跨渠道扣量 0），前序版本完整保留。",
        nowIso: respNowIso,
      });
      return {
        ok: false,
        deduplicated: false,
        blockedByGate: true,
        outcome: "failed",
        turn: mapTurnRow(updated),
        version: null,
        parentVersion: parentRow ? mapVersionRow(parentRow) : null,
        originalUntouchedVerified: this.verifyChainFilesUntouched(projectId, chainId),
        platform: PLATFORM_ID,
        channelLocked: CHANNEL_LOCKED,
        flowCrossChargeCount: 0,
        flowFallbackCount: 0,
        paidApiFallbackCount: 0,
        errorCode: HUB_ERROR_CODES.POLICY_CONFLICT,
        message: "已拦截跨渠道响应（Flow 混用 / 跨渠道扣量），前序全部版本已 100% 保留。",
      };
    }

    const respStatus = typeof payload.status === "string" ? payload.status.toLowerCase() : "";

    if (respStatus === "outcome_unknown" || respStatus === "unknown") {
      const updated = this.markTurnOutcome({
        turn: turnRow,
        submissionPhase: "outcome_unknown",
        status: "outcome_unknown",
        errorCode: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
        errorMessage: String(payload.message ?? "远端返回结果未明（outcome_unknown）"),
        remoteSessionRef: respSessionRef,
        remoteTaskRef,
        evidenceSummary: "远端未确认结果，已持久化 outcome_unknown 并锁定防重，仅允许按原会话核对。",
        nowIso: respNowIso,
      });
      return {
        ok: false,
        deduplicated: false,
        blockedByGate: false,
        outcome: "outcome_unknown",
        turn: mapTurnRow(updated),
        version: null,
        parentVersion: parentRow ? mapVersionRow(parentRow) : null,
        originalUntouchedVerified: this.verifyChainFilesUntouched(projectId, chainId),
        platform: PLATFORM_ID,
        channelLocked: CHANNEL_LOCKED,
        flowCrossChargeCount: 0,
        flowFallbackCount: 0,
        paidApiFallbackCount: 0,
        errorCode: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
        message: "结果未明（outcome_unknown），禁止盲目重投；请按原 remoteSessionRef 执行只读核对。",
      };
    }

    if (respStatus === "cancelled") {
      const updated = this.markTurnOutcome({
        turn: turnRow,
        submissionPhase: "unsubmitted",
        status: "cancelled",
        errorCode: "USER_CANCELLED",
        errorMessage: String(payload.message ?? "本轮生图/改图已取消（前序版本完整保留）。"),
        remoteSessionRef: respSessionRef,
        remoteTaskRef,
        evidenceSummary: "本轮已取消，全部前序版本与原图文件完整保留。",
        nowIso: respNowIso,
      });
      return {
        ok: false,
        deduplicated: false,
        blockedByGate: false,
        outcome: "cancelled",
        turn: mapTurnRow(updated),
        version: null,
        parentVersion: parentRow ? mapVersionRow(parentRow) : null,
        originalUntouchedVerified: this.verifyChainFilesUntouched(projectId, chainId),
        platform: PLATFORM_ID,
        channelLocked: CHANNEL_LOCKED,
        flowCrossChargeCount: 0,
        flowFallbackCount: 0,
        paidApiFallbackCount: 0,
        errorCode: "USER_CANCELLED",
        message: "本轮已取消，前序版本与原图文件 100% 保留。",
      };
    }

    if (reply.type === "error" || respStatus === "failed") {
      const msg = String(payload.message ?? "远端执行失败（前序版本完整保留）。");
      const updated = this.markTurnOutcome({
        turn: turnRow,
        submissionPhase: "unsubmitted",
        status: "failed",
        errorCode: String(payload.code ?? HUB_ERROR_CODES.ADAPTER_UNAVAILABLE),
        errorMessage: msg,
        remoteSessionRef: respSessionRef,
        remoteTaskRef,
        evidenceSummary: `远端确认失败（未覆盖原件）：${sanitizeDisplayText(msg, 120)}`,
        nowIso: respNowIso,
      });
      return {
        ok: false,
        deduplicated: false,
        blockedByGate: false,
        outcome: "failed",
        turn: mapTurnRow(updated),
        version: null,
        parentVersion: parentRow ? mapVersionRow(parentRow) : null,
        originalUntouchedVerified: this.verifyChainFilesUntouched(projectId, chainId),
        platform: PLATFORM_ID,
        channelLocked: CHANNEL_LOCKED,
        flowCrossChargeCount: 0,
        flowFallbackCount: 0,
        paidApiFallbackCount: 0,
        errorCode: updated.error_code,
        message: msg,
      };
    }

    // Account switch reported in response -> fail closed & keep all prior versions intact!
    if (
      typeof payload.accountAlias === "string" &&
      sanitizeAccountAlias(payload.accountAlias) !== activeAccount
    ) {
      const updated = this.markTurnOutcome({
        turn: turnRow,
        submissionPhase: "unsubmitted",
        status: "failed",
        errorCode: HUB_ERROR_CODES.ACCOUNT_MISMATCH,
        errorMessage: "远端响应账号与绑定会话账号不一致，已拒绝落盘并保留前序版本。",
        remoteSessionRef: respSessionRef,
        remoteTaskRef,
        evidenceSummary: "响应账号不匹配，已阻断覆盖并保留全部历史版本。",
        nowIso: respNowIso,
      });
      return {
        ok: false,
        deduplicated: false,
        blockedByGate: true,
        outcome: "failed",
        turn: mapTurnRow(updated),
        version: null,
        parentVersion: parentRow ? mapVersionRow(parentRow) : null,
        originalUntouchedVerified: this.verifyChainFilesUntouched(projectId, chainId),
        platform: PLATFORM_ID,
        channelLocked: CHANNEL_LOCKED,
        flowCrossChargeCount: 0,
        flowFallbackCount: 0,
        paidApiFallbackCount: 0,
        errorCode: HUB_ERROR_CODES.ACCOUNT_MISMATCH,
        message: "响应账号已切换，已阻止覆盖并 100% 保留全部前序版本。",
      };
    }

    const imageBase64 = typeof payload.imageBytesBase64 === "string" ? payload.imageBytesBase64 : "";
    let imageBytes: Uint8Array;
    try {
      imageBytes = decodeBase64Strict(imageBase64);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "图片字节解码失败";
      const updated = this.markTurnOutcome({
        turn: turnRow,
        submissionPhase: "outcome_unknown",
        status: "outcome_unknown",
        errorCode: HUB_ERROR_CODES.HANDOFF_VALIDATION_FAILED,
        errorMessage: msg,
        remoteSessionRef: respSessionRef,
        remoteTaskRef,
        evidenceSummary: "远端已响应但图片字节未通过解码，转入 outcome_unknown 待核对。",
        nowIso: respNowIso,
      });
      return {
        ok: false,
        deduplicated: false,
        blockedByGate: false,
        outcome: "outcome_unknown",
        turn: mapTurnRow(updated),
        version: null,
        parentVersion: parentRow ? mapVersionRow(parentRow) : null,
        originalUntouchedVerified: this.verifyChainFilesUntouched(projectId, chainId),
        platform: PLATFORM_ID,
        channelLocked: CHANNEL_LOCKED,
        flowCrossChargeCount: 0,
        flowFallbackCount: 0,
        paidApiFallbackCount: 0,
        errorCode: HUB_ERROR_CODES.HANDOFF_VALIDATION_FAILED,
        message: msg,
      };
    }

    let persisted;
    try {
      persisted = this.persistVerifiedVersionAndUsage({
        turn: turnRow,
        bytes: imageBytes,
        originalSha256,
        verifyAspectRatio: input.verifyAspectRatio ?? false,
        nowIso: respNowIso,
        remoteSessionRef: respSessionRef,
        remoteTaskRef,
        evidenceSummary: `已通过 AI Studio 独立渠道核验并保存原图（${modelId} · 来源 aistudio_web · Flow 跨渠道扣量 0）。`,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "图片真伪或落盘校验失败";
      const updated = this.markTurnOutcome({
        turn: turnRow,
        submissionPhase: "unsubmitted",
        status: "failed",
        errorCode: HUB_ERROR_CODES.HANDOFF_VALIDATION_FAILED,
        errorMessage: msg,
        remoteSessionRef: respSessionRef,
        remoteTaskRef,
        evidenceSummary: `图片真伪校验未通过，前序版本未受影响：${sanitizeDisplayText(msg, 120)}`,
        nowIso: respNowIso,
      });
      return {
        ok: false,
        deduplicated: false,
        blockedByGate: false,
        outcome: "failed",
        turn: mapTurnRow(updated),
        version: null,
        parentVersion: parentRow ? mapVersionRow(parentRow) : null,
        originalUntouchedVerified: this.verifyChainFilesUntouched(projectId, chainId),
        platform: PLATFORM_ID,
        channelLocked: CHANNEL_LOCKED,
        flowCrossChargeCount: 0,
        flowFallbackCount: 0,
        paidApiFallbackCount: 0,
        errorCode: HUB_ERROR_CODES.HANDOFF_VALIDATION_FAILED,
        message: msg,
      };
    }

    const originalUntouchedVerified = this.verifyChainFilesUntouched(projectId, chainId);
    return {
      ok: true,
      deduplicated: false,
      blockedByGate: false,
      outcome: "saved",
      turn: mapTurnRow(persisted.updatedTurn),
      version: persisted.version,
      parentVersion: parentRow ? mapVersionRow(parentRow) : null,
      originalUntouchedVerified,
      platform: PLATFORM_ID,
      channelLocked: CHANNEL_LOCKED,
      flowCrossChargeCount: 0,
      flowFallbackCount: 0,
      paidApiFallbackCount: 0,
      errorCode: null,
      message: `已保存版本 v${persisted.version.revisionIndex}（${persisted.version.versionId} · ${persisted.version.format.toUpperCase()} ${persisted.version.width}×${persisted.version.height} · 来源 aistudio_web · Flow 跨渠道扣量 0）。`,
    };
  }

  /**
   * 仅按原 remoteSessionRef 执行只读核对（绝不盲目重投、绝不覆盖已有版本）。
   */
  async reconcileMemberImageTurn(
    input: ReconcileMemberImageTurnInput,
  ): Promise<AiStudioImageReconcileResult> {
    const projectId = validateProjectId(input.projectId);
    const gate = this.memberConnector.assertReadyForToolExecution({
      projectId,
      toolId: "image",
    });

    if (!gate.allowed) {
      return {
        ok: false,
        reconciled: false,
        canRetry: false,
        outcome: "blocked",
        turn: null,
        version: null,
        platform: PLATFORM_ID,
        channelLocked: CHANNEL_LOCKED,
        flowCrossChargeCount: 0,
        blindResubmitPrevented: true,
        originalUntouchedVerified: true,
        message: `R04/R20 门禁未放行，无法发起在线核对：${gate.reason}`,
      };
    }

    let turn: MemberImageTurnRow | null = null;
    if (input.turnId) {
      turn = this.loadTurnRow(projectId, input.turnId.trim());
    } else if (input.requestKey) {
      const r = this.storeDb
        .prepare(
          `SELECT * FROM aistudio_image_member_turns WHERE project_id = ? AND request_key = ?`,
        )
        .get(projectId, input.requestKey.trim()) as MemberImageTurnRow | undefined;
      turn = r ?? null;
    } else if (input.versionId) {
      const r = this.storeDb
        .prepare(
          `SELECT * FROM aistudio_image_member_turns WHERE project_id = ? AND version_id = ?`,
        )
        .get(projectId, input.versionId.trim()) as MemberImageTurnRow | undefined;
      turn = r ?? null;
    } else if (input.remoteSessionRef) {
      const r = this.storeDb
        .prepare(
          `SELECT * FROM aistudio_image_member_turns
           WHERE project_id = ? AND remote_session_ref = ?
           ORDER BY updated_at DESC LIMIT 1`,
        )
        .get(projectId, input.remoteSessionRef.trim()) as MemberImageTurnRow | undefined;
      turn = r ?? null;
    }

    if (!turn) {
      return {
        ok: false,
        reconciled: false,
        canRetry: false,
        outcome: "blocked",
        turn: null,
        version: null,
        platform: PLATFORM_ID,
        channelLocked: CHANNEL_LOCKED,
        flowCrossChargeCount: 0,
        blindResubmitPrevented: true,
        originalUntouchedVerified: true,
        message: "未找到匹配的待核对图像轮次记录（严禁在无记录的情况下盲目重投）。",
      };
    }

    // Never allow reconciling with a different remoteSessionRef than the persisted original!
    if (
      input.remoteSessionRef &&
      turn.remote_session_ref &&
      input.remoteSessionRef.trim() !== turn.remote_session_ref
    ) {
      return {
        ok: false,
        reconciled: false,
        canRetry: false,
        outcome: "blocked",
        turn: mapTurnRow(turn),
        version: null,
        platform: PLATFORM_ID,
        channelLocked: CHANNEL_LOCKED,
        flowCrossChargeCount: 0,
        blindResubmitPrevented: true,
        originalUntouchedVerified: this.verifyChainFilesUntouched(projectId, turn.chain_id),
        message: "传入的 remoteSessionRef 与原轮次持久化引用不一致，已拒绝跨会话查询。",
      };
    }

    if (turn.status === "saved" && turn.version_id) {
      const existingVer = this.loadVersionRow(projectId, turn.version_id);
      return {
        ok: true,
        reconciled: true,
        canRetry: false,
        outcome: "saved",
        turn: mapTurnRow(turn),
        version: existingVer ? mapVersionRow(existingVer) : null,
        platform: PLATFORM_ID,
        channelLocked: CHANNEL_LOCKED,
        flowCrossChargeCount: 0,
        blindResubmitPrevented: true,
        originalUntouchedVerified: this.verifyChainFilesUntouched(projectId, turn.chain_id),
        message: "该轮次已保存核验原图，无需重复核对或重新提交。",
      };
    }

    if (!this.ipcClient) {
      return {
        ok: false,
        reconciled: false,
        canRetry: false,
        outcome: "still_unknown",
        turn: mapTurnRow(turn),
        version: null,
        platform: PLATFORM_ID,
        channelLocked: CHANNEL_LOCKED,
        flowCrossChargeCount: 0,
        blindResubmitPrevented: true,
        originalUntouchedVerified: this.verifyChainFilesUntouched(projectId, turn.chain_id),
        message: "本机 IPC 客户端不可用，保持 outcome_unknown 并阻止重投。",
      };
    }

    // Reconcile-only lookup: sends `image_reconcile` (NEVER `image_generate` or `image_edit`!)
    let reply;
    try {
      reply = await this.ipcClient.sendRequest("image_reconcile", {
        projectId,
        turnId: turn.turn_id,
        requestKey: turn.request_key,
        remoteSessionRef: turn.remote_session_ref,
        remoteTaskRef: turn.remote_task_ref,
        versionId: turn.version_id,
        reconcileOnly: true,
      });
    } catch {
      return {
        ok: false,
        reconciled: false,
        canRetry: false,
        outcome: "still_unknown",
        turn: mapTurnRow(turn),
        version: null,
        platform: PLATFORM_ID,
        channelLocked: CHANNEL_LOCKED,
        flowCrossChargeCount: 0,
        blindResubmitPrevented: true,
        originalUntouchedVerified: this.verifyChainFilesUntouched(projectId, turn.chain_id),
        message: "按原 remoteSessionRef 核对仍无确切回执，继续保持 outcome_unknown 并禁止重投。",
      };
    }

    const payload = (reply.payload ?? {}) as Record<string, unknown>;
    const status = typeof payload.status === "string" ? payload.status.toLowerCase() : "";
    const nowIso = this.clock().toISOString();
    const remoteTaskRef =
      typeof payload.remoteTaskRef === "string" && payload.remoteTaskRef.trim()
        ? sanitizeDisplayText(payload.remoteTaskRef.trim(), 128)
        : turn.remote_task_ref;

    if (status === "saved" || status === "succeeded") {
      const parentRow = turn.parent_version_id
        ? this.loadVersionRow(projectId, turn.parent_version_id)
        : null;
      const bytes = decodeBase64Strict(
        typeof payload.imageBytesBase64 === "string" ? payload.imageBytesBase64 : "",
      );
      const persisted = this.persistVerifiedVersionAndUsage({
        turn,
        bytes,
        originalSha256: parentRow?.original_sha256 ?? parentRow?.sha256 ?? null,
        verifyAspectRatio: false,
        nowIso,
        remoteSessionRef: turn.remote_session_ref,
        remoteTaskRef,
        evidenceSummary: "已按原 remoteSessionRef 补取并核验原图（零重投、零覆盖前序版本）。",
      });
      return {
        ok: true,
        reconciled: true,
        canRetry: false,
        outcome: "saved",
        turn: mapTurnRow(persisted.updatedTurn),
        version: persisted.version,
        platform: PLATFORM_ID,
        channelLocked: CHANNEL_LOCKED,
        flowCrossChargeCount: 0,
        blindResubmitPrevented: true,
        originalUntouchedVerified: this.verifyChainFilesUntouched(projectId, turn.chain_id),
        message: `已按原会话 ${turn.remote_session_ref} 核对并补取真实原图（零重投、未覆盖前序版本）。`,
      };
    }

    if (status === "unsubmitted") {
      const updated = this.markTurnOutcome({
        turn,
        submissionPhase: "unsubmitted",
        status: "unsubmitted",
        errorCode: null,
        errorMessage: null,
        remoteTaskRef,
        evidenceSummary: "远端核对证实明确未提交（unsubmitted），已解除防重锁。",
        nowIso,
      });
      return {
        ok: true,
        reconciled: true,
        canRetry: true,
        outcome: "unsubmitted",
        turn: mapTurnRow(updated),
        version: null,
        platform: PLATFORM_ID,
        channelLocked: CHANNEL_LOCKED,
        flowCrossChargeCount: 0,
        blindResubmitPrevented: true,
        originalUntouchedVerified: this.verifyChainFilesUntouched(projectId, turn.chain_id),
        message: "远端已证实原请求明确未提交（unsubmitted），前序版本完整保留，现可安全发起新提交。",
      };
    }

    if (status === "accepted") {
      const updated = this.markTurnOutcome({
        turn,
        submissionPhase: "accepted",
        status: "accepted",
        errorCode: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
        errorMessage: "远端仍在处理原任务，严禁重复提交。",
        remoteTaskRef,
        evidenceSummary: "核对确认原任务已被远端受理（accepted），禁止重投。",
        nowIso,
      });
      return {
        ok: true,
        reconciled: true,
        canRetry: false,
        outcome: "accepted",
        turn: mapTurnRow(updated),
        version: null,
        platform: PLATFORM_ID,
        channelLocked: CHANNEL_LOCKED,
        flowCrossChargeCount: 0,
        blindResubmitPrevented: true,
        originalUntouchedVerified: this.verifyChainFilesUntouched(projectId, turn.chain_id),
        message: "原任务已被远端受理（accepted），请稍后继续按原会话核对，禁止盲目重投。",
      };
    }

    return {
      ok: false,
      reconciled: false,
      canRetry: false,
      outcome: "still_unknown",
      turn: mapTurnRow(turn),
      version: null,
      platform: PLATFORM_ID,
      channelLocked: CHANNEL_LOCKED,
      flowCrossChargeCount: 0,
      blindResubmitPrevented: true,
      originalUntouchedVerified: this.verifyChainFilesUntouched(projectId, turn.chain_id),
      message: "核对结果仍为 outcome_unknown，继续锁定防重并保留全部前序版本。",
    };
  }
}
