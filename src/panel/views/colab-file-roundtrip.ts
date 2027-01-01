import type { PanelViewState } from "../types.js";
import { escapeHtml } from "../utils.js";
import { renderSourcePickerField } from "./source-picker.js";
import {
  COLAB_REAL_ROUNDTRIP_STATUS_LABELS,
  type ColabRealFileRoundtripSummary,
} from "../../shared/types.js";

function formatOptionalBytes(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes)) return "未知（不伪造）";
  const safe = Math.max(0, Math.floor(bytes));
  if (safe < 1024) return `${safe} B`;
  if (safe < 1024 * 1024) return `${(safe / 1024).toFixed(1)} KB`;
  return `${(safe / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * R10 (#58): Dedicated Colab real 0.8.1 file roundtrip panel helper.
 * - Shows plain-text `colab ls -s <session> <path>` entries with explicit `未知（不伪造）` metadata badges.
 * - Supports safe upload, `.part` atomic download, roundtrip SHA-256 verification, and no silent overwrite.
 * - Keeps Google Drive archive authorization strictly independent from local transfer delivery.
 * - Uses natural Chinese copy only (zero literal engineering markers in visible UI).
 */
export function renderColabFileRoundtripSection(
  state: PanelViewState,
  summary: ColabRealFileRoundtripSummary | undefined,
): string {
  if (!summary) {
    return "";
  }

  const runtimes = summary.availableRuntimes;
  const selectedRuntimeId =
    runtimes.find((r) => r.runtimeId === state.colabR10RuntimeId)?.runtimeId ??
    runtimes[0]?.runtimeId ??
    "";

  const runtimeOptionsHtml = runtimes
    .map(
      (rt) =>
        `<option value="${escapeHtml(rt.runtimeId)}"${rt.runtimeId === selectedRuntimeId ? " selected" : ""}>${escapeHtml(rt.hardware.toUpperCase())} · ${escapeHtml(rt.sessionName)}</option>`,
    )
    .join("");

  const driveAuthorized = summary.driveAuth.authorized;
  const driveBadgeClass = driveAuthorized ? "tag tag-ok" : "tag";
  const driveBadgeText = driveAuthorized ? "已独立授权" : "未授权（不影响本机交付）";

  const entriesHtml =
    state.colabR10Entries.length > 0
      ? `
        <ul class="flat-list" data-testid="colab-r10-ls-list">
          ${state.colabR10Entries
            .map((entry) => {
              const safeName = escapeHtml(entry.name);
              const safePath = escapeHtml(entry.path);
              return `
                <li class="flat-item" data-testid="colab-r10-entry-${safeName}">
                  <div class="row-nowrap" style="flex-wrap:wrap;gap:6px;">
                    <strong>${safeName}${entry.isDir ? "/" : ""}</strong>
                    <span class="tag">${entry.isDir ? "目录" : "文件"}</span>
                    ${entry.sensitiveBlocked ? `<span class="tag tag-danger">敏感文件已拦截</span>` : ""}
                  </div>
                  <div class="sub-text" style="overflow-wrap:anywhere;"><code>${safePath}</code></div>
                  <div class="inline-group" style="flex-wrap:wrap;gap:4px;" data-testid="colab-r10-meta-${safeName}">
                    <span class="tag" data-meta-kind="size">大小：未知（不伪造）</span>
                    <span class="tag" data-meta-kind="sha256">哈希：未知（不伪造）</span>
                    <span class="tag" data-meta-kind="symlink">软链接：未知（不伪造）</span>
                  </div>
                  ${entry.sensitiveReason ? `<div class="sub-text">${escapeHtml(entry.sensitiveReason)}</div>` : ""}
                  ${
                    entry.isDir
                      ? `<div class="action-row"><button type="button" class="btn-outline" data-action="colab-r10-browse-dir" data-remote-dir="${safePath}" ${state.busy ? "disabled" : ""}>打开目录</button></div>`
                      : `<div class="action-row" style="flex-wrap:wrap;">
                          <button type="button" class="btn-outline" data-action="colab-r10-download" data-runtime-id="${escapeHtml(selectedRuntimeId)}" data-remote-path="${safePath}" data-testid="btn-colab-r10-dl-${safeName}" ${state.canCallServerTools && !state.busy && !entry.sensitiveBlocked && selectedRuntimeId ? "" : "disabled"}>安全下载（不覆盖）</button>
                        </div>`
                  }
                </li>
              `;
            })
            .join("")}
        </ul>
      `
      : state.colabR10ListedDir
        ? `<div class="sub-text" data-testid="colab-r10-ls-empty">目录 <code>${escapeHtml(state.colabR10ListedDir)}</code> 当前为空。</div>`
        : "";

  const recordsHtml =
    summary.recentRecords.length > 0
      ? `
        <div class="sub-text" style="margin-top:8px;"><strong>最近传输与校验记录</strong></div>
        <ul class="flat-list" data-testid="colab-r10-records-list">
          ${summary.recentRecords
            .slice(0, 6)
            .map((rec) => {
              const badgeClass =
                rec.status === "verified"
                  ? "tag tag-ok"
                  : rec.status === "interrupted" || rec.status === "drive_denied"
                    ? "tag tag-warn"
                    : "tag tag-danger";
              const dirText =
                rec.direction === "roundtrip"
                  ? "往返校验"
                  : rec.direction === "upload"
                    ? "上传"
                    : rec.direction === "download"
                      ? "下载"
                      : "云盘归档";
              return `
                <li class="flat-item" data-testid="colab-r10-record-${escapeHtml(rec.recordId)}" data-status="${escapeHtml(rec.status)}">
                  <div class="row-nowrap" style="flex-wrap:wrap;gap:6px;">
                    <strong>${escapeHtml(dirText)} · ${escapeHtml(rec.fileName)}</strong>
                    <span class="${badgeClass}">${escapeHtml(COLAB_REAL_ROUNDTRIP_STATUS_LABELS[rec.status] ?? rec.statusLabel)}</span>
                  </div>
                  <div class="sub-text" style="overflow-wrap:anywhere;">
                    位置：<code>${escapeHtml(rec.localLabel)}</code> · 大小：${escapeHtml(formatOptionalBytes(rec.sizeBytes))} · 摘要：<code>${escapeHtml(rec.shortSha256)}</code>
                  </div>
                  ${rec.partCleanedUp ? `<div class="sub-text">已清理临时 .part 文件，未替换已有成品文件。</div>` : ""}
                  ${rec.errorMessage ? `<div class="sub-text">${escapeHtml(rec.errorMessage)}</div>` : ""}
                </li>
              `;
            })
            .join("")}
        </ul>
      `
      : "";

  return `
    <section class="section-group section-split" data-patch-key="colab-file-roundtrip" data-testid="colab-r10-card">
      <div class="row-nowrap" style="flex-wrap:wrap;gap:6px;">
        <h3>文件往返与校验</h3>
        <span class="tag" data-testid="colab-r10-contract-badge">纯文本目录解析</span>
      </div>
      <div class="notice" data-testid="colab-r10-honesty-note">${escapeHtml(summary.metadataHonestyNote)}</div>
      <div class="flat-item flat-item-subtle" data-testid="colab-r10-drive-box">
        <div class="row-nowrap" style="flex-wrap:wrap;gap:6px;">
          <strong>Google Drive 独立归档授权</strong>
          <span class="${driveBadgeClass}" data-testid="colab-r10-drive-badge">${escapeHtml(driveBadgeText)}</span>
        </div>
        <div class="sub-text" data-testid="colab-r10-drive-note">${escapeHtml(summary.driveAuth.note)}</div>
        <label class="check-row">
          <input id="colab-r10-drive-auth-toggle" type="checkbox" data-field="colab-r10-drive-auth" data-testid="colab-r10-drive-auth-toggle" ${driveAuthorized ? "checked" : ""} ${state.canCallServerTools && !state.busy ? "" : "disabled"} />
          <span>单独授权 Google Drive 归档（关闭时本机上传与下载仍完全可用）</span>
        </label>
      </div>
      ${renderSourcePickerField(state, {
        target: "colab_upload",
        label: "选择本地上传文件",
        multiple: false,
        hint: "从工作区或受控目录选取、预览或移除文件，无需手填本地路径",
      })}
      ${
        runtimes.length === 0
          ? `<div class="sub-text" data-testid="colab-r10-no-runtime">暂无运行中的自建实例；可先在上方选好待传文件，开机后即可读取远端目录并完成上传、下载与往返校验。</div>`
          : `
            <div class="colab-files-controls">
              <div class="field-group">
                <label class="field-label" for="colab-r10-runtime">目标自建实例</label>
                <select id="colab-r10-runtime" class="select-input" data-field="colab-r10-runtime" data-testid="select-colab-r10-runtime">
                  ${runtimeOptionsHtml}
                </select>
              </div>
              <div class="colab-files-row" style="flex-wrap:wrap;">
                <input id="colab-r10-remote-dir" type="text" class="text-input" data-field="colab-r10-remote-dir" data-testid="input-colab-r10-remote-dir" value="${escapeHtml(state.colabR10RemoteDir)}" placeholder="/content" />
                <button type="button" class="btn-outline" data-action="colab-r10-ls" data-runtime-id="${escapeHtml(selectedRuntimeId)}" data-testid="btn-colab-r10-ls" ${state.canCallServerTools && !state.busy && selectedRuntimeId ? "" : "disabled"}>读取目录</button>
              </div>
              ${entriesHtml}
              <div class="colab-files-upload-box">
                <div class="field-label">授权文件上传与往返校验（拒绝路径穿越与静默覆盖）</div>
                <input id="colab-r10-local-file" type="text" class="text-input" data-field="colab-r10-local-file" data-testid="input-colab-r10-local-file" value="${escapeHtml(state.colabR10LocalFile)}" placeholder="已选素材自动填入，或输入已授权目录内的文件路径" />
                <input id="colab-r10-remote-path" type="text" class="text-input" data-field="colab-r10-remote-path" data-testid="input-colab-r10-remote-path" value="${escapeHtml(state.colabR10RemotePath)}" placeholder="/content/sample.txt" />
                <div class="action-row" style="flex-wrap:wrap;">
                  <button type="button" class="btn-outline" data-action="colab-r10-upload" data-runtime-id="${escapeHtml(selectedRuntimeId)}" data-testid="btn-colab-r10-upload" ${state.canCallServerTools && !state.busy && selectedRuntimeId ? "" : "disabled"}>上传文件</button>
                  <button type="button" class="btn-solid" data-action="colab-r10-roundtrip" data-runtime-id="${escapeHtml(selectedRuntimeId)}" data-testid="btn-colab-r10-roundtrip" ${state.canCallServerTools && !state.busy && selectedRuntimeId ? "" : "disabled"}>上传下载往返校验</button>
                </div>
              </div>
            </div>
          `
      }
      ${
        state.colabR10Feedback
          ? `<div class="notice ${state.colabR10Feedback.ok ? "notice-ok" : "notice-danger"}" role="status" data-testid="colab-r10-feedback">${escapeHtml(state.colabR10Feedback.text)}</div>`
          : ""
      }
      ${recordsHtml}
    </section>
  `;
}
