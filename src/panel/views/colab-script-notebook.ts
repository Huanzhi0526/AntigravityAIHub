import type { PanelViewState } from "../types.js";
import { escapeHtml } from "../utils.js";
import {
  COLAB_SCRIPT_DISPOSITION_LABELS_R11,
  COLAB_SCRIPT_DISPOSITION_STATUS_LABELS_R11,
  COLAB_SCRIPT_RUN_STATUS_LABELS_R11,
  type ColabScriptNotebookSummaryR11,
  type ColabScriptRunViewR11,
} from "../../shared/types.js";

function renderRunLogs(run: ColabScriptRunViewR11): string {
  if (!run.logs || run.logs.length === 0) {
    return `<div class="sub-text" data-testid="colab-r11-logs-empty">暂无运行日志。</div>`;
  }
  const lines = run.logs
    .slice(-12)
    .map((line) => {
      const cellTag =
        line.cellIndex !== null && line.cellIndex !== undefined
          ? `<span class="tag">#${line.cellIndex}</span>`
          : "";
      const streamTag =
        line.stream === "stderr"
          ? `<span class="tag tag-danger">错误</span>`
          : line.stream === "system"
            ? `<span class="tag">系统</span>`
            : `<span class="tag tag-ok">输出</span>`;
      return `<div class="sub-text" style="overflow-wrap:anywhere;word-break:break-word;margin-top:4px;">${streamTag}${cellTag} <span>${escapeHtml(line.text)}</span></div>`;
    })
    .join("");
  return `<div class="flat-item flat-item-subtle" style="overflow-x:hidden;" data-testid="colab-r11-log-viewer">${lines}</div>`;
}

function renderRunOutputs(run: ColabScriptRunViewR11): string {
  if (!run.outputs || run.outputs.length === 0) {
    return "";
  }
  const items = run.outputs
    .map(
      (out) => `
      <li class="flat-item" style="overflow-wrap:anywhere;">
        <div class="row-nowrap" style="flex-wrap:wrap;gap:6px;">
          <strong>${escapeHtml(out.fileName)}</strong>
          <span class="tag tag-ok">已校验</span>
        </div>
        <div class="sub-text" style="overflow-wrap:anywhere;">
          位置：${escapeHtml(out.relativePath)} · 大小 ${out.sizeBytes} 字节 · 指纹 ${escapeHtml(out.shortSha256)}
        </div>
      </li>`,
    )
    .join("");
  return `<ul class="flat-list" data-testid="colab-r11-outputs-${escapeHtml(run.runId)}">${items}</ul>`;
}

function renderRunItem(state: PanelViewState, run: ColabScriptRunViewR11): string {
  const isRunning = run.status === "running" || run.status === "pending";
  const isPendingRelease = run.dispositionStatus === "release_pending";
  const isFailed =
    run.status === "failed" ||
    run.status === "download_failed" ||
    run.status === "blocked_precheck";

  const statusClass =
    run.status === "succeeded"
      ? "tag tag-ok"
      : isPendingRelease || isFailed
        ? "tag tag-danger"
        : run.status === "cancelled"
          ? "tag tag-warn"
          : "tag tag-ok";

  const dispClass =
    run.dispositionStatus === "released_verified" || run.dispositionStatus === "kept_for_user"
      ? "tag tag-ok"
      : isPendingRelease
        ? "tag tag-danger"
        : "tag";

  return `
    <li class="flat-item" style="overflow-wrap:anywhere;" data-testid="colab-r11-run-${escapeHtml(run.runId)}" data-status="${escapeHtml(run.status)}" data-disposition-status="${escapeHtml(run.dispositionStatus)}">
      <div class="row-nowrap" style="flex-wrap:wrap;gap:6px;">
        <strong>${escapeHtml(run.scriptLabel)}</strong>
        <span class="${statusClass}" data-testid="colab-r11-run-status-${escapeHtml(run.runId)}">${escapeHtml(COLAB_SCRIPT_RUN_STATUS_LABELS_R11[run.status] ?? run.statusLabel)}</span>
      </div>
      <div class="sub-text" style="overflow-wrap:anywhere;">
        类型：${escapeHtml(run.scriptKindLabel)} · 实例：<code>${escapeHtml(run.sessionName)}</code> · 指纹：${escapeHtml(run.scriptShortSha256)}
      </div>
      <div class="sub-text" style="overflow-wrap:anywhere;">
        当前阶段：${escapeHtml(run.currentStep)}（${Math.round(run.progressPercent)}%）· <span class="${dispClass}" data-testid="colab-r11-disposition-${escapeHtml(run.runId)}">${escapeHtml(COLAB_SCRIPT_DISPOSITION_STATUS_LABELS_R11[run.dispositionStatus] ?? run.dispositionStatusLabel)}</span>
      </div>
      ${
        run.failedStep || run.failedCellIndex !== null
          ? `<div class="notice notice-warn" role="status" style="overflow-wrap:anywhere;" data-testid="colab-r11-error-loc-${escapeHtml(run.runId)}"><strong>出错定位：</strong>${run.failedCellIndex !== null ? `单元格 #${run.failedCellIndex} · ` : ""}${escapeHtml(run.failedStep ?? "未知步骤")}${run.errorExcerpt ? ` — ${escapeHtml(run.errorExcerpt)}` : ""}</div>`
          : ""
      }
      ${
        isPendingRelease
          ? `<div class="notice notice-danger" role="alert" style="overflow-wrap:anywhere;" data-testid="colab-r11-release-pending-${escapeHtml(run.runId)}"><strong>尚未确认停机释放</strong><div class="sub-text">请立即复查服务端会话列表，确认自建实例已安全停止。</div></div>`
          : ""
      }
      ${renderRunLogs(run)}
      ${renderRunOutputs(run)}
      <div class="action-row" style="flex-wrap:wrap;gap:6px;">
        ${
          isRunning
            ? `<button type="button" class="btn-danger" data-action="colab-r11-stop" data-run-id="${escapeHtml(run.runId)}" data-testid="btn-colab-r11-stop-${escapeHtml(run.runId)}" ${state.canCallServerTools && !state.busy ? "" : "disabled"}>停止执行</button>`
            : ""
        }
        ${
          isPendingRelease
            ? `<button type="button" class="btn-danger" data-action="colab-r11-verify-release" data-run-id="${escapeHtml(run.runId)}" data-testid="btn-colab-r11-verify-release-${escapeHtml(run.runId)}" ${state.canCallServerTools && !state.busy ? "" : "disabled"}>复查释放状态</button>`
            : ""
        }
      </div>
    </li>
  `;
}

/**
 * R11 (#59): Approved Python script (.py) & Notebook (.ipynb) runner card.
 * Uses strictly natural Chinese copy for all user-visible panel text.
 */
export function renderColabScriptNotebookSection(
  state: PanelViewState,
  summary: ColabScriptNotebookSummaryR11 | undefined,
): string {
  if (!summary) {
    return "";
  }

  const scripts = summary.approvedScripts;
  const selectedScriptId =
    scripts.find((s) => s.scriptId === state.colabR11ScriptId)?.scriptId ??
    scripts[0]?.scriptId ??
    "";
  const scriptOptionsHtml =
    scripts.length > 0
      ? scripts
          .map(
            (s) =>
              `<option value="${escapeHtml(s.scriptId)}"${s.scriptId === selectedScriptId ? " selected" : ""}>${escapeHtml(s.label)}（${escapeHtml(s.fileName)} · ${escapeHtml(s.shortSha256)}）</option>`,
          )
          .join("")
      : `<option value="">暂无已批准的脚本或 Notebook</option>`;

  const dispositionValue =
    state.colabR11Disposition === "keep_for_user" ? "keep_for_user" : "release_after_run";
  const badgeClass =
    summary.pendingReleaseCount > 0
      ? "tag tag-danger"
      : summary.activeRunId
        ? "tag tag-ok"
        : "tag";
  const badgeText =
    summary.pendingReleaseCount > 0
      ? "有实例待确认释放"
      : summary.activeRunId
        ? "运行中"
        : `已批准 ${scripts.length} 项`;

  const canRun =
    state.canCallServerTools && !state.busy && Boolean(selectedScriptId) && !summary.activeRunId;

  const runsHtml =
    summary.recentRuns.length > 0
      ? `<ul class="flat-list" data-testid="colab-r11-runs-list">${summary.recentRuns
          .slice(0, 4)
          .map((run) => renderRunItem(state, run))
          .join("")}</ul>`
      : `<div class="sub-text" data-testid="colab-r11-runs-empty">暂无脚本或 Notebook 运行记录。</div>`;

  return `
    <section class="section-group section-split" style="overflow-x:hidden;" data-patch-key="colab-script-r11" data-testid="colab-r11-card">
      <div class="row-nowrap" style="flex-wrap:wrap;gap:6px;">
        <h3>运行脚本和 Notebook</h3>
        <span class="${badgeClass}" data-testid="colab-r11-badge">${escapeHtml(badgeText)}</span>
      </div>
      <div class="sub-text" style="overflow-wrap:anywhere;">
        仅运行已批准且校验指纹一致的 Python 脚本（.py）或 Notebook（.ipynb）；日志自动脱敏，失败、取消或取回异常均遵守预设资源去向。
      </div>
      <div class="flat-item flat-item-subtle" data-testid="colab-r11-form">
        <div class="colab-launch-field">
          <label class="field-label" for="colab-r11-script">已批准的脚本或 Notebook</label>
          <select id="colab-r11-script" class="select-input" data-field="colab-r11-script" data-testid="select-colab-r11-script" ${scripts.length > 0 ? "" : "disabled"}>
            ${scriptOptionsHtml}
          </select>
        </div>
        <div class="colab-launch-field">
          <label class="field-label" for="colab-r11-disposition">运行后资源去向</label>
          <select id="colab-r11-disposition" class="select-input" data-field="colab-r11-disposition" data-testid="select-colab-r11-disposition">
            <option value="release_after_run"${dispositionValue === "release_after_run" ? " selected" : ""}>${escapeHtml(COLAB_SCRIPT_DISPOSITION_LABELS_R11.release_after_run)}</option>
            <option value="keep_for_user"${dispositionValue === "keep_for_user" ? " selected" : ""}>${escapeHtml(COLAB_SCRIPT_DISPOSITION_LABELS_R11.keep_for_user)}</option>
          </select>
        </div>
        <div class="action-row" style="flex-wrap:wrap;gap:6px;">
          <button type="button" class="btn-primary" data-action="colab-r11-run" data-testid="btn-colab-r11-run" ${canRun ? "" : "disabled"}>运行所选文件</button>
          ${
            summary.activeRunId
              ? `<button type="button" class="btn-danger" data-action="colab-r11-stop" data-run-id="${escapeHtml(summary.activeRunId)}" data-testid="btn-colab-r11-stop-active" ${state.canCallServerTools && !state.busy ? "" : "disabled"}>停止当前运行</button>`
              : ""
          }
          <button type="button" class="btn-outline" data-action="colab-r11-refresh" data-testid="btn-colab-r11-refresh" ${state.canCallServerTools && !state.busy ? "" : "disabled"}>刷新记录</button>
        </div>
      </div>
      ${
        state.colabR11Feedback
          ? `<div class="notice ${state.colabR11Feedback.ok ? "notice-ok" : "notice-warn"}" role="status" style="overflow-wrap:anywhere;" data-testid="colab-r11-feedback">${escapeHtml(state.colabR11Feedback.text)}</div>`
          : ""
      }
      ${runsHtml}
    </section>
  `;
}
