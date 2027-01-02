import { renderIcon } from "../icons.js";
import type { PanelViewState } from "../types.js";
import { renderColabSetupSection } from "./colab-setup.js";
import { renderColabVerifySection } from "./colab-verify.js";
import { renderColabDailyRuntimeSection } from "./colab-daily-runtime.js";
import { renderColabScriptNotebookSection } from "./colab-script-notebook.js";
import { renderColabReuseLongJobSection } from "./colab-reuse-long-job.js";
import { renderColabFileRoundtripSection } from "./colab-file-roundtrip.js";
import {
  escapeHtml,
  formatShortTime,
  getPlatformSummary,
  safeRenderPlatformSection,
} from "../utils.js";
import type {
  ColabFileTransferView,
  // V12 (#32)
  ColabApprovedScriptSummary,
  ColabHardwareAvailabilityOption,
  ColabMetricTriState,
  ColabNativeRecognitionSummary,
  ColabRuntimeControlCapability,
  ColabRuntimeHandoffView,
  ColabStandaloneRuntimeView,
  ColabUsageDataState,
  ColabUsageSample,
  HubSnapshot,
  PlatformMetric,
  PlatformRuntimeSummary,
} from "../../shared/types.js";
import {
  COLAB_FILE_TRANSFER_STATUS_LABELS,
  COLAB_METRIC_TRI_STATE_LABELS,
  COLAB_RECOGNITION_STATUS_LABELS,
  COLAB_RUNTIME_HANDOFF_STATUS_LABELS,
  COLAB_RUNTIME_RELEASE_STATUS_LABELS,
  COLAB_STANDALONE_STATUS_LABELS,
  COLAB_USAGE_STATE_LABELS,
  METRIC_SOURCE_LABELS,
} from "../../shared/types.js";

// V10 (#30): Default conservative CU/h rates for browser-safe pre-launch preview display
const DEFAULT_HW_OPTIONS: readonly ColabHardwareAvailabilityOption[] = [
  {
    hardware: "cpu",
    label: "CPU",
    cliSupported: true,
    highMemSupported: true,
    defaultCuRateUpperBound: 0.07,
    highMemCuRateUpperBound: 0.14,
    available: true,
    reason: "可用（标准/高内存）",
  },
  {
    hardware: "t4",
    label: "T4 GPU",
    cliSupported: true,
    highMemSupported: true,
    defaultCuRateUpperBound: 1.96,
    highMemCuRateUpperBound: 2.6,
    available: true,
    reason: "可用（标准/高内存）",
  },
  {
    hardware: "l4",
    label: "L4 GPU",
    cliSupported: true,
    highMemSupported: true,
    defaultCuRateUpperBound: 4.0,
    highMemCuRateUpperBound: 5.2,
    available: true,
    reason: "可用（标准/高内存）",
  },
  {
    hardware: "a100",
    label: "A100 GPU",
    cliSupported: true,
    highMemSupported: true,
    defaultCuRateUpperBound: 13.0,
    highMemCuRateUpperBound: 16.0,
    available: true,
    reason: "可用（标准/高内存）",
  },
  {
    hardware: "v100",
    label: "V100 GPU",
    cliSupported: false,
    highMemSupported: false,
    defaultCuRateUpperBound: null,
    highMemCuRateUpperBound: null,
    available: false,
    reason: "当前 google-colab-cli 不支持 V100 参数，禁止静默回退 A100。",
  },
  {
    hardware: "tpu",
    label: "TPU (v6e1)",
    cliSupported: true,
    highMemSupported: false,
    defaultCuRateUpperBound: 5.0,
    highMemCuRateUpperBound: null,
    available: true,
    reason: "可用（标准内存）",
  },
];

function formatCountdownSeconds(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  if (safe === 0) return "已到期，待核实释放";
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function renderStandaloneLaunchSection(
  state: PanelViewState,
  options: readonly ColabHardwareAvailabilityOption[],
  windowsVerified: boolean,
  reclaimMarginMinutes: number,
): string {
  const selectedOpt =
    options.find((o) => o.hardware === state.colabLaunchHardware) ?? options[1] ?? options[0]!;
  const effectiveHighMem = selectedOpt.highMemSupported && state.colabLaunchHighMem;
  const parsedDuration = Number(state.colabLaunchDurationMinutes.trim());
  const durationValid = Number.isFinite(parsedDuration) && parsedDuration > reclaimMarginMinutes;
  const rateUpper = selectedOpt.cliSupported
    ? effectiveHighMem
      ? selectedOpt.highMemCuRateUpperBound
      : selectedOpt.defaultCuRateUpperBound
    : null;
  const estimatedCu =
    rateUpper !== null && durationValid ? (rateUpper * parsedDuration) / 60 : null;
  const canLaunch =
    state.canCallServerTools &&
    !state.busy &&
    windowsVerified &&
    selectedOpt.cliSupported &&
    selectedOpt.available &&
    durationValid &&
    rateUpper !== null;

  const optionHtml = options
    .map((opt) => {
      const selected = opt.hardware === selectedOpt.hardware ? " selected" : "";
      const suffix = !opt.cliSupported
        ? "（当前 CLI 不可用）"
        : !windowsVerified
          ? "（未核验仅预估）"
          : !opt.available
            ? "（未授权）"
            : "";
      return `<option value="${escapeHtml(opt.hardware)}"${selected}${opt.cliSupported ? "" : " disabled"}>${escapeHtml(opt.label)}${suffix}</option>`;
    })
    .join("");

  const blockedBanner = !windowsVerified
    ? `<div class="notice notice-warn" data-testid="colab-win-unverified-block" data-readiness-state="readonly_only">当前为<strong>可查余额（只读）</strong>状态，已锁定真实开机；可先「预估用量」，或在当前位置发起首次受监督开停验证。</div>`
    : !selectedOpt.cliSupported
      ? `<div class="notice notice-warn" data-testid="colab-hw-unsupported-block">${escapeHtml(selectedOpt.reason)}</div>`
      : !selectedOpt.available
        ? `<div class="notice notice-warn" data-testid="colab-hw-unauthorized-block">${escapeHtml(selectedOpt.reason)}</div>`
        : "";

  return `
    <section class="section-group section-split" data-patch-key="colab-launch">
      <div class="row-nowrap">
        <h3>新建运行时</h3>
        <span class="tag${windowsVerified ? " tag-ok" : " tag-warn"}" data-testid="colab-launch-verify-state">${windowsVerified ? "已核验可开机" : "仅预估（未核验）"}</span>
      </div>
      <div class="colab-launch-card" data-testid="colab-standalone-launch-form">
        <div class="colab-launch-grid">
          <div class="colab-launch-field">
            <label class="field-label" for="colab-launch-hardware">硬件规格</label>
            <select id="colab-launch-hardware" class="select-input" data-field="colab-launch-hardware" data-testid="select-colab-launch-hardware">
              ${optionHtml}
            </select>
          </div>
          <div class="colab-launch-field">
            <label class="field-label" for="colab-launch-duration">最长时长（分钟）</label>
            <input id="colab-launch-duration" type="number" min="${reclaimMarginMinutes + 1}" max="720" step="1" class="text-input" data-field="colab-launch-duration" data-testid="input-colab-launch-duration" value="${escapeHtml(state.colabLaunchDurationMinutes)}" />
          </div>
        </div>
        <label class="check-row">
          <input id="colab-launch-highmem" type="checkbox" data-field="colab-launch-highmem" data-testid="toggle-colab-launch-highmem" ${effectiveHighMem ? "checked" : ""} ${selectedOpt.highMemSupported ? "" : "disabled"} />
          <span>高内存${selectedOpt.highMemSupported ? "" : "（当前硬件不支持）"}</span>
        </label>
        <div class="colab-launch-estimate" data-testid="colab-launch-estimate-summary">
          <span>费率上界：<strong data-testid="colab-launch-rate">${rateUpper !== null ? `${rateUpper.toFixed(2)} CU/h` : "不可用"}</strong></span>
          <span>回收余量：<strong>${reclaimMarginMinutes} 分钟</strong></span>
          <span>预计上限：<strong data-testid="colab-launch-est-cu">${estimatedCu !== null ? `${estimatedCu.toFixed(2)} CU` : "—"}</strong></span>
        </div>
        ${blockedBanner}
        <div class="action-row">
          <button type="button" class="btn-outline" data-action="colab-preview-runtime" data-testid="btn-colab-preview-runtime" ${state.canCallServerTools && !state.busy ? "" : "disabled"}>预估用量</button>
          ${
            !windowsVerified
              ? `<button type="button" class="btn-solid" data-action="r01-in-place-next-step" data-platform="colab" data-cap-id="colab:runtime" data-step-kind="verify_first_launch" data-testid="colab-verify-first-launch-btn" ${selectedOpt.cliSupported && !state.busy && state.canCallServerTools ? "" : "disabled"}>首次受监督开停验证</button>`
              : `<button type="button" class="btn-primary" data-action="colab-launch-runtime" data-testid="btn-colab-launch-runtime" ${canLaunch ? "" : "disabled"}>启动运行时</button>`
          }
        </div>
        ${
          state.colabLaunchPreviewText
            ? `<div class="notice" data-testid="colab-standalone-preview-result">${escapeHtml(state.colabLaunchPreviewText)}</div>`
            : ""
        }
        ${
          state.colabLaunchFeedback
            ? `<div class="notice ${state.colabLaunchFeedback.ok ? "notice-ok" : "notice-danger"}" role="status" data-testid="colab-standalone-feedback">${escapeHtml(state.colabLaunchFeedback.text)}</div>`
            : ""
        }
      </div>
    </section>
  `;
}

function renderStandaloneRuntimesList(
  state: PanelViewState,
  runtimes: readonly ColabStandaloneRuntimeView[],
  officialUrl: string,
): string {
  if (runtimes.length === 0) {
    return "";
  }
  const items = runtimes
    .map((rt) => {
      const isPending = rt.status === "release_pending" || rt.status === "stopping";
      const isActive = rt.status === "active";
      const tagClass =
        rt.status === "released_verified"
          ? "tag tag-ok"
          : isPending
            ? "tag tag-danger"
            : isActive
              ? "tag tag-ok"
              : "tag";
      const showConfirm = state.colabEarlyStopRuntimeId === rt.runtimeId;
      const linkedLabel = rt.linkedJobIds.length > 0 ? rt.linkedJobIds.join("、") : "无";

      return `
        <li class="flat-item" data-testid="colab-standalone-runtime-${escapeHtml(rt.runtimeId)}" data-status="${escapeHtml(rt.status)}">
          <div class="row-nowrap">
            <span class="inline-group">${renderIcon("gpu")}<strong>${escapeHtml(rt.hardware.toUpperCase())}${rt.highMem ? " · 高内存" : ""}</strong></span>
            <span class="${tagClass}" data-testid="colab-standalone-status-${escapeHtml(rt.runtimeId)}">${escapeHtml(COLAB_STANDALONE_STATUS_LABELS[rt.status] ?? rt.statusLabel)}</span>
          </div>
          <div class="sub-text">${escapeHtml(rt.sessionName)}${rt.endpoint ? ` · ${escapeHtml(rt.endpoint)}` : ""} · ${escapeHtml(rt.runtimeId)}</div>
          <div class="sub-text">关联任务：${escapeHtml(linkedLabel)} · 预估上限：${escapeHtml(rt.estimatedCuDisplay)} · 回收余量：${rt.reclaimMarginMinutes} 分钟</div>
          ${
            isActive
              ? `<div class="sub-text colab-countdown" data-testid="colab-runtime-countdown-${escapeHtml(rt.runtimeId)}" data-countdown-deadline="${escapeHtml(rt.scheduledStopAt)}">自动释放倒计时 ${escapeHtml(formatCountdownSeconds(rt.remainingSeconds))}</div>`
              : ""
          }
          ${
            rt.releaseEvidence
              ? `<div class="sub-text">${escapeHtml(rt.releaseEvidence.summary)}</div>`
              : ""
          }
          <div class="action-row">
            ${
              isActive && state.canCallServerTools && !showConfirm
                ? `<button type="button" class="btn-outline" data-action="open-colab-early-stop" data-runtime-id="${escapeHtml(rt.runtimeId)}" data-testid="btn-colab-early-stop-${escapeHtml(rt.runtimeId)}" ${state.busy ? "disabled" : ""}>释放实例</button>`
                : ""
            }
            ${
              isPending && state.canCallServerTools
                ? `<button type="button" class="btn-danger" data-action="colab-verify-release" data-runtime-id="${escapeHtml(rt.runtimeId)}" data-testid="btn-colab-verify-release-${escapeHtml(rt.runtimeId)}" ${state.busy ? "disabled" : ""}>核实释放结果</button>`
                : ""
            }
            ${
              state.canOpenLinks
                ? `<button type="button" class="btn-link" data-action="open-link" data-url="${escapeHtml(officialUrl)}">在 Colab 官网核对</button>`
                : ""
            }
          </div>
          ${
            showConfirm
              ? `
                <div class="colab-early-stop-box" data-testid="colab-early-stop-confirm-${escapeHtml(rt.runtimeId)}">
                  <div class="sub-text"><strong>提前释放风险确认：</strong>目标实例 <code>${escapeHtml(rt.runtimeId)}</code>（${escapeHtml(rt.sessionName)}）</div>
                  <div class="sub-text">关联任务：${escapeHtml(linkedLabel)}</div>
                  <div class="sub-text">释放后，实例内未保存文件与临时状态将丢失且无法恢复。</div>
                  <label class="check-row">
                    <input type="checkbox" id="ack-colab-early-stop-${escapeHtml(rt.runtimeId)}" data-field="colab-early-stop-ack" data-testid="ack-colab-early-stop-${escapeHtml(rt.runtimeId)}" ${state.colabEarlyStopAckChecked ? "checked" : ""} />
                    <span>我已知悉未保存文件丢失风险，确认释放此 Hub 自建实例</span>
                  </label>
                  <div class="action-row">
                    <button type="button" class="btn-danger" data-action="confirm-colab-early-stop" data-runtime-id="${escapeHtml(rt.runtimeId)}" data-job-id="${escapeHtml(rt.jobId ?? "")}" data-control-version="${rt.controlVersion}" data-testid="btn-confirm-colab-early-stop-${escapeHtml(rt.runtimeId)}" ${state.colabEarlyStopAckChecked && !state.busy ? "" : "disabled"}>确认释放</button>
                    <button type="button" class="btn-outline" data-action="cancel-colab-early-stop" data-testid="btn-cancel-colab-early-stop-${escapeHtml(rt.runtimeId)}">取消</button>
                  </div>
                </div>
              `
              : ""
          }
        </li>
      `;
    })
    .join("");

  return `
    <section class="section-group section-split" data-patch-key="colab-standalone-runtimes">
      <h3>Hub 自建独立运行时</h3>
      <ul class="flat-list" data-testid="colab-standalone-runtimes">${items}</ul>
    </section>
  `;
}

function splitMetricValue(
  metric: PlatformMetric | undefined,
  usageState?: ColabUsageDataState,
): {
  numText: string;
  unitText: string;
  sourceLabel: string;
  isStale: boolean;
  isVerifiedZero: boolean;
  triState: ColabMetricTriState | null;
} {
  const triState = metric?.triState ?? null;
  if (!metric || metric.value === null) {
    if (triState === "no_record" || (!triState && usageState === "no_data")) {
      return {
        numText: "未获取",
        unitText: "",
        sourceLabel: "未核实 · 未知（无记录）",
        isStale: false,
        isVerifiedZero: false,
        triState: triState ?? "no_record",
      };
    }
    if (triState === "query_failed" || (!triState && usageState === "read_error")) {
      return {
        numText: "读取失败",
        unitText: "",
        sourceLabel: "未核实 · 未知（查询失败）",
        isStale: false,
        isVerifiedZero: false,
        triState: triState ?? "query_failed",
      };
    }
    return {
      numText: metric?.displayValue ?? "未知",
      unitText: "",
      sourceLabel: metric ? METRIC_SOURCE_LABELS[metric.source] : "未核实",
      isStale: metric?.freshness === "stale",
      isVerifiedZero: false,
      triState,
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
    isVerifiedZero:
      triState === "zero" ||
      (metric.value === 0 && metric.source === "platform_verified" && metric.freshness === "verified"),
    triState: triState ?? (metric.value === 0 ? "zero" : "present"),
  };
}

function renderRecognitionSection(
  recognition: ColabNativeRecognitionSummary | undefined,
): string {
  if (!recognition) {
    return "";
  }
  const badgeClass =
    recognition.status === "readonly_only" || recognition.status === "verified_executable"
      ? "tag tag-ok"
      : recognition.status === "not_found"
        ? "tag"
        : "tag tag-warn";
  const fpText = recognition.fingerprint
    ? `路径指纹 ${recognition.fingerprint.pathFingerprint}${
        recognition.fingerprint.binarySha256Prefix
          ? ` · 文件 SHA-256 ${recognition.fingerprint.binarySha256Prefix}`
          : ""
      } · ${recognition.fingerprint.locationLabel}`
    : "未定位到本机 CLI 可执行文件";
  const versionText = recognition.detectedVersion
    ? `v${recognition.detectedVersion}（基线 v${recognition.expectedVersion} · ${recognition.versionCompatibility}）`
    : `未获取（基线 v${recognition.expectedVersion}）`;
  const scopeText = recognition.permissionScope
    ? `${recognition.permissionScope.authProvider ?? "未知"} · colaboratory=${
        recognition.permissionScope.hasColaboratoryScope ? "已含" : "未含"
      } · email=${recognition.permissionScope.hasEmailScope ? "已含" : "未含"}`
    : "未获取授权范围（未触发登录）";

  const isOpen =
    recognition.status === "log_not_writable" ||
    recognition.status === "not_logged_in" ||
    recognition.status === "version_incompatible";

  return `
    <details class="flat-details" data-patch-key="colab-recognition" data-testid="colab-recognition-panel"${isOpen ? " open" : ""}>
      <summary>
        <span>本机 CLI 识别诊断</span>
        <span class="${badgeClass}" data-testid="colab-recognition-badge" data-recognition-status="${escapeHtml(recognition.status)}">${escapeHtml(COLAB_RECOGNITION_STATUS_LABELS[recognition.status] ?? recognition.statusLabel)}</span>
      </summary>
      <div class="flat-item flat-item-subtle">
        <div class="sub-text" data-testid="colab-recognition-reason">${escapeHtml(recognition.diagnosticReason)}</div>
        <div class="sub-text" data-testid="colab-recognition-version">版本：${escapeHtml(versionText)}（探测命令：<code>colab ${escapeHtml(recognition.versionProbeCommand)}</code>）</div>
        <div class="sub-text" data-testid="colab-recognition-fingerprint">指纹：${escapeHtml(fpText)}</div>
        <div class="sub-text" data-testid="colab-recognition-scope">权限：${escapeHtml(scopeText)}</div>
        <div class="sub-text" data-testid="colab-recognition-tristate">用量三态：<span data-testid="colab-usage-tristate-badge" data-usage-tristate="${escapeHtml(recognition.usageTriState)}">${escapeHtml(COLAB_METRIC_TRI_STATE_LABELS[recognition.usageTriState] ?? recognition.usageTriStateLabel)}</span> · 原配置已保留：${recognition.existingConfigPreserved ? "是" : "否"} · 执行已解锁：${recognition.executionUnlocked ? "是" : "否（仅只读不解锁开停）"}</div>
        <div class="sub-text" data-testid="colab-recognition-platform">${escapeHtml(recognition.platformEvidence.note)}</div>
      </div>
    </details>
  `;
}

// V09 (#29): Render SVG sparkline ONLY when >= 2 real observed usage samples exist
function renderUsageSparklineSection(
  history: readonly ColabUsageSample[],
  hasEnoughFlag: boolean | undefined,
): string {
  const usable = hasEnoughFlag !== false && history.length >= 2;
  if (!usable) {
    const suffix = history.length === 1 ? "（当前仅 1 个真实采样点）" : "";
    return `
      <div class="plot-empty sub-text" data-testid="colab-usage-chart-empty">
        历史采样点不足，暂不绘制用量曲线${suffix}
      </div>
    `;
  }

  const values = history.map((pt) => pt.totalCu);
  const minVal = Math.min(...values);
  const maxVal = Math.max(...values);
  const span = maxVal - minVal;
  const xStart = 6;
  const xWidth = 328;
  const yTop = 12;
  const yBottom = 62;
  const yMid = 37;

  const coords = history.map((pt, idx) => {
    const x =
      history.length === 1
        ? xStart + xWidth / 2
        : xStart + (idx / (history.length - 1)) * xWidth;
    const y = span === 0 ? yMid : yBottom - ((pt.totalCu - minVal) / span) * (yBottom - yTop);
    return { x: Number(x.toFixed(1)), y: Number(y.toFixed(1)) };
  });

  const polylinePoints = coords.map((c) => `${c.x},${c.y}`).join(" ");
  const lastCoord = coords[coords.length - 1]!;
  const firstSample = history[0]!;
  const lastSample = history[history.length - 1]!;

  return `
    <div class="plot-wrap" data-patch-key="colab-usage-chart">
      <svg class="plot-svg" data-testid="colab-usage-chart" viewBox="0 0 340 74" preserveAspectRatio="none" role="img" aria-label="账号总 CU 历史曲线（共 ${history.length} 个真实采样点）">
        <path d="M0 12H340M0 37H340M0 62H340" stroke="var(--line)" fill="none" stroke-dasharray="4 4"/>
        <polyline points="${polylinePoints}" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"/>
        <circle cx="${lastCoord.x}" cy="${lastCoord.y}" r="3.5" fill="currentColor"/>
      </svg>
      <div class="plot-meta sub-text">
        <span>${escapeHtml(formatShortTime(firstSample.sampledAt))}</span>
        <span>${minVal.toFixed(2)}–${maxVal.toFixed(2)} CU · ${history.length} 点</span>
        <span>${escapeHtml(formatShortTime(lastSample.sampledAt))}</span>
      </div>
    </div>
  `;
}

function renderColabRuntimeItem(
  state: PanelViewState,
  rt: PlatformRuntimeSummary,
  officialFallbackUrl: string,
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
  const verifyUrl = rt.officialVerifyUrl ?? officialFallbackUrl;

  return `
    <li class="flat-item" data-testid="runtime-item-${escapeHtml(rt.id)}" data-ownership="${escapeHtml(rt.ownership)}">
      <div class="row-nowrap">
        <span class="inline-group">${renderIcon("gpu")}<strong>${escapeHtml(rt.hardware)}</strong><span class="${dotClass}" aria-hidden="true"></span></span>
        <span class="${ownerTagClass}">${escapeHtml(rt.ownershipLabel)}</span>
      </div>
      <div class="sub-text">${escapeHtml(rt.sessionName)} · ${escapeHtml(rt.machineShape)} / ${escapeHtml(rt.variant)} · ${escapeHtml(rt.status)}</div>
      <div class="sub-text">${escapeHtml(rt.ownershipReason)}</div>
      ${rt.lastExecution ? `<div class="sub-text">最近执行：${escapeHtml(rt.lastExecution)}</div>` : ""}
      <div class="action-row">
        ${
          state.canOpenLinks
            ? `<button type="button" class="btn-link" data-action="open-link" data-url="${escapeHtml(verifyUrl)}" data-testid="btn-runtime-verify-${escapeHtml(rt.id)}">在 Colab 官网核对</button>`
            : ""
        }
        ${
          state.canCallServerTools && rt.stopAllowed
            ? `<button type="button" class="btn-link" data-action="open-utility-view" data-tab="tasks">前往任务中心管理实例</button>`
            : ""
        }
      </div>
    </li>
  `;
}

// V11 (#31): Verified Colab runtime file browser & transfer section (strictly isolated from launch/reuse)
function formatByteSize(bytes: number): string {
  const safe = Math.max(0, Math.floor(bytes));
  if (safe < 1024) return `${safe} B`;
  if (safe < 1024 * 1024) return `${(safe / 1024).toFixed(1)} KB`;
  return `${(safe / (1024 * 1024)).toFixed(2)} MB`;
}

function renderColabFilesSection(
  state: PanelViewState,
  runtimes: readonly ColabStandaloneRuntimeView[],
  transfers: readonly ColabFileTransferView[],
): string {
  const activeRuntimes = runtimes.filter((r) => r.status === "active" && r.ownership === "hub_owned");
  const selectedRuntimeId =
    activeRuntimes.find((r) => r.runtimeId === state.colabFilesRuntimeId)?.runtimeId ??
    activeRuntimes[0]?.runtimeId ??
    "";

  const runtimeOptionsHtml = activeRuntimes
    .map(
      (rt) =>
        `<option value="${escapeHtml(rt.runtimeId)}"${rt.runtimeId === selectedRuntimeId ? " selected" : ""}>${escapeHtml(rt.hardware.toUpperCase())} · ${escapeHtml(rt.sessionName)}</option>`,
    )
    .join("");

  const entriesHtml =
    state.colabFilesEntries.length > 0
      ? `
        <ul class="flat-list" data-testid="colab-remote-files-list">
          ${state.colabFilesEntries
            .map((entry) => {
              const shortSha = entry.sha256 ? entry.sha256.slice(0, 10) : null;
              return `
                <li class="flat-item" data-testid="colab-remote-entry-${escapeHtml(entry.name)}">
                  <div class="row-nowrap">
                    <span class="inline-group">
                      <strong>${escapeHtml(entry.name)}</strong>
                      ${entry.isDir ? `<span class="tag">目录</span>` : `<span class="sub-text">${escapeHtml(formatByteSize(entry.sizeBytes))}</span>`}
                      ${entry.sensitiveBlocked ? `<span class="tag tag-danger">已拦截</span>` : ""}
                    </span>
                    ${shortSha ? `<span class="sub-text">SHA ${escapeHtml(shortSha)}</span>` : ""}
                  </div>
                  <div class="sub-text"><code>${escapeHtml(entry.path)}</code></div>
                  ${entry.sensitiveReason ? `<div class="sub-text">${escapeHtml(entry.sensitiveReason)}</div>` : ""}
                  ${
                    entry.isDir
                      ? `<div class="action-row"><button type="button" class="btn-outline" data-action="colab-browse-dir" data-remote-dir="${escapeHtml(entry.path)}" ${state.busy ? "disabled" : ""}>打开目录</button></div>`
                      : `
                        <div class="action-row">
                          <button type="button" class="btn-outline" data-action="colab-download-file" data-runtime-id="${escapeHtml(selectedRuntimeId)}" data-remote-path="${escapeHtml(entry.path)}" data-target-kind="toolbox_default" data-testid="btn-colab-dl-toolbox-${escapeHtml(entry.name)}" ${state.canCallServerTools && !state.busy && !entry.sensitiveBlocked && selectedRuntimeId ? "" : "disabled"}>下载到工具箱</button>
                          <button type="button" class="btn-outline" data-action="colab-download-file" data-runtime-id="${escapeHtml(selectedRuntimeId)}" data-remote-path="${escapeHtml(entry.path)}" data-target-kind="workspace_bound" data-testid="btn-colab-dl-workspace-${escapeHtml(entry.name)}" ${state.canCallServerTools && !state.busy && !entry.sensitiveBlocked && selectedRuntimeId ? "" : "disabled"}>下载到工作区</button>
                        </div>
                      `
                  }
                </li>
              `;
            })
            .join("")}
        </ul>
      `
      : state.colabFilesListedDir
        ? `<div class="sub-text" data-testid="colab-remote-files-empty">目录 <code>${escapeHtml(state.colabFilesListedDir)}</code> 下暂无可见文件。</div>`
        : "";

  const transfersHtml =
    transfers.length > 0
      ? `
        <div class="colab-transfers-wrap" data-testid="colab-file-transfers">
          <div class="field-label">已核验传输回执（两端共享）</div>
          <ul class="flat-list">
            ${transfers
              .map((t) => {
                const tagClass = t.status === "verified" ? "tag tag-ok" : "tag tag-danger";
                const dirLabel = t.direction === "upload" ? "上传" : "下载";
                return `
                  <li class="flat-item" data-testid="colab-transfer-item-${escapeHtml(t.transferId)}" data-status="${escapeHtml(t.status)}">
                    <div class="row-nowrap">
                      <strong>${dirLabel} · ${escapeHtml(t.fileName)}</strong>
                      <span class="${tagClass}">${escapeHtml(COLAB_FILE_TRANSFER_STATUS_LABELS[t.status] ?? t.statusLabel)}</span>
                    </div>
                    <div class="sub-text">目标：<code>${escapeHtml(t.localLabel)}</code> · ${escapeHtml(formatByteSize(t.sizeBytes))} · SHA-256 <code>${escapeHtml(t.shortSha256)}</code>${t.renamedOnConflict ? " · 已自动重命名未覆盖" : ""}</div>
                    <div class="sub-text">来源：${escapeHtml(t.actor === "agent" ? "Agent" : "侧栏手动")} · Drive 归档：未授权 · 计算重跑：${t.execCountDelta} 次</div>
                    ${t.errorMessage ? `<div class="sub-text">${escapeHtml(t.errorMessage)}</div>` : ""}
                  </li>
                `;
              })
              .join("")}
          </ul>
        </div>
      `
      : "";

  return `
    <section class="section-group section-split" data-patch-key="colab-files" data-testid="colab-files-section">
      <div class="row-nowrap">
        <h3>管理运行时文件</h3>
        <span class="tag">已绑定核验</span>
      </div>
      <div class="notice" data-testid="colab-drive-auth-notice">Google Drive 归档：未授权（不随本地关联自动开启）</div>
      ${
        activeRuntimes.length === 0
          ? `<div class="sub-text" data-testid="colab-files-no-runtime">当前暂无运行中的 Hub 自建实例；启动实例后可在此浏览远端目录、安全上传并核验下载。</div>`
          : `
            <div class="colab-files-controls">
              <div class="field-group">
                <label class="field-label" for="colab-files-runtime">目标实例（仅 Hub 自建运行中）</label>
                <select id="colab-files-runtime" class="select-input" data-field="colab-files-runtime" data-testid="select-colab-files-runtime">
                  ${runtimeOptionsHtml}
                </select>
              </div>
              <div class="colab-files-row">
                <input id="colab-files-remote-dir" type="text" class="text-input" data-field="colab-files-remote-dir" data-testid="input-colab-files-remote-dir" value="${escapeHtml(state.colabFilesRemoteDir)}" placeholder="/content" />
                <button type="button" class="btn-outline" data-action="colab-list-files" data-runtime-id="${escapeHtml(selectedRuntimeId)}" data-testid="btn-colab-list-files" ${state.canCallServerTools && !state.busy && selectedRuntimeId ? "" : "disabled"}>浏览远端目录</button>
              </div>
              ${entriesHtml}
              <div class="colab-files-upload-box">
                <div class="field-label">从已授权位置上传到实例</div>
                <input id="colab-files-upload-local" type="text" class="text-input" data-field="colab-files-upload-local" data-testid="input-colab-files-upload-local" value="${escapeHtml(state.colabFilesUploadLocalPath)}" placeholder="已授权目录内的本地文件绝对路径" />
                <input id="colab-files-upload-remote" type="text" class="text-input" data-field="colab-files-upload-remote" data-testid="input-colab-files-upload-remote" value="${escapeHtml(state.colabFilesUploadRemotePath)}" placeholder="/content/input.csv" />
                <div class="action-row">
                  <button type="button" class="btn-outline" data-action="colab-upload-file" data-runtime-id="${escapeHtml(selectedRuntimeId)}" data-testid="btn-colab-upload-file" ${state.canCallServerTools && !state.busy && selectedRuntimeId ? "" : "disabled"}>上传到实例</button>
                </div>
              </div>
            </div>
          `
      }
      ${
        state.colabFilesFeedback
          ? `<div class="notice ${state.colabFilesFeedback.ok ? "notice-ok" : "notice-danger"}" role="status" data-testid="colab-files-feedback">${escapeHtml(state.colabFilesFeedback.text)}</div>`
          : ""
      }
      ${transfersHtml}
    </section>
  `;
}

// V12 (#32): Reuse active manual Colab runtime for approved `.py` / `.ipynb` scripts & 3 distinct controls
function renderColabReuseSection(
  state: PanelViewState,
  runtimes: readonly ColabStandaloneRuntimeView[],
  scripts: readonly ColabApprovedScriptSummary[],
  handoffs: readonly ColabRuntimeHandoffView[],
  capabilities: readonly ColabRuntimeControlCapability[],
): string {
  const activeRuntimes = runtimes.filter((r) => r.status === "active");
  const selectedRuntime =
    activeRuntimes.find((r) => r.runtimeId === state.colabReuseRuntimeId) ?? activeRuntimes[0] ?? null;
  const selectedScript =
    scripts.find((s) => s.scriptId === state.colabReuseScriptId) ?? scripts[0] ?? null;

  const interruptCap = capabilities.find((c) => c.action === "interrupt_job");
  const restartCap = capabilities.find((c) => c.action === "restart_kernel");
  const stopCap = capabilities.find((c) => c.action === "early_stop_runtime");

  const canSubmitHandoff =
    state.canCallServerTools && !state.busy && Boolean(selectedRuntime) && Boolean(selectedScript);

  const runtimeOptionsHtml =
    activeRuntimes.length > 0
      ? activeRuntimes
          .map((rt) => {
            const sel = rt.runtimeId === selectedRuntime?.runtimeId ? " selected" : "";
            return `<option value="${escapeHtml(rt.runtimeId)}"${sel}>${escapeHtml(rt.sessionName)}（${escapeHtml(rt.hardware.toUpperCase())}${rt.highMem ? " 高内存" : ""} · 原期限 ${escapeHtml(formatShortTime(rt.scheduledStopAt))}）</option>`;
          })
          .join("")
      : `<option value="">暂无运行中的 Hub 自建实例</option>`;

  const scriptOptionsHtml =
    scripts.length > 0
      ? scripts
          .map((sc) => {
            const sel = sc.scriptId === selectedScript?.scriptId ? " selected" : "";
            const kindTag = sc.templateKind === "notebook_ipynb" ? ".ipynb" : ".py";
            return `<option value="${escapeHtml(sc.scriptId)}"${sel}>${escapeHtml(sc.label)}（${kindTag} · ${escapeHtml(sc.shortSha256)}）</option>`;
          })
          .join("")
      : `<option value="">暂无已核准脚本或 Notebook</option>`;

  const handoffsHtml =
    handoffs.length > 0
      ? `
        <ul class="flat-list" data-testid="colab-runtime-handoffs-list">
          ${handoffs
            .slice(0, 5)
            .map((h) => {
              const releaseTagClass =
                h.releaseStatus === "release_pending"
                  ? "tag tag-danger"
                  : h.releaseStatus === "released_verified"
                    ? "tag tag-ok"
                    : "tag tag-warn";
              const taskTagClass =
                h.status === "completed"
                  ? "tag tag-ok"
                  : h.status === "failed" || h.status === "blocked"
                    ? "tag tag-danger"
                    : "tag";
              return `
                <li class="flat-item" data-testid="colab-handoff-item-${escapeHtml(h.handoffId)}">
                  <div class="row-nowrap">
                    <strong>${escapeHtml(h.scriptLabel)}</strong>
                    <span class="inline-group">
                      <span class="${taskTagClass}" data-testid="colab-handoff-task-status-${escapeHtml(h.handoffId)}">${escapeHtml(h.taskResultStatus || COLAB_RUNTIME_HANDOFF_STATUS_LABELS[h.status])}</span>
                      <span class="${releaseTagClass}" data-testid="colab-handoff-release-status-${escapeHtml(h.handoffId)}">${escapeHtml(COLAB_RUNTIME_RELEASE_STATUS_LABELS[h.releaseStatus] ?? h.releaseStatusLabel)}</span>
                    </span>
                  </div>
                  <div class="sub-text">${escapeHtml(h.sessionName)} · 用后策略：${escapeHtml(h.postRunPolicyLabel)} · 原回收期限：${escapeHtml(h.originalScheduledStopAt)}</div>
                  <div class="sub-text">检查点：${h.checkpointCount} 份${h.latestCheckpointNote ? `（${escapeHtml(h.latestCheckpointNote)}）` : ""} · ${escapeHtml(h.logSummary)}</div>
                  ${h.pausePreservesSupervisionNote ? `<div class="notice notice-warn">${escapeHtml(h.pausePreservesSupervisionNote)}</div>` : ""}
                </li>
              `;
            })
            .join("")}
        </ul>
      `
      : `<div class="sub-text" data-testid="colab-runtime-handoffs-empty">暂无复用交接记录。</div>`;

  return `
    <section class="section-group section-split" data-patch-key="colab-reuse" data-testid="colab-reuse-section">
      <div class="row-nowrap">
        <h3>运行脚本或 Notebook（复用当前实例）</h3>
        <span class="tag">零新开机</span>
      </div>
      <div class="colab-reuse-card">
        <div class="colab-launch-field">
          <label class="field-label" for="colab-reuse-runtime">目标运行中实例（仅限 Hub 自建）</label>
          <select id="colab-reuse-runtime" class="select-input" data-field="colab-reuse-runtime" data-testid="select-colab-reuse-runtime" ${activeRuntimes.length === 0 ? "disabled" : ""}>
            ${runtimeOptionsHtml}
          </select>
        </div>
        <div class="colab-launch-field">
          <label class="field-label" for="colab-reuse-script">已核准脚本 / Notebook（.py / .ipynb）</label>
          <select id="colab-reuse-script" class="select-input" data-field="colab-reuse-script" data-testid="select-colab-reuse-script" ${scripts.length === 0 ? "disabled" : ""}>
            ${scriptOptionsHtml}
          </select>
        </div>
        <div class="colab-launch-field">
          <label class="field-label" for="colab-reuse-policy">用后策略</label>
          <select id="colab-reuse-policy" class="select-input" data-field="colab-reuse-policy" data-testid="select-colab-reuse-policy">
            <option value="release_after_run"${state.colabReusePostRunPolicy === "release_after_run" ? " selected" : ""}>用完释放（完成后经后端 sessions 核实）</option>
            <option value="keep_for_user"${state.colabReusePostRunPolicy === "keep_for_user" ? " selected" : ""}>留给我继续用（仍受原回收期限约束）</option>
          </select>
        </div>
        ${
          selectedRuntime
            ? `<div class="sub-text" data-testid="colab-reuse-deadline-note">原回收期限：<strong>${escapeHtml(selectedRuntime.scheduledStopAt)}</strong>（即使选择「留给我继续用」，也不会延长或绕过该期限；失败绝不偷偷新开实例）。</div>`
            : `<div class="sub-text">请先在上方启动或保持一台 Hub 自建实例处于运行中。</div>`
        }
        <div class="action-row">
          <button type="button" class="btn-primary" data-action="colab-reuse-handoff" data-testid="btn-colab-reuse-handoff" ${canSubmitHandoff ? "" : "disabled"}>交给 Agent 复用运行</button>
        </div>
        ${
          state.colabReuseFeedback
            ? `<div class="notice ${state.colabReuseFeedback.ok ? "notice-ok" : "notice-danger"}" role="status" data-testid="colab-reuse-feedback">${escapeHtml(state.colabReuseFeedback.text)}</div>`
            : ""
        }
        <div class="colab-control-group" data-testid="colab-reuse-controls">
          <div class="sub-text"><strong>实例控制（三种操作影响不同）：</strong></div>
          <div class="action-row">
            <button type="button" class="btn-outline" data-action="colab-interrupt-job" data-runtime-id="${escapeHtml(selectedRuntime?.runtimeId ?? "")}" data-testid="btn-colab-interrupt-job" ${selectedRuntime && state.canCallServerTools && !state.busy ? "" : "disabled"}>中断作业${interruptCap && !interruptCap.supported ? "（未支持）" : ""}</button>
            <button type="button" class="btn-outline" data-action="colab-restart-kernel" data-runtime-id="${escapeHtml(selectedRuntime?.runtimeId ?? "")}" data-testid="btn-colab-restart-kernel" ${selectedRuntime && state.canCallServerTools && !state.busy ? "" : "disabled"}>重启内核${restartCap && !restartCap.supported ? "（未支持）" : ""}</button>
            <button type="button" class="btn-danger" data-action="open-colab-early-stop" data-runtime-id="${escapeHtml(selectedRuntime?.runtimeId ?? "")}" data-testid="btn-colab-reuse-release" ${selectedRuntime && state.canCallServerTools && !state.busy ? "" : "disabled"}>释放实例</button>
          </div>
          <div class="sub-text" data-testid="colab-control-impact-interrupt">· <strong>中断作业</strong>：${escapeHtml(interruptCap?.impactSummary ?? "仅停止当前执行作业，保留虚拟机，不停止 CU 计费。")}</div>
          <div class="sub-text" data-testid="colab-control-impact-restart">· <strong>重启内核</strong>：${escapeHtml(restartCap?.impactSummary ?? "清空内存变量与执行状态，保留虚拟机与磁盘文件，不停止 CU 计费。")}</div>
          <div class="sub-text" data-testid="colab-control-impact-stop">· <strong>释放实例</strong>：${escapeHtml(stopCap?.impactSummary ?? "彻底终止虚拟机并停止 CU 计费，未下载文件将丢失。")}</div>
          ${
            state.colabControlFeedback
              ? `<div class="notice ${state.colabControlFeedback.ok ? "notice-ok" : "notice-warn"}" role="status" data-testid="colab-control-feedback">${escapeHtml(state.colabControlFeedback.text)}</div>`
              : ""
          }
        </div>
        ${handoffsHtml}
      </div>
    </section>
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
      (m) => m.key === "total_cu" || m.key === "compute_units" || m.key === "cu_balance" || m.key === "balance",
    ) ?? plat.metrics[0];
    const burnMetric = plat.metrics.find(
      (m) => m.key === "burn_rate" || m.key === "cu_burn_rate",
    ) ?? plat.metrics[1];

    const usageState = plat.colabUsageState;
    const bal = splitMetricValue(balanceMetric, usageState);
    const burn = splitMetricValue(burnMetric, usageState);

    const sampledMeta = plat.sampledAt
      ? `上次更新 ${formatShortTime(plat.sampledAt)}`
      : "尚未采样";
    const usageStateBadgeHtml =
      usageState && usageState !== "stale"
        ? `<span class="tag${usageState === "read_error" ? " tag-warn" : ""}" data-testid="colab-usage-state-badge" data-usage-state="${escapeHtml(usageState)}">${escapeHtml(COLAB_USAGE_STATE_LABELS[usageState])}</span>`
        : "";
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
    const staleRuntimeNotice =
      plat.runtimeListStatus === "stale"
        ? `<div class="notice notice-warn" data-testid="colab-runtimes-stale-note">以下实例列表为上次成功采样缓存，请勿当作当前实时状态。</div>`
        : "";
    const runtimeSection =
      plat.runtimeListStatus === "unknown"
        ? `
          <p class="sub-text" data-testid="runtimes-colab">活动实例列表暂不可知，未核实前不执行停机。</p>
          ${
            state.canOpenLinks
              ? `<div class="action-row"><button type="button" class="btn-outline" data-action="open-link" data-url="${escapeHtml(plat.officialUrl)}" data-testid="btn-colab-verify-official">前往 Colab 官网核对</button></div>`
              : ""
          }
        `
        : runtimes.length > 0
          ? `${staleRuntimeNotice}<ul class="flat-list" data-testid="runtimes-colab">${runtimes
              .map((rt) => renderColabRuntimeItem(state, rt, plat.officialUrl))
              .join("")}</ul>`
          : `${staleRuntimeNotice}<p class="sub-text" data-testid="runtimes-colab">当前无运行中的实例。</p>`;

    const usageHistory = plat.usageHistory ?? [];
    const sparklineHtml = renderUsageSparklineSection(usageHistory, plat.hasEnoughHistoryForChart);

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

    const isColabNotInstalled = plat.dependency?.installed === false;
    const isColabVersionIncompatible = plat.colabRecognition?.status === "version_incompatible";
    const colabCaps = plat.colabManagedInstall?.transportCapabilities;
    const canDownloadColab = colabCaps?.downloadAvailable ?? true;
    const isColabCapabilityUnavailable =
      (isColabNotInstalled || isColabVersionIncompatible) && !canDownloadColab;
    const unconfiguredGuide =
      isColabNotInstalled || isColabVersionIncompatible || plat.connectionStatus === "unconfigured"
        ? isColabCapabilityUnavailable
          ? `
            <div class="notice notice-warn" data-testid="colab-setup-notice" data-readiness-state="capability_unavailable">
              <div class="row-nowrap">
                <div class="priority-title">当前构建未内置 Colab 受管下载/安装器</div>
                <span class="tag tag-warn" data-testid="colab-readiness-badge">能力不可用</span>
              </div>
              <p class="sub-text">${escapeHtml(colabCaps?.reason ?? "当前离线/受限构建不包含真实下载与受管安装能力，原有 CLI（如有）将完整保留；请在本机手动安装官方 google-colab-cli 0.8.1 后点击重新检查。")}</p>
              <div class="action-row" style="flex-wrap:wrap;">
                <button type="button" class="btn-outline" data-action="r01-in-place-next-step" data-platform="colab" data-cap-id="colab:runtime" data-step-kind="blocked_explain" data-testid="colab-setup-guide-btn">查看本机接入说明</button>
                <button type="button" class="btn-outline" data-action="refresh" data-testid="colab-recheck-btn" ${state.busy ? "disabled" : ""}>重新检查</button>
              </div>
            </div>
          `
          : `
            <div class="notice" data-testid="colab-setup-notice" data-readiness-state="${isColabNotInstalled ? "not_installed" : isColabVersionIncompatible ? "version_incompatible" : "login_required"}">
              <div class="row-nowrap">
                <div class="priority-title">${isColabNotInstalled ? "未检测到 Colab CLI" : isColabVersionIncompatible ? "检测到不兼容的 Colab CLI 版本" : "Colab 尚未登录"}</div>
                <span class="tag tag-warn" data-testid="colab-readiness-badge">${isColabNotInstalled ? "未装" : isColabVersionIncompatible ? "版本不兼容" : "需登录"}</span>
              </div>
              <p class="sub-text">${isColabNotInstalled ? "请在当前 Colab 页安装并连接官方 google-colab-cli 0.8.1 后再核对算力与运行时（安装前展示来源、SHA-256、68 个包预演证据与风险）。" : isColabVersionIncompatible ? "将保留您原有 CLI，可在隔离受管目录并行准备官方 0.8.1 版本。" : "已定位 Colab CLI，请在当前页完成账号登录后点击「我已完成登录，重新检查」。"}</p>
              <div class="action-row" style="flex-wrap:wrap;">
                ${
                  isColabNotInstalled || isColabVersionIncompatible
                    ? `<button type="button" class="btn-solid" data-action="colab-setup-plan" data-testid="colab-install-connect-btn">${isColabVersionIncompatible ? "并行准备受管 0.8.1" : "安装并连接 Colab"}</button>`
                    : `<button type="button" class="btn-solid" data-action="colab-setup-recheck" data-testid="colab-install-connect-btn">我已完成登录，重新检查</button>`
                }
                <button type="button" class="btn-outline" data-action="refresh" ${state.busy ? "disabled" : ""}>重新检查</button>
              </div>
            </div>
          `
        : "";
    const cuBalanceSummaryText = bal.unitText ? `${bal.numText} ${bal.unitText}` : bal.numText;
    const colabSetupCardHtml = renderColabSetupSection(state, plat.colabManagedInstall);
    const colabVerifyCardHtml = renderColabVerifySection(state, plat.colabSupervisedVerify);
    const hasUnifiedDailyWorkspace = Boolean(plat.colabDailyRuntime);
    const colabDailyCardHtml = renderColabDailyRuntimeSection(state, plat.colabDailyRuntime, {
      cuBalanceText: cuBalanceSummaryText,
      isCliInstalled: plat.dependency?.installed,
      connectionStatus: plat.connectionStatus,
    });
    const colabScriptR11CardHtml = renderColabScriptNotebookSection(state, plat.colabScriptR11);
    const colabReuseLongJobR12CardHtml = renderColabReuseLongJobSection(state, plat.colabLongJobR12);

    const colabInPlaceNoticeHtml =
      state.inPlaceNextStepNotice && state.inPlaceNextStepNotice.platform === "colab"
        ? `
          <div class="notice notice-warn" role="status" data-testid="colab-in-place-guidance">
            <div class="row-nowrap">
              <strong>${escapeHtml(state.inPlaceNextStepNotice.title)}</strong>
              <button type="button" class="btn-link" data-action="r01-dismiss-notice">收起</button>
            </div>
            <p class="sub-text">${escapeHtml(state.inPlaceNextStepNotice.detail)}</p>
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

    const recognition = plat.colabRecognition;
    const recognitionStatusBadgeHtml = recognition
      ? `<span class="tag${
          recognition.status === "readonly_only" || recognition.status === "verified_executable"
            ? " tag-ok"
            : recognition.status === "not_found"
              ? ""
              : " tag-warn"
        }" data-testid="colab-recognition-status-chip" data-recognition-status="${escapeHtml(recognition.status)}">${escapeHtml(COLAB_RECOGNITION_STATUS_LABELS[recognition.status] ?? recognition.statusLabel)}</span>`
      : "";

    const fallbackStandaloneLaunchHtml = !hasUnifiedDailyWorkspace
      ? renderStandaloneLaunchSection(
          state,
          plat.colabHardwareOptions ?? DEFAULT_HW_OPTIONS,
          plat.colabStartEligibility
            ? plat.colabStartEligibility.canLaunchNormal
            : Boolean(plat.colabSupervisedVerify?.evidenceSatisfiedForExecution),
          2,
        )
      : "";

    const metricsSectionHtml = `
      <section class="section-group section-split" data-patch-key="colab-metrics">
        <div class="row-nowrap">
          <h3>算力用量与历史</h3>
          <button type="button" class="icon-btn" data-action="refresh" data-testid="btn-colab-refresh" aria-label="刷新算力用量" title="刷新算力用量" ${state.busy ? "disabled" : ""}>${renderIcon("refresh")}</button>
        </div>
        <div class="inline-group">${usageStateBadgeHtml}${recognitionStatusBadgeHtml}${staleBadgeHtml}${guardBadgeHtml}<span class="tag">${escapeHtml(plat.connectionStatusLabel)} · ${escapeHtml(plat.capabilityLevelLabel)}</span><span class="sub-text">${escapeHtml(sampledMeta)}</span></div>
        <div class="metrics-pair">
          <div class="metric-col">
            <span class="metric-label">账号总余额</span>
            <b class="metric-big" data-testid="metric-colab-total_cu"${bal.triState ? ` data-tri-state="${escapeHtml(bal.triState)}"` : ""}>${escapeHtml(bal.numText)}${bal.unitText ? `<span class="metric-unit">${escapeHtml(bal.unitText)}</span>` : ""}</b>
            <span class="sub-text">混合总余额（非纯赠额）</span>
            <span class="sub-text">${escapeHtml(bal.sourceLabel)}${bal.isVerifiedZero ? " · 已核实为零" : ""}${bal.isStale ? " · 待刷新" : ""}</span>
          </div>
          <div class="metric-col">
            <span class="metric-label">当前消耗</span>
            <b class="metric-big" data-testid="metric-colab-burn_rate"${burn.triState ? ` data-tri-state="${escapeHtml(burn.triState)}"` : ""}>${escapeHtml(burn.numText)}${burn.unitText ? `<span class="metric-unit">${escapeHtml(burn.unitText)}</span>` : ""}</b>
            <span class="sub-text">${escapeHtml(burn.sourceLabel)}${bal.isVerifiedZero || burn.isVerifiedZero ? " · 已核实为零" : ""}${burn.isStale ? " · 待刷新" : ""}</span>
          </div>
        </div>
        <div class="sub-text" data-testid="colab-sampled-time">${
          plat.sampledAt
            ? `采样时间：${escapeHtml(plat.sampledAt)}${plat.freshness === "stale" ? "（陈旧缓存 · 保留上次核实读数）" : ""}`
            : "尚未采样"
        }</div>
        ${sparklineHtml}
        ${renderRecognitionSection(recognition)}
      </section>
    `;

    return `
      ${releaseBanner}
      ${errorBanner}
      ${unconfiguredGuide}
      ${colabSetupCardHtml}
      ${colabDailyCardHtml}
      ${fallbackStandaloneLaunchHtml}
      ${colabVerifyCardHtml}
      ${colabInPlaceNoticeHtml}
      <section class="section-group section-split" data-patch-key="colab-runtimes">
        <div class="row-nowrap">
          <h3>账号实例列表（区分自建与外部归属）</h3>
          <button type="button" class="btn-outline" data-action="refresh" ${state.busy ? "disabled" : ""}>${renderIcon("refresh")}<span>刷新</span></button>
        </div>
        ${runtimeSection}
      </section>
      ${renderStandaloneRuntimesList(state, plat.colabStandaloneRuntimes ?? [], plat.officialUrl)}
      ${colabScriptR11CardHtml}
      ${colabReuseLongJobR12CardHtml}
      ${longJobHtml}
      ${shortJobHtml}
      ${renderColabFileRoundtripSection(state, plat.colabFileRoundtrip)}
      ${
        !hasUnifiedDailyWorkspace || (plat.colabStandaloneRuntimes?.length ?? 0) > 0
          ? `${renderColabFilesSection(state, plat.colabStandaloneRuntimes ?? [], plat.colabFileTransfers ?? [])}${renderColabReuseSection(
              state,
              plat.colabStandaloneRuntimes ?? [],
              plat.colabApprovedScripts ?? [],
              plat.colabRuntimeHandoffs ?? [],
              plat.colabControlCapabilities ?? [],
            )}`
          : ""
      }
      ${metricsSectionHtml}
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
