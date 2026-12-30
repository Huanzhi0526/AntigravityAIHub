import type { PanelViewState } from "../types.js";
import { escapeHtml } from "../utils.js";
import {
  COLAB_LONG_JOB_DISPOSITION_LABELS_R12,
  COLAB_LONG_JOB_STATUS_LABELS_R12,
  COLAB_RECLAIM_WARNING_LABELS_R12,
  COLAB_REUSE_OWNERSHIP_LABELS_R12,
  COLAB_REUSE_RELEASE_POLICY_LABELS_R12,
  type ColabLongJobSummaryR12,
  type ColabLongJobViewR12,
  type ColabReuseHandoffViewR12,
} from "../../shared/types.js";

function formatDurationCompact(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  if (mins >= 60) {
    const hrs = Math.floor(mins / 60);
    const remMins = mins % 60;
    return `${hrs}小时${remMins}分`;
  }
  return mins > 0 ? `${mins}分${secs}秒` : `${secs}秒`;
}

function renderHandoffItem(state: PanelViewState, handoff: ColabReuseHandoffViewR12): string {
  const isActive = handoff.status === "active";
  const badgeClass = isActive ? "tag tag-ok" : "tag tag-warn";
  const ownershipClass = handoff.ownership === "external_user_owned" ? "tag tag-warn" : "tag";

  return `
    <li class="flat-item" style="overflow-wrap:anywhere;word-break:break-word;min-width:0;" data-testid="colab-r12-handoff-${escapeHtml(handoff.handoffId)}" data-status="${escapeHtml(handoff.status)}" data-ownership="${escapeHtml(handoff.ownership)}">
      <div class="row-nowrap" style="flex-wrap:wrap;gap:6px;">
        <strong>${escapeHtml(handoff.sessionName)}</strong>
        <span class="${badgeClass}">${isActive ? "已移交有效" : "已撤销"}</span>
      </div>
      <div class="inline-group" style="flex-wrap:wrap;gap:4px;margin-top:4px;">
        <span class="${ownershipClass}">${escapeHtml(COLAB_REUSE_OWNERSHIP_LABELS_R12[handoff.ownership] ?? handoff.ownershipLabel)}</span>
        <span class="tag">${escapeHtml(COLAB_REUSE_RELEASE_POLICY_LABELS_R12[handoff.releasePolicy] ?? handoff.releasePolicyLabel)}</span>
        <span class="tag">${escapeHtml(handoff.hardware.toUpperCase())}</span>
      </div>
      <div class="sub-text" style="overflow-wrap:anywhere;">
        实例编号：<code>${escapeHtml(handoff.runtimeId)}</code> · 内容：${escapeHtml(handoff.selectedContentSummary)}
      </div>
      <div class="action-row" style="flex-wrap:wrap;gap:6px;">
        ${
          isActive
            ? `<button type="button" class="btn-solid" data-action="colab-r12-start" data-handoff-id="${escapeHtml(handoff.handoffId)}" data-testid="btn-colab-r12-start-${escapeHtml(handoff.handoffId)}" ${state.canCallServerTools && !state.busy ? "" : "disabled"}>启动长任务（零新建）</button>
               <button type="button" class="btn-outline" data-action="colab-r12-revoke" data-handoff-id="${escapeHtml(handoff.handoffId)}" data-testid="btn-colab-r12-revoke-${escapeHtml(handoff.handoffId)}" ${state.canCallServerTools && !state.busy ? "" : "disabled"}>撤销授权</button>`
            : `<span class="sub-text">已撤销于 ${escapeHtml(handoff.revokedAt ?? handoff.updatedAt)}</span>`
        }
      </div>
    </li>
  `;
}

function renderJobItem(state: PanelViewState, job: ColabLongJobViewR12): string {
  const isRunning = job.status === "running";
  const isRecoverable =
    job.status === "suspended_sleep" ||
    job.status === "interrupted_disconnected";
  const isNoCheckpoint = job.status === "interrupted_no_checkpoint";
  const isPendingRelease = job.dispositionStatus === "release_pending";
  const isRevoked = job.status === "paused_revoked" || job.revocationBlocked;

  const statusClass =
    job.status === "completed"
      ? "tag tag-ok"
      : isPendingRelease || job.status === "runtime_lost" || job.status === "failed"
        ? "tag tag-danger"
        : isRecoverable || isNoCheckpoint || isRevoked
          ? "tag tag-warn"
          : "tag tag-ok";

  const reclaimClass =
    job.reclaimWarningLevel === "critical" || job.reclaimWarningLevel === "expired"
      ? "tag tag-danger"
      : job.reclaimWarningLevel === "caution"
        ? "tag tag-warn"
        : "tag tag-ok";

  const ckptText = job.latestCheckpoint
    ? `检查点 ${escapeHtml(job.latestCheckpoint.checkpointId)}（${escapeHtml(job.latestCheckpoint.artifactName)} · 指纹 ${escapeHtml(job.latestCheckpoint.shortSha256)}）`
    : "尚无有效检查点";

  return `
    <li class="flat-item" style="overflow-wrap:anywhere;word-break:break-word;min-width:0;" data-testid="colab-r12-job-${escapeHtml(job.jobId)}" data-status="${escapeHtml(job.status)}" data-disposition-status="${escapeHtml(job.dispositionStatus)}" data-reclaim-level="${escapeHtml(job.reclaimWarningLevel)}">
      <div class="row-nowrap" style="flex-wrap:wrap;gap:6px;">
        <strong>${escapeHtml(job.jobName)}</strong>
        <span class="${statusClass}" data-testid="colab-r12-job-status-${escapeHtml(job.jobId)}">${escapeHtml(COLAB_LONG_JOB_STATUS_LABELS_R12[job.status] ?? job.statusLabel)}</span>
      </div>
      <div class="progress-track" style="margin:6px 0;"><div class="progress-fill" style="width:${Math.max(0, Math.min(100, job.progressPercent))}%"></div></div>
      <div class="sub-text" style="overflow-wrap:anywhere;">
        任务编号：<code>${escapeHtml(job.jobId)}</code> · 实例：<code>${escapeHtml(job.sessionName)}</code>（${escapeHtml(job.ownershipLabel)}）
      </div>
      <div class="inline-group" style="flex-wrap:wrap;gap:4px;margin-top:4px;">
        <span class="tag" data-testid="colab-r12-progress-${escapeHtml(job.jobId)}">进度 ${Math.round(job.progressPercent)}%</span>
        <span class="${reclaimClass}" data-testid="colab-r12-reclaim-${escapeHtml(job.jobId)}">${escapeHtml(COLAB_RECLAIM_WARNING_LABELS_R12[job.reclaimWarningLevel] ?? job.reclaimWarningLabel)}</span>
        <span class="tag" data-testid="colab-r12-hb-${escapeHtml(job.jobId)}">心跳第 ${job.heartbeatSequence} 次${job.heartbeatStale ? "（已超期）" : ""}</span>
        <span class="tag">新建实例 ${job.newRuntimeCalls}</span>
      </div>
      <div class="sub-text" style="overflow-wrap:anywhere;margin-top:4px;">
        已用 ${escapeHtml(formatDurationCompact(job.elapsedSeconds))} · 剩余 ${escapeHtml(formatDurationCompact(job.remainingSeconds))} · 回收余量 ${escapeHtml(formatDurationCompact(job.reclaimMarginSeconds))}
      </div>
      <div class="sub-text" style="overflow-wrap:anywhere;">
        ${ckptText} · 已完成 ${job.completedStages.length}/${job.stages.length} 阶段（重复执行 ${job.duplicateStageExecutions} 次）
      </div>
      <div class="sub-text" style="overflow-wrap:anywhere;" data-testid="colab-r12-disposition-${escapeHtml(job.jobId)}">
        资源去向：<strong>${escapeHtml(COLAB_LONG_JOB_DISPOSITION_LABELS_R12[job.dispositionStatus] ?? job.dispositionStatusLabel)}</strong> — ${escapeHtml(job.dispositionNotice)}
      </div>
      ${
        isNoCheckpoint
          ? `<div class="notice notice-warn" role="status" style="overflow-wrap:anywhere;" data-testid="colab-r12-no-ckpt-${escapeHtml(job.jobId)}">中断前尚未写出任何有效检查点，不可伪造断点续跑；仅在您明确确认后才会从头重新开始。</div>`
          : ""
      }
      ${
        job.ownership === "external_user_owned"
          ? `<div class="notice" style="overflow-wrap:anywhere;" data-testid="colab-r12-external-keep-${escapeHtml(job.jobId)}">外部用户实例保护已生效：无论成功、失败、停止或中断均保留机器，未触发释放。</div>`
          : ""
      }
      ${
        isPendingRelease
          ? `<div class="notice notice-danger" role="alert" style="overflow-wrap:anywhere;" data-testid="colab-r12-release-pending-${escapeHtml(job.jobId)}"><strong>尚未确认停止释放</strong><div class="sub-text">请立即点击「复查释放状态」，避免实例持续计费。</div></div>`
          : ""
      }
      <div class="sub-text" style="overflow-wrap:anywhere;">最近事件：${escapeHtml(job.lastEventSummary || "暂无")}</div>
      <div class="action-row" style="flex-wrap:wrap;gap:6px;">
        ${
          isRunning
            ? `<button type="button" class="btn-outline" data-action="colab-r12-heartbeat" data-job-id="${escapeHtml(job.jobId)}" data-testid="btn-colab-r12-hb-${escapeHtml(job.jobId)}" ${state.canCallServerTools && !state.busy ? "" : "disabled"}>刷新心跳</button>
               <button type="button" class="btn-solid" data-action="colab-r12-run-stage" data-job-id="${escapeHtml(job.jobId)}" data-testid="btn-colab-r12-step-${escapeHtml(job.jobId)}" ${state.canCallServerTools && !state.busy ? "" : "disabled"}>推进下一阶段</button>
               <button type="button" class="btn-danger" data-action="colab-r12-stop" data-job-id="${escapeHtml(job.jobId)}" data-testid="btn-colab-r12-stop-${escapeHtml(job.jobId)}" ${state.canCallServerTools && !state.busy ? "" : "disabled"}>停止任务</button>`
            : ""
        }
        ${
          isRecoverable
            ? `<button type="button" class="btn-solid" data-action="colab-r12-resume" data-job-id="${escapeHtml(job.jobId)}" data-testid="btn-colab-r12-resume-${escapeHtml(job.jobId)}" ${state.canCallServerTools && !state.busy ? "" : "disabled"}>按原编号断点续跑</button>`
            : ""
        }
        ${
          isNoCheckpoint
            ? `<button type="button" class="btn-outline" data-action="colab-r12-restart-confirmed" data-job-id="${escapeHtml(job.jobId)}" data-testid="btn-colab-r12-restart-${escapeHtml(job.jobId)}" ${state.canCallServerTools && !state.busy ? "" : "disabled"}>确认从头重新开始</button>`
            : ""
        }
        ${
          isPendingRelease
            ? `<button type="button" class="btn-danger" data-action="colab-r12-verify-release" data-job-id="${escapeHtml(job.jobId)}" data-testid="btn-colab-r12-verify-release-${escapeHtml(job.jobId)}" ${state.canCallServerTools && !state.busy ? "" : "disabled"}>复查释放状态</button>`
            : ""
        }
      </div>
    </li>
  `;
}

/**
 * R12 (#60): Selective runtime reuse handoff & supervised long-job checkpoint recovery card.
 * Strictly uses natural Chinese copy with zero engineering literal placeholders.
 */
export function renderColabReuseLongJobSection(
  state: PanelViewState,
  summary: ColabLongJobSummaryR12 | undefined,
): string {
  if (!summary) {
    return "";
  }

  const badgeClass =
    summary.pendingReleaseCount > 0
      ? "tag tag-danger"
      : summary.activeJobId
        ? "tag tag-ok"
        : "tag";
  const badgeText =
    summary.pendingReleaseCount > 0
      ? "有实例待确认释放"
      : summary.activeJobId
        ? "监督运行中"
        : "待在线核验";

  const handoffsHtml =
    summary.handoffs.length > 0
      ? `<ul class="flat-list" style="overflow-x:hidden;" data-testid="colab-r12-handoffs-list">${summary.handoffs
          .slice(0, 4)
          .map((h) => renderHandoffItem(state, h))
          .join("")}</ul>`
      : `<div class="sub-text" data-testid="colab-r12-handoffs-empty">暂无已移交的复用实例。</div>`;

  const jobsHtml =
    summary.jobs.length > 0
      ? `<ul class="flat-list" style="overflow-x:hidden;" data-testid="colab-r12-jobs-list">${summary.jobs
          .slice(0, 4)
          .map((j) => renderJobItem(state, j))
          .join("")}</ul>`
      : `<div class="sub-text" data-testid="colab-r12-jobs-empty">暂无复用长任务记录。</div>`;

  const canHandoff =
    state.canCallServerTools &&
    !state.busy &&
    state.colabR12RuntimeId.trim().length > 0 &&
    state.colabR12SessionName.trim().length > 0;

  return `
    <section class="section-group section-split" style="overflow-x:hidden;min-width:0;" data-patch-key="colab-reuse-r12" data-testid="colab-r12-card">
      <div class="row-nowrap" style="flex-wrap:wrap;gap:6px;">
        <h3>复用机器与长任务</h3>
        <span class="${badgeClass}" data-testid="colab-r12-badge">${escapeHtml(badgeText)}</span>
      </div>
      <div class="sub-text" style="overflow-wrap:anywhere;">
        仅移交您指定的单个健康实例与所选内容，严格核对账号一致性与归属，绝不扩权、绝不新建实例。外部实例默认全程保留不释放。
      </div>
      <div class="flat-item flat-item-subtle" style="overflow-x:hidden;min-width:0;" data-testid="colab-r12-handoff-form">
        <div class="colab-launch-field">
          <label class="field-label" for="colab-r12-runtime-id">实例编号（runtimeId）</label>
          <input id="colab-r12-runtime-id" type="text" class="text-input" style="max-width:100%;box-sizing:border-box;" data-field="colab-r12-runtime-id" data-testid="input-colab-r12-runtime-id" value="${escapeHtml(state.colabR12RuntimeId)}" placeholder="例如 rt_user_001" />
        </div>
        <div class="colab-launch-field">
          <label class="field-label" for="colab-r12-session-name">会话名称（sessionName）</label>
          <input id="colab-r12-session-name" type="text" class="text-input" style="max-width:100%;box-sizing:border-box;" data-field="colab-r12-session-name" data-testid="input-colab-r12-session-name" value="${escapeHtml(state.colabR12SessionName)}" placeholder="例如 my-existing-session" />
        </div>
        <div class="colab-launch-field">
          <label class="field-label" for="colab-r12-ownership">实例归属</label>
          <select id="colab-r12-ownership" class="select-input" style="max-width:100%;box-sizing:border-box;" data-field="colab-r12-ownership" data-testid="select-colab-r12-ownership">
            <option value="external_user_owned"${state.colabR12Ownership === "external_user_owned" ? " selected" : ""}>用户外部实例（全程保留）</option>
            <option value="hub_owned"${state.colabR12Ownership === "hub_owned" ? " selected" : ""}>Hub 自建实例</option>
          </select>
        </div>
        <div class="colab-launch-field">
          <label class="field-label" for="colab-r12-release-policy">释放权限</label>
          <select id="colab-r12-release-policy" class="select-input" style="max-width:100%;box-sizing:border-box;" data-field="colab-r12-release-policy" data-testid="select-colab-r12-release-policy">
            <option value="keep_for_user"${state.colabR12ReleasePolicy === "keep_for_user" ? " selected" : ""}>保留实例供本人继续使用</option>
            <option value="read_only_reuse"${state.colabR12ReleasePolicy === "read_only_reuse" ? " selected" : ""}>只读复用（禁止释放）</option>
            <option value="release_after_run"${state.colabR12ReleasePolicy === "release_after_run" ? " selected" : ""}${state.colabR12Ownership === "external_user_owned" ? " disabled" : ""}>完成后释放（仅限自建实例）</option>
          </select>
        </div>
        <div class="colab-launch-field">
          <label class="field-label" for="colab-r12-selected-paths">所选移交内容说明</label>
          <input id="colab-r12-selected-paths" type="text" class="text-input" style="max-width:100%;box-sizing:border-box;" data-field="colab-r12-selected-paths" data-testid="input-colab-r12-selected-paths" value="${escapeHtml(state.colabR12SelectedPaths)}" placeholder="例如 dataset.csv, train.py" />
        </div>
        <div class="action-row" style="flex-wrap:wrap;gap:6px;">
          <button type="button" class="btn-primary" data-action="colab-r12-handoff" data-testid="btn-colab-r12-handoff" ${canHandoff ? "" : "disabled"}>确认选择性移交</button>
          <button type="button" class="btn-outline" data-action="colab-r12-refresh" data-testid="btn-colab-r12-refresh" ${state.canCallServerTools && !state.busy ? "" : "disabled"}>刷新状态</button>
        </div>
      </div>
      ${
        state.colabR12Feedback
          ? `<div class="notice ${state.colabR12Feedback.ok ? "notice-ok" : "notice-warn"}" role="status" style="overflow-wrap:anywhere;" data-testid="colab-r12-feedback">${escapeHtml(state.colabR12Feedback.text)}</div>`
          : ""
      }
      <div class="sub-text" style="margin-top:8px;"><strong>已移交实例</strong></div>
      ${handoffsHtml}
      <div class="sub-text" style="margin-top:8px;"><strong>长任务监督与断点恢复</strong></div>
      ${jobsHtml}
    </section>
  `;
}
