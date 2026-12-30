import { renderIcon } from "../icons.js";
import type { PanelViewState, SettingsSectionId } from "../types.js";
import { escapeHtml, formatShortTimeWithSeconds } from "../utils.js";
import { renderAuthorizationGrantsSection } from "./budget-grants.js";
import { renderComponentMaintenanceSection } from "./settings-components.js";
import {
  GLOBAL_TOOLBOX_PROJECT_ID,
  PROJECT_SCOPE_KIND_LABELS,
  isGlobalToolboxId,
  type HubSnapshot,
  type PlanPreviewResult,
  type PolicyUnitBudgetView,
} from "../../shared/types.js";

function renderUnitBudgetRow(unit: PolicyUnitBudgetView): string {
  // V06 (#26): show 可用 / 已用 / 待结算 / 安全余量 / 限制来源 & cross-day unsettled warnings
  const bottleneckText = unit.effectiveBottleneckLabel ?? (unit.configured ? "已配置" : "未设定上限");
  const crossDayHtml = unit.crossDayUnsettledWarning
    ? `<div class="sub-text" data-testid="unit-crossday-warning-${escapeHtml(unit.platform)}-${escapeHtml(unit.unitKey)}">${escapeHtml(unit.crossDayUnsettledWarning)}</div>`
    : "";
  return `
    <div class="flat-item flat-item-subtle" data-testid="unit-budget-${escapeHtml(unit.platform)}-${escapeHtml(unit.unitKey)}">
      <div class="row-nowrap">
        <strong>${escapeHtml(unit.platformLabel.replace("Google ", ""))} · ${escapeHtml(unit.unitLabel)}</strong>
        <span class="tag ${unit.configured ? "tag-ok" : ""}">${unit.configured ? "已配置" : "未设定"}</span>
      </div>
      <div class="sub-text">可用：<strong>${escapeHtml(unit.allocatableDisplay)}</strong> · 已用 ${escapeHtml(unit.accountUsedDisplay)} · 待结算 ${escapeHtml(unit.accountReservedDisplay)} · 安全余量 ${escapeHtml(unit.safetyMarginDisplay)}</div>
      <div class="sub-text">限制来源：${escapeHtml(bottleneckText)} · 上限：账号 ${escapeHtml(unit.accountCycleLimitDisplay)} / 工作区 ${escapeHtml(unit.projectLimitDisplay)} / 单任务 ${escapeHtml(unit.taskLimitDisplay)}</div>
      ${crossDayHtml}
    </div>
  `;
}

// V06 (#26): Zero-spend quick preview form calling hub_plan directly from the sidebar
function renderQuickPreviewForm(state: PanelViewState): string {
  const plat = state.quickPreviewPlatform;
  const countLabel =
    plat === "flow" ? "生成张数" : plat === "colab" ? "最长分钟" : "提交次数";
  const upperLabel =
    plat === "flow" ? "单张积分上界" : plat === "colab" ? "CU 费率上界(/h)" : "模型标识";
  const errHtml = state.quickPreviewError
    ? `<div class="notice notice-danger" role="alert">${escapeHtml(state.quickPreviewError)}</div>`
    : "";
  return `
    <form id="budget-quick-preview-form" class="card-section" data-patch-key="quick-preview-form" data-testid="quick-preview-form">
      <h3>零消费预估</h3>
      <p class="sub-text">直接调用 hub_plan 预检：上传 0、预留 0、真实提交 0。未设预算也可查看预估与阻塞原因。</p>
      <div class="form-grid">
        <label class="field-stack">
          <span class="field-label">平台</span>
          <select class="field-input" id="quick-preview-platform" data-quick-preview="platform">
            <option value="flow" ${plat === "flow" ? "selected" : ""}>Flow 图片</option>
            <option value="colab" ${plat === "colab" ? "selected" : ""}>Colab 短任务</option>
            <option value="aistudio" ${plat === "aistudio" ? "selected" : ""}>AI Studio 分析</option>
          </select>
        </label>
        <label class="field-stack">
          <span class="field-label">${countLabel}</span>
          <input class="field-input" type="text" inputmode="numeric" id="quick-preview-count" data-quick-preview="count" value="${escapeHtml(state.quickPreviewCount)}" />
        </label>
      </div>
      <div class="form-grid">
        <label class="field-stack">
          <span class="field-label">${upperLabel}</span>
          ${
            plat === "aistudio"
              ? `<input class="field-input" type="text" id="quick-preview-model" data-quick-preview="modelId" value="${escapeHtml(state.quickPreviewModelId)}" placeholder="gemini-2.5-pro" />`
              : `<input class="field-input" type="text" inputmode="decimal" id="quick-preview-upper" data-quick-preview="unitUpperBound" value="${escapeHtml(state.quickPreviewUnitUpperBound)}" />`
          }
        </label>
        <label class="field-stack">
          <span class="field-label">任务目标</span>
          <input class="field-input" type="text" id="quick-preview-goal" data-quick-preview="goal" value="${escapeHtml(state.quickPreviewGoal)}" placeholder="快速零消费预检" />
        </label>
      </div>
      ${errHtml}
      <div class="action-row">
        <button type="submit" id="btn-budget-quick-preview" data-testid="btn-budget-quick-preview" class="btn-solid" ${state.busy ? "disabled" : ""}>零消费预估</button>
        <button type="button" class="btn-outline" data-action="toggle-quick-preview">收起</button>
      </div>
    </form>
  `;
}

function renderPolicyForm(state: PanelViewState): string {
  const f = state.policyForm;
  return `
    <form id="policy-proposal-form" class="card-section" data-patch-key="policy-form" data-testid="policy-proposal-form">
      <h3>编辑上限与授权</h3>
      <p class="sub-text">全局工具箱与工作区共用同一账号上限；工作区/单任务只能收紧。收紧与撤销立即生效；提额、换号或扩权须由本人确认。</p>
      <div class="form-grid">
        <label class="field-stack">
          <span class="field-label">账号别名</span>
          <input class="field-input" type="text" data-policy-field="accountAlias" value="${escapeHtml(f.accountAlias)}" placeholder="脱敏别名" />
        </label>
        <label class="field-stack">
          <span class="field-label">输出子目录</span>
          <input class="field-input" type="text" data-policy-field="outputDirScope" value="${escapeHtml(f.outputDirScope)}" />
        </label>
      </div>
      <div class="checkbox-row">
        <label class="check-label"><input type="checkbox" data-policy-field="allowColab" ${f.allowColab ? "checked" : ""} /><span>Colab</span></label>
        <label class="check-label"><input type="checkbox" data-policy-field="allowFlow" ${f.allowFlow ? "checked" : ""} /><span>Flow</span></label>
        <label class="check-label"><input type="checkbox" data-policy-field="allowAiStudio" ${f.allowAiStudio ? "checked" : ""} /><span>AI Studio</span></label>
      </div>
      <div class="form-grid">
        <label class="field-stack">
          <span class="field-label">Colab 账号 CU</span>
          <input class="field-input" type="text" inputmode="decimal" data-policy-field="colabCuAccount" value="${escapeHtml(f.colabCuAccount)}" placeholder="不设限" />
        </label>
        <label class="field-stack">
          <span class="field-label">Colab 单任务 CU</span>
          <input class="field-input" type="text" inputmode="decimal" data-policy-field="colabCuTask" value="${escapeHtml(f.colabCuTask)}" placeholder="不设限" />
        </label>
        <label class="field-stack">
          <span class="field-label">Flow 账号积分</span>
          <input class="field-input" type="text" inputmode="numeric" data-policy-field="flowCreditsAccount" value="${escapeHtml(f.flowCreditsAccount)}" placeholder="不设限" />
        </label>
        <label class="field-stack">
          <span class="field-label">Flow 单任务积分</span>
          <input class="field-input" type="text" inputmode="numeric" data-policy-field="flowCreditsTask" value="${escapeHtml(f.flowCreditsTask)}" placeholder="不设限" />
        </label>
      </div>
      <label class="field-stack">
        <span class="field-label">变更说明</span>
        <input class="field-input" type="text" data-policy-field="reason" value="${escapeHtml(f.reason)}" placeholder="可选" />
      </label>
      <div class="action-row">
        <button type="submit" id="btn-submit-proposal" class="btn-solid" ${state.busy ? "disabled" : ""}>提交提案</button>
        <button type="button" class="btn-outline" data-action="submit-tighten" ${state.busy ? "disabled" : ""}>立即收紧</button>
      </div>
    </form>
  `;
}

function getPlanSubmitButtonLabel(plan: PlanPreviewResult): string {
  const mode = plan.executionTruth?.overallMode;
  if (mode === "real_exec") return "提交真实执行";
  if (mode === "mixed") return "提交混合渠道执行";
  if (mode === "web_handoff") return "提交网页人工接手";
  if (mode === "readonly_only") return "提交只读检查";
  if (mode === "draft_only") return "保存本地草稿";
  if (mode === "simulated_only") return "提交模拟执行";
  return "提交执行";
}

function renderPlanCard(state: PanelViewState, plan: PlanPreviewResult): string {
  const truth = plan.executionTruth;
  const overallMode = truth?.overallMode ?? "simulated_only";
  const mayCharge = Boolean(truth?.mayIncurRealCharge);
  const submitLabel = getPlanSubmitButtonLabel(plan);
  const stepChannelsHtml = plan.steps
    .map((s) => {
      const info = s.executionChannelInfo;
      if (!info) return "";
      return `<li class="sub-text" data-testid="plan-step-channel-${escapeHtml(plan.planId)}-${escapeHtml(s.stepId)}">${escapeHtml(s.title)}：${escapeHtml(info.channelLabel)} · ${info.possibleCharge ? "可能真实扣用" : "零真实扣用"}</li>`;
    })
    .filter(Boolean)
    .join("");

  // V06 (#26): render per-unit shortfall hints ("还差 X 单位") + actionable buttons
  const unitCostsHtml = plan.costSummaryByUnit
    .map((u) => {
      const bottleneckSuffix = u.effectiveBottleneckLabel ? ` · 限制：${u.effectiveBottleneckLabel}` : "";
      if (u.shortfallMinor > 0) {
        const hint = u.shortfallHintDisplay ?? `还差 ${u.shortfallDisplay}`;
        return `<li class="sub-text" data-testid="plan-shortfall-${escapeHtml(plan.planId)}-${escapeHtml(u.unitKey)}">${escapeHtml(u.platformLabel.replace("Google ", ""))} · ${escapeHtml(u.unitLabel)}：预估 ${escapeHtml(u.estimatedUpperBoundDisplay)} / 可用 ${escapeHtml(u.effectiveAllocatableDisplay)} · <strong>缺口：${escapeHtml(hint)}</strong>${escapeHtml(bottleneckSuffix)}</li>`;
      }
      return `<li class="sub-text">${escapeHtml(u.platformLabel.replace("Google ", ""))} · ${escapeHtml(u.unitLabel)}：预估 ${escapeHtml(u.estimatedUpperBoundDisplay)} / 可用 ${escapeHtml(u.effectiveAllocatableDisplay)}${escapeHtml(bottleneckSuffix)}</li>`;
    })
    .join("");
  const hasShortfall = plan.costSummaryByUnit.some((u) => u.shortfallMinor > 0 || !u.withinBudget);

  return `
    <div class="flat-item flat-item-subtle" data-testid="plan-item-${escapeHtml(plan.planId)}" data-plan-id="${escapeHtml(plan.planId)}">
      <div class="row-nowrap">
        <strong>${escapeHtml(plan.goal)}</strong>
        <span class="tag ${plan.canDispatch ? "tag-ok" : "tag-warn"}">${plan.canDispatch ? "可派发" : "已拦截"}</span>
      </div>
      ${
        truth
          ? `<div class="sub-text" data-testid="plan-truth-${escapeHtml(plan.planId)}">${escapeHtml(truth.overallLabel)} · ${mayCharge ? "可能真实扣用" : "零真实扣用"}</div>`
          : ""
      }
      <div class="sub-text">计划 ${escapeHtml(plan.planId)} · 步骤 ${plan.steps.length} · 零消费预检（上传 0 / 预留 0 / 提交 0）</div>
      ${unitCostsHtml ? `<ul class="flat-list">${unitCostsHtml}</ul>` : ""}
      ${stepChannelsHtml ? `<ul class="flat-list">${stepChannelsHtml}</ul>` : ""}
      ${
        hasShortfall && state.canCallServerTools
          ? `<div class="action-row" data-testid="plan-shortfall-actions-${escapeHtml(plan.planId)}">
              <button type="button" class="btn-outline" data-action="hint-reduce-usage" ${state.busy ? "disabled" : ""}>减少用量</button>
              <button type="button" class="btn-outline" data-action="hint-adjust-limit" ${state.busy ? "disabled" : ""}>调整上限</button>
            </div>`
          : ""
      }
      ${
        state.canCallServerTools && plan.canDispatch
          ? `<div class="action-row"><button type="button" class="btn-solid" data-action="submit-plan" data-plan-id="${escapeHtml(plan.planId)}" data-policy-version="${plan.policyVersion}" data-overall-mode="${escapeHtml(overallMode)}" data-may-charge="${mayCharge ? "true" : "false"}" ${state.busy ? "disabled" : ""}>${escapeHtml(submitLabel)}</button></div>`
          : ""
      }
    </div>
  `;
}

function renderBudgetSection(state: PanelViewState, snapshot: HubSnapshot): string {
  const proposalsHtml =
    snapshot.policy.pendingProposals.length > 0
      ? `<div class="section-group" data-testid="pending-proposals">${snapshot.policy.pendingProposals
          .map(
            (prop) => `
            <div class="priority-card priority-card-warn" data-testid="proposal-${escapeHtml(prop.proposalId)}">
              <div class="priority-title">待本人确认提案（${escapeHtml(prop.proposalId)}）</div>
              <p class="sub-text">${escapeHtml(prop.reason)}</p>
              ${
                prop.scopeLabel || prop.cycleKey || prop.inFlightReservedSummary
                  ? `<div class="sub-text" data-testid="proposal-meta-${escapeHtml(prop.proposalId)}">范围：${escapeHtml(prop.scopeLabel ?? "当前上下文")}${prop.cycleKey ? ` · 周期：${prop.cycleType === "monthly" ? "按月" : "按日"}（${escapeHtml(prop.cycleKey)}）` : ""}${prop.inFlightReservedSummary ? ` · ${escapeHtml(prop.inFlightReservedSummary)}` : ""}</div>`
                  : ""
              }
              <ul class="flat-list" data-testid="proposal-diffs">
                ${prop.diffs
                  .map(
                    (d) =>
                      `<li class="sub-text">[${d.riskLevel === "widening" ? "放宽/提额" : "收紧"}] ${escapeHtml(d.label)}：${escapeHtml(d.before)} → ${escapeHtml(d.after)}</li>`,
                  )
                  .join("")}
              </ul>
              ${
                state.canCallServerTools
                  ? `<div class="action-row">
                      <button type="button" class="btn-solid" data-action="confirm-proposal" data-proposal-id="${escapeHtml(prop.proposalId)}" data-base-version="${prop.basePolicyVersion}" data-challenge-token="${escapeHtml(prop.challengeToken)}" ${!prop.challengeToken || state.busy ? "disabled" : ""}>本人核对并确认生效</button>
                      <button type="button" class="btn-outline" data-action="reject-proposal" data-proposal-id="${escapeHtml(prop.proposalId)}" data-base-version="${prop.basePolicyVersion}" ${state.busy ? "disabled" : ""}>拒绝</button>
                    </div>`
                  : ""
              }
            </div>
          `,
          )
          .join("")}</div>`
      : "";

  const budgets = snapshot.policy.budgets;
  const budgetsHtml =
    budgets.length > 0
      ? `<div class="section-group">${budgets.map(renderUnitBudgetRow).join("")}</div>`
      : `<p class="sub-text">暂未设定分平台上限。未设预算也可点击「零消费预估」查看预估用量；额外付费已关闭，禁止回退付费 API。</p>`;

  const plansHtml =
    snapshot.policy.recentPlans.length > 0
      ? `<section class="section-group section-split" data-testid="plan-preview-section"><h3>最近预检计划</h3>${snapshot.policy.recentPlans
          .slice(0, 5)
          .map((p) => renderPlanCard(state, p))
          .join("")}</section>`
      : "";

  const dirsHtml =
    snapshot.policy.allowedInputDirs.length > 0
      ? `<ul class="flat-list" data-testid="allowed-dirs-list">${snapshot.policy.allowedInputDirs
          .map((d) => `<li class="sub-text">${escapeHtml(d.label)}</li>`)
          .join("")}</ul>`
      : "";

  const scriptsHtml =
    snapshot.policy.approvedScripts.length > 0
      ? `<ul class="flat-list" data-testid="approved-scripts-list">${snapshot.policy.approvedScripts
          .map((s) => `<li class="sub-text">${escapeHtml(s.label)} · ${s.status === "verified" ? "SHA-256 一致" : escapeHtml(s.statusNote)}</li>`)
          .join("")}</ul>`
      : "";

  const historyHtml =
    snapshot.policy.changeHistory.length > 0
      ? `<ul class="flat-list" data-testid="policy-history-list">${snapshot.policy.changeHistory
          .slice(0, 10)
          .map((h) => `<li class="sub-text">v${h.policyVersion} · ${escapeHtml(h.changeKind === "proposal_approved" ? "本人核准生效" : h.changeKind === "proposal_rejected" ? "本人拒绝提案" : h.changeKind === "tightened" ? "立即收紧" : "撤销授权")} — ${escapeHtml(h.summary)}</li>`)
          .join("")}</ul>`
      : "";

  const autonomyVerdict = snapshot.autonomyVerdict ?? snapshot.lifecycle?.autonomyVerdict;
  const verdictHtml = autonomyVerdict
    ? `<div class="notice" data-testid="budget-real-autonomy-verdict">${escapeHtml(autonomyVerdict.dualLayerSummaryBanner)}${
        autonomyVerdict.realAutonomyBlockers.length > 0
          ? `<div class="sub-text">${escapeHtml(autonomyVerdict.realAutonomyBlockers.join("；"))}</div>`
          : ""
      }</div>`
    : "";

  const scopeText = snapshot.activeProject
    ? isGlobalToolboxId(snapshot.activeProject.projectId)
      ? "全局工具箱（两端共享账号预算）"
      : `${snapshot.activeProject.alias}（仅可收紧共享账号预算）`
    : "全局工具箱（两端共享账号预算）";

  return `
    <section class="section-group" data-patch-key="settings-budget" data-testid="panel-budget">
      <div class="card-section" data-testid="policy-summary-card">
        <div class="key-val-row"><span class="key">预算范围</span><span class="val" data-testid="policy-scope-label">${escapeHtml(scopeText)}</span></div>
        <div class="key-val-row"><span class="key">策略版本</span><span class="val">策略 v${snapshot.policy.policyVersion}${snapshot.policy.revoked ? " · 已撤销授权" : ""}</span></div>
        <div class="key-val-row"><span class="key">默认保存位置</span><span class="val">${escapeHtml(snapshot.policy.outputDirScope || "AIHub/outputs")}</span></div>
        <div class="key-val-row"><span class="key">付费边界</span><span class="val">额外付费已关闭 · 禁止回退付费 API</span></div>
        <div class="key-val-row"><span class="key">绑定账号</span><span class="val" data-testid="policy-account-alias">${escapeHtml(snapshot.policy.accountAlias ?? "未绑定")}</span></div>
      </div>
      ${proposalsHtml}
      <div class="action-row">
        ${
          state.canCallServerTools
            ? `<button type="button" id="btn-toggle-policy-form" class="btn-outline" data-action="toggle-policy-form" ${state.busy ? "disabled" : ""}>${state.showPolicyForm ? "收起编辑" : "调整上限"}</button>
               <button type="button" id="btn-toggle-quick-preview" data-testid="btn-toggle-quick-preview" class="btn-outline" data-action="toggle-quick-preview" ${state.busy ? "disabled" : ""}>${state.showQuickPreviewForm ? "收起预估" : "零消费预估"}</button>
               <button type="button" id="btn-revoke-policy" class="btn-danger" data-action="revoke-policy" ${state.busy ? "disabled" : ""}>撤销授权</button>`
            : `<span class="sub-text">当前为只读预览模式。</span>`
        }
      </div>
      ${state.showPolicyForm ? renderPolicyForm(state) : ""}
      ${state.showQuickPreviewForm ? renderQuickPreviewForm(state) : ""}
      <div class="section-group section-split">
        <h3>分平台预算</h3>
        ${budgetsHtml}
      </div>
      ${dirsHtml ? `<div class="section-group section-split"><h3>允许外发目录</h3>${dirsHtml}</div>` : ""}
      ${scriptsHtml ? `<div class="section-group section-split"><h3>已核准脚本</h3>${scriptsHtml}</div>` : ""}
      ${plansHtml}
      ${renderAuthorizationGrantsSection(state, snapshot)}
      ${historyHtml ? `<div class="section-group section-split"><h3>变更历史</h3>${historyHtml}</div>` : ""}
      ${verdictHtml}
    </section>
  `;
}

function renderDiagnosticsSection(state: PanelViewState, snapshot: HubSnapshot): string {
  const bridge = snapshot.panelBridge;
  const bridgeRows = bridge
    ? `
      <div class="key-val-row"><span class="key">握手声明 UI 扩展</span><span class="val">${bridge.handshakeUiCapable ? "是" : "否"}</span></div>
      <div class="key-val-row"><span class="key">握手声明右侧栏</span><span class="val">${bridge.handshakeAuxPaneCapable ? "是" : "否"}</span></div>
      <div class="key-val-row"><span class="key">面板实时连接</span><span class="val">${bridge.liveConnected ? "已连接" : "未回包"}</span></div>
      <div class="key-val-row"><span class="key">实际工作模式</span><span class="val mono-text">${escapeHtml(bridge.effectiveMode)}</span></div>
    `
    : `<div class="key-val-row"><span class="key">宿主模式</span><span class="val mono-text">${escapeHtml(snapshot.host.uiRenderMode)}</span></div>`;

  const depRows = snapshot.platforms
    .map((p) => {
      if (p.id === "aistudio") {
        const autoCap = snapshot.aistudio?.automationCapability;
        const bridgeLabel = autoCap
          ? autoCap.capabilityStatusLabel
          : p.connectionStatusLabel;
        return `<div class="key-val-row" data-testid="dep-row-aistudio"><span class="key">${escapeHtml(p.displayName)}（桥接）</span><span class="val">${escapeHtml(bridgeLabel)}</span></div>`;
      }
      const dep = p.dependency;
      let depText = p.connectionStatusLabel;
      if (dep) {
        const toolLabel = dep.toolName ?? dep.name ?? "";
        const detected = dep.detectedVersion ?? dep.version ?? null;
        if (dep.installed) {
          const verPart = detected ? ` v${detected}` : "";
          const statusPart =
            dep.versionStatus === "version_mismatch"
              ? `（版本不匹配，期望 v${dep.expectedVersion ?? "已固定"}）`
              : dep.versionStatus === "pinned_match"
                ? "（版本匹配）"
                : dep.versionStatus === "version_unknown"
                  ? "（版本待核验）"
                  : dep.versionStatus === "disabled"
                    ? "（已禁用）"
                    : "";
          depText = `${toolLabel ? `${toolLabel} ` : ""}已安装${verPart}${statusPart}`;
        } else {
          depText = `${toolLabel ? `${toolLabel} ` : ""}未安装`;
        }
      }
      return `<div class="key-val-row" data-testid="dep-row-${escapeHtml(p.id)}"><span class="key">${escapeHtml(p.displayName)}</span><span class="val">${escapeHtml(depText)}</span></div>`;
    })
    .join("");

  const exportBlock = state.diagnosticsExport
    ? `
      <div class="notice notice-ok" data-testid="diagnostics-export-result">
        <strong>已导出脱敏诊断</strong>
        <div class="sub-text">${escapeHtml(state.diagnosticsExport.summary)}</div>
        <div class="sub-text">0 凭据 / 0 提示词原文 / 0 跨项目 · 0 敏感路径</div>
        ${
          state.diagnosticsExport.exportedFile
            ? `<div class="sub-text mono-text">${escapeHtml(state.diagnosticsExport.exportedFile.relativePath)}</div>`
            : `<div class="sub-text">内存脱敏摘要（未写入工作区）</div>`
        }
      </div>
    `
    : "";

  const errBlock = state.diagnosticsError
    ? `<div class="notice notice-danger" role="alert">${escapeHtml(state.diagnosticsError)}</div>`
    : "";

  return `
    <section class="section-group" data-patch-key="settings-diagnostics" data-testid="settings-diagnostics-section">
      <div class="card-section">
        <h3>宿主与桥接状态</h3>
        ${bridgeRows}
        <div class="key-val-row"><span class="key">服务版本</span><span class="val">v${escapeHtml(snapshot.hubVersion)} · 状态 v${snapshot.stateVersion}</span></div>
      </div>
      <div class="card-section">
        <h3>平台依赖检查</h3>
        ${depRows}
      </div>
      ${errBlock}
      ${exportBlock}
      ${
        state.canCallServerTools && snapshot.activeProject
          ? `<div class="action-row"><button type="button" id="btn-export-diagnostics" data-testid="btn-export-diagnostics" class="btn-outline" data-action="export-diagnostics" ${state.busy ? "disabled" : ""}>导出脱敏诊断</button></div>`
          : `<p class="sub-text">请先进入全局工具箱或选定旧项目记录后导出脱敏诊断。</p>`
      }
    </section>
  `;
}

function renderMaintenanceSection(state: PanelViewState, snapshot: HubSnapshot): string {
  const preview = state.cleanupPreview;
  const previewHtml = preview
    ? `
      <div class="notice notice-warn" data-testid="cleanup-preview-panel">
        <strong>清理预览</strong>
        <div class="sub-text">${escapeHtml(preview.summary)}</div>
        <div class="sub-text">可清理：任务 <span data-testid="preview-cleanable-jobs">${preview.cleanable.cleanableJobCount}</span> · 事件 <span data-testid="preview-cleanable-events">${preview.cleanable.cleanableEventCount}</span> · 草稿 <span data-testid="preview-cleanable-drafts">${preview.cleanable.cleanableClosedDraftCount}</span> · 已完结提案 ${preview.cleanable.cleanableResolvedProposalCount}</div>
        <div class="sub-text">受保护：活动/待接手 <span data-testid="preview-protected-active">${preview.protectedItems.activeJobs.length}</span> · 待对账/未结算预留 <span data-testid="preview-protected-reconciling">${preview.protectedItems.reconcilingJobs.length} / ${preview.protectedItems.unsettledReservationJobs.length}</span> · 未释放实例 <span data-testid="preview-protected-unreleased">${preview.protectedItems.unreleasedResources.length}</span></div>
        <div class="sub-text" data-testid="cleanup-preview-preserved-files">磁盘用户素材零删除（保留 ${preview.preservedUserArtifacts.length} 份）</div>
        <div class="action-row">
          ${
            preview.hasCleanableItems
              ? `<button type="button" id="btn-confirm-cleanup" data-testid="btn-confirm-cleanup" class="btn-danger" data-action="execute-cleanup" data-preview-token="${escapeHtml(preview.previewToken)}" ${state.busy ? "disabled" : ""}>确认清理</button>`
              : ""
          }
          <button type="button" class="btn-outline" data-action="cancel-cleanup-preview">取消</button>
        </div>
      </div>
    `
    : "";

  const cleanupResult = state.lastCleanupResult
    ? `<div class="notice notice-ok" data-testid="cleanup-execute-result">${escapeHtml(state.lastCleanupResult.summary)}</div>`
    : "";

  const lc = state.lifecyclePreflight?.lifecycle ?? snapshot.lifecycle;
  const lifecycleHtml = lc
    ? `
      <div class="card-section" data-testid="lifecycle-preflight-card">
        <h3>升级与卸载预检</h3>
        <div class="key-val-row"><span class="key">插件版本</span><span class="val" data-testid="lifecycle-package-version">v${escapeHtml(lc.packageInfo.version)} · Schema v${lc.packageInfo.databaseSchemaVersion}</span></div>
        <div class="key-val-row"><span class="key">打包与隔离验证</span><span class="val" data-testid="lifecycle-isolated-status">已验证（隔离目录，零触碰主配置）</span></div>
        <div class="key-val-row"><span class="key">真实桌面主环境安装</span><span class="val" data-testid="lifecycle-real-desktop-status">${escapeHtml(lc.packageInfo.realDesktopHostLoadStatus)}</span></div>
        <div class="key-val-row"><span class="key">真实平台在线消费</span><span class="val" data-testid="lifecycle-real-spend-status">${escapeHtml(lc.packageInfo.realPlatformSpendStatus)}</span></div>
        <div class="key-val-row"><span class="key">卸载状态</span><span class="val" data-testid="lifecycle-uninstall-status">${escapeHtml(lc.uninstallReadiness.statusLabel)}</span></div>
        ${
          lc.migrationLockdown?.active
            ? `<div class="notice notice-danger" data-testid="lifecycle-migration-lockdown-banner">迁移失败保护态（MIGRATION_LOCKDOWN）：已禁止新任务提交，请先只读对账再安全回退至 v${escapeHtml(lc.migrationLockdown.fromVersion)}。</div>`
            : ""
        }
        ${
          lc.postRollbackReconcile?.pending
            ? `<div class="notice notice-warn" data-testid="lifecycle-post-rollback-banner">回退后待对账：请重启兼容版服务完成启动对账并核清原任务后再恢复派发。</div>`
            : ""
        }
        ${
          lc.uninstallReadiness.blockingCode === "RELEASE_PENDING"
            ? `<div class="notice notice-danger" data-testid="lifecycle-uninstall-blocked-banner">存在未释放实例（RELEASE_PENDING），卸载前请先核实释放或签署交还接管。</div>`
            : ""
        }
        <div class="sub-text">${escapeHtml(lc.upgradeReadiness.recommendation)}</div>
        <details class="flat-details" open>
          <summary><span>查看维护边界明细</span></summary>
          <div class="sub-text" data-testid="lifecycle-artifacts-guarantee">${escapeHtml(lc.uninstallReadiness.userArtifactsGuarantee)}</div>
          <div class="sub-text" data-testid="lifecycle-credentials-note">${escapeHtml(lc.uninstallReadiness.externalCredentialsUntouchedNote)}</div>
          <ul class="flat-list">
            ${lc.capabilityMatrix
              .map(
                (entry) => `
                <li class="flat-item flat-item-subtle" data-testid="capability-matrix-${escapeHtml(entry.target)}">
                  <strong>${escapeHtml(entry.displayName)}</strong>
                  <div class="sub-text">${escapeHtml(entry.currentStageLabel)}</div>
                  <div class="sub-text">${escapeHtml(entry.externalToolBoundary)}</div>
                </li>
              `,
              )
              .join("")}
          </ul>
        </details>
      </div>
    `
    : "";

  return `
    <section class="section-group" data-patch-key="settings-maintenance" data-testid="settings-maintenance-section">
      ${previewHtml}
      ${cleanupResult}
      <div class="action-row">
        ${
          state.canCallServerTools && snapshot.activeProject
            ? `<button type="button" id="btn-budget-preview-cleanup" data-testid="btn-preview-cleanup" class="btn-outline" data-action="preview-cleanup" ${state.busy ? "disabled" : ""}>预览安全清理</button>`
            : ""
        }
        ${
          state.canCallServerTools
            ? `<button type="button" id="btn-lifecycle-preflight" data-testid="btn-lifecycle-preflight" class="btn-outline" data-action="lifecycle-preflight" ${state.busy ? "disabled" : ""}>刷新维护预检</button>`
            : ""
        }
      </div>
      ${lifecycleHtml}
      ${renderComponentMaintenanceSection(state, snapshot)}
    </section>
  `;
}

function renderProjectSection(state: PanelViewState, snapshot: HubSnapshot): string {
  const active = snapshot.activeProject;
  const inLegacyOrBound = Boolean(active && !isGlobalToolboxId(active.projectId));
  const projects = snapshot.legacyProjects ?? snapshot.availableProjects;
  const listHtml =
    projects.length > 0
      ? `
        <div class="slot-list">
          ${projects
            .map((p) => {
              const scopeLabel = p.scopeKind ? ` · ${PROJECT_SCOPE_KIND_LABELS[p.scopeKind]}` : "";
              return `
              <button
                type="button"
                class="slot-btn project-option"
                data-action="select-project"
                data-project-id="${escapeHtml(p.projectId)}"
                ${state.busy ? "disabled" : ""}
              >
                ${renderIcon("folder")}
                <span class="slot-copy">
                  <strong class="slot-title">${escapeHtml(p.alias)}${escapeHtml(scopeLabel)}${active?.projectId === p.projectId ? "（当前）" : ""}</strong>
                  <span class="slot-desc">${escapeHtml(formatShortTimeWithSeconds(p.updatedAt))}</span>
                </span>
                ${renderIcon("next", "slot-chevron")}
              </button>
            `;
            })
            .join("")}
        </div>
      `
      : `<p class="sub-text">暂无已登记历史记录。</p>`;

  const detectedWs = snapshot.detectedWorkspace;
  const wsCardHtml = detectedWs?.available
    ? `<div class="sub-text">检测到的工作区：${escapeHtml(detectedWs.alias ?? "当前目录")}（${escapeHtml(detectedWs.note)}）</div>`
    : `<div class="sub-text" data-testid="workspace-detect-fallback-note">未绑定或未识别到工作区时，全局工具箱仍可正常使用并保存成果至默认目录。</div>`;

  // V05 (#25): Global toolbox default save directory configuration & per-task workspace binding notice
  const storage = snapshot.workspaceStorage;
  const storageLabel = storage?.defaultSaveDirLabel ?? "<toolbox-default>/toolbox-outputs";
  const storageModeLabel = storage?.configuredCustomDir ? "已自定义" : "工具箱默认";
  const storageCardHtml = `
    <div class="card-section" data-patch-key="toolbox-storage-card" data-testid="toolbox-storage-card">
      <h3>全局默认保存位置</h3>
      <div class="key-val-row"><span class="key">当前目录</span><span class="val mono-text" data-testid="toolbox-default-dir-label">${escapeHtml(storageLabel)}</span></div>
      <div class="key-val-row"><span class="key">模式</span><span class="val">${escapeHtml(storageModeLabel)} · 副本记录 ${storage?.recentCopiesCount ?? 0} 条 · 单任务关联 ${storage?.recentBindingsCount ?? 0} 条</span></div>
      <p class="sub-text">单次复制到工作区或另存副本均保留原件，不会改变此处默认目录；任务关联工作区仅对该任务生效，不影响全局默认模式或其他任务。</p>
      ${state.toolboxStorageError ? `<div class="notice notice-danger" role="alert" data-testid="toolbox-storage-error">${escapeHtml(state.toolboxStorageError)}</div>` : ""}
      ${state.toolboxStorageMessage ? `<div class="notice notice-ok" role="status" data-testid="toolbox-storage-message">${escapeHtml(state.toolboxStorageMessage)}</div>` : ""}
      ${
        state.canCallServerTools
          ? `<form id="toolbox-default-dir-form" data-testid="toolbox-default-dir-form" class="action-row">
              <input id="toolbox-default-dir-input" data-testid="toolbox-default-dir-input" class="field-input" type="text" maxlength="512" value="${escapeHtml(state.toolboxDefaultDirDraft)}" placeholder="输入本地可写绝对目录路径" style="flex:1 1 160px" />
              <button type="button" id="btn-save-default-dir" data-action="save-default-dir" data-testid="btn-save-default-dir" class="btn-solid" ${state.busy ? "disabled" : ""}>保存默认目录</button>
            </form>`
          : ""
      }
    </div>
  `;

  return `
    <section class="section-group" data-patch-key="settings-project" data-testid="project-selector">
      <div class="card-section">
        <h3>当前上下文</h3>
        <div class="key-val-row"><span class="key">归属</span><span class="val" data-testid="settings-active-project-name">${escapeHtml(active ? active.alias : "全局工具箱")}</span></div>
        ${active ? `<div class="key-val-row"><span class="key">输出位置</span><span class="val">${escapeHtml(active.outputDirLabel)}</span></div>` : ""}
        ${wsCardHtml}
        ${
          inLegacyOrBound && state.canCallServerTools
            ? `<div class="action-row"><button type="button" class="btn-outline" data-testid="btn-return-global-toolbox" data-action="select-project" data-project-id="${GLOBAL_TOOLBOX_PROJECT_ID}" ${state.busy ? "disabled" : ""}>返回全局工具箱</button></div>`
            : ""
        }
      </div>
      ${storageCardHtml}
      <div class="section-group">
        <h3>查阅或切换旧项目记录</h3>
        ${listHtml}
      </div>
      <form id="register-project-form" class="card-section">
        <label class="field-label" for="project-alias-input">新建或按别名关联（可选）</label>
        <div class="action-row">
          <input id="project-alias-input" class="field-input" type="text" maxlength="64" value="${escapeHtml(state.aliasDraft)}" placeholder="例如：角色素材实验" style="flex:1 1 160px" />
          <button type="submit" class="btn-solid" ${state.busy ? "disabled" : ""}>关联</button>
        </div>
      </form>
    </section>
  `;
}

export function renderSettingsView(state: PanelViewState, snapshot: HubSnapshot): string {
  const sections: ReadonlyArray<{ id: SettingsSectionId; label: string }> = [
    { id: "budget", label: "预算" },
    { id: "diagnostics", label: "诊断" },
    { id: "maintenance", label: "维护" },
    { id: "project", label: "项目" },
  ];

  const segmented = `
    <div class="segment" role="group" aria-label="设置分类" data-patch-key="settings-segment">
      ${sections
        .map(
          (s) =>
            `<button type="button" class="segment-btn ${state.settingsSection === s.id ? "on" : ""}" aria-pressed="${state.settingsSection === s.id ? "true" : "false"}" data-action="settings-set-section" data-section="${s.id}">${s.label}</button>`,
        )
        .join("")}
    </div>
  `;

  let bodyHtml = "";
  switch (state.settingsSection) {
    case "diagnostics":
      bodyHtml = renderDiagnosticsSection(state, snapshot);
      break;
    case "maintenance":
      bodyHtml = renderMaintenanceSection(state, snapshot);
      break;
    case "project":
      bodyHtml = renderProjectSection(state, snapshot);
      break;
    case "budget":
    default:
      bodyHtml = renderBudgetSection(state, snapshot);
      break;
  }

  return `
    <div id="panel-settings" role="tabpanel" aria-label="设置" class="view-grid view-inner-constrained" data-patch-key="panel-settings" data-testid="panel-settings">
      <button type="button" class="btn-back" data-action="return-main-tab" id="btn-settings-back">
        ${renderIcon("back")}<span>返回</span>
      </button>
      <h2>设置</h2>
      ${segmented}
      ${bodyHtml}
    </div>
  `;
}
