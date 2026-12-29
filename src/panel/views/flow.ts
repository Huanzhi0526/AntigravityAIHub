import { renderIcon } from "../icons.js";
import type { FlowModeId, PanelViewState } from "../types.js";
import { escapeHtml, getPlatformSummary, safeRenderPlatformSection } from "../utils.js";
import type {
  FlowImageItemView,
  FlowVideoItemView,
  HubSnapshot,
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

  return `
    <li class="flat-item" data-testid="overview-flow-image-${escapeHtml(item.stepId)}">
      <div class="row-nowrap">
        <strong>第 ${item.itemIndex}/${item.totalItems} 张 · ${escapeHtml(item.modelId)}</strong>
        <span class="${tagClass}">${escapeHtml(item.statusLabel)}</span>
      </div>
      <div class="sub-text">${escapeHtml(item.aspectRatio)} · ${escapeHtml(item.dimensionsDisplay)} · ${escapeHtml(item.chargeEvidence)}</div>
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

function renderFlowVideoRow(state: PanelViewState, item: FlowVideoItemView): string {
  const tagClass =
    item.status === "completed"
      ? "tag tag-ok"
      : item.status === "reconciling" || item.status === "remote_queued" || item.status === "rendering"
        ? "tag tag-warn"
        : item.status === "blocked" || item.status === "failed" || item.status === "redownload_needed"
          ? "tag tag-danger"
          : "tag";

  return `
    <li class="flat-item" data-testid="overview-flow-video-${escapeHtml(item.stepId)}">
      <div class="row-nowrap">
        <strong>第 ${item.itemIndex}/${item.totalItems} 条 · ${escapeHtml(item.modelId)}</strong>
        <span class="${tagClass}">${escapeHtml(item.statusLabel)}</span>
      </div>
      <div class="sub-text">${item.durationSeconds}s · ${escapeHtml(item.resolution)} · ${
        item.quotedCredits !== null ? `报价 ${item.quotedCredits} 积分` : "待核价"
      }</div>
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

function selectOptions(options: readonly string[], current: string): string {
  return options
    .map(
      (opt) =>
        `<option value="${escapeHtml(opt)}" ${opt === current ? "selected" : ""}>${escapeHtml(opt)}</option>`,
    )
    .join("");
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

    const connectionNotice =
      plat.error && plat.connectionStatus === "disconnected"
        ? `
          <div class="notice notice-danger" role="alert" data-testid="flow-error-banner">
            <div data-testid="error-flow"><strong>连接提示 [${escapeHtml(plat.error.code)}]：</strong>${escapeHtml(plat.error.message)}</div>
            <div class="sub-text">下一步：${escapeHtml(plat.error.nextAction)}</div>
          </div>
        `
        : plat.error
          ? `
            <div class="notice notice-warn" role="alert" data-testid="error-flow">
              <strong>[${escapeHtml(plat.error.code)}]：</strong>${escapeHtml(plat.error.message)}
              <div class="sub-text">${escapeHtml(plat.error.nextAction)}</div>
            </div>
          `
          : plat.connectionStatus === "unconfigured"
          ? `
            <div class="notice" data-testid="flow-setup-notice">
              <div class="priority-title">Flow 尚未连接</div>
              <p class="sub-text">${escapeHtml(plat.nextStep)}</p>
              <div class="action-row">
                <button type="button" class="btn-outline" data-action="open-settings-section" data-section="diagnostics">查看连接指南</button>
                ${
                  state.canOpenLinks
                    ? `<button type="button" class="btn-link" data-action="open-link" data-url="${escapeHtml(plat.officialUrl)}">打开 Flow 官网</button>`
                    : ""
                }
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
      contentHtml = `
        <section class="section-group" data-patch-key="flow-edit">
          <h3>编辑与复用素材</h3>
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
      `;
    } else {
      const itemsHtml =
        mode === "video"
          ? plat.flowVideoItems && plat.flowVideoItems.length > 0
            ? `<ul class="flat-list">${plat.flowVideoItems.map((v) => renderFlowVideoRow(state, v)).join("")}</ul>`
            : `<div class="preview-frame"><div class="inline-group">${renderIcon("video")}<strong>视频创作预览区</strong></div><p class="sub-text">视频按时长、模型与分辨率独立核价；未确认报价前不会提交生成。</p></div>`
          : plat.flowImageItems && plat.flowImageItems.length > 0
            ? `<ul class="flat-list">${plat.flowImageItems.map((img) => renderFlowImageRow(state, img)).join("")}</ul>`
            : `<div class="preview-frame"><div class="inline-group">${renderIcon("image")}<strong>图片创作预览区</strong></div><p class="sub-text">在下方输入画面描述，先预估用量；当前操作不会自动扣用或上传素材。</p></div>`;

      const videoDisabledBanner =
        mode === "video" && plat.flowVideoDisabled
          ? `<div class="notice notice-warn" role="status">${escapeHtml(
              plat.flowVideoDisabledReason ?? "视频生成当前已关闭，图片功能仍可使用。",
            )}</div>`
          : "";

      const paramsHtml =
        mode === "video"
          ? `
            <select id="flow-video-model" aria-label="视频模型" data-flow-param="videoModel">
              ${selectOptions(["Veo"], state.flowVideoModel)}
            </select>
            <select id="flow-video-duration" aria-label="视频时长" data-flow-param="videoDuration">
              ${selectOptions(["4 秒", "8 秒"], state.flowVideoDuration)}
            </select>
            <select id="flow-video-mode" aria-label="生成方式" data-flow-param="videoMode">
              ${selectOptions(["文字", "首尾帧", "参考图"], state.flowVideoMode)}
            </select>
          `
          : `
            <select id="flow-image-model" aria-label="图片模型" data-flow-param="imageModel">
              ${selectOptions(["Nano Banana", "Nano Banana Pro"], state.flowImageModel)}
            </select>
            <select id="flow-aspect-ratio" aria-label="画幅比例" data-flow-param="aspectRatio">
              ${selectOptions(["16:9", "1:1", "9:16"], state.flowAspectRatio)}
            </select>
            <select id="flow-image-count" aria-label="生成数量" data-flow-param="imageCount">
              ${selectOptions(["1 张", "2 张", "4 张"], state.flowImageCount)}
            </select>
          `;

      const previewNotice = state.flowPreviewMessage
        ? `<div class="notice" role="status" data-testid="flow-preview-notice">${escapeHtml(state.flowPreviewMessage)}</div>`
        : "";

      contentHtml = `
        ${videoDisabledBanner}
        ${itemsHtml}
        <section class="section-group" data-patch-key="flow-composer">
          <div class="row-nowrap">
            <h3>${mode === "video" ? "生成视频" : "生成图片"}</h3>
            <span class="sub-text">${mode === "video" ? "按时长核价" : "按张核价"}${creditMetrics ? ` · ${creditMetrics}` : ""}</span>
          </div>
          ${previewNotice}
          <div class="composer-box">
            <textarea
              id="flow-prompt-input"
              aria-label="Flow 提示词"
              data-flow-prompt="true"
              placeholder="${mode === "video" ? "描述镜头运动、构图和时长" : "描述想生成的画面细节"}"
            >${escapeHtml(state.flowPromptDraft)}</textarea>
            <div class="composer-params">${paramsHtml}</div>
            <div class="row-nowrap">
              <button type="button" class="btn-link" data-action="open-settings-section" data-section="budget">查看积分上限</button>
              <button type="button" class="btn-solid" id="btn-flow-preview" data-action="flow-preview-estimate" ${
                mode === "video" && plat.flowVideoDisabled ? "disabled" : ""
              }>${renderIcon("send")}<span>预估用量</span></button>
            </div>
          </div>
        </section>
      `;
    }

    return `
      ${segmentedHtml}
      ${guardBadgeHtml && !connectionNotice.includes("error-flow") ? `<div class="inline-group">${guardBadgeHtml}</div>` : ""}
      ${connectionNotice}
      ${contentHtml}
      ${flowDetailsHtml}
    `;
  });

  return `
    <div id="panel-flow" role="tabpanel" aria-labelledby="tab-flow" class="view-grid view-inner-constrained" data-patch-key="panel-flow" data-testid="platform-card-flow">
      ${body}
    </div>
  `;
}
