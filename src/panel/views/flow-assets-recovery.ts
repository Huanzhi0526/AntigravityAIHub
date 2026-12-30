import { escapeHtml } from "../utils.js";
import type {
  FlowAssetCatalogEntryR19,
  FlowReusableCharacterR19,
  PlatformStatusSummary,
} from "../../shared/types.js";

function renderAssetRow(asset: FlowAssetCatalogEntryR19): string {
  const kindLabel =
    asset.assetKind === "video"
      ? "视频"
      : asset.assetKind === "character"
        ? "角色"
        : "图片";

  const statusClass =
    asset.recoveryStatus === "saved_verified" ||
    asset.recoveryStatus === "redownload_recovered" ||
    asset.recoveryStatus === "preserved_existing"
      ? "tag tag-ok"
      : asset.recoveryStatus === "pending_reconcile" ||
          asset.recoveryStatus === "image_download_unsupported"
        ? "tag tag-warn"
        : "tag tag-danger";

  return `
    <li class="flat-item flat-item-subtle" data-testid="flow-r19-asset-${escapeHtml(asset.assetId)}" style="overflow-wrap:anywhere;">
      <div class="row-nowrap" style="gap:6px;flex-wrap:wrap;">
        <strong>${escapeHtml(asset.title || `${kindLabel}素材`)}</strong>
        <span class="inline-group" style="flex-wrap:wrap;">
          <span class="tag">${escapeHtml(kindLabel)}</span>
          <span class="${statusClass}">${escapeHtml(asset.recoveryStatusLabel)}</span>
        </span>
      </div>
      <div class="sub-text" data-testid="flow-r19-job-${escapeHtml(asset.assetId)}">任务编号：<code>${escapeHtml(asset.jobId)}</code></div>
      <div class="sub-text" data-testid="flow-r19-media-${escapeHtml(asset.assetId)}">远端媒体编号：${
        asset.mediaId ? `<code>${escapeHtml(asset.mediaId)}</code>` : "<span>尚未取得（待核对）</span>"
      }</div>
      ${
        asset.requestKey
          ? `<div class="sub-text">本机请求键：<code>${escapeHtml(asset.requestKey)}</code>（非远端去重凭据）</div>`
          : ""
      }
      ${
        asset.relativePath
          ? `<div class="sub-text">本地路径：${escapeHtml(asset.relativePath)}</div>`
          : ""
      }
    </li>
  `;
}

function renderCharacterRow(ch: FlowReusableCharacterR19): string {
  const tagsHtml =
    ch.tags.length > 0
      ? ch.tags.map((t) => `<span class="tag">${escapeHtml(t)}</span>`).join(" ")
      : "";
  return `
    <li class="flat-item flat-item-subtle" data-testid="flow-r19-char-${escapeHtml(ch.characterId)}" style="overflow-wrap:anywhere;">
      <div class="row-nowrap" style="gap:6px;flex-wrap:wrap;">
        <strong>${escapeHtml(ch.name)}</strong>
        <span class="inline-group" style="flex-wrap:wrap;">
          <span class="tag tag-ok">可复用角色</span>
          ${tagsHtml}
        </span>
      </div>
      ${ch.description ? `<div class="sub-text">${escapeHtml(ch.description)}</div>` : ""}
      <div class="sub-text">源任务编号：<code>${escapeHtml(ch.sourceJobId)}</code> · 源媒体编号：<code>${escapeHtml(ch.sourceMediaId)}</code></div>
    </li>
  `;
}

/**
 * R19 (#67): Flow 素材目录、可复用角色与零重生成补下载卡片。
 * 遵循日常界面文案规范：使用自然中文，不含任何工程占位标识。
 */
export function renderFlowAssetsRecoveryCard(plat: PlatformStatusSummary): string {
  const summary = plat.flowAssetsRecoverySummary;
  if (!summary) {
    return "";
  }

  const assets = summary.assets;
  const characters = summary.characters;
  const last = summary.lastRecoveryResult;

  const lastResultHtml = last
    ? `
      <div class="notice ${last.ok ? "notice-ok" : "notice-warn"}" role="status" data-testid="flow-r19-last-recovery" style="overflow-wrap:anywhere;">
        <div class="row-nowrap" style="gap:6px;flex-wrap:wrap;">
          <strong>${escapeHtml(last.statusLabel)}</strong>
          <span class="tag ${last.ok ? "tag-ok" : "tag-warn"}">重新生成次数 ${last.regenerateCalls}</span>
        </div>
        <div class="sub-text">${escapeHtml(last.reason)}</div>
        ${
          last.commandsExecuted.length > 0
            ? `<div class="sub-text">已执行命令：<code>${escapeHtml(last.commandsExecuted.join(" ; "))}</code></div>`
            : ""
        }
        ${
          last.preservedExistingFile
            ? `<div class="sub-text">已完整保留既有完好原件，未发生覆盖。</div>`
            : ""
        }
      </div>
    `
    : "";

  const assetsListHtml =
    assets.length > 0
      ? `<ul class="flat-list" data-testid="flow-r19-assets-list">${assets.slice(0, 8).map(renderAssetRow).join("")}</ul>`
      : `<div class="sub-text" data-testid="flow-r19-assets-empty">当前账号暂未持久化图片或视频素材记录；生成或同步后将在此按任务编号与远端媒体编号统一追踪。</div>`;

  const charsListHtml =
    characters.length > 0
      ? `
        <div style="margin-top:8px;">
          <div class="sub-text"><strong>可复用角色（${characters.length}）</strong></div>
          <ul class="flat-list" data-testid="flow-r19-chars-list">${characters.slice(0, 6).map(renderCharacterRow).join("")}</ul>
        </div>
      `
      : "";

  return `
    <section class="section-group" data-testid="flow-assets-recovery-card" data-patch-key="flow-assets-recovery-card" style="overflow-wrap:anywhere;">
      <div class="row-nowrap" style="gap:6px;flex-wrap:wrap;">
        <h3>素材与补下载</h3>
        <span class="inline-group" style="flex-wrap:wrap;">
          <span class="tag tag-ok" data-testid="flow-r19-zero-regen-badge">零重生成补取</span>
          <span class="tag" data-testid="flow-r19-account-scope-badge">账号隔离</span>
        </span>
      </div>
      <div class="sub-text" data-testid="flow-r19-account-summary">当前账号范围：图片 ${summary.totalImages} · 视频 ${summary.totalVideos} · 可复用角色 ${summary.totalCharacters} · 待核对 ${summary.pendingReconcileCount}（已保存 ${summary.savedCount}）</div>
      <div class="notice" data-testid="flow-r19-honesty-notices" style="overflow-wrap:anywhere;">
        <div class="sub-text" data-testid="flow-r19-request-key-notice"><strong>本机请求键非远端去重凭据：</strong>无远端媒体编号且提交结果不明时保持待核对，严禁重跑整批。</div>
        <div class="sub-text" data-testid="flow-r19-image-dl-notice"><strong>视频与图片差异说明：</strong>视频补下载使用真实 data download（先写临时文件并校验格式与摘要）；gflow-cli ${escapeHtml(summary.cliContractVersion)} 的 data download 不支持图片，图片缺失时仅核对远端状态或读取本地归档。</div>
      </div>
      ${lastResultHtml}
      ${assetsListHtml}
      ${charsListHtml}
    </section>
  `;
}
