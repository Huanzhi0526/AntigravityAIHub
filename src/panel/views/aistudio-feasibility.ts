import type {
  AiStudioCheckLiveStatus,
  AiStudioFeasibilityAssessment,
  AiStudioOfflineContractStatus,
  AiStudioOverviewDetail,
} from "../../shared/types.js";
import { escapeHtml } from "../utils.js";

// ============================================================
// R04 (#52): AI Studio 会员网页接入可行性裁决卡片
// Browser-safe renderer (ZERO node:* imports, ZERO 假执行按钮)
// ============================================================

const LIVE_STATUS_LABELS: Record<AiStudioCheckLiveStatus, string> = {
  NOT_RUN: "未测（待在线核验）",
  blocked: "受阻",
  passed: "已通过",
};

const OFFLINE_STATUS_LABELS: Record<AiStudioOfflineContractStatus, string> = {
  offline_contract_verified: "离线契约已核对",
  not_applicable: "不适用",
  NOT_RUN: "未测（待核验）",
};

function sanitizeDailyUiText(text: string): string {
  return text.replace(/NOT_RUN/g, "未测");
}

function toDomLiveStatus(status: AiStudioCheckLiveStatus): string {
  return status === "NOT_RUN" ? "untested" : status;
}

function liveStatusTagClass(status: AiStudioCheckLiveStatus): string {
  if (status === "passed") return "tag tag-ok";
  if (status === "blocked") return "tag tag-danger";
  return "tag tag-warn";
}

function renderMinimalChecks(feasibility: AiStudioFeasibilityAssessment): string {
  const rows = feasibility.minimalChecks
    .map(
      (item) => `
      <li class="flat-item flat-item-subtle" data-testid="aistudio-feasibility-check-${escapeHtml(item.id)}" data-live-status="${escapeHtml(toDomLiveStatus(item.liveStatus))}">
        <div class="row-nowrap">
          <strong>${escapeHtml(item.label)}</strong>
          <span class="${liveStatusTagClass(item.liveStatus)}" data-testid="aistudio-feasibility-check-status-${escapeHtml(item.id)}">${escapeHtml(LIVE_STATUS_LABELS[item.liveStatus])}</span>
        </div>
        <div class="sub-text">离线契约：${escapeHtml(OFFLINE_STATUS_LABELS[item.offlineContractStatus])} · 在线实测：${escapeHtml(LIVE_STATUS_LABELS[item.liveStatus])}</div>
        <div class="sub-text">${escapeHtml(sanitizeDailyUiText(item.reason))}</div>
      </li>
    `,
    )
    .join("");

  return `<ul class="flat-list" data-testid="aistudio-feasibility-checks">${rows}</ul>`;
}

function renderRouteEvaluations(feasibility: AiStudioFeasibilityAssessment): string {
  const items = feasibility.routeEvaluations
    .map(
      (route) => `
      <li class="flat-item flat-item-subtle" data-testid="aistudio-feasibility-route-${escapeHtml(route.id)}" data-route-status="${escapeHtml(route.status)}">
        <div class="row-nowrap">
          <strong>${escapeHtml(route.title)}</strong>
          <span class="tag ${route.viableAsProductionMemberBackend ? "tag-ok" : "tag-warn"}">${route.viableAsProductionMemberBackend ? "可生产" : "不可解锁"}</span>
        </div>
        <div class="sub-text">${escapeHtml(route.statusLabel)}</div>
        <div class="sub-text">${escapeHtml(route.summary)}</div>
      </li>
    `,
    )
    .join("");

  return `<ul class="flat-list" data-testid="aistudio-feasibility-routes">${items}</ul>`;
}

export function renderAiStudioFeasibilityCard(ai?: AiStudioOverviewDetail): string {
  const feasibility = ai?.feasibility;
  if (!feasibility) {
    return `
      <section class="card-section" data-patch-key="aistudio-feasibility" data-testid="aistudio-feasibility-card" data-verdict="blocked" data-unlocked="false">
        <div class="row-nowrap">
          <h3>接入可行性结论（R04）</h3>
          <span class="tag tag-danger" data-testid="aistudio-feasibility-verdict">受阻（未解锁会员在线执行）</span>
        </div>
        <p class="sub-text">尚未载入可行性裁决快照；生产门禁默认保持受阻，不会解锁会员在线执行或回退开发者付费 API。</p>
      </section>
    `;
  }

  const isUnlocked =
    feasibility.overallVerdict === "adoptable" && feasibility.liveMemberExecutionUnlocked;
  const badgeClass = isUnlocked ? "tag tag-ok" : "tag tag-danger";

  const blockerItemsHtml = feasibility.blockingReasons
    .map((reason) => `<li class="sub-text">${escapeHtml(sanitizeDailyUiText(reason))}</li>`)
    .join("");

  const rejectedSignalsHtml =
    feasibility.rejectedSubstituteSignals.length > 0
      ? `
        <div class="notice notice-warn" role="status" data-testid="aistudio-feasibility-rejected-substitutes">
          <strong>已拒绝的替代信号</strong>
          <ul class="flat-list">
            ${feasibility.rejectedSubstituteSignals.map((s) => `<li class="sub-text">${escapeHtml(s)}</li>`).join("")}
          </ul>
        </div>
      `
      : "";

  const nonSubHtml = feasibility.nonSubstitutabilityRules
    .map((rule) => `<li class="sub-text">${escapeHtml(rule)}</li>`)
    .join("");

  return `
    <section
      class="card-section"
      data-patch-key="aistudio-feasibility"
      data-testid="aistudio-feasibility-card"
      data-verdict="${escapeHtml(feasibility.overallVerdict)}"
      data-unlocked="${isUnlocked ? "true" : "false"}"
      data-r20-gate="${escapeHtml(feasibility.r20ProductionGateStatus)}"
    >
      <div class="row-nowrap">
        <h3>接入可行性结论（R04）</h3>
        <span class="${badgeClass}" data-testid="aistudio-feasibility-verdict">${escapeHtml(feasibility.verdictLabel)}</span>
      </div>
      <div class="notice ${isUnlocked ? "notice-ok" : "notice-danger"}" role="status" data-testid="aistudio-feasibility-summary">
        <div><strong>门禁状态：</strong>verdict=${escapeHtml(feasibility.overallVerdict)} · liveMemberExecutionUnlocked=${isUnlocked ? "true" : "false"} · R20=${escapeHtml(feasibility.r20ProductionGateStatus)}</div>
        <div class="sub-text">${escapeHtml(sanitizeDailyUiText(feasibility.evidenceTiers.blockedGateSummary))}</div>
        <div class="sub-text">证据分层：离线契约=${escapeHtml(sanitizeDailyUiText(feasibility.evidenceTiers.offlineContract))} · 本机只读=${escapeHtml(sanitizeDailyUiText(feasibility.evidenceTiers.localReadOnly))} · 真实在线=${escapeHtml(sanitizeDailyUiText(feasibility.evidenceTiers.liveOnlineExecution))}</div>
      </div>
      ${rejectedSignalsHtml}
      ${
        feasibility.blockingReasons.length > 0
          ? `<div class="sub-text" data-testid="aistudio-feasibility-blockers"><strong>当前阻塞项：</strong><ul class="flat-list">${blockerItemsHtml}</ul></div>`
          : ""
      }
      <details class="flat-details" open data-patch-key="aistudio-feasibility-checks-panel">
        <summary><span>7 项最小在线验证清单</span><span class="tag tag-warn">${feasibility.minimalChecks.filter((c) => c.liveStatus === "NOT_RUN").length} 项待核验</span></summary>
        ${renderMinimalChecks(feasibility)}
      </details>
      <details class="flat-details" data-patch-key="aistudio-feasibility-routes-panel">
        <summary><span>接入路线对比（5 条）</span><span class="tag">条款与分发核对</span></summary>
        <div class="flat-item flat-item-subtle">
          <div class="sub-text">${escapeHtml(feasibility.complianceAssessment.summary)}</div>
        </div>
        ${renderRouteEvaluations(feasibility)}
        <div class="flat-item flat-item-subtle">
          <strong>禁止替代原则</strong>
          <ul class="flat-list">${nonSubHtml}</ul>
        </div>
      </details>
    </section>
  `;
}
