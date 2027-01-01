import { renderIcon } from "../icons.js";
import type {
  PanelViewState,
  SourcePickerEntryView,
  SourcePickerMediaFilterId,
  SourcePickerTargetId,
} from "../types.js";
import { escapeHtml, formatBytes } from "../utils.js";

export interface SourcePickerFieldConfig {
  target: SourcePickerTargetId;
  label: string;
  buttonLabel?: string;
  buttonIdSuffix?: string;
  multiple?: boolean;
  defaultMediaFilter?: SourcePickerMediaFilterId;
  hint?: string;
}

const MEDIA_KIND_LABELS: Record<SourcePickerEntryView["mediaKind"], string> = {
  image: "图片",
  video: "视频",
  audio: "音频",
  document: "文档",
  script: "脚本",
  other: "文件",
};

const FILTER_TABS: ReadonlyArray<{ id: SourcePickerMediaFilterId; label: string }> = [
  { id: "all", label: "全部" },
  { id: "image", label: "图片" },
  { id: "video", label: "视频" },
  { id: "audio", label: "音频" },
  { id: "document", label: "文档" },
  { id: "script", label: "脚本" },
];

export function renderSourcePickerField(
  state: PanelViewState,
  config: SourcePickerFieldConfig,
): string {
  const selected = state.sourcePickerSelectedByTarget[config.target] ?? [];
  const multiple = config.multiple ?? true;
  const filter = config.defaultMediaFilter ?? "all";
  const suffix = config.buttonIdSuffix ? `-${config.buttonIdSuffix}` : "";
  const btnId = `btn-source-picker-${config.target}${suffix}`;
  const btnTestId = `btn-open-source-picker-${config.target}${suffix}`;
  const buttonLabel = config.buttonLabel ?? (multiple ? "选择素材" : "选择文件");

  const chipsHtml =
    selected.length > 0
      ? `<div class="source-chip-list" data-testid="source-chip-list-${escapeHtml(config.target)}">
          ${selected
            .map((item) => {
              const isPreviewOpen =
                state.sourcePickerInlinePreviewFileId === `${config.target}:${item.fileId}`;
              return `
                <div class="source-chip" data-testid="source-chip-${escapeHtml(config.target)}-${escapeHtml(item.fileId)}">
                  <div class="source-chip-main">
                    ${
                      item.previewDataUri
                        ? `<img class="source-chip-thumb" src="${escapeHtml(item.previewDataUri)}" alt="${escapeHtml(item.fileName)}" />`
                        : renderIcon(item.mediaKind === "image" ? "image" : item.mediaKind === "video" ? "video" : item.mediaKind === "audio" ? "wave" : "doc")
                    }
                    <div class="source-chip-meta">
                      <span class="source-chip-name">${escapeHtml(item.fileName)}</span>
                      <span class="sub-text">${escapeHtml(MEDIA_KIND_LABELS[item.mediaKind])} · ${escapeHtml(formatBytes(item.sizeBytes))} · ${escapeHtml(item.sourceLabel)}</span>
                    </div>
                  </div>
                  <div class="source-chip-actions">
                    <button
                      type="button"
                      class="btn-outline"
                      data-action="source-chip-toggle-preview"
                      data-source-target="${escapeHtml(config.target)}"
                      data-file-id="${escapeHtml(item.fileId)}"
                      data-testid="source-chip-preview-${escapeHtml(config.target)}-${escapeHtml(item.fileId)}"
                    >${isPreviewOpen ? "收起预览" : "预览"}</button>
                    <button
                      type="button"
                      class="btn-outline"
                      data-action="remove-source-chip"
                      data-source-target="${escapeHtml(config.target)}"
                      data-file-id="${escapeHtml(item.fileId)}"
                      data-testid="source-chip-remove-${escapeHtml(config.target)}-${escapeHtml(item.fileId)}"
                      aria-label="移除 ${escapeHtml(item.fileName)}"
                    >移除</button>
                  </div>
                  ${
                    isPreviewOpen
                      ? `<div class="source-chip-preview-box" data-testid="source-chip-preview-panel-${escapeHtml(config.target)}-${escapeHtml(item.fileId)}">
                          ${
                            item.previewDataUri
                              ? `<img class="source-chip-preview-img" src="${escapeHtml(item.previewDataUri)}" alt="${escapeHtml(item.fileName)} 预览" />`
                              : ""
                          }
                          <span class="sub-text">摘要指纹：SHA-256 ${escapeHtml(item.sha256Short)} · 仅当前范围已授权读取</span>
                        </div>`
                      : ""
                  }
                </div>
              `;
            })
            .join("")}
        </div>`
      : "";

  return `
    <div
      class="source-picker-box"
      data-source-drop-target="${escapeHtml(config.target)}"
      data-source-multiple="${multiple ? "true" : "false"}"
      data-testid="source-picker-box-${escapeHtml(config.target)}"
      tabindex="0"
      aria-label="${escapeHtml(config.label)}（支持选择、拖放或粘贴素材）"
    >
      <div class="source-picker-bar">
        <span class="field-label">${escapeHtml(config.label)}${selected.length > 0 ? `（已选 ${selected.length} 项）` : ""}</span>
        <button
          type="button"
          id="${escapeHtml(btnId)}"
          class="btn-outline"
          data-action="open-source-picker"
          data-source-target="${escapeHtml(config.target)}"
          data-source-multiple="${multiple ? "true" : "false"}"
          data-source-filter="${escapeHtml(filter)}"
          data-testid="${escapeHtml(btnTestId)}"
          ${state.busy || !state.canCallServerTools ? "disabled" : ""}
        >${renderIcon("folder")}<span>${escapeHtml(buttonLabel)}</span></button>
      </div>
      <span class="sub-text">${escapeHtml(config.hint ?? "支持选取获准目录文件，或直接将文件拖入 / 粘贴到此处；无需手填路径。")}</span>
      ${
        !state.sourcePickerOpen &&
        state.sourcePickerError &&
        state.sourcePickerErrorTarget === config.target
          ? `<div class="notice notice-danger" role="alert" data-testid="source-picker-inline-error-${escapeHtml(config.target)}">${escapeHtml(state.sourcePickerError)}</div>`
          : ""
      }
      ${chipsHtml}
    </div>
  `;
}

export function renderSourcePickerModal(state: PanelViewState): string {
  if (!state.sourcePickerOpen || !state.sourcePickerTarget) {
    return "";
  }
  const target = state.sourcePickerTarget;
  const selectedList = state.sourcePickerSelectedByTarget[target] ?? [];
  const selectedPaths = new Set(selectedList.map((x) => x.authorizedPath));
  const candidates = state.sourcePickerCandidates;
  const previewItem =
    candidates.find((c) => c.fileId === state.sourcePickerModalPreviewFileId) ??
    selectedList.find((c) => c.fileId === state.sourcePickerModalPreviewFileId) ??
    null;

  const filterHtml = FILTER_TABS.map(
    (f) => `<button
      type="button"
      class="${state.sourcePickerMediaFilter === f.id ? "btn-solid" : "btn-outline"}"
      data-action="source-picker-set-filter"
      data-filter="${escapeHtml(f.id)}"
      data-testid="source-picker-filter-${escapeHtml(f.id)}"
      aria-pressed="${state.sourcePickerMediaFilter === f.id ? "true" : "false"}"
    >${escapeHtml(f.label)}</button>`,
  ).join("");

  const listHtml = state.sourcePickerLoading
    ? `<p class="sub-text" role="status" data-testid="source-picker-loading">正在核对当前项目与账号范围内的可选素材…</p>`
    : candidates.length === 0
      ? `<p class="sub-text" data-testid="source-picker-empty">当前筛选下暂无已批准目录内的素材。可点击上方「从本机导入文件」或将文件直接拖放 / 粘贴到此处。</p>`
      : `<div class="source-picker-list" data-testid="source-picker-candidate-list">
          ${candidates
            .map((c) => {
              const isSelected = selectedPaths.has(c.authorizedPath);
              return `
                <div class="source-picker-item ${isSelected ? "is-selected" : ""}" data-testid="source-picker-candidate-${escapeHtml(c.fileId)}">
                  <div class="source-chip-main">
                    ${
                      c.previewDataUri
                        ? `<img class="source-chip-thumb" src="${escapeHtml(c.previewDataUri)}" alt="${escapeHtml(c.fileName)}" />`
                        : renderIcon(c.mediaKind === "image" ? "image" : c.mediaKind === "video" ? "video" : c.mediaKind === "audio" ? "wave" : "doc")
                    }
                    <div class="source-chip-meta">
                      <span class="source-chip-name">${escapeHtml(c.fileName)}</span>
                      <span class="sub-text">${escapeHtml(MEDIA_KIND_LABELS[c.mediaKind])} · ${escapeHtml(formatBytes(c.sizeBytes))} · ${escapeHtml(c.sourceLabel)}</span>
                    </div>
                  </div>
                  <div class="source-chip-actions">
                    <button
                      type="button"
                      class="btn-outline"
                      data-action="source-picker-preview-candidate"
                      data-file-id="${escapeHtml(c.fileId)}"
                      data-testid="source-picker-preview-btn-${escapeHtml(c.fileId)}"
                    >预览</button>
                    <button
                      type="button"
                      class="${isSelected ? "btn-outline" : "btn-solid"}"
                      data-action="source-picker-toggle-candidate"
                      data-file-id="${escapeHtml(c.fileId)}"
                      data-testid="source-picker-toggle-btn-${escapeHtml(c.fileId)}"
                    >${isSelected ? "移除" : "选取"}</button>
                  </div>
                </div>
              `;
            })
            .join("")}
        </div>`;

  return `
    <div class="source-picker-backdrop" data-patch-key="source-picker-modal" data-testid="source-picker-backdrop">
      <div
        id="source-picker-dialog"
        class="source-picker-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="source-picker-dialog-title"
        data-testid="source-picker-dialog"
      >
        <div class="row-nowrap">
          <h3 id="source-picker-dialog-title">添加受控素材</h3>
          <button
            type="button"
            id="btn-close-source-picker"
            class="btn-outline"
            data-action="close-source-picker"
            data-testid="btn-close-source-picker"
          >完成</button>
        </div>
        <div
          class="source-picker-dropzone"
          data-source-drop-target="${escapeHtml(target)}"
          data-source-multiple="${state.sourcePickerMultiple ? "true" : "false"}"
          data-testid="source-picker-dropzone"
          tabindex="0"
        >
          <span class="sub-text">拖入文件、在此按 Ctrl+V 粘贴，或从本机选取（自动隔离暂存、防覆盖重命名、拦截敏感文件）</span>
          <input
            id="source-picker-file-input"
            type="file"
            class="sr-only"
            tabindex="-1"
            ${state.sourcePickerMultiple ? "multiple" : ""}
            data-testid="source-picker-file-input"
          />
          <button
            type="button"
            id="btn-source-picker-browse"
            class="btn-solid"
            data-action="source-picker-browse"
            data-testid="btn-source-picker-browse"
          >${renderIcon("plus")}<span>从本机导入文件</span></button>
        </div>
        ${
          state.sourcePickerError
            ? `<div class="notice notice-danger" role="alert" data-testid="source-picker-error">${escapeHtml(state.sourcePickerError)}</div>`
            : ""
        }
        <div class="source-picker-filters" role="group" aria-label="按素材类型筛选">${filterHtml}</div>
        ${listHtml}
        ${
          previewItem
            ? `<div class="card-section" data-testid="source-picker-modal-preview">
                <div class="row-nowrap">
                  <strong>预览：${escapeHtml(previewItem.fileName)}</strong>
                  <span class="tag">${escapeHtml(MEDIA_KIND_LABELS[previewItem.mediaKind])} · ${escapeHtml(formatBytes(previewItem.sizeBytes))}</span>
                </div>
                ${
                  previewItem.previewDataUri
                    ? `<img class="source-chip-preview-img" src="${escapeHtml(previewItem.previewDataUri)}" alt="${escapeHtml(previewItem.fileName)} 预览" />`
                    : ""
                }
                <span class="sub-text">来源：${escapeHtml(previewItem.sourceLabel)} · SHA-256 前缀：${escapeHtml(previewItem.sha256Short)}</span>
              </div>`
            : ""
        }
      </div>
    </div>
  `;
}
