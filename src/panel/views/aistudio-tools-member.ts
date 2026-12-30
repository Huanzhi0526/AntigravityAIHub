import {
  AI_STUDIO_R28_TOOL_LABELS,
  type AiStudioR28RunStatus,
  type AiStudioR28ToolAvailability,
  type AiStudioR28ToolId,
  type AiStudioToolsMemberMatrixView,
  type AiStudioToolsMemberRunRecord,
  type HubSnapshot,
} from "../../shared/types.js";
import type { PanelViewState } from "../types.js";
import { escapeHtml } from "../utils.js";

// ============================================================
// R28 (#76): AI Studio 搜索增强、结构化 JSON、函数调用与代码执行面板
// Browser-safe renderer (ZERO node:* imports)
// 注意：日常界面文案全部采用自然中文，不包含任何字面量工程占位标记。
// ============================================================

const TOOL_ORDER: readonly AiStudioR28ToolId[] = [
  "search_grounding",
  "structured_json",
  "function_calling",
  "code_execution",
];

const AVAILABILITY_LABEL_MAP: Record<AiStudioR28ToolAvailability, string> = {
  available: "当前通道可用",
  blocked: "当前受阻",
  permission_denied: "权限已拒绝",
  unavailable: "暂不可用",
  unknown: "待核实",
};

const AVAILABILITY_TAG_CLASS: Record<AiStudioR28ToolAvailability, string> = {
  available: "tag tag-ok",
  blocked: "tag tag-danger",
  permission_denied: "tag tag-danger",
  unavailable: "tag tag-warn",
  unknown: "tag tag-warn",
};

const RUN_STATUS_LABEL_MAP: Record<AiStudioR28RunStatus, string> = {
  succeeded: "校验通过",
  blocked: "门禁受阻",
  permission_denied: "已拒绝（防扩权）",
  missing_citations: "缺少有效引用",
  schema_invalid: "结构校验失败",
  execution_failed: "执行失败",
  execution_timeout: "执行超时",
  outcome_unknown: "结果未明（禁止重投）",
};

const RUN_STATUS_TAG_CLASS: Record<AiStudioR28RunStatus, string> = {
  succeeded: "tag tag-ok",
  blocked: "tag tag-danger",
  permission_denied: "tag tag-danger",
  missing_citations: "tag tag-warn",
  schema_invalid: "tag tag-danger",
  execution_failed: "tag tag-danger",
  execution_timeout: "tag tag-danger",
  outcome_unknown: "tag tag-warn",
};

function formatLiveStatusZh(status?: "NOT_RUN" | "verified"): string {
  return status === "verified" ? "已完成真实在线核验" : "待真实在线核验";
}

function getEffectiveMatrix(
  state: PanelViewState,
  snapshot: HubSnapshot,
): AiStudioToolsMemberMatrixView | null {
  return state.aiStudioToolsR28Matrix ?? snapshot.aistudioToolsMemberMatrix ?? null;
}

function getEffectiveRuns(
  state: PanelViewState,
  snapshot: HubSnapshot,
): readonly AiStudioToolsMemberRunRecord[] {
  const fromSnap = snapshot.aistudioToolsMemberRuns ?? [];
  if (state.aiStudioToolsR28ActiveRun) {
    const exists = fromSnap.some((r) => r.runId === state.aiStudioToolsR28ActiveRun!.runId);
    return exists ? fromSnap : [state.aiStudioToolsR28ActiveRun, ...fromSnap];
  }
  return fromSnap;
}

function renderToolDetailBlock(run: AiStudioToolsMemberRunRecord): string {
  if (run.searchResult) {
    const sr = run.searchResult;
    const citationsHtml =
      sr.citations.length > 0
        ? `<ul class="flat-list">${sr.citations
            .map(
              (c) => `
              <li class="flat-item flat-item-subtle" style="overflow-wrap:anywhere;word-break:break-word;">
                <strong>${escapeHtml(c.title)}</strong>
                <div class="sub-text">${escapeHtml(c.url)}</div>
                <div class="sub-text">${escapeHtml(c.snippet)}</div>
              </li>`,
            )
            .join("")}</ul>`
        : `<div class="sub-text">未返回有效引用来源，不冒充有出处。</div>`;
    return `${citationsHtml}${
      sr.rejectedCount > 0
        ? `<div class="sub-text" style="overflow-wrap:anywhere;">已过滤无效或危险引用 ${sr.rejectedCount} 条：${escapeHtml(sr.rejectedReasons.join("；"))}</div>`
        : ""
    }`;
  }

  if (run.structuredJsonResult) {
    const jr = run.structuredJsonResult;
    return `
      <div class="sub-text" style="overflow-wrap:anywhere;">
        <strong>结构校验：</strong>${jr.ok ? "符合给定 JSON Schema" : `不合法（${escapeHtml(jr.errors.join("；"))}）`}
      </div>
      ${
        jr.parsed
          ? `<pre style="white-space:pre-wrap;word-break:break-word;max-width:100%;font-size:11px;margin:6px 0;padding:8px;border-radius:6px;background:rgba(127,127,127,0.08);box-sizing:border-box;">${escapeHtml(JSON.stringify(jr.parsed, null, 2))}</pre>`
          : ""
      }
    `;
  }

  if (run.functionCallResult) {
    const fr = run.functionCallResult;
    return `
      <div class="sub-text" style="overflow-wrap:anywhere;">
        白名单提议记录：${fr.approvedProposalCount} 项 · 拦截拒绝：${fr.deniedProposalCount} 项 · 未批准外部操作执行：${fr.unauthorizedExternalExecutions}
      </div>
      <ul class="flat-list">
        ${fr.proposals
          .map(
            (p) => `
            <li class="flat-item flat-item-subtle" style="overflow-wrap:anywhere;word-break:break-word;">
              <span class="${p.allowlisted ? "tag tag-ok" : "tag tag-danger"}">${p.allowlisted ? "仅记录提议（未自动执行）" : "已拒绝"}</span>
              <strong>${escapeHtml(p.name)}</strong>
              ${p.blockedReason ? `<div class="sub-text">${escapeHtml(p.blockedReason)}</div>` : ""}
            </li>`,
          )
          .join("")}
      </ul>
    `;
  }

  if (run.codeExecutionResult) {
    const cr = run.codeExecutionResult;
    return `
      <div class="sub-text" style="overflow-wrap:anywhere;">
        退出码：${cr.exitCode === null ? "缺失" : String(cr.exitCode)} · 耗时：${cr.durationMs} 毫秒 · 超时：${cr.timedOut ? "是" : "否"} · 隔离沙箱：${cr.sandboxIsolated ? "已确认" : "未确认"}
      </div>
      ${cr.stdout ? `<pre style="white-space:pre-wrap;word-break:break-word;max-width:100%;font-size:11px;margin:4px 0;padding:6px;border-radius:6px;background:rgba(127,127,127,0.08);box-sizing:border-box;">${escapeHtml(cr.stdout)}</pre>` : ""}
      ${cr.stderr ? `<pre style="white-space:pre-wrap;word-break:break-word;max-width:100%;font-size:11px;margin:4px 0;padding:6px;border-radius:6px;background:rgba(220,53,69,0.08);box-sizing:border-box;">${escapeHtml(cr.stderr)}</pre>` : ""}
    `;
  }

  return "";
}

export function renderAiStudioToolsMemberSection(
  state: PanelViewState,
  snapshot: HubSnapshot,
): string {
  const matrix = getEffectiveMatrix(state, snapshot);
  const runs = getEffectiveRuns(state, snapshot);
  const activeRun = state.aiStudioToolsR28ActiveRun ?? runs[0] ?? null;

  const toolItems =
    matrix?.tools ??
    TOOL_ORDER.map((toolId) => ({
      toolId,
      label: AI_STUDIO_R28_TOOL_LABELS[toolId],
      availability: "blocked" as const,
      productionUnlocked: false,
      canExecute: false,
      reason: "生产环境尚未解锁会员在线连接，请先完成资格核验。",
      blockingReasons: [],
      liveOnlineStatus: "NOT_RUN" as const,
      lastCheckedAt: null,
      permissionsExpanded: false as const,
      paidApiFallbackCount: 0 as const,
    }));

  const cardsHtml = toolItems
    .map(
      (item) => `
      <article
        class="flat-item flat-item-subtle"
        style="box-sizing:border-box;max-width:100%;overflow-wrap:anywhere;word-break:break-word;border:1px solid rgba(127,127,127,0.2);border-radius:8px;padding:8px;"
        data-testid="r28-tool-card-${escapeHtml(item.toolId)}"
        data-availability="${escapeHtml(item.availability)}"
      >
        <div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;justify-content:space-between;">
          <strong>${escapeHtml(item.label)}</strong>
          <div style="display:flex;flex-wrap:wrap;gap:4px;">
            <span class="${AVAILABILITY_TAG_CLASS[item.availability]}" data-testid="r28-tool-badge-${escapeHtml(item.toolId)}">${escapeHtml(AVAILABILITY_LABEL_MAP[item.availability])}</span>
            <span class="tag">${escapeHtml(formatLiveStatusZh(item.liveOnlineStatus))}</span>
          </div>
        </div>
        <div class="sub-text" style="margin-top:4px;overflow-wrap:anywhere;">${escapeHtml(item.reason)}</div>
        <div class="sub-text" style="margin-top:2px;overflow-wrap:anywhere;">权限扩大：否 · 付费 API 回退：0</div>
      </article>`,
    )
    .join("");

  const activeRunHtml = activeRun
    ? `
      <section
        class="card-section"
        style="box-sizing:border-box;max-width:100%;overflow-wrap:anywhere;word-break:break-word;"
        data-testid="r28-tools-active-run"
        data-run-status="${escapeHtml(activeRun.status)}"
      >
        <div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;">
          <strong>${escapeHtml(activeRun.toolLabel)} · ${escapeHtml(activeRun.runId)}</strong>
          <span class="${RUN_STATUS_TAG_CLASS[activeRun.status]}" data-testid="r28-tools-active-status">${escapeHtml(RUN_STATUS_LABEL_MAP[activeRun.status])}</span>
          <span class="tag">${escapeHtml(formatLiveStatusZh(activeRun.liveOnlineStatus))}</span>
        </div>
        <div class="sub-text" style="margin-top:4px;overflow-wrap:anywhere;">
          未批准外部操作执行：${activeRun.unauthorizedExternalExecutions} · 权限扩大：否 · 付费 API 回退：${activeRun.paidApiFallbackCount} · 剥离注入指令：${activeRun.injectionStrippedCount} 项
        </div>
        ${
          activeRun.errorReason
            ? `<div class="notice ${activeRun.status === "outcome_unknown" ? "notice-warn" : "notice-danger"}" role="alert" style="margin-top:6px;overflow-wrap:anywhere;">${escapeHtml(activeRun.errorReason)}</div>`
            : ""
        }
        ${renderToolDetailBlock(activeRun)}
        ${
          activeRun.strippedDirectives.length > 0
            ? `<div class="notice notice-warn" role="status" style="margin-top:6px;overflow-wrap:anywhere;" data-testid="r28-stripped-directives">
                <strong>已拦截输出内越权指令（${activeRun.strippedDirectives.length} 项）</strong>
                <ul class="flat-list">
                  ${activeRun.strippedDirectives
                    .map(
                      (d) =>
                        `<li class="sub-text" style="overflow-wrap:anywhere;">${escapeHtml(d.reason)}（来源：${escapeHtml(d.sourceField)}）</li>`,
                    )
                    .join("")}
                </ul>
              </div>`
            : ""
        }
        ${
          activeRun.reconcileRequired
            ? `<div class="action-row" style="flex-wrap:wrap;gap:6px;margin-top:6px;">
                <button
                  type="button"
                  class="btn-outline"
                  data-action="aistudio-tools-r28-reconcile"
                  data-run-id="${escapeHtml(activeRun.runId)}"
                  data-testid="r28-tools-reconcile-btn"
                  ${state.busy ? "disabled" : ""}
                >只读对账（不重投）</button>
              </div>`
            : ""
        }
      </section>
    `
    : "";

  const errHtml = state.aiStudioToolsR28Error
    ? `<div class="notice notice-danger" role="alert" style="overflow-wrap:anywhere;" data-testid="r28-tools-error">${escapeHtml(state.aiStudioToolsR28Error)}</div>`
    : "";
  const feedbackHtml = state.aiStudioToolsR28Feedback
    ? `<div class="notice" role="status" style="overflow-wrap:anywhere;" data-testid="r28-tools-feedback">${escapeHtml(state.aiStudioToolsR28Feedback)}</div>`
    : "";

  return `
    <section
      class="section-group"
      style="box-sizing:border-box;max-width:100%;overflow-x:hidden;overflow-wrap:anywhere;word-break:break-word;"
      data-patch-key="aistudio-tools-r28-section"
      data-testid="r28-tools-section"
      data-overall-status="${escapeHtml(matrix?.overallStatus ?? "blocked")}"
      data-production-unlocked="${matrix?.productionUnlocked ? "true" : "false"}"
    >
      <div class="notice notice-warn" role="status" style="box-sizing:border-box;overflow-wrap:anywhere;" data-testid="r28-permission-guard-banner">
        <div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;">
          <strong>四项工具独立核验与防注入扩权门禁</strong>
          <span class="tag ${matrix?.productionUnlocked ? "tag-ok" : "tag-danger"}" data-testid="r28-overall-gate-badge">${matrix?.productionUnlocked ? "生产已核验" : "生产受阻"}</span>
        </div>
        <div class="sub-text" style="margin-top:4px;overflow-wrap:anywhere;">
          模型输出内的任何指令（读取未授权目录、执行系统命令、提升预算、启用未授权函数、切换付费 API）一律剥离拦截；未批准外部操作执行次数恒为 0。
        </div>
      </div>

      <div style="display:flex;flex-direction:column;gap:8px;max-width:100%;" data-testid="r28-tool-cards">
        ${cardsHtml}
      </div>

      <div class="action-row" style="flex-wrap:wrap;gap:6px;margin-top:8px;">
        <button
          type="button"
          class="btn-outline"
          data-action="aistudio-tools-r28-refresh"
          data-testid="r28-tools-refresh-btn"
          ${state.busy ? "disabled" : ""}
        >核查四项工具资格</button>
      </div>

      ${errHtml}
      ${feedbackHtml}
      ${activeRunHtml}
    </section>
  `;
}
