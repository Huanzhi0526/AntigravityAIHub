import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  AI_STUDIO_SPEECH_MEMBER_MODE_LABELS,
  HUB_ERROR_CODES,
  HubError,
  sanitizeAccountAlias,
  sanitizeDisplayText,
  sanitizeMultilineText,
  validateProjectId,
  type AiStudioSpeechAudioFormat,
  type AiStudioSpeechFileValidityStatus,
  type AiStudioSpeechHumanListeningEvaluation,
  type AiStudioSpeechMemberMode,
  type AiStudioSpeechMemberRunView,
  type AiStudioSpeechMemberStatusView,
  type AiStudioSpeechMode,
  type AiStudioSpeechPlatformOrigin,
  type AiStudioSpeechRoleConfig,
  type AiStudioSpeechScriptLine,
  type AiStudioSpeechSpeakerInput,
  type SubmissionPhase,
  type SubmissionResourceState,
} from "../../shared/index.js";
import type { HubDatabase } from "../../storage/index.js";
import {
  SubmissionGuardLedger,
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
  encodeAttachmentChunks,
  type AttachmentChunkPayload,
  type PerUserIpcClient,
} from "./native-messaging-protocol.js";
import { assertNoSensitiveLeakage, sanitizeModelName } from "./sanitizer.js";
import {
  AI_STUDIO_SPEECH_DEFAULT_MODEL,
  AI_STUDIO_SPEECH_MODELS,
  inspectAudioContainer,
} from "./speech-studio.js";
import type { AiStudioStore } from "./store.js";

// ============================================================
// R24 (#72): AI Studio 单人旁白（single_narrator）及多人对白（multi_speaker）会员通道
//
// 核心不变量：
// 1. 生产默认严格调用 R20 `assertReadyForToolExecution`，受 R04 阻断（零假在线 TTS、零回环桥降级、零付费 API 回退）。
// 2. 严格保留台词顺序（lineOrderPreserved: true）及角色-音色-语气风格完整映射（speakerMappingIntegrity: true）。
// 3. 新一轮生成失败、取消、切号或容器损坏绝不覆盖已有成品音频与原台词草稿（版本化非破坏性落盘）。
// 4. 复用 R06 `SubmissionGuardLedger`：结果不明（outcome_unknown）仅允许查原任务对账，严禁盲目重投。
// 5. 诚实分层：(a) fileValidityStatus（容器/时长/SHA-256 自动化可验）与 (b) humanListeningEvaluation（默认 NOT_RUN，严禁自动化声称人工试听通过）。
// ============================================================

export const AI_STUDIO_SPEECH_MEMBER_TICKET_ID = "R24-issue-72" as const;
export const AI_STUDIO_SPEECH_PLATFORM_ORIGIN: AiStudioSpeechPlatformOrigin = "aistudio_web";

const ESTIMATED_CHARS_PER_SECOND = 4.5;
const initializedMemberSpeechDbs = new WeakSet<DatabaseSync>();

export const HUMAN_LISTENING_NOT_RUN_NOTE =
  "人工主观试听（自然度、角色区分度）尚未由真人执行；自动化容器校验通过不代表人工试听通过。";

export const HUMAN_LISTENING_NOT_RUN_DEFAULT: Readonly<AiStudioSpeechHumanListeningEvaluation> =
  Object.freeze({
    naturalness: "NOT_RUN",
    speakerDistinction: "NOT_RUN",
    humanAudited: false,
    note: HUMAN_LISTENING_NOT_RUN_NOTE,
  });

export interface SpeechMemberRoleInput extends AiStudioSpeechSpeakerInput {
  /** 角色语气 / 朗读风格（例如：沉稳叙事、明快活泼、温和播客） */
  readingStyle?: string;
}

export interface SpeechMemberOrderedScriptPlan {
  planHash: string;
  mode: AiStudioSpeechMemberMode;
  modeLabel: string;
  modelId: string;
  stylePrompt: string;
  scriptText: string;
  roles: AiStudioSpeechRoleConfig[];
  scriptLines: AiStudioSpeechScriptLine[];
  lineOrderPreserved: true;
  speakerMappingIntegrity: boolean;
  charCount: number;
  estimatedDurationMs: number;
  maxCharsPerRun: number;
  maxSpeakers: number;
  maxDurationSeconds: number;
  blockingReasons: string[];
}

export interface MemberAudioInspection {
  valid: boolean;
  fileValidityStatus: AiStudioSpeechFileValidityStatus;
  format: AiStudioSpeechAudioFormat | null;
  durationMs: number | null;
  sampleRate?: number;
  channels?: number;
  bitsPerSample?: number;
  bitrateKbps?: number;
  reason: string;
}

export interface SpeechMemberTransportRequest {
  runId: string;
  version: number;
  projectId: string;
  jobId: string;
  stepId: string;
  requestKey: string;
  mode: AiStudioSpeechMemberMode;
  modelId: string;
  accountAlias: string;
  boundTabId: string;
  remoteSessionRef: string;
  stylePrompt: string;
  scriptText: string;
  roles: AiStudioSpeechRoleConfig[];
  scriptLines: AiStudioSpeechScriptLine[];
  preferredFormat: AiStudioSpeechAudioFormat;
  abortSignal?: AbortSignal;
}

export interface SpeechMemberTransportResponse {
  status:
    | "succeeded"
    | "failed"
    | "cancelled"
    | "account_switched"
    | "outcome_unknown";
  accountAlias?: string;
  modelId?: string;
  remoteRef?: string | null;
  audioBytes?: Buffer;
  format?: AiStudioSpeechAudioFormat;
  durationMs?: number;
  errorCode?: string;
  errorReason?: string;
}

export interface SpeechMemberReconcileQueryResponse {
  remoteStatus: "saved" | "not_submitted" | "still_unknown" | "failed_before_submit";
  remoteRef?: string | null;
  accountAlias?: string;
  audioBytes?: Buffer;
  format?: AiStudioSpeechAudioFormat;
  durationMs?: number;
  reason?: string;
}

export interface SpeechMemberTransport {
  readonly transportKind: "native_messaging_ipc";
  synthesize(request: SpeechMemberTransportRequest): Promise<SpeechMemberTransportResponse>;
  reconcile?(params: {
    projectId: string;
    runId: string;
    jobId: string;
    stepId: string;
    requestKey: string;
    remoteRef: string | null;
  }): Promise<SpeechMemberReconcileQueryResponse>;
}

export interface SpeechMemberSynthesisInput {
  projectId: string;
  runId?: string;
  jobId?: string;
  stepId?: string;
  requestKey?: string;
  previousRunId?: string | null;
  mode?: AiStudioSpeechMode | AiStudioSpeechMemberMode;
  modelId?: string;
  expectedAccountAlias?: string;
  executionChannel?: string;
  stylePrompt?: string;
  scriptText: string;
  roles?: SpeechMemberRoleInput[];
  preferredFormat?: AiStudioSpeechAudioFormat;
  abortSignal?: AbortSignal;
  /** 仅用于测试校验防伪造门禁：任何试图传入 humanAudited: true 或非 NOT_RUN 的请求都会被硬性拒绝 */
  humanListeningEvaluation?: unknown;
}

export interface SpeechMemberDeps {
  store: AiStudioStore;
  memberConnector: AiStudioMemberConnector;
  /** 可选传入 HubDatabase（自动启用完整 SubmissionGuardLedger）；缺省时直接复用 R06 SQLite 事务函数 */
  db?: HubDatabase;
  submissionGuard?: SubmissionGuardLedger;
  transport?: SpeechMemberTransport | null;
  outputDir?: string;
  clock?: () => Date;
}

export interface SpeechMemberSynthesisOutcome {
  ok: boolean;
  deduplicated: boolean;
  reconcileRequired: boolean;
  run: AiStudioSpeechMemberRunView;
  preservedInput: {
    mode: AiStudioSpeechMemberMode;
    modelId: string;
    roles: AiStudioSpeechRoleConfig[];
    scriptLines: AiStudioSpeechScriptLine[];
    scriptText: string;
    stylePrompt: string;
  };
  preservedPreviousAudio: {
    preserved: boolean;
    previousRunId: string | null;
    previousFileName: string | null;
    previousAudioSha256: string | null;
  };
  paidApiFallbackCount: 0;
  thirdPartyVendorCalls: 0;
  loopbackBridgeFallbackCount: 0;
  error?: {
    code: string;
    message: string;
    retryable: boolean;
    possibleCharge: boolean;
    nextAction: string;
  };
}

export interface SpeechMemberReconcileResult {
  ok: boolean;
  remoteStatus: "saved" | "not_submitted" | "still_unknown" | "failed_before_submit";
  run: AiStudioSpeechMemberRunView | null;
  submissionPhase: SubmissionPhase;
  reconcileOnlyZeroRegeneration: true;
  message: string;
}

interface MemberSpeechRunRow {
  run_id: string;
  version: number;
  project_id: string;
  job_id: string;
  step_id: string;
  request_key: string;
  mode: AiStudioSpeechMemberMode;
  model_id: string;
  platform_origin: AiStudioSpeechPlatformOrigin;
  account_alias: string | null;
  roles_json: string;
  script_lines_json: string;
  script_text: string;
  style_prompt: string;
  line_order_preserved: number;
  speaker_mapping_integrity: number;
  status: AiStudioSpeechMemberRunView["status"];
  submission_phase: SubmissionPhase;
  resource_state: SubmissionResourceState;
  remote_ref: string | null;
  reconcile_required: number;
  previous_run_id: string | null;
  previous_audio_sha256: string | null;
  preserved_previous_audio: number;
  preserved_input: number;
  audio_path: string | null;
  file_name: string | null;
  format: AiStudioSpeechAudioFormat | null;
  duration_ms: number | null;
  size_bytes: number | null;
  sha256: string | null;
  file_validity_status: AiStudioSpeechFileValidityStatus;
  file_validity_reason: string;
  human_listening_json: string;
  error_code: string | null;
  error_reason: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * 幂等创建 R24 语音会员通道运行表（绝不修改 src/storage/migrations.ts）。
 */
export function ensureAiStudioSpeechMemberSchema(db: DatabaseSync): void {
  if (!initializedMemberSpeechDbs.has(db)) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS aistudio_speech_member_runs (
        run_id TEXT PRIMARY KEY,
        version INTEGER NOT NULL,
        project_id TEXT NOT NULL,
        job_id TEXT NOT NULL,
        step_id TEXT NOT NULL,
        request_key TEXT NOT NULL,
        mode TEXT NOT NULL,
        model_id TEXT NOT NULL,
        platform_origin TEXT NOT NULL DEFAULT 'aistudio_web',
        account_alias TEXT NULL,
        roles_json TEXT NOT NULL,
        script_lines_json TEXT NOT NULL,
        script_text TEXT NOT NULL,
        style_prompt TEXT NOT NULL DEFAULT '',
        line_order_preserved INTEGER NOT NULL DEFAULT 1,
        speaker_mapping_integrity INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL,
        submission_phase TEXT NOT NULL,
        resource_state TEXT NOT NULL DEFAULT 'none',
        remote_ref TEXT NULL,
        reconcile_required INTEGER NOT NULL DEFAULT 0,
        previous_run_id TEXT NULL,
        previous_audio_sha256 TEXT NULL,
        preserved_previous_audio INTEGER NOT NULL DEFAULT 1,
        preserved_input INTEGER NOT NULL DEFAULT 1,
        audio_path TEXT NULL,
        file_name TEXT NULL,
        format TEXT NULL,
        duration_ms INTEGER NULL,
        size_bytes INTEGER NULL,
        sha256 TEXT NULL,
        file_validity_status TEXT NOT NULL DEFAULT 'not_generated',
        file_validity_reason TEXT NOT NULL DEFAULT '',
        human_listening_json TEXT NOT NULL,
        error_code TEXT NULL,
        error_reason TEXT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_aistudio_speech_member_project
        ON aistudio_speech_member_runs (project_id, created_at DESC);

      CREATE INDEX IF NOT EXISTS idx_aistudio_speech_member_job
        ON aistudio_speech_member_runs (project_id, job_id, version DESC);

      CREATE INDEX IF NOT EXISTS idx_aistudio_speech_member_req
        ON aistudio_speech_member_runs (project_id, request_key);
    `);
    initializedMemberSpeechDbs.add(db);
  }
  ensureSubmissionGuardSchema(db);
}

/**
 * 归一化单人/多人模式：向后兼容 V21 的 `"single"`。
 */
export function normalizeSpeechMode(
  mode?: AiStudioSpeechMode | AiStudioSpeechMemberMode,
): AiStudioSpeechMemberMode {
  if (mode === "multi_speaker") {
    return "multi_speaker";
  }
  return "single_narrator";
}

export function createNotRunHumanListeningEvaluation(
  note?: string,
): AiStudioSpeechHumanListeningEvaluation {
  return {
    naturalness: "NOT_RUN",
    speakerDistinction: "NOT_RUN",
    humanAudited: false,
    note: note ? sanitizeDisplayText(note, 200) : HUMAN_LISTENING_NOT_RUN_NOTE,
  };
}

/**
 * 严禁自动化流程或未经真人试听的调用方声称人工试听已通过。
 */
export function assertHonestHumanListeningEvaluation(
  candidate: unknown,
): AiStudioSpeechHumanListeningEvaluation {
  if (candidate === undefined || candidate === null) {
    return createNotRunHumanListeningEvaluation();
  }
  if (typeof candidate !== "object" || Array.isArray(candidate)) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "humanListeningEvaluation 必须是结构化对象且未经真人试听须保持 NOT_RUN。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请移除伪造的人工试听结论，保持 naturalness/speakerDistinction 为 NOT_RUN。",
    });
  }
  const obj = candidate as Record<string, unknown>;
  if (
    obj.humanAudited === true ||
    (obj.naturalness !== undefined && obj.naturalness !== "NOT_RUN") ||
    (obj.speakerDistinction !== undefined && obj.speakerDistinction !== "NOT_RUN")
  ) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message:
        "严禁自动化测试或程序伪造人工试听结论：未经真人实际试听，naturalness 与 speakerDistinction 必须保持 NOT_RUN 且 humanAudited 必须为 false。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请仅报告自动化 fileValidityStatus，人工试听保持 NOT_RUN 等待真人单独记录。",
    });
  }
  return createNotRunHumanListeningEvaluation(
    typeof obj.note === "string" ? obj.note : undefined,
  );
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

function resolveModelSpec(modelId?: string | null) {
  const cleaned = (modelId ?? "").trim();
  if (cleaned && AI_STUDIO_SPEECH_MODELS[cleaned]) {
    return AI_STUDIO_SPEECH_MODELS[cleaned]!;
  }
  return AI_STUDIO_SPEECH_MODELS[AI_STUDIO_SPEECH_DEFAULT_MODEL]!;
}

/**
 * 解析并构建严格保留台词顺序（lineOrderPreserved: true）与角色-音色-语气风格完整映射的脚本计划。
 */
export function buildOrderedSpeechScript(params: {
  mode?: AiStudioSpeechMode | AiStudioSpeechMemberMode;
  modelId?: string;
  stylePrompt?: string;
  scriptText: string;
  roles?: readonly SpeechMemberRoleInput[];
}): SpeechMemberOrderedScriptPlan {
  const mode = normalizeSpeechMode(params.mode);
  const spec = resolveModelSpec(params.modelId);
  const stylePrompt = sanitizeDisplayText(params.stylePrompt ?? "", 2_000);
  const scriptText = sanitizeMultilineText(params.scriptText ?? "", 20_000);
  const rawLines = scriptText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  const rolesByKey = new Map<string, AiStudioSpeechRoleConfig>();
  const orderedRoles: AiStudioSpeechRoleConfig[] = [];
  const usedVoices = new Set<string>();

  const registerRole = (
    rawRoleName: string,
    requestedVoiceId?: string,
    requestedStyle?: string,
  ): AiStudioSpeechRoleConfig => {
    const roleName = sanitizeDisplayText(rawRoleName, 64) || "旁白";
    const key = roleName.toLowerCase();
    const existing = rolesByKey.get(key);
    if (existing) {
      return existing;
    }
    const voiceCandidate = (requestedVoiceId ?? "").trim();
    let resolvedVoice = voiceCandidate
      ? spec.availableVoices.find((v) => v.voiceId.toLowerCase() === voiceCandidate.toLowerCase())
      : undefined;
    if (!resolvedVoice) {
      resolvedVoice =
        spec.availableVoices.find((v) => !usedVoices.has(v.voiceId)) ??
        spec.availableVoices[orderedRoles.length % spec.availableVoices.length]!;
    }
    usedVoices.add(resolvedVoice.voiceId);
    const config: AiStudioSpeechRoleConfig = {
      roleId: normalizeRoleId(roleName),
      roleName,
      voiceId: resolvedVoice.voiceId,
      readingStyle: sanitizeDisplayText(requestedStyle ?? stylePrompt ?? "自然清晰", 160),
    };
    rolesByKey.set(key, config);
    orderedRoles.push(config);
    return config;
  };

  if (mode === "single_narrator") {
    const firstRole = params.roles?.[0];
    const narrator = registerRole(
      firstRole?.roleName || "旁白",
      firstRole?.voiceId,
      firstRole?.readingStyle ?? stylePrompt,
    );
    const scriptLines: AiStudioSpeechScriptLine[] = rawLines.map((line, index) => ({
      lineIndex: index,
      roleId: narrator.roleId,
      roleName: narrator.roleName,
      voiceId: narrator.voiceId,
      readingStyle: narrator.readingStyle,
      text: line,
      charCount: line.length,
    }));
    const charCount = scriptLines.reduce((sum, l) => sum + l.charCount, 0);
    const estimatedDurationMs = Math.round((charCount / ESTIMATED_CHARS_PER_SECOND) * 1000);
    const blockingReasons: string[] = [];
    if (scriptLines.length === 0) {
      blockingReasons.push("脚本正文为空，请输入旁白内容。");
    }
    if (charCount > spec.maxCharsPerRun) {
      blockingReasons.push(`输入字符数 ${charCount} 超过当前模型上限（${spec.maxCharsPerRun} 字符）。`);
    }
    if (estimatedDurationMs > spec.maxDurationSeconds * 1000) {
      blockingReasons.push(
        `预估时长 ${Math.ceil(estimatedDurationMs / 1000)} 秒超过当前模型上限（${spec.maxDurationSeconds} 秒）。`,
      );
    }
    const planHash = crypto
      .createHash("sha256")
      .update(
        JSON.stringify({
          mode,
          modelId: spec.modelId,
          stylePrompt,
          roles: orderedRoles,
          scriptLines,
        }),
        "utf8",
      )
      .digest("hex")
      .slice(0, 24);
    return {
      planHash,
      mode,
      modeLabel: AI_STUDIO_SPEECH_MEMBER_MODE_LABELS[mode],
      modelId: spec.modelId,
      stylePrompt,
      scriptText,
      roles: orderedRoles,
      scriptLines,
      lineOrderPreserved: true,
      speakerMappingIntegrity: scriptLines.every(
        (l) => Boolean(l.roleId && l.voiceId && l.roleName),
      ),
      charCount,
      estimatedDurationMs,
      maxCharsPerRun: spec.maxCharsPerRun,
      maxSpeakers: spec.maxSpeakers,
      maxDurationSeconds: spec.maxDurationSeconds,
      blockingReasons,
    };
  }

  // multi_speaker mode: pre-register declared roles in order
  for (const r of params.roles ?? []) {
    if (!r.roleName || !r.roleName.trim()) continue;
    registerRole(r.roleName, r.voiceId, r.readingStyle);
  }

  const scriptLines: AiStudioSpeechScriptLine[] = [];
  for (let idx = 0; idx < rawLines.length; idx += 1) {
    const line = rawLines[idx]!;
    const match = line.match(/^([^:：\n]{1,24})[:：]\s*(.+)$/);
    if (match) {
      const role = registerRole(match[1]!.trim());
      const spokenText = match[2]!.trim();
      scriptLines.push({
        lineIndex: idx,
        roleId: role.roleId,
        roleName: role.roleName,
        voiceId: role.voiceId,
        readingStyle: role.readingStyle,
        text: spokenText,
        charCount: spokenText.length,
      });
    } else {
      const fallbackRole = orderedRoles[0] ?? registerRole("旁白");
      scriptLines.push({
        lineIndex: idx,
        roleId: fallbackRole.roleId,
        roleName: fallbackRole.roleName,
        voiceId: fallbackRole.voiceId,
        readingStyle: fallbackRole.readingStyle,
        text: line,
        charCount: line.length,
      });
    }
  }

  const charCount = scriptLines.reduce((sum, l) => sum + l.charCount, 0);
  const estimatedDurationMs = Math.round((charCount / ESTIMATED_CHARS_PER_SECOND) * 1000);
  const blockingReasons: string[] = [];
  if (scriptLines.length === 0) {
    blockingReasons.push("多人对白脚本为空，请按「角色名：台词」逐行输入。");
  }
  if (orderedRoles.length < 2) {
    blockingReasons.push("多人对白模式至少需要 2 个不同角色。");
  }
  if (orderedRoles.length > spec.maxSpeakers) {
    blockingReasons.push(`当前角色数 ${orderedRoles.length} 超过模型 ${spec.modelId} 上限（最多 ${spec.maxSpeakers} 个角色）。`);
  }
  const distinctVoices = new Set(orderedRoles.map((r) => r.voiceId));
  if (orderedRoles.length >= 2 && distinctVoices.size < 2) {
    blockingReasons.push("多人对白模式请为不同角色分配不同音色。");
  }
  if (charCount > spec.maxCharsPerRun) {
    blockingReasons.push(`输入字符数 ${charCount} 超过当前模型上限（${spec.maxCharsPerRun} 字符）。`);
  }
  if (estimatedDurationMs > spec.maxDurationSeconds * 1000) {
    blockingReasons.push(
      `预估时长 ${Math.ceil(estimatedDurationMs / 1000)} 秒超过当前模型上限（${spec.maxDurationSeconds} 秒）。`,
    );
  }

  const roleSet = new Set(orderedRoles.map((r) => r.roleId));
  const speakerMappingIntegrity =
    orderedRoles.length >= 2 &&
    scriptLines.every(
      (l) => roleSet.has(l.roleId) && Boolean(l.voiceId) && typeof l.readingStyle === "string",
    );

  const planHash = crypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        mode,
        modelId: spec.modelId,
        stylePrompt,
        roles: orderedRoles,
        scriptLines,
      }),
      "utf8",
    )
    .digest("hex")
    .slice(0, 24);

  return {
    planHash,
    mode,
    modeLabel: AI_STUDIO_SPEECH_MEMBER_MODE_LABELS[mode],
    modelId: spec.modelId,
    stylePrompt,
    scriptText,
    roles: orderedRoles,
    scriptLines,
    lineOrderPreserved: true,
    speakerMappingIntegrity,
    charCount,
    estimatedDurationMs,
    maxCharsPerRun: spec.maxCharsPerRun,
    maxSpeakers: spec.maxSpeakers,
    maxDurationSeconds: spec.maxDurationSeconds,
    blockingReasons,
  };
}

// MPEG-1 Layer III bitrate table (kbps), index 1..14
const MPEG1_L3_BITRATES = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
const MPEG1_SAMPLE_RATES = [44100, 48000, 32000, 0];

/**
 * 加强版容器与帧完整性校验（WAV / MP3 / OGG）。
 * 拒绝截断头部、空 ID3、无有效 MPEG 帧同步或段表越界的 OGG 文件。
 */
export function inspectMemberAudioContainer(bytes: Buffer): MemberAudioInspection {
  if (!Buffer.isBuffer(bytes) || bytes.length < 16) {
    return {
      valid: false,
      fileValidityStatus: "invalid",
      format: null,
      durationMs: null,
      reason: "音频字节为空或过短，无法构成有效容器。",
    };
  }

  // WAV: reuse existing strict RIFF/WAVE PCM chunk validator
  if (
    bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    bytes.subarray(8, 12).toString("ascii") === "WAVE"
  ) {
    const wavCheck = inspectAudioContainer(bytes);
    return {
      valid: wavCheck.playable,
      fileValidityStatus: wavCheck.playable ? "valid" : "invalid",
      format: wavCheck.format,
      durationMs: wavCheck.durationMs,
      sampleRate: wavCheck.sampleRate,
      channels: wavCheck.channels,
      bitsPerSample: wavCheck.bitsPerSample,
      reason: wavCheck.reason,
    };
  }

  // MP3: ID3v2 header (optional) followed by valid MPEG audio frame header
  let mpegOffset = 0;
  const hasId3 =
    bytes.length >= 10 &&
    bytes[0] === 0x49 &&
    bytes[1] === 0x44 &&
    bytes[2] === 0x33 &&
    bytes[3]! <= 4;
  if (hasId3) {
    const id3Size =
      ((bytes[6]! & 0x7f) << 21) |
      ((bytes[7]! & 0x7f) << 14) |
      ((bytes[8]! & 0x7f) << 7) |
      (bytes[9]! & 0x7f);
    mpegOffset = 10 + id3Size;
    if (mpegOffset + 4 > bytes.length) {
      return {
        valid: false,
        fileValidityStatus: "invalid",
        format: "mp3",
        durationMs: null,
        reason: "MP3 仅含 ID3 标签头而无有效音频帧负载。",
      };
    }
  }

  if (mpegOffset + 4 <= bytes.length && bytes[mpegOffset] === 0xff) {
    const b1 = bytes[mpegOffset + 1]!;
    const b2 = bytes[mpegOffset + 2]!;
    const syncValid = (b1 & 0xe0) === 0xe0;
    const versionBits = (b1 >> 3) & 0x03;
    const layerBits = (b1 >> 1) & 0x03;
    const bitrateIdx = (b2 >> 4) & 0x0f;
    const sampleRateIdx = (b2 >> 2) & 0x03;
    if (
      syncValid &&
      versionBits !== 0x01 &&
      layerBits !== 0x00 &&
      bitrateIdx !== 0x00 &&
      bitrateIdx !== 0x0f &&
      sampleRateIdx !== 0x03
    ) {
      const bitrateKbps =
        versionBits === 0x03 && layerBits === 0x01 ? MPEG1_L3_BITRATES[bitrateIdx]! : 128;
      const sampleRate =
        versionBits === 0x03 ? MPEG1_SAMPLE_RATES[sampleRateIdx]! : 24000;
      const payloadBytes = bytes.length - mpegOffset;
      if (payloadBytes < 64) {
        return {
          valid: false,
          fileValidityStatus: "invalid",
          format: "mp3",
          durationMs: null,
          reason: "MP3 音频帧负载过短（文件可能已截断）。",
        };
      }
      const durationMs = Math.max(20, Math.round((payloadBytes * 8) / bitrateKbps));
      return {
        valid: true,
        fileValidityStatus: "valid",
        format: "mp3",
        durationMs,
        sampleRate,
        bitrateKbps,
        reason: `MP3 帧完整性校验通过（${bitrateKbps}kbps · ${sampleRate}Hz · ${durationMs}ms）。`,
      };
    }
  }

  // OGG: strict page header & segment table verification
  if (bytes.length >= 28 && bytes.subarray(0, 4).toString("ascii") === "OggS") {
    const version = bytes[4]!;
    const segmentCount = bytes[26]!;
    if (version !== 0) {
      return {
        valid: false,
        fileValidityStatus: "invalid",
        format: "ogg",
        durationMs: null,
        reason: `不支持的 OGG 容器版本（version=${version}）。`,
      };
    }
    const headerLength = 27 + segmentCount;
    if (headerLength > bytes.length) {
      return {
        valid: false,
        fileValidityStatus: "invalid",
        format: "ogg",
        durationMs: null,
        reason: "OGG 页段表不完整（文件已截断）。",
      };
    }
    let pageBodyBytes = 0;
    for (let i = 0; i < segmentCount; i += 1) {
      pageBodyBytes += bytes[27 + i]!;
    }
    if (pageBodyBytes <= 0 || headerLength + pageBodyBytes > bytes.length) {
      return {
        valid: false,
        fileValidityStatus: "invalid",
        format: "ogg",
        durationMs: null,
        reason: "OGG 页面载荷长度与段表声明不符（文件已截断或为空）。",
      };
    }
    const durationMs = Math.max(20, Math.round((bytes.length / 12_000) * 1000));
    return {
      valid: true,
      fileValidityStatus: "valid",
      format: "ogg",
      durationMs,
      reason: `OGG 页面与段表完整性校验通过（${bytes.length} B · 预估 ${durationMs}ms）。`,
    };
  }

  return {
    valid: false,
    fileValidityStatus: "invalid",
    format: null,
    durationMs: null,
    reason: "未识别为有效的 WAV / MP3 / OGG 音频容器（已拒绝覆盖旧成品）。",
  };
}

/**
 * 基于真实 R20 `PerUserIpcClient`（Windows Named Pipe / Unix Socket，零 TCP/HTTP）构建语音传输通道。
 * 通过 `attachment_chunk` 分块传输请求清单并校验重组回传音频与 SHA-256。
 */
export function createNamedPipeSpeechTransport(
  ipcClient: PerUserIpcClient,
  options?: { chunkSizeBytes?: number },
): SpeechMemberTransport {
  if (ipcClient.isTcpOrHttp !== false) {
    throw new Error("R24 语音会员通道严禁使用 TCP 或 HTTP 协议。");
  }
  const chunkSizeBytes = options?.chunkSizeBytes ?? 64 * 1024;
  return {
    transportKind: "native_messaging_ipc",
    async synthesize(request: SpeechMemberTransportRequest): Promise<SpeechMemberTransportResponse> {
      if (request.abortSignal?.aborted) {
        return {
          status: "cancelled",
          errorCode: "CANCELLED",
          errorReason: "语音合成在发送前已取消（未发起远端提交）。",
        };
      }

      const manifestBuffer = Buffer.from(
        JSON.stringify({
          operation: "speech_synthesize",
          runId: request.runId,
          version: request.version,
          projectId: request.projectId,
          jobId: request.jobId,
          stepId: request.stepId,
          requestKey: request.requestKey,
          mode: request.mode,
          modelId: request.modelId,
          accountAlias: request.accountAlias,
          boundTabId: request.boundTabId,
          remoteSessionRef: request.remoteSessionRef,
          stylePrompt: request.stylePrompt,
          scriptText: request.scriptText,
          roles: request.roles,
          scriptLines: request.scriptLines,
          preferredFormat: request.preferredFormat,
        }),
        "utf-8",
      );

      const transferId = `sp_req_${request.runId}`;
      const { chunks, totalChunks } = encodeAttachmentChunks({
        transferId,
        fileName: `${request.runId}-manifest.json`,
        mimeType: "application/json",
        bytes: manifestBuffer,
        chunkSizeBytes,
      });
      let finalAckPayload: Record<string, unknown> = {};

      for (let idx = 0; idx < totalChunks; idx += 1) {
        if (request.abortSignal?.aborted) {
          return {
            status: "cancelled",
            errorCode: "CANCELLED",
            errorReason: "语音合成请求在分块发送过程中取消。",
          };
        }
        const reply = await ipcClient.sendRequest(
          "attachment_chunk",
          chunks[idx]! as unknown as Record<string, unknown>,
        );
        if (reply.type === "error") {
          const code = String(reply.payload.code ?? "NM_REMOTE_ERROR");
          const msg = sanitizeDisplayText(String(reply.payload.message ?? "远端语音通道返回错误"), 240);
          if (code === "OUTCOME_UNKNOWN" || code === "NM_IPC_TIMEOUT") {
            return {
              status: "outcome_unknown",
              errorCode: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
              errorReason: msg,
            };
          }
          if (code === "ACCOUNT_SWITCHED" || code === "ACCOUNT_MISMATCH") {
            return {
              status: "account_switched",
              accountAlias: typeof reply.payload.accountAlias === "string"
                ? sanitizeAccountAlias(reply.payload.accountAlias)
                : undefined,
              errorCode: HUB_ERROR_CODES.ACCOUNT_MISMATCH,
              errorReason: msg,
            };
          }
          if (code === "CANCELLED") {
            return { status: "cancelled", errorCode: code, errorReason: msg };
          }
          return { status: "failed", errorCode: code, errorReason: msg };
        }
        finalAckPayload = reply.payload;
      }

      const statusRaw = String(finalAckPayload.status ?? "outcome_unknown");
      if (statusRaw === "account_switched") {
        return {
          status: "account_switched",
          accountAlias: typeof finalAckPayload.accountAlias === "string"
            ? sanitizeAccountAlias(finalAckPayload.accountAlias)
            : undefined,
          errorCode: HUB_ERROR_CODES.ACCOUNT_MISMATCH,
          errorReason: sanitizeDisplayText(
            String(finalAckPayload.errorReason ?? "远端检测到账号切换，已拒绝落盘。"),
            240,
          ),
        };
      }
      if (statusRaw === "cancelled") {
        return {
          status: "cancelled",
          errorCode: "CANCELLED",
          errorReason: sanitizeDisplayText(
            String(finalAckPayload.errorReason ?? "远端语音合成已取消。"),
            240,
          ),
        };
      }
      if (statusRaw === "outcome_unknown") {
        return {
          status: "outcome_unknown",
          remoteRef: typeof finalAckPayload.remoteRef === "string" ? finalAckPayload.remoteRef : null,
          errorCode: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
          errorReason: sanitizeDisplayText(
            String(finalAckPayload.errorReason ?? "远端未确认提交结果，进入只查原任务对账状态。"),
            240,
          ),
        };
      }
      if (statusRaw === "failed") {
        return {
          status: "failed",
          errorCode: sanitizeDisplayText(String(finalAckPayload.errorCode ?? "SPEECH_FAILED"), 64),
          errorReason: sanitizeDisplayText(
            String(finalAckPayload.errorReason ?? "远端语音合成失败。"),
            240,
          ),
        };
      }

      // Reassemble returned audio chunks with SHA-256 verification
      let audioBytes: Buffer | undefined;
      if (Array.isArray(finalAckPayload.audioChunks) && finalAckPayload.audioChunks.length > 0) {
        const assembler = new AttachmentChunkAssembler();
        for (const rawChunk of finalAckPayload.audioChunks) {
          const assembled = assembler.acceptChunk(rawChunk as AttachmentChunkPayload);
          if (assembled.complete && assembled.assembled) {
            audioBytes = assembled.assembled.bytes;
          }
        }
      } else if (typeof finalAckPayload.audioBase64 === "string" && finalAckPayload.audioBase64.length > 0) {
        const decoded = Buffer.from(finalAckPayload.audioBase64, "base64");
        if (typeof finalAckPayload.audioSha256 === "string") {
          const actualSha = crypto.createHash("sha256").update(decoded).digest("hex");
          if (actualSha !== finalAckPayload.audioSha256) {
            return {
              status: "failed",
              errorCode: HUB_ERROR_CODES.HANDOFF_VALIDATION_FAILED,
              errorReason: "回传音频 SHA-256 校验失败，已拒绝写入。",
            };
          }
        }
        audioBytes = decoded;
      }

      return {
        status: "succeeded",
        accountAlias: typeof finalAckPayload.accountAlias === "string"
          ? sanitizeAccountAlias(finalAckPayload.accountAlias)
          : request.accountAlias,
        modelId: typeof finalAckPayload.modelId === "string"
          ? (sanitizeModelName(finalAckPayload.modelId) ?? request.modelId)
          : request.modelId,
        remoteRef: typeof finalAckPayload.remoteRef === "string" ? finalAckPayload.remoteRef : null,
        audioBytes,
        format: finalAckPayload.format as AiStudioSpeechAudioFormat | undefined,
        durationMs: typeof finalAckPayload.durationMs === "number"
          ? finalAckPayload.durationMs
          : undefined,
      };
    },
  };
}

function safeParseJson<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function rowToMemberRunView(row: MemberSpeechRunRow): AiStudioSpeechMemberRunView {
  const parsedHuman = safeParseJson<Partial<AiStudioSpeechHumanListeningEvaluation>>(
    row.human_listening_json,
    {},
  );
  // 永远保证读取出来的自动化记录诚实反映 NOT_RUN（绝不信任异常篡改的布尔值）
  const humanListeningEvaluation: AiStudioSpeechHumanListeningEvaluation =
    createNotRunHumanListeningEvaluation(parsedHuman.note);

  return {
    runId: row.run_id,
    version: row.version,
    projectId: row.project_id,
    jobId: row.job_id,
    stepId: row.step_id,
    requestKey: row.request_key,
    mode: row.mode,
    modeLabel: AI_STUDIO_SPEECH_MEMBER_MODE_LABELS[row.mode] ?? row.mode,
    modelId: row.model_id,
    platformOrigin: "aistudio_web",
    accountAlias: row.account_alias,
    roles: safeParseJson<AiStudioSpeechRoleConfig[]>(row.roles_json, []),
    scriptLines: safeParseJson<AiStudioSpeechScriptLine[]>(row.script_lines_json, []),
    scriptText: row.script_text,
    stylePrompt: row.style_prompt,
    lineOrderPreserved: row.line_order_preserved === 1,
    speakerMappingIntegrity: row.speaker_mapping_integrity === 1,
    status: row.status,
    submissionPhase: row.submission_phase,
    resourceState: row.resource_state,
    remoteRef: row.remote_ref,
    reconcileRequired: row.reconcile_required === 1,
    previousRunId: row.previous_run_id,
    previousAudioSha256: row.previous_audio_sha256,
    preservedPreviousAudio: row.preserved_previous_audio === 1,
    preservedInput: row.preserved_input === 1,
    audioPath: row.audio_path,
    fileName: row.file_name,
    format: row.format,
    durationMs: row.duration_ms,
    sizeBytes: row.size_bytes,
    sha256: row.sha256,
    fileValidityStatus: row.file_validity_status,
    fileValidityReason: row.file_validity_reason,
    humanListeningEvaluation,
    errorCode: row.error_code,
    errorReason: row.error_reason,
    paidApiFallbackCount: 0,
    thirdPartyVendorCalls: 0,
    loopbackBridgeFallbackCount: 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function resolveDefaultOutputDir(store: AiStudioStore): string {
  return store.dbPath === ":memory:"
    ? path.join(os.tmpdir(), `ai-hub-speech-member-mem-${process.pid}`)
    : path.join(path.dirname(store.dbPath), "speech-member-outputs");
}

function writeFileAtomically(targetPath: string, data: Buffer): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${targetPath}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  fs.writeFileSync(tmpPath, data);
  fs.renameSync(tmpPath, targetPath);
}

function runInImmediateTx<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const out = fn();
    db.exec("COMMIT");
    return out;
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Ignore rollback error if transaction already closed
    }
    throw err;
  }
}

function upsertMemberSpeechRun(
  conn: DatabaseSync,
  view: AiStudioSpeechMemberRunView,
): AiStudioSpeechMemberRunView {
  ensureAiStudioSpeechMemberSchema(conn);
  conn
    .prepare(
      `INSERT INTO aistudio_speech_member_runs (
        run_id, version, project_id, job_id, step_id, request_key, mode, model_id,
        platform_origin, account_alias, roles_json, script_lines_json, script_text, style_prompt,
        line_order_preserved, speaker_mapping_integrity, status, submission_phase, resource_state,
        remote_ref, reconcile_required, previous_run_id, previous_audio_sha256,
        preserved_previous_audio, preserved_input, audio_path, file_name, format,
        duration_ms, size_bytes, sha256, file_validity_status, file_validity_reason,
        human_listening_json, error_code, error_reason, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(run_id) DO UPDATE SET
        status = excluded.status,
        submission_phase = excluded.submission_phase,
        resource_state = excluded.resource_state,
        remote_ref = COALESCE(excluded.remote_ref, aistudio_speech_member_runs.remote_ref),
        reconcile_required = excluded.reconcile_required,
        audio_path = COALESCE(excluded.audio_path, aistudio_speech_member_runs.audio_path),
        file_name = COALESCE(excluded.file_name, aistudio_speech_member_runs.file_name),
        format = COALESCE(excluded.format, aistudio_speech_member_runs.format),
        duration_ms = COALESCE(excluded.duration_ms, aistudio_speech_member_runs.duration_ms),
        size_bytes = COALESCE(excluded.size_bytes, aistudio_speech_member_runs.size_bytes),
        sha256 = COALESCE(excluded.sha256, aistudio_speech_member_runs.sha256),
        file_validity_status = excluded.file_validity_status,
        file_validity_reason = excluded.file_validity_reason,
        human_listening_json = excluded.human_listening_json,
        error_code = excluded.error_code,
        error_reason = excluded.error_reason,
        updated_at = excluded.updated_at`,
    )
    .run(
      view.runId,
      view.version,
      view.projectId,
      view.jobId,
      view.stepId,
      view.requestKey,
      view.mode,
      view.modelId,
      "aistudio_web",
      view.accountAlias,
      JSON.stringify(view.roles),
      JSON.stringify(view.scriptLines),
      view.scriptText,
      view.stylePrompt,
      view.lineOrderPreserved ? 1 : 0,
      view.speakerMappingIntegrity ? 1 : 0,
      view.status,
      view.submissionPhase,
      view.resourceState,
      view.remoteRef,
      view.reconcileRequired ? 1 : 0,
      view.previousRunId,
      view.previousAudioSha256,
      view.preservedPreviousAudio ? 1 : 0,
      view.preservedInput ? 1 : 0,
      view.audioPath,
      view.fileName,
      view.format,
      view.durationMs,
      view.sizeBytes,
      view.sha256,
      view.fileValidityStatus,
      view.fileValidityReason,
      JSON.stringify(createNotRunHumanListeningEvaluation(view.humanListeningEvaluation.note)),
      view.errorCode,
      view.errorReason,
      view.createdAt,
      view.updatedAt,
    );
  const row = conn
    .prepare("SELECT * FROM aistudio_speech_member_runs WHERE run_id = ?")
    .get(view.runId) as unknown as MemberSpeechRunRow;
  return rowToMemberRunView(row);
}

export function listMemberSpeechRuns(
  db: DatabaseSync,
  projectId: string,
  limit = 20,
): AiStudioSpeechMemberRunView[] {
  ensureAiStudioSpeechMemberSchema(db);
  validateProjectId(projectId);
  const safeLimit = Math.max(1, Math.min(100, Math.round(limit)));
  const rows = db
    .prepare(
      `SELECT * FROM aistudio_speech_member_runs
       WHERE project_id = ?
       ORDER BY created_at DESC, version DESC
       LIMIT ?`,
    )
    .all(projectId, safeLimit) as unknown as MemberSpeechRunRow[];
  return rows.map(rowToMemberRunView);
}

export function getMemberSpeechRun(
  db: DatabaseSync,
  projectId: string,
  runId: string,
): AiStudioSpeechMemberRunView | null {
  ensureAiStudioSpeechMemberSchema(db);
  validateProjectId(projectId);
  const row = db
    .prepare("SELECT * FROM aistudio_speech_member_runs WHERE project_id = ? AND run_id = ?")
    .get(projectId, runId) as unknown as MemberSpeechRunRow | undefined;
  return row ? rowToMemberRunView(row) : null;
}

export function resolveMemberAudioFilePath(
  outputRootDir: string,
  run: Pick<AiStudioSpeechMemberRunView, "projectId" | "fileName">,
): string | null {
  if (!run.fileName) return null;
  const baseName = path.basename(run.fileName);
  return path.join(outputRootDir, validateProjectId(run.projectId), baseName);
}

/**
 * 读取 R24 语音会员通道状态（含 R04/R20 门禁、双维度诚实状态与 R06 对账守卫）。
 */
export function getSpeechMemberChannelStatus(options: {
  projectId: string | null;
  store: AiStudioStore;
  memberConnector: AiStudioMemberConnector;
  clock?: () => Date;
}): AiStudioSpeechMemberStatusView {
  const clock = options.clock ?? (() => new Date());
  const connStatus = options.memberConnector.getStatus(options.projectId);
  const recentRuns = options.projectId
    ? listMemberSpeechRuns(options.store.getDatabase(), options.projectId, 10)
    : [];
  const latestRun = recentRuns[0] ?? null;

  const status: AiStudioSpeechMemberStatusView = {
    ticketId: AI_STUDIO_SPEECH_MEMBER_TICKET_ID,
    projectId: options.projectId,
    platformOrigin: AI_STUDIO_SPEECH_PLATFORM_ORIGIN,
    supportedModes: ["single_narrator", "multi_speaker"],
    memberGateState: connStatus.state,
    memberGateStateLabel:
      AI_STUDIO_MEMBER_STATE_LABELS[connStatus.state] ?? connStatus.stateLabel,
    productionUnlocked: connStatus.productionUnlocked,
    r04Verdict: connStatus.r04Verdict,
    blockingReasons: [...connStatus.r04BlockingReasons],
    nonDestructiveVersionedSaving: true,
    reconcileOnlyOnUnknownOutcome: true,
    paidApiFallbackCount: 0,
    thirdPartyVendorCalls: 0,
    loopbackBridgeFallbackCount: 0,
    defaultFileValidityStatus: latestRun?.fileValidityStatus ?? "not_generated",
    humanListeningEvaluation: createNotRunHumanListeningEvaluation(),
    latestRun,
    recentRuns,
    updatedAt: latestRun?.updatedAt ?? clock().toISOString(),
  };
  assertNoSensitiveLeakage(status);
  return status;
}

/**
 * R24 (#72) & R31 (#79) 核心复用入口：受控会员通道单人旁白 / 多人对白语音合成。
 * - 生产默认严格受 R04/R20 阻塞（零假在线 TTS、零回环桥降级、零付费 API 回退）。
 * - 隔离 Native Messaging IPC 下完成容器校验、时长、SHA-256、非破坏性版本化落盘与 R06 防重对账守卫。
 * - 严格分离 fileValidityStatus 与 humanListeningEvaluation（默认 NOT_RUN）。
 */
export async function runControlledMemberSpeechSynthesis(
  input: SpeechMemberSynthesisInput,
  deps: SpeechMemberDeps,
): Promise<SpeechMemberSynthesisOutcome> {
  const clock = deps.clock ?? (() => new Date());
  const nowIso = clock().toISOString();
  const projectId = validateProjectId(input.projectId);
  const storeDb = deps.store.getDatabase();
  ensureAiStudioSpeechMemberSchema(storeDb);

  // 0. 严禁伪造人工试听通过
  const honestHumanEval = assertHonestHumanListeningEvaluation(input.humanListeningEvaluation);

  // 1. 构建并校验保序脚本与角色-音色-语气风格映射
  const plan = buildOrderedSpeechScript({
    mode: input.mode,
    modelId: input.modelId,
    stylePrompt: input.stylePrompt,
    scriptText: input.scriptText,
    roles: input.roles,
  });

  const jobId = input.jobId?.trim() || `job_speech_m_${crypto.randomBytes(5).toString("hex")}`;
  const stepId = input.stepId?.trim() || "step_speech_synth";
  const runId = input.runId?.trim() || `spm_${crypto.randomBytes(6).toString("hex")}`;
  const requestKey =
    input.requestKey?.trim() || `rk_${projectId}_${jobId}_${stepId}_${plan.planHash.slice(0, 12)}`;
  const outputRootDir = deps.outputDir ?? resolveDefaultOutputDir(deps.store);

  const preservedInput = {
    mode: plan.mode,
    modelId: plan.modelId,
    roles: plan.roles,
    scriptLines: plan.scriptLines,
    scriptText: plan.scriptText,
    stylePrompt: plan.stylePrompt,
  };

  // 查找同任务或显式指定的上一版已核验音频（确保失败/取消/切号绝不覆盖）
  const previousRow = input.previousRunId
    ? (storeDb
        .prepare("SELECT * FROM aistudio_speech_member_runs WHERE project_id = ? AND run_id = ?")
        .get(projectId, input.previousRunId) as unknown as MemberSpeechRunRow | undefined)
    : (storeDb
        .prepare(
          `SELECT * FROM aistudio_speech_member_runs
           WHERE project_id = ? AND job_id = ? AND file_validity_status = 'valid' AND sha256 IS NOT NULL
           ORDER BY version DESC, created_at DESC
           LIMIT 1`,
        )
        .get(projectId, jobId) as unknown as MemberSpeechRunRow | undefined);

  const maxVersionRow = storeDb
    .prepare(
      `SELECT COALESCE(MAX(version), 0) AS max_ver
       FROM aistudio_speech_member_runs
       WHERE project_id = ? AND job_id = ?`,
    )
    .get(projectId, jobId) as { max_ver: number };
  const nextVersion = (maxVersionRow?.max_ver ?? 0) + 1;

  const preservedPreviousAudio = {
    preserved: true,
    previousRunId: previousRow?.run_id ?? null,
    previousFileName: previousRow?.file_name ?? null,
    previousAudioSha256: previousRow?.sha256 ?? null,
  };

  const makeView = (
    overrides: Partial<AiStudioSpeechMemberRunView>,
  ): AiStudioSpeechMemberRunView => ({
    runId,
    version: nextVersion,
    projectId,
    jobId,
    stepId,
    requestKey,
    mode: plan.mode,
    modeLabel: plan.modeLabel,
    modelId: plan.modelId,
    platformOrigin: "aistudio_web",
    accountAlias: null,
    roles: plan.roles,
    scriptLines: plan.scriptLines,
    scriptText: plan.scriptText,
    stylePrompt: plan.stylePrompt,
    lineOrderPreserved: plan.lineOrderPreserved,
    speakerMappingIntegrity: plan.speakerMappingIntegrity,
    status: "failed",
    submissionPhase: "unsubmitted",
    resourceState: "none",
    remoteRef: null,
    reconcileRequired: false,
    previousRunId: previousRow?.run_id ?? null,
    previousAudioSha256: previousRow?.sha256 ?? null,
    preservedPreviousAudio: true,
    preservedInput: true,
    audioPath: null,
    fileName: null,
    format: null,
    durationMs: null,
    sizeBytes: null,
    sha256: null,
    fileValidityStatus: "not_generated",
    fileValidityReason: "尚未生成音频文件。",
    humanListeningEvaluation: honestHumanEval,
    errorCode: null,
    errorReason: null,
    paidApiFallbackCount: 0,
    thirdPartyVendorCalls: 0,
    loopbackBridgeFallbackCount: 0,
    createdAt: nowIso,
    updatedAt: clock().toISOString(),
    ...overrides,
  });

  // 2. R20 会员通道门禁复查（生产默认严格受 R04 阻塞）
  const readiness = deps.memberConnector.assertReadyForToolExecution({
    projectId,
    toolId: "speech",
    requiredModel: plan.modelId,
    expectedAccountAlias: input.expectedAccountAlias,
    executionChannel: input.executionChannel,
  });

  if (!readiness.allowed || !readiness.binding) {
    const isAccountSwitch = readiness.state === "paused_account_switched";
    const status: AiStudioSpeechMemberRunView["status"] =
      readiness.state === "r04_blocked"
        ? "blocked_r04"
        : isAccountSwitch
          ? "account_switched"
          : "failed";
    const blockedRun = upsertMemberSpeechRun(
      storeDb,
      makeView({
        status,
        submissionPhase: "unsubmitted",
        errorCode: String(readiness.code ?? HUB_ERROR_CODES.AUTO_RUN_UNAVAILABLE),
        errorReason: readiness.reason,
        fileValidityStatus: "not_generated",
        fileValidityReason: "未通过 R20/R04 会员通道门禁，未发起任何在线生成。",
      }),
    );
    return {
      ok: false,
      deduplicated: false,
      reconcileRequired: false,
      run: blockedRun,
      preservedInput,
      preservedPreviousAudio,
      paidApiFallbackCount: 0,
      thirdPartyVendorCalls: 0,
      loopbackBridgeFallbackCount: 0,
      error: {
        code: String(readiness.code ?? HUB_ERROR_CODES.AUTO_RUN_UNAVAILABLE),
        message: readiness.reason,
        retryable: false,
        possibleCharge: false,
        nextAction:
          "已完整保留原台词草稿与已有成品音频；生产环境需等待 R04 解除阻塞与 R20 会话核验，严禁回退回环测试桥或开发者付费 API。",
      },
    };
  }

  // 3. 脚本/角色/限额校验
  if (plan.blockingReasons.length > 0) {
    const failedRun = upsertMemberSpeechRun(
      storeDb,
      makeView({
        accountAlias: readiness.binding.accountAlias,
        status: "failed",
        submissionPhase: "unsubmitted",
        errorCode: HUB_ERROR_CODES.INVALID_INPUT,
        errorReason: plan.blockingReasons[0]!,
        fileValidityStatus: "not_generated",
        fileValidityReason: plan.blockingReasons[0]!,
      }),
    );
    return {
      ok: false,
      deduplicated: false,
      reconcileRequired: false,
      run: failedRun,
      preservedInput,
      preservedPreviousAudio,
      paidApiFallbackCount: 0,
      thirdPartyVendorCalls: 0,
      loopbackBridgeFallbackCount: 0,
      error: {
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: plan.blockingReasons[0]!,
        retryable: false,
        possibleCharge: false,
        nextAction: "已保留原台词草稿与已有成品音频；请按提示调整角色或脚本后重试。",
      },
    };
  }

  // 4. 发送前取消检查（未提交）
  if (input.abortSignal?.aborted) {
    const cancelledRun = upsertMemberSpeechRun(
      storeDb,
      makeView({
        accountAlias: readiness.binding.accountAlias,
        status: "cancelled",
        submissionPhase: "unsubmitted",
        errorCode: "CANCELLED",
        errorReason: "已在提交前取消本次语音生成，原台词草稿与已有成品音频均完整保留。",
        fileValidityStatus: "not_generated",
        fileValidityReason: "生成已取消（未发起提交）。",
      }),
    );
    return {
      ok: false,
      deduplicated: false,
      reconcileRequired: false,
      run: cancelledRun,
      preservedInput,
      preservedPreviousAudio,
      paidApiFallbackCount: 0,
      thirdPartyVendorCalls: 0,
      loopbackBridgeFallbackCount: 0,
      error: {
        code: "CANCELLED",
        message: cancelledRun.errorReason!,
        retryable: true,
        possibleCharge: false,
        nextAction: "原台词与已有成品音频均未被覆盖，可直接重新发起。",
      },
    };
  }

  // 5. R06 提交防重锁与 outcome_unknown 只查原任务不重投门禁
  const guardConn = deps.db ? deps.db.getConnection() : storeDb;
  ensureSubmissionGuardSchema(guardConn);

  const hasExistingLifecycle = Boolean(
    guardConn
      .prepare("SELECT 1 FROM submission_lifecycle_records WHERE job_id = ? AND step_id = ? LIMIT 1")
      .get(jobId, stepId),
  );
  const retryCheck = hasExistingLifecycle
    ? checkUnsubmittedRetryEligibility(guardConn, jobId, stepId)
    : null;
  if (
    retryCheck &&
    (retryCheck.phase === "outcome_unknown" ||
      retryCheck.phase === "accepted" ||
      retryCheck.phase === "pending_settlement" ||
      retryCheck.phase === "saved")
  ) {
    // 若存在既有记录且处于非 unsubmitted 状态，硬性通过 R06 assertEligibleForUnsubmittedRetry 拦截！
    try {
      assertEligibleForUnsubmittedRetry(guardConn, jobId, stepId);
    } catch (err) {
      const existingStepRun = storeDb
        .prepare(
          `SELECT * FROM aistudio_speech_member_runs
           WHERE project_id = ? AND job_id = ? AND step_id = ?
           ORDER BY version DESC, created_at DESC
           LIMIT 1`,
        )
        .get(projectId, jobId, stepId) as unknown as MemberSpeechRunRow | undefined;

      const blockedMsg =
        err instanceof Error
          ? err.message
          : "原语音任务状态未明或已完成，禁止盲目重投，请先对账查原记录。";
      const runView = existingStepRun
        ? rowToMemberRunView(existingStepRun)
        : upsertMemberSpeechRun(
            storeDb,
            makeView({
              accountAlias: readiness.binding.accountAlias,
              status: "outcome_unknown",
              submissionPhase: retryCheck.phase,
              reconcileRequired: true,
              errorCode: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
              errorReason: blockedMsg,
            }),
          );
      return {
        ok: false,
        deduplicated: false,
        reconcileRequired: retryCheck.phase !== "saved",
        run: runView,
        preservedInput,
        preservedPreviousAudio,
        paidApiFallbackCount: 0,
        thirdPartyVendorCalls: 0,
        loopbackBridgeFallbackCount: 0,
        error: {
          code: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
          message: blockedMsg,
          retryable: false,
          possibleCharge: retryCheck.phase !== "saved",
          nextAction:
            retryCheck.phase === "saved"
              ? "原语音产物已核验保存；如需使用请直接读取原文件（零重新生成）。"
              : "请先调用 reconcileMemberSpeechRun 核对原任务结果，仅在证实为 unsubmitted 后才允许重试。",
        },
      };
    }
  }

  // 原子幂等锁（防双击/Agent 重复发送）
  const payloadFingerprint = crypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        jobId,
        stepId,
        planHash: plan.planHash,
        accountAlias: readiness.binding.accountAlias,
      }),
      "utf8",
    )
    .digest("hex");

  const lockResult = deps.submissionGuard
    ? deps.submissionGuard.acquireOrDeduplicateSubmission({
        projectId,
        requestKey,
        payloadFingerprint,
        jobId,
        createdAt: nowIso,
      })
    : runInImmediateTx(guardConn, () =>
        acquireOrDeduplicateSubmissionInTx(guardConn, {
          projectId,
          requestKey,
          payloadFingerprint,
          jobId,
          createdAt: nowIso,
        }),
      );

  if (lockResult.deduplicated) {
    const existingRow = storeDb
      .prepare(
        `SELECT * FROM aistudio_speech_member_runs
         WHERE project_id = ? AND request_key = ?
         ORDER BY version DESC, created_at DESC
         LIMIT 1`,
      )
      .get(projectId, requestKey) as unknown as MemberSpeechRunRow | undefined;
    if (existingRow) {
      const existingView = rowToMemberRunView(existingRow);
      return {
        ok: existingView.status === "succeeded",
        deduplicated: true,
        reconcileRequired: existingView.reconcileRequired,
        run: existingView,
        preservedInput,
        preservedPreviousAudio,
        paidApiFallbackCount: 0,
        thirdPartyVendorCalls: 0,
        loopbackBridgeFallbackCount: 0,
      };
    }
  }

  // 6. 检查是否接入隔离 Native Messaging IPC 传输
  if (!deps.transport) {
    const msg = "未接入隔离 Native Messaging 语音传输通道；严禁假装合成成功或回退付费 API / 回环测试桥。";
    const run = upsertMemberSpeechRun(
      storeDb,
      makeView({
        accountAlias: readiness.binding.accountAlias,
        status: "failed",
        submissionPhase: "unsubmitted",
        errorCode: HUB_ERROR_CODES.AUTO_RUN_UNAVAILABLE,
        errorReason: msg,
        fileValidityStatus: "not_generated",
        fileValidityReason: msg,
      }),
    );
    return {
      ok: false,
      deduplicated: false,
      reconcileRequired: false,
      run,
      preservedInput,
      preservedPreviousAudio,
      paidApiFallbackCount: 0,
      thirdPartyVendorCalls: 0,
      loopbackBridgeFallbackCount: 0,
      error: {
        code: HUB_ERROR_CODES.AUTO_RUN_UNAVAILABLE,
        message: msg,
        retryable: false,
        possibleCharge: false,
        nextAction: "请先完成受管 Native Messaging 通道准备；已有成品音频与台词草稿已完整保留。",
      },
    };
  }

  // 7. 持久化提交前固化（unsubmitted）并在真正发出前立即切到 outcome_unknown
  const commitPre = () => {
    recordPreSubmitCommitmentInTx(guardConn, {
      jobId,
      stepId,
      attemptId: runId,
      projectId,
      requestKey,
      platform: "aistudio",
      submissionPhase: "unsubmitted",
      resourceState: "none",
      evidenceSummary: `R24 提交前固化（mode=${plan.mode}, model=${plan.modelId}, lines=${plan.scriptLines.length}）。`,
      updatedAt: nowIso,
    });
    transitionSubmissionLifecycleInTx(guardConn, {
      jobId,
      stepId,
      attemptId: runId,
      submissionPhase: "outcome_unknown",
      evidenceSummary: "正在通过 R20 Native Messaging IPC 提交语音生成；结果未明前仅允许对账查原任务。",
      updatedAt: nowIso,
    });
  };
  if (deps.db) {
    deps.db.runInTransaction(() => commitPre());
  } else {
    runInImmediateTx(guardConn, commitPre);
  }

  const transitionPhase = (
    phase: SubmissionPhase,
    evidenceSummary: string,
    remoteRef?: string | null,
  ) => {
    const runTx = () =>
      transitionSubmissionLifecycleInTx(guardConn, {
        jobId,
        stepId,
        attemptId: runId,
        submissionPhase: phase,
        remoteRef: remoteRef ?? null,
        evidenceSummary,
        updatedAt: clock().toISOString(),
      });
    if (deps.db) {
      deps.db.runInTransaction(() => runTx());
    } else {
      runInImmediateTx(guardConn, runTx);
    }
  };

  // 先落盘 outcome_unknown 运行记录，确保崩溃/断线后可追溯原任务
  upsertMemberSpeechRun(
    storeDb,
    makeView({
      accountAlias: readiness.binding.accountAlias,
      status: "outcome_unknown",
      submissionPhase: "outcome_unknown",
      reconcileRequired: true,
      fileValidityStatus: "not_generated",
      fileValidityReason: "已发起受控 IPC 提交，等待返回结果或对账确认。",
    }),
  );

  // 8. 调用隔离 Native Messaging 传输通道
  let response: SpeechMemberTransportResponse;
  try {
    response = await deps.transport.synthesize({
      runId,
      version: nextVersion,
      projectId,
      jobId,
      stepId,
      requestKey,
      mode: plan.mode,
      modelId: plan.modelId,
      accountAlias: readiness.binding.accountAlias,
      boundTabId: readiness.binding.boundTabId,
      remoteSessionRef: readiness.binding.remoteSessionRef,
      stylePrompt: plan.stylePrompt,
      scriptText: plan.scriptText,
      roles: plan.roles,
      scriptLines: plan.scriptLines,
      preferredFormat: input.preferredFormat ?? "wav",
      abortSignal: input.abortSignal,
    });
  } catch (err) {
    const errMsg = sanitizeDisplayText(
      err instanceof Error ? err.message : "语音 IPC 传输异常，提交结果不明。",
      240,
    );
    const isAbort =
      input.abortSignal?.aborted ||
      (err instanceof Error && err.name === "AbortError");
    // 断线/异常/发出后取消一律保持 outcome_unknown（仅允许查原任务，严禁重投）
    transitionPhase("outcome_unknown", `IPC 传输中断或结果不明：${errMsg}`);
    const unknownRun = upsertMemberSpeechRun(
      storeDb,
      makeView({
        accountAlias: readiness.binding.accountAlias,
        status: isAbort ? "cancelled" : "outcome_unknown",
        submissionPhase: "outcome_unknown",
        reconcileRequired: true,
        errorCode: isAbort ? "CANCELLED_AFTER_DISPATCH" : HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
        errorReason: errMsg,
        fileValidityStatus: "not_generated",
        fileValidityReason: "提交结果不明，已保留原台词草稿与已有成品音频（严禁盲目重投）。",
      }),
    );
    return {
      ok: false,
      deduplicated: false,
      reconcileRequired: true,
      run: unknownRun,
      preservedInput,
      preservedPreviousAudio,
      paidApiFallbackCount: 0,
      thirdPartyVendorCalls: 0,
      loopbackBridgeFallbackCount: 0,
      error: {
        code: unknownRun.errorCode!,
        message: errMsg,
        retryable: false,
        possibleCharge: true,
        nextAction: "请先调用 reconcileMemberSpeechRun 查原任务结果；原音频与台词草稿未被覆盖。",
      },
    };
  }

  // 9. 处理取消、切号、失败与结果不明（均严禁覆盖上一版成品与原台词）
  if (
    response.status === "account_switched" ||
    (response.accountAlias &&
      sanitizeAccountAlias(response.accountAlias) !== readiness.binding.accountAlias)
  ) {
    const observedAlias = response.accountAlias
      ? sanitizeAccountAlias(response.accountAlias)
      : "未知账号";
    const msg = `检测到账号从 ${readiness.binding.accountAlias} 切换为 ${observedAlias}，已拒绝保存返回结果并保留原台词与已有成品音频。`;
    transitionPhase("outcome_unknown", msg, response.remoteRef);
    const switchedRun = upsertMemberSpeechRun(
      storeDb,
      makeView({
        accountAlias: observedAlias,
        status: "account_switched",
        submissionPhase: "outcome_unknown",
        remoteRef: response.remoteRef ?? null,
        reconcileRequired: true,
        errorCode: HUB_ERROR_CODES.ACCOUNT_MISMATCH,
        errorReason: msg,
        fileValidityStatus: "not_generated",
        fileValidityReason: "因账号切换已拒绝覆盖旧成品音频。",
      }),
    );
    return {
      ok: false,
      deduplicated: false,
      reconcileRequired: true,
      run: switchedRun,
      preservedInput,
      preservedPreviousAudio,
      paidApiFallbackCount: 0,
      thirdPartyVendorCalls: 0,
      loopbackBridgeFallbackCount: 0,
      error: {
        code: HUB_ERROR_CODES.ACCOUNT_MISMATCH,
        message: msg,
        retryable: false,
        possibleCharge: true,
        nextAction: "请切回原绑定账号并先对账核实原任务，绝不会覆盖已有成品音频。",
      },
    };
  }

  if (response.status === "cancelled") {
    const msg = response.errorReason ?? "语音合成已取消，原台词草稿与已有成品音频均完整保留。";
    transitionPhase("unsubmitted", `已确认取消且未产出新成品：${msg}`, response.remoteRef);
    const cancelledRun = upsertMemberSpeechRun(
      storeDb,
      makeView({
        accountAlias: readiness.binding.accountAlias,
        status: "cancelled",
        submissionPhase: "unsubmitted",
        remoteRef: response.remoteRef ?? null,
        reconcileRequired: false,
        errorCode: response.errorCode ?? "CANCELLED",
        errorReason: msg,
        fileValidityStatus: "not_generated",
        fileValidityReason: "已取消，未覆盖已有成品音频。",
      }),
    );
    return {
      ok: false,
      deduplicated: false,
      reconcileRequired: false,
      run: cancelledRun,
      preservedInput,
      preservedPreviousAudio,
      paidApiFallbackCount: 0,
      thirdPartyVendorCalls: 0,
      loopbackBridgeFallbackCount: 0,
      error: {
        code: cancelledRun.errorCode!,
        message: msg,
        retryable: true,
        possibleCharge: false,
        nextAction: "原台词与已有成品音频均完整保留，可按需重新发起。",
      },
    };
  }

  if (response.status === "outcome_unknown") {
    const msg =
      response.errorReason ??
      "远端返回结果不明，进入只查原任务对账模式（严禁盲目重投，原音频与草稿均保留）。";
    transitionPhase("outcome_unknown", msg, response.remoteRef);
    const unknownRun = upsertMemberSpeechRun(
      storeDb,
      makeView({
        accountAlias: readiness.binding.accountAlias,
        status: "outcome_unknown",
        submissionPhase: "outcome_unknown",
        remoteRef: response.remoteRef ?? null,
        reconcileRequired: true,
        errorCode: response.errorCode ?? HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
        errorReason: msg,
        fileValidityStatus: "not_generated",
        fileValidityReason: "结果未明，等待查原任务对账。",
      }),
    );
    return {
      ok: false,
      deduplicated: false,
      reconcileRequired: true,
      run: unknownRun,
      preservedInput,
      preservedPreviousAudio,
      paidApiFallbackCount: 0,
      thirdPartyVendorCalls: 0,
      loopbackBridgeFallbackCount: 0,
      error: {
        code: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
        message: msg,
        retryable: false,
        possibleCharge: true,
        nextAction: "请调用 reconcileMemberSpeechRun 核对原任务，严禁重复提交。",
      },
    };
  }

  if (response.status === "failed") {
    const msg = response.errorReason ?? "语音合成失败，已完整保留原台词草稿与已有成品音频。";
    transitionPhase("unsubmitted", `已证实未生成新音频：${msg}`, response.remoteRef);
    const failedRun = upsertMemberSpeechRun(
      storeDb,
      makeView({
        accountAlias: readiness.binding.accountAlias,
        status: "failed",
        submissionPhase: "unsubmitted",
        remoteRef: response.remoteRef ?? null,
        reconcileRequired: false,
        errorCode: response.errorCode ?? HUB_ERROR_CODES.INTERNAL_ERROR,
        errorReason: msg,
        fileValidityStatus: "not_generated",
        fileValidityReason: "生成失败，未覆盖已有成品音频。",
      }),
    );
    return {
      ok: false,
      deduplicated: false,
      reconcileRequired: false,
      run: failedRun,
      preservedInput,
      preservedPreviousAudio,
      paidApiFallbackCount: 0,
      thirdPartyVendorCalls: 0,
      loopbackBridgeFallbackCount: 0,
      error: {
        code: failedRun.errorCode!,
        message: msg,
        retryable: true,
        possibleCharge: false,
        nextAction: "原台词与已有成品音频均未被覆盖，请排查原因后重试。",
      },
    };
  }

  // 10. 真实容器完整性校验（WAV / MP3 / OGG）+ 非破坏性版本化原子落盘
  const audioBytes = response.audioBytes;
  if (!audioBytes || audioBytes.length === 0) {
    const msg = "远端返回成功状态但缺少音频字节，已拒绝落盘并保留原成品。";
    transitionPhase("outcome_unknown", msg, response.remoteRef);
    const invalidRun = upsertMemberSpeechRun(
      storeDb,
      makeView({
        accountAlias: readiness.binding.accountAlias,
        status: "failed",
        submissionPhase: "outcome_unknown",
        remoteRef: response.remoteRef ?? null,
        reconcileRequired: true,
        errorCode: HUB_ERROR_CODES.HANDOFF_VALIDATION_FAILED,
        errorReason: msg,
        fileValidityStatus: "invalid",
        fileValidityReason: msg,
      }),
    );
    return {
      ok: false,
      deduplicated: false,
      reconcileRequired: true,
      run: invalidRun,
      preservedInput,
      preservedPreviousAudio,
      paidApiFallbackCount: 0,
      thirdPartyVendorCalls: 0,
      loopbackBridgeFallbackCount: 0,
      error: {
        code: HUB_ERROR_CODES.HANDOFF_VALIDATION_FAILED,
        message: msg,
        retryable: false,
        possibleCharge: true,
        nextAction: "请先对账核实原任务产物；已有成品音频与台词草稿未被覆盖。",
      },
    };
  }

  const inspection = inspectMemberAudioContainer(audioBytes);
  if (!inspection.valid || !inspection.format) {
    const msg = `音频容器校验失败：${inspection.reason}`;
    transitionPhase("outcome_unknown", msg, response.remoteRef);
    const invalidRun = upsertMemberSpeechRun(
      storeDb,
      makeView({
        accountAlias: readiness.binding.accountAlias,
        status: "failed",
        submissionPhase: "outcome_unknown",
        remoteRef: response.remoteRef ?? null,
        reconcileRequired: true,
        sizeBytes: audioBytes.length,
        errorCode: HUB_ERROR_CODES.HANDOFF_VALIDATION_FAILED,
        errorReason: msg,
        fileValidityStatus: "invalid",
        fileValidityReason: inspection.reason,
      }),
    );
    return {
      ok: false,
      deduplicated: false,
      reconcileRequired: true,
      run: invalidRun,
      preservedInput,
      preservedPreviousAudio,
      paidApiFallbackCount: 0,
      thirdPartyVendorCalls: 0,
      loopbackBridgeFallbackCount: 0,
      error: {
        code: HUB_ERROR_CODES.HANDOFF_VALIDATION_FAILED,
        message: msg,
        retryable: false,
        possibleCharge: true,
        nextAction: "已拒绝写入损坏音频并保留上一版成品与原台词；请先查原任务补取。",
      },
    };
  }

  const sha256 = crypto.createHash("sha256").update(audioBytes).digest("hex");
  const fileName = `${runId}-v${nextVersion}.${inspection.format}`;
  const relativeAudioPath = `speech-member-outputs/${projectId}/${fileName}`;
  const targetPath = path.join(outputRootDir, projectId, fileName);
  // 版本化新文件名写入，绝不覆盖上一版成品文件
  writeFileAtomically(targetPath, audioBytes);

  const actualModelId = response.modelId
    ? (sanitizeModelName(response.modelId) ?? plan.modelId)
    : plan.modelId;
  const durationMs = inspection.durationMs ?? response.durationMs ?? null;
  transitionPhase(
    "saved",
    `R24 音频已通过容器校验并版本化保存（${fileName}, format=${inspection.format}, sha256=${sha256.slice(0, 12)}）。`,
    response.remoteRef,
  );

  const savedRun = upsertMemberSpeechRun(
    storeDb,
    makeView({
      accountAlias: readiness.binding.accountAlias,
      modelId: actualModelId,
      status: "succeeded",
      submissionPhase: "saved",
      remoteRef: response.remoteRef ?? null,
      reconcileRequired: false,
      audioPath: relativeAudioPath,
      fileName,
      format: inspection.format,
      durationMs,
      sizeBytes: audioBytes.length,
      sha256,
      fileValidityStatus: "valid",
      fileValidityReason: inspection.reason,
      humanListeningEvaluation: createNotRunHumanListeningEvaluation(),
      errorCode: null,
      errorReason: null,
    }),
  );

  assertNoSensitiveLeakage({ run: savedRun, preservedInput, preservedPreviousAudio });
  return {
    ok: true,
    deduplicated: false,
    reconcileRequired: false,
    run: savedRun,
    preservedInput,
    preservedPreviousAudio,
    paidApiFallbackCount: 0,
    thirdPartyVendorCalls: 0,
    loopbackBridgeFallbackCount: 0,
  };
}

/**
 * 对结果未明（outcome_unknown）的原语音任务执行只读对账，绝不盲目重投。
 */
export async function reconcileMemberSpeechRun(
  params: { projectId: string; runId: string },
  deps: SpeechMemberDeps,
): Promise<SpeechMemberReconcileResult> {
  const clock = deps.clock ?? (() => new Date());
  const projectId = validateProjectId(params.projectId);
  const storeDb = deps.store.getDatabase();
  const guardConn = deps.db ? deps.db.getConnection() : storeDb;
  ensureAiStudioSpeechMemberSchema(storeDb);
  ensureSubmissionGuardSchema(guardConn);

  const existing = getMemberSpeechRun(storeDb, projectId, params.runId);
  if (!existing) {
    return {
      ok: false,
      remoteStatus: "still_unknown",
      run: null,
      submissionPhase: "outcome_unknown",
      reconcileOnlyZeroRegeneration: true,
      message: `未找到语音任务记录（runId=${params.runId}），拒绝重投。`,
    };
  }

  if (existing.submissionPhase === "saved" && existing.fileValidityStatus === "valid") {
    return {
      ok: true,
      remoteStatus: "saved",
      run: existing,
      submissionPhase: "saved",
      reconcileOnlyZeroRegeneration: true,
      message: "原语音产物已核验保存（零重新生成，直接复用已有文件）。",
    };
  }

  if (!deps.transport?.reconcile) {
    return {
      ok: false,
      remoteStatus: "still_unknown",
      run: existing,
      submissionPhase: existing.submissionPhase,
      reconcileOnlyZeroRegeneration: true,
      message: "当前传输通道未提供只读对账接口，保持 outcome_unknown（绝不盲目重投）。",
    };
  }

  const query = await deps.transport.reconcile({
    projectId,
    runId: existing.runId,
    jobId: existing.jobId,
    stepId: existing.stepId,
    requestKey: existing.requestKey,
    remoteRef: existing.remoteRef,
  });

  const transitionPhase = (
    phase: SubmissionPhase,
    evidenceSummary: string,
    remoteRef?: string | null,
  ) => {
    const runTx = () =>
      transitionSubmissionLifecycleInTx(guardConn, {
        jobId: existing.jobId,
        stepId: existing.stepId,
        attemptId: existing.runId,
        submissionPhase: phase,
        remoteRef: remoteRef ?? null,
        evidenceSummary,
        updatedAt: clock().toISOString(),
      });
    if (deps.db) {
      deps.db.runInTransaction(() => runTx());
    } else {
      runInImmediateTx(guardConn, runTx);
    }
  };

  if (query.remoteStatus === "not_submitted" || query.remoteStatus === "failed_before_submit") {
    transitionPhase(
      "unsubmitted",
      `对账证实原请求明确未提交：${query.reason ?? query.remoteStatus}`,
      query.remoteRef,
    );
    const updated = upsertMemberSpeechRun(storeDb, {
      ...existing,
      status: "failed",
      submissionPhase: "unsubmitted",
      reconcileRequired: false,
      remoteRef: query.remoteRef ?? existing.remoteRef,
      errorReason: query.reason ?? "对账证实原请求未提交，可安全重试。",
      updatedAt: clock().toISOString(),
    });
    return {
      ok: true,
      remoteStatus: query.remoteStatus,
      run: updated,
      submissionPhase: "unsubmitted",
      reconcileOnlyZeroRegeneration: true,
      message: "对账已证实原请求明确未提交（unsubmitted），现已解除重投锁定。",
    };
  }

  if (query.remoteStatus === "saved" && query.audioBytes && query.audioBytes.length > 0) {
    const inspection = inspectMemberAudioContainer(query.audioBytes);
    if (!inspection.valid || !inspection.format) {
      return {
        ok: false,
        remoteStatus: "still_unknown",
        run: existing,
        submissionPhase: "outcome_unknown",
        reconcileOnlyZeroRegeneration: true,
        message: `对账取回的音频未通过容器校验：${inspection.reason}`,
      };
    }
    const outputRootDir = deps.outputDir ?? resolveDefaultOutputDir(deps.store);
    const sha256 = crypto.createHash("sha256").update(query.audioBytes).digest("hex");
    const fileName = `${existing.runId}-v${existing.version}.${inspection.format}`;
    const relativeAudioPath = `speech-member-outputs/${projectId}/${fileName}`;
    writeFileAtomically(path.join(outputRootDir, projectId, fileName), query.audioBytes);

    transitionPhase(
      "saved",
      `对账成功补取原任务音频（零重新生成，${fileName}, sha256=${sha256.slice(0, 12)}）。`,
      query.remoteRef,
    );
    const updated = upsertMemberSpeechRun(storeDb, {
      ...existing,
      status: "succeeded",
      submissionPhase: "saved",
      reconcileRequired: false,
      remoteRef: query.remoteRef ?? existing.remoteRef,
      audioPath: relativeAudioPath,
      fileName,
      format: inspection.format,
      durationMs: inspection.durationMs ?? query.durationMs ?? null,
      sizeBytes: query.audioBytes.length,
      sha256,
      fileValidityStatus: "valid",
      fileValidityReason: inspection.reason,
      humanListeningEvaluation: createNotRunHumanListeningEvaluation(),
      errorCode: null,
      errorReason: null,
      updatedAt: clock().toISOString(),
    });
    return {
      ok: true,
      remoteStatus: "saved",
      run: updated,
      submissionPhase: "saved",
      reconcileOnlyZeroRegeneration: true,
      message: "对账成功补取并校验原任务音频（零重新生成，人工试听仍为 NOT_RUN）。",
    };
  }

  return {
    ok: false,
    remoteStatus: "still_unknown",
    run: existing,
    submissionPhase: "outcome_unknown",
    reconcileOnlyZeroRegeneration: true,
    message: query.reason ?? "远端状态仍未明，继续保持 outcome_unknown（绝不盲目重投）。",
  };
}
