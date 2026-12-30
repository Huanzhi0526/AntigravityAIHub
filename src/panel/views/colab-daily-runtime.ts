import type { PanelViewState } from "../types.js";
import { escapeHtml } from "../utils.js";
import {
  COLAB_DAILY_RUNTIME_STATUS_LABELS,
  type ColabDailyHardwareOption,
  type ColabDailyRuntimeSummary,
  type ColabDailyRuntimeView,
} from "../../shared/types.js";

function formatCountdown(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  if (safe === 0) return "已到期，等待复查释放";
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function renderDailyRuntimeRow(
  state: PanelViewState,
  rt: ColabDailyRuntimeView,
): string {
  const isPending = rt.status === "release_pending" || rt.status === "stopping";
  const isDue = rt.status === "due_for_release";
  const isActive = rt.status === "active";
  const isReconciling = rt.status === "reconciling" || rt.status === "creating";
  const showUnsavedConfirm = state.colabDailyEarlyReleaseId === rt.runtimeId;
  const tagClass =
    rt.status === "released_verified"
      ? "tag tag-ok"
      : isPending
        ? "tag tag-danger"
        : isDue || isReconciling
          ? "tag tag-warn"
          : isActive
            ? "tag tag-ok"
            : "tag";

  return `
    <li class="flat-item" data-testid="colab-daily-runtime-item-${escapeHtml(rt.runtimeId)}" data-status="${escapeHtml(rt.status)}" data-ownership="hub_owned">
      <div class="row-nowrap" style="flex-wrap:wrap;gap:6px;">
        <strong>${escapeHtml((rt.actualHardware ?? rt.requestedHardware).toUpperCase())}${rt.effectiveMemoryTier === "high_mem" ? " · 高内存" : " · 标准内存"}</strong>
        <span class="${tagClass}" data-testid="colab-daily-status-badge-${escapeHtml(rt.runtimeId)}">${escapeHtml(COLAB_DAILY_RUNTIME_STATUS_LABELS[rt.status] ?? rt.statusLabel)}</span>
      </div>
      <div class="sub-text" style="overflow-wrap:anywhere;">
        自建会话：<code>${escapeHtml(rt.sessionName)}</code>${rt.serverEndpoint ? ` · ${escapeHtml(rt.serverEndpoint)}` : ""} · 归属：Hub 自建
      </div>
      <div class="sub-text">
        费率上界 ${rt.cuRateUpperBound.toFixed(2)} CU/h · 预计上限 ${rt.estimatedCuUpperBound.toFixed(2)} CU · 回收余量 ${rt.reclaimMarginMinutes} 分钟
      </div>
      ${
        isActive
          ? `<div class="sub-text" data-testid="colab-daily-countdown-${escapeHtml(rt.runtimeId)}">计划释放倒计时 ${escapeHtml(formatCountdown(rt.remainingSeconds))}（到点自动核实回收）</div>`
          : ""
      }
      ${
        isPending
          ? `<div class="notice notice-danger" role="alert" data-testid="colab-daily-release-pending-${escapeHtml(rt.runtimeId)}"><strong>尚未确认停机，可能仍在计费</strong><div class="sub-text">${escapeHtml(rt.lastError ?? "停机未经服务端会话列表确认，告警将持续保留并同步上浮至总览。")}</div></div>`
          : ""
      }
      ${
        !isPending && rt.lastError
          ? `<div class="notice notice-warn" role="status">${escapeHtml(rt.lastError)}</div>`
          : ""
      }
      <div class="sub-text">${escapeHtml(rt.nextAction)}</div>
      <div class="action-row" style="flex-wrap:wrap;">
        ${
          isActive && !showUnsavedConfirm
            ? `<button type="button" class="btn-outline" data-action="colab-daily-open-early-release" data-runtime-id="${escapeHtml(rt.runtimeId)}" data-testid="btn-colab-daily-early-release-${escapeHtml(rt.runtimeId)}" ${state.canCallServerTools && !state.busy ? "" : "disabled"}>提前释放</button>`
            : ""
        }
        ${
          isDue
            ? `<button type="button" class="btn-danger" data-action="colab-daily-due-release" data-runtime-id="${escapeHtml(rt.runtimeId)}" data-testid="btn-colab-daily-due-release-${escapeHtml(rt.runtimeId)}" ${state.canCallServerTools && !state.busy ? "" : "disabled"}>到期回收并核实</button>`
            : ""
        }
        ${
          isPending
            ? `<button type="button" class="btn-danger" data-action="colab-daily-verify-release" data-runtime-id="${escapeHtml(rt.runtimeId)}" data-testid="btn-colab-daily-verify-release-${escapeHtml(rt.runtimeId)}" ${state.canCallServerTools && !state.busy ? "" : "disabled"}>复查服务端释放状态</button>`
            : ""
        }
        ${
          isActive || isReconciling || isPending || isDue
            ? `<button type="button" class="btn-outline" data-action="colab-daily-reconcile" data-runtime-id="${escapeHtml(rt.runtimeId)}" data-testid="btn-colab-daily-reconcile-${escapeHtml(rt.runtimeId)}" ${state.canCallServerTools && !state.busy ? "" : "disabled"}>查会话对账找回</button>`
            : ""
        }
      </div>
      ${
        showUnsavedConfirm
          ? `
            <div class="colab-early-stop-box" data-testid="colab-daily-unsaved-confirm-${escapeHtml(rt.runtimeId)}">
              <div class="sub-text"><strong>提前释放风险提醒：</strong>释放后，实例内存与未下载的临时文件将丢失且无法恢复，不会触碰其他已有实例。</div>
              <label class="check-row">
                <input type="checkbox" id="ack-colab-daily-unsaved-${escapeHtml(rt.runtimeId)}" data-field="colab-daily-unsaved-ack" data-testid="ack-colab-daily-unsaved-${escapeHtml(rt.runtimeId)}" ${state.colabDailyUnsavedAckChecked ? "checked" : ""} />
                <span>我已了解未保存文件丢失风险，确认释放此自建实例</span>
              </label>
              <div class="action-row" style="flex-wrap:wrap;">
                <button type="button" class="btn-danger" data-action="colab-daily-confirm-early-release" data-runtime-id="${escapeHtml(rt.runtimeId)}" data-testid="btn-colab-daily-confirm-early-${escapeHtml(rt.runtimeId)}" ${state.colabDailyUnsavedAckChecked && state.canCallServerTools && !state.busy ? "" : "disabled"}>确认释放并复查</button>
                <button type="button" class="btn-outline" data-action="colab-daily-cancel-early-release" data-testid="btn-colab-daily-cancel-early-${escapeHtml(rt.runtimeId)}">取消</button>
              </div>
            </div>
          `
          : ""
      }
    </li>
  `;
}

/**
 * R09 (#57): Daily Colab runtime launch, recovery & verified release card.
 * Uses strictly natural Chinese copy for all user-visible panel strings.
 */
export function renderColabDailyRuntimeSection(
  state: PanelViewState,
  summary: ColabDailyRuntimeSummary | undefined,
): string {
  if (!summary) {
    return "";
  }

  const options: readonly ColabDailyHardwareOption[] = summary.hardwareOptions;
  const selectedOpt =
    options.find((o) => o.hardware === state.colabDailyHardware) ??
    options.find((o) => o.hardware === "t4") ??
    options[0];
  const highMemSupported = Boolean(selectedOpt?.highMemSupported);
  const effectiveHighMem = highMemSupported && state.colabDailyMemoryTier === "high_mem";
  const parsedDuration = Number.parseInt(state.colabDailyDurationMinutes.trim(), 10);
  const validDuration =
    Number.isFinite(parsedDuration) &&
    parsedDuration > summary.reclaimMarginMinutes &&
    parsedDuration <= summary.maxAllowedDurationMinutes;

  const rateUpper = selectedOpt?.cliSupported
    ? effectiveHighMem
      ? selectedOpt.highMemCuRateUpperBound
      : selectedOpt.standardCuRateUpperBound
    : null;
  const estimatedCu =
    rateUpper !== null && validDuration
      ? Math.ceil(((rateUpper * parsedDuration) / 60) * 100) / 100
      : null;

  const canLaunch =
    state.canCallServerTools &&
    !state.busy &&
    summary.evidenceReady &&
    !summary.releasePendingLocked &&
    Boolean(selectedOpt?.available) &&
    validDuration &&
    rateUpper !== null;

  const badgeClass = summary.releasePendingLocked
    ? "tag tag-danger"
    : summary.evidenceReady
      ? "tag tag-ok"
      : "tag tag-warn";
  const badgeText = summary.releasePendingLocked
    ? "待确认释放（已暂停新开机）"
    : summary.evidenceReady
      ? "已具备释放验证证据"
      : "仅可预估用量";

  const optionHtml = options
    .map((opt) => {
      const selected = opt.hardware === selectedOpt?.hardware ? " selected" : "";
      const suffix = !opt.cliSupported
        ? "（暂不支持）"
        : !opt.accountEligible
          ? "（当前账号无资格）"
          : !summary.evidenceReady
            ? "（待验证证据）"
            : !opt.available
              ? "（不在允许范围）"
              : "";
      return `<option value="${escapeHtml(opt.hardware)}"${selected}>${escapeHtml(opt.label)}${suffix}</option>`;
    })
    .join("");

  const allowedRangeText =
    summary.allowedHardwareRange.length > 0
      ? summary.allowedHardwareRange.map((h) => h.toUpperCase()).join(" / ")
      : "暂无可用规格";

  const runtimeListHtml =
    summary.recentRuntimes.length > 0
      ? `<ul class="flat-list" data-testid="colab-daily-runtimes-list">${summary.recentRuntimes
          .slice(0, 5)
          .map((rt) => renderDailyRuntimeRow(state, rt))
          .join("")}</ul>`
      : `<div class="sub-text" data-testid="colab-daily-runtimes-empty">暂无日常自建实例记录。</div>`;

  return `
    <section class="section-group section-split" data-patch-key="colab-daily-runtime" data-testid="colab-daily-runtime-card" data-evidence-ready="${summary.evidenceReady ? "true" : "false"}" data-unattended-disabled="true">
      <div class="row-nowrap" style="flex-wrap:wrap;gap:6px;">
        <h3>日常开机与回收</h3>
        <span class="${badgeClass}" data-testid="colab-daily-readiness-badge">${escapeHtml(badgeText)}</span>
      </div>
      <div class="sub-text" data-testid="colab-daily-no-script-note">可直接选规格启动机器，无需先写脚本；关机、睡眠或断网后重开时先核对原会话，不重复开机。</div>
      <div class="notice notice-warn" role="status" data-testid="colab-daily-unattended-notice">
        <strong>无人值守长任务已禁用：</strong>${escapeHtml(summary.unattendedDisabledReason)}
      </div>
      ${
        summary.manualBooleanBypassRejected
          ? `<div class="notice notice-danger" role="alert" data-testid="colab-daily-bypass-rejected">已拒绝仅凭旧版手工开关开机，请先完成一次受监督开停并取得释放确认证据。</div>`
          : ""
      }
      <div class="flat-item flat-item-subtle" data-testid="colab-daily-launch-form">
        <div class="colab-launch-grid">
          <div class="colab-launch-field">
            <label class="field-label" for="colab-daily-hardware">硬件规格</label>
            <select id="colab-daily-hardware" class="select-input" data-field="colab-daily-hardware" data-testid="select-colab-daily-hardware">
              ${optionHtml}
            </select>
          </div>
          <div class="colab-launch-field">
            <label class="field-label" for="colab-daily-memory">内存规格</label>
            <select id="colab-daily-memory" class="select-input" data-field="colab-daily-memory" data-testid="select-colab-daily-memory" ${highMemSupported ? "" : "disabled"}>
              <option value="standard"${!effectiveHighMem ? " selected" : ""}>标准内存</option>
              <option value="high_mem"${effectiveHighMem ? " selected" : ""}${highMemSupported ? "" : " disabled"}>高内存${highMemSupported ? "" : "（当前规格不支持）"}</option>
            </select>
          </div>
        </div>
        ${
          selectedOpt && !selectedOpt.highMemSupported && (selectedOpt.hardware === "l4" || selectedOpt.hardware === "tpu")
            ? `<div class="sub-text" data-testid="colab-daily-highmem-auto-disabled">当前版本下 ${escapeHtml(selectedOpt.hardware.toUpperCase())} 不支持高内存选项，已自动切换为标准内存。</div>`
            : ""
        }
        <div class="colab-launch-field">
          <label class="field-label" for="colab-daily-duration">计划时长（分钟，范围 ${summary.reclaimMarginMinutes + 1}–${summary.maxAllowedDurationMinutes}）</label>
          <input id="colab-daily-duration" type="number" min="${summary.reclaimMarginMinutes + 1}" max="${summary.maxAllowedDurationMinutes}" step="1" class="text-input" data-field="colab-daily-duration" data-testid="input-colab-daily-duration" value="${escapeHtml(state.colabDailyDurationMinutes)}" />
        </div>
        <div class="colab-launch-estimate" style="flex-wrap:wrap;" data-testid="colab-daily-estimate-summary">
          <span>费率上界：<strong data-testid="colab-daily-rate">${rateUpper !== null ? `${rateUpper.toFixed(2)} CU/h` : "不可用"}</strong></span>
          <span>预计占用：<strong data-testid="colab-daily-est-cu">${estimatedCu !== null ? `${estimatedCu.toFixed(2)} CU` : "—"}</strong></span>
          <span>回收余量：<strong>${summary.reclaimMarginMinutes} 分钟</strong></span>
          <span>允许范围：<strong>${escapeHtml(allowedRangeText)}</strong></span>
        </div>
        <div class="action-row" style="flex-wrap:wrap;">
          <button type="button" class="btn-outline" data-action="colab-daily-precheck" data-testid="btn-colab-daily-precheck" ${state.canCallServerTools && !state.busy ? "" : "disabled"}>刷新用量依据</button>
          <button type="button" class="btn-primary" data-action="colab-daily-launch" data-testid="btn-colab-daily-launch" ${canLaunch ? "" : "disabled"}>启动日常实例</button>
          <button type="button" class="btn-outline" data-action="colab-daily-reconcile-all" data-testid="btn-colab-daily-reconcile-all" ${state.canCallServerTools && !state.busy ? "" : "disabled"}>先查会话对账找回</button>
        </div>
      </div>
      ${
        state.colabDailyFeedback
          ? `<div class="notice ${state.colabDailyFeedback.ok ? "notice-ok" : "notice-warn"}" role="status" data-testid="colab-daily-feedback">${escapeHtml(state.colabDailyFeedback.text)}</div>`
          : ""
      }
      ${runtimeListHtml}
    </section>
  `;
}
