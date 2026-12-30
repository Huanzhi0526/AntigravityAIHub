import type {
  AiStudioExperimentSubitemId,
  AiStudioExperimentsMemberOverview,
  AiStudioSubitemEligibilityView,
  HubSnapshot,
} from "../../shared/types.js";
import type { PanelViewState } from "../types.js";
import { escapeHtml } from "../utils.js";

// ============================================================
// R29 (#77): Live、Build 与 Agents 三项独立证据与安全门禁面板区
// Browser-safe renderer (ZERO node:* imports, all type="button")
// 日常可见文案严禁出现字面量工程标识（使用自然中文表达）
// ============================================================

function buildFallbackSubitems(): AiStudioSubitemEligibilityView[] {
  const defs: Array<{
    subitemId: AiStudioExperimentSubitemId;
    entryId: "aistudio_live" | "aistudio_build" | "aistudio_agents";
    title: string;
    subtitle: string;
    requiresDeviceConsent: boolean;
    safetySummary: string;
  }> = [
    {
      subitemId: "live",
      entryId: "aistudio_live",
      title: "Live 实时交互",
      subtitle: "麦克风/摄像头独立授权、启停与断线即停采集",
      requiresDeviceConsent: true,
      safetySummary: "拒绝设备授权后采集调用为 0；断线或结束立即确认采集已停止；恢复不自动重启采集。",
    },
    {
      subitemId: "build",
      entryId: "aistudio_build",
      title: "Build 原型构建",
      subtitle: "本地可运行原型包、SHA-256 清单与静态安全审查",
      requiresDeviceConsent: false,
      safetySummary: "仅交付本地可运行原型包；严禁默认发布、部署或开通任何外部云服务或计费项目。",
    },
    {
      subitemId: "agents",
      entryId: "aistudio_agents",
      title: "Agents 任务执行",
      subtitle: "有序执行轨迹、终态回执与未决结果防重核对",
      requiresDeviceConsent: false,
      safetySummary: "完整记录执行轨迹与终态回执；严禁默认发布、部署、扩权或开通额外服务。",
    },
  ];

  return defs.map((d) => ({
    subitemId: d.subitemId,
    entryId: d.entryId,
    toolId: "experiments",
    title: d.title,
    subtitle: d.subtitle,
    status: "blocked",
    statusLabel: "已受阻",
    r04Verdict: "blocked",
    r20State: "r04_blocked",
    productionUnlocked: false,
    inferredFromChatForbidden: true,
    chatReadyIgnored: false,
    evidence: {
      membershipVerified: false,
      permissionVerified: false,
      independentUsageRecorded: false,
      realReceiptRecorded: false,
      membershipEvidence: null,
      permissionEvidence: null,
      usageEvidence: null,
      receiptRef: null,
      updatedAt: null,
    },
    missingEvidence: ["独立会员资格核验", "独立权限状态核验", "独立用量记录", "真实回执证据"],
    blockingReasons: ["当前生产门禁保持受阻，暂未取得该子项的独立真实核验证据。"],
    liveOnlineStatus: "NOT_RUN",
    panelStatusText: "当前已受阻，暂未完成真实在线核验",
    safetySummary: d.safetySummary,
    requiresDeviceConsent: d.requiresDeviceConsent,
    autoPublishBlocked: true,
    autoDeployBlocked: true,
    extraServiceProvisioned: false,
  }));
}

function renderEvidenceChip(label: string, verified: boolean): string {
  const cls = verified ? "tag tag-ok" : "tag tag-danger";
  return `<span class="${cls}">${escapeHtml(label)}：${verified ? "已核验" : "缺失"}</span>`;
}

function renderSubitemCard(subitem: AiStudioSubitemEligibilityView): string {
  const statusClass = subitem.status === "verified_ready" ? "tag tag-ok" : "tag tag-danger";
  const ev = subitem.evidence;

  const lockBadges: string[] = [];
  if (subitem.requiresDeviceConsent) {
    lockBadges.push("设备拒绝后零采集 · 断线即停");
  }
  lockBadges.push("默认禁止发布与部署");
  lockBadges.push("禁止开通额外服务");
  lockBadges.push("禁止由普通对话推断可用");

  const blockingHtml =
    subitem.blockingReasons.length > 0
      ? `<div class="notice notice-warn" role="status" data-testid="r29-subitem-blocking-${escapeHtml(subitem.subitemId)}"><strong>当前说明：</strong>${escapeHtml(subitem.blockingReasons.join("；"))}</div>`
      : "";

  const extraDetail =
    subitem.subitemId === "live"
      ? "设备授权由本人明确控制：拒绝授权时不会启动采集，结束或断线后立即确认已停止采集，恢复核对不会静默重启设备。"
      : subitem.subitemId === "build"
        ? "仅生成经 SHA-256 完整性与静态安全审查的本地可运行原型包，不会默认发布、部署或绑定付费云项目。"
        : "完整保存每一步执行轨迹与终态回执；结果未明时仅允许只读核对原记录，严禁盲目重投或扩权。";

  return `
    <article
      class="exp-card"
      data-patch-key="r29-subitem-${escapeHtml(subitem.subitemId)}"
      data-testid="r29-subitem-card-${escapeHtml(subitem.subitemId)}"
      data-subitem-id="${escapeHtml(subitem.subitemId)}"
      data-status="${escapeHtml(subitem.status)}"
      data-inferred-from-chat-forbidden="true"
      data-auto-publish-blocked="true"
      data-auto-deploy-blocked="true"
      data-extra-service-provisioned="false"
    >
      <div class="row-wrap exp-card-head">
        <strong class="exp-card-title">${escapeHtml(subitem.title)}</strong>
        <span class="${statusClass}" data-testid="r29-subitem-status-${escapeHtml(subitem.subitemId)}">${escapeHtml(subitem.statusLabel)}</span>
      </div>
      <div class="sub-text">${escapeHtml(subitem.subtitle)}</div>
      <div class="sub-text" data-testid="r29-subitem-panel-text-${escapeHtml(subitem.subitemId)}">${escapeHtml(subitem.panelStatusText)}</div>
      <div class="exp-chip-row" data-testid="r29-subitem-evidence-${escapeHtml(subitem.subitemId)}">
        ${renderEvidenceChip("会员资格", ev.membershipVerified)}
        ${renderEvidenceChip("权限状态", ev.permissionVerified)}
        ${renderEvidenceChip("独立用量", ev.independentUsageRecorded)}
        ${renderEvidenceChip("真实回执", ev.realReceiptRecorded)}
      </div>
      <div class="exp-chip-row">
        ${lockBadges.map((text) => `<span class="tag">${escapeHtml(text)}</span>`).join("")}
      </div>
      <div class="sub-text">${escapeHtml(extraDetail)}</div>
      ${blockingHtml}
    </article>
  `;
}

export function renderAiStudioExperimentsMemberSection(
  state: PanelViewState,
  snapshot: HubSnapshot,
): string {
  const overview: AiStudioExperimentsMemberOverview | undefined = snapshot.aistudioExperimentsMember;
  const subitems = overview?.subitems && overview.subitems.length > 0
    ? overview.subitems
    : buildFallbackSubitems();
  const productionUnlocked = Boolean(overview?.productionUnlocked);
  const blockedCount = subitems.filter((s) => s.status === "blocked").length;

  return `
    <section
      class="card-section"
      data-patch-key="aistudio-r29-member-section"
      data-testid="aistudio-r29-member-section"
      data-production-unlocked="${productionUnlocked ? "true" : "false"}"
      data-inferred-from-chat-forbidden="true"
      data-auto-publish-blocked="true"
      data-auto-deploy-blocked="true"
      data-extra-service-provisioned="false"
    >
      <div class="row-wrap">
        <h3>三项独立核验与安全边界</h3>
        <span class="tag ${productionUnlocked ? "tag-ok" : "tag-danger"}" data-testid="r29-gate-badge">
          ${productionUnlocked ? "生产门禁已放行" : `已受阻（${blockedCount}/3）`}
        </span>
      </div>
      <p class="sub-text">
        实时交互、原型构建与任务执行三项各自独立核验会员资格、权限状态、独立用量与真实回执；缺失任意一项即保持受阻，严禁由普通对话可用性推断子项可用。
      </p>
      <div class="notice notice-warn" role="status" data-testid="r29-anti-inference-notice">
        <strong>默认安全锁：</strong>
        禁止由普通对话推断可用 · 拒绝设备授权后零采集 · 默认禁止发布、部署、扩权与开通额外服务 · 绝不回退付费接口或测试桥
      </div>
      <div class="action-row">
        <button
          type="button"
          class="btn-outline"
          data-action="aistudio-r29-refresh"
          data-testid="r29-refresh-btn"
          ${state.busy ? "disabled" : ""}
        >重新检查三项资格</button>
      </div>
      <div class="exp-entry-list" data-testid="r29-subitem-list">
        ${subitems.map((item) => renderSubitemCard(item)).join("")}
      </div>
      <div class="flat-item flat-item-subtle" data-testid="r29-recent-summary">
        <div class="sub-text">
          实时会话记录：${overview?.recentLiveSessions.length ?? 0} ·
          本地原型包：${overview?.recentBuildBundles.length ?? 0} ·
          任务执行轨迹：${overview?.recentAgentRuns.length ?? 0}
        </div>
        <div class="sub-text">
          当前真实在线核验：暂未完成真实在线核验（离线与只读检查均不代表真实在线通过）。
        </div>
      </div>
    </section>
  `;
}
