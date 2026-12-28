import {
  RESOURCE_MIME_TYPE,
  getUiCapability,
  registerAppResource,
  registerAppTool,
} from "@modelcontextprotocol/ext-apps/server";
import {
  McpServer,
  type CallToolResult,
  type ClientCapabilities,
  type Implementation,
  type ServerContext,
} from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { sanitizeDisplayText, type HostDiagnostics, type UiRenderMode } from "../shared/index.js";
import { loadPanelHtml, type PanelLoaderOptions } from "./panel-loader.js";
import {
  ANTIGRAVITY_UI_EXTENSION_ID,
  HUB_VERSION,
  HubService,
  PANEL_RESOURCE_URI,
  formatAiStudioHandoffAsText,
  formatSnapshotAsText,
} from "./snapshot.js";

const TAB_ENUM = z.enum(["overview", "tasks", "budget"]);

const AISTUDIO_PAGE_MODE_ENUM = z.enum([
  "playground_normal",
  "api_key_page",
  "agents_mode",
  "login_challenge",
  "dom_changed",
  "unknown",
]);

const AISTUDIO_BILLING_INDICATOR_ENUM = z.enum([
  "free_tier",
  "paid_billing",
  "unknown",
]);

const AISTUDIO_HANDOFF_ACTION_ENUM = z.enum([
  "sync_observation",
  "save_draft",
  "list_drafts",
  "get_draft",
  "close_draft",
  "get_playground_entry",
  "inspect_attachments",
  "export_diagnostics",
]);

const HUB_HANDOFF_INPUT_SCHEMA = z
  .object({
    platform: z.literal("aistudio").optional(),
    action: AISTUDIO_HANDOFF_ACTION_ENUM,
    projectId: z.string().min(1).max(64).optional(),
    projectAlias: z.string().min(1).max(128).optional(),
    workspacePath: z.string().min(1).max(512).optional(),
    sessionId: z.string().min(1).max(64).optional(),
    expectedAccountAlias: z.string().min(1).max(128).optional(),
    accountAlias: z.string().min(1).max(256).optional(),
    accountChanged: z.boolean().optional(),
    selectedModel: z.string().min(1).max(120).nullable().optional(),
    pageMode: AISTUDIO_PAGE_MODE_ENUM.optional(),
    observedPageUrl: z.string().min(1).max(1024).optional(),
    pageStructureVerified: z.boolean().optional(),
    loginChallengeDetected: z.boolean().optional(),
    sessionExpired: z.boolean().optional(),
    billingIndicator: AISTUDIO_BILLING_INDICATOR_ENUM.optional(),
    hasPaidApiKey: z.boolean().optional(),
    hasLinkedBillingProject: z.boolean().optional(),
    billingBadgeText: z.string().min(1).max(256).optional(),
    webVisibleDailyLimit: z.number().int().min(0).max(1000000).nullable().optional(),
    webVisibleRemaining: z.number().int().min(0).max(1000000).nullable().optional(),
    webVisibleLimitText: z.string().min(1).max(128).optional(),
    dataSourceLabel: z.string().min(1).max(160).optional(),
    sampledAt: z.string().min(1).max(64).optional(),
    draftId: z.string().min(1).max(64).optional(),
    title: z.string().min(1).max(160).optional(),
    targetModel: z.string().min(1).max(120).optional(),
    promptText: z.string().min(1).max(20000).optional(),
    attachmentPaths: z.array(z.string().min(1).max(512)).max(20).optional(),
    entryUrl: z.string().min(1).max(1024).optional(),
  })
  .strict();

const HUB_APP_AISTUDIO_DRAFT_INPUT_SCHEMA = z
  .object({
    action: z.enum([
      "save_draft",
      "list_drafts",
      "get_draft",
      "close_draft",
      "inspect_attachments",
      "get_playground_entry",
      "export_diagnostics",
    ]),
    projectId: z.string().min(1).max(64).optional(),
    sessionId: z.string().min(1).max(64).optional(),
    draftId: z.string().min(1).max(64).optional(),
    title: z.string().min(1).max(160).optional(),
    targetModel: z.string().min(1).max(120).optional(),
    promptText: z.string().min(1).max(20000).optional(),
    attachmentPaths: z.array(z.string().min(1).max(512)).max(20).optional(),
    entryUrl: z.string().min(1).max(1024).optional(),
  })
  .strict();

const HUB_OPEN_INPUT_SCHEMA = z
  .object({
    projectId: z.string().min(1).max(64).optional(),
    projectAlias: z.string().min(1).max(128).optional(),
    workspacePath: z.string().min(1).max(512).optional(),
    sessionId: z.string().min(1).max(64).optional(),
    tab: TAB_ENUM.optional(),
    refresh: z.boolean().optional(),
    sinceVersion: z.number().int().min(0).optional(),
  })
  .strict();

const HUB_STATUS_INPUT_SCHEMA = z
  .object({
    projectId: z.string().min(1).max(64).optional(),
    projectAlias: z.string().min(1).max(128).optional(),
    workspacePath: z.string().min(1).max(512).optional(),
    sessionId: z.string().min(1).max(64).optional(),
    refresh: z.boolean().optional(),
    sinceVersion: z.number().int().min(0).optional(),
  })
  .strict();

const HUB_APP_POLL_INPUT_SCHEMA = z
  .object({
    sinceVersion: z.number().int().min(0).optional(),
    sessionId: z.string().min(1).max(64).optional(),
    refresh: z.boolean().optional(),
  })
  .strict();

const HUB_APP_SELECT_PROJECT_INPUT_SCHEMA = z
  .object({
    projectId: z.string().min(1).max(64).optional(),
    workspacePath: z.string().min(1).max(512).optional(),
    projectAlias: z.string().min(1).max(128).optional(),
    sessionId: z.string().min(1).max(64).optional(),
    clearSelection: z.boolean().optional(),
  })
  .strict();

const HUB_APP_SET_TAB_INPUT_SCHEMA = z
  .object({
    tab: TAB_ENUM,
    sessionId: z.string().min(1).max(64).optional(),
  })
  .strict();

function hasAntigravityAuxPaneCapability(capabilities: ClientCapabilities | undefined): boolean {
  if (!capabilities || typeof capabilities !== "object") {
    return false;
  }
  const capsRecord = capabilities as Record<string, unknown>;
  const extensions = capsRecord.extensions as Record<string, unknown> | undefined;
  const experimental = capsRecord.experimental as Record<string, unknown> | undefined;
  const agyExt =
    extensions?.[ANTIGRAVITY_UI_EXTENSION_ID] ?? experimental?.[ANTIGRAVITY_UI_EXTENSION_ID];

  if (!agyExt || typeof agyExt !== "object") {
    return false;
  }

  const extObj = agyExt as Record<string, unknown>;
  if (Array.isArray(extObj.entrypoints)) {
    return extObj.entrypoints.some(
      (entry) =>
        entry === "aux_pane" ||
        (typeof entry === "object" &&
          entry !== null &&
          (entry as Record<string, unknown>).type === "aux_pane"),
    );
  }
  if (extObj.auxPane === true || extObj.aux_pane === true) {
    return true;
  }
  // When the extension object itself is advertised without an explicit entrypoints array
  return Object.keys(extObj).length === 0;
}

export function extractHostDiagnostics(
  server: McpServer,
  ctx?: ServerContext,
): HostDiagnostics {
  const envelope = (ctx?.mcpReq as unknown as {
    envelope?: {
      clientCapabilities?: ClientCapabilities;
      clientInfo?: Implementation;
      protocolVersion?: string;
    };
  })?.envelope;

  const clientCapabilities = envelope?.clientCapabilities ?? server.server.getClientCapabilities();
  const clientInfo = envelope?.clientInfo ?? server.server.getClientVersion();
  const protocolVersion =
    envelope?.protocolVersion ?? server.server.getNegotiatedProtocolVersion() ?? "unknown";

  const uiCap = getUiCapability(clientCapabilities);
  const supportsMcpUi = Boolean(
    uiCap &&
      (!uiCap.mimeTypes ||
        uiCap.mimeTypes.length === 0 ||
        uiCap.mimeTypes.includes(RESOURCE_MIME_TYPE)),
  );
  const supportsAntigravityAuxPane = hasAntigravityAuxPaneCapability(clientCapabilities);

  let uiRenderMode: UiRenderMode = "text_only";
  let uiRenderNote =
    "当前客户端未声明 MCP Apps / Antigravity 右侧栏渲染能力，仅返回等效文字摘要；右侧栏真实渲染需在支持 aux_pane 的桌面宿主中独立核验。";

  if (supportsMcpUi && supportsAntigravityAuxPane) {
    uiRenderMode = "aux_pane_capable";
    uiRenderNote =
      "客户端握手已声明 io.modelcontextprotocol/ui 与 com.google.antigravity/ui（aux_pane）扩展能力，可承载原生右侧栏视图。";
  } else if (supportsMcpUi) {
    uiRenderMode = "mcp_ui_only";
    uiRenderNote =
      "客户端握手已声明标准 MCP Apps UI 扩展，但未声明 com.google.antigravity/ui（aux_pane）侧栏扩展；请核实宿主展示形态。";
  }

  return {
    clientName: sanitizeDisplayText(clientInfo?.name ?? "unknown-client", 64),
    clientVersion: sanitizeDisplayText(clientInfo?.version ?? "unknown", 32),
    protocolVersion: sanitizeDisplayText(protocolVersion, 32),
    supportsMcpUi,
    supportsAntigravityAuxPane,
    uiRenderMode,
    uiRenderNote,
  };
}

export interface CreateHubMcpServerOptions {
  service: HubService;
  panelLoader?: PanelLoaderOptions;
}

export function createHubMcpServer(options: CreateHubMcpServerOptions): McpServer {
  const { service, panelLoader } = options;

  const server = new McpServer(
    {
      name: "ai-hub",
      version: HUB_VERSION,
    },
    {
      capabilities: {
        resources: {},
        tools: {},
      },
      instructions:
        "Antigravity AI Hub 共享任务与状态接口。请通过 hub_open 打开或更新右侧栏，通过 hub_status 查询只读状态摘要，通过 hub_handoff 核验 AI Studio 计费风险与管理项目内本地草稿；严禁绕开 Hub 直接操作本地数据库、虚构平台余额或自动回退付费 API。",
    },
  );

  registerAppResource(
    server,
    "AI Hub 右侧栏",
    PANEL_RESOURCE_URI,
    {
      description: "Antigravity AI Hub 原生会话右侧栏（单文件自包含 MCP App HTML）",
      mimeType: RESOURCE_MIME_TYPE,
      _meta: {
        ui: {
          prefersBorder: false,
        },
      },
    },
    async () => {
      const html = loadPanelHtml(panelLoader);
      return {
        contents: [
          {
            uri: PANEL_RESOURCE_URI,
            mimeType: RESOURCE_MIME_TYPE,
            text: html,
            _meta: {
              ui: {
                prefersBorder: false,
              },
            },
          },
        ],
      };
    },
  );

  registerAppTool(
    server,
    "hub_open",
    {
      title: "打开 AI Hub 右侧栏",
      description:
        "打开或更新 Antigravity AI Hub 会话右侧栏，核对当前项目上下文并展示 Colab、Flow、AI Studio 的连接状态与能力级别。所有参数均为可选，支持空参数手动启动。",
      inputSchema: HUB_OPEN_INPUT_SCHEMA,
      annotations: {
        readOnlyHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: PANEL_RESOURCE_URI,
          visibility: ["model", "app"],
        },
        [ANTIGRAVITY_UI_EXTENSION_ID]: {
          entrypoints: [
            {
              type: "aux_pane",
              title: "AI Hub",
              hideFloatingComposer: true,
            },
          ],
        },
      },
    },
    async (args, ctx): Promise<CallToolResult> => {
      const host = extractHostDiagnostics(server, ctx);
      const { snapshot, isError } = await service.openHub(args, host);
      return {
        isError,
        content: [{ type: "text", text: formatSnapshotAsText(snapshot) }],
        structuredContent: snapshot as unknown as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    "hub_status",
    {
      title: "查询 AI Hub 状态摘要",
      description:
        "只读查询当前项目与 Colab、Flow、AI Studio 的连接诊断、能力级别与未核实额度标记。返回与右侧栏同源的中文文字摘要与结构化快照。",
      inputSchema: HUB_STATUS_INPUT_SCHEMA,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          visibility: ["model", "app"],
        },
      },
    },
    async (args, ctx): Promise<CallToolResult> => {
      const host = extractHostDiagnostics(server, ctx);
      const { snapshot, isError } = await service.getStatus(args, host);
      return {
        isError,
        content: [{ type: "text", text: formatSnapshotAsText(snapshot) }],
        structuredContent: snapshot as unknown as Record<string, unknown>,
      };
    },
  );

  registerAppTool(
    server,
    "hub_app_poll",
    {
      title: "面板增量轮询状态",
      description: "仅限右侧栏界面调用：按 stateVersion 检查服务端状态变化并获取最新快照。",
      inputSchema: HUB_APP_POLL_INPUT_SCHEMA,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          visibility: ["app"],
        },
      },
    },
    async (args, ctx): Promise<CallToolResult> => {
      const host = extractHostDiagnostics(server, ctx);
      const result = await service.pollState(args, host);
      const text = result.snapshot
        ? formatSnapshotAsText(result.snapshot)
        : `状态未变化（当前版本 v${result.stateVersion}）。`;
      return {
        content: [{ type: "text", text }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    },
  );

  registerAppTool(
    server,
    "hub_app_select_project",
    {
      title: "面板选择或切换当前项目",
      description:
        "仅限右侧栏界面调用：在项目未确认或主动切换时选定已登记项目、登记项目别名，或返回项目选择列表。",
      inputSchema: HUB_APP_SELECT_PROJECT_INPUT_SCHEMA,
      annotations: {
        readOnlyHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          visibility: ["app"],
        },
      },
    },
    async (args, ctx): Promise<CallToolResult> => {
      const host = extractHostDiagnostics(server, ctx);
      const { snapshot, isError } = await service.selectProject(args, host);
      return {
        isError,
        content: [{ type: "text", text: formatSnapshotAsText(snapshot) }],
        structuredContent: snapshot as unknown as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    "hub_handoff",
    {
      title: "AI Studio 计费核验与本地草稿交接",
      description:
        "共享公开交接接口：用于同步普通 Google AI Studio Playground 的脱敏页面核验信息（识别付费 Key、页面变化、账号切换、登录挑战及未知计费）、获取纯净普通 Playground 入口 URL、在当前项目内保存/关闭/找回本地分析草稿，以及预检拟外发本地附件清单。本阶段零上传、零运行、零付费 API 回退。",
      inputSchema: HUB_HANDOFF_INPUT_SCHEMA,
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          visibility: ["model", "app"],
        },
      },
    },
    async (args, ctx): Promise<CallToolResult> => {
      const host = extractHostDiagnostics(server, ctx);
      const { result, isError } = await service.handleAiStudioHandoff(args, host);
      return {
        isError,
        content: [{ type: "text", text: formatAiStudioHandoffAsText(result) }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    },
  );

  registerAppTool(
    server,
    "hub_app_aistudio_draft",
    {
      title: "面板 AI Studio 本地草稿管理",
      description:
        "仅限右侧栏界面调用：在当前已确认项目内新建、保存、关闭、找回 AI Studio 本地草稿及预检拟外发附件清单（零上传、零运行）。",
      inputSchema: HUB_APP_AISTUDIO_DRAFT_INPUT_SCHEMA,
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          visibility: ["app"],
        },
      },
    },
    async (args, ctx): Promise<CallToolResult> => {
      const host = extractHostDiagnostics(server, ctx);
      const { result, isError } = await service.handleAiStudioHandoff(
        {
          platform: "aistudio",
          ...args,
        },
        host,
      );
      return {
        isError,
        content: [{ type: "text", text: formatAiStudioHandoffAsText(result) }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    },
  );

  registerAppTool(
    server,
    "hub_app_set_tab",
    {
      title: "面板持久化当前标签页",
      description: "仅限右侧栏界面调用：记录当前活动标签页（总览/任务/预算），便于关闭重开后恢复。",
      inputSchema: HUB_APP_SET_TAB_INPUT_SCHEMA,
      annotations: {
        readOnlyHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          visibility: ["app"],
        },
      },
    },
    async (args, ctx): Promise<CallToolResult> => {
      const host = extractHostDiagnostics(server, ctx);
      const snapshot = await service.setActiveTab(args, host);
      return {
        content: [{ type: "text", text: `已切换至标签页：${args.tab}` }],
        structuredContent: snapshot as unknown as Record<string, unknown>,
      };
    },
  );

  return server;
}
