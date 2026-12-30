import {
  AI_STUDIO_AUDIO_ORIGIN_LABELS,
  AI_STUDIO_AUDIO_STATUS_LABELS,
  type AiStudioAudioPreservationState,
  type AiStudioAudioTranscriptView,
  type HubSnapshot,
} from "../../shared/types.js";
import { renderIcon } from "../icons.js";
import type { PanelViewState } from "../types.js";
import { escapeHtml } from "../utils.js";

// V22 (#42) & R25 (#73): 录音转写、纪要、字幕导出与原音定位视图（browser-safe，零 node:* 依赖，日常文案不含工程标识）
const UNINTELLIGIBLE_UI_RE =
  /\[\s*(?:不可辨识|听不清|无法辨识|模糊不清|音质模糊|inaudible|unintelligible|unclear)\s*\]/i;

function formatBytes(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes)) return "未知";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function formatSeekMs(ms: number): string {
  const safe = Math.max(0, Math.round(ms));
  const totalSec = Math.floor(safe / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const rem = safe % 1000;
  const base =
    h > 0
      ? `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`
      : `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  return `${base}.${String(rem).padStart(3, "0")}`;
}

function preservationLabel(state: AiStudioAudioPreservationState): string {
  switch (state) {
    case "preserved_cancelled":
      return "本次操作已取消，先前已有的转写与字幕结果已完整保留。";
    case "preserved_limit_exceeded":
      return "本次操作超出时长或数量上限，先前已有的转写与字幕结果已完整保留。";
    case "preserved_account_switched":
      return "检测到账号变化，已暂停后续操作并完整保留原有转写与字幕结果。";
    case "preserved_session_changed":
      return "检测到会话发生变化，已暂停后续操作并完整保留原有转写与字幕结果。";
    case "outcome_unknown_query_only":
      return "上次提交结果尚未确认，已锁定仅查询原会话状态，不重复提交；原有结果已保留。";
    default:
      return "";
  }
}

function getActiveTranscript(
  state: PanelViewState,
  snapshot: HubSnapshot,
): AiStudioAudioTranscriptView | null {
  if (state.aiStudioAudioActiveTranscript) {
    return state.aiStudioAudioActiveTranscript;
  }
  const list = snapshot.aistudioAudioTranscripts ?? [];
  return list.length > 0 ? list[0]! : null;
}

function renderOriginTag(origin: AiStudioAudioTranscriptView["executionOrigin"]): string {
  const label = AI_STUDIO_AUDIO_ORIGIN_LABELS[origin] ?? origin;
  const cls =
    origin === "controlled_transcribe"
      ? "tag tag-ok"
      : origin === "web_handoff_import"
        ? "tag tag-warn"
        : "tag";
  return `<span class="${cls}" data-testid="aistudio-audio-origin-badge">${escapeHtml(label)}</span>`;
}

function renderMemberGateNotice(snapshot: HubSnapshot): string {
  const mc = snapshot.aistudio?.memberConnection;
  if (!mc || mc.state === "verified_bound") return "";
  if (mc.state === "r04_blocked") {
    return `
      <div class="notice notice-warn" data-patch-key="aistudio-audio-gate-notice" data-testid="aistudio-audio-gate-notice">
        <strong>会员网页直连暂不可用</strong>
        <div class="sub-text">受服务条款与连接组件审核限制，当前无法直接通过网页会员自动上传录音转写；不会自动切换到付费接口。仍可进行本地音频预检、上传范围核验、结果导入及字幕导出。</div>
      </div>
    `;
  }
  return `
    <div class="notice notice-warn" data-patch-key="aistudio-audio-gate-notice" data-testid="aistudio-audio-gate-notice">
      <strong>会员连接尚未就绪</strong>
      <div class="sub-text">${escapeHtml(mc.pauseReason ?? mc.stateLabel)}</div>
    </div>
  `;
}

function renderInspectionCard(state: PanelViewState): string {
  const insp = state.aiStudioAudioInspection;
  if (!insp) return "";
  const statusTag = insp.ok
    ? `<span class="tag tag-ok" data-testid="aistudio-audio-inspect-status">预检通过（零上传）</span>`
    : `<span class="tag tag-danger" data-testid="aistudio-audio-inspect-status">已拦截（零上传）</span>`;
  const blockersHtml =
    insp.blockers.length > 0
      ? `<ul class="flat-list" data-testid="aistudio-audio-blockers">${insp.blockers
          .map((b) => `<li class="sub-text">${escapeHtml(b)}</li>`)
          .join("")}</ul>`
      : "";
  return `
    <div class="card-section" data-patch-key="aistudio-audio-disclosure" data-testid="aistudio-audio-disclosure">
      <div class="row-nowrap">
        <strong>提交前核验披露</strong>
        ${statusTag}
      </div>
      <div class="kv-grid">
        <div class="kv-cell"><span>文件</span><strong>${escapeHtml(insp.fileName ?? "未通过")}</strong></div>
        <div class="kv-cell"><span>格式</span><strong>${escapeHtml(insp.format ? insp.format.toUpperCase() : "不支持/未知")}</strong></div>
        <div class="kv-cell"><span>体积</span><strong>${escapeHtml(formatBytes(insp.sizeBytes))}</strong></div>
        <div class="kv-cell"><span>真实时长</span><strong>${escapeHtml(insp.durationDisplay)}</strong></div>
      </div>
      <div class="sub-text">目标账号：${escapeHtml(insp.accountAlias)} · 外发目的地：${escapeHtml(insp.destinationOrigin)}</div>
      <div class="sub-text">SHA-256：${insp.audioSha256 ? escapeHtml(insp.audioSha256.slice(0, 16) + "…") : "未计算"} · 外部上传：${insp.externalUploadCount} · 付费 API 回退：${insp.paidApiFallbackCount}</div>
      ${blockersHtml}
    </div>
  `;
}

function renderUploadDisclosureCard(state: PanelViewState): string {
  const disc = state.aiStudioAudioUploadDisclosure;
  if (!disc) return "";
  const statusTag = disc.uploadAllowed
    ? `<span class="tag tag-ok">核验就绪</span>`
    : `<span class="tag tag-danger">已拦截（未上传）</span>`;
  const blockersHtml =
    disc.blockers.length > 0
      ? `<ul class="flat-list">${disc.blockers
          .map((b) => `<li class="sub-text">${escapeHtml(b)}</li>`)
          .join("")}</ul>`
      : "";
  const consentLabel =
    disc.consentState === "granted"
      ? "本人已确认授权"
      : disc.consentState === "refused"
        ? "本人已拒绝授权"
        : "等待本人确认";
  return `
    <div class="card-section" data-patch-key="aistudio-audio-upload-disclosure" data-testid="aistudio-audio-upload-disclosure" data-upload-allowed="${disc.uploadAllowed ? "true" : "false"}" data-upload-calls="${disc.uploadCalls}">
      <div class="row-nowrap">
        <strong>上传范围与计费披露</strong>
        ${statusTag}
      </div>
      <div class="sub-text">${escapeHtml(disc.uploadScopeSummary)}</div>
      <div class="kv-grid">
        <div class="kv-cell"><span>目标账号</span><strong>${escapeHtml(disc.accountAlias)}</strong></div>
        <div class="kv-cell"><span>计费状态</span><strong>${escapeHtml(disc.billingStateLabel)}</strong></div>
        <div class="kv-cell"><span>授权状态</span><strong>${escapeHtml(consentLabel)}</strong></div>
        <div class="kv-cell"><span>已执行上传</span><strong>${disc.uploadCalls} 次</strong></div>
      </div>
      ${blockersHtml}
    </div>
  `;
}

function renderMinutesCard(transcript: AiStudioAudioTranscriptView): string {
  const minutes = transcript.minutes;
  if (!minutes && !transcript.summaryText) return "";
  const summaryText = minutes?.summary || transcript.summaryText;
  const keyPointsHtml =
    minutes && minutes.keyPoints.length > 0
      ? `<ul class="flat-list">${minutes.keyPoints
          .map((kp) => `<li class="sub-text">${escapeHtml(kp)}</li>`)
          .join("")}</ul>`
      : "";
  const actionItemsHtml =
    minutes && minutes.actionItems.length > 0
      ? `
        <div class="sub-text"><strong>待办事项</strong></div>
        <div class="audio-segment-list">
          ${minutes.actionItems
            .map((item) => {
              const badge =
                item.timestampStatus === "verified" && item.startMs !== null
                  ? `<button type="button" class="tag tag-ok audio-inline-seek-btn" data-action="aistudio-audio-seek" data-seek-ms="${item.startMs}" data-transcript-id="${escapeHtml(transcript.transcriptId)}">${escapeHtml(item.timestampDisplay)}</button>`
                  : `<span class="tag tag-warn">时间未知</span>`;
              const unintBadge = item.unintelligible
                ? `<span class="tag tag-danger">不可辨识</span>`
                : "";
              const owner = item.owner ? ` · ${escapeHtml(item.owner)}` : "";
              return `<div class="audio-action-item">${badge} ${unintBadge}<span class="audio-segment-copy">${escapeHtml(item.text)}${owner}</span></div>`;
            })
            .join("")}
        </div>
      `
      : "";
  return `
    <div class="audio-summary-box" data-testid="aistudio-audio-minutes">
      <strong>纪要摘要</strong>
      <div data-testid="aistudio-audio-summary">${escapeHtml(summaryText)}</div>
      ${keyPointsHtml}
      ${actionItemsHtml}
    </div>
  `;
}

function renderClipReviewCard(
  transcript: AiStudioAudioTranscriptView,
  selectedIndex: number | null,
  seekMs: number | null,
): string {
  const effectiveSeekMs = seekMs ?? null;
  const seekReadout =
    effectiveSeekMs !== null
      ? `<div class="sub-text" data-testid="aistudio-audio-seek-readout" data-seek-ms="${effectiveSeekMs}">原音定位：<strong>${escapeHtml(formatSeekMs(effectiveSeekMs))}</strong>（${effectiveSeekMs} ms）</div>`
      : `<div class="sub-text" data-testid="aistudio-audio-seek-readout" data-seek-ms="">原音定位：尚未选择时间点</div>`;

  const playerHtml = `
    <div class="audio-player-wrap" data-testid="aistudio-audio-player-box">
      <audio class="audio-native-player" data-testid="aistudio-audio-player" controls preload="none" data-seek-ms="${effectiveSeekMs ?? ""}"></audio>
      ${seekReadout}
    </div>
  `;

  if (selectedIndex === null) {
    return `
      <div class="notice" data-patch-key="aistudio-audio-clip-review" data-testid="aistudio-audio-clip-review">
        ${playerHtml}
        <div>点击下方「已核验」时间点按钮，即可精准定位对应原音时间并复核片段内容。</div>
      </div>
    `;
  }
  const seg = transcript.segments.find((s) => s.segmentIndex === selectedIndex);
  if (!seg) return playerHtml;
  if (seg.timestampStatus !== "verified" || !seg.reviewRangeMs) {
    return `
      <div class="notice notice-warn" data-patch-key="aistudio-audio-clip-review" data-testid="aistudio-audio-clip-review">
        ${playerHtml}
        <strong>时间未知，无法定位片段</strong>
        <div class="sub-text">${escapeHtml(seg.validationNote ?? "原始时间点缺失或超出时长范围，不编造时间。")}</div>
      </div>
    `;
  }
  return `
    <div class="card-section audio-clip-review" data-patch-key="aistudio-audio-clip-review" data-testid="aistudio-audio-clip-review" data-start-ms="${seg.reviewRangeMs.startMs}" data-end-ms="${seg.reviewRangeMs.endMs}">
      ${playerHtml}
      <div class="row-nowrap">
        <strong>片段复核：${escapeHtml(seg.timestampDisplay)}</strong>
        <span class="tag tag-ok">已核验区间</span>
      </div>
      <div class="sub-text">原音频：${escapeHtml(transcript.audioDisplayLocation)} · SHA-256 ${escapeHtml(transcript.audioSha256.slice(0, 12))}…</div>
      <div class="sub-text">定位毫秒：${seg.reviewRangeMs.startMs} ms – ${seg.reviewRangeMs.endMs} ms（片段 ${seg.reviewRangeMs.durationMs} ms / 总时长 ${transcript.durationMs ?? "未知"} ms）</div>
      <div class="audio-clip-excerpt">${escapeHtml(seg.text)}</div>
    </div>
  `;
}

function renderActiveTranscriptCard(
  state: PanelViewState,
  transcript: AiStudioAudioTranscriptView,
): string {
  const statusLabel = AI_STUDIO_AUDIO_STATUS_LABELS[transcript.status] ?? transcript.status;
  const unintCount =
    transcript.unintelligibleCount ??
    transcript.segments.filter((s) => s.unintelligible || UNINTELLIGIBLE_UI_RE.test(s.text)).length;

  const preservationText =
    transcript.preservationState && transcript.preservationState !== "none"
      ? preservationLabel(transcript.preservationState)
      : "";
  const preservationHtml = preservationText
    ? `<div class="notice notice-warn" data-testid="aistudio-audio-preservation-notice">${escapeHtml(preservationText)}</div>`
    : "";

  const segmentsHtml =
    transcript.segments.length > 0
      ? `
        <div class="audio-segment-list" data-testid="aistudio-audio-segments">
          ${transcript.segments
            .map((seg) => {
              const isSelected = state.aiStudioAudioSelectedSegmentIndex === seg.segmentIndex;
              const isUnint = seg.unintelligible === true || UNINTELLIGIBLE_UI_RE.test(seg.text);
              const unintBadge = isUnint
                ? `<span class="tag tag-danger" data-testid="aistudio-audio-unintelligible-badge">不可辨识</span>`
                : "";
              if (seg.timestampStatus === "verified" && seg.startMs !== null) {
                return `
                  <button
                    type="button"
                    class="audio-segment-btn ${isSelected ? "audio-segment-active" : ""}"
                    data-action="aistudio-audio-seek"
                    data-transcript-id="${escapeHtml(transcript.transcriptId)}"
                    data-segment-index="${seg.segmentIndex}"
                    data-seek-ms="${seg.startMs}"
                    data-testid="aistudio-audio-seg-${seg.segmentIndex}"
                    aria-pressed="${isSelected ? "true" : "false"}"
                  >
                    <span class="tag tag-ok">${escapeHtml(seg.timestampDisplay)}</span>
                    ${unintBadge}
                    <span class="audio-segment-copy">
                      ${seg.label ? `<strong>${escapeHtml(seg.label)}</strong> · ` : ""}${escapeHtml(seg.text)}
                    </span>
                  </button>
                `;
              }
              return `
                <div
                  class="audio-segment-unknown"
                  data-testid="aistudio-audio-seg-${seg.segmentIndex}"
                  data-timestamp-status="unknown"
                >
                  <span class="tag tag-warn">时间未知</span>
                  ${unintBadge}
                  <span class="audio-segment-copy">
                    ${seg.label ? `<strong>${escapeHtml(seg.label)}</strong> · ` : ""}${escapeHtml(seg.text)}
                    ${seg.validationNote ? `<span class="sub-text">（${escapeHtml(seg.validationNote)}）</span>` : ""}
                  </span>
                </div>
              `;
            })
            .join("")}
        </div>
      `
      : `<p class="sub-text">暂无时间点片段。</p>`;

  const memberRun = state.aiStudioAudioMemberRun;
  const memberRunHtml = memberRun
    ? `<div class="notice ${memberRun.ok ? "notice-ok" : "notice-warn"}" role="status" data-patch-key="aistudio-audio-member-run" data-testid="aistudio-audio-member-run">
        <strong>会员通道状态：${escapeHtml(
          memberRun.status === "r04_blocked"
            ? "暂未开放自动转写"
            : memberRun.status === "upload_blocked"
              ? "上传前已拦截"
              : memberRun.status === "outcome_unknown"
                ? "结果未明 · 请仅查原会话"
                : memberRun.status === "completed"
                  ? "已完成转写"
                  : "已保留原结果",
        )}</strong>
        <div class="sub-text">已执行上传 ${memberRun.uploadCalls} 次 · 保留原转写：${memberRun.preservedPriorTranscript ? "是" : "否"} · ${escapeHtml(memberRun.message.replace(/NOT_RUN/g, "未实测"))}</div>
      </div>`
    : "";

  const displaySavedFile =
    state.aiStudioAudioLastSaveResult?.transcriptId === transcript.transcriptId
      ? state.aiStudioAudioLastSaveResult.fileName
      : transcript.savedFileName;
  const displaySavedSha =
    state.aiStudioAudioLastSaveResult?.transcriptId === transcript.transcriptId
      ? state.aiStudioAudioLastSaveResult.sha256
      : transcript.savedSha256;
  const savedInfo = displaySavedFile
    ? `<div class="sub-text" data-testid="aistudio-audio-saved-info">已保存：${escapeHtml(displaySavedFile)} · SHA-256 ${escapeHtml((displaySavedSha ?? "").slice(0, 12))}…</div>`
    : "";

  const errInfo =
    transcript.status === "failed" && transcript.errorMessage
      ? `<div class="notice notice-danger" role="alert" data-testid="aistudio-audio-record-error">${escapeHtml(transcript.errorMessage)}（原参数已保留）</div>`
      : "";

  return `
    <section class="card-section" data-patch-key="aistudio-audio-detail" data-testid="aistudio-audio-detail">
      <div class="row-nowrap">
        <strong>${escapeHtml(transcript.fileName)}</strong>
        ${renderOriginTag(transcript.executionOrigin)}
      </div>
      <div class="sub-text">
        状态：${escapeHtml(statusLabel)} · 时长：${escapeHtml(transcript.durationDisplay)} · 已核验 ${transcript.verifiedTimestampCount} · 未知 ${transcript.unknownTimestampCount} · 不可辨识 ${unintCount} · 外部上传：${transcript.externalUploadCount}
      </div>
      ${memberRunHtml}
      ${preservationHtml}
      ${errInfo}
      ${renderMinutesCard(transcript)}
      ${renderClipReviewCard(transcript, state.aiStudioAudioSelectedSegmentIndex, state.aiStudioAudioSeekMs)}
      <div class="sub-text"><strong>字幕时间点（点击定位原音）</strong></div>
      ${segmentsHtml}
      ${transcript.transcriptText ? `<details class="flat-details"><summary><span>完整转写正文</span><span class="sub-text">${transcript.transcriptText.length} 字</span></summary><div class="flat-item flat-item-subtle audio-transcript-text" data-testid="aistudio-audio-transcript-text">${escapeHtml(transcript.transcriptText)}</div></details>` : ""}
      <div class="action-row audio-export-row">
        <button type="button" class="btn-outline" data-action="aistudio-audio-save-srt" data-transcript-id="${escapeHtml(transcript.transcriptId)}" data-testid="aistudio-audio-save-srt-btn" ${state.busy ? "disabled" : ""}>导出 SRT 字幕</button>
        <button type="button" class="btn-outline" data-action="aistudio-audio-save-vtt" data-transcript-id="${escapeHtml(transcript.transcriptId)}" data-testid="aistudio-audio-save-vtt-btn" ${state.busy ? "disabled" : ""}>导出 VTT 字幕</button>
        <button type="button" class="btn-outline" data-action="aistudio-audio-save-minutes" data-transcript-id="${escapeHtml(transcript.transcriptId)}" data-testid="aistudio-audio-save-minutes-btn" ${state.busy ? "disabled" : ""}>导出纪要</button>
        <button type="button" class="btn-outline" data-action="aistudio-audio-save-md" data-transcript-id="${escapeHtml(transcript.transcriptId)}" data-testid="aistudio-audio-save-md-btn" ${state.busy ? "disabled" : ""}>保存 Markdown</button>
        <button type="button" class="btn-outline" data-action="aistudio-audio-save-json" data-transcript-id="${escapeHtml(transcript.transcriptId)}" data-testid="aistudio-audio-save-json-btn" ${state.busy ? "disabled" : ""}>保存 JSON</button>
      </div>
      ${savedInfo}
    </section>
  `;
}

export function renderAiStudioAudioView(
  state: PanelViewState,
  snapshot: HubSnapshot,
): string {
  const ai = snapshot.aistudio;
  const accountAlias = ai?.accountAlias || "未绑定";
  const list = snapshot.aistudioAudioTranscripts ?? [];
  const activeTranscript = getActiveTranscript(state, snapshot);

  const errBanner = state.aiStudioAudioError
    ? `<div class="notice notice-danger" role="alert" data-testid="aistudio-audio-error">${escapeHtml(state.aiStudioAudioError)}</div>`
    : "";
  const feedbackBanner = state.aiStudioAudioFeedback
    ? `<div class="notice" role="status" data-testid="aistudio-audio-feedback">${escapeHtml(state.aiStudioAudioFeedback)}</div>`
    : "";

  const listHtml =
    list.length > 0
      ? `
        <div class="slot-list" data-patch-key="aistudio-audio-list" data-testid="aistudio-audio-list">
          ${list
            .slice(0, 8)
            .map((item) => {
              const originLabel = AI_STUDIO_AUDIO_ORIGIN_LABELS[item.executionOrigin] ?? item.executionOrigin;
              return `
                <button
                  type="button"
                  class="slot-btn"
                  data-action="aistudio-audio-select"
                  data-transcript-id="${escapeHtml(item.transcriptId)}"
                  data-testid="aistudio-audio-item-${escapeHtml(item.transcriptId)}"
                >
                  ${renderIcon("wave")}
                  <span class="slot-copy">
                    <strong class="slot-title">${escapeHtml(item.fileName)}</strong>
                    <span class="slot-desc">${escapeHtml(originLabel)} · 已核验 ${item.verifiedTimestampCount} · 未知 ${item.unknownTimestampCount}</span>
                  </span>
                  ${renderIcon("next", "slot-chevron")}
                </button>
              `;
            })
            .join("")}
        </div>
      `
      : "";

  return `
    <div class="tool-detail" data-patch-key="aistudio-audio-view" data-testid="aistudio-audio-view">
      <div class="detail-head">
        <button type="button" class="icon-btn" data-action="aistudio-back-catalog" id="btn-aistudio-back-catalog" aria-label="返回 AI Studio 工具列表">${renderIcon("back")}</button>
        <div class="detail-title-group">
          <h2>录音转写与字幕</h2>
          <div class="sub-text">上传前核验授权目录、文件指纹与计费状态；时间点不编造，不可辨识片段清晰标注</div>
        </div>
      </div>

      ${renderMemberGateNotice(snapshot)}
      ${errBanner}
      ${feedbackBanner}

      <div class="card-section" data-patch-key="aistudio-audio-form">
        <div class="sub-text">目标账号：${escapeHtml(accountAlias)} · 外发目的地：https://aistudio.google.com/audio · 付费 API 回退：0</div>
        <div class="field-stack">
          <label class="field-label" for="aistudio-audio-path">授权音频文件路径</label>
          <input id="aistudio-audio-path" class="field-input" type="text" placeholder="WAV / MP3 / M4A / OGG / FLAC 本地绝对路径" value="${escapeHtml(state.aiStudioAudioPathInput)}" />
        </div>
        <div class="field-stack">
          <label class="field-label" for="aistudio-audio-auth-dir">已授权输入目录</label>
          <input id="aistudio-audio-auth-dir" class="field-input" type="text" placeholder="音频所在的授权目录绝对路径" value="${escapeHtml(state.aiStudioAudioAuthorizedDirInput)}" />
        </div>
        <label class="check-row" for="aistudio-audio-consent-checkbox">
          <input id="aistudio-audio-consent-checkbox" type="checkbox" data-action="aistudio-audio-consent-toggle" ${state.aiStudioAudioUserConsent ? "checked" : ""} />
          <span>确认仅上传上述单个音频文件（绝不上传同目录其他文件）</span>
        </label>
        <div class="action-row audio-export-row">
          <button type="button" class="btn-outline" data-action="aistudio-audio-inspect" data-testid="aistudio-audio-inspect-btn" ${state.busy ? "disabled" : ""}>预检音频</button>
          <button type="button" class="btn-outline" data-action="aistudio-audio-upload-disclosure" data-testid="aistudio-audio-disclosure-btn" ${state.busy ? "disabled" : ""}>查看上传披露</button>
          <button type="button" class="btn-solid" data-action="aistudio-audio-transcribe" data-testid="aistudio-audio-transcribe-btn" ${state.busy ? "disabled" : ""}>受控转写 / 准备接手</button>
        </div>
      </div>

      ${renderInspectionCard(state)}
      ${renderUploadDisclosureCard(state)}
      ${
        state.aiStudioAudioMemberRun
          ? `<div class="notice ${state.aiStudioAudioMemberRun.ok ? "notice-ok" : "notice-warn"}" role="status" data-patch-key="aistudio-audio-member-run-summary" data-testid="aistudio-audio-member-run-summary">${escapeHtml(state.aiStudioAudioMemberRun.message.replace(/NOT_RUN/g, "未实测"))}</div>`
          : ""
      }

      ${activeTranscript ? renderActiveTranscriptCard(state, activeTranscript) : ""}

      <details class="flat-details" data-patch-key="aistudio-audio-import-box">
        <summary><span>导入网页转写结果（人工网页接手）</span><span class="tag tag-warn">网页接手导入</span></summary>
        <div class="flat-item flat-item-subtle">
          <div class="field-stack">
            <label class="field-label" for="aistudio-audio-import-transcript">转写正文</label>
            <textarea id="aistudio-audio-import-transcript" class="field-textarea" placeholder="粘贴网页转写正文">${escapeHtml(state.aiStudioAudioImportTranscript)}</textarea>
          </div>
          <div class="field-stack">
            <label class="field-label" for="aistudio-audio-import-summary">摘要（可选）</label>
            <textarea id="aistudio-audio-import-summary" class="field-textarea" placeholder="粘贴核心摘要">${escapeHtml(state.aiStudioAudioImportSummary)}</textarea>
          </div>
          <div class="field-stack">
            <label class="field-label" for="aistudio-audio-import-segments">时间点 JSON 片段（可选）</label>
            <textarea id="aistudio-audio-import-segments" class="field-textarea" placeholder='[{"startMs":0,"endMs":2000,"text":"开场"}]'>${escapeHtml(state.aiStudioAudioImportSegmentsJson)}</textarea>
          </div>
          <div class="field-stack">
            <label class="field-label" for="aistudio-audio-import-receipt">回执哈希（可选，防重复导入）</label>
            <input id="aistudio-audio-import-receipt" class="field-input" type="text" placeholder="留空自动计算 SHA-256 去重" value="${escapeHtml(state.aiStudioAudioImportReceipt)}" />
          </div>
          <div class="action-row">
            <button type="button" class="btn-solid" data-action="aistudio-audio-import" data-testid="aistudio-audio-import-btn" ${state.busy ? "disabled" : ""}>导入并核验时间点</button>
          </div>
        </div>
      </details>

      ${listHtml}
    </div>
  `;
}
