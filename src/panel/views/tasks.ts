import { renderIcon } from "../icons.js";
import type {
  PanelViewState,
  TaskFilterId,
  TaskPlatformFilterId,
  TaskScopeFilterId,
  TaskSourceFilterId,
} from "../types.js";
import { escapeHtml, formatBytes, formatShortTimeWithSeconds } from "../utils.js";
import type {
  AgentShareBundleView,
  AiStudioHandoffStepView,
  BudgetLedgerBasis,
  BudgetLedgerEntryType,
  ColabLongJobMonitorView,
  ColabReleaseEvidenceView,
  FlowImageItemView,
  FlowVideoItemView,
  HubSnapshot,
  JobDetailView,
  JobLogCategory,
  JobRuntimeView,
  PlatformId,
  ScopedTaskSnapshotView,
} from "../../shared/types.js";
import {
  AGENT_SHARE_AUTH_BOUNDARY_NOTICE,
  CROSS_PLATFORM_ORIGIN_LABELS,
  HUB_SCOPE_MODE_LABELS,
  JOB_EXECUTION_MODE_LABELS,
  JOB_TRIGGER_SOURCE_LABELS,
  SETTLEMENT_SOURCE_LABELS,
} from "../../shared/types.js";

const LEDGER_TYPE_LABELS: Record<BudgetLedgerEntryType, string> = {
  reserve: "预留",
  release: "退回预留",
  settle: "结算扣用",
};

const LEDGER_BASIS_LABELS: Record<BudgetLedgerBasis, string> = {
  upper_bound_reserve: "上界保守预留",
  pre_submission_release: "确认未提交退回",
  actual_simulated: "模拟实测",
  actual_verified: "平台实测凭证",
  estimated_conservative_settle: "保守估计结算",
  manual_handoff_local_counter: "人工接手本机计数",
  playground_auto_local_counter: "自动网页分析本机计数",
  excess_release_on_settle: "结算差额退回",
  conservative_hold: "保守冻结",
};

const LOG_CATEGORY_LABELS: Record<JobLogCategory, string> = {
  lifecycle: "周期",
  step: "步骤",
  control: "控制",
  runtime: "实例",
  supervision: "监管",
  handoff: "网页接手",
};

// V07 (#27): Platform display labels for compact chips
const PLATFORM_CHIP_LABELS: Record<PlatformId, string> = {
  colab: "Colab",
  flow: "Flow",
  aistudio: "AI Studio",
};

function matchesFilter(job: JobDetailView, filter: TaskFilterId): boolean {
  if (filter === "all") return true;
  if (filter === "active") return job.status === "running" || job.status === "queued";
  if (filter === "attention") {
    return (
      job.status === "waiting_handoff" ||
      job.status === "reconciling" ||
      job.status === "blocked" ||
      job.status === "paused" ||
      job.status === "failed"
    );
  }
  return job.status === "completed" || job.status === "cancelled";
}

// V07 (#27): Multi-axis filtering (status / source / platform / scope)
function matchesAllFilters(state: PanelViewState, job: JobDetailView): boolean {
  if (!matchesFilter(job, state.taskFilter)) {
    return false;
  }
  if (state.taskSourceFilter !== "all") {
    const src = job.triggerSource ?? "agent";
    if (src !== state.taskSourceFilter) return false;
  }
  if (state.taskPlatformFilter !== "all") {
    const platforms = job.platforms ?? Array.from(new Set(job.steps.map((s) => s.platform)));
    if (!platforms.includes(state.taskPlatformFilter)) return false;
  }
  if (state.taskScopeFilter !== "all") {
    const scope =
      job.scopeMode ??
      (job.projectId === "proj_000000000000" ? "global" : "legacy_project");
    if (scope !== state.taskScopeFilter) return false;
  }
  return true;
}

function hasActiveFilters(state: PanelViewState): boolean {
  return (
    state.taskFilter !== "all" ||
    state.taskSourceFilter !== "all" ||
    state.taskPlatformFilter !== "all" ||
    state.taskScopeFilter !== "all"
  );
}

function renderReleaseEvidence(evidence: ColabReleaseEvidenceView): string {
  const tone = evidence.verified ? "notice notice-ok" : "notice notice-danger";
  return `
    <div class="${tone}" data-testid="release-evidence-${escapeHtml(evidence.runtimeId)}">
      <strong>${evidence.verified ? "已核实释放" : "尚未确认释放（RELEASE_PENDING 待释放持续告警 · 停机未证实 · 禁止标为完成/速率归零）"}</strong>
      <div class="sub-text">${escapeHtml(evidence.summary)}</div>
      ${
        !evidence.verified && evidence.manualVerifySteps.length > 0
          ? `<ol class="manual-verify-list">${evidence.manualVerifySteps
              .map((step) => `<li class="sub-text">${escapeHtml(step)}</li>`)
              .join("")}</ol>`
          : ""
      }
    </div>
  `;
}

function renderLongJobBox(lj: ColabLongJobMonitorView): string {
  return `
    <div class="flat-item flat-item-subtle" data-testid="colab-long-job-${escapeHtml(lj.stepId)}">
      <div class="row-nowrap">
        <strong>长任务监管 · ${escapeHtml(lj.sessionName)}</strong>
        <span class="tag tag-ok">${Math.round(lj.progressPercent)}%</span>
      </div>
      <div class="progress-track"><div class="progress-fill" style="width:${Math.max(0, Math.min(100, lj.progressPercent))}%"></div></div>
      <div class="sub-text">${escapeHtml(lj.supervisionStateLabel)} · ${escapeHtml(lj.currentStage)} · 已用 ${escapeHtml(lj.elapsedDisplay)}</div>
      <div class="sub-text">硬停止时限 (stopDeadline)：${escapeHtml(lj.stopDeadlineAt)} · 最新日志摘要：${escapeHtml(lj.latestLogSummary || "暂无")}</div>
      ${
        lj.latestCheckpoint
          ? `<div class="sub-text">最近已保存检查点：${escapeHtml(lj.latestCheckpoint.fileName)}（${formatBytes(lj.latestCheckpoint.sizeBytes)} · SHA-256 ${escapeHtml(lj.latestCheckpoint.shortSha256)} · ${lj.latestCheckpoint.digestMatched ? "摘要一致" : "摘要异常"}）</div>`
          : ""
      }
      ${
        lj.trainingReportKindLabel
          ? `<div class="sub-text" data-testid="colab-long-job-${escapeHtml(lj.stepId)}-report-kind" data-report-kind="${escapeHtml(lj.trainingReportKind ?? "")}">${escapeHtml(lj.trainingReportKindLabel)}</div>`
          : ""
      }
      ${lj.releaseEvidence ? renderReleaseEvidence(lj.releaseEvidence) : ""}
    </div>
  `;
}

function renderRuntimeBox(state: PanelViewState, job: JobDetailView, rt: JobRuntimeView): string {
  const isConfirming = state.earlyStopTargetRuntimeId === rt.runtimeId;
  const canEarlyStop =
    state.canCallServerTools &&
    rt.ownership === "hub_owned" &&
    rt.status === "running";
  const stopForbidden =
    rt.ownership !== "hub_owned" && rt.status === "running";

  return `
    <div class="flat-item flat-item-subtle" data-testid="job-runtime-${escapeHtml(rt.runtimeId)}">
      <div class="row-nowrap">
        <strong>${escapeHtml(rt.sessionName)} · ${escapeHtml(rt.hardware)}</strong>
        <span class="tag ${rt.ownership === "hub_owned" ? "tag-ok" : "tag-warn"}">${escapeHtml(rt.ownershipLabel)}</span>
      </div>
      <div class="sub-text">${escapeHtml(rt.statusLabel)} · ${escapeHtml(rt.ownershipReason)}</div>
      ${
        stopForbidden
          ? `<div class="sub-text" data-testid="runtime-stop-forbidden-${escapeHtml(rt.runtimeId)}">非本任务自建实例，禁止提前停止</div>`
          : ""
      }
      ${
        canEarlyStop && !isConfirming
          ? `<div class="action-row"><button type="button" class="btn-danger" data-action="open-early-stop" data-runtime-id="${escapeHtml(rt.runtimeId)}" data-testid="btn-early-stop-${escapeHtml(rt.runtimeId)}" ${state.busy ? "disabled" : ""}>提前停止自建实例</button></div>`
          : ""
      }
      ${
        isConfirming
          ? `
            <div class="notice notice-danger" data-testid="early-stop-confirm-${escapeHtml(rt.runtimeId)}">
              <strong>确认提前停止 ${escapeHtml(rt.sessionName)}（${escapeHtml(rt.runtimeId)}）？</strong>
              <p class="sub-text">未保存文件与检查点风险：停止后未保存内容可能丢失。${rt.unsavedFiles.length > 0 ? `风险文件：${escapeHtml(rt.unsavedFiles.join("、"))}` : ""}</p>
              <label class="check-label">
                <input type="checkbox" id="ack-early-stop-${escapeHtml(rt.runtimeId)}" data-action="toggle-early-stop-ack" data-runtime-id="${escapeHtml(rt.runtimeId)}" ${state.earlyStopAckChecked ? "checked" : ""} />
                <span>我已核对目标实例并知晓未保存文件风险</span>
              </label>
              <div class="action-row">
                <button type="button" class="btn-danger" data-action="confirm-early-stop" data-project-id="${escapeHtml(job.projectId)}" data-job-id="${escapeHtml(job.jobId)}" data-runtime-id="${escapeHtml(rt.runtimeId)}" data-control-version="${rt.controlVersion}" data-testid="btn-confirm-early-stop-${escapeHtml(rt.runtimeId)}" ${!state.earlyStopAckChecked || state.busy ? "disabled" : ""}>确认停止</button>
                <button type="button" class="btn-outline" data-action="cancel-early-stop">取消</button>
              </div>
            </div>
          `
          : ""
      }
    </div>
  `;
}

function renderHandoffPanel(state: PanelViewState, hoff: AiStudioHandoffStepView): string {
  const draft = state.handoffImportDrafts[hoff.handoffRef] ?? "";
  const err = state.handoffImportErrors[hoff.handoffRef];
  const copied = state.copiedHandoffRef === hoff.handoffRef;

  return `
    <div class="card-section" data-patch-key="handoff-${escapeHtml(hoff.handoffRef)}" data-testid="handoff-panel-${escapeHtml(hoff.stepId)}">
      <div class="row-nowrap">
        <strong>等待网页接手 · ${escapeHtml(hoff.targetModel)}</strong>
        <span class="tag tag-warn">${escapeHtml(hoff.handoffRef)}</span>
      </div>
      <div class="sub-text">期望账号：${escapeHtml(hoff.expectedAccountAlias)} · 附件 ${hoff.attachments.length} 个</div>
      <textarea id="handoff-prompt-text-${escapeHtml(hoff.handoffRef)}" class="field-textarea mono-text" readonly aria-label="待接手提示词">${escapeHtml(hoff.promptText)}</textarea>
      <div class="action-row">
        <button type="button" class="btn-outline" data-action="copy-handoff-prompt" data-handoff-ref="${escapeHtml(hoff.handoffRef)}">${copied ? "已复制提示词" : "复制提示词"}</button>

      </div>
      <div class="field-stack">
        <label class="field-label" for="handoff-import-input-${escapeHtml(hoff.handoffRef)}">粘贴网页返回结果（校验通过后接续下一步）</label>
        <textarea
          id="handoff-import-input-${escapeHtml(hoff.handoffRef)}"
          class="field-textarea"
          data-handoff-import-ref="${escapeHtml(hoff.handoffRef)}"
          data-testid="handoff-import-textarea-${escapeHtml(hoff.stepId)}"
          placeholder="粘贴结构化结果 JSON"
        >${escapeHtml(draft)}</textarea>
      </div>
      ${err ? `<div class="notice notice-danger" role="alert">${escapeHtml(err)}</div>` : ""}
      <div class="action-row">
        <button
          type="button"
          class="btn-solid"
          data-action="submit-handoff-import"
          data-handoff-ref="${escapeHtml(hoff.handoffRef)}"
          data-job-id="${escapeHtml(hoff.jobId)}"
          data-step-id="${escapeHtml(hoff.stepId)}"
          data-testid="btn-import-handoff-${escapeHtml(hoff.stepId)}"
          ${state.busy ? "disabled" : ""}
        >校验并导入</button>
        <button
          type="button"
          class="btn-outline"
          data-action="cancel-handoff"
          data-handoff-ref="${escapeHtml(hoff.handoffRef)}"
          data-job-id="${escapeHtml(hoff.jobId)}"
          data-step-id="${escapeHtml(hoff.stepId)}"
          ${state.busy ? "disabled" : ""}
        >取消接手</button>
      </div>
    </div>
  `;
}

function renderJobFlowImages(state: PanelViewState, items: readonly FlowImageItemView[] | undefined): string {
  if (!items || items.length === 0) return "";
  return `
    <ul class="flat-list" data-testid="job-flow-images">
      ${items
        .map(
          (item) => `
          <li class="flat-item flat-item-subtle" data-testid="job-flow-image-${escapeHtml(item.stepId)}">
            <div class="row-nowrap">
              <strong>第 ${item.itemIndex}/${item.totalItems} 张 · ${escapeHtml(item.modelId)} (${escapeHtml(item.aspectRatio)})</strong>
              <span class="tag ${item.status === "completed" ? "tag-ok" : item.status === "reconciling" ? "tag-warn" : item.status === "redownload_needed" || item.status === "blocked" ? "tag-danger" : ""}" data-testid="job-flow-status-${escapeHtml(item.stepId)}">${escapeHtml(item.statusLabel)}</span>
            </div>
            <div class="sub-text">尺寸 <span data-testid="job-flow-dim-${escapeHtml(item.stepId)}">${escapeHtml(item.dimensionsDisplay)}</span> · 哈希 <span data-testid="job-flow-hash-${escapeHtml(item.stepId)}">${escapeHtml(item.shortSha256 ?? "未生成")}</span></div>
            <div class="sub-text" data-testid="job-flow-charge-${escapeHtml(item.stepId)}">${escapeHtml(item.chargeEvidence)}</div>
            ${
              item.status === "reconciling"
                ? `<div class="notice notice-warn" role="status" data-testid="job-flow-charge-warning-${escapeHtml(item.stepId)}">可能已扣积分：已保留预留，严禁盲目重投，请先核对原任务。</div>`
                : ""
            }
            <div class="action-row">
              ${
                state.canCallServerTools && item.status === "reconciling"
                  ? `<button type="button" class="btn-solid" data-action="control-reconcile" data-job-id="${escapeHtml(item.jobId)}" data-step-id="${escapeHtml(item.stepId)}" data-testid="job-flow-reconcile-${escapeHtml(item.stepId)}" ${state.busy ? "disabled" : ""}>核对原任务</button>`
                  : ""
              }
              ${
                state.canCallServerTools && (item.status === "redownload_needed" || item.status === "duplicate_alert")
                  ? `<button type="button" class="btn-solid" data-action="control-redownload-artifact" data-job-id="${escapeHtml(item.jobId)}" data-step-id="${escapeHtml(item.stepId)}" data-testid="job-flow-redownload-${escapeHtml(item.stepId)}" ${state.busy ? "disabled" : ""}>补下载原图（不重生成）</button>`
                  : ""
              }
            </div>
          </li>
        `,
        )
        .join("")}
    </ul>
  `;
}

function renderJobFlowVideos(state: PanelViewState, items: readonly FlowVideoItemView[] | undefined): string {
  if (!items || items.length === 0) return "";
  return `
    <ul class="flat-list" data-testid="job-flow-videos">
      ${items
        .map(
          (item) => `
          <li class="flat-item flat-item-subtle" data-testid="job-flow-video-${escapeHtml(item.stepId)}">
            <div class="row-nowrap">
              <strong data-testid="job-flow-video-spec-${escapeHtml(item.stepId)}">第 ${item.itemIndex}/${item.totalItems} 条 · ${escapeHtml(item.modelId)} · ${item.durationSeconds}s · ${escapeHtml(item.resolution)} (${escapeHtml(item.aspectRatio)})</strong>
              <span class="tag ${item.status === "completed" ? "tag-ok" : item.status === "reconciling" || item.status === "rendering" ? "tag-warn" : item.status === "redownload_needed" || item.status === "blocked" ? "tag-danger" : ""}" data-testid="job-flow-video-status-${escapeHtml(item.stepId)}">${escapeHtml(item.statusLabel)}</span>
            </div>
            <div class="sub-text" data-testid="job-flow-video-quote-${escapeHtml(item.stepId)}">核价：${item.quotedCredits !== null ? `${item.quotedCredits} 积分` : "未核实"}</div>
            <div class="sub-text" data-testid="job-flow-video-remote-${escapeHtml(item.stepId)}">远端：${escapeHtml(item.remoteId ?? "未受理")} · ${escapeHtml(item.remoteStageLabel)}</div>
            <div class="sub-text" data-testid="job-flow-video-risk-${escapeHtml(item.stepId)}">${escapeHtml(item.inFlightRiskNote)}</div>
            ${
              item.status === "reconciling"
                ? `<div class="notice notice-warn" role="status" data-testid="job-flow-video-charge-warning-${escapeHtml(item.stepId)}">可能已扣积分：已保留预留，严禁盲目重投，请先核对原任务。</div>`
                : ""
            }
            <div class="sub-text" data-testid="job-flow-video-checks-${escapeHtml(item.stepId)}">${item.openable ? `容器可打开 (${escapeHtml((item.containerFormat ?? "mp4").toUpperCase())})` : "待校验"}${item.shortSha256 ? ` · SHA-256 ${escapeHtml(item.shortSha256)}` : ""}</div>
            ${item.containerSummary ? `<div class="sub-text" data-testid="job-flow-video-container-${escapeHtml(item.stepId)}">${escapeHtml(item.containerSummary)}</div>` : ""}
            <div class="action-row">
              ${
                state.canCallServerTools && (item.status === "reconciling" || item.status === "remote_queued" || item.status === "rendering" || item.status === "cancelled_unverified")
                  ? `<button type="button" class="btn-solid" data-action="control-reconcile" data-job-id="${escapeHtml(item.jobId)}" data-step-id="${escapeHtml(item.stepId)}" data-testid="job-flow-video-reconcile-${escapeHtml(item.stepId)}" ${state.busy ? "disabled" : ""}>核对原任务</button>`
                  : ""
              }
              ${
                state.canCallServerTools && item.status === "redownload_needed"
                  ? `<button type="button" class="btn-solid" data-action="control-redownload-artifact" data-job-id="${escapeHtml(item.jobId)}" data-step-id="${escapeHtml(item.stepId)}" data-testid="job-flow-video-redownload-${escapeHtml(item.stepId)}" ${state.busy ? "disabled" : ""}>补下载原视频（不重生成）</button>`
                  : ""
              }
            </div>
          </li>
        `,
        )
        .join("")}
    </ul>
  `;
}

// V08 (#28): Render existing selective share bundles (used per-job and for standalone message shares)
function renderAgentShareBundleItem(state: PanelViewState, bundle: AgentShareBundleView): string {
  const isActive = bundle.status === "active" || bundle.status === "received";
  const tagClass =
    bundle.status === "active" || bundle.status === "received"
      ? "tag tag-ok"
      : bundle.status === "reclaimed" || bundle.status === "revoked"
        ? "tag tag-warn"
        : "tag tag-danger";
  const copied = state.copiedShareRef === bundle.shareRef;
  return `
    <li class="flat-item flat-item-subtle" data-testid="agent-share-bundle-${escapeHtml(bundle.shareRef)}" data-share-status="${escapeHtml(bundle.status)}">
      <div class="row-nowrap">
        <strong>受限引用 · ${escapeHtml(bundle.shareRef)}</strong>
        <span class="${tagClass}" data-testid="agent-share-status-${escapeHtml(bundle.shareRef)}">${escapeHtml(bundle.statusLabel)}</span>
      </div>
      <div class="sub-text">目标：${escapeHtml(bundle.targetSummary)} · 用途：${escapeHtml(bundle.purpose)} · 共 ${bundle.items.length} 项</div>
      <ul class="flat-list" data-testid="agent-share-items-${escapeHtml(bundle.shareRef)}">
        ${bundle.items
          .map(
            (item) =>
              `<li class="sub-text">[${item.itemKind === "artifact" ? "文件" : "消息"}] ${escapeHtml(item.title)} · SHA-256 ${escapeHtml(item.sha256.slice(0, 12))}</li>`,
          )
          .join("")}
      </ul>
      <div class="sub-text">${escapeHtml(bundle.authBoundaryNotice)}（不隐含新消费授权）</div>
      ${
        isActive
          ? `
            <input
              type="text"
              class="field-input mono-text"
              readonly
              aria-label="受限交接引用"
              data-testid="share-ref-input-${escapeHtml(bundle.shareRef)}"
              value="${escapeHtml(bundle.shareRef)}"
            />
            <div class="action-row">
              ${
                state.canSendMessages
                  ? `<button type="button" class="btn-solid" data-action="send-agent-share-message" data-share-ref="${escapeHtml(bundle.shareRef)}" data-testid="btn-send-agent-share-${escapeHtml(bundle.shareRef)}" ${state.busy ? "disabled" : ""}>发送到对话</button>`
                  : ""
              }
              <button type="button" class="btn-outline" data-action="copy-agent-share-ref" data-share-ref="${escapeHtml(bundle.shareRef)}" data-testid="btn-copy-agent-share-${escapeHtml(bundle.shareRef)}">${copied ? "已复制受限引用" : "复制受限引用"}</button>
              <button type="button" class="btn-danger" data-action="reclaim-agent-share" data-share-ref="${escapeHtml(bundle.shareRef)}" data-share-id="${escapeHtml(bundle.shareId)}" data-testid="btn-reclaim-agent-share-${escapeHtml(bundle.shareRef)}" ${state.busy ? "disabled" : ""}>收回交接</button>
            </div>
            ${
              !state.canSendMessages
                ? `<div class="sub-text" data-testid="agent-share-fallback-hint-${escapeHtml(bundle.shareRef)}">当前宿主暂不支持从侧栏直发对话；请复制受限引用 ${escapeHtml(bundle.shareRef)} 粘贴给 Agent（仅可读所选对象）。</div>`
                : ""
            }
          `
          : `<div class="sub-text">该交接已不可读取，原文件未删除。</div>`
      }
    </li>
  `;
}

// V17 (#37): Unified Flow recovery summary banner inside Task Center job cards
function renderFlowRecoverySummaryBanner(state: PanelViewState, job: JobDetailView): string {
  const fr = job.flowRecoverySummary;
  if (!fr) return "";
  const needsBanner =
    fr.reconcilingCount > 0 ||
    fr.redownloadNeededCount > 0 ||
    fr.confirmedUnsubmittedCount > 0 ||
    !fr.continuationGuard.allowed ||
    fr.regenerationCount > 0;
  if (!needsBanner) return "";

  const tone = fr.reconcilingCount > 0 ? "notice notice-warn" : fr.redownloadNeededCount > 0 ? "notice notice-danger" : "notice";
  const reconcileTarget = fr.items.find((i) => i.canReconcile);
  const redownloadTarget = fr.items.find((i) => i.canRedownloadOnly);
  const retryTarget = fr.items.find((i) => i.canRetryUnsubmitted);

  return `
    <div class="${tone}" role="status" data-patch-key="flow-recovery-${escapeHtml(job.jobId)}" data-testid="flow-recovery-summary-${escapeHtml(job.jobId)}">
      <div class="row-nowrap">
        <strong>Flow 失联恢复与补下载核对</strong>
        <span class="tag ${fr.reconcilingCount > 0 ? "tag-warn" : "tag-ok"}" data-testid="flow-recovery-regen-${escapeHtml(job.jobId)}">重新生成 ${fr.regenerationCount} 次</span>
      </div>
      <div class="sub-text" data-testid="flow-recovery-counts-${escapeHtml(job.jobId)}">可打开保留 ${fr.preservedOpenableCount}/${fr.totalItems} · 待核对 ${fr.reconcilingCount} · 待补下载 ${fr.redownloadNeededCount} · 暂停/等待 ${fr.pausedOrQueuedCount}</div>
      <div class="sub-text" data-testid="flow-recovery-held-${escapeHtml(job.jobId)}">${escapeHtml(fr.heldReservationDisplay)}</div>
      ${
        fr.possibleChargeWarning
          ? `<div class="sub-text" data-testid="flow-recovery-warning-${escapeHtml(job.jobId)}"><strong>${escapeHtml(fr.possibleChargeWarning)}</strong></div>`
          : ""
      }
      <div class="sub-text" data-testid="flow-recovery-continuation-${escapeHtml(job.jobId)}">续派检查：${escapeHtml(fr.continuationGuard.summary)}</div>
      ${
        state.canCallServerTools && (reconcileTarget || redownloadTarget || retryTarget || state.canOpenLinks)
          ? `<div class="action-row">
              ${
                state.canCallServerTools && reconcileTarget
                  ? `<button type="button" class="btn-solid" data-action="control-reconcile" data-job-id="${escapeHtml(job.jobId)}" data-step-id="${escapeHtml(reconcileTarget.stepId)}" data-control-version="${job.controlVersion}" data-testid="flow-recovery-btn-reconcile-${escapeHtml(job.jobId)}" ${state.busy ? "disabled" : ""}>核对原任务</button>`
                  : ""
              }
              ${
                state.canCallServerTools && redownloadTarget
                  ? `<button type="button" class="btn-solid" data-action="control-redownload-artifact" data-job-id="${escapeHtml(job.jobId)}" data-step-id="${escapeHtml(redownloadTarget.stepId)}" data-control-version="${job.controlVersion}" data-testid="flow-recovery-btn-redownload-${escapeHtml(job.jobId)}" ${state.busy ? "disabled" : ""}>${redownloadTarget.itemKind === "video" ? "补下载原视频（不重生成）" : "补下载原图（不重生成）"}</button>`
                  : ""
              }
              ${
                state.canCallServerTools && retryTarget && !fr.blindRetryBlocked
                  ? `<button type="button" class="btn-outline" data-action="control-retry-unsubmitted" data-job-id="${escapeHtml(job.jobId)}" data-step-id="${escapeHtml(retryTarget.stepId)}" data-testid="flow-recovery-btn-retry-${escapeHtml(job.jobId)}" ${state.busy ? "disabled" : ""}>重试未提交项</button>`
                  : ""
              }
              ${
                state.canOpenLinks && fr.reconcilingCount > 0
                  ? `<button type="button" class="btn-outline" data-action="open-link" data-url="${escapeHtml(fr.officialVerifyUrl)}" data-testid="flow-recovery-btn-official-${escapeHtml(job.jobId)}">打开官网核对</button>`
                  : ""
              }
            </div>`
          : ""
      }
    </div>
  `;
}

function renderJobCard(state: PanelViewState, job: JobDetailView, allShares: readonly AgentShareBundleView[] = []): string {
  const statusTagClass =
    job.status === "completed"
      ? "tag tag-ok"
      : job.status === "blocked" || job.status === "failed"
        ? "tag tag-danger"
        : job.status === "reconciling" || job.status === "waiting_handoff" || job.status === "paused"
          ? "tag tag-warn"
          : "tag";

  const ledgerExpanded = state.expandedJobId === job.jobId;
  const logsExpanded = state.expandedLogsJobId === job.jobId;

  const actionButtons: string[] = [];
  if (state.canCallServerTools) {
    if (job.status === "running" || job.status === "queued") {
      actionButtons.push(
        `<button type="button" class="btn-outline" data-action="pause-job" data-project-id="${escapeHtml(job.projectId)}" data-job-id="${escapeHtml(job.jobId)}" data-control-version="${job.controlVersion}" data-testid="btn-pause-job-${escapeHtml(job.jobId)}" ${state.busy ? "disabled" : ""}>暂停后续提交</button>`,
      );
    }
    if (job.status === "paused") {
      actionButtons.push(
        `<button type="button" class="btn-solid" data-action="resume-job" data-project-id="${escapeHtml(job.projectId)}" data-job-id="${escapeHtml(job.jobId)}" data-control-version="${job.controlVersion}" data-testid="btn-resume-job-${escapeHtml(job.jobId)}" ${state.busy ? "disabled" : ""}>恢复任务</button>`,
      );
    }
    if (job.status === "running" || job.status === "paused" || job.status === "queued") {
      actionButtons.push(
        `<button type="button" class="btn-danger" data-action="cancel-job" data-project-id="${escapeHtml(job.projectId)}" data-job-id="${escapeHtml(job.jobId)}" data-control-version="${job.controlVersion}" data-testid="btn-cancel-job-${escapeHtml(job.jobId)}" ${state.busy ? "disabled" : ""}>取消任务</button>`,
      );
    }
    if (job.status === "reconciling") {
      actionButtons.push(
        `<button type="button" class="btn-solid" data-action="control-reconcile" data-project-id="${escapeHtml(job.projectId)}" data-job-id="${escapeHtml(job.jobId)}" data-testid="btn-reconcile-job-${escapeHtml(job.jobId)}" ${state.busy ? "disabled" : ""}>核对原任务</button>`,
      );
    }
  }

  const waitingHandoffs = job.waitingHandoffSteps ?? [];
  const handoffsHtml = waitingHandoffs.map((h) => renderHandoffPanel(state, h)).join("");

  const runtimesHtml = job.runtimes.map((rt) => renderRuntimeBox(state, job, rt)).join("");
  const unverifiedReleaseHtml = job.steps
    .map((s) => s.colabShortJob?.releaseEvidence ?? s.colabLongJob?.releaseEvidence ?? null)
    .filter((ev): ev is ColabReleaseEvidenceView => Boolean(ev && !ev.verified))
    .map((ev) => renderReleaseEvidence(ev))
    .join("");

  const stepsHtml = job.steps
    .map((s) => {
      const canRetry = state.canCallServerTools && Boolean(s.canSafeRetry);
      const canRedownload = state.canCallServerTools && Boolean(s.needsArtifactRedownload);
      const canReconcile = state.canCallServerTools && s.status === "reconciling";
      const phaseBadgeClass =
        s.submissionPhase === "outcome_unknown"
          ? "tag tag-danger"
          : s.submissionPhase === "pending_settlement" || s.submissionPhase === "accepted"
            ? "tag tag-warn"
            : s.submissionPhase === "saved"
              ? "tag tag-ok"
              : "tag";
      const resourceBadgeClass =
        s.resourceState === "release_pending"
          ? "tag tag-danger"
          : s.resourceState === "active"
            ? "tag tag-warn"
            : "tag tag-ok";
      return `
        <li class="flat-item flat-item-subtle">
          <div class="row-nowrap" style="flex-wrap:wrap;gap:6px;">
            <span><strong>${escapeHtml(s.title)}</strong> <span class="sub-text">· ${escapeHtml(s.platform)}</span></span>
            <span class="tag">${escapeHtml(s.statusLabel)}</span>
          </div>
          ${
            s.submissionPhaseLabel || (s.resourceState && s.resourceState !== "none")
              ? `<div class="inline-group" style="flex-wrap:wrap;gap:4px;margin-top:4px;" data-testid="step-lifecycle-${escapeHtml(s.stepId)}">
                  ${s.submissionPhaseLabel ? `<span class="${phaseBadgeClass}" data-testid="step-phase-${escapeHtml(s.stepId)}" data-submission-phase="${escapeHtml(s.submissionPhase ?? "")}">${escapeHtml(s.submissionPhaseLabel)}</span>` : ""}
                  ${s.resourceState && s.resourceState !== "none" && s.resourceStateLabel ? `<span class="${resourceBadgeClass}" data-testid="step-resource-state-${escapeHtml(s.stepId)}" data-resource-state="${escapeHtml(s.resourceState)}">${escapeHtml(s.resourceStateLabel)}</span>` : ""}
                  ${s.cancelDoesNotImplyRefund ? `<span class="tag" data-testid="step-cancel-no-refund-${escapeHtml(s.stepId)}">取消不代表退款</span>` : ""}
                  ${s.fetchOnlyZeroRegeneration ? `<span class="tag" data-testid="step-fetch-only-${escapeHtml(s.stepId)}">仅补取不重生成</span>` : ""}
                </div>`
              : ""
          }
          ${
            s.executionChannelInfo
              ? `<div class="sub-text" data-testid="step-channel-${escapeHtml(s.stepId)}">${escapeHtml(s.executionChannelInfo.channelLabel)} · ${s.executionChannelInfo.possibleCharge ? "可能扣用" : "零真实扣用"}</div>`
              : ""
          }
          ${
            s.settlementSource
              ? `<div class="sub-text" data-testid="job-settlement-source-${escapeHtml(s.settlementSource)}">结算来源：${escapeHtml(SETTLEMENT_SOURCE_LABELS[s.settlementSource])}</div>`
              : ""
          }
          ${s.blockedReason ? `<div class="sub-text">[${escapeHtml(s.blockedCode ?? "BLOCKED")}] ${escapeHtml(s.blockedReason)}</div>` : ""}
          ${s.officialVerifyUrl && s.status === "reconciling" ? `<div class="sub-text mono-text">${escapeHtml(s.officialVerifyUrl)}</div>` : ""}
          ${
            s.colabShortJob
              ? `<div class="sub-text">预留 CU：${escapeHtml(s.colabShortJob.reservedCuDisplay)}${s.colabShortJob.settledCuDisplay ? ` · 结算 CU：${escapeHtml(s.colabShortJob.settledCuDisplay)}` : ""}</div>
                 <div class="inline-group">${s.colabShortJob.phases.map((p) => `<span class="tag" data-phase="${escapeHtml(p.phase)}" data-phase-status="${escapeHtml(p.status)}">${escapeHtml(p.phaseLabel)}</span>`).join("")}</div>
                 ${s.colabShortJob.releaseEvidence ? renderReleaseEvidence(s.colabShortJob.releaseEvidence) : ""}`
              : ""
          }
          ${s.colabLongJob ? renderLongJobBox(s.colabLongJob) : ""}
          ${
            canReconcile || canRetry || canRedownload || (state.canOpenLinks && s.officialVerifyUrl && s.status === "reconciling")
              ? `<div class="action-row">
                  ${canReconcile ? `<button type="button" class="btn-solid" data-action="control-reconcile" data-job-id="${escapeHtml(job.jobId)}" data-step-id="${escapeHtml(s.stepId)}" data-testid="btn-reconcile-${escapeHtml(s.stepId)}" ${state.busy ? "disabled" : ""}>核对原任务</button>` : ""}
                  ${state.canOpenLinks && s.officialVerifyUrl && s.status === "reconciling" ? `<button type="button" class="btn-outline" data-action="open-link" data-url="${escapeHtml(s.officialVerifyUrl)}" data-testid="btn-official-verify-${escapeHtml(s.stepId)}">打开官网核对</button>` : ""}
                  ${canRetry ? `<button type="button" class="btn-outline" data-action="control-retry-unsubmitted" data-job-id="${escapeHtml(job.jobId)}" data-step-id="${escapeHtml(s.stepId)}" data-testid="btn-retry-unsubmitted-${escapeHtml(s.stepId)}" ${state.busy ? "disabled" : ""}>重试未提交项</button>` : ""}
                  ${canRedownload ? `<button type="button" class="btn-outline" data-action="control-redownload-artifact" data-job-id="${escapeHtml(job.jobId)}" data-step-id="${escapeHtml(s.stepId)}" data-testid="btn-redownload-step-${escapeHtml(s.stepId)}" ${state.busy ? "disabled" : ""}>补下载原产物</button>` : ""}
                </div>`
              : ""
          }
        </li>
      `;
    })
    .join("");

  const pipelineHtml = job.workflowContext
    ? `
      <div class="pipeline-strip" data-testid="workflow-pipeline-bar-${escapeHtml(job.jobId)}">
        <div class="pipeline-step"><span>分析</span><strong>${job.workflowContext.analysisImported ? (job.workflowContext.analysisExecutionOrigin === "automated" ? "已自动" : "已导入") : "待处理"}</strong></div>
        <div class="pipeline-step"><span>参考图</span><strong>${job.workflowContext.verifiedUniqueReferenceImages}/${job.workflowContext.requiredReferenceImages}</strong></div>
        <div class="pipeline-step"><span>Colab</span><strong>${escapeHtml(job.workflowContext.colabGateStatusLabel)}</strong></div>
      </div>
      ${
        job.workflowContext.downgradedToManagementEdition
          ? `<div class="notice notice-warn" data-testid="workflow-downgrade-notice-${escapeHtml(job.jobId)}">已降级为管理版三平台工作流：${escapeHtml(
              job.workflowContext.downgradeReason ?? "付费回退 0，已保留人工接手路径。",
            )}</div>`
          : ""
      }
    `
    : "";

  const deliveryHtml = job.deliveryManifest
    ? (() => {
        const dm = job.deliveryManifest;
        // V26 (#46): Additive honest 4-tier cross-platform delivery summary
        const cp = dm.crossPlatformVerification;
        const originsHtml =
          dm.executionOriginsPresent && dm.executionOriginsPresent.length > 0
            ? `<div class="v26-chip-row" data-testid="delivery-origins-${escapeHtml(job.jobId)}">${dm.executionOriginsPresent
                .map(
                  (origin) =>
                    `<span class="tag">${escapeHtml(CROSS_PLATFORM_ORIGIN_LABELS[origin] ?? origin)}</span>`,
                )
                .join("")}</div>`
            : "";
        const selectiveHtml = dm.selectiveHandoffEvidence
          ? `<div class="sub-text" data-testid="delivery-selective-handoff-${escapeHtml(job.jobId)}">受限选图交接 ${escapeHtml(dm.selectiveHandoffEvidence.shareRef)}：仅交接 ${dm.selectiveHandoffEvidence.transferredArtifactIds.length}/${dm.selectiveHandoffEvidence.totalAvailableArtifacts} 项 · 未选暴露 ${dm.selectiveHandoffEvidence.unselectedExposedCount} · 不隐含新消费授权</div>`
          : "";
        const reuseHtml = dm.runtimeReuseEvidence
          ? `<div class="sub-text" data-testid="delivery-runtime-reuse-${escapeHtml(job.jobId)}">${escapeHtml(dm.runtimeReuseEvidence.summary)}</div>`
          : "";
        const tierMatrixHtml = cp
          ? `
            <div class="v26-tier-box" data-testid="delivery-verification-tiers-${escapeHtml(job.jobId)}">
              <div class="row-nowrap">
                <span class="sub-text"><strong>四级验证分级</strong></span>
                <span class="tag ${cp.activeTier === "real_three_platform_autonomous" || cp.activeTier === "real_single_platform" ? "tag-ok" : "tag-warn"}" data-testid="delivery-active-tier-${escapeHtml(job.jobId)}">${escapeHtml(cp.activeTierLabel)}</span>
              </div>
              <ul class="v26-tier-list">
                ${cp.tiers
                  .map(
                    (t) =>
                      `<li class="v26-tier-item" data-testid="delivery-tier-${escapeHtml(job.jobId)}-${escapeHtml(t.tier)}">
                        <span>${escapeHtml(t.label)}</span>
                        <span class="tag ${t.status === "passed" ? "tag-ok" : t.status === "not_run" ? "tag-warn" : ""}">${t.status === "passed" ? "通过" : t.status === "not_run" ? "NOT_RUN" : "未触发"}</span>
                      </li>`,
                  )
                  .join("")}
              </ul>
            </div>
          `
          : "";
        const interventionsHtml =
          dm.humanInterventions && dm.humanInterventions.length > 0
            ? `
              <details class="flat-details" data-testid="delivery-interventions-${escapeHtml(job.jobId)}">
                <summary><span>人工介入与关键事件（${dm.humanInterventions.length}）</span></summary>
                <ul class="flat-list">
                  ${dm.humanInterventions
                    .slice(0, 10)
                    .map(
                      (item) =>
                        `<li class="sub-text">[${escapeHtml(CROSS_PLATFORM_ORIGIN_LABELS[item.origin] ?? item.origin)} / ${escapeHtml(item.category)}] ${escapeHtml(item.summary)}</li>`,
                    )
                    .join("")}
                </ul>
              </details>
            `
            : "";

        return `
      <div class="flat-item flat-item-subtle" data-testid="delivery-manifest-card-${escapeHtml(job.jobId)}">
        <div class="row-nowrap">
          <strong>交付清单</strong>
          <span class="tag tag-ok">${escapeHtml(dm.trialConclusion.label)}</span>
        </div>
        <div class="sub-text">${dm.resourceReleaseEvidence.allOwnedRuntimesReleasedVerified ? "后端已核实释放 · " : ""}${escapeHtml(dm.resourceReleaseEvidence.summary)}</div>
        <div class="sub-text" data-testid="delivery-step-breakdown-${escapeHtml(job.jobId)}">产物 ${dm.artifacts.length} 项 · 人工 ${dm.stepExecutionBreakdown.manualStepsCount} 步 · 自动 ${dm.stepExecutionBreakdown.automatedStepsCount} 步</div>
        ${originsHtml}
        ${selectiveHtml}
        ${reuseHtml}
        ${tierMatrixHtml}
        ${interventionsHtml}
        <div class="sub-text" data-testid="delivery-autonomy-verdict-${escapeHtml(job.jobId)}">
          ${escapeHtml(dm.autonomyVerdict.controlledAutomatedStatusLabel)} · ${escapeHtml(dm.autonomyVerdict.dualLayerSummaryBanner)}
          ${dm.autonomyVerdict.realAutonomyBlockers.length > 0 ? ` · 缺口：${escapeHtml(dm.autonomyVerdict.realAutonomyBlockers.join("、"))}` : ""}
        </div>
      </div>
    `;
      })()
    : "";

  const ledgerHtml = ledgerExpanded
    ? `
      <ul class="flat-list" data-testid="job-ledger-${escapeHtml(job.jobId)}">
        ${
          job.ledgerEntries.length > 0
            ? job.ledgerEntries
                .map(
                  (entry) => `
                <li class="flat-item flat-item-subtle">
                  <div class="row-nowrap">
                    <span>${escapeHtml(LEDGER_TYPE_LABELS[entry.entryType])} · ${escapeHtml(entry.unitLabel)}</span>
                    <strong>${escapeHtml(entry.amountDisplay)}</strong>
                  </div>
                  <div class="sub-text">${escapeHtml(LEDGER_BASIS_LABELS[entry.basis])}${entry.note ? ` · ${escapeHtml(entry.note)}` : ""}</div>
                </li>
              `,
                )
                .join("")
            : `<li class="sub-text">暂无账本流水。</li>`
        }
      </ul>
    `
    : "";

  const logsHtml = logsExpanded
    ? `
      <ul class="flat-list" data-testid="job-logs-${escapeHtml(job.jobId)}">
        ${
          job.logs.length > 0
            ? job.logs
                .slice(-20)
                .map(
                  (log) => `
                <li class="flat-item flat-item-subtle">
                  <div class="sub-text">[${escapeHtml(LOG_CATEGORY_LABELS[log.category])}] ${escapeHtml(formatShortTimeWithSeconds(log.createdAt))} — ${escapeHtml(log.message)}</div>
                </li>
              `,
                )
                .join("")
            : `<li class="sub-text">暂无日志记录。</li>`
        }
      </ul>
    `
    : "";

  const triggerSrc = job.triggerSource ?? "agent";
  const triggerSrcLabel = job.triggerSourceLabel ?? JOB_TRIGGER_SOURCE_LABELS[triggerSrc];
  const scopeMode =
    job.scopeMode ?? (job.projectId === "proj_000000000000" ? "global" : "legacy_project");
  const scopeModeLabel = job.scopeModeLabel ?? HUB_SCOPE_MODE_LABELS[scopeMode];
  const jobPlatforms = job.platforms ?? Array.from(new Set(job.steps.map((s) => s.platform)));
  const platformChipsHtml =
    jobPlatforms.length > 0
      ? `<div class="platform-chips" data-testid="job-platforms-${escapeHtml(job.jobId)}">${jobPlatforms
          .map((p) => `<span class="tag">${escapeHtml(PLATFORM_CHIP_LABELS[p] ?? p)}</span>`)
          .join("")}</div>`
      : "";
  const usageSummaryHtml =
    job.usageSummary && job.usageSummary.length > 0
      ? `<div class="usage-summary-strip" data-testid="job-usage-${escapeHtml(job.jobId)}">${job.usageSummary
          .map(
            (u) =>
              `<div class="usage-summary-item"><span class="sub-text">${escapeHtml(u.unitLabel)}</span><strong>预留 ${escapeHtml(u.reservedDisplay)} · 结算 ${escapeHtml(u.settledDisplay)}${u.releasedMinor > 0 ? ` · 退回 ${escapeHtml(u.releasedDisplay)}` : ""}${u.outstandingMinor > 0 ? ` · 待核 ${escapeHtml(u.outstandingDisplay)}` : ""}</strong></div>`,
          )
          .join("")}</div>`
      : "";
  const ongoingWarningText =
    job.ongoingChargeWarning && job.ongoingChargeWarning !== job.inFlightWarning
      ? job.ongoingChargeWarning
      : null;
  const preservedCount = job.preservedArtifactsCount ?? job.artifacts.length;

  // V05 (#25): Per-task workspace binding disclosure & artifact one-time copy / save-as actions
  const bindingHtml = job.taskWorkspaceBinding
    ? `
      <div class="notice" data-testid="job-workspace-binding-${escapeHtml(job.jobId)}">
        <strong>单任务工作区关联 · ${escapeHtml(job.taskWorkspaceBinding.workspaceAlias)} (#${escapeHtml(job.taskWorkspaceBinding.workspaceFingerprint.slice(0, 8))})</strong>
        <div class="sub-text">输入范围：${job.taskWorkspaceBinding.allowedInputs.length} 项 · 账号：${escapeHtml(job.taskWorkspaceBinding.targetAccountAlias ?? "未指定")} · 平台：${escapeHtml(job.taskWorkspaceBinding.targetPlatform ?? "未指定")} · 输出：${escapeHtml(job.taskWorkspaceBinding.outputSubdir)}${job.taskWorkspaceBinding.status === "revoked" ? " · 已撤销" : ""}</div>
      </div>
    `
    : "";

  // V08 (#28): Selective artifact/message handoff state for this job
  const selectedShareIds = state.agentShareSelectedByJob[job.jobId] ?? [];
  const selectedShareSet = new Set(selectedShareIds);
  const selectedArtifactsForPreview = job.artifacts.filter((a) => selectedShareSet.has(a.artifactId));
  const sharePreviewOpen = state.agentShareOpenJobId === job.jobId;
  const jobShares = allShares.filter((s) => s.sourceJobId === job.jobId);

  const sharePreviewHtml = sharePreviewOpen
    ? `
      <div class="notice" data-patch-key="agent-share-preview-${escapeHtml(job.jobId)}" data-testid="agent-share-preview-${escapeHtml(job.jobId)}">
        <div class="row-nowrap">
          <strong>确认仅共享所选对象给 Agent</strong>
          <span class="tag">${selectedArtifactsForPreview.length} 项</span>
        </div>
        <div class="sub-text">接收目标：当前对话 Agent（受限只读引用）</div>
        <div class="sub-text" data-testid="agent-share-boundary-${escapeHtml(job.jobId)}">授权边界：${escapeHtml(AGENT_SHARE_AUTH_BOUNDARY_NOTICE)}（不隐含新消费授权）</div>
        ${
          selectedArtifactsForPreview.length > 0
            ? `<ul class="flat-list" data-testid="agent-share-preview-items-${escapeHtml(job.jobId)}">
                ${selectedArtifactsForPreview
                  .map(
                    (a) =>
                      `<li class="sub-text" data-testid="agent-share-preview-item-${escapeHtml(a.artifactId)}">[文件] ${escapeHtml(a.title)} · ${escapeHtml(a.sha256.slice(0, 12))}</li>`,
                  )
                  .join("")}
              </ul>`
            : `<div class="sub-text">尚未勾选任何产物，请先在上方列表中勾选要共享的文件。</div>`
        }
        <div class="field-stack">
          <label class="field-label" for="agent-share-purpose-${escapeHtml(job.jobId)}">用途说明</label>
          <input
            type="text"
            id="agent-share-purpose-${escapeHtml(job.jobId)}"
            class="field-input"
            data-agent-share-purpose="${escapeHtml(job.jobId)}"
            data-testid="agent-share-purpose-${escapeHtml(job.jobId)}"
            value="${escapeHtml(state.agentSharePurposeDraft)}"
            placeholder="例如：仅分析选中的 2 张参考图"
            maxlength="200"
          />
        </div>
        ${state.agentShareError ? `<div class="notice notice-danger" role="alert" data-testid="agent-share-error-${escapeHtml(job.jobId)}">${escapeHtml(state.agentShareError)}</div>` : ""}
        <div class="action-row">
          <button
            type="button"
            class="btn-solid"
            data-action="create-agent-share"
            data-job-id="${escapeHtml(job.jobId)}"
            data-testid="btn-confirm-agent-share-${escapeHtml(job.jobId)}"
            ${selectedArtifactsForPreview.length === 0 || state.busy ? "disabled" : ""}
          >确认生成交接</button>
          <button type="button" class="btn-outline" data-action="close-agent-share">取消</button>
        </div>
      </div>
    `
    : "";

  const jobSharesHtml =
    jobShares.length > 0
      ? `
        <div class="section-group" data-testid="job-agent-shares-${escapeHtml(job.jobId)}">
          <div class="sub-text"><strong>已创建的受限交接（${jobShares.length}）</strong></div>
          <ul class="flat-list">
            ${jobShares.map((s) => renderAgentShareBundleItem(state, s)).join("")}
          </ul>
        </div>
      `
      : "";

  const artifactsHtml =
    job.artifacts.length > 0
      ? `
        <div class="section-group" data-testid="job-artifacts-${escapeHtml(job.jobId)}">
          <div class="row-nowrap">
            <div class="sub-text"><strong>已保存产物（${job.artifacts.length}）</strong> · 单次复制或另存保留原件且不改全局默认位置</div>
            ${
              state.canCallServerTools
                ? `<button type="button" class="btn-outline" data-action="open-agent-share" data-job-id="${escapeHtml(job.jobId)}" data-testid="btn-open-agent-share-${escapeHtml(job.jobId)}" ${state.busy ? "disabled" : ""}>交给 Agent${selectedArtifactsForPreview.length > 0 ? `（${selectedArtifactsForPreview.length}）` : ""}</button>`
                : ""
            }
          </div>
          ${
            state.canCallServerTools
              ? `<input type="text" class="field-input" data-artifact-copy-target="true" data-testid="artifact-copy-target-${escapeHtml(job.jobId)}" value="${escapeHtml(state.artifactCopyTargetDraft)}" placeholder="目标目录路径（留空复制至已绑定/检测工作区）" maxlength="512" />`
              : ""
          }
          <ul class="flat-list">
            ${job.artifacts
              .slice(0, 10)
              .map((art) => {
                const fb = state.artifactCopyFeedback[art.artifactId];
                const isSelected = selectedShareSet.has(art.artifactId);
                return `
                  <li class="flat-item flat-item-subtle" data-testid="job-artifact-${escapeHtml(art.artifactId)}">
                    <div class="row-nowrap">
                      <label class="check-label">
                        ${
                          state.canCallServerTools
                            ? `<input type="checkbox" data-action="toggle-share-artifact" data-job-id="${escapeHtml(job.jobId)}" data-artifact-id="${escapeHtml(art.artifactId)}" data-testid="chk-share-artifact-${escapeHtml(art.artifactId)}" ${isSelected ? "checked" : ""} />`
                            : ""
                        }
                        <strong>${escapeHtml(art.title)}</strong>
                      </label>
                      <span class="sub-text">${formatBytes(art.sizeBytes)}</span>
                    </div>
                    <div class="sub-text mono-text">${escapeHtml(art.relativePath)} · ${escapeHtml(art.sha256.slice(0, 12))}</div>
                    ${
                      state.canCallServerTools
                        ? `<div class="action-row">
                            <button type="button" class="btn-outline" data-action="copy-artifact-workspace" data-job-id="${escapeHtml(job.jobId)}" data-artifact-id="${escapeHtml(art.artifactId)}" data-testid="btn-copy-workspace-${escapeHtml(art.artifactId)}" ${state.busy ? "disabled" : ""}>保存到当前工作区</button>
                            <button type="button" class="btn-outline" data-action="save-artifact-as" data-job-id="${escapeHtml(job.jobId)}" data-artifact-id="${escapeHtml(art.artifactId)}" data-testid="btn-save-as-${escapeHtml(art.artifactId)}" ${state.busy ? "disabled" : ""}>另存副本</button>
                          </div>`
                        : ""
                    }
                    ${
                      fb
                        ? `<div class="notice ${fb.ok ? "notice-ok" : "notice-danger"}" data-testid="artifact-copy-feedback-${escapeHtml(art.artifactId)}">${escapeHtml(fb.text)}</div>`
                        : ""
                    }
                  </li>
                `;
              })
              .join("")}
          </ul>
          ${sharePreviewHtml}
          ${jobSharesHtml}
        </div>
      `
      : jobSharesHtml;

  return `
    <article class="card-section" data-patch-key="job-${escapeHtml(job.jobId)}" data-testid="job-card-${escapeHtml(job.jobId)}">
      <div class="row-nowrap">
        <h3>${escapeHtml(job.goal || job.jobId)}</h3>
        <div class="inline-group">
          <span class="tag" data-testid="job-source-${escapeHtml(job.jobId)}">${escapeHtml(triggerSrcLabel)}</span>
          <span class="tag" data-testid="job-scope-${escapeHtml(job.jobId)}">${escapeHtml(scopeModeLabel)}</span>
          <span class="tag" data-testid="job-mode-${escapeHtml(job.jobId)}">${escapeHtml(JOB_EXECUTION_MODE_LABELS[job.safetyAudit.executionMode] ?? job.safetyAudit.executionMode)}</span>
          <span class="${statusTagClass}" data-testid="job-status-${escapeHtml(job.jobId)}">${escapeHtml(job.statusLabel)}</span>
        </div>
      </div>
      ${platformChipsHtml}
      <div class="sub-text">进度 ${job.completedSteps}/${job.totalSteps} · ${job.safetyAudit.executionMode === "simulated" ? "模拟产物清单" : "产物清单"}（${preservedCount}） · 真实外部调用 ${job.safetyAudit.externalRealCalls} · ${escapeHtml(formatShortTimeWithSeconds(job.updatedAt))}</div>
      ${usageSummaryHtml}
      ${job.blockedReason ? `<div class="notice notice-warn" role="status" data-testid="job-blocked-reason">[${escapeHtml(job.blockedCode ?? job.statusLabel)}] ${escapeHtml(job.blockedReason)}</div>` : ""}
      ${job.inFlightWarning ? `<div class="notice notice-warn" role="status" data-testid="job-inflight-warning">${escapeHtml(job.inFlightWarning)}</div>` : ""}
      ${ongoingWarningText ? `<div class="notice notice-warn" role="status" data-testid="job-ongoing-warning-${escapeHtml(job.jobId)}">${escapeHtml(ongoingWarningText)}</div>` : ""}
      ${
        job.status === "cancelled" && preservedCount > 0
          ? `<div class="sub-text" data-testid="job-preserved-artifacts-${escapeHtml(job.jobId)}">已保留完成步骤的 ${preservedCount} 项产物。</div>`
          : ""
      }
      ${job.nextAction ? `<div class="sub-text" data-testid="job-next-action-${escapeHtml(job.jobId)}">下一步：${escapeHtml(job.nextAction)}</div>` : ""}
      ${bindingHtml}
      ${pipelineHtml}
      ${handoffsHtml}
      ${renderFlowRecoverySummaryBanner(state, job)}
      ${renderJobFlowImages(state, job.flowImageItems)}
      ${renderJobFlowVideos(state, job.flowVideoItems)}
      ${unverifiedReleaseHtml}
      ${runtimesHtml}
      ${artifactsHtml}
      ${deliveryHtml}
      ${actionButtons.length > 0 ? `<div class="action-row">${actionButtons.join("")}</div>` : ""}
      <details class="flat-details" data-patch-key="steps-${escapeHtml(job.jobId)}">
        <summary><span>步骤明细（${job.steps.length}）</span></summary>
        <ul class="flat-list">${stepsHtml}</ul>
      </details>
      <div class="action-row">
        <button type="button" class="btn-link" data-action="toggle-job-ledger" data-job-id="${escapeHtml(job.jobId)}" data-testid="btn-toggle-ledger-${escapeHtml(job.jobId)}">${ledgerExpanded ? "收起用量流水" : "查看用量流水"}</button>
        <button type="button" class="btn-link" data-action="toggle-job-logs" data-job-id="${escapeHtml(job.jobId)}" data-testid="btn-toggle-logs-${escapeHtml(job.jobId)}">${logsExpanded ? "收起日志" : "查看日志"}</button>
      </div>
      ${ledgerHtml}
      ${logsHtml}
    </article>
  `;
}

export function renderTasksView(state: PanelViewState, snapshot: HubSnapshot): string {
  const projCtrl = snapshot.tasks.projectControl;
  const jobs = snapshot.tasks.recentJobs;
  const filteredJobs = jobs.filter((job) => matchesAllFilters(state, job));
  // V08 (#28): All shares visible in current snapshot & standalone message-only shares
  const allShares = snapshot.agentShares?.bundles ?? [];
  const displayedJobIds = new Set(filteredJobs.map((j) => j.jobId));
  const standaloneShares = allShares.filter(
    (s) => !s.sourceJobId || !displayedJobIds.has(s.sourceJobId),
  );
  const isErrorState = Boolean(state.taskListError) || snapshot.tasks.listState === "error";

  const filters: ReadonlyArray<{ id: TaskFilterId; label: string }> = [
    { id: "all", label: "全部" },
    { id: "active", label: "进行中" },
    { id: "attention", label: "待处理" },
    { id: "completed", label: "已完成" },
  ];

  const sourceOptions: ReadonlyArray<{ id: TaskSourceFilterId; label: string }> = [
    { id: "all", label: "全部来源" },
    { id: "manual", label: "手动" },
    { id: "agent", label: "Agent" },
  ];

  const platformOptions: ReadonlyArray<{ id: TaskPlatformFilterId; label: string }> = [
    { id: "all", label: "全部平台" },
    { id: "colab", label: "Colab" },
    { id: "flow", label: "Flow" },
    { id: "aistudio", label: "AI Studio" },
  ];

  const scopeOptions: ReadonlyArray<{ id: TaskScopeFilterId; label: string }> = [
    { id: "all", label: "全部范围" },
    { id: "global", label: "全局" },
    { id: "workspace_bound", label: "工作区" },
    { id: "legacy_project", label: "旧项目" },
  ];

  const filterBar = `
    <div class="task-filter-bar" data-patch-key="tasks-filter">
      <div class="segment segment-wrap" role="group" aria-label="任务状态筛选">
        ${filters
          .map(
            (f) =>
              `<button type="button" class="segment-btn ${state.taskFilter === f.id ? "on" : ""}" aria-pressed="${state.taskFilter === f.id ? "true" : "false"}" data-action="task-set-filter" data-task-filter="${f.id}">${f.label}</button>`,
          )
          .join("")}
      </div>
      <div class="task-filter-grid">
        <select id="task-filter-source" class="filter-select" aria-label="来源筛选" data-action="task-set-source-filter" data-testid="task-filter-source">
          ${sourceOptions
            .map(
              (o) =>
                `<option value="${o.id}" ${state.taskSourceFilter === o.id ? "selected" : ""}>${o.label}</option>`,
            )
            .join("")}
        </select>
        <select id="task-filter-platform" class="filter-select" aria-label="平台筛选" data-action="task-set-platform-filter" data-testid="task-filter-platform">
          ${platformOptions
            .map(
              (o) =>
                `<option value="${o.id}" ${state.taskPlatformFilter === o.id ? "selected" : ""}>${o.label}</option>`,
            )
            .join("")}
        </select>
        <select id="task-filter-scope" class="filter-select" aria-label="范围筛选" data-action="task-set-scope-filter" data-testid="task-filter-scope">
          ${scopeOptions
            .map(
              (o) =>
                `<option value="${o.id}" ${state.taskScopeFilter === o.id ? "selected" : ""}>${o.label}</option>`,
            )
            .join("")}
        </select>
      </div>
    </div>
  `;

  const dispatchBar = snapshot.activeProject
    ? `
      <div class="row notice" data-patch-key="tasks-dispatch-bar" data-testid="overview-dispatch-control">
        <span class="sub-text" data-testid="overview-dispatch-status">${projCtrl.dispatchPaused ? "已暂停新派发（已在途步骤继续监管）" : "正常派发"}</span>
        ${
          projCtrl.dispatchPaused
            ? `<div class="sub-text" data-testid="overview-pause-notice">已停止新派发；已在途步骤将继续受监管回收与结算。</div>`
            : ""
        }
        ${
          state.canCallServerTools
            ? projCtrl.dispatchPaused
              ? `<button type="button" id="btn-resume-project" data-testid="btn-resume-project" class="btn-solid" data-action="resume-project" data-control-version="${projCtrl.controlVersion}" ${state.busy ? "disabled" : ""}>恢复派发</button>`
              : `<button type="button" id="btn-pause-project" data-testid="btn-pause-project" class="btn-outline" data-action="pause-project" data-control-version="${projCtrl.controlVersion}" ${state.busy ? "disabled" : ""}>暂停新派发</button>`
            : ""
        }
      </div>
    `
    : "";

  const jobsBody = isErrorState
    ? `
      <div class="notice notice-danger" role="alert" data-patch-key="tasks-error" data-testid="tasks-error-state">
        <strong>任务列表加载失败</strong>
        <div class="sub-text">${escapeHtml(state.taskListError || snapshot.error?.message || "无法读取当前任务记录，请稍后重试。")}</div>
        ${
          state.canCallServerTools
            ? `<div class="action-row"><button type="button" class="btn-outline" data-action="task-retry-load" data-testid="btn-retry-tasks">重试刷新</button></div>`
            : ""
        }
      </div>
    `
    : jobs.length === 0
      ? `
        <section class="section-group" data-patch-key="tasks-empty" data-testid="tasks-empty-state">
          <p>暂无任务记录。您可以直接进入任一平台开始，或在对话中交给 Agent。</p>
          <div class="slot-list">
            <button type="button" class="slot-btn" data-action="switch-tab" data-tab="colab">
              ${renderIcon("gpu")}
              <span class="slot-copy"><strong class="slot-title">Colab</strong><span class="slot-desc">查看算力与运行时</span></span>
              ${renderIcon("next", "slot-chevron")}
            </button>
            <button type="button" class="slot-btn" data-action="switch-tab" data-tab="flow">
              ${renderIcon("image")}
              <span class="slot-copy"><strong class="slot-title">Flow</strong><span class="slot-desc">创作图片与视频</span></span>
              ${renderIcon("next", "slot-chevron")}
            </button>
            <button type="button" class="slot-btn" data-action="switch-tab" data-tab="aistudio">
              ${renderIcon("mic")}
              <span class="slot-copy"><strong class="slot-title">AI Studio</strong><span class="slot-desc">搜索模型并准备草稿</span></span>
              ${renderIcon("next", "slot-chevron")}
            </button>
          </div>
        </section>
      `
      : filteredJobs.length === 0
        ? `
          <div class="notice" data-patch-key="tasks-no-matches" data-testid="tasks-no-matches">
            <div class="row">
              <span>当前筛选条件下无匹配任务</span>
              ${
                hasActiveFilters(state)
                  ? `<button type="button" class="btn-outline" data-action="task-reset-filters" data-testid="btn-reset-task-filters">重置筛选</button>`
                  : ""
              }
            </div>
          </div>
        `
        : `<div class="section-group" data-testid="job-list">${filteredJobs.map((j) => renderJobCard(state, j, allShares)).join("")}</div>`;

  function renderScopedTasksSection(
  state: PanelViewState,
  scopedTasks: readonly ScopedTaskSnapshotView[],
): string {
  if (scopedTasks.length === 0) {
    return "";
  }
  const itemsHtml = scopedTasks
    .filter((t) => {
      if (state.taskPlatformFilter !== "all" && t.platform !== state.taskPlatformFilter) {
        return false;
      }
      if (state.taskSourceFilter === "manual" && t.callerRole !== "panel") return false;
      if (state.taskSourceFilter === "agent" && t.callerRole !== "agent") return false;
      if (state.taskFilter === "active") return t.status === "queued" || t.status === "running";
      if (state.taskFilter === "attention") {
        return t.status === "reconciling" || t.status === "failed";
      }
      if (state.taskFilter === "completed") return t.status === "succeeded";
      return true;
    })
    .map((t) => {
      const badgeCls =
        t.status === "succeeded"
          ? "tag tag-ok"
          : t.status === "reconciling"
            ? "tag tag-warn"
            : t.status === "failed"
              ? "tag tag-danger"
              : t.status === "running" || t.status === "queued"
                ? "tag tag-ok"
                : "tag";
      const checking = t.channel === "aistudio_builtin_check";
      const canStop = t.status === "queued" || t.status === "running" || (checking && t.status === "reconciling");
      const canReconcile = !checking && t.status === "reconciling";
      return `
        <li class="flat-item" data-testid="scoped-task-item-${escapeHtml(t.taskId)}" data-task-status="${escapeHtml(t.status)}">
          <div class="row-nowrap">
            <span class="inline-group">
              <span class="tag">${escapeHtml(PLATFORM_CHIP_LABELS[t.platform] ?? t.platform)}</span>
              <strong>${escapeHtml(t.toolId)} · ${escapeHtml(t.modelId)}</strong>
            </span>
            <span class="${badgeCls}" data-testid="scoped-task-status-${escapeHtml(t.taskId)}">${escapeHtml(t.statusLabel)}</span>
          </div>
          <div class="sub-text">任务编号：<code>${escapeHtml(t.taskId)}</code> · 草稿版本 v${t.draftVersion} · 轮次 #${t.attemptSeq}${t.reservedMinor > 0 || t.settledMinor > 0 ? ` · 预留 ${t.reservedMinor} / 结算 ${t.settledMinor}` : ""}</div>
          ${checking && t.resultText ? `<div class="sub-text">${escapeHtml(t.resultText)}</div>` : ""}
          ${t.promptText ? `<div class="sub-text">${escapeHtml(t.promptText.slice(0, 140))}</div>` : ""}
          ${t.errorMessage ? `<div class="sub-text" style="color:var(--warn, #b45309)">${escapeHtml(t.errorMessage)}</div>` : ""}
          ${
            state.canCallServerTools && (canStop || canReconcile)
              ? `<div class="action-row">
                  ${
                    canStop
                      ? `<button type="button" class="btn-outline" data-action="scoped-task-stop" data-task-id="${escapeHtml(t.taskId)}" data-testid="btn-scoped-task-stop-${escapeHtml(t.taskId)}" ${state.busy ? "disabled" : ""}>停止任务</button>`
                      : ""
                  }
                  ${
                    canReconcile
                      ? `<button type="button" class="btn-solid" data-action="scoped-task-reconcile" data-task-id="${escapeHtml(t.taskId)}" data-testid="btn-scoped-task-reconcile-${escapeHtml(t.taskId)}" ${state.busy ? "disabled" : ""}>确认未提交并退回预留</button>`
                      : ""
                  }
                </div>`
              : ""
          }
        </li>
      `;
    })
    .join("");

  if (!itemsHtml) {
    return "";
  }
  return `
    <section class="card-section" data-patch-key="scoped-tasks-section" data-testid="scoped-tasks-section">
      <div class="row-nowrap">
        <strong>当前范围任务与草稿（${scopedTasks.length}）</strong>
        <span class="sub-text">右栏与 Agent 共享账本</span>
      </div>
      <ul class="flat-list" data-testid="scoped-tasks-list">${itemsHtml}</ul>
    </section>
  `;
}

// V08 (#28): Show standalone (e.g. single message) shares so users can copy/reclaim them
  const standaloneSharesHtml =
    standaloneShares.length > 0
      ? `
        <section class="card-section" data-patch-key="standalone-agent-shares" data-testid="standalone-agent-shares">
          <div class="row-nowrap">
            <strong>其他受限交接（${standaloneShares.length}）</strong>
            <span class="sub-text">仅含所选对象 · 不隐含新消费授权</span>
          </div>
          <ul class="flat-list">
            ${standaloneShares.map((s) => renderAgentShareBundleItem(state, s)).join("")}
          </ul>
        </section>
      `
      : "";

  const eventsHtml =
    snapshot.tasks.recentEvents.length > 0
      ? `
        <details class="flat-details" data-patch-key="tasks-events" data-testid="project-events">
          <summary><span>最近活动（${snapshot.tasks.recentEvents.length}）</span></summary>
          <ul class="flat-list">
            ${snapshot.tasks.recentEvents
              .slice(0, 10)
              .map(
                (evt) => `
                <li class="flat-item flat-item-subtle">
                  <div class="sub-text">${escapeHtml(formatShortTimeWithSeconds(evt.createdAt))} · ${escapeHtml(evt.summary)}</div>
                </li>
              `,
              )
              .join("")}
          </ul>
        </details>
      `
      : "";

  return `
    <div id="panel-tasks" role="tabpanel" aria-label="任务中心" class="view-grid view-inner-constrained" data-patch-key="panel-tasks" data-testid="panel-tasks">
      <button type="button" class="btn-back" data-action="return-main-tab" id="btn-tasks-back">
        ${renderIcon("back")}<span>返回</span>
      </button>
      <div class="row-nowrap">
        <h2>任务中心</h2>
        <div class="inline-group">
          <span class="sub-text">完成 <span data-testid="tasks-completed-count">${snapshot.tasks.completedCount}</span></span>
          <span class="sub-text">拦截 <span data-testid="tasks-blocked-count">${snapshot.tasks.blockedCount}</span></span>
          <span class="sub-text">待对账 <span data-testid="tasks-reconciling-count">${snapshot.tasks.reconcilingCount}</span></span>
          <button type="button" class="btn-link" data-action="open-settings-section" data-section="maintenance">清理历史</button>
        </div>
      </div>
      ${dispatchBar}
      ${jobs.length > 0 || (snapshot.scopedTasks?.length ?? 0) > 0 ? filterBar : ""}
      ${state.agentShareFeedback ? `<div class="notice notice-ok" role="status" data-testid="agent-share-feedback">${escapeHtml(state.agentShareFeedback)}</div>` : ""}
      ${renderScopedTasksSection(state, snapshot.scopedTasks ?? [])}
      ${jobs.length === 0 && (snapshot.scopedTasks?.length ?? 0) > 0 ? "" : jobsBody}
      ${standaloneSharesHtml}
      ${eventsHtml}
    </div>
  `;
}
