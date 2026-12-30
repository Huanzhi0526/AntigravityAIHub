import { escapeHtml } from "../utils.js";
import type {
  FlowImageEditLineageRecord,
  FlowImageEditMatrixEntry,
  HubSnapshot,
  PlatformStatusSummary,
} from "../../shared/types.js";

function renderMatrixEntryRow(entry: FlowImageEditMatrixEntry): string {
  const localityClass =
    entry.executionLocality === "local_only"
      ? "tag-ok"
      : entry.executionLocality === "cloud_upload"
        ? "tag-warn"
        : "tag-danger";

  const quotaClass =
    entry.quotaSource === "local_free"
      ? "tag-ok"
      : entry.quotaSource === "zero_credit_image_limit"
        ? "tag"
        : entry.quotaSource === "unverified_cloud_op"
          ? "tag-warn"
          : "tag-danger";

  const cliLabel = entry.cliCommand ? `gflow ${entry.cliCommand}` : "无对应命令行遮罩参数";

  return `
    <li class="flat-item flat-item-subtle" data-testid="flow-r15-matrix-row-${escapeHtml(entry.opId)}">
      <div class="row-nowrap" style="gap:6px;flex-wrap:wrap;">
        <strong style="overflow-wrap:anywhere;">${escapeHtml(entry.label)}</strong>
        <span class="inline-group" style="flex-wrap:wrap;gap:4px;">
          <span class="tag ${localityClass}" data-testid="flow-r15-locality-${escapeHtml(entry.opId)}">${escapeHtml(entry.executionLocalityLabel)}</span>
          <span class="tag ${quotaClass}" data-testid="flow-r15-quota-${escapeHtml(entry.opId)}">${escapeHtml(entry.quotaSourceLabel)}</span>
        </span>
      </div>
      <div class="key-val-row" style="flex-wrap:wrap;gap:4px;">
        <span class="key">真实命令契约</span>
        <span class="val" style="overflow-wrap:anywhere;"><code>${escapeHtml(cliLabel)}</code></span>
      </div>
      <div class="key-val-row" style="flex-wrap:wrap;gap:4px;">
        <span class="key">模型与渠道</span>
        <span class="val" style="overflow-wrap:anywhere;">${escapeHtml(entry.modelDisclosure)}</span>
      </div>
      <div class="key-val-row" style="flex-wrap:wrap;gap:4px;">
        <span class="key">是否上传云端</span>
        <span class="val">${entry.uploadsToCloud ? "会上传至 Flow 云端" : "不上传云端"}</span>
      </div>
      <div class="key-val-row" style="flex-wrap:wrap;gap:4px;">
        <span class="key">线上实测状态</span>
        <span class="val">尚未执行真实线上验证</span>
      </div>
      ${
        entry.requiresPaidPlanNote
          ? `<div class="sub-text" style="color:var(--warn, #9a6700);overflow-wrap:anywhere;">费用边界：${escapeHtml(entry.requiresPaidPlanNote)}</div>`
          : ""
      }
      <div class="sub-text" style="overflow-wrap:anywhere;">${escapeHtml(entry.verificationNote)}</div>
    </li>
  `;
}

function renderLineageRow(rec: FlowImageEditLineageRecord): string {
  const statusClass =
    rec.status === "saved"
      ? "tag-ok"
      : rec.status === "outcome_unknown" || rec.status === "rejected_full_redraw"
        ? "tag-danger"
        : "tag-warn";

  const scopeClass =
    rec.actualEditScope === "masked_local_verified" || rec.actualEditScope === "original"
      ? "tag-ok"
      : rec.actualEditScope === "full_image_redraw" && rec.opId === "local_inpaint"
        ? "tag-danger"
        : "tag";

  const dims = rec.width !== null && rec.height !== null ? `${rec.width}×${rec.height}` : "未输出尺寸";
  const maskText = rec.maskDiffStats
    ? `遮罩内变更 ${rec.maskDiffStats.changedPixelsInMask}/${rec.maskDiffStats.totalMaskPixels} · 遮罩外变更 ${rec.maskDiffStats.changedPixelsOutsideMask}/${rec.maskDiffStats.totalOutsidePixels}（${(
        rec.maskDiffStats.outsideChangeRatio * 100
      ).toFixed(2)}%）`
    : "";

  return `
    <li class="flat-item flat-item-subtle" data-testid="flow-r15-lineage-row-${escapeHtml(rec.versionLabel)}">
      <div class="row-nowrap" style="gap:6px;flex-wrap:wrap;">
        <strong style="overflow-wrap:anywhere;">${escapeHtml(rec.versionLabel)} · ${escapeHtml(rec.actualEditScopeLabel)}</strong>
        <span class="inline-group" style="flex-wrap:wrap;gap:4px;">
          <span class="tag ${scopeClass}">${escapeHtml(rec.actualEditScopeLabel)}</span>
          <span class="tag ${statusClass}">${escapeHtml(rec.statusLabel)}</span>
        </span>
      </div>
      <div class="sub-text" style="overflow-wrap:anywhere;">
        ${escapeHtml(rec.executionLocalityLabel)} · ${escapeHtml(rec.quotaSourceLabel)} · 模型：${escapeHtml(rec.modelId)}
      </div>
      <div class="sub-text" style="overflow-wrap:anywhere;">
        不可变原图校验：${escapeHtml(rec.originalSha256.slice(0, 12))} · ${escapeHtml(dims)}${
          rec.parentVersionId ? ` · 继承自 ${escapeHtml(rec.parentVersionId)}` : " · 基线原件"
        }
      </div>
      ${maskText ? `<div class="sub-text" style="overflow-wrap:anywhere;">${escapeHtml(maskText)}</div>` : ""}
      ${rec.extraFiles.length > 0 ? `<div class="sub-text">已校验附加图层文件：${rec.extraFiles.length} 个</div>` : ""}
      ${rec.errorReason ? `<div class="sub-text" style="color:var(--danger);overflow-wrap:anywhere;">拦截/失败原因：${escapeHtml(rec.errorReason)}</div>` : ""}
    </li>
  `;
}

/**
 * R15 (#63): Flow 图像编辑真实支持矩阵与谱系护卫卡片（仅挂载于 Flow「编辑」模式内，不触碰图片/视频/素材模式）。
 * 文案约定：所有可见界面文本均使用自然中文，不含内部工程状态缩写。
 */
export function renderFlowImageEditMatrixCard(
  _snapshot: HubSnapshot,
  plat: PlatformStatusSummary,
): string {
  const matrix = plat.flowImageEditMatrix;
  if (!matrix) {
    return "";
  }

  const lineageHtml =
    matrix.recentVersions.length > 0
      ? `
        <div class="section-group" style="margin-top:8px;">
          <div class="row-nowrap" style="gap:6px;flex-wrap:wrap;">
            <h4>不可变原图与衍生版本谱系（v0 → v1 → v2）</h4>
            <span class="sub-text">共 ${matrix.recentVersions.length} 条记录</span>
          </div>
          <ul class="flat-list" data-testid="flow-r15-lineage-list">
            ${matrix.recentVersions.map(renderLineageRow).join("")}
          </ul>
        </div>
      `
      : `
        <div class="sub-text" data-testid="flow-r15-lineage-list" style="margin-top:6px;">
          暂无已登记的编辑谱系记录；首次编辑前会先建立不可变原图基线（v0），后续失败、取消或校验未通过均不会覆盖旧版本。
        </div>
      `;

  return `
    <section class="section-group" data-testid="flow-r15-edit-matrix-card" data-patch-key="flow-r15-edit-matrix-card">
      <div class="row-nowrap" style="gap:6px;flex-wrap:wrap;">
        <h3>图像编辑能力矩阵与安全守卫（gflow-cli v${escapeHtml(matrix.cliVersion)}）</h3>
        <span class="inline-group" style="flex-wrap:wrap;gap:4px;">
          <span class="tag tag-ok" data-testid="flow-r15-original-guard">原图永不覆盖</span>
          <span class="tag tag-warn" data-testid="flow-r15-cloud-guard">未核实云端不计免费</span>
        </span>
      </div>
      <div class="sub-text" style="overflow-wrap:anywhere;">
        已按本机帮助契约逐项核对连续改图、局部遮罩修改、放大、图层提取与矢量导出。局部修改强制执行遮罩差异校验（严禁用整图重画冒充）；结果不明时自动启用防重投锁定，需先核对原记录。
      </div>
      <div class="sub-text" style="overflow-wrap:anywhere;">
        线上验证状态：以上各项均尚未执行真实线上验证，当前展示的是契约核对与本地安全校验边界。
      </div>
      <ul class="flat-list" data-testid="flow-r15-matrix-list">
        ${matrix.entries.map(renderMatrixEntryRow).join("")}
      </ul>
      ${lineageHtml}
    </section>
  `;
}
