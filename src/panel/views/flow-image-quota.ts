import { escapeHtml } from "../utils.js";
import type {
  FlowImageModelQuotaSnapshot,
  HubSnapshot,
  PlatformStatusSummary,
} from "../../shared/types.js";

function renderModelQuotaRow(m: FlowImageModelQuotaSnapshot): string {
  const poolBadge =
    m.poolMembership === "shared"
      ? `<span class="tag tag-warn" data-testid="flow-quota-pool-badge-${escapeHtml(m.modelId)}">共享池</span>`
      : `<span class="tag" data-testid="flow-quota-pool-badge-${escapeHtml(m.modelId)}">独立池</span>`;

  const statusBadge = m.exhausted
    ? `<span class="tag tag-danger" data-testid="flow-quota-status-${escapeHtml(m.modelId)}">已耗尽 · 保留队列</span>`
    : !m.supportedInGflow0124
      ? `<span class="tag tag-warn" data-testid="flow-quota-status-${escapeHtml(m.modelId)}">0.124.0 未列出</span>`
      : `<span class="tag tag-ok" data-testid="flow-quota-status-${escapeHtml(m.modelId)}">零积分路径</span>`;

  const serverRemainingText =
    m.serverRemainingStatus === "reported" && m.serverConfirmedRemaining !== null
      ? `${m.serverConfirmedRemaining} 张（服务端已确认）`
      : "未知（服务端未上报跨设备余量）";

  const resetText = m.windowResetsAt
    ? `${m.windowResetsAt}（首次使用后 24h 滚动重置，非本地午夜）`
    : "尚未开启本机 24 小时滚动窗口";

  return `
    <li class="flat-item flat-item-subtle" data-testid="flow-quota-model-${escapeHtml(m.modelId)}">
      <div class="row-nowrap" style="gap:6px;flex-wrap:wrap;">
        <strong>${escapeHtml(m.label)}</strong>
        <span class="inline-group" style="flex-wrap:wrap;">${poolBadge}${statusBadge}</span>
      </div>
      <div class="key-val-row">
        <span class="key">共享池归属</span>
        <span class="val" data-testid="flow-quota-pool-name-${escapeHtml(m.modelId)}">${escapeHtml(m.sharedPoolLabel)}</span>
      </div>
      <div class="key-val-row">
        <span class="key">官方上限参考</span>
        <span class="val" data-testid="flow-quota-cap-ref-${escapeHtml(m.modelId)}">${escapeHtml(m.officialCapReference.label)}</span>
      </div>
      <div class="key-val-row">
        <span class="key">本机 24h 记录</span>
        <span class="val" data-testid="flow-quota-local-count-${escapeHtml(m.modelId)}">${m.local24hRecordedCount} 张</span>
      </div>
      <div class="key-val-row">
        <span class="key">滚动重置依据</span>
        <span class="val" data-testid="flow-quota-reset-${escapeHtml(m.modelId)}">${escapeHtml(resetText)}</span>
      </div>
      <div class="key-val-row">
        <span class="key">服务端确认余量</span>
        <span class="val" data-testid="flow-quota-server-rem-${escapeHtml(m.modelId)}">${escapeHtml(serverRemainingText)}</span>
      </div>
      ${
        m.exhausted && m.exhaustedReason
          ? `<div class="sub-text" style="color:var(--danger)">原因：${escapeHtml(m.exhaustedReason)}</div>`
          : ""
      }
    </li>
  `;
}

/**
 * R14 (#62): Flow 图片官方零积分按模型每日滚动限次卡片（仅在「图片」模式下挂载，不触碰视频模式）。
 * 清晰区分：
 * 1) 共享池归属（独立池 vs 共享池）
 * 2) 官方上限参考（明确非个人剩余）
 * 3) 本机 24 小时记录与首次使用后 24 小时滚动重置（绝不按本地午夜推断）
 * 4) 服务端确认余量（未上报时如实标未知）
 * 以及耗尽保留队列提示（绝不私自换模型或切换 Gemini API）。
 */
export function renderFlowImageQuotaCard(
  _snapshot: HubSnapshot,
  plat: PlatformStatusSummary,
): string {
  const quota = plat.flowImageQuota;
  if (!quota) {
    return "";
  }

  const exhaustedModels = quota.models.filter((m) => m.exhausted);
  const independentAlternatives =
    exhaustedModels.length > 0
      ? quota.models.filter(
          (m) =>
            m.supportedInGflow0124 &&
            !m.exhausted &&
            exhaustedModels.every((ex) => ex.sharedPoolId !== m.sharedPoolId),
        )
      : [];

  const exhaustionBanner =
    exhaustedModels.length > 0 || quota.retainedQueueCount > 0
      ? `
        <div class="notice notice-warn" role="status" data-testid="flow-quota-exhaustion-banner">
          <strong>待生队列已保留（${quota.retainedQueueCount} 项）· 绝不私自换模型或切 Gemini API</strong>
          <div class="sub-text">${escapeHtml(quota.noExtraPurchaseNote)}</div>
          ${
            independentAlternatives.length > 0
              ? `<div class="sub-text" data-testid="flow-quota-alt-models">可由本人手动查看并改选的独立额度模型：${escapeHtml(
                  independentAlternatives.map((m) => m.label).join("、"),
                )}</div>`
              : ""
          }
        </div>
      `
      : "";

  return `
    <section class="section-group" data-testid="flow-image-quota-card" data-patch-key="flow-image-quota-card">
      <div class="row-nowrap" style="gap:6px;flex-wrap:wrap;">
        <h3>图片零积分与模型限次</h3>
        <span class="inline-group" style="flex-wrap:wrap;">
          <span class="tag tag-ok" data-testid="flow-zero-credit-badge">官方当前 0 积分</span>
          <span class="tag" data-testid="flow-no-video-quote-badge">无需视频报价/积分池</span>
        </span>
      </div>
      <div class="sub-text" data-testid="flow-quota-reset-rule">${escapeHtml(quota.resetRuleSummary)}</div>
      <div class="sub-text" data-testid="flow-quota-contract-note">执行契约：gflow-cli v${escapeHtml(quota.contractVersion)}（image t2i / image i2i · 位置提示词 · --out 目录 · 零 --max-credits / --pool / --item-index / --idempotency-key）。</div>
      ${exhaustionBanner}
      <ul class="flat-list" data-testid="flow-quota-model-list">
        ${quota.models.map(renderModelQuotaRow).join("")}
      </ul>
    </section>
  `;
}
