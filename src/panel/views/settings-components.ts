import type {
  HubSnapshot,
  ManagedComponentInventoryItem,
  PlatformId,
} from "../../shared/types.js";
import type { PanelViewState } from "../types.js";
import { escapeHtml } from "../utils.js";

function renderComponentRow(
  state: PanelViewState,
  item: ManagedComponentInventoryItem,
  guardBlocked: boolean,
): string {
  const sourceTagClass =
    item.source === "managed"
      ? "tag-ok"
      : item.source === "user_installed"
        ? "tag-warn"
        : "";
  const isConfirmingRemove = state.componentConfirmRemovePlatform === item.platform;
  const removeDisabled = state.busy || guardBlocked || !item.canRemoveManaged;

  const accountPart = item.accountAlias ? ` · 账号：${escapeHtml(item.accountAlias)}` : "";
  const r04Part = item.r04Blocked
    ? `<div class="sub-text" data-testid="component-r04-blocked-${escapeHtml(item.platform)}">R04 阻塞保护中：生产会员连接未解锁，禁止降级回环测试桥或付费 API。</div>`
    : "";

  const confirmHtml =
    isConfirmingRemove && state.canCallServerTools
      ? `
        <div class="notice notice-warn" data-testid="component-remove-confirm-${escapeHtml(item.platform)}">
          <div class="sub-text">仅清理插件隔离目录（${escapeHtml(item.isolationBoundary.managedRootLabel)}），100% 保留本机自装工具、授权历史与用户产物。</div>
          <div class="action-row" style="flex-wrap:wrap">
            <button type="button" class="btn-danger" data-action="confirm-remove-managed-component" data-platform="${escapeHtml(item.platform)}" data-testid="btn-confirm-remove-${escapeHtml(item.platform)}" ${state.busy || guardBlocked ? "disabled" : ""}>确认仅移除受管目录</button>
            <button type="button" class="btn-outline" data-action="cancel-remove-managed-component" data-platform="${escapeHtml(item.platform)}" ${state.busy ? "disabled" : ""}>取消</button>
          </div>
        </div>
      `
      : "";

  const actionsHtml = state.canCallServerTools
    ? `
      <div class="action-row" style="flex-wrap:wrap">
        <button type="button" class="btn-outline" data-action="repair-component" data-platform="${escapeHtml(item.platform)}" data-testid="btn-repair-component-${escapeHtml(item.platform)}" ${state.busy ? "disabled" : ""}>修复核查</button>
        <button type="button" class="btn-outline" data-action="recheck-component-account" data-platform="${escapeHtml(item.platform)}" data-testid="btn-recheck-component-${escapeHtml(item.platform)}" ${state.busy ? "disabled" : ""}>换号复查</button>
        <button type="button" class="btn-danger" data-action="request-remove-managed-component" data-platform="${escapeHtml(item.platform)}" data-testid="btn-remove-component-${escapeHtml(item.platform)}" ${removeDisabled ? "disabled" : ""}>移除受管</button>
      </div>
    `
    : "";

  return `
    <div class="flat-item flat-item-subtle" data-testid="component-item-${escapeHtml(item.platform)}" style="min-width:0;overflow-wrap:anywhere">
      <div class="row-nowrap" style="flex-wrap:wrap;gap:6px">
        <strong>${escapeHtml(item.displayName)}</strong>
        <span class="tag ${sourceTagClass}" data-testid="component-source-${escapeHtml(item.platform)}">${escapeHtml(item.sourceLabel)}</span>
      </div>
      <div class="sub-text" data-testid="component-version-${escapeHtml(item.platform)}">锁定 v${escapeHtml(item.pinnedVersion)} · 当前 ${escapeHtml(item.detectedVersion ? `v${item.detectedVersion}` : "未检测")}${accountPart}</div>
      <div class="sub-text" data-testid="component-status-${escapeHtml(item.platform)}">${escapeHtml(item.statusLabel)}</div>
      ${r04Part}
      <div class="sub-text">隔离边界：不触碰主配置 · 保留用户自装${item.userInstallDetected ? "（已检测到并保留）" : ""}</div>
      <div class="sub-text">${escapeHtml(item.nextAction)}</div>
      ${confirmHtml}
      ${actionsHtml}
    </div>
  `;
}

export function renderComponentMaintenanceSection(
  state: PanelViewState,
  snapshot: HubSnapshot,
): string {
  const inventory =
    state.componentInventory ??
    state.lifecyclePreflight?.lifecycle.componentInventory ??
    snapshot.lifecycle?.componentInventory ??
    null;

  if (!inventory) {
    return `
      <div class="card-section" data-testid="component-maintenance-card" style="min-width:0;overflow-wrap:anywhere">
        <h3>三平台受管组件维护</h3>
        <p class="sub-text">尚未拉取组件清单，请点击下方「刷新组件盘点」。</p>
        ${
          state.canCallServerTools
            ? `<div class="action-row" style="flex-wrap:wrap"><button type="button" class="btn-outline" data-action="refresh-component-inventory" data-testid="btn-refresh-component-inventory" ${state.busy ? "disabled" : ""}>刷新组件盘点</button></div>`
            : ""
        }
      </div>
    `;
  }

  const guard = inventory.guard;
  const guardBanner = guard.blocked
    ? `
      <div class="notice notice-danger" role="alert" data-testid="component-guard-blocked-banner" style="overflow-wrap:anywhere">
        <strong>${escapeHtml(guard.blockingCode ?? "RESOURCE_OR_SETTLEMENT_IN_USE")}：已硬性禁止破坏性清理</strong>
        <div class="sub-text">${escapeHtml(guard.blockingReason ?? "检测到活动资源或未结算任务，请先核清后再移除受管组件。")}</div>
        <div class="sub-text">活动/待释放实例 ${guard.activeOrPendingRuntimesCount} · 未结算预留 ${guard.unsettledReservationsCount} · 待处理/对账任务 ${guard.pendingOrReconcilingJobsCount} · 待接手 ${guard.waitingHandoffsCount}</div>
      </div>
    `
    : `
      <div class="notice notice-ok" data-testid="component-guard-clear-banner" style="overflow-wrap:anywhere">
        <div class="sub-text">当前无活动实例或未结算任务阻塞 · 已保护用户产物 ${guard.userArtifactsCount} 份 · 授权历史 ${guard.authHistoryPreservedCount} 条</div>
      </div>
    `;

  const resultBanner = state.componentMaintenanceResult
    ? `
      <div class="notice ${state.componentMaintenanceResult.ok ? "notice-ok" : "notice-warn"}" role="status" data-testid="component-maintenance-result" style="overflow-wrap:anywhere">
        <strong>${escapeHtml(state.componentMaintenanceResult.ok ? "组件维护完成" : "组件维护已拦截")}</strong>
        <div class="sub-text">${escapeHtml(state.componentMaintenanceResult.message)}</div>
      </div>
    `
    : "";

  const errBanner = state.componentMaintenanceError
    ? `<div class="notice notice-danger" role="alert" data-testid="component-maintenance-error" style="overflow-wrap:anywhere">${escapeHtml(state.componentMaintenanceError)}</div>`
    : "";

  const order: PlatformId[] = ["colab", "flow", "aistudio"];
  const sorted = order
    .map((p) => inventory.components.find((c) => c.platform === p))
    .filter((c): c is ManagedComponentInventoryItem => Boolean(c));

  const rowsHtml = sorted
    .map((item) => renderComponentRow(state, item, guard.blocked))
    .join("");

  return `
    <div class="card-section" data-patch-key="settings-component-maintenance" data-testid="component-maintenance-card" style="min-width:0;overflow-wrap:anywhere">
      <h3>三平台受管组件维护</h3>
      <div class="sub-text" data-testid="component-maintenance-summary">${escapeHtml(inventory.summary)}</div>
      <div class="sub-text">主配置零触碰 · 用户自装零覆盖 · 真实在线与桌面验收：${escapeHtml(inventory.verificationTier.liveOnlineAndDesktop)}</div>
      ${guardBanner}
      ${errBanner}
      ${resultBanner}
      <div class="section-group">${rowsHtml}</div>
      ${
        state.canCallServerTools
          ? `<div class="action-row" style="flex-wrap:wrap">
               <button type="button" class="btn-outline" data-action="refresh-component-inventory" data-testid="btn-refresh-component-inventory" ${state.busy ? "disabled" : ""}>刷新组件盘点</button>
             </div>`
          : ""
      }
    </div>
  `;
}
