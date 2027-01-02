import type { PanelViewState } from "../types.js";
import { escapeHtml } from "../utils.js";
import type { ColabSupervisedVerifySummary } from "../../shared/types.js";
import {
  COLAB_SUPERVISED_VERIFY_STATUS_LABELS,
  COLAB_VERIFICATION_EVIDENCE_MODE_LABELS,
} from "../../shared/types.js";

/**
 * R08 (#56): Dedicated one-time supervised Colab first-launch verification card.
 * Mounted directly inside the Colab tab (never redirects to Settings/Diagnostics, never asks the
 * user to hand-toggle `windowsExecutionVerified`). Strictly separates one-time authorization
 * disclosure from persisted verification evidence (`colab_verification_evidence`).
 */
export function renderColabVerifySection(
  state: PanelViewState,
  summary: ColabSupervisedVerifySummary | undefined,
): string {
  if (!summary) {
    return "";
  }

  const shouldShow =
    state.colabVerifyPanelOpen ||
    summary.status === "proposed" ||
    summary.status === "running" ||
    summary.status === "reconciling" ||
    summary.status === "verifying_release" ||
    summary.status === "release_pending" ||
    summary.status === "failed_mismatch" ||
    summary.hasVerifiedEvidence ||
    summary.manualBooleanBypassRejected ||
    Boolean(state.colabVerifyFeedback);

  if (!shouldShow) {
    return "";
  }

  const active = summary.activeVerification;
  const evidence = summary.latestEvidence;
  const isProposed = active?.status === "proposed";
  const isPendingRelease = summary.releasePendingLocked || active?.status === "release_pending";

  const badgeClass = isPendingRelease
    ? "tag tag-danger"
    : summary.hasVerifiedEvidence
      ? "tag tag-ok"
      : isProposed
        ? "tag tag-warn"
        : "tag";

  const bypassNoticeHtml = summary.manualBooleanBypassRejected
    ? `
      <div class="notice notice-danger" role="alert" data-testid="colab-verify-bypass-rejected">
        已拦截手工布尔标志（<code>windowsExecutionVerified=true</code>）：缺少独立的首次开停释放证据（<code>colab_verification_evidence</code>），绝不能以手工勾选或只读查询替代真实释放证据。
      </div>
    `
    : "";

  const formHtml =
    !isProposed && !isPendingRelease && !summary.hasVerifiedEvidence
      ? `
        <div class="flat-item flat-item-subtle" data-testid="colab-verify-form">
          <div class="sub-text">仅限这一次专属测试实例，授权前绝不开机。批准一次后自动创建、核对硬件/费率/归属、停止并复查后端 sessions 确认释放。</div>
          <div class="colab-launch-grid">
            <div class="colab-launch-field">
              <label class="field-label" for="colab-verify-hardware">测试硬件</label>
              <select id="colab-verify-hardware" class="select-input" data-field="colab-verify-hardware" data-testid="select-colab-verify-hardware">
                <option value="cpu"${state.colabVerifyHardware === "cpu" ? " selected" : ""}>CPU（最低费率）</option>
                <option value="t4"${state.colabVerifyHardware === "t4" ? " selected" : ""}>T4 GPU</option>
                <option value="l4"${state.colabVerifyHardware === "l4" ? " selected" : ""}>L4 GPU</option>
                <option value="a100"${state.colabVerifyHardware === "a100" ? " selected" : ""}>A100 GPU</option>
                <option value="tpu"${state.colabVerifyHardware === "tpu" ? " selected" : ""}>TPU (v6e1)</option>
              </select>
            </div>
            <div class="colab-launch-field">
              <label class="field-label" for="colab-verify-duration">最长时长（分钟）</label>
              <input id="colab-verify-duration" type="number" min="2" max="30" step="1" class="text-input" data-field="colab-verify-duration" data-testid="input-colab-verify-duration" value="${escapeHtml(state.colabVerifyDurationMinutes)}" />
            </div>
          </div>
          <div class="colab-launch-field">
            <label class="field-label" for="colab-verify-cu-cap">本次 CU 上限</label>
            <input id="colab-verify-cu-cap" type="number" min="0.1" max="50" step="0.1" class="text-input" data-field="colab-verify-cu-cap" data-testid="input-colab-verify-cu-cap" value="${escapeHtml(state.colabVerifyCuCap)}" />
          </div>
          <div class="action-row" style="flex-wrap:wrap;">
            <button type="button" class="btn-solid" data-action="colab-verify-propose" data-testid="btn-colab-verify-propose" ${state.canCallServerTools && !state.busy ? "" : "disabled"}>生成单次授权披露</button>
          </div>
        </div>
      `
      : "";

  const proposalDisclosureHtml =
    isProposed && active
      ? `
        <div class="flat-item flat-item-subtle" data-testid="colab-verify-disclosure" data-patch-key="verify-${escapeHtml(active.verificationId)}">
          <div class="row-nowrap" style="flex-wrap:wrap;gap:6px;">
            <strong>单次开停授权披露（仅本人在右栏可批准一次）</strong>
            <span class="tag tag-warn">授权前零开机</span>
          </div>
          <div class="action-row" style="margin:8px 0;">
            <button type="button" id="btn-colab-verify-cancel" class="btn-outline" style="min-height:40px;" data-action="colab-verify-cancel" data-verification-id="${escapeHtml(active.verificationId)}" data-testid="btn-colab-verify-cancel" ${state.canCallServerTools && !state.busy ? "" : "disabled"}>取消（零开机）</button>
          </div>
          <div class="sub-text" data-testid="colab-verify-disclosure-account">账号：<strong>${escapeHtml(active.disclosure.accountAlias)}</strong></div>
          <div class="sub-text" data-testid="colab-verify-disclosure-spec">硬件规格：<strong>${escapeHtml(active.disclosure.hardware.toUpperCase())}${active.disclosure.highMem ? " · 高内存" : ""}</strong> · 最长时长：<strong>${active.disclosure.maxDurationMinutes} 分钟</strong></div>
          <div class="sub-text" data-testid="colab-verify-disclosure-cap">CU 上限：<strong>${active.disclosure.cuCap} CU</strong>（参考费率上界 ${active.disclosure.cuRateUpperBound} CU/h）</div>
          <div class="sub-text" style="overflow-wrap:anywhere;" data-testid="colab-verify-disclosure-cmd">唯一测试会话：<code>${escapeHtml(active.sessionName)}</code> · 命令序列：<code>${escapeHtml(active.disclosure.cliCommandPreview)}</code></div>
          <div class="sub-text" data-testid="colab-verify-disclosure-reclaim"><strong>回收安排：</strong>${escapeHtml(active.disclosure.reclaimPlan)}</div>
          <div class="sub-text" data-testid="colab-verify-disclosure-failure"><strong>失败处置风险：</strong>${escapeHtml(active.disclosure.failureDisposition)}</div>
          <div class="sub-text">${escapeHtml(active.disclosure.upstreamPlatformNote)}</div>
          <label class="check-row">
            <input id="ack-colab-verify-once" type="checkbox" data-field="colab-verify-ack" data-testid="ack-colab-verify-once" ${state.busy || !active.challengeToken ? "disabled" : ""} ${state.colabVerifyAckChecked ? "checked" : ""} />
            <span>我已核对以上账号、硬件、最长时长、CU 上限、回收安排与失败风险，仅批准这一次专属测试实例开停（绝不执行 stop --all）</span>
          </label>
          <div class="action-row" style="flex-wrap:wrap;">
            <button type="button" class="btn-solid" data-action="colab-verify-approve" data-verification-id="${escapeHtml(active.verificationId)}" data-challenge-token="${escapeHtml(active.challengeToken)}" data-testid="btn-colab-verify-approve" ${state.colabVerifyAckChecked && state.canCallServerTools && !state.busy ? "" : "disabled"}>仅批准这一次开停验证</button>
          </div>
        </div>
      `
      : "";

  const releasePendingHtml =
    isPendingRelease && active
      ? `
        <div class="notice notice-danger" role="alert" data-testid="colab-verify-release-pending">
          <div><strong>RELEASE_PENDING · 正常执行入口持续锁定</strong></div>
          <div class="sub-text" style="overflow-wrap:anywhere;">测试实例 <code>${escapeHtml(active.sessionName)}</code>${active.serverEndpoint ? `（${escapeHtml(active.serverEndpoint)}）` : ""} 尚未经服务端 <code>sessions</code> 证实释放。${escapeHtml(active.lastError ?? "")}</div>
          <div class="sub-text">绝不能以只读查询成功或手工勾选替代真实释放证据；外部已有实例受基线保护绝不误停。</div>
          <div class="action-row" style="flex-wrap:wrap;">
            <button type="button" class="btn-danger" data-action="colab-verify-reconcile" data-verification-id="${escapeHtml(active.verificationId)}" data-testid="btn-colab-verify-reconcile" ${state.canCallServerTools && !state.busy ? "" : "disabled"}>核对并释放自建测试实例</button>
          </div>
        </div>
      `
      : "";

  const mismatchHtml =
    active?.status === "failed_mismatch" || active?.status === "failed_not_created"
      ? `
        <div class="notice notice-warn" role="status" data-testid="colab-verify-failed-notice">
          <div><strong>${escapeHtml(active.statusLabel)}</strong></div>
          <div class="sub-text">${escapeHtml(active.lastError ?? active.nextAction)}</div>
          <div class="action-row" style="flex-wrap:wrap;">
            <button type="button" class="btn-outline" data-action="colab-verify-propose" data-testid="btn-colab-verify-retry-propose" ${state.canCallServerTools && !state.busy ? "" : "disabled"}>重新发起单次验证</button>
          </div>
        </div>
      `
      : "";

  const evidenceHtml = evidence
    ? `
      <div class="flat-item flat-item-subtle" data-testid="colab-verify-evidence-card">
        <div class="row-nowrap" style="flex-wrap:wrap;gap:6px;">
          <strong>验证成功证据（独立持久化）</strong>
          <span class="tag tag-ok" data-testid="colab-verify-evidence-mode">${escapeHtml(COLAB_VERIFICATION_EVIDENCE_MODE_LABELS[evidence.verificationMode] ?? evidence.verificationModeLabel)}</span>
        </div>
        <div class="sub-text" style="overflow-wrap:anywhere;">证据编号：<code>${escapeHtml(evidence.evidenceId)}</code> · 测试会话：<code>${escapeHtml(evidence.sessionName)}</code>${evidence.endpoint ? `（${escapeHtml(evidence.endpoint)}）` : ""}</div>
        <div class="sub-text">硬件核对：${escapeHtml(evidence.requestedHardware.toUpperCase())} → <strong>${escapeHtml(evidence.actualHardware)}</strong>（一致） · 归属：已核实 · 释放复查：已证实</div>
        <div class="sub-text">外部已有实例保护：保留 <strong>${evidence.externalSessionsPreservedCount}/${evidence.externalSessionsCountBefore}</strong> 个 · 核实时间：${escapeHtml(evidence.verifiedAt)}</div>
        <div class="sub-text">${escapeHtml(evidence.summary)}</div>
      </div>
    `
    : "";

  return `
    <section class="section-group section-split" data-patch-key="colab-verify-card" data-testid="colab-verify-card" data-verify-status="${escapeHtml(summary.status)}" data-execution-unlocked="${summary.normalExecutionUnlocked ? "true" : "false"}">
      <div class="row-nowrap" style="flex-wrap:wrap;gap:6px;">
        <h3>首次受监督开停验证</h3>
        <span class="${badgeClass}" data-testid="colab-verify-status-badge">${escapeHtml(COLAB_SUPERVISED_VERIFY_STATUS_LABELS[summary.status] ?? summary.statusLabel)}</span>
      </div>
      <div class="sub-text" data-testid="colab-verify-next-action">
        ${escapeHtml(summary.nextAction)} · 正常执行解锁：<strong>${summary.normalExecutionUnlocked ? "是（凭独立释放证据）" : "否（锁定）"}</strong>
      </div>
      ${bypassNoticeHtml}
      ${
        state.colabVerifyFeedback
          ? `<div class="notice ${state.colabVerifyFeedback.ok ? "notice-ok" : "notice-warn"}" role="status" data-testid="colab-verify-feedback">${escapeHtml(state.colabVerifyFeedback.text)}</div>`
          : ""
      }
      ${formHtml}
      ${proposalDisclosureHtml}
      ${releasePendingHtml}
      ${mismatchHtml}
      ${evidenceHtml}
    </section>
  `;
}
