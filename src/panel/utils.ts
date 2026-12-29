import { renderIcon } from "./icons.js";
import type {
  HubSnapshot,
  HubTabId,
  PlatformId,
  PlatformStatusSummary,
} from "../shared/types.js";

export function normalizePanelTab(tab: string | null | undefined): HubTabId {
  if (!tab) return "overview";
  const lower = tab.trim().toLowerCase();
  if (lower === "budget") return "settings";
  if (
    lower === "overview" ||
    lower === "colab" ||
    lower === "flow" ||
    lower === "aistudio" ||
    lower === "tasks" ||
    lower === "settings"
  ) {
    return lower;
  }
  return "overview";
}

export function isMainTab(tab: HubTabId): tab is "overview" | "colab" | "flow" | "aistudio" {
  return tab === "overview" || tab === "colab" || tab === "flow" || tab === "aistudio";
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) {
    return "0 B";
  }
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KiB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function formatShortTime(iso: string | null): string {
  if (!iso) {
    return "待刷新";
  }
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return "时间未知";
  }
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

export function formatShortTimeWithSeconds(iso: string | null): string {
  if (!iso) {
    return "尚未采样";
  }
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return "时间未知";
  }
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const ss = String(date.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

export function isHubSnapshot(candidate: unknown): candidate is HubSnapshot {
  if (!candidate || typeof candidate !== "object") {
    return false;
  }
  const obj = candidate as Record<string, unknown>;
  return (
    obj.schemaVersion === 1 &&
    typeof obj.stateVersion === "number" &&
    typeof obj.projectResolution === "string" &&
    Array.isArray(obj.platforms) &&
    typeof obj.session === "object" &&
    obj.session !== null
  );
}

/**
 * Per-platform rendering fault boundary.
 * Ensures a malformed platform record or unexpected render error never blocks the other two platforms.
 */
export function safeRenderPlatformSection(
  platformId: PlatformId,
  label: string,
  renderFn: () => string,
): string {
  try {
    return renderFn();
  } catch (err) {
    const detail =
      err instanceof Error && err.message
        ? err.message.slice(0, 80)
        : "状态渲染异常";
    return `
      <div class="notice notice-warn" role="alert" data-testid="platform-render-error-${escapeHtml(platformId)}">
        <div class="inline-group">${renderIcon("warning")}<strong>${escapeHtml(label)} 暂时无法显示</strong></div>
        <p class="sub-text">${escapeHtml(detail)}。其他平台不受影响，可点击刷新重试。</p>
      </div>
    `;
  }
}

export interface PriorityAlertItem {
  kind:
    | "release_pending"
    | "submission_unknown"
    | "waiting_handoff"
    | "running"
    | "policy_pending"
    | "blocked"
    | "recent_delivery";
  tone: "danger" | "warn" | "neutral";
  title: string;
  detail: string;
  actionLabel: string;
  actionAttr: string;
  remainingCount: number;
  testId: string;
}

export function getPlatformSummary(
  snapshot: HubSnapshot,
  platformId: PlatformId,
): PlatformStatusSummary | undefined {
  return snapshot.platforms.find((p) => p.id === platformId);
}

/**
 * Computes strictly the single highest-priority overview item + remaining pending count:
 * RELEASE_PENDING > SUBMISSION_UNKNOWN/reconciling > waiting_handoff > running > pending policy > blocked > recent delivery
 */
export function selectTopPriorityItem(snapshot: HubSnapshot): PriorityAlertItem | null {
  const candidates: Omit<PriorityAlertItem, "remainingCount">[] = [];

  const colab = getPlatformSummary(snapshot, "colab");
  const releaseAlerts = colab?.colabReleasePendingAlerts ?? [];
  if (releaseAlerts.length > 0) {
    const first = releaseAlerts[0]!;
    candidates.push({
      kind: "release_pending",
      tone: "danger",
      title: "Colab 实例尚未确认停机，可能仍在计费",
      detail: `${first.sessionName}${first.endpoint ? ` · ${first.endpoint}` : ""}，请尽快核对释放状态。`,
      actionLabel: "核对实例",
      actionAttr: `data-action="switch-tab" data-tab="colab"`,
      testId: "overview-priority-release-pending",
    });
  }

  const reconcilingJob = snapshot.tasks.recentJobs.find((j) => j.status === "reconciling");
  if (reconcilingJob) {
    candidates.push({
      kind: "submission_unknown",
      tone: "warn",
      title: "有步骤可能已扣用，后续已暂停",
      detail: reconcilingJob.blockedReason ?? `任务 ${reconcilingJob.jobId} 正在等待核对原结果。`,
      actionLabel: "核对原任务",
      actionAttr: `data-action="control-reconcile" data-job-id="${escapeHtml(reconcilingJob.jobId)}"`,
      testId: "overview-priority-reconciling",
    });
  }

  const pendingHandoffs = snapshot.aistudio?.pendingHandoffs ?? [];
  if (pendingHandoffs.length > 0) {
    const first = pendingHandoffs[0]!;
    candidates.push({
      kind: "waiting_handoff",
      tone: "warn",
      title: `有 ${pendingHandoffs.length} 个步骤等待网页接手`,
      detail: `请前往任务中心复制提示词并导入校验结果（${first.targetModel}）。`,
      actionLabel: "前往接手",
      actionAttr: `data-action="goto-handoff-task" data-handoff-ref="${escapeHtml(first.handoffRef)}"`,
      testId: "overview-priority-handoff",
    });
  }

  const runningJob = snapshot.tasks.recentJobs.find((j) => j.status === "running");
  if (runningJob) {
    candidates.push({
      kind: "running",
      tone: "neutral",
      title: runningJob.goal || "正在执行任务",
      detail: `已完成 ${runningJob.completedSteps}/${runningJob.totalSteps} 步。`,
      actionLabel: "查看任务",
      actionAttr: `data-action="open-utility-view" data-tab="tasks"`,
      testId: "overview-priority-running",
    });
  }

  if (snapshot.policy.pendingProposals.length > 0) {
    candidates.push({
      kind: "policy_pending",
      tone: "warn",
      title: `有 ${snapshot.policy.pendingProposals.length} 项上限或授权待确认`,
      detail: "确认差异前不会生效，也不会自动扩权。",
      actionLabel: "前往确认",
      actionAttr: `data-action="open-settings-section" data-section="budget"`,
      testId: "overview-priority-policy",
    });
  }

  const blockedJob = snapshot.tasks.recentJobs.find((j) => j.status === "blocked");
  if (blockedJob) {
    candidates.push({
      kind: "blocked",
      tone: "danger",
      title: blockedJob.goal ? `${blockedJob.goal} 已拦截` : "有任务被派发前门禁拦截",
      detail: blockedJob.blockedReason ?? "请前往任务中心查看阻塞原因。",
      actionLabel: "查看详情",
      actionAttr: `data-action="open-utility-view" data-tab="tasks"`,
      testId: "overview-priority-blocked",
    });
  }

  if (candidates.length === 0) {
    const completedJob = snapshot.tasks.recentJobs.find(
      (j) => j.status === "completed" && j.artifacts.length > 0,
    );
    if (completedJob) {
      candidates.push({
        kind: "recent_delivery",
        tone: "neutral",
        title: `已完成：${completedJob.goal}`,
        detail: `已保存 ${completedJob.artifacts.length} 项成果。`,
        actionLabel: "查看成果",
        actionAttr: `data-action="open-utility-view" data-tab="tasks"`,
        testId: "overview-priority-delivery",
      });
    }
  }

  if (candidates.length === 0) {
    return null;
  }

  return {
    ...candidates[0]!,
    remainingCount: Math.max(0, candidates.length - 1),
  };
}
