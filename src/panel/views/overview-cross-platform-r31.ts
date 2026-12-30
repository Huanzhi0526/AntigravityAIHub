import { renderIcon } from "../icons.js";
import type { PanelViewState } from "../types.js";
import { escapeHtml } from "../utils.js";
import type {
  CrossPlatformVideoR31PipelineView,
  CrossPlatformVideoR31StageStatus,
  HubSnapshot,
} from "../../shared/types.js";

function formatStageStatusText(status: CrossPlatformVideoR31StageStatus): string {
  switch (status) {
    case "completed":
      return "已完成";
    case "running":
      return "执行中";
    case "blocked":
      return "待门禁放行";
    case "paused_disconnected":
      return "断线待续跑";
    case "paused_quota_exhausted":
      return "额度不足已暂停";
    case "failed":
      return "未通过";
    default:
      return "待执行";
  }
}

function formatStageTone(status: CrossPlatformVideoR31StageStatus): string {
  switch (status) {
    case "completed":
      return "tone-ok";
    case "running":
      return "tone-info";
    case "blocked":
    case "paused_disconnected":
    case "paused_quota_exhausted":
      return "tone-warn";
    case "failed":
      return "tone-danger";
    default:
      return "tone-muted";
  }
}

function renderPipelineCard(
  p: CrossPlatformVideoR31PipelineView,
  canCallServerTools: boolean,
  busy: boolean,
): string {
  const isPaused = p.status.startsWith("paused_");
  const tierLabel = p.executionTier === "isolated_controlled" ? "受控隔离演练" : "生产默认";
  const stageRows = p.stages
    .map((s) => {
      const hashHint = s.artifactSha256 ? `摘要 ${s.artifactSha256.slice(0, 8)}` : "";
      const actorHint = s.executedBy ? (s.executedBy === "panel" ? "右栏" : "Agent") : "";
      const meta = [formatStageStatusText(s.status), actorHint, hashHint]
        .filter(Boolean)
        .join(" · ");
      return `
        <li class="r31-stage-item" style="display:flex;align-items:flex-start;justify-content:space-between;gap:8px;padding:6px 0;border-bottom:1px solid var(--border-subtle,rgba(128,128,128,0.16));font-size:12px;">
          <span style="min-width:0;overflow-wrap:anywhere;">
            <strong>${escapeHtml(s.label)}</strong>
            ${
              s.errorMessage
                ? `<div class="sub-text" style="margin-top:2px;overflow-wrap:anywhere;">${escapeHtml(s.errorMessage)}</div>`
                : ""
            }
          </span>
          <span class="badge ${escapeHtml(formatStageTone(s.status))}" style="flex-shrink:0;white-space:nowrap;">${escapeHtml(meta)}</span>
        </li>
      `;
    })
    .join("");

  const reclaim = p.reclaimReceipt;
  const reclaimAlertHtml = reclaim.releasePendingAlert
    ? `<div class="notice notice-warn" role="status" style="margin-top:8px;overflow-wrap:anywhere;">实例释放状态尚未确认，可能仍在计费，请核对远端会话。</div>`
    : "";

  const usageLine = `移交 ${p.usageSummary.flowImageSubmissions} · 旁白 ${p.usageSummary.narrationSubmissions} · 配音 ${p.usageSummary.ttsSubmissions} · 合成 ${p.usageSummary.colabRunAttempts} · 剩余额度 ${p.usageSummary.remainingBudgetMinor}`;

  return `
    <article class="card-section" data-testid="cross-platform-video-card" style="padding:10px 12px;margin-top:8px;min-width:0;overflow-wrap:anywhere;">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
        <div style="display:flex;align-items:center;gap:6px;min-width:0;">
          ${renderIcon("video")}
          <strong style="font-size:13px;overflow-wrap:anywhere;">${escapeHtml(p.title)}</strong>
        </div>
        <span class="badge ${isPaused ? "tone-warn" : p.status === "completed" ? "tone-ok" : "tone-info"}">${escapeHtml(p.statusLabel)}</span>
      </div>
      <div class="sub-text" style="margin-top:4px;overflow-wrap:anywhere;">
        账号 ${escapeHtml(p.accountAlias)} · ${escapeHtml(tierLabel)} · 进度 ${p.completedStageCount}/4 · 线上实测待完成 · 人工试听待完成
      </div>
      <ul style="list-style:none;margin:8px 0 0;padding:0;">${stageRows}</ul>
      <div class="sub-text" style="margin-top:8px;overflow-wrap:anywhere;">用量：${escapeHtml(usageLine)}</div>
      <div class="sub-text" style="margin-top:2px;overflow-wrap:anywhere;">
        资源回收：${escapeHtml(reclaim.note)}
      </div>
      ${
        p.finalVideoFileName
          ? `<div class="sub-text" style="margin-top:2px;overflow-wrap:anywhere;">成片：${escapeHtml(p.finalVideoFileName)}（校验${p.finalVideoOpenable ? "通过" : "待确认"}${p.finalVideoSha256 ? ` · 摘要 ${escapeHtml(p.finalVideoSha256.slice(0, 12))}` : ""}）</div>`
          : ""
      }
      ${reclaimAlertHtml}
      ${
        canCallServerTools
          ? `
            <div class="action-row" style="margin-top:8px;flex-wrap:wrap;gap:6px;">
              ${
                isPaused
                  ? `<button type="button" class="btn-solid" data-action="cross-platform-resume" data-pipeline-id="${escapeHtml(p.pipelineId)}" data-testid="btn-cross-platform-resume" ${busy ? "disabled" : ""}>从断点继续</button>`
                  : ""
              }
              <button type="button" class="btn-outline" data-action="cross-platform-export" data-pipeline-id="${escapeHtml(p.pipelineId)}" data-testid="btn-cross-platform-export" ${busy ? "disabled" : ""}>导出谱系清单</button>
              <button type="button" class="btn-outline" data-action="cross-platform-refresh" data-pipeline-id="${escapeHtml(p.pipelineId)}" ${busy ? "disabled" : ""}>刷新状态</button>
            </div>
          `
          : ""
      }
    </article>
  `;
}

export function renderOverviewCrossPlatformVideoSection(
  snapshot: HubSnapshot,
  state: PanelViewState,
): string {
  const summary = snapshot.crossPlatformVideoR31;
  const pipelines = summary?.pipelines ?? [];
  const latest = pipelines[0] ?? null;

  return `
    <section class="section-group section-split" data-patch-key="overview-cross-platform-video" data-testid="cross-platform-video-section" style="min-width:0;max-width:100%;overflow-wrap:anywhere;">
      <div class="row-nowrap" style="gap:8px;flex-wrap:wrap;">
        <h3>跨平台成片</h3>
        ${
          summary && summary.releasePendingCount > 0
            ? `<span class="badge tone-warn">有 ${summary.releasePendingCount} 项释放待核对</span>`
            : `<span class="sub-text">选图 · 旁白 · 配音 · 合成</span>`
        }
      </div>
      ${
        latest
          ? renderPipelineCard(latest, state.canCallServerTools, state.busy)
          : `
            <p class="sub-text" data-testid="cross-platform-video-empty" style="margin-top:6px;overflow-wrap:anywhere;">
              可将已选定的 Flow 图片选择性移交至 AI Studio 撰写旁白与配音，再在已核对的 Colab 实例上合成成片并按授权回收。每一步均核对账号与额度，移交不扩权，中断后可从断点零重复续跑。
            </p>
          `
      }
      ${
        state.crossPlatformNotice
          ? `<div class="notice notice-info" role="status" style="margin-top:6px;overflow-wrap:anywhere;">${escapeHtml(state.crossPlatformNotice)}</div>`
          : ""
      }
    </section>
  `;
}
