import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps";
import { detectSensitivePatterns, type HubSnapshot } from "../../src/shared/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const serverEntryPath = path.join(repoRoot, "build", "plugin", "bin", "ai-hub-server.mjs");

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function buildIsolatedOfflineEnv(isolatedHome: string): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (
      upper === "PATH" ||
      upper === "USERPROFILE" ||
      upper === "HOME" ||
      upper === "LOCALAPPDATA" ||
      upper === "APPDATA" ||
      upper.startsWith("AI_HUB_GFLOW_") ||
      upper.startsWith("AI_HUB_FLOW_")
    ) {
      continue;
    }
    clean[key] = value;
  }
  clean.PATH = path.dirname(process.execPath);
  clean.USERPROFILE = isolatedHome;
  clean.HOME = isolatedHome;
  clean.LOCALAPPDATA = isolatedHome;
  clean.APPDATA = isolatedHome;
  return clean;
}

async function connectStandaloneServer(options: {
  dataDir: string;
  cwd: string;
  withUiExtensions: boolean;
}) {
  const capabilities = options.withUiExtensions
    ? {
        extensions: {
          "io.modelcontextprotocol/ui": {
            mimeTypes: [RESOURCE_MIME_TYPE],
          },
          "com.google.antigravity/ui": {
            entrypoints: ["aux_pane"],
          },
        },
      }
    : {};

  const client = new Client(
    {
      name: options.withUiExtensions ? "antigravity-desktop-sim" : "headless-cli-sim",
      version: "2.43.1",
    },
    {
      capabilities: capabilities as Record<string, unknown>,
    },
  );

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverEntryPath, `--data-dir=${options.dataDir}`],
    cwd: options.cwd,
    env: buildIsolatedOfflineEnv(options.cwd),
    stderr: "pipe",
  });

  await client.connect(transport);
  return { client, transport };
}

function getTextContent(result: { content?: unknown }): string {
  const blocks = Array.isArray(result.content) ? result.content : [];
  const textBlock = blocks.find(
    (b): b is { type: "text"; text: string } =>
      typeof b === "object" && b !== null && (b as { type?: string }).type === "text",
  );
  return textBlock?.text ?? "";
}

describe("Standalone bundled MCP Server over stdio", () => {
  it("supports UI-capable handshake, aux_pane metadata, repeat open reuse, empty-args isolation, project switch, and restart recovery", async () => {
    const dataDir = createTempDir("ai-hub-stdio-data-");
    const isolatedCwd = createTempDir("ai-hub-stdio-cwd-");

    try {
      const { client, transport } = await connectStandaloneServer({
        dataDir,
        cwd: isolatedCwd,
        withUiExtensions: true,
      });

      try {
        // 1. Verify UI resource declaration & single-file HTML payload
        const resources = await client.listResources();
        const panelRes = resources.resources.find((r) => r.uri === "ui://ai-hub/panel.html");
        assert.ok(panelRes, "ui://ai-hub/panel.html must be registered");
        assert.equal(panelRes.mimeType, RESOURCE_MIME_TYPE);

        const readRes = await client.readResource({ uri: "ui://ai-hub/panel.html" });
        const firstContent = readRes.contents[0];
        assert.ok(firstContent && "text" in firstContent);
        assert.equal(firstContent.mimeType, RESOURCE_MIME_TYPE);
        assert.ok(firstContent.text.includes("<!doctype html>"));
        assert.ok(Buffer.byteLength(firstContent.text, "utf-8") < 10 * 1024 * 1024);

        // 2. Verify tool metadata & visibility rules
        const toolsRes = await client.listTools();
        const hubOpenTool = toolsRes.tools.find((t) => t.name === "hub_open");
        const hubStatusTool = toolsRes.tools.find((t) => t.name === "hub_status");
        const pollTool = toolsRes.tools.find((t) => t.name === "hub_app_poll");
        const selectTool = toolsRes.tools.find((t) => t.name === "hub_app_select_project");

        assert.ok(hubOpenTool, "hub_open tool must be registered");
        assert.ok(hubStatusTool, "hub_status tool must be registered");
        assert.ok(pollTool, "hub_app_poll tool must be registered");
        assert.ok(selectTool, "hub_app_select_project tool must be registered");

        const openMeta = hubOpenTool._meta as Record<string, unknown> | undefined;
        assert.equal((openMeta?.ui as { resourceUri?: string })?.resourceUri, "ui://ai-hub/panel.html");
        const agyMeta = openMeta?.["com.google.antigravity/ui"] as
          | { entrypoints?: Array<{ type: string; title?: string }> }
          | undefined;
        assert.ok(
          agyMeta?.entrypoints?.some((e) => e.type === "aux_pane" && e.title === "AI Hub"),
          "hub_open must declare aux_pane entrypoint titled AI Hub",
        );

        const openInputSchema = hubOpenTool.inputSchema as { required?: string[] };
        assert.ok(
          !openInputSchema.required || openInputSchema.required.length === 0,
          "hub_open must have all optional arguments for {} manual launch",
        );

        const pollMeta = pollTool._meta as { ui?: { visibility?: string[] } } | undefined;
        assert.deepEqual(pollMeta?.ui?.visibility, ["app"]);
        const selectMeta = selectTool._meta as { ui?: { visibility?: string[] } } | undefined;
        assert.deepEqual(selectMeta?.ui?.visibility, ["app"]);

        // 3. Agent opens Project Alpha on agent-alpha session, then repeats hub_open
        const openAlpha1 = await client.callTool({
          name: "hub_open",
          arguments: {
            workspacePath: "D:\\IsolatedWork\\AlphaRepo",
            projectAlias: "项目 Alpha",
            sessionId: "agent-alpha",
          },
        });
        assert.equal(openAlpha1.isError, false);
        const snapAlpha1 = openAlpha1.structuredContent as unknown as HubSnapshot;
        assert.equal(snapAlpha1.host.uiRenderMode, "aux_pane_capable");
        assert.equal(snapAlpha1.host.supportsMcpUi, true);
        assert.equal(snapAlpha1.host.supportsAntigravityAuxPane, true);
        assert.equal(snapAlpha1.projectResolution, "resolved");
        assert.equal(snapAlpha1.activeProject?.alias, "项目 Alpha");
        assert.equal(snapAlpha1.session.openCount, 1);
        assert.equal(snapAlpha1.session.reusedExistingSession, false);

        const openAlpha2 = await client.callTool({
          name: "hub_open",
          arguments: {
            projectId: snapAlpha1.activeProject!.projectId,
            sessionId: "agent-alpha",
          },
        });
        const snapAlpha2 = openAlpha2.structuredContent as unknown as HubSnapshot;
        assert.equal(snapAlpha2.session.reusedExistingSession, true);
        assert.equal(snapAlpha2.session.openCount, 2);
        assert.equal(snapAlpha2.activeProject?.projectId, snapAlpha1.activeProject?.projectId);
        assert.ok(snapAlpha2.stateVersion > snapAlpha1.stateVersion);

        // 4. Register Project Beta on a separate session
        const openBeta = await client.callTool({
          name: "hub_open",
          arguments: {
            workspacePath: "D:\\IsolatedWork\\BetaRepo",
            projectAlias: "项目 Beta",
            sessionId: "agent-beta",
          },
        });
        const snapBeta = openBeta.structuredContent as unknown as HubSnapshot;
        assert.equal(snapBeta.activeProject?.alias, "项目 Beta");

        // 5. Manual empty-args {} launch on fresh default session -> MUST enter Global Toolbox & leak NOTHING
        const manualEmpty = await client.callTool({
          name: "hub_open",
          arguments: {},
        });
        assert.equal(manualEmpty.isError, false);
        const snapManual = manualEmpty.structuredContent as unknown as HubSnapshot;
        const textManual = getTextContent(manualEmpty);
        assert.equal(snapManual.projectResolution, "resolved");
        assert.equal(snapManual.scopeMode, "global");
        assert.equal(snapManual.activeProject?.projectId, "proj_000000000000");
        assert.equal(snapManual.availableProjects.length, 2);
        assert.equal(snapManual.legacyProjects?.length, 2);
        assert.equal(snapManual.tasks.recentEvents.length, 0);
        assert.ok(!JSON.stringify(snapManual).includes("AlphaRepo"));
        assert.ok(!JSON.stringify(snapManual).includes("BetaRepo"));
        assert.ok(!JSON.stringify(snapManual).includes("第 2 次"));
        assert.ok(textManual.includes("全局工具箱"));
        assert.ok(textManual.includes("Google Colab"));
        assert.ok(textManual.includes("未知"));
        assert.equal(detectSensitivePatterns(textManual).length, 0);

        // 6. Select Alpha via app-only tool, then switch to Beta and verify strict isolation
        const selectAlpha = await client.callTool({
          name: "hub_app_select_project",
          arguments: { projectId: snapAlpha1.activeProject!.projectId },
        });
        const snapSelAlpha = selectAlpha.structuredContent as unknown as HubSnapshot;
        assert.equal(snapSelAlpha.projectResolution, "resolved");
        assert.equal(snapSelAlpha.activeProject?.alias, "项目 Alpha");
        assert.ok(
          snapSelAlpha.tasks.recentEvents.every((e) => !e.summary.includes("项目 Beta")),
          "Alpha events must never contain Beta summaries",
        );

        const selectBeta = await client.callTool({
          name: "hub_app_select_project",
          arguments: { projectId: snapBeta.activeProject!.projectId },
        });
        const snapSelBeta = selectBeta.structuredContent as unknown as HubSnapshot;
        assert.equal(snapSelBeta.projectResolution, "resolved");
        assert.equal(snapSelBeta.activeProject?.alias, "项目 Beta");
        assert.ok(
          snapSelBeta.tasks.recentEvents.every((e) => !e.summary.includes("项目 Alpha")),
          "Beta events must never contain Alpha summaries",
        );

        // 7. Reject invalid URL workspacePath and unknown extra input fields
        const badUrlRes = await client.callTool({
          name: "hub_open",
          arguments: { workspacePath: "https://example.com/not-local" },
        });
        assert.equal(badUrlRes.isError, true);
        const badSnap = badUrlRes.structuredContent as unknown as HubSnapshot;
        assert.equal(badSnap.error?.code, "INVALID_INPUT");

        let rejectedUnknownField = false;
        try {
          const unknownFieldRes = await client.callTool({
            name: "hub_open",
            arguments: { unexpectedField: "blocked" },
          });
          rejectedUnknownField = Boolean(unknownFieldRes.isError);
        } catch {
          rejectedUnknownField = true;
        }
        assert.equal(rejectedUnknownField, true, "Unknown tool arguments must be rejected by strict schema");

        // 8. Poll with up-to-date stateVersion returns changed=false
        const pollNoChange = await client.callTool({
          name: "hub_app_poll",
          arguments: { sinceVersion: snapSelBeta.stateVersion },
        });
        const pollPayload = pollNoChange.structuredContent as {
          changed: boolean;
          stateVersion: number;
        };
        assert.equal(pollPayload.changed, false);
        assert.equal(pollPayload.stateVersion, snapSelBeta.stateVersion);
      } finally {
        await client.close();
        await transport.close();
      }

      // 9. Spawn a brand-new server process pointing at the same --data-dir -> verify state recovery
      const restarted = await connectStandaloneServer({
        dataDir,
        cwd: isolatedCwd,
        withUiExtensions: true,
      });
      try {
        const statusAfterRestart = await restarted.client.callTool({
          name: "hub_status",
          arguments: {},
        });
        const snapRestored = statusAfterRestart.structuredContent as unknown as HubSnapshot;
        assert.equal(snapRestored.projectResolution, "resolved");
        assert.equal(snapRestored.activeProject?.alias, "项目 Beta");
      } finally {
        await restarted.client.close();
        await restarted.transport.close();
      }
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.rmSync(isolatedCwd, { recursive: true, force: true });
    }
  });

  it("returns consistent Chinese text summary and text_only diagnostic for headless clients without UI extensions", async () => {
    const dataDir = createTempDir("ai-hub-headless-data-");
    const isolatedCwd = createTempDir("ai-hub-headless-cwd-");

    try {
      const { client, transport } = await connectStandaloneServer({
        dataDir,
        cwd: isolatedCwd,
        withUiExtensions: false,
      });

      try {
        const res = await client.callTool({
          name: "hub_open",
          arguments: {
            workspacePath: "D:\\IsolatedWork\\HeadlessProject",
            projectAlias: "无界面校验项目",
          },
        });
        assert.equal(res.isError, false);
        const snap = res.structuredContent as unknown as HubSnapshot;
        const text = getTextContent(res);

        assert.equal(snap.host.uiRenderMode, "text_only");
        assert.equal(snap.host.supportsMcpUi, false);
        assert.equal(snap.host.supportsAntigravityAuxPane, false);

        // Verify parity between structured snapshot and text output
        assert.ok(text.includes(`状态版本 v${snap.stateVersion}`));
        assert.ok(text.includes("无界面校验项目"));
        assert.ok(text.includes("text_only"));
        assert.ok(text.includes("Google Colab"));
        assert.ok(text.includes("Google Flow"));
        assert.ok(text.includes("Google AI Studio"));
        assert.ok(text.includes("未知"));
        assert.ok(text.includes("额外付费已关闭"));

        const statusRes = await client.callTool({
          name: "hub_status",
          arguments: {},
        });
        const statusSnap = statusRes.structuredContent as unknown as HubSnapshot;
        const statusText = getTextContent(statusRes);
        assert.equal(statusSnap.activeProject?.projectId, snap.activeProject?.projectId);
        assert.equal(statusText.includes("无界面校验项目"), true);
        assert.equal(statusText.includes("text_only"), true);
      } finally {
        await client.close();
        await transport.close();
      }
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.rmSync(isolatedCwd, { recursive: true, force: true });
    }
  });
});
