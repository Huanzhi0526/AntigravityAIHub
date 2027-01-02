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
  <title>R24 Speech Member Bridge Host</title>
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
            protocolVersion: "2025-11-21",
            hostInfo: { name: "AntigravityHostTest", version: "1.0.0" },
            hostCapabilities: { serverTools: {}, openLinks: {} },
            hostContext: { theme: "light", displayMode: "inline" },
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
        const res = await fetch("/call-tool", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(msg.params),
        });
        const data = await res.json();
        reply({ result: data });
        return;
      }
    });
  </script>
</body>
</html>`;
}

describe("R24 (#72) AI Studio speech member channel panel UI (SEP-1865 bridge)", () => {
  it("renders R04-blocked status, single/multi-speaker reading styles, NOT_RUN human badge, and zero overflow at 375px", async () => {
    const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r24-ui-"));
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, "--data-dir", path.join(isolatedHome, "data")],
      env: buildIsolatedOfflineEnv(isolatedHome),
    });
    const mcpClient = new Client({ name: "r24-ui-test", version: "0.3.0" });
    let httpServer: http.Server | null = null;
    let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;

    try {
      await mcpClient.connect(transport);
      const resource = await mcpClient.readResource({ uri: "ui://ai-hub/panel.html" });
      const content = resource.contents[0] as { mimeType?: string; text?: string };
      assert.equal(content.mimeType, RESOURCE_MIME_TYPE);
      const panelHtml = content.text ?? "";

      const openRes = await mcpClient.callTool({ name: "hub_open", arguments: {} });
      const openSnap = openRes.structuredContent as unknown as HubSnapshot;
      assert.equal(openSnap.aistudioSpeechMemberStatus?.memberGateState, "r04_blocked");

      httpServer = http.createServer(async (req, res) => {
        if (req.url === "/panel.html") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(panelHtml);
          return;
        }
        if (req.url === "/call-tool" && req.method === "POST") {
          const chunks: Buffer[] = [];
          for await (const ch of req) chunks.push(ch as Buffer);
          const payload = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as {
            name: string;
            arguments?: Record<string, unknown>;
          };
          const out = await mcpClient.callTool({
            name: payload.name,
            arguments: payload.arguments ?? {},
          });
          res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(out));
          return;
        }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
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
      await page.evaluate((initial) => {
        (window as unknown as { __hostBridge: { pendingInitialResult: unknown } }).__hostBridge.pendingInitialResult = initial;
      }, openRes);

      const frame = page.frameLocator("#mcp-app-frame");
      await frame.locator("#tab-aistudio").click();
      await frame.locator('[data-testid="aistudio-tool-speech"]').click();
      await frame.getByTestId("studio-advanced").click();

      // Verify R24 member-channel gate status card
      const memberCard = frame.locator('[data-testid="aistudio-speech-member-status"]');
      await memberCard.waitFor({ state: "visible", timeout: 10_000 });
      assert.equal(await memberCard.getAttribute("data-gate-state"), "r04_blocked");
      assert.equal(await memberCard.getAttribute("data-production-unlocked"), "false");

      // Verify distinct file validity vs untested human listening badges (daily UI uses natural Chinese, zero literal NOT_RUN)
      const fileBadge = frame.locator('[data-testid="aistudio-speech-file-validity-badge"]');
      const humanBadge = frame.locator('[data-testid="aistudio-speech-human-listening-badge"]');
      assert.match((await fileBadge.textContent()) ?? "", /文件有效性/);
      assert.match((await humanBadge.textContent()) ?? "", /人工试听：待人工实测/);
      assert.equal(await humanBadge.getAttribute("data-human-audit-status"), "untested");

      // Switch to multi-speaker and verify role readingStyle input & mode labels
      await frame.locator('[data-testid="aistudio-speech-mode-select"]').selectOption("multi_speaker");
      const modeText = (await frame.locator('[data-testid="aistudio-speech-mode-select"]').textContent()) ?? "";
      assert.match(modeText, /single_narrator/);
      assert.match(modeText, /multi_speaker/);

      await frame.locator('[data-testid="aistudio-speech-reading-style-0"]').fill("温和播客开场");
      await frame.locator('[data-testid="aistudio-speech-reading-style-1"]').fill("明快互动语气");
      await frame.locator('[data-testid="aistudio-speech-script-input"]').fill(
        "旁白：欢迎来到 AI Hub 配音工坊。\n小李：今天检验 R24 多角色语气绑定。",
      );
      await frame.locator('[data-testid="aistudio-speech-preview-btn"]').click();
      await frame.locator('[data-testid="aistudio-speech-preview-card"]').waitFor({ state: "visible" });
      const previewText = (await frame.locator('[data-testid="aistudio-speech-preview-card"]').textContent()) ?? "";
      assert.match(previewText, /台词顺序保留：是/);
      assert.match(previewText, /角色映射完整：是/);
      assert.match(previewText, /人工试听：待人工实测/);

      // Verify 375px narrow sidebar zero horizontal overflow
      const overflow = await frame.locator("html").evaluate((el) => ({
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
      }));
      assert.ok(
        overflow.scrollWidth <= overflow.clientWidth + 1,
        `Expected zero horizontal overflow at 375px, got scrollWidth=${overflow.scrollWidth} > clientWidth=${overflow.clientWidth}`,
      );
    } finally {
      if (browser) await browser.close();
      if (httpServer) await new Promise<void>((resolve) => httpServer!.close(() => resolve()));
      await mcpClient.close();
      fs.rmSync(isolatedHome, { recursive: true, force: true });
    }
  });
});
