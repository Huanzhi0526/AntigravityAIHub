import { escapeHtml, formatBytes } from "../utils.js";
import type {
  AiStudioMusicMemberStatusView,
  AiStudioMusicModelUsageView,
  AiStudioMusicVersionView,
  HubSnapshot,
} from "../../shared/types.js";

// ============================================================
// R26 (#74) AI Studio 原创音乐（Lyria）会员通道面板卡片
// Browser-safe renderer (ZERO node:* imports, all type="button")
// 日常可见文案使用自然中文，不在可见正文渲染字面量工程标识 NOT_RUN。
// ============================================================

function formatDurationLabel(durationMs: number): string {
  const sec = Math.max(0, durationMs) / 1000;
  return sec >= 10 ? `${sec.toFixed(1)} 秒` : `${sec.toFixed(2)} 秒`;
}

function renderUsageRow(item: AiStudioMusicModelUsageView): string {
  return `
    <li class="flat-item flat-item-subtle music-member-wrap" data-testid="music-usage-item">
      <div class="row-nowrap music-member-row">
        <strong>${escapeHtml(item.modelId)}</strong>
        <span class="tag">${escapeHtml(item.dateKey)}</span>
      </div>
      <div class="sub-text">
        原创 ${item.generateCount} 次 · 变体 ${item.variationCount} 次 · 合计 ${formatDurationLabel(item.totalDurationMs)}
      </div>
    </li>
  `;
}

function renderVersionRow(version: AiStudioMusicVersionView): string {
  const lineageText = version.parentVersionId
    ? `变体 ${version.versionLabel}（源自 ${version.parentVersionId}）`
    : `原件 ${version.versionLabel}`;
  const previewSrc = version.audioPath ? `file://${encodeURI(version.audioPath.replace(/\\/g, "/"))}` : "";

  return `
    <li class="flat-item flat-item-subtle music-member-wrap" data-testid="music-version-item-${escapeHtml(version.versionId)}">
      <div class="row-nowrap music-member-row">
        <strong>${escapeHtml(lineageText)}</strong>
        <span class="tag tag-ok">非静音真实音频</span>
      </div>
      <div class="sub-text">
        风格：${escapeHtml(version.style.genre || "未填")} · 情绪：${escapeHtml(version.style.mood || "未填")} · 模型：${escapeHtml(version.modelId)}
      </div>
      <div class="sub-text">
        ${escapeHtml(version.format.toUpperCase())} · ${escapeHtml(formatDurationLabel(version.durationMs))} · ${formatBytes(version.sizeBytes)} · 来源：AI Studio 网页 · 人工试听：尚未试听
      </div>
      <div class="sub-text">
        校验摘要：${escapeHtml(version.sha256.slice(0, 12))} · 原任务：${escapeHtml(version.jobId)}
      </div>
      ${
        previewSrc
          ? `<div class="music-audio-preview"><audio class="music-audio-player" controls preload="none" src="${escapeHtml(previewSrc)}" aria-label="试听 ${escapeHtml(version.versionLabel)}"></audio></div>`
          : ""
      }
    </li>
  `;
}

export function renderAiStudioMusicMemberSection(snapshot: HubSnapshot): string {
  const status: AiStudioMusicMemberStatusView | undefined = snapshot.aistudioMusicMemberStatus;
  const eligibilityStatus = status?.eligibilityStatus ?? "r04_blocked";
  const eligibilityLabel = status?.eligibilityLabel ?? "暂未开放（需先完成接入准入核验）";
  const productionUnlocked = Boolean(status?.productionUnlocked);
  const versions = status?.recentVersions ?? [];
  const usage = status?.modelUsage ?? [];
  const drafts = status?.recentDrafts ?? [];
  const retainedCount = drafts.filter((d) => d.status === "retained_on_block" || d.status === "reconciling").length;

  const badgeClass = productionUnlocked && eligibilityStatus === "eligible" ? "tag tag-ok" : "tag tag-warn";

  return `
    <section
      class="card-section music-member-card"
      data-patch-key="aistudio-music-member-card"
      data-testid="music-member-gate-card"
      data-production-unlocked="${productionUnlocked ? "true" : "false"}"
      data-eligibility-status="${escapeHtml(eligibilityStatus)}"
    >
      <div class="row-nowrap music-member-row">
        <h3>会员音乐资格与版本记录</h3>
        <span class="${badgeClass}" data-testid="music-member-eligibility-badge">${escapeHtml(eligibilityLabel)}</span>
      </div>

      <div class="sub-text music-member-wrap">
        支持<strong>原创生成</strong>与<strong>基于原件的变体创作</strong>（按风格、曲风、情绪与描述执行）。仅接受经容器头、有效时长与非静音核验的真实 WAV / MP3 / OGG 音频，严禁用空白占位音频充当生成结果。
      </div>

      <div class="music-member-badges" data-testid="music-member-policy-badges">
        <span class="tag">默认模型：${escapeHtml(status?.defaultModelId ?? "lyria-realtime-exp")}</span>
        <span class="tag">拒绝空白占位音频</span>
        <span class="tag">不切换付费接口</span>
        <span class="tag">在线实测：暂未实测</span>
        <span class="tag">人工试听：尚未试听</span>
      </div>

      ${
        !productionUnlocked
          ? `<div class="notice notice-warn music-member-wrap" role="status" data-testid="music-member-blocked-notice">
              <strong>当前暂未开放线上自动创作：</strong>需先完成 AI Studio 会员接入准入核验与当前账号/地区音乐模型资格确认。额度不足、模型或地区不可用以及要求付费项目时，将留在原任务中保留草稿，不会私自切换其他渠道或开发者接口。
            </div>`
          : ""
      }

      ${
        retainedCount > 0
          ? `<div class="sub-text music-member-wrap" data-testid="music-member-retained-drafts">已为原任务保留 ${retainedCount} 份待继续或待核对草稿（提交后结果不明时仅按原会话查对，不会盲目重投）。</div>`
          : ""
      }

      <div class="music-member-subsection" data-testid="music-member-usage">
        <div class="sub-text"><strong>模型独立用量（${usage.length}）</strong></div>
        ${
          usage.length > 0
            ? `<ul class="flat-list">${usage.map(renderUsageRow).join("")}</ul>`
            : `<p class="sub-text">暂无已保存的真实原创音乐用量记录。</p>`
        }
      </div>

      <div class="music-member-subsection" data-testid="music-member-lineage">
        <div class="sub-text"><strong>版本血缘与试听（${versions.length}）</strong></div>
        ${
          versions.length > 0
            ? `<ul class="flat-list">${versions.map(renderVersionRow).join("")}</ul>`
            : `<p class="sub-text">暂无已校验的真实音乐版本。完成原创生成或变体创作后，将在此记录原件与变体关系并提供试听。</p>`
        }
      </div>
    </section>
  `;
}
