import type {
  HubSnapshot,
  OverviewPriorityAlertItem,
  OverviewPriorityAlertsView,
} from "../../shared/types.js";
import type { PanelViewState } from "../types.js";
import { escapeHtml } from "../utils.js";

function buildAlertActionAttr(item: OverviewPriorityAlertItem): string {
  switch (item.actionTarget) {
    case "colab":
      return `data-action="switch-tab" data-tab="colab"`;
    case "reconcile":
      return item.jobId
        ? `data-action="control-reconcile" data-job-id="${escapeHtml(item.jobId)}"`
        : `data-action="open-utility-view" data-tab="tasks"`;
    case "handoff":
      return item.handoffRef
        ? `data-action="goto-handoff-task" data-handoff-ref="${escapeHtml(item.handoffRef)}"`
        : `data-action="open-utility-view" data-tab="tasks"`;
    case "policy":
      return `data-action="open-settings-section" data-section="budget"`;
    default:
      return `data-action="open-utility-view" data-tab="tasks"`;
  }
}

function getCategoryLabel(category: OverviewPriorityAlertItem["category"]): string {
  if (category === "unreleased_resource") return "未释放资源";
  if (category === "possible_charge_pending") return "待核对可能扣费";
  return "等待本人处理";
}

function getCategoryTagClass(item: OverviewPriorityAlertItem): string {
  if (item.severity === "danger") return "tag tag-danger";
  if (item.severity === "warn") return "tag tag-warn";
  return "tag";
}

/**
 * R06 (#54): High-priority risk alert banner mounted at the TOP of the Overview view.
 * Always surfaces in strict order:
 *   1. Unreleased resources (active / release_pending)
 *   2. Possible-charge / pending reconciliation (outcome_unknown / pending_settlement)
 *   3. Tasks waiting on human action (waiting_handoff / pending policy / pending grant)
 * Plus explicit invariants: 取消不代表退款 & 取回已有文件绝不重新生成.
 */
export function renderOverviewPriorityAlerts(
  state: PanelViewState,
  snapshot: HubSnapshot,
): string {
  const alerts: OverviewPriorityAlertsView | undefined = snapshot.overviewPriorityAlerts;
  if (!alerts || alerts.totalAlertCount === 0) {
    return "";
  }

  const cardClass =
    alerts.highestSeverity === "danger"
      ? "priority-card priority-card-danger"
      : alerts.highestSeverity === "warn"
        ? "priority-card priority-card-warn"
        : "priority-card";

  const visibleItems = alerts.items.slice(0, 3);
  const overflowCount = Math.max(0, alerts.items.length - visibleItems.length);

  const seenLegacyTestId = new Set<string>();
  const itemsHtml = visibleItems
    .map((item) => {
      const btnClass = item.severity === "danger" ? "btn-danger" : "btn-solid";
      let legacyTestId = "";
      if (
        item.category === "unreleased_resource" &&
        !seenLegacyTestId.has("overview-priority-release-pending")
      ) {
        legacyTestId = "overview-priority-release-pending";
      } else if (
        item.category === "possible_charge_pending" &&
        !seenLegacyTestId.has("overview-priority-reconciling")
      ) {
        legacyTestId = "overview-priority-reconciling";
      } else if (
        item.category === "waiting_human" &&
        item.actionTarget === "handoff" &&
        !seenLegacyTestId.has("overview-priority-handoff")
      ) {
        legacyTestId = "overview-priority-handoff";
      } else if (
        item.category === "waiting_human" &&
        item.actionTarget === "policy" &&
        !seenLegacyTestId.has("overview-priority-policy")
      ) {
        legacyTestId = "overview-priority-policy";
      }
      if (legacyTestId) {
        seenLegacyTestId.add(legacyTestId);
      }
      return `
        <div
          class="flat-item flat-item-subtle"
          data-testid="overview-alert-item-${escapeHtml(item.category)}"
          data-priority-rank="${item.priorityRank}"
          data-alert-id="${escapeHtml(item.id)}"
        >
          ${legacyTestId ? `<span data-testid="${legacyTestId}" style="display:block;">` : ""}
          <div class="row-nowrap" style="flex-wrap:wrap;gap:6px;">
            <span class="${getCategoryTagClass(item)}">P${item.priorityRank} · ${escapeHtml(getCategoryLabel(item.category))}</span>
            <strong style="overflow-wrap:anywhere;">${escapeHtml(item.title)}</strong>
          </div>
          <p class="sub-text" style="margin:4px 0 0;overflow-wrap:anywhere;">${escapeHtml(item.detail)}</p>
          <div class="action-row" style="margin-top:6px;">
            <button
              type="button"
              class="${btnClass}"
              ${buildAlertActionAttr(item)}
              data-testid="overview-alert-action-${escapeHtml(item.id)}"
              ${state.busy ? "disabled" : ""}
            >${escapeHtml(item.actionLabel)}</button>
          </div>
          ${legacyTestId ? `</span>` : ""}
        </div>
      `;
    })
    .join("");

  return `
    <section
      class="${cardClass}"
      data-testid="overview-priority-alerts"
      data-patch-key="overview-priority-alerts"
      role="${alerts.highestSeverity === "danger" ? "alert" : "status"}"
      aria-label="高优风险提醒"
      style="margin-bottom:10px;max-width:100%;box-sizing:border-box;"
    >
      <div class="row-nowrap" style="flex-wrap:wrap;gap:6px;">
        <div class="priority-title">风险与待处理提醒（${alerts.totalAlertCount} 项）</div>
        <div class="inline-group" style="flex-wrap:wrap;gap:4px;">
          ${alerts.unreleasedResourceCount > 0 ? `<span class="tag tag-danger" data-testid="overview-alert-count-resource">资源 ${alerts.unreleasedResourceCount}</span>` : ""}
          ${alerts.possibleChargeCount > 0 ? `<span class="tag tag-warn" data-testid="overview-alert-count-charge">待核对 ${alerts.possibleChargeCount}</span>` : ""}
          ${alerts.waitingHumanCount > 0 ? `<span class="tag" data-testid="overview-alert-count-human">待本人 ${alerts.waitingHumanCount}</span>` : ""}
        </div>
      </div>
      <div style="display:flex;flex-direction:column;gap:8px;margin-top:8px;">
        ${itemsHtml}
      </div>
      <div class="sub-text" data-testid="overview-alert-invariants" style="margin-top:8px;overflow-wrap:anywhere;">
        <span class="tag" data-testid="badge-cancel-no-refund">取消不代表退款</span>
        <span class="tag" data-testid="badge-fetch-only-no-regen">取回已有文件绝不重新生成</span>
      </div>
      ${
        overflowCount > 0
          ? `<div class="action-row" style="margin-top:6px;"><button type="button" class="priority-more" data-action="open-utility-view" data-tab="tasks" data-testid="overview-alerts-more">还有 ${overflowCount} 项风险或待办</button></div>`
          : ""
      }
    </section>
  `;
}
