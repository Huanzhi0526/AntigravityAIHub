import type { PanelViewState } from "../types.js";
import { escapeHtml } from "../utils.js";
import type { ColabManagedInstallSummary } from "../../shared/types.js";
import {
  COLAB_INSTALL_STRATEGY_LABELS,
  COLAB_MANAGED_INSTALL_STATUS_LABELS,
} from "../../shared/types.js";

/**
 * R07 (#55): Dedicated in-place disclosure & staged-install control card for official
 * `google-colab-cli==0.8.1`. Mounted directly inside the Colab tab — never redirects to
 * Settings/Diagnostics, never auto-downloads on panel open, and strictly separates dry-run
 * dependency resolution (68 packages) from clean-machine live evidence (`NOT_RUN`).
 */
export function renderColabSetupSection(
  state: PanelViewState,
  summary: ColabManagedInstallSummary | undefined,
): string {
  if (!summary) {
    return "";
  }

  const shouldShow =
    state.colabSetupPanelOpen ||
    summary.status !== "idle" ||
    Boolean(state.colabSetupFeedback) ||
    Boolean(summary.pendingPlan) ||
    Boolean(summary.activeReceipt);

  if (!shouldShow) {
    return "";
  }

  const plan = summary.pendingPlan;
  const receipt = summary.activeReceipt;
  const draft = summary.preservedDraft;
  const canDownload = summary.transportCapabilities?.downloadAvailable ?? true;
  const isCapabilityUnavailable =
    !canDownload || summary.lastFailureKind === "capability_unavailable";
  const badgeClass =
    summary.status === "installed_readonly_ready" ||
    summary.status === "skipped_existing_compatible"
      ? "tag tag-ok"
      : summary.status === "rolled_back"
        ? "tag tag-danger"
        : "tag tag-warn";

  const draftText = draft
    ? [
        draft.hardware ? `硬件 ${draft.hardware.toUpperCase()}` : "",
        draft.durationMinutes ? `时长 ${draft.durationMinutes} 分钟` : "",
        draft.highMem ? "高内存" : "",
        draft.prompt ? `说明：${draft.prompt}` : "",
      ]
        .filter(Boolean)
        .join(" · ")
    : "";

  const planDisclosureHtml = plan
    ? `
      <div class="flat-item flat-item-subtle" data-testid="colab-setup-disclosure">
        <div class="row-nowrap">
          <strong>安装前披露（必须由本人确认）</strong>
          <span class="tag tag-warn" data-testid="colab-setup-strategy-badge">${escapeHtml(COLAB_INSTALL_STRATEGY_LABELS[plan.strategy] ?? plan.strategyLabel)}</span>
        </div>
        <div class="sub-text" data-testid="colab-setup-source">来源：${escapeHtml(plan.disclosure.sourceLabel)}</div>
        <div class="sub-text" style="overflow-wrap:anywhere;word-break:break-all;" data-testid="colab-setup-sha256">主包 SHA-256：<code>${escapeHtml(plan.disclosure.wheelSha256)}</code></div>
        <div class="sub-text" data-testid="colab-setup-download-info">预期下载与依赖：${escapeHtml(plan.disclosure.estimatedDownloadLabel)} · 依赖解析 <strong>${plan.disclosure.resolvedPackageCount} 个包</strong>（dry-run 证据） · 干净新机实测：<strong>${escapeHtml(plan.disclosure.cleanMachineEvidence)}</strong></div>
        <div class="sub-text" data-testid="colab-setup-target-dir">受管安装位置：${escapeHtml(plan.disclosure.managedInstallLabel)}</div>
        ${
          plan.existingCliDetected
            ? `<div class="sub-text" data-testid="colab-setup-existing-cli">已检测到本机 CLI：v${escapeHtml(plan.existingCliVersion ?? "未知")}（${escapeHtml(plan.existingCliLocationLabel ?? "本机位置")}） · 将完整保留原工具与登录态。</div>`
            : ""
        }
        <details class="flat-details" data-testid="colab-setup-details">
          <summary><span>权限范围、卸载方式与风险说明</span></summary>
          <div class="flat-item flat-item-subtle">
            <div class="sub-text"><strong>权限范围：</strong></div>
            ${plan.disclosure.permissionScope.map((p) => `<div class="sub-text">· ${escapeHtml(p)}</div>`).join("")}
            <div class="sub-text"><strong>卸载/移除方式：</strong>${escapeHtml(plan.disclosure.uninstallInstructions)}</div>
            <div class="sub-text"><strong>风险与证据边界：</strong></div>
            ${plan.disclosure.risks.map((r) => `<div class="sub-text">· ${escapeHtml(r)}</div>`).join("")}
            <div class="sub-text"><strong>dry-run 证据：</strong>${escapeHtml(plan.disclosure.dryRunEvidence)}</div>
            <div class="sub-text"><strong>干净新机安装实测：</strong>${escapeHtml(plan.disclosure.cleanMachineEvidence)}</div>
          </div>
        </details>
        <label class="check-row">
          <input id="ack-colab-setup-install" type="checkbox" data-field="colab-setup-confirm-ack" data-testid="ack-colab-setup-install" ${state.colabSetupConfirmChecked ? "checked" : ""} />
          <span>我已阅读来源、SHA-256、权限范围与风险说明，同意在受管隔离目录准备官方 google-colab-cli 0.8.1</span>
        </label>
        <div class="action-row" style="flex-wrap:wrap;">
          <button type="button" class="btn-solid" data-action="colab-setup-confirm" data-plan-id="${escapeHtml(plan.planId)}" data-confirm-token="${escapeHtml(plan.confirmationToken)}" data-testid="btn-colab-setup-confirm" ${canDownload && state.colabSetupConfirmChecked && state.canCallServerTools && !state.busy ? "" : "disabled"}>确认并开始受管安装</button>
          <button type="button" class="btn-outline" data-action="colab-setup-cancel" data-testid="btn-colab-setup-cancel" ${state.canCallServerTools && !state.busy ? "" : "disabled"}>取消并保留草稿</button>
        </div>
      </div>
    `
    : "";

  const rollbackHtml =
    summary.status === "rolled_back"
      ? `
        <div class="notice notice-danger" role="status" data-testid="colab-setup-rollback-notice">
          <div><strong>已安全回滚</strong>（原因：<code>${escapeHtml(summary.lastFailureKind ?? "unknown")}</code> · 暂存目录已清理：${summary.lastRollbackCleanedStaging ? "是" : "否"}）</div>
          <div class="sub-text">${escapeHtml(summary.lastFailureMessage ?? summary.nextAction)}</div>
          <div class="sub-text">原有 CLI 已保留：${summary.userCliPreserved ? "是" : "否"} · 原任务草稿已保留：${draft ? "是" : "无"} · 执行已解锁：否</div>
          ${
            isCapabilityUnavailable
              ? `<div class="sub-text" data-testid="colab-setup-capability-unavailable">${escapeHtml(summary.transportCapabilities?.reason ?? "当前构建未内置真实下载与受管安装能力，暂不可重试安装。")}</div>`
              : `
                <div class="action-row" style="flex-wrap:wrap;">
                  <button type="button" class="btn-outline" data-action="colab-setup-retry" data-testid="btn-colab-setup-retry" ${state.canCallServerTools && !state.busy ? "" : "disabled"}>重试受管安装</button>
                </div>
              `
          }
        </div>
      `
      : "";

  const receiptHtml = receipt
    ? `
      <div class="sub-text" style="overflow-wrap:anywhere;" data-testid="colab-setup-receipt">
        受管回执：<code>${escapeHtml(receipt.packageName)}==${escapeHtml(receipt.version)}</code> · SHA-256 已校验（${receipt.wheelSha256Verified ? "是" : "否"}） · 依赖包数 ${receipt.resolvedPackageCount} · 仅受管目录（未碰主配置与原 CLI） · 干净新机实测：${escapeHtml(receipt.cleanMachineInstallEvidence)}
      </div>
    `
    : "";

  const loginRecheckHtml =
    summary.status === "installed_awaiting_login" ||
    (summary.status === "skipped_existing_compatible" &&
      summary.postLoginRecheckStatus === "not_logged_in")
      ? `
        <div class="action-row" style="flex-wrap:wrap;">
          <button type="button" class="btn-solid" data-action="colab-setup-recheck" data-testid="btn-colab-setup-recheck" ${state.canCallServerTools && !state.busy ? "" : "disabled"}>我已完成登录，重新检查</button>
        </div>
      `
      : "";

  const removeHtml = receipt
    ? state.colabSetupRemoveConfirmOpen
      ? `
        <div class="notice notice-warn" data-testid="colab-setup-remove-confirm">
          <div class="sub-text">将仅移除受管目录 <code>managed-tools/colab/</code> 中的 google-colab-cli 0.8.1，绝不卸载或改动您原有系统/uv CLI，也不丢弃任务草稿。</div>
          <div class="action-row" style="flex-wrap:wrap;">
            <button type="button" class="btn-danger" data-action="colab-setup-remove-confirm" data-testid="btn-colab-setup-remove-confirm" ${state.canCallServerTools && !state.busy ? "" : "disabled"}>确认移除受管安装</button>
            <button type="button" class="btn-outline" data-action="colab-setup-remove-cancel" data-testid="btn-colab-setup-remove-cancel">取消</button>
          </div>
        </div>
      `
      : `
        <div class="action-row" style="flex-wrap:wrap;">
          <button type="button" class="btn-outline" data-action="colab-setup-remove-open" data-testid="btn-colab-setup-remove-open" ${state.canCallServerTools && !state.busy ? "" : "disabled"}>移除受管安装</button>
        </div>
      `
    : "";

  return `
    <section class="section-group section-split" data-patch-key="colab-setup-card" data-testid="colab-setup-card" data-setup-status="${escapeHtml(summary.status)}">
      <div class="row-nowrap" style="flex-wrap:wrap;gap:6px;">
        <h3>Colab CLI 受管准备（官方 0.8.1）</h3>
        <span class="${badgeClass}" data-testid="colab-setup-status-badge">${escapeHtml(COLAB_MANAGED_INSTALL_STATUS_LABELS[summary.status] ?? summary.statusLabel)}</span>
      </div>
      <div class="sub-text" data-testid="colab-setup-evidence-split">
        依赖解析预演（dry-run）：<strong>${summary.dryRunResolvedPackageCount} 个包</strong> · 干净新机实测：<strong>${escapeHtml(summary.cleanMachineInstallEvidence)}</strong> · 执行已解锁：<strong>否</strong>
      </div>
      ${
        draftText
          ? `<div class="sub-text" data-testid="colab-setup-preserved-draft">已保留原任务草稿：${escapeHtml(draftText)}</div>`
          : ""
      }
      <div class="sub-text" data-testid="colab-setup-next-action">${escapeHtml(summary.nextAction)}</div>
      ${planDisclosureHtml}
      ${rollbackHtml}
      ${receiptHtml}
      ${loginRecheckHtml}
      ${removeHtml}
      ${
        state.colabSetupFeedback
          ? `<div class="notice ${state.colabSetupFeedback.ok ? "notice-ok" : "notice-warn"}" role="status" data-testid="colab-setup-feedback">${escapeHtml(state.colabSetupFeedback.text)}</div>`
          : ""
      }
    </section>
  `;
}
