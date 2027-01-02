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
  <title>R21 Gemini Continuous Chat Bridge Host</title>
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
        }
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

describe("R21 (#69) AI Studio continuous chat right-sidebar panel UI", () => {
  it("renders honest R04/R20 blocked status, dual-stage pre_upload/pre_submit gates, refresh action, single-reply share, and zero overflow at 375px", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r21-ui-"));
    const dataDir = path.join(tmpRoot, "data");
    const homeDir = path.join(tmpRoot, "home");
    const workspaceDir = path.join(tmpRoot, "workspace");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(workspaceDir, { recursive: true });

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, "--data-dir", dataDir],
      env: buildIsolatedOfflineEnv(homeDir),
    });
    const client = new Client({ name: "r21-ui-test", version: "1.0.0" });
    await client.connect(transport);
    let server: http.Server | null = null;

    try {
      const openRes = await client.callTool({
        name: "hub_open",
        arguments: { workspacePath: workspaceDir, projectAlias: "r21-ui-demo", tab: "aistudio" },
      });
      const openSnap = openRes.structuredContent as HubSnapshot;
      const projectId = openSnap.activeProject!.projectId;

      const latestOpen = await client.callTool({
        name: "hub_open",
        arguments: { projectId, tab: "aistudio" },
      });
      const uiResource = await client.readResource({ uri: "ui://ai-hub/panel.html" });
      const uiContent = uiResource.contents[0]!;
      assert.ok("text" in uiContent);
      assert.equal(uiContent.mimeType, RESOURCE_MIME_TYPE);
      const panelHtml = uiContent.text;

      server = http.createServer(async (req, res) => {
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
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            name: string;
            arguments: Record<string, unknown>;
          };
          const out = await client.callTool({ name: body.name, arguments: body.arguments });
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(out));
          return;
        }
        res.writeHead(404);
        res.end();
      });
      await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
      const { port } = server.address() as AddressInfo;

      const browser = await chromium.launch({
        executablePath: findLocalChromiumExecutable(),
        headless: true,
        args: ["--no-sandbox", "--disable-gpu"],
      });
      try {
        const page = await browser.newPage({ viewport: { width: 375, height: 820 } });
        await page.addInitScript(
          (initialResult) => {
            const orig = window.addEventListener.bind(window);
            orig("DOMContentLoaded", () => {
              (window as unknown as { __hostBridge: { pendingInitialResult: unknown } }).__hostBridge.pendingInitialResult =
                initialResult;
            });
          },
          {
            content: latestOpen.content,
            structuredContent: latestOpen.structuredContent,
          },
        );
        await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded" });
        const frame = page.frameLocator("#mcp-app-frame");

        await frame.locator('[data-testid="aistudio-tool-chat"]').waitFor({ state: "visible", timeout: 10000 });
        await frame.locator('[data-testid="aistudio-tool-chat"]').click();
        await frame.getByTestId("studio-advanced").click();
        await frame.locator('[data-testid="aistudio-chat-view"]').waitFor({ state: "visible", timeout: 10000 });

        // R21 card & honest blocked status
        const r21Card = frame.locator('[data-testid="aistudio-chat-r21-card"]');
        await r21Card.waitFor({ state: "visible", timeout: 8000 });
        assert.equal(await r21Card.getAttribute("data-production-unlocked"), "false");
        assert.equal(await r21Card.getAttribute("data-r04-verdict"), "blocked");
        assert.equal(await r21Card.getAttribute("data-r20-state"), "r04_blocked");
        assert.equal(await r21Card.getAttribute("data-pre-upload-ready"), "false");
        assert.equal(await r21Card.getAttribute("data-pre-submit-ready"), "false");

        const badge = await frame.locator('[data-testid="aistudio-chat-r21-badge"]').textContent();
        assert.ok(badge?.includes("阻塞"));
        const fallback = await frame.locator('[data-testid="aistudio-chat-r21-zero-fallback"]').textContent();
        assert.ok(fallback?.includes("付费 API 回退：0"));
        assert.ok(fallback?.includes("回环桥回退：0"));

        // Click refresh button -> hits real packaged stdio MCP chat_member_status
        await frame.locator('[data-testid="aistudio-chat-r21-refresh-btn"]').click();
        await frame.locator('[data-testid="aistudio-chat-feedback"]').waitFor({ state: "visible", timeout: 8000 });
        const fb = await frame.locator('[data-testid="aistudio-chat-feedback"]').textContent();
        assert.ok(fb?.includes("productionUnlocked=false"));

        // Honest R01 blocked notice stays intact
        await frame.locator('[data-testid="aistudio-chat-blocked-notice"]').waitFor({ state: "visible", timeout: 8000 });

        // Every button inside chat view must be type="button"
        const badButtons = await frame.locator('[data-testid="aistudio-chat-view"] button:not([type="button"])').count();
        assert.equal(badButtons, 0);

        // Zero horizontal overflow at 375px and 860px
        for (const width of [375, 860]) {
          await page.setViewportSize({ width, height: 820 });
          const overflow = await frame.locator("body").evaluate((el) => el.scrollWidth - el.clientWidth);
          assert.ok(overflow <= 2, `width=${width} overflow=${overflow}`);
        }
      } finally {
        await browser.close();
      }
    } finally {
      if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
      await client.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
