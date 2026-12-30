import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  HUB_ERROR_CODES,
  HubError,
  sanitizeAccountAlias,
  sanitizeDisplayText,
  sanitizeMultilineText,
  validateProjectId,
  type AiStudioVideoAvailabilityStatus,
  type AiStudioVideoCapabilityId,
  type AiStudioVideoChannelLocked,
  type AiStudioVideoCreationEligibility,
  type AiStudioVideoCreationStatus,
  type AiStudioVideoDualStatus,
  type AiStudioVideoExecutionState,
  type AiStudioVideoMemberRunRecord,
  type AiStudioVideoReconcileResult,
  type AiStudioVideoSpec,
  type AiStudioVideoStoryboardShot,
  type AiStudioVideoUnderstandingStatus,
  type AiStudioVideoUploadDisclosure,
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
import { inspectFlowVideoBytes } from "../flow/video-inspector.js";
import {
  AI_STUDIO_MEMBER_STATE_LABELS,
  type AiStudioMemberConnector,
} from "./member-connector.js";
import {
  encodeAttachmentChunks,
  type PerUserIpcClient,
} from "./native-messaging-protocol.js";
import { assertNoSensitiveLeakage } from "./sanitizer.js";
import type { AiStudioStore } from "./store.js";

// ============================================================
// R27 (#75): AI Studio 视频理解与创作（会员渠道隔离 · 双能力严分 · R06 防重对账）
//
// 核心不变量：
// 1. 视频理解（understand_video）与视频创作（create_video）完全独立核验、独立记录、独立报告。
//    绝不能以视频理解通过替代视频创作通过（understandingDoesNotSubstituteCreation: true）。
// 2. 严禁借道 Flow / gflow / Flow Veo / Flow 积分 / Flow 产物冒充 AI Studio 会员视频，
//    严禁回退开发者付费 API 或 127.0.0.1 回环测试桥（flowCrossChannelBlocked: true）。
// 3. 生产环境默认受 R04/R20 门禁严格阻断（r04_blocked，productionUnlocked: false）。
// 4. 视频理解上传前必须披露并经本人确认；拒绝即 0 上传（uploadCalls: 0）。
// 5. 分镜时间点严格限定在 [0, durationMs]；越界或异常统一标为 "unknown"（null）。
// 6. 提交后结果不明按 R06 守卫进入 outcome_unknown，仅允许查原会话对账（绝不盲目重投）。
// ============================================================

export const AI_STUDIO_VIDEO_MEMBER_TICKET_ID = "R27-issue-75" as const;

const CHANNEL_LOCKED: AiStudioVideoChannelLocked = "aistudio_web";
const PLATFORM_ID = "aistudio" as const;
const MAX_VIDEO_BYTES = 100 * 1024 * 1024;
const MAX_PROMPT_CHARS = 4_000;
const ALLOWED_VIDEO_EXTENSIONS = new Set<string>([".mp4", ".webm", ".m4v"]);

const PROHIBITED_VIDEO_CHANNELS = new Set<string>([
  "flow",
  "gflow",
  "flow_web",
  "flow_video",
  "flow_veo",
  "veo_flow",
  "google_flow",
  "flow_credits",
  "flow_artifact",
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

const initializedVideoMemberDbs = new WeakSet<DatabaseSync>();

interface VideoMemberRunRow {
  run_id: string;
  project_id: string;
  capability_id: AiStudioVideoCapabilityId;
  request_key: string;
  state: AiStudioVideoExecutionState;
  submission_phase: SubmissionPhase;
  channel_locked: AiStudioVideoChannelLocked;
  account_alias: string;
  model_name: string | null;
  prompt_text: string;
  source_artifact_sha256: string | null;
  source_duration_ms: number | null;
  source_format: "mp4" | "webm" | null;
  source_display_name: string | null;
  upload_calls: number;
  storyboard_shots_json: string | null;
  summary_text: string | null;
  output_spec_json: string | null;
  output_file_name: string | null;
  output_sha256: string | null;
  remote_session_ref: string | null;
  remote_task_ref: string | null;
  error_code: string | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
}

export interface VideoContainerMetadata {
  durationMs: number | null;
  width: number | null;
  height: number | null;
  fps: number | null;
}

export interface VideoUnderstandingTransportRequest {
  projectId: string;
  requestKey: string;
  boundTabId: string;
  remoteSessionRef: string;
  accountAlias: string;
  modelName: string;
  promptText: string;
  fileName: string;
  format: "mp4" | "webm";
  mimeType: "video/mp4" | "video/webm";
  bytes: Uint8Array;
  sourceArtifactSha256: string;
  durationMs: number;
}

export interface VideoUnderstandingTransportResponse {
  channelOrigin: string;
  sourceArtifactSha256: string;
  remoteSessionRef?: string | null;
  remoteTaskRef?: string | null;
  summaryText: string;
  storyboardShots: Array<{
    shotIndex?: number;
    startMs?: number | null;
    endMs?: number | null;
    description: string;
    contentCheckSummary?: string | null;
  }>;
  modelName?: string | null;
}

export interface VideoCreationEligibilityProbeRequest {
  projectId: string;
  boundTabId: string;
  remoteSessionRef: string;
  accountAlias: string;
  modelName: string;
}

export interface VideoCreationEligibilityProbeResponse {
  channelOrigin: string;
  eligible: boolean;
  nonPaidConfirmed: boolean;
  billingChannel: string;
  quotaSummary: string;
  quotaRemaining?: number | null;
  reason?: string | null;
}

export interface VideoCreationTransportRequest {
  projectId: string;
  requestKey: string;
  boundTabId: string;
  remoteSessionRef: string;
  accountAlias: string;
  modelName: string;
  promptText: string;
  targetFormat?: "mp4" | "webm";
  targetDurationMs?: number;
  targetWidth?: number;
  targetHeight?: number;
}

export interface VideoCreationTransportResponse {
  channelOrigin: string;
  remoteSessionRef?: string | null;
  remoteTaskRef?: string | null;
  format?: "mp4" | "webm";
  bytes: Uint8Array;
  expectedSha256?: string | null;
  durationMs?: number | null;
  width?: number | null;
  height?: number | null;
  fps?: number | null;
}

export interface VideoReconcileTransportRequest {
  projectId: string;
  runId: string;
  capabilityId: AiStudioVideoCapabilityId;
  requestKey: string;
  remoteSessionRef: string;
  remoteTaskRef: string | null;
}

export interface VideoReconcileTransportResponse {
  channelOrigin?: string;
  status: "completed" | "not_submitted" | "unknown";
  summary?: string | null;
  bytes?: Uint8Array | null;
  format?: "mp4" | "webm";
  expectedSha256?: string | null;
  durationMs?: number | null;
  width?: number | null;
  height?: number | null;
  remoteTaskRef?: string | null;
}

export interface AiStudioVideoMemberTransport {
  readonly transportKind: "native_messaging_ipc";
  readonly channelOrigin: "aistudio_web";
  understandVideo(
    req: VideoUnderstandingTransportRequest,
  ): Promise<VideoUnderstandingTransportResponse>;
  checkCreationEligibility(
    req: VideoCreationEligibilityProbeRequest,
  ): Promise<VideoCreationEligibilityProbeResponse>;
  createVideo(req: VideoCreationTransportRequest): Promise<VideoCreationTransportResponse>;
  reconcileVideoTask(
    req: VideoReconcileTransportRequest,
  ): Promise<VideoReconcileTransportResponse>;
}

export interface AiStudioVideoMemberDeps {
  store: AiStudioStore;
  memberConnector: AiStudioMemberConnector;
  hubDb?: HubDatabase;
  transport?: AiStudioVideoMemberTransport | null;
  clock?: () => Date;
}

export interface RunVideoUnderstandingInput {
  projectId: string;
  requestKey: string;
  filePath: string;
  authorizedDirs: readonly string[];
  promptText: string;
  requiredModel?: string;
  expectedAccountAlias?: string;
  executionChannel?: string;
  /** 用户是否已明确同意上传前披露；未确认或拒绝一律 0 上传。 */
  disclosureConfirmed?: boolean;
  disclosureRejected?: boolean;
  /** 可选覆盖时长（仅当容器头未携带时禁止伪造，仅测试/容器缺省显式核验用）。 */
  fallbackDurationMs?: number;
}

export interface RunVideoUnderstandingResult {
  ok: boolean;
  state: AiStudioVideoExecutionState;
  capabilityId: "understand_video";
  productionUnlocked: boolean;
  uploadCalls: number;
  disclosure: AiStudioVideoUploadDisclosure | null;
  run: AiStudioVideoMemberRunRecord | null;
  storyboardShots: AiStudioVideoStoryboardShot[];
  sourceArtifactSha256: string | null;
  sourceDurationMs: number | null;
  errorCode: string | null;
  message: string;
  dualStatus: AiStudioVideoDualStatus;
}

export interface RunVideoCreationInput {
  projectId: string;
  requestKey: string;
  promptText: string;
  outputDir: string;
  requiredModel?: string;
  expectedAccountAlias?: string;
  executionChannel?: string;
  sourceArtifactOrigin?: string;
  allowedFormats?: readonly ("mp4" | "webm")[];
  targetDurationMs?: number;
  durationToleranceMs?: number;
  targetWidth?: number;
  targetHeight?: number;
  minWidth?: number;
  minHeight?: number;
  expectedSha256?: string;
}

export interface RunVideoCreationResult {
  ok: boolean;
  state: AiStudioVideoExecutionState;
  capabilityId: "create_video";
  productionUnlocked: boolean;
  eligibility: AiStudioVideoCreationEligibility | null;
  run: AiStudioVideoMemberRunRecord | null;
  outputSpec: AiStudioVideoSpec | null;
  outputFilePath: string | null;
  outputFileName: string | null;
  flowCrossChargeCount: 0;
  paidApiFallbackCount: 0;
  errorCode: string | null;
  message: string;
  dualStatus: AiStudioVideoDualStatus;
}

export interface ReconcileVideoRunInput {
  projectId: string;
  runId?: string;
  requestKey?: string;
  remoteSessionRef?: string;
  remoteTaskRef?: string;
  outputDir?: string;
  allowedFormats?: readonly ("mp4" | "webm")[];
  executionChannel?: string;
}

// ------------------------------------------------------------
// 幂等建表（绝不修改 src/storage/migrations.ts）
// ------------------------------------------------------------

export function ensureAiStudioVideoMemberSchema(db: DatabaseSync): void {
  if (initializedVideoMemberDbs.has(db)) {
    return;
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS aistudio_video_member_runs (
      run_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      capability_id TEXT NOT NULL CHECK(capability_id IN ('understand_video', 'create_video')),
      request_key TEXT NOT NULL,
      state TEXT NOT NULL,
      submission_phase TEXT NOT NULL DEFAULT 'unsubmitted',
      channel_locked TEXT NOT NULL DEFAULT 'aistudio_web',
      account_alias TEXT NOT NULL,
      model_name TEXT,
      prompt_text TEXT NOT NULL,
      source_artifact_sha256 TEXT,
      source_duration_ms INTEGER,
      source_format TEXT,
      source_display_name TEXT,
      upload_calls INTEGER NOT NULL DEFAULT 0,
      storyboard_shots_json TEXT,
      summary_text TEXT,
      output_spec_json TEXT,
      output_file_name TEXT,
      output_sha256 TEXT,
      remote_session_ref TEXT,
      remote_task_ref TEXT,
      error_code TEXT,
      error_message TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(project_id, request_key)
    );
    CREATE INDEX IF NOT EXISTS idx_aistudio_video_member_proj_cap
      ON aistudio_video_member_runs (project_id, capability_id, updated_at DESC);
  `);
  initializedVideoMemberDbs.add(db);
}

// ------------------------------------------------------------
// 渠道排他硬门禁（严禁借道 Flow / gflow / 开发者付费 API / 回环测试桥）
// ------------------------------------------------------------

export function assertExclusiveAiStudioVideoChannel(
  rawChannel: string | null | undefined,
  label = "执行渠道",
): "aistudio_web" {
  if (rawChannel === undefined || rawChannel === null || rawChannel.trim() === "") {
    return CHANNEL_LOCKED;
  }
  const normalized = rawChannel.trim().toLowerCase();
  if (
    PROHIBITED_VIDEO_CHANNELS.has(normalized) ||
    normalized.includes("flow") ||
    normalized.includes("gflow") ||
    normalized.includes("veo") ||
    normalized.includes("developer_api") ||
    normalized.includes("gemini_api") ||
    normalized.includes("paid_api") ||
    normalized.includes("api_key") ||
    normalized.includes("loopback")
  ) {
    throw new HubError({
      code: HUB_ERROR_CODES.CHANNEL_CHANGED,
      message: `已硬性拒绝非 AI Studio 会员视频${sanitizeDisplayText(label, 24)}（${sanitizeDisplayText(rawChannel, 64)}）：严禁借道 Flow 视频渠道、Flow 积分、Flow 产物、开发者付费 API 或回环测试桥。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "仅允许使用经 R20 门禁核验的 AI Studio 会员网页通道（aistudio_web）。",
    });
  }
  if (normalized !== "aistudio_web" && normalized !== "aistudio_web_membership") {
    throw new HubError({
      code: HUB_ERROR_CODES.CHANNEL_CHANGED,
      message: `不支持的视频${sanitizeDisplayText(label, 24)}（${sanitizeDisplayText(rawChannel, 64)}）：必须严格锁定为 aistudio_web。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请移除非 AI Studio 渠道覆盖参数并保持默认 aistudio_web。",
    });
  }
  return CHANNEL_LOCKED;
}

/**
 * 断言视频理解通过绝不能替代视频创作就绪或通过。
 */
export function assertUnderstandingCannotSubstituteCreation(
  status: AiStudioVideoDualStatus,
): { creationIndependent: true; creationReady: boolean; reason: string } {
  const creationReady =
    status.creation.productionUnlocked &&
    status.creation.availabilityStatus === "verified_isolated" &&
    status.creation.billingEligible &&
    status.creation.nonPaidConfirmed;

  if (!creationReady && status.understanding.lastRunState === "completed_verified") {
    return {
      creationIndependent: true,
      creationReady: false,
      reason:
        "视频理解已通过验证，但视频创作仍须独立核实 AI Studio 会员端新视频创作资格、非付费状态与真实成片，绝不得以理解结果替代创作验收。",
    };
  }
  return {
    creationIndependent: true,
    creationReady,
    reason: creationReady
      ? "视频创作已完成自身独立的资格、非付费与隔离通道核验。"
      : status.creation.blockedReason ?? "视频创作尚未完成独立核验。",
  };
}

// ------------------------------------------------------------
// MP4 / WebM 真实容器元数据解析（durationMs / width / height）
// ------------------------------------------------------------

function readUInt32BE(buf: Uint8Array, offset: number): number {
  return (
    (((buf[offset]! << 24) >>> 0) |
      (buf[offset + 1]! << 16) |
      (buf[offset + 2]! << 8) |
      buf[offset + 3]!) >>>
    0
  );
}

function readBigUInt64BE(buf: Uint8Array, offset: number): bigint {
  return (BigInt(readUInt32BE(buf, offset)) << 32n) | BigInt(readUInt32BE(buf, offset + 4));
}

function readFourcc(buf: Uint8Array, offset: number): string {
  return Buffer.from(buf.subarray(offset, offset + 4)).toString("ascii");
}

function parseMp4BoxesInRange(
  buf: Uint8Array,
  start: number,
  end: number,
  onBox: (type: string, payloadStart: number, boxEnd: number) => void,
): void {
  let cursor = start;
  while (cursor + 8 <= end) {
    const size32 = readUInt32BE(buf, cursor);
    const type = readFourcc(buf, cursor + 4);
    let headerSize = 8;
    let boxSize = size32;
    if (size32 === 1) {
      if (cursor + 16 > end) break;
      const size64 = readBigUInt64BE(buf, cursor + 8);
      if (size64 < 16n) break;
      headerSize = 16;
      boxSize = Number(size64);
    } else if (size32 === 0) {
      boxSize = end - cursor;
    }
    if (boxSize < headerSize || cursor + boxSize > end) break;
    onBox(type, cursor + headerSize, cursor + boxSize);
    cursor += boxSize;
  }
}

function extractMp4Metadata(buf: Uint8Array): VideoContainerMetadata {
  let durationMs: number | null = null;
  let width: number | null = null;
  let height: number | null = null;

  parseMp4BoxesInRange(buf, 0, buf.length, (type, payloadStart, boxEnd) => {
    if (type !== "moov") return;
    parseMp4BoxesInRange(buf, payloadStart, boxEnd, (childType, cStart, cEnd) => {
      if (childType === "mvhd" && cEnd - cStart >= 20) {
        const version = buf[cStart]!;
        if (version === 0 && cEnd - cStart >= 20) {
          const timescale = readUInt32BE(buf, cStart + 12);
          const duration = readUInt32BE(buf, cStart + 16);
          if (timescale > 0 && duration > 0) {
            durationMs = Math.round((duration / timescale) * 1000);
          }
        } else if (version === 1 && cEnd - cStart >= 32) {
          const timescale = readUInt32BE(buf, cStart + 20);
          const duration = readBigUInt64BE(buf, cStart + 24);
          if (timescale > 0 && duration > 0n) {
            durationMs = Math.round((Number(duration) / timescale) * 1000);
          }
        }
      } else if (childType === "trak") {
        parseMp4BoxesInRange(buf, cStart, cEnd, (tType, tStart, tEnd) => {
          if (tType !== "tkhd" || tEnd - tStart < 84) return;
          const version = buf[tStart]!;
          const widthOffset = version === 1 ? tStart + 88 : tStart + 76;
          if (widthOffset + 8 <= tEnd) {
            const wFixed = readUInt32BE(buf, widthOffset);
            const hFixed = readUInt32BE(buf, widthOffset + 4);
            const w = wFixed >>> 16;
            const h = hFixed >>> 16;
            if (w > 0 && h > 0) {
              width = w;
              height = h;
            }
          }
        });
      }
    });
  });

  return { durationMs, width, height, fps: null };
}

function readEbmlVint(
  buf: Uint8Array,
  offset: number,
  stripMarker: boolean,
): { value: number; byteLength: number } | null {
  if (offset >= buf.length) return null;
  const first = buf[offset]!;
  if (first === 0) return null;
  let width = 1;
  let mask = 0x80;
  while ((first & mask) === 0 && width <= 8) {
    mask >>= 1;
    width += 1;
  }
  if (width > 8 || offset + width > buf.length) return null;
  let val = BigInt(stripMarker ? first & (mask - 1) : first);
  for (let i = 1; i < width; i += 1) {
    val = (val << 8n) | BigInt(buf[offset + i]!);
  }
  if (val > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return { value: Number(val), byteLength: width };
}

function readBigUIntBE(buf: Uint8Array, start: number, len: number): number {
  let out = 0n;
  for (let i = 0; i < len; i += 1) {
    out = (out << 8n) | BigInt(buf[start + i]!);
  }
  return Number(out);
}

function readEbmlFloatBE(buf: Uint8Array, start: number, len: number): number | null {
  if (len === 4 && start + 4 <= buf.length) {
    return Buffer.from(buf.subarray(start, start + 4)).readFloatBE(0);
  }
  if (len === 8 && start + 8 <= buf.length) {
    return Buffer.from(buf.subarray(start, start + 8)).readDoubleBE(0);
  }
  return null;
}

function extractWebmMetadata(buf: Uint8Array): VideoContainerMetadata {
  let timecodeScale = 1_000_000; // WebM default: 1ms per tick
  let rawDuration: number | null = null;
  let width: number | null = null;
  let height: number | null = null;

  const parseChildren = (start: number, end: number, depth: number): void => {
    if (depth > 4) return;
    let cursor = start;
    while (cursor < end) {
      const idVint = readEbmlVint(buf, cursor, false);
      if (!idVint) break;
      const sizeVint = readEbmlVint(buf, cursor + idVint.byteLength, true);
      if (!sizeVint) break;
      const payloadStart = cursor + idVint.byteLength + sizeVint.byteLength;
      const isUnknown = sizeVint.value === (1 << (7 * sizeVint.byteLength)) - 1;
      const payloadEnd = isUnknown ? end : Math.min(end, payloadStart + sizeVint.value);
      const id = idVint.value;

      if (id === 0x18538067 || id === 0x1549a966 || id === 0x1654ae6b || id === 0xae || id === 0xe0) {
        // Segment / Info / Tracks / TrackEntry / Video
        parseChildren(payloadStart, payloadEnd, depth + 1);
      } else if (id === 0x2ad7b1 && payloadEnd - payloadStart >= 1 && payloadEnd - payloadStart <= 8) {
        const val = readBigUIntBE(buf, payloadStart, payloadEnd - payloadStart);
        if (val > 0) timecodeScale = val;
      } else if (id === 0x4489) {
        const dur = readEbmlFloatBE(buf, payloadStart, payloadEnd - payloadStart);
        if (dur !== null && Number.isFinite(dur) && dur > 0) {
          rawDuration = dur;
        }
      } else if (id === 0xb0 && payloadEnd - payloadStart >= 1 && payloadEnd - payloadStart <= 8) {
        const w = readBigUIntBE(buf, payloadStart, payloadEnd - payloadStart);
        if (w > 0) width = w;
      } else if (id === 0xba && payloadEnd - payloadStart >= 1 && payloadEnd - payloadStart <= 8) {
        const h = readBigUIntBE(buf, payloadStart, payloadEnd - payloadStart);
        if (h > 0) height = h;
      }

      if (payloadEnd <= cursor) break;
      cursor = payloadEnd;
    }
  };

  parseChildren(0, buf.length, 0);

  const durationMs =
    rawDuration !== null && timecodeScale > 0
      ? Math.round((rawDuration * timecodeScale) / 1_000_000)
      : null;

  return { durationMs, width, height, fps: null };
}

export function extractVideoContainerMetadata(
  bytes: Uint8Array,
  format: "mp4" | "webm",
): VideoContainerMetadata {
  if (format === "mp4") return extractMp4Metadata(bytes);
  return extractWebmMetadata(bytes);
}

/**
 * 综合校验 MP4/WebM 容器魔数、结构完整性、SHA-256 与时长/分辨率元数据。
 */
export function inspectMemberVideoBytes(
  bytes: Uint8Array,
  options: {
    expectedSha256?: string | null;
    allowedFormats?: readonly ("mp4" | "webm")[];
    fallbackDurationMs?: number | null;
    fallbackWidth?: number | null;
    fallbackHeight?: number | null;
    fps?: number | null;
  } = {},
): {
  ok: boolean;
  spec: AiStudioVideoSpec | null;
  sha256: string;
  sizeBytes: number;
  issues: string[];
} {
  const container = inspectFlowVideoBytes(bytes, {
    expectedSha256: options.expectedSha256,
    allowedFormats: options.allowedFormats ?? ["mp4", "webm"],
  });
  const issues = [...container.issues];

  if (!container.ok || (container.format !== "mp4" && container.format !== "webm")) {
    return {
      ok: false,
      spec: null,
      sha256: container.sha256,
      sizeBytes: container.sizeBytes,
      issues: issues.length > 0 ? issues : ["容器格式不是合法 MP4 或 WebM。"],
    };
  }

  const meta = extractVideoContainerMetadata(bytes, container.format);
  const durationMs = meta.durationMs ?? options.fallbackDurationMs ?? null;
  const width = meta.width ?? options.fallbackWidth ?? null;
  const height = meta.height ?? options.fallbackHeight ?? null;

  if (durationMs === null || !Number.isFinite(durationMs) || durationMs <= 0) {
    issues.push("无法从视频容器核验有效时长（durationMs 必须大于 0）。");
  }
  if (
    options.fallbackWidth !== undefined &&
    (width === null || !Number.isFinite(width) || width <= 0)
  ) {
    issues.push("视频宽度无效。");
  }
  if (
    options.fallbackHeight !== undefined &&
    (height === null || !Number.isFinite(height) || height <= 0)
  ) {
    issues.push("视频高度无效。");
  }

  if (issues.length > 0 || durationMs === null) {
    return {
      ok: false,
      spec: null,
      sha256: container.sha256,
      sizeBytes: container.sizeBytes,
      issues,
    };
  }

  const spec: AiStudioVideoSpec = {
    format: container.format,
    mimeType: container.format === "mp4" ? "video/mp4" : "video/webm",
    sizeBytes: container.sizeBytes,
    sha256: container.sha256,
    durationMs: Math.round(durationMs),
    width: width && width > 0 ? Math.round(width) : 0,
    height: height && height > 0 ? Math.round(height) : 0,
    fps: options.fps ?? meta.fps ?? null,
    majorBrand: container.majorBrand,
    boxes: container.boxes,
  };

  return {
    ok: true,
    spec,
    sha256: container.sha256,
    sizeBytes: container.sizeBytes,
    issues: [],
  };
}

// ------------------------------------------------------------
// 严格分镜时间点校验（必须严格落在 [0, durationMs]）
// ------------------------------------------------------------

export function validateStoryboardShotsStrictly(
  rawShots: VideoUnderstandingTransportResponse["storyboardShots"],
  durationMs: number,
): AiStudioVideoStoryboardShot[] {
  const safeDuration = Number.isFinite(durationMs) && durationMs > 0 ? Math.round(durationMs) : 0;
  return (rawShots ?? []).slice(0, 100).map((raw, idx) => {
    const shotIndex =
      typeof raw.shotIndex === "number" && Number.isInteger(raw.shotIndex) && raw.shotIndex >= 0
        ? raw.shotIndex
        : idx;
    const description = sanitizeDisplayText(raw.description || `分镜 ${shotIndex + 1}`, 240);
    const contentCheckSummary = raw.contentCheckSummary
      ? sanitizeDisplayText(raw.contentCheckSummary, 240)
      : null;

    const rawStart = raw.startMs;
    const rawEnd = raw.endMs;
    const startValid =
      typeof rawStart === "number" && Number.isFinite(rawStart) && rawStart >= 0;
    const endValid =
      typeof rawEnd === "number" && Number.isFinite(rawEnd) && rawEnd >= 0;

    if (!startValid || !endValid) {
      return {
        shotIndex,
        startMs: null,
        endMs: null,
        timestampStatus: "unknown",
        description,
        contentCheckSummary,
        validationNote: "分镜时间点缺失或非法，已如实标记为未知。",
      };
    }

    const startRounded = Math.round(rawStart);
    const endRounded = Math.round(rawEnd);

    if (startRounded > endRounded) {
      return {
        shotIndex,
        startMs: null,
        endMs: null,
        timestampStatus: "unknown",
        description,
        contentCheckSummary,
        validationNote: `分镜起止时间倒置（${startRounded}ms > ${endRounded}ms），已如实标记为未知。`,
      };
    }

    if (endRounded > safeDuration || startRounded > safeDuration) {
      return {
        shotIndex,
        startMs: null,
        endMs: null,
        timestampStatus: "unknown",
        description,
        contentCheckSummary,
        validationNote: `分镜时间点超出源视频总时长（${startRounded}–${endRounded}ms > ${safeDuration}ms），已如实标记为未知。`,
      };
    }

    return {
      shotIndex,
      startMs: startRounded,
      endMs: endRounded,
      timestampStatus: "verified",
      description,
      contentCheckSummary,
      validationNote: null,
    };
  });
}

// ------------------------------------------------------------
// 安全路径检查与原子 .part 写入
// ------------------------------------------------------------

function assertAuthorizedVideoPath(
  filePath: string,
  authorizedDirs: readonly string[],
): string {
  if (!filePath || !filePath.trim()) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "缺少待理解的视频文件路径。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请选择位于授权目录内的 MP4 或 WebM 视频文件。",
    });
  }
  if (!authorizedDirs || authorizedDirs.length === 0) {
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: "未配置授权视频目录，已拒绝读取与上传（uploadCalls=0）。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请先授予包含目标视频文件的目录范围。",
    });
  }
  const resolved = path.resolve(filePath.trim());
  const normalizedResolved = resolved.toLowerCase();
  const allowed = authorizedDirs.some((dir) => {
    const base = path.resolve(dir).toLowerCase();
    const withSep = base.endsWith(path.sep) ? base : base + path.sep;
    return normalizedResolved === base || normalizedResolved.startsWith(withSep);
  });
  if (!allowed) {
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: "目标视频文件不在授权目录范围内，已拒绝读取与上传（uploadCalls=0）。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请将视频文件放在已授权目录内或重新确认目录授权。",
    });
  }
  if (!fs.existsSync(resolved)) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "目标视频文件不存在，已拒绝上传（uploadCalls=0）。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请核对文件是否存在后重试。",
    });
  }
  const realResolved = fs.realpathSync(resolved).toLowerCase();
  const realAllowed = authorizedDirs.some((dir) => {
    try {
      const realBase = fs.realpathSync(path.resolve(dir)).toLowerCase();
      const withSep = realBase.endsWith(path.sep) ? realBase : realBase + path.sep;
      return realResolved === realBase || realResolved.startsWith(withSep);
    } catch {
      return false;
    }
  });
  if (!realAllowed) {
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: "目标视频文件真实路径（符号链接目标）超出授权目录，已拒绝读取与上传。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请选择实际位于授权目录内的常规视频文件。",
    });
  }
  const stat = fs.statSync(resolved);
  if (!stat.isFile()) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "目标路径不是有效文件。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请指定具体的 MP4 或 WebM 文件。",
    });
  }
  const ext = path.extname(resolved).toLowerCase();
  if (!ALLOWED_VIDEO_EXTENSIONS.has(ext)) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: `不支持的视频文件扩展名（${ext || "无"}），仅允许 MP4 / WebM。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请选择 .mp4 或 .webm 格式的视频文件。",
    });
  }
  if (stat.size <= 0 || stat.size > MAX_VIDEO_BYTES) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message:
        stat.size <= 0
          ? "目标视频文件为空（0 字节），已拒绝上传。"
          : `视频文件超出单文件上限（${MAX_VIDEO_BYTES} B），已拒绝上传。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请压缩或截取合规大小的视频片段后重试。",
    });
  }
  return resolved;
}

function writeVideoAtomicallyWithPart(
  outputDir: string,
  runId: string,
  format: "mp4" | "webm",
  bytes: Uint8Array,
): { filePath: string; fileName: string } {
  const safeDir = path.resolve(outputDir);
  fs.mkdirSync(safeDir, { recursive: true });
  const safeRunId = runId.replace(/[^a-zA-Z0-9_-]/g, "");
  const fileName = `aistudio-video-${safeRunId}.${format}`;
  const finalPath = path.join(safeDir, fileName);
  const partPath = `${finalPath}.part`;

  if (fs.existsSync(finalPath)) {
    const suffix = crypto.randomBytes(3).toString("hex");
    const altName = `aistudio-video-${safeRunId}-${suffix}.${format}`;
    const altFinal = path.join(safeDir, altName);
    const altPart = `${altFinal}.part`;
    const fd = fs.openSync(altPart, "wx");
    try {
      fs.writeFileSync(fd, bytes);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(altPart, altFinal);
    return { filePath: altFinal, fileName: altName };
  }

  const fd = fs.openSync(partPath, "wx");
  try {
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
  } catch (err) {
    fs.closeSync(fd);
    try {
      fs.unlinkSync(partPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
  fs.closeSync(fd);
  fs.renameSync(partPath, finalPath);
  return { filePath: finalPath, fileName };
}

// ------------------------------------------------------------
// SQLite 行映射
// ------------------------------------------------------------

function safeParseJson<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function mapRowToRunRecord(row: VideoMemberRunRow): AiStudioVideoMemberRunRecord {
  return {
    runId: row.run_id,
    projectId: row.project_id,
    capabilityId: row.capability_id,
    requestKey: row.request_key,
    state: row.state,
    submissionPhase: row.submission_phase,
    channelLocked: row.channel_locked,
    accountAlias: row.account_alias,
    modelName: row.model_name,
    promptText: row.prompt_text,
    sourceArtifactSha256: row.source_artifact_sha256,
    sourceDurationMs: row.source_duration_ms,
    sourceFormat: row.source_format,
    sourceDisplayName: row.source_display_name,
    uploadCalls: row.upload_calls,
    storyboardShots: safeParseJson<AiStudioVideoStoryboardShot[]>(row.storyboard_shots_json, []),
    summaryText: row.summary_text,
    outputSpec: safeParseJson<AiStudioVideoSpec | null>(row.output_spec_json, null),
    outputFileName: row.output_file_name,
    outputSha256: row.output_sha256,
    remoteSessionRef: row.remote_session_ref,
    remoteTaskRef: row.remote_task_ref,
    flowCrossChargeCount: 0,
    paidApiFallbackCount: 0,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function upsertVideoRun(db: DatabaseSync, record: AiStudioVideoMemberRunRecord): void {
  ensureAiStudioVideoMemberSchema(db);
  db.prepare(
    `INSERT INTO aistudio_video_member_runs (
      run_id, project_id, capability_id, request_key, state, submission_phase,
      channel_locked, account_alias, model_name, prompt_text,
      source_artifact_sha256, source_duration_ms, source_format, source_display_name,
      upload_calls, storyboard_shots_json, summary_text,
      output_spec_json, output_file_name, output_sha256,
      remote_session_ref, remote_task_ref, error_code, error_message,
      created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(run_id) DO UPDATE SET
      state = excluded.state,
      submission_phase = excluded.submission_phase,
      upload_calls = excluded.upload_calls,
      storyboard_shots_json = excluded.storyboard_shots_json,
      summary_text = excluded.summary_text,
      output_spec_json = excluded.output_spec_json,
      output_file_name = excluded.output_file_name,
      output_sha256 = excluded.output_sha256,
      remote_session_ref = COALESCE(excluded.remote_session_ref, aistudio_video_member_runs.remote_session_ref),
      remote_task_ref = COALESCE(excluded.remote_task_ref, aistudio_video_member_runs.remote_task_ref),
      error_code = excluded.error_code,
      error_message = excluded.error_message,
      updated_at = excluded.updated_at`,
  ).run(
    record.runId,
    record.projectId,
    record.capabilityId,
    record.requestKey,
    record.state,
    record.submissionPhase,
    record.channelLocked,
    record.accountAlias,
    record.modelName,
    record.promptText,
    record.sourceArtifactSha256,
    record.sourceDurationMs,
    record.sourceFormat,
    record.sourceDisplayName,
    record.uploadCalls,
    JSON.stringify(record.storyboardShots),
    record.summaryText,
    record.outputSpec ? JSON.stringify(record.outputSpec) : null,
    record.outputFileName,
    record.outputSha256,
    record.remoteSessionRef,
    record.remoteTaskRef,
    record.errorCode,
    record.errorMessage,
    record.createdAt,
    record.updatedAt,
  );
}

function getRunByRequestKey(
  db: DatabaseSync,
  projectId: string,
  requestKey: string,
): AiStudioVideoMemberRunRecord | null {
  ensureAiStudioVideoMemberSchema(db);
  const row = db
    .prepare(
      `SELECT * FROM aistudio_video_member_runs WHERE project_id = ? AND request_key = ? LIMIT 1`,
    )
    .get(projectId, requestKey) as unknown as VideoMemberRunRow | undefined;
  return row ? mapRowToRunRecord(row) : null;
}

function getRunById(
  db: DatabaseSync,
  projectId: string,
  runId: string,
): AiStudioVideoMemberRunRecord | null {
  ensureAiStudioVideoMemberSchema(db);
  const row = db
    .prepare(`SELECT * FROM aistudio_video_member_runs WHERE project_id = ? AND run_id = ? LIMIT 1`)
    .get(projectId, runId) as unknown as VideoMemberRunRow | undefined;
  return row ? mapRowToRunRecord(row) : null;
}

function listLatestRunsByCapability(
  db: DatabaseSync,
  projectId: string,
  capabilityId: AiStudioVideoCapabilityId,
  limit = 10,
): AiStudioVideoMemberRunRecord[] {
  ensureAiStudioVideoMemberSchema(db);
  const rows = db
    .prepare(
      `SELECT * FROM aistudio_video_member_runs
       WHERE project_id = ? AND capability_id = ?
       ORDER BY updated_at DESC, created_at DESC
       LIMIT ?`,
    )
    .all(projectId, capabilityId, limit) as unknown as VideoMemberRunRow[];
  return rows.map(mapRowToRunRecord);
}

// ------------------------------------------------------------
// 独立双能力状态查询（绝不以理解状态推导创作状态）
// ------------------------------------------------------------

export function getAiStudioVideoDualStatus(options: {
  projectId: string | null;
  store: AiStudioStore;
  memberConnector: AiStudioMemberConnector;
  clock?: () => Date;
  creationEligibilityOverride?: AiStudioVideoCreationEligibility | null;
}): AiStudioVideoDualStatus {
  const nowIso = (options.clock ?? (() => new Date()))().toISOString();
  const gate = options.memberConnector.evaluateProductionGate();
  const connStatus = options.memberConnector.getStatus(options.projectId);
  const memberGateState = connStatus.state;
  const memberGateLabel = AI_STUDIO_MEMBER_STATE_LABELS[memberGateState];

  const understandReadiness = options.memberConnector.assertReadyForToolExecution({
    projectId: options.projectId,
    toolId: "video_understand",
  });
  const createReadiness = options.memberConnector.assertReadyForToolExecution({
    projectId: options.projectId,
    toolId: "video_create",
  });

  const db = options.store.getDatabase();
  const understandRuns = options.projectId
    ? listLatestRunsByCapability(db, options.projectId, "understand_video", 10)
    : [];
  const createRuns = options.projectId
    ? listLatestRunsByCapability(db, options.projectId, "create_video", 10)
    : [];

  const latestUnderstand = understandRuns[0] ?? null;
  const latestCreate = createRuns[0] ?? null;

  const understandVerifiedShots = latestUnderstand
    ? latestUnderstand.storyboardShots.filter((s) => s.timestampStatus === "verified").length
    : 0;
  const understandUnknownShots = latestUnderstand
    ? latestUnderstand.storyboardShots.filter((s) => s.timestampStatus === "unknown").length
    : 0;
  const totalUploads = understandRuns.reduce((acc, r) => acc + r.uploadCalls, 0);

  const understandAvailability: AiStudioVideoAvailabilityStatus =
    !gate.unlocked && connStatus.executionMode === "production"
      ? "r04_blocked"
      : understandReadiness.allowed
        ? "verified_isolated"
        : "paused_gate";

  const understanding: AiStudioVideoUnderstandingStatus = {
    capabilityId: "understand_video",
    memberGateState,
    memberGateLabel,
    productionUnlocked: gate.unlocked,
    availabilityStatus: understandAvailability,
    liveOnlineStatus: "NOT_RUN",
    channelLocked: CHANNEL_LOCKED,
    disclosureRequiredBeforeUpload: true,
    lastRunId: latestUnderstand?.runId ?? null,
    lastRunState: latestUnderstand?.state ?? (understandAvailability === "r04_blocked" ? "r04_blocked" : "not_run"),
    lastSourceSha256: latestUnderstand?.sourceArtifactSha256 ?? null,
    lastDurationMs: latestUnderstand?.sourceDurationMs ?? null,
    verifiedShotCount: understandVerifiedShots,
    unknownShotCount: understandUnknownShots,
    uploadCount: totalUploads,
    blockedReason: understandReadiness.allowed ? null : understandReadiness.reason,
    updatedAt: latestUnderstand?.updatedAt ?? nowIso,
  };

  const pendingCreateUnknown = createRuns.filter(
    (r) => r.submissionPhase === "outcome_unknown" || r.state === "outcome_unknown",
  ).length;

  const createAvailability: AiStudioVideoAvailabilityStatus =
    !gate.unlocked && connStatus.executionMode === "production"
      ? "r04_blocked"
      : createReadiness.allowed
        ? "verified_isolated"
        : "paused_gate";

  const eligibility = options.creationEligibilityOverride ?? null;
  const createBillingEligible =
    createAvailability === "verified_isolated" && Boolean(eligibility?.eligible);
  const createNonPaidConfirmed =
    createAvailability === "verified_isolated" && Boolean(eligibility?.nonPaidConfirmed);

  const creation: AiStudioVideoCreationStatus = {
    capabilityId: "create_video",
    memberGateState,
    memberGateLabel,
    productionUnlocked: gate.unlocked,
    availabilityStatus: createAvailability,
    liveOnlineStatus: "NOT_RUN",
    channelLocked: CHANNEL_LOCKED,
    billingEligible: createBillingEligible,
    nonPaidConfirmed: createNonPaidConfirmed,
    quotaSummary:
      eligibility?.quotaSummary ??
      (createAvailability === "r04_blocked"
        ? "生产门禁未放行，会员端新视频创作资格与额度尚未核验。"
        : "需在提交前独立核实会员端新视频创作资格、非付费状态与用量。"),
    flowCrossChargeCount: 0,
    paidApiFallbackCount: 0,
    lastRunId: latestCreate?.runId ?? null,
    lastRunState: latestCreate?.state ?? (createAvailability === "r04_blocked" ? "r04_blocked" : "not_run"),
    lastOutputSha256: latestCreate?.outputSha256 ?? null,
    lastDurationMs: latestCreate?.outputSpec?.durationMs ?? null,
    lastResolution:
      latestCreate?.outputSpec && latestCreate.outputSpec.width > 0 && latestCreate.outputSpec.height > 0
        ? `${latestCreate.outputSpec.width}x${latestCreate.outputSpec.height}`
        : null,
    pendingOutcomeUnknownCount: pendingCreateUnknown,
    blockedReason: createReadiness.allowed ? null : createReadiness.reason,
    updatedAt: latestCreate?.updatedAt ?? nowIso,
  };

  // 自然中文摘要，不含工程字面量 NOT_RUN
  const understandText =
    understanding.availabilityStatus === "r04_blocked"
      ? "当前生产环境暂不可用（等待合规门禁放行）"
      : understanding.availabilityStatus === "verified_isolated"
        ? "已在隔离通道就绪（上传前仍须披露并经确认）"
        : "会话门禁未满足，暂已暂停";
  const createText =
    creation.availabilityStatus === "r04_blocked"
      ? "当前生产环境暂不可用（等待合规门禁放行，且不借道 Flow）"
      : creation.availabilityStatus === "verified_isolated"
        ? "已在隔离通道就绪（须独立核实非付费资格与用量）"
        : "会话门禁未满足，暂已暂停";

  const status: AiStudioVideoDualStatus = {
    ticketId: AI_STUDIO_VIDEO_MEMBER_TICKET_ID,
    projectId: options.projectId,
    platform: PLATFORM_ID,
    channelLocked: CHANNEL_LOCKED,
    r04Verdict: gate.assessment.overallVerdict,
    r04BlockingReasons: gate.blockingReasons,
    productionUnlocked: gate.unlocked,
    understanding,
    creation,
    understandingDoesNotSubstituteCreation: true,
    flowCrossChannelBlocked: true,
    flowCrossChargeCount: 0,
    paidApiFallbackCount: 0,
    loopbackFallbackCount: 0,
    requiresUserDeployServer: false,
    openTcpPort: false,
    summaryZh: `视频理解：${understandText}。视频创作：${createText}。两项能力严格分离，理解通过不代表创作可用；严禁借道 Flow 视频渠道或开发者付费接口。`,
    updatedAt: nowIso,
  };

  assertNoSensitiveLeakage(status);
  return status;
}

// ------------------------------------------------------------
// 能力一：视频理解（understand_video）
// ------------------------------------------------------------

export async function runMemberVideoUnderstanding(
  input: RunVideoUnderstandingInput,
  deps: AiStudioVideoMemberDeps,
): Promise<RunVideoUnderstandingResult> {
  const safeProjectId = validateProjectId(input.projectId);
  const now = () => (deps.clock ?? (() => new Date()))();
  const db = deps.store.getDatabase();
  ensureAiStudioVideoMemberSchema(db);
  if (deps.hubDb) {
    ensureSubmissionGuardSchema(deps.hubDb);
  }

  // 1. 严禁借道 Flow / gflow / 付费 API / 回环测试桥
  assertExclusiveAiStudioVideoChannel(input.executionChannel, "视频理解渠道");

  const safeRequestKey = input.requestKey.trim();
  if (!safeRequestKey) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "视频理解缺少幂等 requestKey。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请提供唯一的 requestKey。",
    });
  }
  const safePrompt = sanitizeMultilineText(input.promptText, MAX_PROMPT_CHARS);
  if (!safePrompt) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "视频理解提示词不能为空。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请输入需要分析的视频内容或分镜提取要求。",
    });
  }

  // 2. 先查既有 run，防止对 outcome_unknown / accepted / saved 盲目重投（R06 守卫）
  const existingRun = getRunByRequestKey(db, safeProjectId, safeRequestKey);
  if (existingRun) {
    if (deps.hubDb) {
      assertEligibleForUnsubmittedRetry(deps.hubDb, existingRun.runId, "understand_video");
    } else if (existingRun.submissionPhase !== "unsubmitted") {
      throw new HubError({
        code: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
        message: `原视频理解请求（${existingRun.runId}）当前处于「${existingRun.submissionPhase}」状态，严禁盲目重投。`,
        retryable: false,
        possibleCharge: true,
        nextAction: "请先调用 reconcileMemberVideoRun 核对原任务结果。",
      });
    }
  }

  // 3. 本地视频文件授权路径、MP4/WebM 容器魔数、时长与 SHA-256 校验（此时 uploadCalls 恒为 0）
  const resolvedPath = assertAuthorizedVideoPath(input.filePath, input.authorizedDirs);
  const rawBuf = fs.readFileSync(resolvedPath);
  const bytes = new Uint8Array(rawBuf.buffer, rawBuf.byteOffset, rawBuf.byteLength);
  const inspection = inspectMemberVideoBytes(bytes, {
    allowedFormats: ["mp4", "webm"],
    fallbackDurationMs: input.fallbackDurationMs ?? null,
  });
  if (!inspection.ok || !inspection.spec) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: `待理解视频文件校验未通过（未上传）：${inspection.issues.join("；")}`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请提供完整合法且含有效时长的 MP4 或 WebM 视频文件。",
    });
  }
  const sourceSpec = inspection.spec;
  const displayName = sanitizeDisplayText(path.basename(resolvedPath), 160);

  // 4. R20 会员门禁检查（默认生产环境严格 r04_blocked，uploadCalls=0）
  const readiness = deps.memberConnector.assertReadyForToolExecution({
    projectId: safeProjectId,
    toolId: "video_understand",
    requiredModel: input.requiredModel,
    expectedAccountAlias: input.expectedAccountAlias,
    executionChannel: input.executionChannel,
  });

  if (!readiness.allowed || !readiness.binding) {
    const dualStatus = getAiStudioVideoDualStatus({
      projectId: safeProjectId,
      store: deps.store,
      memberConnector: deps.memberConnector,
      clock: deps.clock,
    });
    return {
      ok: false,
      state: readiness.state === "r04_blocked" ? "r04_blocked" : "failed_verified",
      capabilityId: "understand_video",
      productionUnlocked: readiness.productionUnlocked,
      uploadCalls: 0,
      disclosure: null,
      run: null,
      storyboardShots: [],
      sourceArtifactSha256: sourceSpec.sha256,
      sourceDurationMs: sourceSpec.durationMs,
      errorCode: readiness.code ? String(readiness.code) : "MEMBER_GATE_BLOCKED",
      message: readiness.reason,
      dualStatus,
    };
  }

  // 5. 上传前披露与明确授权门禁（拒绝或未确认即 0 上传！）
  const disclosure: AiStudioVideoUploadDisclosure = {
    fileName: displayName,
    format: sourceSpec.format,
    sizeBytes: sourceSpec.sizeBytes,
    durationMs: sourceSpec.durationMs,
    sourceArtifactSha256: sourceSpec.sha256,
    destinationOrigin: "https://aistudio.google.com",
    accountAlias: readiness.binding.accountAlias,
    summary: `即将上传视频文件「${displayName}」（${sourceSpec.format.toUpperCase()} · ${sourceSpec.durationMs}ms · ${sourceSpec.sizeBytes} B · SHA-256 ${sourceSpec.sha256.slice(0, 12)}）至 AI Studio 网页账号 ${readiness.binding.accountAlias} 进行理解分析。`,
  };

  const nowIso = now().toISOString();
  if (input.disclosureRejected === true || input.disclosureConfirmed !== true) {
    const runId = existingRun?.runId ?? `vid-u-${crypto.randomBytes(6).toString("hex")}`;
    const state: AiStudioVideoExecutionState =
      input.disclosureRejected === true ? "cancelled_zero_upload" : "disclosure_pending";
    const runRecord: AiStudioVideoMemberRunRecord = {
      runId,
      projectId: safeProjectId,
      capabilityId: "understand_video",
      requestKey: safeRequestKey,
      state,
      submissionPhase: "unsubmitted",
      channelLocked: CHANNEL_LOCKED,
      accountAlias: readiness.binding.accountAlias,
      modelName: input.requiredModel ?? readiness.binding.activeModel,
      promptText: safePrompt,
      sourceArtifactSha256: sourceSpec.sha256,
      sourceDurationMs: sourceSpec.durationMs,
      sourceFormat: sourceSpec.format,
      sourceDisplayName: displayName,
      uploadCalls: 0,
      storyboardShots: [],
      summaryText: null,
      outputSpec: null,
      outputFileName: null,
      outputSha256: null,
      remoteSessionRef: readiness.binding.remoteSessionRef,
      remoteTaskRef: null,
      flowCrossChargeCount: 0,
      paidApiFallbackCount: 0,
      errorCode: input.disclosureRejected === true ? "USER_REJECTED_UPLOAD" : "DISCLOSURE_REQUIRED",
      errorMessage:
        input.disclosureRejected === true
          ? "用户拒绝上传前披露，已取消且未发起任何上传（uploadCalls=0）。"
          : "需用户明确确认上传前披露后才可执行上传（uploadCalls=0）。",
      createdAt: existingRun?.createdAt ?? nowIso,
      updatedAt: nowIso,
    };
    upsertVideoRun(db, runRecord);
    const dualStatus = getAiStudioVideoDualStatus({
      projectId: safeProjectId,
      store: deps.store,
      memberConnector: deps.memberConnector,
      clock: deps.clock,
    });
    return {
      ok: false,
      state,
      capabilityId: "understand_video",
      productionUnlocked: readiness.productionUnlocked,
      uploadCalls: 0,
      disclosure,
      run: runRecord,
      storyboardShots: [],
      sourceArtifactSha256: sourceSpec.sha256,
      sourceDurationMs: sourceSpec.durationMs,
      errorCode: runRecord.errorCode,
      message: runRecord.errorMessage ?? "上传前披露未确认，uploadCalls=0。",
      dualStatus,
    };
  }

  if (!deps.transport) {
    throw new HubError({
      code: HUB_ERROR_CODES.AUTO_RUN_UNAVAILABLE,
      message: "缺少受管 Native Messaging 视频理解传输通道，严禁回退回环测试桥、Flow 或付费 API。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请在隔离协议通道或已解锁的 Native Messaging 宿主下执行。",
    });
  }
  assertExclusiveAiStudioVideoChannel(deps.transport.channelOrigin, "传输通道来源");

  // 6. R06 提交前原子防重与生命周期固化
  const runId = existingRun?.runId ?? `vid-u-${crypto.randomBytes(6).toString("hex")}`;
  const modelName = input.requiredModel ?? readiness.binding.activeModel;
  const payloadFingerprint = crypto
    .createHash("sha256")
    .update(`${safeProjectId}|understand_video|${sourceSpec.sha256}|${safePrompt}|${modelName}`)
    .digest("hex");

  if (deps.hubDb) {
    deps.hubDb.runInTransaction((conn) => {
      const lock = acquireOrDeduplicateSubmissionInTx(conn, {
        projectId: safeProjectId,
        requestKey: safeRequestKey,
        payloadFingerprint,
        jobId: runId,
        createdAt: nowIso,
      });
      if (lock.deduplicated) {
        throw new HubError({
          code: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
          message: `幂等锁检测到重复请求（既有任务 ${lock.existingJobId}），已阻止重复上传与提交。`,
          retryable: false,
          possibleCharge: true,
          nextAction: "请先查对原任务结果，切勿盲目重投。",
        });
      }
      recordPreSubmitCommitmentInTx(conn, {
        jobId: runId,
        stepId: "understand_video",
        projectId: safeProjectId,
        requestKey: safeRequestKey,
        platform: PLATFORM_ID,
        submissionPhase: "outcome_unknown",
        resourceState: "none",
        remoteRef: readiness.binding!.remoteSessionRef,
        evidenceSummary: `视频理解提交前固化（来源 SHA-256 ${sourceSpec.sha256.slice(0, 12)}）。`,
        updatedAt: nowIso,
      });
    });
  }

  const pendingRun: AiStudioVideoMemberRunRecord = {
    runId,
    projectId: safeProjectId,
    capabilityId: "understand_video",
    requestKey: safeRequestKey,
    state: "outcome_unknown",
    submissionPhase: "outcome_unknown",
    channelLocked: CHANNEL_LOCKED,
    accountAlias: readiness.binding.accountAlias,
    modelName,
    promptText: safePrompt,
    sourceArtifactSha256: sourceSpec.sha256,
    sourceDurationMs: sourceSpec.durationMs,
    sourceFormat: sourceSpec.format,
    sourceDisplayName: displayName,
    uploadCalls: 1,
    storyboardShots: [],
    summaryText: null,
    outputSpec: null,
    outputFileName: null,
    outputSha256: null,
    remoteSessionRef: readiness.binding.remoteSessionRef,
    remoteTaskRef: null,
    flowCrossChargeCount: 0,
    paidApiFallbackCount: 0,
    errorCode: null,
    errorMessage: null,
    createdAt: existingRun?.createdAt ?? nowIso,
    updatedAt: nowIso,
  };
  upsertVideoRun(db, pendingRun);

  let response: VideoUnderstandingTransportResponse;
  try {
    response = await deps.transport.understandVideo({
      projectId: safeProjectId,
      requestKey: safeRequestKey,
      boundTabId: readiness.binding.boundTabId,
      remoteSessionRef: readiness.binding.remoteSessionRef,
      accountAlias: readiness.binding.accountAlias,
      modelName,
      promptText: safePrompt,
      fileName: displayName,
      format: sourceSpec.format,
      mimeType: sourceSpec.mimeType,
      bytes,
      sourceArtifactSha256: sourceSpec.sha256,
      durationMs: sourceSpec.durationMs,
    });
  } catch (err) {
    const errIso = now().toISOString();
    const errMsg = sanitizeDisplayText(err instanceof Error ? err.message : String(err), 240);
    const failedPending: AiStudioVideoMemberRunRecord = {
      ...pendingRun,
      state: "outcome_unknown",
      submissionPhase: "outcome_unknown",
      errorCode: "OUTCOME_UNKNOWN",
      errorMessage: `视频理解提交后连接中断或结果不明（严禁盲目重投）：${errMsg}`,
      updatedAt: errIso,
    };
    upsertVideoRun(db, failedPending);
    const dualStatus = getAiStudioVideoDualStatus({
      projectId: safeProjectId,
      store: deps.store,
      memberConnector: deps.memberConnector,
      clock: deps.clock,
    });
    return {
      ok: false,
      state: "outcome_unknown",
      capabilityId: "understand_video",
      productionUnlocked: readiness.productionUnlocked,
      uploadCalls: 1,
      disclosure,
      run: failedPending,
      storyboardShots: [],
      sourceArtifactSha256: sourceSpec.sha256,
      sourceDurationMs: sourceSpec.durationMs,
      errorCode: "OUTCOME_UNKNOWN",
      message: failedPending.errorMessage!,
      dualStatus,
    };
  }

  // 7. 严格核验来源渠道（严禁 Flow 产物）、来源文件 SHA-256 与分镜时间点范围 [0, durationMs]
  assertExclusiveAiStudioVideoChannel(response.channelOrigin, "回传来源");
  if (
    !response.sourceArtifactSha256 ||
    response.sourceArtifactSha256.trim().toLowerCase() !== sourceSpec.sha256.toLowerCase()
  ) {
    const errIso = now().toISOString();
    const mismatchRun: AiStudioVideoMemberRunRecord = {
      ...pendingRun,
      state: "failed_verified",
      submissionPhase: "saved",
      errorCode: "SOURCE_PROVENANCE_MISMATCH",
      errorMessage: "远端回传的视频理解来源 SHA-256 与本地源文件不匹配，已拒绝采信。",
      updatedAt: errIso,
    };
    upsertVideoRun(db, mismatchRun);
    if (deps.hubDb) {
      deps.hubDb.runInTransaction((conn) => {
        transitionSubmissionLifecycleInTx(conn, {
          jobId: runId,
          stepId: "understand_video",
          submissionPhase: "saved",
          evidenceSummary: "远端回传来源 SHA-256 不一致，已拒绝采信。",
          updatedAt: errIso,
        });
      });
    }
    const dualStatus = getAiStudioVideoDualStatus({
      projectId: safeProjectId,
      store: deps.store,
      memberConnector: deps.memberConnector,
      clock: deps.clock,
    });
    return {
      ok: false,
      state: "failed_verified",
      capabilityId: "understand_video",
      productionUnlocked: readiness.productionUnlocked,
      uploadCalls: 1,
      disclosure,
      run: mismatchRun,
      storyboardShots: [],
      sourceArtifactSha256: sourceSpec.sha256,
      sourceDurationMs: sourceSpec.durationMs,
      errorCode: "SOURCE_PROVENANCE_MISMATCH",
      message: mismatchRun.errorMessage!,
      dualStatus,
    };
  }

  const shots = validateStoryboardShotsStrictly(response.storyboardShots, sourceSpec.durationMs);
  const verifiedCount = shots.filter((s) => s.timestampStatus === "verified").length;
  const unknownCount = shots.filter((s) => s.timestampStatus === "unknown").length;
  const summaryText = sanitizeMultilineText(response.summaryText, 8_000);
  const doneIso = now().toISOString();

  const completedRun: AiStudioVideoMemberRunRecord = {
    ...pendingRun,
    state: "completed_verified",
    submissionPhase: "saved",
    modelName: response.modelName ? sanitizeDisplayText(response.modelName, 80) : modelName,
    storyboardShots: shots,
    summaryText,
    remoteSessionRef: response.remoteSessionRef ?? readiness.binding.remoteSessionRef,
    remoteTaskRef: response.remoteTaskRef ?? null,
    errorCode: null,
    errorMessage: null,
    updatedAt: doneIso,
  };
  upsertVideoRun(db, completedRun);
  if (deps.hubDb) {
    deps.hubDb.runInTransaction((conn) => {
      transitionSubmissionLifecycleInTx(conn, {
        jobId: runId,
        stepId: "understand_video",
        submissionPhase: "saved",
        remoteRef: completedRun.remoteTaskRef ?? completedRun.remoteSessionRef,
        evidenceSummary: `视频理解完成并核对来源 SHA-256（有效分镜时间点 ${verifiedCount}，未知 ${unknownCount}）。`,
        updatedAt: doneIso,
      });
    });
  }

  const dualStatus = getAiStudioVideoDualStatus({
    projectId: safeProjectId,
    store: deps.store,
    memberConnector: deps.memberConnector,
    clock: deps.clock,
  });

  const result: RunVideoUnderstandingResult = {
    ok: true,
    state: "completed_verified",
    capabilityId: "understand_video",
    productionUnlocked: readiness.productionUnlocked,
    uploadCalls: 1,
    disclosure,
    run: completedRun,
    storyboardShots: shots,
    sourceArtifactSha256: sourceSpec.sha256,
    sourceDurationMs: sourceSpec.durationMs,
    errorCode: null,
    message: `已完成视频理解并绑定源文件 SHA-256 ${sourceSpec.sha256.slice(0, 12)}（有效时间点分镜 ${verifiedCount} 个，越界/未知 ${unknownCount} 个）。注意：视频理解通过不代表视频创作已通过。`,
    dualStatus,
  };
  assertNoSensitiveLeakage(result);
  return result;
}

// ------------------------------------------------------------
// 能力二：视频创作（create_video）— 独立资格核验、严禁借道 Flow、R06 防重
// ------------------------------------------------------------

export async function runMemberVideoCreation(
  input: RunVideoCreationInput,
  deps: AiStudioVideoMemberDeps,
): Promise<RunVideoCreationResult> {
  const safeProjectId = validateProjectId(input.projectId);
  const now = () => (deps.clock ?? (() => new Date()))();
  const db = deps.store.getDatabase();
  ensureAiStudioVideoMemberSchema(db);
  if (deps.hubDb) {
    ensureSubmissionGuardSchema(deps.hubDb);
  }

  // 1. 严禁借道 Flow / gflow / Flow 产物 / 付费 API / 回环测试桥
  assertExclusiveAiStudioVideoChannel(input.executionChannel, "视频创作渠道");
  if (input.sourceArtifactOrigin) {
    assertExclusiveAiStudioVideoChannel(input.sourceArtifactOrigin, "产物来源");
  }

  const safeRequestKey = input.requestKey.trim();
  if (!safeRequestKey) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "视频创作缺少幂等 requestKey。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请提供唯一的 requestKey。",
    });
  }
  const safePrompt = sanitizeMultilineText(input.promptText, MAX_PROMPT_CHARS);
  if (!safePrompt) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "视频创作提示词不能为空。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请输入目标视频画面与运镜描述。",
    });
  }

  // 2. 先查既有 run，严禁对 outcome_unknown / accepted / saved 盲目重投（R06 守卫）
  const existingRun = getRunByRequestKey(db, safeProjectId, safeRequestKey);
  if (existingRun) {
    if (deps.hubDb) {
      assertEligibleForUnsubmittedRetry(deps.hubDb, existingRun.runId, "create_video");
    } else if (existingRun.submissionPhase !== "unsubmitted") {
      throw new HubError({
        code: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
        message: `原视频创作请求（${existingRun.runId}）当前处于「${existingRun.submissionPhase}」状态，严禁盲目重投。`,
        retryable: false,
        possibleCharge: true,
        nextAction: "请先调用 reconcileMemberVideoRun 查对原会话状态，切勿重复创建。",
      });
    }
  }

  // 3. 独立执行 R20 会员门禁检查（video_create 独立于 video_understand）
  const readiness = deps.memberConnector.assertReadyForToolExecution({
    projectId: safeProjectId,
    toolId: "video_create",
    requiredModel: input.requiredModel,
    expectedAccountAlias: input.expectedAccountAlias,
    executionChannel: input.executionChannel,
  });

  if (!readiness.allowed || !readiness.binding) {
    const dualStatus = getAiStudioVideoDualStatus({
      projectId: safeProjectId,
      store: deps.store,
      memberConnector: deps.memberConnector,
      clock: deps.clock,
    });
    return {
      ok: false,
      state: readiness.state === "r04_blocked" ? "r04_blocked" : "failed_verified",
      capabilityId: "create_video",
      productionUnlocked: readiness.productionUnlocked,
      eligibility: null,
      run: null,
      outputSpec: null,
      outputFilePath: null,
      outputFileName: null,
      flowCrossChargeCount: 0,
      paidApiFallbackCount: 0,
      errorCode: readiness.code ? String(readiness.code) : "MEMBER_GATE_BLOCKED",
      message: readiness.reason,
      dualStatus,
    };
  }

  if (!deps.transport) {
    throw new HubError({
      code: HUB_ERROR_CODES.AUTO_RUN_UNAVAILABLE,
      message: "缺少受管 Native Messaging 视频创作传输通道，严禁借道 Flow 视频渠道、回环测试桥或付费 API。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请在隔离协议通道或已解锁的 Native Messaging 宿主下执行。",
    });
  }
  assertExclusiveAiStudioVideoChannel(deps.transport.channelOrigin, "传输通道来源");

  // 4. 独立核实 AI Studio 会员端新视频创作资格、非付费状态与用量
  const modelName = input.requiredModel ?? readiness.binding.activeModel;
  const probe = await deps.transport.checkCreationEligibility({
    projectId: safeProjectId,
    boundTabId: readiness.binding.boundTabId,
    remoteSessionRef: readiness.binding.remoteSessionRef,
    accountAlias: readiness.binding.accountAlias,
    modelName,
  });
  assertExclusiveAiStudioVideoChannel(probe.channelOrigin, "资格核验渠道");
  assertExclusiveAiStudioVideoChannel(probe.billingChannel, "计费渠道");

  const eligibility: AiStudioVideoCreationEligibility = {
    eligible: probe.eligible === true,
    nonPaidConfirmed: probe.nonPaidConfirmed === true,
    billingChannel: "aistudio_web_membership",
    quotaSummary: sanitizeDisplayText(probe.quotaSummary || "用量未知", 200),
    quotaRemaining:
      typeof probe.quotaRemaining === "number" && Number.isFinite(probe.quotaRemaining)
        ? probe.quotaRemaining
        : null,
    reason: probe.reason ? sanitizeDisplayText(probe.reason, 200) : null,
    checkedAt: now().toISOString(),
  };

  if (!eligibility.eligible || !eligibility.nonPaidConfirmed) {
    const dualStatus = getAiStudioVideoDualStatus({
      projectId: safeProjectId,
      store: deps.store,
      memberConnector: deps.memberConnector,
      clock: deps.clock,
      creationEligibilityOverride: eligibility,
    });
    return {
      ok: false,
      state: "failed_verified",
      capabilityId: "create_video",
      productionUnlocked: readiness.productionUnlocked,
      eligibility,
      run: null,
      outputSpec: null,
      outputFilePath: null,
      outputFileName: null,
      flowCrossChargeCount: 0,
      paidApiFallbackCount: 0,
      errorCode: !eligibility.nonPaidConfirmed ? "BILLING_RISK_BLOCKED" : "CREATION_INELIGIBLE",
      message:
        eligibility.reason ??
        (!eligibility.nonPaidConfirmed
          ? "无法正面确认 AI Studio 会员端新视频创作为非付费状态，已阻止提交。"
          : "当前账号在 AI Studio 会员端不具备新视频创作资格，且严禁借道 Flow。"),
      dualStatus,
    };
  }

  // 5. R06 提交前原子幂等锁与 outcome_unknown 固化
  const runId = existingRun?.runId ?? `vid-c-${crypto.randomBytes(6).toString("hex")}`;
  const nowIso = now().toISOString();
  const payloadFingerprint = crypto
    .createHash("sha256")
    .update(`${safeProjectId}|create_video|${safePrompt}|${modelName}|${input.targetDurationMs ?? ""}`)
    .digest("hex");

  if (deps.hubDb) {
    deps.hubDb.runInTransaction((conn) => {
      const lock = acquireOrDeduplicateSubmissionInTx(conn, {
        projectId: safeProjectId,
        requestKey: safeRequestKey,
        payloadFingerprint,
        jobId: runId,
        createdAt: nowIso,
      });
      if (lock.deduplicated) {
        throw new HubError({
          code: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
          message: `幂等锁检测到重复视频创作请求（既有任务 ${lock.existingJobId}），已阻止重复提交与消费。`,
          retryable: false,
          possibleCharge: true,
          nextAction: "请先查对原会话状态，严禁盲目重投。",
        });
      }
      recordPreSubmitCommitmentInTx(conn, {
        jobId: runId,
        stepId: "create_video",
        projectId: safeProjectId,
        requestKey: safeRequestKey,
        platform: PLATFORM_ID,
        submissionPhase: "outcome_unknown",
        resourceState: "none",
        remoteRef: readiness.binding!.remoteSessionRef,
        evidenceSummary: "视频创作提交前固化（锁定 aistudio_web，严禁借道 Flow）。",
        updatedAt: nowIso,
      });
    });
  }

  const pendingRun: AiStudioVideoMemberRunRecord = {
    runId,
    projectId: safeProjectId,
    capabilityId: "create_video",
    requestKey: safeRequestKey,
    state: "outcome_unknown",
    submissionPhase: "outcome_unknown",
    channelLocked: CHANNEL_LOCKED,
    accountAlias: readiness.binding.accountAlias,
    modelName,
    promptText: safePrompt,
    sourceArtifactSha256: null,
    sourceDurationMs: null,
    sourceFormat: null,
    sourceDisplayName: null,
    uploadCalls: 0,
    storyboardShots: [],
    summaryText: null,
    outputSpec: null,
    outputFileName: null,
    outputSha256: null,
    remoteSessionRef: readiness.binding.remoteSessionRef,
    remoteTaskRef: null,
    flowCrossChargeCount: 0,
    paidApiFallbackCount: 0,
    errorCode: null,
    errorMessage: null,
    createdAt: existingRun?.createdAt ?? nowIso,
    updatedAt: nowIso,
  };
  upsertVideoRun(db, pendingRun);

  let response: VideoCreationTransportResponse;
  try {
    response = await deps.transport.createVideo({
      projectId: safeProjectId,
      requestKey: safeRequestKey,
      boundTabId: readiness.binding.boundTabId,
      remoteSessionRef: readiness.binding.remoteSessionRef,
      accountAlias: readiness.binding.accountAlias,
      modelName,
      promptText: safePrompt,
      targetFormat: input.allowedFormats?.[0],
      targetDurationMs: input.targetDurationMs,
      targetWidth: input.targetWidth,
      targetHeight: input.targetHeight,
    });
  } catch (err) {
    const errIso = now().toISOString();
    const errMsg = sanitizeDisplayText(err instanceof Error ? err.message : String(err), 240);
    const unknownRun: AiStudioVideoMemberRunRecord = {
      ...pendingRun,
      state: "outcome_unknown",
      submissionPhase: "outcome_unknown",
      errorCode: "OUTCOME_UNKNOWN",
      errorMessage: `视频创作提交后结果不明，已锁定仅允许查原会话对账（严禁盲目重投）：${errMsg}`,
      updatedAt: errIso,
    };
    upsertVideoRun(db, unknownRun);
    const dualStatus = getAiStudioVideoDualStatus({
      projectId: safeProjectId,
      store: deps.store,
      memberConnector: deps.memberConnector,
      clock: deps.clock,
      creationEligibilityOverride: eligibility,
    });
    return {
      ok: false,
      state: "outcome_unknown",
      capabilityId: "create_video",
      productionUnlocked: readiness.productionUnlocked,
      eligibility,
      run: unknownRun,
      outputSpec: null,
      outputFilePath: null,
      outputFileName: null,
      flowCrossChargeCount: 0,
      paidApiFallbackCount: 0,
      errorCode: "OUTCOME_UNKNOWN",
      message: unknownRun.errorMessage!,
      dualStatus,
    };
  }

  // 6. 硬校验返回产物来源（严禁 Flow / Veo / 付费 API 冒充）
  assertExclusiveAiStudioVideoChannel(response.channelOrigin, "成片来源渠道");

  // 7. 真实成片容器、时长、分辨率与 SHA-256 核验
  const inspection = inspectMemberVideoBytes(response.bytes, {
    expectedSha256: input.expectedSha256 ?? response.expectedSha256 ?? null,
    allowedFormats: input.allowedFormats ?? ["mp4", "webm"],
    fallbackDurationMs: response.durationMs ?? null,
    fallbackWidth: response.width ?? null,
    fallbackHeight: response.height ?? null,
    fps: response.fps ?? null,
  });

  const specIssues = [...inspection.issues];
  if (inspection.spec) {
    if (input.targetDurationMs !== undefined) {
      const tol = input.durationToleranceMs ?? 500;
      if (Math.abs(inspection.spec.durationMs - input.targetDurationMs) > tol) {
        specIssues.push(
          `成片时长不符合目标规格：预期 ${input.targetDurationMs}±${tol}ms，实测 ${inspection.spec.durationMs}ms。`,
        );
      }
    }
    if (input.minWidth !== undefined && inspection.spec.width < input.minWidth) {
      specIssues.push(`成片宽度不足：要求 ≥${input.minWidth}px，实测 ${inspection.spec.width}px。`);
    }
    if (input.minHeight !== undefined && inspection.spec.height < input.minHeight) {
      specIssues.push(`成片高度不足：要求 ≥${input.minHeight}px，实测 ${inspection.spec.height}px。`);
    }
  }

  if (!inspection.ok || !inspection.spec || specIssues.length > 0) {
    const failIso = now().toISOString();
    const failRun: AiStudioVideoMemberRunRecord = {
      ...pendingRun,
      state: "failed_verified",
      submissionPhase: "saved",
      remoteSessionRef: response.remoteSessionRef ?? readiness.binding.remoteSessionRef,
      remoteTaskRef: response.remoteTaskRef ?? null,
      errorCode: "OUTPUT_SPEC_INVALID",
      errorMessage: `成片规格核验未通过：${specIssues.join("；")}`,
      updatedAt: failIso,
    };
    upsertVideoRun(db, failRun);
    if (deps.hubDb) {
      deps.hubDb.runInTransaction((conn) => {
        transitionSubmissionLifecycleInTx(conn, {
          jobId: runId,
          stepId: "create_video",
          submissionPhase: "saved",
          evidenceSummary: failRun.errorMessage ?? "成片规格核验失败。",
          updatedAt: failIso,
        });
      });
    }
    const dualStatus = getAiStudioVideoDualStatus({
      projectId: safeProjectId,
      store: deps.store,
      memberConnector: deps.memberConnector,
      clock: deps.clock,
      creationEligibilityOverride: eligibility,
    });
    return {
      ok: false,
      state: "failed_verified",
      capabilityId: "create_video",
      productionUnlocked: readiness.productionUnlocked,
      eligibility,
      run: failRun,
      outputSpec: null,
      outputFilePath: null,
      outputFileName: null,
      flowCrossChargeCount: 0,
      paidApiFallbackCount: 0,
      errorCode: "OUTPUT_SPEC_INVALID",
      message: failRun.errorMessage!,
      dualStatus,
    };
  }

  // 8. 原子 .part 落盘
  const written = writeVideoAtomicallyWithPart(
    input.outputDir,
    runId,
    inspection.spec.format,
    response.bytes,
  );
  const doneIso = now().toISOString();

  const completedRun: AiStudioVideoMemberRunRecord = {
    ...pendingRun,
    state: "completed_verified",
    submissionPhase: "saved",
    outputSpec: inspection.spec,
    outputFileName: written.fileName,
    outputSha256: inspection.spec.sha256,
    remoteSessionRef: response.remoteSessionRef ?? readiness.binding.remoteSessionRef,
    remoteTaskRef: response.remoteTaskRef ?? null,
    summaryText: `AI Studio 会员视频成片已校验并原子保存（${inspection.spec.format.toUpperCase()} · ${inspection.spec.durationMs}ms · ${inspection.spec.width}x${inspection.spec.height} · SHA-256 ${inspection.spec.sha256.slice(0, 12)}）。`,
    errorCode: null,
    errorMessage: null,
    updatedAt: doneIso,
  };
  upsertVideoRun(db, completedRun);
  if (deps.hubDb) {
    deps.hubDb.runInTransaction((conn) => {
      transitionSubmissionLifecycleInTx(conn, {
        jobId: runId,
        stepId: "create_video",
        submissionPhase: "saved",
        remoteRef: completedRun.remoteTaskRef ?? completedRun.remoteSessionRef,
        evidenceSummary: `成片核验通过并保存（${written.fileName} · SHA-256 ${inspection.spec!.sha256.slice(0, 12)}）。`,
        updatedAt: doneIso,
      });
    });
  }

  const dualStatus = getAiStudioVideoDualStatus({
    projectId: safeProjectId,
    store: deps.store,
    memberConnector: deps.memberConnector,
    clock: deps.clock,
    creationEligibilityOverride: eligibility,
  });

  const result: RunVideoCreationResult = {
    ok: true,
    state: "completed_verified",
    capabilityId: "create_video",
    productionUnlocked: readiness.productionUnlocked,
    eligibility,
    run: completedRun,
    outputSpec: inspection.spec,
    outputFilePath: written.filePath,
    outputFileName: written.fileName,
    flowCrossChargeCount: 0,
    paidApiFallbackCount: 0,
    errorCode: null,
    message: `AI Studio 会员视频创作完成并校验通过（${inspection.spec.format.toUpperCase()} · ${inspection.spec.durationMs}ms · ${inspection.spec.width}x${inspection.spec.height} · Flow 跨渠道扣量=0）。`,
    dualStatus,
  };
  assertNoSensitiveLeakage(result);
  return result;
}

// ------------------------------------------------------------
// R06 对账恢复（只查原会话，绝不盲目重投或重新生成）
// ------------------------------------------------------------

export async function reconcileMemberVideoRun(
  input: ReconcileVideoRunInput,
  deps: AiStudioVideoMemberDeps,
): Promise<AiStudioVideoReconcileResult> {
  const safeProjectId = validateProjectId(input.projectId);
  assertExclusiveAiStudioVideoChannel(input.executionChannel, "对账渠道");
  const nowIso = (deps.clock ?? (() => new Date()))().toISOString();
  const db = deps.store.getDatabase();
  ensureAiStudioVideoMemberSchema(db);

  const run = input.runId
    ? getRunById(db, safeProjectId, input.runId)
    : input.requestKey
      ? getRunByRequestKey(db, safeProjectId, input.requestKey)
      : null;

  if (!run) {
    return {
      ok: false,
      runId: input.runId ?? null,
      capabilityId: null,
      requestKey: input.requestKey ?? null,
      remoteSessionRef: input.remoteSessionRef ?? null,
      remoteTaskRef: input.remoteTaskRef ?? null,
      previousPhase: null,
      resolvedPhase: null,
      resolvedState: "not_run",
      reconcileOnlyZeroRegeneration: true,
      resubmitBlocked: true,
      flowCrossChargeCount: 0,
      paidApiFallbackCount: 0,
      outputSpec: null,
      outputFileName: null,
      summary: "未找到对应的视频理解/创作记录，保持只读对账且绝不发起重投。",
      updatedAt: nowIso,
    };
  }

  const remoteSessionRef = input.remoteSessionRef ?? run.remoteSessionRef ?? "";
  const remoteTaskRef = input.remoteTaskRef ?? run.remoteTaskRef ?? null;

  if (!deps.transport || !remoteSessionRef) {
    return {
      ok: false,
      runId: run.runId,
      capabilityId: run.capabilityId,
      requestKey: run.requestKey,
      remoteSessionRef: remoteSessionRef || null,
      remoteTaskRef,
      previousPhase: run.submissionPhase,
      resolvedPhase: run.submissionPhase,
      resolvedState: run.state,
      reconcileOnlyZeroRegeneration: true,
      resubmitBlocked: true,
      flowCrossChargeCount: 0,
      paidApiFallbackCount: 0,
      outputSpec: run.outputSpec,
      outputFileName: run.outputFileName,
      summary: "当前处于受控阻断或缺少原会话引用，保持原状态待人工核对，严禁重投。",
      updatedAt: nowIso,
    };
  }

  const reply = await deps.transport.reconcileVideoTask({
    projectId: safeProjectId,
    runId: run.runId,
    capabilityId: run.capabilityId,
    requestKey: run.requestKey,
    remoteSessionRef,
    remoteTaskRef,
  });

  if (reply.channelOrigin) {
    assertExclusiveAiStudioVideoChannel(reply.channelOrigin, "对账回传渠道");
  }

  if (reply.status === "not_submitted") {
    const updated: AiStudioVideoMemberRunRecord = {
      ...run,
      state: "reconciled_not_submitted",
      submissionPhase: "unsubmitted",
      errorCode: null,
      errorMessage: null,
      updatedAt: nowIso,
    };
    upsertVideoRun(db, updated);
    if (deps.hubDb) {
      deps.hubDb.runInTransaction((conn) => {
        transitionSubmissionLifecycleInTx(conn, {
          jobId: run.runId,
          stepId: run.capabilityId,
          submissionPhase: "unsubmitted",
          evidenceSummary: "远端核对证实未提交（reconciled_not_submitted）。",
          updatedAt: nowIso,
        });
      });
    }
    return {
      ok: true,
      runId: run.runId,
      capabilityId: run.capabilityId,
      requestKey: run.requestKey,
      remoteSessionRef,
      remoteTaskRef: reply.remoteTaskRef ?? remoteTaskRef,
      previousPhase: run.submissionPhase,
      resolvedPhase: "unsubmitted",
      resolvedState: "reconciled_not_submitted",
      reconcileOnlyZeroRegeneration: true,
      resubmitBlocked: true,
      flowCrossChargeCount: 0,
      paidApiFallbackCount: 0,
      outputSpec: null,
      outputFileName: null,
      summary: "原会话核对证实未提交，未产生重复消费。",
      updatedAt: nowIso,
    };
  }

  if (reply.status === "completed") {
    let outputSpec = run.outputSpec;
    let outputFileName = run.outputFileName;
    let outputSha256 = run.outputSha256;

    if (run.capabilityId === "create_video" && reply.bytes && reply.bytes.byteLength > 0) {
      const inspection = inspectMemberVideoBytes(reply.bytes, {
        expectedSha256: reply.expectedSha256 ?? null,
        allowedFormats: input.allowedFormats ?? ["mp4", "webm"],
        fallbackDurationMs: reply.durationMs ?? null,
        fallbackWidth: reply.width ?? null,
        fallbackHeight: reply.height ?? null,
      });
      if (!inspection.ok || !inspection.spec) {
        return {
          ok: false,
          runId: run.runId,
          capabilityId: run.capabilityId,
          requestKey: run.requestKey,
          remoteSessionRef,
          remoteTaskRef: reply.remoteTaskRef ?? remoteTaskRef,
          previousPhase: run.submissionPhase,
          resolvedPhase: "outcome_unknown",
          resolvedState: "outcome_unknown",
          reconcileOnlyZeroRegeneration: true,
          resubmitBlocked: true,
          flowCrossChargeCount: 0,
          paidApiFallbackCount: 0,
          outputSpec: null,
          outputFileName: null,
          summary: `对账补取成片校验未通过：${inspection.issues.join("；")}，严禁重新生成。`,
          updatedAt: nowIso,
        };
      }
      outputSpec = inspection.spec;
      outputSha256 = inspection.spec.sha256;
      if (input.outputDir) {
        const saved = writeVideoAtomicallyWithPart(
          input.outputDir,
          run.runId,
          inspection.spec.format,
          reply.bytes,
        );
        outputFileName = saved.fileName;
      }
    }

    const updated: AiStudioVideoMemberRunRecord = {
      ...run,
      state: "reconciled_completed",
      submissionPhase: "saved",
      outputSpec,
      outputFileName,
      outputSha256,
      remoteTaskRef: reply.remoteTaskRef ?? remoteTaskRef,
      summaryText: reply.summary ? sanitizeDisplayText(reply.summary, 240) : run.summaryText,
      errorCode: null,
      errorMessage: null,
      updatedAt: nowIso,
    };
    upsertVideoRun(db, updated);
    if (deps.hubDb) {
      deps.hubDb.runInTransaction((conn) => {
        transitionSubmissionLifecycleInTx(conn, {
          jobId: run.runId,
          stepId: run.capabilityId,
          submissionPhase: "saved",
          remoteRef: updated.remoteTaskRef ?? remoteSessionRef,
          evidenceSummary: "对账确认原任务已完成并补取归档（零重新生成）。",
          updatedAt: nowIso,
        });
      });
    }
    return {
      ok: true,
      runId: run.runId,
      capabilityId: run.capabilityId,
      requestKey: run.requestKey,
      remoteSessionRef,
      remoteTaskRef: updated.remoteTaskRef,
      previousPhase: run.submissionPhase,
      resolvedPhase: "saved",
      resolvedState: "reconciled_completed",
      reconcileOnlyZeroRegeneration: true,
      resubmitBlocked: true,
      flowCrossChargeCount: 0,
      paidApiFallbackCount: 0,
      outputSpec,
      outputFileName,
      summary: "原会话对账确认已完成（仅补取结果，零重新生成、零重投）。",
      updatedAt: nowIso,
    };
  }

  return {
    ok: false,
    runId: run.runId,
    capabilityId: run.capabilityId,
    requestKey: run.requestKey,
    remoteSessionRef,
    remoteTaskRef: reply.remoteTaskRef ?? remoteTaskRef,
    previousPhase: run.submissionPhase,
    resolvedPhase: "outcome_unknown",
    resolvedState: "outcome_unknown",
    reconcileOnlyZeroRegeneration: true,
    resubmitBlocked: true,
    flowCrossChargeCount: 0,
    paidApiFallbackCount: 0,
    outputSpec: null,
    outputFileName: null,
    summary: "原会话状态仍未明确，继续保持 outcome_unknown 并阻止重投。",
    updatedAt: nowIso,
  };
}

// ------------------------------------------------------------
// R20 Named Pipe IPC 传输适配器（零 TCP / 零 HTTP / 零回环桥）
// ------------------------------------------------------------

export function createNamedPipeVideoTransport(
  ipcClient: PerUserIpcClient,
  options: { chunkSizeBytes?: number } = {},
): AiStudioVideoMemberTransport {
  if (ipcClient.isTcpOrHttp !== false) {
    throw new Error("R27 视频传输通道严禁使用 TCP 或 HTTP 协议。");
  }
  const chunkSizeBytes = options.chunkSizeBytes ?? 256 * 1024;

  return {
    transportKind: "native_messaging_ipc",
    channelOrigin: "aistudio_web",

    async understandVideo(req) {
      const transferId = `vid-${req.sourceArtifactSha256.slice(0, 12)}`;
      const encoded = encodeAttachmentChunks({
        transferId,
        fileName: req.fileName,
        mimeType: req.mimeType,
        bytes: Buffer.from(req.bytes.buffer, req.bytes.byteOffset, req.bytes.byteLength),
        chunkSizeBytes,
      });
      for (const chunk of encoded.chunks) {
        const ack = await ipcClient.sendRequest("attachment_chunk", chunk as unknown as Record<string, unknown>);
        if (ack.type === "error") {
          throw new Error(String(ack.payload.message ?? "视频分块传输失败。"));
        }
      }

      const reply = await ipcClient.sendRequest("video_understand", {
        projectId: req.projectId,
        requestKey: req.requestKey,
        boundTabId: req.boundTabId,
        remoteSessionRef: req.remoteSessionRef,
        accountAlias: req.accountAlias,
        modelName: req.modelName,
        promptText: req.promptText,
        fileName: req.fileName,
        format: req.format,
        mimeType: req.mimeType,
        sourceArtifactSha256: req.sourceArtifactSha256,
        durationMs: req.durationMs,
        attachmentId: `vid-${req.sourceArtifactSha256.slice(0, 12)}`,
      });
      if (reply.type === "error") {
        throw new Error(String(reply.payload.message ?? "视频理解远端执行失败。"));
      }
      const p = reply.payload;
      return {
        channelOrigin: String(p.channelOrigin ?? ""),
        sourceArtifactSha256: String(p.sourceArtifactSha256 ?? ""),
        remoteSessionRef: typeof p.remoteSessionRef === "string" ? p.remoteSessionRef : req.remoteSessionRef,
        remoteTaskRef: typeof p.remoteTaskRef === "string" ? p.remoteTaskRef : null,
        summaryText: String(p.summaryText ?? ""),
        storyboardShots: Array.isArray(p.storyboardShots)
          ? (p.storyboardShots as VideoUnderstandingTransportResponse["storyboardShots"])
          : [],
        modelName: typeof p.modelName === "string" ? p.modelName : req.modelName,
      };
    },

    async checkCreationEligibility(req) {
      const reply = await ipcClient.sendRequest("video_create_eligibility", {
        projectId: req.projectId,
        boundTabId: req.boundTabId,
        remoteSessionRef: req.remoteSessionRef,
        accountAlias: req.accountAlias,
        modelName: req.modelName,
      });
      if (reply.type === "error") {
        throw new Error(String(reply.payload.message ?? "视频创作资格核验失败。"));
      }
      const p = reply.payload;
      return {
        channelOrigin: String(p.channelOrigin ?? ""),
        eligible: p.eligible === true,
        nonPaidConfirmed: p.nonPaidConfirmed === true,
        billingChannel: String(p.billingChannel ?? ""),
        quotaSummary: String(p.quotaSummary ?? "未知"),
        quotaRemaining: typeof p.quotaRemaining === "number" ? p.quotaRemaining : null,
        reason: typeof p.reason === "string" ? p.reason : null,
      };
    },

    async createVideo(req) {
      const reply = await ipcClient.sendRequest("video_create", {
        projectId: req.projectId,
        requestKey: req.requestKey,
        boundTabId: req.boundTabId,
        remoteSessionRef: req.remoteSessionRef,
        accountAlias: req.accountAlias,
        modelName: req.modelName,
        promptText: req.promptText,
        targetFormat: req.targetFormat,
        targetDurationMs: req.targetDurationMs,
        targetWidth: req.targetWidth,
        targetHeight: req.targetHeight,
      });
      if (reply.type === "error") {
        throw new Error(String(reply.payload.message ?? "视频创作远端执行失败。"));
      }
      const p = reply.payload;
      const b64 = typeof p.videoBase64 === "string" ? p.videoBase64 : "";
      const rawBuf = b64 ? Buffer.from(b64, "base64") : Buffer.alloc(0);
      return {
        channelOrigin: String(p.channelOrigin ?? ""),
        remoteSessionRef: typeof p.remoteSessionRef === "string" ? p.remoteSessionRef : req.remoteSessionRef,
        remoteTaskRef: typeof p.remoteTaskRef === "string" ? p.remoteTaskRef : null,
        format: p.format === "webm" ? "webm" : "mp4",
        bytes: new Uint8Array(rawBuf.buffer, rawBuf.byteOffset, rawBuf.byteLength),
        expectedSha256: typeof p.expectedSha256 === "string" ? p.expectedSha256 : null,
        durationMs: typeof p.durationMs === "number" ? p.durationMs : null,
        width: typeof p.width === "number" ? p.width : null,
        height: typeof p.height === "number" ? p.height : null,
        fps: typeof p.fps === "number" ? p.fps : null,
      };
    },

    async reconcileVideoTask(req) {
      const reply = await ipcClient.sendRequest("video_reconcile", {
        projectId: req.projectId,
        runId: req.runId,
        capabilityId: req.capabilityId,
        requestKey: req.requestKey,
        remoteSessionRef: req.remoteSessionRef,
        remoteTaskRef: req.remoteTaskRef,
      });
      if (reply.type === "error") {
        return { status: "unknown", summary: String(reply.payload.message ?? "对账查询失败") };
      }
      const p = reply.payload;
      const b64 = typeof p.videoBase64 === "string" ? p.videoBase64 : "";
      const rawBuf = b64 ? Buffer.from(b64, "base64") : null;
      return {
        channelOrigin: typeof p.channelOrigin === "string" ? p.channelOrigin : undefined,
        status:
          p.status === "completed" || p.status === "not_submitted"
            ? p.status
            : "unknown",
        summary: typeof p.summary === "string" ? p.summary : null,
        bytes: rawBuf ? new Uint8Array(rawBuf.buffer, rawBuf.byteOffset, rawBuf.byteLength) : null,
        format: p.format === "webm" ? "webm" : "mp4",
        expectedSha256: typeof p.expectedSha256 === "string" ? p.expectedSha256 : null,
        durationMs: typeof p.durationMs === "number" ? p.durationMs : null,
        width: typeof p.width === "number" ? p.width : null,
        height: typeof p.height === "number" ? p.height : null,
        remoteTaskRef: typeof p.remoteTaskRef === "string" ? p.remoteTaskRef : req.remoteTaskRef,
      };
    },
  };
}
