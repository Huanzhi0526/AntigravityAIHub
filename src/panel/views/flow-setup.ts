import type { PanelViewState } from "../types.js";
import { escapeHtml } from "../utils.js";
import type {
  FlowManagedSetupPhase,
  PlatformStatusSummary,
} from "../../shared/types.js";

function phaseBadgeClass(phase: FlowManagedSetupPhase): string {
  switch (phase) {
    case "connected_verified":
      return "tag tag-ok";
    case "account_switch_confirm_required":
    case "network_retryable":
    case "contract_drifted":
      return "tag tag-danger";
    case "installing":
    case "login_in_progress":
    case "rechecking":
    case "disclosed":
    case "cancelled":
    case "installed_unauthenticated":
      return "tag tag-warn";
    default:
      return "tag";
  }
}

/**
 * R13 (#61): 原地渲染 Flow 按需隔离安装、风险披露、专用窗口登录、自动复查、
 * 切换账号二次确认、诚实余额（未知分池不猜）与回到原编辑草稿卡片。
 */
export function renderFlowManagedSetupCard(
  state: PanelViewState,
  plat: PlatformStatusSummary,
): string {
  const setup = plat.flowManagedSetup;
  if (!setup) {
    return "";
  }

  const shouldShow =
    state.flowSetupPanelOpen ||
    setup.phase !== "idle" ||
    Boolean(state.flowSetupFeedback);

  if (!shouldShow) {
    return "";
  }

  const disabledAttr = !state.canCallServerTools || state.busy ? "disabled" : "";
  const rel = setup.release;
  const bal = setup.balance;

  const feedbackHtml = state.flowSetupFeedback
    ? `<div class="notice ${state.flowSetupFeedback.ok ? "notice-ok" : "notice-warn"}" role="status" data-testid="flow-setup-feedback">${escapeHtml(state.flowSetupFeedback.text)}</div>`
    : "";

  const compatibleHtml = setup.compatibleExistingDetected
    ? `<div class="sub-text" data-testid="flow-setup-compatible-env">已检测到兼容环境：${escapeHtml(setup.existingSourceLabel ?? "本机 gflow")}（绝不覆盖原安装，账号配置仍强制隔离）。</div>`
    : "";

  const disclosureHtml =
    setup.phase === "idle" ||
    setup.phase === "disclosed" ||
    setup.phase === "network_retryable" ||
    setup.phase === "cancelled"
      ? `
        <div class="flat-item flat-item-subtle" data-testid="flow-setup-disclosure">
          <div class="sub-text"><strong>非官方第三方风险与来源：</strong>${escapeHtml(rel.riskSummary)}</div>
          <div class="sub-text"><strong>风险文档引用：</strong>${escapeHtml(rel.riskReferences.join("；"))}</div>
          <div class="sub-text"><strong>锁定版本与体积：</strong>${escapeHtml(rel.packageName)}==${escapeHtml(rel.version)} · Python ${escapeHtml(rel.pythonVersion)} · ${escapeHtml(rel.license)} · 预估约 ${rel.estimatedDownloadMb} MB</div>
          <div class="sub-text"><strong>受管安装位置：</strong>${escapeHtml(setup.managedRootLabel)}（专用浏览器：${escapeHtml(rel.browserProfileLabel)}）</div>
          <div class="sub-text"><strong>隔离策略：</strong>${escapeHtml(rel.isolationPolicy.join(" "))}</div>
          <div class="sub-text"><strong>兼容环境策略：</strong>${escapeHtml(rel.compatibleEnvPolicy)}</div>
          <div class="sub-text"><strong>安全移除方式：</strong>${escapeHtml(rel.removalInstructions)}</div>
        </div>
      `
      : "";

  const draftPreservedHtml = setup.draft
    ? `
      <div class="sub-text" data-testid="flow-setup-draft-preserved">
        <strong>${setup.draft.restoredAfterRecheck ? "已回到原编辑草稿" : "已保留原编辑草稿"}：</strong>${escapeHtml(setup.draft.prompt || "（空提示词）")} · ${escapeHtml(setup.draft.mode)} · ${escapeHtml(setup.draft.modelId)} · ${escapeHtml(setup.draft.aspectRatio)}${
          setup.draft.selectedAssets.length > 0
            ? ` · 素材：${escapeHtml(setup.draft.selectedAssets.join("、"))}`
            : ""
        }
      </div>
    `
    : "";

  const accountSwitchHtml =
    setup.phase === "account_switch_confirm_required"
      ? `
        <div class="notice notice-danger" role="alert" data-testid="flow-setup-account-switch-alert">
          <strong>检测到账号切换，必须重新确认！</strong>
          <div class="sub-text">原账号：${escapeHtml(setup.previousAccountAlias ?? "无")} → 新账号：${escapeHtml(setup.pendingAccountAlias ?? "未知")}</div>
          <div class="sub-text">旧会话与旧授权已冻结，绝不自动沿用，且旧账号草稿不会移交给新账号；请由本人明确确认。</div>
          <div class="action-row" style="flex-wrap:wrap;">
            <button type="button" class="btn-solid" data-action="flow-setup-action" data-setup-action="confirm_account_switch" data-testid="flow-setup-confirm-switch-btn" ${disabledAttr}>确认切换至新账号</button>
            <button type="button" class="btn-outline" data-action="flow-setup-action" data-setup-action="reject_account_switch" data-testid="flow-setup-reject-switch-btn" ${disabledAttr}>拒绝切换</button>
          </div>
        </div>
      `
      : "";

  const errorHtml =
    setup.lastErrorMessage && setup.phase !== "account_switch_confirm_required"
      ? `<div class="sub-text" style="color:var(--danger)" data-testid="flow-setup-error">${escapeHtml(setup.lastErrorMessage)}</div>`
      : "";

  const balanceHtml =
    setup.phase === "connected_verified" || setup.phase === "account_switch_confirm_required"
      ? `
        <div class="flat-item flat-item-subtle" data-testid="flow-setup-balance">
          <div class="key-val-row">
            <span class="key">已核实账号</span>
            <span class="val" data-testid="flow-setup-account-alias">${escapeHtml(setup.verifiedAccountAlias ?? setup.pendingAccountAlias ?? "待确认")}</span>
          </div>
          <div class="key-val-row">
            <span class="key">Flow 总积分</span>
            <span class="val" data-testid="flow-setup-balance-total">${escapeHtml(bal.totalCreditsLabel)}</span>
          </div>
          <div class="key-val-row">
            <span class="key">分池明细状态</span>
            <span class="val" data-testid="flow-setup-balance-pools">${escapeHtml(bal.poolBreakdownLabel)}</span>
          </div>
          ${
            bal.poolBreakdownStatus === "verified_split"
              ? `<div class="sub-text">每日：${bal.dailyCredits ?? "未知"} · 月度：${bal.monthlyCredits ?? "未知"} · 额外购买：${bal.purchasedCredits ?? "未知"}</div>`
              : `<div class="sub-text">${escapeHtml(bal.disclaimer)}</div>`
          }
          <div class="sub-text">${escapeHtml(bal.imageQuotaNote)}</div>
        </div>
      `
      : "";

  const canDownload = setup.transportCapabilities?.downloadAvailable ?? true;
  const canInteractiveLogin = setup.transportCapabilities?.interactiveLoginAvailable ?? true;
  const capabilityNoticeHtml =
    (!canDownload &&
      (setup.phase === "idle" ||
        setup.phase === "disclosed" ||
        setup.phase === "network_retryable")) ||
    (!canInteractiveLogin && setup.phase === "installed_unauthenticated")
      ? `<div class="notice notice-warn" role="status" data-testid="flow-setup-capability-unavailable">${escapeHtml(
          setup.transportCapabilities?.reason ??
            "当前构建未内置真实下载/安装或交互式登录传输，相关操作已禁用，请在受控本机环境准备后重新检查。",
        )}</div>`
      : "";

  let actionsHtml = "";
  if (setup.phase === "idle") {
    actionsHtml = `
      ${
        canDownload
          ? `<button type="button" class="btn-solid" data-action="flow-setup-action" data-setup-action="disclose" data-testid="flow-setup-disclose-btn" ${disabledAttr}>查看风险披露并准备</button>`
          : `<button type="button" class="btn-outline" data-action="r01-in-place-next-step" data-platform="flow" data-cap-id="flow:image" data-step-kind="blocked_explain" data-testid="flow-setup-guide-btn">查看本机接入说明</button>`
      }
      <button type="button" class="btn-outline" data-action="flow-setup-toggle" data-open="false" data-testid="flow-setup-close-btn">收起</button>
    `;
  } else if (setup.phase === "disclosed") {
    actionsHtml = `
      <button type="button" class="btn-solid" data-action="flow-setup-action" data-setup-action="install" data-ack="true" data-testid="flow-setup-install-btn" ${disabledAttr || (!canDownload ? "disabled" : "")}>确认风险并隔离安装</button>
      <button type="button" class="btn-outline" data-action="flow-setup-action" data-setup-action="cancel" data-testid="flow-setup-cancel-btn" ${disabledAttr}>取消并保留草稿</button>
    `;
  } else if (setup.phase === "installing") {
    actionsHtml = `
      <button type="button" class="btn-outline" data-action="flow-setup-action" data-setup-action="cancel" data-testid="flow-setup-cancel-btn" ${disabledAttr}>取消安装（保留草稿）</button>
    `;
  } else if (setup.phase === "network_retryable") {
    actionsHtml = `
      <button type="button" class="btn-solid" data-action="flow-setup-action" data-setup-action="retry_install" data-ack="true" data-testid="flow-setup-retry-btn" ${disabledAttr || (!canDownload ? "disabled" : "")}>重试安装</button>
      <button type="button" class="btn-outline" data-action="flow-setup-action" data-setup-action="cancel" data-testid="flow-setup-cancel-btn" ${disabledAttr}>取消并保留草稿</button>
    `;
  } else if (setup.phase === "cancelled") {
    actionsHtml = `
      <button type="button" class="btn-solid" data-action="flow-setup-action" data-setup-action="resume" data-testid="flow-setup-resume-btn" ${disabledAttr}>恢复准备流程</button>
      <button type="button" class="btn-outline" data-action="flow-setup-toggle" data-open="false" data-testid="flow-setup-close-btn">收起</button>
    `;
  } else if (setup.phase === "installed_unauthenticated") {
    actionsHtml = `
      <button type="button" class="btn-solid" data-action="flow-setup-action" data-setup-action="login" data-testid="flow-setup-login-btn" ${disabledAttr || (!canInteractiveLogin ? "disabled" : "")}>在专用窗口登录 Flow</button>
      <button type="button" class="btn-outline" data-action="flow-setup-action" data-setup-action="recheck" data-testid="flow-setup-recheck-btn" ${disabledAttr}>自动复查</button>
      <button type="button" class="btn-outline" data-action="flow-setup-action" data-setup-action="remove" data-testid="flow-setup-remove-btn" ${disabledAttr}>移除受管组件</button>
    `;
  } else if (setup.phase === "login_in_progress" || setup.phase === "rechecking") {
    actionsHtml = `
      <button type="button" class="btn-solid" data-action="flow-setup-action" data-setup-action="recheck" data-testid="flow-setup-recheck-btn" ${disabledAttr}>我已完成登录，立即复查</button>
      <button type="button" class="btn-outline" data-action="flow-setup-action" data-setup-action="cancel" data-testid="flow-setup-cancel-btn" ${disabledAttr}>取消（保留草稿）</button>
    `;
  } else if (setup.phase === "contract_drifted") {
    actionsHtml = `
      <button type="button" class="btn-solid" data-action="flow-setup-action" data-setup-action="recheck" data-testid="flow-setup-recheck-btn" ${disabledAttr}>重新检查契约</button>
      <button type="button" class="btn-outline" data-action="flow-setup-action" data-setup-action="remove" data-testid="flow-setup-remove-btn" ${disabledAttr}>移除受管组件</button>
    `;
  } else if (setup.phase === "connected_verified") {
    actionsHtml = `
      <button type="button" class="btn-solid" data-action="flow-setup-toggle" data-open="false" data-testid="flow-setup-return-draft-btn">回到原编辑草稿</button>
      <button type="button" class="btn-outline" data-action="flow-setup-action" data-setup-action="recheck" data-testid="flow-setup-recheck-btn" ${disabledAttr}>重新复查</button>
      <button type="button" class="btn-outline" data-action="flow-setup-action" data-setup-action="remove" data-testid="flow-setup-remove-btn" ${disabledAttr}>移除受管组件</button>
    `;
  }

  return `
    <section
      class="notice"
      data-testid="flow-managed-setup-card"
      data-setup-phase="${escapeHtml(setup.phase)}"
      data-patch-key="flow-managed-setup"
    >
      <div class="row-nowrap" style="flex-wrap:wrap;gap:6px;">
        <strong>Flow 隔离准备与登录（${escapeHtml(rel.packageName)} ${escapeHtml(rel.version)}）</strong>
        <span class="${phaseBadgeClass(setup.phase)}" data-testid="flow-setup-phase-badge">${escapeHtml(setup.phase)} · ${escapeHtml(setup.phaseLabel)}</span>
      </div>
      <div class="sub-text" data-testid="flow-setup-note">${escapeHtml(setup.note)}</div>
      <div class="sub-text" data-testid="flow-setup-isolation-line">登录命令：<code>${escapeHtml(setup.loginCommandLabel)}</code>（独立于只读白名单） · 干净工作目录 · 不读 .env / 日常 Chrome 凭据</div>
      ${capabilityNoticeHtml}
      <div data-patch-key="flow-setup-compatible-slot">${compatibleHtml}</div>
      <div data-patch-key="flow-setup-feedback-slot">${feedbackHtml}</div>
      <div data-patch-key="flow-setup-error-slot">${errorHtml}</div>
      <div data-patch-key="flow-setup-disclosure-slot">${disclosureHtml}</div>
      <div data-patch-key="flow-setup-switch-slot">${accountSwitchHtml}</div>
      <div data-patch-key="flow-setup-balance-slot">${balanceHtml}</div>
      <div data-patch-key="flow-setup-draft-slot">${draftPreservedHtml}</div>
      <div class="action-row" style="flex-wrap:wrap;gap:6px;" data-patch-key="flow-setup-actions-slot">${actionsHtml}</div>
    </section>
  `;
}
