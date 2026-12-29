import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { chromium } from "playwright-core";
import {
  GLOBAL_TOOLBOX_PROJECT_ID,
  type HubSnapshot,
} from "../../src/shared/index.js";
import type { AiStudioHandoffResult } from "../../src/server/snapshot.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const serverEntry = path.join(repoRoot, "build", "plugin", "bin", "ai-hub-server.mjs");

function findSystemBrowser(): string {
  const candidates = [
    process.env.CHROME_PATH,
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  ].filter((c): c is string => Boolean(c));
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error("No local Chromium/Edge executable found for UI bridge test.");
}

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function buildSimulatedHostHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>V01 Global Toolbox Host Bridge</title>
  <style>
    html, body { margin: 0; padding: 0; height: 100%; background: #ffffff; }
    iframe { border: 0; width: 100%; height: 100vh; display: block; }
  </style>
</head>
<body>
  <iframe id="mcp-app-frame" sandbox="allow-scripts allow-same-origin" src="/panel.html"></iframe>
  <script>
    (function () {
      const iframe = document.getElementById("mcp-app-frame");
      const bridge = { initializedCount: 0, pendingInitialResult: null };
      window.__hostBridge = bridge;

      window.addEventListener("message", async (event) => {
        if (event.source !== iframe.contentWindow) return;
        const msg = event.data;
        if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") return;

        if (msg.method === "ui/initialize") {
          iframe.contentWindow.postMessage({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              protocolVersion: "2025-11-26",
              hostInfo: { name: "v01-host", version: "0.2.0" },
              hostCapabilities: { openLinks: {}, serverTools: {} },
              hostContext: { theme: "light", platform: "desktop" },
            },
          }, "*");
          return;
        }
        if (msg.method === "ui/notifications/initialized") {
          bridge.initializedCount += 1;
          if (bridge.pendingInitialResult) {
            iframe.contentWindow.postMessage({
              jsonrpc: "2.0",
              method: "ui/notifications/tool-result",
              params: bridge.pendingInitialResult,
            }, "*");
            bridge.pendingInitialResult = null;
          }
          return;
        }
        if (msg.method === "tools/call") {
          try {
            const res = await window.__mcpCallTool(msg.params.name, msg.params.arguments || {});
            iframe.contentWindow.postMessage({ jsonrpc: "2.0", id: msg.id, result: res }, "*");
          } catch (err) {
            iframe.contentWindow.postMessage({
              jsonrpc: "2.0",
              id: msg.id,
              error: { code: -32603, message: String(err) },
            }, "*");
          }
          return;
        }
        if (msg.id !== undefined) {
          iframe.contentWindow.postMessage({ jsonrpc: "2.0", id: msg.id, result: {} }, "*");
        }
      });
    })();
  </script>
</body>
</html>`;
}

describe("V01 (#21) Headless Chromium Global Toolbox panel bridge", () => {
  it("opens Global Toolbox directly, saves & recovers an unshared draft across reopen without leaking to Agent, and distinguishes same-name legacy Demo projects", async () => {
    const browserExecutable = findSystemBrowser();
    const dataDir = createTempDir("ai-hub-v01-ui-");
    const emptyPath = createTempDir("ai-hub-v01-ui-path-");

    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value === undefined) continue;
      const upper = key.toUpperCase();
      if (
        upper === "PATH" ||
        upper === "USERPROFILE" ||
        upper === "HOME" ||
        upper === "LOCALAPPDATA" ||
        upper === "APPDATA" ||
        upper.startsWith("AI_HUB_COLAB_") ||
        upper.startsWith("AI_HUB_GFLOW_") ||
        upper.startsWith("AI_HUB_FLOW_") ||
        upper.startsWith("AI_HUB_TRUSTED_WORKSPACE")
      ) {
        continue;
      }
      env[key] = value;
    }
    env.PATH = path.dirname(process.execPath);
    env.HOME = emptyPath;
    env.USERPROFILE = emptyPath;
    env.LOCALAPPDATA = emptyPath;
    env.APPDATA = emptyPath;
    env.AI_HUB_TRUSTED_WORKSPACE = "D:\\SampleRepo\\MyApp";

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntry, "--data-dir", dataDir],
      cwd: dataDir,
      env,
      stderr: "pipe",
    });
    const client = new Client({ name: "v01-ui-test-host", version: "0.2.0" });
    await client.connect(transport);

    let server: http.Server | null = null;
    let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;

    try {
      // Seed two same-name legacy "Demo" projects (one workspace, one alias)
      await client.callTool({
        name: "hub_open",
        arguments: {
          sessionId: "seed-ws",
          workspacePath: "D:\\LegacyWorkspaces\\Demo",
          projectAlias: "Demo",
        },
      });
      await client.callTool({
        name: "hub_open",
        arguments: {
          sessionId: "seed-alias",
          projectAlias: "Demo",
        },
      });

      const resourceRes = await client.readResource({ uri: "ui://ai-hub/panel.html" });
      const panelContent = resourceRes.contents[0];
      assert.ok(panelContent && "text" in panelContent);
      const panelHtml = panelContent.text;

      const initialOpenResult = await client.callTool({
        name: "hub_open",
        arguments: {},
      });
      const initialSnap = initialOpenResult.structuredContent as unknown as HubSnapshot;
      assert.equal(initialSnap.scopeMode, "global");
      assert.equal(initialSnap.activeProject?.projectId, GLOBAL_TOOLBOX_PROJECT_ID);

      server = http.createServer((req, res) => {
        const reqPath = (req.url ?? "/").split("?")[0];
        if (reqPath === "/panel.html") {
          res.writeHead(200, {
            "Content-Type": "text/html; charset=utf-8",
            "Content-Security-Policy":
              "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:;",
          });
          res.end(panelHtml);
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(buildSimulatedHostHtml());
      });
      await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
      const port = (server.address() as AddressInfo).port;
      const hostUrl = `http://127.0.0.1:${port}/`;

      browser = await chromium.launch({ executablePath: browserExecutable, headless: true });
      const page = await browser.newPage({ viewport: { width: 375, height: 760 } });
      const consoleErrors: string[] = [];
      const pageErrors: string[] = [];
      await page.exposeFunction(
        "__mcpCallTool",
        async (name: string, args: Record<string, unknown>) =>
          await client.callTool({ name, arguments: args }),
      );
      page.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
      });
      page.on("pageerror", (err) => pageErrors.push(err.message));
      await page.addInitScript((initResult) => {
        window.addEventListener("DOMContentLoaded", () => {
          const b = (window as unknown as { __hostBridge?: { pendingInitialResult: unknown } })
            .__hostBridge;
          if (b && !window.sessionStorage.getItem("__v01_init_sent")) {
            window.sessionStorage.setItem("__v01_init_sent", "1");
            b.pendingInitialResult = initResult;
          }
        });
      }, initialOpenResult);

      await page.goto(hostUrl, { waitUntil: "domcontentloaded" });
      const frame = page.frameLocator("#mcp-app-frame");

      // 1. Direct Global Toolbox entry with no forced project selector + read-only detected workspace hint
      await frame.getByTestId("active-project-name").filter({ hasText: "全局工具箱" }).waitFor({
        timeout: 10000,
      });
      assert.deepEqual(consoleErrors, [], `Unexpected console errors: ${consoleErrors.join("; ")}`);
      assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join("; ")}`);
      await frame.getByTestId("project-selector").waitFor({ state: "hidden", timeout: 10000 });
      const wsHint = await frame.getByTestId("detected-workspace-note").textContent();
      assert.ok(wsHint?.includes("MyApp") && wsHint.includes("未自动关联"));

      // 2. Save a private global draft via panel UI (sharedWithAgent defaults unchecked)
      await frame.getByTestId("btn-global-draft-new").click();
      await frame.locator("#global-draft-title").fill("海报灵感草稿");
      await frame.locator("#global-draft-prompt").fill("UI-PRIVATE-DRAFT-4421");
      await frame.getByTestId("btn-global-draft-save").click();
      await frame.getByTestId("global-drafts-list").filter({ hasText: "海报灵感草稿" }).waitFor({
        timeout: 10000,
      });

      // Verify Agent CANNOT see this unshared draft
      const agentListRes = await client.callTool({
        name: "hub_handoff",
        arguments: { action: "list_global_drafts", sessionId: "session_primary" },
      });
      const agentList = agentListRes.structuredContent as unknown as AiStudioHandoffResult;
      assert.equal(agentList.globalDrafts?.length, 0);
      assert.ok(!JSON.stringify(agentList).includes("UI-PRIVATE-DRAFT-4421"));

      // 3. Reopen the panel fresh (simulate closing and reopening sidebar) -> panel recovers draft via hub_app_poll!
      await page.reload({ waitUntil: "domcontentloaded" });
      await frame.getByTestId("global-drafts-list").filter({ hasText: "海报灵感草稿" }).waitFor({
        timeout: 10000,
      });

      // 4. Open Settings -> 项目 to view legacy projects -> both same-name Demo entries visible separately
      await frame.locator("#btn-nav-settings").click();
      await frame.locator('[data-action="settings-set-section"][data-section="project"]').click();
      await frame.getByTestId("project-selector").waitFor({ state: "visible", timeout: 10000 });
      const selectorText = (await frame.getByTestId("project-selector").textContent()) ?? "";
      assert.ok(selectorText.includes("Demo · 工作区项目"));
      assert.ok(selectorText.includes("Demo · 别名项目"));

      // Select workspace Demo, then click "返回全局工具箱"
      await frame.locator("button.project-option", { hasText: "Demo · 工作区项目" }).click();
      await frame.getByTestId("active-project-name").filter({ hasText: "Demo" }).waitFor({
        timeout: 10000,
      });
      await frame.getByTestId("btn-return-global-toolbox").click();
      await frame.getByTestId("active-project-name").filter({ hasText: "全局工具箱" }).waitFor({
        timeout: 10000,
      });
      assert.deepEqual(consoleErrors, [], `Unexpected console errors: ${consoleErrors.join("; ")}`);
      assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join("; ")}`);
    } finally {
      if (browser) await browser.close();
      if (server) server.close();
      await client.close();
      await transport.close();
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      fs.rmSync(emptyPath, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
