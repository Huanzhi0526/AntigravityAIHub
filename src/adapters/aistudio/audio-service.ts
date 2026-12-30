import path from "node:path";
import {
  HUB_ERROR_CODES,
  HubError,
  type AiStudioAudioExportFormat,
  type AiStudioAudioFormat,
  type AiStudioAudioInspectionResult,
  type AiStudioAudioMemberRunResult,
  type AiStudioAudioSaveResult,
  type AiStudioAudioSegmentInput,
  type AiStudioAudioTranscriptView,
  type AiStudioAudioUploadDisclosure,
  type HubErrorPayload,
} from "../../shared/index.js";
import type { AiStudioAdapter } from "./index.js";
import {
  attachMemberMetadataToTranscripts,
  buildAudioUploadDisclosure,
  runMemberAudioTranscription,
} from "./audio-member-channel.js";
import type {
  AudioExportConflictStrategy,
  AudioTranscriberEngine,
} from "./audio-transcriber.js";

/**
 * Issue #81 Stage 06: Unified AI Studio audio transcription service (split pilot).
 * Single source of truth shared by BOTH `hub_handoff` (agent/model+app) AND
 * `hub_app_aistudio_audio` (panel/app-only), eliminating inline dispatch duplication
 * in `src/server/snapshot.ts`.
 */

export const AISTUDIO_AUDIO_ACTIONS = [
  "audio_inspect",
  "audio_transcribe",
  "audio_import_transcript",
  "audio_save_transcript",
  "audio_list_transcripts",
  "audio_upload_disclosure",
  "audio_member_transcribe",
] as const;

export type AiStudioAudioAction = (typeof AISTUDIO_AUDIO_ACTIONS)[number];

const AUDIO_ACTION_SET: ReadonlySet<string> = new Set(AISTUDIO_AUDIO_ACTIONS);

export function isAiStudioAudioAction(action: string): action is AiStudioAudioAction {
  return AUDIO_ACTION_SET.has(action);
}

export interface AiStudioAudioActionRequest {
  action: AiStudioAudioAction;
  jobId?: string;
  accountAlias?: string;
  expectedAccountAlias?: string;
  targetModel?: string;
  promptText?: string;
  rawResultText?: string;
  requestKey?: string;
  audioPath?: string;
  destinationOrigin?: string;
  audioMaxSizeBytes?: number;
  audioMaxDurationMs?: number;
  audioMode?: "controlled" | "local_draft";
  transcriptId?: string;
  transcriptText?: string;
  summaryText?: string;
  audioSegments?: AiStudioAudioSegmentInput[];
  audioReceiptHash?: string;
  audioFormat?: AiStudioAudioFormat;
  audioSha256?: string;
  audioDurationMs?: number | null;
  audioSizeBytes?: number | null;
  audioSaveFormat?: AiStudioAudioExportFormat;
  audioExportConflictStrategy?: AudioExportConflictStrategy;
  audioFileName?: string;
  remoteAudioRef?: string;
  audioUserConsentGranted?: boolean;
  audioPriorTranscriptId?: string;
  audioExecutionChannel?: string;
}

export interface ExecuteAiStudioAudioActionParams {
  aiStudio: AiStudioAdapter;
  audioTranscriber: AudioTranscriberEngine;
  projectId: string;
  callerRole: "panel" | "agent";
  input: AiStudioAudioActionRequest;
  resolveAuthorizedAudioDirs: () => string[];
  resolveBaseOutputRoot: () => string | null;
  clock: () => Date;
}

export interface AiStudioAudioActionExecutionResult {
  ok: boolean;
  isError: boolean;
  summary: string;
  snapshotReason: string;
  audioInspection?: AiStudioAudioInspectionResult;
  audioUploadDisclosure?: AiStudioAudioUploadDisclosure;
  audioMemberRun?: AiStudioAudioMemberRunResult;
  audioTranscript?: AiStudioAudioTranscriptView;
  audioTranscripts: AiStudioAudioTranscriptView[];
  audioSaveResult?: AiStudioAudioSaveResult;
  idempotent?: boolean;
  error?: HubErrorPayload;
}

const AGENT_CONSENT_REQUIRED_MESSAGE =
  "Agent 不得代为断言用户音频上传授权（audioUserConsentGranted=true），需由用户在右侧栏本人确认后再执行。";

function hydrateSingleTranscript(
  aiStudio: AiStudioAdapter,
  transcript: AiStudioAudioTranscriptView,
): AiStudioAudioTranscriptView {
  return (
    attachMemberMetadataToTranscripts(aiStudio.store.getDatabase(), [transcript])[0] ??
    transcript
  );
}

function listHydratedTranscripts(
  aiStudio: AiStudioAdapter,
  audioTranscriber: AudioTranscriberEngine,
  projectId: string,
  limit = 20,
): AiStudioAudioTranscriptView[] {
  return attachMemberMetadataToTranscripts(
    aiStudio.store.getDatabase(),
    audioTranscriber.listTranscripts(projectId, limit),
  );
}

export async function executeAiStudioAudioAction(
  params: ExecuteAiStudioAudioActionParams,
): Promise<AiStudioAudioActionExecutionResult> {
  const {
    aiStudio,
    audioTranscriber,
    projectId,
    callerRole,
    input,
    resolveAuthorizedAudioDirs,
    resolveBaseOutputRoot,
    clock,
  } = params;
  const overview = aiStudio.getOverviewDetail(projectId);
  const resolvedAccountAlias =
    input.accountAlias ?? input.expectedAccountAlias ?? overview.accountAlias;

  if (input.action === "audio_list_transcripts") {
    const audioTranscripts = listHydratedTranscripts(aiStudio, audioTranscriber, projectId, 20);
    return {
      ok: true,
      isError: false,
      summary: `当前上下文共 ${audioTranscripts.length} 条录音转写记录（外部上传=0 · 付费 API 回退=0）。`,
      snapshotReason: `已读取 ${audioTranscripts.length} 条录音转写记录。`,
      audioTranscripts,
    };
  }

  // R25 (#73) + Issue #81 Stage 06: Upload disclosure with strict Agent consent narrowing
  if (input.action === "audio_upload_disclosure") {
    if (!input.audioPath || !input.audioPath.trim()) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "生成上传披露必须提供本地绝对文件路径（audioPath）。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请选择授权目录内的 WAV/MP3/M4A/OGG/FLAC 音频文件。",
      });
    }
    const agentSelfAssertedConsent =
      callerRole === "agent" && input.audioUserConsentGranted === true;
    const effectiveConsent: boolean | undefined = agentSelfAssertedConsent
      ? undefined
      : input.audioUserConsentGranted;
    const audioUploadDisclosure = buildAudioUploadDisclosure({
      projectId,
      audioPath: input.audioPath,
      authorizedDirs: resolveAuthorizedAudioDirs(),
      requireAuthorizedRoot: true,
      accountAlias: resolvedAccountAlias,
      destinationOrigin: input.destinationOrigin,
      maxSizeBytes: input.audioMaxSizeBytes,
      maxDurationMs: input.audioMaxDurationMs,
      userConsentGranted: effectiveConsent,
      memberConnector: aiStudio.memberConnector,
      requiredModel: input.targetModel,
      executionChannel: input.audioExecutionChannel,
    });
    const audioTranscripts = listHydratedTranscripts(aiStudio, audioTranscriber, projectId, 20);

    if (agentSelfAssertedConsent) {
      const blockedDisclosure: AiStudioAudioUploadDisclosure = {
        ...audioUploadDisclosure,
        uploadAllowed: false,
        uploadCalls: 0,
        paidApiFallbackCount: 0,
        userConsentGranted: false,
        consentState: "pending",
        blockers: [AGENT_CONSENT_REQUIRED_MESSAGE, ...audioUploadDisclosure.blockers],
        errorCode: HUB_ERROR_CODES.CONFIRMATION_REQUIRED,
      };
      return {
        ok: false,
        isError: true,
        summary: `上传前披露已阻止（上传次数=0）：${AGENT_CONSENT_REQUIRED_MESSAGE}`,
        snapshotReason: "Agent 自断言上传授权已拦截（零上传）。",
        audioUploadDisclosure: blockedDisclosure,
        audioTranscripts,
        error: {
          code: HUB_ERROR_CODES.CONFIRMATION_REQUIRED,
          message: AGENT_CONSENT_REQUIRED_MESSAGE,
          retryable: false,
          possibleCharge: false,
          nextAction: "请提示用户在右侧栏确认本次单文件上传授权。",
        },
      };
    }

    return {
      ok: audioUploadDisclosure.uploadAllowed,
      isError: !audioUploadDisclosure.uploadAllowed,
      summary: audioUploadDisclosure.uploadAllowed
        ? `上传前核验通过：${audioUploadDisclosure.uploadScopeSummary}（账号 ${audioUploadDisclosure.accountAlias} · ${audioUploadDisclosure.billingStateLabel} · 上传次数=0）。`
        : `上传前披露已阻止（上传次数=0）：${audioUploadDisclosure.blockers.join("；")}`,
      snapshotReason: audioUploadDisclosure.uploadAllowed
        ? `上传前披露就绪：${audioUploadDisclosure.fileName}`
        : `上传前披露已拦截（零上传）：${audioUploadDisclosure.blockers[0] ?? "未获授权或门禁受限"}`,
      audioUploadDisclosure,
      audioTranscripts,
      ...(audioUploadDisclosure.uploadAllowed
        ? {}
        : {
            error: {
              code: (audioUploadDisclosure.errorCode ?? HUB_ERROR_CODES.AUTO_RUN_UNAVAILABLE) as HubErrorPayload["code"],
              message: audioUploadDisclosure.blockers[0] ?? "上传前核验未通过。",
              retryable: false,
              possibleCharge: false,
              nextAction: "请先确认文件授权范围、账号计费状态及用户上传许可。",
            },
          }),
    };
  }

  // R25 (#73) + Issue #81 Stage 06: Member-channel transcription with Agent consent narrowing
  if (input.action === "audio_member_transcribe") {
    if (!input.audioPath || !input.audioPath.trim()) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "发起会员通道录音转写必须提供本地绝对文件路径（audioPath）。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请选择授权目录内的 WAV/MP3/M4A/OGG/FLAC 音频文件。",
      });
    }
    const reqKey = input.requestKey?.trim() || `audm_${Date.now().toString(36)}`;
    if (callerRole === "agent" && input.audioUserConsentGranted === true) {
      const disclosure = buildAudioUploadDisclosure({
        projectId,
        audioPath: input.audioPath,
        authorizedDirs: resolveAuthorizedAudioDirs(),
        requireAuthorizedRoot: true,
        accountAlias: resolvedAccountAlias,
        destinationOrigin: input.destinationOrigin,
        maxSizeBytes: input.audioMaxSizeBytes,
        maxDurationMs: input.audioMaxDurationMs,
        userConsentGranted: undefined,
        memberConnector: aiStudio.memberConnector,
        requiredModel: input.targetModel,
        executionChannel: input.audioExecutionChannel,
      });
      const blockedDisclosure: AiStudioAudioUploadDisclosure = {
        ...disclosure,
        uploadAllowed: false,
        uploadCalls: 0,
        paidApiFallbackCount: 0,
        userConsentGranted: false,
        consentState: "pending",
        blockers: [AGENT_CONSENT_REQUIRED_MESSAGE, ...disclosure.blockers],
        errorCode: HUB_ERROR_CODES.CONFIRMATION_REQUIRED,
      };
      const audioMemberRun: AiStudioAudioMemberRunResult = {
        ok: false,
        status: "upload_blocked",
        executionChannel: "none",
        productionUnlocked: false,
        uploadCalls: 0,
        paidApiFallbackCount: 0,
        resubmitted: false,
        queryOnly: false,
        preservationState: "none",
        preservedPriorTranscript: false,
        disclosure: blockedDisclosure,
        transcript: null,
        minutes: null,
        unintelligibleSegments: [],
        remoteSessionRef: null,
        requestKey: reqKey,
        submissionPhase: "unsubmitted",
        message: AGENT_CONSENT_REQUIRED_MESSAGE,
        errorCode: HUB_ERROR_CODES.CONFIRMATION_REQUIRED,
      };
      const audioTranscripts = listHydratedTranscripts(aiStudio, audioTranscriber, projectId, 20);
      return {
        ok: false,
        isError: true,
        summary: AGENT_CONSENT_REQUIRED_MESSAGE,
        snapshotReason: "Agent 自断言上传授权已拦截（零上传）。",
        audioUploadDisclosure: blockedDisclosure,
        audioMemberRun,
        audioTranscripts,
        error: {
          code: HUB_ERROR_CODES.CONFIRMATION_REQUIRED,
          message: AGENT_CONSENT_REQUIRED_MESSAGE,
          retryable: false,
          possibleCharge: false,
          nextAction: "请提示用户在右侧栏本人确认上传授权。",
        },
      };
    }

    const audioMemberRun = await runMemberAudioTranscription({
      store: aiStudio.store,
      memberConnector: aiStudio.memberConnector,
      audioTranscriber,
      projectId,
      jobId: input.jobId,
      requestKey: reqKey,
      audioPath: input.audioPath,
      authorizedDirs: resolveAuthorizedAudioDirs(),
      requireAuthorizedRoot: true,
      accountAlias: resolvedAccountAlias,
      destinationOrigin: input.destinationOrigin,
      requiredModel: input.targetModel,
      executionChannel: input.audioExecutionChannel,
      promptNote: input.promptText,
      maxSizeBytes: input.audioMaxSizeBytes,
      maxDurationMs: input.audioMaxDurationMs,
      userConsentGranted: input.audioUserConsentGranted === true,
      priorTranscriptId: input.audioPriorTranscriptId,
      clock,
    });
    const audioTranscript = audioMemberRun.transcript
      ? hydrateSingleTranscript(aiStudio, audioMemberRun.transcript)
      : undefined;
    const audioTranscripts = listHydratedTranscripts(aiStudio, audioTranscriber, projectId, 20);
    return {
      ok: audioMemberRun.ok,
      isError: !audioMemberRun.ok,
      summary: audioMemberRun.message,
      snapshotReason: audioMemberRun.message,
      audioUploadDisclosure: audioMemberRun.disclosure,
      audioMemberRun,
      ...(audioTranscript ? { audioTranscript } : {}),
      audioTranscripts,
      ...(audioMemberRun.ok
        ? {}
        : {
            error: {
              code: (audioMemberRun.errorCode ?? HUB_ERROR_CODES.AUTO_RUN_UNAVAILABLE) as HubErrorPayload["code"],
              message: audioMemberRun.message,
              retryable: false,
              possibleCharge: audioMemberRun.status === "outcome_unknown",
              nextAction:
                audioMemberRun.status === "outcome_unknown"
                  ? "请仅查询原会话状态，切勿重复上传或重投。"
                  : "请确认条款放行、会员连接核验与上传授权。",
            },
          }),
    };
  }

  if (input.action === "audio_inspect") {
    if (!input.audioPath || !input.audioPath.trim()) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "音频预检必须提供本地绝对文件路径（audioPath）。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请选择授权目录内的 WAV/MP3/M4A/OGG/FLAC 音频文件。",
      });
    }
    const audioInspection = audioTranscriber.inspect({
      audioPath: input.audioPath,
      authorizedDirs: resolveAuthorizedAudioDirs(),
      requireAuthorizedRoot: true,
      accountAlias: resolvedAccountAlias,
      destinationOrigin: input.destinationOrigin,
      maxSizeBytes: input.audioMaxSizeBytes,
      maxDurationMs: input.audioMaxDurationMs,
      throwIfBlocked: false,
    });
    const audioTranscripts = listHydratedTranscripts(aiStudio, audioTranscriber, projectId, 20);
    return {
      ok: audioInspection.ok,
      isError: !audioInspection.ok,
      summary: audioInspection.ok
        ? `音频预检通过：${audioInspection.fileName}（${audioInspection.format?.toUpperCase()} · 时长 ${audioInspection.durationDisplay} · 账号 ${audioInspection.accountAlias} · 目的地 ${audioInspection.destinationOrigin} · 外部上传=0）。`
        : `音频预检已拦截（零上传）：${audioInspection.blockers.join("；")}`,
      snapshotReason: audioInspection.ok
        ? `音频预检通过：${audioInspection.fileName}`
        : `音频预检已拦截：${audioInspection.blockers[0] ?? "未通过授权或格式校验"}`,
      audioInspection,
      audioTranscripts,
      ...(audioInspection.ok
        ? {}
        : {
            error: {
              code: (audioInspection.errorCode ?? HUB_ERROR_CODES.PATH_FORBIDDEN) as HubErrorPayload["code"],
              message: audioInspection.blockers[0] ?? "音频预检未通过。",
              retryable: false,
              possibleCharge: false,
              nextAction: "请确认文件位于已授权目录内、格式受支持且未超体积/时长限制。",
            },
          }),
    };
  }

  if (input.action === "audio_transcribe") {
    if (!input.audioPath || !input.audioPath.trim()) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "发起录音转写必须提供本地绝对文件路径（audioPath）。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请先通过预检核对授权音频文件。",
      });
    }
    const transcribed = await audioTranscriber.transcribeControlled({
      projectId,
      jobId: input.jobId,
      audioPath: input.audioPath,
      authorizedDirs: resolveAuthorizedAudioDirs(),
      requireAuthorizedRoot: true,
      accountAlias: resolvedAccountAlias,
      destinationOrigin: input.destinationOrigin,
      promptNote: input.promptText,
      requestKey: input.requestKey,
      maxSizeBytes: input.audioMaxSizeBytes,
      maxDurationMs: input.audioMaxDurationMs,
      mode: input.audioMode,
    });
    const audioTranscript = hydrateSingleTranscript(aiStudio, transcribed.record);
    const audioTranscripts = listHydratedTranscripts(aiStudio, audioTranscriber, projectId, 20);
    const isFailed = audioTranscript.status === "failed";
    return {
      ok: !isFailed,
      isError: isFailed,
      summary: isFailed
        ? `受控转写失败（已保留记录与原参数，零上传）：${audioTranscript.errorMessage ?? "驱动异常"}`
        : transcribed.idempotent
          ? `幂等命中已有转写记录 [${audioTranscript.transcriptId}]（${audioTranscript.executionOriginLabel}，无重复写入）。`
          : `录音转写 [${audioTranscript.transcriptId}]（${audioTranscript.executionOriginLabel} · ${audioTranscript.statusLabel}）：已核验时间点=${audioTranscript.verifiedTimestampCount} · 未知=${audioTranscript.unknownTimestampCount} · 外部上传=0。`,
      snapshotReason: isFailed
        ? `受控转写失败已保留：${audioTranscript.errorMessage ?? "驱动异常"}`
        : `录音转写记录已保存（${audioTranscript.executionOriginLabel} · ${audioTranscript.statusLabel}）`,
      audioInspection: transcribed.inspection,
      audioTranscript,
      audioTranscripts,
      idempotent: transcribed.idempotent,
      ...(isFailed
        ? {
            error: {
              code: (audioTranscript.errorCode ?? HUB_ERROR_CODES.ADAPTER_UNAVAILABLE) as HubErrorPayload["code"],
              message: audioTranscript.errorMessage ?? "受控转写失败。",
              retryable: true,
              possibleCharge: false,
              nextAction: "已保留原音频与失败记录；可检查受控驱动或改走网页接手导入。",
            },
          }
        : {}),
    };
  }

  if (input.action === "audio_import_transcript") {
    const imported = audioTranscriber.importWebHandoffTranscript({
      projectId,
      jobId: input.jobId,
      transcriptId: input.transcriptId,
      audioPath: input.audioPath,
      authorizedDirs: resolveAuthorizedAudioDirs(),
      requireAuthorizedRoot: true,
      fileName: input.audioFileName,
      audioFormat: input.audioFormat,
      audioSha256: input.audioSha256,
      durationMs: input.audioDurationMs,
      sizeBytes: input.audioSizeBytes,
      accountAlias: resolvedAccountAlias,
      destinationOrigin: input.destinationOrigin,
      transcriptText: input.transcriptText ?? input.rawResultText ?? "",
      summaryText: input.summaryText,
      segments: input.audioSegments,
      receiptHash: input.audioReceiptHash,
      requestKey: input.requestKey,
      remoteRef: input.remoteAudioRef,
    });
    const audioTranscript = hydrateSingleTranscript(aiStudio, imported.record);
    const audioTranscripts = listHydratedTranscripts(aiStudio, audioTranscriber, projectId, 20);
    return {
      ok: true,
      isError: false,
      summary: imported.idempotent
        ? `检测到重复回执（幂等去重，未重复写入/计次）：[${audioTranscript.transcriptId}]（${audioTranscript.executionOriginLabel}）。`
        : `已导入网页转写结果 [${audioTranscript.transcriptId}]（来源：${audioTranscript.executionOriginLabel} · 已核验时间点=${audioTranscript.verifiedTimestampCount} · 未知=${audioTranscript.unknownTimestampCount}）。`,
      snapshotReason: imported.idempotent
        ? `重复回执幂等命中 [${audioTranscript.transcriptId}]`
        : `已导入网页接手转写结果 [${audioTranscript.transcriptId}]`,
      audioTranscript,
      audioTranscripts,
      idempotent: imported.idempotent,
    };
  }

  // audio_save_transcript: hydrate member minutes BEFORE exporting minutes_md / json
  if (!input.transcriptId) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "保存转写结果必须提供 transcriptId。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请先选择一条录音转写记录。",
    });
  }
  const baseOutputRoot = resolveBaseOutputRoot();
  if (!baseOutputRoot) {
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: "当前未配置默认保存目录，无法写入转写文件。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请在「设置 → 存储」中配置默认保存目录后重试。",
    });
  }
  const hydratedBeforeSave = hydrateSingleTranscript(
    aiStudio,
    audioTranscriber.getTranscript(projectId, input.transcriptId),
  );
  const outputDir = path.join(baseOutputRoot, "audio-transcripts");
  const savedRes = audioTranscriber.saveTranscript({
    projectId,
    transcriptId: input.transcriptId,
    outputDir,
    format: input.audioSaveFormat ?? "md",
    minutes: hydratedBeforeSave.minutes ?? null,
    conflictStrategy: input.audioExportConflictStrategy ?? "rename",
  });
  const audioTranscript = hydrateSingleTranscript(aiStudio, savedRes.record);
  const audioTranscripts = listHydratedTranscripts(aiStudio, audioTranscriber, projectId, 20);
  return {
    ok: true,
    isError: false,
    summary: `已原子保存转写与时间点摘要：${savedRes.saved.fileName}（${savedRes.saved.sizeBytes} B · SHA-256 ${savedRes.saved.sha256.slice(0, 12)}…）。`,
    snapshotReason: `已原子保存转写文件 ${savedRes.saved.fileName}`,
    audioTranscript,
    audioTranscripts,
    audioSaveResult: savedRes.saved,
  };
}

export function formatAiStudioAudioResultAsText(result: {
  audioInspection?: AiStudioAudioInspectionResult;
  audioTranscript?: AiStudioAudioTranscriptView;
  audioSaveResult?: AiStudioAudioSaveResult;
  audioUploadDisclosure?: AiStudioAudioUploadDisclosure;
  audioMemberRun?: AiStudioAudioMemberRunResult;
}): string[] {
  const lines: string[] = [];
  if (result.audioInspection) {
    const insp = result.audioInspection;
    lines.push(
      `音频预检：${insp.ok ? "通过" : "已拦截"} · 文件=${insp.fileName ?? "未知"} · 格式=${insp.format ?? "未知"} · 时长=${insp.durationDisplay} · 账号=${insp.accountAlias} · 目的地=${insp.destinationOrigin} · 外部上传=0 · 付费 API 回退=0`,
    );
    if (insp.blockers.length > 0) {
      lines.push(`预检阻塞项：${insp.blockers.join("；")}`);
    }
  }
  if (result.audioTranscript) {
    const tr = result.audioTranscript;
    lines.push(
      `录音转写 [${tr.transcriptId}]（${tr.executionOriginLabel} · ${tr.statusLabel}）：已核验时间点=${tr.verifiedTimestampCount} · 未知=${tr.unknownTimestampCount} · 外部上传=${tr.externalUploadCount}`,
    );
  }
  if (result.audioSaveResult) {
    const sr = result.audioSaveResult;
    const cueInfo =
      sr.cueCount !== undefined
        ? ` · 字幕条=${sr.cueCount} · 跳过未知=${sr.skippedUnknownCount ?? 0}`
        : "";
    lines.push(
      `已保存转写/字幕：${sr.fileName}（${sr.format} · ${sr.sizeBytes} B${cueInfo} · SHA-256 ${sr.sha256.slice(0, 12)}…）`,
    );
  }
  if (result.audioUploadDisclosure) {
    const d = result.audioUploadDisclosure;
    lines.push(
      `上传前披露：${d.uploadAllowed ? "允许上传" : "已拦截"} · 范围=${d.uploadScopeSummary} · 账号=${d.accountAlias} · 计费=${d.billingStateLabel} · 授权=${d.consentState} · 上传次数=${d.uploadCalls}`,
    );
  }
  if (result.audioMemberRun) {
    const mr = result.audioMemberRun;
    lines.push(
      `会员通道转写状态：${mr.status} · 生产解锁=${mr.productionUnlocked ? "是" : "否"} · 上传次数=${mr.uploadCalls} · 保留原结果=${mr.preservedPriorTranscript ? "是" : "否"} · 仅查原会话=${mr.queryOnly ? "是" : "否"}`,
    );
  }
  return lines;
}
