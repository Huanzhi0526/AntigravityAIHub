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
  <title>R29 AI Studio Live/Build/Agents Bridge Host</title>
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

describe("R29 (#77) AI Studio Live, Build & Agents panel UI", () => {
  it("renders 3 independent cards, anti-inference & lock notices, zero literal NOT_RUN, and 375px zero overflow", async () => {
    const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), "aihub-r29-ui-"));
    const dataDir = path.join(isolatedHome, "hub-data");
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, "--data-dir", dataDir],
      env: buildIsolatedOfflineEnv(isolatedHome),
    });
    const client = new Client({ name: "r29-ui-client", version: "0.3.0" });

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
      const { port } = httpServer.address() as AddressInfo;

      browser = await chromium.launch({
        executablePath: findLocalChromiumExecutable(),
        headless: true,
        args: ["--no-sandbox", "--disable-gpu"],
      });
      const page = await browser.newPage({ viewport: { width: 375, height: 840 } });
      await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded" });

      const frame = page.frameLocator("#mcp-app-frame");
      await frame.locator("#tab-aistudio").waitFor({ timeout: 10000 });
      await frame.locator("#tab-aistudio").click();

      const expCard = frame.locator('[data-testid="aistudio-tool-experiments"]');
      await expCard.waitFor({ timeout: 10000 });
      await expCard.click();
      await frame.getByTestId("studio-advanced").click();

      const section = frame.locator('[data-testid="aistudio-r29-member-section"]');
      await section.waitFor({ timeout: 10000 });

      // 3 independent subitem cards rendered & locked
      for (const id of ["live", "build", "agents"]) {
        const card = frame.locator(`[data-testid="r29-subitem-card-${id}"]`);
        await card.waitFor({ timeout: 10000 });
        assert.equal(await card.getAttribute("data-status"), "blocked");
        assert.equal(await card.getAttribute("data-inferred-from-chat-forbidden"), "true");
        assert.equal(await card.getAttribute("data-auto-publish-blocked"), "true");
        assert.equal(await card.getAttribute("data-auto-deploy-blocked"), "true");
        assert.equal(await card.getAttribute("data-extra-service-provisioned"), "false");
        const evText = await frame.locator(`[data-testid="r29-subitem-evidence-${id}"]`).innerText();
        assert.ok(evText.includes("会员资格：缺失"));
        assert.ok(evText.includes("权限状态：缺失"));
        assert.ok(evText.includes("独立用量：缺失"));
        assert.ok(evText.includes("真实回执：缺失"));
      }

      // Click refresh button to verify real panel -> hub_app_aistudio_experiments_r29 roundtrip
      await frame.locator('[data-testid="r29-refresh-btn"]').click();
      await frame.locator('[data-testid="aistudio-exp-feedback"]').waitFor({ timeout: 10000 });
      const feedback = await frame.locator('[data-testid="aistudio-exp-feedback"]').innerText();
      assert.ok(feedback.includes("禁止由普通对话推断可用性"));

      // Daily UI visible text MUST NOT leak literal NOT_RUN
      const sectionVisibleText = await section.innerText();
      assert.equal(sectionVisibleText.includes("NOT_RUN"), false);
      assert.ok(sectionVisibleText.includes("暂未完成真实在线核验"));

      // 375px zero horizontal overflow check
      const overflow = await frame.locator("body").evaluate((el) => {
        return el.scrollWidth - el.clientWidth;
      });
      assert.ok(overflow <= 1, `Expected 0 horizontal overflow at 375px, got ${overflow}px`);
    } finally {
      if (browser) await browser.close();
      if (httpServer) httpServer.close();
      await client.close();
      fs.rmSync(isolatedHome, { recursive: true, force: true });
    }
  });
});
