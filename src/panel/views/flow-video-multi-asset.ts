import type { FlowVideoDraftAssetKey, FlowVideoDraftKeyInput } from "../../shared/flow-video-draft.js";
import type {
  FlowMultiAssetVideoMode,
  FlowMultiAssetVideoPreviewResult,
  PlatformStatusSummary,
} from "../../shared/types.js";
import type { PanelViewState } from "../types.js";
import { escapeHtml } from "../utils.js";
import { renderSourcePickerField } from "./source-picker.js";

function sanitizeArgvTokenForPanel(token: string): string {
  const scrubbed = token
    .replace(/[A-Za-z]:[\\/]Users[\\/][^\\/\s"'`]+(?:[\\/][^\s"'`]*?)*/g, "<已脱敏路径>")
    .replace(/\/(?:Users|home)\/[^/\s"'`]+(?:\/[^\s"'`]*?)*/g, "<已脱敏路径>");
  return scrubbed.length > 160 ? `${scrubbed.slice(0, 159)}…` : scrubbed;
}

const MODE_OPTIONS: readonly { value: FlowMultiAssetVideoMode; label: string; hint: string }[] = [
  {
    value: "i2v",
    label: "图片起始帧（i2v）",
    hint: "需选 1 张起始帧图片，调用 video i2v --initial-frame",
  },
  {
    value: "first_last_frame",
    label: "首尾帧过渡（first_last_frame）",
    hint: "需选 2 张互异的首帧与尾帧图片，调用 video i2v --initial-frame --end-frame",
  },
  {
    value: "r2v",
    label: "角色/参考素材（r2v）",
    hint: "需选 1–4 张角色或参考图片，调用 video r2v --ref",
  },
];

const ROLE_LABELS: Record<string, string> = {
  initial_frame: "起始帧",
  end_frame: "结束帧",
  reference: "参考素材",
};

export function buildFlowVideoMultiDraftKey(state: PanelViewState): FlowVideoDraftKeyInput {
  const durationSeconds = Number.parseInt(state.flowVideoT2vDuration, 10) || 5;
  const count = Number.parseInt(state.flowVideoT2vCount, 10) || 1;
  const maxRaw = state.flowVideoT2vMaxCredits.trim();
  const parsedMax = maxRaw === "" ? null : Number.parseInt(maxRaw, 10);
  const authorizedMaxCredits =
    parsedMax !== null && Number.isFinite(parsedMax) ? parsedMax : null;
  const draftId = state.flowVideoMultiDraftId.trim() || "draft-1";
  const assets: FlowVideoDraftAssetKey[] = [];
  if (state.flowVideoMultiMode === "i2v") {
    if (state.flowVideoMultiStartFramePath.trim()) {
      assets.push({ role: "initial_frame", filePath: state.flowVideoMultiStartFramePath.trim() });
    }
  } else if (state.flowVideoMultiMode === "first_last_frame") {
    if (state.flowVideoMultiStartFramePath.trim()) {
      assets.push({ role: "initial_frame", filePath: state.flowVideoMultiStartFramePath.trim() });
    }
    if (state.flowVideoMultiEndFramePath.trim()) {
      assets.push({ role: "end_frame", filePath: state.flowVideoMultiEndFramePath.trim() });
    }
  } else {
    for (const line of state.flowVideoMultiRefPathsText.split(/\r?\n/)) {
      const clean = line.trim();
      if (clean) {
        assets.push({ role: "reference", filePath: clean });
      }
    }
  }
  return {
    projectId: state.loadedProjectId ?? state.snapshot?.activeProject?.projectId ?? "global_toolbox",
    accountAlias: (state.loadedAccountAlias ?? state.snapshot?.policy.accountAlias ?? "").trim(),
    mode: state.flowVideoMultiMode,
    draftId,
    prompt: state.flowPromptDraft || "多素材视频预览",
    model: state.flowVideoT2vModel,
    aspect: state.flowVideoT2vAspect,
    resolution: state.flowVideoT2vResolution,
    durationSeconds,
    count,
    authorizedInputDirs: state.flowVideoMultiAuthorizedDir.trim()
      ? [state.flowVideoMultiAuthorizedDir.trim()]
      : [],
    authorizedMaxCredits,
    onlyPool: state.flowVideoOnlyPool || null,
    assets,
  };
}

/**
 * R17 (#65): Flow 多素材视频（起始帧 / 首尾帧 / 角色参考）预览与防降级校验卡片。
 * 仅挂载于 Flow 面板的「视频」模式（不改动图片/编辑模式）。
 * 日常界面仅使用自然中文文案，不包含任何工程状态英文标识。
 */
export function renderFlowVideoMultiAssetCard(
  state: PanelViewState,
  plat: PlatformStatusSummary,
): string {
  const summary = plat.flowMultiAssetVideoSummary;
  const mode = state.flowVideoMultiMode;
  const modeMeta = MODE_OPTIONS.find((item) => item.value === mode) ?? MODE_OPTIONS[0]!;
  const maxRefs = summary?.maxReferenceAssets ?? 4;

  const dirty = state.flowVideoMultiDirty || state.flowVideoMultiTracker.isDirty();
  // Issue #81 Round 2 (Finding D): Never resurrect a passed preview manifest from
  // snapshot polling after scope/draft switch or panel reopen; require explicit re-preview.
  const preview: FlowMultiAssetVideoPreviewResult | null = state.flowVideoMultiPreview;

  const assetFieldsHtml =
    mode === "i2v"
      ? `
        <div class="flow-quote-input-row" data-patch-key="flow-multi-start-row">
          ${renderSourcePickerField(state, {
            target: "flow_video_start",
            label: "起始帧图片素材",
            buttonLabel: "选取起始帧",
            buttonIdSuffix: "multi",
            multiple: false,
            defaultMediaFilter: "image",
          })}
          <label class="field-label" for="flow-multi-start-path">起始帧图片路径</label>
          <input
            id="flow-multi-start-path"
            class="field-input"
            type="text"
            placeholder="填写已授权目录内的 PNG/JPEG/WebP 起始帧路径"
            data-testid="flow-multi-start-path"
            data-flow-multi-input="startFramePath"
            value="${escapeHtml(state.flowVideoMultiStartFramePath)}"
          />
        </div>
      `
      : mode === "first_last_frame"
        ? `
          <div class="flow-quote-input-row" data-patch-key="flow-multi-start-row">
            ${renderSourcePickerField(state, {
              target: "flow_video_start",
              label: "起始帧图片素材",
              buttonLabel: "选取起始帧",
              buttonIdSuffix: "multi",
              multiple: false,
              defaultMediaFilter: "image",
            })}
            <label class="field-label" for="flow-multi-start-path">起始帧图片路径</label>
            <input
              id="flow-multi-start-path"
              class="field-input"
              type="text"
              placeholder="填写已授权目录内的起始帧路径"
              data-testid="flow-multi-start-path"
              data-flow-multi-input="startFramePath"
              value="${escapeHtml(state.flowVideoMultiStartFramePath)}"
            />
          </div>
          <div class="flow-quote-input-row" data-patch-key="flow-multi-end-row">
            ${renderSourcePickerField(state, {
              target: "flow_video_end",
              label: "结束帧图片素材",
              buttonLabel: "选取结束帧",
              buttonIdSuffix: "multi",
              multiple: false,
              defaultMediaFilter: "image",
            })}
            <label class="field-label" for="flow-multi-end-path">结束帧图片路径</label>
            <input
              id="flow-multi-end-path"
              class="field-input"
              type="text"
              placeholder="填写与起始帧不同的结束帧路径"
              data-testid="flow-multi-end-path"
              data-flow-multi-input="endFramePath"
              value="${escapeHtml(state.flowVideoMultiEndFramePath)}"
            />
          </div>
        `
        : `
          <div class="flow-quote-input-row" data-patch-key="flow-multi-refs-row">
            ${renderSourcePickerField(state, {
              target: "flow_video_refs",
              label: `角色/参考图片素材（最多 ${maxRefs} 张）`,
              buttonLabel: "选取参考图片",
              buttonIdSuffix: "multi",
              multiple: true,
              defaultMediaFilter: "image",
            })}
            <label class="field-label" for="flow-multi-refs-text">参考素材路径（每行 1 张，最多 ${maxRefs} 张）</label>
            <textarea
              id="flow-multi-refs-text"
              class="field-input"
              rows="3"
              placeholder="每行填写 1 张已授权目录内的角色或参考图片路径"
              data-testid="flow-multi-refs-text"
              data-flow-multi-input="refPathsText"
            >${escapeHtml(state.flowVideoMultiRefPathsText)}</textarea>
          </div>
        `;

  const dirtyBannerHtml = dirty
    ? `<div class="notice notice-warn" role="alert" data-testid="flow-multi-dirty-warning">模式或素材参数已切换，之前的预览结果已自动失效；请重新点击「预览上传清单」完成 5 维上限与草稿隔离复核。</div>`
    : "";

  const previewResultHtml = preview
    ? `
      <div class="notice ${preview.ok && !dirty ? "notice-ok" : "notice-warn"}" role="status" data-testid="flow-multi-preview-result">
        <div class="row-nowrap" style="flex-wrap:wrap;gap:6px;">
          <strong>${
            dirty
              ? "清单已失效 · 请重新预览"
              : preview.ok
                ? `待上传清单校验通过（${preview.assets.length} 个素材）`
                : `提交前已拦截`
          }</strong>
          <span class="tag ${preview.ok && !dirty ? "tag-ok" : "tag-danger"}" data-testid="flow-multi-mode-badge">${
            escapeHtml(`video ${preview.cliSubcommand} · 禁止降级为文生视频`)
          }</span>
        </div>
        <div class="sub-text" style="overflow-wrap:anywhere;">当前草稿：<code>${escapeHtml(preview.draftId || "未填写")}</code> · 已拦截串草稿 ${preview.foreignDraftBlockedCount} 个 · 已拦截越界 ${preview.unauthorizedAssetCount} 个 · 生成调用次数 ${preview.generateCalls}</div>
        ${
          preview.assets.length > 0
            ? `<ul class="sub-text" style="margin:6px 0;padding-left:18px;overflow-wrap:anywhere;" data-testid="flow-multi-asset-manifest">
                ${preview.assets
                  .map(
                    (a) =>
                      `<li><strong>${escapeHtml(ROLE_LABELS[a.role] ?? a.role)}</strong>：${escapeHtml(a.fileName)} · ${a.width}×${a.height} · ${escapeHtml(a.format.toUpperCase())} · 摘要 <code>${escapeHtml(a.shortSha256)}</code></li>`,
                  )
                  .join("")}
              </ul>`
            : ""
        }
        <div class="sub-text" style="overflow-wrap:anywhere;">5 维复核：<code>${escapeHtml(preview.limitCheck.specKey)}</code> · 预估 ${preview.limitCheck.totalEstimatedCredits ?? "未知"} 积分 · 上限参数 <code>--max-credits=${preview.limitCheck.effectiveCliMaxCredits ?? "未下发"}</code></div>
        ${
          preview.cliArgvPreview
            ? `<div class="sub-text" style="overflow-wrap:anywhere;" data-testid="flow-multi-argv-preview">目标命令：<code>gflow ${escapeHtml(
                preview.cliArgvPreview.map((tok) => sanitizeArgvTokenForPanel(tok)).join(" "),
              )}</code></div>`
            : ""
        }
        ${
          !preview.ok && preview.reason
            ? `<div class="sub-text" style="color:var(--danger);overflow-wrap:anywhere;">拦截原因：${escapeHtml(preview.reason)}</div>`
            : ""
        }
      </div>
    `
    : "";

  return `
    <section class="section-group" data-testid="flow-video-multi-asset-card" data-patch-key="flow-video-multi-asset-card">
      <div class="row-nowrap" style="flex-wrap:wrap;gap:6px;">
        <h3>多素材视频（起始帧 / 首尾帧 / 角色参考）</h3>
        <span class="tag tag-ok" data-testid="flow-multi-no-downgrade-badge">禁止降级为文生视频</span>
      </div>
      <div class="sub-text" style="overflow-wrap:anywhere;">${escapeHtml(modeMeta.hint)}。提交前会逐项校验草稿归属、授权目录、图片尺寸与 SHA-256 摘要，且仅使用真实支持的模型（${escapeHtml(
        (summary?.cliVersion ? `gflow ${summary.cliVersion} · ` : "") + "omni-1.2-flash / omni-1.2 / veo-lite / veo-lite-lp",
      )}）、360p/720p 与 9:16/16:9。未启用真实生成时仅执行本地预览与契约核验。</div>
      <div data-patch-key="flow-multi-dirty-slot">${dirtyBannerHtml}</div>
      <div data-patch-key="flow-multi-result-slot">${previewResultHtml}</div>
      <div class="composer-box" data-patch-key="flow-multi-composer-box">
        <div class="composer-params" style="flex-wrap:wrap;">
          <select id="flow-multi-mode" aria-label="多素材视频模式" data-testid="flow-multi-mode" data-flow-multi-param="mode">
            ${MODE_OPTIONS.map(
              (opt) =>
                `<option value="${opt.value}" ${mode === opt.value ? "selected" : ""}>${escapeHtml(opt.label)}</option>`,
            ).join("")}
          </select>
        </div>
        <div class="flow-quote-input-row">
          <label class="field-label" for="flow-multi-draft-id">当前草稿编号（隔离防串稿）</label>
          <input
            id="flow-multi-draft-id"
            class="field-input"
            type="text"
            data-testid="flow-multi-draft-id"
            data-flow-multi-input="draftId"
            value="${escapeHtml(state.flowVideoMultiDraftId)}"
          />
        </div>
        <div class="flow-quote-input-row">
          <label class="field-label" for="flow-multi-auth-dir">已授权素材目录</label>
          <input
            id="flow-multi-auth-dir"
            class="field-input"
            type="text"
            placeholder="填写允许读取本地参考图片的授权目录"
            data-testid="flow-multi-auth-dir"
            data-flow-multi-input="authorizedDir"
            value="${escapeHtml(state.flowVideoMultiAuthorizedDir)}"
          />
        </div>
        <div data-patch-key="flow-multi-asset-fields">${assetFieldsHtml}</div>
        <div class="action-row" style="justify-content:flex-end;flex-wrap:wrap;">
          <button
            type="button"
            class="btn-outline"
            id="btn-flow-video-multi-preview"
            data-testid="btn-flow-video-multi-preview"
            data-action="flow-video-multi-preview"
            ${state.busy || !state.canCallServerTools ? "disabled" : ""}
          >预览上传清单</button>
        </div>
      </div>
    </section>
  `;
}
