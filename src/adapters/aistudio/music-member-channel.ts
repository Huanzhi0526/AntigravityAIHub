import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  AI_STUDIO_MUSIC_ELIGIBILITY_LABELS,
  HUB_ERROR_CODES,
  HubError,
  sanitizeAccountAlias,
  sanitizeDisplayText,
  sanitizeMultilineText,
  validateProjectId,
  type AiStudioMusicAudioFormat,
  type AiStudioMusicDraftRecordView,
  type AiStudioMusicEligibilityResult,
  type AiStudioMusicEligibilityStatus,
  type AiStudioMusicModelUsageView,
  type AiStudioMusicMemberStatusView,
  type AiStudioMusicOperationMode,
  type AiStudioMusicPlatformOrigin,
  type AiStudioMusicStyleSpec,
  type AiStudioMusicVersionView,
  type SubmissionPhase,
  type SubmissionResourceState,
} from "../../shared/index.js";
import type { HubDatabase } from "../../storage/index.js";
import {
  acquireOrDeduplicateSubmissionInTx,
  assertEligibleForUnsubmittedRetry,
  checkUnsubmittedRetryEligibility,
  ensureSubmissionGuardSchema,
  recordPreSubmitCommitmentInTx,
  transitionSubmissionLifecycleInTx,
} from "../../worker/submission-guard.js";
import {
  AI_STUDIO_MEMBER_STATE_LABELS,
  type AiStudioMemberConnector,
} from "./member-connector.js";
import {
  AttachmentChunkAssembler,
  type AttachmentChunkPayload,
  type PerUserIpcClient,
} from "./native-messaging-protocol.js";
import { assertNoSensitiveLeakage, sanitizeModelName } from "./sanitizer.js";
import { inspectAudioContainer } from "./speech-studio.js";
import type { AiStudioStore } from "./store.js";

// ============================================================
// R26 (#74): AI Studio 原创音乐（Lyria）会员通道
//
// 核心安全与真实性不变量：
// 1. 生产默认严格受 R04/R20 门禁约束（assertReadyForToolExecution），未通过前保持 r04_blocked。
// 2. 独立核实当前账号与地区的音乐模型可用性、非付费资格与额度，绝不私自切换渠道或开发者 API。
// 3. 真实音频容器校验 + 非静音/非空白占位载荷校验：拒绝全零/恒定直流/空白占位音频充当真实结果。
// 4. 完整记录格式、时长、来源（aistudio_web）、SHA-256、模型独立用量与父子版本关系（v0 -> var1）。
// 5. 额度不足、模型/地区不可用或需付费项目时留在原任务保留草稿；结果不明按 R06 查原会话不重投。
// ============================================================

export const AI_STUDIO_MUSIC_MEMBER_TICKET_ID = "R26-issue-74" as const;
export const AI_STUDIO_MUSIC_DEFAULT_MODEL = "lyria-realtime-exp" as const;
export const AI_STUDIO_MUSIC_PLATFORM_ORIGIN: AiStudioMusicPlatformOrigin = "aistudio_web";
export const AI_STUDIO_MUSIC_OFFICIAL_URL = "https://aistudio.google.com/lyria" as const;
export const BLANK_PLACEHOLDER_AUDIO_REJECTED_CODE = "BLANK_PLACEHOLDER_AUDIO_REJECTED" as const;

export const AI_STUDIO_MUSIC_SUPPORTED_MODELS: readonly string[] = [
  "lyria-realtime-exp",
  "lyria-2",
  "lyria-2.0",
];

const MIME_BY_FORMAT: Readonly<Record<AiStudioMusicAudioFormat, string>> = {
  wav: "audio/wav",
  mp3: "audio/mpeg",
  ogg: "audio/ogg",
};

const initializedMusicDbs = new WeakSet<DatabaseSync>();

function getLocalDateKey(date: Date): string {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  const d = String(date.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function getConn(dbOrStore: DatabaseSync | HubDatabase | AiStudioStore): DatabaseSync {
  if ("getConnection" in dbOrStore && typeof dbOrStore.getConnection === "function") {
    return dbOrStore.getConnection();
  }
  if ("getDatabase" in dbOrStore && typeof dbOrStore.getDatabase === "function") {
    return dbOrStore.getDatabase();
  }
  return dbOrStore as DatabaseSync;
}

/**
 * 幂等初始化 R26 音乐会员通道三张表（零修改 src/storage/migrations.ts）：
 * - aistudio_music_member_drafts: 保留原任务创作草稿
 * - aistudio_music_member_versions: 版本血缘（v0 -> var1）、真实音频元数据与来源
 * - aistudio_music_member_model_usage: 按账号与模型独立统计当日用量
 */
export function ensureMusicMemberSchema(db: DatabaseSync): void {
  if (initializedMusicDbs.has(db)) {
    return;
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS aistudio_music_member_drafts (
      draft_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      job_id TEXT NOT NULL,
      step_id TEXT NOT NULL,
      operation TEXT NOT NULL,
      model_id TEXT NOT NULL,
      style_json TEXT NOT NULL,
      parent_version_id TEXT NULL,
      root_version_id TEXT NULL,
      status TEXT NOT NULL,
      retained_reason TEXT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (project_id, job_id, step_id)
    );
    CREATE INDEX IF NOT EXISTS idx_music_drafts_project_updated
      ON aistudio_music_member_drafts (project_id, updated_at DESC);

    CREATE TABLE IF NOT EXISTS aistudio_music_member_versions (
      version_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      job_id TEXT NOT NULL,
      step_id TEXT NOT NULL,
      request_key TEXT NOT NULL,
      operation TEXT NOT NULL,
      version_label TEXT NOT NULL,
      variation_index INTEGER NOT NULL DEFAULT 0,
      parent_version_id TEXT NULL,
      root_version_id TEXT NOT NULL,
      model_id TEXT NOT NULL,
      account_alias TEXT NOT NULL,
      region_code TEXT NULL,
      platform_origin TEXT NOT NULL,
      style_json TEXT NOT NULL,
      audio_path TEXT NOT NULL,
      file_name TEXT NOT NULL,
      format TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      duration_ms INTEGER NOT NULL,
      size_bytes INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      non_silent_verified INTEGER NOT NULL DEFAULT 1,
      remote_artifact_ref TEXT NULL,
      submission_phase TEXT NOT NULL,
      resource_state TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_music_versions_project_created
      ON aistudio_music_member_versions (project_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_music_versions_root
      ON aistudio_music_member_versions (project_id, root_version_id, variation_index ASC);

    CREATE TABLE IF NOT EXISTS aistudio_music_member_model_usage (
      project_id TEXT NOT NULL,
      account_alias TEXT NOT NULL,
      model_id TEXT NOT NULL,
      date_key TEXT NOT NULL,
      generate_count INTEGER NOT NULL DEFAULT 0,
      variation_count INTEGER NOT NULL DEFAULT 0,
      total_duration_ms INTEGER NOT NULL DEFAULT 0,
      total_runs INTEGER NOT NULL DEFAULT 0,
      last_run_at TEXT NULL,
      PRIMARY KEY (project_id, account_alias, model_id, date_key)
    );
  `);
  initializedMusicDbs.add(db);
}

// ============================================================
// Real Audio Container + Non-Silent / Non-Blank Payload Inspector
// ============================================================

export interface RealMusicAudioInspectionResult {
  ok: boolean;
  code: string | null;
  format: AiStudioMusicAudioFormat | null;
  mimeType: string | null;
  durationMs: number | null;
  sizeBytes: number;
  sha256: string;
  nonSilentVerified: boolean;
  blankPlaceholderRejected: boolean;
  sampleRate?: number;
  channels?: number;
  bitsPerSample?: number;
  bitrateKbps?: number;
  distinctBytes: number;
  rmsAmplitude: number | null;
  reason: string;
}

function findWavDataChunk(bytes: Buffer): {
  audioFormat: number;
  channels: number;
  sampleRate: number;
  bitsPerSample: number;
  dataStart: number;
  dataSize: number;
} | null {
  if (
    bytes.length < 44 ||
    bytes.subarray(0, 4).toString("ascii") !== "RIFF" ||
    bytes.subarray(8, 12).toString("ascii") !== "WAVE"
  ) {
    return null;
  }
  let offset = 12;
  let audioFormat: number | null = null;
  let channels: number | null = null;
  let sampleRate: number | null = null;
  let bitsPerSample: number | null = null;
  let dataStart: number | null = null;
  let dataSize: number | null = null;

  while (offset + 8 <= bytes.length) {
    const id = bytes.subarray(offset, offset + 4).toString("ascii");
    const size = bytes.readUInt32LE(offset + 4);
    const start = offset + 8;
    const end = start + size;
    if (end > bytes.length) return null;
    if (id === "fmt " && size >= 16) {
      audioFormat = bytes.readUInt16LE(start);
      channels = bytes.readUInt16LE(start + 2);
      sampleRate = bytes.readUInt32LE(start + 4);
      bitsPerSample = bytes.readUInt16LE(start + 14);
    } else if (id === "data") {
      dataStart = start;
      dataSize = size;
    }
    offset = end + (size % 2);
  }

  if (
    audioFormat === null ||
    channels === null ||
    sampleRate === null ||
    bitsPerSample === null ||
    dataStart === null ||
    dataSize === null
  ) {
    return null;
  }
  return { audioFormat, channels, sampleRate, bitsPerSample, dataStart, dataSize };
}

function analyzeCompressedPayloadEntropy(payload: Buffer): {
  distinctBytes: number;
  nonZeroBytes: number;
  dominantRatio: number;
} {
  if (payload.length === 0) {
    return { distinctBytes: 0, nonZeroBytes: 0, dominantRatio: 1 };
  }
  const counts = new Uint32Array(256);
  let nonZeroBytes = 0;
  let maxCount = 0;
  for (let i = 0; i < payload.length; i += 1) {
    const b = payload[i]!;
    counts[b] = (counts[b] ?? 0) + 1;
    if (b !== 0) nonZeroBytes += 1;
    if (counts[b]! > maxCount) maxCount = counts[b]!;
  }
  let distinctBytes = 0;
  for (let i = 0; i < 256; i += 1) {
    if (counts[i]! > 0) distinctBytes += 1;
  }
  return {
    distinctBytes,
    nonZeroBytes,
    dominantRatio: maxCount / payload.length,
  };
}

function extractMp3FramePayload(bytes: Buffer): Buffer {
  let start = 0;
  if (bytes.length >= 10 && bytes.subarray(0, 3).toString("ascii") === "ID3") {
    const tagSize =
      ((bytes[6]! & 0x7f) << 21) |
      ((bytes[7]! & 0x7f) << 14) |
      ((bytes[8]! & 0x7f) << 7) |
      (bytes[9]! & 0x7f);
    start = Math.min(bytes.length, 10 + tagSize);
  }
  // Skip the 4-byte MPEG frame header to inspect actual audio frame body bytes
  return bytes.subarray(Math.min(bytes.length, start + 4));
}

function extractOggPayload(bytes: Buffer): Buffer {
  const parts: Buffer[] = [];
  let offset = 0;
  while (offset + 27 <= bytes.length && bytes.subarray(offset, offset + 4).toString("ascii") === "OggS") {
    const segmentCount = bytes[offset + 26]!;
    const segStart = offset + 27;
    const segEnd = segStart + segmentCount;
    if (segEnd > bytes.length) break;
    let bodyLen = 0;
    for (let i = segStart; i < segEnd; i += 1) {
      bodyLen += bytes[i]!;
    }
    const bodyStart = segEnd;
    const bodyEnd = bodyStart + bodyLen;
    if (bodyEnd > bytes.length) break;
    parts.push(bytes.subarray(bodyStart, bodyEnd));
    offset = bodyEnd;
  }
  return parts.length > 0 ? Buffer.concat(parts) : Buffer.alloc(0);
}

/**
 * 严格校验真实原创音乐音频字节：
 * 1. 容器头有效性（WAV / MP3 / OGG）+ 有效时长 durationMs > 0。
 * 2. 非静音 / 非空白占位校验：拒绝全零 PCM、恒定直流、极低底噪占位以及全同字节/零熵压缩载荷。
 */
export function inspectRealMusicAudioBuffer(bytes: Buffer | Uint8Array): RealMusicAudioInspectionResult {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
  const sizeBytes = buf.length;

  const container = inspectAudioContainer(buf);
  if (!container.playable || !container.format) {
    return {
      ok: false,
      code: "INVALID_AUDIO_CONTAINER",
      format: container.format,
      mimeType: container.format ? MIME_BY_FORMAT[container.format] : null,
      durationMs: container.durationMs,
      sizeBytes,
      sha256,
      nonSilentVerified: false,
      blankPlaceholderRejected: false,
      distinctBytes: 0,
      rmsAmplitude: null,
      reason: container.reason,
    };
  }

  const format = container.format;
  const mimeType = MIME_BY_FORMAT[format];
  const durationMs = container.durationMs ?? 0;
  if (!Number.isFinite(durationMs) || durationMs <= 0) {
    return {
      ok: false,
      code: "INVALID_AUDIO_DURATION",
      format,
      mimeType,
      durationMs: null,
      sizeBytes,
      sha256,
      nonSilentVerified: false,
      blankPlaceholderRejected: false,
      distinctBytes: 0,
      rmsAmplitude: null,
      reason: "音频时长无效（必须大于 0 毫秒），已拒绝作为真实音乐结果。",
    };
  }

  // Non-silent & non-blank placeholder check
  if (format === "wav") {
    const wav = findWavDataChunk(buf);
    if (!wav || wav.dataSize <= 0) {
      return {
        ok: false,
        code: "INVALID_AUDIO_CONTAINER",
        format,
        mimeType,
        durationMs,
        sizeBytes,
        sha256,
        nonSilentVerified: false,
        blankPlaceholderRejected: false,
        distinctBytes: 0,
        rmsAmplitude: null,
        reason: "WAV 缺少有效的音频采样数据块。",
      };
    }

    const pcm = buf.subarray(wav.dataStart, wav.dataStart + wav.dataSize);
    const entropy = analyzeCompressedPayloadEntropy(pcm);

    let rmsAmplitude: number | null = null;
    let minSample = Number.POSITIVE_INFINITY;
    let maxSample = Number.NEGATIVE_INFINITY;

    if (wav.audioFormat === 1 && wav.bitsPerSample === 16 && pcm.length >= 2) {
      const sampleCount = Math.floor(pcm.length / 2);
      let sumSq = 0;
      for (let i = 0; i < sampleCount; i += 1) {
        const s = pcm.readInt16LE(i * 2) / 32768;
        if (s < minSample) minSample = s;
        if (s > maxSample) maxSample = s;
        sumSq += s * s;
      }
      rmsAmplitude = Math.sqrt(sumSq / sampleCount);
    } else if (wav.audioFormat === 1 && wav.bitsPerSample === 8 && pcm.length >= 1) {
      let sumSq = 0;
      for (let i = 0; i < pcm.length; i += 1) {
        const s = (pcm[i]! - 128) / 128;
        if (s < minSample) minSample = s;
        if (s > maxSample) maxSample = s;
        sumSq += s * s;
      }
      rmsAmplitude = Math.sqrt(sumSq / pcm.length);
    } else if (wav.audioFormat === 3 && wav.bitsPerSample === 32 && pcm.length >= 4) {
      const sampleCount = Math.floor(pcm.length / 4);
      let sumSq = 0;
      for (let i = 0; i < sampleCount; i += 1) {
        const s = pcm.readFloatLE(i * 4);
        if (!Number.isFinite(s)) continue;
        if (s < minSample) minSample = s;
        if (s > maxSample) maxSample = s;
        sumSq += s * s;
      }
      rmsAmplitude = Math.sqrt(sumSq / Math.max(1, sampleCount));
    }

    const peakToPeak =
      Number.isFinite(minSample) && Number.isFinite(maxSample) ? maxSample - minSample : 0;

    // Reject all-zero, constant DC offset, near-silent or blank repeated placeholder PCM
    const isSilentOrBlank =
      entropy.nonZeroBytes === 0 ||
      entropy.distinctBytes < 3 ||
      (rmsAmplitude !== null && (rmsAmplitude < 0.002 || peakToPeak < 0.005));

    if (isSilentOrBlank) {
      return {
        ok: false,
        code: BLANK_PLACEHOLDER_AUDIO_REJECTED_CODE,
        format,
        mimeType,
        durationMs,
        sizeBytes,
        sha256,
        nonSilentVerified: false,
        blankPlaceholderRejected: true,
        sampleRate: wav.sampleRate,
        channels: wav.channels,
        bitsPerSample: wav.bitsPerSample,
        distinctBytes: entropy.distinctBytes,
        rmsAmplitude,
        reason:
          "检测到空白、全静音或恒定占位音频载荷，已拒绝作为真实原创音乐结果保存（绝不使用空白占位音频冒充真实生成）。",
      };
    }

    return {
      ok: true,
      code: null,
      format,
      mimeType,
      durationMs: Math.round(durationMs),
      sizeBytes,
      sha256,
      nonSilentVerified: true,
      blankPlaceholderRejected: false,
      sampleRate: wav.sampleRate,
      channels: wav.channels,
      bitsPerSample: wav.bitsPerSample,
      distinctBytes: entropy.distinctBytes,
      rmsAmplitude,
      reason: `真实 WAV 音频核验通过（${Math.round(durationMs)}ms · ${wav.sampleRate}Hz/${wav.channels}ch · 非静音 RMS=${(rmsAmplitude ?? 0).toFixed(3)} · SHA-256 ${sha256.slice(0, 12)}）。`,
    };
  }

  // MP3 / OGG compressed container payload entropy check
  const payload = format === "mp3" ? extractMp3FramePayload(buf) : extractOggPayload(buf);
  const entropy = analyzeCompressedPayloadEntropy(payload);
  if (
    payload.length < 8 ||
    entropy.nonZeroBytes === 0 ||
    entropy.distinctBytes < 4 ||
    entropy.dominantRatio > 0.92
  ) {
    return {
      ok: false,
      code: BLANK_PLACEHOLDER_AUDIO_REJECTED_CODE,
      format,
      mimeType,
      durationMs: Math.round(durationMs),
      sizeBytes,
      sha256,
      nonSilentVerified: false,
      blankPlaceholderRejected: true,
      distinctBytes: entropy.distinctBytes,
      rmsAmplitude: null,
      reason: `检测到 ${format.toUpperCase()} 音频载荷为空白或重复占位字节，已拒绝作为真实原创音乐结果保存。`,
    };
  }

  return {
    ok: true,
    code: null,
    format,
    mimeType,
    durationMs: Math.round(durationMs),
    sizeBytes,
    sha256,
    nonSilentVerified: true,
    blankPlaceholderRejected: false,
    distinctBytes: entropy.distinctBytes,
    rmsAmplitude: null,
    reason: `真实 ${format.toUpperCase()} 音频核验通过（${Math.round(durationMs)}ms · 非空白载荷校验通过 · SHA-256 ${sha256.slice(0, 12)}）。`,
  };
}

// ============================================================
// Eligibility Verification (R04 + R20 + Model/Region/Quota/Non-Paid)
// ============================================================

export interface MusicEligibilityProbeResponse {
  modelId: string;
  regionCode: string | null;
  modelAvailable: boolean;
  regionSupported: boolean;
  nonPaidEligible: boolean;
  requiresPaidProject: boolean;
  quotaRemaining: number | null;
  quotaDailyLimit: number | null;
  reason?: string | null;
}

export interface MusicMemberTransportRequest {
  projectId: string;
  jobId: string;
  stepId: string;
  requestKey: string;
  operation: AiStudioMusicOperationMode;
  modelId: string;
  style: AiStudioMusicStyleSpec;
  accountAlias: string;
  boundTabId: string;
  remoteSessionRef: string;
  parentVersionId: string | null;
  parentRemoteArtifactRef: string | null;
  parentAudioSha256: string | null;
}

export type MusicMemberTransportOutcome =
  | {
      status: "completed";
      audioBytes: Buffer;
      remoteArtifactRef: string;
      remoteSessionRef: string;
      regionCode?: string | null;
    }
  | {
      status: "outcome_unknown";
      remoteRef: string | null;
      reason: string;
    }
  | {
      status: "blocked_before_submit";
      blockReason: "quota_exhausted" | "model_unavailable" | "region_unavailable" | "paid_project_required";
      reason: string;
    }
  | {
      status: "failed_before_submit";
      reason: string;
    };

export type MusicMemberReconcileOutcome =
  | {
      status: "recovered_completed";
      audioBytes: Buffer;
      remoteArtifactRef: string;
      regionCode?: string | null;
    }
  | {
      status: "confirmed_not_submitted";
      reason: string;
    }
  | {
      status: "still_unknown";
      reason: string;
    };

export interface MusicMemberTransport {
  readonly transportKind: "native_messaging_ipc";
  probeEligibility(params: {
    projectId: string;
    modelId: string;
    accountAlias: string;
    boundTabId: string;
    remoteSessionRef: string;
  }): Promise<MusicEligibilityProbeResponse>;
  submitMusic(request: MusicMemberTransportRequest): Promise<MusicMemberTransportOutcome>;
  queryMusicOutcome(params: {
    projectId: string;
    jobId: string;
    stepId: string;
    requestKey: string;
    remoteRef: string | null;
    remoteSessionRef: string;
  }): Promise<MusicMemberReconcileOutcome>;
}

/**
 * 复用 R20 PerUserIpcClient（Windows Named Pipe / POSIX Unix Socket，零 TCP/HTTP 端口）
 * 构建受管原创音乐 IPC 传输适配器。
 */
export function createNamedPipeMusicTransport(
  ipcClient: PerUserIpcClient,
  options?: { expectedOrigin?: string },
): MusicMemberTransport {
  if (ipcClient.isTcpOrHttp !== false) {
    throw new Error("R26 音乐 IPC 传输严禁使用 TCP 或 HTTP 协议。");
  }

  const assembleAudioFromPayload = (payload: Record<string, unknown>): Buffer => {
    if (Array.isArray(payload.audioChunks) && payload.audioChunks.length > 0) {
      const assembler = new AttachmentChunkAssembler();
      let assembled: { bytes: Buffer } | null = null;
      for (const rawChunk of payload.audioChunks) {
        const chunkRes = assembler.acceptChunk(rawChunk as AttachmentChunkPayload);
        if (chunkRes.complete && chunkRes.assembled?.bytes) {
          assembled = { bytes: chunkRes.assembled.bytes };
        }
      }
      if (!assembled) {
        throw new Error("音乐分块音频重组不完整。");
      }
      return assembled.bytes;
    }
    if (typeof payload.audioBase64 === "string" && payload.audioBase64.length > 0) {
      return Buffer.from(payload.audioBase64, "base64");
    }
    return Buffer.alloc(0);
  };

  return {
    transportKind: "native_messaging_ipc",
    async probeEligibility(params) {
      const reply = await ipcClient.sendRequest("session_observe", {
        ...params,
        operation: "music_eligibility_probe",
        origin: options?.expectedOrigin,
      });
      if (reply.type === "error") {
        return {
          modelId: params.modelId,
          regionCode: null,
          modelAvailable: false,
          regionSupported: false,
          nonPaidEligible: false,
          requiresPaidProject: false,
          quotaRemaining: null,
          quotaDailyLimit: null,
          reason: String(reply.payload.message ?? "远端资格核验返回错误"),
        };
      }
      return {
        modelId: String(reply.payload.modelId ?? params.modelId),
        regionCode: typeof reply.payload.regionCode === "string" ? reply.payload.regionCode : null,
        modelAvailable: Boolean(reply.payload.modelAvailable),
        regionSupported: Boolean(reply.payload.regionSupported),
        nonPaidEligible: Boolean(reply.payload.nonPaidEligible),
        requiresPaidProject: Boolean(reply.payload.requiresPaidProject),
        quotaRemaining:
          typeof reply.payload.quotaRemaining === "number" ? reply.payload.quotaRemaining : null,
        quotaDailyLimit:
          typeof reply.payload.quotaDailyLimit === "number" ? reply.payload.quotaDailyLimit : null,
        reason: typeof reply.payload.reason === "string" ? reply.payload.reason : null,
      };
    },
    async submitMusic(request) {
      const reply = await ipcClient.sendRequest("session_observe", {
        ...request,
        musicOperation: request.operation,
        operation: "music_submit",
        origin: options?.expectedOrigin,
      });
      if (reply.type === "error") {
        const code = String(reply.payload.code ?? "");
        const reason = String(reply.payload.message ?? "远端音乐生成返回错误");
        if (
          code === "quota_exhausted" ||
          code === "model_unavailable" ||
          code === "region_unavailable" ||
          code === "paid_project_required"
        ) {
          return {
            status: "blocked_before_submit",
            blockReason: code,
            reason,
          };
        }
        return {
          status: "outcome_unknown",
          remoteRef: typeof reply.payload.remoteRef === "string" ? reply.payload.remoteRef : null,
          reason,
        };
      }
      const st = String(reply.payload.status ?? "completed");
      if (st === "outcome_unknown") {
        return {
          status: "outcome_unknown",
          remoteRef: typeof reply.payload.remoteRef === "string" ? reply.payload.remoteRef : null,
          reason: String(reply.payload.reason ?? "提交后结果不明，请按原会话核对。"),
        };
      }
      if (
        st === "quota_exhausted" ||
        st === "model_unavailable" ||
        st === "region_unavailable" ||
        st === "paid_project_required"
      ) {
        return {
          status: "blocked_before_submit",
          blockReason: st,
          reason: String(reply.payload.reason ?? "模型当前不可用或额度不足。"),
        };
      }
      if (st === "failed_before_submit") {
        return {
          status: "failed_before_submit",
          reason: String(reply.payload.reason ?? "提交前已中止。"),
        };
      }
      return {
        status: "completed",
        audioBytes: assembleAudioFromPayload(reply.payload),
        remoteArtifactRef: String(reply.payload.remoteArtifactRef ?? `music-ref-${request.requestKey}`),
        remoteSessionRef: String(reply.payload.remoteSessionRef ?? request.remoteSessionRef),
        regionCode: typeof reply.payload.regionCode === "string" ? reply.payload.regionCode : null,
      };
    },
    async queryMusicOutcome(params) {
      const reply = await ipcClient.sendRequest("session_recover", {
        ...params,
        operation: "music_reconcile",
        origin: options?.expectedOrigin,
      });
      if (reply.type === "error") {
        return {
          status: "still_unknown",
          reason: String(reply.payload.message ?? "查原任务失败，保持待核对状态。"),
        };
      }
      const st = String(reply.payload.status ?? "still_unknown");
      if (st === "recovered_completed") {
        return {
          status: "recovered_completed",
          audioBytes: assembleAudioFromPayload(reply.payload),
          remoteArtifactRef: String(reply.payload.remoteArtifactRef ?? params.remoteRef ?? "recovered"),
          regionCode: typeof reply.payload.regionCode === "string" ? reply.payload.regionCode : null,
        };
      }
      if (st === "confirmed_not_submitted") {
        return {
          status: "confirmed_not_submitted",
          reason: String(reply.payload.reason ?? "远端确认原请求未提交。"),
        };
      }
      return {
        status: "still_unknown",
        reason: String(reply.payload.reason ?? "远端仍在处理或结果未明，请稍后再核对。"),
      };
    },
  };
}

export interface VerifyMusicEligibilityInput {
  projectId: string | null;
  modelId?: string;
  expectedAccountAlias?: string;
  requestedUrl?: string;
  requestedPermissions?: string[];
  executionChannel?: string;
}

export interface VerifyMusicEligibilityDeps {
  memberConnector: AiStudioMemberConnector;
  transport?: MusicMemberTransport | null;
  clock?: () => Date;
}

/**
 * 独立核实当前账号与地区的 AI Studio 音乐会员模型（如 Lyria）可用性与非付费资格。
 * 严格受 R04/R20 门禁约束，绝不切换其他渠道或开发者付费 API。
 */
export async function verifyMusicMemberEligibility(
  input: VerifyMusicEligibilityInput,
  deps: VerifyMusicEligibilityDeps,
): Promise<AiStudioMusicEligibilityResult> {
  const nowIso = (deps.clock ?? (() => new Date()))().toISOString();
  const modelId = sanitizeModelName(input.modelId ?? AI_STUDIO_MUSIC_DEFAULT_MODEL) || AI_STUDIO_MUSIC_DEFAULT_MODEL;

  const readiness = deps.memberConnector.assertReadyForToolExecution({
    projectId: input.projectId,
    toolId: "music",
    requiredModel: modelId,
    expectedAccountAlias: input.expectedAccountAlias,
    requestedUrl: input.requestedUrl ?? AI_STUDIO_MUSIC_OFFICIAL_URL,
    requestedPermissions: input.requestedPermissions,
    executionChannel: input.executionChannel,
  });

  if (!readiness.allowed || !readiness.binding) {
    const status: AiStudioMusicEligibilityStatus =
      readiness.state === "r04_blocked" ? "r04_blocked" : "member_gate_blocked";
    return {
      eligible: false,
      status,
      statusLabel: AI_STUDIO_MUSIC_ELIGIBILITY_LABELS[status],
      modelId,
      accountAlias: readiness.binding?.accountAlias ?? input.expectedAccountAlias ?? null,
      regionCode: null,
      modelAvailable: false,
      regionSupported: false,
      nonPaidEligible: false,
      requiresPaidProject: false,
      quotaRemaining: null,
      quotaDailyLimit: null,
      memberGateState: readiness.state,
      productionUnlocked: readiness.productionUnlocked,
      r04Verdict: readiness.productionUnlocked ? "adoptable" : "blocked",
      blockingReasons:
        readiness.blockingReasons.length > 0 ? readiness.blockingReasons : [readiness.reason],
      channelSwitched: false,
      paidApiFallback: false,
      paidApiFallbackCount: 0,
      flowCreditsUsed: 0,
      loopbackBridgeFallbackCount: 0,
      checkedAt: nowIso,
    };
  }

  if (!deps.transport) {
    return {
      eligible: false,
      status: "member_gate_blocked",
      statusLabel: AI_STUDIO_MUSIC_ELIGIBILITY_LABELS.member_gate_blocked,
      modelId,
      accountAlias: readiness.binding.accountAlias,
      regionCode: null,
      modelAvailable: false,
      regionSupported: false,
      nonPaidEligible: false,
      requiresPaidProject: false,
      quotaRemaining: null,
      quotaDailyLimit: null,
      memberGateState: readiness.state,
      productionUnlocked: readiness.productionUnlocked,
      r04Verdict: readiness.productionUnlocked ? "adoptable" : "blocked",
      blockingReasons: ["缺少受管音乐会员 IPC 传输通道，禁止回退回环测试桥或开发者 API。"],
      channelSwitched: false,
      paidApiFallback: false,
      paidApiFallbackCount: 0,
      flowCreditsUsed: 0,
      loopbackBridgeFallbackCount: 0,
      checkedAt: nowIso,
    };
  }

  const probe = await deps.transport.probeEligibility({
    projectId: input.projectId!,
    modelId,
    accountAlias: readiness.binding.accountAlias,
    boundTabId: readiness.binding.boundTabId,
    remoteSessionRef: readiness.binding.remoteSessionRef,
  });

  let status: AiStudioMusicEligibilityStatus = "eligible";
  const blockingReasons: string[] = [];

  if (probe.requiresPaidProject || !probe.nonPaidEligible) {
    status = "paid_project_required";
    blockingReasons.push(probe.reason ?? "该音乐模型当前要求付费项目，已拒绝自动切换开发者 API。");
  } else if (!probe.regionSupported) {
    status = "region_unavailable";
    blockingReasons.push(probe.reason ?? "当前账号所在地区暂不支持该音乐模型。");
  } else if (!probe.modelAvailable) {
    status = "model_unavailable";
    blockingReasons.push(probe.reason ?? `当前账号暂不可用音乐模型 ${modelId}。`);
  } else if (probe.quotaRemaining !== null && probe.quotaRemaining <= 0) {
    status = "quota_exhausted";
    blockingReasons.push(probe.reason ?? "当日音乐会员可用额度已用完，请留在原任务稍后再试。");
  }

  const result: AiStudioMusicEligibilityResult = {
    eligible: status === "eligible",
    status,
    statusLabel: AI_STUDIO_MUSIC_ELIGIBILITY_LABELS[status],
    modelId,
    accountAlias: readiness.binding.accountAlias,
    regionCode: probe.regionCode,
    modelAvailable: probe.modelAvailable,
    regionSupported: probe.regionSupported,
    nonPaidEligible: probe.nonPaidEligible,
    requiresPaidProject: probe.requiresPaidProject,
    quotaRemaining: probe.quotaRemaining,
    quotaDailyLimit: probe.quotaDailyLimit,
    memberGateState: readiness.state,
    productionUnlocked: readiness.productionUnlocked,
    r04Verdict: readiness.productionUnlocked ? "adoptable" : "blocked",
    blockingReasons,
    channelSwitched: false,
    paidApiFallback: false,
    paidApiFallbackCount: 0,
    flowCreditsUsed: 0,
    loopbackBridgeFallbackCount: 0,
    checkedAt: nowIso,
  };
  assertNoSensitiveLeakage(result);
  return result;
}

// ============================================================
// Persistence Helpers (Drafts, Lineage Versions & Model Usage)
// ============================================================

interface DraftRow {
  draft_id: string;
  project_id: string;
  job_id: string;
  step_id: string;
  operation: AiStudioMusicOperationMode;
  model_id: string;
  style_json: string;
  parent_version_id: string | null;
  root_version_id: string | null;
  status: "active" | "completed" | "retained_on_block" | "reconciling";
  retained_reason: string | null;
  created_at: string;
  updated_at: string;
}

interface VersionRow {
  version_id: string;
  project_id: string;
  job_id: string;
  step_id: string;
  request_key: string;
  operation: AiStudioMusicOperationMode;
  version_label: string;
  variation_index: number;
  parent_version_id: string | null;
  root_version_id: string;
  model_id: string;
  account_alias: string;
  region_code: string | null;
  platform_origin: AiStudioMusicPlatformOrigin;
  style_json: string;
  audio_path: string;
  file_name: string;
  format: AiStudioMusicAudioFormat;
  mime_type: string;
  duration_ms: number;
  size_bytes: number;
  sha256: string;
  non_silent_verified: number;
  remote_artifact_ref: string | null;
  submission_phase: SubmissionPhase;
  resource_state: SubmissionResourceState;
  created_at: string;
}

interface UsageRow {
  project_id: string;
  account_alias: string;
  model_id: string;
  date_key: string;
  generate_count: number;
  variation_count: number;
  total_duration_ms: number;
  total_runs: number;
  last_run_at: string | null;
}

function normalizeStyleSpec(raw: AiStudioMusicStyleSpec): AiStudioMusicStyleSpec {
  const genre = sanitizeDisplayText(raw.genre ?? "", 64).trim();
  const mood = sanitizeDisplayText(raw.mood ?? "", 64).trim();
  const description = sanitizeMultilineText(raw.description ?? "", 2000).trim();
  const instruments = Array.isArray(raw.instruments)
    ? raw.instruments.map((i) => sanitizeDisplayText(String(i), 48).trim()).filter(Boolean).slice(0, 12)
    : undefined;
  const tempoBpm =
    typeof raw.tempoBpm === "number" && Number.isFinite(raw.tempoBpm)
      ? Math.max(30, Math.min(300, Math.round(raw.tempoBpm)))
      : null;
  return {
    genre,
    mood,
    tempoBpm,
    ...(instruments && instruments.length > 0 ? { instruments } : {}),
    description,
  };
}

function mapDraftRow(row: DraftRow): AiStudioMusicDraftRecordView {
  let style: AiStudioMusicStyleSpec = { genre: "", mood: "", description: "" };
  try {
    style = JSON.parse(row.style_json) as AiStudioMusicStyleSpec;
  } catch {
    style = { genre: "", mood: "", description: "" };
  }
  return {
    draftId: row.draft_id,
    projectId: row.project_id,
    jobId: row.job_id,
    stepId: row.step_id,
    operation: row.operation,
    modelId: row.model_id,
    style,
    parentVersionId: row.parent_version_id,
    rootVersionId: row.root_version_id,
    status: row.status,
    retainedReason: row.retained_reason,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapVersionRow(row: VersionRow): AiStudioMusicVersionView {
  let style: AiStudioMusicStyleSpec = { genre: "", mood: "", description: "" };
  try {
    style = JSON.parse(row.style_json) as AiStudioMusicStyleSpec;
  } catch {
    style = { genre: "", mood: "", description: "" };
  }
  return {
    versionId: row.version_id,
    projectId: row.project_id,
    jobId: row.job_id,
    stepId: row.step_id,
    requestKey: row.request_key,
    operation: row.operation,
    versionLabel: row.version_label,
    variationIndex: row.variation_index,
    parentVersionId: row.parent_version_id,
    rootVersionId: row.root_version_id,
    modelId: row.model_id,
    accountAlias: row.account_alias,
    regionCode: row.region_code,
    platformOrigin: row.platform_origin,
    style,
    audioPath: row.audio_path,
    fileName: row.file_name,
    format: row.format,
    mimeType: row.mime_type,
    durationMs: row.duration_ms,
    sizeBytes: row.size_bytes,
    sha256: row.sha256,
    nonSilentVerified: true,
    blankPlaceholderRejected: false,
    remoteArtifactRef: row.remote_artifact_ref,
    submissionPhase: row.submission_phase,
    resourceState: row.resource_state,
    humanListeningStatus: "NOT_RUN",
    channelSwitched: false,
    paidApiFallback: false,
    paidApiFallbackCount: 0,
    flowCreditsUsed: 0,
    loopbackBridgeFallbackCount: 0,
    createdAt: row.created_at,
  };
}

function mapUsageRow(row: UsageRow): AiStudioMusicModelUsageView {
  return {
    projectId: row.project_id,
    accountAlias: row.account_alias,
    modelId: row.model_id,
    dateKey: row.date_key,
    generateCount: row.generate_count,
    variationCount: row.variation_count,
    totalDurationMs: row.total_duration_ms,
    totalRuns: row.total_runs,
    lastRunAt: row.last_run_at,
  };
}

function upsertMusicDraft(
  db: DatabaseSync,
  params: {
    projectId: string;
    jobId: string;
    stepId: string;
    operation: AiStudioMusicOperationMode;
    modelId: string;
    style: AiStudioMusicStyleSpec;
    parentVersionId: string | null;
    rootVersionId: string | null;
    status: "active" | "completed" | "retained_on_block" | "reconciling";
    retainedReason: string | null;
    nowIso: string;
  },
): AiStudioMusicDraftRecordView {
  ensureMusicMemberSchema(db);
  const existing = db
    .prepare(
      "SELECT * FROM aistudio_music_member_drafts WHERE project_id = ? AND job_id = ? AND step_id = ?",
    )
    .get(params.projectId, params.jobId, params.stepId) as DraftRow | undefined;

  const draftId = existing?.draft_id ?? `mus-draft-${crypto.randomUUID().slice(0, 12)}`;
  const createdAt = existing?.created_at ?? params.nowIso;
  const styleJson = JSON.stringify(params.style);

  if (existing) {
    db.prepare(
      `UPDATE aistudio_music_member_drafts
       SET operation = ?, model_id = ?, style_json = ?, parent_version_id = ?,
           root_version_id = ?, status = ?, retained_reason = ?, updated_at = ?
       WHERE draft_id = ?`,
    ).run(
      params.operation,
      params.modelId,
      styleJson,
      params.parentVersionId,
      params.rootVersionId,
      params.status,
      params.retainedReason,
      params.nowIso,
      draftId,
    );
  } else {
    db.prepare(
      `INSERT INTO aistudio_music_member_drafts (
        draft_id, project_id, job_id, step_id, operation, model_id, style_json,
        parent_version_id, root_version_id, status, retained_reason, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      draftId,
      params.projectId,
      params.jobId,
      params.stepId,
      params.operation,
      params.modelId,
      styleJson,
      params.parentVersionId,
      params.rootVersionId,
      params.status,
      params.retainedReason,
      createdAt,
      params.nowIso,
    );
  }

  return {
    draftId,
    projectId: params.projectId,
    jobId: params.jobId,
    stepId: params.stepId,
    operation: params.operation,
    modelId: params.modelId,
    style: params.style,
    parentVersionId: params.parentVersionId,
    rootVersionId: params.rootVersionId,
    status: params.status,
    retainedReason: params.retainedReason,
    createdAt,
    updatedAt: params.nowIso,
  };
}

function recordModelUsageIncrement(
  db: DatabaseSync,
  params: {
    projectId: string;
    accountAlias: string;
    modelId: string;
    operation: AiStudioMusicOperationMode;
    durationMs: number;
    now: Date;
  },
): AiStudioMusicModelUsageView {
  ensureMusicMemberSchema(db);
  const dateKey = getLocalDateKey(params.now);
  const nowIso = params.now.toISOString();
  const genInc = params.operation === "generate" ? 1 : 0;
  const varInc = params.operation === "variation" ? 1 : 0;

  db.prepare(
    `INSERT INTO aistudio_music_member_model_usage (
      project_id, account_alias, model_id, date_key,
      generate_count, variation_count, total_duration_ms, total_runs, last_run_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)
    ON CONFLICT(project_id, account_alias, model_id, date_key) DO UPDATE SET
      generate_count = generate_count + excluded.generate_count,
      variation_count = variation_count + excluded.variation_count,
      total_duration_ms = total_duration_ms + excluded.total_duration_ms,
      total_runs = total_runs + 1,
      last_run_at = excluded.last_run_at`,
  ).run(
    params.projectId,
    params.accountAlias,
    params.modelId,
    dateKey,
    genInc,
    varInc,
    Math.max(0, Math.round(params.durationMs)),
    nowIso,
  );

  const row = db
    .prepare(
      `SELECT * FROM aistudio_music_member_model_usage
       WHERE project_id = ? AND account_alias = ? AND model_id = ? AND date_key = ?`,
    )
    .get(params.projectId, params.accountAlias, params.modelId, dateKey) as unknown as UsageRow;
  return mapUsageRow(row);
}

function atomicWriteVersionedAudio(
  outputDir: string,
  fileName: string,
  bytes: Buffer,
): string {
  fs.mkdirSync(outputDir, { recursive: true });
  const targetPath = path.join(outputDir, fileName);
  const tmpPath = `${targetPath}.${crypto.randomUUID().slice(0, 8)}.tmp`;
  fs.writeFileSync(tmpPath, bytes);
  fs.renameSync(tmpPath, targetPath);
  return targetPath;
}

export function listMusicMemberDrafts(
  dbOrStore: DatabaseSync | HubDatabase | AiStudioStore,
  projectId: string,
  limit = 20,
): AiStudioMusicDraftRecordView[] {
  const db = getConn(dbOrStore);
  ensureMusicMemberSchema(db);
  const rows = db
    .prepare(
      `SELECT * FROM aistudio_music_member_drafts
       WHERE project_id = ? ORDER BY updated_at DESC LIMIT ?`,
    )
    .all(projectId, Math.max(1, Math.min(100, limit))) as unknown as DraftRow[];
  return rows.map(mapDraftRow);
}

export function listMusicMemberVersions(
  dbOrStore: DatabaseSync | HubDatabase | AiStudioStore,
  projectId: string,
  options?: { rootVersionId?: string; limit?: number },
): AiStudioMusicVersionView[] {
  const db = getConn(dbOrStore);
  ensureMusicMemberSchema(db);
  const limit = Math.max(1, Math.min(100, options?.limit ?? 30));
  const rows = options?.rootVersionId
    ? (db
        .prepare(
          `SELECT * FROM aistudio_music_member_versions
           WHERE project_id = ? AND root_version_id = ?
           ORDER BY variation_index ASC, created_at ASC LIMIT ?`,
        )
        .all(projectId, options.rootVersionId, limit) as unknown as VersionRow[])
    : (db
        .prepare(
          `SELECT * FROM aistudio_music_member_versions
           WHERE project_id = ? ORDER BY created_at DESC LIMIT ?`,
        )
        .all(projectId, limit) as unknown as VersionRow[]);
  return rows.map(mapVersionRow);
}

export function listMusicMemberModelUsage(
  dbOrStore: DatabaseSync | HubDatabase | AiStudioStore,
  projectId: string,
  limit = 30,
): AiStudioMusicModelUsageView[] {
  const db = getConn(dbOrStore);
  ensureMusicMemberSchema(db);
  const rows = db
    .prepare(
      `SELECT * FROM aistudio_music_member_model_usage
       WHERE project_id = ? ORDER BY date_key DESC, last_run_at DESC LIMIT ?`,
    )
    .all(projectId, Math.max(1, Math.min(100, limit))) as unknown as UsageRow[];
  return rows.map(mapUsageRow);
}

export function getMusicMemberVersionById(
  dbOrStore: DatabaseSync | HubDatabase | AiStudioStore,
  projectId: string,
  versionId: string,
): AiStudioMusicVersionView | null {
  const db = getConn(dbOrStore);
  ensureMusicMemberSchema(db);
  const row = db
    .prepare(
      "SELECT * FROM aistudio_music_member_versions WHERE project_id = ? AND version_id = ?",
    )
    .get(projectId, versionId) as VersionRow | undefined;
  return row ? mapVersionRow(row) : null;
}

// ============================================================
// Controlled Execution: generate & variation + R06 Anti-Resubmit
// ============================================================

export interface RunMemberMusicInput {
  projectId: string;
  jobId: string;
  stepId: string;
  requestKey: string;
  operation: AiStudioMusicOperationMode;
  modelId?: string;
  style: AiStudioMusicStyleSpec;
  parentVersionId?: string | null;
  expectedAccountAlias?: string;
  requestedUrl?: string;
  requestedPermissions?: string[];
  executionChannel?: string;
  outputDir?: string;
}

export interface RunMemberMusicDeps {
  store: AiStudioStore;
  hubDb: HubDatabase;
  memberConnector: AiStudioMemberConnector;
  transport?: MusicMemberTransport | null;
  defaultOutputDir?: string;
  clock?: () => Date;
}

export interface RunMemberMusicResult {
  ok: boolean;
  deduplicated: boolean;
  status:
    | "completed"
    | "deduplicated"
    | "outcome_unknown"
    | "blocked_eligibility"
    | "rejected_invalid_audio"
    | "failed_before_submit";
  code: string | null;
  reason: string;
  stayedInOriginalTask: true;
  draftRetained: true;
  blankPlaceholderUsed: false;
  channelSwitched: false;
  paidApiFallback: false;
  paidApiFallbackCount: 0;
  flowCreditsUsed: 0;
  loopbackBridgeFallbackCount: 0;
  reconcileOnlyZeroRegeneration: true;
  eligibility: AiStudioMusicEligibilityResult | null;
  draft: AiStudioMusicDraftRecordView;
  version: AiStudioMusicVersionView | null;
  modelUsage: AiStudioMusicModelUsageView | null;
  submissionPhase: SubmissionPhase;
  resourceState: SubmissionResourceState;
  audioInspection: RealMusicAudioInspectionResult | null;
}

function defaultMusicOutputDir(projectId: string): string {
  return path.join(os.tmpdir(), "ai-hub-music-artifacts", sanitizeDisplayText(projectId, 48));
}

function computePayloadFingerprint(input: {
  operation: AiStudioMusicOperationMode;
  modelId: string;
  style: AiStudioMusicStyleSpec;
  parentVersionId: string | null;
}): string {
  return crypto
    .createHash("sha256")
    .update(JSON.stringify(input))
    .digest("hex");
}

function persistValidMusicVersionAndUsage(
  musicDb: DatabaseSync,
  params: {
    versionId: string;
    projectId: string;
    jobId: string;
    stepId: string;
    requestKey: string;
    operation: AiStudioMusicOperationMode;
    versionLabel: string;
    variationIndex: number;
    parentVersionId: string | null;
    rootVersionId: string;
    modelId: string;
    accountAlias: string;
    regionCode: string | null;
    style: AiStudioMusicStyleSpec;
    outputDir: string;
    audioBytes: Buffer;
    inspection: RealMusicAudioInspectionResult;
    remoteArtifactRef: string | null;
    now: Date;
  },
): { version: AiStudioMusicVersionView; usage: AiStudioMusicModelUsageView } {
  const nowIso = params.now.toISOString();
  const format = params.inspection.format!;
  const safeRoot = params.rootVersionId.replace(/[^a-zA-Z0-9_-]/g, "");
  const safeVer = params.versionId.replace(/[^a-zA-Z0-9_-]/g, "");
  const fileName = `${safeRoot}-${params.versionLabel}-${safeVer}.${format}`;
  const audioPath = atomicWriteVersionedAudio(params.outputDir, fileName, params.audioBytes);

  ensureMusicMemberSchema(musicDb);
  musicDb
    .prepare(
      `INSERT INTO aistudio_music_member_versions (
        version_id, project_id, job_id, step_id, request_key, operation,
        version_label, variation_index, parent_version_id, root_version_id,
        model_id, account_alias, region_code, platform_origin, style_json,
        audio_path, file_name, format, mime_type, duration_ms, size_bytes,
        sha256, non_silent_verified, remote_artifact_ref,
        submission_phase, resource_state, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, 'saved', 'none', ?)`,
    )
    .run(
      params.versionId,
      params.projectId,
      params.jobId,
      params.stepId,
      params.requestKey,
      params.operation,
      params.versionLabel,
      params.variationIndex,
      params.parentVersionId,
      params.rootVersionId,
      params.modelId,
      params.accountAlias,
      params.regionCode,
      AI_STUDIO_MUSIC_PLATFORM_ORIGIN,
      JSON.stringify(params.style),
      audioPath,
      fileName,
      format,
      params.inspection.mimeType ?? MIME_BY_FORMAT[format],
      params.inspection.durationMs!,
      params.inspection.sizeBytes,
      params.inspection.sha256,
      params.remoteArtifactRef,
      nowIso,
    );

  const usage = recordModelUsageIncrement(musicDb, {
    projectId: params.projectId,
    accountAlias: params.accountAlias,
    modelId: params.modelId,
    operation: params.operation,
    durationMs: params.inspection.durationMs!,
    now: params.now,
  });

  const version: AiStudioMusicVersionView = {
    versionId: params.versionId,
    projectId: params.projectId,
    jobId: params.jobId,
    stepId: params.stepId,
    requestKey: params.requestKey,
    operation: params.operation,
    versionLabel: params.versionLabel,
    variationIndex: params.variationIndex,
    parentVersionId: params.parentVersionId,
    rootVersionId: params.rootVersionId,
    modelId: params.modelId,
    accountAlias: params.accountAlias,
    regionCode: params.regionCode,
    platformOrigin: AI_STUDIO_MUSIC_PLATFORM_ORIGIN,
    style: params.style,
    audioPath,
    fileName,
    format,
    mimeType: params.inspection.mimeType ?? MIME_BY_FORMAT[format],
    durationMs: params.inspection.durationMs!,
    sizeBytes: params.inspection.sizeBytes,
    sha256: params.inspection.sha256,
    nonSilentVerified: true,
    blankPlaceholderRejected: false,
    remoteArtifactRef: params.remoteArtifactRef,
    submissionPhase: "saved",
    resourceState: "none",
    humanListeningStatus: "NOT_RUN",
    channelSwitched: false,
    paidApiFallback: false,
    paidApiFallbackCount: 0,
    flowCreditsUsed: 0,
    loopbackBridgeFallbackCount: 0,
    createdAt: nowIso,
  };

  return { version, usage };
}

/**
 * 执行 R26 原创音乐生成（generate）或基于原件的变体创作（variation）。
 */
export async function runMemberMusicCreation(
  input: RunMemberMusicInput,
  deps: RunMemberMusicDeps,
): Promise<RunMemberMusicResult> {
  validateProjectId(input.projectId);
  const now = (deps.clock ?? (() => new Date()))();
  const nowIso = now.toISOString();
  const musicDb = getConn(deps.store);
  const hubConn = getConn(deps.hubDb);
  ensureMusicMemberSchema(musicDb);
  ensureSubmissionGuardSchema(hubConn);

  const modelId =
    sanitizeModelName(input.modelId ?? AI_STUDIO_MUSIC_DEFAULT_MODEL) || AI_STUDIO_MUSIC_DEFAULT_MODEL;
  const style = normalizeStyleSpec(input.style);

  if (!style.description) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "请提供原创音乐描述或风格提示词。",
      retryable: false,
      possibleCharge: false,
      nextAction: "填写风格、情绪与描述后再提交。",
    });
  }

  let parentVersion: AiStudioMusicVersionView | null = null;
  let rootVersionIdForDraft: string | null = null;
  if (input.operation === "variation") {
    if (!input.parentVersionId) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "变体创作（variation）必须指定原件 parentVersionId。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请先选择已保存的原创版本（如 v0）作为变体父件。",
      });
    }
    parentVersion = getMusicMemberVersionById(musicDb, input.projectId, input.parentVersionId);
    if (!parentVersion) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: `未找到指定的父版本原件（${sanitizeDisplayText(input.parentVersionId, 64)}）。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "确认父版本属于当前项目并已完成有效音频校验。",
      });
    }
    rootVersionIdForDraft = parentVersion.rootVersionId;
  }

  // 1. Always persist draft inside original task first (so any block preserves it!)
  let draft = upsertMusicDraft(musicDb, {
    projectId: input.projectId,
    jobId: input.jobId,
    stepId: input.stepId,
    operation: input.operation,
    modelId,
    style,
    parentVersionId: parentVersion?.versionId ?? null,
    rootVersionId: rootVersionIdForDraft,
    status: "active",
    retainedReason: null,
    nowIso,
  });

  // 2. Check R06 retry eligibility ONLY when a prior record already exists for (jobId, stepId)
  const priorLifecycle = hubConn
    .prepare("SELECT submission_phase FROM submission_lifecycle_records WHERE job_id = ? AND step_id = ? LIMIT 1")
    .get(input.jobId, input.stepId) as { submission_phase: SubmissionPhase } | undefined;
  if (priorLifecycle) {
    const existingEligibility = checkUnsubmittedRetryEligibility(hubConn, input.jobId, input.stepId);
    if (!existingEligibility.eligible) {
      assertEligibleForUnsubmittedRetry(hubConn, input.jobId, input.stepId);
    }
  }

  // 3. Independent eligibility check (R04 -> R20 -> model/region/non-paid/quota)
  const eligibility = await verifyMusicMemberEligibility(
    {
      projectId: input.projectId,
      modelId,
      expectedAccountAlias: input.expectedAccountAlias,
      requestedUrl: input.requestedUrl,
      requestedPermissions: input.requestedPermissions,
      executionChannel: input.executionChannel,
    },
    {
      memberConnector: deps.memberConnector,
      transport: deps.transport,
      clock: deps.clock,
    },
  );

  if (!eligibility.eligible) {
    const retainedReason = eligibility.blockingReasons[0] ?? eligibility.statusLabel;
    draft = upsertMusicDraft(musicDb, {
      projectId: input.projectId,
      jobId: input.jobId,
      stepId: input.stepId,
      operation: input.operation,
      modelId,
      style,
      parentVersionId: parentVersion?.versionId ?? null,
      rootVersionId: rootVersionIdForDraft,
      status: "retained_on_block",
      retainedReason,
      nowIso,
    });
    const out: RunMemberMusicResult = {
      ok: false,
      deduplicated: false,
      status: "blocked_eligibility",
      code: eligibility.status,
      reason: retainedReason,
      stayedInOriginalTask: true,
      draftRetained: true,
      blankPlaceholderUsed: false,
      channelSwitched: false,
      paidApiFallback: false,
      paidApiFallbackCount: 0,
      flowCreditsUsed: 0,
      loopbackBridgeFallbackCount: 0,
      reconcileOnlyZeroRegeneration: true,
      eligibility,
      draft,
      version: null,
      modelUsage: null,
      submissionPhase: "unsubmitted",
      resourceState: "none",
      audioInspection: null,
    };
    assertNoSensitiveLeakage(out);
    return out;
  }

  const readiness = deps.memberConnector.assertReadyForToolExecution({
    projectId: input.projectId,
    toolId: "music",
    requiredModel: modelId,
    expectedAccountAlias: input.expectedAccountAlias,
  });
  const binding = readiness.binding!;
  const safeAccountAlias = sanitizeAccountAlias(binding.accountAlias);

  // 4. Atomic R06 idempotency lock + pre-submit commitment inside SQLite IMMEDIATE tx
  const fingerprint = computePayloadFingerprint({
    operation: input.operation,
    modelId,
    style,
    parentVersionId: parentVersion?.versionId ?? null,
  });

  let lockRes: ReturnType<typeof acquireOrDeduplicateSubmissionInTx>;
  hubConn.exec("BEGIN IMMEDIATE");
  try {
    lockRes = acquireOrDeduplicateSubmissionInTx(hubConn, {
      projectId: input.projectId,
      requestKey: input.requestKey,
      payloadFingerprint: fingerprint,
      jobId: input.jobId,
      createdAt: nowIso,
    });
    if (!lockRes.deduplicated) {
      recordPreSubmitCommitmentInTx(hubConn, {
        jobId: input.jobId,
        stepId: input.stepId,
        attemptId: `mus-att-${crypto.randomUUID().slice(0, 10)}`,
        projectId: input.projectId,
        requestKey: input.requestKey,
        platform: "aistudio",
        submissionPhase: "unsubmitted",
        resourceState: "none",
        evidenceSummary: `已固化音乐${input.operation === "variation" ? "变体" : "原创"}提交前记录（模型 ${modelId}）。`,
        updatedAt: nowIso,
      });
    }
    hubConn.exec("COMMIT");
  } catch (err) {
    try {
      hubConn.exec("ROLLBACK");
    } catch {
      // ignore rollback failure
    }
    throw err;
  }

  if (lockRes.deduplicated) {
    const existingVer = musicDb
      .prepare(
        "SELECT * FROM aistudio_music_member_versions WHERE project_id = ? AND request_key = ? LIMIT 1",
      )
      .get(input.projectId, input.requestKey) as VersionRow | undefined;
    return {
      ok: true,
      deduplicated: true,
      status: "deduplicated",
      code: "IDEMPOTENT_DEDUPLICATED",
      reason: `检测到相同请求键 ${input.requestKey} 的重复提交，已复用原任务 ${lockRes.existingJobId ?? input.jobId}，零重复生成。`,
      stayedInOriginalTask: true,
      draftRetained: true,
      blankPlaceholderUsed: false,
      channelSwitched: false,
      paidApiFallback: false,
      paidApiFallbackCount: 0,
      flowCreditsUsed: 0,
      loopbackBridgeFallbackCount: 0,
      reconcileOnlyZeroRegeneration: true,
      eligibility,
      draft,
      version: existingVer ? mapVersionRow(existingVer) : null,
      modelUsage: null,
      submissionPhase: existingVer ? "saved" : "outcome_unknown",
      resourceState: "none",
      audioInspection: null,
    };
  }

  // 5. Transition to outcome_unknown BEFORE invoking external transport
  hubConn.exec("BEGIN IMMEDIATE");
  try {
    transitionSubmissionLifecycleInTx(hubConn, {
      jobId: input.jobId,
      stepId: input.stepId,
      submissionPhase: "outcome_unknown",
      remoteRef: binding.remoteSessionRef,
      evidenceSummary: `已进入音乐${input.operation === "variation" ? "变体" : "原创"}提交窗（模型 ${modelId}），结果确认前禁止重投。`,
      updatedAt: nowIso,
    });
    hubConn.exec("COMMIT");
  } catch (err) {
    try {
      hubConn.exec("ROLLBACK");
    } catch {
      // ignore
    }
    throw err;
  }

  let transportOutcome: MusicMemberTransportOutcome;
  try {
    transportOutcome = await deps.transport!.submitMusic({
      projectId: input.projectId,
      jobId: input.jobId,
      stepId: input.stepId,
      requestKey: input.requestKey,
      operation: input.operation,
      modelId,
      style,
      accountAlias: safeAccountAlias,
      boundTabId: binding.boundTabId,
      remoteSessionRef: binding.remoteSessionRef,
      parentVersionId: parentVersion?.versionId ?? null,
      parentRemoteArtifactRef: parentVersion?.remoteArtifactRef ?? null,
      parentAudioSha256: parentVersion?.sha256 ?? null,
    });
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    draft = upsertMusicDraft(musicDb, {
      projectId: input.projectId,
      jobId: input.jobId,
      stepId: input.stepId,
      operation: input.operation,
      modelId,
      style,
      parentVersionId: parentVersion?.versionId ?? null,
      rootVersionId: rootVersionIdForDraft,
      status: "reconciling",
      retainedReason: `提交后连接异常（结果不明，请按原会话核对不重投）：${sanitizeDisplayText(errMsg, 180)}`,
      nowIso,
    });
    return {
      ok: false,
      deduplicated: false,
      status: "outcome_unknown",
      code: "SUBMISSION_UNKNOWN",
      reason: draft.retainedReason ?? "提交后结果不明，请按原会话核对。",
      stayedInOriginalTask: true,
      draftRetained: true,
      blankPlaceholderUsed: false,
      channelSwitched: false,
      paidApiFallback: false,
      paidApiFallbackCount: 0,
      flowCreditsUsed: 0,
      loopbackBridgeFallbackCount: 0,
      reconcileOnlyZeroRegeneration: true,
      eligibility,
      draft,
      version: null,
      modelUsage: null,
      submissionPhase: "outcome_unknown",
      resourceState: "none",
      audioInspection: null,
    };
  }

  if (transportOutcome.status === "blocked_before_submit") {
    hubConn.exec("BEGIN IMMEDIATE");
    try {
      transitionSubmissionLifecycleInTx(hubConn, {
        jobId: input.jobId,
        stepId: input.stepId,
        submissionPhase: "unsubmitted",
        evidenceSummary: `提交前受阻（${transportOutcome.blockReason}）：${transportOutcome.reason}，已保留原任务草稿。`,
        updatedAt: nowIso,
      });
      hubConn.exec("COMMIT");
    } catch {
      try {
        hubConn.exec("ROLLBACK");
      } catch {
        // ignore
      }
    }
    draft = upsertMusicDraft(musicDb, {
      projectId: input.projectId,
      jobId: input.jobId,
      stepId: input.stepId,
      operation: input.operation,
      modelId,
      style,
      parentVersionId: parentVersion?.versionId ?? null,
      rootVersionId: rootVersionIdForDraft,
      status: "retained_on_block",
      retainedReason: transportOutcome.reason,
      nowIso,
    });
    return {
      ok: false,
      deduplicated: false,
      status: "blocked_eligibility",
      code: transportOutcome.blockReason,
      reason: transportOutcome.reason,
      stayedInOriginalTask: true,
      draftRetained: true,
      blankPlaceholderUsed: false,
      channelSwitched: false,
      paidApiFallback: false,
      paidApiFallbackCount: 0,
      flowCreditsUsed: 0,
      loopbackBridgeFallbackCount: 0,
      reconcileOnlyZeroRegeneration: true,
      eligibility,
      draft,
      version: null,
      modelUsage: null,
      submissionPhase: "unsubmitted",
      resourceState: "none",
      audioInspection: null,
    };
  }

  if (transportOutcome.status === "failed_before_submit") {
    hubConn.exec("BEGIN IMMEDIATE");
    try {
      transitionSubmissionLifecycleInTx(hubConn, {
        jobId: input.jobId,
        stepId: input.stepId,
        submissionPhase: "unsubmitted",
        evidenceSummary: `提交前中止：${transportOutcome.reason}`,
        updatedAt: nowIso,
      });
      hubConn.exec("COMMIT");
    } catch {
      try {
        hubConn.exec("ROLLBACK");
      } catch {
        // ignore
      }
    }
    draft = upsertMusicDraft(musicDb, {
      projectId: input.projectId,
      jobId: input.jobId,
      stepId: input.stepId,
      operation: input.operation,
      modelId,
      style,
      parentVersionId: parentVersion?.versionId ?? null,
      rootVersionId: rootVersionIdForDraft,
      status: "retained_on_block",
      retainedReason: transportOutcome.reason,
      nowIso,
    });
    return {
      ok: false,
      deduplicated: false,
      status: "failed_before_submit",
      code: "FAILED_BEFORE_SUBMIT",
      reason: transportOutcome.reason,
      stayedInOriginalTask: true,
      draftRetained: true,
      blankPlaceholderUsed: false,
      channelSwitched: false,
      paidApiFallback: false,
      paidApiFallbackCount: 0,
      flowCreditsUsed: 0,
      loopbackBridgeFallbackCount: 0,
      reconcileOnlyZeroRegeneration: true,
      eligibility,
      draft,
      version: null,
      modelUsage: null,
      submissionPhase: "unsubmitted",
      resourceState: "none",
      audioInspection: null,
    };
  }

  if (transportOutcome.status === "outcome_unknown") {
    hubConn.exec("BEGIN IMMEDIATE");
    try {
      transitionSubmissionLifecycleInTx(hubConn, {
        jobId: input.jobId,
        stepId: input.stepId,
        submissionPhase: "outcome_unknown",
        remoteRef: transportOutcome.remoteRef ?? binding.remoteSessionRef,
        evidenceSummary: `提交后结果不明（严禁盲目重投）：${transportOutcome.reason}`,
        updatedAt: nowIso,
      });
      hubConn.exec("COMMIT");
    } catch {
      try {
        hubConn.exec("ROLLBACK");
      } catch {
        // ignore
      }
    }
    draft = upsertMusicDraft(musicDb, {
      projectId: input.projectId,
      jobId: input.jobId,
      stepId: input.stepId,
      operation: input.operation,
      modelId,
      style,
      parentVersionId: parentVersion?.versionId ?? null,
      rootVersionId: rootVersionIdForDraft,
      status: "reconciling",
      retainedReason: transportOutcome.reason,
      nowIso,
    });
    return {
      ok: false,
      deduplicated: false,
      status: "outcome_unknown",
      code: "SUBMISSION_UNKNOWN",
      reason: transportOutcome.reason,
      stayedInOriginalTask: true,
      draftRetained: true,
      blankPlaceholderUsed: false,
      channelSwitched: false,
      paidApiFallback: false,
      paidApiFallbackCount: 0,
      flowCreditsUsed: 0,
      loopbackBridgeFallbackCount: 0,
      reconcileOnlyZeroRegeneration: true,
      eligibility,
      draft,
      version: null,
      modelUsage: null,
      submissionPhase: "outcome_unknown",
      resourceState: "none",
      audioInspection: null,
    };
  }

  // 6. Strict real audio container + non-silent / non-blank placeholder check
  const inspection = inspectRealMusicAudioBuffer(transportOutcome.audioBytes);
  if (!inspection.ok) {
    draft = upsertMusicDraft(musicDb, {
      projectId: input.projectId,
      jobId: input.jobId,
      stepId: input.stepId,
      operation: input.operation,
      modelId,
      style,
      parentVersionId: parentVersion?.versionId ?? null,
      rootVersionId: rootVersionIdForDraft,
      status: "retained_on_block",
      retainedReason: inspection.reason,
      nowIso,
    });
    return {
      ok: false,
      deduplicated: false,
      status: "rejected_invalid_audio",
      code: inspection.code,
      reason: inspection.reason,
      stayedInOriginalTask: true,
      draftRetained: true,
      blankPlaceholderUsed: false,
      channelSwitched: false,
      paidApiFallback: false,
      paidApiFallbackCount: 0,
      flowCreditsUsed: 0,
      loopbackBridgeFallbackCount: 0,
      reconcileOnlyZeroRegeneration: true,
      eligibility,
      draft,
      version: null,
      modelUsage: null,
      submissionPhase: "outcome_unknown",
      resourceState: "none",
      audioInspection: inspection,
    };
  }

  // 7. Compute version lineage (`v0` -> `var1` -> `var2`) & persist atomically
  const versionId = `mus-ver-${crypto.randomUUID().slice(0, 12)}`;
  let rootVersionId = versionId;
  let variationIndex = 0;
  let versionLabel = "v0";

  if (parentVersion) {
    rootVersionId = parentVersion.rootVersionId;
    const maxRow = musicDb
      .prepare(
        `SELECT MAX(variation_index) AS max_idx
         FROM aistudio_music_member_versions
         WHERE project_id = ? AND root_version_id = ?`,
      )
      .get(input.projectId, rootVersionId) as { max_idx: number | null } | undefined;
    variationIndex = (maxRow?.max_idx ?? 0) + 1;
    versionLabel = `var${variationIndex}`;
  }

  const outputDir =
    input.outputDir ?? deps.defaultOutputDir ?? defaultMusicOutputDir(input.projectId);
  const { version, usage } = persistValidMusicVersionAndUsage(musicDb, {
    versionId,
    projectId: input.projectId,
    jobId: input.jobId,
    stepId: input.stepId,
    requestKey: input.requestKey,
    operation: input.operation,
    versionLabel,
    variationIndex,
    parentVersionId: parentVersion?.versionId ?? null,
    rootVersionId,
    modelId,
    accountAlias: safeAccountAlias,
    regionCode: transportOutcome.regionCode ?? eligibility.regionCode,
    style,
    outputDir,
    audioBytes: transportOutcome.audioBytes,
    inspection,
    remoteArtifactRef: transportOutcome.remoteArtifactRef,
    now,
  });

  hubConn.exec("BEGIN IMMEDIATE");
  try {
    transitionSubmissionLifecycleInTx(hubConn, {
      jobId: input.jobId,
      stepId: input.stepId,
      submissionPhase: "saved",
      remoteRef: transportOutcome.remoteArtifactRef,
      evidenceSummary: `已完成原创音乐保存（${versionLabel} · ${version.format.toUpperCase()} · ${version.durationMs}ms · SHA-256 ${version.sha256.slice(0, 12)} · 来源 aistudio_web）。`,
      updatedAt: nowIso,
    });
    hubConn.exec("COMMIT");
  } catch (err) {
    try {
      hubConn.exec("ROLLBACK");
    } catch {
      // ignore
    }
    throw err;
  }

  draft = upsertMusicDraft(musicDb, {
    projectId: input.projectId,
    jobId: input.jobId,
    stepId: input.stepId,
    operation: input.operation,
    modelId,
    style,
    parentVersionId: parentVersion?.versionId ?? null,
    rootVersionId,
    status: "completed",
    retainedReason: null,
    nowIso,
  });

  const out: RunMemberMusicResult = {
    ok: true,
    deduplicated: false,
    status: "completed",
    code: null,
    reason: `已完成音乐${input.operation === "variation" ? `变体（${versionLabel}，父件 ${parentVersion!.versionLabel}）` : `原创生成（${versionLabel}）`}并保存：${version.format.toUpperCase()} · ${version.durationMs}ms · 非静音校验通过。`,
    stayedInOriginalTask: true,
    draftRetained: true,
    blankPlaceholderUsed: false,
    channelSwitched: false,
    paidApiFallback: false,
    paidApiFallbackCount: 0,
    flowCreditsUsed: 0,
    loopbackBridgeFallbackCount: 0,
    reconcileOnlyZeroRegeneration: true,
    eligibility,
    draft,
    version,
    modelUsage: usage,
    submissionPhase: "saved",
    resourceState: "none",
    audioInspection: inspection,
  };
  assertNoSensitiveLeakage(out);
  return out;
}

// ============================================================
// R06 Read-Only Reconciliation (Zero Regeneration)
// ============================================================

export interface ReconcileMemberMusicResult {
  ok: boolean;
  reconcileOnlyZeroRegeneration: true;
  status: "recovered_saved" | "confirmed_not_submitted" | "still_unknown" | "rejected_invalid_audio";
  submissionPhase: SubmissionPhase;
  reason: string;
  version: AiStudioMusicVersionView | null;
  modelUsage: AiStudioMusicModelUsageView | null;
  audioInspection: RealMusicAudioInspectionResult | null;
  channelSwitched: false;
  paidApiFallback: false;
}

export async function reconcileMemberMusicRun(
  params: {
    projectId: string;
    jobId: string;
    stepId: string;
    outputDir?: string;
  },
  deps: RunMemberMusicDeps,
): Promise<ReconcileMemberMusicResult> {
  validateProjectId(params.projectId);
  const now = (deps.clock ?? (() => new Date()))();
  const nowIso = now.toISOString();
  const musicDb = getConn(deps.store);
  const hubConn = getConn(deps.hubDb);
  ensureMusicMemberSchema(musicDb);
  ensureSubmissionGuardSchema(hubConn);

  const lifecycleRow = hubConn
    .prepare(
      "SELECT * FROM submission_lifecycle_records WHERE job_id = ? AND step_id = ? LIMIT 1",
    )
    .get(params.jobId, params.stepId) as
    | {
        request_key: string;
        remote_ref: string | null;
        submission_phase: SubmissionPhase;
      }
    | undefined;

  if (!lifecycleRow) {
    return {
      ok: false,
      reconcileOnlyZeroRegeneration: true,
      status: "still_unknown",
      submissionPhase: "outcome_unknown",
      reason: "未找到对应原任务提交记录，请先核对任务编号与步骤编号（未执行重生成）。",
      version: null,
      modelUsage: null,
      audioInspection: null,
      channelSwitched: false,
      paidApiFallback: false,
    };
  }

  const draftRow = musicDb
    .prepare(
      "SELECT * FROM aistudio_music_member_drafts WHERE project_id = ? AND job_id = ? AND step_id = ? LIMIT 1",
    )
    .get(params.projectId, params.jobId, params.stepId) as DraftRow | undefined;

  if (!deps.transport) {
    return {
      ok: false,
      reconcileOnlyZeroRegeneration: true,
      status: "still_unknown",
      submissionPhase: lifecycleRow.submission_phase,
      reason: "当前未接入受管音乐会员通道，保持原记录待核对（零重生成、零渠道切换）。",
      version: null,
      modelUsage: null,
      audioInspection: null,
      channelSwitched: false,
      paidApiFallback: false,
    };
  }

  const outcome = await deps.transport.queryMusicOutcome({
    projectId: params.projectId,
    jobId: params.jobId,
    stepId: params.stepId,
    requestKey: lifecycleRow.request_key,
    remoteRef: lifecycleRow.remote_ref,
    remoteSessionRef: lifecycleRow.remote_ref ?? "",
  });

  if (outcome.status === "confirmed_not_submitted") {
    hubConn.exec("BEGIN IMMEDIATE");
    try {
      transitionSubmissionLifecycleInTx(hubConn, {
        jobId: params.jobId,
        stepId: params.stepId,
        submissionPhase: "unsubmitted",
        evidenceSummary: `对账确认未提交：${outcome.reason}`,
        updatedAt: nowIso,
      });
      hubConn.exec("COMMIT");
    } catch {
      try {
        hubConn.exec("ROLLBACK");
      } catch {
        // ignore
      }
    }
    if (draftRow) {
      upsertMusicDraft(musicDb, {
        projectId: params.projectId,
        jobId: params.jobId,
        stepId: params.stepId,
        operation: draftRow.operation,
        modelId: draftRow.model_id,
        style: JSON.parse(draftRow.style_json) as AiStudioMusicStyleSpec,
        parentVersionId: draftRow.parent_version_id,
        rootVersionId: draftRow.root_version_id,
        status: "retained_on_block",
        retainedReason: outcome.reason,
        nowIso,
      });
    }
    return {
      ok: true,
      reconcileOnlyZeroRegeneration: true,
      status: "confirmed_not_submitted",
      submissionPhase: "unsubmitted",
      reason: outcome.reason,
      version: null,
      modelUsage: null,
      audioInspection: null,
      channelSwitched: false,
      paidApiFallback: false,
    };
  }

  if (outcome.status === "still_unknown") {
    return {
      ok: false,
      reconcileOnlyZeroRegeneration: true,
      status: "still_unknown",
      submissionPhase: lifecycleRow.submission_phase,
      reason: outcome.reason,
      version: null,
      modelUsage: null,
      audioInspection: null,
      channelSwitched: false,
      paidApiFallback: false,
    };
  }

  // Recovered audio bytes -> must STILL pass real container + non-blank check!
  const inspection = inspectRealMusicAudioBuffer(outcome.audioBytes);
  if (!inspection.ok) {
    return {
      ok: false,
      reconcileOnlyZeroRegeneration: true,
      status: "rejected_invalid_audio",
      submissionPhase: "outcome_unknown",
      reason: inspection.reason,
      version: null,
      modelUsage: null,
      audioInspection: inspection,
      channelSwitched: false,
      paidApiFallback: false,
    };
  }

  const versionId = `mus-ver-${crypto.randomUUID().slice(0, 12)}`;
  const parentVersion =
    draftRow?.parent_version_id
      ? getMusicMemberVersionById(musicDb, params.projectId, draftRow.parent_version_id)
      : null;
  let rootVersionId = versionId;
  let variationIndex = 0;
  let versionLabel = "v0";
  if (parentVersion) {
    rootVersionId = parentVersion.rootVersionId;
    const maxRow = musicDb
      .prepare(
        "SELECT MAX(variation_index) AS max_idx FROM aistudio_music_member_versions WHERE project_id = ? AND root_version_id = ?",
      )
      .get(params.projectId, rootVersionId) as { max_idx: number | null } | undefined;
    variationIndex = (maxRow?.max_idx ?? 0) + 1;
    versionLabel = `var${variationIndex}`;
  }

  const memberStatus = deps.memberConnector.getStatus(params.projectId);
  const style = draftRow
    ? (JSON.parse(draftRow.style_json) as AiStudioMusicStyleSpec)
    : { genre: "", mood: "", description: "按原会话恢复的音乐作品" };
  const outputDir =
    params.outputDir ?? deps.defaultOutputDir ?? defaultMusicOutputDir(params.projectId);

  const { version, usage } = persistValidMusicVersionAndUsage(musicDb, {
    versionId,
    projectId: params.projectId,
    jobId: params.jobId,
    stepId: params.stepId,
    requestKey: lifecycleRow.request_key,
    operation: draftRow?.operation ?? "generate",
    versionLabel,
    variationIndex,
    parentVersionId: parentVersion?.versionId ?? null,
    rootVersionId,
    modelId: draftRow?.model_id ?? AI_STUDIO_MUSIC_DEFAULT_MODEL,
    accountAlias: sanitizeAccountAlias(memberStatus.accountAlias ?? "unknown"),
    regionCode: outcome.regionCode ?? null,
    style,
    outputDir,
    audioBytes: outcome.audioBytes,
    inspection,
    remoteArtifactRef: outcome.remoteArtifactRef,
    now,
  });

  hubConn.exec("BEGIN IMMEDIATE");
  try {
    transitionSubmissionLifecycleInTx(hubConn, {
      jobId: params.jobId,
      stepId: params.stepId,
      submissionPhase: "saved",
      remoteRef: outcome.remoteArtifactRef,
      evidenceSummary: `对账补取成功并校验保存（${versionLabel} · 零重生成）。`,
      updatedAt: nowIso,
    });
    hubConn.exec("COMMIT");
  } catch {
    try {
      hubConn.exec("ROLLBACK");
    } catch {
      // ignore
    }
  }

  return {
    ok: true,
    reconcileOnlyZeroRegeneration: true,
    status: "recovered_saved",
    submissionPhase: "saved",
    reason: `已按原会话补取并校验保存音乐（${versionLabel} · ${version.format.toUpperCase()} · ${version.durationMs}ms · 零重生成）。`,
    version,
    modelUsage: usage,
    audioInspection: inspection,
    channelSwitched: false,
    paidApiFallback: false,
  };
}

// ============================================================
// Snapshot / Status Builder (for both Panel & Agent MCP)
// ============================================================

export function getMusicMemberChannelStatus(options: {
  projectId: string | null;
  store: AiStudioStore;
  memberConnector: AiStudioMemberConnector;
  clock?: () => Date;
}): AiStudioMusicMemberStatusView {
  const nowIso = (options.clock ?? (() => new Date()))().toISOString();
  const memberStatus = options.memberConnector.getStatus(options.projectId);
  const eligibilityStatus: AiStudioMusicEligibilityStatus =
    memberStatus.state === "r04_blocked"
      ? "r04_blocked"
      : memberStatus.state === "verified_bound"
        ? "eligible"
        : "member_gate_blocked";

  const recentDrafts = options.projectId
    ? listMusicMemberDrafts(options.store, options.projectId, 15)
    : [];
  const recentVersions = options.projectId
    ? listMusicMemberVersions(options.store, options.projectId, { limit: 20 })
    : [];
  const modelUsage = options.projectId
    ? listMusicMemberModelUsage(options.store, options.projectId, 20)
    : [];

  const status: AiStudioMusicMemberStatusView = {
    ticketId: AI_STUDIO_MUSIC_MEMBER_TICKET_ID,
    projectId: options.projectId,
    platformOrigin: AI_STUDIO_MUSIC_PLATFORM_ORIGIN,
    defaultModelId: AI_STUDIO_MUSIC_DEFAULT_MODEL,
    supportedOperations: ["generate", "variation"],
    supportedFormats: ["wav", "mp3", "ogg"],
    memberGateState: memberStatus.state,
    memberGateStateLabel: AI_STUDIO_MEMBER_STATE_LABELS[memberStatus.state],
    eligibilityStatus,
    eligibilityLabel: AI_STUDIO_MUSIC_ELIGIBILITY_LABELS[eligibilityStatus],
    productionUnlocked: memberStatus.productionUnlocked,
    r04Verdict: memberStatus.r04Verdict,
    blockingReasons: memberStatus.r04BlockingReasons,
    blankPlaceholderAudioAllowed: false,
    nonDestructiveVersionedSaving: true,
    reconcileOnlyOnUnknownOutcome: true,
    channelSwitched: false,
    paidApiFallback: false,
    paidApiFallbackCount: 0,
    flowCreditsUsed: 0,
    loopbackBridgeFallbackCount: 0,
    liveOnlineVerificationStatus: "NOT_RUN",
    humanListeningStatus: "NOT_RUN",
    latestDraft: recentDrafts[0] ?? null,
    recentDrafts,
    recentVersions,
    modelUsage,
    updatedAt: nowIso,
  };
  assertNoSensitiveLeakage(status);
  return status;
}
