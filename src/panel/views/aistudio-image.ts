import { renderIcon } from "../icons.js";
import type { PanelViewState } from "../types.js";
import { escapeHtml } from "../utils.js";
import {
  AI_STUDIO_IMAGE_ASPECT_RATIOS,
  AI_STUDIO_IMAGE_ORIGIN_LABELS,
  type AiStudioImageVersionView,
  type HubSnapshot,
} from "../../shared/types.js";

// V20 (#40): Dedicated browser-safe panel view for AI Studio Nano Banana image & iterative editing

function getOriginTagClass(origin: AiStudioImageVersionView["executionOrigin"]): string {
  switch (origin) {
    case "generated_controlled":
    case "imported_web_handoff":
      return "tag tag-ok";
    case "waiting_web_handoff":
      return "tag tag-warn";
    case "failed":
      return "tag tag-danger";
    default:
      return "tag";
  }
}

export function renderAiStudioImageView(
  state: PanelViewState,
  snapshot: HubSnapshot,
): string {
  const ai = snapshot.aistudio;
  const versions =
    state.aiStudioImageVersions.length > 0
      ? state.aiStudioImageVersions
      : (snapshot.aistudioImageVersions ?? []);
  const inspect = state.aiStudioImageInspect;
  const selectedVersion =
    versions.find((v) => v.versionId === state.aiStudioImageSelectedVersionId) ??
    versions.find((v) => v.isSelected && v.isVerifiedReal) ??
    versions.find((v) => v.isVerifiedReal) ??
    null;

  const accountAlias = inspect?.accountAlias ?? ai?.accountAlias ?? "未绑定";
  const billingLabel = inspect?.billingStateLabel ?? ai?.billingStateLabel ?? "未知";
  const surfaceLabel =
    inspect?.surfaceVerificationLabel ?? ai?.surfaceVerificationLabel ?? "计费或身份待核实";
  const billingRiskBlocked = Boolean(
    ai && (ai.billingState !== "free_tier_verified" || ai.riskBlocks.length > 0),
  );
  const canAutoSubmit = inspect?.canAutoSubmit ?? false;

  const inspectHtml = inspect
    ? `
      <div class="aistudio-surface-strip" data-patch-key="aistudio-image-inspect" data-testid="aistudio-image-inspect-card">
        <div class="row-nowrap">
          <strong>${escapeHtml(inspect.activeModel.displayName)}</strong>
          <span class="tag ${canAutoSubmit ? "tag-ok" : "tag-warn"}">${canAutoSubmit ? "受控就绪" : "仅草稿 / 网页接手"}</span>
        </div>
        <div class="sub-text">账号：${escapeHtml(inspect.accountAlias)} · 计费：${escapeHtml(inspect.billingStateLabel)}</div>
        <div class="sub-text">渠道：<strong>ai_studio_web</strong>（锁定，不切 Flow / 不切付费 API）</div>
        <div class="sub-text">限制：${escapeHtml(inspect.activeModel.limitsSummary)}</div>
        <div class="sub-text">Flow 回退：0 · 付费 API 回退：0</div>
        ${
          inspect.blockingReasons.length > 0
            ? `<ul class="flat-list">${inspect.blockingReasons
                .map((r) => `<li class="sub-text">• ${escapeHtml(r)}</li>`)
                .join("")}</ul>`
            : ""
        }
      </div>
    `
    : "";

  const previewHtml =
    state.aiStudioImagePreview && state.aiStudioImagePreview.dataUrl
      ? `
        <div class="card-section aistudio-image-preview" data-patch-key="aistudio-image-preview" data-testid="aistudio-image-preview-card">
          <div class="row-nowrap">
            <strong>原图预览 · v${state.aiStudioImagePreview.revisionIndex}</strong>
            <span class="tag tag-ok">${escapeHtml(String(state.aiStudioImagePreview.width))}×${escapeHtml(String(state.aiStudioImagePreview.height))}</span>
          </div>
          <img
            class="aistudio-image-preview-img"
            data-testid="aistudio-image-preview-img"
            src="${escapeHtml(state.aiStudioImagePreview.dataUrl)}"
            alt="AI Studio 图像版本 v${state.aiStudioImagePreview.revisionIndex}"
          />
          <div class="sub-text">文件：${escapeHtml(state.aiStudioImagePreview.fileName)} · SHA-256 ${escapeHtml(state.aiStudioImagePreview.sha256.slice(0, 12))}…</div>
        </div>
      `
      : "";

  const versionsHtml =
    versions.length > 0
      ? `
        <div class="section-group" data-patch-key="aistudio-image-versions" data-testid="aistudio-image-versions-list">
          <div class="row-nowrap">
            <strong>版本与来源链路（${versions.length}）</strong>
            <span class="sub-text">原件不覆盖</span>
          </div>
          <ul class="flat-list">
            ${versions
              .map((v) => {
                const isSelected =
                  selectedVersion?.versionId === v.versionId || v.isSelected;
                const originLabel =
                  v.executionOriginLabel ||
                  AI_STUDIO_IMAGE_ORIGIN_LABELS[v.executionOrigin] ||
                  v.executionOrigin;
                return `
                  <li class="flat-item aistudio-image-version-item ${isSelected ? "aistudio-image-version-selected" : ""}" data-patch-key="aistudio-imgv-${escapeHtml(v.versionId)}" data-testid="aistudio-image-version-${escapeHtml(v.versionId)}">
                    <div class="row-nowrap">
                      <strong>v${v.revisionIndex} · ${escapeHtml(v.modelId)}</strong>
                      <span class="${getOriginTagClass(v.executionOrigin)}">${escapeHtml(originLabel)}</span>
                    </div>
                    <div class="sub-text aistudio-image-wrap">链路：${escapeHtml(v.chainId)}${v.parentVersionId ? ` ← ${escapeHtml(v.parentVersionId)}` : "（原图）"} · ${escapeHtml(v.aspectRatio)} · 渠道 ai_studio_web</div>
                    <div class="sub-text aistudio-image-wrap">${escapeHtml(v.prompt)}</div>
                    ${
                      v.isVerifiedReal && v.sha256
                        ? `<div class="sub-text">已核验 ${escapeHtml(v.format.toUpperCase())} ${v.width ?? "?"}×${v.height ?? "?"} · SHA-256 ${escapeHtml(v.sha256.slice(0, 12))}…${isSelected ? " · <strong>已选用</strong>" : ""}</div>`
                        : `<div class="sub-text">未生成 / 未通过真实图片核验${v.errorMessage ? ` · ${escapeHtml(v.errorMessage)}` : ""}</div>`
                    }
                    ${
                      v.isVerifiedReal
                        ? `
                          <div class="action-row">
                            <button type="button" class="btn-outline" data-action="aistudio-image-select" data-version-id="${escapeHtml(v.versionId)}" data-testid="aistudio-image-select-${escapeHtml(v.versionId)}" ${state.busy ? "disabled" : ""}>${isSelected ? "已选用" : "选用此版本"}</button>
                            <button type="button" class="btn-outline" data-action="aistudio-image-preview" data-version-id="${escapeHtml(v.versionId)}" data-testid="aistudio-image-preview-${escapeHtml(v.versionId)}" ${state.busy ? "disabled" : ""}>预览原图</button>
                          </div>
                        `
                        : ""
                    }
                  </li>
                `;
              })
              .join("")}
          </ul>
        </div>
      `
      : `<div class="sub-text" data-testid="aistudio-image-empty">暂无图片版本记录。请先检查型号与限额，或生成首版 / 导入网页接手结果。</div>`;

  return `
    <div class="panel-page aistudio-image-page" data-testid="aistudio-image-view">
      <div class="row-nowrap">
        <button type="button" class="btn-back" data-action="aistudio-back-catalog" id="btn-aistudio-back-catalog" data-testid="aistudio-back-btn">
          ${renderIcon("back")}
          <span>返回 AI Studio</span>
        </button>
        <span class="tag ${billingRiskBlocked ? "tag-warn" : "tag-ok"}">ai_studio_web 锁定</span>
      </div>

      <div class="page-head">
        <h2>生成与编辑图片（Nano Banana）</h2>
        <p class="sub-text" data-testid="aistudio-tool-channel-disclaimer">渠道锁定 AI Studio 网页，严禁静默切 Flow 或开发者付费 API。原图与历史版本独立保存、永不覆盖。</p>
      </div>

      <div class="aistudio-surface-strip" data-patch-key="aistudio-image-surface" data-testid="aistudio-image-surface-strip">
        <div class="sub-text">账号：<strong>${escapeHtml(accountAlias)}</strong> · 计费：<strong>${escapeHtml(billingLabel)}</strong></div>
        <div class="sub-text">状态：${escapeHtml(surfaceLabel)} · Flow 回退：<strong>0</strong> · 付费 API 回退：<strong>0</strong></div>
      </div>

      ${state.aiStudioImageFeedback ? `<div class="notice" role="status" data-testid="aistudio-image-feedback">${escapeHtml(state.aiStudioImageFeedback)}</div>` : ""}
      ${state.aiStudioImageError ? `<div class="notice notice-danger" role="alert" data-testid="aistudio-image-error">${escapeHtml(state.aiStudioImageError)}</div>` : ""}

      <div class="composer-box aistudio-image-composer">
        <div class="aistudio-image-controls">
          <div class="field-group">
            <label class="field-label" for="aistudio-image-model">图像型号</label>
            <select id="aistudio-image-model" data-testid="aistudio-image-model-select">
              <option value="nano-banana" ${state.aiStudioImageModelId === "nano-banana" ? "selected" : ""}>Nano Banana（最多 4 张参考图）</option>
              <option value="nano-banana-pro" ${state.aiStudioImageModelId === "nano-banana-pro" ? "selected" : ""}>Nano Banana Pro（最多 8 张参考图）</option>
            </select>
          </div>
          <div class="field-group">
            <label class="field-label" for="aistudio-image-ratio">画幅比例</label>
            <select id="aistudio-image-ratio" data-testid="aistudio-image-ratio-select">
              ${AI_STUDIO_IMAGE_ASPECT_RATIOS.map(
                (r) =>
                  `<option value="${r}" ${state.aiStudioImageAspectRatio === r ? "selected" : ""}>${r}</option>`,
              ).join("")}
            </select>
          </div>
          <div class="field-group">
            <label class="field-label" for="aistudio-image-count">单次张数</label>
            <select id="aistudio-image-count" data-testid="aistudio-image-count-select">
              ${[1, 2, 3, 4]
                .map(
                  (c) =>
                    `<option value="${c}" ${state.aiStudioImageCount === c ? "selected" : ""}>${c} 张</option>`,
                )
                .join("")}
            </select>
          </div>
          <div class="field-group">
            <label class="field-label" for="aistudio-image-mode">执行方式</label>
            <select id="aistudio-image-mode" data-testid="aistudio-image-mode-select">
              <option value="controlled" ${state.aiStudioImageMode === "controlled" ? "selected" : ""}>受控生成（需桥接与核实非付费）</option>
              <option value="web_handoff" ${state.aiStudioImageMode === "web_handoff" ? "selected" : ""}>网页接手（待导入真实图片）</option>
              <option value="local_draft" ${state.aiStudioImageMode === "local_draft" ? "selected" : ""}>仅保存本地草稿</option>
            </select>
          </div>
        </div>

        <div class="field-group">
          <label class="field-label" for="aistudio-image-prompt">画面描述 / 改图要求</label>
          <textarea id="aistudio-image-prompt" class="field-textarea" data-testid="aistudio-image-prompt-input" placeholder="描述首版画面，或说明基于选中版本的修改要求">${escapeHtml(state.aiStudioImagePromptInput)}</textarea>
        </div>

        <div class="field-group">
          <label class="field-label" for="aistudio-image-refs">参考图本地路径（可选，每行一个）</label>
          <textarea id="aistudio-image-refs" class="field-textarea" data-testid="aistudio-image-refs-input" placeholder="仅支持本地 PNG / JPEG / WebP 绝对路径">${escapeHtml(state.aiStudioImageRefsInput)}</textarea>
        </div>

        <div class="action-row aistudio-image-actions">
          <button type="button" class="btn-outline" data-action="aistudio-image-inspect" data-testid="aistudio-image-inspect-btn" ${state.busy ? "disabled" : ""}>检查型号与限额</button>
          <button type="button" class="btn-solid" data-action="aistudio-image-generate" data-testid="aistudio-image-generate-btn" ${state.busy ? "disabled" : ""}>生成首版 / 草稿</button>
          <button type="button" class="btn-outline" data-action="aistudio-image-edit" data-parent-version-id="${escapeHtml(selectedVersion?.versionId ?? "")}" data-testid="aistudio-image-edit-btn" ${state.busy || !selectedVersion ? "disabled" : ""}>基于当前版本改图</button>
        </div>
      </div>

      ${inspectHtml}

      <div class="card-section" data-patch-key="aistudio-image-import">
        <strong>网页接手导入真实图片</strong>
        <p class="sub-text">仅接受真实可解码的 PNG / JPEG / WebP 文件；草稿或错误页不会标为已生成。</p>
        <div class="field-group">
          <label class="field-label" for="aistudio-image-import-path">本地图片绝对路径</label>
          <input id="aistudio-image-import-path" type="text" class="text-input" data-testid="aistudio-image-import-path-input" value="${escapeHtml(state.aiStudioImageImportPath)}" placeholder="填入从 AI Studio 网页保存的图片路径" />
        </div>
        <div class="action-row">
          <button type="button" class="btn-outline" data-action="aistudio-image-import" data-parent-version-id="${escapeHtml(selectedVersion?.versionId ?? "")}" data-testid="aistudio-image-import-btn" ${state.busy ? "disabled" : ""}>导入并校验图片</button>
        </div>
      </div>

      ${previewHtml}
      ${versionsHtml}
    </div>
  `;
}
