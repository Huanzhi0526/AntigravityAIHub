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
  <title>R23 Reasoning Bridge Host</title>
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
      if (msg.method === "tools/call") {
        try {
          const resp = await fetch("/__mcp/call-tool", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(msg.params),
          });
          const data = await resp.json();
          reply({ result: data });
        } catch (err) {
          reply({ error: { code: -32000, message: String(err) } });
        }
        return;
      }
    });
  </script>
</body>
</html>`;
}

describe("R23 (#71) reasoning & dedicated decision panel UI (375px SEP-1865 bridge)", () => {
  it("renders multi-option criteria, dedicated decision blocked warning, zero literal NOT_RUN leak, and fits 375px without overflow", async () => {
    const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), "aihub-r23-ui-"));
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, "--data-dir", path.join(isolatedHome, "data")],
      env: buildIsolatedOfflineEnv(isolatedHome),
      cwd: isolatedHome,
    });
    const mcpClient = new Client({ name: "r23-ui-test", version: "0.2.0" }, { capabilities: {} });
    let server: http.Server | null = null;
    let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;

    try {
      await mcpClient.connect(transport);

      const panelRes = await mcpClient.readResource({ uri: "ui://ai-hub/panel.html" });
      const firstContent = panelRes.contents[0] as { mimeType?: string; text?: string };
      assert.equal(firstContent.mimeType, RESOURCE_MIME_TYPE);
      const panelHtml = firstContent.text ?? "";

      const initRes = await mcpClient.callTool({
        name: "hub_open",
        arguments: { tab: "aistudio" },
      });
      const initSnapshot = initRes.structuredContent as HubSnapshot;

      server = http.createServer(async (req, res) => {
        if (req.url === "/panel.html") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(panelHtml);
          return;
        }
        if (req.url === "/__mcp/call-tool" && req.method === "POST") {
          const chunks: Buffer[] = [];
          for await (const c of req) chunks.push(c as Buffer);
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            name: string;
            arguments?: Record<string, unknown>;
          };
          const out = await mcpClient.callTool({
            name: body.name,
            arguments: body.arguments ?? {},
          });
          res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(out));
          return;
        }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(buildHostHtml());
      });

      await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
      const port = (server.address() as AddressInfo).port;

      browser = await chromium.launch({
        executablePath: findLocalChromiumExecutable(),
        headless: true,
        args: ["--no-sandbox", "--disable-gpu"],
      });
      const page = await browser.newPage({ viewport: { width: 375, height: 820 } });
      await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded" });
      await page.evaluate((snap) => {
        const w = window as unknown as {
          __hostBridge: { pendingInitialResult: unknown };
        };
        w.__hostBridge.pendingInitialResult = {
          content: [{ type: "text", text: "init" }],
          structuredContent: snap,
        };
      }, initSnapshot);

      const frame = page.frameLocator("#mcp-app-frame");
      await frame.locator('[data-testid="aistudio-tool-card-reasoning"], [data-tool-id="reasoning"]').first().click();
      await frame.getByTestId("studio-advanced").click();

      const view = frame.locator('[data-testid="aistudio-reasoning-view"]');
      await view.waitFor({ state: "visible", timeout: 10000 });

      // Dedicated decision blocked warning & anti-substitution notice visible
      const eligBanner = frame.locator('[data-testid="aistudio-decision-eligibility-banner"]');
      await eligBanner.waitFor({ state: "visible" });
      assert.equal(await eligBanner.getAttribute("data-eligibility-status"), "blocked");

      const noFallbackWarning = await frame
        .locator('[data-testid="aistudio-decision-no-fallback-warning"]')
        .innerText();
      assert.ok(noFallbackWarning.includes("严禁用普通 Gemini 对话模型"));

      // Daily UI reasoning view uses natural Chinese ("待人工核验") — ZERO literal "NOT_RUN" leak
      const viewText = await view.innerText();
      assert.ok(viewText.includes("待人工核验"));
      assert.equal(viewText.includes("NOT_RUN"), false);

      // Click eligibility check button -> receives blocked status from Hub MCP server
      await frame.locator('[data-testid="aistudio-reasoning-eligibility-btn"]').click();
      await frame.locator('[data-testid="aistudio-reasoning-error"]').waitFor({ state: "visible", timeout: 8000 });

      // Click multi-option compare button -> shows blocked card with actualModelId="未执行"
      await frame.locator('[data-testid="aistudio-reasoning-compare-member-btn"]').click();
      const memberCard = frame.locator('[data-testid="aistudio-reasoning-member-result"]');
      await memberCard.waitFor({ state: "visible", timeout: 8000 });
      assert.equal(await memberCard.getAttribute("data-member-status"), "blocked");
      const actualModelText = await frame.locator('[data-testid="aistudio-reasoning-actual-model"]').innerText();
      assert.ok(actualModelText.includes("未执行"));

      // 375px zero horizontal overflow check
      const overflow = await page.evaluate(() => {
        const ifr = document.getElementById("mcp-app-frame") as HTMLIFrameElement | null;
        const doc = ifr?.contentDocument;
        if (!doc) return { scrollWidth: 9999, clientWidth: 0 };
        return {
          scrollWidth: doc.documentElement.scrollWidth,
          clientWidth: doc.documentElement.clientWidth,
        };
      });
      assert.ok(
        overflow.scrollWidth <= overflow.clientWidth + 1,
        `375px 横向溢出：scrollWidth=${overflow.scrollWidth} > clientWidth=${overflow.clientWidth}`,
      );
    } finally {
      if (browser) await browser.close();
      if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
      await mcpClient.close();
      fs.rmSync(isolatedHome, { recursive: true, force: true });
    }
  });
});
