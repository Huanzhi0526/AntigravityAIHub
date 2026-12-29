import {
  AI_STUDIO_REASONING_CATEGORY_LABELS,
  AI_STUDIO_REASONING_TOOL_LABELS,
  type AiStudioReasoningModelSpec,
  type AiStudioReasoningToolId,
  type HubSnapshot,
} from "../../shared/types.js";
import { renderIcon } from "../icons.js";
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
      ${paramsHtml}
      <div class="composer-box" data-patch-key="aistudio-reasoning-form">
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
          <button type="button" class="btn-outline" data-action="aistudio-reasoning-reconcile" data-testid="aistudio-reasoning-reconcile-btn" ${state.busy ? "disabled" : ""}>核对模型兼容性</button>
        </div>
      </div>
      ${errHtml}
      ${feedbackHtml}
      ${activeRunHtml}
      ${historyHtml}
      <p class="sub-text" style="overflow-wrap:anywhere;">本视图严格运行于零消费受控模式，不会调用开发者付费 API 或扩大授权边界。</p>
    </div>
  `;
}
