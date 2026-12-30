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
  createAiStudioAdapter,
  createColabAdapter,
  encodeValidMp4,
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
  <title>Simulated Antigravity Host (R18)</title>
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
      }
    });
  </script>
</body>
</html>`;
}

describe("R18 (#66) Flow video edit card & zero-regen resume over SEP-1865 panel bridge", () => {
  it("renders local vs cloud badges, zero NOT_RUN copy, disclosure check, resume checkpoint & 375px zero overflow", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r18-ui-"));
    const db = new HubDatabase(path.join(dataDir, "hub.sqlite"));
    const registry = new AdapterRegistry([
      createColabAdapter({ runner: NOT_INSTALLED_COLAB_RUNNER }),
      new FlowReadOnlyAdapter({ disabled: true }),
      createAiStudioAdapter(),
    ]);

    let failExportOnce = true;
    const service = new HubService({ db, adapters: registry });
    service.flowVideoEditPipeline.setBeforeExportWriteHook(() => {
      if (failExportOnce) {
        failExportOnce = false;
        throw new Error("模拟导出中断");
      }
    });

    const projectId = db.ensureGlobalToolboxProject().projectId;
    service.flowVideoEditPipeline.createPipeline({
      pipelineId: "pipe_ui_r18",
      projectId,
      title: "右栏断点续接场景",
      originalBytes: encodeValidMp4({ seed: 9, durationSeconds: 5 }),
      originalVersionId: "v0",
      originalDurationSeconds: 5,
      steps: [
        { stepId: "s_frame", kind: "extract_frame", sourceVersionId: "v0", framePosition: "first" },
        { stepId: "s_export", kind: "export_playable_scene" },
      ],
    });
    // Pre-run once so s_frame is completed and s_export failed (ready for resume!)
    await service.flowVideoEditPipeline.runPipeline("pipe_ui_r18");

    const server = createHubMcpServer({ service });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const mcpClient = new Client({ name: "r18-ui-host", version: "1.0.0" }, {});
    await Promise.all([server.connect(serverTransport), mcpClient.connect(clientTransport)]);

    const resources = await mcpClient.listResources();
    const panelRes = resources.resources.find((r) => r.uri.includes("panel"));
    assert.ok(panelRes);
    const readRes = await mcpClient.readResource({ uri: panelRes.uri });
    const panelContent = readRes.contents[0] as { mimeType?: string; text?: string };
    assert.equal(panelContent.mimeType, RESOURCE_MIME_TYPE);
    const panelHtml = panelContent.text ?? "";

    const httpServer = http.createServer(async (req, res) => {
      if (req.url === "/panel.html") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(panelHtml);
        return;
      }
      if (req.url === "/api/tools/call" && req.method === "POST") {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as {
          name: string;
          arguments?: Record<string, unknown>;
        };
        const out = await mcpClient.callTool({ name: body.name, arguments: body.arguments ?? {} });
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(out));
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
      args: ["--no-sandbox", "--disable-gpu"],
    });

    try {
      const page = await browser.newPage({ viewport: { width: 375, height: 840 } });
      await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded" });
      const frame = page.frameLocator("#mcp-app-frame");

      await frame.locator('[data-tab="flow"], button:has-text("Flow")').first().waitFor({ timeout: 10000 });
      await frame.locator('[data-tab="flow"], button:has-text("Flow")').first().click();

      // Switch to Flow "编辑" mode
      await frame.locator('[data-flow-mode="edit"], button:has-text("编辑")').first().click();
      await frame.locator('[data-testid="flow-video-edit-r18-card"]').waitFor({ timeout: 10000 });

      const cardText = await frame.locator('[data-testid="flow-video-edit-r18-card"]').innerText();
      assert.ok(cardText.includes("本机 0 积分"));
      assert.ok(cardText.includes("云端独立报价"));
      assert.ok(cardText.includes("已完成片段零重生成"));
      assert.ok(cardText.includes("严禁复用原始创建报价"));
      // Strict natural Chinese copy check: ZERO literal NOT_RUN in visible panel!
      assert.ok(!cardText.includes("NOT_RUN"), "panel visible text must not contain literal NOT_RUN");
      assert.equal(detectSensitivePatterns(cardText).length, 0);

      // Click disclosure check button -> renders per-step local vs cloud badges
      await frame.locator('[data-testid="btn-flow-r18-disclose"]').click();
      await frame.locator('[data-testid="flow-r18-disclosure-panel"]').waitFor({ timeout: 10000 });
      const discText = await frame.locator('[data-testid="flow-r18-disclosure-panel"]').innerText();
      assert.ok(discText.includes("本机 0 积分"));
      assert.ok(discText.includes("需联网上传 · 消费积分"));
      assert.ok(!discText.includes("NOT_RUN"));

      // Resume from checkpoint -> completes export with 0 regeneration!
      await frame.locator('[data-testid="btn-flow-r18-resume-pipe_ui_r18"]').click();
      await frame.locator('[data-testid="flow-r18-export-pipe_ui_r18"]').waitFor({ timeout: 10000 });
      const pipeText = await frame.locator('[data-testid="flow-r18-pipeline-pipe_ui_r18"]').innerText();
      assert.ok(pipeText.includes("已完成导出"));
      assert.ok(pipeText.includes("已完成片段重生成 0 次"));

      // 375px zero horizontal overflow check
      const overflow = await frame.locator("html").evaluate((el) => el.scrollWidth - el.clientWidth);
      assert.ok(overflow <= 1, `Expected 0 horizontal overflow at 375px, got ${overflow}px`);

      // Verify repo panel artifact exists too
      assert.ok(fs.existsSync(path.join(repoRoot, "build", "plugin", "bin", "panel.html")));
    } finally {
      await browser.close();
      httpServer.close();
      await Promise.all([mcpClient.close(), server.close()]);
      service.close();
      db.close();
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("Issue #81 Stage 01: stale in-flight R18 response from Project A never overwrites Global Toolbox after project switch", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r18-ui-scope-"));
    const db = new HubDatabase(path.join(dataDir, "hub.sqlite"));
    const registry = new AdapterRegistry([
      createColabAdapter({ runner: NOT_INSTALLED_COLAB_RUNNER }),
      new FlowReadOnlyAdapter({ disabled: true }),
      createAiStudioAdapter(),
    ]);
    const service = new HubService({ db, adapters: registry });

    const globalProj = db.ensureGlobalToolboxProject();
    const projA = db.upsertAliasProject({ projectAlias: "Project-A-UI" });
    service.flowVideoEditPipeline.createPipeline({
      pipelineId: "pipe_ui_global_g",
      projectId: globalProj.projectId,
      title: "全局流水线 G",
      originalBytes: encodeValidMp4({ seed: 3, durationSeconds: 4 }),
      originalVersionId: "v0_g",
      originalDurationSeconds: 4,
      steps: [{ stepId: "s1", kind: "extract_frame", sourceVersionId: "v0_g", framePosition: "first" }],
    });
    service.flowVideoEditPipeline.createPipeline({
      pipelineId: "pipe_ui_proj_a",
      projectId: projA.projectId,
      title: "项目 A 流水线",
      originalBytes: encodeValidMp4({ seed: 4, durationSeconds: 5 }),
      originalVersionId: "v0_a",
      originalDurationSeconds: 5,
      steps: [{ stepId: "s1", kind: "extract_frame", sourceVersionId: "v0_a", framePosition: "first" }],
    });

    // Start panel on Project A
    const sessionId = "session_primary";
    db.selectSessionProject(sessionId, projA.projectId);

    const server = createHubMcpServer({ service });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const mcpClient = new Client({ name: "r18-ui-scope-host", version: "1.0.0" }, {});
    await Promise.all([server.connect(serverTransport), mcpClient.connect(clientTransport)]);

    const resources = await mcpClient.listResources();
    const panelRes = resources.resources.find((r) => r.uri.includes("panel"));
    assert.ok(panelRes);
    const readRes = await mcpClient.readResource({ uri: panelRes.uri });
    const panelHtml = (readRes.contents[0] as { text?: string }).text ?? "";

    let markEntered!: () => void;
    let releaseStale!: () => void;
    let markFinished!: () => void;
    const entered = new Promise<void>((r) => { markEntered = r; });
    const gate = new Promise<void>((r) => { releaseStale = r; });
    const finished = new Promise<void>((r) => { markFinished = r; });
    let holdFirstDisclose = true;

    const httpServer = http.createServer(async (req, res) => {
      if (req.url === "/panel.html") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(panelHtml);
        return;
      }
      if (req.url === "/api/tools/call" && req.method === "POST") {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as {
          name: string;
          arguments?: Record<string, unknown>;
        };
        const out = await mcpClient.callTool({ name: body.name, arguments: body.arguments ?? {} });
        if (
          holdFirstDisclose &&
          body.name === "hub_app_flow_video_edit_r18" &&
          body.arguments?.action === "disclose_plan"
        ) {
          holdFirstDisclose = false;
          markEntered();
          await gate;
          res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(out));
          res.on("finish", () => markFinished());
          return;
        }
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(out));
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
      args: ["--no-sandbox", "--disable-gpu"],
    });

    try {
      const page = await browser.newPage({ viewport: { width: 375, height: 840 } });
      await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded" });
      const frame = page.frameLocator("#mcp-app-frame");

      await frame.locator('[data-testid="active-project-name"]').waitFor({ timeout: 10000 });
      assert.equal(
        await frame.locator('[data-testid="active-project-name"]').innerText(),
        "Project-A-UI",
      );

      // Go to Flow -> Edit and confirm Project A pipeline is visible
      await frame.locator("#tab-flow").click();
      await frame.locator('[data-action="flow-set-mode"][data-flow-mode="edit"]').click();
      await frame.locator('[data-testid="flow-r18-pipeline-pipe_ui_proj_a"]').waitFor({ timeout: 10000 });

      // Trigger disclose_plan on Project A and hold its response
      await frame.locator('[data-testid="btn-flow-r18-disclose"]').click();
      await entered;

      // Switch to Global Toolbox while Project A's request is still in flight
      await frame.locator('[data-testid="footer-context-btn"]').click();
      await frame.locator(`[data-action="select-project"][data-project-id="${globalProj.projectId}"]`).click();
      await page.waitForFunction(() => {
        const iframe = document.getElementById("mcp-app-frame") as HTMLIFrameElement | null;
        return iframe?.contentDocument?.querySelector('[data-testid="active-project-name"]')?.textContent?.trim() === "全局工具箱";
      });

      // Release stale Project A response
      releaseStale();
      await finished;

      // Wait for microtask/event flush by switching back to Flow -> Edit and checking state
      await frame.locator("#tab-flow").click();
      await frame.locator('[data-action="flow-set-mode"][data-flow-mode="edit"]').click();
      await frame.locator('[data-testid="flow-r18-pipeline-pipe_ui_global_g"]').waitFor({ timeout: 10000 });

      assert.equal(
        await frame.locator('[data-testid="active-project-name"]').innerText(),
        "全局工具箱",
        "Stale Project A response must NOT snap active project back from Global Toolbox",
      );
      assert.equal(
        await frame.locator('[data-testid="flow-r18-pipeline-pipe_ui_proj_a"]').count(),
        0,
        "Stale Project A pipeline must NOT appear under Global Toolbox",
      );
      assert.equal(
        await frame.locator('[data-testid="flow-r18-disclosure-panel"]').count(),
        0,
        "Stale Project A disclosure result must NOT leak into Global Toolbox",
      );
    } finally {
      releaseStale();
      await browser.close();
      httpServer.close();
      await Promise.all([mcpClient.close(), server.close()]);
      service.close();
      db.close();
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});
