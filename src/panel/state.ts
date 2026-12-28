import {
  METRIC_SOURCE_LABELS,
  type AiStudioAttachmentManifestItem,
  type AiStudioDraftDetail,
  type AiStudioOverviewDetail,
  type HubSnapshot,
  type HubTabId,
  type PlatformStatusSummary,
} from "../shared/types.js";

export interface PanelViewState {
  snapshot: HubSnapshot | null;
  activeTab: HubTabId;
  showProjectSwitcher: boolean;
  busy: boolean;
  liveMessage: string;
  connectionError: string | null;
  canCallServerTools: boolean;
  canOpenLinks: boolean;
  aliasDraft: string;
  // AI Studio local draft UI state (strictly reset on project switch)
  loadedProjectId: string | null;
  aiStudioWorkbenchOpen: boolean;
  aiStudioEditorOpen: boolean;
  editingDraftId: string | null;
  activeDraftDetail: AiStudioDraftDetail | null;
  draftTitleInput: string;
  draftModelInput: string;
  draftPromptInput: string;
  draftAttachmentsInput: string;
  aiStudioError: string | null;
}

export const TAB_ORDER: readonly HubTabId[] = ["overview", "tasks", "budget"];

export const TAB_LABELS: Record<HubTabId, string> = {
  overview: "总览",
  tasks: "任务",
  budget: "预算",
};

export function createInitialViewState(): PanelViewState {
  return {
    snapshot: null,
    activeTab: "overview",
    showProjectSwitcher: false,
    busy: false,
    liveMessage: "",
    connectionError: null,
    canCallServerTools: true,
    canOpenLinks: false,
    aliasDraft: "",
    loadedProjectId: null,
    aiStudioWorkbenchOpen: false,
    aiStudioEditorOpen: false,
    editingDraftId: null,
    activeDraftDetail: null,
    draftTitleInput: "",
    draftModelInput: "gemini-2.5-pro",
    draftPromptInput: "",
    draftAttachmentsInput: "",
    aiStudioError: null,
  };
}

export function resetAiStudioDraftEditor(state: PanelViewState, defaultModel = "gemini-2.5-pro"): void {
  state.aiStudioEditorOpen = false;
  state.editingDraftId = null;
  state.activeDraftDetail = null;
  state.draftTitleInput = "";
  state.draftModelInput = defaultModel;
  state.draftPromptInput = "";
  state.draftAttachmentsInput = "";
  state.aiStudioError = null;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) {
    return "0 B";
  }
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KiB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function formatShortTime(iso: string | null): string {
  if (!iso) {
    return "尚未采样";
  }
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return "时间未知";
  }
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const ss = String(date.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

export function isHubSnapshot(candidate: unknown): candidate is HubSnapshot {
  if (!candidate || typeof candidate !== "object") {
    return false;
  }
  const obj = candidate as Record<string, unknown>;
  return (
    obj.schemaVersion === 1 &&
    typeof obj.stateVersion === "number" &&
    typeof obj.projectResolution === "string" &&
    Array.isArray(obj.platforms) &&
    typeof obj.session === "object" &&
    obj.session !== null
  );
}

export function getNextTabByKey(current: HubTabId, key: string): HubTabId | null {
  const index = TAB_ORDER.indexOf(current);
  if (index === -1) {
    return null;
  }
  if (key === "ArrowRight") {
    return TAB_ORDER[(index + 1) % TAB_ORDER.length] ?? null;
  }
  if (key === "ArrowLeft") {
    return TAB_ORDER[(index - 1 + TAB_ORDER.length) % TAB_ORDER.length] ?? null;
  }
  if (key === "Home") {
    return TAB_ORDER[0] ?? null;
  }
  if (key === "End") {
    return TAB_ORDER[TAB_ORDER.length - 1] ?? null;
  }
  return null;
}

export function renderHubMarkup(state: PanelViewState): string {
  const snapshot = state.snapshot;

  if (!snapshot) {
    const message = state.connectionError
      ? `<div class="banner banner-danger" role="alert">${escapeHtml(state.connectionError)}</div>`
      : `<div class="loading-shell" role="status" aria-live="polite">${escapeHtml(
          state.liveMessage || "正在等待 Antigravity AI Hub 状态快照…",
        )}</div>`;
    return message;
  }

  const projectResolved = snapshot.projectResolution === "resolved" && snapshot.activeProject !== null;
  const shouldShowPicker = !projectResolved || state.showProjectSwitcher;

  const projectHeaderHtml = projectResolved && snapshot.activeProject
    ? `
      <div class="project-meta">
        <div class="project-name" data-testid="active-project-name">项目：${escapeHtml(snapshot.activeProject.alias)}</div>
        <div class="sub-text">标识 ${escapeHtml(snapshot.activeProject.projectId)} · 输出 ${escapeHtml(snapshot.activeProject.outputDirLabel)}</div>
      </div>
    `
    : `
      <div class="project-meta">
        <div class="project-name" data-testid="active-project-name">当前项目：未确认</div>
        <div class="sub-text">为防止跨项目泄露，请先选择或登记项目</div>
      </div>
    `;

  const headerHtml = `
    <header class="hub-header">
      <div class="header-top">
        <div class="brand-wrap">
          <span class="brand-mark" aria-hidden="true">AI</span>
          <div>
            <h1 class="brand-title">AI Hub</h1>
          </div>
        </div>
        <div class="badge-group">
          <span class="badge ${projectResolved ? "badge-ok" : "badge-warn"}">
            ${projectResolved ? "项目已核对" : "待确认项目"}
          </span>
          <span class="badge badge-neutral">${escapeHtml(snapshot.policy.autonomousModeLabel)}</span>
        </div>
      </div>
      <div class="project-bar">
        ${projectHeaderHtml}
        <div class="header-actions">
          ${
            state.canCallServerTools
              ? `<button type="button" id="btn-switch-project" data-action="toggle-switcher" ${
                  state.busy ? "disabled" : ""
                }>${shouldShowPicker && projectResolved ? "收起项目列表" : "切换项目"}</button>`
              : ""
          }
          ${
            state.canCallServerTools
              ? `<button type="button" id="btn-refresh" class="btn-subtle" data-action="refresh" ${
                  state.busy ? "disabled" : ""
                }>${state.busy ? "刷新中…" : "刷新状态"}</button>`
              : ""
          }
        </div>
      </div>
    </header>
  `;

  const pickerHtml = shouldShowPicker ? renderProjectSelector(state, snapshot, projectResolved) : "";

  const liveHtml = `<div id="live-region" class="live-region" role="status" aria-live="polite">${escapeHtml(
    state.liveMessage,
  )}</div>`;

  const errorBannerHtml = snapshot.error
    ? `<div class="banner banner-danger" role="alert"><strong>错误 [${escapeHtml(
        snapshot.error.code,
      )}]：</strong>${escapeHtml(snapshot.error.message)} <span>下一步：${escapeHtml(
        snapshot.error.nextAction,
      )}</span></div>`
    : state.connectionError
      ? `<div class="banner banner-danger" role="alert">${escapeHtml(state.connectionError)}</div>`
      : "";

  const tablistHtml = `
    <div class="tab-list" role="tablist" aria-label="AI Hub 视图标签">
      ${TAB_ORDER.map((tab) => {
        const selected = state.activeTab === tab;
        return `<button
          type="button"
          role="tab"
          id="tab-${tab}"
          class="tab-btn"
          data-action="switch-tab"
          data-tab="${tab}"
          aria-selected="${selected ? "true" : "false"}"
          aria-controls="panel-${tab}"
          tabindex="${selected ? "0" : "-1"}"
        >${TAB_LABELS[tab]}</button>`;
      }).join("")}
    </div>
  `;

  const activePanelHtml =
    state.activeTab === "overview"
      ? renderOverviewPanel(state, snapshot)
      : state.activeTab === "tasks"
        ? renderTasksPanel(snapshot)
        : renderBudgetPanel(snapshot);

  const footerHtml = `
    <footer class="footer-bar" aria-label="状态与安全边界">
      <span>
        ${escapeHtml(snapshot.activeProject?.alias ?? "未选定项目")}
        · 版本 v${snapshot.stateVersion}
        · 会话打开 ${snapshot.session.openCount} 次
        · 更新 ${escapeHtml(formatShortTime(snapshot.generatedAt))}
      </span>
      <span>额外付费已关闭 · 宿主模式：${escapeHtml(snapshot.host.uiRenderMode)}</span>
    </footer>
  `;

  return `${headerHtml}${liveHtml}${errorBannerHtml}${pickerHtml}${tablistHtml}<main class="panel-stack">${activePanelHtml}</main>${footerHtml}`;
}

function renderProjectSelector(
  state: PanelViewState,
  snapshot: HubSnapshot,
  projectResolved: boolean,
): string {
  const listMarkup =
    snapshot.availableProjects.length > 0
      ? `
        <div class="project-list" role="group" aria-label="已登记项目列表">
          ${snapshot.availableProjects
            .map((project) => {
              const isCurrent = snapshot.activeProject?.projectId === project.projectId;
              return `<button
                type="button"
                class="project-option"
                data-action="select-project"
                data-project-id="${escapeHtml(project.projectId)}"
                ${state.busy ? "disabled" : ""}
              >
                <span class="project-option-title">${escapeHtml(project.alias)}${
                  isCurrent ? "（当前）" : ""
                }</span>
                <span class="sub-text">项目标识 ${escapeHtml(project.projectId)} · 最近更新 ${escapeHtml(
                  formatShortTime(project.updatedAt),
                )}</span>
              </button>`;
            })
            .join("")}
        </div>
      `
      : `<p class="sub-text">当前尚未登记任何项目。请在下方输入项目别名，或从对话中由 Agent 传入工作区路径打开。</p>`;

  return `
    <section class="card selector-card" aria-labelledby="project-selector-title" data-testid="project-selector">
      <div class="card-head">
        <h2 id="project-selector-title" class="card-title">${
          projectResolved ? "切换当前项目" : "请先确认当前项目"
        }</h2>
        <span class="badge badge-warn">严格项目隔离</span>
      </div>
      <p class="sub-text">${escapeHtml(snapshot.projectResolutionReason)}</p>
      ${listMarkup}
      <form id="register-project-form" class="register-form">
        <label for="project-alias-input" class="sub-text">登记并进入新项目（仅保存脱敏别名）</label>
        <div class="register-row">
          <input
            id="project-alias-input"
            name="projectAlias"
            class="text-input"
            type="text"
            maxlength="64"
            placeholder="例如：角色素材实验"
            value="${escapeHtml(state.aliasDraft)}"
            ${state.busy ? "disabled" : ""}
          >
          <button type="submit" class="btn-primary" ${state.busy ? "disabled" : ""}>确认并进入</button>
        </div>
      </form>
    </section>
  `;
}

function renderOverviewPanel(state: PanelViewState, snapshot: HubSnapshot): string {
  const hostBanner =
    snapshot.host.uiRenderMode === "text_only"
      ? `<div class="banner banner-warn">${escapeHtml(snapshot.host.uiRenderNote)}</div>`
      : "";

  const cardsHtml = snapshot.platforms
    .map((platform) => {
      if (platform.id === "aistudio" && snapshot.aistudio) {
        return renderAiStudioCard(state, snapshot, platform, snapshot.aistudio);
      }
      return renderGenericPlatformCard(state, platform);
    })
    .join("");

  return `
    <section id="panel-overview" role="tabpanel" aria-labelledby="tab-overview" class="panel-stack">
      ${hostBanner}
      <div class="platform-grid">${cardsHtml}</div>
    </section>
  `;
}

function renderGenericPlatformCard(
  state: PanelViewState,
  platform: PlatformStatusSummary,
): string {
  const statusBadgeClass =
    platform.connectionStatus === "connected"
      ? "badge-ok"
      : platform.connectionStatus === "disconnected"
        ? "badge-danger"
        : "badge-warn";

  const metricsHtml = platform.metrics
    .map(
      (metric) => `
      <div class="metric-box">
        <div class="metric-label">${escapeHtml(metric.label)}</div>
        <div class="metric-value" data-testid="metric-${escapeHtml(platform.id)}-${escapeHtml(
          metric.key,
        )}">${escapeHtml(metric.displayValue)}</div>
        <div class="metric-source">来源：${escapeHtml(METRIC_SOURCE_LABELS[metric.source])}</div>
      </div>
    `,
    )
    .join("");

  const missingHtml =
    platform.missingPreconditions.length > 0
      ? `<ul class="precondition-list">${platform.missingPreconditions
          .map((item) => `<li>${escapeHtml(item)}</li>`)
          .join("")}</ul>`
      : "";

  const openLinkBtn = state.canOpenLinks
    ? `<div><button type="button" class="btn-subtle" data-action="open-link" data-url="${escapeHtml(
        platform.officialUrl,
      )}">打开官网核对</button></div>`
    : "";

  return `
    <article class="card" data-testid="platform-card-${escapeHtml(platform.id)}">
      <div class="card-head">
        <h2 class="card-title">${escapeHtml(platform.displayName)}</h2>
        <div class="badge-group">
          <span class="badge ${statusBadgeClass}">${escapeHtml(platform.connectionStatusLabel)}</span>
          <span class="badge badge-neutral">能力：${escapeHtml(platform.capabilityLevelLabel)}</span>
        </div>
      </div>
      <div class="sub-text">
        账号：${escapeHtml(platform.accountAlias)} · 数据来源：${escapeHtml(
          platform.dataSourceLabel,
        )} · 采样：${escapeHtml(formatShortTime(platform.sampledAt))}
      </div>
      <div class="metrics-grid">${metricsHtml}</div>
      ${missingHtml}
      <p class="sub-text"><strong>下一步：</strong>${escapeHtml(platform.nextStep)}</p>
      ${openLinkBtn}
    </article>
  `;
}

function renderAttachmentManifestItems(attachments: readonly AiStudioAttachmentManifestItem[]): string {
  if (attachments.length === 0) {
    return `<p class="sub-text">当前草稿暂无拟外发本地附件（外发上传次数：0）。</p>`;
  }

  return `
    <ul class="attachment-list" data-testid="aistudio-attachment-manifest">
      ${attachments
        .map(
          (att) => `
          <li class="attachment-item">
            <div class="card-head">
              <span class="attachment-name">${escapeHtml(att.fileName)}</span>
              <span class="badge badge-ok">仅本地预检 · 未上传</span>
            </div>
            <div class="sub-text">
              类型 ${escapeHtml(att.mimeType)} (${escapeHtml(att.extension)}) · 大小 ${escapeHtml(
                formatBytes(att.sizeBytes),
              )} · SHA-256 ${escapeHtml(att.sha256.slice(0, 12))}…
            </div>
          </li>
        `,
        )
        .join("")}
    </ul>
  `;
}

function renderAiStudioCard(
  state: PanelViewState,
  snapshot: HubSnapshot,
  platform: PlatformStatusSummary,
  ai: AiStudioOverviewDetail,
): string {
  const projectResolved = snapshot.projectResolution === "resolved" && snapshot.activeProject !== null;
  const statusBadgeClass =
    platform.connectionStatus === "connected"
      ? "badge-ok"
      : platform.connectionStatus === "disconnected"
        ? "badge-danger"
        : "badge-warn";

  const billingBadgeClass =
    ai.billingState === "free_tier_verified"
      ? "badge-ok"
      : ai.billingState === "paid_key_detected"
        ? "badge-danger"
        : "badge-warn";

  const metricsHtml = platform.metrics
    .map(
      (metric) => `
      <div class="metric-box">
        <div class="metric-label">${escapeHtml(metric.label)}</div>
        <div class="metric-value" data-testid="metric-aistudio-${escapeHtml(metric.key)}">${escapeHtml(
          metric.displayValue,
        )}</div>
        <div class="metric-source">来源：${escapeHtml(METRIC_SOURCE_LABELS[metric.source])}</div>
      </div>
    `,
    )
    .join("");

  const riskBlocksHtml =
    ai.riskBlocks.length > 0
      ? `
      <div class="risk-stack" role="alert" data-testid="aistudio-risk-blocks">
        ${ai.riskBlocks
          .map(
            (block) => `
            <div class="banner ${
              block.category === "paid_key_detected" || block.category === "login_challenge"
                ? "banner-danger"
                : "banner-warn"
            }" data-testid="aistudio-risk-${escapeHtml(block.category)}">
              <div class="risk-title"><strong>阻断项：${escapeHtml(block.title)}</strong>（可能产生账单：${
                block.possibleCharge ? "是" : "否"
              } · 付费 API 回退：0）</div>
              <p class="risk-detail">${escapeHtml(block.reason)}</p>
              <p class="risk-detail"><strong>建议处理：</strong>${escapeHtml(block.nextAction)}</p>
            </div>
          `,
          )
          .join("")}
      </div>
    `
      : "";

  const quotaSeparationNote = `
    <div class="quota-split-note" data-testid="aistudio-quota-split">
      <span><strong>网页可见限额：</strong>${escapeHtml(ai.webVisibleLimit.displayText)}（${escapeHtml(
        METRIC_SOURCE_LABELS[ai.webVisibleLimit.source],
      )}）</span>
      <span><strong>本机今日计数：</strong>${ai.localDailyCountForModel.count} 次 · ${escapeHtml(
        ai.localDailyCountForModel.model,
      )}（本机计数，不代表平台总剩余）</span>
    </div>
  `;

  const missingHtml =
    ai.riskBlocks.length === 0 && platform.missingPreconditions.length > 0
      ? `<ul class="precondition-list">${platform.missingPreconditions
          .map((item) => `<li>${escapeHtml(item)}</li>`)
          .join("")}</ul>`
      : "";

  const playgroundButtonHtml = state.canOpenLinks
    ? `<button
        type="button"
        id="btn-aistudio-open-playground"
        class="btn-subtle"
        data-testid="aistudio-open-playground"
        data-action="open-link"
        data-url="${escapeHtml(ai.purePlaygroundUrl)}"
      >打开普通 Playground</button>`
    : `<span class="sub-text" data-testid="aistudio-open-playground">纯净入口：${escapeHtml(
        ai.purePlaygroundUrl,
      )}</span>`;

  const draftActionButtons =
    projectResolved && state.canCallServerTools
      ? `
        <button
          type="button"
          id="btn-aistudio-new-draft"
          class="btn-primary"
          data-testid="aistudio-new-draft"
          data-action="aistudio-new-draft"
          ${state.busy ? "disabled" : ""}
        >新建本地草稿</button>
        <button
          type="button"
          id="btn-aistudio-toggle-drafts"
          class="btn-subtle"
          data-testid="aistudio-toggle-drafts"
          data-action="aistudio-toggle-workbench"
          ${state.busy ? "disabled" : ""}
        >${state.aiStudioWorkbenchOpen || state.aiStudioEditorOpen ? "收起草稿区" : `本地草稿 (${ai.draftCount})`}</button>
      `
      : "";

  const showDraftSection =
    projectResolved &&
    (state.aiStudioWorkbenchOpen || state.aiStudioEditorOpen || ai.drafts.length > 0);

  const savedDraftsHtml =
    ai.drafts.length > 0
      ? `
      <div class="draft-list" data-testid="aistudio-draft-list">
        ${ai.drafts
          .map((draft) => {
            const isEditing = state.aiStudioEditorOpen && state.editingDraftId === draft.draftId;
            return `
              <div class="draft-item" data-testid="aistudio-draft-item-${escapeHtml(draft.draftId)}">
                <div class="card-head">
                  <strong class="draft-item-title">${escapeHtml(draft.title)}</strong>
                  <div class="badge-group">
                    <span class="badge ${draft.viewState === "open" ? "badge-ok" : "badge-neutral"}">
                      ${draft.viewState === "open" ? "编辑中" : "已关闭可找回"}
                    </span>
                    <span class="badge badge-neutral">附件 ${draft.attachmentCount}</span>
                  </div>
                </div>
                <div class="sub-text">
                  模型 ${escapeHtml(draft.targetModel)} · ${draft.promptCharCount} 字 · 更新 ${escapeHtml(
                    formatShortTime(draft.updatedAt),
                  )}
                </div>
                <div class="sub-text">摘要：${escapeHtml(draft.promptPreview)}</div>
                ${
                  draft.attachments.length > 0
                    ? `<div class="sub-text">拟外发附件：${draft.attachments
                        .map((a) => `${escapeHtml(a.fileName)} (${escapeHtml(formatBytes(a.sizeBytes))})`)
                        .join("、")}</div>`
                    : ""
                }
                <div class="draft-item-actions">
                  <button
                    type="button"
                    class="btn-subtle"
                    data-action="aistudio-reopen-draft"
                    data-draft-id="${escapeHtml(draft.draftId)}"
                    data-testid="aistudio-reopen-draft"
                    ${state.busy ? "disabled" : ""}
                  >${isEditing ? "当前正在编辑" : "找回草稿"}</button>
                </div>
              </div>
            `;
          })
          .join("")}
      </div>
    `
      : `<p class="sub-text">当前项目尚未保存 AI Studio 分析草稿。点击「新建本地草稿」即可准备提示词与拟外发附件清单。</p>`;

  const draftEditorHtml = state.aiStudioEditorOpen
    ? `
      <form id="aistudio-draft-form" class="draft-form" data-testid="aistudio-draft-editor">
        <div class="card-head">
          <strong>${state.editingDraftId ? `编辑已保存草稿（${escapeHtml(state.editingDraftId)}）` : "新建本地分析草稿"}</strong>
          <span class="badge badge-ok">零上传 · 零运行</span>
        </div>
        ${
          state.aiStudioError
            ? `<div class="banner banner-danger" role="alert" data-testid="aistudio-draft-error">${escapeHtml(
                state.aiStudioError,
              )}</div>`
            : ""
        }
        <label class="form-field">
          <span class="sub-text">草稿标题</span>
          <input
            id="aistudio-draft-title"
            name="draftTitle"
            class="text-input"
            type="text"
            maxlength="120"
            placeholder="例如：角色服装与配色特征提取"
            value="${escapeHtml(state.draftTitleInput)}"
            ${state.busy ? "disabled" : ""}
          >
        </label>
        <label class="form-field">
          <span class="sub-text">目标模型</span>
          <input
            id="aistudio-draft-model"
            name="draftModel"
            class="text-input"
            type="text"
            maxlength="80"
            placeholder="例如：gemini-2.5-pro"
            value="${escapeHtml(state.draftModelInput)}"
            ${state.busy ? "disabled" : ""}
          >
        </label>
        <label class="form-field">
          <span class="sub-text">分析提示词（仅本地保存并自动脱敏，不自动提交）</span>
          <textarea
            id="aistudio-draft-prompt"
            name="draftPrompt"
            class="text-area"
            rows="3"
            placeholder="输入要准备的分析提示词…"
            ${state.busy ? "disabled" : ""}
          >${escapeHtml(state.draftPromptInput)}</textarea>
        </label>
        <label class="form-field">
          <span class="sub-text">拟外发本地附件路径（每行一个绝对路径，留空则保留现有预检清单）</span>
          <textarea
            id="aistudio-draft-attachments"
            name="draftAttachments"
            class="text-area"
            rows="2"
            placeholder="例如：D:\\Assets\\ref_character.png（自动拦截 .env / .pem / Cookie / .. 穿越）"
            ${state.busy ? "disabled" : ""}
          >${escapeHtml(state.draftAttachmentsInput)}</textarea>
        </label>
        <div class="action-row">
          <button
            type="submit"
            id="btn-aistudio-save-draft"
            class="btn-primary"
            data-testid="aistudio-save-draft-btn"
            ${state.busy ? "disabled" : ""}
          >${state.busy ? "保存中…" : "保存草稿"}</button>
          <button
            type="button"
            id="btn-aistudio-close-draft"
            class="btn-subtle"
            data-action="aistudio-close-draft"
            data-testid="aistudio-close-draft-btn"
            ${state.busy ? "disabled" : ""}
          >关闭草稿视图</button>
        </div>
        ${
          state.activeDraftDetail
            ? `
            <div class="manifest-box">
              <div class="sub-text"><strong>拟发送附件预检清单（${state.activeDraftDetail.attachmentCount} 项）</strong></div>
              ${renderAttachmentManifestItems(state.activeDraftDetail.attachments)}
            </div>
          `
            : ""
        }
      </form>
    `
    : "";

  const workbenchHtml = showDraftSection
    ? `
      <div class="draft-workbench" data-testid="aistudio-draft-workbench">
        <div class="card-head">
          <span class="sub-text"><strong>项目内本地草稿与附件预检</strong>（${escapeHtml(
            snapshot.activeProject?.alias ?? "",
          )}）</span>
          <span class="sub-text">外发上传 ${ai.counters.externalUploadCount} · 运行 ${ai.counters.webRunCount} · 付费 API ${ai.counters.paidApiFallbackCount}</span>
        </div>
        ${draftEditorHtml}
        ${savedDraftsHtml}
      </div>
    `
    : !projectResolved
      ? `<p class="sub-text">确认当前项目后可在本项目内新建、关闭与找回 AI Studio 本地草稿及附件预检清单。</p>`
      : "";

  const expandedClass =
    state.aiStudioEditorOpen || state.aiStudioWorkbenchOpen || ai.riskBlocks.length > 0
      ? " card-span-full"
      : "";

  return `
    <article class="card${expandedClass}" data-testid="platform-card-aistudio">
      <div class="card-head">
        <h2 class="card-title">${escapeHtml(platform.displayName)}</h2>
        <div class="badge-group">
          <span class="badge ${statusBadgeClass}">${escapeHtml(platform.connectionStatusLabel)}</span>
          <span class="badge ${billingBadgeClass}" data-testid="aistudio-billing-badge">${escapeHtml(
            ai.billingStateLabel,
          )}</span>
          <span class="badge badge-neutral">能力：${escapeHtml(platform.capabilityLevelLabel)}</span>
        </div>
      </div>
      <div class="sub-text">
        <span data-testid="aistudio-account-alias">账号：${escapeHtml(platform.accountAlias)}</span>
        · <span data-testid="aistudio-selected-model">模型：${escapeHtml(ai.selectedModelDisplay)}</span>
        · 来源：${escapeHtml(platform.dataSourceLabel)}
        · 采样：${escapeHtml(formatShortTime(platform.sampledAt))}
      </div>
      <div class="metrics-grid">${metricsHtml}</div>
      ${quotaSeparationNote}
      ${riskBlocksHtml}
      ${missingHtml}
      <p class="sub-text"><strong>下一步：</strong>${escapeHtml(platform.nextStep)}</p>
      <div class="action-row">
        ${playgroundButtonHtml}
        ${draftActionButtons}
      </div>
      <div class="sub-text">纯净入口：${escapeHtml(ai.purePlaygroundUrl)}（不含提示词或凭据）</div>
      ${workbenchHtml}
    </article>
  `;
}

function renderTasksPanel(snapshot: HubSnapshot): string {
  const eventsHtml =
    snapshot.activeProject === null
      ? `<p class="sub-text">尚未确认当前项目，已屏蔽任何项目的任务与历史事件。</p>`
      : snapshot.tasks.recentEvents.length > 0
        ? `<ul class="event-list" data-testid="project-events">${snapshot.tasks.recentEvents
            .map(
              (ev) =>
                `<li class="event-item"><span>${escapeHtml(ev.summary)}</span> <span class="sub-text">(${escapeHtml(
                  formatShortTime(ev.createdAt),
                )})</span></li>`,
            )
            .join("")}</ul>`
        : `<p class="sub-text">当前项目暂无历史记录。</p>`;

  return `
    <section id="panel-tasks" role="tabpanel" aria-labelledby="tab-tasks" class="panel-stack">
      <div class="card">
        <div class="card-head">
          <h2 class="card-title">项目任务与调度摘要</h2>
          <span class="badge badge-neutral">只读准备阶段</span>
        </div>
        <div class="stat-strip">
          <div class="metric-box">
            <div class="metric-label">执行中任务</div>
            <div class="metric-value">${snapshot.tasks.activeCount}</div>
          </div>
          <div class="metric-box">
            <div class="metric-label">等待人工接手</div>
            <div class="metric-value">${snapshot.tasks.waitingHandoffCount}</div>
          </div>
          <div class="metric-box">
            <div class="metric-label">待对账项</div>
            <div class="metric-value">${snapshot.tasks.reconcilingCount}</div>
          </div>
          <div class="metric-box">
            <div class="metric-label">对外提交次数</div>
            <div class="metric-value">${snapshot.tasks.externalSubmissionCount}</div>
          </div>
        </div>
        <p class="sub-text">${escapeHtml(snapshot.tasks.notice)}</p>
      </div>
      <div class="card">
        <div class="card-head">
          <h3 class="card-title">当前项目审计记录</h3>
          <span class="badge badge-ok">${escapeHtml(snapshot.activeProject?.alias ?? "未选定")}</span>
        </div>
        ${eventsHtml}
      </div>
    </section>
  `;
}

function renderBudgetPanel(snapshot: HubSnapshot): string {
  const slotsHtml = snapshot.policy.slots
    .map(
      (slot) => `
      <div class="budget-slot">
        <div class="card-head">
          <strong>${escapeHtml(slot.platformLabel)}</strong>
          <span class="badge badge-warn">${slot.configured ? "已设定上限" : "未设定上限"}</span>
        </div>
        <div class="sub-text">计量单位：${escapeHtml(slot.unitSummary)}</div>
        <div class="sub-text">
          上限：${escapeHtml(slot.limitDisplay)} · 已用：${escapeHtml(
            slot.usedDisplay,
          )} · 预留：${escapeHtml(slot.reservedDisplay)} · 状态：${escapeHtml(slot.availableDisplay)}
        </div>
      </div>
    `,
    )
    .join("");

  return `
    <section id="panel-budget" role="tabpanel" aria-labelledby="tab-budget" class="panel-stack">
      <div class="card">
        <div class="card-head">
          <h2 class="card-title">预算与授权边界</h2>
          <span class="badge badge-ok">额外付费已关闭</span>
        </div>
        <p class="sub-text">${escapeHtml(snapshot.policy.notice)}</p>
        <div class="panel-stack">${slotsHtml}</div>
        <p class="sub-text">安全防线：禁止自动切换到开发者付费 API、禁止自动充值或跨未授权积分池补扣；提额与放宽权限须本人本地确认。</p>
      </div>
    </section>
  `;
}
