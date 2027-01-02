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
  <title>R04 AI Studio Feasibility Bridge Host</title>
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

describe("R04 (#52) AI Studio feasibility panel UI", () => {
  it("renders blocked verdict, 7 NOT_RUN checks, 5 routes, zero fake member run button, and zero overflow at 375px", async () => {
    const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), "aihub-r04-ui-"));
    const dataDir = path.join(isolatedHome, "hub-data");
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, "--data-dir", dataDir],
      env: buildIsolatedOfflineEnv(isolatedHome),
    });
    const client = new Client({ name: "r04-ui-client", version: "0.3.0" });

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
          const payload = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as {
            name: string;
            arguments?: Record<string, unknown>;
          };
          const out = await client.callTool({
            name: payload.name,
            arguments: payload.arguments ?? {},
          });
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(out));
          return;
        }
        res.writeHead(404);
        res.end("Not Found");
      });

      await new Promise<void>((resolve) => httpServer!.listen(0, "127.0.0.1", resolve));
      const port = (httpServer.address() as AddressInfo).port;
      const baseUrl = `http://127.0.0.1:${port}`;

      browser = await chromium.launch({
        executablePath: findLocalChromiumExecutable(),
        headless: true,
      });
      const context = await browser.newContext({ viewport: { width: 375, height: 840 } });
      const page = await context.newPage();

      await page.addInitScript((init) => {
        const check = () => {
          const hb = (window as unknown as { __hostBridge?: { pendingInitialResult: unknown } })
            .__hostBridge;
          if (hb) {
            hb.pendingInitialResult = init;
          }
        };
        document.addEventListener("DOMContentLoaded", check);
      }, initialResult);

      await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
      const frame = page.frameLocator("#mcp-app-frame");

      await frame.getByTestId("studio-diagnostics").click();
      const card = frame.locator('[data-testid="aistudio-feasibility-card"]');
      await card.waitFor({ state: "visible", timeout: 10_000 });
      assert.equal(await card.getAttribute("data-verdict"), "blocked");
      assert.equal(await card.getAttribute("data-unlocked"), "false");
      assert.equal(await card.getAttribute("data-r20-gate"), "blocked");

      const verdictText = await frame.locator('[data-testid="aistudio-feasibility-verdict"]').innerText();
      assert.match(verdictText, /受阻/);

      // All 7 minimal checks explicitly display natural Chinese untested status in daily UI
      // (while machine-readable structuredContent preserves liveStatus === "NOT_RUN")
      const expectedCheckIds = [
        "identity",
        "billing_detection",
        "submit",
        "current_turn_readback",
        "stop",
        "reopen",
        "account_switch",
      ];
      for (const id of expectedCheckIds) {
        const row = frame.locator(`[data-testid="aistudio-feasibility-check-${id}"]`);
        await row.waitFor({ state: "visible" });
        assert.equal(await row.getAttribute("data-live-status"), "untested");
        const statusBadge = await frame
          .locator(`[data-testid="aistudio-feasibility-check-status-${id}"]`)
          .innerText();
        assert.match(statusBadge.trim(), /未测/);
      }

      // Expand routes panel & verify all 5 routes present
      await frame.locator('[data-patch-key="aistudio-feasibility-routes-panel"] > summary').click();
      await frame.locator('[data-testid="aistudio-feasibility-routes"]').waitFor({ state: "visible" });
      const routeCount = await frame.locator('[data-testid^="aistudio-feasibility-route-"]').count();
      assert.equal(routeCount, 5);

      // Zero fake member execution button inside feasibility card
      const fakeButtons = await card.locator("button").count();
      assert.equal(fakeButtons, 0);

      // Zero horizontal overflow at 375px
      const overflowInfo = await frame.locator("body").evaluate((el) => ({
        scrollWidth: el.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
      }));
      assert.ok(
        overflowInfo.scrollWidth <= overflowInfo.clientWidth + 1,
        `375px 视口出现横向溢出：scrollWidth=${overflowInfo.scrollWidth}, clientWidth=${overflowInfo.clientWidth}`,
      );
    } finally {
      if (browser) await browser.close().catch(() => {});
      if (httpServer) await new Promise<void>((r) => httpServer!.close(() => r()));
      await client.close().catch(() => {});
      fs.rmSync(isolatedHome, { recursive: true, force: true });
    }
  });
});
