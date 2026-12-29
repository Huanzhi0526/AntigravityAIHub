import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps";
import { chromium } from "playwright-core";
import {
  AdapterRegistry,
  ColabReadOnlyAdapter,
  InMemoryOwnedRuntimeLookup,
  createAiStudioAdapter,
  createFlowAdapter,
  type ColabCliRunner,
} from "../../src/adapters/index.js";
import { createHubMcpServer } from "../../src/server/mcp-server.js";
import { HubService } from "../../src/server/snapshot.js";
import { HubDatabase } from "../../src/storage/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const builtPanelHtmlPath = path.join(repoRoot, "build", "plugin", "bin", "panel.html");

function findLocalChromiumExecutable(): string {
  const candidates = [
    process.env.AI_HUB_BROWSER_PATH,
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  ].filter((p): p is string => Boolean(p && p.trim().length > 0));

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    "未在本机找到 Chrome 或 Edge 可执行文件；可通过环境变量 AI_HUB_BROWSER_PATH 指定浏览器路径。",
  );
}

function buildSimulatedHostHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Colab Card UI Bridge Harness</title>
  <style>
    html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; }
    #mcp-app-frame { width: 100%; height: 100%; border: 0; display: block; }
  </style>
</head>
<body>
  <iframe id="mcp-app-frame" src="/panel.html"></iframe>
  <script>
    window.__hostBridge = {
      pendingInitialResult: null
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
            hostInfo: { name: "AntigravityHostSim", version: "2.43.1" },
            hostCapabilities: { serverTools: {}, openLinks: {} },
            hostContext: {
              theme: "light",
              platform: "web",
              displayMode: "inline",
              locale: "zh-CN",
              styles: {
                variables: {
                  "--color-background-primary": "#f6f8f7",
                  "--color-background-secondary": "#ffffff",
                  "--color-text-primary": "#1b2422"
                }
              }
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

describe("Real Chromium UI verification for T02 Colab card states and responsive zero-overflow", () => {
  it("renders connected Colab metrics, 3 ownership classes, stale timeout fallback, AUTH_REQUIRED, and zero overflow", async () => {
    assert.ok(fs.existsSync(builtPanelHtmlPath), "build/plugin/bin/panel.html must exist before UI test");
    const browserExecutable = findLocalChromiumExecutable();

    let mode: "connected" | "timeout" | "auth_required" = "connected";
    let clock = new Date("2026-12-28T11:30:00.000Z");

    const db = new HubDatabase(":memory:");
    const project = db.upsertAliasProject({ projectAlias: "Colab 面板联调项目" });

    const mockRunner: ColabCliRunner = {
      async locate() {
        return {
          found: true,
          executablePath: "D:\\MockTools\\colab.exe",
          locationLabel: "PATH 中的 colab.exe",
          source: "path",
        };
      },
      async exec(_exe, args) {
        if (args[0] === "version") {
          return { args, exitCode: 0, stdout: "Version: 0.8.1\n", stderr: "", timedOut: false, durationMs: 5 };
        }
        if (mode === "timeout") {
          return { args, exitCode: null, stdout: "", stderr: "", timedOut: true, durationMs: 15000 };
        }
        if (mode === "auth_required") {
          return {
            args,
            exitCode: 1,
            stdout: "",
            stderr: "To authorize colab-cli, visit this URL:\nEnter the authorization code: EOFError",
            timedOut: false,
            durationMs: 10,
          };
        }
        if (args[0] === "usage") {
          return {
            args,
            exitCode: 0,
            stdout: "Current balance: 88.50 compute units\nUsage rate: 2.35/hr\nActive assignments: 3\n",
            stderr: "",
            timedOut: false,
            durationMs: 10,
          };
        }
        if (args[0] === "sessions") {
          return {
            args,
            exitCode: 0,
            stdout: [
              "[aihub-job-101] m-s-hub-001 | Hardware: T4 | Shape: Standard | Variant: GPU",
              "[manual-exp] m-s-ext-002 | Hardware: CPU | Shape: High-RAM | Variant: DEFAULT",
              "[?] m-s-unk-003 | Hardware: L4 | Shape: Standard | Variant: GPU",
            ].join("\n"),
            stderr: "",
            timedOut: false,
            durationMs: 10,
          };
        }
        if (args[0] === "status") {
          return {
            args,
            exitCode: 0,
            stdout: [
              "[aihub-job-101] m-s-hub-001 | Hardware: T4 | Shape: Standard | Variant: GPU | Status: BUSY (train.py)",
              "[manual-exp] m-s-ext-002 | Hardware: CPU | Shape: High-RAM | Variant: DEFAULT | Status: IDLE",
            ].join("\n"),
            stderr: "",
            timedOut: false,
            durationMs: 10,
          };
        }
        if (args[0] === "whoami") {
          return {
            args,
            exitCode: 0,
            stdout:
              "Auth provider: oauth2\nEmail: ui.sample@example.com\nScopes:\n  - https://www.googleapis.com/auth/colaboratory\n",
            stderr: "",
            timedOut: false,
            durationMs: 10,
          };
        }
        throw new Error(`Unexpected command: ${args.join(" ")}`);
      },
    };

    const colabAdapter = new ColabReadOnlyAdapter({
      runner: mockRunner,
      ownedRuntimeLookup: new InMemoryOwnedRuntimeLookup([
        {
          endpoint: "m-s-hub-001",
          sessionName: "aihub-job-101",
          projectId: project.projectId,
          jobId: "job-101",
          origin: "hub_owned",
        },
      ]),
      freshTtlMs: 0,
      now: () => clock,
    });

    const service = new HubService({
      db,
      adapters: new AdapterRegistry([colabAdapter, createFlowAdapter({ env: {} }), createAiStudioAdapter()]),
    });

    const mcpServer = createHubMcpServer({
      service,
      panelLoader: { panelHtmlPath: builtPanelHtmlPath },
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client(
      { name: "antigravity-colab-ui-test", version: "2.43.1" },
      {
        capabilities: {
          extensions: {
            "io.modelcontextprotocol/ui": { mimeTypes: [RESOURCE_MIME_TYPE] },
            "com.google.antigravity/ui": { entrypoints: ["aux_pane"] },
          },
        } as Record<string, unknown>,
      },
    );

    await mcpServer.connect(serverTransport);
    await client.connect(clientTransport);

    const resourceRes = await client.readResource({ uri: "ui://ai-hub/panel.html" });
    const panelContent = resourceRes.contents[0];
    assert.ok(panelContent && "text" in panelContent);
    const panelHtml = panelContent.text;

    const initialOpen = await client.callTool({
      name: "hub_open",
      arguments: { projectId: project.projectId, refresh: true },
    });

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
    const browser = await chromium.launch({ executablePath: browserExecutable, headless: true });

    try {
      const page = await browser.newPage({ viewport: { width: 375, height: 800 } });
      const consoleErrors: string[] = [];
      const pageErrors: string[] = [];
      page.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
      });
      page.on("pageerror", (err) => pageErrors.push(err.message));

      await page.exposeFunction("__mcpCallTool", async (name: string, args: Record<string, unknown>) => {
        return await client.callTool({ name, arguments: args });
      });

      await page.addInitScript((initResult) => {
        window.addEventListener("DOMContentLoaded", () => {
          const bridge = (window as unknown as { __hostBridge?: { pendingInitialResult: unknown } })
            .__hostBridge;
          if (bridge) bridge.pendingInitialResult = initResult;
        });
      }, initialOpen);

      await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded" });
      const frame = page.frameLocator("#mcp-app-frame");

      // 1. Navigate to Colab tab and verify connected Colab view assertions
      await frame.locator("#tab-colab").click();
      const colabCard = frame.getByTestId("platform-card-colab");
      await colabCard.waitFor({ state: "visible", timeout: 10000 });
      await colabCard.locator("details summary").last().click();
      const connectedText = (await colabCard.textContent()) ?? "";
      assert.ok(connectedText.includes("已连接"));
      assert.ok(connectedText.includes("仅只读"));
      assert.ok(connectedText.includes("88.50"));
      assert.ok(connectedText.includes("CU"));
      assert.ok(connectedText.includes("2.35"));
      assert.ok(connectedText.includes("非纯赠额"));
      assert.ok(connectedText.includes("2026-12-28T11:30:00.000Z"));
      assert.ok(connectedText.includes("Windows 只读查询成功不代表算力创建/执行/释放能力已验证"));
      assert.ok(connectedText.includes("本任务自建"));
      assert.ok(connectedText.includes("其他来源"));
      assert.ok(connectedText.includes("归属未知（禁停）"));
      assert.ok(!connectedText.includes("ui.sample@example.com"), "Raw email must never render in UI");

      // Check zero horizontal overflow at 320px, 375px, 860px with 3 active runtimes
      for (const width of [320, 375, 860]) {
        await page.setViewportSize({ width, height: 800 });
        const handle = await page.locator("#mcp-app-frame").elementHandle();
        const cf = await handle?.contentFrame();
        assert.ok(cf);
        const dims = await cf.evaluate(() => ({
          scrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
        }));
        assert.ok(
          dims.scrollWidth <= dims.innerWidth,
          `Horizontal overflow on Colab card at width=${width}: ${dims.scrollWidth} > ${dims.innerWidth}`,
        );
      }

      // 2. Refresh during timeout -> stale badge + preserved 88.50 CU & original sampledAt
      mode = "timeout";
      clock = new Date("2026-12-28T11:36:00.000Z");
      await frame.locator("#btn-refresh").click();
      await frame.getByTestId("stale-badge-colab").waitFor({ state: "visible", timeout: 10000 });
      const staleText = (await colabCard.textContent()) ?? "";
      assert.ok(staleText.includes("陈旧数据"));
      assert.ok(staleText.includes("88.50"), "Stale view must preserve previous CU reading");
      assert.ok(staleText.includes("2026-12-28T11:30:00.000Z"), "Stale view must preserve original sampledAt");

      // Other two platform tabs remain healthy and reachable
      await frame.locator("#tab-flow").click();
      await frame.getByTestId("platform-card-flow").waitFor({ state: "visible" });
      await frame.locator("#tab-aistudio").click();
      await frame.getByTestId("platform-card-aistudio").waitFor({ state: "visible" });

      // 3. Refresh during AUTH_REQUIRED -> error banner on Colab tab only
      await frame.locator("#tab-colab").click();
      mode = "auth_required";
      await frame.locator("#btn-refresh").click();
      await frame.getByTestId("platform-error-colab").waitFor({ state: "visible", timeout: 10000 });
      const authText = (await colabCard.textContent()) ?? "";
      assert.ok(authText.includes("AUTH_REQUIRED"));
      assert.ok(authText.includes("未知"));

      assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join("; ")}`);
      assert.deepEqual(consoleErrors, [], `Unexpected console/CSP errors: ${consoleErrors.join("; ")}`);
    } finally {
      await browser.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      await client.close();
      await mcpServer.close();
      db.close();
    }
  });
});
