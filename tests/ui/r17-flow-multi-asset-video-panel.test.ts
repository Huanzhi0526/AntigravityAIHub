import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { chromium } from "playwright-core";
import {
  AdapterRegistry,
  FlowReadOnlyAdapter,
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
  <title>Simulated Antigravity Host (R17)</title>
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

describe("R17 (#65) Flow multi-asset video panel UI (Playwright SEP-1865)", () => {
  it("renders multi-asset preview manifest, mode-switch re-check warning, natural Chinese text without NOT_RUN, non-downgrade badge, and zero overflow at 375px", async () => {
    const db = new HubDatabase(":memory:");
    const authDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r17-ui-auth-"));
    const startImg = path.join(authDir, "start.png");
    const endImg = path.join(authDir, "end.png");
    fs.writeFileSync(startImg, encodeValidPng(96, 64, 1));
    fs.writeFileSync(endImg, encodeValidPng(96, 64, 2));

    const adapters = new AdapterRegistry([
      createColabAdapter({ runner: NOT_INSTALLED_COLAB_RUNNER }),
      new FlowReadOnlyAdapter({ allowPathFallback: false }),
      createAiStudioAdapter(),
    ]);
    const service = new HubService({ db, adapters });
    const server = createHubMcpServer({ service });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "r17-ui-bridge", version: "1.0.0" }, {});
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    const panelHtml = fs.readFileSync(
      path.join(repoRoot, "build", "plugin", "bin", "panel.html"),
      "utf-8",
    );
    const initialToolResult = await client.callTool({ name: "hub_status", arguments: {} });

    const previewRequests: Array<Record<string, unknown>> = [];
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
        if (
          body.name === "hub_app_flow_video_multi" &&
          body.arguments?.action === "preview"
        ) {
          previewRequests.push(body.arguments);
        }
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

      const card = frame.locator('[data-testid="flow-video-multi-asset-card"]');
      await card.waitFor({ state: "visible" });

      // Non-downgrade badge visible & daily UI copy contains NO literal NOT_RUN
      const badgeText = await frame.locator('[data-testid="flow-multi-no-downgrade-badge"]').innerText();
      assert.ok(badgeText.includes("禁止降级为文生视频"));
      const cardText = await card.innerText();
      assert.equal(cardText.includes("NOT_RUN"), false, "Daily UI text must NOT leak literal NOT_RUN");

      // Fill i2v inputs & preview exact manifest
      await frame.locator('[data-testid="flow-multi-auth-dir"]').fill(authDir);
      await frame.locator('[data-testid="flow-multi-start-path"]').fill(startImg);
      await frame.locator('[data-testid="btn-flow-video-multi-preview"]').click();

      const resultBox = frame.locator('[data-testid="flow-multi-preview-result"]');
      await resultBox.waitFor({ state: "visible" });
      const manifestText = await frame.locator('[data-testid="flow-multi-asset-manifest"]').innerText();
      assert.ok(manifestText.includes("start.png"));
      assert.ok(manifestText.includes("96×64"));
      assert.ok(manifestText.includes("PNG"));

      const argvText = await frame.locator('[data-testid="flow-multi-argv-preview"]').innerText();
      assert.ok(argvText.includes("video i2v"));
      assert.ok(argvText.includes("--initial-frame"));

      // Switch mode -> dirty warning forces re-check!
      await frame.locator('[data-testid="flow-multi-mode"]').selectOption("first_last_frame");
      await frame.locator('[data-testid="flow-multi-dirty-warning"]').waitFor({ state: "visible" });

      // Complete second frame & re-preview
      await frame.locator('[data-testid="flow-multi-end-path"]').fill(endImg);
      await frame.locator('[data-testid="flow-t2v-max-credits"]').fill("60");
      await frame.locator('[data-testid="btn-flow-video-multi-preview"]').click();
      // The stale one-frame manifest stays visible while the second preview is in flight.
      await frame.locator('[data-testid="flow-multi-dirty-warning"]').waitFor({ state: "hidden" });
      const updatedManifest = frame.locator('[data-testid="flow-multi-asset-manifest"]');
      await updatedManifest.locator("li").nth(1).waitFor({ state: "visible" });
      assert.equal(await updatedManifest.locator("li").count(), 2);
      const flfManifest = await updatedManifest.innerText();
      assert.ok(flfManifest.includes("start.png"));
      assert.ok(flfManifest.includes("end.png"));

      // Check zero horizontal overflow at 375px
      const overflowPx = await page.evaluate(() => {
        const iframe = document.getElementById("mcp-app-frame") as HTMLIFrameElement;
        const doc = iframe.contentDocument;
        if (!doc) return 9999;
        return doc.documentElement.scrollWidth - doc.documentElement.clientWidth;
      });
      assert.ok(overflowPx <= 1, `Expected <=1px horizontal overflow at 375px, got ${overflowPx}px`);

      assert.equal(detectSensitivePatterns(badgeText).length, 0);
      assert.equal(detectSensitivePatterns(cardText).length, 0);
    } finally {
      await browser.close();
      httpServer.close();
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(authDir, { recursive: true, force: true });
    }
  });

  it("Issue #81 Stage 05: delayed single-frame i2v preview must NOT overwrite first_last_frame draft or clear dirty warning", async () => {
    const db = new HubDatabase(":memory:");
    const authDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r17-ui-race-"));
    const startImg = path.join(authDir, "start.png");
    const endImg = path.join(authDir, "end.png");
    fs.writeFileSync(startImg, encodeValidPng(96, 64, 1));
    fs.writeFileSync(endImg, encodeValidPng(96, 64, 2));

    const adapters = new AdapterRegistry([
      createColabAdapter({ runner: NOT_INSTALLED_COLAB_RUNNER }),
      new FlowReadOnlyAdapter({ allowPathFallback: false }),
      createAiStudioAdapter(),
    ]);
    const service = new HubService({ db, adapters });
    const server = createHubMcpServer({ service });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "r17-ui-race-bridge", version: "1.0.0" }, {});
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    const panelHtml = fs.readFileSync(
      path.join(repoRoot, "build", "plugin", "bin", "panel.html"),
      "utf-8",
    );
    const initialToolResult = await client.callTool({ name: "hub_status", arguments: {} });

    interface DeferredGate {
      entered: Promise<void>;
      markEntered: () => void;
      release: Promise<void>;
      open: () => void;
      completed: Promise<void>;
      markCompleted: () => void;
    }
    const createDeferred = (): DeferredGate => {
      let markEntered!: () => void;
      let open!: () => void;
      let markCompleted!: () => void;
      const entered = new Promise<void>((r) => { markEntered = r; });
      const release = new Promise<void>((r) => { open = r; });
      const completed = new Promise<void>((r) => { markCompleted = r; });
      return { entered, markEntered, release, open, completed, markCompleted };
    };

    let holdNextPreview = true;
    const heldGate = createDeferred();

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
        const shouldHold =
          holdNextPreview &&
          body.name === "hub_app_flow_video_multi" &&
          body.arguments?.action === "preview" &&
          body.arguments?.mode === "i2v";
        if (shouldHold) {
          holdNextPreview = false;
          heldGate.markEntered();
          await heldGate.release;
          res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(out));
          res.on("finish", () => heldGate.markCompleted());
          return;
        }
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
      await frame.locator('[data-testid="flow-multi-auth-dir"]').fill(authDir);
      await frame.locator('[data-testid="flow-multi-start-path"]').fill(startImg);

      // Start i2v single-frame preview and hold its response deterministically
      await frame.locator('[data-testid="btn-flow-video-multi-preview"]').click();
      await heldGate.entered;

      // Switch to first_last_frame while the single-frame preview is still in flight
      await frame.locator('[data-testid="flow-multi-mode"]').selectOption("first_last_frame");

      // Release the stale single-frame preview response
      heldGate.open();
      await heldGate.completed;
      // Wait deterministically for the panel to finish processing the released HTTP response
      await page.waitForFunction(() => {
        const iframe = document.getElementById("mcp-app-frame") as HTMLIFrameElement | null;
        const btn = iframe?.contentDocument?.querySelector('[data-testid="btn-flow-video-multi-preview"]') as HTMLButtonElement | null;
        return btn !== null && !btn.disabled;
      });

      // Stale 1-asset preview MUST NOT appear as valid, and dirty warning MUST stay visible
      const cardText = await frame.locator('[data-testid="flow-video-multi-asset-card"]').innerText();
      assert.equal(
        cardText.includes("待上传清单校验通过（1 个素材）"),
        false,
        `Stale single-frame preview must NOT show passed 1-asset manifest for first_last_frame draft. Got:\n${cardText}`,
      );
      assert.equal(
        await frame.locator('[data-testid="flow-multi-dirty-warning"]').isVisible(),
        true,
        "Dirty re-check warning must remain visible after stale preview resolves",
      );
    } finally {
      heldGate.open();
      await browser.close();
      httpServer.close();
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(authDir, { recursive: true, force: true });
    }
  });

  it("Issue #81 Stage 05: invalidates preview on prompt/budget/draft edits and isolates previews across project switch", async () => {
    const db = new HubDatabase(":memory:");
    const projDirA = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r17-proj-a-"));
    const projDirB = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r17-proj-b-"));
    const authDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r17-ui-edit-"));
    const startImg = path.join(authDir, "start.png");
    fs.writeFileSync(startImg, encodeValidPng(96, 64, 9));

    const projA = db.upsertWorkspaceProject({
      workspacePath: projDirA,
      projectAlias: "项目A",
    });
    const projB = db.upsertWorkspaceProject({
      workspacePath: projDirB,
      projectAlias: "项目B",
    });

    const adapters = new AdapterRegistry([
      createColabAdapter({ runner: NOT_INSTALLED_COLAB_RUNNER }),
      new FlowReadOnlyAdapter({ allowPathFallback: false }),
      createAiStudioAdapter(),
    ]);
    const service = new HubService({ db, adapters });
    const server = createHubMcpServer({ service });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "r17-ui-edit-bridge", version: "1.0.0" }, {});
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    const panelHtml = fs.readFileSync(
      path.join(repoRoot, "build", "plugin", "bin", "panel.html"),
      "utf-8",
    );
    const initialToolResult = await client.callTool({
      name: "hub_status",
      arguments: { projectId: projA.projectId },
    });

    const previewRequests: Array<Record<string, unknown>> = [];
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
        if (
          body.name === "hub_app_flow_video_multi" &&
          body.arguments?.action === "preview"
        ) {
          previewRequests.push(body.arguments);
        }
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
      const page = await browser.newPage({ viewport: { width: 420, height: 860 } });
      await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded" });
      await page.evaluate((payload) => {
        (window as unknown as { __hostBridge: { pendingInitialResult: unknown } }).__hostBridge.pendingInitialResult =
          payload;
      }, initialToolResult);

      const frame = page.frameLocator("#mcp-app-frame");
      await frame.locator("#tab-flow").click();
      await frame.locator('[data-action="flow-set-mode"][data-flow-mode="video"]').click();
      await frame.locator('[data-testid="flow-multi-auth-dir"]').fill(authDir);
      await frame.locator('[data-testid="flow-multi-start-path"]').fill(startImg);

      // Valid preview in project A (must explicitly send projectId)
      await frame.locator('[data-testid="btn-flow-video-multi-preview"]').click();
      await frame.locator('[data-testid="flow-multi-preview-result"]').waitFor({ state: "visible" });
      assert.equal(await frame.locator('[data-testid="flow-multi-dirty-warning"]').isVisible(), false);
      assert.equal(previewRequests[0]?.projectId, projA.projectId, "preview request must send explicit projectId");

      // Budget edit invalidates immediately
      await frame.locator('[data-testid="flow-t2v-max-credits"]').fill("80");
      await frame.locator('[data-testid="flow-multi-dirty-warning"]').waitFor({ state: "visible" });

      // Re-preview clears dirty, then prompt edit invalidates immediately
      await frame.locator('[data-testid="btn-flow-video-multi-preview"]').click();
      await frame.locator('[data-testid="flow-multi-dirty-warning"]').waitFor({ state: "hidden" });
      await frame.locator('[data-flow-prompt="true"]').fill("slow drone reveal");
      await frame.locator('[data-testid="flow-multi-dirty-warning"]').waitFor({ state: "visible" });

      // Re-preview clears dirty, then draft switch invalidates & isolates draft inputs
      await frame.locator('[data-testid="btn-flow-video-multi-preview"]').click();
      await frame.locator('[data-testid="flow-multi-dirty-warning"]').waitFor({ state: "hidden" });
      await frame.locator('[data-testid="flow-multi-draft-id"]').fill("draft-2");
      await frame.locator('[data-testid="flow-multi-dirty-warning"]').waitFor({ state: "visible" });
      assert.equal(await frame.locator('[data-testid="flow-multi-auth-dir"]').inputValue(), "");
      assert.equal(await frame.locator('[data-testid="flow-multi-start-path"]').inputValue(), "");

      // Switching back to draft-1 restores draft-1 inputs
      await frame.locator('[data-testid="flow-multi-draft-id"]').fill("draft-1");
      assert.equal(await frame.locator('[data-testid="flow-multi-auth-dir"]').inputValue(), authDir);
      assert.equal(await frame.locator('[data-testid="flow-multi-start-path"]').inputValue(), startImg);

      // Switch to draft-2, fill inputs, preview cleanly, then push projB snapshot
      await frame.locator('[data-testid="flow-multi-draft-id"]').fill("draft-2");
      await frame.locator('[data-testid="flow-multi-auth-dir"]').fill(authDir);
      await frame.locator('[data-testid="flow-multi-start-path"]').fill(startImg);
      await frame.locator('[data-testid="btn-flow-video-multi-preview"]').click();
      await frame.locator('[data-testid="flow-multi-dirty-warning"]').waitFor({ state: "hidden" });
      const projBSnap = await client.callTool({
        name: "hub_status",
        arguments: { projectId: projB.projectId },
      });
      await page.evaluate((payload) => {
        const iframe = document.getElementById("mcp-app-frame") as HTMLIFrameElement;
        iframe.contentWindow?.postMessage(
          {
            jsonrpc: "2.0",
            method: "ui/notifications/tool-result",
            params: payload,
          },
          "*",
        );
      }, projBSnap);
      await frame.locator('[data-testid="flow-multi-preview-result"]').waitFor({ state: "hidden" });
      assert.equal(await frame.locator('[data-testid="flow-multi-draft-id"]').inputValue(), "draft-1");
      assert.equal(await frame.locator('[data-testid="flow-multi-auth-dir"]').inputValue(), "");
      assert.equal(await frame.locator('[data-testid="flow-multi-start-path"]').inputValue(), "");
    } finally {
      await browser.close();
      httpServer.close();
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(projDirA, { recursive: true, force: true });
      fs.rmSync(projDirB, { recursive: true, force: true });
      fs.rmSync(authDir, { recursive: true, force: true });
    }
  });

  it("Issue #81 Round-2 Finding D: isolates all editable Flow video draft fields across draft switch, A->B->A project switch, account switch, and panel reopen at 375px", async () => {
    const { PolicyEngine } = await import("../../src/policy/index.js");
    const db = new HubDatabase(":memory:");
    const projDirA = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r2-draft-a-"));
    const projDirB = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r2-draft-b-"));
    const authDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r2-draft-auth-"));
    const startImg = path.join(authDir, "start.png");
    fs.writeFileSync(startImg, encodeValidPng(96, 64, 15));

    const projA = db.upsertWorkspaceProject({ workspacePath: projDirA, projectAlias: "项目A-R2" });
    const projB = db.upsertWorkspaceProject({ workspacePath: projDirB, projectAlias: "项目B-R2" });

    const approveAcct = (projectId: string, accountAlias: string) => {
      const pe = new PolicyEngine({ db });
      const prop = pe.handlePolicyRequest(
        {
          action: "propose",
          projectId,
          reason: `draft scope ${accountAlias}`,
          changes: {
            accountAlias,
            allowedPlatforms: ["flow"],
            allowedActions: ["flow:generate_video"],
            addAllowedInputDirs: [{ path: authDir, label: "input" }],
            flow: {
              flowCredits: { accountCycleLimit: 500, projectLimit: 500, taskLimit: 100 },
              videoCount: { accountCycleLimit: 20, projectLimit: 20, taskLimit: 10 },
              allowedCreditPools: ["daily_flow_credits"],
            },
          },
        },
        "panel",
      );
      pe.confirmPolicyProposal({
        projectId,
        proposalId: prop.proposal!.proposalId,
        decision: "approve",
        basePolicyVersion: prop.policy.policyVersion,
        challengeToken: prop.proposal!.challengeToken,
      });
    };
    approveAcct(projA.projectId, "acct-A");
    approveAcct(projB.projectId, "acct-A");

    const adapters = new AdapterRegistry([
      createColabAdapter({ runner: NOT_INSTALLED_COLAB_RUNNER }),
      new FlowReadOnlyAdapter({ allowPathFallback: false }),
      createAiStudioAdapter(),
    ]);
    const service = new HubService({ db, adapters });
    const server = createHubMcpServer({ service });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "r17-ui-r2-draft", version: "1.0.0" }, {});
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    const panelHtml = fs.readFileSync(
      path.join(repoRoot, "build", "plugin", "bin", "panel.html"),
      "utf-8",
    );
    const initialProjA = await client.callTool({
      name: "hub_status",
      arguments: { projectId: projA.projectId },
    });

    const previewRequests: Array<Record<string, unknown>> = [];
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
        if (body.name === "hub_app_flow_video_multi" && body.arguments?.action === "preview") {
          previewRequests.push(body.arguments);
        }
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

    const pushSnapshot = async (p: typeof page, payload: unknown) => {
      await p.evaluate((pl) => {
        const iframe = document.getElementById("mcp-app-frame") as HTMLIFrameElement;
        iframe.contentWindow?.postMessage(
          { jsonrpc: "2.0", method: "ui/notifications/tool-result", params: pl },
          "*",
        );
      }, payload);
    };

    let page = await browser.newPage({ viewport: { width: 375, height: 840 } });
    try {
      await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded" });
      await page.evaluate((payload) => {
        (window as unknown as { __hostBridge: { pendingInitialResult: unknown } }).__hostBridge.pendingInitialResult =
          payload;
      }, initialProjA);

      const frame = page.frameLocator("#mcp-app-frame");
      await frame.locator("#tab-flow").click();
      await frame.locator('[data-action="flow-set-mode"][data-flow-mode="video"]').click();

      // 1. Project A draft-1: edit max credits=73, prompt="draft A only", asset path, preview cleanly
      await frame.locator('[data-testid="flow-t2v-max-credits"]').fill("73");
      await frame.locator('[data-flow-prompt="true"]').fill("draft A only");
      await frame.locator('[data-testid="flow-multi-auth-dir"]').fill(authDir);
      await frame.locator('[data-testid="flow-multi-start-path"]').fill(startImg);
      await frame.locator('[data-testid="btn-flow-video-multi-preview"]').click();
      await frame.locator('[data-testid="flow-multi-preview-result"]').waitFor({ state: "visible" });
      assert.equal(previewRequests[0]?.authorizedMaxCredits, 73);
      assert.equal(previewRequests[0]?.prompt, "draft A only");

      // 2. Switch draftId -> draft-B: all editable fields reset & old manifest hidden
      await frame.locator('[data-testid="flow-multi-draft-id"]').fill("draft-B");
      await frame.locator('[data-testid="flow-multi-draft-id"]').blur();
      assert.equal(await frame.locator('[data-testid="flow-t2v-max-credits"]').inputValue(), "30");
      assert.equal(await frame.locator('[data-flow-prompt="true"]').inputValue(), "");
      assert.equal(await frame.locator('[data-testid="flow-multi-start-path"]').inputValue(), "");
      assert.equal(await frame.locator('[data-testid="flow-multi-preview-result"]').isVisible(), false);

      // 3. Switch to Project B (draft-1): starts clean at 30 / "" and sends projB & 30
      const snapB = await client.callTool({ name: "hub_status", arguments: { projectId: projB.projectId } });
      await pushSnapshot(page, snapB);
      await frame.locator('[data-testid="flow-multi-draft-id"]').waitFor({ state: "visible" });
      await page.waitForFunction(() => {
        const iframe = document.getElementById("mcp-app-frame") as HTMLIFrameElement | null;
        const inp = iframe?.contentDocument?.querySelector('[data-testid="flow-multi-draft-id"]') as HTMLInputElement | null;
        return inp?.value === "draft-1";
      });
      assert.equal(await frame.locator('[data-testid="flow-t2v-max-credits"]').inputValue(), "30");
      assert.equal(await frame.locator('[data-flow-prompt="true"]').inputValue(), "");
      await frame.locator('[data-testid="flow-multi-auth-dir"]').fill(authDir);
      await frame.locator('[data-testid="flow-multi-start-path"]').fill(startImg);
      await frame.locator('[data-testid="btn-flow-video-multi-preview"]').click();
      await frame.locator('[data-testid="flow-multi-preview-result"]').waitFor({ state: "visible" });
      assert.equal(previewRequests[1]?.projectId, projB.projectId);
      assert.equal(previewRequests[1]?.authorizedMaxCredits, 30);

      // 4. Switch back to Project A (A -> B -> A): restores editable draft-1 (73, "draft A only", path) WITHOUT resurrecting old confirmation/manifest!
      const snapA = await client.callTool({ name: "hub_status", arguments: { projectId: projA.projectId } });
      await pushSnapshot(page, snapA);
      await frame.locator('[data-testid="flow-multi-draft-id"]').fill("draft-1");
      await frame.locator('[data-testid="flow-multi-draft-id"]').blur();
      assert.equal(await frame.locator('[data-testid="flow-t2v-max-credits"]').inputValue(), "73");
      assert.equal(await frame.locator('[data-flow-prompt="true"]').inputValue(), "draft A only");
      assert.equal(await frame.locator('[data-testid="flow-multi-start-path"]').inputValue(), startImg);
      assert.equal(
        await frame.locator('[data-testid="flow-multi-preview-result"]').isVisible(),
        false,
        "Old passed manifest must NOT resurrect on A->B->A",
      );

      // 5. Account switch (acct-A -> acct-B in Project A): resets to 30 / "", clears paths & manifest
      approveAcct(projA.projectId, "acct-B");
      const snapAcctB = await client.callTool({ name: "hub_status", arguments: { projectId: projA.projectId } });
      await pushSnapshot(page, snapAcctB);
      await page.waitForFunction(() => {
        const iframe = document.getElementById("mcp-app-frame") as HTMLIFrameElement | null;
        const maxEl = iframe?.contentDocument?.querySelector('[data-testid="flow-t2v-max-credits"]') as HTMLInputElement | null;
        return maxEl?.value === "30";
      });
      assert.equal(await frame.locator('[data-flow-prompt="true"]').inputValue(), "");
      assert.equal(await frame.locator('[data-testid="flow-multi-start-path"]').inputValue(), "");
      assert.equal(await frame.locator('[data-testid="flow-multi-preview-result"]').isVisible(), false);

      // 6. Panel reopen simulation: same scope (projA, acct-A) recovers editable fields WITHOUT resurrecting passed manifest
      approveAcct(projA.projectId, "acct-A");
      const reopenSnapA = await client.callTool({ name: "hub_status", arguments: { projectId: projA.projectId } });
      await page.close();
      page = await browser.newPage({ viewport: { width: 375, height: 840 } });
      await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded" });
      await page.evaluate((payload) => {
        (window as unknown as { __hostBridge: { pendingInitialResult: unknown } }).__hostBridge.pendingInitialResult =
          payload;
      }, reopenSnapA);
      const reopenFrame = page.frameLocator("#mcp-app-frame");
      await reopenFrame.locator("#tab-flow").click();
      await reopenFrame.locator('[data-action="flow-set-mode"][data-flow-mode="video"]').click();
      assert.equal(await reopenFrame.locator('[data-testid="flow-t2v-max-credits"]').inputValue(), "73");
      assert.equal(await reopenFrame.locator('[data-flow-prompt="true"]').inputValue(), "draft A only");
      assert.equal(
        await reopenFrame.locator('[data-testid="flow-multi-preview-result"]').isVisible(),
        false,
        "Reopen must recover editable fields WITHOUT resurrecting passed manifest",
      );

      // Reopen into different account scope (acct-B) starts cleanly at 30 / ""
      approveAcct(projA.projectId, "acct-B");
      const reopenSnapB = await client.callTool({ name: "hub_status", arguments: { projectId: projA.projectId } });
      await page.close();
      page = await browser.newPage({ viewport: { width: 375, height: 840 } });
      await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded" });
      await page.evaluate((payload) => {
        (window as unknown as { __hostBridge: { pendingInitialResult: unknown } }).__hostBridge.pendingInitialResult =
          payload;
      }, reopenSnapB);
      const reopenFrameB = page.frameLocator("#mcp-app-frame");
      await reopenFrameB.locator("#tab-flow").click();
      await reopenFrameB.locator('[data-action="flow-set-mode"][data-flow-mode="video"]').click();
      assert.equal(await reopenFrameB.locator('[data-testid="flow-t2v-max-credits"]').inputValue(), "30");
      assert.equal(await reopenFrameB.locator('[data-flow-prompt="true"]').inputValue(), "");
      assert.equal(await reopenFrameB.locator('[data-testid="flow-multi-preview-result"]').isVisible(), false);

      const overflowPx = await page.evaluate(() => {
        const iframe = document.getElementById("mcp-app-frame") as HTMLIFrameElement;
        const doc = iframe.contentDocument;
        if (!doc) return 9999;
        return doc.documentElement.scrollWidth - doc.documentElement.clientWidth;
      });
      assert.ok(overflowPx <= 1, `Expected <=1px horizontal overflow at 375px, got ${overflowPx}px`);
    } finally {
      await page.close();
      await browser.close();
      httpServer.close();
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(projDirA, { recursive: true, force: true });
      fs.rmSync(projDirB, { recursive: true, force: true });
      fs.rmSync(authDir, { recursive: true, force: true });
    }
  });
});
