import { renderIcon } from "../icons.js";
import type { FlowModeId, PanelViewState } from "../types.js";
import { escapeHtml, getPlatformSummary, safeRenderPlatformSection } from "../utils.js";
import { renderFlowImageEditMatrixCard } from "./flow-image-edit-card.js";
import { renderFlowAssetsRecoveryCard } from "./flow-assets-recovery.js";
import { renderFlowImageQuotaCard } from "./flow-image-quota.js";
import { renderFlowManagedSetupCard } from "./flow-setup.js";
import { renderFlowVideoLimitsCard } from "./flow-video-limits.js";
import { renderFlowVideoEditCard } from "./flow-video-edit-card.js";
import { renderFlowVideoMultiAssetCard } from "./flow-video-multi-asset.js";
import { renderSourcePickerField } from "./source-picker.js";
import type {
  FlowImageEditOperation,
  FlowImageItemView,
  FlowImageVersionView,
  FlowVideoItemView,
  HubSnapshot,
  PlatformStatusSummary,
} from "../../shared/types.js";

function renderFlowImageRow(state: PanelViewState, item: FlowImageItemView): string {
  const tagClass =
    item.status === "completed"
      ? "tag tag-ok"
      : item.status === "reconciling" || item.status === "generating"
        ? "tag tag-warn"
        : item.status === "blocked" || item.status === "failed" || item.status === "redownload_needed"
          ? "tag tag-danger"
          : "tag";

  // V13 (#33): Show decodable badge, verified pixel dimensions, short SHA-256, and save path
  const decodableBadge =
    item.decodable === true
      ? `<span class="tag tag-ok" data-testid="flow-image-decodable-${escapeHtml(item.stepId)}">可解码</span>`
      : item.decodable === false
        ? `<span class="tag tag-danger" data-testid="flow-image-decodable-${escapeHtml(item.stepId)}">损坏不可解码</span>`
        : `<span class="tag" data-testid="flow-image-decodable-${escapeHtml(item.stepId)}">待核验</span>`;

  return `
    <li class="flat-item flow-gallery-item" data-testid="overview-flow-image-${escapeHtml(item.stepId)}">
      <div class="row-nowrap">
        <strong>第 ${item.itemIndex}/${item.totalItems} 张 · ${escapeHtml(item.modelId)}</strong>
        <span class="inline-group">
          ${decodableBadge}
          <span class="${tagClass}">${escapeHtml(item.statusLabel)}</span>
        </span>
      </div>
      <div class="sub-text">${escapeHtml(item.aspectRatio)} · ${escapeHtml(item.dimensionsDisplay)}${
        item.shortSha256 ? ` · SHA-256 ${escapeHtml(item.shortSha256)}` : ""
      }</div>
      ${
        item.relativePath
          ? `<div class="sub-text flow-save-path" data-testid="flow-image-path-${escapeHtml(item.stepId)}">保存位置：${escapeHtml(item.relativePath)}</div>`
          : ""
      }
      <div class="sub-text">${escapeHtml(item.chargeEvidence)}</div>
      ${
        item.blockedReason
          ? `<div class="sub-text" style="color:var(--danger)">原因：${escapeHtml(item.blockedReason)}</div>`
          : ""
      }
      <div class="action-row">
        ${
          state.canCallServerTools && item.status === "reconciling"
            ? `<button type="button" class="btn-solid" data-action="control-reconcile" data-job-id="${escapeHtml(item.jobId)}" data-step-id="${escapeHtml(item.stepId)}" ${state.busy ? "disabled" : ""}>核对原任务</button>`
            : ""
        }
        ${
          state.canCallServerTools &&
          (item.status === "redownload_needed" || item.status === "duplicate_alert")
            ? `<button type="button" class="btn-solid" data-action="control-redownload-artifact" data-job-id="${escapeHtml(item.jobId)}" data-step-id="${escapeHtml(item.stepId)}" ${state.busy ? "disabled" : ""}>补下载原图</button>`
            : ""
        }
      </div>
    </li>
  `;
}

// V13 (#33): Flow Image mode pool & quota strip
function renderFlowImagePoolStrip(
  snapshot: HubSnapshot,
  plat: PlatformStatusSummary,
): string {
  const metricByKey = new Map(plat.metrics.map((m) => [m.key, m]));
  const daily = metricByKey.get("daily_flow_credits");
  const monthly = metricByKey.get("monthly_flow_credits");
  const otherAi = metricByKey.get("other_ai_credits");
  const imageQuota = metricByKey.get("image_quota");

  const imgBudget = snapshot.policy.budgets.find(
    (b) => b.platform === "flow" && b.unitKey === "image_count",
  );
  const imgRemainingDisplay = imgBudget
    ? imgBudget.configured
      ? `可分配 ${imgBudget.allocatableMinor} 张`
      : imgBudget.taskLimitMinor !== null
        ? `单任务上限 ${imgBudget.taskLimitMinor} 张`
        : imageQuota?.displayValue ?? "未知"
    : imageQuota?.displayValue ?? "未知";

  const formatMetric = (m: typeof daily): string => {
    if (!m) return "未知";
    return `${m.displayValue}${m.freshness === "stale" ? "（陈旧）" : ""}`;
  };

  return `
    <section class="flow-pool-strip" aria-label="Flow 积分池与次数限制" data-testid="flow-image-pool-strip" data-patch-key="flow-image-pool-strip">
      <div class="flow-pool-cell">
        <span class="flow-pool-label">每日 Flow 积分</span>
        <strong class="flow-pool-val" data-testid="flow-pool-daily">${escapeHtml(formatMetric(daily))}</strong>
      </div>
      <div class="flow-pool-cell">
        <span class="flow-pool-label">月度 Flow 积分</span>
        <strong class="flow-pool-val" data-testid="flow-pool-monthly">${escapeHtml(formatMetric(monthly))}</strong>
      </div>
      <div class="flow-pool-cell">
        <span class="flow-pool-label">其他 AI 积分</span>
        <strong class="flow-pool-val" data-testid="flow-pool-other">${escapeHtml(formatMetric(otherAi))}</strong>
        <span class="flow-pool-note">不自动补扣</span>
      </div>
      <div class="flow-pool-cell">
        <span class="flow-pool-label">图片次数限制</span>
        <strong class="flow-pool-val" data-testid="flow-pool-image-count">${escapeHtml(imgRemainingDisplay)}</strong>
      </div>
    </section>
  `;
}

// V13 (#33): Flow Image mode gallery & partial-failure preservation notice
function renderFlowImageGallery(
  state: PanelViewState,
  plat: PlatformStatusSummary,
): string {
  const items = plat.flowImageItems ?? [];
  if (items.length === 0) {
    return `
      <div class="preview-frame" data-testid="flow-image-gallery" data-patch-key="flow-image-gallery">
        <div class="inline-group">${renderIcon("image")}<strong>图片创作预览区</strong></div>
        <p class="sub-text">在下方输入画面描述并先点击「预估用量」（零上传、零预留、零扣费），确认报价与积分池后再逐张生成。</p>
      </div>
    `;
  }

  const succeededCount = items.filter((i) => i.status === "completed").length;
  const issueCount = items.filter(
    (i) =>
      i.status === "blocked" ||
      i.status === "failed" ||
      i.status === "reconciling" ||
      i.status === "redownload_needed" ||
      i.status === "duplicate_alert",
  ).length;
  const partialNotice =
    succeededCount > 0 && issueCount > 0
      ? `<div class="notice notice-warn" role="status" data-testid="flow-image-partial-notice">部分未完成：已保留 ${succeededCount} 张已核验成功图片，另有 ${issueCount} 张待处理（严禁整批重跑、不换池、不切平台）。</div>`
      : "";

  return `
    <section class="section-group" data-testid="flow-image-gallery" data-patch-key="flow-image-gallery">
      <div class="row-nowrap">
        <h3>逐张进度与原图</h3>
        <span class="sub-text">已完成 ${succeededCount}/${items.length} 张</span>
      </div>
      ${partialNotice}
      <ul class="flat-list">${items.map((img) => renderFlowImageRow(state, img)).join("")}</ul>
    </section>
  `;
}

// V13 (#33): Inline zero-spend estimate readout
function renderFlowImageEstimateResult(
  state: PanelViewState,
  snapshot: HubSnapshot,
  plat: PlatformStatusSummary,
): string {
  if (state.flowImageEstimateError) {
    return `
      <div class="notice notice-danger" role="alert" data-testid="flow-image-estimate-result">
        <strong>预估未通过：</strong>${escapeHtml(state.flowImageEstimateError)}
      </div>
    `;
  }

  const plan = state.flowImageLastPlan;
  if (!plan) {
    return state.flowPreviewMessage
      ? `<div class="notice" role="status" data-testid="flow-preview-notice">${escapeHtml(state.flowPreviewMessage)}</div>`
      : "";
  }

  const firstStep = plan.steps[0];
  const channelInfo = firstStep?.executionChannelInfo;
  const channelText = channelInfo
    ? `${channelInfo.channelLabel}（${channelInfo.driverId}）`
    : plan.executionTruth?.overallLabel ?? "未核实渠道";

  const creditCost = plan.costSummaryByUnit.find((u) => u.unitKey === "flow_credits");
  const countCost = plan.costSummaryByUnit.find((u) => u.unitKey === "image_count");
  const poolLabel =
    state.flowCreditPool === "monthly_flow_credits" ? "月度 Flow 积分" : "每日 Flow 积分";

  const metricByKey = new Map(plat.metrics.map((m) => [m.key, m]));
  const dailyVal = metricByKey.get("daily_flow_credits")?.displayValue ?? "未知";
  const monthlyVal = metricByKey.get("monthly_flow_credits")?.displayValue ?? "未知";
  const otherAiVal = metricByKey.get("other_ai_credits")?.displayValue ?? "未知";

  const inputChecks = plan.steps.flatMap((s) => s.inputChecks);
  const uniqueAttachments = Array.from(
    new Map(inputChecks.map((c) => [c.label, c])).values(),
  );
  const attachmentsHtml =
    uniqueAttachments.length > 0
      ? uniqueAttachments
          .map(
            (att) =>
              `<span class="tag ${att.allowed ? "tag-ok" : "tag-danger"}">${escapeHtml(att.label)} · ${
                att.allowed ? "已授权" : "已拦截"
              }</span>`,
          )
          .join(" ")
      : `<span class="sub-text">无参考图附件</span>`;

  const blockersHtml =
    plan.blockers.length > 0
      ? `
        <ul class="flat-list" style="margin-top:6px">
          ${plan.blockers
            .map(
              (b) =>
                `<li class="sub-text" style="color:var(--danger)">[${escapeHtml(b.code)}] ${escapeHtml(b.message)}</li>`,
            )
            .join("")}
        </ul>
      `
      : "";

  const audit = plan.zeroSpendAudit;
  const perItemText = state.flowCreditsPerItemDraft.trim();
  const quoteDisplay =
    creditCost?.unknownCost
      ? "未知（COST_UNKNOWN · 已拦截启动）"
      : `${perItemText ? `${perItemText} 积分/张 · ` : ""}合计 ${creditCost?.estimatedUpperBoundDisplay ?? "未知"}`;

  const imgBudget = snapshot.policy.budgets.find(
    (b) => b.platform === "flow" && b.unitKey === "image_count",
  );
  const imgLimitText = imgBudget?.allocatableDisplay ?? countCost?.effectiveAllocatableDisplay ?? "未配置";

  return `
    <div class="flow-estimate-card ${plan.canDispatch ? "flow-estimate-ok" : "flow-estimate-blocked"}" role="status" data-testid="flow-image-estimate-result">
      <div class="row-nowrap">
        <strong>${plan.canDispatch ? "零消费预估通过 · 可启动生成" : "零消费预估已拦截 · 禁止启动"}</strong>
        <span class="tag ${plan.canDispatch ? "tag-ok" : "tag-danger"}">${plan.canDispatch ? "可派发" : "已拦截"}</span>
      </div>
      <div class="key-val-row"><span class="key">实际执行渠道</span><span class="val" data-testid="flow-est-channel">${escapeHtml(channelText)}</span></div>
      <div class="key-val-row"><span class="key">预估核价（逐张）</span><span class="val" data-testid="flow-est-quote">${escapeHtml(quoteDisplay)}</span></div>
      <div class="key-val-row"><span class="key">本次数量 / 次数限额</span><span class="val" data-testid="flow-est-count">${escapeHtml(countCost?.estimatedUpperBoundDisplay ?? state.flowImageCount)} · 限额 ${escapeHtml(imgLimitText)}</span></div>
      <div class="key-val-row"><span class="key">指定积分池</span><span class="val">${escapeHtml(poolLabel)}</span></div>
      <div class="key-val-row"><span class="key">池余额核对</span><span class="val">每日 ${escapeHtml(dailyVal)} · 月度 ${escapeHtml(monthlyVal)} · 其他 AI ${escapeHtml(otherAiVal)}（不自动补扣）</span></div>
      <div class="key-val-row"><span class="key">授权参考图附件</span><span class="val" data-testid="flow-est-attachments">${attachmentsHtml}</span></div>
      <div class="sub-text" data-testid="flow-est-zero-audit">零消费审计：上传 ${audit.externalUploadCalls} · 预留 ${audit.reservedDelta} · 真实提交 ${audit.externalGenerateCalls}</div>
      ${blockersHtml}
    </div>
  `;
}

// V13 (#33): Upgraded Flow Image mode composer (leaves Video mode untouched for #35)
function renderFlowImageComposer(
  state: PanelViewState,
  snapshot: HubSnapshot,
  plat: PlatformStatusSummary,
): string {
  const hasVerifiedPlanChannel = Boolean(
    state.flowImageLastPlan?.steps?.some(
      (s) => s.platform === "flow" && s.executionChannelInfo?.channelVerified,
    ),
  );
  const isFlowUnready =
    !hasVerifiedPlanChannel &&
    (plat.dependency?.installed === false ||
      plat.connectionStatus === "unconfigured" ||
      plat.connectionStatus === "disconnected");
  const canSubmit =
    !isFlowUnready &&
    Boolean(state.flowImageLastPlan?.canDispatch) &&
    state.canCallServerTools &&
    !state.busy;

  return `
    <section class="section-group" data-patch-key="flow-composer">
      <div class="row-nowrap">
        <h3>生成图片</h3>
        <span class="sub-text">逐张独立核价 · 仅 Flow 渠道</span>
      </div>
      ${renderFlowImageEstimateResult(state, snapshot, plat)}
      <div class="composer-box">
        <textarea
          id="flow-prompt-input"
          rows="2"
          aria-label="Flow 提示词"
          data-flow-prompt="true"
          placeholder="描述想生成的画面细节（未连接也可先编辑并自动保存）"
        >${escapeHtml(state.flowPromptDraft)}</textarea>
        ${renderSourcePickerField(state, {
          target: "flow_image_refs",
          label: "参考图素材（可选）",
          buttonLabel: "添加参考图",
          multiple: true,
          defaultMediaFilter: "image",
        })}
        <div class="composer-params">
          <select id="flow-image-model" aria-label="图片模型" data-flow-param="imageModel">
            ${selectOptions(["Nano Banana", "Nano Banana Pro", "imagen-4"], state.flowImageModel)}
          </select>
          <select id="flow-aspect-ratio" aria-label="画幅比例" data-flow-param="aspectRatio">
            ${selectOptions(["16:9", "1:1", "9:16", "4:3", "3:4"], state.flowAspectRatio)}
          </select>
          <select id="flow-image-count" aria-label="生成数量" data-flow-param="imageCount">
            ${selectOptions(["1 张", "2 张", "4 张"], state.flowImageCount)}
          </select>
          <select id="flow-credit-pool" aria-label="扣费积分池" data-flow-param="creditPool">
            <option value="daily_flow_credits" ${state.flowCreditPool === "daily_flow_credits" ? "selected" : ""}>每日 Flow 积分</option>
            <option value="monthly_flow_credits" ${state.flowCreditPool === "monthly_flow_credits" ? "selected" : ""}>月度 Flow 积分</option>
          </select>
        </div>
        <div class="row flow-composer-actions">
          <button type="button" class="btn-link" data-action="open-settings-section" data-section="budget">查看积分上限</button>
          <div class="action-row">
            <button
              type="button"
              class="btn-outline"
              id="btn-flow-image-estimate"
              data-testid="btn-flow-image-estimate"
              data-action="flow-image-estimate"
              ${state.busy || !state.canCallServerTools ? "disabled" : ""}
            >预估用量</button>
            ${
              isFlowUnready
                ? (() => {
                    const flowCaps = plat.flowManagedSetup?.transportCapabilities;
                    const canDownload = flowCaps?.downloadAvailable ?? true;
                    const canInteractiveLogin = flowCaps?.interactiveLoginAvailable ?? true;
                    const isNotInstalled = plat.dependency?.installed === false;
                    const stepKind = isNotInstalled
                      ? canDownload
                        ? "install_and_connect"
                        : "blocked_explain"
                      : plat.connectionStatus === "unconfigured"
                        ? canInteractiveLogin
                          ? "login"
                          : "blocked_explain"
                        : "repair";
                    const label =
                      stepKind === "install_and_connect"
                        ? "安装并连接 Flow"
                        : stepKind === "login"
                          ? "登录账号"
                          : stepKind === "blocked_explain"
                            ? "查看本机接入说明"
                            : "修复连接";
                    return `<button
                    type="button"
                    class="btn-outline"
                    id="btn-flow-image-in-place-step"
                    data-testid="flow-image-in-place-next-step"
                    data-action="r01-in-place-next-step"
                    data-platform="flow"
                    data-cap-id="flow:image"
                    data-step-kind="${stepKind}"
                  >${label}</button>`;
                  })()
                : `<button
                    type="button"
                    class="btn-solid"
                    id="btn-flow-image-generate"
                    data-testid="btn-flow-image-generate"
                    data-action="flow-image-generate"
                    ${canSubmit ? "" : "disabled"}
                  >${renderIcon("send")}<span>生成图片</span></button>`
            }
          </div>
        </div>
        <details class="source-manual-details" open>
          <summary>高级：手动查看路径或填写单张报价上界</summary>
          <div class="field-stack">
            <label class="field-label" for="flow-image-refs-input">授权参考图路径（可选，每行一个）</label>
            <textarea
              id="flow-image-refs-input"
              class="field-textarea flow-refs-textarea"
              data-testid="flow-image-refs"
              data-flow-refs="true"
              rows="2"
              placeholder="填写项目已授权输入目录内的本地参考图路径（留空则为文生图）"
            >${escapeHtml(state.flowImageRefsDraft)}</textarea>
            <div class="flow-quote-input-row">
              <label class="field-label" for="flow-credits-per-item">单张报价上界（积分，留空视为未知）</label>
              <input
                id="flow-credits-per-item"
                class="field-input flow-credits-input"
                type="text"
                inputmode="decimal"
                data-flow-credits-per-item="true"
                value="${escapeHtml(state.flowCreditsPerItemDraft)}"
                placeholder="如 0 或 2"
              />
            </div>
          </div>
        </details>
      </div>
    </section>
  `;
}

function renderFlowVideoRow(state: PanelViewState, item: FlowVideoItemView): string {
  const tagClass =
    item.status === "completed"
      ? "tag tag-ok"
      : item.status === "reconciling" || item.status === "remote_queued" || item.status === "rendering"
        ? "tag tag-warn"
        : item.status === "blocked" || item.status === "failed" || item.status === "redownload_needed"
          ? "tag tag-danger"
          : "tag";

  // V15 (#35): Show spec details, remote task ref, stage, container verification badge, delivery path & preserved remote ref
  const modeLabel = item.videoInputModeLabel ?? "文字生成";
  const specLine = `${item.durationSeconds}s · ${escapeHtml(item.resolution)} · ${escapeHtml(item.aspectRatio)} · ${escapeHtml(modeLabel)}`;
  const quoteLine =
    item.actualCredits !== null
      ? `实测 ${item.actualCredits} 积分`
      : item.quotedCredits !== null
        ? `报价 ${item.quotedCredits} 积分`
        : "待核价";
  const containerBadge =
    item.containerFormat && item.containerFormat !== "unknown"
      ? `<span class="tag ${item.openable ? "tag-ok" : "tag-danger"}" data-testid="flow-video-container-${escapeHtml(item.stepId)}">${escapeHtml(item.containerFormat.toUpperCase())} ${item.openable ? "可打开" : "校验未通过"}${item.shortSha256 ? ` · ${escapeHtml(item.shortSha256)}` : ""}</span>`
      : "";
  const preservedRefLine =
    item.remoteId && (item.remoteRefPreserved || item.status === "failed" || item.status === "reconciling" || item.status === "redownload_needed")
      ? `<div class="sub-text" data-testid="flow-video-remote-${escapeHtml(item.stepId)}">远端引用（已保留）：<code>${escapeHtml(item.remoteId)}</code> · 阶段：${escapeHtml(item.remoteStageLabel)}</div>`
      : item.remoteId
        ? `<div class="sub-text" data-testid="flow-video-remote-${escapeHtml(item.stepId)}">远端任务：<code>${escapeHtml(item.remoteId)}</code> · 阶段：${escapeHtml(item.remoteStageLabel)}</div>`
        : "";
  const deliveryLine = item.relativePath
    ? `<div class="sub-text" data-testid="flow-video-path-${escapeHtml(item.stepId)}">交付位置：${escapeHtml(item.relativePath)}</div>`
    : "";

  return `
    <li class="flat-item" data-testid="overview-flow-video-${escapeHtml(item.stepId)}">
      <div class="row-nowrap">
        <strong>第 ${item.itemIndex}/${item.totalItems} 条 · ${escapeHtml(item.modelId)}</strong>
        <span class="${tagClass}">${escapeHtml(item.statusLabel)}</span>
      </div>
      <div class="sub-text">${specLine} · ${quoteLine}</div>
      ${containerBadge ? `<div class="inline-group">${containerBadge}</div>` : ""}
      ${preservedRefLine}
      ${deliveryLine}
      ${item.blockedReason ? `<div class="sub-text">${escapeHtml(item.blockedReason)}</div>` : ""}
      <div class="action-row">
        ${
          state.canCallServerTools &&
          (item.status === "reconciling" ||
            item.status === "remote_queued" ||
            item.status === "rendering" ||
            item.status === "cancelled_unverified")
            ? `<button type="button" class="btn-solid" data-action="control-reconcile" data-job-id="${escapeHtml(item.jobId)}" data-step-id="${escapeHtml(item.stepId)}" ${state.busy ? "disabled" : ""}>核对原任务</button>`
            : ""
        }
        ${
          state.canCallServerTools && item.status === "redownload_needed"
            ? `<button type="button" class="btn-solid" data-action="control-redownload-artifact" data-job-id="${escapeHtml(item.jobId)}" data-step-id="${escapeHtml(item.stepId)}" ${state.busy ? "disabled" : ""}>补下载原视频</button>`
            : ""
        }
      </div>
    </li>
  `;
}

// V15 (#35): Inline video spec compatibility helper (zero node imports, browser-safe)
function computeVideoCompatHint(state: PanelViewState): string | null {
  const model = state.flowVideoModel;
  const inputMode = state.flowVideoInputMode;
  const resolution = state.flowVideoResolution;
  if (inputMode === "reference_assets" && model === "veo-3-fast") {
    return "不兼容：veo-3-fast 不支持「角色/素材参考」多图输入，请切换至 veo-3 或 veo-2。";
  }
  if (resolution === "1080p" && model === "veo-2") {
    return "不兼容：veo-2 仅支持 720p 分辨率，请改为 720p 或切换至 veo-3-fast / veo-3。";
  }
  if (inputMode === "image_to_video" && !state.flowVideoStartFramePath.trim()) {
    return "提示：「图片生视频」需提供 1 张已授权且可读的 PNG / JPEG / WebP 图片路径。";
  }
  if (inputMode === "first_last_frame") {
    const hasStart = Boolean(state.flowVideoStartFramePath.trim());
    const hasEnd = Boolean(state.flowVideoEndFramePath.trim());
    if (!hasStart || !hasEnd) {
      return `提示：「首尾帧过渡」必须同时提供首帧与尾帧图片（当前${!hasStart ? "缺少首帧" : "缺少尾帧"}）。`;
    }
  }
  if (inputMode === "reference_assets") {
    const refs = state.flowVideoReferencePaths
      .split(/[\n,;]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (refs.length === 0) {
      return "提示：「角色/素材参考」需提供 1–3 张已授权参考图路径。";
    }
    if (refs.length > 3) {
      return `不兼容：角色/素材参考最多支持 3 张图片（当前 ${refs.length} 张）。`;
    }
  }
  return null;
}

function renderFlowVideoComposerSection(
  state: PanelViewState,
  plat: PlatformStatusSummary,
  creditMetrics: string,
): string {
  const inputMode = state.flowVideoInputMode;
  const compatHint = computeVideoCompatHint(state);
  const est = state.flowVideoEstimate;
  const durVal = state.flowVideoDuration;

  const fileInputsHtml =
    inputMode === "image_to_video"
      ? `
        <div class="field-group">
          ${renderSourcePickerField(state, {
            target: "flow_video_start",
            label: "首帧/源图片",
            buttonLabel: "选取首帧图片",
            multiple: false,
            defaultMediaFilter: "image",
          })}
          <label class="sub-text" for="flow-video-start-frame">首帧/源图片（已授权路径）</label>
          <input type="text" id="flow-video-start-frame" class="text-input" data-testid="flow-video-start-frame" data-flow-video-input="startFramePath" value="${escapeHtml(state.flowVideoStartFramePath)}" placeholder="已选素材自动填入，例如：authorized/start.png" />
        </div>
      `
      : inputMode === "first_last_frame"
        ? `
          <div class="field-group">
            ${renderSourcePickerField(state, {
              target: "flow_video_start",
              label: "首帧图片",
              buttonLabel: "选取首帧图片",
              multiple: false,
              defaultMediaFilter: "image",
            })}
            <label class="sub-text" for="flow-video-start-frame">首帧图片（已授权路径）</label>
            <input type="text" id="flow-video-start-frame" class="text-input" data-testid="flow-video-start-frame" data-flow-video-input="startFramePath" value="${escapeHtml(state.flowVideoStartFramePath)}" placeholder="已选素材自动填入，例如：authorized/start.png" />
          </div>
          <div class="field-group">
            ${renderSourcePickerField(state, {
              target: "flow_video_end",
              label: "尾帧图片",
              buttonLabel: "选取尾帧图片",
              multiple: false,
              defaultMediaFilter: "image",
            })}
            <label class="sub-text" for="flow-video-end-frame">尾帧图片（已授权路径）</label>
            <input type="text" id="flow-video-end-frame" class="text-input" data-testid="flow-video-end-frame" data-flow-video-input="endFramePath" value="${escapeHtml(state.flowVideoEndFramePath)}" placeholder="已选素材自动填入，例如：authorized/end.png" />
          </div>
        `
        : inputMode === "reference_assets"
          ? `
            <div class="field-group">
              ${renderSourcePickerField(state, {
                target: "flow_video_refs",
                label: "角色/参考图片（1–3 张）",
                buttonLabel: "选取参考图片",
                multiple: true,
                defaultMediaFilter: "image",
              })}
              <label class="sub-text" for="flow-video-ref-assets">参考图片路径（1–3 张，换行或逗号分隔）</label>
              <textarea id="flow-video-ref-assets" class="text-input" rows="2" data-testid="flow-video-ref-assets" data-flow-video-input="referenceAssetPaths" placeholder="例如：authorized/hero.png&#10;authorized/prop.png">${escapeHtml(state.flowVideoReferencePaths)}</textarea>
            </div>
          `
          : "";

  const estimateCardHtml = est
    ? `
      <div class="notice ${est.canDispatch ? "notice-ok" : "notice-warn"}" role="status" data-testid="flow-video-estimate-card">
        <div class="row-nowrap">
          <strong>${est.canDispatch ? "按规格核价完成" : "核价拦截 / 待调整"}</strong>
          <span class="tag">${est.quotedCredits !== null ? `${est.quotedCredits} 积分` : "报价未知"}</span>
        </div>
        <div class="sub-text">规格指纹：<code>${escapeHtml(est.specKey)}</code></div>
        <div class="sub-text">计费池：${est.creditPool === "monthly_flow_credits" ? "月度 Flow 积分" : "每日 Flow 积分"} · 附件：${escapeHtml(est.attachmentsSummary)}</div>
        ${est.quoteExpiresAt ? `<div class="sub-text">报价有效期至：${escapeHtml(est.quoteExpiresAt)}</div>` : ""}
        ${est.blockers.length > 0 ? `<div class="sub-text">阻塞原因：${escapeHtml(est.blockers.join("；"))}</div>` : ""}
      </div>
    `
    : "";

  const submitStatusHtml = state.flowVideoSubmitError
    ? `<div class="notice notice-danger" role="alert" data-testid="flow-video-submit-error">${escapeHtml(state.flowVideoSubmitError)}</div>`
    : state.flowVideoSubmitStatus
      ? `<div class="notice notice-ok" role="status" data-testid="flow-video-submit-status">${escapeHtml(state.flowVideoSubmitStatus)}</div>`
      : "";

  return `
    <section class="section-group" data-patch-key="flow-composer">
      <div class="row-nowrap">
        <h3>生成视频</h3>
        <span class="sub-text">按规格独立核价${creditMetrics ? ` · ${creditMetrics}` : ""}</span>
      </div>
      ${state.flowPreviewMessage ? `<div class="notice" role="status" data-testid="flow-preview-notice">${escapeHtml(state.flowPreviewMessage)}</div>` : ""}
      ${compatHint ? `<div class="notice notice-warn" role="status" data-testid="flow-video-compat-hint">${escapeHtml(compatHint)}</div>` : ""}
      ${estimateCardHtml}
      ${submitStatusHtml}
      <div class="composer-box">
        <textarea
          id="flow-prompt-input"
          rows="2"
          aria-label="Flow 提示词"
          data-flow-prompt="true"
          placeholder="描述镜头运动、构图和时长（不复用图片报价）"
        >${escapeHtml(state.flowPromptDraft)}</textarea>
        <div class="composer-params">
          <select id="flow-video-input-mode" aria-label="输入方式" data-testid="flow-video-input-mode" data-flow-param="videoInputMode">
            <option value="text_to_video" ${inputMode === "text_to_video" ? "selected" : ""}>文字生成</option>
            <option value="image_to_video" ${inputMode === "image_to_video" ? "selected" : ""}>图片生视频</option>
            <option value="first_last_frame" ${inputMode === "first_last_frame" ? "selected" : ""}>首尾帧过渡</option>
            <option value="reference_assets" ${inputMode === "reference_assets" ? "selected" : ""}>角色/素材参考</option>
          </select>
          <select id="flow-video-model" aria-label="视频模型" data-testid="flow-video-model" data-flow-param="videoModel">
            ${selectOptions(["veo-3-fast", "veo-3", "veo-2"], state.flowVideoModel)}
          </select>
          <select id="flow-video-duration" aria-label="视频时长" data-testid="flow-video-duration" data-flow-param="videoDuration">
            ${selectOptions(["4s", "5s", "8s"], durVal)}
          </select>
          <select id="flow-video-resolution" aria-label="视频分辨率" data-testid="flow-video-resolution" data-flow-param="videoResolution">
            ${selectOptions(["720p", "1080p"], state.flowVideoResolution)}
          </select>
          <select id="flow-video-aspect" aria-label="画幅比例" data-testid="flow-video-aspect" data-flow-param="videoAspectRatio">
            ${selectOptions(["16:9", "9:16"], state.flowVideoAspectRatio)}
          </select>
          <select id="flow-video-pool" aria-label="计费池" data-testid="flow-video-pool" data-flow-param="videoCreditPool">
            <option value="daily_flow_credits" ${state.flowVideoCreditPool === "daily_flow_credits" ? "selected" : ""}>每日 Flow 积分</option>
            <option value="monthly_flow_credits" ${state.flowVideoCreditPool === "monthly_flow_credits" ? "selected" : ""}>月度 Flow 积分</option>
          </select>
        </div>
        ${fileInputsHtml}
        <div class="action-row" style="justify-content:space-between;flex-wrap:wrap;">
          <button type="button" class="btn-link" data-action="open-settings-section" data-section="budget">查看积分上限</button>
          <div class="inline-group" style="flex-wrap:wrap;">
            <button type="button" class="btn-outline" id="btn-flow-video-estimate" data-testid="btn-flow-video-estimate" data-action="flow-video-estimate" ${
              plat.flowVideoDisabled || state.busy ? "disabled" : ""
            }>按规格核价</button>
            ${
              !est?.canDispatch &&
              (plat.dependency?.installed === false ||
                plat.connectionStatus === "unconfigured" ||
                plat.connectionStatus === "disconnected")
                ? (() => {
                    const flowCaps = plat.flowManagedSetup?.transportCapabilities;
                    const canDownload = flowCaps?.downloadAvailable ?? true;
                    const canInteractiveLogin = flowCaps?.interactiveLoginAvailable ?? true;
                    const isNotInstalled = plat.dependency?.installed === false;
                    const stepKind = isNotInstalled
                      ? canDownload
                        ? "install_and_connect"
                        : "blocked_explain"
                      : plat.connectionStatus === "unconfigured"
                        ? canInteractiveLogin
                          ? "login"
                          : "blocked_explain"
                        : "repair";
                    const label =
                      stepKind === "install_and_connect"
                        ? "安装并连接 Flow"
                        : stepKind === "login"
                          ? "登录账号"
                          : stepKind === "blocked_explain"
                            ? "查看本机接入说明"
                            : "修复连接";
                    return `<button
                    type="button"
                    class="btn-outline"
                    id="btn-flow-video-in-place-step"
                    data-testid="flow-video-in-place-next-step"
                    data-action="r01-in-place-next-step"
                    data-platform="flow"
                    data-cap-id="flow:video"
                    data-step-kind="${stepKind}"
                  >${label}</button>`;
                  })()
                : `<button type="button" class="btn-solid" id="btn-flow-video-generate" data-testid="btn-flow-video-generate" data-action="flow-video-generate" ${
                    plat.flowVideoDisabled || state.busy || !est || !est.canDispatch ? "disabled" : ""
                  }>${renderIcon("send")}<span>生成视频</span></button>`
            }
          </div>
        </div>
        <div class="field-group">
          <label class="sub-text" for="flow-video-credit-cap">单条积分上界（可选，提交前仍会按规格实时复核）</label>
          <input type="number" min="0" step="1" id="flow-video-credit-cap" class="text-input" data-testid="flow-video-credit-cap" data-flow-video-input="creditsPerItemUpperBound" value="${escapeHtml(state.flowVideoCreditUpperBound)}" placeholder="例如：10（留空则依赖实时报价源）" />
        </div>
      </div>
    </section>
  `;
}

function selectOptions(options: readonly string[], current: string): string {
  return options
    .map(
      (opt) =>
        `<option value="${escapeHtml(opt)}" ${opt === current ? "selected" : ""}>${escapeHtml(opt)}</option>`,
    )
    .join("");
}

// V14 (#34): Flow Image Edit, Upscale & Asset Extraction UI (strictly inside mode === "edit")
const FLOW_EDIT_OP_OPTIONS: ReadonlyArray<{ value: FlowImageEditOperation; label: string }> = [
  { value: "reference_edit", label: "参考改图" },
  { value: "inpaint_local", label: "局部修改" },
  { value: "upscale", label: "放大" },
  { value: "extract_asset", label: "提取素材" },
  { value: "svg_edit", label: "SVG 编辑" },
];

function computeDefaultEditChannelHint(op: FlowImageEditOperation): {
  label: string;
  cssClass: string;
  reason: string;
} {
  if (op === "svg_edit") {
    return {
      label: "网页接手",
      cssClass: "tag-warn",
      reason: "无直连矢量 SVG 编辑接口，将路由至网页接手并在导入时执行安全校验（防脚本/XSS）。",
    };
  }
  if (op === "inpaint_local") {
    return {
      label: "网页接手",
      cssClass: "tag-warn",
      reason: "当前 CLI 缺乏交互式局部蒙版编辑器，将诚实路由至 Flow 网页接手并保留原图谱系。",
    };
  }
  return {
    label: "待核验",
    cssClass: "tag",
    reason: "点击「核验能力与限额」读取当前账号、每日次数与直连/网页接手通道状态（锁定 Flow 渠道）。",
  };
}

function renderFlowImageEditSection(
  state: PanelViewState,
  snapshot: HubSnapshot,
  plat: PlatformStatusSummary,
): string {
  const versions: FlowImageVersionView[] =
    plat.flowImageVersions ?? snapshot.flowImageVersions ?? [];
  const completedImages = (plat.flowImageItems ?? []).filter(
    (img) => img.status === "completed" && Boolean(img.relativePath),
  );

  // Build selectable source list from existing Flow images and completed versions
  const sourceOptions: Array<{ id: string; label: string; meta: string }> = [];
  const seenIds = new Set<string>();
  for (const img of completedImages) {
    if (seenIds.has(img.itemId)) continue;
    seenIds.add(img.itemId);
    sourceOptions.push({
      id: img.itemId,
      label: `原图 #${img.itemIndex} · ${img.modelId}（${img.dimensionsDisplay}）`,
      meta: `${img.dimensionsDisplay} · SHA-256 ${img.shortSha256 ?? "未知"} · ${img.relativePath ?? ""}`,
    });
  }
  for (const v of versions) {
    if (v.status !== "completed" || seenIds.has(v.versionId)) continue;
    seenIds.add(v.versionId);
    sourceOptions.push({
      id: v.versionId,
      label: `v${v.versionNumber} ${v.operationLabel} · ${v.originLabel}（${v.dimensionsDisplay}）`,
      meta: `${v.dimensionsDisplay} · SHA-256 ${v.shortSha256 ?? "未知"} · 原图 ${v.sourceSha256.slice(0, 12)}`,
    });
  }

  const selectedSourceId =
    state.flowEditParentVersionId ||
    state.flowEditSourceArtifactId ||
    sourceOptions[0]?.id ||
    "";
  const selectedSourceMeta =
    sourceOptions.find((o) => o.id === selectedSourceId)?.meta ??
    (sourceOptions.length === 0 ? "暂无已完成的可编辑 Flow 原图，请先在「图片」模式生成或归档。" : "未选中图片");

  const cap = state.flowEditCapability;
  const matchesSelectedOp = cap && cap.operation === state.flowEditOperation;
  const channelHint = matchesSelectedOp
    ? {
        label: cap.channelLabel,
        cssClass:
          cap.channel === "direct"
            ? "tag-ok"
            : cap.channel === "web_handoff"
              ? "tag-warn"
              : "tag-danger",
        reason: `${cap.reason}（今日剩余 ${cap.dailyCountRemaining}/${cap.dailyCountLimit} 次 · 供应商锁定 ${cap.providerLocked}）`,
      }
    : computeDefaultEditChannelHint(state.flowEditOperation);

  const feedbackHtml = state.flowEditFeedback
    ? `<div class="notice ${state.flowEditFeedback.ok ? "notice-ok" : "notice-danger"}" role="status" data-testid="flow-edit-feedback">${escapeHtml(state.flowEditFeedback.text)}</div>`
    : "";

  const lineageListHtml =
    versions.length > 0
      ? `
        <ul class="flat-list" data-testid="flow-image-lineage-list">
          ${versions
            .map((v) => {
              const statusClass =
                v.status === "completed"
                  ? "tag tag-ok"
                  : v.status === "waiting_web_handoff"
                    ? "tag tag-warn"
                    : "tag tag-danger";
              const originClass =
                v.origin === "original"
                  ? "tag"
                  : v.origin === "web_handoff_import"
                    ? "tag tag-warn"
                    : "tag tag-ok";
              return `
                <li class="flat-item" data-testid="flow-image-version-${escapeHtml(v.versionId)}">
                  <div class="row-nowrap">
                    <strong>v${v.versionNumber} · ${escapeHtml(v.operationLabel)}</strong>
                    <span class="inline-group">
                      <span class="${originClass}" data-testid="flow-version-origin-${escapeHtml(v.versionId)}">${escapeHtml(v.originLabel)}</span>
                      <span class="${statusClass}">${escapeHtml(v.statusLabel)}</span>
                    </span>
                  </div>
                  <div class="sub-text">${escapeHtml(v.dimensionsDisplay)} · SHA-256 ${escapeHtml(v.shortSha256 ?? "待导入")} · 原图 ${escapeHtml(v.sourceSha256.slice(0, 12))}${
                    v.parentVersionId ? ` · 父版本 ${escapeHtml(v.parentVersionId)}` : ""
                  }</div>
                  ${v.instruction ? `<div class="sub-text">说明：${escapeHtml(v.instruction)}</div>` : ""}
                  ${v.relativePath ? `<div class="sub-text flow-save-path">文件：${escapeHtml(v.relativePath)}</div>` : ""}
                  ${v.handoffRef ? `<div class="sub-text">接手引用：<code>${escapeHtml(v.handoffRef)}</code></div>` : ""}
                  ${v.errorReason ? `<div class="sub-text" style="color:var(--danger)">原因：${escapeHtml(v.errorReason)}</div>` : ""}
                  ${
                    v.status === "completed"
                      ? `
                        <div class="action-row">
                          <button
                            type="button"
                            class="btn-outline"
                            data-action="flow-edit-continue"
                            data-version-id="${escapeHtml(v.versionId)}"
                            data-source-artifact-id="${escapeHtml(v.sourceArtifactId)}"
                            data-testid="btn-flow-edit-continue-${escapeHtml(v.versionId)}"
                            ${state.busy ? "disabled" : ""}
                          >基于此版本继续编辑</button>
                        </div>
                      `
                      : ""
                  }
                </li>
              `;
            })
            .join("")}
        </ul>
      `
      : `<div class="preview-frame" data-testid="flow-image-lineage-list"><p class="sub-text">尚未产生编辑版本；原图将在首次编辑或接手时自动建立 v1 不可变基线。</p></div>`;

  return `
    <section class="section-group" data-testid="flow-image-edit-section" data-patch-key="flow-image-edit-section">
      <div class="row-nowrap">
        <h3>基于原图编辑、放大与提取素材</h3>
        <span class="tag ${channelHint.cssClass}" data-testid="flow-edit-channel-badge">${escapeHtml(channelHint.label)}</span>
      </div>
      <div class="sub-text" data-testid="flow-edit-channel-status">${escapeHtml(channelHint.reason)}</div>
      ${feedbackHtml}
      <div class="composer-box">
        <div class="field-group">
          <label class="sub-text" for="flow-edit-source">选择原图或衍生版本（原图永不覆盖）</label>
          <select id="flow-edit-source" class="text-input" data-testid="flow-edit-source" data-flow-edit-param="sourceArtifactId">
            ${
              sourceOptions.length > 0
                ? sourceOptions
                    .map(
                      (o) =>
                        `<option value="${escapeHtml(o.id)}" ${o.id === selectedSourceId ? "selected" : ""}>${escapeHtml(o.label)}</option>`,
                    )
                    .join("")
                : `<option value="">暂无可用 Flow 图片</option>`
            }
          </select>
          <div class="sub-text" data-testid="flow-edit-source-meta">${escapeHtml(selectedSourceMeta)}</div>
        </div>
        <div class="composer-params">
          <select id="flow-edit-operation" aria-label="编辑操作" data-testid="flow-edit-operation" data-flow-edit-param="operation">
            ${FLOW_EDIT_OP_OPTIONS.map(
              (o) =>
                `<option value="${o.value}" ${o.value === state.flowEditOperation ? "selected" : ""}>${escapeHtml(o.label)}</option>`,
            ).join("")}
          </select>
        </div>
        <div class="field-group">
          <label class="sub-text" for="flow-edit-instruction">编辑说明</label>
          <textarea
            id="flow-edit-instruction"
            class="field-textarea"
            rows="2"
            data-testid="flow-edit-instruction"
            data-flow-edit-input="instruction"
            placeholder="例如：提升分辨率至 2x、更换背景光效，或提取主体素材"
          >${escapeHtml(state.flowEditInstruction)}</textarea>
        </div>
        <div class="field-group">
          ${renderSourcePickerField(state, {
            target: "flow_edit_refs",
            label: "额外参考图素材（可选）",
            buttonLabel: "添加参考图",
            multiple: true,
            defaultMediaFilter: "image",
          })}
          <label class="sub-text" for="flow-edit-extra-refs">额外参考图路径（可选，须在已授权目录内）</label>
          <textarea
            id="flow-edit-extra-refs"
            class="field-textarea"
            rows="1"
            data-testid="flow-edit-extra-refs"
            data-flow-edit-input="extraRefs"
            placeholder="每行一个已授权目录内的本地图片路径"
          >${escapeHtml(state.flowEditExtraRefsDraft)}</textarea>
        </div>
        <div class="action-row" style="flex-wrap:wrap;">
          <button
            type="button"
            class="btn-outline"
            id="btn-flow-edit-inspect"
            data-testid="btn-flow-edit-inspect"
            data-action="flow-edit-inspect"
            ${state.busy || !state.canCallServerTools ? "disabled" : ""}
          >核验能力与限额</button>
          <button
            type="button"
            class="btn-solid"
            id="btn-flow-edit-execute"
            data-testid="btn-flow-edit-execute"
            data-action="flow-edit-execute"
            ${state.busy || !state.canCallServerTools || !selectedSourceId ? "disabled" : ""}
          >执行或准备编辑</button>
        </div>
        <details class="flat-details">
          <summary><span>网页编辑结果导入（校验任务归属与格式安全）</span></summary>
          <div class="flat-item flat-item-subtle">
            <div class="field-group">
              <label class="sub-text" for="flow-edit-handoff-ref">接手引用 handoffRef</label>
              <input
                type="text"
                id="flow-edit-handoff-ref"
                class="text-input"
                data-testid="flow-edit-handoff-ref"
                data-flow-edit-input="handoffRef"
                value="${escapeHtml(state.flowEditHandoffRefDraft)}"
                placeholder="例如：flow_edit_xxxxxx"
              />
            </div>
            <div class="field-group">
              <label class="sub-text" for="flow-edit-import-path">已授权导出的图片路径</label>
              <input
                type="text"
                id="flow-edit-import-path"
                class="text-input"
                data-testid="flow-edit-import-path"
                data-flow-edit-input="importPath"
                value="${escapeHtml(state.flowEditImportPathDraft)}"
                placeholder="位于已授权输入目录内的 PNG / JPEG / WebP / 安全 SVG"
              />
            </div>
            <div class="action-row">
              <button
                type="button"
                class="btn-outline"
                id="btn-flow-edit-import"
                data-testid="btn-flow-edit-import"
                data-action="flow-edit-import"
                ${state.busy || !state.canCallServerTools ? "disabled" : ""}
              >导入网页编辑结果</button>
            </div>
          </div>
        </details>
      </div>
      <div class="section-group" style="margin-top:8px;">
        <div class="row-nowrap">
          <h4>原图 vs 衍生版本对照列表</h4>
          <span class="sub-text">共 ${versions.length} 个版本</span>
        </div>
        ${lineageListHtml}
      </div>
    </section>
  `;
}

// V16 (#36): Flow Video Editing & Scene Delivery UI (strictly inside mode === "edit")
function renderFlowVideoSceneSection(
  state: PanelViewState,
  snapshot: HubSnapshot,
): string {
  const summary = snapshot.flowVideoScenes;
  const versions = summary?.versions ?? [];
  const scenes = summary?.scenes ?? [];

  const activeVersionId =
    state.flowSceneSelectedVersionId && versions.some((v) => v.versionId === state.flowSceneSelectedVersionId)
      ? state.flowSceneSelectedVersionId
      : versions[0]?.versionId ?? null;
  const activeVersion = activeVersionId
    ? versions.find((v) => v.versionId === activeVersionId) ?? null
    : null;

  const activeSceneId =
    state.flowSceneSelectedSceneId && scenes.some((s) => s.sceneId === state.flowSceneSelectedSceneId)
      ? state.flowSceneSelectedSceneId
      : scenes[0]?.sceneId ?? null;
  const activeScene = activeSceneId
    ? scenes.find((s) => s.sceneId === activeSceneId) ?? null
    : null;

  const versionOptionsHtml =
    versions.length > 0
      ? versions
          .map(
            (v) =>
              `<option value="${escapeHtml(v.versionId)}" ${v.versionId === activeVersionId ? "selected" : ""}>${escapeHtml(v.title)}（${escapeHtml(v.operationLabel)} · ${escapeHtml(v.shortSha256)}）</option>`,
          )
          .join("")
      : `<option value="">暂无已登记视频版本</option>`;

  const sceneOptionsHtml =
    scenes.length > 0
      ? scenes
          .map(
            (s) =>
              `<option value="${escapeHtml(s.sceneId)}" ${s.sceneId === activeSceneId ? "selected" : ""}>${escapeHtml(s.title)}（${s.clipCount} 段 · ${escapeHtml(s.statusLabel)}）</option>`,
          )
          .join("")
      : `<option value="">暂无场景</option>`;

  const opBarHtml = `
    <div class="composer-box" data-testid="flow-video-op-bar">
      <div class="field-group">
        <label class="sub-text" for="flow-scene-version-select">选定原片或派生版本（原片永不覆盖）</label>
        <select id="flow-scene-version-select" data-testid="flow-scene-version-select" data-flow-scene-select="version" ${versions.length === 0 ? "disabled" : ""}>
          ${versionOptionsHtml}
        </select>
      </div>
      ${
        activeVersion
          ? `<div class="sub-text" data-testid="flow-scene-active-version-meta">当前：${escapeHtml(activeVersion.boundaryLabel)} · 来源 ${escapeHtml(activeVersion.origin)} · 根片段 <code>${escapeHtml(activeVersion.rootClipId)}</code> · SHA-256 <code>${escapeHtml(activeVersion.shortSha256)}</code>${activeVersion.isOriginal ? "（原片受保护）" : ""}</div>`
          : `<div class="sub-text">请先通过已核验视频生成或 Hub 接口登记视频片段，再执行延长、网页编辑、抽帧或场景编排。</div>`
      }
      <div class="action-row" style="flex-wrap:wrap;gap:6px;">
        <button
          type="button"
          class="btn-outline"
          data-testid="btn-flow-video-extend"
          data-action="flow-video-edit-op"
          data-edit-op="extend_clip"
          data-boundary="cloud_regeneration"
          ${!activeVersion || state.busy || !state.canCallServerTools ? "disabled" : ""}
        >延长片段 <span class="tag tag-warn">云端重新生成·需核价</span></button>
        <button
          type="button"
          class="btn-outline"
          data-testid="btn-flow-video-handoff-edit"
          data-action="flow-video-edit-op"
          data-edit-op="edit_video"
          data-boundary="web_handoff"
          ${!activeVersion || state.busy || !state.canCallServerTools ? "disabled" : ""}
        >修改视频 <span class="tag">网页编辑器接手</span></button>
        <button
          type="button"
          class="btn-outline"
          data-testid="btn-flow-video-extract-frame"
          data-action="flow-video-edit-op"
          data-edit-op="extract_frame"
          data-boundary="local_processing"
          ${!activeVersion || activeVersion.mimeType.startsWith("image/") || state.busy || !state.canCallServerTools ? "disabled" : ""}
        >提取首/关键帧 <span class="tag tag-ok">本机处理·0 积分</span></button>
      </div>
    </div>
  `;

  const missingAlertHtml =
    activeScene && activeScene.missingClips.length > 0
      ? `
        <div class="notice notice-danger" role="alert" data-testid="flow-scene-missing-alert">
          <strong>检测到 ${activeScene.missingClips.length} 个缺失或损坏片段（绝不盲目重生成）：</strong>
          <ul class="flat-list" style="margin-top:4px;">
            ${activeScene.missingClips
              .map(
                (m) =>
                  `<li class="sub-text">第 ${m.clipOrder} 段「${escapeHtml(m.title)}」（<code>${escapeHtml(m.versionId)}</code>）· ${escapeHtml(m.reason)}${
                    m.remoteArtifactRef
                      ? ` · 远端补下载引用：<code>${escapeHtml(m.remoteArtifactRef)}</code>`
                      : m.remoteId
                        ? ` · 远端引用：<code>${escapeHtml(m.remoteId)}</code>`
                        : ""
                  } · 重生成次数：0</li>`,
              )
              .join("")}
          </ul>
        </div>
      `
      : "";

  const clipsListHtml =
    activeScene && activeScene.clips.length > 0
      ? `
        <ul class="flat-list" data-testid="flow-scene-clips-list">
          ${activeScene.clips
            .map((clip, idx) => {
              const isFirst = idx === 0;
              const isLast = idx === activeScene.clips.length - 1;
              return `
                <li class="flat-item" data-testid="flow-scene-clip-${escapeHtml(clip.versionId)}">
                  <div class="row-nowrap">
                    <strong>#${clip.clipOrder} · ${escapeHtml(clip.title)}</strong>
                    <span class="tag ${clip.boundaryKind === "local_processing" ? "tag-ok" : clip.boundaryKind === "cloud_regeneration" ? "tag-warn" : ""}">${escapeHtml(clip.boundaryLabel)}</span>
                  </div>
                  <div class="sub-text">版本 <code>${escapeHtml(clip.versionId)}</code> · 来源 ${escapeHtml(clip.origin)} · 根片段 <code>${escapeHtml(clip.sourceClipId)}</code> · SHA-256 <code>${escapeHtml(clip.shortSha256)}</code>${clip.durationSeconds ? ` · ${clip.durationSeconds}s` : ""}</div>
                  <div class="action-row" style="flex-wrap:wrap;gap:4px;">
                    <button type="button" class="btn-outline" data-testid="btn-clip-up-${escapeHtml(clip.clipEntryId)}" data-action="flow-scene-move" data-direction="move_up" data-scene-id="${escapeHtml(activeScene.sceneId)}" data-clip-id="${escapeHtml(clip.clipEntryId)}" ${isFirst || state.busy || !state.canCallServerTools ? "disabled" : ""}>上移</button>
                    <button type="button" class="btn-outline" data-testid="btn-clip-down-${escapeHtml(clip.clipEntryId)}" data-action="flow-scene-move" data-direction="move_down" data-scene-id="${escapeHtml(activeScene.sceneId)}" data-clip-id="${escapeHtml(clip.clipEntryId)}" ${isLast || state.busy || !state.canCallServerTools ? "disabled" : ""}>下移</button>
                    <button type="button" class="btn-outline" data-testid="btn-clip-remove-${escapeHtml(clip.clipEntryId)}" data-action="flow-scene-remove" data-scene-id="${escapeHtml(activeScene.sceneId)}" data-clip-id="${escapeHtml(clip.clipEntryId)}" ${state.busy || !state.canCallServerTools ? "disabled" : ""}>移除</button>
                  </div>
                </li>
              `;
            })
            .join("")}
        </ul>
      `
      : `<div class="sub-text" data-testid="flow-scene-clips-list">当前场景暂无片段，可从上方选定版本加入场景编排。</div>`;

  const exportPreview =
    state.flowSceneExportPreview && activeScene && state.flowSceneExportPreview.sceneId === activeScene.sceneId
      ? state.flowSceneExportPreview
      : null;

  const exportStatusHtml = exportPreview
    ? `
      <div class="notice ${exportPreview.missingClipsCount === 0 && exportPreview.previewMatchesExport ? "notice-ok" : "notice-danger"}" role="status" data-testid="flow-scene-export-result">
        <div><strong>${exportPreview.missingClipsCount === 0 ? "场景交付清单已导出（0 积分 · 0 重生成）" : `导出中止：缺失 ${exportPreview.missingClipsCount} 个片段`}</strong></div>
        <div class="sub-text">预览与导出一致性：${exportPreview.previewMatchesExport ? "100% 一致" : "未完成导出"} · parity <code>${escapeHtml(exportPreview.parityHash.slice(0, 12))}</code></div>
        ${exportPreview.manifestRelativePath ? `<div class="sub-text">清单文件：<code>${escapeHtml(exportPreview.manifestRelativePath)}</code></div>` : ""}
      </div>
    `
    : activeScene?.lastExportPath
      ? `<div class="sub-text" data-testid="flow-scene-last-export">最近导出：<code>${escapeHtml(activeScene.lastExportPath)}</code> · parity <code>${escapeHtml(activeScene.parityHash.slice(0, 12))}</code></div>`
      : "";

  const feedbackHtml = state.flowSceneFeedback
    ? `<div class="notice ${state.flowSceneFeedback.ok ? "notice-ok" : "notice-warn"}" role="status" data-testid="flow-scene-feedback">${escapeHtml(state.flowSceneFeedback.text)}</div>`
    : "";

  return `
    <section class="section-group" data-testid="flow-video-scene-section" data-patch-key="flow-video-scene-section">
      <div class="row-nowrap">
        <h3>视频编辑与场景交付</h3>
        <span class="tag tag-ok">边界已分明 · 原片不覆盖</span>
      </div>
      <div data-patch-key="flow-scene-feedback-slot">${feedbackHtml}</div>
      ${opBarHtml}
      <div class="composer-box" data-patch-key="flow-scene-editor-box" style="margin-top:8px;">
        <div class="row-nowrap" style="gap:6px;flex-wrap:wrap;">
          <select id="flow-scene-select" data-testid="flow-scene-select" data-flow-scene-select="scene" aria-label="选择场景" ${scenes.length === 0 ? "disabled" : ""}>
            ${sceneOptionsHtml}
          </select>
          <button
            type="button"
            class="btn-outline"
            data-testid="btn-flow-scene-add-clip"
            data-action="flow-scene-add-clip"
            ${!activeVersion || !activeScene || state.busy || !state.canCallServerTools ? "disabled" : ""}
          >加入当前版本</button>
          <button
            type="button"
            class="btn-outline"
            data-testid="btn-flow-scene-create"
            data-action="flow-scene-create"
            ${state.busy || !state.canCallServerTools ? "disabled" : ""}
          >新建场景</button>
        </div>
        <div data-patch-key="flow-scene-missing-slot">${missingAlertHtml}</div>
        <div data-patch-key="flow-scene-clips-slot">${clipsListHtml}</div>
        <div data-patch-key="flow-scene-export-slot">${exportStatusHtml}</div>
        <div class="action-row" style="justify-content:space-between;flex-wrap:wrap;">
          <span class="sub-text">${activeScene ? `共 ${activeScene.clipCount} 段 · parity ${escapeHtml(activeScene.parityHash.slice(0, 12))}` : "尚未选中场景"}</span>
          <button
            type="button"
            class="btn-solid"
            id="btn-flow-scene-export"
            data-testid="btn-flow-scene-export"
            data-action="flow-scene-export"
            ${!activeScene || activeScene.clipCount === 0 || state.busy || !state.canCallServerTools ? "disabled" : ""}
          >预览并导出场景</button>
        </div>
      </div>
    </section>
  `;
}

// R03 (#51): Flow real gflow-cli command contract inspection readout
function renderFlowCommandContractCard(plat: PlatformStatusSummary): string {
  const cc = plat.flowCommandContract;
  if (!cc) {
    return "";
  }
  const badgeClass =
    cc.status === "verified"
      ? "tag tag-ok"
      : cc.status === "drifted"
        ? "tag tag-warn"
        : "tag tag-danger";
  const noticeClass =
    cc.status === "verified"
      ? "notice"
      : cc.status === "drifted"
        ? "notice notice-warn"
        : "notice notice-danger";
  const verText = cc.detectedVersion
    ? `v${escapeHtml(cc.detectedVersion)}`
    : `基线 v${escapeHtml(cc.expectedVersion)}`;
  const unsupportedRows = cc.unsupportedActions
    .slice(0, 12)
    .map(
      (item) => `
      <li class="flat-item flat-item-subtle" data-testid="flow-contract-unsupported-${escapeHtml(item.actionId)}">
        <div class="row-nowrap">
          <strong>${escapeHtml(item.commandPath)}</strong>
          <span class="tag ${item.status === "drifted" ? "tag-warn" : "tag-danger"}">${escapeHtml(
            item.status === "drifted"
              ? "参数漂移"
              : item.status === "missing_cli"
                ? "CLI 缺失"
                : "上游不支持",
          )}</span>
        </div>
        <div class="sub-text">${escapeHtml(item.reason)}</div>
      </li>`,
    )
    .join("");
  const blockedSummary = `已拦截虚构命令：${cc.blockedFakeCommands
    .map((c) => c.token)
    .join("、")}；已拦截虚构/错配参数：${cc.blockedFakeFlags
    .map((f) => (f.scope && f.scope !== "*" ? `${f.token}(${f.scope})` : f.token))
    .join("、")}`;
  const driftBlock =
    cc.status !== "verified" && cc.driftDetails.length > 0
      ? `<div class="sub-text" data-testid="flow-contract-drift-details">差异原因：${escapeHtml(
          cc.driftDetails.slice(0, 5).join("；"),
        )}</div>`
      : "";

  return `
    <section class="${noticeClass}" data-testid="flow-command-contract-card" data-contract-status="${escapeHtml(cc.status)}" data-patch-key="flow-command-contract">
      <div class="row-nowrap">
        <strong>真实命令契约检查（${escapeHtml(cc.toolName)} ${verText}）</strong>
        <span class="${badgeClass}" data-testid="flow-contract-status-badge">${escapeHtml(cc.status)} · ${escapeHtml(cc.statusLabel)}</span>
      </div>
      <div class="sub-text" data-testid="flow-contract-disclaimer">${escapeHtml(cc.offlineOnlyDisclaimer)}</div>
      <div class="sub-text" data-testid="flow-contract-online-ready">线上可执行状态：<strong>未核实（--help 不代表已登录或可用）</strong>${
        cc.helpDigest ? ` · 帮助摘要 ${escapeHtml(cc.helpDigest)}` : ""
      }</div>
      ${driftBlock}
      <div class="sub-text" data-testid="flow-contract-blocked">${escapeHtml(blockedSummary)}</div>
      ${
        unsupportedRows
          ? `<details class="flat-details" ${cc.status === "drifted" ? "open" : ""}>
              <summary><span>不可执行 / 漂移项明细（${cc.unsupportedActions.length}）</span></summary>
              <ul class="flat-list" data-testid="flow-contract-unsupported-list">${unsupportedRows}</ul>
            </details>`
          : ""
      }
    </section>
  `;
}

export function renderFlowView(state: PanelViewState, snapshot: HubSnapshot): string {
  const body = safeRenderPlatformSection("flow", "Flow", () => {
    const plat = getPlatformSummary(snapshot, "flow");
    if (!plat) {
      return `<div class="notice notice-warn">暂未获取到 Flow 状态，请点击右上角刷新重试。</div>`;
    }

    const mode: FlowModeId = state.flowMode;
    const segmentedHtml = `
      <div class="segment" role="group" aria-label="Flow 模式" data-patch-key="flow-segment">
        <button type="button" class="segment-btn ${mode === "image" ? "on" : ""}" aria-pressed="${mode === "image" ? "true" : "false"}" data-action="flow-set-mode" data-flow-mode="image">图片</button>
        <button type="button" class="segment-btn ${mode === "video" ? "on" : ""}" aria-pressed="${mode === "video" ? "true" : "false"}" data-action="flow-set-mode" data-flow-mode="video">视频</button>
        <button type="button" class="segment-btn ${mode === "edit" ? "on" : ""}" aria-pressed="${mode === "edit" ? "true" : "false"}" data-action="flow-set-mode" data-flow-mode="edit">编辑</button>
      </div>
    `;

    const guardBadgeHtml =
      plat.guardState === "rate_limited"
        ? `<span class="tag tag-warn" data-testid="guard-badge-flow">429 限流退避</span>`
        : plat.guardState === "stale_snapshot"
          ? `<span class="tag tag-warn" data-testid="guard-badge-flow">陈旧快照</span>`
          : plat.guardState === "verification_halted"
            ? `<span class="tag tag-danger" data-testid="guard-badge-flow">风控停试</span>`
            : "";

    const inPlaceNoticeHtml =
      state.inPlaceNextStepNotice && state.inPlaceNextStepNotice.platform === "flow"
        ? `
          <div class="notice notice-warn" role="status" data-testid="flow-in-place-guidance">
            <div class="row-nowrap">
              <strong>${escapeHtml(state.inPlaceNextStepNotice.title)}</strong>
              <button type="button" class="btn-link" data-action="r01-dismiss-notice">收起</button>
            </div>
            <p class="sub-text">${escapeHtml(state.inPlaceNextStepNotice.detail)}</p>
          </div>
        `
        : "";

    const isFlowNotInstalled = plat.dependency?.installed === false;
    const flowCaps = plat.flowManagedSetup?.transportCapabilities;
    const canDownloadFlow = flowCaps?.downloadAvailable ?? true;
    const canInteractiveLoginFlow = flowCaps?.interactiveLoginAvailable ?? true;
    const isFlowCapabilityUnavailable = isFlowNotInstalled
      ? !canDownloadFlow
      : plat.connectionStatus === "unconfigured" && !canInteractiveLoginFlow;
    const connectionNotice =
      plat.error && plat.connectionStatus === "disconnected"
        ? `
          <div class="notice notice-danger" role="alert" data-testid="flow-error-banner">
            <div data-testid="error-flow"><strong>连接提示 [${escapeHtml(plat.error.code)}]：</strong>${escapeHtml(plat.error.message)}</div>
            <div class="sub-text">下一步：请在当前 Flow 页修复连接或重新检查。</div>
            <div class="action-row">
              <button type="button" class="btn-outline" data-action="r01-in-place-next-step" data-platform="flow" data-cap-id="flow:image" data-step-kind="repair" data-testid="flow-repair-btn">修复连接</button>
              <button type="button" class="btn-outline" data-action="refresh" ${state.busy ? "disabled" : ""}>重新检查</button>
            </div>
          </div>
        `
        : plat.error
          ? `
            <div class="notice notice-warn" role="alert" data-testid="error-flow">
              <strong>[${escapeHtml(plat.error.code)}]：</strong>${escapeHtml(plat.error.message)}
              <div class="sub-text">${escapeHtml(plat.error.nextAction)}</div>
            </div>
          `
          : isFlowNotInstalled || plat.connectionStatus === "unconfigured"
          ? isFlowCapabilityUnavailable
            ? `
              <div class="notice notice-warn" data-testid="flow-setup-notice" data-readiness-state="capability_unavailable">
                <div class="row-nowrap">
                  <div class="priority-title">${isFlowNotInstalled ? "当前构建未内置 Flow 下载/安装器" : "当前构建未内置交互式 Flow 登录"}</div>
                  <span class="tag tag-warn" data-testid="flow-readiness-badge">能力不可用</span>
                </div>
                <p class="sub-text">${escapeHtml(flowCaps?.reason ?? (isFlowNotInstalled ? "输入内容可继续编辑保存；当前离线/受限构建不包含真实下载与安装能力，请在受控本机环境准备兼容 gflow-cli 后点击重新检查。" : "已检测到 Flow 组件，但当前离线/受限构建不包含专用窗口登录能力，请在本机完成登录后重新检查。"))}</p>
                <div class="action-row">
                  <button type="button" class="btn-outline" data-action="r01-in-place-next-step" data-platform="flow" data-cap-id="flow:image" data-step-kind="blocked_explain" data-testid="flow-setup-guide-btn">查看本机接入说明</button>
                  <button type="button" class="btn-outline" data-action="refresh" data-testid="flow-recheck-btn" ${state.busy ? "disabled" : ""}>重新检查</button>
                </div>
              </div>
            `
            : `
              <div class="notice" data-testid="flow-setup-notice" data-readiness-state="${isFlowNotInstalled ? "not_installed" : "login_required"}">
                <div class="row-nowrap">
                  <div class="priority-title">${isFlowNotInstalled ? "未连接 Flow（可先编写提示词）" : "Flow 尚未登录"}</div>
                  <span class="tag tag-warn" data-testid="flow-readiness-badge">${isFlowNotInstalled ? "未装" : "需登录"}</span>
                </div>
                <p class="sub-text">${isFlowNotInstalled ? "可先在下方写提示词与选素材；点击「安装并连接 Flow」即可一键准备隔离环境并登录，完成后自动回到原草稿。" : "已定位 Flow 组件，请在专用隔离窗口完成登录后自动复查可用额度。"}</p>
                <div class="action-row">
                  <button type="button" class="btn-solid" data-action="r01-in-place-next-step" data-platform="flow" data-cap-id="flow:image" data-step-kind="${isFlowNotInstalled ? "install_and_connect" : "login"}" data-testid="flow-install-connect-btn">${isFlowNotInstalled ? "安装并连接 Flow" : "登录账号"}</button>
                  <button type="button" class="btn-outline" data-action="refresh" data-testid="flow-recheck-btn" ${state.busy ? "disabled" : ""}>重新检查</button>
                </div>
              </div>
            `
          : "";

    const flowDetailsHtml = `
      <details class="flat-details" data-patch-key="flow-details">
        <summary><span>额度明细与连接说明</span>${guardBadgeHtml}</summary>
        <div class="flat-item flat-item-subtle">
          ${plat.metrics
            .map(
              (m) => `
              <div class="key-val-row">
                <span class="key">${escapeHtml(m.label)}</span>
                <span class="val">
                  <span data-testid="metric-flow-${escapeHtml(m.key)}">${escapeHtml(m.displayValue)}${m.freshness === "stale" ? "（陈旧）" : ""}</span>
                  ${m.autoFallbackAllowed === false ? ` <span class="tag" data-testid="no-fallback-flow-${escapeHtml(m.key)}">默认不自动补扣</span>` : ""}
                </span>
              </div>
            `,
            )
            .join("")}
          ${
            plat.dependency
              ? `<div class="sub-text" data-testid="dep-flow">依赖：${escapeHtml(plat.dependency.toolName ?? plat.dependency.name ?? "gflow-cli")} ${
                  plat.dependency.detectedVersion ?? plat.dependency.version
                    ? `v${escapeHtml(plat.dependency.detectedVersion ?? plat.dependency.version ?? "")}`
                    : "未安装"
                }</div>`
              : ""
          }
          ${plat.riskNotice ? `<div class="sub-text" data-testid="risk-flow">${escapeHtml(plat.riskNotice)}</div>` : ""}
          ${
            plat.verificationBoundary
              ? `<div class="sub-text" data-testid="boundary-flow">须到官网核对：${escapeHtml(
                  plat.verificationBoundary.officialWebOnlyItems.join("、") || "无",
                )}</div>`
              : ""
          }
        </div>
      </details>
    `;

    const creditMetrics = plat.metrics
      .filter((m) => m.value !== null)
      .slice(0, 2)
      .map((m) => `${escapeHtml(m.label)} ${escapeHtml(m.displayValue)}`)
      .join(" · ");

    let contentHtml = "";
    if (mode === "edit") {
      // 0.4 Stage 04 (#82): Editor-First layout — image/video edit form placed above capability matrix tables
      contentHtml = `
        ${renderFlowImageEditSection(state, snapshot, plat)}
        ${renderFlowVideoEditCard(state, plat)}
        ${renderFlowVideoSceneSection(state, snapshot)}
        <section class="section-group" data-patch-key="flow-edit">
          <h3>快捷复用素材</h3>
          <div class="slot-list">
            <button type="button" class="slot-btn" data-action="flow-set-mode" data-flow-mode="image">
              ${renderIcon("image")}
              <span class="slot-copy">
                <strong class="slot-title">以此图为参考生图</strong>
                <span class="slot-desc">保留原图，在图片模式下继续创作</span>
              </span>
              ${renderIcon("next", "slot-chevron")}
            </button>
            <button type="button" class="slot-btn" data-action="flow-set-mode" data-flow-mode="video">
              ${renderIcon("video")}
              <span class="slot-copy">
                <strong class="slot-title">以此图为首帧生视频</strong>
                <span class="slot-desc">按所选时长与清晰度独立核价</span>
              </span>
              ${renderIcon("next", "slot-chevron")}
            </button>
            <button type="button" class="slot-btn" data-action="open-utility-view" data-tab="tasks">
              ${renderIcon("folder")}
              <span class="slot-copy">
                <strong class="slot-title">查看已有素材与任务</strong>
                <span class="slot-desc">缺文件时可仅补下载，不重新生成</span>
              </span>
              ${renderIcon("next", "slot-chevron")}
            </button>
          </div>
        </section>
        ${renderFlowImageEditMatrixCard(snapshot, plat)}
      `;
    } else if (mode === "image") {
      // 0.4 Stage 04 (#82): Editor-First Flow Image layout — composer & results placed BEFORE quota long-tables
      contentHtml = `
        ${renderFlowImageComposer(state, snapshot, plat)}
        ${renderFlowImageGallery(state, plat)}
        ${renderFlowImagePoolStrip(snapshot, plat)}
        ${renderFlowImageQuotaCard(snapshot, plat)}
      `;
    } else {
      const itemsHtml =
        plat.flowVideoItems && plat.flowVideoItems.length > 0
          ? `<ul class="flat-list" data-testid="flow-video-list">${plat.flowVideoItems.map((v) => renderFlowVideoRow(state, v)).join("")}</ul>`
          : `<div class="preview-frame" data-testid="flow-video-list"><div class="inline-group">${renderIcon("video")}<strong>视频创作预览区</strong></div><p class="sub-text">视频按模型、时长、分辨率、画幅与输入方式独立核价；未确认报价前不会提交生成。</p></div>`;

      const videoDisabledBanner = plat.flowVideoDisabled
        ? `<div class="notice notice-warn" role="status">${escapeHtml(
            plat.flowVideoDisabledReason ?? "视频生成当前已关闭，图片功能仍可使用。",
          )}</div>`
        : "";

      // 0.4 Stage 04 (#82): Editor-First Flow Video layout — composer & results placed BEFORE 5-dim diagnostic tables
      contentHtml = `
        ${videoDisabledBanner}
        ${renderFlowVideoComposerSection(state, plat, creditMetrics)}
        ${itemsHtml}
        ${renderFlowVideoMultiAssetCard(state, plat)}
        ${renderFlowVideoLimitsCard(state, plat)}
      `;
    }

    return `
      ${segmentedHtml}
      ${guardBadgeHtml && !connectionNotice.includes("error-flow") ? `<div class="inline-group">${guardBadgeHtml}</div>` : ""}
      ${connectionNotice}
      ${inPlaceNoticeHtml}
      ${renderFlowManagedSetupCard(state, plat)}
      ${contentHtml}
      ${renderFlowAssetsRecoveryCard(plat)}
      ${renderFlowCommandContractCard(plat)}
      ${flowDetailsHtml}
    `;
  });

  return `
    <div id="panel-flow" role="tabpanel" aria-labelledby="tab-flow" class="view-grid view-inner-constrained" data-patch-key="panel-flow" data-testid="platform-card-flow">
      ${body}
    </div>
  `;
}
