import {
  METRIC_FRESHNESS_LABELS,
  METRIC_SOURCE_LABELS,
  type HubSnapshot,
  type HubTabId,
  type PlatformRuntimeSummary,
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
  };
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

function renderRuntimeList(
  platformId: string,
  runtimes: readonly PlatformRuntimeSummary[] | undefined,
  runtimeListStatus: "verified" | "stale" | "unknown" | undefined,
): string {
  if (runtimeListStatus === undefined && (!runtimes || runtimes.length === 0)) {
    return "";
  }

  if (runtimeListStatus === "unknown") {
    return `
      <div class="runtime-section" data-testid="runtimes-${escapeHtml(platformId)}">
        <div class="runtime-section-title">活动实例列表</div>
        <p class="sub-text">实例明细与归属：未知（未核实前禁止停机）</p>
      </div>
    `;
  }

  const items = runtimes ?? [];
  if (items.length === 0) {
    return `
      <div class="runtime-section" data-testid="runtimes-${escapeHtml(platformId)}">
        <div class="runtime-section-title">活动实例列表${
          runtimeListStatus === "stale" ? "（陈旧缓存）" : ""
        }</div>
        <p class="sub-text">当前无活动实例（0 个）</p>
      </div>
    `;
  }

  const rowsHtml = items
    .map((rt) => {
      const ownerBadgeClass =
        rt.ownership === "hub_owned"
          ? "badge-ok"
          : rt.ownership === "external_owned"
            ? "badge-neutral"
            : "badge-warn";
      return `
        <li class="runtime-item" data-testid="runtime-item-${escapeHtml(rt.id)}" data-ownership="${escapeHtml(
          rt.ownership,
        )}">
          <div class="runtime-head">
            <strong class="runtime-name">[${escapeHtml(rt.sessionName)}] ${escapeHtml(rt.hardware)}</strong>
            <span class="badge ${ownerBadgeClass}">${escapeHtml(rt.ownershipLabel)}</span>
          </div>
          <div class="sub-text">
            标识 ${escapeHtml(rt.id)} · ${escapeHtml(rt.machineShape)} / ${escapeHtml(
              rt.variant,
            )} · ${escapeHtml(rt.status)}
          </div>
          <div class="sub-text">${escapeHtml(rt.ownershipReason)}</div>
          ${
            rt.lastExecution
              ? `<div class="sub-text">最近执行：${escapeHtml(rt.lastExecution)}</div>`
              : ""
          }
        </li>
      `;
    })
    .join("");

  return `
    <div class="runtime-section" data-testid="runtimes-${escapeHtml(platformId)}">
      <div class="runtime-section-title">活动实例（${items.length} 个${
        runtimeListStatus === "stale" ? " · 陈旧缓存" : ""
      }）</div>
      <ul class="runtime-list">${rowsHtml}</ul>
    </div>
  `;
}

function renderOverviewPanel(state: PanelViewState, snapshot: HubSnapshot): string {
  const hostBanner =
    snapshot.host.uiRenderMode === "text_only"
      ? `<div class="banner banner-warn">${escapeHtml(snapshot.host.uiRenderNote)}</div>`
      : "";

  const cardsHtml = snapshot.platforms
    .map((platform) => {
      const statusBadgeClass =
        platform.connectionStatus === "connected"
          ? "badge-ok"
          : platform.connectionStatus === "disconnected"
            ? "badge-danger"
            : "badge-warn";

      const staleBadgeHtml =
        platform.freshness === "stale"
          ? `<span class="badge badge-warn" data-testid="stale-badge-${escapeHtml(platform.id)}">${escapeHtml(
              METRIC_FRESHNESS_LABELS.stale,
            )}</span>`
          : "";

      const dependencyHtml = platform.dependency
        ? `<div class="sub-text" data-testid="dependency-${escapeHtml(platform.id)}">依赖：${escapeHtml(
            platform.dependency.name,
          )} ${
            platform.dependency.installed
              ? `${platform.dependency.version ? `v${escapeHtml(platform.dependency.version)} ` : ""}（${escapeHtml(
                  platform.dependency.locationLabel,
                )}）`
              : `未安装（${escapeHtml(platform.dependency.locationLabel)}）`
          }</div>`
        : "";

      const staleBannerHtml =
        platform.freshness === "stale" && platform.staleReason
          ? `<div class="card-callout card-callout-warn" role="status" data-testid="stale-banner-${escapeHtml(
              platform.id,
            )}">${escapeHtml(platform.staleReason)}</div>`
          : "";

      const platformErrorHtml =
        platform.error && platform.freshness !== "stale"
          ? `<div class="card-callout card-callout-danger" role="alert" data-testid="platform-error-${escapeHtml(
              platform.id,
            )}"><strong>[${escapeHtml(platform.error.code)}]</strong> ${escapeHtml(
              platform.error.message,
            )}</div>`
          : "";

      const metricsHtml = platform.metrics
        .map((metric) => {
          const sourceText =
            metric.freshness === "stale"
              ? `来源：${METRIC_SOURCE_LABELS[metric.source]} · ${METRIC_FRESHNESS_LABELS.stale}`
              : `来源：${METRIC_SOURCE_LABELS[metric.source]}`;
          return `
          <div class="metric-box">
            <div class="metric-label">${escapeHtml(metric.label)}</div>
            <div class="metric-value" data-testid="metric-${escapeHtml(platform.id)}-${escapeHtml(
              metric.key,
            )}">${escapeHtml(metric.displayValue)}</div>
            <div class="metric-source">${escapeHtml(sourceText)}</div>
          </div>
        `;
        })
        .join("");

      const balanceNoteHtml = platform.balanceDisclosure
        ? `<div class="sub-text" data-testid="balance-note-${escapeHtml(platform.id)}"><strong>余额说明：</strong>${escapeHtml(
            platform.balanceDisclosure,
          )}</div>`
        : "";

      const runtimesHtml = renderRuntimeList(
        platform.id,
        platform.runtimes,
        platform.runtimeListStatus,
      );

      const capabilityDisclaimerHtml = platform.capabilityDisclaimer
        ? `<div class="sub-text" data-testid="capability-note-${escapeHtml(platform.id)}"><strong>能力边界：</strong>${escapeHtml(
            platform.capabilityDisclaimer,
          )}</div>`
        : "";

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
              ${staleBadgeHtml}
            </div>
          </div>
          <div class="sub-text" data-testid="platform-meta-${escapeHtml(platform.id)}">
            账号：${escapeHtml(platform.accountAlias)} · 数据来源：${escapeHtml(
              platform.dataSourceLabel,
            )} · 采样：${escapeHtml(
              platform.sampledAt ? `${formatShortTime(platform.sampledAt)} (${platform.sampledAt})` : "尚未采样",
            )}
          </div>
          ${dependencyHtml}
          ${staleBannerHtml}
          ${platformErrorHtml}
          <div class="metrics-grid">${metricsHtml}</div>
          ${balanceNoteHtml}
          ${runtimesHtml}
          ${capabilityDisclaimerHtml}
          ${missingHtml}
          <p class="sub-text"><strong>下一步：</strong>${escapeHtml(platform.nextStep)}</p>
          ${openLinkBtn}
        </article>
      `;
    })
    .join("");

  return `
    <section id="panel-overview" role="tabpanel" aria-labelledby="tab-overview" class="panel-stack">
      ${hostBanner}
      <div class="platform-grid">${cardsHtml}</div>
    </section>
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
