import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
  type McpUiHostContext,
} from "@modelcontextprotocol/ext-apps";
import type { AiStudioDraftDetail, HubTabId } from "../shared/types.js";
import {
  TAB_LABELS,
  createInitialViewState,
  getNextTabByKey,
  isHubSnapshot,
  renderHubMarkup,
  resetAiStudioDraftEditor,
  type PanelViewState,
} from "./state.js";

const ACTIVE_POLL_INTERVAL_MS = 4000;
const IDLE_POLL_INTERVAL_MS = 15000;

const rootElNode = document.getElementById("app");
if (!rootElNode) {
  throw new Error("AI Hub root element #app not found");
}
const rootEl: HTMLElement = rootElNode;

const state: PanelViewState = createInitialViewState();
const app = new App({ name: "ai-hub-panel", version: "0.1.0" }, {});

let pollTimer: number | null = null;
let hasReceivedInitialSnapshot = false;

function applyHostContext(ctx: McpUiHostContext | undefined): void {
  if (!ctx) {
    return;
  }
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
    document.documentElement.setAttribute("data-theme", ctx.theme);
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
}

function captureFocusSelector(): string | null {
  const active = document.activeElement as HTMLElement | null;
  if (!active || !rootEl.contains(active)) {
    return null;
  }
  if (active.id) {
    return `#${CSS.escape(active.id)}`;
  }
  const action = active.dataset.action;
  const projectId = active.dataset.projectId;
  if (action === "select-project" && projectId) {
    return `[data-action="select-project"][data-project-id="${CSS.escape(projectId)}"]`;
  }
  const draftId = active.dataset.draftId;
  if (action === "aistudio-reopen-draft" && draftId) {
    return `[data-action="aistudio-reopen-draft"][data-draft-id="${CSS.escape(draftId)}"]`;
  }
  if (action) {
    return `[data-action="${CSS.escape(action)}"]`;
  }
  return null;
}

function render(preserveFocusSelector?: string | null): void {
  const focusSelector = preserveFocusSelector !== undefined ? preserveFocusSelector : captureFocusSelector();
  rootEl.innerHTML = renderHubMarkup(state);
  if (focusSelector) {
    const target = rootEl.querySelector<HTMLElement>(focusSelector);
    if (target && !target.hasAttribute("disabled")) {
      target.focus({ preventScroll: true });
    }
  }
}

function applyDraftDetailToEditor(draft: AiStudioDraftDetail): void {
  state.activeDraftDetail = draft;
  state.editingDraftId = draft.draftId;
  state.draftTitleInput = draft.title;
  state.draftModelInput = draft.targetModel;
  state.draftPromptInput = draft.promptText;
  state.draftAttachmentsInput = "";
  state.aiStudioWorkbenchOpen = true;
  state.aiStudioEditorOpen = true;
  state.aiStudioError = null;
}

function ingestSnapshotFromStructuredContent(
  structuredContent: unknown,
  liveMessage?: string,
  syncTabFromServer = false,
): boolean {
  let candidate = structuredContent;
  if (
    candidate &&
    typeof candidate === "object" &&
    "snapshot" in candidate &&
    isHubSnapshot((candidate as { snapshot?: unknown }).snapshot)
  ) {
    candidate = (candidate as { snapshot: unknown }).snapshot;
  }

  if (!isHubSnapshot(candidate)) {
    return false;
  }

  const nextProjectId = candidate.activeProject?.projectId ?? null;
  const projectChanged = nextProjectId !== state.loadedProjectId;
  if (projectChanged) {
    state.loadedProjectId = nextProjectId;
    state.aiStudioWorkbenchOpen = false;
    resetAiStudioDraftEditor(state, candidate.aistudio?.selectedModel ?? "gemini-2.5-pro");
  }

  hasReceivedInitialSnapshot = true;
  state.snapshot = candidate;
  state.connectionError = null;
  if (syncTabFromServer) {
    state.activeTab = candidate.session.activeTab;
  }
  if (candidate.projectResolution === "resolved") {
    state.showProjectSwitcher = false;
  }
  if (liveMessage !== undefined) {
    state.liveMessage = liveMessage;
  }

  // If the server remembers an open active draft for this project (e.g. after panel reopen), hydrate it.
  const serverActiveDraftId = candidate.aistudio?.activeDraftId ?? null;
  if (
    nextProjectId &&
    serverActiveDraftId &&
    state.activeDraftDetail?.draftId !== serverActiveDraftId &&
    !state.aiStudioEditorOpen &&
    state.canCallServerTools
  ) {
    void callAiStudioDraftTool(
      { action: "get_draft", draftId: serverActiveDraftId },
      { silent: true },
    );
  }

  return true;
}

async function callAiStudioDraftTool(
  args: Record<string, unknown>,
  options: { liveMessage?: string; silent?: boolean; focusAfter?: string | null } = {},
): Promise<void> {
  if (!state.canCallServerTools) {
    return;
  }
  if (!options.silent) {
    state.busy = true;
    state.aiStudioError = null;
    render(options.focusAfter);
  }
  try {
    const result = await app.callServerTool({
      name: "hub_app_aistudio_draft",
      arguments: args,
    });
    const structured = result.structuredContent as
      | {
          ok?: boolean;
          action?: string;
          summary?: string;
          draft?: AiStudioDraftDetail;
          snapshot?: unknown;
          error?: { code?: string; message?: string; nextAction?: string };
        }
      | undefined;

    if (structured?.snapshot) {
      ingestSnapshotFromStructuredContent(
        structured.snapshot,
        options.silent ? undefined : options.liveMessage ?? structured.summary,
        false,
      );
    }

    if (structured?.ok === false) {
      const errText = structured.error?.message ?? structured.summary ?? "草稿操作未通过校验。";
      state.aiStudioError = errText;
      state.liveMessage = errText;
    } else if (structured?.action === "save_draft" && structured.draft) {
      applyDraftDetailToEditor(structured.draft);
      if (!options.silent) {
        state.liveMessage =
          options.liveMessage ??
          `已保存本地草稿「${structured.draft.title}」（外发上传 0，网页运行 0）。`;
      }
    } else if (structured?.action === "get_draft" && structured.draft) {
      applyDraftDetailToEditor(structured.draft);
      if (!options.silent) {
        state.liveMessage =
          options.liveMessage ?? `已找回草稿「${structured.draft.title}」。`;
      }
    } else if (structured?.action === "close_draft") {
      resetAiStudioDraftEditor(state, state.snapshot?.aistudio?.selectedModel ?? "gemini-2.5-pro");
      state.aiStudioWorkbenchOpen = true;
      if (!options.silent) {
        state.liveMessage =
          options.liveMessage ?? "已关闭草稿视图，草稿仍保存在当前项目中可随时找回。";
      }
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    state.aiStudioError = `AI Studio 草稿操作失败：${msg}`;
    if (!options.silent) {
      state.liveMessage = state.aiStudioError;
    }
  } finally {
    if (!options.silent) {
      state.busy = false;
      render(options.focusAfter);
    } else if (state.snapshot) {
      render();
    }
  }
}

async function callServerToolSafe(
  name: string,
  args: Record<string, unknown>,
  options: { liveMessage?: string; silent?: boolean; syncTab?: boolean; focusAfter?: string | null } = {},
): Promise<void> {
  if (!state.canCallServerTools) {
    return;
  }
  if (!options.silent) {
    state.busy = true;
    render(options.focusAfter);
  }
  try {
    const result = await app.callServerTool({ name, arguments: args });
    const structured = result.structuredContent;

    if (
      name === "hub_app_poll" &&
      structured &&
      typeof structured === "object" &&
      (structured as { changed?: boolean }).changed === false
    ) {
      if (!options.silent) {
        state.busy = false;
        state.liveMessage = options.liveMessage ?? "状态已是最新。";
        render(options.focusAfter);
      }
      return;
    }

    const updated = ingestSnapshotFromStructuredContent(
      structured,
      options.silent ? undefined : options.liveMessage,
      options.syncTab ?? false,
    );

    if (!updated && !options.silent) {
      state.connectionError = "服务端返回了无法识别的状态结构，请点击刷新重试。";
    }
  } catch (error) {
    if (!options.silent) {
      const msg = error instanceof Error ? error.message : String(error);
      state.connectionError = `与 AI Hub 本地服务通信失败：${msg}`;
    }
  } finally {
    if (!options.silent) {
      state.busy = false;
      render(options.focusAfter);
    } else if (state.snapshot) {
      render();
    }
  }
}

function scheduleNextPoll(): void {
  if (pollTimer !== null) {
    window.clearTimeout(pollTimer);
  }
  const delay = document.hidden ? IDLE_POLL_INTERVAL_MS : ACTIVE_POLL_INTERVAL_MS;
  pollTimer = window.setTimeout(async () => {
    if (!state.busy && state.canCallServerTools) {
      const sinceVersion = state.snapshot?.stateVersion;
      await callServerToolSafe(
        "hub_app_poll",
        sinceVersion !== undefined ? { sinceVersion } : { refresh: true },
        { silent: true, syncTab: !hasReceivedInitialSnapshot },
      );
    }
    scheduleNextPoll();
  }, delay);
}

async function selectTab(nextTab: HubTabId, focusTabButton: boolean): Promise<void> {
  if (state.activeTab === nextTab) {
    return;
  }
  state.activeTab = nextTab;
  state.liveMessage = `已切换至「${TAB_LABELS[nextTab]}」视图。`;
  render(focusTabButton ? `#tab-${nextTab}` : null);

  if (state.canCallServerTools) {
    try {
      await app.callServerTool({
        name: "hub_app_set_tab",
        arguments: { tab: nextTab },
      });
    } catch {
      // Tab persistence is best-effort; UI remains responsive.
    }
  }
}

// Register event handlers BEFORE app.connect() so no initial notification is missed.
app.ontoolinput = () => {
  if (!state.snapshot) {
    state.liveMessage = "正在加载 AI Hub 项目与平台状态…";
    render(null);
  }
};

app.ontoolresult = (result) => {
  const updated = ingestSnapshotFromStructuredContent(
    result.structuredContent,
    "已同步最新 AI Hub 状态。",
    true,
  );
  if (updated) {
    render();
  }
};

app.ontoolcancelled = () => {
  state.busy = false;
  state.liveMessage = "当前操作已取消，可点击「刷新状态」重新核对。";
  render();
};

app.onhostcontextchanged = (ctx) => {
  applyHostContext(ctx);
};

// Delegated click / keyboard / input / submit handlers
rootEl.addEventListener("click", (event) => {
  const target = (event.target as HTMLElement | null)?.closest<HTMLElement>("[data-action]");
  if (!target) {
    return;
  }
  const action = target.dataset.action;

  if (action === "switch-tab") {
    const tab = target.dataset.tab as HubTabId | undefined;
    if (tab === "overview" || tab === "tasks" || tab === "budget") {
      void selectTab(tab, true);
    }
    return;
  }

  if (action === "toggle-switcher") {
    state.showProjectSwitcher = !state.showProjectSwitcher;
    state.liveMessage = state.showProjectSwitcher ? "已展开项目选择列表。" : "已收起项目选择列表。";
    render("#btn-switch-project");
    return;
  }

  if (action === "refresh") {
    void callServerToolSafe(
      "hub_app_poll",
      { refresh: true },
      { liveMessage: "已手动刷新当前状态快照。", focusAfter: "#btn-refresh" },
    );
    return;
  }

  if (action === "select-project") {
    const projectId = target.dataset.projectId;
    if (projectId) {
      void callServerToolSafe(
        "hub_app_select_project",
        { projectId },
        { liveMessage: "已切换当前项目并隔离展示本项目状态。", focusAfter: "#btn-switch-project" },
      );
    }
    return;
  }

  if (action === "aistudio-new-draft") {
    resetAiStudioDraftEditor(state, state.snapshot?.aistudio?.selectedModel ?? "gemini-2.5-pro");
    state.aiStudioWorkbenchOpen = true;
    state.aiStudioEditorOpen = true;
    state.liveMessage = "已打开当前项目的 AI Studio 本地草稿编辑区（零上传、零运行）。";
    render("#aistudio-draft-title");
    return;
  }

  if (action === "aistudio-toggle-workbench") {
    const willOpen = !(state.aiStudioWorkbenchOpen || state.aiStudioEditorOpen);
    state.aiStudioWorkbenchOpen = willOpen;
    if (!willOpen) {
      state.aiStudioEditorOpen = false;
    }
    state.liveMessage = willOpen ? "已展开本项目本地草稿区。" : "已收起本地草稿区。";
    render("#btn-aistudio-toggle-drafts");
    return;
  }

  if (action === "aistudio-close-draft") {
    const draftId = state.editingDraftId ?? undefined;
    void callAiStudioDraftTool(
      draftId ? { action: "close_draft", draftId } : { action: "close_draft" },
      {
        liveMessage: "已关闭草稿视图，草稿仍保存在本项目中可随时找回。",
        focusAfter: "#btn-aistudio-toggle-drafts",
      },
    );
    return;
  }

  if (action === "aistudio-reopen-draft") {
    const draftId = target.dataset.draftId;
    if (draftId) {
      void callAiStudioDraftTool(
        { action: "get_draft", draftId },
        { focusAfter: "#aistudio-draft-title" },
      );
    }
    return;
  }

  if (action === "open-link") {
    const url = target.dataset.url;
    if (url && state.canOpenLinks) {
      void app.openLink({ url });
    }
  }
});

rootEl.addEventListener("keydown", (event) => {
  const target = event.target as HTMLElement | null;
  if (!target || target.getAttribute("role") !== "tab") {
    return;
  }
  const nextTab = getNextTabByKey(state.activeTab, event.key);
  if (nextTab) {
    event.preventDefault();
    void selectTab(nextTab, true);
  }
});

rootEl.addEventListener("input", (event) => {
  const target = event.target as HTMLInputElement | HTMLTextAreaElement | null;
  if (!target) {
    return;
  }
  if (target.id === "project-alias-input") {
    state.aliasDraft = target.value;
  } else if (target.id === "aistudio-draft-title") {
    state.draftTitleInput = target.value;
  } else if (target.id === "aistudio-draft-model") {
    state.draftModelInput = target.value;
  } else if (target.id === "aistudio-draft-prompt") {
    state.draftPromptInput = target.value;
  } else if (target.id === "aistudio-draft-attachments") {
    state.draftAttachmentsInput = target.value;
  }
});

rootEl.addEventListener("submit", (event) => {
  const form = event.target as HTMLFormElement | null;
  if (!form) {
    return;
  }
  if (form.id === "register-project-form") {
    event.preventDefault();
    const alias = state.aliasDraft.trim();
    if (!alias) {
      state.liveMessage = "请输入 1 至 64 个字符的项目别名。";
      render("#project-alias-input");
      return;
    }
    state.aliasDraft = "";
    void callServerToolSafe(
      "hub_app_select_project",
      { projectAlias: alias },
      { liveMessage: `已确认并进入项目「${alias}」。`, focusAfter: "#btn-switch-project" },
    );
    return;
  }

  if (form.id === "aistudio-draft-form") {
    event.preventDefault();
    const title = state.draftTitleInput.trim();
    const promptText = state.draftPromptInput.trim();
    const targetModel = state.draftModelInput.trim() || "gemini-2.5-pro";
    if (!title) {
      state.aiStudioError = "请输入草稿标题。";
      state.liveMessage = state.aiStudioError;
      render("#aistudio-draft-title");
      return;
    }
    if (!promptText) {
      state.aiStudioError = "请输入提示词正文。";
      state.liveMessage = state.aiStudioError;
      render("#aistudio-draft-prompt");
      return;
    }

    const attachmentLines = state.draftAttachmentsInput
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);

    const payload: Record<string, unknown> = {
      action: "save_draft",
      title,
      targetModel,
      promptText,
    };
    if (state.editingDraftId) {
      payload.draftId = state.editingDraftId;
    }
    if (attachmentLines.length > 0) {
      payload.attachmentPaths = attachmentLines;
    }

    void callAiStudioDraftTool(payload, { focusAfter: "#btn-aistudio-save-draft" });
  }
});

document.addEventListener("visibilitychange", () => {
  if (!document.hidden && state.canCallServerTools && !state.busy) {
    const sinceVersion = state.snapshot?.stateVersion;
    void callServerToolSafe(
      "hub_app_poll",
      sinceVersion !== undefined ? { sinceVersion } : { refresh: true },
      { silent: true },
    );
  }
});

async function bootstrap(): Promise<void> {
  try {
    await app.connect();
    applyHostContext(app.getHostContext());
    const hostCaps = app.getHostCapabilities();
    state.canCallServerTools = Boolean(hostCaps?.serverTools ?? true);
    state.canOpenLinks = Boolean(hostCaps?.openLinks);

    // If host reopened the panel without pushing ontoolresult immediately, hydrate from server.
    window.setTimeout(() => {
      if (!hasReceivedInitialSnapshot && state.canCallServerTools) {
        void callServerToolSafe(
          "hub_app_poll",
          { refresh: true },
          { liveMessage: "已从本地服务恢复当前状态。", syncTab: true, focusAfter: null },
        );
      }
    }, 100);

    scheduleNextPoll();
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    state.connectionError = `MCP Apps 宿主握手失败：${msg}`;
    render(null);
  }
}

void bootstrap();
