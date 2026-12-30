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
  <title>Simulated Antigravity Host (R19)</title>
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
          const payload = window.__hostBridge.pendingInitialResult;
          window.__hostBridge.pendingInitialResult = null;
          frame.contentWindow.postMessage({
            jsonrpc: "2.0",
            method: "ui/notifications/tool-result",
            params: payload
          }, "*");
        }
        return;
      }
      if (msg.method === "tools/call") {
        try {
          const resp = await fetch("/__host/tools/call", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(msg.params || {})
          });
          const data = await resp.json();
          frame.contentWindow.postMessage({ jsonrpc: "2.0", id: msg.id, result: data }, "*");
        } catch (err) {
          frame.contentWindow.postMessage({
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32603, message: String(err) }
          }, "*");
        }
      }
    });
  </script>
</body>
</html>`;
}

describe("R19 (#67) Flow assets & recovery panel card over Playwright SEP-1865 bridge", () => {
  it("renders zero-regen badge, honest requestKey & image-only notes, jobId/mediaId, reusable character, no NOT_RUN leak, and zero overflow at 375px", async () => {
    const db = new HubDatabase(":memory:");
    const registry = new AdapterRegistry([
      createColabAdapter({ runner: NOT_INSTALLED_COLAB_RUNNER }),
      new FlowReadOnlyAdapter({ allowPathFallback: false }),
      createAiStudioAdapter(),
    ]);
    const service = new HubService({ db, adapters: registry });

    // Seed account-scoped assets & reusable character matching default account
    service.flowAssetRecovery.upsertAssetRecord({
      assetId: "ui_vid_1",
      accountId: "local-default",
      jobId: "job_ui_201",
      mediaId: "media_ui_vid_201",
      requestKey: "req_ui_local_201",
      assetKind: "video",
      title: "开场镜头",
      recoveryStatus: "saved_verified",
      relativePath: "local/opening.mp4",
    });
    service.flowAssetRecovery.upsertAssetRecord({
      assetId: "ui_unknown_1",
      accountId: "local-default",
      jobId: "job_ui_202",
      mediaId: null,
      requestKey: "req_ui_unknown_202",
      assetKind: "video",
      title: "断线待核对项",
      submissionPhase: "outcome_unknown",
      recoveryStatus: "pending_reconcile",
    });
    service.flowAssetRecovery.registerReusableCharacter({
      characterId: "ui_char_1",
      accountId: "local-default",
      name: "阿明角色卡",
      description: "主线可复用角色",
      sourceJobId: "job_ui_201",
      sourceMediaId: "media_ui_vid_201",
      tags: ["主角"],
    });

    const server = createHubMcpServer({ service });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "r19-panel-client", version: "1.0.0" }, {});
    await client.connect(clientTransport);

    const resources = await client.listResources();
    const panelRes = resources.resources.find((r) => r.mimeType === RESOURCE_MIME_TYPE);
    assert.ok(panelRes);
    const panelRead = await client.readResource({ uri: panelRes.uri });
    const panelContent = panelRead.contents[0];
    assert.ok(panelContent && "text" in panelContent);
    const panelHtml = panelContent.text;
    const initialToolResult = await client.callTool({ name: "hub_status", arguments: {} });

    const httpServer = http.createServer(async (req, res) => {
      if (req.method === "GET" && req.url === "/favicon.ico") {
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.method === "GET" && req.url === "/") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(buildSimulatedHostHtml());
        return;
      }
      if (req.method === "GET" && req.url === "/panel.html") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(panelHtml);
        return;
      }
      if (req.method === "POST" && req.url === "/__host/tools/call") {
        const chunks: Buffer[] = [];
        for await (const ch of req) {
          chunks.push(Buffer.isBuffer(ch) ? ch : Buffer.from(ch));
        }
        const params = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as {
          name: string;
          arguments?: Record<string, unknown>;
        };
        const result = await client.callTool({
          name: params.name,
          arguments: params.arguments ?? {},
        });
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(result));
        return;
      }
      res.writeHead(404);
      res.end("Not found");
    });

    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const addr = httpServer.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const browser = await chromium.launch({
      executablePath: findBrowserExecutable(),
      headless: true,
      args: ["--no-sandbox", "--disable-gpu"],
    });

    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];

    try {
      const context = await browser.newContext({ viewport: { width: 375, height: 860 } });
      const page = await context.newPage();
      page.on("pageerror", (err) => pageErrors.push(err.message));
      page.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
      });

      await page.addInitScript((payload) => {
        if (window !== window.top) return;
        window.addEventListener("DOMContentLoaded", () => {
          (window as unknown as { __hostBridge: { pendingInitialResult: unknown } }).__hostBridge.pendingInitialResult = payload;
        });
      }, initialToolResult);

      await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
      const frame = page.frameLocator("#mcp-app-frame");
      await frame.locator("#tab-flow").click();

      const card = frame.getByTestId("flow-assets-recovery-card");
      await card.waitFor({ state: "visible", timeout: 10_000 });

      const cardText = (await card.textContent()) ?? "";
      assert.ok(cardText.includes("零重生成补取"));
      assert.ok(cardText.includes("账号隔离"));
      assert.ok(cardText.includes("本机请求键非远端去重凭据"));
      assert.ok(cardText.includes("data download 不支持图片"));
      assert.ok(cardText.includes("job_ui_201"));
      assert.ok(cardText.includes("media_ui_vid_201"));
      assert.ok(cardText.includes("阿明角色卡"));
      assert.ok(cardText.includes("待核对"));

      // R19 visible Flow panel card & #panel-flow copy MUST NOT expose literal NOT_RUN token
      assert.equal(cardText.includes("NOT_RUN"), false);
      const flowPanelText = (await frame.locator("#panel-flow").textContent()) ?? "";
      assert.equal(flowPanelText.includes("NOT_RUN"), false);
      assert.deepEqual(detectSensitivePatterns(cardText), []);

      // 375px zero horizontal overflow check
      const iframeHandle = await page.locator("#mcp-app-frame").elementHandle();
      const childFrame = await iframeHandle?.contentFrame();
      assert.ok(childFrame);
      const metrics = await childFrame.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
      }));
      assert.ok(
        metrics.scrollWidth <= metrics.clientWidth + 2,
        `Horizontal overflow at 375px: scrollWidth=${metrics.scrollWidth} > clientWidth=${metrics.clientWidth}`,
      );

      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      await browser.close();
      httpServer.close();
      await client.close();
      await server.close();
      db.close();
    }
  });
});
