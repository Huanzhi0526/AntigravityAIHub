import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps";
import { chromium } from "playwright-core";
import {
  AdapterRegistry,
  FlowReadOnlyAdapter,
  createAiStudioAdapter,
  createColabAdapter,
  flowAdapter,
  type ColabCliRunner,
} from "../../src/adapters/index.js";
import { createHubMcpServer } from "../../src/server/mcp-server.js";
import { HubService } from "../../src/server/snapshot.js";
import { HubDatabase } from "../../src/storage/index.js";

const NOT_INSTALLED_COLAB_RUNNER: ColabCliRunner = {
  async locate() {
    return {
      found: false,
      locationLabel: "未检测到本机 colab 可执行文件",
      checkedHints: ["PATH", "~/.local/bin/"],
    };
  },
  async exec() {
    throw new Error("Should not execute when Colab CLI is not installed");
  },
};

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
  <title>Simulated Antigravity Host (Flow T03)</title>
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
      openedLinks: []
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
              styles: { variables: {} }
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

      if (msg.method === "ui/open-link") {
        window.__hostBridge.openedLinks.push(msg.params?.url || "");
        frame.contentWindow.postMessage({ jsonrpc: "2.0", id: msg.id, result: {} }, "*");
      }
    });
  </script>
</body>
</html>`;
}

describe("Real Chromium UI rendering for T03 Flow credit pools, risk disclaimer, 429 stale transition, and zero overflow", () => {
  it("renders Flow credit pools, no-fallback tag, risk notice, boundary, and stale 429 badge with zero overflow at 320/375/860px", async () => {
    const browserExecutable = findLocalChromiumExecutable();
    let mode: "connected" | "rate_limit" = "connected";
    let nowMs = Date.parse("2026-12-28T19:00:00.000Z");

    const adapter = new FlowReadOnlyAdapter({
      locator: {
        locate: () => ({
          found: true,
          disabled: false,
          executablePath: "C:\\IsolatedFlow\\Scripts\\gflow.exe",
          source: "env_dir",
          locationLabel: "隔离目录 AI_HUB_GFLOW_DIR（Scripts/gflow.exe）",
        }),
      },
      executor: {
        async run(req) {
          if (req.action === "version") {
            return { exitCode: 0, stdout: "gflow-cli 0.124.0", stderr: "", timedOut: false };
          }
          if (req.action === "auth_status") {
            return {
              exitCode: 0,
              stdout: JSON.stringify({ authenticated: true, alias: "demo-flow-user" }),
              stderr: "",
              timedOut: false,
            };
          }
          if (mode === "rate_limit") {
            return {
              exitCode: 1,
              stdout: JSON.stringify({ status_code: 429, error: "Too Many Requests", retry_after: 60 }),
              stderr: "",
              timedOut: false,
            };
          }
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              daily_flow_credits: { remaining: 35, limit: 50, reset_at: "2026-12-29T00:00:00Z" },
              monthly_flow_credits: { remaining: 680, limit: 1000, reset_at: "2027-01-12T00:00:00Z" },
              other_ai_credits: { remaining: 950 },
              image_quota: null,
            }),
            stderr: "",
            timedOut: false,
          };
        },
      },
      cache: new flowAdapter.InMemoryFlowReadOnlyCache(),
      now: () => new Date(nowMs),
    });

    const db = new HubDatabase(":memory:");
    const service = new HubService({
      db,
      adapters: new AdapterRegistry([
        createColabAdapter({ runner: NOT_INSTALLED_COLAB_RUNNER }),
        adapter,
        createAiStudioAdapter(),
      ]),
    });
    const mcpServer = createHubMcpServer({ service });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client(
      { name: "t03-ui-bridge", version: "1.0.0" },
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

    const initialResult = await client.callTool({
      name: "hub_open",
      arguments: { projectAlias: "Flow面板实测", refresh: true },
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
      const page = await browser.newPage({ viewport: { width: 375, height: 700 } });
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
      }, initialResult);

      await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded" });
      const frame = page.frameLocator("#mcp-app-frame");

      await frame.locator("#tab-flow").click();
      const flowCard = frame.getByTestId("platform-card-flow");
      await flowCard.waitFor({ state: "visible", timeout: 10000 });
      await flowCard.locator('details[data-patch-key="flow-details"] > summary').click();

      assert.equal(await frame.getByTestId("metric-flow-daily_flow_credits").textContent(), "35 / 50 积分");
      assert.equal(await frame.getByTestId("metric-flow-monthly_flow_credits").textContent(), "680 / 1000 积分");
      assert.equal(await frame.getByTestId("metric-flow-other_ai_credits").textContent(), "950 AI 积分");
      assert.equal(await frame.getByTestId("metric-flow-image_quota").textContent(), "未知");
      assert.ok((await frame.getByTestId("no-fallback-flow-other_ai_credits").textContent())?.includes("默认不自动补扣"));
      assert.ok((await frame.getByTestId("dep-flow").textContent())?.includes("v0.124.0"));
      assert.ok((await frame.getByTestId("risk-flow").textContent())?.includes("非官方"));
      assert.ok((await frame.getByTestId("boundary-flow").textContent())?.includes("须到官网核对"));

      // Trigger manual refresh -> enters 429 rate limit & preserves stale values
      mode = "rate_limit";
      nowMs += 60_000;
      await frame.locator("#btn-refresh").click();
      await frame.getByTestId("guard-badge-flow").filter({ hasText: "429 限流退避" }).waitFor({
        timeout: 10000,
      });
      const staleDailyText = (await frame.getByTestId("metric-flow-daily_flow_credits").textContent()) ?? "";
      assert.ok(staleDailyText.includes("35 / 50 积分"));
      assert.ok(staleDailyText.includes("陈旧"));
      assert.ok((await frame.getByTestId("error-flow").textContent())?.includes("RATE_LIMITED"));

      // Verify Colab and AI Studio tabs remain intact
      await frame.locator("#tab-colab").click();
      assert.ok(((await frame.getByTestId("platform-card-colab").textContent()) ?? "").includes("未连接"));
      await frame.locator("#tab-aistudio").click();
      await frame.getByTestId("platform-card-aistudio").waitFor({ state: "visible" });

      // Verify zero horizontal overflow across 320px, 375px, 860px
      for (const width of [320, 375, 860]) {
        await page.setViewportSize({ width, height: 700 });
        const handle = await page.locator("#mcp-app-frame").elementHandle();
        const cf = await handle?.contentFrame();
        assert.ok(cf);
        const dims = await cf.evaluate(() => ({
          scrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
        }));
        assert.ok(
          dims.scrollWidth <= dims.innerWidth,
          `Horizontal overflow on Flow card at width=${width}: scrollWidth=${dims.scrollWidth} > innerWidth=${dims.innerWidth}`,
        );
      }

      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      await browser.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      await client.close();
      await mcpServer.close();
      db.close();
    }
  });
});
