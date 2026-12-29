import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  AI_STUDIO_BILLING_BOUNDARY_LABELS,
  AI_STUDIO_EXPERIMENT_AVAILABILITY_LABELS,
  HUB_ERROR_CODES,
  HubError,
  detectSensitivePatterns,
  sanitizeDisplayText,
  sanitizeMultilineText,
  validateProjectId,
  type AiStudioDraftDetail,
  type AiStudioExperimentAvailability,
  type AiStudioExperimentChannelKind,
  type AiStudioExperimentEntryId,
  type AiStudioExperimentEntryMatrixItem,
  type AiStudioExperimentExecutionOrigin,
  type AiStudioExperimentMediaKind,
  type AiStudioExperimentRecordView,
  type AiStudioExperimentSafetyGates,
  type AiStudioExperimentToolTab,
  type AiStudioExperimentsSummary,
  type AiStudioOverviewDetail,
  type AiStudioVideoAnalysisPayload,
} from "../../shared/index.js";
import { inspectFlowVideoBytes } from "../flow/video-inspector.js";
import { assertNoSensitiveLeakage, sanitizeDraftPrompt } from "./sanitizer.js";
import type { AiStudioStore } from "./store.js";

// ============================================================
// V24 (#44) AI Studio Music (Lyria), Video, Live & Experiments
// ============================================================

export const AI_STUDIO_EXPERIMENT_ENTRY_IDS: readonly AiStudioExperimentEntryId[] = [
  "lyria_music",
  "aistudio_video_gen_understand",
  "aistudio_live",
  "aistudio_build",
  "aistudio_agents",
];

export const AI_STUDIO_EXPERIMENT_SAFETY_GATES: AiStudioExperimentSafetyGates = Object.freeze({
  autoDeviceEnabled: false,
  autoPaidEnabled: false,
  autoDeployOrPublish: false,
  linkOnlyIsDirectVerified: false,
  paidApiFallbackCount: 0,
});

const ALLOWED_EXPERIMENT_HOST = "aistudio.google.com";

export const AI_STUDIO_EXPERIMENT_DEFAULT_URLS: Readonly<
  Record<AiStudioExperimentEntryId, string>
> = {
  lyria_music: "https://aistudio.google.com/lyria",
  aistudio_video_gen_understand: "https://aistudio.google.com/generate-video",
  aistudio_live: "https://aistudio.google.com/live",
  aistudio_build: "https://aistudio.google.com/apps",
  aistudio_agents: "https://aistudio.google.com/agents",
};

const ENTRY_TOOL_MAP: Readonly<Record<AiStudioExperimentEntryId, AiStudioExperimentToolTab>> = {
  lyria_music: "music",
  aistudio_video_gen_understand: "video",
  aistudio_live: "experiments",
  aistudio_build: "experiments",
  aistudio_agents: "experiments",
};

const initializedExperimentDbs = new WeakSet<DatabaseSync>();

interface ExperimentRecordRow {
  record_id: string;
  project_id: string;
  entry_id: AiStudioExperimentEntryId;
  tool_id: AiStudioExperimentToolTab;
  job_id: string | null;
  handoff_ref: string | null;
  channel_kind: AiStudioExperimentChannelKind;
  execution_origin: AiStudioExperimentExecutionOrigin;
  draft_id: string | null;
  prompt_text: string;
  sanitized_url: string;
  media_path: string | null;
  media_kind: AiStudioExperimentMediaKind;
  mime_type: string | null;
  size_bytes: number;
  sha256: string | null;
  playable_verified: number;
  verification_summary: string;
  analysis_json: string | null;
  created_at: string;
  updated_at: string;
}

export interface ExperimentAudioInspectionResult {
  ok: boolean;
  format: "wav" | "mp3" | "unknown";
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  shortSha256: string;
  openable: boolean;
  sampleRateHz: number | null;
  channels: number | null;
  issues: string[];
  summary: string;
}

export interface ExperimentSafetyRequestFlags {
  enableMicrophone?: boolean;
  enableCamera?: boolean;
  enableScreenShare?: boolean;
  autoDeviceEnabled?: boolean;
  allowPaidApiFallback?: boolean;
  autoPaidEnabled?: boolean;
  autoDeploy?: boolean;
  autoPublish?: boolean;
  autoDeployOrPublish?: boolean;
  treatLinkAsDirectVerified?: boolean;
  claimDirectFromUrlOnly?: boolean;
}

export interface EvaluateExperimentalMatrixOptions {
  controlledDirectEntries?: readonly AiStudioExperimentEntryId[];
  evaluatedAt?: string;
}

export interface PrepareExperimentEntryInput extends ExperimentSafetyRequestFlags {
  entryId: AiStudioExperimentEntryId;
  title?: string;
  promptText: string;
  jobId?: string | null;
  handoffRef?: string | null;
  draftId?: string | null;
  targetUrl?: string | null;
  mode?: "direct_controlled" | "web_handoff" | "local_draft";
  attachmentPaths?: readonly string[];
}

export interface ImportExperimentResultInput extends ExperimentSafetyRequestFlags {
  entryId: AiStudioExperimentEntryId;
  jobId?: string | null;
  handoffRef?: string | null;
  draftId?: string | null;
  promptText?: string;
  targetUrl?: string | null;
  mediaKind: AiStudioExperimentMediaKind;
  mediaPath?: string | null;
  mediaBase64?: string | null;
  expectedSha256?: string | null;
  executionOrigin?: AiStudioExperimentExecutionOrigin;
  analysis?: AiStudioVideoAnalysisPayload | Record<string, unknown> | null;
  resultText?: string | null;
}

export interface PreparedExperimentOutcome {
  record: AiStudioExperimentRecordView;
  draft: AiStudioDraftDetail;
  entry: AiStudioExperimentEntryMatrixItem;
  summary: AiStudioExperimentsSummary;
}

export interface ImportedExperimentOutcome {
  record: AiStudioExperimentRecordView;
  entry: AiStudioExperimentEntryMatrixItem;
  summary: AiStudioExperimentsSummary;
}

export function ensureAiStudioExperimentsSchema(db: DatabaseSync): void {
  if (initializedExperimentDbs.has(db)) {
    return;
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS aistudio_experiment_records (
      record_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      entry_id TEXT NOT NULL,
      tool_id TEXT NOT NULL,
      job_id TEXT,
      handoff_ref TEXT,
      channel_kind TEXT NOT NULL,
      execution_origin TEXT NOT NULL,
      draft_id TEXT,
      prompt_text TEXT NOT NULL,
      sanitized_url TEXT NOT NULL,
      media_path TEXT,
      media_kind TEXT NOT NULL,
      mime_type TEXT,
      size_bytes INTEGER NOT NULL DEFAULT 0,
      sha256 TEXT,
      playable_verified INTEGER NOT NULL DEFAULT 0,
      verification_summary TEXT NOT NULL,
      analysis_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_aistudio_exp_records_proj_created
      ON aistudio_experiment_records (project_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_aistudio_exp_records_proj_entry
      ON aistudio_experiment_records (project_id, entry_id);
  `);
  initializedExperimentDbs.add(db);
}

export function isAiStudioExperimentEntryId(value: string): value is AiStudioExperimentEntryId {
  return (AI_STUDIO_EXPERIMENT_ENTRY_IDS as readonly string[]).includes(value);
}

export function getExperimentToolId(entryId: AiStudioExperimentEntryId): AiStudioExperimentToolTab {
  return ENTRY_TOOL_MAP[entryId];
}

export function getSanitizedExperimentUrl(
  entryId: AiStudioExperimentEntryId,
  rawCandidate?: string | null,
): string {
  const fallback = AI_STUDIO_EXPERIMENT_DEFAULT_URLS[entryId];
  if (!rawCandidate || !rawCandidate.trim()) {
    return fallback;
  }
  let parsed: URL;
  try {
    parsed = new URL(rawCandidate.trim());
  } catch {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "提供的实验入口 URL 格式无效。",
      retryable: false,
      possibleCharge: false,
      nextAction: `请使用官方纯净入口 ${fallback}。`,
    });
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.hostname.toLowerCase() !== ALLOWED_EXPERIMENT_HOST
  ) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "实验入口仅允许官方 https://aistudio.google.com 域名。",
      retryable: false,
      possibleCharge: false,
      nextAction: `已拒绝非官方入口，请改用 ${fallback}。`,
    });
  }
  const clean = `${parsed.protocol}//${ALLOWED_EXPERIMENT_HOST}${parsed.pathname}`;
  if (detectSensitivePatterns(clean).length > 0) {
    return fallback;
  }
  return clean;
}

/**
 * Hard safety gate (AC3):
 * Without explicit authorization, NEVER enable mic/camera/screen, paid API, deploy, or publish,
 * and NEVER treat a bare URL link as direct execution acceptance.
 */
export function assertNoUnsafeExperimentFlags(flags: ExperimentSafetyRequestFlags): void {
  if (flags.treatLinkAsDirectVerified || flags.claimDirectFromUrlOnly) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "拒绝将单纯官方链接视为直连执行验收（linkOnlyIsDirectVerified 必须为 false）。",
      retryable: false,
      possibleCharge: false,
      nextAction: "必须通过受控直连回读真实媒体/分析字节，或明确登记为人工网页接手（web_handoff）。",
    });
  }
  if (
    flags.enableMicrophone ||
    flags.enableCamera ||
    flags.enableScreenShare ||
    flags.autoDeviceEnabled
  ) {
    throw new HubError({
      code: HUB_ERROR_CODES.CONFIRMATION_REQUIRED,
      message: "默认安全阻断：未经用户明确设备授权，严禁自动开启麦克风、摄像头或屏幕共享。",
      retryable: false,
      possibleCharge: false,
      nextAction: "如需使用 Live 实时交互，请在官方网页由本人手动确认浏览器设备权限。",
    });
  }
  if (flags.allowPaidApiFallback || flags.autoPaidEnabled) {
    throw new HubError({
      code: HUB_ERROR_CODES.BILLING_RISK_BLOCKED,
      message: "默认安全阻断：严禁自动启用或回退至开发者付费 API（paidApiFallbackCount 必须为 0）。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请仅使用经核实的非付费 AI Studio 网页会员权益或保留本地草稿。",
    });
  }
  if (flags.autoDeploy || flags.autoPublish || flags.autoDeployOrPublish) {
    throw new HubError({
      code: HUB_ERROR_CODES.CONFIRMATION_REQUIRED,
      message: "默认安全阻断：未经用户明确授权，严禁自动部署、发布应用或外发 Agents。",
      retryable: false,
      possibleCharge: false,
      nextAction: "Build / Agents 当前仅支持本地草稿或转至网页由本人手动审阅与确认发布。",
    });
  }
}

function looksLikeTextOrHtmlError(buf: Uint8Array): boolean {
  const sampleLen = Math.min(buf.length, 96);
  if (sampleLen === 0) return true;
  let idx = 0;
  while (
    idx < sampleLen &&
    (buf[idx] === 0x20 || buf[idx] === 0x09 || buf[idx] === 0x0a || buf[idx] === 0x0d)
  ) {
    idx += 1;
  }
  if (idx >= sampleLen) return true;
  const head = Buffer.from(buf.subarray(idx, Math.min(buf.length, idx + 32)))
    .toString("utf-8")
    .toLowerCase();
  return (
    head.startsWith("<!doctype") ||
    head.startsWith("<html") ||
    head.startsWith("<?xml") ||
    head.startsWith("{") ||
    head.startsWith("[") ||
    head.startsWith("error") ||
    head.startsWith("http/")
  );
}

function readUInt32LE(buf: Uint8Array, offset: number): number {
  return (
    (buf[offset]! |
      (buf[offset + 1]! << 8) |
      (buf[offset + 2]! << 16) |
      (buf[offset + 3]! << 24)) >>>
    0
  );
}

function readUInt16LE(buf: Uint8Array, offset: number): number {
  return buf[offset]! | (buf[offset + 1]! << 8);
}

function readAscii(buf: Uint8Array, start: number, end: number): string {
  return Buffer.from(buf.subarray(start, end)).toString("ascii");
}

function isMpegAudioFrameSync(buf: Uint8Array, offset: number): boolean {
  if (offset + 4 > buf.length) return false;
  const b0 = buf[offset]!;
  const b1 = buf[offset + 1]!;
  const b2 = buf[offset + 2]!;
  if (b0 !== 0xff || (b1 & 0xe0) !== 0xe0) return false;
  const versionBits = (b1 >> 3) & 0x03; // 01 reserved
  const layerBits = (b1 >> 1) & 0x03; // 00 reserved
  const bitrateIdx = (b2 >> 4) & 0x0f; // 1111 invalid
  const sampleRateIdx = (b2 >> 2) & 0x03; // 11 reserved
  if (versionBits === 0x01 || layerBits === 0x00) return false;
  if (bitrateIdx === 0x0f || bitrateIdx === 0x00) return false;
  if (sampleRateIdx === 0x03) return false;
  return true;
}

/**
 * Pure TypeScript real binary container check for WAV & MP3 audio artifacts (Lyria music).
 */
export function inspectExperimentAudioBytes(
  bytes: Uint8Array,
  options: { expectedSha256?: string | null; allowedFormats?: readonly ("wav" | "mp3")[] } = {},
): ExperimentAudioInspectionResult {
  const sizeBytes = bytes.byteLength;
  const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
  const shortSha256 = sha256.slice(0, 12);
  const issues: string[] = [];

  let format: "wav" | "mp3" | "unknown" = "unknown";
  let mimeType = "application/octet-stream";
  let openable = false;
  let sampleRateHz: number | null = null;
  let channels: number | null = null;

  if (sizeBytes === 0) {
    issues.push("音频文件为空（0 字节），无法试听。");
  } else if (looksLikeTextOrHtmlError(bytes)) {
    issues.push("检测到疑似 HTML/JSON/纯文本错误响应伪装为音频文件，已拒绝导入。");
  } else if (
    sizeBytes >= 12 &&
    readAscii(bytes, 0, 4) === "RIFF" &&
    readAscii(bytes, 8, 12) === "WAVE"
  ) {
    format = "wav";
    mimeType = "audio/wav";
    const riffSize = readUInt32LE(bytes, 4);
    if (sizeBytes < 44 || riffSize + 8 > sizeBytes) {
      issues.push(
        `WAV 容器长度不完整（声明 ${riffSize + 8} B，实测 ${sizeBytes} B），文件已截断。`,
      );
    } else {
      let cursor = 12;
      let sawFmt = false;
      let dataBytes = 0;
      while (cursor + 8 <= sizeBytes) {
        const chunkId = readAscii(bytes, cursor, cursor + 4);
        const chunkSize = readUInt32LE(bytes, cursor + 4);
        const payloadStart = cursor + 8;
        const payloadEnd = payloadStart + chunkSize;
        if (payloadEnd > sizeBytes) {
          issues.push(`WAV 子块 ${chunkId} 声明长度越界（${chunkSize} B），文件已截断。`);
          break;
        }
        if (chunkId === "fmt " && chunkSize >= 16) {
          sawFmt = true;
          channels = readUInt16LE(bytes, payloadStart + 2);
          sampleRateHz = readUInt32LE(bytes, payloadStart + 4);
        } else if (chunkId === "data") {
          dataBytes += chunkSize;
        }
        cursor = payloadEnd + (chunkSize % 2);
      }
      if (!sawFmt) {
        issues.push("WAV 缺少有效的 fmt 格式块。");
      } else if (dataBytes <= 0) {
        issues.push("WAV 缺少非空 data 音频采样数据。");
      } else if (issues.length === 0) {
        openable = true;
      }
    }
  } else if (sizeBytes >= 10 && readAscii(bytes, 0, 3) === "ID3") {
    format = "mp3";
    mimeType = "audio/mpeg";
    const tagSize =
      ((bytes[6]! & 0x7f) << 21) |
      ((bytes[7]! & 0x7f) << 14) |
      ((bytes[8]! & 0x7f) << 7) |
      (bytes[9]! & 0x7f);
    const frameStart = 10 + tagSize;
    if (frameStart + 4 > sizeBytes) {
      issues.push("MP3 ID3v2 标签长度超出文件边界或缺少音频帧数据。");
    } else if (!isMpegAudioFrameSync(bytes, frameStart)) {
      issues.push("MP3 ID3v2 标签后未检测到合法 MPEG 音频帧同步头。");
    } else {
      openable = true;
    }
  } else if (sizeBytes >= 4 && isMpegAudioFrameSync(bytes, 0)) {
    format = "mp3";
    mimeType = "audio/mpeg";
    openable = true;
  } else {
    issues.push("文件头魔数不属于合法 WAV（RIFF/WAVE）或 MP3（ID3/MPEG 帧）音频格式。");
  }

  if (
    openable &&
    options.allowedFormats &&
    options.allowedFormats.length > 0 &&
    (format === "unknown" || !options.allowedFormats.includes(format))
  ) {
    openable = false;
    issues.push(`音频格式不符：允许 ${options.allowedFormats.join("/")}，实测 ${format}。`);
  }

  if (
    options.expectedSha256 &&
    options.expectedSha256.trim().toLowerCase() !== sha256.toLowerCase()
  ) {
    openable = false;
    issues.push(
      `SHA-256 摘要不符：预期 ${options.expectedSha256.slice(0, 12)}，实测 ${shortSha256}。`,
    );
  }

  const ok = openable && issues.length === 0;
  const meta =
    sampleRateHz && channels ? ` · ${sampleRateHz}Hz/${channels}ch` : "";
  const summary = ok
    ? `音频可试听核验通过（${format.toUpperCase()}${meta} · ${sizeBytes} B · SHA-256 ${shortSha256}）`
    : issues.join("；");

  return {
    ok,
    format,
    mimeType,
    sizeBytes,
    sha256,
    shortSha256,
    openable,
    sampleRateHz,
    channels,
    issues,
    summary,
  };
}

function buildEntryMatrixItem(
  base: {
    entryId: AiStudioExperimentEntryId;
    title: string;
    subtitle: string;
    accountCondition: string;
    requiresDevicePermission: boolean;
    requiresDeployOrPublishAuth: boolean;
    billingComparisonNote: string;
    separatedFromPlatforms: string[];
    inputs: string[];
    outputs: string[];
    handoffPath: string;
    retestCondition: string;
  },
  availability: {
    manualAvailability: AiStudioExperimentAvailability;
    agentAvailability: AiStudioExperimentAvailability;
    blockedReason: string | null;
    verifiedAt: string | null;
    verificationOrigin: "controlled_verification" | "web_handoff_only" | "not_run_online";
  },
): AiStudioExperimentEntryMatrixItem {
  return {
    entryId: base.entryId,
    toolId: getExperimentToolId(base.entryId),
    title: base.title,
    subtitle: base.subtitle,
    officialUrl: AI_STUDIO_EXPERIMENT_DEFAULT_URLS[base.entryId],
    accountCondition: base.accountCondition,
    devicePermissions: {
      microphone: false,
      camera: false,
      screenShare: false,
      defaultState: "denied",
    },
    requiresDevicePermission: base.requiresDevicePermission,
    requiresDeployOrPublishAuth: base.requiresDeployOrPublishAuth,
    billingBoundary: "ai_studio_web_membership",
    billingBoundaryLabel: AI_STUDIO_BILLING_BOUNDARY_LABELS.ai_studio_web_membership,
    billingComparisonNote: base.billingComparisonNote,
    separatedFromPlatforms: [...base.separatedFromPlatforms],
    inputs: [...base.inputs],
    outputs: [...base.outputs],
    manualAvailability: availability.manualAvailability,
    manualAvailabilityLabel:
      AI_STUDIO_EXPERIMENT_AVAILABILITY_LABELS[availability.manualAvailability],
    agentAvailability: availability.agentAvailability,
    agentAvailabilityLabel:
      AI_STUDIO_EXPERIMENT_AVAILABILITY_LABELS[availability.agentAvailability],
    blockedReason: availability.blockedReason,
    handoffPath: base.handoffPath,
    retestCondition: base.retestCondition,
    autoDeviceEnabled: false,
    autoPaidEnabled: false,
    autoDeployOrPublish: false,
    linkOnlyIsDirectVerified: false,
    paidApiFallbackCount: 0,
    verifiedAt: availability.verifiedAt,
    verificationOrigin: availability.verificationOrigin,
  };
}

/**
 * Evaluates the full 5-entry availability matrix honestly against the current
 * AI Studio observation and optional controlled-driver capabilities.
 * Never treats a bare link as direct execution verification.
 */
export function evaluateAiStudioExperimentalMatrix(
  overview: AiStudioOverviewDetail | null | undefined,
  options: EvaluateExperimentalMatrixOptions = {},
): AiStudioExperimentEntryMatrixItem[] {
  const controlledSet = new Set<AiStudioExperimentEntryId>(
    options.controlledDirectEntries ?? [],
  );
  const billingState = overview?.billingState ?? "billing_unknown";
  const hasRiskBlock = Boolean(overview && overview.riskBlocks.length > 0);
  const isPaidRisk = billingState === "paid_key_detected" || overview?.pageMode === "api_key_page";
  const isFreeVerified = billingState === "free_tier_verified" && !hasRiskBlock;
  const sampledAt = overview?.sampledAt ?? null;

  const billingBlockReason = isPaidRisk
    ? "检测到付费 API Key 或计费页风险，已阻止外发与自动提交（严禁自动回退开发者付费 API）。"
    : !isFreeVerified
      ? "当前网页计费或账号身份未核实，仅允许本地草稿与人工网页核对。"
      : null;

  // 1. Lyria 音乐创作
  const lyriaControlled = isFreeVerified && controlledSet.has("lyria_music");
  const lyria = buildEntryMatrixItem(
    {
      entryId: "lyria_music",
      title: "Lyria 音乐创作",
      subtitle: "原创配乐、曲风与器乐生成（WAV / MP3 试听校验）",
      accountCondition: "账号与地区具备 AI Studio Playground Lyria 会员权限且无付费 API Key",
      requiresDevicePermission: false,
      requiresDeployOrPublishAuth: false,
      billingComparisonNote:
        "归属 AI Studio 网页会员权益；与开发者付费 API 音频接口及 Flow 独立积分池完全隔离，严禁自动回退。",
      separatedFromPlatforms: ["developer_paid_api", "flow_credits"],
      inputs: ["曲风、节奏、情绪与使用场景提示词", "可选时长/器乐偏好"],
      outputs: ["可试听 WAV / MP3 音频文件（魔数与 SHA-256 核验）"],
      handoffPath: "本地保存音乐草稿并关联 jobId/handoffRef -> 官方纯净入口 /lyria -> 回导音频并校验可试听性。",
      retestCondition: "在对应账号的 AI Studio Playground 确认 Lyria 地区可用性、非付费标识与下载格式后复测。",
    },
    isPaidRisk
      ? {
          manualAvailability: "blocked",
          agentAvailability: "blocked",
          blockedReason: billingBlockReason,
          verifiedAt: null,
          verificationOrigin: "not_run_online",
        }
      : lyriaControlled
        ? {
            manualAvailability: "direct",
            agentAvailability: "direct",
            blockedReason: null,
            verifiedAt: sampledAt,
            verificationOrigin: "controlled_verification",
          }
        : {
            manualAvailability: isFreeVerified ? "web_handoff" : "draft_only",
            agentAvailability: "web_handoff",
            blockedReason:
              billingBlockReason ??
              "Lyria 真实在线网页权限受账号与地区限制且尚未实测核验（单纯链接不计为直连验收）。",
            verifiedAt: null,
            verificationOrigin: isFreeVerified ? "web_handoff_only" : "not_run_online",
          },
  );

  // 2. AI Studio 视频生成与理解（明确与 Flow Veo 隔离）
  const videoControlled = isFreeVerified && controlledSet.has("aistudio_video_gen_understand");
  const video = buildEntryMatrixItem(
    {
      entryId: "aistudio_video_gen_understand",
      title: "AI Studio 视频生成与理解",
      subtitle: "片段分析（结构化 JSON）与视频预览（MP4 / WebM），严格区分 Flow Veo",
      accountCondition: "AI Studio 账号具备网页视频理解或生成权限，与 Flow 账号及积分池完全独立",
      requiresDevicePermission: false,
      requiresDeployOrPublishAuth: false,
      billingComparisonNote:
        "归属 AI Studio 网页会员权益；与 Flow Veo（Flow 独立积分池）及开发者付费 API 完全隔离，绝不自动切换至 Flow 扣积分。",
      separatedFromPlatforms: ["flow:veo", "flow_credits", "developer_paid_api"],
      inputs: ["视频片段（MP4/WebM）或分镜提示词", "分析指令/时间点要求"],
      outputs: ["MP4 / WebM 视频预览（容器完整性核验）", "结构化视频分析 JSON 结果"],
      handoffPath:
        "保留分镜草稿与原任务引用 -> 官方入口 /generate-video -> 导入 MP4/WebM 校验预览或结构化分析结果。",
      retestCondition: "分别核实 AI Studio 网页视频理解与视频生成权益、单次大小限制及非付费标识后复测。",
    },
    isPaidRisk
      ? {
          manualAvailability: "blocked",
          agentAvailability: "blocked",
          blockedReason: billingBlockReason,
          verifiedAt: null,
          verificationOrigin: "not_run_online",
        }
      : videoControlled
        ? {
            manualAvailability: "direct",
            agentAvailability: "direct",
            blockedReason: null,
            verifiedAt: sampledAt,
            verificationOrigin: "controlled_verification",
          }
        : {
            manualAvailability: isFreeVerified ? "web_handoff" : "draft_only",
            agentAvailability: "web_handoff",
            blockedReason:
              billingBlockReason ??
              "AI Studio 网页端视频生成权益尚未在线实测，且严格禁止自动切换至 Flow Veo 扣积分（单纯链接不计为直连验收）。",
            verifiedAt: null,
            verificationOrigin: isFreeVerified ? "web_handoff_only" : "not_run_online",
          },
  );

  // 3. 实时交互 Live（麦克风/摄像头/屏幕默认 denied）
  const live = buildEntryMatrixItem(
    {
      entryId: "aistudio_live",
      title: "Live 实时交互",
      subtitle: "实时语音/视频/屏幕对话（麦克风、摄像头与屏幕共享默认严格拒绝）",
      accountCondition: "账号支持 Gemini Live 且必须由本人在浏览器中手动授予设备权限",
      requiresDevicePermission: true,
      requiresDeployOrPublishAuth: false,
      billingComparisonNote:
        "归属 AI Studio 网页会员权益；实时流式接口若改用开发者 API 将按 token/时长计费，严禁自动切换。",
      separatedFromPlatforms: ["developer_paid_api", "flow_credits"],
      inputs: ["实时交互目标草稿（绝不自动采集设备音视频）"],
      outputs: ["人工在网页完成后的记录摘要或交接笔记"],
      handoffPath:
        "仅在本地保存交互脚本草稿与 jobId/handoffRef -> 提示用户手动前往 /live 并由本人控制设备权限。",
      retestCondition: "仅在用户明确授予麦克风/摄像头/屏幕共享权限并完成真实桌面交互测试后复测。",
    },
    {
      manualAvailability: "blocked",
      agentAvailability: "blocked",
      blockedReason:
        billingBlockReason ??
        "默认安全阻断：未经用户明确设备授权，不启用麦克风、摄像头或屏幕共享（devicePermissions 默认 denied）。",
      verifiedAt: null,
      verificationOrigin: "not_run_online",
    },
  );

  // 4. Build 原型构建（部署/发布默认 blocked）
  const build = buildEntryMatrixItem(
    {
      entryId: "aistudio_build",
      title: "Build 原型构建",
      subtitle: "应用原型说明与预览草稿（部署与公开发布默认严格阻断）",
      accountCondition: "AI Studio Build 实验入口可用；部署/发布需要单独项目与计费授权",
      requiresDevicePermission: false,
      requiresDeployOrPublishAuth: true,
      billingComparisonNote:
        "原型浏览草稿属 AI Studio 网页范围；云端部署、外部域名或绑定 Cloud 计费项目属开发者付费风险，默认严格阻断。",
      separatedFromPlatforms: ["developer_paid_api", "flow_credits"],
      inputs: ["原型需求说明与界面草稿"],
      outputs: ["本地构建说明草稿 / 网页交接引用（不含自动部署）"],
      handoffPath:
        "保存构建需求草稿并关联 jobId/handoffRef -> 官方入口 /apps 由本人手动审阅；绝不自动部署或发布。",
      retestCondition: "核实 Build 原型沙箱隔离范围、目标项目计费边界并由本人明确授权部署后复测。",
    },
    {
      manualAvailability: isPaidRisk ? "blocked" : isFreeVerified ? "web_handoff" : "draft_only",
      agentAvailability: "blocked",
      blockedReason:
        billingBlockReason ??
        "默认安全阻断：未经明确授权，严禁自动部署、绑定付费项目或公开发布 Build 原型。",
      verifiedAt: null,
      verificationOrigin: isFreeVerified ? "web_handoff_only" : "not_run_online",
    },
  );

  // 5. Agents 实验（外部发布/付费 API 默认 blocked）
  const agents = buildEntryMatrixItem(
    {
      entryId: "aistudio_agents",
      title: "Agents 实验",
      subtitle: "多步骤实验提示词准备（外部发布与付费 API 默认严格阻断）",
      accountCondition: "AI Studio Agents 实验可见；外部发布与工具调用需独立安全审查与授权",
      requiresDevicePermission: false,
      requiresDeployOrPublishAuth: true,
      billingComparisonNote:
        "实验草稿留在本地；外部发布、Webhook 或付费 API 调用独立计费且绝不纳入普通网页会员默认权限。",
      separatedFromPlatforms: ["developer_paid_api", "flow_credits"],
      inputs: ["实验目标、边界约束与验收用例草稿"],
      outputs: ["本地实验说明草稿 / 网页交接引用（不含外部发布）"],
      handoffPath:
        "保存实验约束草稿并关联 jobId/handoffRef -> 官方入口 /agents 由本人手动评估；绝不自动外发或启用付费 API。",
      retestCondition: "核实 Agents 工具白名单、付费 API 隔离与外部发布授权边界后复测。",
    },
    {
      manualAvailability: isPaidRisk ? "blocked" : isFreeVerified ? "web_handoff" : "draft_only",
      agentAvailability: "blocked",
      blockedReason:
        billingBlockReason ??
        "默认安全阻断：未经明确授权，严禁自动外部发布 Agents、放宽工具权限或回退开发者付费 API。",
      verifiedAt: null,
      verificationOrigin: isFreeVerified ? "web_handoff_only" : "not_run_online",
    },
  );

  return [lyria, video, live, build, agents];
}

function parseAnalysisJson(raw: string | null): AiStudioVideoAnalysisPayload | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as AiStudioVideoAnalysisPayload;
    if (parsed && typeof parsed.summary === "string") {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

function mapRowToRecord(row: ExperimentRecordRow): AiStudioExperimentRecordView {
  return {
    recordId: row.record_id,
    projectId: row.project_id,
    entryId: row.entry_id,
    toolId: row.tool_id,
    jobId: row.job_id,
    handoffRef: row.handoff_ref,
    channelKind: row.channel_kind,
    executionOrigin: row.execution_origin,
    draftId: row.draft_id,
    promptText: row.prompt_text,
    sanitizedUrl: row.sanitized_url,
    mediaPath: row.media_path,
    mediaKind: row.media_kind,
    mimeType: row.mime_type,
    sizeBytes: row.size_bytes,
    sha256: row.sha256,
    playableVerified: row.playable_verified === 1,
    verificationSummary: row.verification_summary,
    analysis: parseAnalysisJson(row.analysis_json),
    autoDeviceEnabled: false,
    autoPaidEnabled: false,
    autoDeployOrPublish: false,
    linkOnlyIsDirectVerified: false,
    paidApiFallbackCount: 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function sanitizeVideoAnalysisPayload(
  raw: AiStudioVideoAnalysisPayload | Record<string, unknown>,
): AiStudioVideoAnalysisPayload {
  const obj = raw as Record<string, unknown>;
  const rawSummary = typeof obj.summary === "string" ? obj.summary : "";
  const summary = sanitizeMultilineText(rawSummary, 8000);
  if (!summary) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "视频结构化分析结果缺少有效的 summary 字段。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请提供包含非空 summary 的结构化分析 JSON。",
    });
  }

  let segments: AiStudioVideoAnalysisPayload["segments"];
  if (Array.isArray(obj.segments)) {
    segments = obj.segments.slice(0, 100).map((seg) => {
      const s = (seg && typeof seg === "object" ? seg : {}) as Record<string, unknown>;
      const startOk = typeof s.startMs === "number" && Number.isFinite(s.startMs) && s.startMs >= 0;
      const endOk =
        typeof s.endMs === "number" &&
        Number.isFinite(s.endMs) &&
        s.endMs >= 0 &&
        (!startOk || s.endMs >= (s.startMs as number));
      const bothOk = startOk && endOk;
      return {
        startMs: bothOk ? Math.round(s.startMs as number) : null,
        endMs: bothOk ? Math.round(s.endMs as number) : null,
        timestampStatus: bothOk && s.timestampStatus !== "unknown" ? "verified" : "unknown",
        label: sanitizeDisplayText(typeof s.label === "string" ? s.label : "片段", 160),
      };
    });
  }

  let tags: string[] | undefined;
  if (Array.isArray(obj.tags)) {
    tags = obj.tags
      .filter((t): t is string => typeof t === "string" && t.trim().length > 0)
      .slice(0, 20)
      .map((t) => sanitizeDisplayText(t, 40));
  }

  const sourceModel =
    typeof obj.sourceModel === "string" && obj.sourceModel.trim().length > 0
      ? sanitizeDisplayText(obj.sourceModel, 80)
      : undefined;

  const payload: AiStudioVideoAnalysisPayload = {
    summary,
    ...(segments ? { segments } : {}),
    ...(tags ? { tags } : {}),
    ...(sourceModel ? { sourceModel } : {}),
  };
  assertNoSensitiveLeakage(payload);
  return payload;
}

function readMediaBytesFromInput(input: {
  mediaPath?: string | null;
  mediaBase64?: string | null;
}): { bytes: Uint8Array; safeMediaPath: string | null } {
  if (input.mediaBase64 && input.mediaBase64.trim().length > 0) {
    const cleaned = input.mediaBase64.replace(/^data:[^;]+;base64,/i, "").trim();
    const buf = Buffer.from(cleaned, "base64");
    return {
      bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
      safeMediaPath: input.mediaPath ? path.basename(input.mediaPath) : null,
    };
  }
  if (input.mediaPath && input.mediaPath.trim().length > 0) {
    const resolved = path.resolve(input.mediaPath.trim());
    if (!fs.existsSync(resolved)) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "指定的媒体文件不存在，无法完成可试听/可预览校验。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请确认本机文件路径有效并重试。",
      });
    }
    const stat = fs.statSync(resolved);
    if (!stat.isFile()) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "指定的媒体路径不是有效文件。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请提供具体的 WAV / MP3 / MP4 / WebM 文件路径。",
      });
    }
    const buf = fs.readFileSync(resolved);
    // Keep only sanitized basename in persisted DB record to avoid leaking personal paths
    return {
      bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
      safeMediaPath: sanitizeDisplayText(path.basename(resolved), 160),
    };
  }
  throw new HubError({
    code: HUB_ERROR_CODES.INVALID_INPUT,
    message: "缺少待核验的媒体数据（需要 mediaPath 或 mediaBase64），严禁把单纯链接当成直连验收。",
    retryable: false,
    possibleCharge: false,
    nextAction: "请提供真实 WAV/MP3/MP4/WebM 媒体字节，或选择 web_handoff_draft 记录人工网页接手。",
  });
}

export class AiStudioExperimentsEngine {
  private readonly store: AiStudioStore;
  private readonly clock: () => Date;
  private controlledDirectEntries: Set<AiStudioExperimentEntryId>;

  constructor(
    store: AiStudioStore,
    options: {
      clock?: () => Date;
      controlledDirectEntries?: readonly AiStudioExperimentEntryId[];
    } = {},
  ) {
    this.store = store;
    this.clock = options.clock ?? (() => new Date());
    this.controlledDirectEntries = new Set(options.controlledDirectEntries ?? []);
    ensureAiStudioExperimentsSchema(this.store.getDatabase());
  }

  setControlledDirectEntries(entries: readonly AiStudioExperimentEntryId[]): void {
    this.controlledDirectEntries = new Set(entries);
  }

  getControlledDirectEntries(): AiStudioExperimentEntryId[] {
    return [...this.controlledDirectEntries];
  }

  private getDb(): DatabaseSync {
    const db = this.store.getDatabase();
    ensureAiStudioExperimentsSchema(db);
    return db;
  }

  buildSummary(
    projectId: string | null,
    overview: AiStudioOverviewDetail | null | undefined,
    limit = 15,
  ): AiStudioExperimentsSummary {
    const entries = evaluateAiStudioExperimentalMatrix(overview, {
      controlledDirectEntries: this.getControlledDirectEntries(),
      evaluatedAt: this.clock().toISOString(),
    });
    const recentRecords = projectId ? this.listRecords(projectId, { limit }) : [];
    const recordCount = projectId ? this.countRecords(projectId) : 0;
    return {
      entries,
      recentRecords,
      recordCount,
      safetyGates: { ...AI_STUDIO_EXPERIMENT_SAFETY_GATES },
      billingBoundaryLabels: { ...AI_STUDIO_BILLING_BOUNDARY_LABELS },
      evaluatedAt: this.clock().toISOString(),
    };
  }

  private countRecords(projectId: string): number {
    const safeProjectId = validateProjectId(projectId);
    const db = this.getDb();
    const row = db
      .prepare("SELECT COUNT(1) AS cnt FROM aistudio_experiment_records WHERE project_id = ?")
      .get(safeProjectId) as { cnt: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  listRecords(
    projectId: string,
    options: { entryId?: AiStudioExperimentEntryId; limit?: number } = {},
  ): AiStudioExperimentRecordView[] {
    const safeProjectId = validateProjectId(projectId);
    const db = this.getDb();
    const limit = Math.max(1, Math.min(options.limit ?? 30, 100));
    const rows = options.entryId
      ? (db
          .prepare(
            `SELECT * FROM aistudio_experiment_records
             WHERE project_id = ? AND entry_id = ?
             ORDER BY created_at DESC, record_id DESC
             LIMIT ?`,
          )
          .all(safeProjectId, options.entryId, limit) as unknown as ExperimentRecordRow[])
      : (db
          .prepare(
            `SELECT * FROM aistudio_experiment_records
             WHERE project_id = ?
             ORDER BY created_at DESC, record_id DESC
             LIMIT ?`,
          )
          .all(safeProjectId, limit) as unknown as ExperimentRecordRow[]);
    return rows.map(mapRowToRecord);
  }

  prepareEntry(
    projectId: string,
    overview: AiStudioOverviewDetail,
    input: PrepareExperimentEntryInput,
  ): PreparedExperimentOutcome {
    const safeProjectId = validateProjectId(projectId);
    if (!isAiStudioExperimentEntryId(input.entryId)) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "未知的 AI Studio 实验入口标识。",
        retryable: false,
        possibleCharge: false,
        nextAction: `请使用合法入口：${AI_STUDIO_EXPERIMENT_ENTRY_IDS.join(" / ")}。`,
      });
    }

    assertNoUnsafeExperimentFlags(input);

    const sanitizedPrompt = sanitizeDraftPrompt(input.promptText);
    const sanitizedUrl = getSanitizedExperimentUrl(input.entryId, input.targetUrl);
    const toolId = getExperimentToolId(input.entryId);
    const matrix = evaluateAiStudioExperimentalMatrix(overview, {
      controlledDirectEntries: this.getControlledDirectEntries(),
      evaluatedAt: this.clock().toISOString(),
    });
    const entry = matrix.find((e) => e.entryId === input.entryId)!;

    // Live / Build / Agents never allow direct automated execution
    if (
      input.mode === "direct_controlled" &&
      (entry.agentAvailability !== "direct" || entry.manualAvailability !== "direct")
    ) {
      throw new HubError({
        code: HUB_ERROR_CODES.READ_ONLY_BLOCKED,
        message: `${entry.title} 当前未通过直连核验（状态：${entry.manualAvailabilityLabel}），已拒绝直接提交。`,
        retryable: false,
        possibleCharge: false,
        nextAction: entry.handoffPath,
      });
    }

    const defaultTitleMap: Record<AiStudioExperimentEntryId, string> = {
      lyria_music: "Lyria 音乐创作草稿",
      aistudio_video_gen_understand: "AI Studio 视频与分析草稿",
      aistudio_live: "Live 实时交互脚本草稿",
      aistudio_build: "Build 原型构建说明草稿",
      aistudio_agents: "Agents 实验约束草稿",
    };

    const draft = this.store.saveDraft(safeProjectId, {
      draftId: input.draftId ?? undefined,
      toolId,
      title: input.title?.trim() || defaultTitleMap[input.entryId],
      targetModel:
        input.entryId === "lyria_music"
          ? "lyria"
          : input.entryId === "aistudio_video_gen_understand"
            ? "gemini-2.5-pro"
            : input.entryId === "aistudio_live"
              ? "gemini-live"
              : input.entryId === "aistudio_build"
                ? "aistudio-build"
                : "aistudio-agents",
      promptText: sanitizedPrompt,
      attachments: [],
    });

    const isDirect = input.mode === "direct_controlled";
    const isHandoff = input.mode === "web_handoff" || (!isDirect && entry.manualAvailability === "web_handoff");
    const channelKind: AiStudioExperimentChannelKind = isDirect
      ? "ai_studio_web_membership"
      : isHandoff
        ? "web_handoff"
        : "local_draft";
    const executionOrigin: AiStudioExperimentExecutionOrigin = isDirect
      ? "controlled_direct"
      : isHandoff
        ? "web_handoff"
        : "local_draft";
    const handoffRef =
      input.handoffRef?.trim() ||
      (isHandoff ? `exp-${crypto.randomBytes(6).toString("hex")}` : null);
    const jobId = input.jobId?.trim() || null;
    const recordId = `expr-${crypto.randomBytes(6).toString("hex")}`;
    const nowIso = this.clock().toISOString();

    const verificationSummary = isDirect
      ? `已准备受控直连任务（非付费核验 · 付费 API 回退 0 · 仍待真实媒体回读校验）。`
      : isHandoff
        ? `已保留本地草稿与任务引用${jobId ? `（${jobId}）` : ""}，请前往纯净入口 ${sanitizedUrl} 人工完成后导入结果（单纯链接不计为直连验收）。`
        : `已保存在本地草稿${entry.blockedReason ? `（受限原因：${entry.blockedReason}）` : ""}。`;

    const db = this.getDb();
    db.prepare(
      `INSERT INTO aistudio_experiment_records (
        record_id, project_id, entry_id, tool_id, job_id, handoff_ref,
        channel_kind, execution_origin, draft_id, prompt_text, sanitized_url,
        media_path, media_kind, mime_type, size_bytes, sha256,
        playable_verified, verification_summary, analysis_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      recordId,
      safeProjectId,
      input.entryId,
      toolId,
      jobId,
      handoffRef,
      channelKind,
      executionOrigin,
      draft.draftId,
      sanitizedPrompt,
      sanitizedUrl,
      null,
      isHandoff ? "web_handoff_draft" : "none",
      null,
      0,
      null,
      0,
      verificationSummary,
      null,
      nowIso,
      nowIso,
    );

    const row = db
      .prepare("SELECT * FROM aistudio_experiment_records WHERE record_id = ?")
      .get(recordId) as unknown as ExperimentRecordRow;
    const record = mapRowToRecord(row);
    const summary = this.buildSummary(safeProjectId, overview);
    assertNoSensitiveLeakage({ record, draft, entry });
    return { record, draft, entry, summary };
  }

  importResult(
    projectId: string,
    overview: AiStudioOverviewDetail,
    input: ImportExperimentResultInput,
  ): ImportedExperimentOutcome {
    const safeProjectId = validateProjectId(projectId);
    if (!isAiStudioExperimentEntryId(input.entryId)) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "未知的 AI Studio 实验入口标识。",
        retryable: false,
        possibleCharge: false,
        nextAction: `请使用合法入口：${AI_STUDIO_EXPERIMENT_ENTRY_IDS.join(" / ")}。`,
      });
    }

    assertNoUnsafeExperimentFlags(input);

    const toolId = getExperimentToolId(input.entryId);
    const sanitizedUrl = getSanitizedExperimentUrl(input.entryId, input.targetUrl);
    const matrix = evaluateAiStudioExperimentalMatrix(overview, {
      controlledDirectEntries: this.getControlledDirectEntries(),
      evaluatedAt: this.clock().toISOString(),
    });
    const entry = matrix.find((e) => e.entryId === input.entryId)!;

    let safeMediaPath: string | null = null;
    let mimeType: string | null = null;
    let sizeBytes = 0;
    let sha256: string | null = null;
    let playableVerified = false;
    let verificationSummary = "";
    let analysis: AiStudioVideoAnalysisPayload | null = null;
    let resolvedMediaKind: AiStudioExperimentMediaKind = input.mediaKind;
    let executionOrigin: AiStudioExperimentExecutionOrigin =
      input.executionOrigin ?? "manual_import";
    let channelKind: AiStudioExperimentChannelKind = "web_handoff";

    if (input.mediaKind === "audio_wav" || input.mediaKind === "audio_mp3") {
      if (input.entryId !== "lyria_music") {
        throw new HubError({
          code: HUB_ERROR_CODES.INVALID_INPUT,
          message: "音频试听校验仅适用于 Lyria 音乐创作入口。",
          retryable: false,
          possibleCharge: false,
          nextAction: "请选择 entryId=lyria_music 导入 WAV/MP3 音频。",
        });
      }
      const { bytes, safeMediaPath: mp } = readMediaBytesFromInput(input);
      const allowed: readonly ("wav" | "mp3")[] =
        input.mediaKind === "audio_wav" ? ["wav"] : ["mp3"];
      const check = inspectExperimentAudioBytes(bytes, {
        expectedSha256: input.expectedSha256,
        allowedFormats: allowed,
      });
      if (!check.ok) {
        throw new HubError({
          code: HUB_ERROR_CODES.INVALID_INPUT,
          message: `音乐文件校验未通过：${check.summary}`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请确认导入的是完整可播放的 WAV 或 MP3 音频文件。",
        });
      }
      safeMediaPath = mp;
      mimeType = check.mimeType;
      sizeBytes = check.sizeBytes;
      sha256 = check.sha256;
      playableVerified = true;
      verificationSummary = check.summary;
      channelKind =
        executionOrigin === "controlled_direct" ? "ai_studio_web_membership" : "web_handoff";
    } else if (input.mediaKind === "video_mp4" || input.mediaKind === "video_webm") {
      if (input.entryId !== "aistudio_video_gen_understand") {
        throw new HubError({
          code: HUB_ERROR_CODES.INVALID_INPUT,
          message: "视频容器预览校验仅适用于 AI Studio 视频生成与理解入口。",
          retryable: false,
          possibleCharge: false,
          nextAction: "请选择 entryId=aistudio_video_gen_understand 导入 MP4/WebM 视频。",
        });
      }
      const { bytes, safeMediaPath: mp } = readMediaBytesFromInput(input);
      const allowed: readonly ("mp4" | "webm")[] =
        input.mediaKind === "video_mp4" ? ["mp4"] : ["webm"];
      const check = inspectFlowVideoBytes(bytes, {
        expectedSha256: input.expectedSha256,
        allowedFormats: allowed,
      });
      if (!check.ok) {
        throw new HubError({
          code: HUB_ERROR_CODES.INVALID_INPUT,
          message: `视频文件预览校验未通过：${check.summary}`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请确认导入的是完整可打开的 MP4 或 WebM 视频文件（不接受截断或错误页）。",
        });
      }
      safeMediaPath = mp;
      mimeType = check.mimeType;
      sizeBytes = check.sizeBytes;
      sha256 = check.sha256;
      playableVerified = true;
      verificationSummary = `${check.summary}（渠道：AI Studio 网页，与 Flow Veo 严格隔离）`;
      channelKind =
        executionOrigin === "controlled_direct" ? "ai_studio_web_membership" : "web_handoff";
    } else if (input.mediaKind === "video_analysis") {
      if (input.entryId !== "aistudio_video_gen_understand") {
        throw new HubError({
          code: HUB_ERROR_CODES.INVALID_INPUT,
          message: "视频分析结构化导入仅适用于 AI Studio 视频生成与理解入口。",
          retryable: false,
          possibleCharge: false,
          nextAction: "请选择 entryId=aistudio_video_gen_understand。",
        });
      }
      if (!input.analysis) {
        throw new HubError({
          code: HUB_ERROR_CODES.INVALID_INPUT,
          message: "缺少结构化视频分析 JSON（analysis 字段）。",
          retryable: false,
          possibleCharge: false,
          nextAction: "请提供包含 summary 的结构化分析结果。",
        });
      }
      analysis = sanitizeVideoAnalysisPayload(input.analysis);
      mimeType = "application/json";
      const serialized = JSON.stringify(analysis);
      sizeBytes = Buffer.byteLength(serialized, "utf-8");
      sha256 = crypto.createHash("sha256").update(serialized, "utf-8").digest("hex");
      playableVerified = true;
      verificationSummary = `已导入结构化视频分析结果（${analysis.segments?.length ?? 0} 个分段 · SHA-256 ${sha256.slice(0, 12)} · 与 Flow Veo 隔离）。`;
      channelKind =
        executionOrigin === "controlled_direct" ? "ai_studio_web_membership" : "web_handoff";
    } else if (input.mediaKind === "web_handoff_draft") {
      const cleanedText = sanitizeMultilineText(input.resultText ?? "", 16000);
      if (!cleanedText) {
        throw new HubError({
          code: HUB_ERROR_CODES.INVALID_INPUT,
          message: "网页接手回导结果不能为空（单纯链接不计为结果或直连验收）。",
          retryable: false,
          possibleCharge: false,
          nextAction: "请粘贴网页完成的文本结果或改用媒体文件校验导入。",
        });
      }
      resolvedMediaKind = "web_handoff_draft";
      executionOrigin = "web_handoff";
      channelKind = "web_handoff";
      mimeType = "text/plain";
      sizeBytes = Buffer.byteLength(cleanedText, "utf-8");
      sha256 = crypto.createHash("sha256").update(cleanedText, "utf-8").digest("hex");
      playableVerified = false;
      analysis = { summary: cleanedText };
      verificationSummary = `已记录人工网页接手结果（来源：web_handoff · 未经直连核验 · SHA-256 ${sha256.slice(0, 12)}）。`;
    } else {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "不支持仅登记链接作为结果导入（linkOnlyIsDirectVerified 必须为 false）。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请选择 audio_wav/audio_mp3/video_mp4/video_webm/video_analysis 或 web_handoff_draft。",
      });
    }

    const promptText = input.promptText
      ? sanitizeDraftPrompt(input.promptText)
      : `${entry.title} 结果导入`;
    const recordId = `expr-${crypto.randomBytes(6).toString("hex")}`;
    const nowIso = this.clock().toISOString();

    const db = this.getDb();
    db.prepare(
      `INSERT INTO aistudio_experiment_records (
        record_id, project_id, entry_id, tool_id, job_id, handoff_ref,
        channel_kind, execution_origin, draft_id, prompt_text, sanitized_url,
        media_path, media_kind, mime_type, size_bytes, sha256,
        playable_verified, verification_summary, analysis_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      recordId,
      safeProjectId,
      input.entryId,
      toolId,
      input.jobId?.trim() || null,
      input.handoffRef?.trim() || null,
      channelKind,
      executionOrigin,
      input.draftId?.trim() || null,
      promptText,
      sanitizedUrl,
      safeMediaPath,
      resolvedMediaKind,
      mimeType,
      sizeBytes,
      sha256,
      playableVerified ? 1 : 0,
      verificationSummary,
      analysis ? JSON.stringify(analysis) : null,
      nowIso,
      nowIso,
    );

    const row = db
      .prepare("SELECT * FROM aistudio_experiment_records WHERE record_id = ?")
      .get(recordId) as unknown as ExperimentRecordRow;
    const record = mapRowToRecord(row);
    const summary = this.buildSummary(safeProjectId, overview);
    assertNoSensitiveLeakage({ record, entry });
    return { record, entry, summary };
  }
}
