import type {
  FlowVideoEditPipelineStepState,
  FlowVideoEditPipelineView,
  FlowVideoEditStepDisclosure,
  PlatformStatusSummary,
} from "../../shared/types.js";
import type { PanelViewState } from "../types.js";
import { escapeHtml } from "../utils.js";

const STEP_STATUS_LABELS: Record<FlowVideoEditPipelineStepState["status"], string> = {
  pending: "待执行",
  completed: "已完成",
  failed: "已暂停",
  cancelled: "已取消",
  outcome_unknown: "失联待核对",
};

const PIPELINE_STATUS_LABELS: Record<FlowVideoEditPipelineView["status"], string> = {
  draft: "草稿已就绪",
  running: "执行中",
  cancelled: "已取消（保留已完成）",
  failed: "已暂停（可断点续接）",
  outcome_unknown: "失联待核对（禁盲目重投）",
  completed: "已完成导出",
};

function renderLocalityBadge(
  locality: "local_zero_credit" | "cloud_spend",
  requiresNetwork: boolean,
  uploadsToCloud: boolean,
): string {
  if (locality === "local_zero_credit" && !requiresNetwork && !uploadsToCloud) {
    return `<span class="tag tag-ok">本机 0 积分</span>`;
  }
  if (locality === "local_zero_credit" && requiresNetwork) {
    return `<span class="tag">联网同步 · 0 积分</span>`;
  }
  return `<span class="tag tag-warn">需联网上传 · 消费积分</span>`;
}

function renderDisclosureRow(d: FlowVideoEditStepDisclosure): string {
  const quoteTag = d.requiresIndependentQuote
    ? d.quoteGuardOk
      ? `<span class="tag tag-ok">独立报价已核对</span>`
      : `<span class="tag tag-danger">需独立报价</span>`
    : `<span class="tag tag-ok">免云端报价</span>`;

  return `
    <li class="flat-item" data-testid="flow-r18-disclosure-step-${d.index}" data-patch-key="flow-r18-disclosure-${escapeHtml(d.stepId)}">
      <div class="row-nowrap" style="flex-wrap:wrap;gap:4px;">
        <strong>${d.index + 1}. ${escapeHtml(d.title)}</strong>
        <span class="inline-group" style="flex-wrap:wrap;gap:4px;">
          ${renderLocalityBadge(d.locality, d.requiresNetwork, d.uploadsToCloud)}
          ${quoteTag}
        </span>
      </div>
      <div class="sub-text" style="overflow-wrap:anywhere;">
        ${escapeHtml(d.disclosureLabel)}
        · 联网：${d.requiresNetwork ? "是" : "否"}
        · 上传云端：${d.uploadsToCloud ? "是" : "否"}
      </div>
      ${
        d.real0124Argv
          ? `<div class="sub-text" style="overflow-wrap:anywhere;">命令契约：<code>gflow ${escapeHtml(d.real0124Argv.join(" "))}</code></div>`
          : ""
      }
      ${
        !d.quoteGuardOk && d.quoteGuardReason
          ? `<div class="sub-text" style="color:var(--danger);overflow-wrap:anywhere;">${escapeHtml(d.quoteGuardReason)}</div>`
          : ""
      }
    </li>
  `;
}

function renderPipelineBlock(state: PanelViewState, p: FlowVideoEditPipelineView): string {
  const lineageText = p.lineage.map((n) => `${n.label} (${n.shortSha256})`).join(" → ");
  const hasUnknown = p.status === "outcome_unknown";
  const canResume =
    !hasUnknown &&
    p.completedStepCount < p.totalStepCount &&
    (p.status === "draft" || p.status === "cancelled" || p.status === "failed");

  const stepsHtml = p.steps
    .map(
      (s) => `
        <li class="flat-item" data-testid="flow-r18-step-${escapeHtml(s.stepId)}" data-patch-key="flow-r18-step-${escapeHtml(p.pipelineId)}-${escapeHtml(s.stepId)}">
          <div class="row-nowrap" style="flex-wrap:wrap;gap:4px;">
            <span><strong>${s.index + 1}. ${escapeHtml(s.title)}</strong></span>
            <span class="inline-group" style="flex-wrap:wrap;gap:4px;">
              ${renderLocalityBadge(s.locality, s.requiresNetwork, s.uploadsToCloud)}
              <span class="tag ${
                s.status === "completed"
                  ? "tag-ok"
                  : s.status === "outcome_unknown"
                    ? "tag-danger"
                    : s.status === "failed" || s.status === "cancelled"
                      ? "tag-warn"
                      : ""
              }">${escapeHtml(STEP_STATUS_LABELS[s.status])}</span>
            </span>
          </div>
          <div class="sub-text" style="overflow-wrap:anywhere;">
            ${escapeHtml(s.disclosureLabel)}
            ${s.actualCredits !== null ? ` · 实际消耗 ${s.actualCredits} 积分` : s.estimatedCredits !== null ? ` · 预估 ${s.estimatedCredits} 积分` : ""}
            ${s.outputSha256 ? ` · 校验 ${escapeHtml(s.outputSha256.slice(0, 12))}` : ""}
          </div>
          ${
            s.errorMessage
              ? `<div class="sub-text" style="color:var(--danger);overflow-wrap:anywhere;">${escapeHtml(s.errorMessage)}</div>`
              : ""
          }
        </li>
      `,
    )
    .join("");

  const timelineHtml =
    p.timelineShots.length > 0
      ? `<div class="sub-text" data-testid="flow-r18-timeline-${escapeHtml(p.pipelineId)}" style="overflow-wrap:anywhere;">时间线镜头：${p.timelineShots
          .slice()
          .sort((a, b) => a.order - b.order)
          .map(
            (shot) =>
              `${shot.order + 1}. ${escapeHtml(shot.title)}（${shot.trimStartSeconds}–${shot.trimEndSeconds}s）`,
          )
          .join(" ｜ ")}</div>`
      : "";

  const exportHtml = p.exportedDeliverablePath
    ? `<div class="notice notice-ok" role="status" data-testid="flow-r18-export-${escapeHtml(p.pipelineId)}" style="overflow-wrap:anywhere;">已本机导出可播放成片：<code>${escapeHtml(p.exportedDeliverablePath)}</code>（SHA-256 ${escapeHtml(p.exportedDeliverableSha256?.slice(0, 12) ?? "无")} · 本机 0 积分）</div>`
    : "";

  const unknownHtml = hasUnknown
    ? `<div class="notice notice-danger" role="alert" data-testid="flow-r18-unknown-${escapeHtml(p.pipelineId)}" style="overflow-wrap:anywhere;">检测到失联待核对步骤，已阻止盲目重投。请先核对远端原记录，确认未提交或补下载完成后再继续。</div>`
    : "";

  return `
    <div class="sub-card" data-testid="flow-r18-pipeline-${escapeHtml(p.pipelineId)}" data-patch-key="flow-r18-pipeline-${escapeHtml(p.pipelineId)}" style="min-width:0;">
      <div class="row-nowrap" style="flex-wrap:wrap;gap:6px;">
        <strong style="overflow-wrap:anywhere;">${escapeHtml(p.title)}</strong>
        <span class="tag ${p.status === "completed" ? "tag-ok" : hasUnknown ? "tag-danger" : "tag-warn"}">${escapeHtml(PIPELINE_STATUS_LABELS[p.status])}</span>
      </div>
      <div class="sub-text" data-testid="flow-r18-lineage-${escapeHtml(p.pipelineId)}" style="overflow-wrap:anywhere;">
        不可变原件：${p.originalPreserved ? "完好未改动" : "需核查"} · 版本谱系：<code>${escapeHtml(lineageText)}</code>
      </div>
      <div class="sub-text">
        进度：${p.completedStepCount}/${p.totalStepCount} 步 · 本机 0 积分步 ${p.localStepCount} 个 · 云端消费步 ${p.cloudStepCount} 个 · 已完成片段重生成 ${p.regeneratedExistingClips} 次
      </div>
      ${timelineHtml}
      ${unknownHtml}
      ${exportHtml}
      <ul class="flat-list">${stepsHtml}</ul>
      <div class="action-row" style="justify-content:flex-end;flex-wrap:wrap;gap:6px;margin-top:6px;">
        ${
          canResume
            ? `<button
                type="button"
                class="btn-primary"
                data-testid="btn-flow-r18-resume-${escapeHtml(p.pipelineId)}"
                data-action="flow-video-edit-resume"
                data-pipeline-id="${escapeHtml(p.pipelineId)}"
                ${state.busy || !state.canCallServerTools ? "disabled" : ""}
              >从断点继续（零重生成）</button>`
            : ""
        }
        ${
          p.status !== "completed" && !hasUnknown
            ? `<button
                type="button"
                class="btn-outline"
                data-testid="btn-flow-r18-cancel-${escapeHtml(p.pipelineId)}"
                data-action="flow-video-edit-cancel"
                data-pipeline-id="${escapeHtml(p.pipelineId)}"
                ${state.busy || !state.canCallServerTools ? "disabled" : ""}
              >取消后续步骤</button>`
            : ""
        }
      </div>
    </div>
  `;
}

/**
 * R18 (#66): Flow 视频编辑、延长、本机提帧/排镜头/导出与零重生成断点续接卡片。
 * 遵循日常界面文案规范：全部可见文本使用自然中文，不含工程状态标识字面量。
 */
export function renderFlowVideoEditCard(
  state: PanelViewState,
  plat: PlatformStatusSummary,
): string {
  const summary = plat.flowVideoEditPipelineSummary;
  const pipelines = summary?.pipelines ?? [];
  const disclosures = state.flowVideoEditR18Disclosures ?? [];

  const disclosureSectionHtml =
    disclosures.length > 0
      ? `
        <div class="notice ${disclosures.every((d) => d.quoteGuardOk) ? "notice-ok" : "notice-warn"}" role="status" data-testid="flow-r18-disclosure-panel" data-patch-key="flow-r18-disclosure-panel" style="min-width:0;">
          <div class="row-nowrap" style="flex-wrap:wrap;gap:4px;">
            <strong>步骤与收费披露核查结果</strong>
            <span class="tag ${disclosures.every((d) => d.quoteGuardOk) ? "tag-ok" : "tag-danger"}">
              ${disclosures.every((d) => d.quoteGuardOk) ? "参数契约已通过" : "发现报价拦截"}
            </span>
          </div>
          <ul class="flat-list">${disclosures.map(renderDisclosureRow).join("")}</ul>
        </div>
      `
      : "";

  const pipelinesHtml =
    pipelines.length > 0
      ? pipelines.map((p) => renderPipelineBlock(state, p)).join("")
      : `<div class="sub-text" data-testid="flow-r18-empty">当前暂无进行中的视频编辑流水线；可先核查本机 0 积分步骤与云端消费步骤的区分。</div>`;

  return `
    <section
      class="section-group"
      data-testid="flow-video-edit-r18-card"
      data-patch-key="flow-video-edit-r18-card"
      style="min-width:0;max-width:100%;box-sizing:border-box;"
    >
      <div class="row-nowrap" style="flex-wrap:wrap;gap:6px;">
        <h3>视频编辑与场景时间线（延长 · 改片 · 本机导出）</h3>
        <span class="tag tag-ok">已完成片段零重生成</span>
      </div>
      <div class="sub-text" data-testid="flow-r18-policy-note" style="overflow-wrap:anywhere;">
        提帧、排列镜头顺序、调整时间线与导出成片均在本机完成（0 积分、不联网、不上传）。延长或修改原视频需要联网上传并单独重新获取报价，严禁复用原始创建报价；原件始终保留不覆盖，暂未进行真实在线验证。
      </div>
      <div class="inline-group" style="flex-wrap:wrap;gap:6px;margin:4px 0;">
        <span class="tag tag-ok">本机 0 积分：提帧 · 排镜头 · 裁剪 · 导出</span>
        <span class="tag tag-warn">云端独立报价：延长 · 修改</span>
        <span class="tag">已完成重生成：${summary?.totalRegeneratedExistingClips ?? 0} 次</span>
      </div>
      <div class="action-row" style="justify-content:flex-end;flex-wrap:wrap;gap:6px;margin-bottom:6px;">
        <button
          type="button"
          class="btn-outline"
          id="btn-flow-r18-disclose"
          data-testid="btn-flow-r18-disclose"
          data-action="flow-video-edit-disclose"
          ${state.busy || !state.canCallServerTools ? "disabled" : ""}
        >核查步骤与报价隔离</button>
      </div>
      <div data-patch-key="flow-r18-disclosure-slot">${disclosureSectionHtml}</div>
      <div data-patch-key="flow-r18-pipelines-slot" style="display:flex;flex-direction:column;gap:8px;min-width:0;">${pipelinesHtml}</div>
    </section>
  `;
}
