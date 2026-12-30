import {
  AI_STUDIO_REASONING_CATEGORY_LABELS,
  AI_STUDIO_REASONING_TOOL_LABELS,
  type AiStudioReasoningModelSpec,
  type AiStudioReasoningToolId,
  type HubSnapshot,
} from "../../shared/types.js";
import { renderIcon } from "../icons.js";
import { renderAiStudioToolsMemberSection } from "./aistudio-tools-member.js";
import type { PanelViewState } from "../types.js";
import { escapeHtml } from "../utils.js";

// V23 (#43): Browser-safe mirror of model capability matrix for instant UI gating before server sync
const DEFAULT_REASONING_UI_MODELS: readonly AiStudioReasoningModelSpec[] = [
  {
    modelId: "gemini-2.5-pro",
    displayName: "Gemini 2.5 Pro",
    category: "general_reasoning",
    categoryLabel: AI_STUDIO_REASONING_CATEGORY_LABELS.general_reasoning,
    isOptionalExample: false,
    isReleaseGate: false,
    note: "普通多模态推理模型，适用于候选方案对比、素材评审与完整开发工具链。",
    supportedParams: ["thinkingBudget", "temperature", "structuredOutputSchema"],
    supportedTools: ["structured_output", "google_search", "function_calling", "code_execution"],
    description: "支持思考预算、温度、结构化输出、搜索核验、函数调用与代码执行。",
  },
  {
    modelId: "gemini-2.5-flash",
    displayName: "Gemini 2.5 Flash",
    category: "general_reasoning",
    categoryLabel: AI_STUDIO_REASONING_CATEGORY_LABELS.general_reasoning,
    isOptionalExample: false,
    isReleaseGate: false,
    note: "轻量普通推理模型，不支持代码执行工具，切换时将自动移除不兼容配置。",
    supportedParams: ["thinkingBudget", "temperature", "structuredOutputSchema"],
    supportedTools: ["structured_output", "google_search", "function_calling"],
    description: "适合快速比较与轻量结构化抽取；不支持 code_execution。",
  },
  {
    modelId: "gemini-decision",
    displayName: "Gemini Decision (可选示例)",
    category: "dedicated_decision",
    categoryLabel: AI_STUDIO_REASONING_CATEGORY_LABELS.dedicated_decision,
    isOptionalExample: true,
    isReleaseGate: false,
    note: "Gemini Decision 仅作专门决策模型示例，不单独设为发布门槛",
    supportedParams: ["decisionMatrixMode", "structuredOutputSchema"],
    supportedTools: ["structured_output"],
    description: "仅演示专门决策矩阵模式与结构化判定输出；不支持思考预算、采样温度及外部工具。",
  },
];

export function getReasoningUiModels(state: PanelViewState): readonly AiStudioReasoningModelSpec[] {
  return state.aiStudioReasoningModels.length > 0
    ? state.aiStudioReasoningModels
    : DEFAULT_REASONING_UI_MODELS;
}

export function renderAiStudioReasoningView(
  state: PanelViewState,
  snapshot: HubSnapshot,
  toolId: "reasoning" | "tools",
): string {
  const models = getReasoningUiModels(state);
  const activeModel =
    models.find((m) => m.modelId === state.aiStudioReasoningModelId) ?? models[0]!;
  const isToolsView = toolId === "tools";
  const ai = snapshot.aistudio;
  const recentRuns = snapshot.aistudioReasoningRuns ?? [];
  const activeRun = state.aiStudioReasoningActiveRun;
  const reconciled = state.aiStudioReasoningReconciled;
  const decisionEligibility = state.aiStudioReasoningEligibility;
  const memberActiveRun =
    state.aiStudioReasoningMemberActiveRun ??
    (snapshot.aistudioReasoningMemberRuns && snapshot.aistudioReasoningMemberRuns.length > 0
      ? snapshot.aistudioReasoningMemberRuns[0]!
      : null);
  const memberHandoff = state.aiStudioReasoningMemberHandoff ?? memberActiveRun?.handoffPayload ?? null;
  const isDedicatedDecisionSelected = activeModel.category === "dedicated_decision";
  const r04Unlocked = ai?.feasibility?.liveMemberExecutionUnlocked === true;

  const generalModels = models.filter((m) => m.category === "general_reasoning");
  const decisionModels = models.filter((m) => m.category === "dedicated_decision");

  const modelOptionsHtml = `
    <optgroup label="${escapeHtml(AI_STUDIO_REASONING_CATEGORY_LABELS.general_reasoning)}">
      ${generalModels
        .map(
          (m) =>
            `<option value="${escapeHtml(m.modelId)}" ${m.modelId === activeModel.modelId ? "selected" : ""}>${escapeHtml(m.displayName)}</option>`,
        )
        .join("")}
    </optgroup>
    <optgroup label="${escapeHtml(AI_STUDIO_REASONING_CATEGORY_LABELS.dedicated_decision)}（示例）">
      ${decisionModels
        .map(
          (m) =>
            `<option value="${escapeHtml(m.modelId)}" ${m.modelId === activeModel.modelId ? "selected" : ""}>${escapeHtml(m.displayName)}</option>`,
        )
        .join("")}
    </optgroup>
  `;

  const supportsThinking = activeModel.supportedParams.includes("thinkingBudget");
  const supportsTemp = activeModel.supportedParams.includes("temperature");
  const supportsMatrix = activeModel.supportedParams.includes("decisionMatrixMode");

  const strippedParams = reconciled?.strippedParams ?? [];
  const strippedTools = reconciled?.strippedTools ?? [];
  const strippedBannerHtml =
    strippedParams.length > 0 || strippedTools.length > 0
      ? `
        <div class="notice notice-warn" role="status" data-patch-key="aistudio-reasoning-stripped" data-testid="aistudio-reasoning-stripped-notice">
          <strong>切换模型已自动移除不兼容配置</strong>
          <ul class="flat-list">
            ${strippedParams
              .map((item) => `<li class="sub-text">参数 ${escapeHtml(item.name)}：${escapeHtml(item.reason)}</li>`)
              .join("")}
            ${strippedTools
              .map((item) => `<li class="sub-text">工具 ${escapeHtml(item.name)}：${escapeHtml(item.reason)}</li>`)
              .join("")}
          </ul>
        </div>
      `
      : "";

  const toolsChecklistHtml = activeModel.supportedTools
    .map((tid: AiStudioReasoningToolId) => {
      const checked = state.aiStudioReasoningEnabledTools.includes(tid);
      return `
        <label class="checkbox-inline" style="display:flex;align-items:center;gap:6px;min-width:0;overflow-wrap:anywhere;">
          <input
            type="checkbox"
            data-action="aistudio-reasoning-toggle-tool"
            data-reasoning-tool-id="${escapeHtml(tid)}"
            data-testid="aistudio-reasoning-tool-${escapeHtml(tid)}"
            ${checked ? "checked" : ""}
          />
          <span>${escapeHtml(AI_STUDIO_REASONING_TOOL_LABELS[tid])} (${escapeHtml(tid)})</span>
        </label>
      `;
    })
    .join("");

  const paramsHtml = `
    <div class="section-group" data-patch-key="aistudio-reasoning-params-${escapeHtml(activeModel.modelId)}" data-testid="aistudio-reasoning-params">
      ${
        supportsThinking
          ? `
            <div class="field-stack" data-patch-key="aistudio-reasoning-param-thinking">
              <label class="field-label" for="aistudio-reasoning-thinking-budget">思考预算（thinkingBudget）</label>
              <input id="aistudio-reasoning-thinking-budget" class="field-input" type="number" min="0" max="32768" value="${escapeHtml(state.aiStudioReasoningThinkingBudget)}" data-testid="aistudio-reasoning-thinking-budget" />
            </div>
          `
          : ""
      }
      ${
        supportsTemp
          ? `
            <div class="field-stack" data-patch-key="aistudio-reasoning-param-temp">
              <label class="field-label" for="aistudio-reasoning-temperature">采样温度（temperature）</label>
              <input id="aistudio-reasoning-temperature" class="field-input" type="number" min="0" max="2" step="0.1" value="${escapeHtml(state.aiStudioReasoningTemperature)}" data-testid="aistudio-reasoning-temperature" />
            </div>
          `
          : ""
      }
      ${
        supportsMatrix
          ? `
            <div class="field-stack" data-patch-key="aistudio-reasoning-param-matrix">
              <label class="field-label" for="aistudio-reasoning-matrix-mode">决策矩阵模式（decisionMatrixMode）</label>
              <select id="aistudio-reasoning-matrix-mode" class="field-select" data-testid="aistudio-reasoning-matrix-mode">
                <option value="weighted" ${state.aiStudioReasoningMatrixMode === "weighted" ? "selected" : ""}>weighted（加权排序）</option>
                <option value="pairwise" ${state.aiStudioReasoningMatrixMode === "pairwise" ? "selected" : ""}>pairwise（两两对比）</option>
                <option value="threshold" ${state.aiStudioReasoningMatrixMode === "threshold" ? "selected" : ""}>threshold（阈值筛查）</option>
              </select>
            </div>
          `
          : ""
      }
      <div class="field-stack" data-patch-key="aistudio-reasoning-param-tools">
        <span class="field-label">当前模型支持的工具（仅展示兼容项）</span>
        <div style="display:flex;flex-direction:column;gap:6px;" data-testid="aistudio-reasoning-supported-tools">
          ${toolsChecklistHtml}
        </div>
      </div>
    </div>
  `;

  const billingStripHtml = ai
    ? `
      <div class="aistudio-surface-strip" data-patch-key="aistudio-reasoning-billing" data-testid="aistudio-reasoning-billing-strip">
        <div class="row-nowrap" style="flex-wrap:wrap;gap:6px;">
          <span class="${ai.billingState === "free_tier_verified" ? "tag tag-ok" : ai.billingState === "paid_key_detected" ? "tag tag-danger" : "tag tag-warn"}" data-testid="aistudio-reasoning-billing-badge">${escapeHtml(ai.billingStateLabel)}</span>
          <span class="tag" data-testid="aistudio-reasoning-route-preview">${
            ai.billingState === "free_tier_verified"
              ? "受控本地验证"
              : ai.billingState === "paid_key_detected"
                ? "强制本地草稿"
                : "计费未知 → 转网页接手"
          }</span>
        </div>
        <div class="sub-text">付费 API 回退：0 · 工具调用扩权：false</div>
      </div>
    `
    : "";

  const errHtml = state.aiStudioReasoningError
    ? `<div class="notice notice-danger" role="alert" data-patch-key="aistudio-reasoning-error" data-testid="aistudio-reasoning-error">${escapeHtml(state.aiStudioReasoningError)}</div>`
    : "";
  const feedbackHtml = state.aiStudioReasoningFeedback
    ? `<div class="notice" role="status" data-patch-key="aistudio-reasoning-feedback" data-testid="aistudio-reasoning-feedback">${escapeHtml(state.aiStudioReasoningFeedback)}</div>`
    : "";

  // R23 (#71): 专用决策模型独立资格核验与受阻横幅（自然中文文案，零字面量工程标识）
  const liveStatusText = (s?: "NOT_RUN" | "verified") =>
    s === "verified" ? "已真实核验" : "待人工核验";
  const decisionEligibilityHtml = `
    <section class="notice ${decisionEligibility?.allowed ? "notice-ok" : "notice-warn"}" style="overflow-wrap:anywhere;word-break:break-word;" data-patch-key="aistudio-decision-eligibility" data-testid="aistudio-decision-eligibility-banner" data-eligibility-status="${escapeHtml(decisionEligibility?.status ?? (r04Unlocked ? "pending" : "blocked"))}">
      <div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;">
        <strong>专用决策模型访问核验（gemini-decision）</strong>
        <span class="${decisionEligibility?.allowed ? "tag tag-ok" : "tag tag-danger"}" data-testid="aistudio-decision-eligibility-badge">${
          decisionEligibility?.allowed ? "已核实可用" : "受阻"
        }</span>
        <span class="tag" data-testid="aistudio-decision-live-label">${escapeHtml(liveStatusText(decisionEligibility?.liveOnlineStatus))}</span>
      </div>
      <div class="sub-text" style="margin-top:4px;overflow-wrap:anywhere;">
        ${
          decisionEligibility
            ? escapeHtml(decisionEligibility.reason)
            : r04Unlocked
              ? "尚未核验当前账号是否可访问专用决策模型。请先点击下方核验按钮；缺失、无权或需付费项目时将保持受阻。"
              : "当前生产环境尚未解锁会员在线连接，专用决策模型暂保持受阻，禁止回退开发者付费 API。"
        }
      </div>
      <div class="sub-text" style="margin-top:2px;overflow-wrap:anywhere;" data-testid="aistudio-decision-no-fallback-warning">
        严禁用普通 Gemini 对话模型（如 gemini-2.5-pro / gemini-2.5-flash）冒充或模拟专用决策模型的评分。
      </div>
      <div class="action-row" style="flex-wrap:wrap;gap:6px;margin-top:6px;">
        <button
          type="button"
          class="btn-outline"
          data-action="aistudio-reasoning-check-eligibility"
          data-testid="aistudio-reasoning-eligibility-btn"
          ${state.busy ? "disabled" : ""}
        >核实专用决策模型资格</button>
      </div>
    </section>
  `;

  // R23 (#71): 多方案推理/专用决策会员通道运行结果卡片（含 actualModelId 归因、判断依据、对账、保存、交接）
  const memberRunCardHtml = memberActiveRun
    ? `
      <section class="card-section" style="max-width:100%;overflow-wrap:anywhere;word-break:break-word;" data-patch-key="aistudio-reasoning-member-result" data-testid="aistudio-reasoning-member-result" data-member-status="${escapeHtml(memberActiveRun.status)}">
        <div class="row-nowrap" style="flex-wrap:wrap;gap:6px;">
          <strong style="overflow-wrap:anywhere;">多方案比较结果 · ${escapeHtml(memberActiveRun.runId)}</strong>
          <span class="${
            memberActiveRun.status === "succeeded"
              ? "tag tag-ok"
              : memberActiveRun.status === "outcome_unknown"
                ? "tag tag-warn"
                : "tag tag-danger"
          }" data-testid="aistudio-reasoning-member-status-badge">${
            memberActiveRun.status === "succeeded"
              ? "已核验评分"
              : memberActiveRun.status === "outcome_unknown"
                ? "结果未明（禁止重投）"
                : "受阻"
          }</span>
          <span class="tag">${escapeHtml(liveStatusText(memberActiveRun.liveOnlineStatus))}</span>
        </div>
        <div class="sub-text" style="margin-top:4px;overflow-wrap:anywhere;" data-testid="aistudio-reasoning-actual-model">
          请求模型：<strong>${escapeHtml(memberActiveRun.requestedModelId)}</strong> · 实际调用模型：<strong>${escapeHtml(memberActiveRun.actualModelId ?? "未执行")}</strong> · 付费 API 回退：0 · 普通对话冒充：否
        </div>
        ${
          memberActiveRun.errorReason
            ? `<div class="notice ${memberActiveRun.status === "outcome_unknown" ? "notice-warn" : "notice-danger"}" role="alert" style="margin-top:6px;overflow-wrap:anywhere;" data-testid="aistudio-reasoning-member-error-reason">${escapeHtml(memberActiveRun.errorReason)}</div>`
            : ""
        }
        ${
          memberActiveRun.status === "succeeded" && memberActiveRun.evaluations.length > 0
            ? `
              <div class="sub-text" style="margin-top:6px;overflow-wrap:anywhere;" data-testid="aistudio-reasoning-comparison-rationale">
                <strong>综合依据：</strong>${escapeHtml(memberActiveRun.comparisonRationale)}
              </div>
              <ul class="flat-list" data-testid="aistudio-reasoning-evaluations">
                ${memberActiveRun.evaluations
                  .map(
                    (ev) => `
                      <li class="flat-item flat-item-subtle" style="overflow-wrap:anywhere;word-break:break-word;">
                        <div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;">
                          <span class="${ev.rank === 1 ? "tag tag-ok" : "tag"}">#${ev.rank}</span>
                          <strong>${escapeHtml(ev.label)}</strong>
                          <span class="sub-text">加权分：${ev.totalWeightedScore}</span>
                        </div>
                        <div class="sub-text">${escapeHtml(ev.summaryRationale)}</div>
                        <ul class="flat-list" style="margin-top:4px;">
                          ${ev.criterionScores
                            .map(
                              (sc) => `<li class="sub-text" style="overflow-wrap:anywhere;">${escapeHtml(sc.label)}（权重 ${sc.weight}）：${sc.score} 分（加权 ${sc.weightedScore}）— ${escapeHtml(sc.rationale)}</li>`,
                            )
                            .join("")}
                        </ul>
                      </li>
                    `,
                  )
                  .join("")}
              </ul>
            `
            : ""
        }
        <div class="action-row" style="flex-wrap:wrap;gap:6px;margin-top:6px;">
          ${
            memberActiveRun.reconcileRequired
              ? `<button type="button" class="btn-outline" data-action="aistudio-reasoning-member-reconcile" data-run-id="${escapeHtml(memberActiveRun.runId)}" data-testid="aistudio-reasoning-member-reconcile-btn" ${state.busy ? "disabled" : ""}>只读对账（不重投）</button>`
              : ""
          }
          <button
            type="button"
            class="btn-outline"
            data-action="aistudio-reasoning-member-save"
            data-run-id="${escapeHtml(memberActiveRun.runId)}"
            data-testid="aistudio-reasoning-member-save-btn"
            ${state.busy || memberActiveRun.status !== "succeeded" ? "disabled" : ""}
          >保存为本地成果</button>
          <button
            type="button"
            class="btn-outline"
            data-action="aistudio-reasoning-member-handoff"
            data-run-id="${escapeHtml(memberActiveRun.runId)}"
            data-testid="aistudio-reasoning-member-handoff-btn"
            ${state.busy || memberActiveRun.status !== "succeeded" ? "disabled" : ""}
          >选择性交接给 Agent</button>
        </div>
        ${
          memberActiveRun.artifactSha256
            ? `<div class="sub-text" style="margin-top:4px;overflow-wrap:anywhere;">已保存成果 · 校验摘要 ${escapeHtml(memberActiveRun.artifactSha256.slice(0, 12))}…</div>`
            : ""
        }
        ${
          memberHandoff
            ? `<div class="sub-text" style="margin-top:4px;overflow-wrap:anywhere;" data-testid="aistudio-reasoning-handoff-badge">已交接给 Agent（编号 ${escapeHtml(memberHandoff.handoffId)} · 不新增消费授权 · 实际模型 ${escapeHtml(memberHandoff.actualModelId)}）</div>`
            : ""
        }
      </section>
    `
    : "";

  const activeRunHtml = activeRun
    ? `
      <section class="card-section" data-patch-key="aistudio-reasoning-result" data-testid="aistudio-reasoning-result">
        <div class="row-nowrap" style="flex-wrap:wrap;gap:6px;">
          <strong style="overflow-wrap:anywhere;">运行结果 · ${escapeHtml(activeRun.runId)}</strong>
          <span class="${activeRun.downstreamBlocked ? "tag tag-danger" : "tag tag-ok"}" data-testid="aistudio-reasoning-downstream-badge">${activeRun.downstreamBlocked ? "已阻断下游" : "可继续下游"}</span>
        </div>
        <div class="sub-text" style="overflow-wrap:anywhere;">
          模型：${escapeHtml(activeRun.modelId)}（${escapeHtml(activeRun.modelCategoryLabel)}） · 路由：${escapeHtml(activeRun.executionRouteLabel)} · 付费 API 回退：${activeRun.paidApiFallbackCount} · 扩权：${String(activeRun.grantsNewSpendAuth)}
        </div>
        ${
          activeRun.errorCode
            ? `<div class="notice notice-danger" role="alert" data-testid="aistudio-reasoning-error-code">阻断错误码：${escapeHtml(activeRun.errorCode)}</div>`
            : ""
        }
        <div class="sub-text" style="overflow-wrap:anywhere;">
          <strong>条件：</strong>${escapeHtml(activeRun.conditions.join("；") || "无")}
        </div>
        <div class="sub-text" style="overflow-wrap:anywhere;">
          <strong>依据：</strong>${escapeHtml(activeRun.evidenceCriteria.join("；") || "无")}
        </div>
        <div class="sub-text" style="overflow-wrap:anywhere;">
          <strong>缺失项：</strong>${escapeHtml(activeRun.missingItems.join("；") || "无")}
        </div>
        <div class="sub-text" style="overflow-wrap:anywhere;" data-testid="aistudio-reasoning-schema-status">
          <strong>结构化校验：</strong>${activeRun.schemaValid ? "通过" : `失败（${escapeHtml(activeRun.schemaErrors.join("；"))}）`}
        </div>
        ${
          activeRun.citations.length > 0
            ? `
              <ul class="flat-list" data-testid="aistudio-reasoning-citations">
                ${activeRun.citations
                  .map(
                    (c) => `<li class="flat-item flat-item-subtle" style="overflow-wrap:anywhere;"><strong>${escapeHtml(c.sourceRef)}</strong> → ${escapeHtml(c.claimLink)}<div class="sub-text">${escapeHtml(c.excerpt)}</div></li>`,
                  )
                  .join("")}
              </ul>
            `
            : `<div class="sub-text">暂无可追踪引用。</div>`
        }
        ${
          activeRun.toolProposals.length > 0
            ? `
              <ul class="flat-list" data-testid="aistudio-reasoning-tool-proposals">
                ${activeRun.toolProposals
                  .map(
                    (p) => `
                      <li class="flat-item flat-item-subtle" style="overflow-wrap:anywhere;">
                        <span class="${p.allowed ? "tag tag-ok" : "tag tag-danger"}">${p.allowed ? "允许" : escapeHtml(p.errorCode ?? "已拒绝")}</span>
                        <strong>${escapeHtml(p.toolName)}</strong> · 扩权：false
                        <div class="sub-text">${escapeHtml(p.reason)}</div>
                      </li>
                    `,
                  )
                  .join("")}
              </ul>
            `
            : ""
        }
        ${
          activeRun.output
            ? `<pre style="white-space:pre-wrap;word-break:break-word;max-width:100%;font-size:11px;margin:6px 0;padding:8px;border-radius:6px;background:rgba(127,127,127,0.08);" data-testid="aistudio-reasoning-output-json">${escapeHtml(JSON.stringify(activeRun.output, null, 2))}</pre>`
            : ""
        }
        <div class="action-row" style="flex-wrap:wrap;gap:6px;">
          <button
            type="button"
            class="btn-outline"
            data-action="aistudio-reasoning-export"
            data-run-id="${escapeHtml(activeRun.runId)}"
            data-testid="aistudio-reasoning-export-btn"
            ${state.busy || !activeRun.schemaValid ? "disabled" : ""}
          >导出已校验 JSON</button>
          ${
            activeRun.exportedSha256
              ? `<span class="sub-text" style="overflow-wrap:anywhere;">SHA-256 ${escapeHtml(activeRun.exportedSha256.slice(0, 12))}…</span>`
              : ""
          }
        </div>
      </section>
    `
    : "";

  const historyHtml =
    recentRuns.length > 0
      ? `
        <section class="section-group" data-patch-key="aistudio-reasoning-history" data-testid="aistudio-reasoning-history">
          <div class="sub-text"><strong>近期运行记录（${recentRuns.length}）</strong></div>
          <ul class="flat-list">
            ${recentRuns
              .slice(0, 5)
              .map(
                (r) => `
                  <li class="flat-item flat-item-subtle" style="overflow-wrap:anywhere;">
                    <span class="${r.downstreamBlocked ? "tag tag-danger" : "tag tag-ok"}">${r.downstreamBlocked ? "阻断" : "通过"}</span>
                    <strong>${escapeHtml(r.modelId)}</strong> · ${escapeHtml(r.executionRouteLabel)} · 移除参数 ${r.strippedParamsCount}
                  </li>
                `,
              )
              .join("")}
          </ul>
        </section>
      `
      : "";

  return `
    <div class="section-group" style="max-width:100%;overflow-x:hidden;" data-patch-key="aistudio-reasoning-view-${toolId}" data-testid="aistudio-reasoning-view">
      <button type="button" class="btn-back" data-action="aistudio-back-catalog" id="btn-aistudio-back-catalog">
        ${renderIcon("back")}<span>全部功能</span>
      </button>
      <div class="section-group">
        <h2>${isToolsView ? "开发与工具" : "推理与决策"}</h2>
        <p>${isToolsView ? "结构化输出校验、引用追踪与权限边界。" : "区分普通推理模型与专门决策模型，展示条件、依据、评分标准与缺失项。"}</p>
      </div>
      ${billingStripHtml}
      <div class="field-stack">
        <label class="field-label" for="aistudio-reasoning-model-select">选择模型（切换时自动移除不兼容参数与工具）</label>
        <select id="aistudio-reasoning-model-select" class="field-select" style="width:100%;max-width:100%;" data-testid="aistudio-reasoning-model-select">
          ${modelOptionsHtml}
        </select>
      </div>
      <div class="notice" data-patch-key="aistudio-reasoning-model-badge" data-testid="aistudio-reasoning-model-badge" data-model-category="${escapeHtml(activeModel.category)}" data-is-release-gate="${String(activeModel.isReleaseGate)}">
        <div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;">
          <span class="${activeModel.category === "dedicated_decision" ? "tag tag-warn" : "tag tag-ok"}">${escapeHtml(activeModel.categoryLabel)}</span>
          ${
            activeModel.isOptionalExample
              ? `<span class="tag" data-testid="aistudio-reasoning-optional-example-badge">可选示例 · 非发布门槛</span>`
              : ""
          }
        </div>
        <div class="sub-text" style="margin-top:4px;overflow-wrap:anywhere;" data-testid="aistudio-tool-channel-disclaimer">${escapeHtml(activeModel.note)}（注：Gemini Decision 仅作专门决策模型示例，不单独设为发布门槛。）</div>
      </div>
      ${strippedBannerHtml}
      ${isToolsView ? renderAiStudioToolsMemberSection(state, snapshot) : ""}
      ${decisionEligibilityHtml}
      ${paramsHtml}
      <div class="composer-box" data-patch-key="aistudio-reasoning-form">
        <div class="field-stack">
          <label class="field-label" for="aistudio-reasoning-options">候选方案（id:方案名:说明，每行一套，至少 2 套）</label>
          <textarea id="aistudio-reasoning-options" class="field-textarea" style="width:100%;box-sizing:border-box;" data-testid="aistudio-reasoning-options">${escapeHtml(state.aiStudioReasoningOptionsDraft)}</textarea>
        </div>
        <div class="field-stack">
          <label class="field-label" for="aistudio-reasoning-conditions">约束条件（每行一条）</label>
          <textarea id="aistudio-reasoning-conditions" class="field-textarea" style="width:100%;box-sizing:border-box;" data-testid="aistudio-reasoning-conditions">${escapeHtml(state.aiStudioReasoningConditionsDraft)}</textarea>
        </div>
        <div class="field-stack">
          <label class="field-label" for="aistudio-reasoning-evidence">依据来源（每行一条）</label>
          <textarea id="aistudio-reasoning-evidence" class="field-textarea" style="width:100%;box-sizing:border-box;" data-testid="aistudio-reasoning-evidence">${escapeHtml(state.aiStudioReasoningEvidenceDraft)}</textarea>
        </div>
        <div class="field-stack">
          <label class="field-label" for="aistudio-reasoning-rubric">评分标准（key:标签:权重，每行一条）</label>
          <textarea id="aistudio-reasoning-rubric" class="field-textarea" style="width:100%;box-sizing:border-box;" data-testid="aistudio-reasoning-rubric">${escapeHtml(state.aiStudioReasoningRubricDraft)}</textarea>
        </div>
        <div class="field-stack">
          <label class="field-label" for="aistudio-reasoning-missing">已知缺失项（可选，每行一条）</label>
          <textarea id="aistudio-reasoning-missing" class="field-textarea" style="width:100%;box-sizing:border-box;" data-testid="aistudio-reasoning-missing">${escapeHtml(state.aiStudioReasoningMissingDraft)}</textarea>
        </div>
        <div class="field-stack">
          <label class="field-label" for="aistudio-reasoning-schema">结构化 JSON Schema（可选）</label>
          <textarea id="aistudio-reasoning-schema" class="field-textarea" style="width:100%;box-sizing:border-box;" data-testid="aistudio-reasoning-schema">${escapeHtml(state.aiStudioReasoningSchemaDraft)}</textarea>
        </div>
        <div class="field-stack">
          <label class="field-label" for="aistudio-reasoning-raw-output">待校验 JSON 输出（留空则生成受控示例）</label>
          <textarea id="aistudio-reasoning-raw-output" class="field-textarea" style="width:100%;box-sizing:border-box;" data-testid="aistudio-reasoning-raw-output" placeholder='{"modelId":"gemini-2.5-pro","summary":"..."}'>${escapeHtml(state.aiStudioReasoningRawOutputDraft)}</textarea>
        </div>
        <div class="field-stack">
          <label class="field-label" for="aistudio-reasoning-proposal">工具调用提案（可选，每行一个工具名）</label>
          <input id="aistudio-reasoning-proposal" class="field-input" style="width:100%;box-sizing:border-box;" data-testid="aistudio-reasoning-proposal" value="${escapeHtml(state.aiStudioReasoningProposalDraft)}" placeholder="例如 local_criteria_score 或 shell_exec" />
        </div>
        <div class="action-row" style="flex-wrap:wrap;gap:6px;">
          <button type="button" class="btn-solid" data-action="aistudio-reasoning-run" data-tool-id="${escapeHtml(toolId)}" data-testid="aistudio-reasoning-run-btn" ${state.busy ? "disabled" : ""}>运行受控评估与校验</button>
          <button type="button" class="btn-outline" data-action="aistudio-reasoning-compare-member" data-testid="aistudio-reasoning-compare-member-btn" ${state.busy ? "disabled" : ""}>${isDedicatedDecisionSelected ? "核验并执行专用决策评分" : "执行多方案推理比较"}</button>
          <button type="button" class="btn-outline" data-action="aistudio-reasoning-reconcile" data-testid="aistudio-reasoning-reconcile-btn" ${state.busy ? "disabled" : ""}>核对模型兼容性</button>
        </div>
      </div>
      ${errHtml}
      ${feedbackHtml}
      ${memberRunCardHtml}
      ${activeRunHtml}
      ${historyHtml}
      <p class="sub-text" style="overflow-wrap:anywhere;">本视图严格运行于零消费受控模式，不会调用开发者付费 API 或扩大授权边界。</p>
    </div>
  `;
}
