import { renderIcon } from "../icons.js";
import type { PanelViewState } from "../types.js";
import {
  escapeHtml,
  formatShortTime,
  getPlatformSummary,
  safeRenderPlatformSection,
  selectTopPriorityItem,
} from "../utils.js";
import type { HubSnapshot, PlatformId } from "../../shared/types.js";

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
    const colab = getPlatformSummary(snapshot, "colab");
    const sampledText = colab?.sampledAt ? ` · ${formatShortTime(colab.sampledAt)}` : "";
    const statusRows = snapshot.platforms
      .map((p) => {
        const dotClass =
          p.connectionStatus === "connected"
            ? "status-dot status-dot-ok"
            : p.connectionStatus === "degraded"
              ? "status-dot status-dot-warn"
              : "status-dot";
        return `
          <div class="key-val-row">
            <span class="key inline-group"><span class="${dotClass}" aria-hidden="true"></span>${escapeHtml(p.displayName.replace("Google ", ""))}</span>
            <span class="val sub-text">${escapeHtml(p.connectionStatusLabel)}</span>
          </div>
        `;
      })
      .join("");
    return `
      <aside class="overview-aside" aria-label="平台与用量摘要" data-patch-key="overview-aside">
        <h3>平台概览</h3>
        <div>${statusRows}</div>
        <p class="sub-text">暂未设定消费上限${escapeHtml(sampledText)}，可随时在设置中配置。</p>
      </aside>
    `;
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

export function renderOverviewView(state: PanelViewState, snapshot: HubSnapshot): string {
  const priorityHtml = renderOverviewPriority(state, snapshot);

  const platformIds: readonly PlatformId[] = ["colab", "flow", "aistudio"];
  const slotsHtml = platformIds
    .map((id) =>
      safeRenderPlatformSection(id, id.toUpperCase(), () => {
        const info = getPlatformBrief(snapshot, id);
        return `
          <button
            type="button"
            class="slot-btn"
            data-action="switch-tab"
            data-tab="${id}"
            data-testid="overview-platform-${id}"
            data-patch-key="overview-slot-${id}"
          >
            ${renderIcon(info.icon)}
            <span class="slot-copy">
              <strong class="slot-title">${escapeHtml(info.title)}</strong>
              <span class="slot-desc">${escapeHtml(info.desc)}</span>
            </span>
            ${info.tail ? `<span class="slot-tail">${escapeHtml(info.tail)}</span>` : ""}
            ${renderIcon("next", "slot-chevron")}
          </button>
        `;
      }),
    )
    .join("");

  const recentToolsHtml = `
    <section class="section-group section-split" data-patch-key="overview-quick-tools">
      <h3>快速入口</h3>
      <div class="slot-list">
        <button type="button" class="slot-btn" data-action="open-aistudio-tool" data-tool-id="image">
          ${renderIcon("image")}
          <span class="slot-copy">
            <strong class="slot-title">生成与编辑图片</strong>
            <span class="slot-desc">AI Studio · Nano Banana</span>
          </span>
          ${renderIcon("next", "slot-chevron")}
        </button>
        <button type="button" class="slot-btn" data-action="open-aistudio-tool" data-tool-id="speech">
          ${renderIcon("mic")}
          <span class="slot-copy">
            <strong class="slot-title">语音合成</strong>
            <span class="slot-desc">AI Studio · 单人旁白与多人对白</span>
          </span>
          ${renderIcon("next", "slot-chevron")}
        </button>
      </div>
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
        ${priorityHtml}
        <section class="section-group" aria-label="常用操作" data-patch-key="overview-platforms">
          <h2>常用操作</h2>
          <div class="slot-list">${slotsHtml}</div>
        </section>
        ${recentToolsHtml}
        ${agentTipHtml}
      </div>
      ${asideHtml}
    </div>
  `;
}
