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
  throw new Error("未找到本机 Chrome / Edge 可执行文件。");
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
      upper.startsWith("AI_HUB_GFLOW_") ||
      upper.startsWith("AI_HUB_FLOW_")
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

function buildSimulatedHostHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <title>R05 Host Bridge</title>
  <style>
    html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; }
    #mcp-app-frame { width: 100%; height: 100%; border: 0; display: block; }
  </style>
</head>
<body>
  <iframe id="mcp-app-frame" src="/panel.html"></iframe>
  <script>
    window.__hostBridge = {
      pendingInitialResult: null,
      pushToolResult(result) {
        const frame = document.getElementById("mcp-app-frame");
        if (!frame || !frame.contentWindow) return;
        frame.contentWindow.postMessage({
          jsonrpc: "2.0",
          method: "ui/notifications/tool-result",
          params: result
        }, "*");
      }
    };
    window.addEventListener("message", async (event) => {
      const frame = document.getElementById("mcp-app-frame");
      if (!frame || event.source !== frame.contentWindow) return;
      const msg = event.data;
      if (!msg || msg.jsonrpc !== "2.0") return;
      if (msg.method === "ui/initialize") {
        frame.contentWindow.postMessage({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            protocolVersion: "2026-01-26",
            hostCapabilities: { serverTools: { listChanged: true } },
            hostInfo: { name: "antigravity-r05-test", version: "0.3.0" },
            hostContext: { theme: "dark" }
          }
        }, "*");
        return;
      }
      if (msg.method === "ui/notifications/initialized") {
        if (window.__hostBridge.pendingInitialResult) {
          window.__hostBridge.pushToolResult(window.__hostBridge.pendingInitialResult);
          window.__hostBridge.pendingInitialResult = null;
        }
        return;
      }
      if (msg.method === "tools/call" && typeof window.__callMcpTool === "function") {
        try {
          const result = await window.__callMcpTool(msg.params.name, msg.params.arguments || {});
          frame.contentWindow.postMessage({ jsonrpc: "2.0", id: msg.id, result }, "*");
        } catch (err) {
          frame.contentWindow.postMessage({
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32000, message: String(err) }
          }, "*");
        }
      }
    });
  </script>
</body>
</html>`;
}

describe("R05 (#53) Playwright 右栏面板：仅预估锁定横幅、once/standing 授权本人确认与撤销", () => {
  it("右栏完整展示 quoteOnly 锁定提示，并支持新建授权提案 -> 本人确认生效 -> 立即撤销", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r05-ui-"));
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r05-ui-cwd-"));
    let panelHtml = "";

    const server = http.createServer((req, res) => {
      if (req.url === "/panel.html") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(panelHtml);
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(buildSimulatedHostHtml());
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;

    const client = new Client({ name: "r05-ui-bridge", version: "0.3.0" }, { capabilities: {} });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, `--data-dir=${dataDir}`],
      cwd,
      env: buildIsolatedOfflineEnv(cwd),
      stderr: "pipe",
    });

    const browser = await chromium.launch({
      executablePath: findLocalChromiumExecutable(),
      headless: true,
    });

    try {
      await client.connect(transport);
      const resource = await client.readResource({ uri: "ui://ai-hub/panel.html" });
      panelHtml = String((resource.contents[0] as { text?: string }).text ?? "");
      assert.ok(panelHtml.includes("<!doctype html>") || panelHtml.includes("<html"));

      // 先在服务端生成一个 quoteOnly 计划
      await client.callTool({
        name: "hub_plan",
        arguments: {
          goal: "右栏测试仅预估计划",
          quoteOnly: true,
          awaitingSetup: true,
          steps: [
            {
              stepId: "s1",
              title: "Flow 生图预估",
              platform: "flow",
              action: "flow:generate_image",
              count: 2,
              creditPool: "daily_flow_credits",
              creditsPerItemUpperBound: 2,
              executionChannel: "simulated",
            },
          ],
        },
      });

      const initialResult = await client.callTool({
        name: "hub_open",
        arguments: { tab: "settings" },
      });

      const context = await browser.newContext({ viewport: { width: 420, height: 900 } });
      const page = await context.newPage();
      await page.exposeFunction("__callMcpTool", async (name: string, args: Record<string, unknown>) => {
        return client.callTool({ name, arguments: args });
      });
      await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded" });
      await page.evaluate((payload) => {
        const bridge = (window as unknown as { __hostBridge: { pushToolResult: (r: unknown) => void } }).__hostBridge;
        bridge.pushToolResult(payload);
      }, initialResult);

      const frame = page.frameLocator("#mcp-app-frame");
      await frame.getByTestId("authorization-grants-section").waitFor({ state: "visible", timeout: 10_000 });

      // 1. quoteOnly 锁定横幅可见
      const banner = frame.getByTestId("quote-only-banner");
      await banner.waitFor({ state: "visible", timeout: 5_000 });
      const bannerText = await banner.textContent();
      assert.ok(bannerText?.includes("仅预估保护已锁定"));
      assert.ok(bannerText?.includes("绝不会因准备完成而自动开始提交"));

      // 2. 打开新建授权表单并创建 standing 授权提案
      await frame.locator("#btn-toggle-grant-form").click();
      await frame.locator("#grant-mode-select").selectOption("standing");
      await frame.locator("#grant-account-alias").fill("acct-ui-demo");
      await frame.locator("#grant-max-uses").fill("3");
      await frame.locator("#grant-max-single").fill("2");
      await frame.locator("#grant-max-cumulative").fill("6");
      await frame.locator("#btn-submit-grant-proposal").click();

      // 3. 等待待确认授权卡片出现，并通过面板本人确认（经 hub_app_poll 补全 challengeToken）
      const pendingCard = frame.locator('[data-grant-status="pending_confirmation"]').first();
      await pendingCard.waitFor({ state: "visible", timeout: 10_000 });
      const modeText = await pendingCard.textContent();
      assert.ok(modeText?.includes("持续 (standing)"));

      const confirmBtn = pendingCard.getByRole("button", { name: "本人确认授权" });
      await confirmBtn.waitFor({ state: "visible", timeout: 10_000 });
      await page.waitForTimeout(300);
      await confirmBtn.click();

      // 4. 状态转为已生效，随后点击立即撤销
      const activeCard = frame.locator('[data-grant-status="active"]').first();
      await activeCard.waitFor({ state: "visible", timeout: 10_000 });
      await activeCard.getByRole("button", { name: "立即撤销" }).click();

      const revokedCard = frame.locator('[data-grant-status="revoked"]').first();
      await revokedCard.waitFor({ state: "visible", timeout: 10_000 });
      const boundaryNotice = await frame.getByTestId("grant-boundary-notice").textContent();
      assert.ok(boundaryNotice?.includes("grantsNewSpendAuth = 0"));
    } finally {
      await browser.close();
      await client.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });
});
