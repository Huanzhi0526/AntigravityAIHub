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
  throw new Error("未在本机找到 Chrome 或 Edge 可执行文件。");
}

function buildSimulatedHostHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Simulated Antigravity Host (V06)</title>
  <style>
    html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; }
    #mcp-app-frame { width: 100%; height: 100%; border: 0; display: block; }
  </style>
</head>
<body>
  <iframe id="mcp-app-frame" src="/panel.html"></iframe>
  <script>
    window.__hostBridge = { toolCalls: [], pendingInitialResult: null };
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
            protocolVersion: msg.params?.protocolVersion || "2026-01-26",
            hostInfo: { name: "AntigravityHostSim", version: "2.43.1" },
            hostCapabilities: { serverTools: {}, openLinks: {} },
            hostContext: { theme: "light", platform: "web", displayMode: "inline", locale: "zh-CN" }
          }
        }, "*");
        return;
      }
      if (msg.method === "ui/notifications/initialized") {
        if (window.__hostBridge.pendingInitialResult) {
          const initial = window.__hostBridge.pendingInitialResult;
          window.__hostBridge.pendingInitialResult = null;
          frame.contentWindow.postMessage({
            jsonrpc: "2.0",
            method: "ui/notifications/tool-result",
            params: initial
          }, "*");
        }
        return;
      }
      if (msg.method === "tools/call") {
        window.__hostBridge.toolCalls.push(msg.params?.name || "");
        try {
          const result = await window.__mcpCallTool(msg.params.name, msg.params.arguments || {});
          frame.contentWindow.postMessage({ jsonrpc: "2.0", id: msg.id, result }, "*");
        } catch (err) {
          frame.contentWindow.postMessage({
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32603, message: String(err && err.message || err) }
          }, "*");
        }
        return;
      }
      if (msg.method === "ping") {
        frame.contentWindow.postMessage({ jsonrpc: "2.0", id: msg.id, result: {} }, "*");
      }
    });
  </script>
</body>
</html>`;
}

describe("V06 (#26) Headless Chromium SEP-1865 UI: global budget editor, zero-spend quick preview, shortfall hints, and narrow-width overflow", () => {
  it("supports unconfigured quick preview, proposal metadata confirmation, shortfall hints, and zero overflow across 320/375/860px in Global Toolbox mode", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-v06-ui-data-"));
    const isolatedCwd = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-v06-ui-cwd-"));
    const browserExecutable = findLocalChromiumExecutable();

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath],
      cwd: isolatedCwd,
      env: {
        PATH: process.env.PATH ?? "",
        SYSTEMROOT: process.env.SYSTEMROOT ?? "",
        WINDIR: process.env.WINDIR ?? "",
        USERPROFILE: isolatedCwd,
        HOME: isolatedCwd,
        AI_HUB_DATA_DIR: dataDir,
        AI_HUB_DISABLE_REAL_CLI: "1",
        AI_HUB_TEST_CLOCK_ISO: "2026-12-29T10:00:00+08:00",
      },
      stderr: "pipe",
    });

    const client = new Client({ name: "V06UiTestHost", version: "0.2.0" });
    await client.connect(transport);

    const panelResource = await client.readResource({ uri: "ui://ai-hub/panel.html" });
    const panelContent = panelResource.contents[0] as { mimeType?: string; text?: string };
    assert.equal(panelContent.mimeType, RESOURCE_MIME_TYPE);
    const panelHtml = panelContent.text ?? "";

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
    const browser = await chromium.launch({ executablePath: browserExecutable, headless: true });

    try {
      // Open directly in Global Toolbox mode on Settings -> 预算 (NO project creation!)
      const initialOpen = await client.callTool({
        name: "hub_open",
        arguments: { tab: "settings" },
      });

      const page = await browser.newPage({ viewport: { width: 375, height: 820 } });
      const consoleErrors: string[] = [];
      const pageErrors: string[] = [];
      page.on("console", (m) => {
        if (m.type() === "error") consoleErrors.push(m.text());
      });
      page.on("pageerror", (e) => pageErrors.push(e.message));

      await page.exposeFunction("__mcpCallTool", async (name: string, args: Record<string, unknown>) => {
        return await client.callTool({ name, arguments: args });
      });
      await page.addInitScript((initRes) => {
        window.addEventListener("DOMContentLoaded", () => {
          const bridge = (window as unknown as { __hostBridge?: { pendingInitialResult: unknown } }).__hostBridge;
          if (bridge) bridge.pendingInitialResult = initRes;
        });
      }, initialOpen);

      await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded" });
      const frame = page.frameLocator("#mcp-app-frame");

      await frame.getByTestId("policy-scope-label").filter({ hasText: "全局工具箱" }).waitFor({ timeout: 10000 });

      // 1. Open quick zero-spend preview while NO budget is configured yet!
      await frame.getByTestId("btn-toggle-quick-preview").click();
      await frame.getByTestId("quick-preview-form").waitFor({ state: "visible" });
      await frame.getByTestId("btn-budget-quick-preview").click();

      await frame.getByTestId("plan-preview-section").filter({ hasText: "已拦截" }).waitFor({ timeout: 10000 });
      const uncfgPlanText = (await frame.getByTestId("plan-preview-section").textContent()) ?? "";
      assert.ok(uncfgPlanText.includes("上传 0 / 预留 0 / 提交 0"));
      assert.ok(uncfgPlanText.includes("减少用量"));
      assert.ok(uncfgPlanText.includes("调整上限"));

      // 2. Agent submits widening proposal -> panel shows scopeLabel, cycleKey, inFlightReservedSummary & diffs!
      await client.callTool({
        name: "hub_policy",
        arguments: {
          action: "propose",
          reason: "全局 Flow 积分 4 上限提案",
          changes: {
            accountAlias: "ui_shared_acct",
            allowedPlatforms: ["flow"],
            allowedActions: ["flow:generate_image"],
            flow: {
              allowedCreditPools: ["daily_flow_credits"],
              flowCredits: { accountCycleLimit: 4, safetyMargin: 0 },
              imageCount: { accountCycleLimit: 10 },
            },
          },
        },
      });
      await frame.locator("#btn-refresh").click();
      await frame.getByTestId("pending-proposals").waitFor({ state: "visible", timeout: 10000 });
      const metaText = (await frame.locator('[data-testid^="proposal-meta-"]').first().textContent()) ?? "";
      assert.ok(metaText.includes("全局工具箱"));
      assert.ok(metaText.includes("2026-12-29"));
      assert.ok(metaText.includes("当前无在途待结算预留"));

      await frame.locator('[data-action="confirm-proposal"]').first().click();
      await frame.getByTestId("pending-proposals").waitFor({ state: "hidden", timeout: 10000 });

      // 3. Verify per-unit row shows 可用 / 已用 / 待结算 / 安全余量 / 限制来源!
      const flowUnitText = (await frame.getByTestId("unit-budget-flow-flow_credits").textContent()) ?? "";
      assert.ok(flowUnitText.includes("可用"));
      assert.ok(flowUnitText.includes("已用"));
      assert.ok(flowUnitText.includes("待结算"));
      assert.ok(flowUnitText.includes("安全余量"));
      assert.ok(flowUnitText.includes("限制来源"));

      // 4. Preview 4 images × 2 credits = 8 credits (shortfall = 4 -> "还差 4 积分")!
      await frame.locator("#quick-preview-count").fill("4");
      await frame.locator("#quick-preview-upper").fill("2");
      await frame.getByTestId("btn-budget-quick-preview").click();
      await frame.getByTestId("plan-preview-section").filter({ hasText: "还差 4 积分" }).waitFor({ timeout: 10000 });

      // 5. Check zero horizontal overflow at 320px, 375px, 860px
      for (const width of [320, 375, 860]) {
        await page.setViewportSize({ width, height: 820 });
        const handle = await page.locator("#mcp-app-frame").elementHandle();
        const cf = await handle?.contentFrame();
        assert.ok(cf);
        const ov = await cf.evaluate(() => ({
          scrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
        }));
        assert.ok(ov.scrollWidth <= ov.innerWidth, `Horizontal overflow at ${width}px: ${ov.scrollWidth} > ${ov.innerWidth}`);
      }

      // 6. Click "减少用量" hint -> adjust to 2 images (4 credits) -> becomes "可派发"!
      await frame.locator('[data-action="hint-reduce-usage"]').first().click();
      await frame.locator("#quick-preview-count").fill("2");
      await frame.getByTestId("btn-budget-quick-preview").click();
      await frame.getByTestId("plan-preview-section").filter({ hasText: "可派发" }).waitFor({ timeout: 10000 });

      const calledTools = await page.evaluate(
        () => (window as unknown as { __hostBridge: { toolCalls: string[] } }).__hostBridge.toolCalls,
      );
      assert.ok(calledTools.includes("hub_plan"));
      assert.ok(calledTools.includes("hub_app_confirm_policy"));

      assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join("; ")}`);
      assert.deepEqual(consoleErrors, [], `Unexpected console errors: ${consoleErrors.join("; ")}`);
    } finally {
      await browser.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await client.close();
      await transport.close();
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      fs.rmSync(isolatedCwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});
