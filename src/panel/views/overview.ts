import {
  evaluateCapabilityCatalog,
  findSameNameConflicts,
  resolvePlatformOverviewReadiness,
  searchCapabilities,
} from "../../capabilities/index.js";
import { renderIcon, type IconName } from "../icons.js";
import type { PanelViewState } from "../types.js";
import { renderOverviewGrantSummaryStrip } from "./budget-grants.js";
import { renderOverviewPriorityAlerts } from "./overview-alerts.js";
import { renderOverviewCrossPlatformVideoSection } from "./overview-cross-platform-r31.js";
import {
  escapeHtml,
  formatShortTime,
  getPlatformSummary,
  safeRenderPlatformSection,
  selectTopPriorityItem,
} from "../utils.js";
import type { CapabilityEntryView, HubSnapshot, PlatformId } from "../../shared/types.js";

function getPlatformBrief(snapshot: HubSnapshot, id: PlatformId): {
  title: string;
  desc: string;
  tail: string;
  icon: "gpu" | "image" | "mic";
} {
  const plat = getPlatformSummary(snapshot, id);
  if (id === "colab") {
    const icon = "gpu" as const;
    if (!plat) {
      return { title: "Colab", desc: "算力状态暂不可用", tail: "", icon };
    }
    if (plat.error && plat.connectionStatus === "disconnected") {
      return {
        title: "Colab",
        desc: plat.error.nextAction || "连接异常，点击查看排查步骤",
        tail: "待排查",
        icon,
      };
    }
    const releaseAlerts = plat.colabReleasePendingAlerts ?? [];
    if (releaseAlerts.length > 0) {
      return {
        title: "Colab",
        desc: "有实例尚未确认停机，可能仍在计费",
        tail: "待核对",
        icon,
      };
    }
    const activeRuntime = plat.runtimes?.[0];
    if (activeRuntime) {
      return {
        title: "Colab",
        desc: `${activeRuntime.hardware} 正在运行`,
        tail: "",
        icon,
      };
    }
    const balance = plat.metrics.find((m) => m.key === "compute_units" || m.key === "cu_balance");
    const tail = balance && balance.value !== null ? balance.displayValue : plat.connectionStatusLabel;
    return {
      title: "Colab",
      desc:
        plat.connectionStatus === "unconfigured"
          ? "连接后查看算力、启动运行时或运行脚本"
          : "查看算力、启动运行时或运行脚本",
      tail,
      icon,
    };
  }

  if (id === "flow") {
    const icon = "image" as const;
    if (!plat) {
      return { title: "Flow", desc: "创作状态暂不可用", tail: "", icon };
    }
    if (plat.error && plat.connectionStatus === "disconnected") {
      return {
        title: "Flow",
        desc: plat.error.nextAction || "连接异常，点击查看排查步骤",
        tail: "待排查",
        icon,
      };
    }
    const hasPendingImage = plat.flowImageItems?.some(
      (item) => item.status === "reconciling" || item.status === "redownload_needed",
    );
    if (hasPendingImage) {
      return {
        title: "Flow",
        desc: "有图片待核对或可补下载原图",
        tail: "待处理",
        icon,
      };
    }
    return {
      title: "Flow",
      desc:
        plat.connectionStatus === "unconfigured"
          ? "尚未连接 · 生成图片、视频或查看连接指南"
          : "生成图片、视频或编辑素材",
      tail: plat.connectionStatus === "unconfigured" ? "未连接" : "",
      icon,
    };
  }

  const icon = "mic" as const;
  const ai = snapshot.aistudio;
  if (!plat) {
    return { title: "AI Studio", desc: "工具状态暂不可用", tail: "", icon };
  }
  if (plat.error && plat.connectionStatus === "disconnected") {
    return {
      title: "AI Studio",
      desc: plat.error.nextAction || "连接异常，点击查看排查步骤",
      tail: "待排查",
      icon,
    };
  }
  if (ai && ai.riskBlocks.length > 0) {
    return {
      title: "AI Studio",
      desc: "计费状态待确认，已保留本地草稿",
      tail: "待确认",
      icon,
    };
  }
  if (ai && ai.draftCount > 0) {
    return {
      title: "AI Studio",
      desc: `对话、生图、语音与更多工具（已存 ${ai.draftCount} 份草稿）`,
      tail: "",
      icon,
    };
  }
  return {
    title: "AI Studio",
    desc: "对话、生图、语音与更多工具",
    tail: plat.connectionStatus === "unconfigured" ? "" : "",
    icon,
  };
}

function renderOverviewPriority(state: PanelViewState, snapshot: HubSnapshot): string {
  const top = selectTopPriorityItem(snapshot);
  if (!top) {
    return "";
  }
  const toneClass =
    top.tone === "danger"
      ? "priority-card priority-card-danger"
      : top.tone === "warn"
        ? "priority-card priority-card-warn"
        : "priority-card";
  const btnClass = top.tone === "danger" ? "btn-danger" : "btn-solid";

  return `
    <section class="${toneClass}" data-testid="${escapeHtml(top.testId)}" data-patch-key="overview-priority" role="${top.tone === "danger" ? "alert" : "status"}">
      <div class="priority-title">${escapeHtml(top.title)}</div>
      <p class="sub-text">${escapeHtml(top.detail)}</p>
      <div class="action-row">
        <button type="button" class="${btnClass}" ${top.actionAttr} ${state.busy ? "disabled" : ""}>${escapeHtml(top.actionLabel)}</button>
        ${
          top.remainingCount > 0
            ? `<button type="button" class="priority-more" data-action="open-utility-view" data-tab="tasks" data-testid="overview-priority-more">还有 ${top.remainingCount} 项待处理</button>`
            : ""
        }
      </div>
    </section>
  `;
}

function renderOverviewQuotaAside(snapshot: HubSnapshot): string {
  const configuredBudgets = snapshot.policy.budgets.filter((b) => b.configured);
  if (configuredBudgets.length === 0) {
    return "";
  }

  const rows = configuredBudgets
    .slice(0, 4)
    .map(
      (u) => `
      <div class="key-val-row">
        <span class="key">${escapeHtml(u.platformLabel.replace("Google ", ""))} · ${escapeHtml(u.unitLabel)}</span>
        <span class="val"><strong>${escapeHtml(u.allocatableDisplay)}</strong></span>
      </div>
    `,
    )
    .join("");

  return `
    <aside class="overview-aside" aria-label="可用额度摘要" data-patch-key="overview-aside">
      <div class="row-nowrap">
        <h3>可用额度</h3>
        <button type="button" class="btn-link" data-action="open-settings-section" data-section="budget">管理上限</button>
      </div>
      <div>${rows}</div>
    </aside>
  `;
}

// V04 (#24) Compact cross-platform purpose search placed below the 3 platform slots
// so nav bottom stays <= 125px and all 3 platforms remain visible above fold at 375x760.
function getCapabilityTagClass(entry: CapabilityEntryView): string {
  if (entry.readinessState === "ready") return "tag tag-ok";
  if (
    entry.readinessState === "not_installed" ||
    entry.readinessState === "login_required" ||
    entry.readinessState === "readonly_only" ||
    entry.readinessState === "blocked"
  ) {
    return "tag tag-warn";
  }
  if (entry.manualExecutable === "direct" && !entry.degraded) return "tag tag-ok";
  if (entry.manualExecutable === "repair_required" || entry.manualExecutable === "unavailable") {
    return "tag tag-warn";
  }
  return "tag";
}

function getCapabilityIconName(entry: CapabilityEntryView): IconName {
  if (entry.icon === "gpu") return "gpu";
  if (entry.icon === "image") return "image";
  if (entry.icon === "video") return "video";
  if (entry.icon === "mic") return "mic";
  if (entry.icon === "wave") return "wave";
  if (entry.icon === "music") return "music";
  if (entry.icon === "compare") return "compare";
  if (entry.icon === "code") return "code";
  if (entry.icon === "folder") return "folder";
  if (entry.icon === "link") return "link";
  if (entry.icon === "chat") return "chat";
  return "doc";
}

function renderGlobalCapabilitySearch(state: PanelViewState, snapshot: HubSnapshot): string {
  const query = state.globalSearchQuery.trim();
  const catalog =
    snapshot.capabilityCatalog ??
    evaluateCapabilityCatalog({
      platforms: snapshot.platforms,
      aistudio: snapshot.aistudio,
      policy: snapshot.policy,
      evaluatedAt: snapshot.generatedAt,
    });

  let resultsHtml = "";
  if (query.length > 0) {
    const matches = searchCapabilities(catalog, query).map((m) => m.entry);
    const conflicts = findSameNameConflicts(catalog, matches);

    const conflictHtml = conflicts
      .map(
        (c) =>
          `<div class="notice notice-warn" role="status" data-testid="overview-same-name-notice-${escapeHtml(c.alias.replace(/\s+/g, "-").toLowerCase())}">${escapeHtml(c.note)}</div>`,
      )
      .join("");

    if (matches.length === 0) {
      resultsHtml = `<p class="sub-text" data-testid="overview-capability-empty">没有匹配「${escapeHtml(query)}」的功能，试试“生图”“配音”“推理”“视频”“算力”或“Nano Banana”。</p>`;
    } else {
      const itemsHtml = matches
        .slice(0, 12)
        .map((entry) => {
          const safeId = escapeHtml(entry.id);
          const tagCls = getCapabilityTagClass(entry);
          const route = entry.panelRoute;
          const nextStep = entry.primaryNextStep;
          const readinessLabel = entry.readinessLabel ?? entry.manualExecutableLabel;
          const readinessState = entry.readinessState ?? "blocked";
          const actionBtnLabel = nextStep?.label ?? entry.actionLabel;
          const actionBtnClass =
            readinessState === "ready" || (entry.actionKind === "run_direct" && entry.canRunDirect)
              ? "btn-solid cap-result-action"
              : "btn-outline cap-result-action";
          // Route all setup / readonly / blocked next steps in-place to their platform view — NEVER to diagnostics/settings.
          const effectiveTab =
            route.tab === "settings" ? entry.platform : route.tab;
          const routeAttrs = [
            `data-action="open-capability"`,
            `data-cap-id="${safeId}"`,
            `data-cap-tab="${escapeHtml(effectiveTab)}"`,
            `data-cap-action-kind="${escapeHtml(entry.actionKind)}"`,
            `data-cap-readiness="${escapeHtml(readinessState)}"`,
            nextStep ? `data-cap-next-step-kind="${escapeHtml(nextStep.kind)}"` : "",
            route.toolId ? `data-cap-tool-id="${escapeHtml(route.toolId)}"` : "",
            route.flowMode ? `data-cap-flow-mode="${escapeHtml(route.flowMode)}"` : "",
          ]
            .filter(Boolean)
            .join(" ");

          return `
            <div class="cap-result-item" data-testid="overview-cap-result-${safeId}" data-cap-platform="${escapeHtml(entry.platform)}" data-cap-readiness="${escapeHtml(readinessState)}">
              <div class="cap-result-head">
                <span class="inline-group">
                  ${renderIcon(getCapabilityIconName(entry))}
                  <strong class="cap-result-title">${escapeHtml(entry.title)}</strong>
                </span>
                <span class="${tagCls}" data-testid="overview-cap-readiness-${safeId}">${escapeHtml(readinessLabel)}</span>
              </div>
              <div class="cap-result-meta">
                <span class="tag">${escapeHtml(entry.platformLabel)}</span>
                <span>单位：${escapeHtml(entry.unitLabel)}</span>
                <span>Agent：${escapeHtml(readinessLabel)}（${escapeHtml(entry.agentExecutableLabel)}）</span>
              </div>
              ${
                entry.channelDisclaimer
                  ? `<div class="sub-text">${escapeHtml(entry.channelDisclaimer)}</div>`
                  : ""
              }
              ${
                nextStep?.reason
                  ? `<div class="sub-text" data-testid="overview-cap-reason-${safeId}">下一步说明：${escapeHtml(nextStep.reason)}</div>`
                  : entry.blockedReason
                    ? `<div class="sub-text">原因：${escapeHtml(entry.blockedReason)}${entry.retestCondition ? `（复测：${escapeHtml(entry.retestCondition)}）` : ""}</div>`
                    : ""
              }
              <button type="button" class="${actionBtnClass}" ${routeAttrs} data-testid="overview-cap-action-${safeId}">
                ${escapeHtml(actionBtnLabel)}
              </button>
            </div>
          `;
        })
        .join("");

      resultsHtml = `${conflictHtml}<div class="cap-result-list" data-testid="overview-capability-results">${itemsHtml}</div>`;
    }
  }

  return `
    <section class="section-group section-split" aria-label="按用途搜索三平台功能" data-patch-key="overview-capability-search">
      <label class="search-box">
        ${renderIcon("search")}
        <input
          id="overview-capability-search"
          type="search"
          aria-label="按用途搜索三平台功能"
          placeholder="搜索三平台功能（如生图、配音、推理、算力、Nano Banana）"
          value="${escapeHtml(state.globalSearchQuery)}"
          data-testid="overview-capability-search-input"
        />
      </label>
      ${resultsHtml}
    </section>
  `;
}

export function renderOverviewView(state: PanelViewState, snapshot: HubSnapshot): string {
  const alertsHtml = renderOverviewPriorityAlerts(state, snapshot);
  const priorityHtml = alertsHtml ? "" : renderOverviewPriority(state, snapshot);

  const catalog =
    snapshot.capabilityCatalog ??
    evaluateCapabilityCatalog({
      platforms: snapshot.platforms,
      aistudio: snapshot.aistudio,
      policy: snapshot.policy,
      evaluatedAt: snapshot.generatedAt,
    });
  const platformIds: readonly PlatformId[] = ["colab", "flow", "aistudio"];
  const slotsHtml = platformIds
    .map((id) =>
      safeRenderPlatformSection(id, id.toUpperCase(), () => {
        const info = getPlatformBrief(snapshot, id);
        const r = resolvePlatformOverviewReadiness(id, catalog.entries);
        const tailText = r ? r.readinessLabel : info.tail;
        const descText = r
          ? `${r.primaryNextStep.label} · ${info.desc}`
          : info.desc;
        return `
          <button
            type="button"
            class="slot-btn"
            data-action="switch-tab"
            data-tab="${id}"
            data-testid="overview-platform-${id}"
            data-readiness-state="${escapeHtml(r?.readinessState ?? "blocked")}"
            data-patch-key="overview-slot-${id}"
          >
            ${renderIcon(info.icon)}
            <span class="slot-copy">
              <strong class="slot-title">${escapeHtml(info.title)}</strong>
              <span class="slot-desc">${escapeHtml(descText)}</span>
            </span>
            ${tailText ? `<span class="slot-tail" data-testid="overview-platform-readiness-${id}">${escapeHtml(tailText)}</span>` : ""}
            ${renderIcon("next", "slot-chevron")}
          </button>
        `;
      }),
    )
    .join("");

  const capabilitySearchHtml = renderGlobalCapabilitySearch(state, snapshot);

  const readyAiStudioEntry = catalog.entries.find(
    (entry) => entry.platform === "aistudio" && entry.readinessState === "ready",
  );
  const quickOpenersHtml = `
    <section class="section-group section-split" data-patch-key="overview-quick-openers" data-testid="overview-quick-openers">
      <div class="row-nowrap">
        <h3>直接进入表单</h3>
        <span class="sub-text">仅打开输入页 · 不自动消费</span>
      </div>
      <div class="slot-list">
        <button
          type="button"
          class="slot-btn"
          data-action="quick-open-form"
          data-target-tab="colab"
          data-testid="overview-quick-open-colab"
        >
          ${renderIcon("gpu")}
          <span class="slot-copy">
            <strong class="slot-title">Colab 算力开机</strong>
            <span class="slot-desc">选择硬件与计划时长（打开表单不自动开机）</span>
          </span>
          ${renderIcon("next", "slot-chevron")}
        </button>
        <button
          type="button"
          class="slot-btn"
          data-action="quick-open-form"
          data-target-tab="flow"
          data-flow-mode="image"
          data-testid="overview-quick-open-flow-image"
        >
          ${renderIcon("image")}
          <span class="slot-copy">
            <strong class="slot-title">Flow 生成图片</strong>
            <span class="slot-desc">填写描述与画幅（未连接也可先写草稿）</span>
          </span>
          ${renderIcon("next", "slot-chevron")}
        </button>
        <button
          type="button"
          class="slot-btn"
          data-action="quick-open-form"
          data-target-tab="flow"
          data-flow-mode="video"
          data-testid="overview-quick-open-flow-video"
        >
          ${renderIcon("video")}
          <span class="slot-copy">
            <strong class="slot-title">Flow 生成视频</strong>
            <span class="slot-desc">文生、图生、首尾帧与多素材视频表单</span>
          </span>
          ${renderIcon("next", "slot-chevron")}
        </button>
        ${
          readyAiStudioEntry
            ? `<button
                type="button"
                class="slot-btn"
                data-action="open-aistudio-tool"
                data-tool-id="${escapeHtml(readyAiStudioEntry.panelRoute.toolId ?? "chat")}"
                data-testid="overview-quick-open-aistudio"
              >
                ${renderIcon("chat")}
                <span class="slot-copy">
                  <strong class="slot-title">${escapeHtml(readyAiStudioEntry.title)}</strong>
                  <span class="slot-desc">AI Studio · 已就绪</span>
                </span>
                ${renderIcon("next", "slot-chevron")}
              </button>`
            : ""
        }
      </div>
    </section>
  `;

  const detectedWs = snapshot.detectedWorkspace;
  const detectedWorkspaceHtml = detectedWs?.available
    ? `<div class="sub-text" data-patch-key="overview-detected-ws" data-testid="detected-workspace-note">已检测到工作区「${escapeHtml(
        detectedWs.alias ?? "当前目录",
      )}」（${escapeHtml(detectedWs.note || "未自动关联或授权，按需在任务中关联")}）</div>`
    : "";

  const globalDrafts = snapshot.globalDrafts ?? [];
  const globalDraftsHtml = `
    <section class="section-group section-split" data-patch-key="overview-global-drafts" data-testid="global-drafts-section">
      <div class="row-nowrap">
        <h3>全局草稿</h3>
        ${
          state.canCallServerTools
            ? `<button type="button" id="btn-global-draft-new" data-testid="btn-global-draft-new" class="btn-outline" data-action="global-draft-new" ${state.busy ? "disabled" : ""}>新建草稿</button>`
            : ""
        }
      </div>
      ${
        state.globalDraftError
          ? `<div class="notice notice-danger" role="alert">${escapeHtml(state.globalDraftError)}</div>`
          : ""
      }
      ${
        state.globalDraftFormOpen
          ? `
            <form id="global-draft-form" class="card-section" data-patch-key="global-draft-form">
              <label class="field-stack">
                <span class="field-label">草稿标题</span>
                <input id="global-draft-title" class="field-input" type="text" maxlength="160" value="${escapeHtml(state.globalDraftTitle)}" placeholder="输入草稿标题" />
              </label>
              <label class="field-stack">
                <span class="field-label">提示词或备注</span>
                <textarea id="global-draft-prompt" class="field-textarea" placeholder="仅保存在本机当前会话，重开侧栏可恢复">${escapeHtml(state.globalDraftPrompt)}</textarea>
              </label>
              <label class="check-label">
                <input type="checkbox" data-action="toggle-global-draft-shared" ${state.globalDraftShared ? "checked" : ""} />
                <span>共享给 Agent（默认关闭，仅当前会话可见）</span>
              </label>
              <div class="action-row">
                <button type="button" id="btn-global-draft-save" data-testid="btn-global-draft-save" class="btn-solid" data-action="global-draft-save" ${state.busy ? "disabled" : ""}>保存草稿</button>
                <button type="button" class="btn-outline" data-action="global-draft-cancel">收起</button>
                ${
                  state.globalDraftId
                    ? `<button type="button" class="btn-danger" data-action="global-draft-close" data-draft-id="${escapeHtml(state.globalDraftId)}" ${state.busy ? "disabled" : ""}>关闭草稿</button>`
                    : ""
                }
              </div>
            </form>
          `
          : ""
      }
      ${
        globalDrafts.length > 0
          ? `<div class="slot-list" data-testid="global-drafts-list">${globalDrafts
              .slice(0, 6)
              .map(
                (d) => `
                <button type="button" class="slot-btn" data-action="global-draft-open" data-draft-id="${escapeHtml(d.draftId)}" data-testid="global-draft-item-${escapeHtml(d.draftId)}">
                  ${renderIcon("doc")}
                  <span class="slot-copy">
                    <strong class="slot-title">${escapeHtml(d.title)}</strong>
                    <span class="slot-desc">${d.sharedWithAgent ? "已共享给 Agent" : "仅当前会话"} · ${escapeHtml(d.promptPreview)}</span>
                  </span>
                  ${renderIcon("next", "slot-chevron")}
                </button>
              `,
              )
              .join("")}</div>`
          : `<p class="sub-text" data-testid="global-drafts-list">暂无已保存全局草稿，可随时保存灵感并在重开时恢复。</p>`
      }
    </section>
  `;

  const agentTipHtml = `
    <section class="section-group section-split" data-patch-key="overview-agent-tip">
      <h3>也可以交给 Agent</h3>
      <p>在对话里说“帮我查一下当前有哪些机器在运行”，或“用 Flow 做 4 张海报，先看用量”。</p>
    </section>
  `;

  const asideHtml = renderOverviewQuotaAside(snapshot);

  return `
    <div id="panel-overview" role="tabpanel" aria-labelledby="tab-overview" class="view-grid view-grid-overview" data-patch-key="panel-overview">
      <div class="view-col">
        ${alertsHtml}
        ${priorityHtml}
        ${renderOverviewGrantSummaryStrip(snapshot)}
        <section class="section-group" aria-label="常用操作" data-patch-key="overview-platforms">
          <h2>常用操作</h2>
          <div class="slot-list">${slotsHtml}</div>
          ${detectedWorkspaceHtml}
        </section>
        ${capabilitySearchHtml}
        ${quickOpenersHtml}
        ${renderOverviewCrossPlatformVideoSection(snapshot, state)}
        ${globalDraftsHtml}
        ${agentTipHtml}
      </div>
      ${asideHtml}
    </div>
  `;
}
