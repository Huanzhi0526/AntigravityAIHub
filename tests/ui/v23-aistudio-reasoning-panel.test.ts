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
  <title>V23 Reasoning Bridge Host</title>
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

describe("V23 (#43) reasoning & developer tools panel UI (375px SEP-1865 bridge)", () => {
  it("distinguishes general vs dedicated decision, strips incompatible params on switch, enforces security boundaries, and fits 375px without horizontal overflow", async () => {
    const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), "aihub-v23-ui-"));
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, "--data-dir", path.join(isolatedHome, "data")],
      env: buildIsolatedOfflineEnv(isolatedHome),
      cwd: isolatedHome,
    });
    const mcpClient = new Client({ name: "v23-ui-test", version: "0.2.0" }, { capabilities: {} });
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
      const { port } = server.address() as AddressInfo;

      browser = await chromium.launch({
        executablePath: findLocalChromiumExecutable(),
        headless: true,
      });
      const page = await browser.newPage({ viewport: { width: 375, height: 820 } });
      await page.addInitScript((snap) => {
        window.addEventListener("DOMContentLoaded", () => {
          const bridge = (window as unknown as { __hostBridge?: { pendingInitialResult: unknown } })
            .__hostBridge;
          if (bridge) {
            bridge.pendingInitialResult = {
              content: [{ type: "text", text: "init" }],
              structuredContent: snap,
            };
          }
        });
      }, initSnapshot);

      await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded" });
      const frame = page.frameLocator("#mcp-app-frame");

      // Open reasoning tool view
      await frame.getByTestId("aistudio-tool-reasoning").waitFor({ state: "visible" });
      await frame.getByTestId("aistudio-tool-reasoning").click();
      await frame.getByTestId("studio-advanced").click();
      await frame.getByTestId("aistudio-reasoning-view").waitFor({ state: "visible" });

      // Default is general_reasoning (gemini-2.5-pro)
      assert.equal(
        await frame.getByTestId("aistudio-reasoning-model-badge").getAttribute("data-model-category"),
        "general_reasoning",
      );
      assert.equal(
        await frame.getByTestId("aistudio-reasoning-tool-code_execution").count(),
        1,
      );

      // Switch to dedicated_decision (gemini-decision) -> strips incompatible params & tools
      await frame.getByTestId("aistudio-reasoning-model-select").selectOption("gemini-decision");
      await frame.getByTestId("aistudio-reasoning-stripped-notice").waitFor({ state: "visible" });
      assert.equal(
        await frame.getByTestId("aistudio-reasoning-model-badge").getAttribute("data-model-category"),
        "dedicated_decision",
      );
      assert.equal(
        await frame.getByTestId("aistudio-reasoning-model-badge").getAttribute("data-is-release-gate"),
        "false",
      );
      await frame.getByTestId("aistudio-reasoning-optional-example-badge").waitFor({ state: "visible" });
      await frame.getByTestId("aistudio-reasoning-matrix-mode").waitFor({ state: "visible" });
      assert.equal(await frame.getByTestId("aistudio-reasoning-tool-code_execution").count(), 0);
      assert.equal(await frame.getByTestId("aistudio-reasoning-thinking-budget").count(), 0);
      assert.equal(await frame.getByTestId("aistudio-reasoning-matrix-mode").count(), 1);

      // Unknown billing state redirects to web_handoff with 0 paid API fallback
      await frame.getByTestId("aistudio-reasoning-run-btn").click();
      await frame.getByTestId("aistudio-reasoning-result").waitFor({ state: "visible" });
      const unknownText = await frame.getByTestId("aistudio-reasoning-result").innerText();
      assert.match(unknownText, /转网页接手/);
      assert.match(unknownText, /付费 API 回退：0/);

      // Unauthorized tool call proposal -> hard rejected
      await frame.getByTestId("aistudio-reasoning-proposal").fill("shell_exec");
      await frame.getByTestId("aistudio-reasoning-run-btn").click();
      await frame.getByTestId("aistudio-reasoning-error-code").waitFor({ state: "visible" });
      assert.match(
        await frame.getByTestId("aistudio-reasoning-error-code").innerText(),
        /UNAUTHORIZED_TOOL_CALL/,
      );

      // Malformed structured JSON output -> downstream blocked + export disabled
      await frame.getByTestId("aistudio-reasoning-proposal").fill("");
      await frame.getByTestId("aistudio-reasoning-raw-output").fill("{not-valid-json");
      await frame.getByTestId("aistudio-reasoning-run-btn").click();
      assert.match(
        await frame.getByTestId("aistudio-reasoning-schema-status").innerText(),
        /失败/,
      );
      assert.equal(await frame.getByTestId("aistudio-reasoning-export-btn").isDisabled(), true);

      // Verify 375px zero horizontal overflow on reasoning view
      const overflowReasoning = await page
        .frame({ url: /panel\.html/ })!
        .evaluate(() => ({
          scrollWidth: document.documentElement.scrollWidth,
          clientWidth: document.documentElement.clientWidth,
        }));
      assert.ok(
        overflowReasoning.scrollWidth <= overflowReasoning.clientWidth + 1,
        `reasoning view horizontal overflow at 375px: ${JSON.stringify(overflowReasoning)}`,
      );

      // Verify tools view also renders cleanly at 375px
      await frame.locator("#btn-aistudio-back-catalog").click();
      await frame.getByTestId("aistudio-tool-tools").click();
      await frame.getByTestId("studio-advanced").click();
      await frame.getByTestId("aistudio-reasoning-view").waitFor({ state: "visible" });
      assert.match(await frame.locator("h2").first().innerText(), /开发与工具/);
      const overflowTools = await page
        .frame({ url: /panel\.html/ })!
        .evaluate(() => ({
          scrollWidth: document.documentElement.scrollWidth,
          clientWidth: document.documentElement.clientWidth,
        }));
      assert.ok(
        overflowTools.scrollWidth <= overflowTools.clientWidth + 1,
        `tools view horizontal overflow at 375px: ${JSON.stringify(overflowTools)}`,
      );
    } finally {
      if (browser) await browser.close();
      if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
      await mcpClient.close();
      fs.rmSync(isolatedHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
