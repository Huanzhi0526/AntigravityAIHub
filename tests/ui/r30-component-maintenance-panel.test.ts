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
import { registerRemoteResourceOwnership } from "../../src/diagnostics/schema.js";
import { GLOBAL_TOOLBOX_PROJECT_ID } from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";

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
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error("未在本机找到 Chrome 或 Edge 可执行文件。");
}

function buildSimulatedHostHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Simulated Antigravity Host (R30 Component Maintenance)</title>
  <style>
    html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; }
    #mcp-app-frame { width: 100%; height: 100%; border: 0; display: block; }
  </style>
</head>
<body>
  <iframe id="mcp-app-frame" src="/panel.html"></iframe>
  <script>
    window.__hostBridge = { pendingInitialResult: null, toolCalls: [] };
    window.addEventListener("message", async (event) => {
      const frame = document.getElementById("mcp-app-frame");
      if (!frame || !frame.contentWindow || event.source !== frame.contentWindow) return;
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
            hostContext: {
              theme: "light",
              platform: "web",
              displayMode: "inline",
              locale: "zh-CN",
              styles: {
                variables: {
                  "--color-background-primary": "#f6f8f7",
                  "--color-background-secondary": "#ffffff",
                  "--color-text-primary": "#1b2422"
                }
              }
            }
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
        window.__hostBridge.toolCalls.push(msg.params);
        try {
          const resp = await fetch("/api/call-tool", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(msg.params)
          });
          const payload = await resp.json();
          frame.contentWindow.postMessage({
            jsonrpc: "2.0",
            id: msg.id,
            result: payload
          }, "*");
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

describe("R30 (#78) 设置→维护 三平台组件维护右侧栏 UI 桥接测试", () => {
  it("渲染三平台组件条目、修复/换号/移除按钮、活动资源阻塞横幅并在 375px 下零横向溢出", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r30-ui-"));
    const dataDir = path.join(tmpRoot, "data");
    fs.mkdirSync(dataDir, { recursive: true });

    // Seed active RELEASE_PENDING runtime so the guard banner MUST appear & disable remove
    const seedDb = new HubDatabase(dataDir);
    seedDb.ensureGlobalToolboxProject();
    registerRemoteResourceOwnership(seedDb, {
      projectId: GLOBAL_TOOLBOX_PROJECT_ID,
      resourceId: "rt_ui_r30_01",
      jobId: "job_ui_r30_01",
      platform: "colab",
      remoteRef: "colab-sess-ui-01",
      sessionName: "sess-ui",
      hardware: "T4",
      ownership: "hub_owned",
      releaseState: "release_pending",
      officialVerifyUrl: "https://colab.research.google.com/",
    });
    seedDb.close();

    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (typeof v === "string") env[k] = v;
    }
    env.AI_HUB_DISABLE_REAL_CLI = "1";
    env.TMP = tmpRoot;
    env.TEMP = tmpRoot;

    const mcpClient = new Client({ name: "r30-ui-bridge", version: "0.3.0" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, `--data-dir=${dataDir}`],
      cwd: tmpRoot,
      env,
      stderr: "pipe",
    });

    await mcpClient.connect(transport);
    const resourceRes = await mcpClient.readResource({ uri: "ui://ai-hub/panel.html" });
    const panelResource = resourceRes.contents[0] as { text?: string; mimeType?: string };
    assert.equal(panelResource.mimeType, RESOURCE_MIME_TYPE);
    const panelHtml = panelResource.text ?? "";
    assert.ok(panelHtml.length > 1000);

    const openRes = await mcpClient.callTool({ name: "hub_open", arguments: {} });
    let closing = false;
    const httpServer = http.createServer(async (req, res) => {
      if (req.url === "/panel.html") {
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "content-security-policy":
            "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:;",
        });
        res.end(panelHtml);
        return;
      }
      if (req.url === "/api/call-tool" && req.method === "POST") {
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        if (closing) {
          res.writeHead(503, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ isError: true, content: [] }));
          return;
        }
        const params = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as {
          name: string;
          arguments?: Record<string, unknown>;
        };
        try {
          const out = await mcpClient.callTool({
            name: params.name,
            arguments: params.arguments ?? {},
          });
          res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(out));
        } catch {
          res.writeHead(503, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ isError: true, content: [] }));
        }
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(buildSimulatedHostHtml());
    });

    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const port = (httpServer.address() as AddressInfo).port;
    const browser = await chromium.launch({
      executablePath: findLocalChromiumExecutable(),
      headless: true,
    });

    try {
      const page = await browser.newPage({ viewport: { width: 375, height: 820 } });
      await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded" });
      await page.evaluate((initial) => {
        const w = window as unknown as {
          __hostBridge: { pendingInitialResult: unknown };
        };
        w.__hostBridge.pendingInitialResult = initial;
      }, openRes);

      const frame = page.frameLocator("#mcp-app-frame");
      await frame.locator("[data-tab='settings']").first().waitFor({ timeout: 10000 });
      await frame.locator("[data-tab='settings']").first().click();

      // Switch to Maintenance section
      await frame.locator("[data-action='settings-set-section'][data-section='maintenance']").click();
      await frame.locator("[data-testid='component-maintenance-card']").waitFor({ timeout: 10000 });

      // All 3 platform entries rendered
      await frame.locator("[data-testid='component-item-colab']").waitFor();
      await frame.locator("[data-testid='component-item-flow']").waitFor();
      await frame.locator("[data-testid='component-item-aistudio']").waitFor();

      // AI Studio R04 blocked notice visible
      await frame.locator("[data-testid='component-r04-blocked-aistudio']").waitFor();

      // Active resource guard banner visible and blocks remove buttons
      await frame.locator("[data-testid='component-guard-blocked-banner']").waitFor();
      const bannerText = await frame.locator("[data-testid='component-guard-blocked-banner']").innerText();
      assert.ok(bannerText.includes("RESOURCE_OR_SETTLEMENT_IN_USE"));

      for (const platform of ["colab", "flow", "aistudio"]) {
        assert.equal(
          await frame.locator(`[data-testid='btn-remove-component-${platform}']`).isDisabled(),
          true,
          `${platform} 在存在活动/未释放资源时移除按钮必须禁用`,
        );
      }

      // Click repair button on AI Studio -> invokes hub_app_component_maintenance
      await frame.locator("[data-testid='btn-repair-component-aistudio']").click();
      await frame.locator("[data-testid='component-maintenance-result']").waitFor({ timeout: 10000 });
      const resText = await frame.locator("[data-testid='component-maintenance-result']").innerText();
      assert.ok(resText.includes("R04"), `应诚实显示 R04 阻塞状态，实际：${resText}`);

      // 375px zero horizontal overflow inside iframe document
      const overflowInfo = await page
        .frames()
        .find((f) => f.url().includes("/panel.html"))!
        .evaluate(() => ({
          scrollWidth: document.documentElement.scrollWidth,
          clientWidth: document.documentElement.clientWidth,
        }));
      assert.ok(
        overflowInfo.scrollWidth <= overflowInfo.clientWidth + 1,
        `375px 宽下存在横向溢出：scrollWidth=${overflowInfo.scrollWidth}, clientWidth=${overflowInfo.clientWidth}`,
      );
    } finally {
      closing = true;
      await browser.close();
      httpServer.close();
      await mcpClient.close();
      try {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      } catch {
        // Ignore transient Windows WAL handle lock during cleanup
      }
    }
  });
});
