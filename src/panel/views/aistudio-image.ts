import { renderIcon } from "../icons.js";
import type { PanelViewState } from "../types.js";
import { escapeHtml } from "../utils.js";
import {
  AI_STUDIO_IMAGE_ASPECT_RATIOS,
  AI_STUDIO_IMAGE_CHANNEL_ISOLATION_BADGE,
  AI_STUDIO_IMAGE_ORIGIN_LABELS,
  type AiStudioImageMemberChannelStatus,
  type AiStudioImageVersionView,
  type HubSnapshot,
} from "../../shared/types.js";

// V20 (#40) & R22 (#70): Browser-safe panel view for AI Studio Nano Banana image & iterative editing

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

function renderMemberChannelCard(
  state: PanelViewState,
  memberChannel: AiStudioImageMemberChannelStatus | undefined,
): string {
  const badgeText =
    memberChannel?.channelIsolationBadge ?? AI_STUDIO_IMAGE_CHANNEL_ISOLATION_BADGE;
  const gateState = memberChannel?.memberGateState ?? "r04_blocked";
  const gateLabel =
    memberChannel?.memberGateLabel ?? "R04 阻塞（未解锁生产会员连接）";
  const productionUnlocked = memberChannel?.productionUnlocked ?? false;
  const r04Verdict = memberChannel?.r04Verdict ?? "blocked";
  const canOnline = memberChannel?.canSubmitMemberOnline ?? false;
  const flowCrossCharge = memberChannel?.flowCrossChargeCount ?? 0;
  const usageRows = memberChannel?.modelUsageByModel ?? [];
  const chains = memberChannel?.lineageChains ?? [];
  const pendingTurns = memberChannel?.pendingOutcomeUnknownTurns ?? [];

  const usageHtml =
    usageRows.length > 0
      ? `
        <div class="sub-text aistudio-image-wrap" data-testid="aistudio-image-model-usage">
          ${usageRows
            .map(
              (u) =>
                `${escapeHtml(u.displayName)}：已核验 ${u.verifiedCount} · 草稿 ${u.draftCount} · 待核对 ${u.outcomeUnknownCount} · 失败/取消 ${u.failedOrCancelledCount}`,
            )
            .join(" | ")}
        </div>
      `
      : "";

  const lineageHtml =
    chains.length > 0
      ? `
        <div class="sub-text aistudio-image-wrap" data-testid="aistudio-image-lineage-summary">
          <strong>版本谱系：</strong>${chains
            .map((c) => {
              const chainLabel = c.nodes.map((n) => `v${n.revisionIndex}`).join(" → ");
              const origSha = c.originalSha256 ? `（原图 SHA ${c.originalSha256.slice(0, 8)}…）` : "";
              return `${escapeHtml(c.chainId)}：${escapeHtml(chainLabel)}${escapeHtml(origSha)}`;
            })
            .join(" · ")}
        </div>
      `
      : "";

  const pendingHtml =
    pendingTurns.length > 0
      ? `
        <div class="notice notice-danger" role="alert" data-testid="aistudio-image-pending-reconcile">
          <div><strong>存在 ${pendingTurns.length} 条结果未明 / 已受理轮次</strong>（禁止盲目重投，仅允许按原会话核对）</div>
          <ul class="flat-list">
            ${pendingTurns
              .map(
                (t) => `
                  <li class="flat-item flat-item-subtle">
                    <div class="sub-text aistudio-image-wrap">轮次 ${escapeHtml(t.turnId)} · 状态 ${escapeHtml(t.submissionPhaseLabel)} · 模型 ${escapeHtml(t.modelId)}</div>
                    <div class="action-row">
                      <button
                        type="button"
                        class="btn-outline"
                        data-action="aistudio-image-reconcile"
                        data-turn-id="${escapeHtml(t.turnId)}"
                        data-remote-session-ref="${escapeHtml(t.remoteSessionRef ?? "")}"
                        data-testid="aistudio-image-reconcile-${escapeHtml(t.turnId)}"
                        ${state.busy ? "disabled" : ""}
                      >按原会话核对（不重投）</button>
                    </div>
                  </li>
                `,
              )
              .join("")}
          </ul>
        </div>
      `
      : "";

  return `
    <div
      class="card-section"
      data-patch-key="aistudio-image-member-status"
      data-testid="aistudio-image-member-status"
      data-member-gate-state="${escapeHtml(gateState)}"
      data-production-unlocked="${productionUnlocked ? "true" : "false"}"
      data-r04-verdict="${escapeHtml(r04Verdict)}"
      data-can-submit-online="${canOnline ? "true" : "false"}"
      data-flow-cross-charge="${flowCrossCharge}"
    >
      <div class="row-nowrap">
        <span class="tag tag-ok" data-testid="aistudio-image-channel-isolation-badge">${escapeHtml(badgeText)}</span>
        <span class="tag ${canOnline ? "tag-ok" : "tag-warn"}">${escapeHtml(canOnline ? "隔离 IPC 就绪" : "R04 门禁受阻")}</span>
      </div>
      <div class="sub-text aistudio-image-wrap">门禁状态：<strong>${escapeHtml(gateLabel)}</strong></div>
      <div class="sub-text aistudio-image-wrap">归属：platform=<strong>aistudio</strong> · 渠道=<strong>aistudio_web</strong> · Flow 跨渠道扣量：<strong>${flowCrossCharge}</strong></div>
      ${
        !productionUnlocked
          ? `<div class="notice notice-warn" role="status" data-testid="aistudio-image-r04-blocked-notice">R04 生产门禁保持受阻（blocked）：暂不开放会员在线直连生图提交；不回退 Flow 同名 Nano Banana、不回退开发者付费 API、不回退回环测试桥。当前仅提供本地草稿、网页接手导入与历史版本核验。</div>`
          : ""
      }
      ${usageHtml}
      ${lineageHtml}
      ${pendingHtml}
    </div>
  `;
}

export function renderAiStudioImageView(
  state: PanelViewState,
  snapshot: HubSnapshot,
): string {
  const ai = snapshot.aistudio;
  const memberChannel =
    state.aiStudioImageInspect?.imageMemberChannel ?? ai?.imageMemberChannel;
  const r04Blocked = !(memberChannel?.canSubmitMemberOnline ?? false);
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

  const generateBtnLabel =
    state.aiStudioImageMode === "local_draft"
      ? "保存本地草稿"
      : state.aiStudioImageMode === "web_handoff"
        ? "保存待网页接手记录"
        : r04Blocked
          ? "R04 阻塞（仅草稿 / 网页接手）"
          : "受控生成首版";
  const generateBtnDisabled =
    state.busy || (r04Blocked && state.aiStudioImageMode === "controlled");

  const inspectHtml = inspect
    ? `
      <div class="aistudio-surface-strip" data-patch-key="aistudio-image-inspect" data-testid="aistudio-image-inspect-card">
        <div class="row-nowrap">
          <strong>${escapeHtml(inspect.activeModel.displayName)}</strong>
          <span class="tag ${canAutoSubmit ? "tag-ok" : "tag-warn"}">${canAutoSubmit ? "受控就绪" : "仅草稿 / 网页接手"}</span>
        </div>
        <div class="sub-text aistudio-image-wrap">账号：${escapeHtml(inspect.accountAlias)} · 计费：${escapeHtml(inspect.billingStateLabel)}</div>
        <div class="sub-text aistudio-image-wrap">渠道：<strong>ai_studio_web</strong>（锁定，不切 Flow / 不切付费 API）</div>
        <div class="sub-text aistudio-image-wrap">限制：${escapeHtml(inspect.activeModel.limitsSummary)}</div>
        <div class="sub-text aistudio-image-wrap">Flow 回退：0 · 付费 API 回退：0</div>
        ${
          inspect.blockingReasons.length > 0
            ? `<ul class="flat-list">${inspect.blockingReasons
                .map((r) => `<li class="sub-text aistudio-image-wrap">• ${escapeHtml(r)}</li>`)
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
          <div class="sub-text aistudio-image-wrap">文件：${escapeHtml(state.aiStudioImagePreview.fileName)} · 来源 aistudio_web · SHA-256 ${escapeHtml(state.aiStudioImagePreview.sha256.slice(0, 12))}…</div>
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
                    <div class="sub-text aistudio-image-wrap">链路：${escapeHtml(v.chainId)}${v.parentVersionId ? ` ← ${escapeHtml(v.parentVersionId)}` : "（原图）"} · ${escapeHtml(v.aspectRatio)} · 来源 aistudio_web</div>
                    <div class="sub-text aistudio-image-wrap">${escapeHtml(v.prompt)}</div>
                    ${
                      v.isVerifiedReal && v.sha256
                        ? `<div class="sub-text aistudio-image-wrap">已核验 ${escapeHtml(v.format.toUpperCase())} ${v.width ?? "?"}×${v.height ?? "?"} · SHA-256 ${escapeHtml(v.sha256.slice(0, 12))}…${isSelected ? " · <strong>已选用</strong>" : ""}</div>`
                        : `<div class="sub-text aistudio-image-wrap">未生成 / 未通过真实图片核验${v.errorMessage ? ` · ${escapeHtml(v.errorMessage)}` : ""}</div>`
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
      : `<div class="sub-text" data-testid="aistudio-image-empty">暂无图片版本记录。请先检查型号与限额，或保存草稿 / 导入网页接手结果。</div>`;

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

      ${renderMemberChannelCard(state, memberChannel)}

      <div class="aistudio-surface-strip" data-patch-key="aistudio-image-surface" data-testid="aistudio-image-surface-strip">
        <div class="sub-text aistudio-image-wrap">账号：<strong>${escapeHtml(accountAlias)}</strong> · 计费：<strong>${escapeHtml(billingLabel)}</strong></div>
        <div class="sub-text aistudio-image-wrap">状态：${escapeHtml(surfaceLabel)} · Flow 回退：<strong>0</strong> · 付费 API 回退：<strong>0</strong></div>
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
              <option value="controlled" ${state.aiStudioImageMode === "controlled" ? "selected" : ""}>会员隔离通道（受 R04 门禁约束）</option>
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
          <button type="button" class="btn-solid" data-action="aistudio-image-generate" data-testid="aistudio-image-generate-btn" ${generateBtnDisabled ? "disabled" : ""}>${escapeHtml(generateBtnLabel)}</button>
          <button type="button" class="btn-outline" data-action="aistudio-image-edit" data-parent-version-id="${escapeHtml(selectedVersion?.versionId ?? "")}" data-testid="aistudio-image-edit-btn" ${state.busy || !selectedVersion || (r04Blocked && state.aiStudioImageMode === "controlled") ? "disabled" : ""}>基于当前版本改图</button>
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
