import type { PanelViewState } from "../types.js";
import { escapeHtml, formatShortTimeWithSeconds } from "../utils.js";
import type {
  AuthorizationGrantView,
  HubSnapshot,
  PlanPreviewResult,
} from "../../shared/types.js";

function formatCostValue(minor: number, scale: number, unitLabel: string): string {
  if (scale <= 1) {
    return `${minor} ${unitLabel}`.trim();
  }
  const decimals = Math.max(0, Math.round(Math.log10(scale)));
  const major = (minor / scale).toFixed(decimals).replace(/\.?0+$/, "");
  return `${major} ${unitLabel}`.trim();
}

function getGrantStatusTagClass(status: AuthorizationGrantView["status"]): string {
  switch (status) {
    case "active":
      return "tag-ok";
    case "pending_confirmation":
      return "tag-warn";
    case "revoked":
    case "rejected":
    case "expired":
    case "exhausted":
      return "";
  }
}

export function renderQuoteOnlyBanner(snapshot: HubSnapshot): string {
  const quotePlans: PlanPreviewResult[] = snapshot.policy.recentPlans.filter(
    (p) => p.quoteOnly === true,
  );
  if (quotePlans.length === 0) {
    return "";
  }
  const latest = quotePlans[0]!;
  const setupNote = latest.setupCompletedAt
    ? "安装/连接准备已完成，但原任务仅要求预估，仍停留在预估阶段。"
    : "该计划仅用于零消费预估（上传 0 / 预留 0 / 提交 0）。";
  return `
    <div class="priority-card priority-card-warn" data-testid="quote-only-banner">
      <div class="priority-title">仅预估保护已锁定（${escapeHtml(latest.planId)}）</div>
      <p class="sub-text">${escapeHtml(setupNote)} 绝不会因准备完成而自动开始提交；如需执行，请确认预估后发起新的执行计划并完成授权核查。</p>
    </div>
  `;
}

function renderGrantItem(state: PanelViewState, grant: AuthorizationGrantView): string {
  const modeBadge =
    grant.grantMode === "once"
      ? `<span class="tag" data-testid="grant-mode-${escapeHtml(grant.grantId)}">一次性 (once)</span>`
      : `<span class="tag tag-ok" data-testid="grant-mode-${escapeHtml(grant.grantId)}">持续 (standing)</span>`;
  const statusTag = `<span class="tag ${getGrantStatusTagClass(grant.status)}" data-testid="grant-status-${escapeHtml(grant.grantId)}">${escapeHtml(grant.statusLabel)}</span>`;
  const singleCost = formatCostValue(grant.maxSingleCostMinor, grant.costScale, grant.costUnitLabel);
  const usedCost = formatCostValue(grant.usedCostMinor, grant.costScale, grant.costUnitLabel);
  const cumCost = formatCostValue(
    grant.maxCumulativeCostMinor,
    grant.costScale,
    grant.costUnitLabel,
  );
  const filesSummary =
    grant.allowedFileCount > 0
      ? `指定文件 ${grant.allowedFileCount} 个（${grant.allowedFileLabels.slice(0, 3).map(escapeHtml).join("、")}${grant.allowedFileCount > 3 ? "…" : ""}）`
      : "未授权本地文件外发";
  const expiryText = formatShortTimeWithSeconds(grant.expiresAt);

  let actionsHtml = "";
  if (state.canCallServerTools) {
    if (grant.status === "pending_confirmation") {
      actionsHtml = `
        <div class="action-row">
          <button type="button" class="btn-solid" data-action="confirm-grant" data-grant-id="${escapeHtml(grant.grantId)}" data-challenge-token="${escapeHtml(grant.challengeToken)}" ${!grant.challengeToken || state.busy ? "disabled" : ""}>本人确认授权</button>
          <button type="button" class="btn-outline" data-action="reject-grant" data-grant-id="${escapeHtml(grant.grantId)}" ${state.busy ? "disabled" : ""}>拒绝</button>
        </div>
      `;
    } else if (grant.status === "active") {
      actionsHtml = `
        <div class="action-row">
          <button type="button" class="btn-danger" data-action="revoke-grant" data-grant-id="${escapeHtml(grant.grantId)}" ${state.busy ? "disabled" : ""}>立即撤销</button>
        </div>
      `;
    }
  }

  return `
    <div class="flat-item flat-item-subtle" data-testid="grant-item-${escapeHtml(grant.grantId)}" data-grant-mode="${escapeHtml(grant.grantMode)}" data-grant-status="${escapeHtml(grant.status)}">
      <div class="row-nowrap">
        <strong>${escapeHtml(grant.grantId)}</strong>
        <div class="action-row">${modeBadge}${statusTag}</div>
      </div>
      <div class="sub-text">账号：${escapeHtml(grant.accountAlias)} · 平台：${escapeHtml(grant.platform)} · 用途：${escapeHtml(grant.allowedActions.join(" / "))}</div>
      <div class="sub-text">渠道：${escapeHtml(grant.allowedChannels.join(" / "))} · ${filesSummary}</div>
      <div class="sub-text">次数：<strong>${grant.usedCount}/${grant.maxUses}</strong> · 单次上限 ${escapeHtml(singleCost)} · 累计 ${escapeHtml(usedCost)}/${escapeHtml(cumCost)} · 到期 ${escapeHtml(expiryText)}</div>
      ${grant.revokedReason ? `<div class="sub-text">撤销原因：${escapeHtml(grant.revokedReason)}</div>` : ""}
      ${actionsHtml}
    </div>
  `;
}

function renderGrantProposalForm(state: PanelViewState, snapshot: HubSnapshot): string {
  const defaultAccount = snapshot.policy.accountAlias ?? "";
  return `
    <form id="grant-proposal-form" class="card-section" data-patch-key="grant-proposal-form" data-testid="grant-proposal-form">
      <h3>新建授权提案（once / standing）</h3>
      <p class="sub-text">所有提额或扩权均须由本人在右侧栏确认后才会生效；Agent 仅可提出提案，禁止启用开发者付费 API。</p>
      <div class="form-grid">
        <label class="field-stack">
          <span class="field-label">授权模式</span>
          <select class="field-input" id="grant-mode-select" name="grantMode">
            <option value="once">一次性授权（once，仅 1 次）</option>
            <option value="standing">持续/多次授权（standing）</option>
          </select>
        </label>
        <label class="field-stack">
          <span class="field-label">账号别名</span>
          <input class="field-input" type="text" id="grant-account-alias" name="accountAlias" value="${escapeHtml(defaultAccount)}" placeholder="脱敏账号别名" required />
        </label>
        <label class="field-stack">
          <span class="field-label">平台与用途</span>
          <select class="field-input" id="grant-action-select" name="action">
            <option value="flow:generate_image">Flow · 生图</option>
            <option value="flow:generate_video">Flow · 生视频</option>
            <option value="colab:run_script">Colab · 运行脚本</option>
            <option value="colab:provision_runtime">Colab · 开停机器</option>
            <option value="aistudio:analyze">AI Studio · 分析</option>
          </select>
        </label>
        <label class="field-stack">
          <span class="field-label">允许渠道</span>
          <input class="field-input" type="text" id="grant-channel-input" name="channel" value="simulated" placeholder="simulated / colab_cli / playground_auto" required />
        </label>
        <label class="field-stack">
          <span class="field-label">最多次数</span>
          <input class="field-input" type="number" id="grant-max-uses" name="maxUses" min="1" max="100" value="1" required />
        </label>
        <label class="field-stack">
          <span class="field-label">单次上限（单位）</span>
          <input class="field-input" type="number" id="grant-max-single" name="maxSingleCostMinor" min="0" value="5" required />
        </label>
        <label class="field-stack">
          <span class="field-label">累计上限（单位）</span>
          <input class="field-input" type="number" id="grant-max-cumulative" name="maxCumulativeCostMinor" min="0" value="10" required />
        </label>
        <label class="field-stack">
          <span class="field-label">有效时长（小时）</span>
          <input class="field-input" type="number" id="grant-expiry-hours" name="expiryHours" min="1" max="168" value="24" required />
        </label>
      </div>
      <div class="action-row">
        <button type="submit" id="btn-submit-grant-proposal" class="btn-solid" ${state.busy ? "disabled" : ""}>生成待确认授权提案</button>
        <button type="button" class="btn-outline" data-action="toggle-grant-form">取消</button>
      </div>
    </form>
  `;
}

export function renderAuthorizationGrantsSection(
  state: PanelViewState,
  snapshot: HubSnapshot,
): string {
  const summary = snapshot.policy.grantSummary;
  const grants = summary?.grants ?? [];
  const statsText = summary
    ? `生效 ${summary.activeCount} · 待确认 ${summary.pendingCount} · 已用尽 ${summary.exhaustedCount} · 已撤销 ${summary.revokedCount} · 已过期 ${summary.expiredCount}`
    : "暂无授权记录";

  const listHtml =
    grants.length > 0
      ? `<div class="section-group">${grants.map((g) => renderGrantItem(state, g)).join("")}</div>`
      : `<p class="sub-text">暂无一次性或持续授权记录。在本人确认授权前，不会发生自动扣用。</p>`;

  return `
    <div class="section-group section-split" data-patch-key="budget-grants" data-testid="authorization-grants-section">
      <div class="row-nowrap">
        <h3>授权接续（once / standing）</h3>
        <span class="sub-text" data-testid="grant-summary-stats">${escapeHtml(statsText)}</span>
      </div>
      ${renderQuoteOnlyBanner(snapshot)}
      <p class="sub-text" data-testid="grant-boundary-notice">${escapeHtml(
        summary?.notice ??
          "移交指定文件、单条回复或实例绝不扩权（grantsNewSpendAuth = 0）；严禁自动切换开发者付费 API。",
      )}</p>
      ${
        state.canCallServerTools
          ? `<div class="action-row">
              <button type="button" id="btn-toggle-grant-form" class="btn-outline" data-action="toggle-grant-form" ${state.busy ? "disabled" : ""}>${state.showGrantForm ? "收起授权提案" : "新建授权提案"}</button>
            </div>`
          : ""
      }
      ${state.showGrantForm ? renderGrantProposalForm(state, snapshot) : ""}
      ${listHtml}
    </div>
  `;
}

export function renderOverviewGrantSummaryStrip(snapshot: HubSnapshot): string {
  const summary = snapshot.policy.grantSummary;
  const quoteLockedCount = snapshot.policy.recentPlans.filter((p) => p.quoteOnly === true).length;
  if ((!summary || summary.totalGrants === 0) && quoteLockedCount === 0) {
    return "";
  }
  const parts: string[] = [];
  if (summary && summary.activeCount > 0) {
    parts.push(`有效授权 ${summary.activeCount}`);
  }
  if (summary && summary.pendingCount > 0) {
    parts.push(`待本人确认授权 ${summary.pendingCount}`);
  }
  if (quoteLockedCount > 0) {
    parts.push(`仅预估锁定 ${quoteLockedCount}`);
  }
  if (parts.length === 0) {
    return "";
  }
  return `
    <div class="flat-item flat-item-subtle" data-testid="overview-grant-summary">
      <div class="row-nowrap">
        <strong>授权接续状态</strong>
        <span class="sub-text">${escapeHtml(parts.join(" · "))}</span>
      </div>
      <div class="sub-text">交接不扩权（grantsNewSpendAuth=0）· 严禁自动替换付费 API</div>
    </div>
  `;
}
