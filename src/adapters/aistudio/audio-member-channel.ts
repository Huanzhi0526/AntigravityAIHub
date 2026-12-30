import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { isSensitiveFilePath } from "../../policy/security.js";
import {
  HUB_ERROR_CODES,
  detectSensitivePatterns,
  sanitizeAccountAlias,
  sanitizeDisplayText,
  sanitizeMultilineText,
  validateProjectId,
  type AiStudioAudioActionItemInput,
  type AiStudioAudioActionItemView,
  type AiStudioAudioExportFormat,
  type AiStudioAudioMemberRunResult,
  type AiStudioAudioMinutesView,
  type AiStudioAudioPreservationState,
  type AiStudioAudioSeekResult,
  type AiStudioAudioSegmentInput,
  type AiStudioAudioSubtitleExportResult,
  type AiStudioAudioTranscriptView,
  type AiStudioAudioUploadDisclosure,
  type AiStudioMemberBillingConfirmation,
  type SubmissionPhase,
} from "../../shared/index.js";
import {
  ensureSubmissionGuardSchema,
  recordPreSubmitCommitmentInTx,
  transitionSubmissionLifecycleInTx,
} from "../../worker/submission-guard.js";
import {
  AISTUDIO_AUDIO_DESTINATION_URL,
  AudioTranscriberEngine,
  DEFAULT_AUDIO_MAX_DURATION_MS,
  DEFAULT_AUDIO_MAX_SIZE_BYTES,
  buildMinutesMarkdownContent,
  buildSrtSubtitleContent,
  buildVttSubtitleContent,
  detectUnintelligibleMarker,
  ensureAiStudioAudioSchema,
  extractUnintelligibleSegments,
  formatAudioMs,
  inspectAudioInput,
  parseTimestampToMs,
  validateTranscriptSegments,
} from "./audio-transcriber.js";
import type { AiStudioMemberConnector } from "./member-connector.js";
import { assertNoSensitiveLeakage } from "./sanitizer.js";
import type { AiStudioStore } from "./store.js";

// ============================================================
// R25 (#73): AI Studio 录音转写、纪要、字幕与原音定位（会员通道）
//
// 安全与真实性边界：
// 1. 生产环境默认严格受 R04/R20 门禁阻断（r04_blocked，零上传、零回环桥降级、零开发者 API 回退）。
// 2. 上传前必须披露唯一文件范围（仅该文件 + 大小/SHA-256）、目标账号与计费状态；
//    用户拒绝授权、路径越界、伪造音频或计费异常时 uploadCalls 恒为 0。
// 3. 每个字幕与纪要待办时间点 [startMs, endMs] 均严格核对 [0, durationMs]；
//    越界、倒置、缺失或时长未知一律标记 "unknown"（绝不伪造或截断）。
// 4. 明确标出不可辨识片段（unintelligible / [不可辨识]）。
// 5. 取消、超限、换号或会话变更时 100% 保留已有转写/字幕/纪要结果；
//    结果不明（outcome_unknown）受 R06 守卫限制，仅查原会话，绝不盲目重投。
// ============================================================

export const AUDIO_MEMBER_TICKET_ID = "R25-issue-73" as const;

const MAX_ACTION_ITEMS = 100;
const MAX_KEY_POINTS = 50;
const MAX_AUDIO_SEGMENTS_PER_MEMBER_RUN = 500;
const initializedMemberAudioDbs = new WeakSet<DatabaseSync>();

interface StoredAudioMemberRunRow {
  run_id: string;
  project_id: string;
  request_key: string;
  transcript_id: string | null;
  audio_sha256: string | null;
  remote_session_ref: string | null;
  account_alias: string | null;
  status: string;
  submission_phase: SubmissionPhase;
  preservation_state: AiStudioAudioPreservationState;
  minutes_json: string | null;
  disclosure_json: string;
  upload_calls: number;
  message: string;
  updated_at: string;
}

export function ensureAudioMemberChannelSchema(db: DatabaseSync): void {
  if (initializedMemberAudioDbs.has(db)) {
    return;
  }
  ensureAiStudioAudioSchema(db);
  ensureSubmissionGuardSchema(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS aistudio_audio_member_runs (
      run_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      request_key TEXT NOT NULL,
      transcript_id TEXT NULL,
      audio_sha256 TEXT NULL,
      remote_session_ref TEXT NULL,
      account_alias TEXT NULL,
      status TEXT NOT NULL,
      submission_phase TEXT NOT NULL DEFAULT 'unsubmitted',
      preservation_state TEXT NOT NULL DEFAULT 'none',
      minutes_json TEXT NULL,
      disclosure_json TEXT NOT NULL,
      upload_calls INTEGER NOT NULL DEFAULT 0,
      message TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL,
      UNIQUE (project_id, request_key)
    );

    CREATE INDEX IF NOT EXISTS idx_aistudio_audio_member_runs_transcript
      ON aistudio_audio_member_runs (project_id, transcript_id);

    CREATE INDEX IF NOT EXISTS idx_aistudio_audio_member_runs_sha
      ON aistudio_audio_member_runs (project_id, audio_sha256);
  `);
  initializedMemberAudioDbs.add(db);
}

function formatBytesCompact(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes)) return "未知";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function billingStateToLabel(
  state: AiStudioMemberBillingConfirmation | "paid_project_detected" | "billing_unknown",
): string {
  switch (state) {
    case "member_web_free_verified":
      return "已正面确认会员网页免费/日额度计费";
    case "paid_project_detected":
      return "检测到付费项目或 API Key（已拦截）";
    default:
      return "计费状态未正面确认（无钥匙图标不等于免费）";
  }
}

export interface AudioUploadDisclosureOptions {
  projectId: string | null;
  audioPath: string;
  authorizedDirs?: readonly string[];
  requireAuthorizedRoot?: boolean;
  accountAlias?: string | null;
  destinationOrigin?: string | null;
  maxSizeBytes?: number;
  maxDurationMs?: number;
  /** 用户是否明确同意上传该单个音频文件：true 同意，false 拒绝，undefined 待确认（披露预览）。 */
  userConsentGranted?: boolean;
  memberConnector?: AiStudioMemberConnector | null;
  requiredModel?: string;
  executionChannel?: string;
}

/**
 * 构建上传前完整披露，并严格拦截越界路径、伪造音频、计费异常或用户拒绝授权（uploadCalls 恒为 0）。
 */
export function buildAudioUploadDisclosure(
  options: AudioUploadDisclosureOptions,
): AiStudioAudioUploadDisclosure {
  const inspection = inspectAudioInput({
    audioPath: options.audioPath,
    authorizedDirs: options.authorizedDirs,
    requireAuthorizedRoot: options.requireAuthorizedRoot ?? true,
    accountAlias: options.accountAlias,
    destinationOrigin: options.destinationOrigin ?? AISTUDIO_AUDIO_DESTINATION_URL,
    maxSizeBytes: options.maxSizeBytes ?? DEFAULT_AUDIO_MAX_SIZE_BYTES,
    maxDurationMs: options.maxDurationMs ?? DEFAULT_AUDIO_MAX_DURATION_MS,
    throwIfBlocked: false,
  });

  const blockers: string[] = [...inspection.blockers];
  let errorCode: string | null = inspection.errorCode;

  const setBlocker = (code: string, msg: string) => {
    if (!errorCode) errorCode = code;
    if (!blockers.includes(msg)) blockers.push(msg);
  };

  let memberGateState: AiStudioAudioUploadDisclosure["memberGateState"] = "not_prepared";
  let memberGateReason = "未提供受管会员连接器，暂不可执行自动上传。";
  let billingState: AiStudioAudioUploadDisclosure["billingState"] = "billing_unknown";
  let effectiveAccountAlias = inspection.accountAlias;
  let memberReady = false;

  if (options.memberConnector) {
    const status = options.memberConnector.getStatus(options.projectId);
    memberGateState = status.state;
    const readiness = options.memberConnector.assertReadyForToolExecution({
      projectId: options.projectId,
      toolId: "audio",
      requiredModel: options.requiredModel,
      expectedAccountAlias: options.accountAlias ?? undefined,
      requestedUrl: options.destinationOrigin ?? AISTUDIO_AUDIO_DESTINATION_URL,
      executionChannel: options.executionChannel,
    });
    memberReady = readiness.allowed;
    memberGateReason = readiness.reason;

    if (readiness.binding) {
      billingState = readiness.binding.billingConfirmed;
      effectiveAccountAlias = readiness.binding.accountAlias;
    } else if (status.billingConfirmed === "paid_project_detected" || status.state === "paused_paid_project") {
      billingState = "paid_project_detected";
    } else {
      billingState = "billing_unknown";
    }

    if (!readiness.allowed) {
      setBlocker(
        readiness.code ?? HUB_ERROR_CODES.AUTO_RUN_UNAVAILABLE,
        readiness.reason,
      );
    }
  } else {
    setBlocker(HUB_ERROR_CODES.AUTO_RUN_UNAVAILABLE, memberGateReason);
  }

  let consentState: AiStudioAudioUploadDisclosure["consentState"];
  let userConsentGranted = false;
  if (options.userConsentGranted === true) {
    consentState = "granted";
    userConsentGranted = true;
  } else if (options.userConsentGranted === false) {
    consentState = "refused";
    userConsentGranted = false;
    setBlocker(
      HUB_ERROR_CODES.UNAUTHORIZED_TOOL_CALL,
      "用户已拒绝本次音频上传授权，未执行任何上传（uploadCalls = 0）。",
    );
  } else {
    consentState = "pending";
    userConsentGranted = false;
    setBlocker(
      HUB_ERROR_CODES.CONFIRMATION_REQUIRED,
      "上传前需用户明确确认授权（仅上传该单个音频文件）。",
    );
  }

  if (billingState !== "member_web_free_verified") {
    setBlocker(
      billingState === "paid_project_detected"
        ? HUB_ERROR_CODES.BILLING_RISK_BLOCKED
        : HUB_ERROR_CODES.COST_UNKNOWN,
      billingStateToLabel(billingState),
    );
  }

  const uploadScopeSummary =
    inspection.ok && inspection.fileName && inspection.audioSha256
      ? `仅上传此单个文件「${inspection.fileName}」（${formatBytesCompact(inspection.sizeBytes)} · SHA-256 ${inspection.audioSha256.slice(0, 12)}… · 时长 ${inspection.durationDisplay}），绝不上传同目录其他文件或项目文件。`
      : "尚未通过安全与格式核验，禁止上传任何文件。";

  const uploadAllowed =
    inspection.ok &&
    memberReady &&
    consentState === "granted" &&
    billingState === "member_web_free_verified" &&
    blockers.length === 0;

  const disclosure: AiStudioAudioUploadDisclosure = {
    uploadAllowed,
    uploadCalls: 0,
    paidApiFallbackCount: 0,
    fileName: inspection.fileName,
    displayLocation: inspection.displayLocation,
    format: inspection.format,
    mimeType: inspection.mimeType,
    sizeBytes: inspection.sizeBytes,
    audioSha256: inspection.audioSha256,
    durationMs: inspection.durationMs,
    durationSource: inspection.durationSource,
    durationDisplay: inspection.durationDisplay,
    uploadScopeSummary,
    authorized: inspection.authorized,
    destinationOrigin: inspection.destinationOrigin,
    accountAlias: effectiveAccountAlias,
    billingState,
    billingStateLabel: billingStateToLabel(billingState),
    userConsentGranted,
    consentState,
    memberGateState,
    memberGateReason,
    blockers,
    errorCode: uploadAllowed ? null : errorCode,
  };

  assertNoSensitiveLeakage(disclosure);
  return disclosure;
}

export interface RawAudioMinutesInput {
  summary?: string | null;
  keyPoints?: readonly string[];
  actionItems?: readonly AiStudioAudioActionItemInput[];
}

/**
 * 严格核对纪要待办事项时间点 [startMs, endMs] 必须落在 [0, actualDurationMs] 内。
 * 缺失、越界、倒置、负数或时长未知一律标记为 "unknown"，绝不伪造。
 */
export function validateMinutesAndActionItems(
  rawMinutes: RawAudioMinutesInput | null | undefined,
  actualDurationMs: number | null,
): AiStudioAudioMinutesView {
  const summary = rawMinutes?.summary
    ? sanitizeMultilineText(rawMinutes.summary, 8000)
    : "";
  const keyPoints = (rawMinutes?.keyPoints ?? [])
    .slice(0, MAX_KEY_POINTS)
    .map((k) => sanitizeDisplayText(k, 400))
    .filter(Boolean);

  if (summary && detectSensitivePatterns(summary).length > 0) {
    throw new Error("纪要摘要疑似包含敏感凭据，已阻止入库。");
  }

  const hasValidDuration =
    actualDurationMs !== null && Number.isFinite(actualDurationMs) && actualDurationMs >= 0;
  const maxMs = hasValidDuration ? Math.round(actualDurationMs!) : null;

  const rawItems = (rawMinutes?.actionItems ?? []).slice(0, MAX_ACTION_ITEMS);
  const actionItems: AiStudioAudioActionItemView[] = [];
  let verifiedActionItemCount = 0;
  let unknownActionItemCount = 0;

  rawItems.forEach((raw, idx) => {
    const text = sanitizeDisplayText(raw.text ?? "", 500);
    if (!text) return;
    const owner = raw.owner && raw.owner.trim() ? sanitizeDisplayText(raw.owner, 80) : null;
    const isUnintelligible = Boolean(raw.unintelligible) || detectUnintelligibleMarker(text);

    let startMs = parseTimestampToMs(raw.startMs);
    let endMs = parseTimestampToMs(raw.endMs);
    const hasExplicit = startMs !== null || endMs !== null || Boolean(raw.timestampText?.trim());
    if (startMs === null && endMs === null && raw.timestampText) {
      const parts = raw.timestampText.trim().split(/\s*(?:[-–—~]|至|to)\s*/i);
      if (parts.length === 2) {
        startMs = parseTimestampToMs(parts[0]);
        endMs = parseTimestampToMs(parts[1]);
      } else if (parts.length === 1) {
        startMs = parseTimestampToMs(parts[0]);
        endMs = startMs;
      }
    }
    if (startMs !== null && endMs === null && raw.endMs === undefined) {
      endMs = startMs;
    }

    let validationNote: string | null = null;
    if (!hasValidDuration || maxMs === null) {
      validationNote = "原始音频时长未知，无法核验待办时间点";
    } else if (startMs === null || endMs === null) {
      validationNote = hasExplicit ? "待办时间点格式无效，已标为未知" : "未提供待办时间点，已标为未知";
    } else if (startMs < 0 || endMs < 0 || endMs < startMs) {
      validationNote = "待办时间点区间非法，已标为未知";
    } else if (startMs > maxMs || endMs > maxMs) {
      validationNote = `待办时间点超出原始音频时长（${formatAudioMs(maxMs)}），已标为未知`;
    }

    if (validationNote === null && startMs !== null && endMs !== null) {
      verifiedActionItemCount += 1;
      const timestampDisplay =
        startMs === endMs
          ? formatAudioMs(startMs)
          : `${formatAudioMs(startMs)} – ${formatAudioMs(endMs)}`;
      actionItems.push({
        index: idx,
        text,
        owner,
        startMs,
        endMs,
        timestampDisplay,
        timestampStatus: "verified",
        unintelligible: isUnintelligible,
        validationNote: null,
      });
    } else {
      unknownActionItemCount += 1;
      actionItems.push({
        index: idx,
        text,
        owner,
        startMs: null,
        endMs: null,
        timestampDisplay: "未知",
        timestampStatus: "unknown",
        unintelligible: isUnintelligible,
        validationNote: validationNote ?? "时间点未知",
      });
    }
  });

  actionItems.forEach((item, i) => {
    item.index = i;
  });

  const view: AiStudioAudioMinutesView = {
    summary,
    keyPoints,
    actionItems,
    verifiedActionItemCount,
    unknownActionItemCount,
  };
  assertNoSensitiveLeakage(view);
  return view;
}

/**
 * 原音时间定位校验（click-to-seek）：严格核对 targetMs 在 [0, durationMs] 内并匹配所属片段。
 */
export function resolveAudioSeekPosition(
  transcript: Pick<AiStudioAudioTranscriptView, "durationMs" | "segments">,
  targetMs: number,
): AiStudioAudioSeekResult {
  if (!Number.isFinite(targetMs) || targetMs < 0) {
    return {
      allowed: false,
      targetMs: null,
      displayTime: "未知",
      durationMs: transcript.durationMs,
      matchedSegmentIndex: null,
      matchedSegmentText: null,
      reason: "目标定位时间不能为负数或非数字。",
    };
  }
  const roundedMs = Math.round(targetMs);
  if (transcript.durationMs === null || !Number.isFinite(transcript.durationMs)) {
    return {
      allowed: false,
      targetMs: null,
      displayTime: "未知",
      durationMs: null,
      matchedSegmentIndex: null,
      matchedSegmentText: null,
      reason: "原始音频时长未知，无法核验定位点是否越界。",
    };
  }
  if (roundedMs > transcript.durationMs) {
    return {
      allowed: false,
      targetMs: null,
      displayTime: "未知",
      durationMs: transcript.durationMs,
      matchedSegmentIndex: null,
      matchedSegmentText: null,
      reason: `目标定位时间 ${formatAudioMs(roundedMs)} 超出原始音频时长 ${formatAudioMs(transcript.durationMs)}。`,
    };
  }

  const matched =
    transcript.segments.find(
      (s) =>
        s.timestampStatus === "verified" &&
        s.startMs !== null &&
        s.endMs !== null &&
        roundedMs >= s.startMs &&
        roundedMs <= s.endMs,
    ) ?? null;

  return {
    allowed: true,
    targetMs: roundedMs,
    displayTime: formatAudioMs(roundedMs),
    durationMs: transcript.durationMs,
    matchedSegmentIndex: matched?.segmentIndex ?? null,
    matchedSegmentText: matched?.text ?? null,
    reason: null,
  };
}

/**
 * 原子导出 SRT / WebVTT / Markdown 纪要 / JSON 文件（.part 临时文件 + SHA-256 校验 + 脱敏扫描）。
 */
export function exportAudioArtifactAtomically(options: {
  transcript: AiStudioAudioTranscriptView;
  minutes?: AiStudioAudioMinutesView | null;
  outputDir: string;
  format: AiStudioAudioExportFormat;
  clock?: () => Date;
}): AiStudioAudioSubtitleExportResult {
  const { transcript, format } = options;
  const trimmedDir = options.outputDir.trim();
  if (!trimmedDir || trimmedDir.includes("..")) {
    throw new Error("导出目录路径无效或包含非法目录穿越。");
  }
  if (isSensitiveFilePath(trimmedDir).sensitive) {
    throw new Error("拒绝向敏感目录导出字幕或纪要文件。");
  }

  const resolvedDir = path.resolve(trimmedDir);
  fs.mkdirSync(resolvedDir, { recursive: true });
  const realDir = fs.realpathSync(resolvedDir);
  if (isSensitiveFilePath(realDir).sensitive) {
    throw new Error("导出目录真实路径命中敏感规则。");
  }

  let body: string;
  let cueCount = 0;
  let skippedUnknownCount = 0;
  let unintelligibleCount = extractUnintelligibleSegments(transcript.segments).length;

  if (format === "srt") {
    const built = buildSrtSubtitleContent(transcript);
    body = built.content;
    cueCount = built.cueCount;
    skippedUnknownCount = built.skippedUnknownCount;
    unintelligibleCount = built.unintelligibleCount;
  } else if (format === "vtt") {
    const built = buildVttSubtitleContent(transcript);
    body = built.content;
    cueCount = built.cueCount;
    skippedUnknownCount = built.skippedUnknownCount;
    unintelligibleCount = built.unintelligibleCount;
  } else if (format === "minutes_md") {
    body = buildMinutesMarkdownContent(transcript, options.minutes ?? transcript.minutes ?? null);
  } else if (format === "json") {
    body = JSON.stringify(
      {
        transcriptId: transcript.transcriptId,
        fileName: transcript.fileName,
        audioSha256: transcript.audioSha256,
        durationMs: transcript.durationMs,
        durationDisplay: transcript.durationDisplay,
        accountAlias: transcript.accountAlias,
        executionOrigin: transcript.executionOrigin,
        summaryText: transcript.summaryText,
        transcriptText: transcript.transcriptText,
        minutes: options.minutes ?? transcript.minutes ?? null,
        segments: transcript.segments,
        unintelligibleSegments: extractUnintelligibleSegments(transcript.segments),
        unintelligibleCount,
        paidApiFallbackCount: 0,
      },
      null,
      2,
    );
  } else {
    body = buildMinutesMarkdownContent(transcript, options.minutes ?? transcript.minutes ?? null);
  }

  assertNoSensitiveLeakage(body);

  const fileExt = format === "minutes_md" ? "minutes.md" : format;
  const fileName = `audio-${transcript.transcriptId}.${fileExt}`;
  const targetPath = path.join(realDir, fileName);
  const partPath = `${targetPath}.${crypto.randomBytes(4).toString("hex")}.part`;
  const bytes = Buffer.from(body, "utf8");
  const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");

  fs.writeFileSync(partPath, bytes);
  fs.renameSync(partPath, targetPath);

  return {
    format,
    fileName,
    relativePath: `audio-transcripts/${fileName}`,
    sizeBytes: bytes.byteLength,
    sha256,
    cueCount,
    skippedUnknownCount,
    unintelligibleCount,
    savedAt: (options.clock?.() ?? new Date()).toISOString(),
  };
}

export interface MemberAudioIpcResponse {
  kind:
    | "completed"
    | "cancelled"
    | "limit_exceeded"
    | "account_switched"
    | "session_changed"
    | "outcome_unknown"
    | "failed";
  accountAlias?: string | null;
  remoteSessionRef?: string | null;
  transcriptText?: string;
  summaryText?: string;
  minutes?: RawAudioMinutesInput | null;
  segments?: readonly AiStudioAudioSegmentInput[];
  message?: string;
}

export interface MemberAudioIpcRequest {
  projectId: string;
  requestKey: string;
  boundTabId: string;
  remoteSessionRef: string;
  accountAlias: string;
  activeModel: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  audioSha256: string;
  durationMs: number | null;
  promptNote: string | null;
}

export type MemberAudioIpcHandler = (
  req: MemberAudioIpcRequest,
) => Promise<MemberAudioIpcResponse> | MemberAudioIpcResponse;

export interface RunMemberAudioTranscriptionOptions {
  store: AiStudioStore;
  memberConnector: AiStudioMemberConnector;
  audioTranscriber?: AudioTranscriberEngine;
  projectId: string;
  jobId?: string | null;
  requestKey: string;
  audioPath: string;
  authorizedDirs?: readonly string[];
  requireAuthorizedRoot?: boolean;
  accountAlias?: string | null;
  destinationOrigin?: string | null;
  requiredModel?: string;
  executionChannel?: string;
  promptNote?: string | null;
  maxSizeBytes?: number;
  maxDurationMs?: number;
  userConsentGranted: boolean;
  priorTranscriptId?: string | null;
  /** 仅限隔离 Native Messaging IPC 测试注入（生产受 R04 阻断绝不会调用）。 */
  ipcHandler?: MemberAudioIpcHandler | null;
  clock?: () => Date;
}

function saveMemberRunRow(
  db: DatabaseSync,
  params: {
    projectId: string;
    requestKey: string;
    transcriptId: string | null;
    audioSha256: string | null;
    remoteSessionRef: string | null;
    accountAlias: string | null;
    status: string;
    submissionPhase: SubmissionPhase;
    preservationState: AiStudioAudioPreservationState;
    minutes: AiStudioAudioMinutesView | null;
    disclosure: AiStudioAudioUploadDisclosure;
    uploadCalls: number;
    message: string;
    updatedAt: string;
  },
): void {
  const existing = db
    .prepare(
      `SELECT run_id FROM aistudio_audio_member_runs WHERE project_id = ? AND request_key = ?`,
    )
    .get(params.projectId, params.requestKey) as { run_id: string } | undefined;
  const runId = existing?.run_id ?? `amrun_${crypto.randomBytes(6).toString("hex")}`;
  db.prepare(
    `INSERT INTO aistudio_audio_member_runs (
      run_id, project_id, request_key, transcript_id, audio_sha256,
      remote_session_ref, account_alias, status, submission_phase,
      preservation_state, minutes_json, disclosure_json, upload_calls,
      message, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(project_id, request_key) DO UPDATE SET
      transcript_id = COALESCE(excluded.transcript_id, aistudio_audio_member_runs.transcript_id),
      audio_sha256 = COALESCE(excluded.audio_sha256, aistudio_audio_member_runs.audio_sha256),
      remote_session_ref = COALESCE(excluded.remote_session_ref, aistudio_audio_member_runs.remote_session_ref),
      account_alias = COALESCE(excluded.account_alias, aistudio_audio_member_runs.account_alias),
      status = excluded.status,
      submission_phase = excluded.submission_phase,
      preservation_state = excluded.preservation_state,
      minutes_json = COALESCE(excluded.minutes_json, aistudio_audio_member_runs.minutes_json),
      disclosure_json = excluded.disclosure_json,
      upload_calls = excluded.upload_calls,
      message = excluded.message,
      updated_at = excluded.updated_at`,
  ).run(
    runId,
    params.projectId,
    params.requestKey,
    params.transcriptId,
    params.audioSha256,
    params.remoteSessionRef,
    params.accountAlias,
    params.status,
    params.submissionPhase,
    params.preservationState,
    params.minutes ? JSON.stringify(params.minutes) : null,
    JSON.stringify(params.disclosure),
    params.uploadCalls,
    sanitizeDisplayText(params.message, 320),
    params.updatedAt,
  );
}

export function attachMemberMetadataToTranscripts(
  db: DatabaseSync,
  transcripts: readonly AiStudioAudioTranscriptView[],
): AiStudioAudioTranscriptView[] {
  ensureAudioMemberChannelSchema(db);
  return transcripts.map((tr) => {
    const row = db
      .prepare(
        `SELECT minutes_json, preservation_state
         FROM aistudio_audio_member_runs
         WHERE project_id = ? AND transcript_id = ?
         ORDER BY updated_at DESC
         LIMIT 1`,
      )
      .get(tr.projectId, tr.transcriptId) as
      | { minutes_json: string | null; preservation_state: AiStudioAudioPreservationState }
      | undefined;

    let minutes: AiStudioAudioMinutesView | null = tr.minutes ?? null;
    if (!minutes && row?.minutes_json) {
      try {
        minutes = JSON.parse(row.minutes_json) as AiStudioAudioMinutesView;
      } catch {
        minutes = null;
      }
    }
    const unintelligibleSegments =
      tr.unintelligibleSegments ?? extractUnintelligibleSegments(tr.segments);
    return {
      ...tr,
      minutes,
      unintelligibleSegments,
      unintelligibleCount: unintelligibleSegments.length,
      preservationState: row?.preservation_state ?? tr.preservationState ?? "none",
    };
  });
}

function loadPriorTranscript(
  db: DatabaseSync,
  engine: AudioTranscriberEngine,
  projectId: string,
  priorTranscriptId?: string | null,
  audioSha256?: string | null,
): AiStudioAudioTranscriptView | null {
  if (priorTranscriptId) {
    try {
      const tr = engine.getTranscript(projectId, priorTranscriptId);
      return attachMemberMetadataToTranscripts(db, [tr])[0] ?? tr;
    } catch {
      // fall through
    }
  }
  if (audioSha256) {
    const row = db
      .prepare(
        `SELECT transcript_id FROM aistudio_audio_transcripts
         WHERE project_id = ? AND audio_sha256 = ? AND status = 'completed'
         ORDER BY updated_at DESC
         LIMIT 1`,
      )
      .get(projectId, audioSha256) as { transcript_id: string } | undefined;
    if (row) {
      try {
        const tr = engine.getTranscript(projectId, row.transcript_id);
        return attachMemberMetadataToTranscripts(db, [tr])[0] ?? tr;
      } catch {
        return null;
      }
    }
  }
  return null;
}

/**
 * 通过 R20 会员连接通道执行录音转写、纪要提取与字幕校验。
 * 生产环境默认严格受 R04/R20 阻塞（r04_blocked，uploadCalls = 0）。
 */
export async function runMemberAudioTranscription(
  options: RunMemberAudioTranscriptionOptions,
): Promise<AiStudioAudioMemberRunResult> {
  const projectId = validateProjectId(options.projectId);
  const requestKey = options.requestKey.trim();
  if (!requestKey || !/^[A-Za-z0-9_.:-]{1,128}$/.test(requestKey)) {
    throw new Error("requestKey 必须为 1–128 位字母、数字或 _ . : - 字符。");
  }

  const clock = options.clock ?? (() => new Date());
  const db = options.store.getDatabase();
  ensureAudioMemberChannelSchema(db);
  const engine = options.audioTranscriber ?? new AudioTranscriberEngine(options.store, { clock });

  // 1. 构建上传前披露（包含路径、容器魔数、真实时长、大小、SHA-256、账号、计费状态、用户授权与 R20 门禁）
  const disclosure = buildAudioUploadDisclosure({
    projectId,
    audioPath: options.audioPath,
    authorizedDirs: options.authorizedDirs,
    requireAuthorizedRoot: options.requireAuthorizedRoot ?? true,
    accountAlias: options.accountAlias,
    destinationOrigin: options.destinationOrigin,
    maxSizeBytes: options.maxSizeBytes,
    maxDurationMs: options.maxDurationMs,
    userConsentGranted: options.userConsentGranted,
    memberConnector: options.memberConnector,
    requiredModel: options.requiredModel,
    executionChannel: options.executionChannel,
  });

  const gate = options.memberConnector.evaluateProductionGate();
  const priorTranscript = loadPriorTranscript(
    db,
    engine,
    projectId,
    options.priorTranscriptId,
    disclosure.audioSha256,
  );

  // 2. R04/R20 门禁阻断（生产默认严格受阻，绝不上传、绝不回退回环桥或开发者 API）
  if (disclosure.memberGateState === "r04_blocked") {
    const msg =
      "当前受服务条款与连接核验门禁限制，暂未开放 AI Studio 会员网页自动转写（零上传、零付费 API 回退）。";
    saveMemberRunRow(db, {
      projectId,
      requestKey,
      transcriptId: priorTranscript?.transcriptId ?? null,
      audioSha256: disclosure.audioSha256,
      remoteSessionRef: null,
      accountAlias: disclosure.accountAlias,
      status: "r04_blocked",
      submissionPhase: "unsubmitted",
      preservationState: "none",
      minutes: priorTranscript?.minutes ?? null,
      disclosure,
      uploadCalls: 0,
      message: msg,
      updatedAt: clock().toISOString(),
    });
    return {
      ok: false,
      status: "r04_blocked",
      executionChannel: "none",
      productionUnlocked: false,
      uploadCalls: 0,
      paidApiFallbackCount: 0,
      resubmitted: false,
      queryOnly: false,
      preservationState: "none",
      preservedPriorTranscript: Boolean(priorTranscript),
      disclosure,
      transcript: priorTranscript,
      minutes: priorTranscript?.minutes ?? null,
      unintelligibleSegments: priorTranscript?.unintelligibleSegments ?? [],
      remoteSessionRef: null,
      requestKey,
      submissionPhase: "unsubmitted",
      message: msg,
      errorCode: HUB_ERROR_CODES.AUTO_RUN_UNAVAILABLE,
    };
  }

  // 3. 上传披露未通过（用户拒绝授权 / 路径越界 / 伪造魔数 / 计费异常 / 会话未就绪）-> uploadCalls = 0
  if (!disclosure.uploadAllowed) {
    const msg = disclosure.blockers[0] ?? "上传前核验未通过，已阻止上传（uploadCalls = 0）。";
    saveMemberRunRow(db, {
      projectId,
      requestKey,
      transcriptId: priorTranscript?.transcriptId ?? null,
      audioSha256: disclosure.audioSha256,
      remoteSessionRef: null,
      accountAlias: disclosure.accountAlias,
      status: "upload_blocked",
      submissionPhase: "unsubmitted",
      preservationState: "none",
      minutes: priorTranscript?.minutes ?? null,
      disclosure,
      uploadCalls: 0,
      message: msg,
      updatedAt: clock().toISOString(),
    });
    return {
      ok: false,
      status: "upload_blocked",
      executionChannel: "none",
      productionUnlocked: gate.unlocked,
      uploadCalls: 0,
      paidApiFallbackCount: 0,
      resubmitted: false,
      queryOnly: false,
      preservationState: "none",
      preservedPriorTranscript: Boolean(priorTranscript),
      disclosure,
      transcript: priorTranscript,
      minutes: priorTranscript?.minutes ?? null,
      unintelligibleSegments: priorTranscript?.unintelligibleSegments ?? [],
      remoteSessionRef: null,
      requestKey,
      submissionPhase: "unsubmitted",
      message: msg,
      errorCode: disclosure.errorCode ?? HUB_ERROR_CODES.UNAUTHORIZED_TOOL_CALL,
    };
  }

  // 4. R20 权威会话绑定信息
  const readiness = options.memberConnector.assertReadyForToolExecution({
    projectId,
    toolId: "audio",
    requiredModel: options.requiredModel,
    expectedAccountAlias: options.accountAlias ?? undefined,
    requestedUrl: options.destinationOrigin ?? AISTUDIO_AUDIO_DESTINATION_URL,
    executionChannel: options.executionChannel,
  });
  if (!readiness.allowed || !readiness.binding) {
    const msg = readiness.reason || "会员会话未完成核验绑定，已阻止上传。";
    return {
      ok: false,
      status: "upload_blocked",
      executionChannel: "none",
      productionUnlocked: gate.unlocked,
      uploadCalls: 0,
      paidApiFallbackCount: 0,
      resubmitted: false,
      queryOnly: false,
      preservationState: "none",
      preservedPriorTranscript: Boolean(priorTranscript),
      disclosure,
      transcript: priorTranscript,
      minutes: priorTranscript?.minutes ?? null,
      unintelligibleSegments: priorTranscript?.unintelligibleSegments ?? [],
      remoteSessionRef: null,
      requestKey,
      submissionPhase: "unsubmitted",
      message: msg,
      errorCode: readiness.code ?? HUB_ERROR_CODES.AUTO_RUN_UNAVAILABLE,
    };
  }

  const binding = readiness.binding;
  const r06JobId = options.jobId?.trim() || `audjob_${projectId}`;
  const r06StepId = `audio_${requestKey}`;

  // 5. R06 失联防重守卫：若相同 requestKey 已处于 outcome_unknown / accepted，绝不重投，仅查原会话！
  const existingRun = db
    .prepare(
      `SELECT * FROM aistudio_audio_member_runs WHERE project_id = ? AND request_key = ?`,
    )
    .get(projectId, requestKey) as StoredAudioMemberRunRow | undefined;

  if (
    existingRun &&
    (existingRun.submission_phase === "outcome_unknown" ||
      existingRun.submission_phase === "accepted" ||
      existingRun.submission_phase === "pending_settlement")
  ) {
    const preserved =
      loadPriorTranscript(
        db,
        engine,
        projectId,
        existingRun.transcript_id ?? options.priorTranscriptId,
        disclosure.audioSha256,
      ) ?? priorTranscript;
    const msg = `原请求（${requestKey}）处于结果未明/已提交待核对状态（${existingRun.submission_phase}），已按防重投守卫拦截重复上传；请仅查询原会话（${existingRun.remote_session_ref ?? binding.remoteSessionRef}）。`;
    return {
      ok: false,
      status: "outcome_unknown",
      executionChannel: "member_native_messaging_ipc",
      productionUnlocked: gate.unlocked,
      uploadCalls: 0,
      paidApiFallbackCount: 0,
      resubmitted: false,
      queryOnly: true,
      preservationState: "outcome_unknown_query_only",
      preservedPriorTranscript: Boolean(preserved),
      disclosure,
      transcript: preserved,
      minutes: preserved?.minutes ?? null,
      unintelligibleSegments: preserved?.unintelligibleSegments ?? [],
      remoteSessionRef: existingRun.remote_session_ref ?? binding.remoteSessionRef,
      requestKey,
      submissionPhase: existingRun.submission_phase,
      message: msg,
      errorCode: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
    };
  }

  if (existingRun && existingRun.submission_phase === "saved" && existingRun.transcript_id) {
    const savedTr = loadPriorTranscript(db, engine, projectId, existingRun.transcript_id);
    if (savedTr) {
      return {
        ok: true,
        status: "completed",
        executionChannel: "member_native_messaging_ipc",
        productionUnlocked: gate.unlocked,
        uploadCalls: 0,
        paidApiFallbackCount: 0,
        resubmitted: false,
        queryOnly: true,
        preservationState: "none",
        preservedPriorTranscript: false,
        disclosure,
        transcript: savedTr,
        minutes: savedTr.minutes ?? null,
        unintelligibleSegments: savedTr.unintelligibleSegments ?? [],
        remoteSessionRef: existingRun.remote_session_ref ?? binding.remoteSessionRef,
        requestKey,
        submissionPhase: "saved",
        message: `幂等命中已完成转写记录（${savedTr.transcriptId}），未重复上传。`,
        errorCode: null,
      };
    }
  }

  if (!options.ipcHandler) {
    const msg = "缺少受管 Native Messaging IPC 通道处理器，保持零上传并拒绝回退测试桥或开发者 API。";
    return {
      ok: false,
      status: "upload_blocked",
      executionChannel: "none",
      productionUnlocked: gate.unlocked,
      uploadCalls: 0,
      paidApiFallbackCount: 0,
      resubmitted: false,
      queryOnly: false,
      preservationState: "none",
      preservedPriorTranscript: Boolean(priorTranscript),
      disclosure,
      transcript: priorTranscript,
      minutes: priorTranscript?.minutes ?? null,
      unintelligibleSegments: priorTranscript?.unintelligibleSegments ?? [],
      remoteSessionRef: binding.remoteSessionRef,
      requestKey,
      submissionPhase: "unsubmitted",
      message: msg,
      errorCode: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
    };
  }

  // 6. 提交前固化 R06 生命周期记录（unsubmitted -> 进入外发窗口前固化 outcome_unknown）
  const preNow = clock().toISOString();
  recordPreSubmitCommitmentInTx(db, {
    jobId: r06JobId,
    stepId: r06StepId,
    projectId,
    requestKey,
    platform: "aistudio",
    submissionPhase: "unsubmitted",
    resourceState: "none",
    remoteRef: binding.remoteSessionRef,
    evidenceSummary: `录音转写提交前固化：${disclosure.fileName ?? "audio"}（SHA-256 ${disclosure.audioSha256?.slice(0, 12) ?? "unknown"}）`,
    updatedAt: preNow,
  });

  transitionSubmissionLifecycleInTx(db, {
    jobId: r06JobId,
    stepId: r06StepId,
    submissionPhase: "outcome_unknown",
    remoteRef: binding.remoteSessionRef,
    evidenceSummary: "已进入受管 Native Messaging IPC 上传/转写窗口，等待远端确认。",
    updatedAt: preNow,
  });

  saveMemberRunRow(db, {
    projectId,
    requestKey,
    transcriptId: priorTranscript?.transcriptId ?? null,
    audioSha256: disclosure.audioSha256,
    remoteSessionRef: binding.remoteSessionRef,
    accountAlias: binding.accountAlias,
    status: "outcome_unknown",
    submissionPhase: "outcome_unknown",
    preservationState: "outcome_unknown_query_only",
    minutes: priorTranscript?.minutes ?? null,
    disclosure,
    uploadCalls: 1,
    message: "已提交至受管会员会话，等待回读结果。",
    updatedAt: preNow,
  });

  // 7. 发起受管 Native Messaging IPC 请求
  let resp: MemberAudioIpcResponse;
  try {
    resp = await options.ipcHandler({
      projectId,
      requestKey,
      boundTabId: binding.boundTabId,
      remoteSessionRef: binding.remoteSessionRef,
      accountAlias: binding.accountAlias,
      activeModel: binding.activeModel,
      fileName: disclosure.fileName!,
      mimeType: disclosure.mimeType!,
      sizeBytes: disclosure.sizeBytes!,
      audioSha256: disclosure.audioSha256!,
      durationMs: disclosure.durationMs,
      promptNote: options.promptNote?.trim() || null,
    });
  } catch (err) {
    const errMsg = `IPC 通信中断，结果未明（已保留原有转写结果，请仅查询原会话 ${binding.remoteSessionRef}，勿重投）：${sanitizeDisplayText(err instanceof Error ? err.message : String(err), 200)}`;
    const nowIso = clock().toISOString();
    saveMemberRunRow(db, {
      projectId,
      requestKey,
      transcriptId: priorTranscript?.transcriptId ?? null,
      audioSha256: disclosure.audioSha256,
      remoteSessionRef: binding.remoteSessionRef,
      accountAlias: binding.accountAlias,
      status: "outcome_unknown",
      submissionPhase: "outcome_unknown",
      preservationState: "outcome_unknown_query_only",
      minutes: priorTranscript?.minutes ?? null,
      disclosure,
      uploadCalls: 1,
      message: errMsg,
      updatedAt: nowIso,
    });
    return {
      ok: false,
      status: "outcome_unknown",
      executionChannel: "member_native_messaging_ipc",
      productionUnlocked: gate.unlocked,
      uploadCalls: 1,
      paidApiFallbackCount: 0,
      resubmitted: false,
      queryOnly: true,
      preservationState: "outcome_unknown_query_only",
      preservedPriorTranscript: Boolean(priorTranscript),
      disclosure,
      transcript: priorTranscript,
      minutes: priorTranscript?.minutes ?? null,
      unintelligibleSegments: priorTranscript?.unintelligibleSegments ?? [],
      remoteSessionRef: binding.remoteSessionRef,
      requestKey,
      submissionPhase: "outcome_unknown",
      message: errMsg,
      errorCode: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
    };
  }

  const nowIso = clock().toISOString();

  // 8. 中途换号 / 会话变化检测（100% 保留已有转写/字幕/纪要！）
  if (
    resp.kind === "account_switched" ||
    (resp.accountAlias && sanitizeAccountAlias(resp.accountAlias) !== binding.accountAlias)
  ) {
    const msg = `检测到执行期间账号发生变化，已立即停止并 100% 保留已有转写与字幕结果。`;
    transitionSubmissionLifecycleInTx(db, {
      jobId: r06JobId,
      stepId: r06StepId,
      submissionPhase: "unsubmitted",
      evidenceSummary: msg,
      updatedAt: nowIso,
    });
    saveMemberRunRow(db, {
      projectId,
      requestKey,
      transcriptId: priorTranscript?.transcriptId ?? null,
      audioSha256: disclosure.audioSha256,
      remoteSessionRef: binding.remoteSessionRef,
      accountAlias: binding.accountAlias,
      status: "account_switched",
      submissionPhase: "unsubmitted",
      preservationState: "preserved_account_switched",
      minutes: priorTranscript?.minutes ?? null,
      disclosure,
      uploadCalls: 1,
      message: msg,
      updatedAt: nowIso,
    });
    return {
      ok: false,
      status: "account_switched",
      executionChannel: "member_native_messaging_ipc",
      productionUnlocked: gate.unlocked,
      uploadCalls: 1,
      paidApiFallbackCount: 0,
      resubmitted: false,
      queryOnly: false,
      preservationState: "preserved_account_switched",
      preservedPriorTranscript: Boolean(priorTranscript),
      disclosure,
      transcript: priorTranscript,
      minutes: priorTranscript?.minutes ?? null,
      unintelligibleSegments: priorTranscript?.unintelligibleSegments ?? [],
      remoteSessionRef: binding.remoteSessionRef,
      requestKey,
      submissionPhase: "unsubmitted",
      message: msg,
      errorCode: HUB_ERROR_CODES.ACCOUNT_MISMATCH,
    };
  }

  if (
    resp.kind === "session_changed" ||
    (resp.remoteSessionRef && resp.remoteSessionRef !== binding.remoteSessionRef)
  ) {
    const msg = `检测到绑定的远端会话发生变更，已立即停止并 100% 保留已有转写与字幕结果。`;
    transitionSubmissionLifecycleInTx(db, {
      jobId: r06JobId,
      stepId: r06StepId,
      submissionPhase: "unsubmitted",
      evidenceSummary: msg,
      updatedAt: nowIso,
    });
    saveMemberRunRow(db, {
      projectId,
      requestKey,
      transcriptId: priorTranscript?.transcriptId ?? null,
      audioSha256: disclosure.audioSha256,
      remoteSessionRef: binding.remoteSessionRef,
      accountAlias: binding.accountAlias,
      status: "session_changed",
      submissionPhase: "unsubmitted",
      preservationState: "preserved_session_changed",
      minutes: priorTranscript?.minutes ?? null,
      disclosure,
      uploadCalls: 1,
      message: msg,
      updatedAt: nowIso,
    });
    return {
      ok: false,
      status: "session_changed",
      executionChannel: "member_native_messaging_ipc",
      productionUnlocked: gate.unlocked,
      uploadCalls: 1,
      paidApiFallbackCount: 0,
      resubmitted: false,
      queryOnly: false,
      preservationState: "preserved_session_changed",
      preservedPriorTranscript: Boolean(priorTranscript),
      disclosure,
      transcript: priorTranscript,
      minutes: priorTranscript?.minutes ?? null,
      unintelligibleSegments: priorTranscript?.unintelligibleSegments ?? [],
      remoteSessionRef: binding.remoteSessionRef,
      requestKey,
      submissionPhase: "unsubmitted",
      message: msg,
      errorCode: HUB_ERROR_CODES.CONTEXT_PROTECTION_REQUIRED,
    };
  }

  // 9. 取消 / 超限 / 结果不明 / 失败 -> 100% 保留已有转写/字幕/纪要！
  if (resp.kind === "cancelled" || resp.kind === "limit_exceeded") {
    const preservationState: AiStudioAudioPreservationState =
      resp.kind === "cancelled" ? "preserved_cancelled" : "preserved_limit_exceeded";
    const msg =
      resp.message ||
      (resp.kind === "cancelled"
        ? "已取消本次转写，原有转写与字幕结果已完整保留。"
        : "本次转写触发时长/数量上限，原有转写与字幕结果已完整保留。");
    transitionSubmissionLifecycleInTx(db, {
      jobId: r06JobId,
      stepId: r06StepId,
      submissionPhase: "unsubmitted",
      evidenceSummary: msg,
      updatedAt: nowIso,
    });
    saveMemberRunRow(db, {
      projectId,
      requestKey,
      transcriptId: priorTranscript?.transcriptId ?? null,
      audioSha256: disclosure.audioSha256,
      remoteSessionRef: binding.remoteSessionRef,
      accountAlias: binding.accountAlias,
      status: resp.kind,
      submissionPhase: "unsubmitted",
      preservationState,
      minutes: priorTranscript?.minutes ?? null,
      disclosure,
      uploadCalls: 1,
      message: msg,
      updatedAt: nowIso,
    });
    return {
      ok: false,
      status: resp.kind,
      executionChannel: "member_native_messaging_ipc",
      productionUnlocked: gate.unlocked,
      uploadCalls: 1,
      paidApiFallbackCount: 0,
      resubmitted: false,
      queryOnly: false,
      preservationState,
      preservedPriorTranscript: Boolean(priorTranscript),
      disclosure,
      transcript: priorTranscript,
      minutes: priorTranscript?.minutes ?? null,
      unintelligibleSegments: priorTranscript?.unintelligibleSegments ?? [],
      remoteSessionRef: binding.remoteSessionRef,
      requestKey,
      submissionPhase: "unsubmitted",
      message: msg,
      errorCode: resp.kind === "limit_exceeded" ? HUB_ERROR_CODES.RATE_LIMITED : null,
    };
  }

  if (resp.kind === "outcome_unknown") {
    const msg =
      resp.message ||
      `提交结果不明，已锁定防重投状态；请仅查询原会话（${binding.remoteSessionRef}），原有转写结果已保留。`;
    saveMemberRunRow(db, {
      projectId,
      requestKey,
      transcriptId: priorTranscript?.transcriptId ?? null,
      audioSha256: disclosure.audioSha256,
      remoteSessionRef: binding.remoteSessionRef,
      accountAlias: binding.accountAlias,
      status: "outcome_unknown",
      submissionPhase: "outcome_unknown",
      preservationState: "outcome_unknown_query_only",
      minutes: priorTranscript?.minutes ?? null,
      disclosure,
      uploadCalls: 1,
      message: msg,
      updatedAt: nowIso,
    });
    return {
      ok: false,
      status: "outcome_unknown",
      executionChannel: "member_native_messaging_ipc",
      productionUnlocked: gate.unlocked,
      uploadCalls: 1,
      paidApiFallbackCount: 0,
      resubmitted: false,
      queryOnly: true,
      preservationState: "outcome_unknown_query_only",
      preservedPriorTranscript: Boolean(priorTranscript),
      disclosure,
      transcript: priorTranscript,
      minutes: priorTranscript?.minutes ?? null,
      unintelligibleSegments: priorTranscript?.unintelligibleSegments ?? [],
      remoteSessionRef: binding.remoteSessionRef,
      requestKey,
      submissionPhase: "outcome_unknown",
      message: msg,
      errorCode: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
    };
  }

  if (resp.kind === "failed") {
    const msg = resp.message || "转写未完成，已保留原有转写结果。";
    transitionSubmissionLifecycleInTx(db, {
      jobId: r06JobId,
      stepId: r06StepId,
      submissionPhase: "unsubmitted",
      evidenceSummary: msg,
      updatedAt: nowIso,
    });
    return {
      ok: false,
      status: "failed",
      executionChannel: "member_native_messaging_ipc",
      productionUnlocked: gate.unlocked,
      uploadCalls: 1,
      paidApiFallbackCount: 0,
      resubmitted: false,
      queryOnly: false,
      preservationState: priorTranscript ? "preserved_cancelled" : "none",
      preservedPriorTranscript: Boolean(priorTranscript),
      disclosure,
      transcript: priorTranscript,
      minutes: priorTranscript?.minutes ?? null,
      unintelligibleSegments: priorTranscript?.unintelligibleSegments ?? [],
      remoteSessionRef: binding.remoteSessionRef,
      requestKey,
      submissionPhase: "unsubmitted",
      message: msg,
      errorCode: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
    };
  }

  // 10. 成功完成：严格校验片段时间点 [0, durationMs]、不可辨识标注及结构化纪要
  const rawSegments = resp.segments ?? [];
  if (rawSegments.length > MAX_AUDIO_SEGMENTS_PER_MEMBER_RUN) {
    const msg = `返回字幕片段数量（${rawSegments.length}）超过上限（${MAX_AUDIO_SEGMENTS_PER_MEMBER_RUN}），已保留原有转写结果。`;
    transitionSubmissionLifecycleInTx(db, {
      jobId: r06JobId,
      stepId: r06StepId,
      submissionPhase: "unsubmitted",
      evidenceSummary: msg,
      updatedAt: nowIso,
    });
    return {
      ok: false,
      status: "limit_exceeded",
      executionChannel: "member_native_messaging_ipc",
      productionUnlocked: gate.unlocked,
      uploadCalls: 1,
      paidApiFallbackCount: 0,
      resubmitted: false,
      queryOnly: false,
      preservationState: "preserved_limit_exceeded",
      preservedPriorTranscript: Boolean(priorTranscript),
      disclosure,
      transcript: priorTranscript,
      minutes: priorTranscript?.minutes ?? null,
      unintelligibleSegments: priorTranscript?.unintelligibleSegments ?? [],
      remoteSessionRef: binding.remoteSessionRef,
      requestKey,
      submissionPhase: "unsubmitted",
      message: msg,
      errorCode: HUB_ERROR_CODES.RATE_LIMITED,
    };
  }

  const minutes = validateMinutesAndActionItems(
    resp.minutes ?? { summary: resp.summaryText ?? "" },
    disclosure.durationMs,
  );
  const segValidation = validateTranscriptSegments(rawSegments, disclosure.durationMs);
  const unintelligibleSegments = extractUnintelligibleSegments(segValidation.segments);

  // 通过 AudioTranscriberEngine 的 controlled_transcribe 通道持久化完整记录
  const prevDriver = engine.hasControlledDriver();
  if (prevDriver) {
    // 使用独立临时引擎实例避免污染宿主可能注册的外部驱动
  }
  const persistEngine = new AudioTranscriberEngine(options.store, {
    clock,
    controlledDriver: () => ({
      transcriptText: resp.transcriptText ?? "",
      summaryText: minutes.summary || resp.summaryText || "",
      segments: [...rawSegments],
      remoteRef: binding.remoteSessionRef,
    }),
  });

  const persisted = await persistEngine.transcribeControlled({
    projectId,
    jobId: options.jobId ?? r06JobId,
    audioPath: options.audioPath,
    authorizedDirs: options.authorizedDirs,
    requireAuthorizedRoot: options.requireAuthorizedRoot ?? true,
    accountAlias: binding.accountAlias,
    destinationOrigin: disclosure.destinationOrigin,
    promptNote: options.promptNote,
    requestKey,
    maxSizeBytes: options.maxSizeBytes,
    maxDurationMs: options.maxDurationMs,
    mode: "controlled",
  });

  transitionSubmissionLifecycleInTx(db, {
    jobId: r06JobId,
    stepId: r06StepId,
    submissionPhase: "saved",
    remoteRef: binding.remoteSessionRef,
    evidenceSummary: `已完成转写、纪要与时间点核对（已核验 ${segValidation.verifiedCount} · 未知 ${segValidation.unknownCount} · 不可辨识 ${unintelligibleSegments.length}）。`,
    updatedAt: nowIso,
  });

  const enrichedTranscript: AiStudioAudioTranscriptView = {
    ...persisted.record,
    minutes,
    unintelligibleSegments,
    unintelligibleCount: unintelligibleSegments.length,
    preservationState: "none",
  };
  assertNoSensitiveLeakage(enrichedTranscript);

  saveMemberRunRow(db, {
    projectId,
    requestKey,
    transcriptId: enrichedTranscript.transcriptId,
    audioSha256: disclosure.audioSha256,
    remoteSessionRef: binding.remoteSessionRef,
    accountAlias: binding.accountAlias,
    status: "completed",
    submissionPhase: "saved",
    preservationState: "none",
    minutes,
    disclosure,
    uploadCalls: 1,
    message: `已完成录音转写、纪要与字幕校验（已核验时间点 ${segValidation.verifiedCount} · 未知 ${segValidation.unknownCount} · 不可辨识 ${unintelligibleSegments.length}）。`,
    updatedAt: nowIso,
  });

  return {
    ok: true,
    status: "completed",
    executionChannel: "member_native_messaging_ipc",
    productionUnlocked: gate.unlocked,
    uploadCalls: 1,
    paidApiFallbackCount: 0,
    resubmitted: false,
    queryOnly: false,
    preservationState: "none",
    preservedPriorTranscript: false,
    disclosure,
    transcript: enrichedTranscript,
    minutes,
    unintelligibleSegments,
    remoteSessionRef: binding.remoteSessionRef,
    requestKey,
    submissionPhase: "saved",
    message: `已完成录音转写与纪要（已核验时间点 ${segValidation.verifiedCount} · 未知 ${segValidation.unknownCount} · 不可辨识 ${unintelligibleSegments.length}）。`,
    errorCode: null,
  };
}
