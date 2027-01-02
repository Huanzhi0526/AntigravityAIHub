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
  <title>R27 AI Studio Video Dual Panel Bridge Host</title>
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
            hostInfo: { name: "Antigravity Test Host", version: "0.3.0" },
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
        const data = await res.json();
        reply({ result: data });
      }
    });
  </script>
</body>
</html>`;
}

describe("R27 (#75) AI Studio dual video understanding & creation panel UI", () => {
  it("renders separate Understanding vs Creation cards with zero Flow fallback, natural Chinese (no literal NOT_RUN), and zero overflow at 375px", async () => {
    const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), "aihub-r27-ui-"));
    const dataDir = path.join(isolatedHome, "hub-data");
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, "--data-dir", dataDir],
      env: buildIsolatedOfflineEnv(isolatedHome),
    });
    const client = new Client({ name: "r27-ui-client", version: "0.3.0" });

    let httpServer: http.Server | undefined;
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;

    try {
      await client.connect(transport);
      const resourceRes = await client.readResource({ uri: "ui://ai-hub/panel.html" });
      const panelResource = resourceRes.contents[0];
      assert.ok(panelResource && "text" in panelResource);
      assert.equal(panelResource.mimeType, RESOURCE_MIME_TYPE);
      const panelHtml = panelResource.text;

      const initialResult = await client.callTool({ name: "hub_open", arguments: { tab: "aistudio" } });
      assert.notEqual(initialResult.isError, true);

      httpServer = http.createServer(async (req, res) => {
        const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
        if (reqUrl.pathname === "/") {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(buildHostHtml());
          return;
        }
        if (reqUrl.pathname === "/panel.html") {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(panelHtml);
          return;
        }
        if (reqUrl.pathname === "/__mcp/call" && req.method === "POST") {
          const chunks: Buffer[] = [];
          for await (const chunk of req) chunks.push(chunk as Buffer);
          const params = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as {
            name: string;
            arguments?: Record<string, unknown>;
          };
          const out = await client.callTool({ name: params.name, arguments: params.arguments ?? {} });
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(out));
          return;
        }
        res.writeHead(404);
        res.end("not found");
      });

      await new Promise<void>((resolve) => httpServer!.listen(0, "127.0.0.1", resolve));
      const port = (httpServer.address() as AddressInfo).port;

      browser = await chromium.launch({
        executablePath: findLocalChromiumExecutable(),
        headless: true,
        args: ["--no-sandbox", "--disable-gpu"],
      });
      const page = await browser.newPage({ viewport: { width: 375, height: 820 } });
      await page.addInitScript((initData) => {
        (window as unknown as { __hostBridge: { pendingInitialResult: unknown } }).__hostBridge = {
          pendingInitialResult: initData,
        };
      }, initialResult);

      await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded" });
      const frame = page.frameLocator("#mcp-app-frame");

      // Navigate into the AI Studio Video tool view
      const videoEntryBtn = frame.locator('[data-action="aistudio-open-tool"][data-tool-id="video"], [data-testid="aistudio-tool-video"]').first();
      await videoEntryBtn.waitFor({ state: "visible", timeout: 10000 });
      await videoEntryBtn.click();
      await frame.getByTestId("studio-advanced").click();

      const dualSection = frame.locator('[data-testid="aistudio-video-member-dual"]');
      await dualSection.waitFor({ state: "visible", timeout: 10000 });

      assert.equal(await dualSection.getAttribute("data-flow-blocked"), "true");
      assert.equal(await dualSection.getAttribute("data-flow-cross-charge"), "0");
      assert.equal(await dualSection.getAttribute("data-paid-fallback"), "0");
      assert.equal(await dualSection.getAttribute("data-understanding-substitutes-creation"), "false");

      const bannerText = await frame.locator('[data-testid="aistudio-video-isolation-banner"]').innerText();
      assert.match(bannerText, /理解通过绝不替代创作可用/);
      assert.match(bannerText, /严禁借道 Flow/);

      const uCard = frame.locator('[data-testid="aistudio-video-understanding-card"]');
      const cCard = frame.locator('[data-testid="aistudio-video-creation-card"]');
      await uCard.waitFor({ state: "visible" });
      await cCard.waitFor({ state: "visible" });
      assert.equal(await uCard.getAttribute("data-availability"), "r04_blocked");
      assert.equal(await cCard.getAttribute("data-availability"), "r04_blocked");
      assert.equal(await uCard.getAttribute("data-production-unlocked"), "false");
      assert.equal(await cCard.getAttribute("data-production-unlocked"), "false");

      // Natural Chinese ONLY — NO literal "NOT_RUN" in visible video member section!
      const dualText = await dualSection.innerText();
      assert.equal(dualText.includes("NOT_RUN"), false, "visible video panel copy must NOT leak literal NOT_RUN");
      assert.match(dualText, /尚未在真实线上环境执行/);

      // 375px zero horizontal overflow inside iframe document
      const overflowPx = await frame.locator("body").evaluate((el) => {
        return Math.max(0, el.scrollWidth - document.documentElement.clientWidth);
      });
      assert.equal(overflowPx, 0, `expected 0 horizontal overflow at 375px, got ${overflowPx}px`);
    } finally {
      await browser?.close();
      await new Promise<void>((resolve) => (httpServer ? httpServer.close(() => resolve()) : resolve()));
      await client.close();
      fs.rmSync(isolatedHome, { recursive: true, force: true });
    }
  });
});
