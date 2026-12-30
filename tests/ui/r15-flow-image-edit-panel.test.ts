import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps";
import { chromium } from "playwright-core";
import {
  AdapterRegistry,
  FlowReadOnlyAdapter,
  FlowRealImageEditRunner,
  createAiStudioAdapter,
  createColabAdapter,
  encodeValidPng,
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
  <title>Simulated Antigravity Host (R15)</title>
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

describe("R15 (#63) Flow Edit mode panel bridge UI verification", () => {
  it("renders real 0.124.0 edit matrix, cloud/model/quota disclosure, lineage, natural Chinese copy (no literal NOT_RUN) & zero 375px overflow", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r15-ui-"));
    const db = new HubDatabase(path.join(tmpDir, "hub-data"));
    const outRoot = path.join(tmpDir, "edits");
    fs.mkdirSync(outRoot, { recursive: true });
    const srcPath = path.join(tmpDir, "orig.png");
    fs.writeFileSync(srcPath, encodeValidPng(48, 48, 12));

    const runner = new FlowRealImageEditRunner({
      db,
      outRootDir: outRoot,
      driver: {
        async execute(inv) {
          if (inv.opId === "upscale") {
            return { outcome: "completed", bytes: encodeValidPng(96, 96, 33) };
          }
          return { outcome: "completed", bytes: encodeValidPng(48, 48, 44) };
        },
      },
    });
    const projectId = db.ensureGlobalToolboxProject().projectId;
    const v0 = runner.registerOriginal({ projectId, sourceFilePath: srcPath, modelId: "nano-banana" });
    const v1 = await runner.runEdit({
      projectId,
      parentVersionId: v0.versionId,
      opId: "reference_edit",
      prompt: "暖色调改图",
      requestKey: "ui_r15_v1",
    });
    assert.equal(v1.ok, true);
    await runner.runEdit({
      projectId,
      parentVersionId: v1.record.versionId,
      opId: "upscale",
      prompt: "放大至 2K",
      scale: "2k",
      requestKey: "ui_r15_v2",
    });

    const registry = new AdapterRegistry([
      createColabAdapter({ runner: NOT_INSTALLED_COLAB_RUNNER }),
      new FlowReadOnlyAdapter({ env: {} }),
      createAiStudioAdapter(),
    ]);
    const service = new HubService({
      db,
      adapters: registry,
      flowImageEditR15Runner: runner,
    });
    const mcp = createHubMcpServer({ service });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "r15-ui-client", version: "1.0.0" });

    let httpServer: http.Server | undefined;
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;

    try {
      await mcp.connect(serverTransport);
      await client.connect(clientTransport);

      const panelHtml = fs.readFileSync(path.join(repoRoot, "build", "plugin", "bin", "panel.html"), "utf-8");
      assert.ok(panelHtml.length > 0);
      assert.ok(RESOURCE_MIME_TYPE.includes("html"));

      const initialResult = await client.callTool({
        name: "hub_status",
        arguments: { refresh: false },
      });

      httpServer = http.createServer((req, res) => {
        if (req.url === "/panel.html") {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(panelHtml);
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(buildSimulatedHostHtml());
      });
      await new Promise<void>((resolve) => httpServer!.listen(0, "127.0.0.1", resolve));
      const { port } = httpServer.address() as AddressInfo;

      browser = await chromium.launch({
        executablePath: findBrowserExecutable(),
        headless: true,
        args: ["--no-sandbox", "--disable-gpu"],
      });
      const context = await browser.newContext({ viewport: { width: 375, height: 820 } });
      const page = await context.newPage();

      await page.exposeFunction("__mcpCallTool", async (name: string, args: Record<string, unknown>) => {
        return client.callTool({ name, arguments: args });
      });

      await page.addInitScript((init) => {
        (window as unknown as { __hostBridge?: { pendingInitialResult: unknown } }).__hostBridge = {
          pendingInitialResult: init,
        };
      }, initialResult);

      await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded" });
      const frame = page.frameLocator("#mcp-app-frame");
      await frame.locator("body").waitFor({ state: "visible", timeout: 10000 });

      // Navigate to Flow -> Edit mode
      await frame.locator('button[data-action="switch-tab"][data-tab="flow"], button[data-tab="flow"]').first().click();
      await frame.locator('button[data-action="flow-set-mode"][data-flow-mode="edit"]').first().click();

      const card = frame.getByTestId("flow-r15-edit-matrix-card");
      await card.waitFor({ state: "visible", timeout: 10000 });

      const cardText = (await card.textContent()) ?? "";
      assert.ok(cardText.includes("0.124.0"));
      assert.ok(cardText.includes("原图永不覆盖"));
      assert.ok(cardText.includes("未核实云端不计免费"));
      assert.ok(cardText.includes("image i2i"));
      assert.ok(cardText.includes("image upscale"));
      assert.ok(cardText.includes("image layers"));
      assert.ok(cardText.includes("image svg"));
      assert.ok(cardText.includes("image pptx"));
      assert.ok(cardText.includes("待核实云端操作"));
      assert.ok(cardText.includes("纯本机处理"));
      assert.ok(cardText.includes("尚未执行真实线上验证"));

      // AC4: Daily visible panel UI text MUST use natural Chinese, NO literal NOT_RUN!
      assert.equal(cardText.includes("NOT_RUN"), false, "Visible panel UI must NOT contain literal NOT_RUN");
      assert.equal(detectSensitivePatterns(cardText).length, 0);

      // Verify lineage rows rendered v0, v1, v2
      await frame.getByTestId("flow-r15-lineage-row-v0").waitFor({ state: "visible" });
      await frame.getByTestId("flow-r15-lineage-row-v1").waitFor({ state: "visible" });
      await frame.getByTestId("flow-r15-lineage-row-v2").waitFor({ state: "visible" });

      // Check zero horizontal overflow at 375px width
      const overflow = await frame.locator("html").evaluate((el) => {
        return el.scrollWidth - el.clientWidth;
      });
      assert.ok(overflow <= 1, `Expected zero horizontal overflow at 375px, got ${overflow}px`);

      assert.ok(fs.existsSync(path.join(repoRoot, "src/panel/views/flow-image-edit-card.ts")));
    } finally {
      if (browser) await browser.close();
      if (httpServer) httpServer.close();
      await client.close();
      await mcp.close();
      service.close();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
