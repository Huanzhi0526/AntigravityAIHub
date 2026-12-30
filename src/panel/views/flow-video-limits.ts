import type { PanelViewState } from "../types.js";
import { escapeHtml } from "../utils.js";
import type { PlatformStatusSummary } from "../../shared/types.js";

/**
 * R16 (#64): 真实 gflow-cli 0.124.0 视频 5 维独立控费与分池诚实隔离卡片。
 * 仅挂载于 Flow 面板的「视频」模式（不改动图片模式，避免并行合并冲突）。
 */
export function renderFlowVideoLimitsCard(
  state: PanelViewState,
  plat: PlatformStatusSummary,
): string {
  const summary = plat.flowVideoContractSummary;
  const models = summary?.supportedModels ?? [
    "omni-1.2-flash",
    "omni-1.2",
    "veo-lite",
    "veo-lite-lp",
  ];
  const resolutions = summary?.supportedResolutions ?? ["360p", "720p"];
  const aspects = summary?.supportedAspects ?? ["9:16", "16:9"];
  const durations = summary?.supportedDurations ?? [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];
  const poolNote =
    summary?.poolIsolationDefaultNote ??
    "gflow credits user --json 仅返回总积分，不保证每日/月度/额外购买积分池拆分；若授权限定单一积分池且无法证明分池隔离，Hub 必须在提交前硬性停止（绝不回退开发者 API）。";

  const lastCheck =
    state.flowVideo5DimCheck ?? (!state.flowVideo5DimDirty ? summary?.lastCheckResult ?? null : null);
  const dirty = state.flowVideo5DimDirty;
  const isRestrictedPool = Boolean(state.flowVideoOnlyPool.trim());

  const checkResultHtml = lastCheck
    ? `
      <div class="notice ${lastCheck.ok && !dirty ? "notice-ok" : "notice-warn"}" role="status" data-testid="flow-video-5dim-result">
        <div class="row-nowrap">
          <strong>${
            dirty
              ? "参数已变化 · 必须重新核查 5 维上限"
              : lastCheck.ok
                ? "5 维独立上限核查通过"
                : `提交前已拦截 [${escapeHtml(lastCheck.guardCode ?? "BLOCKED")}]`
          }</strong>
          <span class="tag ${lastCheck.ok && !dirty ? "tag-ok" : "tag-danger"}">${
            dirty
              ? "已失效"
              : lastCheck.totalEstimatedCredits !== null
                ? `${lastCheck.totalEstimatedCredits} 积分`
                : "未知价"
          }</span>
        </div>
        <div class="sub-text" data-testid="flow-video-5dim-speckey">规格键：<code>${escapeHtml(lastCheck.specKey)}</code> · 指纹：<code>${escapeHtml(lastCheck.specFingerprint)}</code></div>
        <div class="sub-text">独立核算：单条 ${lastCheck.perClipCredits ?? "未知"} 积分 × ${lastCheck.count} = ${lastCheck.totalEstimatedCredits ?? "未知"} 积分 · CLI <code>--max-credits=${lastCheck.effectiveCliMaxCredits ?? "未下发"}</code></div>
        <div class="sub-text" data-testid="flow-video-pool-isolation-status">分池隔离：${escapeHtml(lastCheck.poolIsolationMessage)}</div>
        ${
          lastCheck.cliArgvPreview
            ? `<div class="sub-text" data-testid="flow-video-argv-preview">真实命令预览：<code>gflow ${escapeHtml(lastCheck.cliArgvPreview.join(" "))}</code></div>`
            : ""
        }
        ${
          !lastCheck.ok && lastCheck.reason
            ? `<div class="sub-text" style="color:var(--danger)">原因：${escapeHtml(lastCheck.reason)}</div>`
            : ""
        }
      </div>
    `
    : "";

  const dirtyWarningHtml = dirty
    ? `<div class="notice notice-warn" role="alert" data-testid="flow-video-recheck-warning">检测到视频规格参数发生变化，旧核查结果已强制失效；必须重新核查并点击「核查 5 维上限」确认后方可继续。</div>`
    : "";

  const poolWarningHtml = isRestrictedPool
    ? `<div class="notice notice-danger" role="alert" data-testid="flow-video-pool-restriction-alert">已限定单一积分池（${escapeHtml(
        state.flowVideoOnlyPool,
      )}）：gflow-cli 0.124.0 无法保证单池隔离，提交前将被硬性阻止（绝不假装 --max-credits 能隔离分池，绝不回退开发者 API）。</div>`
    : "";

  return `
    <section class="section-group" data-testid="flow-video-5dim-limits-card" data-patch-key="flow-video-5dim-limits-card">
      <div class="row-nowrap">
        <h3>5 维独立控费与真实命令契约（gflow 0.124.0）</h3>
        <span class="tag tag-ok">禁回退开发者 API</span>
      </div>
      <div class="sub-text" data-testid="flow-video-pool-honesty-note">${escapeHtml(poolNote)}</div>
      <div class="sub-text">支持枚举：模型（${escapeHtml(models.join(" / "))}）· 分辨率（${escapeHtml(
        resolutions.join(" / "),
      )}，1080p 仅放大）· 画幅（${escapeHtml(aspects.join(" / "))}）· 时长（${durations[0]}–${
        durations[durations.length - 1]
      }s）；严禁调用虚构 <code>video quote</code> / <code>--pool</code> / <code>--provider</code>。</div>
      <div data-patch-key="flow-t2v-dirty-slot">${dirtyWarningHtml}</div>
      <div data-patch-key="flow-t2v-pool-slot">${poolWarningHtml}</div>
      <div data-patch-key="flow-t2v-result-slot">${checkResultHtml}</div>
      <div class="composer-box" data-patch-key="flow-t2v-composer-box">
        <div class="composer-params">
          <select id="flow-t2v-model" aria-label="0.124.0 视频模型" data-testid="flow-t2v-model" data-flow-t2v-param="model">
            ${models
              .map(
                (m) =>
                  `<option value="${escapeHtml(m)}" ${state.flowVideoT2vModel === m ? "selected" : ""}>${escapeHtml(m)}</option>`,
              )
              .join("")}
          </select>
          <select id="flow-t2v-duration" aria-label="视频时长秒数" data-testid="flow-t2v-duration" data-flow-t2v-param="durationSeconds">
            ${durations
              .map(
                (d) =>
                  `<option value="${d}" ${state.flowVideoT2vDuration === String(d) ? "selected" : ""}>${d}s${d > 10 ? "（未知价）" : ""}</option>`,
              )
              .join("")}
          </select>
          <select id="flow-t2v-resolution" aria-label="视频分辨率" data-testid="flow-t2v-resolution" data-flow-t2v-param="resolution">
            ${resolutions
              .map(
                (r) =>
                  `<option value="${escapeHtml(r)}" ${state.flowVideoT2vResolution === r ? "selected" : ""}>${escapeHtml(r)}</option>`,
              )
              .join("")}
          </select>
          <select id="flow-t2v-aspect" aria-label="视频画幅" data-testid="flow-t2v-aspect" data-flow-t2v-param="aspect">
            ${aspects
              .map(
                (a) =>
                  `<option value="${escapeHtml(a)}" ${state.flowVideoT2vAspect === a ? "selected" : ""}>${escapeHtml(a)}</option>`,
              )
              .join("")}
          </select>
          <select id="flow-t2v-count" aria-label="视频数量" data-testid="flow-t2v-count" data-flow-t2v-param="count">
            ${[1, 2, 3, 4]
              .map(
                (n) =>
                  `<option value="${n}" ${state.flowVideoT2vCount === String(n) ? "selected" : ""}>${n} 条</option>`,
              )
              .join("")}
          </select>
          <select id="flow-t2v-only-pool" aria-label="单池限制" data-testid="flow-video-only-pool" data-flow-t2v-param="onlyPool">
            <option value="" ${state.flowVideoOnlyPool === "" ? "selected" : ""}>不限单池（总量 --max-credits）</option>
            <option value="daily_flow_credits" ${state.flowVideoOnlyPool === "daily_flow_credits" ? "selected" : ""}>仅限每日积分池（无法验证将阻断）</option>
            <option value="monthly_flow_credits" ${state.flowVideoOnlyPool === "monthly_flow_credits" ? "selected" : ""}>仅限月度积分池（无法验证将阻断）</option>
          </select>
        </div>
        <div class="flow-quote-input-row">
          <label class="field-label" for="flow-t2v-max-credits">独立视频积分上限（--max-credits）</label>
          <input
            id="flow-t2v-max-credits"
            class="field-input flow-credits-input"
            type="number"
            min="0"
            step="1"
            data-testid="flow-t2v-max-credits"
            data-flow-t2v-input="maxCredits"
            value="${escapeHtml(state.flowVideoT2vMaxCredits)}"
          />
        </div>
        <div class="action-row" style="justify-content:flex-end;flex-wrap:wrap;">
          <button
            type="button"
            class="btn-outline"
            id="btn-flow-video-check-5dim"
            data-testid="btn-flow-video-check-5dim"
            data-action="flow-video-check-5dim"
            ${state.busy || !state.canCallServerTools ? "disabled" : ""}
          >核查 5 维上限</button>
        </div>
      </div>
    </section>
  `;
}
