import {
  AI_STUDIO_SPEECH_MODE_LABELS,
  type AiStudioSpeechMode,
  type AiStudioSpeechRunView,
  type HubSnapshot,
} from "../../shared/types.js";
import { renderIcon } from "../icons.js";
import type { PanelViewState } from "../types.js";
import { escapeHtml } from "../utils.js";

// V21 (#41): Browser-safe speech model & voice catalog options (kept aligned with speech-studio.ts)
export const PANEL_SPEECH_MODELS: ReadonlyArray<{
  modelId: string;
  label: string;
  maxSpeakers: number;
  maxChars: number;
  maxDurationSeconds: number;
}> = [
  {
    modelId: "gemini-2.5-flash-preview-tts",
    label: "Gemini 2.5 Flash Preview TTS（上限 4000 字 / 2 角色）",
    maxSpeakers: 2,
    maxChars: 4000,
    maxDurationSeconds: 180,
  },
  {
    modelId: "gemini-2.5-pro-preview-tts",
    label: "Gemini 2.5 Pro Preview TTS（上限 8000 字 / 4 角色）",
    maxSpeakers: 4,
    maxChars: 8000,
    maxDurationSeconds: 300,
  },
  {
    modelId: "gemini-tts",
    label: "Gemini TTS（目录别名，上限 3000 字 / 2 角色）",
    maxSpeakers: 2,
    maxChars: 3000,
    maxDurationSeconds: 120,
  },
];

export const PANEL_SPEECH_VOICES: ReadonlyArray<{ voiceId: string; label: string }> = [
  { voiceId: "Kore", label: "Kore（沉稳旁白）" },
  { voiceId: "Puck", label: "Puck（明快对白）" },
  { voiceId: "Charon", label: "Charon（低沉叙事）" },
  { voiceId: "Zephyr", label: "Zephyr（温和解说）" },
  { voiceId: "Aoede", label: "Aoede（清亮角色）" },
  { voiceId: "Fenrir", label: "Fenrir（厚重戏剧）" },
];

export interface AiStudioSpeechViewSlots {
  title: string;
  subtitle: string;
  surfaceStripHtml: string;
  capMetaHtml: string;
  riskNoticeHtml: string;
  legacyEditorHtml: string;
  entryUrl: string;
}

function formatDailySpeechAuditText(text: string): string {
  return text.replace(/NOT_RUN/g, "待人工实测");
}

function renderRunItem(run: AiStudioSpeechRunView): string {
  const statusClass =
    run.status === "succeeded"
      ? "tag tag-ok"
      : run.status === "failed"
        ? "tag tag-danger"
        : "tag tag-warn";
  const playableBadge = run.playableVerified
    ? `<span class="tag tag-ok" data-testid="aistudio-speech-playable-${escapeHtml(run.runId)}">可播放已核验</span>`
    : `<span class="tag" data-testid="aistudio-speech-playable-${escapeHtml(run.runId)}">未核验</span>`;
  const fileValidity = run.fileValidityStatus ?? (run.playableVerified ? "valid" : "not_generated");
  const fileValidityBadge =
    fileValidity === "valid"
      ? `<span class="tag tag-ok" data-testid="aistudio-speech-file-validity-${escapeHtml(run.runId)}">文件有效性：通过</span>`
      : fileValidity === "invalid"
        ? `<span class="tag tag-danger" data-testid="aistudio-speech-file-validity-${escapeHtml(run.runId)}">文件有效性：损坏</span>`
        : `<span class="tag" data-testid="aistudio-speech-file-validity-${escapeHtml(run.runId)}">文件有效性：未生成</span>`;
  const humanListeningBadge = `<span class="tag tag-warn" data-testid="aistudio-speech-human-listening-${escapeHtml(run.runId)}" data-human-audit-status="untested">人工试听：待人工实测</span>`;
  const speakerSummary = run.speakers
    .map((s) => `${s.roleName}→${s.voiceId}${s.readingStyle ? `(${s.readingStyle})` : ""}`)
    .join("、");
  return `
    <li class="flat-item speech-run-item" data-testid="aistudio-speech-run-${escapeHtml(run.runId)}">
      <div class="row-nowrap speech-run-head">
        <strong class="speech-wrap">${escapeHtml(run.runId)} · ${escapeHtml(run.modeLabel)}</strong>
        <span class="${statusClass}">${escapeHtml(run.statusLabel)}</span>
      </div>
      <div class="sub-text speech-wrap speech-badge-row">
        ${playableBadge}
        ${fileValidityBadge}
        ${humanListeningBadge}
      </div>
      <div class="sub-text speech-wrap">
        <span>平台来源：${escapeHtml(run.platformOrigin ?? "aistudio_web")}</span> ·
        <span>入口来源：${escapeHtml(run.executionOriginLabel)}</span> ·
        <span>模型：${escapeHtml(run.modelId)}</span> ·
        <span>任务：${escapeHtml(run.jobId)}</span>
      </div>
      <div class="sub-text speech-wrap">角色分配：${escapeHtml(speakerSummary || "无")} · 台词保序：${run.lineOrderPreserved !== false ? "是" : "否"}</div>
      ${
        run.fileName
          ? `<div class="sub-text speech-wrap">保存位置：${escapeHtml(run.audioPath ?? run.fileName)} · 格式 ${escapeHtml(run.format ?? "未知")} · 时长 ${run.durationMs ?? 0}ms · SHA-256 ${escapeHtml((run.sha256 ?? "").slice(0, 12))}…</div>
             <div class="speech-audio-preview" data-testid="aistudio-speech-audio-slot-${escapeHtml(run.runId)}">
               <audio class="speech-audio-player" controls preload="none" aria-label="试听 ${escapeHtml(run.fileName)}" data-testid="aistudio-speech-audio-player-${escapeHtml(run.runId)}"></audio>
               <span class="sub-text speech-wrap">已校验保存文件：${escapeHtml(run.fileName)}（真实音频播放与本地另存需宿主加载受管音频文件）</span>
             </div>`
          : `<div class="sub-text speech-wrap">${escapeHtml(run.playableReason || "尚无已核验音频文件")}</div>`
      }
      ${
        run.errorReason
          ? `<div class="notice notice-danger speech-wrap">${escapeHtml(run.errorReason)}</div>`
          : ""
      }
      <div class="sub-text speech-wrap">付费 API 回退：0 · 第三方供应商：0 · 自然度：待人工实测 · 角色区分度：待人工实测（${escapeHtml(formatDailySpeechAuditText(run.humanListeningEvaluation?.note ?? run.voiceQualityAudit.note))}）</div>
    </li>
  `;
}

export function renderAiStudioSpeechView(
  state: PanelViewState,
  snapshot: HubSnapshot,
  slots: AiStudioSpeechViewSlots,
): string {
  const mode: AiStudioSpeechMode = state.aiStudioSpeechMode;
  const modelId = state.aiStudioSpeechModelId;
  const modelInfo =
    PANEL_SPEECH_MODELS.find((m) => m.modelId === modelId) ?? PANEL_SPEECH_MODELS[0]!;
  const speakers = state.aiStudioSpeechSpeakers;
  const plan = state.aiStudioSpeechPlan;
  const runs = snapshot.aistudioSpeechRuns ?? [];
  const memberStatus = snapshot.aistudioSpeechMemberStatus;
  const memberGateState = memberStatus?.memberGateState ?? "r04_blocked";
  const memberGateLabel =
    memberStatus?.memberGateStateLabel ?? "R04 阻塞（未解锁生产会员连接）";
  const memberProductionUnlocked = memberStatus?.productionUnlocked ?? false;

  const memberStatusCardHtml = `
    <section
      class="card-section speech-card speech-member-card"
      data-patch-key="aistudio-speech-member-status"
      data-testid="aistudio-speech-member-status"
      data-gate-state="${escapeHtml(memberGateState)}"
      data-production-unlocked="${memberProductionUnlocked ? "true" : "false"}"
    >
      <div class="row-nowrap speech-run-head">
        <strong>R20 会员配音通道状态（aistudio_web）</strong>
        <span class="${memberProductionUnlocked ? "tag tag-ok" : "tag tag-warn"}" data-testid="aistudio-speech-member-gate-badge">${escapeHtml(memberGateLabel)}</span>
      </div>
      <div class="speech-badge-row">
        <span class="tag" data-testid="aistudio-speech-file-validity-badge">文件有效性：${escapeHtml(memberStatus?.defaultFileValidityStatus ?? "not_generated")}</span>
        <span class="tag tag-warn" data-testid="aistudio-speech-human-listening-badge" data-human-audit-status="untested">人工试听：待人工实测</span>
      </div>
      <div class="sub-text speech-wrap">
        支持模式：single_narrator / multi_speaker · 非破坏性版本化保存（失败/取消/换号绝不覆盖旧成品与原台词） · 结果不明仅查原任务对账不重投（R06） · 付费 API 回退：0 · 回环桥降级：0
      </div>
      ${
        !memberProductionUnlocked
          ? `<div class="notice notice-warn speech-wrap" role="status">当前生产在线配音受 R04 阻塞（尚未解除）：仅开放本地保序预览、受控试听校验与网页接手导入，严禁假装在线合成或回退开发者付费 API。</div>`
          : ""
      }
    </section>
  `;

  const speakerRowsHtml = speakers
    .map((sp, idx) => {
      const voiceOpts = PANEL_SPEECH_VOICES.map(
        (v) =>
          `<option value="${escapeHtml(v.voiceId)}" ${v.voiceId === sp.voiceId ? "selected" : ""}>${escapeHtml(v.label)}</option>`,
      ).join("");
      const canRemove = mode === "multi_speaker" && speakers.length > 2;
      return `
        <div class="speech-speaker-row" data-testid="aistudio-speech-speaker-row-${idx}">
          <input
            type="text"
            class="field-input speech-role-input"
            aria-label="角色名称 ${idx + 1}"
            data-speech-speaker-index="${idx}"
            data-speech-speaker-field="roleName"
            data-testid="aistudio-speech-role-${idx}"
            value="${escapeHtml(sp.roleName)}"
            placeholder="例如：旁白"
          />
          <select
            class="field-input speech-voice-select"
            aria-label="音色 ${idx + 1}"
            data-speech-speaker-index="${idx}"
            data-speech-speaker-field="voiceId"
            data-testid="aistudio-speech-voice-${idx}"
          >${voiceOpts}</select>
          <input
            type="text"
            class="field-input speech-reading-style-input"
            aria-label="语气风格 ${idx + 1}"
            data-speech-speaker-index="${idx}"
            data-speech-speaker-field="readingStyle"
            data-testid="aistudio-speech-reading-style-${idx}"
            value="${escapeHtml(sp.readingStyle ?? "")}"
            placeholder="语气/风格，如：沉稳叙事"
          />
          ${
            canRemove
              ? `<button type="button" class="btn-outline" data-action="aistudio-speech-remove-speaker" data-speaker-index="${idx}" ${state.busy ? "disabled" : ""}>移除</button>`
              : ""
          }
        </div>
      `;
    })
    .join("");

  const planHtml = plan
    ? `
      <div class="card-section speech-card" data-patch-key="aistudio-speech-preview-card" data-testid="aistudio-speech-preview-card">
        <div class="row-nowrap speech-run-head">
          <strong>角色分配预览（与 Agent 一致）</strong>
          <span class="tag" data-testid="aistudio-speech-plan-hash">${escapeHtml(plan.planHash)}</span>
        </div>
        <div class="sub-text speech-wrap">
          模式：${escapeHtml(plan.modeLabel)} · 模型：${escapeHtml(plan.modelId)} · 账号：${escapeHtml(plan.accountAlias)}
        </div>
        <div class="sub-text speech-wrap">
          字符：${plan.charCount} / ${plan.maxCharsPerRun} · 预估时长：${Math.ceil(plan.estimatedDurationMs / 1000)}s / ${plan.maxDurationSeconds}s
        </div>
        <div class="sub-text speech-wrap">计费条件：${escapeHtml(plan.billingCondition)}</div>
        <ul class="flat-list" data-testid="aistudio-speech-preview-speakers">
          ${plan.speakers
            .map(
              (s) => `
              <li class="sub-text speech-wrap">
                <strong>${escapeHtml(s.roleName)}</strong>（${escapeHtml(s.roleId)}）→ 音色 <strong>${escapeHtml(s.voiceId)}</strong>${s.readingStyle ? ` · 风格：${escapeHtml(s.readingStyle)}` : ""} · ${s.lineCount} 句 / ${s.charCount} 字
              </li>
            `,
            )
            .join("")}
        </ul>
        <div class="sub-text speech-wrap">台词顺序保留：是 · 角色映射完整：是 · 付费 API 回退：${plan.paidApiFallbackCount} · 第三方供应商调用：${plan.thirdPartyVendorCalls} · 人工试听：${escapeHtml(formatDailySpeechAuditText(plan.voiceQualityAudit.status))}（${escapeHtml(formatDailySpeechAuditText(plan.voiceQualityAudit.note))}）</div>
        ${
          plan.blockingReasons.length > 0
            ? `<div class="notice notice-warn speech-wrap" role="status">${plan.blockingReasons.map((r) => `<div>${escapeHtml(r)}</div>`).join("")}</div>`
            : ""
        }
      </div>
    `
    : "";

  const runsHtml =
    runs.length > 0
      ? `<ul class="flat-list" data-patch-key="aistudio-speech-runs" data-testid="aistudio-speech-runs">${runs.slice(0, 8).map(renderRunItem).join("")}</ul>`
      : `<p class="sub-text" data-patch-key="aistudio-speech-runs" data-testid="aistudio-speech-runs">暂无语音合成记录；可先预览角色分配，或创建待导入任务后按原任务导入音频。</p>`;

  const errHtml = state.aiStudioSpeechError
    ? `<div class="notice notice-danger speech-wrap" role="alert" data-testid="aistudio-speech-error">${escapeHtml(state.aiStudioSpeechError)}</div>`
    : "";
  const feedbackHtml = state.aiStudioSpeechFeedback
    ? `<div class="notice speech-wrap" role="status" data-testid="aistudio-speech-feedback">${escapeHtml(state.aiStudioSpeechFeedback)}</div>`
    : "";

  return `
    <div class="section-group speech-root" data-patch-key="aistudio-tool-editor-speech">
      <button type="button" class="btn-back" data-action="aistudio-back-catalog" id="btn-aistudio-back-catalog">
        ${renderIcon("back")}<span>全部功能</span>
      </button>
      <div class="section-group">
        <h2>${escapeHtml(slots.title)}</h2>
        <p>${escapeHtml(slots.subtitle)}</p>
      </div>
      ${slots.surfaceStripHtml}
      ${slots.capMetaHtml}
      ${slots.riskNoticeHtml}
      ${memberStatusCardHtml}

      <section class="card-section speech-card" data-patch-key="aistudio-speech-workbench" data-testid="aistudio-speech-workbench">
        <div class="row-nowrap speech-run-head">
          <h3>单人旁白与多人对白工作台</h3>
          <span class="tag">${escapeHtml(AI_STUDIO_SPEECH_MODE_LABELS[mode])}</span>
        </div>
        <div class="sub-text speech-wrap">付费 API 回退：0 · 第三方供应商调用：0 · 文件有效性由容器与 SHA-256 校验 · 人工试听自然度与角色区分度：待人工实测（需人工真实试听单独记录）</div>
        ${errHtml}
        ${feedbackHtml}

        <div class="speech-form-grid">
          <div class="field-stack">
            <label class="field-label" for="aistudio-speech-mode">模式</label>
            <select id="aistudio-speech-mode" class="field-input" data-testid="aistudio-speech-mode-select">
              <option value="single" ${mode === "single" ? "selected" : ""}>单人旁白（single_narrator）</option>
              <option value="multi_speaker" ${mode === "multi_speaker" ? "selected" : ""}>多人对白（multi_speaker）</option>
            </select>
          </div>
          <div class="field-stack">
            <label class="field-label" for="aistudio-speech-model">语音模型</label>
            <select id="aistudio-speech-model" class="field-input" data-testid="aistudio-speech-model-select">
              ${PANEL_SPEECH_MODELS.map(
                (m) =>
                  `<option value="${escapeHtml(m.modelId)}" ${m.modelId === modelId ? "selected" : ""}>${escapeHtml(m.label)}</option>`,
              ).join("")}
            </select>
          </div>
        </div>

        <div class="field-stack">
          <div class="row-nowrap speech-run-head">
            <label class="field-label">角色与音色分配（当前上限 ${modelInfo.maxSpeakers} 角色）</label>
            ${
              mode === "multi_speaker" && speakers.length < modelInfo.maxSpeakers
                ? `<button type="button" class="btn-outline" data-action="aistudio-speech-add-speaker" data-testid="aistudio-speech-add-speaker-btn" ${state.busy ? "disabled" : ""}>+ 添加角色</button>`
                : ""
            }
          </div>
          <div class="speech-speakers-list">${speakerRowsHtml}</div>
        </div>

        <div class="field-stack">
          <label class="field-label" for="aistudio-speech-style">朗读风格（可选）</label>
          <input
            id="aistudio-speech-style"
            type="text"
            class="field-input"
            data-testid="aistudio-speech-style-input"
            value="${escapeHtml(state.aiStudioSpeechStyleInput)}"
            placeholder="例如：温柔自然、节奏适中、像播客开场"
          />
        </div>

        <div class="field-stack">
          <label class="field-label" for="aistudio-speech-script">脚本正文（多人模式使用「角色名：台词」逐行填写）</label>
          <textarea
            id="aistudio-speech-script"
            class="field-textarea"
            data-testid="aistudio-speech-script-input"
            placeholder="例如：&#10;旁白：欢迎收听本集内容。&#10;小李：我们今天聊聊多角色配音。"
          >${escapeHtml(state.aiStudioSpeechScriptInput)}</textarea>
        </div>

        <div class="action-row speech-actions">
          <button type="button" class="btn-outline" data-action="aistudio-speech-preview" data-testid="aistudio-speech-preview-btn" ${state.busy ? "disabled" : ""}>预览角色分配</button>
          <button type="button" class="btn-solid" data-action="aistudio-speech-synthesize" data-testid="aistudio-speech-synthesize-btn" ${state.busy ? "disabled" : ""}>受控试听合成</button>
          <button type="button" class="btn-outline" data-action="aistudio-speech-create-waiting" data-testid="aistudio-speech-waiting-btn" ${state.busy ? "disabled" : ""}>创建待导入任务</button>
          ${
            state.canOpenLinks
              ? `<button type="button" class="btn-link" data-action="open-link" data-url="${escapeHtml(slots.entryUrl)}">打开 AI Studio 语音页</button>`
              : ""
          }
        </div>
      </section>

      ${planHtml}

      <section class="card-section speech-card" data-patch-key="aistudio-speech-import-card" data-testid="aistudio-speech-import-card">
        <h3>网页接手音频导入（按原任务校验）</h3>
        <div class="sub-text speech-wrap">只允许归属原 runId 与 jobId；自动校验真实 WAV/MP3/OGG 文件头。</div>
        <div class="speech-form-grid">
          <div class="field-stack">
            <label class="field-label" for="aistudio-speech-import-run-id">原任务 runId</label>
            <input id="aistudio-speech-import-run-id" type="text" class="field-input" data-testid="aistudio-speech-import-run-id" value="${escapeHtml(state.aiStudioSpeechImportRunId)}" placeholder="sp_..." />
          </div>
          <div class="field-stack">
            <label class="field-label" for="aistudio-speech-import-job-id">原任务 jobId</label>
            <input id="aistudio-speech-import-job-id" type="text" class="field-input" data-testid="aistudio-speech-import-job-id" value="${escapeHtml(state.aiStudioSpeechImportJobId)}" placeholder="job_speech_..." />
          </div>
        </div>
        <div class="field-stack">
          <label class="field-label" for="aistudio-speech-import-path">本地音频文件路径（WAV / MP3 / OGG）</label>
          <input id="aistudio-speech-import-path" type="text" class="field-input" data-testid="aistudio-speech-import-path" value="${escapeHtml(state.aiStudioSpeechImportPath)}" placeholder="填写已下载的本地音频绝对路径" />
        </div>
        <div class="action-row speech-actions">
          <button type="button" class="btn-solid" data-action="aistudio-speech-import" data-testid="aistudio-speech-import-btn" ${state.busy ? "disabled" : ""}>导入并校验音频</button>
        </div>
      </section>

      <section class="section-group">
        <h3>语音任务与样本记录</h3>
        ${runsHtml}
      </section>

      ${slots.legacyEditorHtml}
      <p class="sub-text">在 AI Studio 中使用；不会自动切换到开发者付费 API 或第三方 TTS 供应商。</p>
    </div>
  `;
}
