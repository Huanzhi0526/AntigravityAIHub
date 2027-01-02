import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps";
import { chromium } from "playwright-core";
import { computeCrc32 } from "../../src/adapters/flow/image-inspector.js";
import type { HubSnapshot } from "../../src/shared/index.js";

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
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error("未找到本机 Chrome 或 Edge 可执行文件。");
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(computeCrc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function makeValidPng(width: number, height: number, rgb: [number, number, number]): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const rowStride = 1 + width * 3;
  const raw = Buffer.alloc(rowStride * height);
  for (let y = 0; y < height; y += 1) {
    const start = y * rowStride;
    raw[start] = 0;
    for (let x = 0; x < width; x += 1) {
      raw[start + 1 + x * 3] = rgb[0];
      raw[start + 1 + x * 3 + 1] = rgb[1];
      raw[start + 1 + x * 3 + 2] = rgb[2];
    }
  }
  return Buffer.concat([
    sig,
    makePngChunk("IHDR", ihdr),
    makePngChunk("IDAT", zlib.deflateSync(raw)),
    makePngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function buildIsolatedOfflineEnv(isolatedHome: string): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (
      upper === "PATH" ||
      upper === "USERPROFILE" ||
      upper === "HOME" ||
      upper === "LOCALAPPDATA" ||
      upper === "APPDATA" ||
      upper.startsWith("AI_HUB_")
    ) {
      continue;
    }
    clean[key] = value;
  }
  clean.PATH = path.dirname(process.execPath);
  clean.USERPROFILE = isolatedHome;
  clean.HOME = isolatedHome;
  clean.LOCALAPPDATA = isolatedHome;
  clean.APPDATA = isolatedHome;
  return clean;
}

function buildHostHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <title>V20 Nano Banana Image Bridge Host</title>
  <style>html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; } #mcp-app-frame { width: 100%; height: 100%; border: 0; }</style>
</head>
<body>
  <iframe id="mcp-app-frame" src="/panel.html"></iframe>
  <script>
    window.__hostBridge = { pendingInitialResult: null };
    window.addEventListener("message", async (event) => {
      const msg = event.data;
      if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") return;
      const frame = document.getElementById("mcp-app-frame");
      if (!frame || !frame.contentWindow) return;
      const reply = (payload) => frame.contentWindow.postMessage({ jsonrpc: "2.0", id: msg.id, ...payload }, "*");
      if (msg.method === "ui/initialize") {
        reply({
          result: {
            protocolVersion: "2026-01-26",
            hostInfo: { name: "Antigravity Test Host", version: "0.2.0" },
            hostCapabilities: { serverTools: {}, openLinks: {} },
            hostContext: { theme: "light", styles: { variables: {} } },
          },
        });
        return;
      }
      if (msg.method === "ui/notifications/initialized") {
        if (window.__hostBridge.pendingInitialResult) {
          frame.contentWindow.postMessage({
            jsonrpc: "2.0",
            method: "ui/notifications/tool-result",
            params: window.__hostBridge.pendingInitialResult,
          }, "*");
        }
        return;
      }
      if (msg.method === "ui/open-link") {
        reply({ result: {} });
        return;
      }
      if (msg.method === "tools/call") {
        const res = await fetch("/rpc/call-tool", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: msg.params?.name, arguments: msg.params?.arguments || {} }),
        });
        const data = await res.json();
        reply({ result: data });
      }
    });
  </script>
</body>
</html>`;
}

describe("V20 (#40) AI Studio Nano Banana Image Panel UI", () => {
  it("renders model/channel disclosure, imports v0 + 2 consecutive edits, previews real image, and has zero 375px horizontal overflow", async () => {
    const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-v20-ui-"));
    const sampleDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-v20-samples-"));
    const v0Path = path.join(sampleDir, "v0.png");
    const v1Path = path.join(sampleDir, "v1.png");
    const v2Path = path.join(sampleDir, "v2.png");
    fs.writeFileSync(v0Path, makeValidPng(24, 24, [230, 90, 60]));
    fs.writeFileSync(v1Path, makeValidPng(24, 24, [60, 190, 120]));
    fs.writeFileSync(v2Path, makeValidPng(24, 24, [60, 110, 230]));

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, "--data-dir", path.join(tempHome, "data")],
      env: buildIsolatedOfflineEnv(tempHome),
    });
    const client = new Client({ name: "v20-ui-host", version: "0.2.0" }, {});
    let httpServer: http.Server | null = null;
    let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;

    try {
      await client.connect(transport);
      const openRes = await client.callTool({ name: "hub_open", arguments: { tab: "aistudio" } });
      const initialSnap = openRes.structuredContent as unknown as HubSnapshot;
      const projectId = initialSnap.activeProject?.projectId;
      assert.ok(projectId);

      // Sync verified non-paid specialized tool page
      const syncRes = await client.callTool({
        name: "hub_handoff",
        arguments: {
          platform: "aistudio",
          action: "sync_observation",
          projectId,
          accountAlias: "acct-ui-demo",
          selectedModel: "nano-banana",
          pageMode: "specialized_tool",
          observedPageUrl: "https://aistudio.google.com/generate-image",
          billingIndicator: "free_tier",
        },
      });
      const syncedSnap = (syncRes.structuredContent as { snapshot: HubSnapshot }).snapshot;

      const resourceRes = await client.readResource({ uri: "ui://ai-hub/panel.html" });
      const firstContent = resourceRes.contents[0] as { mimeType?: string; text?: string };
      assert.equal(firstContent.mimeType, RESOURCE_MIME_TYPE);
      const panelHtml = firstContent.text ?? "";

      httpServer = http.createServer(async (req, res) => {
        if (req.method === "GET" && req.url === "/") {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(buildHostHtml());
          return;
        }
        if (req.method === "GET" && req.url === "/panel.html") {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(panelHtml);
          return;
        }
        if (req.method === "POST" && req.url === "/rpc/call-tool") {
          const chunks: Buffer[] = [];
          for await (const chunk of req) chunks.push(chunk as Buffer);
          const body = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as {
            name: string;
            arguments: Record<string, unknown>;
          };
          const out = await client.callTool({ name: body.name, arguments: body.arguments });
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(out));
          return;
        }
        res.writeHead(404).end();
      });
      await new Promise<void>((resolve) => httpServer!.listen(0, "127.0.0.1", resolve));
      const { port } = httpServer.address() as AddressInfo;

      browser = await chromium.launch({
        executablePath: findLocalChromiumExecutable(),
        headless: true,
      });
      const page = await browser.newPage({ viewport: { width: 375, height: 812 } });
      await page.addInitScript(
        (initialResult) => {
          const orig = window.addEventListener.bind(window);
          orig("DOMContentLoaded", () => {
            (window as unknown as { __hostBridge: { pendingInitialResult: unknown } }).__hostBridge.pendingInitialResult = initialResult;
          });
        },
        {
          structuredContent: syncedSnap,
          content: [{ type: "text", text: "ok" }],
        },
      );
      await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded" });

      const frame = page.frameLocator("#mcp-app-frame");
      // Ensure we are on AI Studio tab and enter image tool
      await frame.locator('[data-testid="aistudio-tool-image"]').waitFor({ state: "visible", timeout: 10000 });
      await frame.locator('[data-testid="aistudio-tool-image"]').click();
      await frame.getByTestId("studio-advanced").click();
      await frame.getByTestId("aistudio-image-view").waitFor({ state: "visible", timeout: 10000 });

      // Check channel, account & zero fallback disclosure
      const surfaceText = await frame.getByTestId("aistudio-image-surface-strip").innerText();
      assert.ok(surfaceText.includes("acct-ui-demo"));
      assert.ok(surfaceText.includes("Flow 回退：0"));
      assert.ok(surfaceText.includes("付费 API 回退：0"));

      // Inspect models & limits
      await frame.getByTestId("aistudio-image-inspect-btn").click();
      await frame.getByTestId("aistudio-image-inspect-card").waitFor({ state: "visible" });
      const inspectText = await frame.getByTestId("aistudio-image-inspect-card").innerText();
      assert.ok(inspectText.includes("ai_studio_web"));
      assert.ok(inspectText.includes("Nano Banana"));

      // Import v0 (original), v1 (edit 1), v2 (edit 2)
      for (const [label, filePath] of [
        ["原图 v0", v0Path],
        ["连续改图 v1", v1Path],
        ["连续改图 v2", v2Path],
      ] as const) {
        await frame.getByTestId("aistudio-image-prompt-input").fill(label);
        await frame.getByTestId("aistudio-image-import-path-input").fill(filePath);
        await frame.getByTestId("aistudio-image-import-btn").click();
        await frame.getByTestId("aistudio-image-versions-list")
          .filter({ hasText: label.slice(-2) }).waitFor({ state: "visible" });
      }

      const listText = await frame.getByTestId("aistudio-image-versions-list").innerText();
      assert.equal(await frame.locator(".aistudio-image-version-item").count(), 3);
      assert.ok(listText.includes("v0"));
      assert.ok(listText.includes("v1"));
      assert.ok(listText.includes("v2"));
      assert.ok(listText.includes("网页接手导入（已核验）"));
      assert.ok(listText.includes("原图"));

      // Preview first verified image and assert real image loaded
      const firstPreviewBtn = frame.locator('[data-action="aistudio-image-preview"]').first();
      await firstPreviewBtn.click();
      await frame.getByTestId("aistudio-image-preview-img").waitFor({ state: "visible" });
      const naturalWidth = await frame
        .getByTestId("aistudio-image-preview-img")
        .evaluate((img) => (img as HTMLImageElement).naturalWidth);
      assert.ok(naturalWidth > 0, "Expected decoded real PNG preview image");

      // Strict 375px zero horizontal overflow check
      const overflow = await frame.locator("html").evaluate((el) => el.scrollWidth - el.clientWidth);
      assert.equal(overflow <= 0, true, `Expected zero horizontal overflow at 375px, got ${overflow}px`);
    } finally {
      if (browser) await browser.close();
      if (httpServer) await new Promise<void>((resolve) => httpServer!.close(() => resolve()));
      await client.close();
      fs.rmSync(tempHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      fs.rmSync(sampleDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
