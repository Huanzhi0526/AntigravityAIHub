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
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  ].filter((p): p is string => Boolean(p && p.trim().length > 0));
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error("未在本机找到 Chrome/Edge 可执行文件");
}

function buildHostHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>V09 Colab Panel Harness</title>
  <style>html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden}#mcp-app-frame{width:100%;height:100%;border:0;display:block}</style>
</head>
<body>
  <iframe id="mcp-app-frame" src="/panel.html"></iframe>
  <script>
    window.__hostBridge = { pendingInitialResult: null };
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
            hostContext: { theme: "light", platform: "web", displayMode: "inline", locale: "zh-CN" }
          }
        }, "*");
        return;
      }
      if (msg.method === "ui/notifications/initialized") {
        if (window.__hostBridge.pendingInitialResult) {
          const initial = window.__hostBridge.pendingInitialResult;
          window.__hostBridge.pendingInitialResult = null;
          frame.contentWindow.postMessage({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: initial }, "*");
        }
        return;
      }
      if (msg.method === "tools/call") {
        try {
          const result = await window.__mcpCallTool(msg.params.name, msg.params.arguments || {});
          frame.contentWindow.postMessage({ jsonrpc: "2.0", id: msg.id, result }, "*");
        } catch (err) {
          frame.contentWindow.postMessage({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: String(err && err.message || err) } }, "*");
        }
        return;
      }
      if (msg.method === "ui/open-link") {
        window.__openedLinks.push(msg.params && msg.params.url);
        frame.contentWindow.postMessage({ jsonrpc: "2.0", id: msg.id, result: {} }, "*");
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

describe("V09 (#29) Colab panel UI honesty, real sparkline, and fault isolation", () => {
  it("distinguishes no_data, read_error, verified_zero, real SVG sparkline (>=2 samples), stale fallback, and runtime ownership", async () => {
    assert.ok(fs.existsSync(builtPanelHtmlPath), "build/plugin/bin/panel.html must exist");
    const browserExecutable = findLocalChromiumExecutable();

    type Scenario = "missing" | "read_error" | "zero_empty" | "connected_1" | "connected_2" | "timeout";
    let scenario: Scenario = "missing";
    let tick = new Date("2026-12-29T09:00:00.000Z");

    const runner: ColabCliRunner = {
      async locate() {
        if (scenario === "missing") {
          return { found: false, locationLabel: "未检测到本机 colab", checkedHints: ["PATH"] };
        }
        return { found: true, executablePath: "D:\\Mock\\colab.exe", locationLabel: "PATH", source: "path" };
      },
      async exec(_exe, args) {
        if (args[0] === "version") return { args, exitCode: 0, stdout: "Version: 0.8.1\n", stderr: "", timedOut: false, durationMs: 5 };
        if (scenario === "read_error") return { args, exitCode: 1, stdout: "", stderr: "boom", timedOut: false, durationMs: 5 };
        if (scenario === "timeout") return { args, exitCode: null, stdout: "", stderr: "", timedOut: true, durationMs: 15000 };
        if (scenario === "zero_empty") {
          if (args[0] === "usage") return { args, exitCode: 0, stdout: "Current balance: 0.00 compute units\nUsage rate: 0.00/hr\nActive assignments: 0\n", stderr: "", timedOut: false, durationMs: 5 };
          if (args[0] === "sessions") return { args, exitCode: 0, stdout: "[colab] No active sessions found on server.\n", stderr: "", timedOut: false, durationMs: 5 };
          if (args[0] === "whoami") return { args, exitCode: 0, stdout: "Auth provider: oauth2\nEmail: zero@example.test\n", stderr: "", timedOut: false, durationMs: 5 };
        }
        if (scenario === "connected_1" || scenario === "connected_2") {
          const bal = scenario === "connected_1" ? "95.00" : "92.50";
          if (args[0] === "usage") return { args, exitCode: 0, stdout: `Current balance: ${bal} compute units\nUsage rate: 2.10/hr\nActive assignments: 3\n`, stderr: "", timedOut: false, durationMs: 5 };
          if (args[0] === "sessions") {
            return {
              args,
              exitCode: 0,
              stdout: [
                "[aihub-v09] m-s-hub-9 | Hardware: T4 | Shape: Standard | Variant: GPU",
                "[manual-nb] m-s-ext-9 | Hardware: CPU | Shape: High-RAM | Variant: DEFAULT",
                "[?] m-s-unk-9 | Hardware: L4 | Shape: Standard | Variant: GPU",
              ].join("\n"),
              stderr: "",
              timedOut: false,
              durationMs: 5,
            };
          }
          if (args[0] === "status") {
            return {
              args,
              exitCode: 0,
              stdout: [
                "[aihub-v09] m-s-hub-9 | Hardware: T4 | Shape: Standard | Variant: GPU | Status: BUSY (run.py)",
                "[manual-nb] m-s-ext-9 | Hardware: CPU | Shape: High-RAM | Variant: DEFAULT | Status: IDLE",
              ].join("\n"),
              stderr: "",
              timedOut: false,
              durationMs: 5,
            };
          }
          if (args[0] === "whoami") return { args, exitCode: 0, stdout: "Auth provider: oauth2\nEmail: ui.v09@example.test\n", stderr: "", timedOut: false, durationMs: 5 };
        }
        return { args, exitCode: 1, stdout: "", stderr: "unexpected", timedOut: false, durationMs: 5 };
      },
    };

    const db = new HubDatabase(":memory:");
    const colabAdapter = new ColabReadOnlyAdapter({
      runner,
      ownedRuntimeLookup: new InMemoryOwnedRuntimeLookup([
        {
          endpoint: "m-s-hub-9",
          sessionName: "aihub-v09",
          projectId: "proj_000000000000",
          jobId: "job-v09",
          origin: "hub_owned",
        },
      ]),
      freshTtlMs: 0,
      now: () => tick,
    });
    const service = new HubService({
      db,
      adapters: new AdapterRegistry([colabAdapter, createFlowAdapter({ env: {} }), createAiStudioAdapter()]),
    });
    const mcpServer = createHubMcpServer({ service, panelLoader: { panelHtmlPath: builtPanelHtmlPath } });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client(
      { name: "antigravity-v09-ui", version: "2.43.1" },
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

    const res = await client.readResource({ uri: "ui://ai-hub/panel.html" });
    const htmlItem = res.contents[0];
    assert.ok(htmlItem && "text" in htmlItem);
    const panelHtml = htmlItem.text;
    const initialOpen = await client.callTool({ name: "hub_open", arguments: { refresh: true } });

    const server = http.createServer((req, resHttp) => {
      if ((req.url ?? "/").split("?")[0] === "/panel.html") {
        resHttp.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:;",
        });
        resHttp.end(panelHtml);
        return;
      }
      resHttp.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      resHttp.end(buildHostHtml());
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const browser = await chromium.launch({ executablePath: browserExecutable, headless: true });

    try {
      const page = await browser.newPage({ viewport: { width: 375, height: 800 } });
      const consoleErrors: string[] = [];
      const pageErrors: string[] = [];
      page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(m.text()); });
      page.on("pageerror", (e) => pageErrors.push(e.message));

      await page.exposeFunction("__mcpCallTool", async (name: string, args: Record<string, unknown>) =>
        client.callTool({ name, arguments: args }),
      );
      await page.addInitScript((initResult) => {
        (window as unknown as { __openedLinks: string[] }).__openedLinks = [];
        window.addEventListener("DOMContentLoaded", () => {
          const bridge = (window as unknown as { __hostBridge?: { pendingInitialResult: unknown } }).__hostBridge;
          if (bridge) bridge.pendingInitialResult = initResult;
        });
      }, initialOpen);

      await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded" });
      const frame = page.frameLocator("#mcp-app-frame");

      // 1. CLI missing -> no_data ("未获取"), NO sparkline chart, Flow/AI Studio accessible
      await frame.locator("#tab-colab").click();
      await frame.getByTestId("colab-usage-chart-empty").waitFor({ state: "visible", timeout: 10000 });
      assert.equal(await frame.getByTestId("colab-usage-chart").count(), 0);
      assert.ok(((await frame.getByTestId("metric-colab-total_cu").textContent()) ?? "").includes("未获取"));
      assert.ok(((await frame.getByTestId("colab-usage-state-badge").textContent()) ?? "").includes("未获取"));

      await frame.locator("#tab-flow").click();
      await frame.getByTestId("platform-card-flow").waitFor({ state: "visible" });
      await frame.locator("#tab-aistudio").click();
      await frame.getByTestId("platform-card-aistudio").waitFor({ state: "visible" });

      // 2. CLI read error with no cache -> read_error ("读取失败"), NO chart
      await frame.locator("#tab-colab").click();
      scenario = "read_error";
      await frame.getByTestId("btn-colab-refresh").click();
      await frame.getByTestId("platform-error-colab").waitFor({ state: "visible", timeout: 10000 });
      assert.ok(((await frame.getByTestId("metric-colab-total_cu").textContent()) ?? "").includes("读取失败"));
      assert.equal(await frame.getByTestId("colab-usage-chart").count(), 0);

      // 3. Genuine 0.00 CU & empty sessions -> verified_zero, 1 sample -> still NO chart!
      scenario = "zero_empty";
      tick = new Date("2026-12-29T09:05:00.000Z");
      await frame.getByTestId("btn-colab-refresh").click();
      await frame.locator('[data-testid="colab-usage-state-badge"][data-usage-state="verified_zero"]').waitFor({ timeout: 10000 });
      assert.ok(((await frame.getByTestId("metric-colab-total_cu").textContent()) ?? "").includes("0.00"));
      assert.ok(((await frame.getByTestId("runtimes-colab").textContent()) ?? "").includes("当前无运行中的实例"));
      assert.equal(await frame.getByTestId("colab-usage-chart").count(), 0);
      assert.ok(((await frame.getByTestId("colab-usage-chart-empty").textContent()) ?? "").includes("历史采样点不足"));

      // 4. 2nd real sample -> real SVG sparkline rendered!
      scenario = "connected_2";
      tick = new Date("2026-12-29T09:10:00.000Z");
      await frame.getByTestId("btn-colab-refresh").click();
      await frame.getByTestId("colab-usage-chart").waitFor({ state: "visible", timeout: 10000 });
      assert.equal(await frame.getByTestId("colab-usage-chart-empty").count(), 0);
      assert.equal(await frame.locator('[data-testid="colab-usage-chart"] polyline').count(), 1);
      const cardText = (await frame.getByTestId("platform-card-colab").textContent()) ?? "";
      assert.ok(cardText.includes("混合总余额（非纯赠额）"));
      assert.ok(cardText.includes("92.50"));
      assert.ok(cardText.includes("本任务自建"));
      assert.ok(cardText.includes("其他来源"));
      assert.ok(cardText.includes("归属未知（禁停）"));
      assert.ok(!cardText.includes("ui.v09@example.test"));

      // Official verify link click works on runtime item
      await frame.getByTestId("btn-runtime-verify-m-s-unk-9").click();
      await page.waitForFunction(
        () =>
          ((window as unknown as { __openedLinks?: string[] }).__openedLinks ?? []).includes(
            "https://colab.research.google.com/",
          ),
        undefined,
        { timeout: 5000 },
      );
      const opened = await page.evaluate(() => (window as unknown as { __openedLinks: string[] }).__openedLinks);
      assert.ok(opened.includes("https://colab.research.google.com/"));

      // Responsive zero overflow check at 320, 375, 860
      for (const width of [320, 375, 860]) {
        await page.setViewportSize({ width, height: 800 });
        const handle = await page.locator("#mcp-app-frame").elementHandle();
        const cf = await handle?.contentFrame();
        assert.ok(cf);
        const dims = await cf.evaluate(() => ({
          scrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
        }));
        assert.ok(dims.scrollWidth <= dims.innerWidth, `Overflow at ${width}px: ${dims.scrollWidth} > ${dims.innerWidth}`);
      }

      // 5. Timeout after 2 real samples -> stale badge + preserved chart & original sampledAt
      scenario = "timeout";
      tick = new Date("2026-12-29T09:15:00.000Z");
      await frame.getByTestId("btn-colab-refresh").click();
      await frame.getByTestId("stale-badge-colab").waitFor({ state: "visible", timeout: 10000 });
      await frame.getByTestId("colab-runtimes-stale-note").waitFor({ state: "visible", timeout: 10000 });
      assert.equal(await frame.getByTestId("colab-usage-chart").count(), 1);
      assert.ok(((await frame.getByTestId("colab-sampled-time").textContent()) ?? "").includes("2026-12-29T09:10:00.000Z"));

      assert.deepEqual(pageErrors, [], `Unexpected pageErrors: ${pageErrors.join("; ")}`);
      assert.deepEqual(consoleErrors, [], `Unexpected consoleErrors: ${consoleErrors.join("; ")}`);
    } finally {
      await browser.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await client.close();
      await mcpServer.close();
      db.close();
    }
  });
});
