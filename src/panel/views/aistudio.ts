import { evaluateCapabilityCatalog, searchCapabilities } from "../../capabilities/index.js";
import { renderIcon, type IconName } from "../icons.js";
import { AISTUDIO_TOOLS, type AiStudioToolDef, type PanelViewState } from "../types.js";
import { escapeHtml, getPlatformSummary, safeRenderPlatformSection } from "../utils.js";
import type { CapabilityEntryView, HubSnapshot } from "../../shared/types.js";

function renderAiStudioDraftEditorForm(state: PanelViewState): string {
  const errHtml = state.aiStudioError
    ? `<div class="notice notice-danger" role="alert" data-testid="aistudio-draft-error">${escapeHtml(state.aiStudioError)}</div>`
    : "";

  const manifestItems = state.activeDraftDetail?.attachments ?? [];
  const manifestHtml =
    manifestItems.length > 0
      ? `
        <ul class="flat-list" data-testid="aistudio-attachment-manifest">
          ${manifestItems
            .map(
              (att) => `
              <li class="flat-item flat-item-subtle">
                <strong>${escapeHtml(att.fileName)}</strong>
                <div class="sub-text">仅本地预检 · 未上传 · SHA-256 ${escapeHtml(att.sha256.slice(0, 16))}…</div>
              </li>
            `,
            )
            .join("")}
        </ul>
      `
      : "";

  return `
    <form id="aistudio-draft-form" class="card-section" data-patch-key="aistudio-draft-form" data-testid="aistudio-draft-editor">
      <div class="row-nowrap">
        <h3>${state.editingDraftId ? "编辑本地草稿" : "新建本地草稿"}</h3>
        <button type="button" class="btn-link" data-action="aistudio-close-draft" data-testid="aistudio-close-draft-btn" ${state.busy ? "disabled" : ""}>关闭</button>
      </div>
      <p class="sub-text">仅保存在本机，不会自动上传文件或调用网页运行。</p>
      ${errHtml}
      <div class="field-stack">
        <label class="field-label" for="aistudio-draft-title">标题</label>
        <input id="aistudio-draft-title" class="field-input" type="text" maxlength="160" value="${escapeHtml(state.draftTitleInput)}" placeholder="例如：角色参考图分析" />
      </div>
      <div class="field-stack">
        <label class="field-label" for="aistudio-draft-model">目标模型</label>
        <input id="aistudio-draft-model" class="field-input" type="text" maxlength="120" value="${escapeHtml(state.draftModelInput)}" placeholder="gemini-2.5-pro" />
      </div>
      <div class="field-stack">
        <label class="field-label" for="aistudio-draft-prompt">提示词正文</label>
        <textarea id="aistudio-draft-prompt" class="field-textarea" placeholder="填写需要分析的内容或提问">${escapeHtml(state.draftPromptInput)}</textarea>
      </div>
      <div class="field-stack">
        <label class="field-label" for="aistudio-draft-attachments">本地参考文件（可选，每行一个路径，仅预检不上传）</label>
        <textarea id="aistudio-draft-attachments" class="field-textarea" placeholder="每行填写一个本地绝对路径">${escapeHtml(state.draftAttachmentsInput)}</textarea>
      </div>
      ${manifestHtml}
      <div class="action-row">
        <button type="submit" id="btn-aistudio-save-draft" class="btn-solid" data-testid="aistudio-save-draft-btn" ${state.busy ? "disabled" : ""}>保存草稿</button>
      </div>
    </form>
  `;
}

// V04 (#24) Resolve AI Studio capability entries from live snapshot.capabilityCatalog
function getAiStudioCapabilityEntries(snapshot: HubSnapshot): CapabilityEntryView[] {
  const catalog =
    snapshot.capabilityCatalog ??
    evaluateCapabilityCatalog({
      platforms: snapshot.platforms,
      aistudio: snapshot.aistudio,
      policy: snapshot.policy,
      evaluatedAt: snapshot.generatedAt,
    });
  return catalog.entries.filter((entry) => entry.platform === "aistudio");
}

function getToolIdFromCapability(entry: CapabilityEntryView): string {
  return entry.panelRoute.toolId ?? entry.id.replace(/^aistudio:/, "");
}

function getToolDefForId(toolId: string): AiStudioToolDef {
  return AISTUDIO_TOOLS.find((t) => t.id === toolId) ?? AISTUDIO_TOOLS[0]!;
}

function getIconForCapability(entry: CapabilityEntryView): IconName {
  if (entry.icon === "chat") return "chat";
  if (entry.icon === "image") return "image";
  if (entry.icon === "compare") return "compare";
  if (entry.icon === "mic") return "mic";
  if (entry.icon === "wave") return "wave";
  if (entry.icon === "music") return "music";
  if (entry.icon === "video") return "video";
  if (entry.icon === "code") return "code";
  if (entry.icon === "link") return "link";
  return "doc";
}

function getCapStatusTagClass(entry: CapabilityEntryView): string {
  if (entry.manualExecutable === "direct" && !entry.degraded) return "tag tag-ok";
  if (entry.manualExecutable === "repair_required" || entry.manualExecutable === "unavailable") {
    return "tag tag-warn";
  }
  return "tag";
}

function renderAiStudioToolEditor(state: PanelViewState, snapshot: HubSnapshot, toolId: string): string {
  const tool = getToolDefForId(toolId);
  const aiEntries = getAiStudioCapabilityEntries(snapshot);
  const capEntry = aiEntries.find((e) => getToolIdFromCapability(e) === tool.id);
  const ai = snapshot.aistudio;
  const draftValue = state.aiStudioToolDrafts[tool.id] ?? "";
  const paramMap = state.aiStudioToolParams[tool.id] ?? {};

  const selectsHtml = tool.paramGroups
    .map((group) => {
      const selected = paramMap[group.key] ?? group.options[0]!;
      return `
        <select aria-label="${escapeHtml(group.label)}" data-aistudio-tool-id="${escapeHtml(tool.id)}" data-aistudio-param-key="${escapeHtml(group.key)}">
          ${group.options
            .map(
              (opt) =>
                `<option value="${escapeHtml(opt)}" ${opt === selected ? "selected" : ""}>${escapeHtml(opt)}</option>`,
            )
            .join("")}
        </select>
      `;
    })
    .join("");

  const riskNotice =
    ai && ai.riskBlocks.length > 0
      ? `<div class="notice notice-warn" role="status">当前计费状态待确认，已阻止自动外发。您可以先保存草稿或自行前往网页完成。</div>`
      : "";

  const previewMsg = state.aiStudioPreviewMessage
    ? `<div class="notice" role="status">${escapeHtml(state.aiStudioPreviewMessage)}</div>`
    : "";

  // V04 (#24) Live capability metadata & honest action gating (zero fake Run buttons)
  const capMetaHtml = capEntry
    ? `
      <div class="cap-detail-meta" data-testid="aistudio-tool-capability-meta">
        <div class="cap-result-meta">
          <span class="tag">${escapeHtml(capEntry.platformLabel)}</span>
          <span class="${getCapStatusTagClass(capEntry)}">手动：${escapeHtml(capEntry.manualExecutableLabel)}</span>
          <span class="tag">Agent：${escapeHtml(capEntry.agentExecutableLabel)}</span>
        </div>
        <div><strong>单位：</strong>${escapeHtml(capEntry.unitLabel)}</div>
        <div><strong>模型：</strong>${escapeHtml(capEntry.models.join("、"))}</div>
        <div><strong>输入 / 输出：</strong>${escapeHtml(capEntry.inputs.join("、"))} → ${escapeHtml(capEntry.outputs.join("、"))}</div>
        <div><strong>账号条件：</strong>${escapeHtml(capEntry.accountRequirement)}</div>
        <div><strong>验证时间：</strong>${escapeHtml(capEntry.verifiedAt ?? "尚未核实")}</div>
        ${
          capEntry.channelDisclaimer
            ? `<div class="sub-text" data-testid="aistudio-tool-channel-disclaimer">${escapeHtml(capEntry.channelDisclaimer)}</div>`
            : ""
        }
        ${
          capEntry.blockedReason
            ? `<div class="notice notice-warn" role="status" data-testid="aistudio-tool-blocked-reason"><strong>当前限制：</strong>${escapeHtml(capEntry.blockedReason)}${capEntry.retestCondition ? `<div class="sub-text">复测条件：${escapeHtml(capEntry.retestCondition)}</div>` : ""}</div>`
            : ""
        }
      </div>
    `
    : "";

  const isRepairRequired = capEntry?.actionKind === "repair_connection";
  const isDraftOnly = capEntry ? capEntry.manualExecutable === "draft_only" : Boolean(tool.draftOnly);

  const primaryActionHtml = isRepairRequired
    ? `<button type="button" class="btn-outline" data-action="open-settings-section" data-section="diagnostics" data-testid="aistudio-tool-repair-btn">修复连接</button>`
    : `<button type="button" class="btn-solid" data-action="aistudio-save-tool-draft" data-tool-id="${escapeHtml(tool.id)}" data-testid="aistudio-tool-save-draft-btn" ${state.busy ? "disabled" : ""}>${renderIcon("save")}<span>保存草稿</span></button>`;

  return `
    <div class="section-group" data-patch-key="aistudio-tool-editor-${escapeHtml(tool.id)}">
      <button type="button" class="btn-back" data-action="aistudio-back-catalog" id="btn-aistudio-back-catalog">
        ${renderIcon("back")}<span>全部功能</span>
      </button>
      <div class="section-group">
        <h2>${escapeHtml(capEntry?.title ?? tool.title)}</h2>
        <p>${escapeHtml(capEntry?.subtitle ?? tool.subtitle)}</p>
      </div>
      ${capMetaHtml}
      ${tool.exampleNotice ? `<div class="notice">${escapeHtml(tool.exampleNotice)}</div>` : ""}
      ${riskNotice}
      ${previewMsg}
      <div class="composer-box">
        <textarea
          id="aistudio-tool-prompt"
          aria-label="${escapeHtml(capEntry?.title ?? tool.title)} 提示词"
          data-aistudio-tool-draft="${escapeHtml(tool.id)}"
          placeholder="${escapeHtml(tool.placeholder)}"
        >${escapeHtml(draftValue)}</textarea>
        <div class="composer-params">${selectsHtml}</div>
        <div class="row-nowrap">
          ${
            state.canOpenLinks && ai?.purePlaygroundUrl && !isRepairRequired
              ? `<button type="button" class="btn-link" data-action="open-link" data-url="${escapeHtml(ai.purePlaygroundUrl)}">去网页完成</button>`
              : `<span class="sub-text">${isRepairRequired ? "需先修复连接" : isDraftOnly ? "仅本地准备草稿" : "保留在本地草稿"}</span>`
          }
          ${primaryActionHtml}
        </div>
      </div>
      <p class="sub-text">在 AI Studio 中使用；不会自动切换到开发者付费 API 或 Flow 同名渠道。</p>
    </div>
  `;
}

export function renderAiStudioView(state: PanelViewState, snapshot: HubSnapshot): string {
  const body = safeRenderPlatformSection("aistudio", "AI Studio", () => {
    const plat = getPlatformSummary(snapshot, "aistudio");
    const ai = snapshot.aistudio;

    const platErrorBanner =
      plat?.error && plat.connectionStatus === "disconnected"
        ? `
          <div class="notice notice-danger" role="alert" data-testid="aistudio-error-banner">
            <strong>连接提示：</strong>${escapeHtml(plat.error.message)}
            <div class="sub-text">下一步：${escapeHtml(plat.error.nextAction)}</div>
          </div>
        `
        : "";

    if (plat?.error && plat.connectionStatus === "disconnected" && !ai) {
      return platErrorBanner;
    }

    if (state.selectedAiStudioToolId) {
      return `${platErrorBanner}${renderAiStudioToolEditor(state, snapshot, state.selectedAiStudioToolId)}`;
    }

    const query = state.aiStudioSearchQuery.trim();
    const aiEntries = getAiStudioCapabilityEntries(snapshot);
    const matched = searchCapabilities(aiEntries, query, { platform: "aistudio" }).map(
      (m) => m.entry,
    );

    const catalogHtml =
      matched.length > 0
        ? `<div class="slot-list" data-testid="aistudio-tool-catalog">${matched
            .map((entry) => {
              const toolId = getToolIdFromCapability(entry);
              const shortStatus =
                entry.manualExecutable === "direct"
                  ? "可用"
                  : entry.manualExecutable === "web_handoff"
                    ? "网页"
                    : entry.manualExecutable === "draft_only"
                      ? "草稿"
                      : entry.manualExecutable === "repair_required"
                        ? "修复"
                        : "受限";
              return `
              <button
                type="button"
                class="slot-btn"
                data-action="open-aistudio-tool"
                data-tool-id="${escapeHtml(toolId)}"
                data-cap-id="${escapeHtml(entry.id)}"
                data-testid="aistudio-tool-${escapeHtml(toolId)}"
              >
                ${renderIcon(getIconForCapability(entry))}
                <span class="slot-copy">
                  <strong class="slot-title">${escapeHtml(entry.title)}</strong>
                  <span class="slot-desc">${escapeHtml(entry.subtitle)} · ${escapeHtml(entry.unitLabel)}</span>
                </span>
                <span class="slot-tail" data-testid="aistudio-cap-status-${escapeHtml(toolId)}">${escapeHtml(shortStatus)}</span>
                ${renderIcon("next", "slot-chevron")}
              </button>
            `;
            })
            .join("")}</div>`
        : `<p class="sub-text">没有匹配的功能，试试搜索“配音”“生图”“推理”或“Nano Banana”。</p>`;

    const billingHeaderHtml = ai
      ? `
        <div class="row" data-patch-key="aistudio-status">
          <span class="tag ${ai.billingState === "free_tier_verified" ? "tag-ok" : ai.billingState === "paid_key_detected" ? "tag-danger" : "tag-warn"}" data-testid="aistudio-billing-badge">${escapeHtml(ai.billingStateLabel)}</span>
          ${
            state.canOpenLinks && ai.purePlaygroundUrl
              ? `<button type="button" class="btn-link" data-action="open-link" data-url="${escapeHtml(ai.purePlaygroundUrl)}" data-testid="aistudio-open-playground">打开普通 Playground</button>`
              : ""
          }
        </div>
      `
      : "";

    const riskBanner =
      ai && ai.riskBlocks.length > 0
        ? `
          <div class="notice notice-warn" role="status" data-testid="aistudio-risk-blocks">
            <strong>计费与权限待确认</strong>
            <ul class="flat-list">
              ${ai.riskBlocks.map((b) => `<li class="sub-text">${escapeHtml(b.title)}：${escapeHtml(b.reason)}</li>`).join("")}
            </ul>
            <div class="sub-text">付费 API 回退：${ai.counters.paidApiFallbackCount} · 已保留本地草稿</div>
          </div>
        `
        : "";

    const quotaSplitHtml = ai
      ? `
        <div class="sub-text" data-testid="aistudio-quota-split">
          网页可见限额：${escapeHtml(ai.webVisibleLimit.displayText)} · 本机今日计数：${ai.localDailyCountForModel.count} 次
        </div>
      `
      : "";

    const pendingHandoffs = ai?.pendingHandoffs ?? [];
    const handoffHint =
      pendingHandoffs.length > 0
        ? `
          <div class="notice notice-warn" role="status" data-testid="aistudio-pending-handoff">
            <strong>有 ${pendingHandoffs.length} 个步骤等待网页接手</strong>
            <div class="action-row">
              <button type="button" class="btn-outline" data-action="goto-handoff-task" data-handoff-ref="${escapeHtml(pendingHandoffs[0]!.handoffRef)}">前往任务中心导入</button>
            </div>
          </div>
        `
        : "";

    const drafts = ai?.drafts ?? [];
    const draftsListHtml =
      drafts.length > 0
        ? `<div class="slot-list" data-testid="aistudio-draft-list">${drafts
            .slice(0, 5)
            .map(
              (d) => `
              <button type="button" class="slot-btn" data-action="aistudio-reopen-draft" data-draft-id="${escapeHtml(d.draftId)}" data-testid="aistudio-reopen-draft" ${state.busy ? "disabled" : ""}>
                ${renderIcon("doc")}
                <span class="slot-copy">
                  <strong class="slot-title">${escapeHtml(d.title)}</strong>
                  <span class="slot-desc">${escapeHtml(d.targetModel)} · ${d.attachmentCount} 个本地附件 · ${d.viewState === "closed" ? "已关闭可找回" : "打开中"}</span>
                </span>
                ${renderIcon("next", "slot-chevron")}
              </button>
            `,
            )
            .join("")}</div>`
        : "";

    const draftSectionHtml = `
      <section class="section-group section-split" data-patch-key="aistudio-drafts">
        <div class="row-nowrap">
          <h3>本地草稿</h3>
          <button type="button" class="btn-outline" id="btn-aistudio-toggle-drafts" data-action="aistudio-new-draft" data-testid="aistudio-new-draft" ${state.busy ? "disabled" : ""}>${renderIcon("plus")}<span>新建草稿</span></button>
        </div>
        ${quotaSplitHtml}
        ${state.aiStudioEditorOpen ? renderAiStudioDraftEditorForm(state) : ""}
        ${draftsListHtml || (!state.aiStudioEditorOpen ? `<p class="sub-text">暂无已保存草稿。点击上方工具或新建草稿即可开始准备。</p>` : "")}
      </section>
    `;

    const autoCap = ai?.automationCapability;
    const autoCapHtml = autoCap
      ? `
        <details class="flat-details" data-patch-key="aistudio-auto-cap" data-testid="aistudio-auto-capability">
          <summary><span>自动分析与许可状态</span><span class="tag">${escapeHtml(autoCap.capabilityStatusLabel)}</span></summary>
          <div class="flat-item flat-item-subtle">
            <div class="sub-text">活跃许可 ${autoCap.activePermitsCount} · 待对账 ${autoCap.reconcilingPermitsCount} · 降级转人工 ${autoCap.fallbackToHandoffCount} · 已完成 ${autoCap.completedAutoCount}</div>
            ${autoCap.disabledReason ? `<div class="sub-text">${escapeHtml(autoCap.disabledReason)}</div>` : ""}
          </div>
        </details>
      `
      : "";

    return `
      <label class="search-box" data-patch-key="aistudio-search">
        ${renderIcon("search")}
        <input
          id="aistudio-tool-search"
          type="search"
          aria-label="搜索功能或模型"
          placeholder="搜索功能或模型（如配音、生图、推理）"
          value="${escapeHtml(state.aiStudioSearchQuery)}"
        />
      </label>
      ${platErrorBanner}
      ${billingHeaderHtml}
      ${riskBanner}
      ${handoffHint}
      ${catalogHtml}
      ${draftSectionHtml}
      ${autoCapHtml}
    `;
  });

  return `
    <div id="panel-aistudio" role="tabpanel" aria-labelledby="tab-aistudio" class="view-grid view-inner-constrained" data-patch-key="panel-aistudio" data-testid="platform-card-aistudio">
      ${body}
    </div>
  `;
}
