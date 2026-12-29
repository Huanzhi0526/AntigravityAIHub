import {
  AI_STUDIO_AUDIO_ORIGIN_LABELS,
  AI_STUDIO_AUDIO_STATUS_LABELS,
  type AiStudioAudioTranscriptView,
  type HubSnapshot,
} from "../../shared/types.js";
import { renderIcon } from "../icons.js";
import type { PanelViewState } from "../types.js";
import { escapeHtml } from "../utils.js";

// V22 (#42): Dedicated Audio Transcription & Timestamped Summary Panel View (browser-safe, zero node:* imports)
function formatBytes(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes)) return "未知";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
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

function renderClipReviewCard(
  transcript: AiStudioAudioTranscriptView,
  selectedIndex: number | null,
): string {
  if (selectedIndex === null) {
    return `
      <div class="notice" data-patch-key="aistudio-audio-clip-review" data-testid="aistudio-audio-clip-review">
        点击下方「已核验」时间点锚点，即可定位并复核原音频片段区间。
      </div>
    `;
  }
  const seg = transcript.segments.find((s) => s.segmentIndex === selectedIndex);
  if (!seg) return "";
  if (seg.timestampStatus !== "verified" || !seg.reviewRangeMs) {
    return `
      <div class="notice notice-warn" data-patch-key="aistudio-audio-clip-review" data-testid="aistudio-audio-clip-review">
        <strong>时间未知，无法定位片段</strong>
        <div class="sub-text">${escapeHtml(seg.validationNote ?? "原始时间点缺失或超出时长范围，不编造时间。")}</div>
      </div>
    `;
  }
  return `
    <div class="card-section audio-clip-review" data-patch-key="aistudio-audio-clip-review" data-testid="aistudio-audio-clip-review" data-start-ms="${seg.reviewRangeMs.startMs}" data-end-ms="${seg.reviewRangeMs.endMs}">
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
  const segmentsHtml =
    transcript.segments.length > 0
      ? `
        <div class="audio-segment-list" data-testid="aistudio-audio-segments">
          ${transcript.segments
            .map((seg) => {
              const isSelected = state.aiStudioAudioSelectedSegmentIndex === seg.segmentIndex;
              if (seg.timestampStatus === "verified") {
                return `
                  <button
                    type="button"
                    class="audio-segment-btn ${isSelected ? "audio-segment-active" : ""}"
                    data-action="aistudio-audio-jump-segment"
                    data-transcript-id="${escapeHtml(transcript.transcriptId)}"
                    data-segment-index="${seg.segmentIndex}"
                    data-testid="aistudio-audio-seg-${seg.segmentIndex}"
                    aria-pressed="${isSelected ? "true" : "false"}"
                  >
                    <span class="tag tag-ok">${escapeHtml(seg.timestampDisplay)}</span>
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

  const savedInfo = transcript.savedFileName
    ? `<div class="sub-text" data-testid="aistudio-audio-saved-info">已保存：${escapeHtml(transcript.savedFileName)} · SHA-256 ${escapeHtml((transcript.savedSha256 ?? "").slice(0, 12))}…</div>`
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
        状态：${escapeHtml(statusLabel)} · 时长：${escapeHtml(transcript.durationDisplay)} · 已核验 ${transcript.verifiedTimestampCount} · 未知 ${transcript.unknownTimestampCount} · 外部上传：${transcript.externalUploadCount}
      </div>
      ${errInfo}
      ${transcript.summaryText ? `<div class="audio-summary-box" data-testid="aistudio-audio-summary"><strong>摘要</strong><div>${escapeHtml(transcript.summaryText)}</div></div>` : ""}
      ${renderClipReviewCard(transcript, state.aiStudioAudioSelectedSegmentIndex)}
      <div class="sub-text"><strong>时间点锚点</strong></div>
      ${segmentsHtml}
      ${transcript.transcriptText ? `<details class="flat-details"><summary><span>完整转写正文</span><span class="sub-text">${transcript.transcriptText.length} 字</span></summary><div class="flat-item flat-item-subtle audio-transcript-text" data-testid="aistudio-audio-transcript-text">${escapeHtml(transcript.transcriptText)}</div></details>` : ""}
      <div class="action-row">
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
          <h2>录音转写与摘要</h2>
          <div class="sub-text">提交前核验授权目录、音频格式与时长；时间点不编造，不确定即标「未知」</div>
        </div>
      </div>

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
        <div class="action-row">
          <button type="button" class="btn-outline" data-action="aistudio-audio-inspect" data-testid="aistudio-audio-inspect-btn" ${state.busy ? "disabled" : ""}>预检音频</button>
          <button type="button" class="btn-solid" data-action="aistudio-audio-transcribe" data-testid="aistudio-audio-transcribe-btn" ${state.busy ? "disabled" : ""}>受控转写 / 准备接手</button>
        </div>
      </div>

      ${renderInspectionCard(state)}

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
