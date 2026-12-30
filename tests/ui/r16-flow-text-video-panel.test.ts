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
  <title>Simulated Antigravity Host (R16)</title>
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
          const res = await fetch("/api/tools/call", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(msg.params || {})
          });
          const data = await res.json();
          frame.contentWindow.postMessage({ jsonrpc: "2.0", id: msg.id, result: data }, "*");
        } catch (err) {
          frame.contentWindow.postMessage({
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32603, message: String(err) }
          }, "*");
        }
        return;
      }
      if (msg.method === "ui/open-link") {
        frame.contentWindow.postMessage({ jsonrpc: "2.0", id: msg.id, result: {} }, "*");
      }
    });
  </script>
</body>
</html>`;
}

describe("R16 (#64) Flow video 5-dim limits & pool-isolation guard panel UI (Playwright SEP-1865)", () => {
  it("renders 5-dim limits card, pool-isolation honesty warning, parameter-change re-check requirement, and zero overflow at 375px", async () => {
    const db = new HubDatabase(":memory:");
    const adapters = new AdapterRegistry([
      createColabAdapter({ runner: NOT_INSTALLED_COLAB_RUNNER }),
      new FlowReadOnlyAdapter({ allowPathFallback: false }),
      createAiStudioAdapter(),
    ]);
    const service = new HubService({ db, adapters });
    const server = createHubMcpServer({ service });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "r16-ui-bridge", version: "1.0.0" }, {});
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    const panelHtml = fs.readFileSync(
      path.join(repoRoot, "build", "plugin", "bin", "panel.html"),
      "utf-8",
    );
    assert.ok(panelHtml.includes("<!doctype html>") || panelHtml.includes("<!DOCTYPE html>"));
    const initialToolResult = await client.callTool({ name: "hub_status", arguments: {} });

    const httpServer = http.createServer(async (req, res) => {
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
      if (req.method === "POST" && req.url === "/api/tools/call") {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as {
          name: string;
          arguments?: Record<string, unknown>;
        };
        const out = await client.callTool({ name: body.name, arguments: body.arguments ?? {} });
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(out));
        return;
      }
      res.writeHead(404);
      res.end("Not Found");
    });

    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", () => resolve()));
    const { port } = httpServer.address() as AddressInfo;
    const browser = await chromium.launch({
      executablePath: findBrowserExecutable(),
      headless: true,
    });

    try {
      const page = await browser.newPage({ viewport: { width: 375, height: 840 } });
      await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded" });
      await page.evaluate((payload) => {
        (window as unknown as { __hostBridge: { pendingInitialResult: unknown } }).__hostBridge.pendingInitialResult =
          payload;
      }, initialToolResult);

      const frame = page.frameLocator("#mcp-app-frame");
      await frame.locator("#tab-flow").click();
      await frame.locator('[data-action="flow-set-mode"][data-flow-mode="video"]').click();

      // 1. 5-dim limits card & pool-isolation honesty warning visible
      await frame.getByTestId("flow-video-5dim-limits-card").waitFor({ state: "visible" });
      const honestyText = await frame.getByTestId("flow-video-pool-honesty-note").innerText();
      assert.ok(honestyText.includes("credits user --json"));
      assert.ok(honestyText.includes("开发者 API"));

      // 2. Click check 5-dim limits -> passes and previews real video t2v argv
      await frame.getByTestId("btn-flow-video-check-5dim").click();
      await frame.getByTestId("flow-video-5dim-result").waitFor({ state: "visible" });
      const argvPreview = await frame.getByTestId("flow-video-argv-preview").innerText();
      assert.ok(argvPreview.includes("video t2v"));
      assert.ok(argvPreview.includes("--max-credits"));
      assert.equal(argvPreview.includes("--pool"), false);
      assert.equal(argvPreview.includes("video quote"), false);

      // 3. Changing ANY parameter invalidates check & shows re-check warning!
      await frame.getByTestId("flow-t2v-duration").selectOption("8");
      await frame.getByTestId("flow-video-recheck-warning").waitFor({ state: "visible" });
      const dirtyText = await frame.getByTestId("flow-video-recheck-warning").innerText();
      assert.ok(dirtyText.includes("重新核查"));

      // 4. Selecting restricted single pool shows hard-stop warning & blocks on check!
      await frame.getByTestId("flow-video-only-pool").selectOption("daily_flow_credits");
      await frame.getByTestId("flow-video-pool-restriction-alert").waitFor({ state: "visible" });
      await frame.getByTestId("btn-flow-video-check-5dim").click();
      await page.waitForFunction(() => {
        const iframe = document.getElementById("mcp-app-frame") as HTMLIFrameElement | null;
        const el = iframe?.contentDocument?.querySelector('[data-testid="flow-video-5dim-result"]');
        return Boolean(el && el.textContent?.includes("CREDIT_POOL_UNVERIFIABLE"));
      });

      // 5. 375px zero horizontal overflow check
      const overflow = await frame.locator("body").evaluate((el) => el.scrollWidth - el.clientWidth);
      assert.ok(overflow <= 1, `Expected zero horizontal overflow at 375px, got ${overflow}px`);

      const bodyText = await frame.locator("body").innerText();
      assert.equal(detectSensitivePatterns(bodyText).length, 0);
    } finally {
      await browser.close();
      httpServer.close();
      await client.close();
      await server.close();
      db.close();
    }
  });
});
