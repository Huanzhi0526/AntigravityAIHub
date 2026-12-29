import {
  FLOW_CREDIT_POOL_LABELS,
  GLOBAL_TOOLBOX_PROJECT_ID,
  JOB_EXECUTION_MODE_LABELS,
  METRIC_FRESHNESS_LABELS,
  METRIC_SOURCE_LABELS,
  PROJECT_SCOPE_KIND_LABELS,
  SETTLEMENT_SOURCE_LABELS,
  isGlobalToolboxId,
  type AiStudioAttachmentManifestItem,
  type AiStudioAutomationCapabilitySummary,
  type AiStudioDraftDetail,
  type AiStudioHandoffStepView,
  type AiStudioOverviewDetail,
  type AiStudioStepPermitView,
  type BudgetLedgerBasis,
  type BudgetLedgerEntryType,
  type CleanupExecuteResult,
  type CleanupPreviewResult,
  type ColabLongJobMonitorView,
  type ColabReleaseEvidenceView,
  type ColabShortJobStepSummary,
  type DiagnosticsExportResult,
  type FlowImageItemStatus,
  type FlowImageItemView,
  type FlowVideoItemStatus,
  type FlowVideoItemView,
  type GlobalDraftDetail,
  type HubSnapshot,
  type HubTabId,
  type JobDetailView,
  type JobLogCategory,
  type JobRuntimeView,
  type LifecyclePreflightResult,
  type PlanPreviewResult,
  type PlatformGuardState,
  type PlatformId,
  type PlatformRuntimeSummary,
  type PlatformStatusSummary,
  type PolicyChangeHistoryEntry,
  type PolicyUnitBudgetView,
  type SettlementSource,
  type StepExecutionChannelInfo,
} from "../shared/types.js";

export interface PolicyFormDraft {
  accountAlias: string;
  outputDirScope: string;
  allowColab: boolean;
  allowFlow: boolean;
  allowAiStudio: boolean;
  colabCuAccount: string;
  colabCuProject: string;
  colabCuTask: string;
  colabCuMargin: string;
  colabDurationTask: string;
  colabConcurrency: string;
  colabHwCpu: boolean;
  colabHwT4: boolean;
  colabHwL4: boolean;
  colabWindowsVerified: boolean;
  flowCreditsAccount: string;
  flowCreditsProject: string;
  flowCreditsTask: string;
  flowCreditsMargin: string;
  flowImagesTask: string;
  flowVideosTask: string;
  flowPoolDaily: boolean;
  flowPoolMonthly: boolean;
  aistudioModelId: string;
  aistudioAccountLimit: string;
  aistudioTaskLimit: string;
  reason: string;
}

export interface PanelViewState {
  snapshot: HubSnapshot | null;
  activeTab: HubTabId;
  showProjectSwitcher: boolean;
  showPolicyForm: boolean;
  expandedJobId: string | null;
  expandedLogsJobId: string | null;
  earlyStopTargetRuntimeId: string | null;
  earlyStopAckChecked: boolean;
  busy: boolean;
  liveMessage: string;
  connectionError: string | null;
  canCallServerTools: boolean;
  canOpenLinks: boolean;
  aliasDraft: string;
  policyForm: PolicyFormDraft;
  // AI Studio local draft UI state (strictly reset on project switch)
  loadedProjectId: string | null;
  aiStudioWorkbenchOpen: boolean;
  aiStudioEditorOpen: boolean;
  editingDraftId: string | null;
  activeDraftDetail: AiStudioDraftDetail | null;
  draftTitleInput: string;
  draftModelInput: string;
  draftPromptInput: string;
  draftAttachmentsInput: string;
  aiStudioError: string | null;
  // T13 AI Studio waiting_handoff import UI state (reset on project switch)
  handoffImportDrafts: Record<string, string>;
  handoffImportErrors: Record<string, string>;
  copiedHandoffRef: string | null;
  // T16 diagnostics & safe history cleanup state (strictly reset on project switch)
  diagnosticsExport: DiagnosticsExportResult | null;
  cleanupPreview: CleanupPreviewResult | null;
  lastCleanupResult: CleanupExecuteResult | null;
  lifecyclePreflight: LifecyclePreflightResult | null;
  diagnosticsError: string | null;
  // V01 Global Toolbox draft UI state
  globalDraftFormOpen: boolean;
  globalDraftId: string | null;
  globalDraftTitle: string;
  globalDraftPrompt: string;
  globalDraftPlatform: PlatformId | "general";
  globalDraftShared: boolean;
  globalDraftError: string | null;
}

export const TAB_ORDER: readonly HubTabId[] = ["overview", "tasks", "budget"];

export const TAB_LABELS: Record<HubTabId, string> = {
  overview: "总览",
  tasks: "任务",
  budget: "预算",
};

const PLATFORM_LABELS: Record<PlatformId, string> = {
  colab: "Google Colab",
  flow: "Google Flow",
  aistudio: "Google AI Studio",
};

const CHANGE_KIND_LABELS: Record<PolicyChangeHistoryEntry["changeKind"], string> = {
  proposal_approved: "本人核准生效",
  proposal_rejected: "本人拒绝提案",
  tightened: "立即收紧",
  revoked: "撤销授权",
};

const LEDGER_TYPE_LABELS: Record<BudgetLedgerEntryType, string> = {
  reserve: "预留",
  release: "退回预留",
  settle: "结算扣用",
};

const LOG_CATEGORY_LABELS: Record<JobLogCategory, string> = {
  lifecycle: "周期",
  step: "步骤",
  control: "控制",
  runtime: "实例",
  supervision: "监管",
  handoff: "网页接手",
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

function settlementBadgeClass(source: SettlementSource | undefined): string {
  if (source === "platform_verified") return "badge-ok";
  if (source === "estimated" || source === "unknown") return "badge-warn";
  return "badge-neutral";
}

function executionChannelBadgeClass(info: StepExecutionChannelInfo): string {
  if (info.blockingCode) return "badge-danger";
  if (info.channelKind === "real_exec") return info.possibleCharge ? "badge-danger" : "badge-warn";
  if (info.channelKind === "web_handoff") return "badge-warn";
  if (info.channelKind === "simulated") return "badge-neutral";
  return "badge-ok";
}

function planTruthBadgeClass(plan: PlanPreviewResult): string {
  const truth = plan.executionTruth;
  if (!truth) return "badge-neutral";
  if (truth.overallMode === "blocked") return "badge-danger";
  if (truth.mayIncurRealCharge) return "badge-danger";
  if (truth.overallMode === "mixed" || truth.overallMode === "web_handoff") return "badge-warn";
  if (truth.overallMode === "simulated_only") return "badge-neutral";
  return "badge-ok";
}

function getPlanSubmitButtonLabel(plan: PlanPreviewResult, compact: boolean): string {
  const truth = plan.executionTruth;
  if (!truth || truth.overallMode === "simulated_only") {
    return compact ? "在预算内模拟执行" : "在预算内模拟执行该计划";
  }
  if (truth.overallMode === "real_exec") {
    return truth.mayIncurRealCharge
      ? compact
        ? "提交真实执行（可能扣用）"
        : "提交真实执行计划（可能产生真实扣用）"
      : compact
        ? "提交真实渠道执行"
        : "提交真实渠道执行计划";
  }
  if (truth.overallMode === "mixed") {
    return truth.mayIncurRealCharge
      ? compact
        ? "提交混合计划（含真实扣用）"
        : "提交混合渠道计划（含真实扣用步骤）"
      : compact
        ? "提交混合渠道计划"
        : "提交混合渠道计划";
  }
  if (truth.overallMode === "web_handoff") {
    return compact ? "开始网页人工接手" : "开始网页人工接手流程";
  }
  if (truth.overallMode === "readonly_only") {
    return compact ? "执行只读检查" : "执行只读检查计划";
  }
  if (truth.overallMode === "draft_only") {
    return compact ? "保存草稿计划" : "仅保存本地草稿";
  }
  return compact ? "提交已核验计划" : "提交已核验计划";
}

function getPlanSubmitModeAttr(plan: PlanPreviewResult): string {
  return plan.executionTruth?.overallMode ?? "simulated_only";
}

function renderPlanStepChannelsHtml(plan: PlanPreviewResult): string {
  const stepsWithChannel = plan.steps.filter((s) => s.executionChannelInfo);
  if (stepsWithChannel.length === 0) {
    return "";
  }
  return `
    <ul class="step-list" data-testid="plan-step-channels-${escapeHtml(plan.planId)}">
      ${stepsWithChannel
        .map((step) => {
          const ch = step.executionChannelInfo!;
          return `
            <li class="step-item" data-testid="plan-step-channel-${escapeHtml(plan.planId)}-${escapeHtml(step.stepId)}">
              <div class="card-head">
                <span><strong>${escapeHtml(step.stepId)}</strong> · ${escapeHtml(PLATFORM_LABELS[step.platform])} / ${escapeHtml(step.actionLabel)}</span>
                <div class="badge-group">
                  <span class="badge ${executionChannelBadgeClass(ch)}">${escapeHtml(ch.channelLabel)}</span>
                  <span class="badge ${ch.possibleCharge ? "badge-danger" : "badge-ok"}">${ch.possibleCharge ? "可能真实扣用" : "零真实扣用"}</span>
                </div>
              </div>
              <div class="sub-text">${escapeHtml(ch.chargeSummary)}</div>
            </li>
          `;
        })
        .join("")}
    </ul>
  `;
}

function flowImageStatusBadgeClass(status: FlowImageItemStatus): string {
  if (status === "completed") return "badge-ok";
  if (status === "blocked" || status === "failed" || status === "duplicate_alert" || status === "redownload_needed") {
    return "badge-danger";
  }
  if (status === "reconciling" || status === "generating") return "badge-warn";
  return "badge-neutral";
}

function renderFlowImageItemsSection(
  state: PanelViewState,
  items: readonly FlowImageItemView[] | undefined,
  scope: "overview" | "job",
): string {
  if (!items || items.length === 0) {
    return "";
  }

  const completedCount = items.filter((i) => i.status === "completed").length;
  const rowsHtml = items
    .map((item) => {
      const badgeClass = flowImageStatusBadgeClass(item.status);
      const checkBadges: string[] = [];
      if (item.decodable === true) checkBadges.push("可解码");
      else if (item.decodable === false) checkBadges.push("解码失败");
      if (item.dimensionsOk === true) checkBadges.push(`尺寸 ${item.dimensionsDisplay}`);
      else if (item.dimensionsOk === false) checkBadges.push("尺寸异常");
      if (item.digestOk === true && item.shortSha256) checkBadges.push(`摘要 ${item.shortSha256}`);
      if (item.duplicateDetected) checkBadges.push("完全重复告警");
      else if (item.status === "completed") checkBadges.push("无重复");

      const actions: string[] = [];
      if (state.canCallServerTools && item.status === "reconciling") {
        actions.push(
          `<button
            type="button"
            class="btn-primary"
            data-action="control-reconcile"
            data-job-id="${escapeHtml(item.jobId)}"
            data-step-id="${escapeHtml(item.stepId)}"
            data-testid="${scope}-flow-reconcile-${escapeHtml(item.stepId)}"
            ${state.busy ? "disabled" : ""}
          >核对原任务</button>`,
        );
      }
      if (
        state.canCallServerTools &&
        (item.status === "redownload_needed" || item.status === "duplicate_alert")
      ) {
        actions.push(
          `<button
            type="button"
            class="btn-primary"
            data-action="control-redownload-artifact"
            data-job-id="${escapeHtml(item.jobId)}"
            data-step-id="${escapeHtml(item.stepId)}"
            data-testid="${scope}-flow-redownload-${escapeHtml(item.stepId)}"
            ${state.busy ? "disabled" : ""}
          >补下载原图（不重生成）</button>`,
        );
      }
      if (
        state.canOpenLinks &&
        (item.status === "reconciling" ||
          item.status === "redownload_needed" ||
          item.status === "duplicate_alert" ||
          item.blockedCode === "VERIFICATION_REQUIRED")
      ) {
        actions.push(
          `<button
            type="button"
            class="btn-subtle"
            data-action="open-link"
            data-url="${escapeHtml(item.officialVerifyUrl)}"
          >打开 Flow 官网核对</button>`,
        );
      }

      return `
        <li class="flow-image-item" data-testid="${scope}-flow-image-${escapeHtml(item.stepId)}" data-flow-status="${escapeHtml(item.status)}">
          <div class="card-head">
            <strong>第 ${item.itemIndex}/${item.totalItems} 张 · ${escapeHtml(item.modelId)} (${escapeHtml(item.aspectRatio)})</strong>
            <div class="badge-group">
              <span class="badge ${badgeClass}" data-testid="${scope}-flow-status-${escapeHtml(item.stepId)}">${escapeHtml(item.statusLabel)}</span>
              <span class="badge badge-neutral">${escapeHtml(item.chargeBasisLabel)}</span>
              ${
                item.redownloadCount > 0
                  ? `<span class="badge badge-ok">补下载 ${item.redownloadCount} 次 · 重投 0</span>`
                  : ""
              }
            </div>
          </div>
          <div class="sub-text">
            尺寸：<span data-testid="${scope}-flow-dim-${escapeHtml(item.stepId)}">${escapeHtml(item.dimensionsDisplay)}</span>
            · 短哈希：<span data-testid="${scope}-flow-hash-${escapeHtml(item.stepId)}">${escapeHtml(item.shortSha256 ?? "未生成")}</span>
            ${item.remoteId ? ` · 远端编号：${escapeHtml(item.remoteId)}` : ""}
            ${item.creditCapPassed !== null ? ` · Hub限额：${item.creditCapPassed}` : ""}
          </div>
          <div class="sub-text" data-testid="${scope}-flow-charge-${escapeHtml(item.stepId)}">扣用依据：${escapeHtml(item.chargeEvidence)}</div>
          ${
            checkBadges.length > 0
              ? `<div class="sub-text">四项核验：${escapeHtml(checkBadges.join(" · "))}</div>`
              : ""
          }
          ${
            item.inspectionSummary && item.status !== "completed"
              ? `<div class="sub-text"><strong>核验告警：</strong>${escapeHtml(item.inspectionSummary)}</div>`
              : ""
          }
          ${
            item.blockedReason && item.status === "blocked"
              ? `<div class="sub-text"><strong>拦截 [${escapeHtml(item.blockedCode ?? "BLOCKED")}]：</strong>${escapeHtml(item.blockedReason)}</div>`
              : ""
          }
          ${
            actions.length > 0
              ? `<div class="header-actions">${actions.join("")}</div>`
              : ""
          }
        </li>
      `;
    })
    .join("");

  return `
    <div class="flow-image-section" data-testid="${scope}-flow-images">
      <div class="sub-section-label">Flow 逐张图片状态（已完成 ${completedCount}/${items.length} 张 · 禁止整批重跑）</div>
      <ul class="flow-image-list">${rowsHtml}</ul>
    </div>
  `;
}

function flowVideoStatusBadgeClass(status: FlowVideoItemStatus): string {
  if (status === "completed") return "badge-ok";
  if (
    status === "blocked" ||
    status === "failed" ||
    status === "redownload_needed" ||
    status === "cancelled_unverified"
  ) {
    return "badge-danger";
  }
  if (status === "reconciling" || status === "remote_queued" || status === "rendering") {
    return "badge-warn";
  }
  return "badge-neutral";
}

function renderFlowVideoItemsSection(
  state: PanelViewState,
  items: readonly FlowVideoItemView[] | undefined,
  scope: "overview" | "job",
): string {
  if (!items || items.length === 0) {
    return "";
  }

  const completedCount = items.filter((i) => i.status === "completed").length;
  const rowsHtml = items
    .map((item) => {
      const badgeClass = flowVideoStatusBadgeClass(item.status);
      const showInFlightRisk =
        item.status === "remote_queued" ||
        item.status === "rendering" ||
        item.status === "reconciling" ||
        item.status === "cancelled_unverified" ||
        item.status === "redownload_needed";

      const checkBadges: string[] = [];
      if (item.openable === true) {
        checkBadges.push(
          `容器可打开 (${(item.containerFormat ?? "mp4").toUpperCase()})`,
        );
      } else if (item.openable === false) {
        checkBadges.push("容器校验失败");
      }
      if (item.lengthOk === true && item.sizeBytes !== null) {
        checkBadges.push(`长度 ${formatBytes(item.sizeBytes)}`);
      } else if (item.lengthOk === false) {
        checkBadges.push("长度异常");
      }
      if (item.digestOk === true && item.shortSha256) {
        checkBadges.push(`SHA-256 ${item.shortSha256}`);
      } else if (item.digestOk === false) {
        checkBadges.push("摘要不符");
      }

      const actions: string[] = [];
      if (
        state.canCallServerTools &&
        (item.status === "reconciling" ||
          item.status === "remote_queued" ||
          item.status === "rendering" ||
          item.status === "cancelled_unverified")
      ) {
        actions.push(
          `<button
            type="button"
            class="btn-primary"
            data-action="control-reconcile"
            data-job-id="${escapeHtml(item.jobId)}"
            data-step-id="${escapeHtml(item.stepId)}"
            data-testid="${scope}-flow-video-reconcile-${escapeHtml(item.stepId)}"
            ${state.busy ? "disabled" : ""}
          >核对原任务</button>`,
        );
      }
      if (state.canCallServerTools && item.status === "redownload_needed") {
        actions.push(
          `<button
            type="button"
            class="btn-primary"
            data-action="control-redownload-artifact"
            data-job-id="${escapeHtml(item.jobId)}"
            data-step-id="${escapeHtml(item.stepId)}"
            data-testid="${scope}-flow-video-redownload-${escapeHtml(item.stepId)}"
            ${state.busy ? "disabled" : ""}
          >补下载原视频（不重生成）</button>`,
        );
      }
      if (
        state.canOpenLinks &&
        (item.status === "reconciling" ||
          item.status === "redownload_needed" ||
          item.status === "failed" ||
          item.status === "cancelled_unverified" ||
          item.blockedCode === "VERIFICATION_REQUIRED")
      ) {
        actions.push(
          `<button
            type="button"
            class="btn-subtle"
            data-action="open-link"
            data-url="${escapeHtml(item.officialVerifyUrl)}"
          >打开 Flow 官网核对</button>`,
        );
      }

      const stageDisplay =
        item.remoteProgressPercent !== null &&
        (item.remoteStage === "queued" ||
          item.remoteStage === "generating" ||
          item.remoteStage === "rendering")
          ? `${item.remoteStageLabel} (${item.remoteProgressPercent}%)`
          : item.remoteStageLabel;

      return `
        <li class="flow-video-item" data-testid="${scope}-flow-video-${escapeHtml(item.stepId)}" data-flow-video-status="${escapeHtml(item.status)}">
          <div class="card-head">
            <strong data-testid="${scope}-flow-video-spec-${escapeHtml(item.stepId)}">第 ${item.itemIndex}/${item.totalItems} 条 · ${escapeHtml(item.modelId)} · ${item.durationSeconds}s · ${escapeHtml(item.resolution)} (${escapeHtml(item.aspectRatio)})</strong>
            <div class="badge-group">
              <span class="badge ${badgeClass}" data-testid="${scope}-flow-video-status-${escapeHtml(item.stepId)}">${escapeHtml(item.statusLabel)}</span>
              <span class="badge badge-neutral">${escapeHtml(item.chargeBasisLabel)}</span>
              ${
                item.redownloadCount > 0
                  ? `<span class="badge badge-ok">补下载 ${item.redownloadCount} 次 · 重投 0</span>`
                  : ""
              }
            </div>
          </div>
          <div class="sub-text" data-testid="${scope}-flow-video-quote-${escapeHtml(item.stepId)}">
            独立核价：${item.quotedCredits !== null ? `${item.quotedCredits} 积分` : "未核实"}
            ${item.creditCapPassed !== null ? ` · Hub 单次硬上限：${item.creditCapPassed} 积分` : ""}
            ${item.creditPool ? ` · 积分池：${escapeHtml(item.creditPool)}` : ""}
          </div>
          <div class="sub-text" data-testid="${scope}-flow-video-remote-${escapeHtml(item.stepId)}">
            远端编号：${escapeHtml(item.remoteId ?? "尚未受理")}
            · 等待/渲染阶段：<strong>${escapeHtml(stageDisplay)}</strong>
            ${item.pollCount > 0 ? ` · 已轮询 ${item.pollCount} 次` : ""}
          </div>
          <div class="sub-text" data-testid="${scope}-flow-video-charge-${escapeHtml(item.stepId)}">扣用依据：${escapeHtml(item.chargeEvidence)}</div>
          ${
            showInFlightRisk
              ? `<div class="flow-video-risk-note" role="status" data-testid="${scope}-flow-video-risk-${escapeHtml(item.stepId)}">${escapeHtml(item.inFlightRiskNote)}</div>`
              : ""
          }
          ${
            checkBadges.length > 0
              ? `<div class="sub-text" data-testid="${scope}-flow-video-checks-${escapeHtml(item.stepId)}">容器与文件核验：${escapeHtml(checkBadges.join(" · "))}</div>`
              : ""
          }
          ${
            item.relativePath
              ? `<div class="sub-text official-url">本地归档路径（仅元数据引用）：${escapeHtml(item.relativePath)}</div>`
              : ""
          }
          ${
            item.containerSummary
              ? `<div class="sub-text" data-testid="${scope}-flow-video-container-${escapeHtml(item.stepId)}"><strong>容器核验摘要：</strong>${escapeHtml(item.containerSummary)}</div>`
              : ""
          }
          ${
            item.blockedReason && (item.status === "blocked" || item.status === "failed")
              ? `<div class="sub-text"><strong>${item.status === "failed" ? "远端失败" : "拦截"} [${escapeHtml(item.blockedCode ?? "BLOCKED")}]：</strong>${escapeHtml(item.blockedReason)}</div>`
              : ""
          }
          ${
            actions.length > 0
              ? `<div class="header-actions">${actions.join("")}</div>`
              : ""
          }
        </li>
      `;
    })
    .join("");

  return `
    <div class="flow-video-section" data-testid="${scope}-flow-videos">
      <div class="sub-section-label">Flow 视频任务状态（已完成 ${completedCount}/${items.length} 条 · 独立视频核价 · 取消/断线绝不假定退款）</div>
      <ul class="flow-video-list">${rowsHtml}</ul>
    </div>
  `;
}
export function createInitialPolicyFormDraft(): PolicyFormDraft {
  return {
    accountAlias: "",
    outputDirScope: "AIHub/outputs",
    allowColab: false,
    allowFlow: false,
    allowAiStudio: false,
    colabCuAccount: "",
    colabCuProject: "",
    colabCuTask: "",
    colabCuMargin: "",
    colabDurationTask: "",
    colabConcurrency: "",
    colabHwCpu: false,
    colabHwT4: false,
    colabHwL4: false,
    colabWindowsVerified: false,
    flowCreditsAccount: "",
    flowCreditsProject: "",
    flowCreditsTask: "",
    flowCreditsMargin: "",
    flowImagesTask: "",
    flowVideosTask: "",
    flowPoolDaily: true,
    flowPoolMonthly: false,
    aistudioModelId: "gemini-2.5-pro",
    aistudioAccountLimit: "",
    aistudioTaskLimit: "",
    reason: "",
  };
}

export function createInitialViewState(): PanelViewState {
  return {
    snapshot: null,
    activeTab: "overview",
    showProjectSwitcher: false,
    showPolicyForm: false,
    expandedJobId: null,
    expandedLogsJobId: null,
    earlyStopTargetRuntimeId: null,
    earlyStopAckChecked: false,
    busy: false,
    liveMessage: "",
    connectionError: null,
    canCallServerTools: true,
    canOpenLinks: false,
    aliasDraft: "",
    policyForm: createInitialPolicyFormDraft(),
    loadedProjectId: null,
    aiStudioWorkbenchOpen: false,
    aiStudioEditorOpen: false,
    editingDraftId: null,
    activeDraftDetail: null,
    draftTitleInput: "",
    draftModelInput: "gemini-2.5-pro",
    draftPromptInput: "",
    draftAttachmentsInput: "",
    aiStudioError: null,
    handoffImportDrafts: {},
    handoffImportErrors: {},
    copiedHandoffRef: null,
    diagnosticsExport: null,
    cleanupPreview: null,
    lastCleanupResult: null,
    lifecyclePreflight: null,
    diagnosticsError: null,
    globalDraftFormOpen: false,
    globalDraftId: null,
    globalDraftTitle: "",
    globalDraftPrompt: "",
    globalDraftPlatform: "general",
    globalDraftShared: false,
    globalDraftError: null,
  };
}

export function resetGlobalDraftForm(state: PanelViewState): void {
  state.globalDraftId = null;
  state.globalDraftTitle = "";
  state.globalDraftPrompt = "";
  state.globalDraftPlatform = "general";
  state.globalDraftShared = false;
  state.globalDraftError = null;
}

export function applyGlobalDraftDetailToForm(state: PanelViewState, draft: GlobalDraftDetail): void {
  state.globalDraftFormOpen = true;
  state.globalDraftId = draft.draftId;
  state.globalDraftTitle = draft.title;
  state.globalDraftPrompt = draft.promptText;
  state.globalDraftPlatform = draft.platform;
  state.globalDraftShared = draft.sharedWithAgent;
  state.globalDraftError = null;
}

export function resetDiagnosticsUiState(state: PanelViewState): void {
  state.diagnosticsExport = null;
  state.cleanupPreview = null;
  state.lastCleanupResult = null;
  state.lifecyclePreflight = null;
  state.diagnosticsError = null;
}

export function resetAiStudioDraftEditor(state: PanelViewState, defaultModel = "gemini-2.5-pro"): void {
  state.aiStudioEditorOpen = false;
  state.editingDraftId = null;
  state.activeDraftDetail = null;
  state.draftTitleInput = "";
  state.draftModelInput = defaultModel;
  state.draftPromptInput = "";
  state.draftAttachmentsInput = "";
  state.aiStudioError = null;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) {
    return "0 B";
  }
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KiB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function formatShortTime(iso: string | null): string {
  if (!iso) {
    return "尚未采样";
  }
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return "时间未知";
  }
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const ss = String(date.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

export function isHubSnapshot(candidate: unknown): candidate is HubSnapshot {
  if (!candidate || typeof candidate !== "object") {
    return false;
  }
  const obj = candidate as Record<string, unknown>;
  return (
    obj.schemaVersion === 1 &&
    typeof obj.stateVersion === "number" &&
    typeof obj.projectResolution === "string" &&
    Array.isArray(obj.platforms) &&
    typeof obj.session === "object" &&
    obj.session !== null
  );
}

export function getNextTabByKey(current: HubTabId, key: string): HubTabId | null {
  const index = TAB_ORDER.indexOf(current);
  if (index === -1) {
    return null;
  }
  if (key === "ArrowRight") {
    return TAB_ORDER[(index + 1) % TAB_ORDER.length] ?? null;
  }
  if (key === "ArrowLeft") {
    return TAB_ORDER[(index - 1 + TAB_ORDER.length) % TAB_ORDER.length] ?? null;
  }
  if (key === "Home") {
    return TAB_ORDER[0] ?? null;
  }
  if (key === "End") {
    return TAB_ORDER[TAB_ORDER.length - 1] ?? null;
  }
  return null;
}

export function renderHubMarkup(state: PanelViewState): string {
  const snapshot = state.snapshot;

  if (!snapshot) {
    const message = state.connectionError
      ? `<div class="banner banner-danger" role="alert">${escapeHtml(state.connectionError)}</div>`
      : `<div class="loading-shell" role="status" aria-live="polite">${escapeHtml(
          state.liveMessage || "正在等待 Antigravity AI Hub 状态快照…",
        )}</div>`;
    return message;
  }

  const projectResolved = snapshot.projectResolution === "resolved" && snapshot.activeProject !== null;
  const isGlobalMode =
    snapshot.scopeMode === "global" || isGlobalToolboxId(snapshot.activeProject?.projectId);
  const shouldShowPicker = !projectResolved || state.showProjectSwitcher;
  const legacyCount = snapshot.legacyProjects?.length ?? snapshot.availableProjects.length;

  const detectedWorkspaceNote =
    isGlobalMode && snapshot.detectedWorkspace?.available
      ? `<div class="sub-text" data-testid="detected-workspace-note">检测到工作区「${escapeHtml(
          snapshot.detectedWorkspace.alias ?? "未知",
        )}」（未自动关联或授权）</div>`
      : "";

  const projectHeaderHtml =
    isGlobalMode && snapshot.activeProject
      ? `
      <div class="project-meta">
        <div class="project-name" data-testid="active-project-name">全局工具箱</div>
        <div class="sub-text">无需创建项目 · 默认输出 ${escapeHtml(snapshot.activeProject.outputDirLabel)}${
          legacyCount > 0 ? ` · 旧项目 ${legacyCount} 个` : ""
        }</div>
        ${detectedWorkspaceNote}
      </div>
    `
      : projectResolved && snapshot.activeProject
        ? `
      <div class="project-meta">
        <div class="project-name" data-testid="active-project-name">项目：${escapeHtml(snapshot.activeProject.alias)}</div>
        <div class="sub-text">标识 ${escapeHtml(snapshot.activeProject.projectId)} · 输出 ${escapeHtml(snapshot.activeProject.outputDirLabel)} · 账号 ${escapeHtml(snapshot.policy.accountAlias ?? "未绑定")}</div>
      </div>
    `
        : `
      <div class="project-meta">
        <div class="project-name" data-testid="active-project-name">当前项目：未确认</div>
        <div class="sub-text">为防止跨项目泄露，请先选择或登记项目</div>
      </div>
    `;

  const pendingBadge =
    snapshot.policy.pendingProposals.length > 0
      ? `<span class="badge badge-warn">待核准 ${snapshot.policy.pendingProposals.length}</span>`
      : "";

  const switcherButtonLabel = isGlobalMode
    ? shouldShowPicker
      ? "收起旧项目"
      : legacyCount > 0
        ? `旧项目 (${legacyCount})`
        : "旧项目"
    : shouldShowPicker && projectResolved
      ? "收起项目列表"
      : "切换项目";

  const headerHtml = `
    <header class="hub-header">
      <div class="header-top">
        <div class="brand-wrap">
          <span class="brand-mark" aria-hidden="true">AI</span>
          <div>
            <h1 class="brand-title">AI Hub</h1>
          </div>
        </div>
        <div class="badge-group">
          <span class="badge ${isGlobalMode || projectResolved ? "badge-ok" : "badge-warn"}" data-testid="scope-mode-badge">
            ${isGlobalMode ? "全局工具箱" : projectResolved ? "项目已核对" : "待确认项目"}
          </span>
          <span class="badge badge-neutral">${escapeHtml(snapshot.policy.autonomousModeLabel)}</span>
          ${pendingBadge}
        </div>
      </div>
      <div class="project-bar">
        ${projectHeaderHtml}
        <div class="header-actions">
          ${
            state.canCallServerTools
              ? `<button type="button" id="btn-switch-project" data-action="toggle-switcher" ${
                  state.busy ? "disabled" : ""
                }>${switcherButtonLabel}</button>`
              : ""
          }
          ${
            state.canCallServerTools
              ? `<button type="button" id="btn-refresh" class="btn-subtle" data-action="refresh" ${
                  state.busy ? "disabled" : ""
                }>${state.busy ? "刷新中…" : "刷新状态"}</button>`
              : ""
          }
        </div>
      </div>
    </header>
  `;

  const pickerHtml = shouldShowPicker ? renderProjectSelector(state, snapshot, projectResolved) : "";

  const liveHtml = `<div id="live-region" class="live-region" role="status" aria-live="polite">${escapeHtml(
    state.liveMessage,
  )}</div>`;

  const errorBannerHtml = snapshot.error
    ? `<div class="banner banner-danger" role="alert"><strong>错误 [${escapeHtml(
        snapshot.error.code,
      )}]：</strong>${escapeHtml(snapshot.error.message)} <span>下一步：${escapeHtml(
        snapshot.error.nextAction,
      )}</span></div>`
    : state.connectionError
      ? `<div class="banner banner-danger" role="alert">${escapeHtml(state.connectionError)}</div>`
      : "";

  const tablistHtml = `
    <div class="tab-list" role="tablist" aria-label="AI Hub 视图标签">
      ${TAB_ORDER.map((tab) => {
        const selected = state.activeTab === tab;
        const tasksAttentionCount =
          snapshot.tasks.waitingHandoffCount + snapshot.tasks.blockedCount;
        const badgeSuffix =
          tab === "budget" && snapshot.policy.pendingProposals.length > 0
            ? ` (${snapshot.policy.pendingProposals.length})`
            : tab === "tasks" && tasksAttentionCount > 0
              ? ` (${tasksAttentionCount})`
              : "";
        return `<button
          type="button"
          role="tab"
          id="tab-${tab}"
          class="tab-btn"
          data-action="switch-tab"
          data-tab="${tab}"
          aria-selected="${selected ? "true" : "false"}"
          aria-controls="panel-${tab}"
          tabindex="${selected ? "0" : "-1"}"
        >${TAB_LABELS[tab]}${badgeSuffix}</button>`;
      }).join("")}
    </div>
  `;

  const activePanelHtml =
    state.activeTab === "overview"
      ? renderOverviewPanel(state, snapshot)
      : state.activeTab === "tasks"
        ? renderTasksPanel(state, snapshot)
        : renderBudgetPanel(state, snapshot);

  const footerHtml = `
    <footer class="footer-bar" aria-label="状态与安全边界">
      <span>
        ${escapeHtml(snapshot.activeProject?.alias ?? "未选定项目")}
        · 状态 v${snapshot.stateVersion}
        · 策略 v${snapshot.policy.policyVersion}
        · 打开 ${snapshot.session.openCount} 次
        · 更新 ${escapeHtml(formatShortTime(snapshot.generatedAt))}
      </span>
      <span>额外付费已关闭 · 宿主模式：${escapeHtml(snapshot.host.uiRenderMode)}</span>
    </footer>
  `;

  return `${headerHtml}${liveHtml}${errorBannerHtml}${pickerHtml}${tablistHtml}<main class="panel-stack">${activePanelHtml}</main>${footerHtml}`;
}

function renderProjectSelector(
  state: PanelViewState,
  snapshot: HubSnapshot,
  projectResolved: boolean,
): string {
  const isGlobalMode =
    snapshot.scopeMode === "global" || isGlobalToolboxId(snapshot.activeProject?.projectId);
  const projectList = snapshot.legacyProjects ?? snapshot.availableProjects;
  const listMarkup =
    projectList.length > 0
      ? `
        <div class="project-list" role="group" aria-label="旧项目列表（兼容只读查阅）">
          ${projectList
            .map((project) => {
              const isCurrent = snapshot.activeProject?.projectId === project.projectId;
              const scopeLabel = project.scopeKind
                ? PROJECT_SCOPE_KIND_LABELS[project.scopeKind]
                : "旧项目";
              return `<button
                type="button"
                class="project-option"
                data-action="select-project"
                data-project-id="${escapeHtml(project.projectId)}"
                data-testid="legacy-project-${escapeHtml(project.projectId)}"
                ${state.busy ? "disabled" : ""}
              >
                <span class="project-option-title">${escapeHtml(project.alias)} · ${escapeHtml(
                  scopeLabel,
                )}${isCurrent ? "（当前）" : ""}</span>
                <span class="sub-text">标识 ${escapeHtml(project.projectId)} · 最近更新 ${escapeHtml(
                  formatShortTime(project.updatedAt),
                )}</span>
              </button>`;
            })
            .join("")}
        </div>
      `
      : `<p class="sub-text">暂无旧项目记录，可直接在全局工具箱使用全部功能。</p>`;

  const returnGlobalBtn = !isGlobalMode
    ? `<button type="button" class="btn-subtle" data-action="select-project" data-project-id="${GLOBAL_TOOLBOX_PROJECT_ID}" data-testid="btn-return-global-toolbox" ${
        state.busy ? "disabled" : ""
      }>返回全局工具箱</button>`
    : "";

  return `
    <section class="card selector-card" aria-labelledby="project-selector-title" data-testid="project-selector">
      <div class="card-head">
        <h2 id="project-selector-title" class="card-title">${
          isGlobalMode ? "旧项目查阅（不合并同名记录）" : projectResolved ? "切换当前项目" : "请先确认当前项目"
        }</h2>
        <div class="badge-group">
          ${returnGlobalBtn}
          <span class="badge badge-neutral">兼容只读</span>
        </div>
      </div>
      <p class="sub-text">${escapeHtml(snapshot.projectResolutionReason)}</p>
      ${listMarkup}
      <form id="register-project-form" class="register-form">
        <label for="project-alias-input" class="sub-text">可选：登记独立项目别名（仅保存脱敏别名）</label>
        <div class="register-row">
          <input
            id="project-alias-input"
            name="projectAlias"
            class="text-input"
            type="text"
            maxlength="64"
            placeholder="例如：角色素材实验"
            value="${escapeHtml(state.aliasDraft)}"
            ${state.busy ? "disabled" : ""}
          >
          <button type="submit" class="btn-primary" ${state.busy ? "disabled" : ""}>确认并进入</button>
        </div>
      </form>
    </section>
  `;
}

function renderGlobalDraftsCard(state: PanelViewState, snapshot: HubSnapshot): string {
  const isGlobalMode =
    snapshot.scopeMode === "global" || isGlobalToolboxId(snapshot.activeProject?.projectId);
  if (!isGlobalMode) {
    return "";
  }
  const drafts = snapshot.globalDrafts ?? [];
  const draftsListHtml =
    drafts.length > 0
      ? `<ul class="runtime-list" data-testid="global-drafts-list">
          ${drafts
            .map(
              (d) => `
              <li class="runtime-item" data-testid="global-draft-item-${escapeHtml(d.draftId)}">
                <div class="runtime-head">
                  <strong class="runtime-name">${escapeHtml(d.title)}</strong>
                  <div class="badge-group">
                    <span class="badge ${d.sharedWithAgent ? "badge-ok" : "badge-neutral"}">${
                      d.sharedWithAgent ? "已共享给 Agent" : "仅当前会话"
                    }</span>
                  </div>
                </div>
                <div class="sub-text">${escapeHtml(d.promptPreview)}</div>
                <div class="header-actions">
                  ${
                    state.canCallServerTools
                      ? `<button type="button" class="btn-subtle" data-action="global-draft-open" data-draft-id="${escapeHtml(
                          d.draftId,
                        )}" data-testid="btn-global-draft-open-${escapeHtml(d.draftId)}" ${
                          state.busy ? "disabled" : ""
                        }>打开编辑</button>
                        <button type="button" class="btn-subtle" data-action="global-draft-close" data-draft-id="${escapeHtml(
                          d.draftId,
                        )}" data-testid="btn-global-draft-close-${escapeHtml(d.draftId)}" ${
                          state.busy ? "disabled" : ""
                        }>关闭草稿</button>`
                      : ""
                  }
                </div>
              </li>`,
            )
            .join("")}
        </ul>`
      : `<p class="sub-text" data-testid="global-drafts-empty">暂无全局草稿。点击「新建草稿」可随时保存，无需创建项目。</p>`;

  const formHtml = state.globalDraftFormOpen
    ? `<form id="global-draft-form" class="register-form" data-testid="global-draft-form">
        ${
          state.globalDraftError
            ? `<div class="banner banner-danger" role="alert">${escapeHtml(state.globalDraftError)}</div>`
            : ""
        }
        <label for="global-draft-title" class="sub-text">草稿标题</label>
        <input
          id="global-draft-title"
          class="text-input"
          type="text"
          maxlength="160"
          placeholder="例如：本周海报提示词草稿"
          value="${escapeHtml(state.globalDraftTitle)}"
          ${state.busy ? "disabled" : ""}
        >
        <label for="global-draft-prompt" class="sub-text">提示词或备注内容</label>
        <textarea
          id="global-draft-prompt"
          class="text-input"
          rows="3"
          maxlength="20000"
          placeholder="输入内容后仅保存在本机当前会话，不自动上传或运行"
          ${state.busy ? "disabled" : ""}
        >${escapeHtml(state.globalDraftPrompt)}</textarea>
        <label class="sub-text">
          <input
            id="global-draft-shared"
            type="checkbox"
            data-action="toggle-global-draft-shared"
            ${state.globalDraftShared ? "checked" : ""}
            ${state.busy ? "disabled" : ""}
          > 显式共享给 Agent（默认仅当前会话可见）
        </label>
        <div class="header-actions">
          <button type="button" id="btn-global-draft-save" class="btn-primary" data-action="global-draft-save" data-testid="btn-global-draft-save" ${
            state.busy ? "disabled" : ""
          }>保存草稿</button>
          <button type="button" class="btn-subtle" data-action="global-draft-cancel" ${
            state.busy ? "disabled" : ""
          }>收起</button>
        </div>
      </form>`
    : "";

  return `
    <section class="card" data-testid="global-drafts-card" aria-label="全局工具箱草稿">
      <div class="card-head">
        <h2 class="card-title">全局草稿（${drafts.length}）</h2>
        <div class="header-actions">
          ${
            state.canCallServerTools
              ? `<button type="button" id="btn-global-draft-new" class="btn-primary" data-action="global-draft-new" data-testid="btn-global-draft-new" ${
                  state.busy ? "disabled" : ""
                }>新建草稿</button>`
              : ""
          }
        </div>
      </div>
      ${formHtml}
      ${draftsListHtml}
    </section>
  `;
}

function renderRuntimeList(
  platformId: string,
  runtimes: readonly PlatformRuntimeSummary[] | undefined,
  runtimeListStatus: "verified" | "stale" | "unknown" | undefined,
): string {
  if (runtimeListStatus === undefined && (!runtimes || runtimes.length === 0)) {
    return "";
  }

  if (runtimeListStatus === "unknown") {
    return `
      <div class="runtime-section" data-testid="runtimes-${escapeHtml(platformId)}">
        <div class="runtime-section-title">活动实例列表</div>
        <p class="sub-text">实例明细与归属：未知（未核实前禁止停机）</p>
      </div>
    `;
  }

  const items = runtimes ?? [];
  if (items.length === 0) {
    return `
      <div class="runtime-section" data-testid="runtimes-${escapeHtml(platformId)}">
        <div class="runtime-section-title">活动实例列表${
          runtimeListStatus === "stale" ? "（陈旧缓存）" : ""
        }</div>
        <p class="sub-text">当前无活动实例（0 个）</p>
      </div>
    `;
  }

  const rowsHtml = items
    .map((rt) => {
      const ownerBadgeClass =
        rt.ownership === "hub_owned"
          ? "badge-ok"
          : rt.ownership === "external_owned"
            ? "badge-neutral"
            : "badge-warn";
      return `
        <li class="runtime-item" data-testid="runtime-item-${escapeHtml(rt.id)}" data-ownership="${escapeHtml(
          rt.ownership,
        )}">
          <div class="runtime-head">
            <strong class="runtime-name">[${escapeHtml(rt.sessionName)}] ${escapeHtml(rt.hardware)}</strong>
            <span class="badge ${ownerBadgeClass}">${escapeHtml(rt.ownershipLabel)}</span>
          </div>
          <div class="sub-text">
            标识 ${escapeHtml(rt.id)} · ${escapeHtml(rt.machineShape)} / ${escapeHtml(
              rt.variant,
            )} · ${escapeHtml(rt.status)}
          </div>
          <div class="sub-text">${escapeHtml(rt.ownershipReason)}</div>
          ${
            rt.lastExecution
              ? `<div class="sub-text">最近执行：${escapeHtml(rt.lastExecution)}</div>`
              : ""
          }
        </li>
      `;
    })
    .join("");

  return `
    <div class="runtime-section" data-testid="runtimes-${escapeHtml(platformId)}">
      <div class="runtime-section-title">活动实例（${items.length} 个${
        runtimeListStatus === "stale" ? " · 陈旧缓存" : ""
      }）</div>
      <ul class="runtime-list">${rowsHtml}</ul>
    </div>
  `;
}

const GUARD_STATE_BADGE: Record<PlatformGuardState, { label: string; cssClass: string } | null> = {
  normal: null,
  stale_snapshot: { label: "陈旧快照", cssClass: "badge-warn" },
  rate_limited: { label: "429 限流退避", cssClass: "badge-warn" },
  verification_halted: { label: "风控验证停试", cssClass: "badge-danger" },
  disabled: { label: "已单独禁用", cssClass: "badge-neutral" },
};

function renderOverviewPanel(state: PanelViewState, snapshot: HubSnapshot): string {
  const hostBanner =
    snapshot.host.uiRenderMode === "text_only"
      ? `<div class="banner banner-warn">${escapeHtml(snapshot.host.uiRenderNote)}</div>`
      : "";

  const pendingAlert =
    snapshot.policy.pendingProposals.length > 0
      ? `<div class="banner banner-warn" role="status">
          <strong>有 ${snapshot.policy.pendingProposals.length} 条策略变更提案待本人确认：</strong>
          请切换至「预算」标签页核对具体差异后手动确认或拒绝。
        </div>`
      : "";

  const colabPlatform = snapshot.platforms.find((p) => p.id === "colab");
  const releasePendingAlerts = colabPlatform?.colabReleasePendingAlerts ?? [];
  const releasePendingOverviewBanner =
    releasePendingAlerts.length > 0
      ? `<div class="banner banner-danger" role="alert" data-testid="overview-release-pending-alert">
          <strong>[RELEASE_PENDING 待释放持续告警] 有 ${releasePendingAlerts.length} 个 Colab 自建实例尚未经后端 sessions 核实释放（消耗速率未证实归零）：</strong>
          ${releasePendingAlerts
            .map(
              (a) =>
                `<div class="sub-text">[${escapeHtml(a.sessionName)}]${
                  a.endpoint ? `（${escapeHtml(a.endpoint)}）` : ""
                } · 任务 ${escapeHtml(a.jobId)} — ${escapeHtml(a.message)}</div>`,
            )
            .join("")}
          <div class="official-row">
            ${
              state.canOpenLinks
                ? `<button type="button" class="btn-danger" data-action="open-link" data-url="${escapeHtml(
                    releasePendingAlerts[0]!.officialManageUrl,
                  )}" data-testid="btn-overview-colab-manage">打开 Colab 官方管理页核对释放</button>`
                : ""
            }
            <span class="sub-text official-url">官方管理页：${escapeHtml(
              releasePendingAlerts[0]!.officialManageUrl,
            )}</span>
          </div>
        </div>`
      : "";

  const pendingHandoffs = snapshot.aistudio?.pendingHandoffs ?? [];
  const handoffAlert =
    pendingHandoffs.length > 0
      ? `<div class="banner banner-warn" role="status" data-testid="overview-handoff-alert">
          <div><strong>待处理事项：有 ${pendingHandoffs.length} 个 AI Studio 分析步骤等待人工网页接手</strong>（外发上传 0 · 自动提交 0 · 付费 API 0）</div>
          ${pendingHandoffs
            .slice(0, 3)
            .map(
              (h) => `
              <div class="sub-text">
                任务 ${escapeHtml(h.jobId)} / ${escapeHtml(h.stepId)}（凭据 ${escapeHtml(
                  h.handoffRef,
                )}） · 期望账号 ${escapeHtml(h.expectedAccountAlias)} · 模型 ${escapeHtml(
                  h.targetModel,
                )} · 预检附件 ${h.attachments.length} 个
              </div>
            `,
            )
            .join("")}
          <div class="header-actions">
            <button
              type="button"
              class="btn-primary"
              data-action="goto-handoff-task"
              data-handoff-ref="${escapeHtml(pendingHandoffs[0]!.handoffRef)}"
              data-testid="overview-goto-handoff"
              ${state.busy ? "disabled" : ""}
            >前往任务页接手并导入结果</button>
          </div>
        </div>`
      : "";

  const blockedJob = snapshot.tasks.recentJobs.find(
    (j) => j.status === "reconciling" || j.status === "blocked",
  );
  const blockedAlert = blockedJob
    ? `<div class="banner ${blockedJob.status === "reconciling" ? "banner-warn" : "banner-danger"}" role="status" data-testid="overview-blocked-alert">
        <strong>任务 ${escapeHtml(blockedJob.jobId)} [${escapeHtml(
          blockedJob.blockedCode ?? blockedJob.statusLabel,
        )}]：</strong>${escapeHtml(blockedJob.blockedReason ?? "任务已拦截，请前往「任务」页查看详情。")}
        ${
          blockedJob.status === "reconciling"
            ? `<div class="sub-text">在途扣费风险提示：预留已保持冻结，下游步骤已暂停等待核清；请前往「任务」页核对原任务或访问官方核对入口。</div>`
            : ""
        }
      </div>`
    : "";

  const configuredBudgets = snapshot.policy.budgets.filter((b) => b.configured);
  const projCtrl = snapshot.tasks.projectControl;
  const supervision = snapshot.tasks.supervision;

  const projectControlCardHtml = snapshot.activeProject
    ? `
      <section class="card" data-testid="overview-dispatch-control" aria-label="本项目任务派发与监管控制">
        <div class="card-head">
          <h2 class="card-title">项目派发与监管控制</h2>
          <div class="badge-group">
            <span class="badge ${projCtrl.dispatchPaused ? "badge-warn" : "badge-ok"}" data-testid="overview-dispatch-status">
              ${projCtrl.dispatchPaused ? "已暂停新派发" : "正常派发"}
            </span>
            <span class="badge badge-neutral" data-testid="overview-control-version">控制 v${projCtrl.controlVersion}</span>
            ${
              !supervision.reliableSupervisionAvailable
                ? `<span class="badge badge-danger" data-testid="overview-supervision-warn">无可靠后台监管</span>`
                : ""
            }
          </div>
        </div>
        ${
          projCtrl.dispatchPaused
            ? `<div class="card-callout card-callout-warn" role="status" data-testid="overview-pause-notice">
                已停止新派发；已在途步骤（当前 ${snapshot.tasks.inFlightStepCount} 个）仍可能产生消耗并继续受监管回收与结算。恢复前将重新完整核验授权、账号、最新报价与剩余预算。
              </div>`
            : `<p class="sub-text">关闭侧栏不会取消已启动任务；需要人工干预时可一键暂停本项目新派发（已在途步骤继续监管与结算）。</p>`
        }
        ${
          !supervision.reliableSupervisionAvailable
            ? `<div class="card-callout card-callout-danger" role="status">${escapeHtml(supervision.supervisionReason)}</div>`
            : ""
        }
        ${
          state.canCallServerTools
            ? `<div class="header-actions">
                ${
                  projCtrl.dispatchPaused
                    ? `<button
                        type="button"
                        id="btn-resume-project"
                        class="btn-primary"
                        data-testid="btn-resume-project"
                        data-action="resume-project"
                        data-control-version="${projCtrl.controlVersion}"
                        ${state.busy || supervision.hostExiting ? "disabled" : ""}
                      >恢复派发</button>`
                    : `<button
                        type="button"
                        id="btn-pause-project"
                        class="btn-subtle"
                        data-testid="btn-pause-project"
                        data-action="pause-project"
                        data-control-version="${projCtrl.controlVersion}"
                        ${state.busy ? "disabled" : ""}
                      >暂停本项目新派发</button>`
                }
              </div>`
            : ""
        }
      </section>
    `
    : "";

  const autonomyVerdict = snapshot.autonomyVerdict ?? snapshot.lifecycle?.autonomyVerdict ?? null;
  const overviewAutonomyCardHtml =
    snapshot.activeProject && autonomyVerdict
      ? `
        <section class="card" data-testid="overview-autonomy-status-card" aria-label="三平台自主能力与双层终验状态">
          <div class="card-head">
            <h2 class="card-title">三平台自主状态与诚实双层核验</h2>
            <div class="badge-group">
              <span class="badge ${
                autonomyVerdict.zeroHandoffCompleted
                  ? "badge-ok"
                  : autonomyVerdict.downgradedToManagementEdition
                    ? "badge-warn"
                    : "badge-neutral"
              }" data-testid="overview-autonomy-tier-badge">
                ${escapeHtml(
                  autonomyVerdict.downgradedToManagementEdition
                    ? "已降级：管理版三平台工作流"
                    : autonomyVerdict.integrationLevelLabel,
                )}
              </span>
              <span class="badge ${
                autonomyVerdict.controlledAutomatedSuitePassed ? "badge-ok" : "badge-neutral"
              }" data-testid="overview-controlled-autonomy-badge">
                ${escapeHtml(autonomyVerdict.controlledAutomatedStatusLabel)}
              </span>
              <span class="badge ${
                autonomyVerdict.realOnlineAutonomousVerified ? "badge-ok" : "badge-warn"
              }" data-testid="overview-real-autonomy-badge">
                ${escapeHtml(
                  autonomyVerdict.realOnlineAutonomousVerified
                    ? "真实在线三平台自主：已通过"
                    : "真实在线三平台自主：未通过 / NOT_RUN",
                )}
              </span>
            </div>
          </div>
          <div class="sub-text" data-testid="overview-autonomy-dual-banner">${escapeHtml(
            autonomyVerdict.dualLayerSummaryBanner,
          )}</div>
          ${
            autonomyVerdict.downgradedToManagementEdition && autonomyVerdict.downgradeLabel
              ? `<div class="card-callout card-callout-warn" role="status" data-testid="overview-autonomy-downgrade-callout">${escapeHtml(
                  autonomyVerdict.downgradeLabel,
                )}</div>`
              : ""
          }
          <div class="sub-text">
            付费 API 回退：<strong>${autonomyVerdict.paidApiFallbacks}</strong> · 真实在线自主待补项：${
              autonomyVerdict.realAutonomyBlockers.length
            } 项（需独立真实测试预算与三平台真实最小闭环实测，严禁以模拟/假 CLI 冒充实测）
          </div>
        </section>
      `
      : "";

  const overviewLinkageHtml =
    snapshot.activeProject && (configuredBudgets.length > 0 || snapshot.tasks.recentJobs.length > 0)
      ? `
        <section class="card" data-testid="overview-budget-linkage" aria-label="实时任务与预算联动">
          <div class="card-head">
            <h2 class="card-title">当前任务与预算联动</h2>
            <span class="badge badge-neutral">待接手 ${snapshot.tasks.waitingHandoffCount} · 执行中 ${snapshot.tasks.activeCount} · 暂停 ${snapshot.tasks.pausedCount} · 完成 ${snapshot.tasks.completedCount} · 拦截 ${snapshot.tasks.blockedCount} · 真实外部调用 ${snapshot.tasks.externalSubmissionCount}</span>
          </div>
          ${
            configuredBudgets.length > 0
              ? `<div class="budget-linkage-grid">${configuredBudgets
                  .map(
                    (b) => `
                    <div class="tier-cell">
                      <span>${escapeHtml(b.platformLabel)} · ${escapeHtml(b.unitLabel)}</span>
                      <strong>可分配 ${escapeHtml(b.allocatableDisplay)}</strong>
                      <span>已用 ${escapeHtml(b.accountUsedDisplay)} · 预留 ${escapeHtml(
                        b.accountReservedDisplay,
                      )}</span>
                    </div>
                  `,
                  )
                  .join("")}</div>`
              : ""
          }
        </section>
      `
      : "";

  const cardsHtml = snapshot.platforms
    .map((platform) => {
      if (platform.id === "aistudio" && snapshot.aistudio) {
        return renderAiStudioCard(state, snapshot, platform, snapshot.aistudio);
      }
      return renderGenericPlatformCard(state, platform);
    })
    .join("");

  const globalDraftsCardHtml = renderGlobalDraftsCard(state, snapshot);

  return `
    <section id="panel-overview" role="tabpanel" aria-labelledby="tab-overview" class="panel-stack">
      ${releasePendingOverviewBanner}
      ${hostBanner}
      ${globalDraftsCardHtml}
      ${handoffAlert}
      ${pendingAlert}
      ${blockedAlert}
      ${projectControlCardHtml}
      ${overviewAutonomyCardHtml}
      ${overviewLinkageHtml}
      <div class="platform-grid">${cardsHtml}</div>
    </section>
  `;
}

function renderGenericPlatformCard(
  state: PanelViewState,
  platform: PlatformStatusSummary,
): string {
  const statusBadgeClass =
    platform.connectionStatus === "connected"
      ? "badge-ok"
      : platform.connectionStatus === "disconnected"
        ? "badge-danger"
        : "badge-warn";

  const staleBadgeHtml =
    platform.freshness === "stale"
      ? `<span class="badge badge-warn" data-testid="stale-badge-${escapeHtml(platform.id)}">${escapeHtml(
          METRIC_FRESHNESS_LABELS.stale,
        )}</span>`
      : "";

  const guardBadgeInfo = platform.guardState ? GUARD_STATE_BADGE[platform.guardState] : null;
  const guardBadgeHtml = guardBadgeInfo
    ? `<span class="badge ${guardBadgeInfo.cssClass}" data-testid="guard-badge-${escapeHtml(
        platform.id,
      )}">${escapeHtml(guardBadgeInfo.label)}</span>`
    : "";

  let dependencyHtml = "";
  if (platform.dependency) {
    const dep = platform.dependency;
    const depName = dep.toolName ?? dep.name ?? "CLI";
    const depDetail = dep.expectedVersion
      ? `依赖：${depName} 目标 v${dep.expectedVersion} · 实测 ${
          dep.detectedVersion ?? dep.version
            ? `v${dep.detectedVersion ?? dep.version}`
            : dep.versionStatus === "disabled"
              ? "已禁用"
              : "未安装"
        }（${dep.locationLabel}）`
      : `依赖：${depName} ${
          dep.installed
            ? `${dep.version ?? dep.detectedVersion ? `v${dep.version ?? dep.detectedVersion} ` : ""}（${dep.locationLabel}）`
            : `未安装（${dep.locationLabel}）`
        }`;
    dependencyHtml = `<div class="sub-text platform-dep" data-testid="dependency-${escapeHtml(
      platform.id,
    )}"><span data-testid="dep-${escapeHtml(platform.id)}">${escapeHtml(depDetail)}</span></div>`;
  }

  const staleBannerHtml =
    platform.freshness === "stale" && platform.staleReason
      ? `<div class="card-callout card-callout-warn" role="status" data-testid="stale-banner-${escapeHtml(
          platform.id,
        )}">${escapeHtml(platform.staleReason)}</div>`
      : "";

  const platformErrorHtml =
    platform.error && platform.freshness !== "stale"
      ? `<div class="card-callout card-callout-danger platform-error" role="alert" data-testid="platform-error-${escapeHtml(
          platform.id,
        )}"><span data-testid="error-${escapeHtml(platform.id)}"><strong>异常 [${escapeHtml(
          platform.error.code,
        )}]：</strong>${escapeHtml(platform.error.message)}（可能扣费：${
          platform.error.possibleCharge ? "是" : "否"
        }）</span></div>`
      : "";

  const metricsHtml = platform.metrics
    .map((metric) => {
      const staleTag =
        metric.freshness === "stale"
          ? ` <span class="metric-stale-tag">陈旧</span>`
          : "";
      const sourceText =
        metric.freshness === "stale"
          ? `来源：${METRIC_SOURCE_LABELS[metric.source]} · ${METRIC_FRESHNESS_LABELS.stale}`
          : `来源：${METRIC_SOURCE_LABELS[metric.source]}`;
      const resetHtml = metric.resetDisplay
        ? `<div class="metric-meta">重置：${escapeHtml(metric.resetDisplay)}</div>`
        : "";
      const noFallbackHtml =
        metric.autoFallbackAllowed === false
          ? `<div class="metric-tag" data-testid="no-fallback-${escapeHtml(
              platform.id,
            )}-${escapeHtml(metric.key)}">默认不自动补扣</div>`
          : "";
      const noteHtml = metric.note
        ? `<div class="metric-note">${escapeHtml(metric.note)}</div>`
        : "";

      return `
      <div class="metric-box">
        <div class="metric-label">${escapeHtml(metric.label)}</div>
        <div class="metric-value" data-testid="metric-${escapeHtml(platform.id)}-${escapeHtml(
          metric.key,
        )}">${escapeHtml(metric.displayValue)}${staleTag}</div>
        <div class="metric-source">${escapeHtml(sourceText)}</div>
        ${resetHtml}
        ${noFallbackHtml}
        ${noteHtml}
      </div>
    `;
    })
    .join("");

  const balanceNoteHtml = platform.balanceDisclosure
    ? `<div class="sub-text" data-testid="balance-note-${escapeHtml(platform.id)}"><strong>余额说明：</strong>${escapeHtml(
        platform.balanceDisclosure,
      )}</div>`
    : "";

  const runtimesHtml = renderRuntimeList(
    platform.id,
    platform.runtimes,
    platform.runtimeListStatus,
  );

  const capabilityDisclaimerHtml = platform.capabilityDisclaimer
    ? `<div class="sub-text" data-testid="capability-note-${escapeHtml(platform.id)}"><strong>能力边界：</strong>${escapeHtml(
        platform.capabilityDisclaimer,
      )}</div>`
    : "";

  const colabReleasePendingHtml =
    platform.id === "colab" &&
    platform.colabReleasePendingAlerts &&
    platform.colabReleasePendingAlerts.length > 0
      ? `<div class="card-callout card-callout-danger colab-alert-box" role="alert" data-testid="colab-release-pending-alert">
          <div><strong>[RELEASE_PENDING] 待释放持续告警（${platform.colabReleasePendingAlerts.length} 个自建实例未证实停机）</strong></div>
          ${platform.colabReleasePendingAlerts
            .map(
              (a) => `
              <div class="sub-text">实例 [${escapeHtml(a.sessionName)}]${
                a.endpoint ? `（${escapeHtml(a.endpoint)}）` : ""
              } · ${escapeHtml(a.hardware)} · 任务 ${escapeHtml(a.jobId)}</div>
              <div class="sub-text">${escapeHtml(a.message)}</div>
              <ol class="manual-verify-list">
                ${a.manualVerifySteps.map((st) => `<li>${escapeHtml(st)}</li>`).join("")}
              </ol>
            `,
            )
            .join("")}
          <div class="official-row">
            ${
              state.canOpenLinks
                ? `<button type="button" class="btn-danger" data-action="open-link" data-url="${escapeHtml(
                    platform.colabReleasePendingAlerts[0]!.officialManageUrl,
                  )}" data-testid="btn-colab-card-release-manage">直达 Colab 官方管理页</button>`
                : ""
            }
            <span class="sub-text official-url">管理页：${escapeHtml(
              platform.colabReleasePendingAlerts[0]!.officialManageUrl,
            )}</span>
          </div>
        </div>`
      : "";

  const colabCalibrationHtml =
    platform.id === "colab" && platform.colabCalibration
      ? `<div class="colab-calibration-box" data-testid="colab-calibration-entry">
          <div class="card-head">
            <strong class="sub-section-label">受监督最小校准与执行能力</strong>
            <span class="badge ${
              platform.colabCalibration.windowsExecutionVerified ? "badge-ok" : "badge-warn"
            }" data-testid="colab-win-verify-badge">${escapeHtml(
              platform.colabCalibration.statusLabel,
            )}</span>
          </div>
          <div class="sub-text">${escapeHtml(platform.colabCalibration.guidance)}</div>
          ${
            !platform.colabCalibration.windowsExecutionVerified
              ? `<ul class="precondition-list">${platform.colabCalibration.recommendedSteps
                  .map((step) => `<li>${escapeHtml(step)}</li>`)
                  .join("")}</ul>`
              : ""
          }
        </div>`
      : "";

  const colabCardLongJobHtml =
    platform.id === "colab" && platform.colabActiveLongJob
      ? renderColabLongJobMonitorBox(state, platform.colabActiveLongJob, "colab-card-long-job")
      : "";

  const colabCardShortJobHtml =
    platform.id === "colab" &&
    platform.colabRecentShortJob &&
    (!platform.colabActiveLongJob ||
      platform.colabActiveLongJob.runtimeId !== platform.colabRecentShortJob.runtimeId)
      ? renderColabShortJobBox(state, platform.colabRecentShortJob, "colab-card-short-job")
      : "";

  const boundaryHtml = platform.verificationBoundary
    ? `<div class="platform-boundary" data-testid="boundary-${escapeHtml(platform.id)}">
        <div><strong>CLI 实测：</strong>${escapeHtml(
          platform.verificationBoundary.cliVerifiedItems.length > 0
            ? platform.verificationBoundary.cliVerifiedItems.join("、")
            : "无",
        )}</div>
        <div><strong>须到官网核对：</strong>${escapeHtml(
          platform.verificationBoundary.officialWebOnlyItems.length > 0
            ? platform.verificationBoundary.officialWebOnlyItems.join("、")
            : "无",
        )}</div>
      </div>`
    : "";

  const riskNoticeHtml = platform.riskNotice
    ? `<div class="platform-risk-note" data-testid="risk-${escapeHtml(
        platform.id,
      )}">${escapeHtml(platform.riskNotice)}</div>`
    : "";

  const missingHtml =
    platform.missingPreconditions.length > 0
      ? `<ul class="precondition-list">${platform.missingPreconditions
          .map((item) => `<li>${escapeHtml(item)}</li>`)
          .join("")}</ul>`
      : "";

  const openLinkAction = state.canOpenLinks
    ? `<button type="button" class="btn-subtle" data-action="open-link" data-url="${escapeHtml(
        platform.officialUrl,
      )}">打开官网核对</button>`
    : "";

  const officialFooterHtml = `<div class="official-row">
    ${openLinkAction}
    <span class="sub-text official-url">官方入口：${escapeHtml(platform.officialUrl)}</span>
  </div>`;

  const flowImagesHtml =
    platform.id === "flow"
      ? renderFlowImageItemsSection(state, platform.flowImageItems, "overview")
      : "";

  const flowVideoDisabledHtml =
    platform.id === "flow" && platform.flowVideoDisabled
      ? `<div class="card-callout card-callout-warn" role="status" data-testid="overview-flow-video-disabled"><strong>Flow 视频独立降级：</strong>${escapeHtml(
          platform.flowVideoDisabledReason ??
            "Flow 视频生成功能已单独关闭；Flow 按张生图与只读查询不受影响。",
        )}</div>`
      : "";

  const flowVideosHtml =
    platform.id === "flow"
      ? renderFlowVideoItemsSection(state, platform.flowVideoItems, "overview")
      : "";

  const expandedFlowClass =
    (platform.id === "flow" &&
      ((platform.flowImageItems && platform.flowImageItems.length > 0) ||
        (platform.flowVideoItems && platform.flowVideoItems.length > 0))) ||
    (platform.id === "colab" && Boolean(platform.colabActiveLongJob))
      ? " card-span-full"
      : "";

  return `
    <article class="card${expandedFlowClass}" data-testid="platform-card-${escapeHtml(platform.id)}">
      <div class="card-head">
        <h2 class="card-title">${escapeHtml(platform.displayName)}</h2>
        <div class="badge-group">
          <span class="badge ${statusBadgeClass}">${escapeHtml(platform.connectionStatusLabel)}</span>
          <span class="badge badge-neutral">能力：${escapeHtml(platform.capabilityLevelLabel)}</span>
          ${staleBadgeHtml}
          ${guardBadgeHtml}
        </div>
      </div>
      <div class="sub-text" data-testid="platform-meta-${escapeHtml(platform.id)}">
        账号：${escapeHtml(platform.accountAlias)} · 数据来源：${escapeHtml(
          platform.dataSourceLabel,
        )} · 采样：${escapeHtml(
          platform.sampledAt ? `${formatShortTime(platform.sampledAt)} (${platform.sampledAt})` : "尚未采样",
        )}
      </div>
      ${dependencyHtml}
      ${staleBannerHtml}
      ${colabReleasePendingHtml}
      ${platformErrorHtml}
      <div class="metrics-grid">${metricsHtml}</div>
      ${flowVideoDisabledHtml}
      ${flowImagesHtml}
      ${flowVideosHtml}
      ${balanceNoteHtml}
      ${runtimesHtml}
      ${colabCardLongJobHtml}
      ${colabCardShortJobHtml}
      ${colabCalibrationHtml}
      ${capabilityDisclaimerHtml}
      ${boundaryHtml}
      ${riskNoticeHtml}
      ${missingHtml}
      <p class="sub-text"><strong>下一步：</strong>${escapeHtml(platform.nextStep)}</p>
      ${officialFooterHtml}
    </article>
  `;
}

function renderAttachmentManifestItems(attachments: readonly AiStudioAttachmentManifestItem[]): string {
  if (attachments.length === 0) {
    return `<p class="sub-text">当前草稿暂无拟外发本地附件（外发上传次数：0）。</p>`;
  }

  return `
    <ul class="attachment-list" data-testid="aistudio-attachment-manifest">
      ${attachments
        .map(
          (att) => `
          <li class="attachment-item">
            <div class="card-head">
              <span class="attachment-name">${escapeHtml(att.fileName)}</span>
              <span class="badge badge-ok">仅本地预检 · 未上传</span>
            </div>
            <div class="sub-text">
              类型 ${escapeHtml(att.mimeType)} (${escapeHtml(att.extension)}) · 大小 ${escapeHtml(
                formatBytes(att.sizeBytes),
              )} · SHA-256 ${escapeHtml(att.sha256.slice(0, 12))}…
            </div>
          </li>
        `,
        )
        .join("")}
    </ul>
  `;
}

function permitStatusBadgeClass(status: AiStudioStepPermitView["status"]): string {
  if (status === "completed_verified") return "badge-ok";
  if (status === "reconciling" || status === "revoked" || status === "expired") return "badge-danger";
  return "badge-warn";
}

function renderAiStudioAutomationBox(
  autoCap: AiStudioAutomationCapabilitySummary | undefined,
): string {
  if (!autoCap) {
    return "";
  }

  const reconcilingPermits = autoCap.recentPermits.filter((p) => p.status === "reconciling");
  const fallbackPermits = autoCap.recentPermits.filter((p) => p.status === "fallback_handoff");
  const recentToShow = autoCap.recentPermits.slice(0, 3);

  const reconcilingBannerHtml =
    reconcilingPermits.length > 0
      ? `<div class="banner banner-danger" role="alert" data-testid="aistudio-reconciling-warning">
          <strong>【待对账防重复提交警告】</strong>有 ${reconcilingPermits.length} 项 Playground 自动提交后失联或待核清（${escapeHtml(
            reconcilingPermits.map((p) => p.permitId).join("、"),
          )}）：请求可能已在 Playground 提交，请先在原页面核对生成历史或回读原结果，<strong>切勿盲目重复提交</strong>！
        </div>`
      : "";

  const fallbackBannerHtml =
    fallbackPermits.length > 0
      ? `<div class="banner banner-warn" role="status" data-testid="aistudio-auto-fallback-notice">
          <strong>自动运行提交前安全降级转人工（${fallbackPermits.length} 项 · 自动提交 0 次 · 付费 API 0 次）：</strong>
          ${fallbackPermits
            .slice(0, 2)
            .map(
              (p) =>
                `<div class="sub-text">[${escapeHtml(p.fallbackReasonCode ?? "FALLBACK")}] 许可 ${escapeHtml(
                  p.permitId,
                )}：${escapeHtml(p.fallbackReason ?? "已无损转为人工网页接手。")}</div>`,
            )
            .join("")}
        </div>`
      : "";

  const permitsListHtml =
    recentToShow.length > 0
      ? `<ul class="permit-list" data-testid="aistudio-permit-list">
          ${recentToShow
            .map(
              (p) => `
              <li class="permit-item" data-testid="aistudio-permit-${escapeHtml(p.permitId)}" data-permit-status="${escapeHtml(
                p.status,
              )}">
                <div class="card-head">
                  <strong>许可 ${escapeHtml(p.permitId)}（${escapeHtml(p.targetModel)}）</strong>
                  <div class="badge-group">
                    <span class="badge ${permitStatusBadgeClass(p.status)}">${escapeHtml(
                      p.statusLabel,
                    )}</span>
                    ${
                      p.verificationSourceLabel
                        ? `<span class="badge badge-ok">${escapeHtml(p.verificationSourceLabel)}</span>`
                        : ""
                    }
                  </div>
                </div>
                <div class="sub-text">
                  绑定账号 ${escapeHtml(p.expectedAccountAlias)} · 附件 ${
                    p.boundAttachments.length
                  } 项 · 配额 ${p.consumedSubmissions}/${p.maxSubmissions} · 上传前复查 ${
                    p.preUploadCheckedAt ? escapeHtml(formatShortTime(p.preUploadCheckedAt)) : "未执行"
                  } · 提交前复查 ${
                    p.preSubmitCheckedAt ? escapeHtml(formatShortTime(p.preSubmitCheckedAt)) : "未执行"
                  }${p.completedAt ? ` · 完成 ${escapeHtml(formatShortTime(p.completedAt))}` : ""}
                </div>
                ${
                  p.fallbackReason
                    ? `<div class="sub-text">说明：${escapeHtml(p.fallbackReason)}</div>`
                    : ""
                }
              </li>
            `,
            )
            .join("")}
        </ul>`
      : "";

  return `
    <div class="auto-capability-box" data-testid="aistudio-auto-capability">
      <div class="card-head">
        <strong>AI Studio 能力等级与一次性步骤许可</strong>
        <div class="badge-group">
          <span class="badge ${autoCap.autoRunEnabled ? "badge-ok" : "badge-warn"}" data-testid="aistudio-auto-level-badge">${escapeHtml(
            autoCap.autoRunEnabled ? "已核实普通会话可自动分析" : "需网页接手",
          )}</span>
          <span class="badge badge-neutral" data-testid="aistudio-live-online-badge">真实在线：未实测</span>
        </div>
      </div>
      <div class="sub-text" data-testid="aistudio-auto-status-text">${escapeHtml(
        autoCap.capabilityStatusLabel,
      )} · 许可绑定：${autoCap.permitBindingReliable ? "可靠" : "未核实"} · 防重锁：${
        autoCap.antiDuplicateGuardAvailable ? "就绪" : "不可用"
      }</div>
      ${
        autoCap.disabledReason
          ? `<div class="sub-text">${escapeHtml(autoCap.disabledReason)}</div>`
          : ""
      }
      <div class="sub-text">
        已自动完成 ${autoCap.completedAutoCount} · 降级转人工 ${autoCap.fallbackToHandoffCount} · 提交后待对账 ${
          autoCap.reconcilingPermitsCount
        }
      </div>
      ${reconcilingBannerHtml}
      ${fallbackBannerHtml}
      ${permitsListHtml}
    </div>
  `;
}

function renderAiStudioCard(
  state: PanelViewState,
  snapshot: HubSnapshot,
  platform: PlatformStatusSummary,
  ai: AiStudioOverviewDetail,
): string {
  const projectResolved = snapshot.projectResolution === "resolved" && snapshot.activeProject !== null;
  const statusBadgeClass =
    platform.connectionStatus === "connected"
      ? "badge-ok"
      : platform.connectionStatus === "disconnected"
        ? "badge-danger"
        : "badge-warn";

  const billingBadgeClass =
    ai.billingState === "free_tier_verified"
      ? "badge-ok"
      : ai.billingState === "paid_key_detected"
        ? "badge-danger"
        : "badge-warn";

  const metricsHtml = platform.metrics
    .map(
      (metric) => `
      <div class="metric-box">
        <div class="metric-label">${escapeHtml(metric.label)}</div>
        <div class="metric-value" data-testid="metric-aistudio-${escapeHtml(metric.key)}">${escapeHtml(
          metric.displayValue,
        )}</div>
        <div class="metric-source">来源：${escapeHtml(METRIC_SOURCE_LABELS[metric.source])}</div>
      </div>
    `,
    )
    .join("");

  const riskBlocksHtml =
    ai.riskBlocks.length > 0
      ? `
      <div class="risk-stack" role="alert" data-testid="aistudio-risk-blocks">
        ${ai.riskBlocks
          .map(
            (block) => `
            <div class="banner ${
              block.category === "paid_key_detected" || block.category === "login_challenge"
                ? "banner-danger"
                : "banner-warn"
            }" data-testid="aistudio-risk-${escapeHtml(block.category)}">
              <div class="risk-title"><strong>阻断项：${escapeHtml(block.title)}</strong>（可能产生账单：${
                block.possibleCharge ? "是" : "否"
              } · 付费 API 回退：0）</div>
              <p class="risk-detail">${escapeHtml(block.reason)}</p>
              <p class="risk-detail"><strong>建议处理：</strong>${escapeHtml(block.nextAction)}</p>
            </div>
          `,
          )
          .join("")}
      </div>
    `
      : "";

  const quotaSeparationNote = `
    <div class="quota-split-note" data-testid="aistudio-quota-split">
      <span><strong>网页可见限额：</strong>${escapeHtml(ai.webVisibleLimit.displayText)}（${escapeHtml(
        METRIC_SOURCE_LABELS[ai.webVisibleLimit.source],
      )}）</span>
      <span><strong>本机今日计数：</strong>${ai.localDailyCountForModel.count} 次 · ${escapeHtml(
        ai.localDailyCountForModel.model,
      )}（本机计数，不代表平台总剩余）</span>
    </div>
  `;

  const missingHtml =
    ai.riskBlocks.length === 0 && platform.missingPreconditions.length > 0
      ? `<ul class="precondition-list">${platform.missingPreconditions
          .map((item) => `<li>${escapeHtml(item)}</li>`)
          .join("")}</ul>`
      : "";

  const playgroundButtonHtml = state.canOpenLinks
    ? `<button
        type="button"
        id="btn-aistudio-open-playground"
        class="btn-subtle"
        data-testid="aistudio-open-playground"
        data-action="open-link"
        data-url="${escapeHtml(ai.purePlaygroundUrl)}"
      >打开普通 Playground</button>`
    : `<span class="sub-text" data-testid="aistudio-open-playground">纯净入口：${escapeHtml(
        ai.purePlaygroundUrl,
      )}</span>`;

  const draftActionButtons =
    projectResolved && state.canCallServerTools
      ? `
        <button
          type="button"
          id="btn-aistudio-new-draft"
          class="btn-primary"
          data-testid="aistudio-new-draft"
          data-action="aistudio-new-draft"
          ${state.busy ? "disabled" : ""}
        >新建本地草稿</button>
        <button
          type="button"
          id="btn-aistudio-toggle-drafts"
          class="btn-subtle"
          data-testid="aistudio-toggle-drafts"
          data-action="aistudio-toggle-workbench"
          ${state.busy ? "disabled" : ""}
        >${state.aiStudioWorkbenchOpen || state.aiStudioEditorOpen ? "收起草稿区" : `本地草稿 (${ai.draftCount})`}</button>
      `
      : "";

  const showDraftSection =
    projectResolved &&
    (state.aiStudioWorkbenchOpen || state.aiStudioEditorOpen || ai.drafts.length > 0);

  const savedDraftsHtml =
    ai.drafts.length > 0
      ? `
      <div class="draft-list" data-testid="aistudio-draft-list">
        ${ai.drafts
          .map((draft) => {
            const isEditing = state.aiStudioEditorOpen && state.editingDraftId === draft.draftId;
            return `
              <div class="draft-item" data-testid="aistudio-draft-item-${escapeHtml(draft.draftId)}">
                <div class="card-head">
                  <strong class="draft-item-title">${escapeHtml(draft.title)}</strong>
                  <div class="badge-group">
                    <span class="badge ${draft.viewState === "open" ? "badge-ok" : "badge-neutral"}">
                      ${draft.viewState === "open" ? "编辑中" : "已关闭可找回"}
                    </span>
                    <span class="badge badge-neutral">附件 ${draft.attachmentCount}</span>
                  </div>
                </div>
                <div class="sub-text">
                  模型 ${escapeHtml(draft.targetModel)} · ${draft.promptCharCount} 字 · 更新 ${escapeHtml(
                    formatShortTime(draft.updatedAt),
                  )}
                </div>
                <div class="sub-text">摘要：${escapeHtml(draft.promptPreview)}</div>
                ${
                  draft.attachments.length > 0
                    ? `<div class="sub-text">拟外发附件：${draft.attachments
                        .map((a) => `${escapeHtml(a.fileName)} (${escapeHtml(formatBytes(a.sizeBytes))})`)
                        .join("、")}</div>`
                    : ""
                }
                <div class="draft-item-actions">
                  <button
                    type="button"
                    class="btn-subtle"
                    data-action="aistudio-reopen-draft"
                    data-draft-id="${escapeHtml(draft.draftId)}"
                    data-testid="aistudio-reopen-draft"
                    ${state.busy ? "disabled" : ""}
                  >${isEditing ? "当前正在编辑" : "找回草稿"}</button>
                </div>
              </div>
            `;
          })
          .join("")}
      </div>
    `
      : `<p class="sub-text">当前项目尚未保存 AI Studio 分析草稿。点击「新建本地草稿」即可准备提示词与拟外发附件清单。</p>`;

  const draftEditorHtml = state.aiStudioEditorOpen
    ? `
      <form id="aistudio-draft-form" class="draft-form" data-testid="aistudio-draft-editor">
        <div class="card-head">
          <strong>${state.editingDraftId ? `编辑已保存草稿（${escapeHtml(state.editingDraftId)}）` : "新建本地分析草稿"}</strong>
          <span class="badge badge-ok">零上传 · 零运行</span>
        </div>
        ${
          state.aiStudioError
            ? `<div class="banner banner-danger" role="alert" data-testid="aistudio-draft-error">${escapeHtml(
                state.aiStudioError,
              )}</div>`
            : ""
        }
        <label class="form-field">
          <span class="sub-text">草稿标题</span>
          <input
            id="aistudio-draft-title"
            name="draftTitle"
            class="text-input"
            type="text"
            maxlength="120"
            placeholder="例如：角色服装与配色特征提取"
            value="${escapeHtml(state.draftTitleInput)}"
            ${state.busy ? "disabled" : ""}
          >
        </label>
        <label class="form-field">
          <span class="sub-text">目标模型</span>
          <input
            id="aistudio-draft-model"
            name="draftModel"
            class="text-input"
            type="text"
            maxlength="80"
            placeholder="例如：gemini-2.5-pro"
            value="${escapeHtml(state.draftModelInput)}"
            ${state.busy ? "disabled" : ""}
          >
        </label>
        <label class="form-field">
          <span class="sub-text">分析提示词（仅本地保存并自动脱敏，不自动提交）</span>
          <textarea
            id="aistudio-draft-prompt"
            name="draftPrompt"
            class="text-area"
            rows="3"
            placeholder="输入要准备的分析提示词…"
            ${state.busy ? "disabled" : ""}
          >${escapeHtml(state.draftPromptInput)}</textarea>
        </label>
        <label class="form-field">
          <span class="sub-text">拟外发本地附件路径（每行一个绝对路径，留空则保留现有预检清单）</span>
          <textarea
            id="aistudio-draft-attachments"
            name="draftAttachments"
            class="text-area"
            rows="2"
            placeholder="例如：D:\\Assets\\ref_character.png（自动拦截 .env / .pem / Cookie / .. 穿越）"
            ${state.busy ? "disabled" : ""}
          >${escapeHtml(state.draftAttachmentsInput)}</textarea>
        </label>
        <div class="action-row">
          <button
            type="submit"
            id="btn-aistudio-save-draft"
            class="btn-primary"
            data-testid="aistudio-save-draft-btn"
            ${state.busy ? "disabled" : ""}
          >${state.busy ? "保存中…" : "保存草稿"}</button>
          <button
            type="button"
            id="btn-aistudio-close-draft"
            class="btn-subtle"
            data-action="aistudio-close-draft"
            data-testid="aistudio-close-draft-btn"
            ${state.busy ? "disabled" : ""}
          >关闭草稿视图</button>
        </div>
        ${
          state.activeDraftDetail
            ? `
            <div class="manifest-box">
              <div class="sub-text"><strong>拟发送附件预检清单（${state.activeDraftDetail.attachmentCount} 项）</strong></div>
              ${renderAttachmentManifestItems(state.activeDraftDetail.attachments)}
            </div>
          `
            : ""
        }
      </form>
    `
    : "";

  const workbenchHtml = showDraftSection
    ? `
      <div class="draft-workbench" data-testid="aistudio-draft-workbench">
        <div class="card-head">
          <span class="sub-text"><strong>项目内本地草稿与附件预检</strong>（${escapeHtml(
            snapshot.activeProject?.alias ?? "",
          )}）</span>
          <span class="sub-text">外发上传 ${ai.counters.externalUploadCount} · 运行 ${ai.counters.webRunCount} · 付费 API ${ai.counters.paidApiFallbackCount}</span>
        </div>
        ${draftEditorHtml}
        ${savedDraftsHtml}
      </div>
    `
    : !projectResolved
      ? `<p class="sub-text">确认当前项目后可在本项目内新建、关闭与找回 AI Studio 本地草稿及附件预检清单。</p>`
      : "";

  const pendingHandoffsHtml =
    projectResolved && ai.pendingHandoffs && ai.pendingHandoffs.length > 0
      ? `
      <div class="handoff-box" data-testid="aistudio-pending-handoffs">
        <div class="card-head">
          <strong>待人工网页接手工作流步骤（${ai.pendingHandoffs.length}）</strong>
          <span class="badge badge-warn">外发上传 0 · 自动提交 0 · 付费 API 0</span>
        </div>
        ${ai.pendingHandoffs
          .map(
            (h) => `
            <div class="handoff-summary-box" data-testid="aistudio-card-handoff-${escapeHtml(h.handoffRef)}">
              <div class="card-head">
                <strong>${escapeHtml(h.draftTitle)}</strong>
                <span class="badge badge-warn">等待网页接手 · ${escapeHtml(h.handoffRef)}</span>
              </div>
              <div class="sub-text">
                任务 ${escapeHtml(h.jobId)} / ${escapeHtml(h.stepId)} · 期望账号 ${escapeHtml(
                  h.expectedAccountAlias,
                )} · 模型 ${escapeHtml(h.targetModel)} · 计费 ${escapeHtml(h.billingStateLabel)}
              </div>
              <div class="sub-text">
                拟外发附件（${h.attachments.length} 项）：${
                  h.attachments.length > 0
                    ? h.attachments
                        .map(
                          (a) =>
                            `${escapeHtml(a.fileName)} (${escapeHtml(formatBytes(a.sizeBytes))}, ${escapeHtml(
                              a.sha256.slice(0, 10),
                            )}…)`,
                        )
                        .join("、")
                    : "无附件"
                }
              </div>
              <div class="action-row">
                <button
                  type="button"
                  class="btn-subtle"
                  data-action="copy-handoff-prompt"
                  data-handoff-ref="${escapeHtml(h.handoffRef)}"
                  data-testid="aistudio-card-copy-prompt-${escapeHtml(h.handoffRef)}"
                  ${state.busy ? "disabled" : ""}
                >${state.copiedHandoffRef === h.handoffRef ? "已复制提示词" : "复制提示词"}</button>
                ${
                  state.canOpenLinks
                    ? `<button
                        type="button"
                        class="btn-subtle"
                        data-action="open-link"
                        data-url="${escapeHtml(h.purePlaygroundUrl)}"
                      >打开普通 Playground</button>`
                    : ""
                }
                <button
                  type="button"
                  class="btn-primary"
                  data-action="goto-handoff-task"
                  data-handoff-ref="${escapeHtml(h.handoffRef)}"
                  data-testid="aistudio-card-goto-import-${escapeHtml(h.handoffRef)}"
                  ${state.busy ? "disabled" : ""}
                >粘贴并导入结果</button>
              </div>
            </div>
          `,
          )
          .join("")}
      </div>
    `
      : "";

  const autoCapabilityHtml = renderAiStudioAutomationBox(ai.automationCapability);

  const expandedClass =
    state.aiStudioEditorOpen ||
    state.aiStudioWorkbenchOpen ||
    ai.riskBlocks.length > 0 ||
    (ai.pendingHandoffs && ai.pendingHandoffs.length > 0) ||
    Boolean(ai.automationCapability && ai.automationCapability.recentPermits.length > 0)
      ? " card-span-full"
      : "";

  return `
    <article class="card${expandedClass}" data-testid="platform-card-aistudio">
      <div class="card-head">
        <h2 class="card-title">${escapeHtml(platform.displayName)}</h2>
        <div class="badge-group">
          <span class="badge ${statusBadgeClass}">${escapeHtml(platform.connectionStatusLabel)}</span>
          <span class="badge ${billingBadgeClass}" data-testid="aistudio-billing-badge">${escapeHtml(
            ai.billingStateLabel,
          )}</span>
          <span class="badge badge-neutral" data-testid="aistudio-capability-badge">能力：${escapeHtml(platform.capabilityLevelLabel)}</span>
        </div>
      </div>
      <div class="sub-text">
        <span data-testid="aistudio-account-alias">账号：${escapeHtml(platform.accountAlias)}</span>
        · <span data-testid="aistudio-selected-model">模型：${escapeHtml(ai.selectedModelDisplay)}</span>
        · 来源：${escapeHtml(platform.dataSourceLabel)}
        · 采样：${escapeHtml(formatShortTime(platform.sampledAt))}
      </div>
      <div class="metrics-grid">${metricsHtml}</div>
      ${quotaSeparationNote}
      ${autoCapabilityHtml}
      ${riskBlocksHtml}
      ${pendingHandoffsHtml}
      ${missingHtml}
      <p class="sub-text"><strong>下一步：</strong>${escapeHtml(platform.nextStep)}</p>
      <div class="action-row">
        ${playgroundButtonHtml}
        ${draftActionButtons}
      </div>
      <div class="sub-text">纯净入口：${escapeHtml(ai.purePlaygroundUrl)}（不含提示词或凭据）</div>
      ${workbenchHtml}
    </article>
  `;
}

function renderTasksPanel(state: PanelViewState, snapshot: HubSnapshot): string {
  const configuredBudgets = snapshot.policy.budgets.filter((b) => b.configured);

  const budgetLinkageHtml =
    snapshot.activeProject && configuredBudgets.length > 0
      ? `
        <section class="card" data-testid="tasks-budget-linkage" aria-labelledby="tasks-budget-title">
          <div class="card-head">
            <h3 id="tasks-budget-title" class="card-title">预算占用实时联动（已用 / 在途预留 / 可再分配）</h3>
            <span class="badge badge-neutral">账号：${escapeHtml(
              snapshot.policy.accountAlias ?? "未绑定",
            )} · 策略 v${snapshot.policy.policyVersion}</span>
          </div>
          <div class="budget-linkage-grid">
            ${configuredBudgets
              .map(
                (b) => `
                <div class="tier-cell" data-testid="tasks-unit-${escapeHtml(b.platform)}-${escapeHtml(
                  b.unitKey,
                )}">
                  <span>${escapeHtml(b.platformLabel)} · ${escapeHtml(b.unitLabel)}</span>
                  <strong>可用 ${escapeHtml(b.allocatableDisplay)}</strong>
                  <span>已用 ${escapeHtml(b.accountUsedDisplay)} · 预留 ${escapeHtml(
                    b.accountReservedDisplay,
                  )}</span>
                </div>
              `,
              )
              .join("")}
          </div>
        </section>
      `
      : "";

  const jobsHtml =
    snapshot.activeProject === null
      ? `<p class="sub-text">尚未确认当前项目，已屏蔽任何项目的任务列表与产物。</p>`
      : snapshot.tasks.recentJobs.length > 0
        ? `<div class="panel-stack" data-testid="job-list">${snapshot.tasks.recentJobs
            .map((job) => renderJobCard(state, job))
            .join("")}</div>`
        : `<p class="sub-text" data-testid="job-list-empty">当前项目尚无执行记录。可先通过 hub_plan 预检，再点击下方按钮或调用 hub_submit 在预算内自主执行模拟任务。</p>`;

  const plansPreviewHtml =
    snapshot.activeProject && snapshot.policy.recentPlans.length > 0
      ? `
        <section class="card" data-testid="tasks-recent-plans" aria-labelledby="tasks-plans-title">
          <div class="card-head">
            <h3 id="tasks-plans-title" class="card-title">最近预检计划</h3>
            <span class="badge badge-neutral">策略 v${snapshot.policy.policyVersion}</span>
          </div>
          <div class="panel-stack">
            ${snapshot.policy.recentPlans
              .slice(0, 3)
              .map((plan) => renderCompactPlanCard(state, plan, snapshot.policy.policyVersion))
              .join("")}
          </div>
        </section>
      `
      : "";

  const eventsHtml =
    snapshot.activeProject === null
      ? `<p class="sub-text">尚未确认当前项目，已屏蔽任何项目的任务与历史事件。</p>`
      : snapshot.tasks.recentEvents.length > 0
        ? `<ul class="event-list" data-testid="project-events">${snapshot.tasks.recentEvents
            .map(
              (ev) =>
                `<li class="event-item"><span>${escapeHtml(ev.summary)}</span> <span class="sub-text">(${escapeHtml(
                  formatShortTime(ev.createdAt),
                )})</span></li>`,
            )
            .join("")}</ul>`
        : `<p class="sub-text">当前项目暂无历史记录。</p>`;

  const historyCleanupCardHtml = snapshot.activeProject
    ? renderTasksHistoryCleanupCard(state, snapshot)
    : "";

  const hasRealOrMixedJobs = snapshot.tasks.recentJobs.some(
    (j) => j.safetyAudit.executionMode !== "simulated",
  );
  const modeSummaryBadgeText = hasRealOrMixedJobs
    ? `多渠道核验模式 · 真实外部提交 ${snapshot.tasks.externalSubmissionCount}`
    : `受控模拟模式 · 真实外部提交 ${snapshot.tasks.externalSubmissionCount}`;

  return `
    <section id="panel-tasks" role="tabpanel" aria-labelledby="tab-tasks" class="panel-stack">
      <div class="card">
        <div class="card-head">
          <h2 class="card-title">项目任务与自主调度摘要</h2>
          <span class="badge ${hasRealOrMixedJobs ? "badge-warn" : "badge-ok"}">${escapeHtml(modeSummaryBadgeText)}</span>
        </div>
        <div class="stat-strip">
          <div class="metric-box">
            <div class="metric-label">等待接手</div>
            <div class="metric-value" data-testid="tasks-waiting-handoff-count">${snapshot.tasks.waitingHandoffCount}</div>
          </div>
          <div class="metric-box">
            <div class="metric-label">执行中</div>
            <div class="metric-value" data-testid="tasks-active-count">${snapshot.tasks.activeCount}</div>
          </div>
          <div class="metric-box">
            <div class="metric-label">已暂停</div>
            <div class="metric-value" data-testid="tasks-paused-count">${snapshot.tasks.pausedCount}</div>
          </div>
          <div class="metric-box">
            <div class="metric-label">已完成</div>
            <div class="metric-value" data-testid="tasks-completed-count">${snapshot.tasks.completedCount}</div>
          </div>
          <div class="metric-box">
            <div class="metric-label">已拦截</div>
            <div class="metric-value" data-testid="tasks-blocked-count">${snapshot.tasks.blockedCount}</div>
          </div>
          <div class="metric-box">
            <div class="metric-label">已取消</div>
            <div class="metric-value" data-testid="tasks-cancelled-count">${snapshot.tasks.cancelledCount}</div>
          </div>
          <div class="metric-box">
            <div class="metric-label">待对账</div>
            <div class="metric-value" data-testid="tasks-reconciling-count">${snapshot.tasks.reconcilingCount}</div>
          </div>
          <div class="metric-box">
            <div class="metric-label">真实外部提交</div>
            <div class="metric-value">${snapshot.tasks.externalSubmissionCount}</div>
          </div>
        </div>
        <p class="sub-text">${escapeHtml(snapshot.tasks.notice)}</p>
      </div>
      ${budgetLinkageHtml}
      <section class="card" aria-labelledby="jobs-section-title">
        <div class="card-head">
          <h3 id="jobs-section-title" class="card-title">当前项目任务列表</h3>
          <span class="badge badge-neutral">共 ${snapshot.tasks.recentJobs.length} 项</span>
        </div>
        ${jobsHtml}
      </section>
      ${plansPreviewHtml}
      ${historyCleanupCardHtml}
      <div class="card">
        <div class="card-head">
          <h3 class="card-title">当前项目审计记录</h3>
          <span class="badge badge-ok">${escapeHtml(snapshot.activeProject?.alias ?? "未选定")}</span>
        </div>
        ${eventsHtml}
      </div>
    </section>
  `;
}

function phaseStatusText(status: "pending" | "running" | "completed" | "failed" | "warning"): string {
  switch (status) {
    case "completed":
      return "已完成";
    case "running":
      return "进行中";
    case "failed":
      return "失败";
    case "warning":
      return "告警";
    default:
      return "待执行";
  }
}

function phaseBadgeClass(status: "pending" | "running" | "completed" | "failed" | "warning"): string {
  if (status === "completed") return "badge-ok";
  if (status === "failed") return "badge-danger";
  if (status === "running" || status === "warning") return "badge-warn";
  return "badge-neutral";
}

function renderColabReleaseEvidenceBox(
  state: PanelViewState,
  evidence: ColabReleaseEvidenceView,
  testId: string,
): string {
  if (evidence.verified) {
    return `
      <div class="colab-evidence-box colab-evidence-ok" data-testid="${escapeHtml(testId)}">
        <div class="card-head">
          <strong>后端释放确认证据</strong>
          <span class="badge badge-ok">后端 sessions 已证实释放</span>
        </div>
        <div class="sub-text">核实时间：${escapeHtml(
          evidence.verifiedAt ? `${formatShortTime(evidence.verifiedAt)} (${evidence.verifiedAt})` : "已核实",
        )}${
          evidence.unrelatedSessionsPreservedCount !== null
            ? ` · 无关实例保持原状：${evidence.unrelatedSessionsPreservedCount} 个`
            : ""
        }</div>
        ${
          evidence.usageBeforeCu !== null || evidence.usageAfterCu !== null
            ? `<div class="sub-text">账户总 CU 对照：运行前 ${
                evidence.usageBeforeCu !== null ? `${evidence.usageBeforeCu.toFixed(2)} CU` : "未知"
              } → 释放后 ${
                evidence.usageAfterCu !== null ? `${evidence.usageAfterCu.toFixed(2)} CU` : "未知"
              }${
                evidence.usageAfterBurnRateCuPerHour !== null
                  ? ` · 释放后速率 ${evidence.usageAfterBurnRateCuPerHour.toFixed(2)} CU/h`
                  : ""
              }</div>`
            : ""
        }
        <div class="sub-text">${escapeHtml(evidence.summary)}</div>
      </div>
    `;
  }

  return `
    <div class="colab-evidence-box colab-evidence-danger" role="alert" data-testid="${escapeHtml(testId)}">
      <div class="card-head">
        <strong>RELEASE_PENDING 待释放持续告警</strong>
        <span class="badge badge-danger">停机未证实 · 禁止标为完成/速率归零</span>
      </div>
      <div class="sub-text">${escapeHtml(evidence.summary)}</div>
      ${
        evidence.manualVerifySteps.length > 0
          ? `<ol class="manual-verify-list">${evidence.manualVerifySteps
              .map((s) => `<li>${escapeHtml(s)}</li>`)
              .join("")}</ol>`
          : ""
      }
      <div class="official-row">
        ${
          state.canOpenLinks
            ? `<button type="button" class="btn-danger" data-action="open-link" data-url="${escapeHtml(
                evidence.officialManageUrl,
              )}" data-testid="btn-release-evidence-manage">打开 Colab 官方管理页</button>`
            : ""
        }
        <span class="sub-text official-url">官方管理页：${escapeHtml(evidence.officialManageUrl)}</span>
      </div>
    </div>
  `;
}

function renderColabLongJobMonitorBox(
  state: PanelViewState,
  mon: ColabLongJobMonitorView,
  testId: string,
): string {
  const stateBadgeClass =
    mon.supervisionState === "completed"
      ? "badge-ok"
      : mon.supervisionState === "release_pending" || mon.supervisionState === "failed"
        ? "badge-danger"
        : "badge-warn";

  const reportBadgeClass =
    mon.trainingReportKind === "smoke_trial_passed" ||
    mon.trainingReportKind === "full_training_completed"
      ? "badge-ok"
      : "badge-warn";

  const latestCkptHtml = mon.latestCheckpoint
    ? `<div class="colab-ckpt-box" data-testid="${escapeHtml(testId)}-checkpoint">
        <div class="card-head">
          <strong>最近已保存检查点：${escapeHtml(mon.latestCheckpoint.fileName)}</strong>
          <span class="badge ${
            mon.latestCheckpoint.archiveStatus === "archived_verified" &&
            mon.latestCheckpoint.digestMatched
              ? "badge-ok"
              : "badge-danger"
          }">${
            mon.latestCheckpoint.archiveStatus === "archived_verified" &&
            mon.latestCheckpoint.digestMatched
              ? "摘要比对一致"
              : mon.latestCheckpoint.archiveStatus === "disk_full"
                ? "磁盘不足未落盘"
                : "下载/校验异常"
          }</span>
        </div>
        <div class="sub-text">
          第 ${mon.latestCheckpoint.epoch ?? "?"} 轮 · step ${mon.latestCheckpoint.trainStep ?? "?"} · 大小 ${escapeHtml(
            formatBytes(mon.latestCheckpoint.sizeBytes),
          )} · 短 SHA-256 <code>${escapeHtml(mon.latestCheckpoint.shortSha256)}</code> · 保存于 ${escapeHtml(
            formatShortTime(mon.latestCheckpoint.savedAt),
          )}
        </div>
        <div class="sub-text">${escapeHtml(mon.latestCheckpoint.note)}</div>
      </div>`
    : `<div class="colab-ckpt-box" data-testid="${escapeHtml(
        testId,
      )}-checkpoint"><span class="sub-text">最近已保存检查点：尚无已归档检查点</span></div>`;

  const logsHtml =
    mon.recentLogs.length > 0
      ? `<ul class="colab-log-tail" data-testid="${escapeHtml(testId)}-logs">${mon.recentLogs
          .slice(-4)
          .map((line) => `<li>${escapeHtml(line)}</li>`)
          .join("")}</ul>`
      : "";

  const reportHtml = mon.trainingReportKindLabel
    ? `<div class="colab-report-kind-box" data-testid="${escapeHtml(
        testId,
      )}-report-kind" data-report-kind="${escapeHtml(mon.trainingReportKind ?? "")}">
        <div class="card-head">
          <strong>交付报告分类</strong>
          <span class="badge ${reportBadgeClass}">${escapeHtml(mon.trainingReportKindLabel)}</span>
        </div>
        ${
          mon.trainingReportDisclaimer
            ? `<div class="sub-text">${escapeHtml(mon.trainingReportDisclaimer)}</div>`
            : ""
        }
      </div>`
    : "";

  const faultNotes: string[] = [];
  if (mon.pausePreservesSupervisionNote) {
    faultNotes.push(mon.pausePreservesSupervisionNote);
  }
  if (mon.clockJumpDetected) {
    faultNotes.push("已检测并处理系统休眠/时钟跳变（唤醒先查后端 sessions 核实原实例）。");
  }
  if (mon.downloadFailureBoundedTeardown) {
    faultNotes.push("已触发受限下载回收保护（本地磁盘不足或下载持续失败绝不无限占用云端算力）。");
  }
  if (mon.heartbeatMissedCount > 0) {
    faultNotes.push(`累计心跳重试/失联计数：${mon.heartbeatMissedCount} 次。`);
  }

  const faultNoticeHtml =
    faultNotes.length > 0
      ? `<div class="card-callout card-callout-warn" data-testid="${escapeHtml(
          testId,
        )}-fault-notes">${faultNotes.map((n) => `<div>${escapeHtml(n)}</div>`).join("")}</div>`
      : "";

  const evidenceHtml = mon.releaseEvidence
    ? renderColabReleaseEvidenceBox(
        state,
        mon.releaseEvidence,
        `colab-long-release-evidence-${mon.runtimeId}`,
      )
    : "";

  return `
    <div class="colab-long-job-box" data-testid="${escapeHtml(testId)}" data-supervision-state="${escapeHtml(
      mon.supervisionState,
    )}">
      <div class="card-head">
        <strong>Colab 长任务监管（${escapeHtml(mon.templateLabel)}）</strong>
        <div class="badge-group">
          <span class="badge ${stateBadgeClass}" data-testid="${escapeHtml(
            testId,
          )}-state">${escapeHtml(mon.supervisionStateLabel)}</span>
          <span class="badge badge-neutral" data-testid="${escapeHtml(
            testId,
          )}-progress">${mon.progressPercent}%</span>
        </div>
      </div>
      <div class="colab-progress-track" role="progressbar" aria-valuenow="${
        mon.progressPercent
      }" aria-valuemin="0" aria-valuemax="100" aria-label="Colab 长任务运行进度">
        <div class="colab-progress-fill" style="width: ${Math.max(
          0,
          Math.min(100, mon.progressPercent),
        )}%"></div>
      </div>
      <div class="sub-text" data-testid="${escapeHtml(testId)}-stage">
        阶段：<strong>${escapeHtml(mon.currentStage)}</strong> · 轮次 ${mon.currentEpoch}${
          mon.totalEpochs !== null ? `/${mon.totalEpochs}` : ""
        } · step ${mon.currentTrainStep} · 自建实例 [${escapeHtml(mon.sessionName)}]（${escapeHtml(
          mon.hardware,
        )}）
      </div>
      <div class="tier-grid">
        <div class="tier-cell" data-testid="${escapeHtml(testId)}-elapsed">
          <span>已用时间</span>
          <strong>${escapeHtml(mon.elapsedDisplay)}</strong>
        </div>
        <div class="tier-cell" data-testid="${escapeHtml(testId)}-deadline">
          <span>硬停止时限 (stopDeadline)</span>
          <strong>${escapeHtml(formatShortTime(mon.stopDeadlineAt))}</strong>
        </div>
        <div class="tier-cell">
          <span>剩余 CU 估算 / 预留</span>
          <strong>${escapeHtml(mon.estimatedRemainingCuDisplay)} / ${escapeHtml(
            mon.reservedCuDisplay,
          )}</strong>
        </div>
      </div>
      <div class="sub-text">
        全周期余量：启动 ${mon.provisionMarginMinutes}m · 下载 ${mon.downloadMarginMinutes}m · 回收 ${
          mon.reclaimMarginMinutes
        }m · 主动保存线 ${escapeHtml(formatShortTime(mon.proactiveStopAt))}
      </div>
      <div class="sub-text" data-testid="${escapeHtml(testId)}-latest-log">
        <strong>最新日志摘要：</strong>${escapeHtml(mon.latestLogSummary || "暂无增量日志")}
      </div>
      ${logsHtml}
      ${latestCkptHtml}
      ${faultNoticeHtml}
      ${reportHtml}
      ${evidenceHtml}
    </div>
  `;
}

function renderColabShortJobBox(
  state: PanelViewState,
  summary: ColabShortJobStepSummary,
  testId: string,
): string {
  const statusBadgeClass =
    summary.status === "released_verified"
      ? "badge-ok"
      : summary.status === "release_pending"
        ? "badge-danger"
        : "badge-warn";
  const statusLabel =
    summary.status === "released_verified"
      ? "已核实释放"
      : summary.status === "release_pending"
        ? "待释放（RELEASE_PENDING）"
        : summary.status === "active"
          ? "运行中"
          : summary.status === "not_created"
            ? "未创建实例"
            : "准备/创建中";

  const phasesHtml = `
    <div class="colab-phase-grid" data-testid="colab-phases-${escapeHtml(summary.runtimeId)}">
      ${summary.phases
        .map(
          (p) => `
          <div class="colab-phase-chip" data-phase="${escapeHtml(p.phase)}" data-phase-status="${escapeHtml(
            p.status,
          )}">
            <div class="card-head">
              <strong>${escapeHtml(p.phaseLabel)}</strong>
              <span class="badge ${phaseBadgeClass(p.status)}">${phaseStatusText(p.status)}</span>
            </div>
            <div class="sub-text">${escapeHtml(p.summary)}</div>
          </div>
        `,
        )
        .join("")}
    </div>
  `;

  const evidenceHtml = summary.releaseEvidence
    ? renderColabReleaseEvidenceBox(
        state,
        summary.releaseEvidence,
        `colab-release-evidence-${summary.runtimeId}`,
      )
    : "";

  return `
    <div class="colab-short-job-box" data-testid="${escapeHtml(testId)}">
      <div class="card-head">
        <strong>Colab 短任务执行与释放核验</strong>
        <span class="badge ${statusBadgeClass}">${statusLabel}</span>
      </div>
      <div class="sub-text">
        自建运行时：[${escapeHtml(summary.sessionName)}]（${escapeHtml(summary.runtimeId)}${
          summary.endpoint ? ` · ${escapeHtml(summary.endpoint)}` : ""
        }） · 硬件 ${escapeHtml(summary.hardware)} · 脚本执行 ${summary.execCount} 次
      </div>
      <div class="sub-text">
        预留 CU：<strong>${escapeHtml(summary.reservedCuDisplay)}</strong> · 结算 CU：<strong>${escapeHtml(
          summary.settledCuDisplay ?? (summary.status === "release_pending" ? "预留冻结（待释放核清）" : "待结算"),
        )}</strong>
      </div>
      ${phasesHtml}
      ${evidenceHtml}
    </div>
  `;
}

function renderJobRuntimeSection(state: PanelViewState, job: JobDetailView): string {
  if (job.runtimes.length === 0) {
    return "";
  }

  const itemsHtml = job.runtimes
    .map((rt: JobRuntimeView) => {
      const ownerBadgeClass =
        rt.ownership === "hub_owned"
          ? "badge-ok"
          : rt.ownership === "external_owned"
            ? "badge-neutral"
            : "badge-warn";
      const rtStatusBadgeClass =
        rt.status === "running"
          ? "badge-warn"
          : rt.status === "release_pending"
            ? "badge-danger"
            : "badge-ok";
      const isConfirmOpen = state.earlyStopTargetRuntimeId === rt.runtimeId;
      const unsavedHtml =
        rt.unsavedFiles.length > 0
          ? `<div class="sub-text">未保存文件风险：${escapeHtml(rt.unsavedFiles.join("、"))}</div>`
          : "";

      const confirmBoxHtml =
        isConfirmOpen && rt.canManualEarlyStop
          ? `
          <div class="early-stop-confirm" role="region" aria-label="提前停止自建实例风险确认" data-testid="early-stop-confirm-${escapeHtml(
            rt.runtimeId,
          )}">
            <div class="card-callout card-callout-danger">
              <strong>确认提前停止目标实例：${escapeHtml(rt.sessionName)}（${escapeHtml(
                rt.runtimeId,
              )} · ${escapeHtml(rt.hardware)}）</strong>
              <div class="sub-text">归属核验：${escapeHtml(rt.ownershipLabel)}（绝不影响其他来源实例）</div>
              <div class="sub-text">未保存文件与检查点风险：${escapeHtml(
                rt.unsavedFiles.length > 0 ? rt.unsavedFiles.join("、") : "未落盘检查点与缓冲数据",
              )} — ${escapeHtml(rt.checkpointNote)}</div>
              <div class="sub-text">预计影响：提前停止将立即中断运行并可能丢失未保存结果，已发生算力将核对结算；按计划自动到期回收则无需再次人工确认。</div>
            </div>
            <label class="check-item">
              <input
                type="checkbox"
                id="ack-early-stop-${escapeHtml(rt.runtimeId)}"
                data-action="toggle-early-stop-ack"
                data-runtime-id="${escapeHtml(rt.runtimeId)}"
                ${state.earlyStopAckChecked ? "checked" : ""}
                ${state.busy ? "disabled" : ""}
              >
              <span>我已核对目标实例 ${escapeHtml(rt.runtimeId)} 并确认承担未保存数据丢失风险</span>
            </label>
            <div class="header-actions">
              <button
                type="button"
                class="btn-danger"
                data-testid="btn-confirm-early-stop-${escapeHtml(rt.runtimeId)}"
                data-action="confirm-early-stop"
                data-job-id="${escapeHtml(job.jobId)}"
                data-runtime-id="${escapeHtml(rt.runtimeId)}"
                data-control-version="${rt.controlVersion}"
                ${state.busy || !state.earlyStopAckChecked ? "disabled" : ""}
              >确认提前停止实例</button>
              <button
                type="button"
                class="btn-subtle"
                data-action="cancel-early-stop"
                ${state.busy ? "disabled" : ""}
              >放弃</button>
            </div>
          </div>
        `
          : "";

      const actionHtml =
        rt.status === "running"
          ? rt.canManualEarlyStop && state.canCallServerTools
            ? isConfirmOpen
              ? ""
              : `<div class="header-actions">
                  <button
                    type="button"
                    class="btn-danger"
                    data-testid="btn-early-stop-${escapeHtml(rt.runtimeId)}"
                    data-action="open-early-stop"
                    data-job-id="${escapeHtml(job.jobId)}"
                    data-runtime-id="${escapeHtml(rt.runtimeId)}"
                    ${state.busy ? "disabled" : ""}
                  >提前停止实例</button>
                </div>`
            : rt.ownership !== "hub_owned"
              ? `<div class="sub-text" data-testid="runtime-stop-forbidden-${escapeHtml(
                  rt.runtimeId,
                )}"><strong>安全拦截：</strong>非本任务自建实例或归属未知，严禁由 Hub 停机。</div>`
              : ""
          : "";

      return `
        <li class="runtime-item" data-testid="job-runtime-${escapeHtml(rt.runtimeId)}" data-ownership="${escapeHtml(
          rt.ownership,
        )}">
          <div class="runtime-head">
            <strong class="runtime-name">[${escapeHtml(rt.sessionName)}] ${escapeHtml(rt.hardware)}</strong>
            <div class="badge-group">
              <span class="badge ${ownerBadgeClass}">${escapeHtml(rt.ownershipLabel)}</span>
              <span class="badge ${rtStatusBadgeClass}">${escapeHtml(rt.statusLabel)}</span>
              <span class="badge badge-neutral">v${rt.controlVersion}</span>
            </div>
          </div>
          <div class="sub-text">标识 ${escapeHtml(rt.runtimeId)}${
            rt.endpoint ? ` · 远端 ${escapeHtml(rt.endpoint)}` : ""
          } · 步骤 ${escapeHtml(rt.stepId)}${
            rt.scheduledStopAt ? ` · 计划回收 ${escapeHtml(formatShortTime(rt.scheduledStopAt))}` : ""
          }</div>
          <div class="sub-text">${escapeHtml(rt.ownershipReason)}</div>
          ${
            rt.releaseEvidence
              ? `<div class="sub-text"><strong>释放核验：</strong>${escapeHtml(
                  rt.releaseEvidence.summary,
                )}</div>`
              : ""
          }
          ${unsavedHtml}
          ${actionHtml}
          ${confirmBoxHtml}
        </li>
      `;
    })
    .join("");

  return `
    <div class="sub-section-label">关联模拟运行实例（${job.runtimes.length}）</div>
    <ul class="runtime-list" data-testid="job-runtimes-${escapeHtml(job.jobId)}">${itemsHtml}</ul>
  `;
}

function renderWaitingHandoffStepPanel(
  state: PanelViewState,
  job: JobDetailView,
  stepId: string,
  handoff: AiStudioHandoffStepView,
): string {
  const importDraft = state.handoffImportDrafts[handoff.handoffRef] ?? "";
  const importError =
    state.handoffImportErrors[handoff.handoffRef] ?? handoff.lastValidationError;

  const riskNotesHtml =
    handoff.riskBlockSummaries.length > 0
      ? `<ul class="precondition-list" data-testid="handoff-risks-${escapeHtml(stepId)}">${handoff.riskBlockSummaries
          .map((item) => `<li>${escapeHtml(item)}</li>`)
          .join("")}</ul>`
      : "";

  const attachmentsHtml =
    handoff.attachments.length > 0
      ? `<ul class="attachment-list" data-testid="handoff-attachments-${escapeHtml(stepId)}">${handoff.attachments
          .map(
            (att) => `
            <li class="attachment-item">
              <div class="card-head">
                <span class="attachment-name">${escapeHtml(att.fileName)}</span>
                <span class="badge badge-ok">仅本地预检 · 未上传</span>
              </div>
              <div class="sub-text">${escapeHtml(att.mimeType)} · ${escapeHtml(
                formatBytes(att.sizeBytes),
              )} · SHA-256 ${escapeHtml(att.sha256.slice(0, 12))}…</div>
            </li>
          `,
          )
          .join("")}</ul>`
      : `<div class="sub-text" data-testid="handoff-attachments-${escapeHtml(
          stepId,
        )}">本步骤无拟外发本地附件（外发上传 0）。</div>`;

  const openPlaygroundHtml = state.canOpenLinks
    ? `<button
        type="button"
        class="btn-subtle"
        data-action="open-link"
        data-url="${escapeHtml(handoff.purePlaygroundUrl)}"
        data-testid="handoff-open-playground-${escapeHtml(stepId)}"
      >打开普通 Playground</button>`
    : `<span class="sub-text official-url" data-testid="handoff-open-playground-${escapeHtml(
        stepId,
      )}">纯净入口：${escapeHtml(handoff.purePlaygroundUrl)}</span>`;

  const fallbackBannerHtml = handoff.fallbackFromAutoPermitId
    ? `<div class="banner banner-warn" role="status" data-testid="handoff-fallback-banner-${escapeHtml(
        stepId,
      )}">
        <strong>自动运行已在提交前安全中止并无损降级为人工交接</strong>（原一次性许可 ${escapeHtml(
          handoff.fallbackFromAutoPermitId,
        )} 已作废${
          handoff.fallbackReasonCode ? ` · 拦截码 ${escapeHtml(handoff.fallbackReasonCode)}` : ""
        } · 自动提交 0 次 · 付费 API 回退 0 次）：已完整保留草稿、预检附件清单与纯净入口，请手动运行后导入继续原工作流。
      </div>`
    : "";

  return `
    <div class="handoff-box" data-testid="handoff-panel-${escapeHtml(stepId)}">
      ${fallbackBannerHtml}
      <div class="card-head">
        <strong>人工网页接手工作台（${escapeHtml(handoff.handoffRef)}）</strong>
        <div class="badge-group">
          <span class="badge badge-warn">外发上传 0 · 自动提交 0 · 付费 API 0</span>
        </div>
      </div>
      <div class="handoff-meta-grid">
        <div class="tier-cell" data-testid="handoff-account-${escapeHtml(stepId)}">
          <span>目标期望账号</span>
          <strong>${escapeHtml(handoff.expectedAccountAlias)}</strong>
          <span>网页观测：${escapeHtml(handoff.observedAccountAlias)}</span>
        </div>
        <div class="tier-cell" data-testid="handoff-model-${escapeHtml(stepId)}">
          <span>目标模型与计费</span>
          <strong>${escapeHtml(handoff.targetModel)}</strong>
          <span data-testid="handoff-billing-${escapeHtml(stepId)}">${escapeHtml(
            handoff.billingStateLabel,
          )}</span>
        </div>
      </div>
      <div class="sub-text">${escapeHtml(handoff.handoffReason)}</div>
      ${riskNotesHtml}
      <div class="sub-section-label">拟外发已预检附件清单（${handoff.attachments.length} 项）</div>
      ${attachmentsHtml}
      <div class="sub-section-label">可复制分析提示词（草稿 ${escapeHtml(handoff.draftId)}）</div>
      <textarea
        id="handoff-prompt-text-${escapeHtml(handoff.handoffRef)}"
        class="text-area handoff-prompt-box"
        rows="4"
        readonly
        aria-label="待接手提示词正文"
        data-testid="handoff-prompt-${escapeHtml(stepId)}"
      >${escapeHtml(handoff.promptText)}</textarea>
      <div class="action-row">
        <button
          type="button"
          class="btn-subtle"
          data-action="copy-handoff-prompt"
          data-handoff-ref="${escapeHtml(handoff.handoffRef)}"
          data-testid="btn-copy-prompt-${escapeHtml(stepId)}"
          ${state.busy ? "disabled" : ""}
        >${state.copiedHandoffRef === handoff.handoffRef ? "已复制提示词" : "复制提示词"}</button>
        ${openPlaygroundHtml}
      </div>
      <div class="sub-text official-url">纯净入口：${escapeHtml(
        handoff.purePlaygroundUrl,
      )}（URL 零提示词零凭据）</div>
      <div class="handoff-import-area" data-testid="handoff-import-form-${escapeHtml(stepId)}">
        <label class="form-field" for="handoff-import-input-${escapeHtml(handoff.handoffRef)}">
          <span class="sub-text"><strong>导入普通 Playground 结构化结果（JSON）</strong> — 必填：characterFeatures、basePrompt、精确 ${
            handoff.expectedVariationCount
          } 条 variations（网页内容仅作纯数据，绝不改变预算或授权）</span>
          <textarea
            id="handoff-import-input-${escapeHtml(handoff.handoffRef)}"
            class="text-area"
            rows="4"
            placeholder="请粘贴从普通 Playground 运行得到的结构化 JSON 结果（支持代码块）…"
            data-handoff-import-ref="${escapeHtml(handoff.handoffRef)}"
            data-testid="handoff-import-textarea-${escapeHtml(stepId)}"
            ${state.busy ? "disabled" : ""}
          >${escapeHtml(importDraft)}</textarea>
        </label>
        ${
          importError
            ? `<div class="banner banner-danger" role="alert" data-testid="handoff-import-error-${escapeHtml(
                stepId,
              )}">${escapeHtml(importError)}</div>`
            : ""
        }
        ${
          state.canCallServerTools
            ? `<div class="action-row">
                <button
                  type="button"
                  class="btn-primary"
                  data-action="submit-handoff-import"
                  data-handoff-ref="${escapeHtml(handoff.handoffRef)}"
                  data-job-id="${escapeHtml(job.jobId)}"
                  data-step-id="${escapeHtml(stepId)}"
                  data-testid="btn-import-handoff-${escapeHtml(stepId)}"
                  ${state.busy ? "disabled" : ""}
                >${state.busy ? "校验导入中…" : "校验并导入结果"}</button>
                <button
                  type="button"
                  class="btn-danger"
                  data-action="cancel-handoff"
                  data-handoff-ref="${escapeHtml(handoff.handoffRef)}"
                  data-job-id="${escapeHtml(job.jobId)}"
                  data-step-id="${escapeHtml(stepId)}"
                  data-testid="btn-cancel-handoff-${escapeHtml(stepId)}"
                  ${state.busy ? "disabled" : ""}
                >取消待接手任务</button>
              </div>`
            : ""
        }
      </div>
    </div>
  `;
}

function renderDiagnosticsResultBlock(exportResult: DiagnosticsExportResult): string {
  const d = exportResult.diagnostics;
  const fileHtml = exportResult.exportedFile
    ? `<div class="sub-text official-url" data-testid="diagnostics-file-path"><strong>已落盘脱敏文件（仅相对路径）：</strong>${escapeHtml(
        exportResult.exportedFile.relativePath,
      )}（${escapeHtml(formatBytes(exportResult.exportedFile.sizeBytes))} · SHA-256 ${escapeHtml(
        exportResult.exportedFile.sha256.slice(0, 12),
      )}）</div>`
    : `<div class="sub-text" data-testid="diagnostics-file-path">内存诊断摘要已生成（未写入磁盘）。</div>`;

  return `
    <div class="budget-slot" data-testid="diagnostics-export-result">
      <div class="card-head">
        <strong>最新脱敏排错诊断（项目：${escapeHtml(exportResult.projectAlias)}）</strong>
        <div class="badge-group">
          <span class="badge badge-ok">0 凭据 / 0 提示词原文 / 0 跨项目</span>
          <span class="badge badge-neutral">Hub v${escapeHtml(d.hubVersion)} · DB v${d.databaseSchemaVersion}</span>
        </div>
      </div>
      <div class="sub-text">${escapeHtml(exportResult.summary)}</div>
      ${fileHtml}
      <div class="sub-text">
        宿主 UI：${escapeHtml(d.host.uiRenderMode)} · 失败/阻塞 ${d.recentFailuresAndBlocks.length} 项 · 审计事件 ${
          d.projectEvents.length
        } 条 · 对账记录 ${d.reconcileEvents.length} 条
      </div>
      <div class="sub-text">
        用量来源：平台实测 ${d.usageSourceCounts.platform_verified} · 本机计数 ${
          d.usageSourceCounts.local_counter
        } · 保守估算 ${d.usageSourceCounts.estimated} · 未知 ${d.usageSourceCounts.unknown}
      </div>
      <div class="sub-text">
        当前受保护状态：活动 ${d.protectionSummary.activeJobCount} · 待对账 ${
          d.protectionSummary.reconcilingJobCount
        } · 未结算预留 ${d.protectionSummary.unsettledReservationJobCount} · 未释放资源 ${
          d.protectionSummary.unreleasedResourceCount
        } · 防重墓碑 ${d.protectionSummary.idempotencyTombstoneCount}
      </div>
    </div>
  `;
}

function renderCleanupPreviewBlock(state: PanelViewState, preview: CleanupPreviewResult): string {
  const canExecute = preview.hasCleanableItems && state.canCallServerTools;
  const preservedFilesHtml =
    preview.preservedUserArtifacts.length > 0
      ? `<ul class="artifact-list" data-testid="cleanup-preview-preserved-files">${preview.preservedUserArtifacts
          .slice(0, 8)
          .map(
            (art) => `
            <li class="artifact-item">
              <div class="card-head">
                <strong>${escapeHtml(art.title)}</strong>
                <span class="badge badge-ok">${art.diskFileExists ? "磁盘保留且可读" : "索引保留"}</span>
              </div>
              <div class="sub-text official-url">${escapeHtml(art.relativePath)} · SHA-256 ${escapeHtml(
                art.sha256.slice(0, 12),
              )}</div>
            </li>
          `,
          )
          .join("")}</ul>`
      : `<div class="sub-text">当前项目尚无本地产物文件。</div>`;

  return `
    <div class="budget-slot" data-testid="cleanup-preview-panel">
      <div class="card-head">
        <strong>安全历史清理范围预览（状态 v${preview.baseStateVersion}）</strong>
        <span class="badge ${preview.hasCleanableItems ? "badge-warn" : "badge-neutral"}">${
          preview.hasCleanableItems ? "请核对范围后确认" : "无可清理项"
        }</span>
      </div>
      <div class="sub-text">${escapeHtml(preview.summary)}</div>
      <div class="tier-grid">
        <div class="tier-cell"><span>可清理已完结任务</span><strong data-testid="preview-cleanable-jobs">${
          preview.cleanable.cleanableJobCount
        } 项</strong></div>
        <div class="tier-cell"><span>可清理冗余事件</span><strong data-testid="preview-cleanable-events">${
          preview.cleanable.cleanableEventCount
        } 条</strong></div>
        <div class="tier-cell"><span>可清理已关闭草稿</span><strong data-testid="preview-cleanable-drafts">${
          preview.cleanable.cleanableClosedDraftCount
        } 份</strong></div>
        <div class="tier-cell"><span>受保护活动任务</span><strong data-testid="preview-protected-active">${
          preview.protectedItems.activeJobs.length
        } 项</strong></div>
        <div class="tier-cell"><span>受保护待对账/未结算</span><strong data-testid="preview-protected-reconciling">${
          preview.protectedItems.reconcilingJobs.length
        } / ${preview.protectedItems.unsettledReservationJobs.length}</strong></div>
        <div class="tier-cell"><span>受保护未释放资源</span><strong data-testid="preview-protected-resources">${
          preview.protectedItems.unreleasedResources.length
        } 项</strong></div>
      </div>
      <div class="sub-text">
        防重 requestKey 墓碑将保留：${preview.protectedItems.preservedIdempotencyKeyCount} 条 · 当期预算账目保留（绝不归零）：${
          preview.protectedItems.preservedBudgetCounters.length
        } 项 · 打开中草稿受保护：${preview.protectedItems.openDrafts.length} 份
      </div>
      <div class="sub-section-label">将完整保留的本地用户素材（磁盘零删除 · 共 ${
        preview.preservedUserArtifacts.length
      } 份）</div>
      ${preservedFilesHtml}
      <div class="header-actions">
        <button
          type="button"
          id="btn-confirm-cleanup"
          class="btn-danger"
          data-action="execute-cleanup"
          data-preview-token="${escapeHtml(preview.previewToken)}"
          data-testid="btn-confirm-cleanup"
          ${state.busy || !canExecute ? "disabled" : ""}
        >确认安全清理已完成历史</button>
        <button
          type="button"
          id="btn-cancel-cleanup-preview"
          class="btn-subtle"
          data-action="cancel-cleanup-preview"
          ${state.busy ? "disabled" : ""}
        >取消预览</button>
      </div>
    </div>
  `;
}

function renderTasksHistoryCleanupCard(state: PanelViewState, snapshot: HubSnapshot): string {
  const preservedArtifacts = snapshot.tasks.preservedArtifacts ?? [];
  const preservedCount = snapshot.tasks.preservedArtifactsCount ?? preservedArtifacts.length;
  const tombstoneCount = snapshot.tasks.idempotencyTombstoneCount ?? 0;
  const unreleasedCount = snapshot.tasks.unreleasedResourceCount ?? 0;

  const errorHtml = state.diagnosticsError
    ? `<div class="banner banner-danger" role="alert" data-testid="diagnostics-error">${escapeHtml(
        state.diagnosticsError,
      )}</div>`
    : "";

  const previewHtml = state.cleanupPreview
    ? renderCleanupPreviewBlock(state, state.cleanupPreview)
    : "";

  const executeResultHtml = state.lastCleanupResult
    ? `<div class="banner banner-warn" role="status" data-testid="cleanup-execute-result">
        <strong>安全历史清理已生效：</strong>${escapeHtml(state.lastCleanupResult.summary)}
      </div>`
    : "";

  const diagnosticsResultHtml = state.diagnosticsExport
    ? renderDiagnosticsResultBlock(state.diagnosticsExport)
    : "";

  const preservedArchiveHtml =
    preservedArtifacts.length > 0
      ? `
        <div class="sub-section-label">已归档保留的本地用户素材索引（磁盘零删除 · ${preservedCount} 份）</div>
        <ul class="artifact-list" data-testid="preserved-artifacts-list">
          ${preservedArtifacts
            .map(
              (art) => `
              <li class="artifact-item" data-testid="preserved-artifact-${escapeHtml(art.artifactId)}">
                <div class="card-head">
                  <strong>${escapeHtml(art.title)}</strong>
                  <span class="badge badge-ok">本地素材已保留</span>
                </div>
                <div class="sub-text official-url">${escapeHtml(art.relativePath)} · 原任务 ${escapeHtml(
                  art.jobId,
                )} · SHA-256 ${escapeHtml(art.sha256.slice(0, 12))}</div>
              </li>
            `,
            )
            .join("")}
        </ul>
      `
      : "";

  return `
    <section class="card" data-testid="tasks-history-cleanup-card" aria-labelledby="tasks-cleanup-title">
      <div class="card-head">
        <h3 id="tasks-cleanup-title" class="card-title">安全历史清理与本地素材保护</h3>
        <div class="badge-group">
          <span class="badge badge-ok">磁盘素材零删除</span>
          <span class="badge badge-neutral">防重墓碑 ${tombstoneCount}</span>
          ${
            unreleasedCount > 0
              ? `<span class="badge badge-warn">未释放资源 ${unreleasedCount}</span>`
              : ""
          }
        </div>
      </div>
      <p class="sub-text">清理前必先预览范围；绝不删除磁盘用户素材、活动任务、未结算预留、当期已用预算账目、未释放远端资源及防重 requestKey/对账线索。</p>
      ${
        state.canCallServerTools
          ? `<div class="header-actions">
              <button
                type="button"
                id="btn-preview-cleanup"
                class="btn-primary"
                data-action="preview-cleanup"
                data-testid="btn-preview-cleanup"
                ${state.busy ? "disabled" : ""}
              >预览清理历史</button>
              <button
                type="button"
                id="btn-tasks-export-diagnostics"
                class="btn-subtle"
                data-action="export-diagnostics"
                ${state.busy ? "disabled" : ""}
              >导出脱敏诊断</button>
            </div>`
          : ""
      }
      ${errorHtml}
      ${previewHtml}
      ${executeResultHtml}
      ${diagnosticsResultHtml}
      ${preservedArchiveHtml}
    </section>
  `;
}

function renderBudgetDiagnosticsCard(state: PanelViewState, snapshot: HubSnapshot): string {
  const errorHtml = state.diagnosticsError
    ? `<div class="banner banner-danger" role="alert">${escapeHtml(state.diagnosticsError)}</div>`
    : "";
  const exportHtml = state.diagnosticsExport
    ? renderDiagnosticsResultBlock(state.diagnosticsExport)
    : "";
  const previewHtml = state.cleanupPreview
    ? renderCleanupPreviewBlock(state, state.cleanupPreview)
    : "";
  const cleanupResultHtml = state.lastCleanupResult
    ? `<div class="banner banner-warn" role="status"><strong>历史清理结果：</strong>${escapeHtml(
        state.lastCleanupResult.summary,
      )}</div>`
    : "";

  return `
    <section class="card" data-testid="budget-diagnostics-card" aria-labelledby="budget-diagnostics-title">
      <div class="card-head">
        <h3 id="budget-diagnostics-title" class="card-title">脱敏排错诊断与历史维护</h3>
        <span class="badge badge-ok">项目严格隔离 · 零凭据/零提示词原文</span>
      </div>
      <p class="sub-text">导出当前项目「${escapeHtml(
        snapshot.activeProject?.alias ?? "",
      )}」的结构化脱敏排错包至项目安全输出目录，或先预览范围再安全清理已完结任务历史。</p>
      ${
        state.canCallServerTools
          ? `<div class="header-actions">
              <button
                type="button"
                id="btn-export-diagnostics"
                class="btn-primary"
                data-action="export-diagnostics"
                data-testid="btn-export-diagnostics"
                ${state.busy ? "disabled" : ""}
              >导出脱敏诊断</button>
              <button
                type="button"
                id="btn-budget-preview-cleanup"
                class="btn-subtle"
                data-action="preview-cleanup"
                data-testid="btn-budget-preview-cleanup"
                ${state.busy ? "disabled" : ""}
              >预览清理历史</button>
            </div>`
          : ""
      }
      ${errorHtml}
      ${exportHtml}
      ${previewHtml}
      ${cleanupResultHtml}
    </section>
  `;
}
function renderLifecyclePreflightCard(state: PanelViewState, snapshot: HubSnapshot): string {
  const lifecycle = state.lifecyclePreflight?.lifecycle ?? snapshot.lifecycle;
  if (!lifecycle) {
    return "";
  }

  const pkg = lifecycle.packageInfo;
  const lockdown = lifecycle.migrationLockdown;
  const rollback = lifecycle.postRollbackReconcile;
  const upgrade = lifecycle.upgradeReadiness;
  const uninstall = lifecycle.uninstallReadiness;

  const uninstallBadgeClass =
    uninstall.status === "blocked_release_pending"
      ? "badge-danger"
      : uninstall.status === "warning_pending_tasks"
        ? "badge-warn"
        : "badge-ok";

  const lockdownBannerHtml = lockdown?.active
    ? `<div class="banner banner-danger" role="alert" data-testid="lifecycle-migration-lockdown-banner">
        <strong>[MIGRATION_LOCKDOWN] 数据库迁移失败保护态已激活（已禁止新任务提交）：</strong>
        由 v${escapeHtml(lockdown.fromVersion)} 升级至 v${escapeHtml(lockdown.targetVersion)} 时迁移 v${
          lockdown.failedMigrationVersion
        }（${escapeHtml(lockdown.failedMigrationName)}）失败并已事务回滚。${escapeHtml(
          lockdown.errorMessage,
        )} 严禁用旧备份盲覆盖未决任务，请先只读对账再回退兼容版本。
      </div>`
    : rollback?.pending
      ? `<div class="banner banner-warn" role="status" data-testid="lifecycle-rollback-pending-banner">
          <strong>回退后待对账：</strong>已安全回退至兼容版本 v${escapeHtml(
            rollback.restoredVersion,
          )}（严禁旧备份盲覆盖，已保留 ${
            rollback.preservedPendingJobIds.length
          } 项未决任务）。请重启完成启动对账核查原远端任务后再解除暂停。
        </div>`
      : "";

  const unreleasedListHtml =
    uninstall.unreleasedResources.length > 0
      ? `<div class="banner banner-danger" role="alert" data-testid="lifecycle-uninstall-blocked-banner">
          <strong>[RELEASE_PENDING] 存在 ${uninstall.unreleasedResources.length} 个未证实释放的自建远端实例（默认阻止静默卸载）：</strong>
          <ul class="precondition-list">
            ${uninstall.unreleasedResources
              .map(
                (r) =>
                  `<li><strong>${escapeHtml(r.resourceId)}</strong>（${escapeHtml(
                    PLATFORM_LABELS[r.platform],
                  )} · ${escapeHtml(r.remoteRef)} · 状态：${escapeHtml(r.releaseState)}）— ${escapeHtml(
                    r.reason,
                  )}</li>`,
              )
              .join("")}
          </ul>
          <div class="official-row">
            ${uninstall.officialManageUrls
              .map((url) =>
                state.canOpenLinks
                  ? `<button type="button" class="btn-danger" data-action="open-link" data-url="${escapeHtml(
                      url,
                    )}">打开官方管理页核查释放</button>`
                  : `<span class="sub-text official-url">官方核查页：${escapeHtml(url)}</span>`,
              )
              .join("")}
          </div>
        </div>`
      : "";

  const matrixHtml = lifecycle.capabilityMatrix
    .map(
      (item) => `
      <li class="lifecycle-matrix-item" data-testid="capability-matrix-${escapeHtml(item.target)}">
        <div class="card-head">
          <strong>${escapeHtml(item.displayName)}</strong>
          <span class="badge badge-neutral">${escapeHtml(item.currentStageLabel)}</span>
        </div>
        <div class="sub-text"><strong>已验证能力（自动化/只读/严格校验）：</strong></div>
        <ul class="precondition-list">
          ${item.verifiedCapabilities.map((c) => `<li>${escapeHtml(c)}</li>`).join("")}
        </ul>
        <div class="sub-text"><strong>尚未启用 / 待授权实测（NOT_RUN）：</strong></div>
        <ul class="precondition-list">
          ${item.notEnabledOrNotRun.map((c) => `<li>${escapeHtml(c)}</li>`).join("")}
        </ul>
        <div class="sub-text">${escapeHtml(item.externalToolBoundary)}</div>
      </li>
    `,
    )
    .join("");

  return `
    <section class="card" data-testid="lifecycle-preflight-card" aria-labelledby="lifecycle-preflight-title">
      <div class="card-head">
        <h3 id="lifecycle-preflight-title" class="card-title">版本、能力验证矩阵与升级/卸载预检</h3>
        <div class="badge-group">
          <span class="badge badge-neutral" data-testid="lifecycle-package-version">v${escapeHtml(
            pkg.version,
          )} · DB v${pkg.databaseSchemaVersion}</span>
          <span class="badge ${uninstallBadgeClass}" data-testid="lifecycle-uninstall-status">${escapeHtml(
            uninstall.statusLabel,
          )}</span>
        </div>
      </div>
      <div class="sub-text">
        安装包格式：${escapeHtml(pkg.packageFormat)} · 桌面主环境真实加载：<strong>${escapeHtml(
          pkg.realDesktopHostLoadStatus,
        )}</strong> · 三平台真实扣费实测：<strong>${escapeHtml(pkg.realPlatformSpendStatus)}</strong>
      </div>
      ${lockdownBannerHtml}
      ${unreleasedListHtml}
      <div class="lifecycle-summary-grid" data-testid="lifecycle-readiness-grid">
        <div class="metric-box">
          <div class="metric-label">升级前检查（当前项目）</div>
          <div class="metric-value" data-testid="lifecycle-upgrade-summary">
            派发暂停：${upgrade.dispatchPaused ? "是" : "否"} · 活动 ${upgrade.activeJobCount} · 待对账 ${
              upgrade.reconcilingJobCount
            } · 待接手 ${upgrade.waitingHandoffCount}
          </div>
          <div class="sub-text">未结算预留 ${upgrade.unsettledReservationCount} 项 · 未释放实例 ${
            upgrade.unreleasedResourceCount
          } 个${upgrade.otherProjectsHavePendingWork ? "（其他项目另有在途项）" : ""}</div>
        </div>
        <div class="metric-box">
          <div class="metric-label">卸载前安全核查</div>
          <div class="metric-value" data-testid="lifecycle-uninstall-summary">
            ${uninstall.canUninstallDirectly ? "无未释放实例阻塞" : `阻塞码：${escapeHtml(uninstall.blockingCode ?? "RELEASE_PENDING")}`}
          </div>
          <div class="sub-text">
            完整保留用户产物 ${uninstall.userArtifactsPreservedCount} 份（磁盘零删除）${
              uninstall.otherProjectsUnreleasedResourceCount > 0
                ? ` · 其他项目未释放实例 ${uninstall.otherProjectsUnreleasedResourceCount} 个`
                : ""
            }
          </div>
        </div>
      </div>
      <div class="sub-text">${escapeHtml(upgrade.recommendation)}</div>
      <div class="sub-text">${escapeHtml(uninstall.userArtifactsGuarantee)}</div>
      <div class="sub-text">${escapeHtml(uninstall.externalCredentialsUntouchedNote)}</div>
      ${
        state.canCallServerTools
          ? `<div class="header-actions">
              <button
                type="button"
                id="btn-lifecycle-preflight"
                class="btn-subtle"
                data-action="lifecycle-preflight"
                data-testid="btn-lifecycle-preflight"
                ${state.busy ? "disabled" : ""}
              >刷新升级/卸载预检</button>
            </div>`
          : ""
      }
      <div class="sub-section-label">当前安装包能力验证矩阵（已验证 vs 未启用 / NOT_RUN）</div>
      <ul class="lifecycle-matrix-list" data-testid="lifecycle-capability-matrix">
        ${matrixHtml}
      </ul>
      ${
        lifecycle.autonomyVerdict
          ? `
            <div class="autonomy-verdict-box" data-testid="budget-real-autonomy-verdict">
              <div class="card-head">
                <strong>真实在线三平台自主终验四项硬门槛（严禁以模拟/假 CLI 冒充实测）</strong>
                <span class="badge ${
                  lifecycle.autonomyVerdict.realOnlineAutonomousVerified ? "badge-ok" : "badge-warn"
                }" data-testid="budget-real-autonomy-badge">${escapeHtml(
                  lifecycle.autonomyVerdict.realOnlineAutonomousVerified
                    ? "已核实通过"
                    : "未通过 / NOT_RUN（未勾选）",
                )}</span>
              </div>
              <div class="sub-text">${escapeHtml(lifecycle.autonomyVerdict.dualLayerSummaryBanner)}</div>
              <ul class="autonomy-prereq-list" data-testid="budget-real-autonomy-prereqs">
                ${lifecycle.autonomyVerdict.prerequisites
                  .map(
                    (pr) => `
                    <li class="autonomy-prereq-item" data-testid="budget-prereq-${escapeHtml(pr.id)}">
                      <div class="card-head">
                        <span>${pr.satisfied ? "[已核实]" : "[未勾选 / NOT_RUN]"} ${escapeHtml(
                          pr.label,
                        )}</span>
                        <span class="badge ${pr.satisfied ? "badge-ok" : "badge-warn"}">${escapeHtml(
                          pr.statusLabel,
                        )}</span>
                      </div>
                      ${
                        pr.blockerReason
                          ? `<div class="sub-text">${escapeHtml(pr.blockerReason)}</div>`
                          : ""
                      }
                    </li>
                  `,
                  )
                  .join("")}
              </ul>
            </div>
          `
          : ""
      }
    </section>
  `;
}

function renderWorkflowPipelineProgressBar(job: JobDetailView): string {
  const wc = job.workflowContext;
  if (!wc) {
    return "";
  }
  const gateBadgeClass = wc.colabGatePassed
    ? "badge-ok"
    : wc.duplicateReferenceImagesDetected
      ? "badge-danger"
      : "badge-warn";
  const stage1StatusLabel = !wc.analysisImported
    ? "等待人工网页接手 / 自动分析"
    : wc.analysisExecutionOrigin === "automated"
      ? `自动网页分析完成（${wc.analysisVariationCount} 条构图已自动注入）`
      : `已导入并注入（${wc.analysisVariationCount} 条构图）`;
  const downgradeBannerHtml = wc.downgradedToManagementEdition
    ? `<div class="card-callout card-callout-warn" role="status" data-testid="workflow-downgrade-notice-${escapeHtml(
        job.jobId,
      )}"><strong>已降级为管理版三平台工作流：</strong>${escapeHtml(
        wc.downgradeReason ?? "步骤已转为人工网页接手，管理版全部功能正常可用（付费 API 回退 = 0）。",
      )}</div>`
    : "";

  return `
    <div class="workflow-pipeline-box" data-testid="workflow-pipeline-bar-${escapeHtml(job.jobId)}">
      <div class="card-head">
        <strong>三平台串联工作流进展</strong>
        <div class="badge-group">
          <span class="badge ${
            wc.integrationLevel === "zero_handoff_autonomous_three_platform"
              ? "badge-ok"
              : "badge-neutral"
          }" data-testid="workflow-level-badge-${escapeHtml(
            job.jobId,
          )}">${escapeHtml(wc.integrationLevelLabel)}</span>
          <span class="badge ${gateBadgeClass}" data-testid="workflow-gate-badge-${escapeHtml(
            job.jobId,
          )}">${escapeHtml(wc.colabGateStatusLabel)}</span>
        </div>
      </div>
      ${downgradeBannerHtml}
      <div class="workflow-stage-grid">
        <div class="tier-cell" data-testid="workflow-stage-aistudio-${escapeHtml(job.jobId)}">
          <span>阶段 1 · AI Studio 分析</span>
          <strong>${escapeHtml(stage1StatusLabel)}</strong>
          <span>已注入下游 Flow：${wc.flowPromptsInjectedCount} 步</span>
        </div>
        <div class="tier-cell" data-testid="workflow-stage-flow-${escapeHtml(job.jobId)}">
          <span>阶段 2 · Flow 参考图</span>
          <strong>${wc.verifiedUniqueReferenceImages}/${wc.requiredReferenceImages} 张互异合格</strong>
          <span>${wc.duplicateReferenceImagesDetected ? "检出重复文件告警" : "四项二进制校验与去重"}</span>
        </div>
        <div class="tier-cell" data-testid="workflow-stage-colab-${escapeHtml(job.jobId)}">
          <span>阶段 3 · Colab 试跑门禁</span>
          <strong>Colab 开机次数：${wc.colabInstanceCreateCount}</strong>
          <span>${wc.colabGatePassed ? "4 图齐备已放行" : "4 图未齐恒为 0 开机"}</span>
        </div>
      </div>
      <div class="sub-text">${escapeHtml(wc.colabGateReason)}</div>
    </div>
  `;
}

function renderWorkflowDeliveryManifestCard(state: PanelViewState, job: JobDetailView): string {
  const dm = job.deliveryManifest;
  if (!dm) {
    return "";
  }
  const trialBadgeClass =
    dm.trialConclusion.status === "smoke_trial_passed"
      ? "badge-ok"
      : dm.trialConclusion.status === "release_pending_unverified" ||
          dm.trialConclusion.status === "failed"
        ? "badge-danger"
        : "badge-warn";
  const releaseBadgeClass = dm.resourceReleaseEvidence.hasReleasePending
    ? "badge-danger"
    : "badge-ok";

  const usageRowsHtml = dm.usageByPlatformUnit
    .map(
      (u) => `
      <li class="manifest-item">
        <div class="card-head">
          <strong>${escapeHtml(u.platformLabel)} · ${escapeHtml(u.unitLabel)}</strong>
          <span class="badge badge-neutral">${escapeHtml(u.settlementSourceLabels.join(" / "))}</span>
        </div>
        <div class="sub-text">预估 ${escapeHtml(u.estimatedDisplay)} · 结算 ${escapeHtml(
          u.settledDisplay,
        )} · 误差 ${escapeHtml(u.estimationDeltaDisplay)}${
          u.reservedPendingMinor > 0 ? ` · 待核对预留 ${escapeHtml(u.reservedPendingDisplay)}` : ""
        }</div>
      </li>
    `,
    )
    .join("");

  const releaseRowsHtml =
    dm.resourceReleaseEvidence.entries.length > 0
      ? dm.resourceReleaseEvidence.entries
          .map(
            (r) => `
            <li class="manifest-item">
              <div class="card-head">
                <strong>[${escapeHtml(r.sessionName)}]${
                  r.endpoint ? ` (${escapeHtml(r.endpoint)})` : ""
                } · ${escapeHtml(r.hardware)}</strong>
                <span class="badge ${r.verified ? "badge-ok" : "badge-danger"}">${
                  r.verified ? "后端已核实释放" : "RELEASE_PENDING 待释放"
                }</span>
              </div>
              <div class="sub-text">${escapeHtml(r.summary)}${
                r.verifiedAt ? ` · 核实时间 ${escapeHtml(formatShortTime(r.verifiedAt))}` : ""
              }${
                r.unrelatedSessionsPreservedCount !== null
                  ? ` · 无关实例保留 ${r.unrelatedSessionsPreservedCount} 个`
                  : ""
              }</div>
            </li>
          `,
          )
          .join("")
      : `<li class="manifest-item"><div class="sub-text">${escapeHtml(
          dm.resourceReleaseEvidence.summary,
        )}</div></li>`;

  const pendingHtml =
    dm.pendingVerificationItems.length > 0
      ? `
        <div class="banner banner-warn" role="status" data-testid="delivery-pending-items-${escapeHtml(
          job.jobId,
        )}">
          <strong>待核对项（${dm.pendingVerificationItems.length} 项，绝不记为成功）：</strong>
          ${dm.pendingVerificationItems
            .map((p) => `[${escapeHtml(p.code)}] ${escapeHtml(p.reason)}`)
            .join("；")}
        </div>
      `
      : "";

  const openManageHtml =
    dm.resourceReleaseEvidence.hasReleasePending && state.canOpenLinks
      ? `<div class="header-actions">
          <button
            type="button"
            class="btn-danger"
            data-action="open-link"
            data-url="${escapeHtml(dm.resourceReleaseEvidence.entries[0]?.officialManageUrl ?? "https://colab.research.google.com/")}"
          >前往官方管理页核实释放</button>
        </div>`
      : "";

  return `
    <div class="delivery-manifest-card" data-testid="delivery-manifest-card-${escapeHtml(job.jobId)}">
      <div class="card-head">
        <strong>三平台工作流最终交付清单</strong>
        <div class="badge-group">
          <span class="badge badge-neutral" data-testid="delivery-integration-level-${escapeHtml(
            job.jobId,
          )}">${escapeHtml(dm.integrationLevelLabel)}</span>
          <span class="badge ${trialBadgeClass}" data-testid="delivery-trial-conclusion-${escapeHtml(
            job.jobId,
          )}">${escapeHtml(dm.trialConclusion.label)}</span>
          <span class="badge ${releaseBadgeClass}">${
            dm.resourceReleaseEvidence.hasReleasePending
              ? "待释放核实"
              : dm.resourceReleaseEvidence.colabInstancesCreatedCount === 0
                ? "Colab 0 开机"
                : "释放已核实"
          }</span>
        </div>
      </div>
      <div class="sub-text official-url" data-testid="delivery-manifest-path-${escapeHtml(job.jobId)}">
        清单文件：${escapeHtml(dm.manifestRelativePath)} · SHA-256 ${escapeHtml(
          dm.manifestSha256.slice(0, 12),
        )} · 脱敏核验：0 敏感泄露
      </div>
      <div class="sub-text" data-testid="delivery-trial-disclaimer-${escapeHtml(job.jobId)}">
        <strong>诚实结论说明：</strong>${escapeHtml(dm.trialConclusion.basisSummary)}（${escapeHtml(
          dm.trialConclusion.honestBoundaryDisclaimer,
        )}）
      </div>
      <div class="sub-text">
        <strong>验收层级说明：</strong>${escapeHtml(dm.integrationLevelNote)}
      </div>
      ${
        dm.autonomyVerdict
          ? `
            <div class="autonomy-verdict-box" data-testid="delivery-autonomy-verdict-${escapeHtml(
              job.jobId,
            )}">
              <div class="card-head">
                <strong>双层自主终验裁决（模拟/离线验证 vs 真实在线终验）</strong>
                <div class="badge-group">
                  <span class="badge ${
                    dm.autonomyVerdict.controlledAutomatedSuitePassed ? "badge-ok" : "badge-warn"
                  }" data-testid="delivery-controlled-verdict-${escapeHtml(job.jobId)}">${escapeHtml(
                    dm.autonomyVerdict.controlledAutomatedSuitePassed
                      ? "受控零人工接手闭环：已验证通过"
                      : dm.autonomyVerdict.downgradedToManagementEdition
                        ? "已降级管理版（人工接手）"
                        : "受控闭环未完成",
                  )}</span>
                  <span class="badge ${
                    dm.autonomyVerdict.realOnlineAutonomousVerified ? "badge-ok" : "badge-warn"
                  }" data-testid="delivery-real-verdict-${escapeHtml(job.jobId)}">${escapeHtml(
                    dm.autonomyVerdict.realOnlineAutonomousVerified
                      ? "真实在线三平台自主：已通过"
                      : "真实在线三平台自主：未通过 / NOT_RUN",
                  )}</span>
                </div>
              </div>
              <div class="sub-text">${escapeHtml(dm.autonomyVerdict.dualLayerSummaryBanner)}</div>
              ${
                dm.autonomyVerdict.downgradedToManagementEdition && dm.autonomyVerdict.downgradeLabel
                  ? `<div class="card-callout card-callout-warn" role="status" data-testid="delivery-downgrade-banner-${escapeHtml(
                      job.jobId,
                    )}">${escapeHtml(dm.autonomyVerdict.downgradeLabel)}${
                      dm.autonomyVerdict.downgradeReasons.length > 0
                        ? `（原因：${escapeHtml(dm.autonomyVerdict.downgradeReasons.join("；"))}）`
                        : ""
                    }</div>`
                  : ""
              }
              ${
                dm.autonomyVerdict.realAutonomyBlockers.length > 0
                  ? `<div class="sub-text" data-testid="delivery-real-blockers-${escapeHtml(
                      job.jobId,
                    )}"><strong>真实在线自主缺失条件（${
                      dm.autonomyVerdict.realAutonomyBlockers.length
                    } 项，绝不勾选真实自主通过）：</strong><ul class="precondition-list">${dm.autonomyVerdict.realAutonomyBlockers
                      .map((b) => `<li>${escapeHtml(b)}</li>`)
                      .join("")}</ul></div>`
                  : ""
              }
            </div>
          `
          : ""
      }
      <div class="sub-text" data-testid="delivery-step-breakdown-${escapeHtml(job.jobId)}">
        步骤构成：共 ${dm.stepExecutionBreakdown.totalSteps} 步（已完成 ${
          dm.stepExecutionBreakdown.completedSteps
        } 步 · <strong>人工网页接手导入 ${dm.stepExecutionBreakdown.manualStepsCount} 步</strong> · 自动执行 ${
          dm.stepExecutionBreakdown.automatedStepsCount
        } 步） · 可核验产物 ${dm.artifacts.length} 项 · 合格互异参考图 ${
          dm.gateAudit.verifiedUniqueReferenceImages
        }/${dm.gateAudit.requiredReferenceImages} · Flow 重投 ${dm.gateAudit.flowResubmitCount} / 重生成 ${
          dm.gateAudit.flowRegenerateCount
        }
      </div>
      ${pendingHtml}
      <div class="sub-section-label">分平台真实单位用量与估算误差</div>
      <ul class="manifest-list" data-testid="delivery-usage-list-${escapeHtml(job.jobId)}">${usageRowsHtml}</ul>
      <div class="sub-section-label">后端资源释放核验证据（Colab 开机 ${
        dm.resourceReleaseEvidence.colabInstancesCreatedCount
      } 次）</div>
      <ul class="manifest-list" data-testid="delivery-release-list-${escapeHtml(
        job.jobId,
      )}">${releaseRowsHtml}</ul>
      ${openManageHtml}
    </div>
  `;
}
function renderJobCard(state: PanelViewState, job: JobDetailView): string {
  const statusBadgeClass =
    job.status === "completed"
      ? "badge-ok"
      : job.status === "blocked" || job.status === "failed" || job.status === "cancelled"
        ? "badge-danger"
        : "badge-warn";

  const pausePendingBadge =
    job.pauseRequested && job.inFlightStepCount > 0
      ? `<span class="badge badge-warn">暂停中（等待在途回收）</span>`
      : "";

  const inFlightBanner = job.inFlightWarning
    ? `<div class="banner banner-warn" role="status" data-testid="job-inflight-warning">${escapeHtml(
        job.inFlightWarning,
      )}</div>`
    : job.status === "paused"
      ? `<div class="banner banner-warn" role="status" data-testid="job-paused-notice">
          <strong>已暂停后续步骤派发：</strong>${escapeHtml(
            job.pauseReason ?? "已停止新派发；恢复前将重新完整核验授权、账号、最新报价与剩余预算。",
          )}
        </div>`
      : "";

  const officialUrlsHtml =
    job.status === "reconciling" && job.officialVerifyUrls && job.officialVerifyUrls.length > 0
      ? `<div class="official-row" data-testid="job-official-verify-${escapeHtml(job.jobId)}">
          ${job.officialVerifyUrls
            .map((u) =>
              state.canOpenLinks
                ? `<button type="button" class="btn-subtle" data-action="open-link" data-url="${escapeHtml(
                    u.url,
                  )}">打开 ${escapeHtml(PLATFORM_LABELS[u.platform])} 官方核对</button>`
                : `<span class="sub-text official-url">官方核对（${escapeHtml(
                    PLATFORM_LABELS[u.platform],
                  )}）：${escapeHtml(u.url)}</span>`,
            )
            .join("")}
        </div>`
      : "";

  const blockedBanner = job.blockedCode
    ? `<div class="banner ${job.status === "reconciling" ? "banner-warn" : "banner-danger"}" data-testid="job-blocked-reason">
        <strong>${job.status === "reconciling" ? "待对账（在途预留冻结）" : "拦截"} [${escapeHtml(job.blockedCode)}]${
          job.blockedStepId ? ` · 步骤 ${escapeHtml(job.blockedStepId)}` : ""
        }：</strong>${escapeHtml(job.blockedReason ?? "已停止派发。")}
        ${
          job.status === "reconciling"
            ? `<div class="sub-text">在途扣费风险：在远端核实前严禁重复提交或擅自释放预留，下游依赖步骤已暂停派发。</div>`
            : ""
        }
        ${job.nextAction ? `<div class="sub-text">建议：${escapeHtml(job.nextAction)}</div>` : ""}
        ${officialUrlsHtml}
      </div>`
    : job.status === "cancelled" && job.blockedReason
      ? `<div class="banner banner-danger" data-testid="job-cancelled-reason">
          <strong>已取消说明：</strong>${escapeHtml(job.blockedReason)}
          ${job.nextAction ? `<div class="sub-text">提示：${escapeHtml(job.nextAction)}</div>` : ""}
        </div>`
      : "";

  const reconcileSummaryHtml =
    job.reconcileSummary &&
    (job.reconcileSummary.reconcileAttempts > 0 ||
      job.reconcileSummary.settlementSources.length > 0 ||
      job.reconcileSummary.externalBalanceNotes.length > 0 ||
      job.reconcileSummary.recentLogs.length > 0)
      ? `<div class="reconcile-summary-box" data-testid="job-reconcile-summary-${escapeHtml(job.jobId)}">
          <div class="badge-group">
            <span class="badge badge-neutral">核对 ${job.reconcileSummary.reconcileAttempts} 次</span>
            <span class="badge badge-ok">重投 ${job.reconcileSummary.resubmitCount} 次</span>
            <span class="badge badge-ok">重新生成 ${job.reconcileSummary.regenerateCount} 次</span>
            ${job.reconcileSummary.settlementSources
              .map(
                (src) =>
                  `<span class="badge ${settlementBadgeClass(src)}" data-testid="job-settlement-source-${escapeHtml(
                    src,
                  )}">结算来源：${escapeHtml(SETTLEMENT_SOURCE_LABELS[src])}</span>`,
              )
              .join("")}
          </div>
          ${job.reconcileSummary.externalBalanceNotes
            .map(
              (note) =>
                `<div class="sub-text" data-testid="job-external-balance-note"><strong>外部设备消费隔离：</strong>${escapeHtml(
                  note,
                )}</div>`,
            )
            .join("")}
        </div>`
      : "";

  const stepsHtml = `<ul class="step-list" data-testid="job-steps-${escapeHtml(job.jobId)}">${job.steps
    .map((step) => {
      const stepBadge =
        step.status === "completed"
          ? "badge-ok"
          : step.status === "blocked" || step.status === "failed" || step.status === "cancelled"
            ? "badge-danger"
            : "badge-warn";
      const costText =
        step.actualCosts.length > 0
          ? `实耗：${step.actualCosts.map((c) => c.displayValue).join(" / ")}`
          : step.latestQuotedCosts.length > 0
            ? `最新报价：${step.latestQuotedCosts.map((c) => c.displayValue).join(" / ")}`
            : step.plannedCosts.length > 0
              ? `预估：${step.plannedCosts.map((c) => c.displayValue).join(" / ")}`
              : "零消耗";
      const settlementSourceBadge =
        step.settlementSource && step.settlementSourceLabel
          ? `<span class="badge ${settlementBadgeClass(step.settlementSource)}" data-testid="step-settlement-${escapeHtml(
              step.stepId,
            )}">${escapeHtml(step.settlementSourceLabel)}</span>`
          : "";

      const channelBadge = step.executionChannelInfo
        ? `<span class="badge ${executionChannelBadgeClass(step.executionChannelInfo)}" data-testid="step-channel-${escapeHtml(
            step.stepId,
          )}">${escapeHtml(step.executionChannelInfo.channelLabel)} · ${
            step.executionChannelInfo.possibleCharge ? "可能扣用" : "零真实扣用"
          }</span>`
        : "";

      const originBadge =
        step.executionOrigin === "manual_handoff"
          ? `<span class="badge badge-warn" data-testid="step-origin-${escapeHtml(
              step.stepId,
            )}">${escapeHtml(step.executionOriginLabel ?? "人工网页接手导入")}</span>`
          : step.executionOrigin === "automated" && step.status !== "queued"
            ? `<span class="badge ${
                step.platform === "aistudio" && step.verificationSource ? "badge-ok" : "badge-neutral"
              }" data-testid="step-origin-${escapeHtml(step.stepId)}">${escapeHtml(
                step.executionOriginLabel ?? "自动执行",
              )}</span>`
            : "";

      const verificationSourceBadge =
        step.verificationSource && step.verificationSource !== "manual_handoff"
          ? `<span class="badge badge-ok" data-testid="step-verification-source-${escapeHtml(
              step.stepId,
            )}">${escapeHtml(step.verificationSourceLabel ?? step.verificationSource)}</span>`
          : "";

      const countSourceBadge =
        step.countSource === "local_counter"
          ? `<span class="badge badge-neutral" data-testid="step-count-source-${escapeHtml(
              step.stepId,
            )}">计数来源：本机计数</span>`
          : "";

      const waitingHandoffPanelHtml =
        step.status === "waiting_handoff" && step.handoff
          ? renderWaitingHandoffStepPanel(state, job, step.stepId, step.handoff)
          : "";

      const autoPermitCompletedSummaryHtml =
        step.autoPermit && step.autoPermit.status === "completed_verified" && !step.handoff
          ? `<div class="handoff-summary-box" data-testid="auto-permit-completed-${escapeHtml(
              step.stepId,
            )}">
              <div class="sub-text"><strong>自动网页分析校验完成</strong>（许可 ${escapeHtml(
                step.autoPermit.permitId,
              )} · 来源：${escapeHtml(
                step.autoPermit.verificationSourceLabel ?? "Playground 自动回读校验",
              )} · 本机计数：${escapeHtml(step.autoPermit.targetModel)} 今日第 ${
                step.autoPermit.localCounterValueAfter ?? 1
              } 次${
                step.autoPermit.completedAt
                  ? ` · 完成时间 ${escapeHtml(formatShortTime(step.autoPermit.completedAt))}`
                  : ""
              }）</div>
              ${
                step.autoPermit.resultSummary
                  ? `<div class="sub-text">${escapeHtml(step.autoPermit.resultSummary)}</div>`
                  : ""
              }
            </div>`
          : "";

      const aiStudioReconcilingWarnHtml =
        step.platform === "aistudio" && step.status === "reconciling"
          ? `<div class="banner banner-danger" role="alert" data-testid="aistudio-step-reconciling-warn-${escapeHtml(
              step.stepId,
            )}">
              <strong>【防重复提交强警告】</strong>请求可能已在 Playground 提交${
                step.autoPermit ? `（一次性许可 ${escapeHtml(step.autoPermit.permitId)}）` : ""
              }，请先在原页面核对生成历史或回读原结果后再核清，<strong>切勿盲目重复提交</strong>！
            </div>`
          : "";

      const importedHandoffSummaryHtml =
        step.handoff && step.handoff.status === "imported"
          ? `<div class="handoff-summary-box" data-testid="handoff-imported-summary-${escapeHtml(
              step.stepId,
            )}">
              <div class="sub-text"><strong>人工网页接手导入完成</strong>（凭据 ${escapeHtml(
                step.handoff.handoffRef,
              )} · 本机计数：${escapeHtml(step.handoff.targetModel)} 今日第 ${
                step.handoff.localCounterValueAfterImport ?? 1
              } 次 · 下游触发 ${step.handoff.downstreamTriggerCount} 次）</div>
              ${
                step.handoff.importedResultSummary
                  ? `<div class="sub-text">${escapeHtml(step.handoff.importedResultSummary)}</div>`
                  : ""
              }
            </div>`
          : "";

      const stepActions: string[] = [];
      if (state.canCallServerTools && step.status === "reconciling" && !step.needsArtifactRedownload) {
        stepActions.push(
          `<button type="button" class="btn-primary" data-action="control-reconcile" data-job-id="${escapeHtml(
            job.jobId,
          )}" data-step-id="${escapeHtml(step.stepId)}" data-testid="btn-reconcile-${escapeHtml(
            step.stepId,
          )}" ${state.busy ? "disabled" : ""}>核对原任务</button>`,
        );
      }
      if (state.canCallServerTools && step.canSafeRetry) {
        stepActions.push(
          `<button type="button" class="btn-primary" data-action="control-retry-unsubmitted" data-job-id="${escapeHtml(
            job.jobId,
          )}" data-step-id="${escapeHtml(step.stepId)}" data-testid="btn-retry-unsubmitted-${escapeHtml(
            step.stepId,
          )}" ${state.busy ? "disabled" : ""}>重试已证实未提交项</button>`,
        );
      }
      if (state.canCallServerTools && step.needsArtifactRedownload) {
        stepActions.push(
          `<button type="button" class="btn-primary" data-action="control-redownload-artifact" data-job-id="${escapeHtml(
            job.jobId,
          )}" data-step-id="${escapeHtml(step.stepId)}" data-testid="btn-redownload-step-${escapeHtml(
            step.stepId,
          )}" ${state.busy ? "disabled" : ""}>补下载原产物（不重新生成）</button>`,
        );
      }
      if (step.status === "reconciling" && step.officialVerifyUrl && state.canOpenLinks) {
        stepActions.push(
          `<button type="button" class="btn-subtle" data-action="open-link" data-url="${escapeHtml(
            step.officialVerifyUrl,
          )}" data-testid="btn-official-verify-${escapeHtml(step.stepId)}">打开官方核对入口</button>`,
        );
      }

      return `
        <li class="step-item" data-testid="step-item-${escapeHtml(step.stepId)}">
          <div class="card-head">
            <span><strong>${step.stepOrder + 1}. ${escapeHtml(step.title)}</strong> <span class="sub-text">(${escapeHtml(
              PLATFORM_LABELS[step.platform],
            )})</span></span>
            <div class="badge-group">
              <span class="badge ${stepBadge}">${escapeHtml(step.statusLabel)}</span>
              ${channelBadge}
              ${originBadge}
              ${verificationSourceBadge}
              ${countSourceBadge}
              ${settlementSourceBadge}
            </div>
          </div>
          <div class="sub-text">${escapeHtml(costText)}${
            step.remoteRef ? ` · 远端编号 ${escapeHtml(step.remoteRef)}` : ""
          }</div>
          ${aiStudioReconcilingWarnHtml}
          ${
            step.blockedReason && step.status !== "waiting_handoff"
              ? `<div class="sub-text"><strong>[${escapeHtml(
                  step.blockedCode ?? step.statusLabel,
                )}]</strong> ${escapeHtml(step.blockedReason)}</div>`
              : ""
          }
          ${waitingHandoffPanelHtml}
          ${autoPermitCompletedSummaryHtml}
          ${importedHandoffSummaryHtml}
          ${
            step.reconcileNote && step.reconcileNote !== step.blockedReason
              ? `<div class="sub-text">对账说明：${escapeHtml(step.reconcileNote)}</div>`
              : ""
          }
          ${
            step.externalBalanceNote
              ? `<div class="sub-text">外部余额提示：${escapeHtml(step.externalBalanceNote)}</div>`
              : ""
          }
          ${
            step.status === "reconciling" && step.officialVerifyUrl
              ? `<div class="sub-text official-url" data-testid="step-official-url-${escapeHtml(
                  step.stepId,
                )}">官方核对入口：${escapeHtml(step.officialVerifyUrl)}</div>`
              : ""
          }
          ${
            step.colabLongJob
              ? renderColabLongJobMonitorBox(
                  state,
                  step.colabLongJob,
                  `colab-long-job-${step.stepId}`,
                )
              : step.colabShortJob
                ? renderColabShortJobBox(
                    state,
                    step.colabShortJob,
                    `colab-short-job-${step.stepId}`,
                  )
                : ""
          }
          ${
            stepActions.length > 0
              ? `<div class="header-actions">${stepActions.join("")}</div>`
              : ""
          }
        </li>
      `;
    })
    .join("")}</ul>`;

  const runtimesHtml = renderJobRuntimeSection(state, job);
  const flowJobImagesHtml = renderFlowImageItemsSection(state, job.flowImageItems, "job");
  const flowJobVideosHtml = renderFlowVideoItemsSection(state, job.flowVideoItems, "job");

  const artifactsHtml =
    job.artifacts.length > 0
      ? `
        <div class="sub-section-label">${
          job.safetyAudit.executionMode === "simulated" ? "模拟产物清单" : "产物清单"
        }（${job.artifacts.length}）</div>
        <ul class="artifact-list" data-testid="job-artifacts-${escapeHtml(job.jobId)}">
          ${job.artifacts
            .map((art) => {
              const isFailed =
                art.verificationStatus === "failed" ||
                art.downloadStatus === "failed" ||
                art.downloadStatus === "corrupted";
              const artBadgeClass = isFailed ? "badge-danger" : "badge-ok";
              const artBadgeText = art.duplicateDetected
                ? "重复文件告警"
                : isFailed
                  ? "落盘失败待补下载"
                  : art.isSimulated
                    ? "模拟校验通过"
                    : "已校验";
              const dimSuffix =
                art.width && art.height
                  ? ` · ${art.width}×${art.height}`
                  : art.durationSeconds && art.resolution
                    ? ` · ${art.durationSeconds}s ${art.resolution}${
                        art.containerFormat ? ` ${art.containerFormat.toUpperCase()}` : ""
                      }`
                    : "";
              const redownloadBtn =
                state.canCallServerTools && isFailed
                  ? `<div class="header-actions">
                      <button
                        type="button"
                        class="btn-primary"
                        data-action="control-redownload-artifact"
                        data-job-id="${escapeHtml(job.jobId)}"
                        data-step-id="${escapeHtml(art.stepId)}"
                        data-artifact-id="${escapeHtml(art.artifactId)}"
                        data-testid="btn-redownload-artifact-${escapeHtml(art.artifactId)}"
                        ${state.busy ? "disabled" : ""}
                      >补下载原产物</button>
                    </div>`
                  : "";
              return `
              <li class="artifact-item" data-testid="artifact-item-${escapeHtml(art.artifactId)}">
                <div class="card-head">
                  <strong>${escapeHtml(art.title)}</strong>
                  <div class="badge-group">
                    <span class="badge ${artBadgeClass}">${artBadgeText}</span>
                    ${
                      art.executionOrigin
                        ? `<span class="badge ${
                            art.executionOrigin === "manual_handoff"
                              ? "badge-warn"
                              : art.platform === "aistudio" && art.verificationSource
                                ? "badge-ok"
                                : "badge-neutral"
                          }" data-testid="artifact-origin-${escapeHtml(art.artifactId)}">${escapeHtml(
                            art.executionOriginLabel ??
                              (art.executionOrigin === "manual_handoff" ? "人工网页接手导入" : "自动执行"),
                          )}</span>`
                        : ""
                    }
                    ${
                      art.verificationSource && art.verificationSource !== "manual_handoff"
                        ? `<span class="badge badge-ok" data-testid="artifact-verification-source-${escapeHtml(
                            art.artifactId,
                          )}">${escapeHtml(art.verificationSourceLabel ?? art.verificationSource)}</span>`
                        : ""
                    }
                    ${
                      art.countSource === "local_counter"
                        ? `<span class="badge badge-neutral">计数来源：本机计数</span>`
                        : ""
                    }
                    ${
                      art.redownloadCount && art.redownloadCount > 0
                        ? `<span class="badge badge-neutral">已补取 ${art.redownloadCount} 次（零重生成）</span>`
                        : ""
                    }
                  </div>
                </div>
                <div class="sub-text">${escapeHtml(art.relativePath)}${escapeHtml(dimSuffix)} · SHA-256 ${escapeHtml(
                  art.sha256.slice(0, 12),
                )}</div>
                ${
                  art.remoteArtifactRef || art.remoteRef
                    ? `<div class="sub-text official-url">原远端引用：${escapeHtml(
                        art.remoteArtifactRef ?? art.remoteRef ?? "",
                      )}</div>`
                    : ""
                }
                ${
                  art.lastDownloadError
                    ? `<div class="sub-text">异常：${escapeHtml(art.lastDownloadError)}</div>`
                    : ""
                }
                ${redownloadBtn}
              </li>
            `;
            })
            .join("")}
        </ul>
      `
      : "";

  const isLogsExpanded = state.expandedLogsJobId === job.jobId;
  const logsHtml = isLogsExpanded
    ? job.logs.length > 0
      ? `
        <div class="sub-section-label">步骤与监管日志（${job.logs.length} 条）</div>
        <ul class="log-list" data-testid="job-logs-${escapeHtml(job.jobId)}">
          ${job.logs
            .map(
              (log) => `
              <li class="log-item log-level-${escapeHtml(log.level)}">
                <div class="card-head">
                  <span class="badge badge-neutral">${escapeHtml(LOG_CATEGORY_LABELS[log.category])}${
                    log.stepId ? ` · ${escapeHtml(log.stepId)}` : ""
                  }</span>
                  <span class="sub-text">${escapeHtml(formatShortTime(log.createdAt))}</span>
                </div>
                <div>${escapeHtml(log.message)}</div>
              </li>
            `,
            )
            .join("")}
        </ul>
      `
      : `<div class="sub-text" data-testid="job-logs-${escapeHtml(job.jobId)}">该任务暂无步骤日志。</div>`
    : "";

  const isExpanded = state.expandedJobId === job.jobId;
  const ledgerHtml =
    isExpanded && job.ledgerEntries.length > 0
      ? `
        <div class="sub-section-label">预算账本流水（${job.ledgerEntries.length} 条）</div>
        <ul class="diff-list" data-testid="job-ledger-${escapeHtml(job.jobId)}">
          ${job.ledgerEntries
            .map(
              (entry) => `
              <li class="diff-item">
                <span><span class="badge badge-neutral">${escapeHtml(
                  LEDGER_TYPE_LABELS[entry.entryType],
                )}</span> <span class="badge badge-neutral">${escapeHtml(
                  LEDGER_BASIS_LABELS[entry.basis] ?? entry.basis,
                )}</span> <strong>${escapeHtml(entry.amountDisplay)}</strong> · ${escapeHtml(
                  entry.stepId,
                )} · 周期 ${escapeHtml(entry.cycleKey)}</span>
                <span class="sub-text">${escapeHtml(entry.note)}</span>
              </li>
            `,
            )
            .join("")}
        </ul>
      `
      : isExpanded
        ? `<div class="sub-text">该任务未产生任何预留或结算流水（预留 0）。</div>`
        : "";

  const canPauseJob =
    state.canCallServerTools &&
    (job.status === "running" || job.status === "queued") &&
    !job.pauseRequested &&
    !job.cancelRequested;
  const canResumeJob =
    state.canCallServerTools &&
    (job.status === "paused" || (job.status === "running" && job.pauseRequested)) &&
    !job.cancelRequested;
  const canCancelJob =
    state.canCallServerTools &&
    (job.status === "running" ||
      job.status === "queued" ||
      job.status === "paused" ||
      job.status === "waiting_handoff") &&
    !job.cancelRequested;
  const jobReconcileBtn =
    state.canCallServerTools && job.status === "reconciling"
      ? `<button
          type="button"
          class="btn-primary"
          data-action="control-reconcile"
          data-job-id="${escapeHtml(job.jobId)}"
          data-testid="btn-reconcile-job-${escapeHtml(job.jobId)}"
          ${state.busy ? "disabled" : ""}
        >核对原任务</button>`
      : "";

  const workflowPipelineHtml = renderWorkflowPipelineProgressBar(job);
  const deliveryManifestHtml = renderWorkflowDeliveryManifestCard(state, job);

  return `
    <article class="budget-slot" data-testid="job-card-${escapeHtml(job.jobId)}">
      <div class="card-head">
        <strong>${escapeHtml(job.jobId)}</strong>
        <div class="badge-group">
          <span class="badge ${statusBadgeClass}" data-testid="job-status-${escapeHtml(job.jobId)}">${escapeHtml(
            job.statusLabel,
          )}</span>
          <span class="badge ${
            job.safetyAudit.executionMode === "simulated"
              ? "badge-neutral"
              : job.executionTruth?.mayIncurRealCharge
                ? "badge-danger"
                : "badge-warn"
          }" data-testid="job-mode-${escapeHtml(job.jobId)}">${escapeHtml(
            JOB_EXECUTION_MODE_LABELS[job.safetyAudit.executionMode] ?? job.safetyAudit.executionMode,
          )}</span>
          ${pausePendingBadge}
          <span class="badge badge-neutral">控制 v${job.controlVersion}</span>
          <span class="badge badge-neutral">进度 ${job.completedSteps}/${job.totalSteps}</span>
          <span class="badge badge-neutral">策略 v${job.effectivePolicyVersion}</span>
        </div>
      </div>
      <div class="sub-text">目标：${escapeHtml(job.goal)}</div>
      <div class="sub-text">
        账号 ${escapeHtml(job.accountAlias)} · 请求键 ${escapeHtml(job.requestKey)} · 在途 ${
          job.inFlightStepCount
        } · 真实外部调用 ${job.safetyAudit.externalRealCalls} · 付费回退 ${
          job.safetyAudit.paidApiFallbacks
        }
      </div>
      ${workflowPipelineHtml}
      ${inFlightBanner}
      ${blockedBanner}
      ${reconcileSummaryHtml}
      ${deliveryManifestHtml}
      ${flowJobImagesHtml}
      ${flowJobVideosHtml}
      ${stepsHtml}
      ${runtimesHtml}
      ${artifactsHtml}
      ${logsHtml}
      ${ledgerHtml}
      <div class="header-actions">
        ${jobReconcileBtn}
        ${
          canPauseJob
            ? `<button
                type="button"
                class="btn-subtle"
                data-testid="btn-pause-job-${escapeHtml(job.jobId)}"
                data-action="pause-job"
                data-job-id="${escapeHtml(job.jobId)}"
                data-control-version="${job.controlVersion}"
                ${state.busy ? "disabled" : ""}
              >暂停后续步骤</button>`
            : ""
        }
        ${
          canResumeJob
            ? `<button
                type="button"
                class="btn-primary"
                data-testid="btn-resume-job-${escapeHtml(job.jobId)}"
                data-action="resume-job"
                data-job-id="${escapeHtml(job.jobId)}"
                data-control-version="${job.controlVersion}"
                ${state.busy ? "disabled" : ""}
              >恢复</button>`
            : ""
        }
        ${
          canCancelJob
            ? `<button
                type="button"
                class="btn-danger"
                data-testid="btn-cancel-job-${escapeHtml(job.jobId)}"
                data-action="cancel-job"
                data-job-id="${escapeHtml(job.jobId)}"
                data-control-version="${job.controlVersion}"
                ${state.busy ? "disabled" : ""}
              >取消任务</button>`
            : ""
        }
        <button
          type="button"
          class="btn-subtle"
          data-testid="btn-toggle-logs-${escapeHtml(job.jobId)}"
          data-action="toggle-job-logs"
          data-job-id="${escapeHtml(job.jobId)}"
        >${isLogsExpanded ? "收起步骤日志" : `查看步骤日志 (${job.logs.length})`}</button>
        <button
          type="button"
          class="btn-subtle"
          data-action="toggle-job-ledger"
          data-job-id="${escapeHtml(job.jobId)}"
        >${isExpanded ? "收起账本流水" : `查看账本流水 (${job.ledgerEntries.length})`}</button>
      </div>
    </article>
  `;
}

function renderCompactPlanCard(
  state: PanelViewState,
  plan: PlanPreviewResult,
  currentPolicyVersion: number,
): string {
  const submitLabel = getPlanSubmitButtonLabel(plan, true);
  const submitMode = getPlanSubmitModeAttr(plan);
  const truthBadgeHtml = plan.executionTruth
    ? `<span class="badge ${planTruthBadgeClass(plan)}" data-testid="compact-plan-truth-${escapeHtml(
        plan.planId,
      )}">${escapeHtml(plan.executionTruth.overallLabel)}${
        plan.executionTruth.mayIncurRealCharge ? " · 可能真实扣用" : " · 零真实扣用"
      }</span>`
    : "";
  const submitBtn =
    state.canCallServerTools && plan.canDispatch
      ? `<div class="header-actions">
          <button
            type="button"
            class="btn-primary"
            data-action="submit-plan"
            data-plan-id="${escapeHtml(plan.planId)}"
            data-policy-version="${currentPolicyVersion}"
            data-overall-mode="${escapeHtml(submitMode)}"
            data-may-charge="${plan.executionTruth?.mayIncurRealCharge ? "true" : "false"}"
            ${state.busy ? "disabled" : ""}
          >${escapeHtml(submitLabel)}</button>
        </div>`
      : "";

  return `
    <div class="budget-slot" data-testid="compact-plan-${escapeHtml(plan.planId)}">
      <div class="card-head">
        <strong>${escapeHtml(plan.planId)}</strong>
        <div class="badge-group">
          ${truthBadgeHtml}
          <span class="badge ${plan.canDispatch ? "badge-ok" : "badge-warn"}">
            ${plan.canDispatch ? "核验可派发" : `已拦截（${plan.blockers.length} 项阻塞）`}
          </span>
        </div>
      </div>
      <div class="sub-text">目标：${escapeHtml(plan.goal)}</div>
      <div class="sub-text">拓扑：${escapeHtml(plan.topologicalOrder.join(" → "))} · 策略 v${plan.policyVersion}</div>
      ${submitBtn}
    </div>
  `;
}

function renderBudgetPanel(state: PanelViewState, snapshot: HubSnapshot): string {
  const policy = snapshot.policy;

  if (!snapshot.activeProject) {
    const slotsHtml = policy.slots
      .map(
        (slot) => `
        <div class="budget-slot">
          <div class="card-head">
            <strong>${escapeHtml(slot.platformLabel)}</strong>
            <span class="badge badge-warn">未设定上限</span>
          </div>
          <div class="sub-text">计量单位：${escapeHtml(slot.unitSummary)}</div>
          <div class="sub-text">
            上限：${escapeHtml(slot.limitDisplay)} · 已用：${escapeHtml(
              slot.usedDisplay,
            )} · 预留：${escapeHtml(slot.reservedDisplay)} · 状态：${escapeHtml(slot.availableDisplay)}
          </div>
        </div>
      `,
      )
      .join("");

    return `
      <section id="panel-budget" role="tabpanel" aria-labelledby="tab-budget" class="panel-stack">
        <div class="card">
          <div class="card-head">
            <h2 class="card-title">预算与授权边界</h2>
            <span class="badge badge-ok">额外付费已关闭</span>
          </div>
          <p class="sub-text">${escapeHtml(policy.notice)}</p>
          <div class="panel-stack">${slotsHtml}</div>
          <p class="sub-text">安全防线：禁止自动切换到开发者付费 API、禁止自动充值或跨未授权积分池补扣；提额与放宽权限须本人本地确认。</p>
        </div>
        ${renderLifecyclePreflightCard(state, snapshot)}
      </section>
    `;
  }

  // 1. Policy overview & safety guardrails card
  const allowedPlatsText =
    policy.allowedPlatforms.length > 0
      ? policy.allowedPlatforms.map((p) => PLATFORM_LABELS[p]).join("、")
      : "无（尚未授权任何平台）";
  const allowedPoolsText =
    policy.flowAllowedCreditPools.length > 0
      ? policy.flowAllowedCreditPools.map((p) => FLOW_CREDIT_POOL_LABELS[p]).join("、")
      : "未授权";

  const summaryCardHtml = `
    <div class="card" data-testid="policy-summary-card">
      <div class="card-head">
        <h2 class="card-title">预算与授权边界（策略 v${policy.policyVersion}）</h2>
        <div class="badge-group">
          <span class="badge badge-ok">额外付费已关闭</span>
          <span class="badge badge-ok">禁止付费 API</span>
          ${policy.revoked ? `<span class="badge badge-danger">已撤销授权</span>` : ""}
        </div>
      </div>
      <p class="sub-text">${escapeHtml(policy.notice)}</p>
      <div class="meta-grid">
        <div class="metric-box">
          <div class="metric-label">绑定账号别名</div>
          <div class="metric-value" data-testid="policy-account-alias">${escapeHtml(
            policy.accountAlias ?? "未绑定",
          )}</div>
        </div>
        <div class="metric-box">
          <div class="metric-label">预算周期（用户时区）</div>
          <div class="metric-value">${escapeHtml(policy.timeZone)} · ${
            policy.cycleType === "daily" ? "按日" : "按月"
          } (${escapeHtml(policy.cycleKey)})</div>
        </div>
        <div class="metric-box">
          <div class="metric-label">产物输出目录范围</div>
          <div class="metric-value">${escapeHtml(policy.outputDirScope)}</div>
        </div>
        <div class="metric-box">
          <div class="metric-label">已授权平台 / Colab 并发</div>
          <div class="metric-value">${escapeHtml(allowedPlatsText)} · 并发 ${
            policy.colabMaxConcurrentRuntimes === null
              ? "未设定"
              : `${policy.colabMaxConcurrentRuntimes} 个`
          }</div>
        </div>
      </div>
      <div class="sub-text">Colab 允许硬件：${escapeHtml(
        policy.colabAllowedHardware && policy.colabAllowedHardware.length > 0
          ? policy.colabAllowedHardware.join("、")
          : "未授权",
      )} · Windows 执行核验：${
        policy.colabWindowsExecutionVerified ? "已核验（受监督短任务）" : "未核验（保留只读）"
      } · Flow 允许积分池：${escapeHtml(
        allowedPoolsText,
      )}（禁止未授权 AI credits） · 策略版本：v${policy.policyVersion}</div>
      ${
        state.canCallServerTools
          ? `<div class="header-actions">
              <button type="button" id="btn-toggle-policy-form" class="btn-primary" data-action="toggle-policy-form" ${
                state.busy ? "disabled" : ""
              }>${state.showPolicyForm ? "收起授权/预算表单" : "调整授权与预算"}</button>
              <button type="button" id="btn-revoke-policy" class="btn-danger" data-action="revoke-policy" ${
                state.busy ? "disabled" : ""
              }>一键撤销全部授权</button>
            </div>`
          : ""
      }
    </div>
  `;

  // 2. Pending Human Confirmation Proposals
  const proposalsHtml =
    policy.pendingProposals.length > 0
      ? `
        <section class="card proposal-card" data-testid="pending-proposals" aria-labelledby="pending-proposals-title">
          <div class="card-head">
            <h3 id="pending-proposals-title" class="card-title">待本人核准的策略变更提案</h3>
            <span class="badge badge-warn">仅可由本人在右侧栏确认生效</span>
          </div>
          <p class="sub-text">放宽权限、提额、换号或新增外发目录/脚本绝不会由模型自动生效。请核对以下具体差异后手动确认或拒绝：</p>
          <div class="panel-stack">
            ${policy.pendingProposals
              .map((prop) => {
                const tokenReady = Boolean(prop.challengeToken);
                return `
                  <article class="budget-slot" data-testid="proposal-item-${escapeHtml(prop.proposalId)}">
                    <div class="card-head">
                      <strong>${escapeHtml(prop.proposalId)}</strong>
                      <div class="badge-group">
                        <span class="badge badge-warn">基准策略 v${prop.basePolicyVersion}</span>
                        <span class="badge badge-neutral">${
                          prop.createdBy === "agent" ? "Agent 提议" : "面板提议"
                        }</span>
                      </div>
                    </div>
                    <div class="sub-text">变更说明：${escapeHtml(prop.reason)} · 发起时间：${escapeHtml(
                      formatShortTime(prop.createdAt),
                    )}</div>
                    <ul class="diff-list" data-testid="proposal-diffs">
                      ${prop.diffs
                        .map(
                          (d) => `
                          <li class="diff-item">
                            <span class="badge ${
                              d.riskLevel === "widening" ? "badge-warn" : "badge-ok"
                            }">${d.riskLevel === "widening" ? "放宽/提额" : "收紧"}</span>
                            <span><strong>${escapeHtml(d.label)}：</strong>${escapeHtml(
                              d.before,
                            )} → ${escapeHtml(d.after)}</span>
                          </li>
                        `,
                        )
                        .join("")}
                    </ul>
                    ${
                      state.canCallServerTools
                        ? `<div class="header-actions">
                            <button
                              type="button"
                              class="btn-primary"
                              data-action="confirm-proposal"
                              data-proposal-id="${escapeHtml(prop.proposalId)}"
                              data-base-version="${prop.basePolicyVersion}"
                              data-challenge-token="${escapeHtml(prop.challengeToken)}"
                              ${state.busy || !tokenReady ? "disabled" : ""}
                            >${tokenReady ? "本人核对并确认生效" : "正在同步核准令牌…"}</button>
                            <button
                              type="button"
                              class="btn-subtle"
                              data-action="reject-proposal"
                              data-proposal-id="${escapeHtml(prop.proposalId)}"
                              data-base-version="${prop.basePolicyVersion}"
                              ${state.busy ? "disabled" : ""}
                            >拒绝并作废提案</button>
                          </div>`
                        : ""
                    }
                  </article>
                `;
              })
              .join("")}
          </div>
        </section>
      `
      : "";

  // 3. Policy Proposal / Tightening Form
  const formHtml = state.showPolicyForm ? renderPolicyFormCard(state) : "";

  // 4. Three-Platform Multi-Unit Four-Tier Budgets
  const unitCardsHtml =
    policy.budgets.length > 0
      ? policy.budgets.map(renderUnitBudgetCard).join("")
      : policy.slots
          .map(
            (slot) => `
            <div class="budget-slot">
              <div class="card-head">
                <strong>${escapeHtml(slot.platformLabel)}</strong>
                <span class="badge badge-warn">未设定上限</span>
              </div>
              <div class="sub-text">计量单位：${escapeHtml(slot.unitSummary)}</div>
            </div>
          `,
          )
          .join("");

  const budgetsCardHtml = `
    <section class="card" data-testid="budget-units-section" aria-labelledby="budget-units-title">
      <div class="card-head">
        <h3 id="budget-units-title" class="card-title">三平台独立单位与四级预算</h3>
        <span class="badge badge-neutral">严禁跨单位换算</span>
      </div>
      <div class="panel-stack">${unitCardsHtml}</div>
    </section>
  `;

  // 5. Authorization Boundaries (Allowed Dirs + Approved Scripts)
  const dirsHtml =
    policy.allowedInputDirs.length > 0
      ? `<ul class="boundary-list" data-testid="allowed-dirs-list">${policy.allowedInputDirs
          .map(
            (dir) => `
            <li class="boundary-item">
              <div class="boundary-meta">
                <strong>${escapeHtml(dir.label)}</strong>
                <span class="sub-text">指纹 ${escapeHtml(dir.pathFingerprint.slice(0, 12))}</span>
              </div>
              ${
                state.canCallServerTools
                  ? `<button type="button" class="btn-subtle" data-action="remove-allowed-dir" data-dir-id="${escapeHtml(
                      dir.dirId,
                    )}" ${state.busy ? "disabled" : ""}>移除</button>`
                  : ""
              }
            </li>
          `,
          )
          .join("")}</ul>`
      : `<p class="sub-text">尚未授权任何允许外发目录（默认禁止外发任何本地文件）。</p>`;

  const scriptsHtml =
    policy.approvedScripts.length > 0
      ? `<ul class="boundary-list" data-testid="approved-scripts-list">${policy.approvedScripts
          .map((scr) => {
            const badgeClass =
              scr.status === "verified" ? "badge-ok" : "badge-danger";
            const statusText =
              scr.status === "verified"
                ? "SHA-256 一致"
                : scr.status === "changed"
                  ? "内容已变更需重核"
                  : "文件缺失";
            return `
              <li class="boundary-item">
                <div class="boundary-meta">
                  <strong>${escapeHtml(scr.label)}</strong>
                  <span class="badge ${badgeClass}">${statusText}</span>
                  <span class="sub-text">${escapeHtml(PLATFORM_LABELS[scr.platform])} · ${escapeHtml(
                    scr.sha256.slice(0, 12),
                  )}</span>
                </div>
                ${
                  state.canCallServerTools
                    ? `<button type="button" class="btn-subtle" data-action="remove-approved-script" data-script-id="${escapeHtml(
                        scr.scriptId,
                      )}" ${state.busy ? "disabled" : ""}>移除</button>`
                    : ""
                }
              </li>
            `;
          })
          .join("")}</ul>`
      : `<p class="sub-text">尚未核准可运行脚本模板（内容变更后原授权自动失效）。</p>`;

  const boundariesCardHtml = `
    <section class="card" data-testid="auth-boundaries-section" aria-labelledby="auth-boundaries-title">
      <div class="card-head">
        <h3 id="auth-boundaries-title" class="card-title">外发目录白名单与脚本模板</h3>
        <span class="badge badge-ok">realpath + SHA-256</span>
      </div>
      <div class="sub-section-label">允许外发目录（${policy.allowedInputDirs.length}）</div>
      ${dirsHtml}
      <div class="sub-section-label">已核准脚本模板（${policy.approvedScripts.length}）</div>
      ${scriptsHtml}
    </section>
  `;

  // 6. Zero-Spend Plan Previews
  const plansHtml =
    policy.recentPlans.length > 0
      ? policy.recentPlans
          .map((plan) => renderFullPlanPreviewCard(state, plan, policy.policyVersion))
          .join("")
      : `<p class="sub-text">当前项目尚无零消费任务预检记录。可在对话中调用 hub_plan 预览步骤依赖、上界估算与停止条件。</p>`;

  const plansCardHtml = `
    <section class="card" data-testid="plan-preview-section" aria-labelledby="plan-preview-title">
      <div class="card-head">
        <h3 id="plan-preview-title" class="card-title">零消费任务预检计划</h3>
        <span class="badge badge-ok">预留 0 · 零外部调用</span>
      </div>
      <div class="panel-stack">${plansHtml}</div>
    </section>
  `;

  // 7. Immutable Policy Change History
  const historyHtml =
    policy.changeHistory.length > 0
      ? `<ul class="event-list" data-testid="policy-history-list">${policy.changeHistory
          .map(
            (entry) => `
            <li class="event-item">
              <span class="badge badge-neutral">v${entry.policyVersion} · ${escapeHtml(
                CHANGE_KIND_LABELS[entry.changeKind],
              )}</span>
              <span>${escapeHtml(entry.summary)}</span>
              <span class="sub-text">(${escapeHtml(formatShortTime(entry.createdAt))})</span>
            </li>
          `,
          )
          .join("")}</ul>`
      : `<p class="sub-text">当前项目尚无策略变更历史记录。</p>`;

  const historyCardHtml = `
    <section class="card" data-testid="policy-history-section" aria-labelledby="policy-history-title">
      <div class="card-head">
        <h3 id="policy-history-title" class="card-title">策略变更历史（不可篡改）</h3>
        <span class="badge badge-neutral">共 ${policy.changeHistory.length} 条</span>
      </div>
      ${historyHtml}
    </section>
  `;

  const diagnosticsCardHtml = renderBudgetDiagnosticsCard(state, snapshot);
  const lifecycleCardHtml = renderLifecyclePreflightCard(state, snapshot);

  return `
    <section id="panel-budget" role="tabpanel" aria-labelledby="tab-budget" class="panel-stack">
      ${summaryCardHtml}
      ${proposalsHtml}
      ${formHtml}
      ${budgetsCardHtml}
      ${boundariesCardHtml}
      ${plansCardHtml}
      ${diagnosticsCardHtml}
      ${lifecycleCardHtml}
      ${historyCardHtml}
    </section>
  `;
}

function renderUnitBudgetCard(unit: PolicyUnitBudgetView): string {
  return `
    <div class="budget-slot" data-testid="unit-budget-${escapeHtml(unit.platform)}-${escapeHtml(
      unit.unitKey,
    )}">
      <div class="card-head">
        <strong>${escapeHtml(unit.platformLabel)} · ${escapeHtml(unit.unitLabel)}</strong>
        <span class="badge ${unit.configured ? "badge-ok" : "badge-warn"}">
          ${unit.configured ? `可分配 ${escapeHtml(unit.allocatableDisplay)}` : "未设定"}
        </span>
      </div>
      <div class="sub-text">最小刻度：${escapeHtml(unit.minorUnitLabel)}${
        unit.poolNote ? ` · ${escapeHtml(unit.poolNote)}` : ""
      }</div>
      <div class="tier-grid">
        <div class="tier-cell"><span>账号周期上限</span><strong>${escapeHtml(
          unit.accountCycleLimitDisplay,
        )}</strong></div>
        <div class="tier-cell"><span>项目上限</span><strong>${escapeHtml(
          unit.projectLimitDisplay,
        )}</strong></div>
        <div class="tier-cell"><span>单任务上限</span><strong>${escapeHtml(
          unit.taskLimitDisplay,
        )}</strong></div>
        <div class="tier-cell"><span>安全余量</span><strong>${escapeHtml(
          unit.safetyMarginDisplay,
        )}</strong></div>
      </div>
      <div class="sub-text">
        账号已用 ${escapeHtml(unit.accountUsedDisplay)} / 预留 ${escapeHtml(
          unit.accountReservedDisplay,
        )} · 项目已用 ${escapeHtml(unit.projectUsedDisplay)} / 预留 ${escapeHtml(
          unit.projectReservedDisplay,
        )}
      </div>
    </div>
  `;
}

function renderFullPlanPreviewCard(
  state: PanelViewState,
  plan: PlanPreviewResult,
  currentPolicyVersion: number,
): string {
  const unitRows = plan.costSummaryByUnit
    .map(
      (u) => `
      <div class="plan-unit-row">
        <strong>${escapeHtml(u.platformLabel)} · ${escapeHtml(u.unitLabel)}</strong>
        <span class="sub-text">上界 ${escapeHtml(u.estimatedUpperBoundDisplay)} · 可分配 ${escapeHtml(
          u.effectiveAllocatableDisplay,
        )} · ${
          u.withinBudget
            ? "预算内"
            : u.unknownCost
              ? "COST_UNKNOWN"
              : `缺口 ${escapeHtml(u.shortfallDisplay)}`
        }</span>
      </div>
    `,
    )
    .join("");

  const blockersHtml =
    plan.blockers.length > 0
      ? `<ul class="blocker-list">${plan.blockers
          .map(
            (b) => `
            <li class="blocker-item">
              <strong>[${escapeHtml(b.code)}]</strong> ${escapeHtml(b.message)}
              <span class="sub-text">建议：${escapeHtml(b.nextAction)}</span>
            </li>
          `,
          )
          .join("")}</ul>`
      : `<div class="sub-text">无阻塞项，已满足当前策略 v${plan.policyVersion} 预检条件（未触发执行）。</div>`;

  const submitLabel = getPlanSubmitButtonLabel(plan, false);
  const submitMode = getPlanSubmitModeAttr(plan);
  const truthBadgeHtml = plan.executionTruth
    ? `<span class="badge ${planTruthBadgeClass(plan)}" data-testid="plan-truth-${escapeHtml(
        plan.planId,
      )}">${escapeHtml(plan.executionTruth.overallLabel)}${
        plan.executionTruth.mayIncurRealCharge ? " · 可能真实扣用" : " · 零真实扣用"
      }</span>`
    : "";
  const planStepChannelsHtml = renderPlanStepChannelsHtml(plan);
  const submitBtnHtml =
    state.canCallServerTools && plan.canDispatch
      ? `<div class="header-actions">
          <button
            type="button"
            class="btn-primary"
            data-action="submit-plan"
            data-plan-id="${escapeHtml(plan.planId)}"
            data-policy-version="${currentPolicyVersion}"
            data-overall-mode="${escapeHtml(submitMode)}"
            data-may-charge="${plan.executionTruth?.mayIncurRealCharge ? "true" : "false"}"
            ${state.busy ? "disabled" : ""}
          >${escapeHtml(submitLabel)}</button>
        </div>`
      : "";

  return `
    <article class="budget-slot" data-testid="plan-item-${escapeHtml(plan.planId)}">
      <div class="card-head">
        <strong>${escapeHtml(plan.planId)}</strong>
        <div class="badge-group">
          ${truthBadgeHtml}
          <span class="badge ${plan.canDispatch ? "badge-ok" : "badge-warn"}">
            ${plan.canDispatch ? "可派发" : "已拦截（仅草稿）"}
          </span>
          <span class="badge badge-neutral">策略 v${plan.policyVersion}</span>
        </div>
      </div>
      <div class="sub-text">目标：${escapeHtml(plan.goal)}</div>
      ${
        plan.workflowSummary?.isThreePlatformPipeline
          ? `<div class="sub-text" data-testid="plan-workflow-summary-${escapeHtml(
              plan.planId,
            )}"><strong>${escapeHtml(plan.workflowSummary.integrationLevelLabel)}：</strong>${escapeHtml(
              plan.workflowSummary.stageChainSummary,
            )}</div>`
          : ""
      }
      <div class="sub-text">输出目录：${escapeHtml(plan.outputDir)} · 拓扑：${escapeHtml(
        plan.topologicalOrder.join(" → "),
      )}</div>
      <div class="sub-text">零消费审计：已建任务 0 · 预算预留 0 · 外部生成/上传/开机 0</div>
      ${planStepChannelsHtml}
      <div class="panel-stack">${unitRows}</div>
      ${submitBtnHtml}
      <div class="sub-section-label">阻塞原因</div>
      ${blockersHtml}
      <div class="sub-section-label">停止条件（${plan.stopConditions.length}）</div>
      <ul class="precondition-list">
        ${plan.stopConditions.map((c) => `<li>${escapeHtml(c)}</li>`).join("")}
      </ul>
    </article>
  `;
}

function renderPolicyFormCard(state: PanelViewState): string {
  const f = state.policyForm;
  const disabled = state.busy ? "disabled" : "";
  return `
    <form id="policy-proposal-form" class="card" data-testid="policy-proposal-form">
      <div class="card-head">
        <h3 class="card-title">调整授权与四级预算</h3>
        <span class="badge badge-warn">提额/扩权需生成提案确认</span>
      </div>
      <div class="form-grid">
        <label class="field-stack">
          <span class="sub-text">绑定账号别名（禁止邮箱）</span>
          <input type="text" class="text-input" data-policy-field="accountAlias" maxlength="64" placeholder="例如：会员主号" value="${escapeHtml(
            f.accountAlias,
          )}" ${disabled}>
        </label>
        <label class="field-stack">
          <span class="sub-text">产物输出相对目录</span>
          <input type="text" class="text-input" data-policy-field="outputDirScope" maxlength="128" placeholder="AIHub/outputs" value="${escapeHtml(
            f.outputDirScope,
          )}" ${disabled}>
        </label>
      </div>
      <div class="checkbox-row" role="group" aria-label="允许启用的平台">
        <label class="check-item"><input type="checkbox" data-policy-field="allowColab" ${
          f.allowColab ? "checked" : ""
        } ${disabled}> Colab</label>
        <label class="check-item"><input type="checkbox" data-policy-field="allowFlow" ${
          f.allowFlow ? "checked" : ""
        } ${disabled}> Flow</label>
        <label class="check-item"><input type="checkbox" data-policy-field="allowAiStudio" ${
          f.allowAiStudio ? "checked" : ""
        } ${disabled}> AI Studio</label>
      </div>
      <div class="sub-section-label">Colab（CU / 最长分钟 / 并发实例）</div>
      <div class="form-grid">
        <label class="field-stack"><span class="sub-text">账号周期 CU</span><input type="number" step="0.01" min="0" class="text-input" data-policy-field="colabCuAccount" value="${escapeHtml(
          f.colabCuAccount,
        )}" ${disabled}></label>
        <label class="field-stack"><span class="sub-text">项目 CU</span><input type="number" step="0.01" min="0" class="text-input" data-policy-field="colabCuProject" value="${escapeHtml(
          f.colabCuProject,
        )}" ${disabled}></label>
        <label class="field-stack"><span class="sub-text">单任务 CU</span><input type="number" step="0.01" min="0" class="text-input" data-policy-field="colabCuTask" value="${escapeHtml(
          f.colabCuTask,
        )}" ${disabled}></label>
        <label class="field-stack"><span class="sub-text">CU 安全余量</span><input type="number" step="0.01" min="0" class="text-input" data-policy-field="colabCuMargin" value="${escapeHtml(
          f.colabCuMargin,
        )}" ${disabled}></label>
        <label class="field-stack"><span class="sub-text">单任务分钟</span><input type="number" step="1" min="0" class="text-input" data-policy-field="colabDurationTask" value="${escapeHtml(
          f.colabDurationTask,
        )}" ${disabled}></label>
        <label class="field-stack"><span class="sub-text">并发实例上限</span><input type="number" step="1" min="0" class="text-input" data-policy-field="colabConcurrency" value="${escapeHtml(
          f.colabConcurrency,
        )}" ${disabled}></label>
      </div>
      <div class="checkbox-row" role="group" aria-label="Colab 允许硬件与 Windows 执行核验">
        <label class="check-item"><input type="checkbox" data-policy-field="colabHwCpu" ${
          f.colabHwCpu ? "checked" : ""
        } ${disabled}> 允许 CPU</label>
        <label class="check-item"><input type="checkbox" data-policy-field="colabHwT4" ${
          f.colabHwT4 ? "checked" : ""
        } ${disabled}> 允许 T4</label>
        <label class="check-item"><input type="checkbox" data-policy-field="colabHwL4" ${
          f.colabHwL4 ? "checked" : ""
        } ${disabled}> 允许 L4</label>
        <label class="check-item"><input type="checkbox" data-policy-field="colabWindowsVerified" ${
          f.colabWindowsVerified ? "checked" : ""
        } ${disabled}> 已核验 Windows 短任务执行</label>
      </div>
      <div class="sub-section-label">Flow（积分 / 图片张数 / 视频条数）</div>
      <div class="form-grid">
        <label class="field-stack"><span class="sub-text">账号周期积分</span><input type="number" step="1" min="0" class="text-input" data-policy-field="flowCreditsAccount" value="${escapeHtml(
          f.flowCreditsAccount,
        )}" ${disabled}></label>
        <label class="field-stack"><span class="sub-text">项目积分</span><input type="number" step="1" min="0" class="text-input" data-policy-field="flowCreditsProject" value="${escapeHtml(
          f.flowCreditsProject,
        )}" ${disabled}></label>
        <label class="field-stack"><span class="sub-text">单任务积分</span><input type="number" step="1" min="0" class="text-input" data-policy-field="flowCreditsTask" value="${escapeHtml(
          f.flowCreditsTask,
        )}" ${disabled}></label>
        <label class="field-stack"><span class="sub-text">积分安全余量</span><input type="number" step="1" min="0" class="text-input" data-policy-field="flowCreditsMargin" value="${escapeHtml(
          f.flowCreditsMargin,
        )}" ${disabled}></label>
        <label class="field-stack"><span class="sub-text">单任务图片张数</span><input type="number" step="1" min="0" class="text-input" data-policy-field="flowImagesTask" value="${escapeHtml(
          f.flowImagesTask,
        )}" ${disabled}></label>
        <label class="field-stack"><span class="sub-text">单任务视频条数</span><input type="number" step="1" min="0" class="text-input" data-policy-field="flowVideosTask" value="${escapeHtml(
          f.flowVideosTask,
        )}" ${disabled}></label>
      </div>
      <div class="checkbox-row" role="group" aria-label="允许的 Flow 积分池">
        <label class="check-item"><input type="checkbox" data-policy-field="flowPoolDaily" ${
          f.flowPoolDaily ? "checked" : ""
        } ${disabled}> 每日 Flow 积分池</label>
        <label class="check-item"><input type="checkbox" data-policy-field="flowPoolMonthly" ${
          f.flowPoolMonthly ? "checked" : ""
        } ${disabled}> 月度 Flow 积分池</label>
      </div>
      <div class="sub-section-label">AI Studio（按模型计次）</div>
      <div class="form-grid">
        <label class="field-stack"><span class="sub-text">模型标识</span><input type="text" class="text-input" data-policy-field="aistudioModelId" maxlength="64" value="${escapeHtml(
          f.aistudioModelId,
        )}" ${disabled}></label>
        <label class="field-stack"><span class="sub-text">每日可提交次数</span><input type="number" step="1" min="0" class="text-input" data-policy-field="aistudioAccountLimit" value="${escapeHtml(
          f.aistudioAccountLimit,
        )}" ${disabled}></label>
        <label class="field-stack"><span class="sub-text">单任务次数</span><input type="number" step="1" min="0" class="text-input" data-policy-field="aistudioTaskLimit" value="${escapeHtml(
          f.aistudioTaskLimit,
        )}" ${disabled}></label>
      </div>
      <label class="field-stack">
        <span class="sub-text">变更说明</span>
        <input type="text" class="text-input" data-policy-field="reason" maxlength="200" placeholder="例如：设定本次角色参考图实验测试预算" value="${escapeHtml(
          f.reason,
        )}" ${disabled}>
      </label>
      <div class="header-actions">
        <button type="submit" id="btn-submit-proposal" class="btn-primary" ${disabled}>生成待本人确认提案</button>
        <button type="button" id="btn-submit-tighten" class="btn-subtle" data-action="submit-tighten" ${disabled}>立即收紧上限</button>
      </div>
    </form>
  `;
}
