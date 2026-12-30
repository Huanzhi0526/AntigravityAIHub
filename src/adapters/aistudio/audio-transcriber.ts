import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { isPathInsideRealDir, isSensitiveFilePath } from "../../policy/security.js";
import {
  AI_STUDIO_AUDIO_ORIGIN_LABELS,
  AI_STUDIO_AUDIO_STATUS_LABELS,
  HUB_ERROR_CODES,
  HubError,
  detectSensitivePatterns,
  sanitizeAccountAlias,
  sanitizeDisplayText,
  sanitizeMultilineText,
  validateProjectId,
  type AiStudioAudioDurationSource,
  type AiStudioAudioExecutionOrigin,
  type AiStudioAudioExportFormat,
  type AiStudioAudioFormat,
  type AiStudioAudioInspectionResult,
  type AiStudioAudioMinutesView,
  type AiStudioAudioReviewClipView,
  type AiStudioAudioSaveResult,
  type AiStudioAudioSegmentInput,
  type AiStudioAudioSegmentView,
  type AiStudioAudioTranscriptStatus,
  type AiStudioAudioTranscriptView,
  type AiStudioAudioUnintelligibleItem,
} from "../../shared/index.js";
import { assertNoSensitiveLeakage } from "./sanitizer.js";
import type { AiStudioStore } from "./store.js";

// V22 (#42): Audio Transcription & Timestamped Summary
export const AISTUDIO_AUDIO_DESTINATION_URL = "https://aistudio.google.com/audio";
export const DEFAULT_AUDIO_MAX_SIZE_BYTES = 25 * 1024 * 1024; // 25 MiB default
export const MAX_ALLOWED_AUDIO_SIZE_BYTES = 50 * 1024 * 1024; // 50 MiB hard ceiling
export const DEFAULT_AUDIO_MAX_DURATION_MS = 30 * 60 * 1000; // 30 minutes default
const MAX_TRANSCRIPT_CHARS = 120_000;
const MAX_SUMMARY_CHARS = 16_000;
const MAX_SEGMENTS = 500;
const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:(?:\/\/|[^\\/])/;
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;

const AUDIO_FORMAT_META: Readonly<
  Record<AiStudioAudioFormat, { extensions: readonly string[]; mimeType: string }>
> = {
  wav: { extensions: [".wav"], mimeType: "audio/wav" },
  mp3: { extensions: [".mp3"], mimeType: "audio/mpeg" },
  m4a: { extensions: [".m4a", ".mp4"], mimeType: "audio/mp4" },
  ogg: { extensions: [".ogg", ".oga", ".opus"], mimeType: "audio/ogg" },
  flac: { extensions: [".flac"], mimeType: "audio/flac" },
};

const M4A_ALLOWED_BRANDS = new Set<string>([
  "M4A ",
  "M4B ",
  "M4P ",
  "mp42",
  "mp41",
  "isom",
  "iso2",
  "dash",
  "qt  ",
]);

const initializedAudioDbs = new WeakSet<DatabaseSync>();

interface AudioTranscriptRow {
  transcript_id: string;
  project_id: string;
  job_id: string | null;
  audio_path: string;
  path_fingerprint: string;
  file_name: string;
  audio_format: AiStudioAudioFormat;
  mime_type: string;
  audio_sha256: string;
  duration_ms: number | null;
  duration_source: AiStudioAudioDurationSource;
  size_bytes: number;
  account_alias: string;
  destination_origin: string;
  execution_origin: AiStudioAudioExecutionOrigin;
  status: AiStudioAudioTranscriptStatus;
  transcript_text: string;
  summary_text: string;
  segments_json: string;
  receipt_hash: string | null;
  request_key: string | null;
  remote_ref: string | null;
  saved_file_name: string | null;
  saved_format: AiStudioAudioExportFormat | null;
  saved_sha256: string | null;
  error_code: string | null;
  error_message: string | null;
  external_upload_count: number;
  paid_api_fallback_count: number;
  created_at: string;
  updated_at: string;
}

export interface ParsedAudioContainer {
  format: AiStudioAudioFormat;
  mimeType: string;
  durationMs: number | null;
  durationSource: AiStudioAudioDurationSource;
  sampleRate: number | null;
  channels: number | null;
}

export interface InspectAudioInputOptions {
  audioPath: string;
  authorizedDirs?: readonly string[];
  requireAuthorizedRoot?: boolean;
  accountAlias?: string | null;
  destinationOrigin?: string | null;
  maxSizeBytes?: number;
  maxDurationMs?: number;
  throwIfBlocked?: boolean;
}

export interface SegmentValidationResult {
  segments: AiStudioAudioSegmentView[];
  verifiedCount: number;
  unknownCount: number;
  rejectedTimestampCount: number;
  allTimestampsInBounds: boolean;
}

export interface AiStudioAudioControlledRequest {
  projectId: string;
  jobId: string | null;
  requestKey: string;
  fileName: string;
  audioFormat: AiStudioAudioFormat;
  mimeType: string;
  audioSha256: string;
  durationMs: number | null;
  sizeBytes: number;
  accountAlias: string;
  destinationOrigin: string;
  promptNote: string | null;
}

export interface AiStudioAudioControlledResponse {
  transcriptText: string;
  summaryText: string;
  segments: AiStudioAudioSegmentInput[];
  receiptHash?: string | null;
  remoteRef?: string | null;
}

export type AiStudioAudioControlledDriver = (
  req: AiStudioAudioControlledRequest,
) => Promise<AiStudioAudioControlledResponse> | AiStudioAudioControlledResponse;

export function ensureAiStudioAudioSchema(db: DatabaseSync): void {
  if (initializedAudioDbs.has(db)) {
    return;
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS aistudio_audio_transcripts (
      transcript_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      job_id TEXT NULL,
      audio_path TEXT NOT NULL,
      path_fingerprint TEXT NOT NULL,
      file_name TEXT NOT NULL,
      audio_format TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      audio_sha256 TEXT NOT NULL,
      duration_ms INTEGER NULL,
      duration_source TEXT NOT NULL DEFAULT 'unknown',
      size_bytes INTEGER NOT NULL,
      account_alias TEXT NOT NULL,
      destination_origin TEXT NOT NULL,
      execution_origin TEXT NOT NULL,
      status TEXT NOT NULL,
      transcript_text TEXT NOT NULL DEFAULT '',
      summary_text TEXT NOT NULL DEFAULT '',
      segments_json TEXT NOT NULL DEFAULT '[]',
      receipt_hash TEXT NULL,
      request_key TEXT NULL,
      remote_ref TEXT NULL,
      saved_file_name TEXT NULL,
      saved_format TEXT NULL,
      saved_sha256 TEXT NULL,
      error_code TEXT NULL,
      error_message TEXT NULL,
      external_upload_count INTEGER NOT NULL DEFAULT 0,
      paid_api_fallback_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (project_id, receipt_hash),
      UNIQUE (project_id, request_key)
    );

    CREATE INDEX IF NOT EXISTS idx_aistudio_audio_project_updated
      ON aistudio_audio_transcripts (project_id, updated_at DESC);

    CREATE INDEX IF NOT EXISTS idx_aistudio_audio_project_job
      ON aistudio_audio_transcripts (project_id, job_id);
  `);
  initializedAudioDbs.add(db);
}

export function validateAudioTranscriptId(rawId: string): string {
  const trimmed = rawId.trim();
  if (!/^audt_[a-f0-9]{12}$/.test(trimmed)) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "无效的录音转写编号（transcriptId）格式。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请从当前项目转写列表中选择有效的 transcriptId（格式：audt_...）。",
    });
  }
  return trimmed;
}

export function formatAudioMs(ms: number): string {
  const safe = Math.max(0, Math.round(ms));
  const totalSeconds = Math.floor(safe / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  if (hours > 0) {
    return `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`;
  }
  return `${pad(minutes)}:${pad(seconds)}`;
}

export const UNINTELLIGIBLE_MARKER_RE =
  /\[\s*(?:不可辨识|听不清|无法辨识|模糊不清|音质模糊|inaudible|unintelligible|unclear)\s*\]/i;

export function detectUnintelligibleMarker(text: string): boolean {
  return UNINTELLIGIBLE_MARKER_RE.test(text);
}

/**
 * R25 (#73): Format milliseconds as strict SRT timestamp `HH:MM:SS,mmm`.
 */
export function formatSrtTimestamp(ms: number): string {
  const safe = Math.max(0, Math.round(ms));
  const hours = Math.floor(safe / 3_600_000);
  const minutes = Math.floor((safe % 3_600_000) / 60_000);
  const seconds = Math.floor((safe % 60_000) / 1000);
  const millis = safe % 1000;
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")},${String(millis).padStart(3, "0")}`;
}

/**
 * R25 (#73): Format milliseconds as strict WebVTT timestamp `HH:MM:SS.mmm`.
 */
export function formatVttTimestamp(ms: number): string {
  const safe = Math.max(0, Math.round(ms));
  const hours = Math.floor(safe / 3_600_000);
  const minutes = Math.floor((safe % 3_600_000) / 60_000);
  const seconds = Math.floor((safe % 60_000) / 1000);
  const millis = safe % 1000;
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}.${String(millis).padStart(3, "0")}`;
}

export function extractUnintelligibleSegments(
  segments: readonly AiStudioAudioSegmentView[],
): AiStudioAudioUnintelligibleItem[] {
  return segments
    .filter((s) => s.unintelligible === true || detectUnintelligibleMarker(s.text))
    .map((s) => ({
      segmentIndex: s.segmentIndex,
      text: s.text,
      timestampDisplay: s.timestampDisplay,
      timestampStatus: s.timestampStatus,
      startMs: s.startMs,
      endMs: s.endMs,
    }));
}

export interface SubtitleBuildResult {
  content: string;
  cueCount: number;
  skippedUnknownCount: number;
  unintelligibleCount: number;
}

/**
 * R25 (#73): Build strict SRT content.
 * ONLY verified in-bounds segments receive SRT cue timestamps (`HH:MM:SS,mmm --> HH:MM:SS,mmm`).
 * Unknown/out-of-range segments are NEVER given fabricated timestamps.
 */
export function buildSrtSubtitleContent(
  transcript: Pick<AiStudioAudioTranscriptView, "segments">,
): SubtitleBuildResult {
  const lines: string[] = [];
  let cueCount = 0;
  let skippedUnknownCount = 0;
  let unintelligibleCount = 0;

  for (const seg of transcript.segments) {
    const isUnintelligible = seg.unintelligible === true || detectUnintelligibleMarker(seg.text);
    if (isUnintelligible) {
      unintelligibleCount += 1;
    }
    if (seg.timestampStatus !== "verified" || seg.startMs === null || seg.endMs === null) {
      skippedUnknownCount += 1;
      continue;
    }
    cueCount += 1;
    const prefix = seg.label ? `${seg.label}: ` : "";
    const textBody =
      isUnintelligible && !detectUnintelligibleMarker(seg.text)
        ? `[不可辨识] ${seg.text}`
        : seg.text;
    lines.push(String(cueCount));
    lines.push(`${formatSrtTimestamp(seg.startMs)} --> ${formatSrtTimestamp(seg.endMs)}`);
    lines.push(`${prefix}${textBody}`);
    lines.push("");
  }

  return {
    content: lines.join("\n"),
    cueCount,
    skippedUnknownCount,
    unintelligibleCount,
  };
}

/**
 * R25 (#73): Build strict WebVTT content (`WEBVTT` header, `HH:MM:SS.mmm --> HH:MM:SS.mmm`).
 * Unknown-timestamp segments are preserved as compliant `NOTE` blocks without fabricating timecodes.
 */
export function buildVttSubtitleContent(
  transcript: Pick<AiStudioAudioTranscriptView, "fileName" | "durationDisplay" | "segments">,
): SubtitleBuildResult {
  const lines: string[] = [
    "WEBVTT",
    "",
    `NOTE 文件：${transcript.fileName} · 原始时长：${transcript.durationDisplay}`,
    "",
  ];
  let cueCount = 0;
  let skippedUnknownCount = 0;
  let unintelligibleCount = 0;

  for (const seg of transcript.segments) {
    const isUnintelligible = seg.unintelligible === true || detectUnintelligibleMarker(seg.text);
    if (isUnintelligible) {
      unintelligibleCount += 1;
    }
    const prefix = seg.label ? `${seg.label}: ` : "";
    const textBody =
      isUnintelligible && !detectUnintelligibleMarker(seg.text)
        ? `[不可辨识] ${seg.text}`
        : seg.text;
    if (seg.timestampStatus !== "verified" || seg.startMs === null || seg.endMs === null) {
      skippedUnknownCount += 1;
      lines.push(`NOTE 时间未知（未伪造时间点）：${prefix}${textBody.replace(/\r?\n/g, " ")}`);
      lines.push("");
      continue;
    }
    cueCount += 1;
    lines.push(`cue-${cueCount}`);
    lines.push(`${formatVttTimestamp(seg.startMs)} --> ${formatVttTimestamp(seg.endMs)}`);
    lines.push(`${prefix}${textBody}`);
    lines.push("");
  }

  return {
    content: lines.join("\n"),
    cueCount,
    skippedUnknownCount,
    unintelligibleCount,
  };
}

/**
 * R25 (#73): Build structured Markdown meeting/content minutes preserving unknown & unintelligible markers.
 */
export function buildMinutesMarkdownContent(
  transcript: AiStudioAudioTranscriptView,
  explicitMinutes?: AiStudioAudioMinutesView | null,
): string {
  const minutes = explicitMinutes ?? transcript.minutes ?? null;
  const unintelligibleList = extractUnintelligibleSegments(transcript.segments);
  const segLines =
    transcript.segments.length > 0
      ? transcript.segments.map((s) => {
          const badge = s.timestampStatus === "verified" ? s.timestampDisplay : "未知";
          const label = s.label ? `**${s.label}** · ` : "";
          const unint = s.unintelligible || detectUnintelligibleMarker(s.text) ? " `[不可辨识]`" : "";
          const note = s.validationNote ? `（${s.validationNote}）` : "";
          return `- [${badge}] ${label}${s.text}${unint}${note}`;
        })
      : ["- 暂无时间点片段"];

  const actionLines =
    minutes && minutes.actionItems.length > 0
      ? minutes.actionItems.map((item) => {
          const badge = item.timestampStatus === "verified" ? item.timestampDisplay : "未知";
          const owner = item.owner ? `（负责人：${item.owner}）` : "";
          const unint = item.unintelligible ? " `[不可辨识]`" : "";
          const note = item.validationNote ? `（${item.validationNote}）` : "";
          return `- [ ] [${badge}] ${item.text}${owner}${unint}${note}`;
        })
      : ["- （无待办事项）"];

  const keyPointLines =
    minutes && minutes.keyPoints.length > 0
      ? minutes.keyPoints.map((kp) => `- ${kp}`)
      : [];

  const unintLines =
    unintelligibleList.length > 0
      ? unintelligibleList.map((u) => `- [${u.timestampDisplay}] 片段 #${u.segmentIndex}：${u.text}`)
      : ["- （未标注不可辨识片段）"];

  return [
    `# 录音纪要与字幕索引（${transcript.fileName}）`,
    "",
    `- 转写编号：\`${transcript.transcriptId}\``,
    `- 音频位置：${transcript.audioDisplayLocation}`,
    `- 音频指纹：\`${transcript.audioSha256}\``,
    `- 原始时长：${transcript.durationDisplay}`,
    `- 账号别名：${transcript.accountAlias}`,
    `- 来源：${transcript.executionOriginLabel}（\`${transcript.executionOrigin}\`）`,
    `- 时间点统计：已核验 ${transcript.verifiedTimestampCount} · 未知 ${transcript.unknownTimestampCount} · 不可辨识 ${unintelligibleList.length}`,
    "",
    "## 内容摘要",
    "",
    minutes?.summary || transcript.summaryText || "（无摘要）",
    ...(keyPointLines.length > 0 ? ["", "## 关键要点", "", ...keyPointLines] : []),
    "",
    "## 待办事项（Action Items）",
    "",
    ...actionLines,
    "",
    "## 不可辨识片段",
    "",
    ...unintLines,
    "",
    "## 时间点字幕片段",
    "",
    ...segLines,
    "",
    "## 完整转写正文",
    "",
    transcript.transcriptText || "（无正文）",
    "",
  ].join("\n");
}

export function formatAudioDurationDisplay(
  durationMs: number | null,
  source: AiStudioAudioDurationSource,
): string {
  if (durationMs === null || !Number.isFinite(durationMs) || durationMs < 0 || source === "unknown") {
    return "未知（容器头未提供可核验时长）";
  }
  const sec = (durationMs / 1000).toFixed(durationMs < 10_000 ? 1 : 0);
  return `${formatAudioMs(durationMs)}（${sec}s）`;
}

function validateDestinationOrigin(raw?: string | null): {
  ok: boolean;
  url: string;
  blocker: string | null;
} {
  const candidate = raw && raw.trim() ? raw.trim() : AISTUDIO_AUDIO_DESTINATION_URL;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return {
      ok: false,
      url: AISTUDIO_AUDIO_DESTINATION_URL,
      blocker: "外发目的地 URL 格式无效，已拦截（仅允许 https://aistudio.google.com/audio）。",
    };
  }
  const host = parsed.hostname.toLowerCase();
  const pathname = parsed.pathname.toLowerCase();
  const isOfficialAudioPath =
    pathname === "/audio" ||
    pathname.startsWith("/audio/") ||
    pathname === "/app/audio" ||
    pathname.startsWith("/app/audio/");

  if (
    parsed.protocol !== "https:" ||
    host !== "aistudio.google.com" ||
    !isOfficialAudioPath ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    parsed.username !== "" ||
    parsed.password !== ""
  ) {
    return {
      ok: false,
      url: AISTUDIO_AUDIO_DESTINATION_URL,
      blocker: `拒绝向非授权或含参数的外发目的地提交音频（仅允许纯净入口 ${AISTUDIO_AUDIO_DESTINATION_URL}）。`,
    };
  }
  return {
    ok: true,
    url: `${parsed.protocol}//${host}${parsed.pathname}`,
    blocker: null,
  };
}

function inferFormatFromExtension(ext: string): AiStudioAudioFormat | null {
  const lower = ext.toLowerCase();
  for (const [format, meta] of Object.entries(AUDIO_FORMAT_META) as Array<
    [AiStudioAudioFormat, { extensions: readonly string[]; mimeType: string }]
  >) {
    if (meta.extensions.includes(lower)) {
      return format;
    }
  }
  return null;
}

function parseWavHeader(buf: Buffer): ParsedAudioContainer | null {
  if (buf.length < 44) return null;
  if (buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") {
    return null;
  }

  let offset = 12;
  let byteRate = 0;
  let sampleRate: number | null = null;
  let channels: number | null = null;
  let dataSize: number | null = null;
  let hasFmt = false;

  while (offset + 8 <= buf.length) {
    const chunkId = buf.toString("ascii", offset, offset + 4);
    const chunkSize = buf.readUInt32LE(offset + 4);
    const dataStart = offset + 8;

    if (chunkId === "fmt " && chunkSize >= 16 && dataStart + 16 <= buf.length) {
      hasFmt = true;
      channels = buf.readUInt16LE(dataStart + 2);
      sampleRate = buf.readUInt32LE(dataStart + 4);
      byteRate = buf.readUInt32LE(dataStart + 8);
    } else if (chunkId === "data") {
      dataSize = chunkSize;
      // Only trust dataSize if it doesn't wildly exceed file bounds (avoid forged headers)
      const remaining = Math.max(0, buf.length - dataStart);
      if (dataSize > remaining) {
        return null;
      }
      break;
    }

    const paddedSize = chunkSize + (chunkSize % 2);
    if (dataStart + paddedSize > buf.length || paddedSize < 0) {
      break;
    }
    offset = dataStart + paddedSize;
  }

  if (!hasFmt || dataSize === null || byteRate <= 0) {
    return null;
  }

  const durationMs = Math.round((dataSize / byteRate) * 1000);
  if (!Number.isFinite(durationMs) || durationMs < 0) {
    return null;
  }

  return {
    format: "wav",
    mimeType: "audio/wav",
    durationMs,
    durationSource: "container_header",
    sampleRate,
    channels,
  };
}

function parseFlacHeader(buf: Buffer): ParsedAudioContainer | null {
  if (buf.length < 4 || buf.toString("ascii", 0, 4) !== "fLaC") {
    return null;
  }
  let durationMs: number | null = null;
  let durationSource: AiStudioAudioDurationSource = "unknown";
  let sampleRate: number | null = null;
  let channels: number | null = null;

  if (buf.length >= 42) {
    const blockHeader = buf[4]!;
    const blockType = blockHeader & 0x7f;
    const blockLength = (buf[5]! << 16) | (buf[6]! << 8) | buf[7]!;
    if (blockType === 0 && blockLength >= 34) {
      const infoStart = 8;
      // Bytes 10..17 of STREAMINFO: 20-bit sample rate, 3-bit channels-1, 5-bit bps-1, 36-bit total samples
      const sr =
        (buf[infoStart + 10]! << 12) |
        (buf[infoStart + 11]! << 4) |
        (buf[infoStart + 12]! >> 4);
      const ch = ((buf[infoStart + 12]! >> 1) & 0x07) + 1;
      const totalSamplesHigh = buf[infoStart + 13]! & 0x0f;
      const totalSamplesLow = buf.readUInt32BE(infoStart + 14);
      const totalSamples = totalSamplesHigh * 2 ** 32 + totalSamplesLow;
      if (sr > 0) {
        sampleRate = sr;
        channels = ch;
        if (totalSamples > 0) {
          durationMs = Math.round((totalSamples / sr) * 1000);
          durationSource = "container_header";
        }
      }
    }
  }

  return {
    format: "flac",
    mimeType: "audio/flac",
    durationMs,
    durationSource,
    sampleRate,
    channels,
  };
}

function parseMp3Header(buf: Buffer): ParsedAudioContainer | null {
  if (buf.length < 4) return null;
  const hasId3 = buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33; // "ID3"
  const hasFrameSync = buf[0] === 0xff && (buf[1]! & 0xe0) === 0xe0;
  if (!hasId3 && !hasFrameSync) {
    return null;
  }
  return {
    format: "mp3",
    mimeType: "audio/mpeg",
    durationMs: null,
    durationSource: "unknown",
    sampleRate: null,
    channels: null,
  };
}

function parseM4aHeader(buf: Buffer): ParsedAudioContainer | null {
  if (buf.length < 12) return null;
  if (buf.toString("ascii", 4, 8) !== "ftyp") {
    return null;
  }
  const majorBrand = buf.toString("ascii", 8, 12);
  if (!M4A_ALLOWED_BRANDS.has(majorBrand)) {
    return null;
  }
  return {
    format: "m4a",
    mimeType: "audio/mp4",
    durationMs: null,
    durationSource: "unknown",
    sampleRate: null,
    channels: null,
  };
}

function parseOggHeader(buf: Buffer): ParsedAudioContainer | null {
  if (buf.length < 4 || buf.toString("ascii", 0, 4) !== "OggS") {
    return null;
  }
  return {
    format: "ogg",
    mimeType: "audio/ogg",
    durationMs: null,
    durationSource: "unknown",
    sampleRate: null,
    channels: null,
  };
}

export function parseAudioContainerHeader(
  buf: Buffer,
  expectedFormat?: AiStudioAudioFormat | null,
): ParsedAudioContainer | null {
  const candidates: Array<{ format: AiStudioAudioFormat; fn: (b: Buffer) => ParsedAudioContainer | null }> = [
    { format: "wav", fn: parseWavHeader },
    { format: "flac", fn: parseFlacHeader },
    { format: "ogg", fn: parseOggHeader },
    { format: "m4a", fn: parseM4aHeader },
    { format: "mp3", fn: parseMp3Header },
  ];
  if (expectedFormat) {
    const match = candidates.find((c) => c.format === expectedFormat);
    return match ? match.fn(buf) : null;
  }
  for (const candidate of candidates) {
    const parsed = candidate.fn(buf);
    if (parsed) return parsed;
  }
  return null;
}

function assertNoSymlinkSegments(rootReal: string, targetPath: string): boolean {
  const rel = path.relative(rootReal, targetPath);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    return false;
  }
  let current = rootReal;
  const parts = rel.split(path.sep).filter(Boolean);
  for (const part of parts) {
    current = path.join(current, part);
    try {
      const lst = fs.lstatSync(current);
      if (lst.isSymbolicLink()) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

function validatePathShape(rawPath: string): { ok: true; trimmed: string } | { ok: false; code: string; reason: string } {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.length > 512) {
    return { ok: false, code: HUB_ERROR_CODES.PATH_FORBIDDEN, reason: "音频路径为空或超出长度限制。" };
  }
  if (CONTROL_CHAR_RE.test(trimmed)) {
    return { ok: false, code: HUB_ERROR_CODES.PATH_FORBIDDEN, reason: "音频路径包含非法控制字符，已拦截。" };
  }
  const isWinAbs = /^[A-Za-z]:[\\/]/.test(trimmed);
  if (!isWinAbs && URL_SCHEME_RE.test(trimmed)) {
    return { ok: false, code: HUB_ERROR_CODES.PATH_FORBIDDEN, reason: "音频输入仅允许本地文件绝对路径，拒绝 URL 或远程链接。" };
  }
  if (trimmed.split(/[\\/]+/).includes("..")) {
    return { ok: false, code: HUB_ERROR_CODES.PATH_FORBIDDEN, reason: "拒绝包含目录穿越（..）的音频路径。" };
  }
  const isPosixAbs = trimmed.startsWith("/");
  if (!isWinAbs && !isPosixAbs) {
    return { ok: false, code: HUB_ERROR_CODES.PATH_FORBIDDEN, reason: "音频输入必须使用本地绝对文件路径。" };
  }
  return { ok: true, trimmed };
}

export function inspectAudioInput(options: InspectAudioInputOptions): AiStudioAudioInspectionResult {
  const maxSizeBytes = Math.min(
    MAX_ALLOWED_AUDIO_SIZE_BYTES,
    Math.max(1024, Math.floor(options.maxSizeBytes ?? DEFAULT_AUDIO_MAX_SIZE_BYTES)),
  );
  const maxDurationMs = Math.max(1000, Math.floor(options.maxDurationMs ?? DEFAULT_AUDIO_MAX_DURATION_MS));
  const accountAlias = options.accountAlias?.trim()
    ? sanitizeAccountAlias(options.accountAlias)
    : "未绑定";
  const destCheck = validateDestinationOrigin(options.destinationOrigin);

  const blockers: string[] = [];
  let errorCode: string | null = null;
  const setBlocked = (code: string, msg: string) => {
    if (!errorCode) errorCode = code;
    blockers.push(msg);
  };

  if (!destCheck.ok && destCheck.blocker) {
    setBlocked(HUB_ERROR_CODES.INVALID_INPUT, destCheck.blocker);
  }

  const shape = validatePathShape(options.audioPath);
  if (!shape.ok) {
    setBlocked(shape.code, shape.reason);
    const result: AiStudioAudioInspectionResult = {
      ok: false,
      authorized: false,
      blockers,
      errorCode,
      fileName: null,
      displayLocation: null,
      pathFingerprint: null,
      format: null,
      mimeType: null,
      sizeBytes: null,
      audioSha256: null,
      durationMs: null,
      durationSource: "unknown",
      durationDisplay: "未知",
      accountAlias,
      destinationOrigin: destCheck.url,
      maxSizeBytes,
      maxDurationMs,
      externalUploadCount: 0,
      paidApiFallbackCount: 0,
    };
    if (options.throwIfBlocked) {
      throw new HubError({
        code: (errorCode ?? HUB_ERROR_CODES.PATH_FORBIDDEN) as HubError["code"],
        message: blockers[0] ?? "音频输入未通过安全核验。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请选择授权目录内的普通音频文件（WAV/MP3/M4A/OGG/FLAC）。",
      });
    }
    return result;
  }

  const rawPath = shape.trimmed;
  const rawSensitive = isSensitiveFilePath(rawPath);
  if (rawSensitive.sensitive) {
    setBlocked(
      HUB_ERROR_CODES.PATH_FORBIDDEN,
      `已拦截敏感音频路径：${rawSensitive.reason}（零上传）。`,
    );
  }

  let authorized = false;
  let lstat: fs.Stats | null = null;
  let realPath: string | null = null;
  try {
    lstat = fs.lstatSync(rawPath);
  } catch {
    setBlocked(
      HUB_ERROR_CODES.INVALID_INPUT,
      `未找到指定的音频文件（${sanitizeDisplayText(path.basename(rawPath), 64)}）。`,
    );
  }

  if (lstat) {
    if (lstat.isSymbolicLink()) {
      setBlocked(
        HUB_ERROR_CODES.PATH_FORBIDDEN,
        "拒绝使用符号链接作为音频输入（防止越界或敏感文件泄露）。",
      );
    } else if (!lstat.isFile()) {
      setBlocked(
        HUB_ERROR_CODES.PATH_FORBIDDEN,
        "音频输入路径必须指向普通文件，不接受目录或特殊设备。",
      );
    } else {
      try {
        realPath = fs.realpathSync(rawPath);
      } catch {
        setBlocked(HUB_ERROR_CODES.PATH_FORBIDDEN, "无法解析音频文件的真实路径。");
      }
    }
  }

  if (realPath) {
    const realSensitive = isSensitiveFilePath(realPath);
    if (realSensitive.sensitive) {
      setBlocked(
        HUB_ERROR_CODES.PATH_FORBIDDEN,
        `真实路径命中敏感规则：${realSensitive.reason}（零上传）。`,
      );
    }

    const requireRoot = options.requireAuthorizedRoot !== false;
    const rawAuthDirs = (options.authorizedDirs ?? []).map((d) => d.trim()).filter(Boolean);
    if (rawAuthDirs.length === 0) {
      if (requireRoot) {
        setBlocked(
          HUB_ERROR_CODES.PATH_FORBIDDEN,
          "未提供已授权的音频输入目录或任务工作区绑定，已阻止外发。",
        );
      } else {
        authorized = !rawSensitive.sensitive && !realSensitive.sensitive;
      }
    } else {
      let matchedRoot = false;
      for (const dir of rawAuthDirs) {
        const dirShape = validatePathShape(dir);
        if (!dirShape.ok) continue;
        if (isSensitiveFilePath(dirShape.trimmed).sensitive) continue;
        try {
          const dirLstat = fs.lstatSync(dirShape.trimmed);
          if (dirLstat.isSymbolicLink() || !dirLstat.isDirectory()) continue;
          const dirReal = fs.realpathSync(dirShape.trimmed);
          if (isSensitiveFilePath(dirReal).sensitive) continue;
          if (
            isPathInsideRealDir(realPath, dirReal) &&
            assertNoSymlinkSegments(dirReal, realPath)
          ) {
            matchedRoot = true;
            break;
          }
        } catch {
          continue;
        }
      }
      if (!matchedRoot) {
        setBlocked(
          HUB_ERROR_CODES.PATH_FORBIDDEN,
          "音频文件不在已授权的输入目录或绑定工作区内，已阻止读取与上传。",
        );
      } else if (!rawSensitive.sensitive && !realSensitive.sensitive) {
        authorized = true;
      }
    }
  }

  let fileName: string | null = null;
  let displayLocation: string | null = null;
  let pathFingerprint: string | null = null;
  let sizeBytes: number | null = null;
  let audioSha256: string | null = null;
  let parsed: ParsedAudioContainer | null = null;

  if (realPath && lstat && lstat.isFile() && authorized) {
    fileName = sanitizeDisplayText(path.basename(realPath), 120) || "audio";
    displayLocation = `<已授权音频>/${fileName}`;
    const canonical = process.platform === "win32" ? realPath.toLowerCase() : realPath;
    pathFingerprint = crypto.createHash("sha256").update(`audio:${canonical}`).digest("hex");
    sizeBytes = lstat.size;

    if (sizeBytes <= 0) {
      setBlocked(HUB_ERROR_CODES.INVALID_INPUT, "音频文件为空（0 字节），无法转写。");
    } else if (sizeBytes > maxSizeBytes) {
      const limitMb = (maxSizeBytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, "");
      setBlocked(
        HUB_ERROR_CODES.INVALID_INPUT,
        `音频体积超过上限（${limitMb} MiB），请压缩或分段后再提交。`,
      );
    }

    const ext = path.extname(fileName).toLowerCase();
    const extFormat = inferFormatFromExtension(ext);
    if (!extFormat) {
      setBlocked(
        HUB_ERROR_CODES.INVALID_INPUT,
        `不支持的音频扩展名「${ext || "(无)"}」。仅支持 WAV、MP3、M4A、OGG、FLAC。`,
      );
    } else if (sizeBytes > 0 && sizeBytes <= maxSizeBytes) {
      const buf = fs.readFileSync(realPath);
      audioSha256 = crypto.createHash("sha256").update(buf).digest("hex");
      parsed = parseAudioContainerHeader(buf, extFormat);
      if (!parsed) {
        setBlocked(
          HUB_ERROR_CODES.INVALID_INPUT,
          `文件「${fileName}」内容未通过 ${extFormat.toUpperCase()} 容器魔数与头信息校验（拒绝伪造或损坏音频）。`,
        );
      } else if (parsed.durationMs !== null && parsed.durationMs > maxDurationMs) {
        const limitMin = Math.round(maxDurationMs / 60_000);
        setBlocked(
          HUB_ERROR_CODES.INVALID_INPUT,
          `音频时长 ${formatAudioMs(parsed.durationMs)} 超过上限（${limitMin} 分钟），已阻止上传。`,
        );
      }
    }
  } else if (realPath) {
    fileName = sanitizeDisplayText(path.basename(realPath), 120) || "audio";
  }

  const result: AiStudioAudioInspectionResult = {
    ok: blockers.length === 0 && authorized && parsed !== null,
    authorized,
    blockers,
    errorCode,
    fileName,
    displayLocation,
    pathFingerprint,
    format: parsed?.format ?? null,
    mimeType: parsed?.mimeType ?? null,
    sizeBytes,
    audioSha256,
    durationMs: parsed?.durationMs ?? null,
    durationSource: parsed?.durationSource ?? "unknown",
    durationDisplay: formatAudioDurationDisplay(
      parsed?.durationMs ?? null,
      parsed?.durationSource ?? "unknown",
    ),
    accountAlias,
    destinationOrigin: destCheck.url,
    maxSizeBytes,
    maxDurationMs,
    externalUploadCount: 0,
    paidApiFallbackCount: 0,
  };

  assertNoSensitiveLeakage(result);
  if (options.throwIfBlocked && !result.ok) {
    throw new HubError({
      code: (result.errorCode ?? HUB_ERROR_CODES.INVALID_INPUT) as HubError["code"],
      message: result.blockers[0] ?? "音频预检未通过。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请核对授权目录、音频格式（WAV/MP3/M4A/OGG/FLAC）、体积/时长限制及外发目的地。",
    });
  }
  return result;
}

/**
 * Parse a timestamp value into integer milliseconds.
 * Returns null when missing, malformed, negative, or non-finite. NEVER fabricates values.
 */
export function parseTimestampToMs(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw < 0) return null;
    return Math.round(raw);
  }
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^未知|unknown|n\/a|\?$/i.test(trimmed)) return null;

  // Reject negative signs explicitly
  if (trimmed.startsWith("-")) return null;

  // Pure numeric string treated as milliseconds when integer >= 0? Ambiguous -> require unit or colon!
  // Accept "12.5s" or "1500ms"
  const msMatch = trimmed.match(/^(\d+(?:\.\d+)?)\s*ms$/i);
  if (msMatch) {
    const val = Number(msMatch[1]);
    return Number.isFinite(val) && val >= 0 ? Math.round(val) : null;
  }
  const secMatch = trimmed.match(/^(\d+(?:\.\d+)?)\s*s$/i);
  if (secMatch) {
    const val = Number(secMatch[1]);
    return Number.isFinite(val) && val >= 0 ? Math.round(val * 1000) : null;
  }

  // HH:MM:SS(.mmm) or MM:SS(.mmm)
  const partsMatch = trimmed.match(/^(?:(\d{1,3}):)?(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?$/);
  if (partsMatch) {
    const hours = partsMatch[1] ? Number(partsMatch[1]) : 0;
    const minutes = Number(partsMatch[2]);
    const seconds = Number(partsMatch[3]);
    const fracStr = partsMatch[4] ?? "";
    if (minutes >= 60 || seconds >= 60) return null;
    const fracMs = fracStr ? Math.round(Number(`0.${fracStr}`) * 1000) : 0;
    return (hours * 3600 + minutes * 60 + seconds) * 1000 + fracMs;
  }

  return null;
}

function parseRangeString(raw: string | null | undefined): { startMs: number | null; endMs: number | null } {
  if (!raw || !raw.trim()) return { startMs: null, endMs: null };
  const cleaned = raw.trim();
  const parts = cleaned.split(/\s*(?:[-–—~]|至|to)\s*/i);
  if (parts.length === 2) {
    const s = parseTimestampToMs(parts[0]);
    const e = parseTimestampToMs(parts[1]);
    return { startMs: s, endMs: e };
  }
  if (parts.length === 1) {
    const s = parseTimestampToMs(parts[0]);
    return { startMs: s, endMs: s };
  }
  return { startMs: null, endMs: null };
}

/**
 * Validate and normalize transcript segments against actualDurationMs.
 * HARD RULE: Every verified timestamp MUST satisfy 0 <= startMs <= endMs <= actualDurationMs.
 * Invalid, missing, inverted, negative, or out-of-range timestamps (or unknown duration) are
 * flagged as timestampStatus: "unknown" with null startMs/endMs and timestampDisplay: "未知".
 * NEVER fabricates or clamps fake timestamps!
 */
export function validateTranscriptSegments(
  rawSegments: readonly AiStudioAudioSegmentInput[],
  actualDurationMs: number | null,
): SegmentValidationResult {
  if (rawSegments.length > MAX_SEGMENTS) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: `单条转写记录最多支持 ${MAX_SEGMENTS} 个时间点片段。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请精简片段或拆分较长录音后重试。",
    });
  }

  const hasValidDuration =
    actualDurationMs !== null && Number.isFinite(actualDurationMs) && actualDurationMs >= 0;
  const maxMs = hasValidDuration ? Math.round(actualDurationMs!) : null;

  const segments: AiStudioAudioSegmentView[] = [];
  let verifiedCount = 0;
  let unknownCount = 0;
  let rejectedTimestampCount = 0;

  rawSegments.forEach((raw, idx) => {
    const text = sanitizeMultilineText(raw.text ?? "", 4000);
    if (!text) return;
    if (detectSensitivePatterns(text).length > 0) {
      throw new HubError({
        code: HUB_ERROR_CODES.SENSITIVE_ATTACHMENT_BLOCKED,
        message: "转写片段文本疑似包含敏感凭据，已拦截保存。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请移除密钥、Cookie 或令牌内容后重试。",
      });
    }
    const label = raw.label && raw.label.trim() ? sanitizeDisplayText(raw.label, 80) : null;

    let startMs: number | null =
      raw.startMs !== undefined && raw.startMs !== null
        ? parseTimestampToMs(raw.startMs)
        : parseTimestampToMs(raw.startTime);
    let endMs: number | null =
      raw.endMs !== undefined && raw.endMs !== null
        ? parseTimestampToMs(raw.endMs)
        : parseTimestampToMs(raw.endTime);

    const hasExplicitRange = startMs !== null || endMs !== null || Boolean(raw.timestampText?.trim());
    if (startMs === null && endMs === null && raw.timestampText) {
      const parsedRange = parseRangeString(raw.timestampText);
      startMs = parsedRange.startMs;
      endMs = parsedRange.endMs;
    }

    // If only startMs is provided (single point anchor), keep endMs === startMs ONLY if startMs itself is valid
    if (startMs !== null && endMs === null && raw.endMs === undefined && raw.endTime === undefined) {
      endMs = startMs;
    }

    let validationNote: string | null = null;
    if (!hasValidDuration || maxMs === null) {
      validationNote = "原始音频时长未知，无法核验时间点是否在范围内";
    } else if (startMs === null || endMs === null) {
      validationNote = hasExplicitRange ? "时间点格式无法解析或不完整，已标为未知" : "未提供时间点，已标为未知";
      if (hasExplicitRange) rejectedTimestampCount += 1;
    } else if (startMs < 0 || endMs < 0) {
      validationNote = "时间点不能为负数，已标为未知";
      rejectedTimestampCount += 1;
    } else if (endMs < startMs) {
      validationNote = "结束时间早于开始时间，已标为未知";
      rejectedTimestampCount += 1;
    } else if (startMs > maxMs || endMs > maxMs) {
      validationNote = `时间点超出原始音频时长（${formatAudioMs(maxMs)}），已标为未知（不截断、不编造）`;
      rejectedTimestampCount += 1;
    }

    const isUnintelligible = Boolean(raw.unintelligible) || detectUnintelligibleMarker(text);
    if (validationNote === null && startMs !== null && endMs !== null) {
      verifiedCount += 1;
      const display =
        startMs === endMs
          ? formatAudioMs(startMs)
          : `${formatAudioMs(startMs)} – ${formatAudioMs(endMs)}`;
      segments.push({
        segmentIndex: idx,
        label,
        text,
        startMs,
        endMs,
        timestampDisplay: display,
        timestampStatus: "verified",
        reviewRangeMs: {
          startMs,
          endMs,
          durationMs: Math.max(0, endMs - startMs),
        },
        validationNote: null,
        unintelligible: isUnintelligible,
      });
    } else {
      unknownCount += 1;
      segments.push({
        segmentIndex: idx,
        label,
        text,
        startMs: null,
        endMs: null,
        timestampDisplay: "未知",
        timestampStatus: "unknown",
        reviewRangeMs: null,
        validationNote: validationNote ?? "时间点未知",
        unintelligible: isUnintelligible,
      });
    }
  });

  // Re-index sequentially from 0
  segments.forEach((seg, i) => {
    seg.segmentIndex = i;
  });

  return {
    segments,
    verifiedCount,
    unknownCount,
    rejectedTimestampCount,
    allTimestampsInBounds: rejectedTimestampCount === 0,
  };
}

function computeReceiptHash(params: {
  audioSha256: string;
  transcriptText: string;
  summaryText: string;
  segments: readonly AiStudioAudioSegmentView[];
}): string {
  const canonical = JSON.stringify({
    audioSha256: params.audioSha256,
    transcriptText: params.transcriptText,
    summaryText: params.summaryText,
    segments: params.segments.map((s) => ({
      text: s.text,
      startMs: s.startMs,
      endMs: s.endMs,
      timestampStatus: s.timestampStatus,
    })),
  });
  return `rcpt_${crypto.createHash("sha256").update(canonical, "utf8").digest("hex").slice(0, 24)}`;
}

function sanitizeOptionalText(raw: string | null | undefined, maxLen: number, label: string): string {
  if (!raw || !raw.trim()) return "";
  const cleaned = sanitizeMultilineText(raw, maxLen);
  if (detectSensitivePatterns(cleaned).length > 0) {
    throw new HubError({
      code: HUB_ERROR_CODES.SENSITIVE_ATTACHMENT_BLOCKED,
      message: `${label}疑似包含敏感凭据，已阻止入库。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请移除密钥、Cookie、令牌或个人路径后重试。",
    });
  }
  return cleaned;
}

function sanitizeRequestKey(raw?: string | null): string | null {
  if (!raw || !raw.trim()) return null;
  const cleaned = raw.trim().slice(0, 128);
  if (!/^[A-Za-z0-9_.:-]+$/.test(cleaned)) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "requestKey 仅支持字母、数字及 _ . : - 字符。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请使用简洁的幂等键。",
    });
  }
  return cleaned;
}

function sanitizeReceiptHash(raw?: string | null): string | null {
  if (!raw || !raw.trim()) return null;
  const cleaned = raw.trim().slice(0, 128);
  if (!/^[A-Za-z0-9_.:-]+$/.test(cleaned)) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "receiptHash 仅支持字母、数字及 _ . : - 字符。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请传入有效的回执哈希。",
    });
  }
  return cleaned;
}

function mapTranscriptRow(row: AudioTranscriptRow): AiStudioAudioTranscriptView {
  let segments: AiStudioAudioSegmentView[] = [];
  try {
    segments = JSON.parse(row.segments_json) as AiStudioAudioSegmentView[];
  } catch {
    segments = [];
  }
  const verifiedTimestampCount = segments.filter((s) => s.timestampStatus === "verified").length;
  const unknownTimestampCount = segments.filter((s) => s.timestampStatus === "unknown").length;
  const unintelligibleSegments = extractUnintelligibleSegments(segments);

  return {
    transcriptId: row.transcript_id,
    projectId: row.project_id,
    jobId: row.job_id,
    fileName: row.file_name,
    audioDisplayLocation: row.audio_path,
    audioFormat: row.audio_format,
    mimeType: row.mime_type,
    audioSha256: row.audio_sha256,
    durationMs: row.duration_ms,
    durationSource: row.duration_source,
    durationDisplay: formatAudioDurationDisplay(row.duration_ms, row.duration_source),
    sizeBytes: row.size_bytes,
    accountAlias: row.account_alias,
    destinationOrigin: row.destination_origin,
    executionOrigin: row.execution_origin,
    executionOriginLabel: AI_STUDIO_AUDIO_ORIGIN_LABELS[row.execution_origin] ?? row.execution_origin,
    status: row.status,
    statusLabel: AI_STUDIO_AUDIO_STATUS_LABELS[row.status] ?? row.status,
    transcriptText: row.transcript_text,
    summaryText: row.summary_text,
    segments,
    verifiedTimestampCount,
    unknownTimestampCount,
    unintelligibleSegments,
    unintelligibleCount: unintelligibleSegments.length,
    receiptHash: row.receipt_hash,
    requestKey: row.request_key,
    remoteRef: row.remote_ref,
    savedFileName: row.saved_file_name,
    savedFormat: row.saved_format,
    savedSha256: row.saved_sha256,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    externalUploadCount: row.external_upload_count,
    paidApiFallbackCount: 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface TranscribeAudioInput {
  projectId: string;
  jobId?: string | null;
  audioPath: string;
  authorizedDirs?: readonly string[];
  requireAuthorizedRoot?: boolean;
  accountAlias?: string | null;
  destinationOrigin?: string | null;
  promptNote?: string | null;
  requestKey?: string | null;
  maxSizeBytes?: number;
  maxDurationMs?: number;
  mode?: "controlled" | "local_draft";
}

export interface TranscribeAudioResult {
  record: AiStudioAudioTranscriptView;
  inspection: AiStudioAudioInspectionResult;
  idempotent: boolean;
  driverInvoked: boolean;
  externalUploadCount: 0;
  paidApiFallbackCount: 0;
}

export interface ImportAudioTranscriptInput {
  projectId: string;
  jobId?: string | null;
  transcriptId?: string | null;
  audioPath?: string | null;
  authorizedDirs?: readonly string[];
  requireAuthorizedRoot?: boolean;
  fileName?: string | null;
  audioFormat?: AiStudioAudioFormat | null;
  audioSha256?: string | null;
  durationMs?: number | null;
  sizeBytes?: number | null;
  accountAlias?: string | null;
  destinationOrigin?: string | null;
  transcriptText: string;
  summaryText?: string | null;
  segments?: readonly AiStudioAudioSegmentInput[];
  receiptHash?: string | null;
  requestKey?: string | null;
  remoteRef?: string | null;
}

export interface ImportAudioTranscriptResult {
  record: AiStudioAudioTranscriptView;
  segmentValidation: SegmentValidationResult;
  idempotent: boolean;
  externalUploadCount: 0;
  paidApiFallbackCount: 0;
}

export type AudioExportConflictStrategy = "rename" | "fail";

export interface AudioExportBodyResult {
  body: string;
  fileExt: string;
  cueCount?: number;
  skippedUnknownCount?: number;
  unintelligibleCount: number;
}

export function buildAudioExportBody(options: {
  transcript: AiStudioAudioTranscriptView;
  format: AiStudioAudioExportFormat;
  minutes?: AiStudioAudioMinutesView | null;
}): AudioExportBodyResult {
  const { transcript: record, format } = options;
  const resolvedMinutes = options.minutes ?? record.minutes ?? null;
  const unintelligibleList =
    record.unintelligibleSegments ?? extractUnintelligibleSegments(record.segments);
  const fileExt = format === "minutes_md" ? "minutes.md" : format;

  if (format === "srt") {
    const built = buildSrtSubtitleContent(record);
    return {
      body: built.content,
      fileExt,
      cueCount: built.cueCount,
      skippedUnknownCount: built.skippedUnknownCount,
      unintelligibleCount: built.unintelligibleCount,
    };
  }
  if (format === "vtt") {
    const built = buildVttSubtitleContent(record);
    return {
      body: built.content,
      fileExt,
      cueCount: built.cueCount,
      skippedUnknownCount: built.skippedUnknownCount,
      unintelligibleCount: built.unintelligibleCount,
    };
  }
  if (format === "minutes_md") {
    return {
      body: buildMinutesMarkdownContent(record, resolvedMinutes),
      fileExt,
      unintelligibleCount: record.unintelligibleCount ?? unintelligibleList.length,
    };
  }
  if (format === "json") {
    return {
      body: JSON.stringify(
        {
          transcriptId: record.transcriptId,
          fileName: record.fileName,
          audioDisplayLocation: record.audioDisplayLocation,
          audioFormat: record.audioFormat,
          audioSha256: record.audioSha256,
          durationMs: record.durationMs,
          durationDisplay: record.durationDisplay,
          accountAlias: record.accountAlias,
          destinationOrigin: record.destinationOrigin,
          executionOrigin: record.executionOrigin,
          executionOriginLabel: record.executionOriginLabel,
          status: record.status,
          summaryText: record.summaryText,
          transcriptText: record.transcriptText,
          minutes: resolvedMinutes,
          segments: record.segments,
          unintelligibleSegments: unintelligibleList,
          unintelligibleCount: record.unintelligibleCount ?? unintelligibleList.length,
          receiptHash: record.receiptHash,
          externalUploadCount: record.externalUploadCount,
          paidApiFallbackCount: 0,
        },
        null,
        2,
      ),
      fileExt,
      unintelligibleCount: record.unintelligibleCount ?? unintelligibleList.length,
    };
  }

  const segLines =
    record.segments.length > 0
      ? record.segments.map((s) => {
          const badge = s.timestampStatus === "verified" ? s.timestampDisplay : "未知";
          const label = s.label ? `**${s.label}** · ` : "";
          const unint = s.unintelligible || detectUnintelligibleMarker(s.text) ? " `[不可辨识]`" : "";
          const note = s.validationNote ? `（${s.validationNote}）` : "";
          return `- [${badge}] ${label}${s.text}${unint}${note}`;
        })
      : ["- 暂无时间点片段"];
  return {
    body: [
      `# 录音转写与时间点摘要（${record.fileName}）`,
      "",
      `- 转写编号：\`${record.transcriptId}\``,
      `- 音频位置：${record.audioDisplayLocation}`,
      `- 音频指纹：\`${record.audioSha256}\``,
      `- 原始时长：${record.durationDisplay}`,
      `- 账号别名：${record.accountAlias}`,
      `- 外发目的地：${record.destinationOrigin}`,
      `- 执行来源：${record.executionOriginLabel}（\`${record.executionOrigin}\`）`,
      `- 核验状态：已核验时间点 ${record.verifiedTimestampCount} · 未知 ${record.unknownTimestampCount}`,
      "",
      "## 摘要",
      "",
      record.summaryText || "（无摘要）",
      "",
      "## 时间点锚点",
      "",
      ...segLines,
      "",
      "## 转写正文",
      "",
      record.transcriptText || "（无正文）",
      "",
    ].join("\n"),
    fileExt,
    unintelligibleCount: record.unintelligibleCount ?? unintelligibleList.length,
  };
}

export interface WriteAudioArtifactResult {
  fileName: string;
  relativePath: string;
  targetPath: string;
  sizeBytes: number;
  sha256: string;
  renamedDueToConflict: boolean;
}

/**
 * Atomic non-overwriting file writer shared by V22 saveTranscript & R25 exportAudioArtifactAtomically.
 * Cleans up `.part` temp files on every exit path and NEVER overwrites an existing artifact.
 */
export function writeAudioArtifactNoOverwrite(options: {
  outputDir: string;
  baseStem: string;
  fileExt: string;
  body: string;
  conflictStrategy?: AudioExportConflictStrategy;
  relativeDirPrefix?: string;
}): WriteAudioArtifactResult {
  const conflictStrategy: AudioExportConflictStrategy = options.conflictStrategy ?? "rename";
  const relativeDirPrefix = (options.relativeDirPrefix ?? "audio-transcripts").replace(/[\\/]+$/, "");
  const dirShape = validatePathShape(options.outputDir);
  if (!dirShape.ok) {
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: `保存目录无效：${dirShape.reason}`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请指定非敏感的本地绝对输出目录。",
    });
  }
  if (isSensitiveFilePath(dirShape.trimmed).sensitive) {
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: "拒绝将转写结果写入敏感目录。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请选择独立的项目或工具箱输出目录。",
    });
  }

  const baseDir = path.resolve(dirShape.trimmed);
  fs.mkdirSync(baseDir, { recursive: true });
  const baseReal = fs.realpathSync(baseDir);
  if (isSensitiveFilePath(baseReal).sensitive) {
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: "输出目录真实路径命中敏感规则。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请选择非敏感输出目录。",
    });
  }

  assertNoSensitiveLeakage(options.body);
  const bytes = Buffer.from(options.body, "utf8");
  const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
  const partPath = path.join(
    baseReal,
    `${options.baseStem}.${options.fileExt}.${crypto.randomBytes(4).toString("hex")}.part`,
  );

  fs.writeFileSync(partPath, bytes);
  try {
    for (let version = 1; version <= 999; version += 1) {
      const fileName =
        version === 1
          ? `${options.baseStem}.${options.fileExt}`
          : `${options.baseStem}-v${version}.${options.fileExt}`;
      const targetPath = path.join(baseReal, fileName);
      try {
        fs.linkSync(partPath, targetPath);
        try {
          fs.unlinkSync(partPath);
        } catch {
          // ignore cleanup race; finally block retries
        }
        return {
          fileName,
          relativePath: `${relativeDirPrefix}/${fileName}`,
          targetPath,
          sizeBytes: bytes.byteLength,
          sha256,
          renamedDueToConflict: version > 1,
        };
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === "EEXIST") {
          if (conflictStrategy === "fail") {
            throw new HubError({
              code: HUB_ERROR_CODES.POLICY_CONFLICT,
              message: `目标导出文件已存在（${fileName}），已按防覆盖策略拒绝写入并保留原文件。`,
              retryable: false,
              possibleCharge: false,
              nextAction: "请改用 rename 冲突策略自动生成 -v2 副本，或先归档原文件。",
            });
          }
          continue;
        }
        if (code === "EPERM" || code === "EXDEV" || code === "ENOTSUP" || code === "EACCES") {
          try {
            const fd = fs.openSync(targetPath, "wx");
            try {
              fs.writeFileSync(fd, bytes);
            } finally {
              fs.closeSync(fd);
            }
            return {
              fileName,
              relativePath: `${relativeDirPrefix}/${fileName}`,
              targetPath,
              sizeBytes: bytes.byteLength,
              sha256,
              renamedDueToConflict: version > 1,
            };
          } catch (wxErr) {
            if ((wxErr as NodeJS.ErrnoException)?.code === "EEXIST") {
              if (conflictStrategy === "fail") {
                throw new HubError({
                  code: HUB_ERROR_CODES.POLICY_CONFLICT,
                  message: `目标导出文件已存在（${fileName}），已按防覆盖策略拒绝写入并保留原文件。`,
                  retryable: false,
                  possibleCharge: false,
                  nextAction: "请改用 rename 冲突策略自动生成 -v2 副本，或先归档原文件。",
                });
              }
              continue;
            }
            throw wxErr;
          }
        }
        throw err;
      }
    }
    throw new HubError({
      code: HUB_ERROR_CODES.POLICY_CONFLICT,
      message: "同名导出副本数量超过上限（999），已阻止继续写入。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请整理输出目录中的历史副本后再导出。",
    });
  } finally {
    if (fs.existsSync(partPath)) {
      try {
        fs.unlinkSync(partPath);
      } catch {
        // best-effort temp cleanup
      }
    }
  }
}

export interface SaveAudioTranscriptInput {
  projectId: string;
  transcriptId: string;
  outputDir: string;
  format?: AiStudioAudioExportFormat;
  minutes?: AiStudioAudioMinutesView | null;
  conflictStrategy?: AudioExportConflictStrategy;
}

export class AudioTranscriberEngine {
  private readonly db: DatabaseSync;
  private readonly clock: () => Date;
  private controlledDriver: AiStudioAudioControlledDriver | null = null;

  constructor(
    store: AiStudioStore,
    options?: { clock?: () => Date; controlledDriver?: AiStudioAudioControlledDriver | null },
  ) {
    this.db = store.getDatabase();
    this.clock = options?.clock ?? (() => new Date());
    this.controlledDriver = options?.controlledDriver ?? null;
    ensureAiStudioAudioSchema(this.db);
  }

  setControlledDriver(driver: AiStudioAudioControlledDriver | null): void {
    this.controlledDriver = driver;
  }

  hasControlledDriver(): boolean {
    return this.controlledDriver !== null;
  }

  inspect(options: InspectAudioInputOptions): AiStudioAudioInspectionResult {
    return inspectAudioInput(options);
  }

  async transcribeControlled(input: TranscribeAudioInput): Promise<TranscribeAudioResult> {
    const projectId = validateProjectId(input.projectId);
    const requestKey = sanitizeRequestKey(input.requestKey);

    // Check requestKey idempotency BEFORE touching driver
    if (requestKey) {
      const existing = this.db
        .prepare(
          `SELECT * FROM aistudio_audio_transcripts WHERE project_id = ? AND request_key = ?`,
        )
        .get(projectId, requestKey) as AudioTranscriptRow | undefined;
      if (existing) {
        const record = mapTranscriptRow(existing);
        return {
          record,
          inspection: {
            ok: true,
            authorized: true,
            blockers: [],
            errorCode: null,
            fileName: record.fileName,
            displayLocation: record.audioDisplayLocation,
            pathFingerprint: existing.path_fingerprint,
            format: record.audioFormat,
            mimeType: record.mimeType,
            sizeBytes: record.sizeBytes,
            audioSha256: record.audioSha256,
            durationMs: record.durationMs,
            durationSource: record.durationSource,
            durationDisplay: record.durationDisplay,
            accountAlias: record.accountAlias,
            destinationOrigin: record.destinationOrigin,
            maxSizeBytes: DEFAULT_AUDIO_MAX_SIZE_BYTES,
            maxDurationMs: DEFAULT_AUDIO_MAX_DURATION_MS,
            externalUploadCount: 0,
            paidApiFallbackCount: 0,
          },
          idempotent: true,
          driverInvoked: false,
          externalUploadCount: 0,
          paidApiFallbackCount: 0,
        };
      }
    }

    // Hard pre-submit gate — NEVER invokes driver when blocked!
    const inspection = inspectAudioInput({
      audioPath: input.audioPath,
      authorizedDirs: input.authorizedDirs,
      requireAuthorizedRoot: input.requireAuthorizedRoot,
      accountAlias: input.accountAlias,
      destinationOrigin: input.destinationOrigin,
      maxSizeBytes: input.maxSizeBytes,
      maxDurationMs: input.maxDurationMs,
      throwIfBlocked: true,
    });

    const effectiveMode = input.mode ?? (this.controlledDriver ? "controlled" : "local_draft");
    const now = this.clock().toISOString();
    const transcriptId = `audt_${crypto.randomBytes(6).toString("hex")}`;
    const jobId = input.jobId?.trim() ? sanitizeDisplayText(input.jobId.trim(), 64) : null;
    const promptNote = sanitizeOptionalText(input.promptNote, 4000, "转写补充说明");

    // Honest local_draft / waiting_handoff when no controlled driver is registered (zero fake automated run!)
    if (effectiveMode === "local_draft" || !this.controlledDriver) {
      this.db
        .prepare(
          `INSERT INTO aistudio_audio_transcripts (
            transcript_id, project_id, job_id, audio_path, path_fingerprint, file_name,
            audio_format, mime_type, audio_sha256, duration_ms, duration_source, size_bytes,
            account_alias, destination_origin, execution_origin, status,
            transcript_text, summary_text, segments_json, receipt_hash, request_key,
            external_upload_count, paid_api_fallback_count, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'local_draft', 'waiting_handoff', '', '', '[]', NULL, ?, 0, 0, ?, ?)`,
        )
        .run(
          transcriptId,
          projectId,
          jobId,
          inspection.displayLocation!,
          inspection.pathFingerprint!,
          inspection.fileName!,
          inspection.format!,
          inspection.mimeType!,
          inspection.audioSha256!,
          inspection.durationMs,
          inspection.durationSource,
          inspection.sizeBytes!,
          inspection.accountAlias,
          inspection.destinationOrigin,
          requestKey,
          now,
          now,
        );
      const record = this.getTranscript(projectId, transcriptId);
      return {
        record,
        inspection,
        idempotent: false,
        driverInvoked: false,
        externalUploadCount: 0,
        paidApiFallbackCount: 0,
      };
    }

    // Controlled offline driver execution
    let driverResp: AiStudioAudioControlledResponse;
    try {
      driverResp = await this.controlledDriver({
        projectId,
        jobId,
        requestKey: requestKey ?? `req_${crypto.randomBytes(6).toString("hex")}`,
        fileName: inspection.fileName!,
        audioFormat: inspection.format!,
        mimeType: inspection.mimeType!,
        audioSha256: inspection.audioSha256!,
        durationMs: inspection.durationMs,
        sizeBytes: inspection.sizeBytes!,
        accountAlias: inspection.accountAlias,
        destinationOrigin: inspection.destinationOrigin,
        promptNote: promptNote || null,
      });
    } catch (err) {
      const errorCode = err instanceof HubError ? err.code : HUB_ERROR_CODES.ADAPTER_UNAVAILABLE;
      const errorMessage = sanitizeDisplayText(
        err instanceof Error ? err.message : "受控音频转写驱动异常。",
        300,
      );
      this.db
        .prepare(
          `INSERT INTO aistudio_audio_transcripts (
            transcript_id, project_id, job_id, audio_path, path_fingerprint, file_name,
            audio_format, mime_type, audio_sha256, duration_ms, duration_source, size_bytes,
            account_alias, destination_origin, execution_origin, status,
            transcript_text, summary_text, segments_json, receipt_hash, request_key,
            error_code, error_message, external_upload_count, paid_api_fallback_count,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'controlled_transcribe', 'failed', '', '', '[]', NULL, ?, ?, ?, 0, 0, ?, ?)`,
        )
        .run(
          transcriptId,
          projectId,
          jobId,
          inspection.displayLocation!,
          inspection.pathFingerprint!,
          inspection.fileName!,
          inspection.format!,
          inspection.mimeType!,
          inspection.audioSha256!,
          inspection.durationMs,
          inspection.durationSource,
          inspection.sizeBytes!,
          inspection.accountAlias,
          inspection.destinationOrigin,
          requestKey,
          errorCode,
          errorMessage,
          now,
          now,
        );
      const record = this.getTranscript(projectId, transcriptId);
      return {
        record,
        inspection,
        idempotent: false,
        driverInvoked: true,
        externalUploadCount: 0,
        paidApiFallbackCount: 0,
      };
    }

    const transcriptText = sanitizeOptionalText(driverResp.transcriptText, MAX_TRANSCRIPT_CHARS, "转写文本");
    const summaryText = sanitizeOptionalText(driverResp.summaryText, MAX_SUMMARY_CHARS, "摘要文本");
    const segResult = validateTranscriptSegments(driverResp.segments ?? [], inspection.durationMs);
    const receiptHash =
      sanitizeReceiptHash(driverResp.receiptHash) ??
      computeReceiptHash({
        audioSha256: inspection.audioSha256!,
        transcriptText,
        summaryText,
        segments: segResult.segments,
      });

    // Duplicate receipt idempotency guard
    const dupRow = this.db
      .prepare(
        `SELECT * FROM aistudio_audio_transcripts WHERE project_id = ? AND receipt_hash = ?`,
      )
      .get(projectId, receiptHash) as AudioTranscriptRow | undefined;
    if (dupRow) {
      return {
        record: mapTranscriptRow(dupRow),
        inspection,
        idempotent: true,
        driverInvoked: true,
        externalUploadCount: 0,
        paidApiFallbackCount: 0,
      };
    }

    const remoteRef = driverResp.remoteRef ? sanitizeDisplayText(driverResp.remoteRef, 120) : null;
    this.db
      .prepare(
        `INSERT INTO aistudio_audio_transcripts (
          transcript_id, project_id, job_id, audio_path, path_fingerprint, file_name,
          audio_format, mime_type, audio_sha256, duration_ms, duration_source, size_bytes,
          account_alias, destination_origin, execution_origin, status,
          transcript_text, summary_text, segments_json, receipt_hash, request_key,
          remote_ref, external_upload_count, paid_api_fallback_count, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'controlled_transcribe', 'completed', ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)`,
      )
      .run(
        transcriptId,
        projectId,
        jobId,
        inspection.displayLocation!,
        inspection.pathFingerprint!,
        inspection.fileName!,
        inspection.format!,
        inspection.mimeType!,
        inspection.audioSha256!,
        inspection.durationMs,
        inspection.durationSource,
        inspection.sizeBytes!,
        inspection.accountAlias,
        inspection.destinationOrigin,
        transcriptText,
        summaryText,
        JSON.stringify(segResult.segments),
        receiptHash,
        requestKey,
        remoteRef,
        now,
        now,
      );

    const record = this.getTranscript(projectId, transcriptId);
    assertNoSensitiveLeakage(record);
    return {
      record,
      inspection,
      idempotent: false,
      driverInvoked: true,
      externalUploadCount: 0,
      paidApiFallbackCount: 0,
    };
  }

  importWebHandoffTranscript(input: ImportAudioTranscriptInput): ImportAudioTranscriptResult {
    const projectId = validateProjectId(input.projectId);
    const transcriptText = sanitizeOptionalText(input.transcriptText, MAX_TRANSCRIPT_CHARS, "导入转写文本");
    if (!transcriptText) {
      throw new HubError({
        code: HUB_ERROR_CODES.HANDOFF_VALIDATION_FAILED,
        message: "导入的转写正文不能为空。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请粘贴网页转写结果后再执行导入。",
      });
    }
    const summaryText = sanitizeOptionalText(input.summaryText, MAX_SUMMARY_CHARS, "导入摘要");
    const requestKey = sanitizeRequestKey(input.requestKey);
    const explicitReceipt = sanitizeReceiptHash(input.receiptHash);

    // Check explicit receipt idempotency first
    if (explicitReceipt) {
      const existing = this.db
        .prepare(
          `SELECT * FROM aistudio_audio_transcripts WHERE project_id = ? AND receipt_hash = ?`,
        )
        .get(projectId, explicitReceipt) as AudioTranscriptRow | undefined;
      if (existing) {
        const record = mapTranscriptRow(existing);
        return {
          record,
          segmentValidation: {
            segments: record.segments,
            verifiedCount: record.verifiedTimestampCount,
            unknownCount: record.unknownTimestampCount,
            rejectedTimestampCount: 0,
            allTimestampsInBounds: true,
          },
          idempotent: true,
          externalUploadCount: 0,
          paidApiFallbackCount: 0,
        };
      }
    }

    // Check target draft row if updating an existing waiting_handoff transcript
    let existingDraftRow: AudioTranscriptRow | null = null;
    if (input.transcriptId) {
      const tid = validateAudioTranscriptId(input.transcriptId);
      const row = this.db
        .prepare(
          `SELECT * FROM aistudio_audio_transcripts WHERE transcript_id = ? AND project_id = ?`,
        )
        .get(tid, projectId) as AudioTranscriptRow | undefined;
      if (!row) {
        throw new HubError({
          code: HUB_ERROR_CODES.HANDOFF_NOT_FOUND,
          message: "当前项目中未找到指定的录音转写记录。",
          retryable: false,
          possibleCharge: false,
          nextAction: "请核对 transcriptId 是否属于当前项目。",
        });
      }
      existingDraftRow = row;
    }

    let inspection: AiStudioAudioInspectionResult | null = null;
    if (input.audioPath && input.audioPath.trim()) {
      inspection = inspectAudioInput({
        audioPath: input.audioPath,
        authorizedDirs: input.authorizedDirs,
        requireAuthorizedRoot: input.requireAuthorizedRoot,
        accountAlias: input.accountAlias,
        destinationOrigin: input.destinationOrigin,
        throwIfBlocked: true,
      });
    }

    const durationMs =
      inspection?.durationMs ??
      existingDraftRow?.duration_ms ??
      (typeof input.durationMs === "number" && Number.isFinite(input.durationMs) && input.durationMs >= 0
        ? Math.round(input.durationMs)
        : null);
    const durationSource: AiStudioAudioDurationSource =
      inspection?.durationSource ??
      existingDraftRow?.duration_source ??
      (durationMs !== null ? "container_header" : "unknown");
    const audioSha256 =
      inspection?.audioSha256 ??
      existingDraftRow?.audio_sha256 ??
      (input.audioSha256?.trim() && /^[a-f0-9]{64}$/i.test(input.audioSha256.trim())
        ? input.audioSha256.trim().toLowerCase()
        : crypto.createHash("sha256").update(`handoff:${transcriptText}`).digest("hex"));
    const fileName =
      inspection?.fileName ??
      existingDraftRow?.file_name ??
      sanitizeDisplayText(input.fileName?.trim() || "imported-audio.wav", 120);
    const displayLocation =
      inspection?.displayLocation ?? existingDraftRow?.audio_path ?? `<网页接手导入>/${fileName}`;
    const audioFormat: AiStudioAudioFormat =
      inspection?.format ?? existingDraftRow?.audio_format ?? input.audioFormat ?? "wav";
    const mimeType =
      inspection?.mimeType ?? existingDraftRow?.mime_type ?? AUDIO_FORMAT_META[audioFormat].mimeType;
    const sizeBytes =
      inspection?.sizeBytes ??
      existingDraftRow?.size_bytes ??
      (typeof input.sizeBytes === "number" && input.sizeBytes >= 0 ? Math.round(input.sizeBytes) : 0);
    const accountAlias =
      inspection?.accountAlias ??
      existingDraftRow?.account_alias ??
      (input.accountAlias?.trim() ? sanitizeAccountAlias(input.accountAlias) : "未绑定");
    const destCheck = validateDestinationOrigin(
      input.destinationOrigin ?? existingDraftRow?.destination_origin,
    );
    const destinationOrigin = destCheck.ok ? destCheck.url : AISTUDIO_AUDIO_DESTINATION_URL;
    const jobId =
      input.jobId?.trim()
        ? sanitizeDisplayText(input.jobId.trim(), 64)
        : existingDraftRow?.job_id ?? null;
    const remoteRef = input.remoteRef ? sanitizeDisplayText(input.remoteRef, 120) : null;

    const segmentValidation = validateTranscriptSegments(input.segments ?? [], durationMs);
    const receiptHash =
      explicitReceipt ??
      computeReceiptHash({
        audioSha256,
        transcriptText,
        summaryText,
        segments: segmentValidation.segments,
      });

    // Check computed receipt hash idempotency
    const dupRow = this.db
      .prepare(
        `SELECT * FROM aistudio_audio_transcripts WHERE project_id = ? AND receipt_hash = ?`,
      )
      .get(projectId, receiptHash) as AudioTranscriptRow | undefined;
    if (dupRow) {
      const record = mapTranscriptRow(dupRow);
      return {
        record,
        segmentValidation,
        idempotent: true,
        externalUploadCount: 0,
        paidApiFallbackCount: 0,
      };
    }

    const now = this.clock().toISOString();
    if (existingDraftRow) {
      this.db
        .prepare(
          `UPDATE aistudio_audio_transcripts
           SET execution_origin = 'web_handoff_import',
               status = 'completed',
               transcript_text = ?,
               summary_text = ?,
               segments_json = ?,
               receipt_hash = ?,
               remote_ref = ?,
               error_code = NULL,
               error_message = NULL,
               updated_at = ?
           WHERE transcript_id = ? AND project_id = ?`,
        )
        .run(
          transcriptText,
          summaryText,
          JSON.stringify(segmentValidation.segments),
          receiptHash,
          remoteRef,
          now,
          existingDraftRow.transcript_id,
          projectId,
        );
      const record = this.getTranscript(projectId, existingDraftRow.transcript_id);
      assertNoSensitiveLeakage(record);
      return {
        record,
        segmentValidation,
        idempotent: false,
        externalUploadCount: 0,
        paidApiFallbackCount: 0,
      };
    }

    const transcriptId = `audt_${crypto.randomBytes(6).toString("hex")}`;
    const pathFingerprint =
      inspection?.pathFingerprint ??
      crypto.createHash("sha256").update(`handoff:${projectId}:${fileName}:${audioSha256}`).digest("hex");

    this.db
      .prepare(
        `INSERT INTO aistudio_audio_transcripts (
          transcript_id, project_id, job_id, audio_path, path_fingerprint, file_name,
          audio_format, mime_type, audio_sha256, duration_ms, duration_source, size_bytes,
          account_alias, destination_origin, execution_origin, status,
          transcript_text, summary_text, segments_json, receipt_hash, request_key,
          remote_ref, external_upload_count, paid_api_fallback_count, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'web_handoff_import', 'completed', ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)`,
      )
      .run(
        transcriptId,
        projectId,
        jobId,
        displayLocation,
        pathFingerprint,
        fileName,
        audioFormat,
        mimeType,
        audioSha256,
        durationMs,
        durationSource,
        sizeBytes,
        accountAlias,
        destinationOrigin,
        transcriptText,
        summaryText,
        JSON.stringify(segmentValidation.segments),
        receiptHash,
        requestKey,
        remoteRef,
        now,
        now,
      );

    const record = this.getTranscript(projectId, transcriptId);
    assertNoSensitiveLeakage(record);
    return {
      record,
      segmentValidation,
      idempotent: false,
      externalUploadCount: 0,
      paidApiFallbackCount: 0,
    };
  }

  saveTranscript(input: SaveAudioTranscriptInput): {
    saved: AiStudioAudioSaveResult;
    record: AiStudioAudioTranscriptView;
  } {
    const projectId = validateProjectId(input.projectId);
    const transcriptId = validateAudioTranscriptId(input.transcriptId);
    const record = this.getTranscript(projectId, transcriptId);
    const format: AiStudioAudioExportFormat =
      input.format === "json" ||
      input.format === "srt" ||
      input.format === "vtt" ||
      input.format === "minutes_md"
        ? input.format
        : "md";

    const built = buildAudioExportBody({
      transcript: record,
      format,
      minutes: input.minutes ?? record.minutes ?? null,
    });
    const written = writeAudioArtifactNoOverwrite({
      outputDir: input.outputDir,
      baseStem: `audio-transcript-${transcriptId}`,
      fileExt: built.fileExt,
      body: built.body,
      conflictStrategy: input.conflictStrategy ?? "rename",
      relativeDirPrefix: "audio-transcripts",
    });

    const savedAt = this.clock().toISOString();
    this.db
      .prepare(
        `UPDATE aistudio_audio_transcripts
         SET saved_file_name = ?, saved_format = ?, saved_sha256 = ?, updated_at = ?
         WHERE transcript_id = ? AND project_id = ?`,
      )
      .run(written.fileName, format, written.sha256, savedAt, transcriptId, projectId);

    const updated = this.getTranscript(projectId, transcriptId);
    return {
      saved: {
        transcriptId,
        fileName: written.fileName,
        format,
        relativePath: written.relativePath,
        sizeBytes: written.sizeBytes,
        sha256: written.sha256,
        savedAt,
        ...(built.cueCount !== undefined ? { cueCount: built.cueCount } : {}),
        ...(built.skippedUnknownCount !== undefined ? { skippedUnknownCount: built.skippedUnknownCount } : {}),
        ...(built.unintelligibleCount !== undefined ? { unintelligibleCount: built.unintelligibleCount } : {}),
      },
      record: updated,
    };
  }

  listTranscripts(rawProjectId: string, limit = 20): AiStudioAudioTranscriptView[] {
    const projectId = validateProjectId(rawProjectId);
    const bounded = Math.max(1, Math.min(50, Math.floor(limit)));
    const rows = this.db
      .prepare(
        `SELECT * FROM aistudio_audio_transcripts
         WHERE project_id = ?
         ORDER BY updated_at DESC, transcript_id DESC
         LIMIT ?`,
      )
      .all(projectId, bounded) as unknown as AudioTranscriptRow[];
    const list = rows.map(mapTranscriptRow);
    assertNoSensitiveLeakage(list);
    return list;
  }

  getTranscript(rawProjectId: string, rawTranscriptId: string): AiStudioAudioTranscriptView {
    const projectId = validateProjectId(rawProjectId);
    const transcriptId = validateAudioTranscriptId(rawTranscriptId);
    const row = this.db
      .prepare(
        `SELECT * FROM aistudio_audio_transcripts WHERE transcript_id = ? AND project_id = ?`,
      )
      .get(transcriptId, projectId) as AudioTranscriptRow | undefined;
    if (!row) {
      throw new HubError({
        code: HUB_ERROR_CODES.DRAFT_NOT_FOUND,
        message: "当前项目中未找到指定的录音转写记录。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请确认 transcriptId 属于当前项目。",
      });
    }
    const view = mapTranscriptRow(row);
    assertNoSensitiveLeakage(view);
    return view;
  }

  getReviewClip(
    rawProjectId: string,
    rawTranscriptId: string,
    segmentIndex: number,
  ): AiStudioAudioReviewClipView {
    const record = this.getTranscript(rawProjectId, rawTranscriptId);
    const seg = record.segments.find((s) => s.segmentIndex === segmentIndex);
    if (!seg) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: `未找到编号为 ${segmentIndex} 的时间点片段。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请从当前转写结果的时间点列表中选择。",
      });
    }
    const available = seg.timestampStatus === "verified" && seg.reviewRangeMs !== null;
    return {
      transcriptId: record.transcriptId,
      segmentIndex: seg.segmentIndex,
      available,
      timestampStatus: seg.timestampStatus,
      timestampDisplay: seg.timestampDisplay,
      reviewRangeMs: seg.reviewRangeMs,
      audioDisplayLocation: record.audioDisplayLocation,
      audioSha256: record.audioSha256,
      durationMs: record.durationMs,
      excerpt: seg.text,
      reason: available ? null : seg.validationNote ?? "时间点未知，无法定位原音频片段",
    };
  }
}
