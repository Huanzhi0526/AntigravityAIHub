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
  <title>V24 AI Studio Experiments Bridge Host</title>
  <style>html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; } #mcp-app-frame { width: 100%; height: 100%; border: 0; }</style>
</head>
<body>
  <iframe id="mcp-app-frame" src="/panel.html"></iframe>
  <script>
    window.__hostBridge = { pendingInitialResult: null, openedLinks: [] };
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
          window.__hostBridge.pendingInitialResult = null;
        }
        return;
      }
      if (msg.method === "tools/call") {
        const res = await fetch("/__mcp/call", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(msg.params),
        });
        const payload = await res.json();
        reply({ result: payload });
        return;
      }
      if (msg.method === "ui/open-link") {
        window.__hostBridge.openedLinks.push(msg.params?.url || "");
        reply({ result: { isError: false } });
      }
    });
  </script>
</body>
</html>`;
}

describe("V24 (#44) AI Studio music, video & experiments panel UI", () => {
  it("renders 5-entry matrix, billing isolation, safety notices, draft+import & 375px zero overflow", async () => {
    const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), "aihub-v24-ui-"));
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, "--data-dir", path.join(isolatedHome, "data")],
      env: buildIsolatedOfflineEnv(isolatedHome),
    });
    const client = new Client({ name: "v24-ui-client", version: "0.2.0" });

    let httpServer: http.Server | null = null;
    let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;

    try {
      await client.connect(transport);
      const resourceRes = await client.readResource({ uri: "ui://ai-hub/panel.html" });
      const firstContent = resourceRes.contents[0] as { text?: string; mimeType?: string };
      assert.equal(firstContent.mimeType, RESOURCE_MIME_TYPE);
      const panelHtml = firstContent.text ?? "";

      const openRes = await client.callTool({ name: "hub_open", arguments: {} });
      assert.notEqual(openRes.isError, true);

      httpServer = http.createServer((req, res) => {
        if (req.url === "/panel.html") {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(panelHtml);
          return;
        }
        if (req.url === "/__mcp/call" && req.method === "POST") {
          const chunks: Buffer[] = [];
          req.on("data", (c: Buffer) => chunks.push(c));
          req.on("end", async () => {
            try {
              const body = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as {
                name: string;
                arguments?: Record<string, unknown>;
              };
              const result = await client.callTool({
                name: body.name,
                arguments: body.arguments ?? {},
              });
              res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
              res.end(JSON.stringify(result));
            } catch (err) {
              res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
              res.end(JSON.stringify({ isError: true, error: String(err) }));
            }
          });
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(buildHostHtml());
      });

      await new Promise<void>((resolve) => httpServer!.listen(0, "127.0.0.1", resolve));
      const port = (httpServer.address() as AddressInfo).port;
      const baseUrl = `http://127.0.0.1:${port}/`;

      browser = await chromium.launch({
        executablePath: findLocalChromiumExecutable(),
        headless: true,
        args: ["--no-sandbox", "--disable-gpu"],
      });

      const page = await browser.newPage({ viewport: { width: 375, height: 820 } });
      await page.addInitScript((initialResult) => {
        const w = window as unknown as { __hostBridge?: { pendingInitialResult: unknown } };
        w.__hostBridge = { pendingInitialResult: initialResult };
      }, { content: openRes.content, structuredContent: openRes.structuredContent });

      await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
      const frame = page.frameLocator("#mcp-app-frame");
      await frame.locator("#tab-aistudio").waitFor({ state: "visible", timeout: 10000 });
      await frame.locator("#tab-aistudio").click();

      // 1. Check MUSIC view (Lyria)
      await frame.locator('[data-testid="aistudio-tool-music"]').click();
      await frame.getByTestId("studio-advanced").click();
      await frame.locator('[data-testid="aistudio-exp-view-music"]').waitFor({ state: "visible" });
      const musicGates = await frame.locator('[data-testid="aistudio-exp-safety-gates"]').innerText();
      assert.match(musicGates, /默认拒绝/);
      assert.match(musicGates, /付费 API 回退：0/);
      assert.match(musicGates, /单纯链接不计为直连验收/);
      await frame.locator('[data-testid="aistudio-exp-entry-lyria_music"]').waitFor({ state: "visible" });

      // Prepare draft with jobId ref
      await frame.locator("#aistudio-exp-job-id").fill("job-ui-lyria-1");
      await frame.locator("#aistudio-exp-prompt").fill("轻快背景配乐草稿");
      await frame.locator('[data-testid="aistudio-exp-prepare-btn"]').click();
      await frame.locator('[data-testid="aistudio-exp-feedback"]').waitFor({ state: "visible" });
      const musicRecordsText = await frame.locator('[data-testid="aistudio-exp-records"]').innerText();
      assert.match(musicRecordsText, /job-ui-lyria-1/);

      // Check 375px zero horizontal overflow on music view
      const musicOverflow = await page
        .frame({ url: /panel\.html/ })!
        .evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      assert.ok(musicOverflow <= 1, `Music view overflow at 375px: ${musicOverflow}px`);

      // 2. Check VIDEO view (separated from Flow Veo) + analysis import + error preservation
      await frame.locator("#btn-aistudio-back-catalog").click();
      await frame.locator('[data-testid="aistudio-tool-video"]').click();
      await frame.getByTestId("studio-advanced").click();
      await frame.locator('[data-testid="aistudio-exp-view-video"]').waitFor({ state: "visible" });
      const billingText = await frame.locator('[data-testid="aistudio-exp-billing-strip"]').innerText();
      assert.match(billingText, /AI Studio 网页会员权益/);
      assert.match(billingText, /开发者付费 API/);
      assert.match(billingText, /Flow Veo/);

      // Invalid JSON preserves input
      await frame.locator("#aistudio-exp-import-kind").selectOption("video_analysis");
      await frame.locator("#aistudio-exp-import-input").fill("{broken-json");
      await frame.locator('[data-testid="aistudio-exp-import-btn"]').click();
      await frame.locator('[data-testid="aistudio-exp-error"]').waitFor({ state: "visible" });
      assert.equal(
        await frame.locator("#aistudio-exp-import-input").inputValue(),
        "{broken-json",
      );

      // Valid JSON imports & displays verified analysis
      await frame.locator("#aistudio-exp-import-input").fill(
        JSON.stringify({
          summary: "界面测试结构化视频分析",
          segments: [{ startMs: 1000, endMs: 5000, timestampStatus: "verified", label: "主镜头" }],
        }),
      );
      await frame.locator('[data-testid="aistudio-exp-import-btn"]').click();
      await frame.locator('[data-testid="aistudio-exp-feedback"]').waitFor({ state: "visible" });
      const videoRecordsText = await frame.locator('[data-testid="aistudio-exp-records"]').innerText();
      assert.match(videoRecordsText, /结构化分析已核验/);
      assert.match(videoRecordsText, /主镜头/);

      const videoOverflow = await page
        .frame({ url: /panel\.html/ })!
        .evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      assert.ok(videoOverflow <= 1, `Video view overflow at 375px: ${videoOverflow}px`);

      // 3. Check EXPERIMENTS view (Live / Build / Agents)
      await frame.locator("#btn-aistudio-back-catalog").click();
      await frame.locator('[data-testid="aistudio-tool-experiments"]').click();
      await frame.getByTestId("studio-advanced").click();
      await frame.locator('[data-testid="aistudio-exp-view-experiments"]').waitFor({ state: "visible" });
      await frame.locator('[data-testid="aistudio-exp-entry-aistudio_live"]').waitFor({ state: "visible" });
      await frame.locator('[data-testid="aistudio-exp-entry-aistudio_build"]').waitFor({ state: "visible" });
      await frame.locator('[data-testid="aistudio-exp-entry-aistudio_agents"]').waitFor({ state: "visible" });

      const liveText = await frame.locator('[data-testid="aistudio-exp-entry-aistudio_live"]').innerText();
      assert.match(liveText, /麦克风：拒绝/);
      assert.match(liveText, /摄像头：拒绝/);
      assert.match(liveText, /屏幕：拒绝/);

      const buildText = await frame.locator('[data-testid="aistudio-exp-entry-aistudio_build"]').innerText();
      assert.match(buildText, /默认安全阻断/);

      const expOverflow = await page
        .frame({ url: /panel\.html/ })!
        .evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      assert.ok(expOverflow <= 1, `Experiments view overflow at 375px: ${expOverflow}px`);
    } finally {
      await browser?.close().catch(() => {});
      await new Promise<void>((resolve) => (httpServer ? httpServer.close(() => resolve()) : resolve()));
      await client.close().catch(() => {});
      await transport.close().catch(() => {});
      fs.rmSync(isolatedHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
