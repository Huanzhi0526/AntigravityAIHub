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
  FlowReadOnlyAdapter,
  createAiStudioAdapter,
  createColabAdapter,
  type ColabCliRunner,
} from "../../src/adapters/index.js";
import { createHubMcpServer } from "../../src/server/mcp-server.js";
import { HubService } from "../../src/server/snapshot.js";
import { detectSensitivePatterns } from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");

const NOT_INSTALLED_COLAB_RUNNER: ColabCliRunner = {
  async locate() {
    return {
      found: false,
      locationLabel: "未检测到本机 colab 可执行文件",
      checkedHints: ["PATH"],
    };
  },
  async exec() {
    throw new Error("Should not execute Colab CLI");
  },
};

function findBrowserExecutable(): string {
  const candidates = [
    process.env.AI_HUB_BROWSER_PATH,
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  ].filter((p): p is string => Boolean(p && p.trim()));
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error("Chrome or Edge executable is required for SEP-1865 panel bridge test");
}

function buildSimulatedHostHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Simulated Antigravity Host (R14)</title>
  <style>
    html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; }
    #mcp-app-frame { width: 100%; height: 100%; border: 0; display: block; }
  </style>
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
            error: { code: -32000, message: err instanceof Error ? err.message : String(err) }
          }, "*");
        }
      }
    });
  </script>
</body>
</html>`;
}

describe("R14 (#62) Flow 图片零积分与滚动 24h 配额右栏面板验证", () => {
  it("渲染零积分标识、共享池/独立池、24h 滚动重置、未知服务端余量、耗尽保留队列及 375px 零溢出", async () => {
    const nowRef = { current: new Date("2026-12-30T14:00:00.000Z") };
    const db = new HubDatabase(":memory:");
    const registry = new AdapterRegistry([
      createColabAdapter({ runner: NOT_INSTALLED_COLAB_RUNNER }),
      new FlowReadOnlyAdapter({
        locator: {
          locate: () => ({
            found: false,
            disabled: false,
            executablePath: null,
            source: "none",
            locationLabel: "未安装",
          }),
        },
        now: () => nowRef.current,
      }),
      createAiStudioAdapter(),
    ]);

    const service = new HubService({ db, adapters: registry, clock: () => nowRef.current });

    // 预置一条本机记录 + 共享池耗尽 + 一条保留待生队列，检验面板诚实展示
    service.flowImageQuota.recordImageUsage({
      modelId: "nano-banana",
      count: 3,
      usedAt: "2026-12-30T10:00:00.000Z",
    });
    service.flowImageQuota.markModelExhausted({
      modelId: "nano-banana",
      reason: "测试共享池耗尽，队列已保留",
      at: "2026-12-30T13:30:00.000Z",
    });
    service.flowImageQuota.upsertBatchItem({
      batchId: "ui_batch_r14",
      stepId: "s_paused_1",
      itemIndex: 2,
      totalItems: 3,
      modelId: "nano-banana",
      aspectRatio: "16:9",
      mode: "t2i",
      promptSummary: "保留待生海报",
      status: "paused_quota_exhausted",
    });

    const server = createHubMcpServer({ service });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "r14-ui-client", version: "1.0.0" }, {});
    await client.connect(clientTransport);

    const panelHtml = fs.readFileSync(path.join(repoRoot, "build", "plugin", "bin", "panel.html"), "utf-8");
    assert.equal(panelHtml.length > 0, true);
    assert.ok(RESOURCE_MIME_TYPE.includes("html"));

    const httpServer = http.createServer((req, res) => {
      if (req.url === "/panel.html") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(panelHtml);
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(buildSimulatedHostHtml());
    });
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const port = (httpServer.address() as AddressInfo).port;

    const browser = await chromium.launch({
      executablePath: findBrowserExecutable(),
      headless: true,
    });

    try {
      const page = await browser.newPage({ viewport: { width: 375, height: 844 } });
      await page.exposeFunction("__mcpCallTool", async (name: string, args: Record<string, unknown>) => {
        return client.callTool({ name, arguments: args });
      });

      const initialStatus = await client.callTool({ name: "hub_status", arguments: {} });
      await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded" });
      await page.evaluate((initial) => {
        (window as unknown as { __hostBridge: { pendingInitialResult: unknown } }).__hostBridge.pendingInitialResult = initial;
      }, initialStatus);

      const frame = page.frameLocator("#mcp-app-frame");
      await frame.locator("#tab-flow").waitFor({ state: "visible", timeout: 10_000 });
      await frame.locator("#tab-flow").click();

      // 验证图片零积分与模型限次卡片完整渲染
      await frame.getByTestId("flow-image-quota-card").waitFor({ state: "visible", timeout: 10_000 });
      assert.ok((await frame.getByTestId("flow-zero-credit-badge").textContent())?.includes("0 积分"));
      assert.ok((await frame.getByTestId("flow-no-video-quote-badge").textContent())?.includes("无需视频报价/积分池"));

      // 区分共享池与独立池
      assert.equal((await frame.getByTestId("flow-quota-pool-badge-nano-banana").textContent())?.trim(), "共享池");
      assert.equal((await frame.getByTestId("flow-quota-pool-badge-nano-banana-pro").textContent())?.trim(), "独立池");

      // 本机 24h 记录与 24h 滚动重置（非本地午夜）
      assert.ok((await frame.getByTestId("flow-quota-local-count-nano-banana").textContent())?.includes("3 张"));
      assert.ok((await frame.getByTestId("flow-quota-reset-nano-banana").textContent())?.includes("2026-12-31T10:00:00.000Z"));
      assert.ok((await frame.getByTestId("flow-quota-reset-nano-banana").textContent())?.includes("非本地午夜"));

      // 服务端确认余量如实标注未知
      assert.ok((await frame.getByTestId("flow-quota-server-rem-nano-banana").textContent())?.includes("未知（服务端未上报跨设备余量）"));

      // 耗尽保留队列横幅 + 推荐独立额度模型（不私自换模型、不切 Gemini API）
      await frame.getByTestId("flow-quota-exhaustion-banner").waitFor({ state: "visible" });
      const altText = (await frame.getByTestId("flow-quota-alt-models").textContent()) ?? "";
      assert.ok(altText.includes("Nano Banana Pro"));
      assert.equal(altText.includes("nano2-lite"), false, "同共享池模型不得作为独立备选推荐");

      // 375px 零横向溢出
      const overflow = await frame.locator("html").evaluate((el) => {
        return el.scrollWidth - el.clientWidth;
      });
      assert.ok(overflow <= 1, `375px 视口存在横向溢出: ${overflow}px`);

      // 全页零敏感泄露
      const bodyText = (await frame.locator("body").textContent()) ?? "";
      assert.equal(detectSensitivePatterns(bodyText).length, 0);
    } finally {
      await browser.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      await client.close();
      await server.close();
      db.close();
    }
  });
});
