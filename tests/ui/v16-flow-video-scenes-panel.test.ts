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
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps";
import { chromium } from "playwright-core";
import { encodeValidMp4 } from "../../src/adapters/index.js";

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
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error("未在本机找到 Chrome 或 Edge 可执行文件。");
}

function buildHostHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8" /><style>html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;}iframe{border:0;width:100%;height:100%;display:block;}</style></head>
<body>
<iframe id="panel-frame" sandbox="allow-scripts"></iframe>
<script>
  window.__hostBridge = { toolCalls: [], pendingInitialResult: null };
  const frame = document.getElementById("panel-frame");
  window.__mountPanel = (html, initialResult) => {
    window.__hostBridge.pendingInitialResult = initialResult || null;
    frame.srcdoc = html;
  };
  window.addEventListener("message", async (event) => {
    const msg = event.data;
    if (!msg || msg.jsonrpc !== "2.0") return;
    if (msg.method === "ui/initialize") {
      frame.contentWindow.postMessage({
        jsonrpc: "2.0", id: msg.id,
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
        const init = window.__hostBridge.pendingInitialResult;
        window.__hostBridge.pendingInitialResult = null;
        frame.contentWindow.postMessage({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: init }, "*");
      }
      return;
    }
    if (msg.method === "tools/call") {
      window.__hostBridge.toolCalls.push({ name: msg.params?.name || "", args: msg.params?.arguments || {} });
      try {
        const result = await window.__mcpCallTool(msg.params.name, msg.params.arguments || {});
        if (frame.contentWindow) frame.contentWindow.postMessage({ jsonrpc: "2.0", id: msg.id, result }, "*");
      } catch (err) {
        if (frame.contentWindow) frame.contentWindow.postMessage({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: String(err) } }, "*");
      }
      return;
    }
    if (msg.method === "ping") {
      frame.contentWindow.postMessage({ jsonrpc: "2.0", id: msg.id, result: {} }, "*");
    }
  });
</script>
</body></html>`;
}

describe("V16 (#36) Real Chromium UI Bridge: Flow Edit Mode Video & Scene Editor", () => {
  it("renders boundary tags, extracts frame locally (0 credits), orders scene clips, exports with parity, and alerts missing clip without blind regeneration", async () => {
    const browserExecutable = findLocalChromiumExecutable();
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-v16-ui-"));
    const dataDir = path.join(tempRoot, "data");
    fs.mkdirSync(dataDir, { recursive: true });

    const cleanEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v === undefined) continue;
      const u = k.toUpperCase();
      if (u.startsWith("AI_HUB_") || u.startsWith("COLAB_") || u.startsWith("GFLOW_") || u.startsWith("GEMINI_") || u.startsWith("GOOGLE_")) continue;
      cleanEnv[k] = v;
    }
    cleanEnv.AI_HUB_DATA_DIR = dataDir;
    cleanEnv.AI_HUB_COLAB_DISABLE_PATH_LOOKUP = "true";
    cleanEnv.AI_HUB_FLOW_DISABLE_PATH_LOOKUP = "true";

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath],
      env: cleanEnv,
    });
    const client = new Client({ name: "v16-ui-test", version: "1.0.0" });
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(buildHostHtml());
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    const browser = await chromium.launch({
      executablePath: browserExecutable,
      headless: true,
    });

    try {
      await client.connect(transport);
      // Open hub first so the global toolbox session is initialized
      await client.callTool({ name: "hub_open", arguments: { tab: "flow" } });

      const mp4Base64 = Buffer.from(encodeValidMp4({ durationSeconds: 5, seed: 17 })).toString("base64");

      const regRes = await client.callTool({
        name: "hub_artifacts",
        arguments: {
          action: "flow_inspect_video_edit",
          registerOriginal: {
            versionId: "fv_ui_orig_1",
            title: "UI 原片",
            videoBase64: mp4Base64,
            durationSeconds: 5,
            remoteId: "rm_ui_1",
            remoteArtifactRef: "rm_ui_1#mp4",
          },
        },
      });
      assert.equal(regRes.isError, false);

      const sceneRes = await client.callTool({
        name: "hub_artifacts",
        arguments: {
          action: "flow_manage_scene",
          sceneAction: "create_scene",
          sceneId: "scene_ui_1",
          title: "UI 场景",
          versionIds: ["fv_ui_orig_1"],
        },
      });
      assert.equal(sceneRes.isError, false);

      const resRead = await client.readResource({ uri: "ui://ai-hub/panel.html" });
      const firstContent = resRead.contents[0] as { mimeType?: string; text?: string };
      assert.equal(firstContent.mimeType, RESOURCE_MIME_TYPE);
      const panelHtml = firstContent.text ?? "";

      const openRes = await client.callTool({ name: "hub_open", arguments: { tab: "flow" } });

      const context = await browser.newContext({ viewport: { width: 375, height: 760 } });
      const page = await context.newPage();
      await page.exposeFunction("__mcpCallTool", async (name: string, args: Record<string, unknown>) => {
        return client.callTool({ name, arguments: args });
      });
      await page.goto(`http://127.0.0.1:${port}/`);
      await page.evaluate(
        ({ html, initialResult }) => {
          (window as unknown as { __mountPanel: (h: string, r: unknown) => void }).__mountPanel(html, initialResult);
        },
        { html: panelHtml, initialResult: openRes },
      );

      const frame = page.frameLocator("#panel-frame");
      // Switch to Flow -> Edit mode
      await frame.locator('[data-action="flow-set-mode"][data-flow-mode="edit"]').click();
      await frame.locator('[data-testid="flow-video-scene-section"]').waitFor({ state: "visible" });

      const opBarText = await frame.locator('[data-testid="flow-video-op-bar"]').innerText();
      assert.ok(opBarText.includes("云端重新生成·需核价"));
      assert.ok(opBarText.includes("网页编辑器接手"));
      assert.ok(opBarText.includes("本机处理·0 积分"));

      // Click extract frame (local_processing, 0 credits)
      await frame.locator('[data-testid="btn-flow-video-extract-frame"]').click();
      await frame.locator('[data-testid="flow-scene-feedback"]').waitFor({ state: "visible" });
      const fbText = await frame.locator('[data-testid="flow-scene-feedback"]').innerText();
      assert.ok(fbText.includes("0 云端积分"));

      // Add derived frame clip to scene and export
      await frame.locator('[data-testid="btn-flow-scene-add-clip"]').click();
      await frame.locator('[data-testid="flow-scene-clips-list"] li').nth(1).waitFor({ state: "visible" });
      await frame.locator('[data-testid="btn-flow-scene-export"]').click();
      await frame.locator('[data-testid="flow-scene-export-result"]').waitFor({ state: "visible" });
      const exportText = await frame.locator('[data-testid="flow-scene-export-result"]').innerText();
      assert.ok(exportText.includes("100% 一致"));
      assert.ok(exportText.includes("0 积分 · 0 重生成"));

      // Simulate missing original clip on disk -> click export again -> alert pinpoints clip & 0 regeneration
      const sceneRoot = path.join(dataDir, "flow-video-scenes");
      const firstProj = fs.readdirSync(sceneRoot)[0]!;
      const origDiskPath = path.join(sceneRoot, firstProj, "originals", "fv_ui_orig_1.mp4");
      fs.unlinkSync(origDiskPath);
      await frame.locator('[data-testid="btn-flow-scene-export"]').click();
      await frame.locator('[data-testid="flow-scene-missing-alert"]').waitFor({ state: "visible" });
      const alertText = await frame.locator('[data-testid="flow-scene-missing-alert"]').innerText();
      assert.ok(alertText.includes("绝不盲目重生成"));
      assert.ok(alertText.includes("fv_ui_orig_1"));
      assert.ok(alertText.includes("rm_ui_1#mp4"));
      assert.ok(alertText.includes("重生成次数：0"));

      // Zero horizontal overflow at 375px
      const overflow375 = await frame.locator("html").evaluate((el) => el.scrollWidth - el.clientWidth);
      assert.ok(overflow375 <= 1, `Expected <= 1px overflow at 375px, got ${overflow375}`);
    } finally {
      await browser.close();
      await new Promise<void>((r) => server.close(() => r()));
      await client.close();
      fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
