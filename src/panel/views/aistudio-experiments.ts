import { renderIcon } from "../icons.js";
import { renderAiStudioMusicMemberSection } from "./aistudio-music-member.js";
import { renderAiStudioVideoMemberCards } from "./aistudio-video-member.js";
import { renderAiStudioExperimentsMemberSection } from "./aistudio-experiments-member.js";
import type { PanelViewState } from "../types.js";
import { escapeHtml, formatBytes } from "../utils.js";
import {
  AI_STUDIO_BILLING_BOUNDARY_LABELS,
  AI_STUDIO_EXPERIMENT_AVAILABILITY_LABELS,
  type AiStudioExperimentAvailability,
  type AiStudioExperimentEntryId,
  type AiStudioExperimentEntryMatrixItem,
  type AiStudioExperimentMediaKind,
  type AiStudioExperimentRecordView,
  type AiStudioExperimentToolTab,
  type HubSnapshot,
} from "../../shared/types.js";

// ============================================================
// V24 (#44) AI Studio Music (Lyria), Video, Live & Experiments
// Browser-safe renderer (ZERO node:* imports, all type="button")
// ============================================================

const TAB_HEADERS: Record<
  AiStudioExperimentToolTab,
  { title: string; subtitle: string; defaultEntryId: AiStudioExperimentEntryId; promptPlaceholder: string }
> = {
  music: {
    title: "音乐创作 · Lyria",
    subtitle: "原创配乐、曲风与器乐生成（WAV / MP3 试听校验，严格区分付费 API 与 Flow）",
    defaultEntryId: "lyria_music",
    promptPlaceholder: "描述曲风、节奏、情绪、乐器与使用场景（仅保存在本地草稿或交接引用）",
  },
  video: {
    title: "视频生成与理解 · AI Studio",
    subtitle: "MP4 / WebM 预览校验与结构化分析导入（与 Flow Veo 积分池严格隔离）",
    defaultEntryId: "aistudio_video_gen_understand",
    promptPlaceholder: "描述镜头意图、分析要求或需要提取的时间点信息",
  },
  experiments: {
    title: "实时交互与开发实验",
    subtitle: "Live 实时交互 / Build 原型构建 / Agents 实验可用性矩阵与安全门禁",
    defaultEntryId: "aistudio_live",
    promptPlaceholder: "填写实验目标、边界约束或交互脚本草稿（不会自动开启设备或部署发布）",
  },
};

function availabilityTagClass(avail: AiStudioExperimentAvailability): string {
  if (avail === "direct") return "tag tag-ok";
  if (avail === "blocked") return "tag tag-danger";
  if (avail === "web_handoff") return "tag tag-warn";
  return "tag";
}

function getFallbackEntries(tab: AiStudioExperimentToolTab): AiStudioExperimentEntryMatrixItem[] {
  const baseSafety = {
    devicePermissions: {
      microphone: false,
      camera: false,
      screenShare: false,
      defaultState: "denied" as const,
    },
    billingBoundary: "ai_studio_web_membership" as const,
    billingBoundaryLabel: AI_STUDIO_BILLING_BOUNDARY_LABELS.ai_studio_web_membership,
    autoDeviceEnabled: false as const,
    autoPaidEnabled: false as const,
    autoDeployOrPublish: false as const,
    linkOnlyIsDirectVerified: false as const,
    paidApiFallbackCount: 0 as const,
    verifiedAt: null,
    verificationOrigin: "not_run_online" as const,
  };
  if (tab === "music") {
    return [
      {
        ...baseSafety,
        entryId: "lyria_music",
        toolId: "music",
        title: "Lyria 音乐创作",
        subtitle: "原创配乐、曲风与器乐生成（WAV / MP3 试听校验）",
        officialUrl: "https://aistudio.google.com/lyria",
        accountCondition: "账号与地区具备 AI Studio Playground Lyria 会员权限且无付费 API Key",
        requiresDevicePermission: false,
        requiresDeployOrPublishAuth: false,
        billingComparisonNote: "归属 AI Studio 网页会员权益；与开发者付费 API 及 Flow 积分池隔离。",
        separatedFromPlatforms: ["developer_paid_api", "flow_credits"],
        inputs: ["曲风、节奏、情绪提示词"],
        outputs: ["可试听 WAV / MP3 音频"],
        manualAvailability: "draft_only",
        manualAvailabilityLabel: AI_STUDIO_EXPERIMENT_AVAILABILITY_LABELS.draft_only,
        agentAvailability: "web_handoff",
        agentAvailabilityLabel: AI_STUDIO_EXPERIMENT_AVAILABILITY_LABELS.web_handoff,
        blockedReason: "尚未同步实验可用性快照，默认仅本地草稿。",
        handoffPath: "本地草稿 -> /lyria -> 导入 WAV/MP3 校验。",
        retestCondition: "核实 Lyria 地区权限与非付费状态后复测。",
      },
    ];
  }
  if (tab === "video") {
    return [
      {
        ...baseSafety,
        entryId: "aistudio_video_gen_understand",
        toolId: "video",
        title: "AI Studio 视频生成与理解",
        subtitle: "MP4 / WebM 预览校验与结构化分析 JSON，严格区分 Flow Veo",
        officialUrl: "https://aistudio.google.com/generate-video",
        accountCondition: "AI Studio 账号具备网页视频理解或生成权限，与 Flow 完全独立",
        requiresDevicePermission: false,
        requiresDeployOrPublishAuth: false,
        billingComparisonNote: "与 Flow Veo（独立积分池）及开发者付费 API 完全隔离。",
        separatedFromPlatforms: ["flow:veo", "flow_credits", "developer_paid_api"],
        inputs: ["视频片段或分镜提示词"],
        outputs: ["MP4/WebM 预览或结构化分析结果"],
        manualAvailability: "draft_only",
        manualAvailabilityLabel: AI_STUDIO_EXPERIMENT_AVAILABILITY_LABELS.draft_only,
        agentAvailability: "web_handoff",
        agentAvailabilityLabel: AI_STUDIO_EXPERIMENT_AVAILABILITY_LABELS.web_handoff,
        blockedReason: "尚未同步实验可用性快照，绝不自动切换至 Flow Veo。",
        handoffPath: "本地草稿 -> /generate-video -> 导入视频或分析 JSON。",
        retestCondition: "核实 AI Studio 网页视频权益与计费后复测。",
      },
    ];
  }
  return [
    {
      ...baseSafety,
      entryId: "aistudio_live",
      toolId: "experiments",
      title: "Live 实时交互",
      subtitle: "麦克风、摄像头与屏幕共享默认严格拒绝",
      officialUrl: "https://aistudio.google.com/live",
      accountCondition: "账号支持 Live 且须本人手动授予设备权限",
      requiresDevicePermission: true,
      requiresDeployOrPublishAuth: false,
      billingComparisonNote: "与开发者实时付费 API 严格隔离。",
      separatedFromPlatforms: ["developer_paid_api", "flow_credits"],
      inputs: ["交互脚本草稿"],
      outputs: ["人工记录摘要"],
      manualAvailability: "blocked",
      manualAvailabilityLabel: AI_STUDIO_EXPERIMENT_AVAILABILITY_LABELS.blocked,
      agentAvailability: "blocked",
      agentAvailabilityLabel: AI_STUDIO_EXPERIMENT_AVAILABILITY_LABELS.blocked,
      blockedReason: "默认安全阻断：未授权不启用麦克风、摄像头或屏幕共享。",
      handoffPath: "本地草稿 -> 本人前往 /live 手动确认权限。",
      retestCondition: "本人明确授予设备权限并实测后复测。",
    },
    {
      ...baseSafety,
      entryId: "aistudio_build",
      toolId: "experiments",
      title: "Build 原型构建",
      subtitle: "部署与公开发布默认严格阻断",
      officialUrl: "https://aistudio.google.com/apps",
      accountCondition: "部署/发布需要单独授权与项目计费核对",
      requiresDevicePermission: false,
      requiresDeployOrPublishAuth: true,
      billingComparisonNote: "云端部署可能涉及付费项目，默认严禁自动部署。",
      separatedFromPlatforms: ["developer_paid_api", "flow_credits"],
      inputs: ["原型需求说明草稿"],
      outputs: ["本地构建草稿"],
      manualAvailability: "draft_only",
      manualAvailabilityLabel: AI_STUDIO_EXPERIMENT_AVAILABILITY_LABELS.draft_only,
      agentAvailability: "blocked",
      agentAvailabilityLabel: AI_STUDIO_EXPERIMENT_AVAILABILITY_LABELS.blocked,
      blockedReason: "默认安全阻断：未授权严禁自动部署或发布 Build 原型。",
      handoffPath: "本地草稿 -> 本人前往 /apps 审阅。",
      retestCondition: "确认部署计费边界与授权后复测。",
    },
    {
      ...baseSafety,
      entryId: "aistudio_agents",
      toolId: "experiments",
      title: "Agents 实验",
      subtitle: "外部发布与付费 API 默认严格阻断",
      officialUrl: "https://aistudio.google.com/agents",
      accountCondition: "外部发布与工具调用需独立安全授权",
      requiresDevicePermission: false,
      requiresDeployOrPublishAuth: true,
      billingComparisonNote: "外部发布与付费 API 严禁默认启用。",
      separatedFromPlatforms: ["developer_paid_api", "flow_credits"],
      inputs: ["实验边界与用例草稿"],
      outputs: ["本地实验说明草稿"],
      manualAvailability: "draft_only",
      manualAvailabilityLabel: AI_STUDIO_EXPERIMENT_AVAILABILITY_LABELS.draft_only,
      agentAvailability: "blocked",
      agentAvailabilityLabel: AI_STUDIO_EXPERIMENT_AVAILABILITY_LABELS.blocked,
      blockedReason: "默认安全阻断：未授权严禁自动外发 Agents 或启用付费 API。",
      handoffPath: "本地草稿 -> 本人前往 /agents 审阅。",
      retestCondition: "确认白名单与付费 API 隔离后复测。",
    },
  ];
}

function getImportKindOptions(tab: AiStudioExperimentToolTab): Array<{ value: AiStudioExperimentMediaKind; label: string }> {
  if (tab === "music") {
    return [
      { value: "audio_wav", label: "WAV 音频文件（魔数+试听校验）" },
      { value: "audio_mp3", label: "MP3 音频文件（魔数+试听校验）" },
      { value: "web_handoff_draft", label: "人工网页接手文本（非直连核验）" },
    ];
  }
  if (tab === "video") {
    return [
      { value: "video_analysis", label: "结构化视频分析 JSON" },
      { value: "video_mp4", label: "MP4 视频文件（容器完整性校验）" },
      { value: "video_webm", label: "WebM 视频文件（容器完整性校验）" },
      { value: "web_handoff_draft", label: "人工网页接手文本（非直连核验）" },
    ];
  }
  return [{ value: "web_handoff_draft", label: "人工网页接手记录（非直连核验）" }];
}

function renderEntryCard(
  state: PanelViewState,
  entry: AiStudioExperimentEntryMatrixItem,
): string {
  const deviceText = entry.requiresDevicePermission
    ? `麦克风：${entry.devicePermissions.microphone ? "已授权" : "拒绝"} · 摄像头：${entry.devicePermissions.camera ? "已授权" : "拒绝"} · 屏幕：${entry.devicePermissions.screenShare ? "已授权" : "拒绝"}`
    : "无需采集设备权限（默认拒绝）";

  const deployText = entry.requiresDeployOrPublishAuth
    ? "部署/发布：默认安全阻断（需本人单独授权）"
    : "无自动部署/发布权限";

  return `
    <article class="exp-card" data-patch-key="aistudio-exp-entry-${escapeHtml(entry.entryId)}" data-testid="aistudio-exp-entry-${escapeHtml(entry.entryId)}">
      <div class="row-nowrap exp-card-head">
        <strong class="exp-card-title">${escapeHtml(entry.title)}</strong>
        <div class="exp-chip-row">
          <span class="${availabilityTagClass(entry.manualAvailability)}" data-testid="exp-manual-status-${escapeHtml(entry.entryId)}">手动：${escapeHtml(entry.manualAvailabilityLabel)}</span>
          <span class="${availabilityTagClass(entry.agentAvailability)}" data-testid="exp-agent-status-${escapeHtml(entry.entryId)}">Agent：${escapeHtml(entry.agentAvailabilityLabel)}</span>
        </div>
      </div>
      <div class="sub-text">${escapeHtml(entry.subtitle)}</div>
      <div class="exp-meta-grid">
        <div><strong>账号条件：</strong>${escapeHtml(entry.accountCondition)}</div>
        <div><strong>设备权限：</strong>${escapeHtml(deviceText)}</div>
        <div><strong>部署/发布：</strong>${escapeHtml(deployText)}</div>
        <div><strong>计费归属：</strong>${escapeHtml(entry.billingBoundaryLabel)}</div>
        <div><strong>边界隔离：</strong>${escapeHtml(entry.billingComparisonNote)}</div>
        <div><strong>输入 → 输出：</strong>${escapeHtml(entry.inputs.join("、"))} → ${escapeHtml(entry.outputs.join("、"))}</div>
        <div><strong>接续方式：</strong>${escapeHtml(entry.handoffPath)}</div>
        <div><strong>复测条件：</strong>${escapeHtml(entry.retestCondition)}</div>
        <div><strong>单纯链接验收：</strong>否（linkOnlyIsDirectVerified: false）</div>
      </div>
      ${
        entry.blockedReason
          ? `<div class="notice notice-warn" role="status" data-testid="exp-blocked-${escapeHtml(entry.entryId)}"><strong>受限原因：</strong>${escapeHtml(entry.blockedReason)}</div>`
          : ""
      }
      <div class="action-row">
        <button
          type="button"
          class="btn-outline"
          data-action="aistudio-exp-select-entry"
          data-entry-id="${escapeHtml(entry.entryId)}"
          data-testid="exp-select-${escapeHtml(entry.entryId)}"
        >填入草稿表单</button>
        ${
          state.canOpenLinks
            ? `<button type="button" class="btn-link" data-action="open-link" data-url="${escapeHtml(entry.officialUrl)}" data-testid="exp-open-url-${escapeHtml(entry.entryId)}">去网页完成（非直连验收）</button>`
            : ""
        }
      </div>
    </article>
  `;
}

function renderRecordItem(record: AiStudioExperimentRecordView): string {
  const verifiedBadge = record.playableVerified
    ? record.mediaKind === "audio_wav" || record.mediaKind === "audio_mp3"
      ? `<span class="tag tag-ok">可试听已核验</span>`
      : record.mediaKind === "video_mp4" || record.mediaKind === "video_webm"
        ? `<span class="tag tag-ok">可预览已核验</span>`
        : `<span class="tag tag-ok">结构化分析已核验</span>`
    : `<span class="tag tag-warn">${record.executionOrigin === "web_handoff" ? "网页接手（非直连）" : "草稿"}</span>`;

  const metaParts: string[] = [];
  if (record.jobId) metaParts.push(`原任务 ${record.jobId}`);
  if (record.handoffRef) metaParts.push(`接手 ${record.handoffRef}`);
  if (record.draftId) metaParts.push(`草稿 ${record.draftId}`);
  if (record.sizeBytes > 0) metaParts.push(formatBytes(record.sizeBytes));
  if (record.sha256) metaParts.push(`SHA-256 ${record.sha256.slice(0, 12)}`);

  const analysisHtml = record.analysis
    ? `
      <div class="exp-analysis-box">
        <div class="sub-text"><strong>摘要：</strong>${escapeHtml(record.analysis.summary)}</div>
        ${
          record.analysis.segments && record.analysis.segments.length > 0
            ? `<ul class="flat-list">${record.analysis.segments
                .map(
                  (seg) =>
                    `<li class="sub-text">[${seg.timestampStatus === "verified" && seg.startMs !== null && seg.endMs !== null ? `${Math.floor(seg.startMs / 1000)}s–${Math.floor(seg.endMs / 1000)}s` : "时间点未知"}] ${escapeHtml(seg.label)}</li>`,
                )
                .join("")}</ul>`
            : ""
        }
      </div>
    `
    : "";

  return `
    <li class="flat-item flat-item-subtle" data-testid="exp-record-${escapeHtml(record.recordId)}">
      <div class="row-nowrap">
        <strong>${escapeHtml(record.mediaKind)} · ${escapeHtml(record.executionOrigin)}</strong>
        ${verifiedBadge}
      </div>
      <div class="sub-text">${escapeHtml(record.verificationSummary)}</div>
      ${metaParts.length > 0 ? `<div class="sub-text">${escapeHtml(metaParts.join(" · "))}</div>` : ""}
      ${analysisHtml}
    </li>
  `;
}

export function renderAiStudioExperimentsView(
  state: PanelViewState,
  snapshot: HubSnapshot,
  tab: AiStudioExperimentToolTab,
): string {
  const header = TAB_HEADERS[tab];
  const summary = snapshot.aistudioExperiments;
  const allEntries =
    summary && summary.entries.length > 0
      ? summary.entries.filter((e) => e.toolId === tab)
      : getFallbackEntries(tab);
  const entryIds = new Set(allEntries.map((e) => e.entryId));
  const tabRecords = (summary?.recentRecords ?? []).filter((r) => entryIds.has(r.entryId));

  const selectedEntryId: AiStudioExperimentEntryId = entryIds.has(
    state.aiStudioExpEntryId as AiStudioExperimentEntryId,
  )
    ? (state.aiStudioExpEntryId as AiStudioExperimentEntryId)
    : header.defaultEntryId;

  const importOptions = getImportKindOptions(tab);
  const selectedImportKind: AiStudioExperimentMediaKind = importOptions.some(
    (o) => o.value === state.aiStudioExpImportKind,
  )
    ? (state.aiStudioExpImportKind as AiStudioExperimentMediaKind)
    : importOptions[0]!.value;

  const entrySelectorHtml =
    allEntries.length > 1
      ? `
        <div class="field-stack">
          <label class="field-label" for="aistudio-exp-entry-select">目标实验入口</label>
          <select id="aistudio-exp-entry-select" class="field-input">
            ${allEntries
              .map(
                (e) =>
                  `<option value="${escapeHtml(e.entryId)}" ${e.entryId === selectedEntryId ? "selected" : ""}>${escapeHtml(e.title)}</option>`,
              )
              .join("")}
          </select>
        </div>
      `
      : "";

  const feedbackHtml = state.aiStudioExpFeedback
    ? `<div class="notice" role="status" data-testid="aistudio-exp-feedback">${escapeHtml(state.aiStudioExpFeedback)}</div>`
    : "";
  const errorHtml = state.aiStudioExpError
    ? `<div class="notice notice-danger" role="alert" data-testid="aistudio-exp-error">${escapeHtml(state.aiStudioExpError)}</div>`
    : "";

  return `
    <div class="section-group exp-view" data-patch-key="aistudio-exp-view-${escapeHtml(tab)}" data-testid="aistudio-exp-view-${escapeHtml(tab)}">
      <button type="button" class="btn-back" data-action="aistudio-back-catalog" id="btn-aistudio-back-catalog">
        ${renderIcon("back")}<span>全部功能</span>
      </button>

      <div class="section-group">
        <h2>${escapeHtml(header.title)}</h2>
        <p>${escapeHtml(header.subtitle)}</p>
      </div>

      <div class="notice notice-warn" role="status" data-patch-key="aistudio-exp-safety-gates" data-testid="aistudio-exp-safety-gates">
        <strong>安全门禁默认生效：</strong>
        麦克风/摄像头/屏幕：默认拒绝 · 付费 API 回退：0 · 自动部署/发布：已阻断 · 单纯链接不计为直连验收
      </div>

      <div class="aistudio-surface-strip" data-patch-key="aistudio-exp-billing-strip" data-testid="aistudio-exp-billing-strip">
        <div class="sub-text"><strong>计费边界严格区分：</strong></div>
        <div class="sub-text">1. AI Studio 网页会员权益（当前范围，非付费核验）</div>
        <div class="sub-text">2. 开发者付费 API（严禁自动回退）</div>
        <div class="sub-text">3. Flow 独立积分池（${tab === "video" ? "AI Studio 视频与 Flow Veo 严格隔离，绝不自动切换" : "不与 AI Studio 跨渠道补扣"}）</div>
      </div>

      ${tab === "video" ? renderAiStudioVideoMemberCards(snapshot.aistudioVideoMemberStatus) : ""}

      <div class="exp-entry-list" data-patch-key="aistudio-exp-matrix-${escapeHtml(tab)}" data-testid="aistudio-exp-matrix-${escapeHtml(tab)}">
        ${allEntries.map((entry) => renderEntryCard(state, entry)).join("")}
      </div>
      ${tab === "experiments" ? renderAiStudioExperimentsMemberSection(state, snapshot) : ""}

      ${tab === "music" ? renderAiStudioMusicMemberSection(snapshot) : ""}

      ${feedbackHtml}
      ${errorHtml}

      <div class="card-section" data-patch-key="aistudio-exp-composer">
        <h3>准备草稿与任务引用</h3>
        ${entrySelectorHtml}
        <div class="field-stack">
          <label class="field-label" for="aistudio-exp-job-id">关联原任务编号（可选）</label>
          <input id="aistudio-exp-job-id" class="field-input" type="text" maxlength="64" value="${escapeHtml(state.aiStudioExpJobId)}" placeholder="例如：job-demo-01（保留原任务引用）" />
        </div>
        <div class="field-stack">
          <label class="field-label" for="aistudio-exp-prompt">草稿提示词 / 说明</label>
          <textarea id="aistudio-exp-prompt" class="field-textarea" placeholder="${escapeHtml(header.promptPlaceholder)}">${escapeHtml(state.aiStudioExpPrompt)}</textarea>
        </div>
        <div class="action-row">
          <button
            type="button"
            class="btn-solid"
            data-action="aistudio-exp-prepare"
            data-entry-id="${escapeHtml(selectedEntryId)}"
            data-testid="aistudio-exp-prepare-btn"
            ${state.busy ? "disabled" : ""}
          >${renderIcon("save")}<span>保存草稿并生成接手引用</span></button>
        </div>
      </div>

      <div class="card-section" data-patch-key="aistudio-exp-import">
        <h3>回导校验结果（拒绝单纯链接）</h3>
        <div class="field-stack">
          <label class="field-label" for="aistudio-exp-import-kind">结果类型</label>
          <select id="aistudio-exp-import-kind" class="field-input">
            ${importOptions
              .map(
                (o) =>
                  `<option value="${escapeHtml(o.value)}" ${o.value === selectedImportKind ? "selected" : ""}>${escapeHtml(o.label)}</option>`,
              )
              .join("")}
          </select>
        </div>
        <div class="field-stack">
          <label class="field-label" for="aistudio-exp-import-input">本地媒体路径 / 结构化 JSON / 网页结果文本</label>
          <textarea id="aistudio-exp-import-input" class="field-textarea" placeholder="音频/视频填本地文件路径；分析填 JSON（含 summary）；网页接手填文本结果">${escapeHtml(state.aiStudioExpImportInput)}</textarea>
        </div>
        <div class="action-row">
          <button
            type="button"
            class="btn-outline"
            data-action="aistudio-exp-import"
            data-entry-id="${escapeHtml(selectedEntryId)}"
            data-testid="aistudio-exp-import-btn"
            ${state.busy ? "disabled" : ""}
          >校验并导入结果</button>
        </div>
      </div>

      <section class="section-group" data-patch-key="aistudio-exp-records-${escapeHtml(tab)}" data-testid="aistudio-exp-records">
        <h3>已记录的草稿与校验结果（${tabRecords.length}）</h3>
        ${
          tabRecords.length > 0
            ? `<ul class="flat-list">${tabRecords.map(renderRecordItem).join("")}</ul>`
            : `<p class="sub-text">暂无记录。保存草稿或回导经校验的媒体/分析结果后在此展示。</p>`
        }
      </section>
    </div>
  `;
}
