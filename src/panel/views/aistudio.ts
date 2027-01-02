import { studioWorkbench } from "./studio-workbench.js";
import { evaluateCapabilityCatalog, searchCapabilities } from "../../capabilities/index.js";
import { renderAiStudioExperimentsView } from "./aistudio-experiments.js";
import { renderIcon, type IconName } from "../icons.js";
// V22 (#42): Dedicated audio transcription & timestamped summary view
import { renderAiStudioAudioView } from "./aistudio-audio.js";
// V21 (#41): Dedicated speech synthesis panel view
import { renderAiStudioSpeechView } from "./aistudio-speech.js";
// V23 (#43)
import { renderAiStudioReasoningView } from "./aistudio-reasoning.js";
import { AISTUDIO_TOOLS, type AiStudioToolDef, type PanelViewState } from "../types.js";
import { renderAiStudioImageView } from "./aistudio-image.js";
// R04 (#52): Minimal hook for AI Studio feasibility verdict & 7-check matrix card
import { renderAiStudioFeasibilityCard } from "./aistudio-feasibility.js";
// R20 (#68): Minimal hook for zero-server Native Messaging member connection card
import { renderAiStudioConnectionCard } from "./aistudio-connection.js";
// R21 (#69): Minimal hook for Gemini continuous chat dual-stage gates, stop & reconcile controls
import { renderAiStudioChatMemberControls } from "./aistudio-chat-controls.js";
import { escapeHtml, getPlatformSummary, safeRenderPlatformSection } from "../utils.js";
import {
  AI_STUDIO_CHAT_CHANNEL_LABELS,
  AI_STUDIO_SURFACE_STATE_LABELS,
  type AiStudioChatChannelMode,
  type AiStudioOverviewDetail,
  type AiStudioSurfaceVerificationState,
  type CapabilityEntryView,
  type HubSnapshot,
} from "../../shared/types.js";

// V18 (#38): Resolve explicit 4-state AI Studio surface verification badge (backward-compatible)
function resolveSurfaceVerification(ai: AiStudioOverviewDetail): {
  state: AiStudioSurfaceVerificationState;
  label: string;
  tagClass: string;
} {
  let surfaceState: AiStudioSurfaceVerificationState;
  if (ai.surfaceVerificationState) {
    surfaceState = ai.surfaceVerificationState;
  } else if (ai.billingState === "paid_key_detected" || ai.pageMode === "api_key_page") {
    surfaceState = "paid_risk_blocked";
  } else if (
    ai.billingState === "free_tier_verified" &&
    ai.pageMode === "playground_normal" &&
    ai.riskBlocks.length === 0
  ) {
    surfaceState = "playground_free_verified";
  } else if (
    ai.billingState === "free_tier_verified" &&
    ai.pageMode === "specialized_tool" &&
    ai.riskBlocks.length === 0
  ) {
    surfaceState = "specialized_tool_verified";
  } else {
    surfaceState = "billing_or_identity_unknown";
  }
  const label = ai.surfaceVerificationLabel ?? AI_STUDIO_SURFACE_STATE_LABELS[surfaceState];
  const tagClass =
    surfaceState === "playground_free_verified" || surfaceState === "specialized_tool_verified"
      ? "tag tag-ok"
      : surfaceState === "paid_risk_blocked"
        ? "tag tag-danger"
        : "tag tag-warn";
  return { state: surfaceState, label, tagClass };
}

function getSanitizedEntryUrl(ai: AiStudioOverviewDetail | undefined, toolId?: string): string {
  if (ai?.sanitizedEntryUrl && ai.pageMode === "specialized_tool") {
    return ai.sanitizedEntryUrl;
  }
  if (toolId === "speech") return "https://aistudio.google.com/generate-speech";
  if (toolId === "image") return "https://aistudio.google.com/generate-image";
  if (toolId === "music") return "https://aistudio.google.com/lyria";
  if (toolId === "video") return "https://aistudio.google.com/generate-video";
  if (toolId === "audio") return "https://aistudio.google.com/audio";
  return ai?.purePlaygroundUrl || "https://aistudio.google.com/prompts/new_chat";
}

function renderSurfaceStatusStrip(
  state: PanelViewState,
  ai: AiStudioOverviewDetail,
  options: { testId?: string; includeEntryLink?: boolean; toolId?: string } = {},
): string {
  const badge = resolveSurfaceVerification(ai);
  const entryUrl = getSanitizedEntryUrl(ai, options.toolId);
  const testId = options.testId ?? "aistudio-surface-status";
  const isMainStrip = testId === "aistudio-surface-status";
  return `
    <div class="aistudio-surface-strip" data-patch-key="${escapeHtml(testId)}" data-testid="${escapeHtml(testId)}" data-surface-state="${escapeHtml(badge.state)}">
      <div class="row-nowrap">
        <span class="${badge.tagClass}" data-testid="${isMainStrip ? "aistudio-surface-badge" : "aistudio-tool-surface-badge"}">${escapeHtml(badge.label)}</span>

      </div>
      <div class="sub-text">
        <span data-testid="${isMainStrip ? "aistudio-billing-badge" : "aistudio-tool-billing-badge"}">${escapeHtml(ai.billingStateLabel)}</span> · 目标账号：${escapeHtml(ai.accountAlias || "未绑定")} · 付费 API 回退：${ai.counters.paidApiFallbackCount} · ${escapeHtml(ai.pageModeLabel)}
      </div>
    </div>
  `;
}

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
        <button type="button" id="btn-aistudio-save-draft" class="btn-solid" data-action="aistudio-save-draft-btn" data-testid="aistudio-save-draft-btn" ${state.busy ? "disabled" : ""}>保存草稿</button>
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

function hasAiStudioProductionBridge(ai: AiStudioOverviewDetail | undefined): boolean {
  const cap = ai?.automationCapability;
  if (!cap) return false;
  return Boolean(
    cap.liveOnlinePlaygroundVerified &&
      cap.bridgeConnected &&
      cap.bridgeKind === "host_browser_adapter" &&
      cap.autoRunEnabled &&
      cap.permitBindingReliable &&
      cap.antiDuplicateGuardAvailable,
  );
}

// V19 (#39): Multi-turn Gemini chat detail view (ONLY replaces `chat` tool; other 8 tools unchanged)
function renderAiStudioChatView(state: PanelViewState, snapshot: HubSnapshot): string {
  const ai = snapshot.aistudio;
  const hasProdBridge = hasAiStudioProductionBridge(ai);
  const sessions = snapshot.aistudioChatSessions ?? [];
  const activeSession = state.aiStudioChatSession;
  const selectedModel = state.aiStudioChatModelId || activeSession?.modelId || "gemini-2.5-pro";
  const selectedMode: AiStudioChatChannelMode = state.aiStudioChatMode;
  const liveAccount =
    ai?.hasObservation && ai.accountAlias !== "未绑定" && ai.accountAlias !== "未知"
      ? ai.accountAlias
      : null;
  const effectiveAccount = liveAccount ?? activeSession?.accountAlias ?? ai?.accountAlias ?? "未绑定";

  const modelChanged = Boolean(
    activeSession && activeSession.turnCount > 0 && selectedModel !== activeSession.modelId,
  );
  const accountChanged = Boolean(
    activeSession &&
      activeSession.turnCount > 0 &&
      liveAccount &&
      activeSession.accountAlias !== "未绑定" &&
      liveAccount !== activeSession.accountAlias,
  );
  const needsFork = modelChanged || accountChanged;

  const sessionOptionsHtml = [
    `<option value="" ${!activeSession ? "selected" : ""}>（新会话 / 未选择）</option>`,
    ...sessions.map(
      (s) =>
        `<option value="${escapeHtml(s.chatSessionId)}" ${activeSession?.chatSessionId === s.chatSessionId ? "selected" : ""}>${escapeHtml(s.title)} · ${escapeHtml(s.modelId)} · ${s.turnCount} 条</option>`,
    ),
  ].join("");

  const disclosure = state.aiStudioChatDisclosure;
  const attachmentLines = state.aiStudioChatAttachmentsInput
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const disclosureHtml = disclosure
    ? `
      <div class="aistudio-surface-strip" data-patch-key="aistudio-chat-disclosure" data-testid="aistudio-chat-presend-disclosure">
        <div class="sub-text"><strong>发送前预检：</strong>账号 ${escapeHtml(disclosure.accountAlias)} · 模型 ${escapeHtml(disclosure.modelId)} · 渠道 ${escapeHtml(disclosure.channelModeLabel)}</div>
        <div class="sub-text">附件 ${disclosure.attachedFiles.length} 个 · 历史上下文 ${disclosure.priorTurnsIncludedCount} 条 · 预计 tokens ${disclosure.estimatedInputTokens} / ${disclosure.maxContextTokens} · 本机计数 ${disclosure.localCounterCurrent} → ${disclosure.localCounterProjected} · 付费 API 回退：0</div>
        <div class="sub-text">${escapeHtml(disclosure.excludedUnselectedNotice)} · 不含其他会话。</div>
        ${
          disclosure.attachedFiles.length > 0
            ? `<ul class="flat-list">${disclosure.attachedFiles
                .map(
                  (att) =>
                    `<li class="sub-text">${escapeHtml(att.fileName)} · 仅本地预检 · SHA-256 ${escapeHtml(att.sha256.slice(0, 12))}…</li>`,
                )
                .join("")}</ul>`
            : ""
        }
        ${
          disclosure.blockingReasons.length > 0
            ? `<div class="notice notice-warn" role="status">${disclosure.blockingReasons.map((r) => `<div>${escapeHtml(r)}</div>`).join("")}</div>`
            : ""
        }
      </div>
    `
    : `
      <div class="aistudio-surface-strip" data-patch-key="aistudio-chat-disclosure" data-testid="aistudio-chat-presend-disclosure">
        <div class="sub-text"><strong>发送前确认：</strong>账号 ${escapeHtml(effectiveAccount)} · 模型 ${escapeHtml(selectedModel)} · 渠道 ${escapeHtml(AI_STUDIO_CHAT_CHANNEL_LABELS[selectedMode])} · 拟附带 ${attachmentLines.length} 个文件 · 付费 API 回退：0</div>
        <div class="sub-text">仅包含显式填写的本地授权附件；不包含未选文件与其他会话。</div>
      </div>
    `;

  const forkWarningHtml = needsFork
    ? `
      <div class="notice notice-warn" role="status" data-patch-key="aistudio-chat-context-warning" data-testid="aistudio-chat-context-warning">
        <strong>上下文保护提示：</strong>${
          accountChanged
            ? `检测到账号变化（原会话：${escapeHtml(activeSession!.accountAlias)}，当前：${escapeHtml(liveAccount!)}）。`
            : `检测到模型变化（原会话：${escapeHtml(activeSession!.modelId)}，当前：${escapeHtml(selectedModel)}）。`
        }为保护旧上下文与隐私，已禁止直接覆盖原会话。
        <div class="action-row">
          <button type="button" class="btn-outline" data-action="aistudio-chat-fork-session" data-testid="aistudio-chat-fork-btn" ${state.busy ? "disabled" : ""}>新建分支会话</button>
        </div>
      </div>
    `
    : "";

  const threadTurns = activeSession?.turns ?? [];
  const threadHtml =
    threadTurns.length > 0
      ? `
        <div class="section-group" data-patch-key="aistudio-chat-thread" data-testid="aistudio-chat-thread">
          ${threadTurns
            .map((turn) => {
              const isAssistant = turn.role === "assistant";
              const originBadge = `<span class="tag" data-testid="aistudio-chat-origin-${escapeHtml(turn.turnId)}">${escapeHtml(turn.executionOriginLabel)}</span>`;
              const statusTag =
                turn.status === "reconciling"
                  ? `<span class="tag tag-danger">${escapeHtml(turn.statusLabel)}</span>`
                  : turn.status === "waiting_handoff"
                    ? `<span class="tag tag-warn">${escapeHtml(turn.statusLabel)}</span>`
                    : `<span class="tag tag-ok">${escapeHtml(turn.statusLabel)}</span>`;
              const attHtml =
                turn.attachments.length > 0
                  ? `<div class="sub-text">附件：${turn.attachments.map((a) => `${escapeHtml(a.fileName)} (${escapeHtml(a.sha256.slice(0, 8))}…)`).join("、")}</div>`
                  : "";
              const importHtml =
                !isAssistant && (turn.status === "waiting_handoff" || turn.status === "draft")
                  ? `
                    <div class="field-stack" data-testid="aistudio-chat-import-box-${escapeHtml(turn.turnId)}">
                      <label class="field-label" for="aistudio-chat-import-${escapeHtml(turn.turnId)}">导入网页回答（仅接续本轮）</label>
                      <textarea
                        id="aistudio-chat-import-${escapeHtml(turn.turnId)}"
                        class="field-textarea"
                        data-chat-import-turn-id="${escapeHtml(turn.turnId)}"
                        data-testid="aistudio-chat-import-input-${escapeHtml(turn.turnId)}"
                        placeholder="粘贴在 Gemini 网页获得的回答正文"
                      >${escapeHtml(state.aiStudioChatImportDrafts[turn.turnId] ?? "")}</textarea>
                      <div class="action-row">
                        <button type="button" class="btn-outline" data-action="aistudio-chat-import-reply" data-turn-id="${escapeHtml(turn.turnId)}" data-testid="aistudio-chat-import-btn-${escapeHtml(turn.turnId)}" ${state.busy ? "disabled" : ""}>导入网页回答</button>
                      </div>
                    </div>
                  `
                  : "";
              const reconcilingHtml =
                turn.status === "reconciling"
                  ? `<div class="notice notice-danger" role="alert">此轮提交状态待对账，请勿重复提交。${turn.errorMessage ? escapeHtml(turn.errorMessage) : ""}</div>`
                  : "";
              const replyActionsHtml = isAssistant
                ? `
                  <div class="action-row" data-testid="aistudio-chat-reply-actions-${escapeHtml(turn.turnId)}">
                    <button type="button" class="btn-outline" data-action="aistudio-chat-copy-reply" data-turn-id="${escapeHtml(turn.turnId)}" data-testid="aistudio-chat-copy-${escapeHtml(turn.turnId)}">${state.aiStudioChatCopiedTurnId === turn.turnId ? "已复制" : "复制"}</button>
                    <button type="button" class="btn-outline" data-action="aistudio-chat-save-reply" data-turn-id="${escapeHtml(turn.turnId)}" data-testid="aistudio-chat-save-${escapeHtml(turn.turnId)}" ${state.busy ? "disabled" : ""}>保存回答</button>
                    <button type="button" class="btn-solid" data-action="aistudio-chat-share-reply" data-turn-id="${escapeHtml(turn.turnId)}" data-testid="aistudio-chat-share-${escapeHtml(turn.turnId)}" ${state.busy ? "disabled" : ""}>仅将此回答交给 Agent</button>
                  </div>
                  ${turn.savedFileName ? `<div class="sub-text" data-testid="aistudio-chat-saved-badge-${escapeHtml(turn.turnId)}">已保存：${escapeHtml(turn.savedFileName)}（SHA-256 ${escapeHtml((turn.savedSha256 ?? "").slice(0, 12))}…）</div>` : ""}
                  ${turn.sharedRef ? `<div class="sub-text" data-testid="aistudio-chat-shared-badge-${escapeHtml(turn.turnId)}">已受限共享：${escapeHtml(turn.sharedRef)}（仅含此条回答）</div>` : ""}
                `
                : "";
              return `
                <article class="card-section" data-testid="aistudio-chat-turn-${escapeHtml(turn.turnId)}" data-turn-role="${turn.role}">
                  <div class="row-nowrap">
                    <strong>${isAssistant ? "Gemini" : "我"} · 第 ${turn.turnIndex} 轮</strong>
                    <span>${originBadge} ${statusTag}</span>
                  </div>
                  <div class="chat-turn-content">${escapeHtml(turn.content)}</div>
                  ${attHtml}
                  ${reconcilingHtml}
                  ${importHtml}
                  ${replyActionsHtml}
                </article>
              `;
            })
            .join("")}
        </div>
      `
      : `<p class="sub-text" data-patch-key="aistudio-chat-thread" data-testid="aistudio-chat-empty">尚无对话轮次。可先在下方输入问题并添加授权附件，支持受控侧栏对话、网页接手导入与本地草稿。</p>`;

  const errHtml = state.aiStudioChatError
    ? `<div class="notice notice-danger" role="alert" data-patch-key="aistudio-chat-error" data-testid="aistudio-chat-error">${escapeHtml(state.aiStudioChatError)}</div>`
    : "";
  const feedbackHtml = state.aiStudioChatFeedback
    ? `<div class="notice" role="status" data-patch-key="aistudio-chat-feedback" data-testid="aistudio-chat-feedback">${escapeHtml(state.aiStudioChatFeedback)}</div>`
    : "";

  return `
    <div class="section-group" data-patch-key="aistudio-chat-view" data-testid="aistudio-chat-view">
      <button type="button" class="btn-back" data-action="aistudio-back-catalog" id="btn-aistudio-back-catalog">
        ${renderIcon("back")}<span>全部功能</span>
      </button>
      <div class="section-group">
        <h2>对话与分析</h2>
        <p>Gemini · 选择模型与系统指令，添加授权图文/文档并连续追问。</p>
      </div>
      ${ai ? renderSurfaceStatusStrip(state, ai, { testId: "aistudio-tool-surface-status", includeEntryLink: true, toolId: "chat" }) : ""}
      ${renderAiStudioChatMemberControls({
        memberStatus: snapshot.aistudioMemberChatStatus,
        activeSession,
        busy: state.busy,
      })}
      <div class="row-nowrap">
        <select id="aistudio-chat-session-select" aria-label="切换 Gemini 会话" data-testid="aistudio-chat-session-select">${sessionOptionsHtml}</select>
        <button type="button" class="btn-outline" data-action="aistudio-chat-new-session" data-testid="aistudio-chat-new-session-btn" ${state.busy ? "disabled" : ""}>新建会话</button>
      </div>
      ${
        activeSession?.parentSessionId
          ? `<div class="sub-text" data-testid="aistudio-chat-fork-lineage">分支自会话 ${escapeHtml(activeSession.parentSessionId)}（原会话第 ${activeSession.forkedAtTurnCount} 条时保护分支）</div>`
          : ""
      }
      <div class="composer-params">
        <select id="aistudio-chat-model" aria-label="对话模型" data-testid="aistudio-chat-model-select">
          <option value="gemini-2.5-pro" ${selectedModel === "gemini-2.5-pro" ? "selected" : ""}>gemini-2.5-pro</option>
          <option value="gemini-2.5-flash" ${selectedModel === "gemini-2.5-flash" ? "selected" : ""}>gemini-2.5-flash</option>
        </select>
        <select id="aistudio-chat-mode" aria-label="执行渠道" data-testid="aistudio-chat-mode-select">
          <option value="local_draft" ${selectedMode === "local_draft" ? "selected" : ""}>本地草稿</option>
          <option value="web_handoff" ${selectedMode === "web_handoff" ? "selected" : ""}>网页接手</option>
          <option value="direct_controlled" ${selectedMode === "direct_controlled" ? "selected" : ""}>受控侧栏对话</option>
        </select>
      </div>
      <details class="flat-details" data-testid="aistudio-chat-system-details">
        <summary><span>系统指令（可选）</span></summary>
        <div class="field-stack">
          <textarea id="aistudio-chat-system-instruction" class="field-textarea" data-testid="aistudio-chat-system-instruction" placeholder="设定角色、输出风格或分析约束">${escapeHtml(state.aiStudioChatSystemInstruction)}</textarea>
        </div>
      </details>
      ${forkWarningHtml}
      ${
        state.inPlaceNextStepNotice && state.inPlaceNextStepNotice.platform === "aistudio"
          ? `<div class="notice notice-warn" role="status" data-testid="aistudio-in-place-guidance">
              <div class="row-nowrap">
                <strong>${escapeHtml(state.inPlaceNextStepNotice.title)}</strong>
                <button type="button" class="btn-link" data-action="r01-dismiss-notice">收起</button>
              </div>
              <p class="sub-text">${escapeHtml(state.inPlaceNextStepNotice.detail)}</p>
            </div>`
          : ""
      }
      ${errHtml}
      ${feedbackHtml}
      ${threadHtml}
      ${disclosureHtml}
      <div class="composer-box" data-patch-key="aistudio-chat-composer">
        <div class="field-stack">
          <label class="field-label" for="aistudio-chat-attachments">授权附件（每行一个绝对路径，仅按模型白名单预检）</label>
          <textarea id="aistudio-chat-attachments" class="field-textarea" data-testid="aistudio-chat-attachments-input" placeholder="支持 TXT / MD / JSON / CSV / PDF / PNG / JPEG / WebP">${escapeHtml(state.aiStudioChatAttachmentsInput)}</textarea>
        </div>
        <div class="field-stack">
          <label class="field-label" for="aistudio-chat-prompt">提问或连续追问</label>
          <textarea id="aistudio-chat-prompt" class="field-textarea" data-testid="aistudio-chat-prompt-input" placeholder="输入问题；同一会话内自动携带本会话历史轮次上下文">${escapeHtml(state.aiStudioChatPromptInput)}</textarea>
        </div>
        ${
          !hasProdBridge
            ? `<div class="notice notice-warn" role="status" data-testid="aistudio-chat-blocked-notice" data-readiness-state="blocked">
                <div class="row-nowrap">
                  <strong>AI Studio 当前无生产连接桥</strong>
                  <span class="tag tag-warn" data-testid="aistudio-readiness-badge">明确受阻</span>
                </div>
                <p class="sub-text">仅存在离线测试桥或无生产桥，暂不提供虚假发送按钮，也不会切换到付费 API。您输入的提问可继续编辑或保存为本地草稿。</p>
              </div>`
            : ""
        }
        <div class="action-row">
          <button type="button" class="btn-outline" data-action="aistudio-chat-preview" data-testid="aistudio-chat-preview-btn" ${state.busy ? "disabled" : ""}>发送前预检</button>
          ${
            hasProdBridge
              ? `<button type="button" class="btn-solid" data-action="aistudio-chat-send" data-testid="aistudio-chat-send-btn" ${state.busy ? "disabled" : ""}>发送 / 准备追问</button>`
              : selectedMode === "web_handoff"
                ? `<button type="button" class="btn-outline" data-action="aistudio-chat-send" data-testid="aistudio-chat-send-btn" ${state.busy ? "disabled" : ""}>生成网页接手包</button>`
                : `<button type="button" class="btn-outline" data-action="r01-in-place-next-step" data-platform="aistudio" data-cap-id="aistudio:chat" data-step-kind="blocked_explain" data-testid="aistudio-chat-blocked-btn">查看阻塞原因</button>`
          }
        </div>
      </div>
      <p class="sub-text">仅使用当前会话上下文与显式添加的附件；默认不自动调用线上付费 API（付费 API 回退：0）。</p>
    </div>
  `;
}

function renderAiStudioToolEditor(state: PanelViewState, snapshot: HubSnapshot, toolId: string): string {
  // V19 (#39): Upgrade ONLY the `chat` tool view; keep the other 8 tools untouched for Wave 4B.
  if (toolId === "chat") {
    return renderAiStudioChatView(state, snapshot);
  }
  // V22 (#42): Delegate ONLY the `audio` tool view to dedicated module
  if (toolId === "audio") {
    return renderAiStudioAudioView(state, snapshot);
  }
  // V24 (#44): Dedicated panel view for music (Lyria), video & experiments
  if (toolId === "music" || toolId === "video" || toolId === "experiments") {
    return renderAiStudioExperimentsView(state, snapshot, toolId);
  }
  // V20 (#40): Upgrade ONLY the `image` tool view via dedicated module
  if (toolId === "image") {
    return renderAiStudioImageView(state, snapshot);
  }
  // V23 (#43): Model-based reasoning, scoring & developer tools dedicated panel view
  if (toolId === "reasoning" || toolId === "tools") {
    return renderAiStudioReasoningView(state, snapshot, toolId);
  }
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
      ? `<div class="notice notice-warn" role="status" data-testid="aistudio-tool-risk-notice">当前计费或身份状态待核实/存在风险，已阻止自动外发与自动提交（付费 API 回退：0）。您可以先保存草稿或自行前往网页完成。</div>`
      : "";

  const previewMsg = state.aiStudioPreviewMessage
    ? `<div class="notice" role="status">${escapeHtml(state.aiStudioPreviewMessage)}</div>`
    : "";

  // V18 (#38): Inline tool-level error (keeps user input preserved!)
  const toolErrorHtml = state.aiStudioToolError
    ? `<div class="notice notice-danger" role="alert" data-testid="aistudio-tool-error">${escapeHtml(state.aiStudioToolError)}</div>`
    : "";

  // V18 (#38): Surface verification strip inside purpose tool view
  const surfaceStripHtml = ai
    ? renderSurfaceStatusStrip(state, ai, {
        testId: "aistudio-tool-surface-status",
        includeEntryLink: false,
        toolId: tool.id,
      })
    : "";

  const entryUrl = getSanitizedEntryUrl(ai, tool.id);
  const attachmentsInputVal = state.aiStudioToolAttachments[tool.id] ?? "";
  const copied = state.aiStudioToolCopiedId === tool.id;
  const toolDrafts = (ai?.drafts ?? []).filter((d) => d.toolId === tool.id);
  const activeToolDraft =
    state.activeDraftDetail && state.activeDraftDetail.toolId === tool.id
      ? state.activeDraftDetail
      : null;
  const toolManifestItems = activeToolDraft?.attachments ?? [];
  const toolManifestHtml =
    toolManifestItems.length > 0
      ? `
        <ul class="flat-list" data-testid="aistudio-tool-attachment-manifest">
          ${toolManifestItems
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

  const toolDraftsHtml =
    toolDrafts.length > 0
      ? `
        <div class="section-group" data-testid="aistudio-tool-draft-list">
          <div class="sub-text"><strong>本用途已保存草稿（${toolDrafts.length}）</strong></div>
          <div class="slot-list">
            ${toolDrafts
              .slice(0, 5)
              .map(
                (d) => `
                <button type="button" class="slot-btn" data-action="aistudio-reopen-tool-draft" data-tool-id="${escapeHtml(tool.id)}" data-draft-id="${escapeHtml(d.draftId)}" data-testid="aistudio-tool-reopen-draft-${escapeHtml(d.draftId)}" ${state.busy ? "disabled" : ""}>
                  ${renderIcon("doc")}
                  <span class="slot-copy">
                    <strong class="slot-title">${escapeHtml(d.title)}</strong>
                    <span class="slot-desc">${escapeHtml(d.targetModel)} · ${d.attachmentCount} 个本地附件 · ${d.viewState === "closed" ? "已关闭可找回" : "打开中"}</span>
                  </span>
                  ${renderIcon("next", "slot-chevron")}
                </button>
              `,
              )
              .join("")}
          </div>
        </div>
      `
      : "";

  // V18 (#38): Inline validated web handoff import inside purpose tool view
  const pendingHandoffs = ai?.pendingHandoffs ?? [];
  const activeHandoffHtml =
    pendingHandoffs.length > 0
      ? pendingHandoffs
          .slice(0, 1)
          .map((hoff) => {
            const importDraft = state.handoffImportDrafts[hoff.handoffRef] ?? "";
            const importErr = state.handoffImportErrors[hoff.handoffRef];
            return `
              <section class="card-section" data-testid="aistudio-tool-handoff-section">
                <div class="row-nowrap">
                  <strong>待网页接手 · ${escapeHtml(hoff.handoffRef)}</strong>
                  <button type="button" class="btn-link" data-action="goto-handoff-task" data-handoff-ref="${escapeHtml(hoff.handoffRef)}">前往任务中心</button>
                </div>
                <div class="sub-text">目标账号：${escapeHtml(hoff.expectedAccountAlias)} · 附件 ${hoff.attachments.length} 个</div>
                <div class="field-stack">
                  <label class="field-label" for="aistudio-inline-handoff-input-${escapeHtml(hoff.handoffRef)}">粘贴网页返回结果（校验通过后仅接续一次）</label>
                  <textarea
                    id="aistudio-inline-handoff-input-${escapeHtml(hoff.handoffRef)}"
                    class="field-textarea ${importErr ? "field-invalid" : ""}"
                    data-handoff-import-ref="${escapeHtml(hoff.handoffRef)}"
                    data-testid="aistudio-inline-handoff-input-${escapeHtml(hoff.stepId)}"
                    aria-invalid="${importErr ? "true" : "false"}"
                    placeholder="粘贴结构化 JSON 结果"
                  >${escapeHtml(importDraft)}</textarea>
                </div>
                ${importErr ? `<div class="notice notice-danger" role="alert" data-testid="aistudio-inline-handoff-error-${escapeHtml(hoff.stepId)}">${escapeHtml(importErr)}</div>` : ""}
                <div class="action-row">
                  <button
                    type="button"
                    class="btn-solid"
                    data-action="submit-handoff-import"
                    data-handoff-ref="${escapeHtml(hoff.handoffRef)}"
                    data-job-id="${escapeHtml(hoff.jobId)}"
                    data-step-id="${escapeHtml(hoff.stepId)}"
                    data-testid="aistudio-inline-import-btn-${escapeHtml(hoff.stepId)}"
                    ${state.busy ? "disabled" : ""}
                  >校验并导入</button>
                </div>
              </section>
            `;
          })
          .join("")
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
    ? `<button type="button" class="btn-outline" data-action="refresh" data-testid="aistudio-tool-recheck-btn" ${state.busy ? "disabled" : ""}>重新检查</button>`
    : `<button type="button" class="btn-solid" data-action="aistudio-save-tool-draft" data-tool-id="${escapeHtml(tool.id)}" data-testid="aistudio-tool-save-draft-btn" ${state.busy ? "disabled" : ""}>${renderIcon("save")}<span>保存草稿</span></button>`;

  const legacyEditorHtml = `
      ${tool.exampleNotice ? `<div class="notice">${escapeHtml(tool.exampleNotice)}</div>` : ""}
      ${toolErrorHtml}
      ${previewMsg}
      <div class="composer-box">
        <textarea
          id="aistudio-tool-prompt"
          aria-label="${escapeHtml(capEntry?.title ?? tool.title)} 提示词"
          data-aistudio-tool-draft="${escapeHtml(tool.id)}"
          placeholder="${escapeHtml(tool.placeholder)}"
        >${escapeHtml(draftValue)}</textarea>
        <div class="field-stack">
          <label class="field-label" for="aistudio-tool-attachments">本地附件（可选，每行一个路径，仅预检不上传）</label>
          <textarea
            id="aistudio-tool-attachments"
            class="field-textarea ${state.aiStudioToolError ? "field-invalid" : ""}"
            data-aistudio-tool-attachments="${escapeHtml(tool.id)}"
            data-testid="aistudio-tool-attachments-input"
            placeholder="每行填写一个本地绝对路径"
          >${escapeHtml(attachmentsInputVal)}</textarea>
        </div>
        ${toolManifestHtml}
        <div class="composer-params">${selectsHtml}</div>
        <div class="action-row">
          <button
            type="button"
            class="btn-outline"
            data-action="aistudio-copy-tool-prompt"
            data-tool-id="${escapeHtml(tool.id)}"
            data-testid="aistudio-tool-copy-prompt-btn"
          >${copied ? "已复制提示词" : "复制提示词"}</button>
          ${primaryActionHtml}
        </div>
      </div>
      ${toolDraftsHtml}
      ${activeHandoffHtml}
  `;

  // V21 (#41): Dedicated single & multi-speaker speech synthesis workbench (preserves V04 & V18 slots)
  if (tool.id === "speech") {
    return renderAiStudioSpeechView(state, snapshot, {
      title: capEntry?.title ?? tool.title,
      subtitle: capEntry?.subtitle ?? tool.subtitle,
      surfaceStripHtml,
      capMetaHtml,
      riskNoticeHtml: riskNotice,
      legacyEditorHtml,
      entryUrl,
    });
  }

  return `
    <div class="section-group" data-patch-key="aistudio-tool-editor-${escapeHtml(tool.id)}">
      <button type="button" class="btn-back" data-action="aistudio-back-catalog" id="btn-aistudio-back-catalog">
        ${renderIcon("back")}<span>全部功能</span>
      </button>
      <div class="section-group">
        <h2>${escapeHtml(capEntry?.title ?? tool.title)}</h2>
        <p>${escapeHtml(capEntry?.subtitle ?? tool.subtitle)}</p>
      </div>
      ${surfaceStripHtml}
      ${capMetaHtml}
      ${riskNotice}
      ${legacyEditorHtml}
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
      return `${studioWorkbench(state, snapshot, state.selectedAiStudioToolId)}
        <section data-patch-key="studio-advanced">
        <button type="button" class="btn-link" data-action="studio-expand" data-section="advanced" data-testid="studio-advanced"
          aria-expanded="${!!state.studioExpanded.advanced}">专业工具与旧版草稿</button>
        ${state.studioExpanded.advanced ? `
          ${platErrorBanner}${renderAiStudioToolEditor(state, snapshot, state.selectedAiStudioToolId)}
        ` : ""}
      </section>`;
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
                entry.readinessLabel ??
                (entry.manualExecutable === "direct"
                  ? "可执行"
                  : entry.manualExecutable === "repair_required"
                    ? "需修复"
                    : "明确受阻");
              return `
              <button
                type="button"
                class="slot-btn"
                data-action="open-aistudio-tool"
                data-tool-id="${escapeHtml(toolId)}"
                data-cap-id="${escapeHtml(entry.id)}"
                data-readiness-state="${escapeHtml(entry.readinessState ?? "blocked")}"
                data-testid="aistudio-tool-${escapeHtml(toolId)}"
              >
                ${renderIcon(getIconForCapability(entry))}
                <span class="slot-copy">
                  <strong class="slot-title">${escapeHtml(entry.title)}</strong>
                  <span class="slot-desc">${escapeHtml(entry.subtitle)} · ${escapeHtml(entry.unitLabel)}</span>
                </span>
                <span class="slot-tail" data-testid="aistudio-cap-status-${escapeHtml(toolId)}">${entry.readinessState === "blocked" ? "本机草稿" : escapeHtml(shortStatus)}</span>
                ${renderIcon("next", "slot-chevron")}
              </button>
            `;
            })
            .join("")}</div>`
        : `<p class="sub-text">没有匹配的功能，试试搜索“配音”“生图”“推理”或“Nano Banana”。</p>`;

    const aiInPlaceNoticeHtml =
      state.inPlaceNextStepNotice && state.inPlaceNextStepNotice.platform === "aistudio"
        ? `
          <div class="notice notice-warn" role="status" data-testid="aistudio-in-place-guidance">
            <div class="row-nowrap">
              <strong>${escapeHtml(state.inPlaceNextStepNotice.title)}</strong>
              <button type="button" class="btn-link" data-action="r01-dismiss-notice">收起</button>
            </div>
            <p class="sub-text">${escapeHtml(state.inPlaceNextStepNotice.detail)}</p>
          </div>
        `
        : "";

    const billingHeaderHtml = ai
      ? renderSurfaceStatusStrip(state, ai, {
          testId: "aistudio-surface-status",
          includeEntryLink: true,
        })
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
                  <span class="slot-desc">${escapeHtml(d.targetModel)}${d.toolId ? ` · 用途:${escapeHtml(d.toolId)}` : ""} · ${d.attachmentCount} 个本地附件 · ${d.viewState === "closed" ? "已关闭可找回" : "打开中"}</span>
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
      ${aiInPlaceNoticeHtml}
      ${catalogHtml}
      ${draftSectionHtml}
      <section data-patch-key="studio-diagnostics">
        <button type="button" class="btn-link" data-action="studio-expand" data-section="diagnostics" data-testid="studio-diagnostics"
          aria-expanded="${!!state.studioExpanded.diagnostics}">连接与旧版通道诊断</button>
        ${state.studioExpanded.diagnostics ? `
      ${platErrorBanner}
      ${billingHeaderHtml}
      ${riskBanner}
      ${handoffHint}
      ${renderAiStudioFeasibilityCard(ai)}
      ${renderAiStudioConnectionCard(ai)}
      ${autoCapHtml}
      ` : ""}
      </section>
    `;
  });

  return `
    <div id="panel-aistudio" role="tabpanel" aria-labelledby="tab-aistudio" class="view-grid view-inner-constrained" data-patch-key="panel-aistudio" data-testid="platform-card-aistudio">
      ${body}
    </div>
  `;
}
