import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  AI_STUDIO_SPEECH_MODE_LABELS,
  AI_STUDIO_SPEECH_ORIGIN_LABELS,
  AI_STUDIO_SPEECH_STATUS_LABELS,
  HUB_ERROR_CODES,
  HubError,
  sanitizeAccountAlias,
  sanitizeDisplayText,
  sanitizeMultilineText,
  validateProjectId,
  type AiStudioBillingState,
  type AiStudioOverviewDetail,
  type AiStudioSpeechAudioFormat,
  type AiStudioSpeechCatalogView,
  type AiStudioSpeechExecutionOrigin,
  type AiStudioSpeechMode,
  type AiStudioSpeechModelSpec,
  type AiStudioSpeechPlanPreview,
  type AiStudioSpeechPreservedInput,
  type AiStudioSpeechRunStatus,
  type AiStudioSpeechRunView,
  type AiStudioSpeechSpeakerAssignment,
  type AiStudioSpeechSpeakerInput,
  type AiStudioSpeechVoiceOption,
  type AiStudioSpeechVoiceQualityAudit,
  type HubErrorCode,
} from "../../shared/index.js";
import { assertNoSensitiveLeakage } from "./sanitizer.js";
import type { AiStudioStore } from "./store.js";

// V21 (#41): Canonical AI Studio Generate Speech entry URL (pure, zero query params)
export const AI_STUDIO_SPEECH_ENTRY_URL = "https://aistudio.google.com/generate-speech";

export const AI_STUDIO_SPEECH_DEFAULT_MODEL = "gemini-2.5-flash-preview-tts";

export const AI_STUDIO_VOICE_QUALITY_AUDIT_NOT_RUN: AiStudioSpeechVoiceQualityAudit = Object.freeze(
  {
    status: "NOT_RUN",
    note: "实际语音自然度与音质需人工真实试听单独记录",
  },
);

const AI_STUDIO_SPEECH_VOICES: readonly AiStudioSpeechVoiceOption[] = [
  {
    voiceId: "Kore",
    displayName: "Kore（沉稳旁白）",
    styleTags: ["沉稳", "清晰", "叙述"],
    supportedModes: ["single", "multi_speaker"],
    languageHint: "多语种 / 中文可用性以当前网页账号实际可见列表为准",
  },
  {
    voiceId: "Puck",
    displayName: "Puck（明快对白）",
    styleTags: ["明快", "自然", "互动"],
    supportedModes: ["single", "multi_speaker"],
    languageHint: "多语种 / 适合角色对话",
  },
  {
    voiceId: "Charon",
    displayName: "Charon（低沉叙事）",
    styleTags: ["低沉", "纪录片", "理性"],
    supportedModes: ["single", "multi_speaker"],
    languageHint: "多语种 / 适合解说与旁白",
  },
  {
    voiceId: "Zephyr",
    displayName: "Zephyr（温和解说）",
    styleTags: ["温和", "亲切", "播客"],
    supportedModes: ["single", "multi_speaker"],
    languageHint: "多语种 / 适合教程与对话",
  },
  {
    voiceId: "Aoede",
    displayName: "Aoede（清亮角色）",
    styleTags: ["清亮", "抒情", "演绎"],
    supportedModes: ["single", "multi_speaker"],
    languageHint: "多语种 / 适合角色演绎",
  },
  {
    voiceId: "Fenrir",
    displayName: "Fenrir（厚重戏剧）",
    styleTags: ["厚重", "张力", "朗读"],
    supportedModes: ["single", "multi_speaker"],
    languageHint: "多语种 / 适合戏剧旁白",
  },
];

export const AI_STUDIO_SPEECH_MODELS: Readonly<Record<string, AiStudioSpeechModelSpec>> = {
  "gemini-2.5-flash-preview-tts": {
    modelId: "gemini-2.5-flash-preview-tts",
    displayName: "Gemini 2.5 Flash Preview TTS",
    supportedModes: ["single", "multi_speaker"],
    maxSpeakers: 2,
    maxCharsPerRun: 4_000,
    maxDurationSeconds: 180,
    supportedFormats: ["wav", "mp3", "ogg"],
    billingCondition: "仅限已核实非付费 AI Studio 网页会话额度；严禁自动回退开发者付费 API 或第三方 TTS。",
    accountRequirement: "AI Studio generate-speech 网页可见模型且未关联付费 API Key",
    availableVoices: [...AI_STUDIO_SPEECH_VOICES],
    channelDisclaimer:
      "网页可用音色、单次字符上限与导出格式以当前账号实际页面为准；插件绝不暗中调用第三方供应商或付费 Key。",
  },
  "gemini-2.5-pro-preview-tts": {
    modelId: "gemini-2.5-pro-preview-tts",
    displayName: "Gemini 2.5 Pro Preview TTS",
    supportedModes: ["single", "multi_speaker"],
    maxSpeakers: 4,
    maxCharsPerRun: 8_000,
    maxDurationSeconds: 300,
    supportedFormats: ["wav", "mp3", "ogg"],
    billingCondition: "仅限已核实非付费 AI Studio 网页会话额度；严禁自动回退开发者付费 API 或第三方 TTS。",
    accountRequirement: "AI Studio 账号可见 Pro TTS 网页入口且未关联付费 API Key",
    availableVoices: [...AI_STUDIO_SPEECH_VOICES],
    channelDisclaimer:
      "Pro TTS 表现力更强，受网页单账号限额约束；未完成真实试听前音质审计保持 NOT_RUN。",
  },
  "gemini-tts": {
    modelId: "gemini-tts",
    displayName: "Gemini TTS（目录别名）",
    supportedModes: ["single", "multi_speaker"],
    maxSpeakers: 2,
    maxCharsPerRun: 3_000,
    maxDurationSeconds: 120,
    supportedFormats: ["wav", "mp3", "ogg"],
    billingCondition: "仅限已核实非付费 AI Studio 网页语音入口；严禁回退开发者付费 API。",
    accountRequirement: "AI Studio generate-speech 网页可见语音权限与非付费核验",
    availableVoices: [...AI_STUDIO_SPEECH_VOICES.slice(0, 4)],
    channelDisclaimer:
      "与目录入口 aistudio:speech 对应的标准别名；实际线上模型版本需在网页会话中核实。",
  },
};

const MAX_AUDIO_IMPORT_BYTES = 10 * 1024 * 1024;
const ESTIMATED_CHARS_PER_SECOND = 4.5;
const initializedSpeechDbs = new WeakSet<DatabaseSync>();

interface SpeechRunRow {
  run_id: string;
  project_id: string;
  job_id: string;
  mode: AiStudioSpeechMode;
  model_id: string;
  speakers_json: string;
  script_text: string;
  style_prompt: string;
  billing_state: AiStudioBillingState;
  execution_origin: AiStudioSpeechExecutionOrigin;
  audio_path: string | null;
  file_name: string | null;
  format: AiStudioSpeechAudioFormat | null;
  duration_ms: number | null;
  size_bytes: number | null;
  playable_verified: number;
  playable_reason: string;
  sha256: string | null;
  status: AiStudioSpeechRunStatus;
  error_code: string | null;
  error_reason: string | null;
  created_at: string;
}

export interface AudioContainerInspection {
  playable: boolean;
  format: AiStudioSpeechAudioFormat | null;
  durationMs: number | null;
  sampleRate?: number;
  channels?: number;
  bitsPerSample?: number;
  reason: string;
}

export interface AiStudioSpeechDriverRequest {
  runId: string;
  jobId: string;
  projectId: string;
  mode: AiStudioSpeechMode;
  modelId: string;
  accountAlias: string;
  stylePrompt: string;
  scriptText: string;
  speakers: AiStudioSpeechSpeakerAssignment[];
  preferredFormat: AiStudioSpeechAudioFormat;
}

export interface AiStudioSpeechDriverResponse {
  audioBytes: Buffer;
  format?: AiStudioSpeechAudioFormat;
  durationMs?: number;
}

export type AiStudioSpeechControlledDriver = (
  req: AiStudioSpeechDriverRequest,
) => Promise<AiStudioSpeechDriverResponse> | AiStudioSpeechDriverResponse;

export interface AiStudioSpeechPreviewInput {
  projectId: string;
  jobId?: string;
  mode?: AiStudioSpeechMode;
  modelId?: string;
  stylePrompt?: string;
  scriptText: string;
  speakers?: AiStudioSpeechSpeakerInput[];
}

export interface AiStudioSpeechSynthesizeInput extends AiStudioSpeechPreviewInput {
  runId?: string;
  preferredFormat?: AiStudioSpeechAudioFormat;
  allowWebHandoff?: boolean;
  createWaitingRun?: boolean;
}

export interface AiStudioSpeechImportInput {
  projectId: string;
  runId: string;
  jobId: string;
  audioFilePath?: string;
  audioBase64?: string;
  expectedFormat?: AiStudioSpeechAudioFormat;
  mode?: AiStudioSpeechMode;
  modelId?: string;
  stylePrompt?: string;
  scriptText?: string;
  speakers?: AiStudioSpeechSpeakerInput[];
}

export interface AiStudioSpeechOperationOutcome {
  ok: boolean;
  run: AiStudioSpeechRunView;
  preservedInput: AiStudioSpeechPreservedInput;
  plan: AiStudioSpeechPlanPreview;
  paidApiFallbackCount: 0;
  thirdPartyVendorCalls: 0;
  error?: {
    code: HubErrorCode;
    message: string;
    retryable: boolean;
    possibleCharge: boolean;
    nextAction: string;
  };
}

/**
 * Idempotent SQLite table creation for V21 (#41) speech runs.
 * Does NOT alter src/storage/migrations.ts (schema stays v5).
 */
export function ensureAiStudioSpeechSchema(db: DatabaseSync): void {
  if (initializedSpeechDbs.has(db)) {
    return;
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS aistudio_speech_runs (
      run_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      job_id TEXT NOT NULL,
      mode TEXT NOT NULL,
      model_id TEXT NOT NULL,
      speakers_json TEXT NOT NULL,
      script_text TEXT NOT NULL,
      style_prompt TEXT NOT NULL DEFAULT '',
      billing_state TEXT NOT NULL,
      execution_origin TEXT NOT NULL,
      audio_path TEXT NULL,
      file_name TEXT NULL,
      format TEXT NULL,
      duration_ms INTEGER NULL,
      size_bytes INTEGER NULL,
      playable_verified INTEGER NOT NULL DEFAULT 0,
      playable_reason TEXT NOT NULL DEFAULT '',
      sha256 TEXT NULL,
      status TEXT NOT NULL,
      error_code TEXT NULL,
      error_reason TEXT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_aistudio_speech_runs_project
      ON aistudio_speech_runs (project_id, created_at DESC);

    CREATE INDEX IF NOT EXISTS idx_aistudio_speech_runs_job
      ON aistudio_speech_runs (project_id, job_id);
  `);
  initializedSpeechDbs.add(db);
}

/**
 * Encode a real, standards-compliant 16-bit PCM RIFF/WAVE Buffer.
 * Used by controlled tests and offline local audio fixtures (zero network/API).
 */
export function encodeValidWav(options: {
  durationMs?: number;
  sampleRate?: number;
  channels?: number;
  frequencyHz?: number;
  amplitude?: number;
} = {}): Buffer {
  const sampleRate = Math.max(8_000, Math.min(48_000, Math.round(options.sampleRate ?? 16_000)));
  const channels = Math.max(1, Math.min(2, Math.round(options.channels ?? 1)));
  const durationMs = Math.max(20, Math.min(30_000, Math.round(options.durationMs ?? 500)));
  const frequencyHz = Math.max(110, Math.min(2_000, options.frequencyHz ?? 440));
  const amplitude = Math.max(0.01, Math.min(0.8, options.amplitude ?? 0.25));

  const frameCount = Math.max(1, Math.round((sampleRate * durationMs) / 1000));
  const bitsPerSample = 16;
  const bytesPerSample = bitsPerSample / 8;
  const blockAlign = channels * bytesPerSample;
  const byteRate = sampleRate * blockAlign;
  const dataSize = frameCount * blockAlign;

  const buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0, 4, "ascii");
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8, 4, "ascii");
  buf.write("fmt ", 12, 4, "ascii");
  buf.writeUInt32LE(16, 16); // PCM fmt chunk size
  buf.writeUInt16LE(1, 20); // AudioFormat = 1 (PCM)
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(byteRate, 28);
  buf.writeUInt16LE(blockAlign, 32);
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write("data", 36, 4, "ascii");
  buf.writeUInt32LE(dataSize, 40);

  for (let i = 0; i < frameCount; i += 1) {
    const t = i / sampleRate;
    const sample = Math.round(Math.sin(2 * Math.PI * frequencyHz * t) * amplitude * 32767);
    const clamped = Math.max(-32768, Math.min(32767, sample));
    for (let ch = 0; ch < channels; ch += 1) {
      buf.writeInt16LE(clamped, 44 + i * blockAlign + ch * bytesPerSample);
    }
  }
  return buf;
}

/**
 * Inspect real audio container headers and PCM/frame payload validity.
 * Supports WAV (RIFF/WAVE), MP3 (ID3 or MPEG frame sync), and OGG (OggS).
 */
export function inspectAudioContainer(bytes: Buffer): AudioContainerInspection {
  if (!Buffer.isBuffer(bytes) || bytes.length < 16) {
    return {
      playable: false,
      format: null,
      durationMs: null,
      reason: "音频字节过短或为空，无法构成有效容器。",
    };
  }

  // 1. WAV (RIFF....WAVE)
  if (
    bytes.length >= 44 &&
    bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    bytes.subarray(8, 12).toString("ascii") === "WAVE"
  ) {
    const riffDeclaredSize = bytes.readUInt32LE(4);
    if (riffDeclaredSize < 36 || riffDeclaredSize + 8 > bytes.length + 1) {
      return {
        playable: false,
        format: "wav",
        durationMs: null,
        reason: "WAV RIFF 头部声明长度与实际文件不符（文件可能已截断）。",
      };
    }

    let offset = 12;
    let audioFormat: number | null = null;
    let channels: number | null = null;
    let sampleRate: number | null = null;
    let byteRate: number | null = null;
    let blockAlign: number | null = null;
    let bitsPerSample: number | null = null;
    let dataSize: number | null = null;

    while (offset + 8 <= bytes.length) {
      const chunkId = bytes.subarray(offset, offset + 4).toString("ascii");
      const chunkSize = bytes.readUInt32LE(offset + 4);
      const chunkDataStart = offset + 8;
      const chunkDataEnd = chunkDataStart + chunkSize;
      if (chunkDataEnd > bytes.length) {
        return {
          playable: false,
          format: "wav",
          durationMs: null,
          reason: `WAV 块 "${chunkId}" 数据不完整（文件已截断）。`,
        };
      }
      if (chunkId === "fmt " && chunkSize >= 16) {
        audioFormat = bytes.readUInt16LE(chunkDataStart);
        channels = bytes.readUInt16LE(chunkDataStart + 2);
        sampleRate = bytes.readUInt32LE(chunkDataStart + 4);
        byteRate = bytes.readUInt32LE(chunkDataStart + 8);
        blockAlign = bytes.readUInt16LE(chunkDataStart + 12);
        bitsPerSample = bytes.readUInt16LE(chunkDataStart + 14);
      } else if (chunkId === "data") {
        dataSize = chunkSize;
      }
      offset = chunkDataEnd + (chunkSize % 2);
    }

    if (
      audioFormat === null ||
      channels === null ||
      sampleRate === null ||
      byteRate === null ||
      blockAlign === null ||
      bitsPerSample === null
    ) {
      return {
        playable: false,
        format: "wav",
        durationMs: null,
        reason: "WAV 缺少有效的 fmt 格式块。",
      };
    }

    if (audioFormat !== 1 && audioFormat !== 3) {
      return {
        playable: false,
        format: "wav",
        durationMs: null,
        reason: `不支持的 WAV 编码格式（audioFormat=${audioFormat}，仅接受 PCM/IEEE Float）。`,
      };
    }

    if (
      channels < 1 ||
      channels > 8 ||
      sampleRate < 8_000 ||
      sampleRate > 192_000 ||
      ![8, 16, 24, 32].includes(bitsPerSample) ||
      byteRate <= 0 ||
      blockAlign <= 0
    ) {
      return {
        playable: false,
        format: "wav",
        durationMs: null,
        reason: "WAV 采样率、声道数或位深参数超出合法范围。",
      };
    }

    if (dataSize === null || dataSize < blockAlign) {
      return {
        playable: false,
        format: "wav",
        durationMs: null,
        reason: "WAV 缺少有效的 PCM 音频数据块（data 为空）。",
      };
    }

    const durationMs = Math.max(1, Math.round((dataSize / byteRate) * 1000));
    return {
      playable: true,
      format: "wav",
      durationMs,
      sampleRate,
      channels,
      bitsPerSample,
      reason: `WAV 容器校验通过（${sampleRate}Hz · ${channels}声道 · ${bitsPerSample}bit · ${durationMs}ms）。`,
    };
  }

  // 2. MP3 (ID3v2 header or MPEG audio frame sync)
  const hasId3 =
    bytes.length >= 128 &&
    bytes[0] === 0x49 &&
    bytes[1] === 0x44 &&
    bytes[2] === 0x33 &&
    bytes[3]! <= 4;
  const hasMpegSync =
    bytes.length >= 128 &&
    bytes[0] === 0xff &&
    (bytes[1]! & 0xe0) === 0xe0 &&
    (bytes[1]! & 0x06) !== 0;

  if (hasId3 || hasMpegSync) {
    if (hasId3) {
      const id3Size =
        ((bytes[6]! & 0x7f) << 21) |
        ((bytes[7]! & 0x7f) << 14) |
        ((bytes[8]! & 0x7f) << 7) |
        (bytes[9]! & 0x7f);
      if (10 + id3Size >= bytes.length) {
        return {
          playable: false,
          format: "mp3",
          durationMs: null,
          reason: "MP3 仅含 ID3 标签头而无实际音频帧负载。",
        };
      }
    }
    return {
      playable: true,
      format: "mp3",
      durationMs: Math.max(100, Math.round((bytes.length / 16_000) * 1000)),
      reason: `MP3 魔数校验通过（${bytes.length} B，时长为字节估算值）。`,
    };
  }

  // 3. OGG (OggS page header, version 0)
  if (
    bytes.length >= 58 &&
    bytes.subarray(0, 4).toString("ascii") === "OggS" &&
    bytes[4] === 0
  ) {
    return {
      playable: true,
      format: "ogg",
      durationMs: Math.max(100, Math.round((bytes.length / 12_000) * 1000)),
      reason: `OGG 容器魔数校验通过（${bytes.length} B，时长为字节估算值）。`,
    };
  }

  return {
    playable: false,
    format: null,
    durationMs: null,
    reason: "未识别为有效的 WAV / MP3 / OGG 音频容器（已拒绝保存或导入）。",
  };
}

function resolveSpeechModelSpec(modelId?: string | null): AiStudioSpeechModelSpec {
  const cleaned = (modelId ?? "").trim();
  if (cleaned && AI_STUDIO_SPEECH_MODELS[cleaned]) {
    return AI_STUDIO_SPEECH_MODELS[cleaned]!;
  }
  return AI_STUDIO_SPEECH_MODELS[AI_STUDIO_SPEECH_DEFAULT_MODEL]!;
}

function normalizeRoleId(roleName: string): string {
  const lowered = roleName.trim().toLowerCase();
  const ascii = lowered
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (ascii) {
    return `role_${ascii}`;
  }
  const digest = crypto.createHash("sha256").update(lowered, "utf8").digest("hex").slice(0, 8);
  return `role_${digest}`;
}

function resolveVoiceOption(
  spec: AiStudioSpeechModelSpec,
  voiceId: string | undefined,
  fallbackIndex: number,
): AiStudioSpeechVoiceOption {
  const trimmed = (voiceId ?? "").trim();
  if (trimmed) {
    const found = spec.availableVoices.find(
      (v) => v.voiceId.toLowerCase() === trimmed.toLowerCase(),
    );
    if (found) return found;
  }
  return spec.availableVoices[fallbackIndex % spec.availableVoices.length]!;
}

/**
 * Parse script lines deterministically into canonical role/speaker assignments.
 * Single-speaker mode assigns all content to 1 speaker.
 * Multi-speaker mode parses "角色名：台词" or "Speaker: line" lines in order.
 */
function buildCanonicalSpeakerAssignments(
  mode: AiStudioSpeechMode,
  spec: AiStudioSpeechModelSpec,
  scriptText: string,
  declaredSpeakers?: readonly AiStudioSpeechSpeakerInput[],
): AiStudioSpeechSpeakerAssignment[] {
  const lines = scriptText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  if (mode === "single") {
    const firstDeclared = declaredSpeakers?.[0];
    const roleName = sanitizeDisplayText(firstDeclared?.roleName || "旁白", 64) || "旁白";
    const voice = resolveVoiceOption(spec, firstDeclared?.voiceId, 0);
    const readingStyle = firstDeclared?.readingStyle
      ? sanitizeDisplayText(firstDeclared.readingStyle, 160)
      : undefined;
    const sampleLine = lines[0]?.slice(0, 80) ?? "";
    const charCount = lines.reduce((sum, l) => sum + l.length, 0);
    return [
      {
        roleId: normalizeRoleId(roleName),
        roleName,
        voiceId: voice.voiceId,
        voiceDisplayName: voice.displayName,
        ...(readingStyle ? { readingStyle } : {}),
        lineCount: lines.length,
        charCount,
        sampleLine,
      },
    ];
  }

  // Multi-speaker: start from declared speakers, then enrich from script dialogue tags
  const roleMap = new Map<
    string,
    {
      roleId: string;
      roleName: string;
      requestedVoiceId?: string;
      readingStyle?: string;
      lineCount: number;
      charCount: number;
      sampleLine: string;
    }
  >();

  for (let i = 0; i < (declaredSpeakers?.length ?? 0); i += 1) {
    const decl = declaredSpeakers![i]!;
    const roleName = sanitizeDisplayText(decl.roleName, 64);
    if (!roleName) continue;
    const key = roleName.toLowerCase();
    if (!roleMap.has(key)) {
      roleMap.set(key, {
        roleId: normalizeRoleId(roleName),
        roleName,
        requestedVoiceId: decl.voiceId,
        readingStyle: decl.readingStyle ? sanitizeDisplayText(decl.readingStyle, 160) : undefined,
        lineCount: 0,
        charCount: 0,
        sampleLine: "",
      });
    }
  }

  for (const line of lines) {
    const match = line.match(/^([^:：\n]{1,24})[:：]\s*(.+)$/);
    if (!match) {
      // Unattributed line goes to the first role if present, else "旁白"
      const fallbackEntry =
        roleMap.values().next().value ??
        (() => {
          const entry = {
            roleId: normalizeRoleId("旁白"),
            roleName: "旁白",
            requestedVoiceId: undefined,
            lineCount: 0,
            charCount: 0,
            sampleLine: "",
          };
          roleMap.set("旁白", entry);
          return entry;
        })();
      fallbackEntry.lineCount += 1;
      fallbackEntry.charCount += line.length;
      if (!fallbackEntry.sampleLine) fallbackEntry.sampleLine = line.slice(0, 80);
      continue;
    }
    const rawRole = sanitizeDisplayText(match[1]!, 24);
    const spoken = match[2]!.trim();
    const key = rawRole.toLowerCase();
    let entry = roleMap.get(key);
    if (!entry) {
      entry = {
        roleId: normalizeRoleId(rawRole),
        roleName: rawRole,
        requestedVoiceId: undefined,
        lineCount: 0,
        charCount: 0,
        sampleLine: "",
      };
      roleMap.set(key, entry);
    }
    entry.lineCount += 1;
    entry.charCount += spoken.length;
    if (!entry.sampleLine) entry.sampleLine = spoken.slice(0, 80);
  }

  const usedVoiceIds = new Set<string>();
  const result: AiStudioSpeechSpeakerAssignment[] = [];
  let idx = 0;
  for (const entry of roleMap.values()) {
    let voice = resolveVoiceOption(spec, entry.requestedVoiceId, idx);
    // Avoid accidental voice collision when no explicit voice was requested
    if (!entry.requestedVoiceId && usedVoiceIds.has(voice.voiceId)) {
      const unused = spec.availableVoices.find((v) => !usedVoiceIds.has(v.voiceId));
      if (unused) voice = unused;
    }
    usedVoiceIds.add(voice.voiceId);
    result.push({
      roleId: entry.roleId,
      roleName: entry.roleName,
      voiceId: voice.voiceId,
      voiceDisplayName: voice.displayName,
      ...(entry.readingStyle ? { readingStyle: entry.readingStyle } : {}),
      lineCount: entry.lineCount,
      charCount: entry.charCount,
      sampleLine: entry.sampleLine,
    });
    idx += 1;
  }

  // Stable deterministic ordering by roleId when comparing Manual vs Agent previews
  return result.sort((a, b) => a.roleId.localeCompare(b.roleId));
}

function computeCanonicalPlanHash(payload: {
  mode: AiStudioSpeechMode;
  modelId: string;
  accountAlias: string;
  stylePrompt: string;
  scriptText: string;
  speakers: AiStudioSpeechSpeakerAssignment[];
}): string {
  const canonical = JSON.stringify({
    mode: payload.mode,
    modelId: payload.modelId,
    accountAlias: payload.accountAlias,
    stylePrompt: payload.stylePrompt,
    scriptText: payload.scriptText,
    speakers: payload.speakers.map((s) => ({
      roleId: s.roleId,
      roleName: s.roleName,
      voiceId: s.voiceId,
      lineCount: s.lineCount,
      charCount: s.charCount,
    })),
  });
  return crypto.createHash("sha256").update(canonical, "utf8").digest("hex").slice(0, 24);
}

function writeFileAtomically(targetPath: string, data: Buffer): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${targetPath}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  fs.writeFileSync(tmpPath, data);
  fs.renameSync(tmpPath, targetPath);
}

function safeParseSpeakersJson(raw: string): AiStudioSpeechSpeakerAssignment[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as AiStudioSpeechSpeakerAssignment[]) : [];
  } catch {
    return [];
  }
}

function rowToRunView(row: SpeechRunRow): AiStudioSpeechRunView {
  return {
    runId: row.run_id,
    projectId: row.project_id,
    jobId: row.job_id,
    mode: row.mode,
    modeLabel: AI_STUDIO_SPEECH_MODE_LABELS[row.mode] ?? row.mode,
    modelId: row.model_id,
    speakers: safeParseSpeakersJson(row.speakers_json),
    scriptText: row.script_text,
    stylePrompt: row.style_prompt,
    billingState: row.billing_state,
    executionOrigin: row.execution_origin,
    executionOriginLabel:
      AI_STUDIO_SPEECH_ORIGIN_LABELS[row.execution_origin] ?? row.execution_origin,
    audioPath: row.audio_path,
    fileName: row.file_name,
    format: row.format,
    durationMs: row.duration_ms,
    sizeBytes: row.size_bytes,
    playableVerified: row.playable_verified === 1,
    playableReason: row.playable_reason,
    sha256: row.sha256,
    status: row.status,
    statusLabel: AI_STUDIO_SPEECH_STATUS_LABELS[row.status] ?? row.status,
    errorCode: row.error_code,
    errorReason: row.error_reason,
    paidApiFallbackCount: 0,
    thirdPartyVendorCalls: 0,
    voiceQualityAudit: { ...AI_STUDIO_VOICE_QUALITY_AUDIT_NOT_RUN },
    platformOrigin: "aistudio_web",
    fileValidityStatus:
      row.playable_verified === 1
        ? "valid"
        : row.file_name || (row.size_bytes !== null && row.size_bytes > 0)
          ? "invalid"
          : "not_generated",
    humanListeningEvaluation: {
      naturalness: "NOT_RUN",
      speakerDistinction: "NOT_RUN",
      humanAudited: false,
      note: "人工主观试听（自然度、角色区分度）尚未由真人执行；自动化容器校验通过不代表人工试听通过。",
    },
    lineOrderPreserved: true,
    speakerMappingIntegrity: true,
    createdAt: row.created_at,
  };
}

export class AiStudioSpeechStudio {
  private readonly store: AiStudioStore;
  private readonly clock: () => Date;
  private readonly outputRootDir: string;
  private controlledDriver: AiStudioSpeechControlledDriver | null = null;

  constructor(
    store: AiStudioStore,
    options?: { clock?: () => Date; outputDir?: string },
  ) {
    this.store = store;
    this.clock = options?.clock ?? (() => new Date());
    this.outputRootDir =
      options?.outputDir ??
      (store.dbPath === ":memory:"
        ? path.join(os.tmpdir(), `ai-hub-speech-mem-${process.pid}`)
        : path.join(path.dirname(store.dbPath), "speech-outputs"));
    ensureAiStudioSpeechSchema(store.getDatabase());
  }

  setControlledDriver(driver: AiStudioSpeechControlledDriver | null): void {
    this.controlledDriver = driver;
  }

  getControlledDriver(): AiStudioSpeechControlledDriver | null {
    return this.controlledDriver;
  }

  getCatalog(overview: AiStudioOverviewDetail): AiStudioSpeechCatalogView {
    const canSynthesizeDirectly =
      overview.hasObservation &&
      overview.billingState === "free_tier_verified" &&
      overview.riskBlocks.length === 0;
    const blockedReason = canSynthesizeDirectly
      ? null
      : overview.billingState === "paid_key_detected"
        ? "检测到付费 API Key 或计费项目风险，已禁止自动合成（付费 API 回退：0）。"
        : "当前账号或计费状态尚未核实为非付费会话；仅开放预检、本地草稿与人工网页接手导入。";
    const view: AiStudioSpeechCatalogView = {
      accountAlias: sanitizeAccountAlias(overview.accountAlias || "未绑定"),
      billingState: overview.billingState,
      billingStateLabel: overview.billingStateLabel,
      canSynthesizeDirectly,
      paidApiFallbackCount: 0,
      thirdPartyVendorCalls: 0,
      sanitizedEntryUrl: AI_STUDIO_SPEECH_ENTRY_URL,
      blockedReason,
      models: Object.values(AI_STUDIO_SPEECH_MODELS),
    };
    assertNoSensitiveLeakage(view);
    return view;
  }

  /**
   * Deterministic canonical preview shared by both Manual UI and Agent.
   * Zero uploads, zero API calls, zero spend.
   */
  previewSpeechPlan(
    input: AiStudioSpeechPreviewInput,
    overview: AiStudioOverviewDetail,
  ): AiStudioSpeechPlanPreview {
    validateProjectId(input.projectId);
    const mode: AiStudioSpeechMode = input.mode === "multi_speaker" ? "multi_speaker" : "single";
    const spec = resolveSpeechModelSpec(input.modelId);
    const accountAlias = sanitizeAccountAlias(overview.accountAlias || "未绑定");
    const scriptText = sanitizeMultilineText(input.scriptText ?? "", 20_000);
    const stylePrompt = sanitizeDisplayText(input.stylePrompt ?? "", 2_000);
    const speakers = buildCanonicalSpeakerAssignments(mode, spec, scriptText, input.speakers);
    const charCount = scriptText.trim().length;
    const estimatedDurationMs = Math.round((charCount / ESTIMATED_CHARS_PER_SECOND) * 1000);

    const blockingReasons: string[] = [];
    if (!scriptText.trim()) {
      blockingReasons.push("脚本正文为空，请输入旁白或分角色台词。");
    }
    if (charCount > spec.maxCharsPerRun) {
      blockingReasons.push(
        `输入字符数 ${charCount} 超过当前模型上限（${spec.maxCharsPerRun} 字符）。`,
      );
    }
    if (estimatedDurationMs > spec.maxDurationSeconds * 1000) {
      blockingReasons.push(
        `预估时长 ${Math.ceil(estimatedDurationMs / 1000)} 秒超过当前模型上限（${spec.maxDurationSeconds} 秒）。`,
      );
    }
    if (mode === "multi_speaker") {
      if (speakers.length < 2) {
        blockingReasons.push("多人对白模式至少需要 2 个不同角色（例如「旁白：…」「小李：…」）。");
      }
      if (speakers.length > spec.maxSpeakers) {
        blockingReasons.push(
          `当前角色数 ${speakers.length} 超过模型 ${spec.modelId} 上限（最多 ${spec.maxSpeakers} 个角色）。`,
        );
      }
      const distinctVoices = new Set(speakers.map((s) => s.voiceId));
      if (speakers.length >= 2 && distinctVoices.size < 2) {
        blockingReasons.push("多人对白模式请为至少 2 个角色分配不同音色。");
      }
    }
    if (overview.billingState === "paid_key_detected") {
      blockingReasons.push("检测到付费 API Key / 计费风险，严禁推进网页提交或回退付费 API。");
    } else if (overview.billingState !== "free_tier_verified" || overview.riskBlocks.length > 0) {
      blockingReasons.push("当前账号或计费状态尚未核实为非付费会话，仅支持本地预检或人工网页接手。");
    }

    const withinLimits =
      charCount > 0 &&
      charCount <= spec.maxCharsPerRun &&
      estimatedDurationMs <= spec.maxDurationSeconds * 1000 &&
      (mode === "single" || (speakers.length >= 2 && speakers.length <= spec.maxSpeakers));

    const planHash = computeCanonicalPlanHash({
      mode,
      modelId: spec.modelId,
      accountAlias,
      stylePrompt,
      scriptText,
      speakers,
    });

    const preview: AiStudioSpeechPlanPreview = {
      planHash,
      jobId: input.jobId?.trim() || null,
      mode,
      modeLabel: AI_STUDIO_SPEECH_MODE_LABELS[mode],
      modelId: spec.modelId,
      modelDisplayName: spec.displayName,
      accountAlias,
      billingState: overview.billingState,
      billingStateLabel: overview.billingStateLabel,
      billingCondition: spec.billingCondition,
      maxCharsPerRun: spec.maxCharsPerRun,
      maxDurationSeconds: spec.maxDurationSeconds,
      maxSpeakers: spec.maxSpeakers,
      charCount,
      estimatedDurationMs,
      withinLimits,
      stylePrompt,
      scriptText,
      speakers,
      sanitizedEntryUrl: AI_STUDIO_SPEECH_ENTRY_URL,
      canRunControlled: blockingReasons.length === 0,
      paidApiFallbackCount: 0,
      thirdPartyVendorCalls: 0,
      blockingReasons,
      voiceQualityAudit: { ...AI_STUDIO_VOICE_QUALITY_AUDIT_NOT_RUN },
    };
    assertNoSensitiveLeakage(preview);
    return preview;
  }

  private persistRun(params: {
    runId: string;
    projectId: string;
    jobId: string;
    plan: AiStudioSpeechPlanPreview;
    executionOrigin: AiStudioSpeechExecutionOrigin;
    audioPath: string | null;
    fileName: string | null;
    format: AiStudioSpeechAudioFormat | null;
    durationMs: number | null;
    sizeBytes: number | null;
    playableVerified: boolean;
    playableReason: string;
    sha256: string | null;
    status: AiStudioSpeechRunStatus;
    errorCode: string | null;
    errorReason: string | null;
  }): AiStudioSpeechRunView {
    const db = this.store.getDatabase();
    const nowIso = this.clock().toISOString();
    db.prepare(
      `INSERT INTO aistudio_speech_runs (
        run_id, project_id, job_id, mode, model_id, speakers_json, script_text, style_prompt,
        billing_state, execution_origin, audio_path, file_name, format, duration_ms, size_bytes,
        playable_verified, playable_reason, sha256, status, error_code, error_reason, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(run_id) DO UPDATE SET
        job_id = excluded.job_id,
        mode = excluded.mode,
        model_id = excluded.model_id,
        speakers_json = excluded.speakers_json,
        script_text = excluded.script_text,
        style_prompt = excluded.style_prompt,
        billing_state = excluded.billing_state,
        execution_origin = excluded.execution_origin,
        audio_path = excluded.audio_path,
        file_name = excluded.file_name,
        format = excluded.format,
        duration_ms = excluded.duration_ms,
        size_bytes = excluded.size_bytes,
        playable_verified = excluded.playable_verified,
        playable_reason = excluded.playable_reason,
        sha256 = excluded.sha256,
        status = excluded.status,
        error_code = excluded.error_code,
        error_reason = excluded.error_reason`,
    ).run(
      params.runId,
      params.projectId,
      params.jobId,
      params.plan.mode,
      params.plan.modelId,
      JSON.stringify(params.plan.speakers),
      params.plan.scriptText,
      params.plan.stylePrompt,
      params.plan.billingState,
      params.executionOrigin,
      params.audioPath,
      params.fileName,
      params.format,
      params.durationMs,
      params.sizeBytes,
      params.playableVerified ? 1 : 0,
      params.playableReason,
      params.sha256,
      params.status,
      params.errorCode,
      params.errorReason,
      nowIso,
    );
    const row = db
      .prepare("SELECT * FROM aistudio_speech_runs WHERE run_id = ?")
      .get(params.runId) as unknown as SpeechRunRow;
    return rowToRunView(row);
  }

  private buildPreservedInput(plan: AiStudioSpeechPlanPreview): AiStudioSpeechPreservedInput {
    return {
      mode: plan.mode,
      modelId: plan.modelId,
      speakers: plan.speakers,
      scriptText: plan.scriptText,
      stylePrompt: plan.stylePrompt,
    };
  }

  /**
   * Controlled speech synthesis. Never invokes live paid APIs or third-party TTS vendors.
   * On any error (billing block, limit exceeded, driver failure, corrupt audio),
   * persists a failed run record AND preserves script/speaker/voice/style settings intact.
   */
  async synthesizeSpeech(
    input: AiStudioSpeechSynthesizeInput,
    overview: AiStudioOverviewDetail,
  ): Promise<AiStudioSpeechOperationOutcome> {
    const projectId = validateProjectId(input.projectId);
    const runId = input.runId?.trim() || `sp_${crypto.randomBytes(6).toString("hex")}`;
    const jobId = input.jobId?.trim() || `job_speech_${crypto.randomBytes(5).toString("hex")}`;
    const plan = this.previewSpeechPlan({ ...input, projectId, jobId }, overview);
    const preservedInput = this.buildPreservedInput(plan);

    // Explicit waiting-for-web-handoff run creation (0 external calls, keeps script & roles)
    if (input.createWaitingRun) {
      const run = this.persistRun({
        runId,
        projectId,
        jobId,
        plan,
        executionOrigin: "local_draft",
        audioPath: null,
        fileName: null,
        format: null,
        durationMs: null,
        sizeBytes: null,
        playableVerified: false,
        playableReason: "等待从 AI Studio 网页生成后导入真实音频文件。",
        sha256: null,
        status: "waiting_handoff",
        errorCode: null,
        errorReason: null,
      });
      return {
        ok: true,
        run,
        preservedInput,
        plan,
        paidApiFallbackCount: 0,
        thirdPartyVendorCalls: 0,
      };
    }

    // Check blocking conditions first (billing risk, limits, empty script, speaker count)
    if (plan.blockingReasons.length > 0) {
      const isBillingBlock =
        overview.billingState === "paid_key_detected" ||
        overview.billingState !== "free_tier_verified" ||
        overview.riskBlocks.length > 0;
      const shouldWaitHandoff = Boolean(input.allowWebHandoff) && plan.withinLimits && !isBillingBlock;
      const errorCode = isBillingBlock
        ? HUB_ERROR_CODES.BILLING_RISK_BLOCKED
        : HUB_ERROR_CODES.INVALID_INPUT;
      const message = plan.blockingReasons[0]!;
      const run = this.persistRun({
        runId,
        projectId,
        jobId,
        plan,
        executionOrigin: "local_draft",
        audioPath: null,
        fileName: null,
        format: null,
        durationMs: null,
        sizeBytes: null,
        playableVerified: false,
        playableReason: shouldWaitHandoff ? "等待人工网页接手导入。" : "合成未执行，已保留脚本与音色设置。",
        sha256: null,
        status: shouldWaitHandoff ? "waiting_handoff" : "failed",
        errorCode: shouldWaitHandoff ? null : errorCode,
        errorReason: shouldWaitHandoff ? null : message,
      });
      return {
        ok: false,
        run,
        preservedInput,
        plan,
        paidApiFallbackCount: 0,
        thirdPartyVendorCalls: 0,
        error: {
          code: errorCode,
          message,
          retryable: false,
          possibleCharge: false,
          nextAction:
            "已完整保留当前脚本、角色音色与风格设置；请核实非付费网页会话或改用人工网页接手导入。",
        },
      };
    }

    // Require injected controlled driver; never silently call external APIs or third-party TTS
    if (!this.controlledDriver) {
      const status: AiStudioSpeechRunStatus = input.allowWebHandoff ? "waiting_handoff" : "failed";
      const msg =
        "未接入受控语音合成驱动；已禁止暗中调用开发者付费 API 或第三方供应商，并保留脚本与音色设置。";
      const run = this.persistRun({
        runId,
        projectId,
        jobId,
        plan,
        executionOrigin: "local_draft",
        audioPath: null,
        fileName: null,
        format: null,
        durationMs: null,
        sizeBytes: null,
        playableVerified: false,
        playableReason: input.allowWebHandoff
          ? "已转为等待网页接手导入（音频尚未生成）。"
          : "未生成音频（默认不调用线上付费 API）。",
        sha256: null,
        status,
        errorCode: input.allowWebHandoff ? null : HUB_ERROR_CODES.AUTO_RUN_UNAVAILABLE,
        errorReason: input.allowWebHandoff ? null : msg,
      });
      return {
        ok: Boolean(input.allowWebHandoff),
        run,
        preservedInput,
        plan,
        paidApiFallbackCount: 0,
        thirdPartyVendorCalls: 0,
        ...(input.allowWebHandoff
          ? {}
          : {
              error: {
                code: HUB_ERROR_CODES.AUTO_RUN_UNAVAILABLE,
                message: msg,
                retryable: false,
                possibleCharge: false,
                nextAction: "请打开 AI Studio 语音页面手动生成后，通过 speech_import_audio 按原任务编号导入。",
              },
            }),
      };
    }

    // Execute controlled driver
    let driverResponse: AiStudioSpeechDriverResponse;
    try {
      driverResponse = await this.controlledDriver({
        runId,
        jobId,
        projectId,
        mode: plan.mode,
        modelId: plan.modelId,
        accountAlias: plan.accountAlias,
        stylePrompt: plan.stylePrompt,
        scriptText: plan.scriptText,
        speakers: plan.speakers,
        preferredFormat: input.preferredFormat ?? "wav",
      });
    } catch (err) {
      const msg = sanitizeDisplayText(
        err instanceof Error ? err.message : "受控语音合成驱动执行失败。",
        240,
      );
      const run = this.persistRun({
        runId,
        projectId,
        jobId,
        plan,
        executionOrigin: "controlled_local",
        audioPath: null,
        fileName: null,
        format: null,
        durationMs: null,
        sizeBytes: null,
        playableVerified: false,
        playableReason: "合成失败，脚本与音色设置已完整保留。",
        sha256: null,
        status: "failed",
        errorCode: HUB_ERROR_CODES.INTERNAL_ERROR,
        errorReason: msg,
      });
      return {
        ok: false,
        run,
        preservedInput,
        plan,
        paidApiFallbackCount: 0,
        thirdPartyVendorCalls: 0,
        error: {
          code: HUB_ERROR_CODES.INTERNAL_ERROR,
          message: msg,
          retryable: true,
          possibleCharge: false,
          nextAction: "已保留全部脚本与角色配置，请检查驱动状态后重试或改用网页接手导入。",
        },
      };
    }

    // Validate real audio container bytes & playability
    const bytes = driverResponse.audioBytes;
    const inspection = inspectAudioContainer(bytes);
    if (!inspection.playable || !inspection.format) {
      const msg = `音频输出未通过可播放容器校验：${inspection.reason}`;
      const run = this.persistRun({
        runId,
        projectId,
        jobId,
        plan,
        executionOrigin: "controlled_local",
        audioPath: null,
        fileName: null,
        format: inspection.format,
        durationMs: null,
        sizeBytes: bytes?.length ?? 0,
        playableVerified: false,
        playableReason: inspection.reason,
        sha256: null,
        status: "failed",
        errorCode: HUB_ERROR_CODES.HANDOFF_VALIDATION_FAILED,
        errorReason: msg,
      });
      return {
        ok: false,
        run,
        preservedInput,
        plan,
        paidApiFallbackCount: 0,
        thirdPartyVendorCalls: 0,
        error: {
          code: HUB_ERROR_CODES.HANDOFF_VALIDATION_FAILED,
          message: msg,
          retryable: true,
          possibleCharge: false,
          nextAction: "已拒绝保存损坏音频并保留脚本与角色设置，请检查输出格式后重试。",
        },
      };
    }

    // Atomic save + SHA-256 checksum (expose confined relative path only — zero OS user path leakage!)
    const fileName = `${runId}.${inspection.format}`;
    const relativeAudioPath = `speech-outputs/${projectId}/${fileName}`;
    const targetPath = path.join(this.outputRootDir, projectId, fileName);
    writeFileAtomically(targetPath, bytes);
    const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");

    const run = this.persistRun({
      runId,
      projectId,
      jobId,
      plan,
      executionOrigin: "controlled_local",
      audioPath: relativeAudioPath,
      fileName,
      format: inspection.format,
      durationMs: inspection.durationMs ?? driverResponse.durationMs ?? null,
      sizeBytes: bytes.length,
      playableVerified: true,
      playableReason: inspection.reason,
      sha256,
      status: "succeeded",
      errorCode: null,
      errorReason: null,
    });

    assertNoSensitiveLeakage({ run, preservedInput });
    return {
      ok: true,
      run,
      preservedInput,
      plan,
      paidApiFallbackCount: 0,
      thirdPartyVendorCalls: 0,
    };
  }

  /**
   * Import audio produced via manual AI Studio web handoff.
   * Strictly enforces original runId + jobId + projectId attribution (rejects mismatches with HANDOFF_MISMATCH).
   */
  importSpeechAudio(
    input: AiStudioSpeechImportInput,
    overview: AiStudioOverviewDetail,
  ): AiStudioSpeechRunView {
    const projectId = validateProjectId(input.projectId);
    const runId = (input.runId ?? "").trim();
    const jobId = (input.jobId ?? "").trim();
    if (!runId || !jobId) {
      throw new HubError({
        code: HUB_ERROR_CODES.HANDOFF_MISMATCH,
        message: "网页接手音频导入必须提供原任务 runId 与 jobId，拒绝无归属导入。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请先创建或选择原语音任务，确保 runId 与 jobId 完全匹配后再导入。",
      });
    }

    const db = this.store.getDatabase();
    const existingRow = db
      .prepare("SELECT * FROM aistudio_speech_runs WHERE run_id = ?")
      .get(runId) as unknown as SpeechRunRow | undefined;

    if (!existingRow) {
      throw new HubError({
        code: HUB_ERROR_CODES.HANDOFF_MISMATCH,
        message: `未找到原语音任务记录（runId=${runId}），拒绝跨任务或伪造导入。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请使用原项目内已创建的语音任务编号（runId / jobId）进行导入。",
      });
    }

    if (existingRow.project_id !== projectId || existingRow.job_id !== jobId) {
      throw new HubError({
        code: HUB_ERROR_CODES.HANDOFF_MISMATCH,
        message: `导入归属不匹配：期望 project=${existingRow.project_id} / job=${existingRow.job_id}，实际收到 project=${projectId} / job=${jobId}。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "网页接手音频只允许归属原任务；请核对任务编号后重新导入。",
      });
    }

    // Load audio bytes from local path or controlled base64 payload
    let bytes: Buffer;
    if (input.audioBase64 && input.audioBase64.trim().length > 0) {
      bytes = Buffer.from(input.audioBase64.trim(), "base64");
    } else if (input.audioFilePath && input.audioFilePath.trim().length > 0) {
      const resolvedPath = path.resolve(input.audioFilePath.trim());
      if (!fs.existsSync(resolvedPath) || !fs.statSync(resolvedPath).isFile()) {
        throw new HubError({
          code: HUB_ERROR_CODES.HANDOFF_VALIDATION_FAILED,
          message: "指定的本地音频文件不存在或不可读取（原任务脚本与设置已保留）。",
          retryable: true,
          possibleCharge: false,
          nextAction: "请确认已下载完整的 WAV / MP3 / OGG 音频文件并填写正确路径。",
        });
      }
      bytes = fs.readFileSync(resolvedPath);
    } else {
      throw new HubError({
        code: HUB_ERROR_CODES.HANDOFF_VALIDATION_FAILED,
        message: "请提供要导入的本地音频路径或 base64 音频内容。",
        retryable: true,
        possibleCharge: false,
        nextAction: "请选择 WAV / MP3 / OGG 音频文件后重试导入。",
      });
    }

    if (bytes.length > MAX_AUDIO_IMPORT_BYTES) {
      throw new HubError({
        code: HUB_ERROR_CODES.HANDOFF_VALIDATION_FAILED,
        message: `音频文件超出导入上限（最大 ${Math.round(MAX_AUDIO_IMPORT_BYTES / (1024 * 1024))} MiB）。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请压缩或截取有效样本后重新导入。",
      });
    }

    const inspection = inspectAudioContainer(bytes);
    if (!inspection.playable || !inspection.format) {
      throw new HubError({
        code: HUB_ERROR_CODES.HANDOFF_VALIDATION_FAILED,
        message: `导入音频未通过可播放校验：${inspection.reason}（原任务脚本与设置已保留）`,
        retryable: true,
        possibleCharge: false,
        nextAction: "请确认从 AI Studio 网页下载了完整的 WAV / MP3 / OGG 文件后重试。",
      });
    }

    if (input.expectedFormat && input.expectedFormat !== inspection.format) {
      throw new HubError({
        code: HUB_ERROR_CODES.HANDOFF_VALIDATION_FAILED,
        message: `音频格式不匹配：声明为 ${input.expectedFormat}，实际容器为 ${inspection.format}。`,
        retryable: true,
        possibleCharge: false,
        nextAction: "请核对文件实际格式后重新导入。",
      });
    }

    const fileName = `${runId}-handoff.${inspection.format}`;
    const relativeAudioPath = `speech-outputs/${projectId}/${fileName}`;
    const targetPath = path.join(this.outputRootDir, projectId, fileName);
    writeFileAtomically(targetPath, bytes);
    const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");

    const preservedSpeakers = safeParseSpeakersJson(existingRow.speakers_json);
    const plan = this.previewSpeechPlan(
      {
        projectId,
        jobId,
        mode: existingRow.mode,
        modelId: existingRow.model_id,
        stylePrompt: existingRow.style_prompt,
        scriptText: existingRow.script_text,
        speakers: preservedSpeakers,
      },
      overview,
    );

    const updated = this.persistRun({
      runId,
      projectId,
      jobId,
      plan,
      executionOrigin: "web_handoff",
      audioPath: relativeAudioPath,
      fileName,
      format: inspection.format,
      durationMs: inspection.durationMs,
      sizeBytes: bytes.length,
      playableVerified: true,
      playableReason: inspection.reason,
      sha256,
      status: "succeeded",
      errorCode: null,
      errorReason: null,
    });

    assertNoSensitiveLeakage(updated);
    return updated;
  }

  /**
   * Resolve the absolute on-disk path inside the confined outputRootDir for a saved run.
   * Never exposed over MCP/panel payloads (which carry relative `speech-outputs/...`).
   */
  resolveAudioFilePath(run: Pick<AiStudioSpeechRunView, "projectId" | "fileName">): string | null {
    if (!run.fileName) return null;
    const baseName = path.basename(run.fileName);
    return path.join(this.outputRootDir, validateProjectId(run.projectId), baseName);
  }

  getRun(projectId: string, runId: string): AiStudioSpeechRunView | null {
    validateProjectId(projectId);
    const row = this.store
      .getDatabase()
      .prepare("SELECT * FROM aistudio_speech_runs WHERE project_id = ? AND run_id = ?")
      .get(projectId, runId) as unknown as SpeechRunRow | undefined;
    return row ? rowToRunView(row) : null;
  }

  listRuns(projectId: string, limit = 20): AiStudioSpeechRunView[] {
    validateProjectId(projectId);
    const safeLimit = Math.max(1, Math.min(100, Math.round(limit)));
    const rows = this.store
      .getDatabase()
      .prepare(
        "SELECT * FROM aistudio_speech_runs WHERE project_id = ? ORDER BY created_at DESC LIMIT ?",
      )
      .all(projectId, safeLimit) as unknown as SpeechRunRow[];
    return rows.map(rowToRunView);
  }
}
