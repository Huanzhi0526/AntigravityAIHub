import { renderIcon } from "../icons.js";
import type { PanelViewState } from "../types.js";
import {
  escapeHtml,
  formatShortTime,
  getPlatformSummary,
  safeRenderPlatformSection,
} from "../utils.js";
import type {
  HubSnapshot,
  PlatformMetric,
  PlatformRuntimeSummary,
} from "../../shared/types.js";
import { METRIC_SOURCE_LABELS } from "../../shared/types.js";

function splitMetricValue(metric: PlatformMetric | undefined): {
  numText: string;
  unitText: string;
  sourceLabel: string;
  isStale: boolean;
} {
  if (!metric || metric.value === null) {
    return {
      numText: metric?.displayValue ?? "未知",
      unitText: "",
      sourceLabel: metric ? METRIC_SOURCE_LABELS[metric.source] : "未核实",
      isStale: metric?.freshness === "stale",
    };
  }
  const unitText = metric.unit ? metric.unit : "";
  const raw = metric.displayValue.trim();
  const numText =
    unitText && raw.endsWith(unitText) ? raw.slice(0, raw.length - unitText.length).trim() : raw;
  return {
    numText,
    unitText,
    sourceLabel: METRIC_SOURCE_LABELS[metric.source],
    isStale: metric.freshness === "stale",
  };
}

function renderColabRuntimeItem(
  state: PanelViewState,
  rt: PlatformRuntimeSummary,
): string {
  const dotClass =
    rt.ownership === "hub_owned"
      ? "status-dot status-dot-ok"
      : rt.ownership === "ownership_unknown"
        ? "status-dot status-dot-warn"
        : "status-dot";
  const ownerTagClass =
    rt.ownership === "hub_owned"
      ? "tag tag-ok"
      : rt.ownership === "ownership_unknown"
        ? "tag tag-warn"
        : "tag";

  return `
    <li class="flat-item" data-testid="runtime-item-${escapeHtml(rt.id)}" data-ownership="${escapeHtml(rt.ownership)}">
      <div class="row-nowrap">
        <span class="inline-group">${renderIcon("gpu")}<strong>${escapeHtml(rt.hardware)}</strong><span class="${dotClass}" aria-hidden="true"></span></span>
        <span class="${ownerTagClass}">${escapeHtml(rt.ownershipLabel)}</span>
      </div>
      <div class="sub-text">${escapeHtml(rt.sessionName)} · ${escapeHtml(rt.status)}</div>
      <div class="sub-text">${escapeHtml(rt.ownershipReason)}</div>
      ${rt.lastExecution ? `<div class="sub-text">最近执行：${escapeHtml(rt.lastExecution)}</div>` : ""}
      ${
        state.canCallServerTools && rt.stopAllowed
          ? `<div class="action-row"><button type="button" class="btn-link" data-action="open-utility-view" data-tab="tasks">前往任务中心管理实例</button></div>`
          : ""
      }
    </li>
  `;
}

export function renderColabView(state: PanelViewState, snapshot: HubSnapshot): string {
  const body = safeRenderPlatformSection("colab", "Colab", () => {
    const plat = getPlatformSummary(snapshot, "colab");
    if (!plat) {
      return `
        <div class="notice notice-warn" role="status">
          暂未获取到 Colab 状态，请点击右上角刷新重试。
        </div>
      `;
    }

    const balanceMetric = plat.metrics.find(
      (m) => m.key === "compute_units" || m.key === "cu_balance" || m.key === "balance",
    ) ?? plat.metrics[0];
    const burnMetric = plat.metrics.find(
      (m) => m.key === "burn_rate" || m.key === "cu_burn_rate",
    ) ?? plat.metrics[1];

    const bal = splitMetricValue(balanceMetric);
    const burn = splitMetricValue(burnMetric);

    const sampledMeta = plat.sampledAt
      ? `上次更新 ${formatShortTime(plat.sampledAt)}`
      : "尚未采样";
    const staleBadgeHtml =
      plat.freshness === "stale"
        ? `<span class="tag tag-warn" data-testid="stale-badge-colab">陈旧数据</span>`
        : "";
    const guardBadgeHtml =
      plat.guardState && plat.guardState !== "normal"
        ? `<span class="tag tag-warn" data-testid="guard-badge-colab">${escapeHtml(plat.guardState)}</span>`
        : "";

    const releaseAlerts = plat.colabReleasePendingAlerts ?? [];
    const releaseBanner =
      releaseAlerts.length > 0
        ? `
          <div class="priority-card priority-card-danger" role="alert" data-testid="colab-release-pending-alert">
            <div class="priority-title">尚未确认停机，可能仍在计费</div>
            <p class="sub-text">${escapeHtml(releaseAlerts[0]!.sessionName)}${
              releaseAlerts[0]!.endpoint ? ` · ${escapeHtml(releaseAlerts[0]!.endpoint)}` : ""
            } — ${escapeHtml(releaseAlerts[0]!.message)}</p>
            <div class="action-row">
              ${
                state.canOpenLinks
                  ? `<button type="button" class="btn-danger" data-action="open-link" data-url="${escapeHtml(
                      releaseAlerts[0]!.officialManageUrl,
                    )}" data-testid="btn-colab-card-release-manage">前往 Colab 管理页核对</button>`
                  : ""
              }
              <button type="button" class="btn-outline" data-action="refresh" ${state.busy ? "disabled" : ""}>重新刷新</button>
            </div>
          </div>
        `
        : "";

    const errorBanner =
      plat.error && releaseAlerts.length === 0
        ? `
          <div class="notice notice-danger" role="alert" data-testid="platform-error-colab">
            <strong>连接提示 [${escapeHtml(plat.error.code)}]：</strong>${escapeHtml(plat.error.message)}
            <div class="sub-text">下一步：${escapeHtml(plat.error.nextAction)}</div>
          </div>
        `
        : "";

    const runtimes = plat.runtimes ?? [];
    const runtimeSection =
      plat.runtimeListStatus === "unknown"
        ? `<p class="sub-text" data-testid="runtimes-colab">活动实例列表暂不可知，未核实前不执行停机。</p>`
        : runtimes.length > 0
          ? `<ul class="flat-list" data-testid="runtimes-colab">${runtimes
              .map((rt) => renderColabRuntimeItem(state, rt))
              .join("")}</ul>`
          : `<p class="sub-text" data-testid="runtimes-colab">没有运行中的实例。</p>`;

    const shortJob = plat.colabRecentShortJob;
    const shortJobHtml = shortJob
      ? `
        <details class="flat-details" data-patch-key="colab-short-job" data-testid="colab-card-short-job" open>
          <summary>${renderIcon("clock")}<span>最近短任务：${escapeHtml(shortJob.sessionName)}（${escapeHtml(shortJob.hardware)}）</span></summary>
          <div class="flat-item flat-item-subtle">
            <div class="sub-text">预留 CU：${escapeHtml(shortJob.reservedCuDisplay)}${shortJob.settledCuDisplay ? ` · 结算 CU：${escapeHtml(shortJob.settledCuDisplay)}` : ""} · 脚本执行 ${shortJob.execCount} 次</div>
            ${shortJob.phases.length > 0 ? `<div class="inline-group">${shortJob.phases.map((p) => `<span class="tag" data-phase="${escapeHtml(p.phase)}" data-phase-status="${escapeHtml(p.status)}">${escapeHtml(p.phaseLabel)}</span>`).join("")}</div>` : ""}
            ${shortJob.releaseEvidence ? `<div class="sub-text">${shortJob.releaseEvidence.verified ? "已核实释放 · " : ""}${escapeHtml(shortJob.releaseEvidence.summary)}</div>` : ""}
          </div>
        </details>
      `
      : "";

    const longJob = plat.colabActiveLongJob;
    const longJobHtml = longJob
      ? `
        <section class="card-section" data-patch-key="colab-long-job" data-testid="colab-card-long-job" data-supervision-state="${escapeHtml(longJob.supervisionState)}">
          <div class="row-nowrap">
            <h3>长任务运行中</h3>
            <span class="tag tag-ok">${Math.round(longJob.progressPercent)}%</span>
          </div>
          <div class="progress-track"><div class="progress-fill" style="width:${Math.max(0, Math.min(100, longJob.progressPercent))}%"></div></div>
          <div class="sub-text">${escapeHtml(longJob.sessionName)} · ${escapeHtml(longJob.templateLabel)} · ${escapeHtml(longJob.currentStage)} · 已用 ${escapeHtml(longJob.elapsedDisplay)}</div>
          ${
            longJob.trainingReportKind
              ? `<div class="sub-text" data-testid="colab-card-long-job-report-kind" data-report-kind="${escapeHtml(longJob.trainingReportKind)}"><span class="tag tag-ok">${escapeHtml(longJob.trainingReportKindLabel ?? longJob.trainingReportKind)}</span>${
                  longJob.trainingReportDisclaimer
                    ? ` ${escapeHtml(longJob.trainingReportDisclaimer)}`
                    : ""
                }</div>`
              : ""
          }
          ${longJob.latestCheckpoint ? `<div class="sub-text">最近已保存检查点：${escapeHtml(longJob.latestCheckpoint.fileName)} · SHA-256 ${escapeHtml(longJob.latestCheckpoint.shortSha256)} · ${longJob.latestCheckpoint.digestMatched ? "摘要一致" : "摘要异常"}</div>` : ""}
          <div class="sub-text">硬停止时限 (stopDeadline)：${escapeHtml(longJob.stopDeadlineAt)} · 最新日志摘要：${escapeHtml(longJob.latestLogSummary || "暂无")}</div>
          ${
            longJob.pausePreservesSupervisionNote || longJob.clockJumpDetected || longJob.heartbeatMissedCount > 0
              ? `<div class="notice notice-warn" data-testid="colab-card-long-job-fault-notes">${escapeHtml(
                  longJob.pausePreservesSupervisionNote ?? "已检测到监督心跳或时钟异常，正在保守回收核验。",
                )}</div>`
              : ""
          }
          <button type="button" class="btn-outline" data-action="open-utility-view" data-tab="tasks">查看进度与日志</button>
        </section>
      `
      : "";

    const unconfiguredGuide =
      plat.connectionStatus === "unconfigured"
        ? `
          <div class="notice" data-testid="colab-setup-notice">
            <div class="priority-title">Colab 尚未连接</div>
            <p class="sub-text">${escapeHtml(plat.nextStep)}</p>
            ${
              state.canOpenLinks
                ? `<div class="action-row"><button type="button" class="btn-outline" data-action="open-link" data-url="${escapeHtml(plat.officialUrl)}">打开 Colab 官网</button></div>`
                : ""
            }
          </div>
        `
        : "";

    const calibrationNote =
      plat.colabCalibration
        ? `
          <details class="flat-details" data-patch-key="colab-calibration" data-testid="colab-calibration-entry">
            <summary><span>数据来源与运行说明</span><span class="tag" data-testid="colab-win-verify-badge">${escapeHtml(plat.colabCalibration.statusLabel)}</span></summary>
            <div class="flat-item flat-item-subtle">
              ${plat.sampledAt ? `<div class="sub-text">采样时间：${escapeHtml(plat.sampledAt)}</div>` : ""}
              ${plat.balanceDisclosure ? `<div class="sub-text">${escapeHtml(plat.balanceDisclosure)}</div>` : ""}
              ${plat.capabilityDisclaimer ? `<div class="sub-text">${escapeHtml(plat.capabilityDisclaimer)}</div>` : ""}
              <div class="sub-text">${escapeHtml(plat.colabCalibration.guidance)}</div>
            </div>
          </details>
        `
        : plat.sampledAt || plat.balanceDisclosure || plat.capabilityDisclaimer
          ? `
            <details class="flat-details" data-patch-key="colab-meta">
              <summary><span>数据来源与说明</span></summary>
              <div class="flat-item flat-item-subtle">
                ${plat.sampledAt ? `<div class="sub-text">采样时间：${escapeHtml(plat.sampledAt)}</div>` : ""}
                ${plat.balanceDisclosure ? `<div class="sub-text">${escapeHtml(plat.balanceDisclosure)}</div>` : ""}
                ${plat.capabilityDisclaimer ? `<div class="sub-text">${escapeHtml(plat.capabilityDisclaimer)}</div>` : ""}
              </div>
            </details>
          `
          : "";

    return `
      ${releaseBanner}
      ${errorBanner}
      <section class="section-group" data-patch-key="colab-metrics">
        <div class="row">
          <h2>算力用量</h2>
          <div class="inline-group">${staleBadgeHtml}${guardBadgeHtml}<span class="tag">${escapeHtml(plat.connectionStatusLabel)} · ${escapeHtml(plat.capabilityLevelLabel)}</span><span class="sub-text">${escapeHtml(sampledMeta)}</span></div>
        </div>
        <div class="metrics-pair">
          <div class="metric-col">
            <span class="metric-label">账号总余额</span>
            <b class="metric-big">${escapeHtml(bal.numText)}${bal.unitText ? `<span class="metric-unit">${escapeHtml(bal.unitText)}</span>` : ""}</b>
            <span class="sub-text">${escapeHtml(bal.sourceLabel)}${bal.isStale ? " · 待刷新" : ""}</span>
          </div>
          <div class="metric-col">
            <span class="metric-label">当前消耗</span>
            <b class="metric-big" data-testid="metric-colab-burn_rate">${escapeHtml(burn.numText)}${burn.unitText ? `<span class="metric-unit">${escapeHtml(burn.unitText)}</span>` : ""}</b>
            <span class="sub-text">${escapeHtml(burn.sourceLabel)}${burn.isStale ? " · 待刷新" : ""}</span>
          </div>
        </div>
      </section>
      ${unconfiguredGuide}
      <section class="section-group section-split" data-patch-key="colab-runtimes">
        <div class="row-nowrap">
          <h3>运行时</h3>
          <button type="button" class="btn-outline" data-action="refresh" ${state.busy ? "disabled" : ""}>${renderIcon("refresh")}<span>刷新</span></button>
        </div>
        ${runtimeSection}
      </section>
      ${longJobHtml}
      ${shortJobHtml}
      <section class="section-group section-split" data-patch-key="colab-links">
        <div class="slot-list">
          <button type="button" class="slot-btn" data-action="open-utility-view" data-tab="tasks">
            ${renderIcon("clock")}
            <span class="slot-copy">
              <strong class="slot-title">运行记录与脚本任务</strong>
              <span class="slot-desc">查看任务进展、检查点或释放实例</span>
            </span>
            ${renderIcon("next", "slot-chevron")}
          </button>
          <button type="button" class="slot-btn" data-action="open-settings-section" data-section="budget">
            ${renderIcon("prefs")}
            <span class="slot-copy">
              <strong class="slot-title">CU 上限与回收规则</strong>
              <span class="slot-desc">在设置中调整预算与并发限制</span>
            </span>
            ${renderIcon("next", "slot-chevron")}
          </button>
        </div>
        ${calibrationNote}
      </section>
    `;
  });

  return `
    <div id="panel-colab" role="tabpanel" aria-labelledby="tab-colab" class="view-grid view-inner-constrained" data-patch-key="panel-colab" data-testid="platform-card-colab">
      ${body}
    </div>
  `;
}
