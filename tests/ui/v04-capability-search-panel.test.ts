import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { chromium } from "playwright-core";
import type { HubSnapshot } from "../../src/shared/index.js";

interface V04HostBridge {
  pendingInitialResult: unknown;
  pushToolResult(result: unknown): void;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const serverEntryPath = path.join(repoRoot, "build", "plugin", "bin", "ai-hub-server.mjs");

function findLocalChromiumExecutable(): string {
  const candidates = [
    process.env.AI_HUB_BROWSER_PATH,
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  ].filter((p): p is string => Boolean(p && p.trim().length > 0));

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error("未找到本机 Chrome / Edge 可执行文件。");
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

function buildSimulatedHostHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>V04 Simulated Host</title>
  <style>
    html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; }
    #mcp-app-frame { width: 100%; height: 100%; border: 0; display: block; }
  </style>
</head>
<body>
  <iframe id="mcp-app-frame" src="/panel.html"></iframe>
  <script>
    window.__hostBridge = {
      pendingInitialResult: null,
      pushToolResult(result) {
        const frame = document.getElementById("mcp-app-frame");
        if (!frame || !frame.contentWindow) return;
        frame.contentWindow.postMessage({
          jsonrpc: "2.0",
          method: "ui/notifications/tool-result",
          params: result
        }, "*");
      }
    };

    window.addEventListener("message", async (event) => {
      const frame = document.getElementById("mcp-app-frame");
      if (!frame || event.source !== frame.contentWindow) return;
      const msg = event.data;
      if (!msg || msg.jsonrpc !== "2.0") return;

      if (msg.method === "ui/initialize") {
        frame.contentWindow.postMessage({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            protocolVersion: msg.params?.protocolVersion || "2026-01-26",
            hostInfo: { name: "AntigravitySim", version: "2.43.1" },
            hostCapabilities: { serverTools: {}, openLinks: {} },
            hostContext: {
              theme: "light",
              safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 0 }
            }
          }
        }, "*");
        return;
      }

      if (msg.method === "ui/notifications/initialized") {
        if (window.__hostBridge.pendingInitialResult) {
          const initial = window.__hostBridge.pendingInitialResult;
          window.__hostBridge.pendingInitialResult = null;
          frame.contentWindow.postMessage({
            jsonrpc: "2.0",
            method: "ui/notifications/tool-result",
            params: initial
          }, "*");
        }
        return;
      }

      if (msg.method === "tools/call") {
        try {
          const result = await window.__mcpCallTool(msg.params.name, msg.params.arguments || {});
          frame.contentWindow.postMessage({ jsonrpc: "2.0", id: msg.id, result }, "*");
        } catch (err) {
          frame.contentWindow.postMessage({
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32603, message: String(err && err.message || err) }
          }, "*");
        }
        return;
      }

      if (msg.method === "ping") {
        frame.contentWindow.postMessage({ jsonrpc: "2.0", id: msg.id, result: {} }, "*");
      }
    });
  </script>
</body>
</html>`;
}

describe("V04 (#24) sidebar cross-platform purpose search, honest action gating & return state", () => {
  it("searches across all 3 platforms from Overview, shows same-name models side-by-side, routes cleanly to tools or repair steps, preserves AI Studio query/scroll, and keeps 375x760 geometry intact", async () => {
    const browserExecutable = findLocalChromiumExecutable();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-v04-ui-"));
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-v04-uicwd-"));

    const client = new Client({ name: "v04-ui-host", version: "0.2.0" }, { capabilities: {} });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, `--data-dir=${dataDir}`],
      cwd,
      env: buildIsolatedOfflineEnv(cwd),
      stderr: "pipe",
    });
    await client.connect(transport);

    const resourceRes = await client.readResource({ uri: "ui://ai-hub/panel.html" });
    const panelContent = resourceRes.contents[0];
    assert.ok(panelContent && "text" in panelContent);
    const panelHtml = panelContent.text;

    const initialOpen = await client.callTool({ name: "hub_open", arguments: {} });
    const initialSnap = initialOpen.structuredContent as unknown as HubSnapshot;
    assert.ok(initialSnap.capabilityCatalog);

    const httpServer = http.createServer((req, res) => {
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
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const port = (httpServer.address() as AddressInfo).port;

    const browser = await chromium.launch({
      executablePath: browserExecutable,
      headless: true,
    });

    try {
      const page = await browser.newPage({ viewport: { width: 375, height: 760 } });
      const consoleErrors: string[] = [];
      const pageErrors: string[] = [];
      page.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
      });
      page.on("pageerror", (err) => pageErrors.push(err.message));

      await page.exposeFunction(
        "__mcpCallTool",
        async (name: string, args: Record<string, unknown>) =>
          client.callTool({ name, arguments: args }),
      );

      await page.addInitScript((initResult) => {
        window.addEventListener("DOMContentLoaded", () => {
          const bridge = (window as unknown as { __hostBridge?: V04HostBridge }).__hostBridge;
          if (bridge) {
            bridge.pendingInitialResult = initResult;
          }
        });
      }, initialOpen);

      await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded" });
      const frame = page.frameLocator("#mcp-app-frame");
      await frame.getByTestId("overview-platform-colab").waitFor({ state: "visible", timeout: 10000 });

      const getContentFrame = async () => {
        const handle = await page.locator("#mcp-app-frame").elementHandle();
        const cf = await handle?.contentFrame();
        assert.ok(cf);
        return cf;
      };
      const cf = await getContentFrame();

      // 1. Verify Wave 1 geometry invariant at 375x760 (nav <= 125px & 3 platforms above fold)
      const geom = await cf.evaluate(() => ({
        navBottom: document.querySelector("nav.hub-nav")!.getBoundingClientRect().bottom,
        colabBottom: document.querySelector('[data-testid="overview-platform-colab"]')!.getBoundingClientRect().bottom,
        flowBottom: document.querySelector('[data-testid="overview-platform-flow"]')!.getBoundingClientRect().bottom,
        aiBottom: document.querySelector('[data-testid="overview-platform-aistudio"]')!.getBoundingClientRect().bottom,
        vh: window.innerHeight,
      }));
      assert.ok(geom.navBottom <= 125, `Nav bottom must be <= 125px, got ${geom.navBottom}`);
      assert.ok(geom.colabBottom <= geom.vh);
      assert.ok(geom.flowBottom <= geom.vh);
      assert.ok(geom.aiBottom <= geom.vh);

      // 2. Overview cross-platform search for "生图" shows BOTH AI Studio & Flow Nano Banana side-by-side
      const overviewSearch = frame.getByTestId("overview-capability-search-input");
      await overviewSearch.fill("生图");
      await frame.getByTestId("overview-cap-result-aistudio:image").waitFor({ state: "visible" });
      await frame.getByTestId("overview-cap-result-flow:image").waitFor({ state: "visible" });
      await frame.getByTestId("overview-same-name-notice-nano-banana").waitFor({ state: "visible" });

      // Offline isolated env (R01 #49): uninstalled Flow MUST show "安装并连接 Flow" (never fake Run button!)
      const flowActionText = (
        await frame.getByTestId("overview-cap-action-flow:image").textContent()
      )?.trim();
      assert.equal(flowActionText, "查看本机接入说明");

      // Check zero horizontal overflow at 320px with expanded search results
      await page.setViewportSize({ width: 320, height: 760 });
      const overflow320 = await cf.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
      }));
      assert.ok(overflow320.scrollWidth <= overflow320.clientWidth + 1);
      await page.setViewportSize({ width: 375, height: 760 });

      // R01 (#49): Clicking "安装并连接 Flow" stays in-place on Flow page (never redirects to Settings -> Diagnostics!)
      await frame.getByTestId("overview-cap-action-flow:image").click();
      await frame.getByTestId("platform-card-flow").waitFor({ state: "visible" });
      await frame.getByTestId("flow-setup-notice").waitFor({ state: "visible" });
      await frame.getByTestId("flow-in-place-guidance").waitFor({ state: "visible" });

      // 3. Return to Overview, search "配音" -> enters AI Studio speech tool with honest metadata
      await frame.locator("#tab-overview").click();
      await frame.getByTestId("overview-capability-search-input").fill("配音");
      await frame.getByTestId("overview-cap-result-aistudio:speech").waitFor({ state: "visible" });
      await frame.getByTestId("overview-cap-action-aistudio:speech").click();
      await frame.getByTestId("studio-advanced").click();
      await frame.getByTestId("aistudio-tool-capability-meta").waitFor({ state: "visible" });
      const speechMeta = (
        await frame.getByTestId("aistudio-tool-capability-meta").textContent()
      ) ?? "";
      assert.ok(speechMeta.includes("网页语音次数"));
      assert.ok(speechMeta.includes("仅本地草稿"));
      await frame.getByTestId("aistudio-tool-blocked-reason").waitFor({ state: "visible" });

      // 4. AI Studio catalog preserves search query AND scroll position across Back / Escape
      await frame.locator("#btn-aistudio-back-catalog").click();
      await frame.locator("#aistudio-tool-search").waitFor({ state: "visible" });
      await cf.evaluate(() => {
        const view = document.querySelector(".view");
        if (view) view.scrollTop = 180;
      });
      const savedScroll = await cf.evaluate(() => document.querySelector(".view")?.scrollTop ?? 0);
      assert.ok(savedScroll > 0, "Expected catalog to be scrollable before opening tool");

      await frame.getByTestId("aistudio-tool-reasoning").click();
      await frame.getByTestId("studio-advanced").click();
      await frame.getByTestId("aistudio-tool-channel-disclaimer").waitFor({ state: "visible" });
      const reasoningDisclaimer = (
        await frame.getByTestId("aistudio-tool-channel-disclaimer").textContent()
      ) ?? "";
      assert.ok(reasoningDisclaimer.includes("Gemini Decision"));

      // Escape returns to catalog & restores scrollTop
      await page.keyboard.press("Escape");
      await frame.locator("#aistudio-tool-search").waitFor({ state: "visible" });
      const restoredScroll = await cf.evaluate(() => document.querySelector(".view")?.scrollTop ?? 0);
      assert.ok(Math.abs(restoredScroll - savedScroll) <= 5, `Expected scroll ~${savedScroll}, got ${restoredScroll}`);

      // Search query preserved across tool entry & back
      await frame.locator("#aistudio-tool-search").fill("Nano Banana");
      await frame.getByTestId("aistudio-tool-image").click();
      await frame.getByTestId("studio-advanced").click();
      await frame.getByTestId("aistudio-tool-channel-disclaimer").waitFor({ state: "visible" });
      await frame.locator("#btn-aistudio-back-catalog").click();
      assert.equal(await frame.locator("#aistudio-tool-search").inputValue(), "Nano Banana");

      assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join("; ")}`);
      assert.deepEqual(consoleErrors, [], `Unexpected console/CSP errors: ${consoleErrors.join("; ")}`);
    } finally {
      await browser.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      await client.close();
      await transport.close();
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
