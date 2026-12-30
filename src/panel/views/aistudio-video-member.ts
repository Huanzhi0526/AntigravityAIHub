import type {
  AiStudioVideoAvailabilityStatus,
  AiStudioVideoDualStatus,
  AiStudioVideoExecutionState,
} from "../../shared/types.js";
import { escapeHtml } from "../utils.js";

// ============================================================
// R27 (#75): AI Studio 视频理解与创作双能力独立状态卡片（右栏）
// Browser-safe renderer:
// - ZERO node:* imports
// - 日常可见正文全部使用自然中文（严禁渲染工程字面量 NOT_RUN！）
// - 严分「视频理解」与「视频创作」，明确声明严禁借道 Flow / 付费 API
// ============================================================

function availabilityLabelZh(status: AiStudioVideoAvailabilityStatus): string {
  if (status === "verified_isolated") return "隔离通道已就绪";
  if (status === "paused_gate") return "门禁暂停";
  if (status === "unavailable") return "当前不可用";
  return "暂不可用（等待合规放行）";
}

function availabilityTagClass(status: AiStudioVideoAvailabilityStatus): string {
  if (status === "verified_isolated") return "tag tag-ok";
  if (status === "paused_gate") return "tag tag-warn";
  return "tag tag-danger";
}

function runStateLabelZh(state: AiStudioVideoExecutionState): string {
  switch (state) {
    case "r04_blocked":
      return "等待合规放行";
    case "not_run":
      return "尚未执行";
    case "disclosure_pending":
      return "待确认上传披露";
    case "cancelled_zero_upload":
      return "已取消（零上传）";
    case "outcome_unknown":
      return "结果待核对（禁重投）";
    case "completed_verified":
      return "已完成并校验";
    case "failed_verified":
      return "校验未通过";
    case "reconciled_completed":
      return "对账已取回";
    case "reconciled_not_submitted":
      return "核对确认未提交";
  }
}

export function renderAiStudioVideoMemberCards(
  dualStatus: AiStudioVideoDualStatus | undefined,
): string {
  if (!dualStatus) {
    return `
      <section
        class="card-section"
        data-patch-key="aistudio-video-member-dual"
        data-testid="aistudio-video-member-dual"
        data-flow-blocked="true"
        data-understanding-substitutes-creation="false"
      >
        <div class="notice notice-warn" role="status" data-testid="aistudio-video-isolation-banner">
          <strong>双能力独立与渠道隔离：</strong>
          视频理解与视频创作分别核验、分别报告结果；理解通过不代表创作可用，且严禁借道 Flow 视频渠道、Flow 积分或开发者付费接口。
        </div>
        <div class="exp-entry-list">
          <article class="exp-card" data-testid="aistudio-video-understanding-card" data-availability="r04_blocked">
            <div class="row-nowrap exp-card-head">
              <strong class="exp-card-title">视频理解（已有视频）</strong>
              <span class="tag tag-danger" data-testid="aistudio-video-understanding-badge">暂不可用（等待合规放行）</span>
            </div>
            <div class="sub-text">校验 MP4/WebM 容器、时长与摘要；上传前披露且拒绝即零上传；分镜时间点严格限定在源视频时长内。</div>
            <div class="sub-text"><strong>当前状态：</strong>等待会员连接合规门禁同步（尚未在线执行）。</div>
          </article>
          <article class="exp-card" data-testid="aistudio-video-creation-card" data-availability="r04_blocked">
            <div class="row-nowrap exp-card-head">
              <strong class="exp-card-title">视频创作（会员新成片）</strong>
              <span class="tag tag-danger" data-testid="aistudio-video-creation-badge">暂不可用（等待合规放行）</span>
            </div>
            <div class="sub-text">独立核实 AI Studio 会员端新视频创作资格、非付费状态与用量；严禁借道 Flow Veo 或开发者付费接口。</div>
            <div class="sub-text"><strong>当前状态：</strong>等待会员连接合规门禁同步（尚未在线执行）。</div>
          </article>
        </div>
      </section>
    `;
  }

  const u = dualStatus.understanding;
  const c = dualStatus.creation;

  return `
    <section
      class="card-section"
      data-patch-key="aistudio-video-member-dual"
      data-testid="aistudio-video-member-dual"
      data-r04-verdict="${escapeHtml(dualStatus.r04Verdict)}"
      data-production-unlocked="${dualStatus.productionUnlocked ? "true" : "false"}"
      data-flow-blocked="${dualStatus.flowCrossChannelBlocked ? "true" : "false"}"
      data-flow-cross-charge="${dualStatus.flowCrossChargeCount}"
      data-paid-fallback="${dualStatus.paidApiFallbackCount}"
      data-understanding-substitutes-creation="false"
    >
      <div class="notice notice-warn" role="status" data-testid="aistudio-video-isolation-banner">
        <strong>双能力独立与渠道排他：</strong>
        视频理解与视频创作必须分别核验通过——理解通过绝不替代创作可用。
        严禁借道 Flow 视频渠道/积分或开发者付费接口（跨渠道扣量：${dualStatus.flowCrossChargeCount} · 付费回退：${dualStatus.paidApiFallbackCount}）。
      </div>

      <div class="exp-entry-list">
        <article
          class="exp-card"
          data-testid="aistudio-video-understanding-card"
          data-capability-id="understand_video"
          data-availability="${escapeHtml(u.availabilityStatus)}"
          data-production-unlocked="${u.productionUnlocked ? "true" : "false"}"
        >
          <div class="row-nowrap exp-card-head">
            <strong class="exp-card-title">视频理解（已有视频 · 分镜与时间点）</strong>
            <span class="${availabilityTagClass(u.availabilityStatus)}" data-testid="aistudio-video-understanding-badge">${escapeHtml(availabilityLabelZh(u.availabilityStatus))}</span>
          </div>
          <div class="sub-text">校验授权路径与 MP4/WebM 容器、时长和文件摘要；上传前披露且拒绝即零上传；分镜时间点严格限定在源视频总时长范围内。</div>
          <div class="exp-meta-grid">
            <div><strong>执行状态：</strong>${escapeHtml(runStateLabelZh(u.lastRunState))}</div>
            <div><strong>在线实测：</strong>尚未在真实线上环境执行</div>
            <div><strong>渠道锁定：</strong>仅限 AI Studio 会员网页端</div>
            <div><strong>累计上传次数：</strong>${u.uploadCount} 次</div>
            <div><strong>分镜核验：</strong>有效 ${u.verifiedShotCount} 个 · 越界或未知 ${u.unknownShotCount} 个</div>
            ${u.lastSourceSha256 ? `<div><strong>来源摘要：</strong>${escapeHtml(u.lastSourceSha256.slice(0, 12))}</div>` : ""}
          </div>
          ${u.blockedReason ? `<div class="sub-text" data-testid="aistudio-video-understanding-reason"><strong>受限说明：</strong>${escapeHtml(u.blockedReason)}</div>` : ""}
        </article>

        <article
          class="exp-card"
          data-testid="aistudio-video-creation-card"
          data-capability-id="create_video"
          data-availability="${escapeHtml(c.availabilityStatus)}"
          data-production-unlocked="${c.productionUnlocked ? "true" : "false"}"
          data-flow-cross-charge="${c.flowCrossChargeCount}"
        >
          <div class="row-nowrap exp-card-head">
            <strong class="exp-card-title">视频创作（会员新成片 · 严禁借道 Flow）</strong>
            <span class="${availabilityTagClass(c.availabilityStatus)}" data-testid="aistudio-video-creation-badge">${escapeHtml(availabilityLabelZh(c.availabilityStatus))}</span>
          </div>
          <div class="sub-text">独立核实 AI Studio 会员端新视频创作资格、非付费状态与用量；结果不明仅查原会话对账，严禁盲目重投。</div>
          <div class="exp-meta-grid">
            <div><strong>执行状态：</strong>${escapeHtml(runStateLabelZh(c.lastRunState))}</div>
            <div><strong>在线实测：</strong>尚未在真实线上环境执行</div>
            <div><strong>独立资格 / 非付费：</strong>${c.billingEligible ? "已核实具备资格" : "尚未核实"} / ${c.nonPaidConfirmed ? "已确认非付费" : "尚未确认"}</div>
            <div><strong>用量说明：</strong>${escapeHtml(c.quotaSummary)}</div>
            <div><strong>待核对请求：</strong>${c.pendingOutcomeUnknownCount} 项（仅查原会话，禁重投）</div>
            <div><strong>渠道排他：</strong>零 Flow 借道 · 零 Flow 扣量 · 零付费回退</div>
            ${c.lastResolution ? `<div><strong>最近成片规格：</strong>${escapeHtml(c.lastResolution)}${c.lastDurationMs ? ` · ${c.lastDurationMs}ms` : ""}</div>` : ""}
          </div>
          ${c.blockedReason ? `<div class="sub-text" data-testid="aistudio-video-creation-reason"><strong>受限说明：</strong>${escapeHtml(c.blockedReason)}</div>` : ""}
        </article>
      </div>
    </section>
  `;
}
