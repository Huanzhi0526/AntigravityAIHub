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
  <title>Simulated Antigravity Host (V25 Settings)</title>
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

      if (msg.method === "ui/open-link") {
        frame.contentWindow.postMessage({ jsonrpc: "2.0", id: msg.id, result: {} }, "*");
        return;
      }

      if (msg.method === "tools/call") {
        window.__hostBridge.toolCalls.push({
          name: msg.params?.name || "",
          action: msg.params?.arguments?.action || null
        });
        try {
          const result = await window.__mcpCallTool(msg.params.name, msg.params.arguments || {});
          if (frame.contentWindow) {
            frame.contentWindow.postMessage({ jsonrpc: "2.0", id: msg.id, result }, "*");
          }
        } catch (err) {
          if (frame.contentWindow) {
            frame.contentWindow.postMessage({
              jsonrpc: "2.0",
              id: msg.id,
              error: { code: -32000, message: String(err) }
            }, "*");
          }
        }
      }
    });
  </script>
</body>
</html>`;
}

describe("V25 (#45) — Headless Chromium Settings Diagnostics & Maintenance UI in Global Toolbox mode", () => {
  it("keeps daily tabs clean, centralizes diagnostics & maintenance in Settings, and clearly separates isolated vs NOT_RUN desktop verification", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-v25-ui-"));
    const dataDir = path.join(tempDir, "data");

    const seedDb = new HubDatabase(dataDir);
    registerRemoteResourceOwnership(seedDb, {
      resourceId: "rt_v25_ui_pending",
      projectId: GLOBAL_TOOLBOX_PROJECT_ID,
      jobId: null,
      platform: "colab",
      remoteRef: "colab-ui-pend",
      sessionName: "ui-pend-sess",
      hardware: "t4",
      ownership: "hub_owned",
      releaseState: "release_pending",
    });
    seedDb.close();

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, "--data-dir", dataDir],
      env: { ...process.env, PATH: "", USERPROFILE: tempDir, HOME: tempDir } as Record<
        string,
        string
      >,
      stderr: "pipe",
    });
    const mcpClient = new Client({ name: "v25-ui-host", version: "1.0.0" });
    await mcpClient.connect(transport);

    const panelRes = await mcpClient.readResource({ uri: "ui://ai-hub/panel.html" });
    const panelEntry = panelRes.contents[0] as { mimeType?: string; text?: string };
    assert.equal(panelEntry.mimeType, RESOURCE_MIME_TYPE);
    const panelHtml = panelEntry.text ?? "";

    const server = http.createServer((req, res) => {
      if (req.url === "/panel.html") {
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "content-security-policy":
            "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'self'",
        });
        res.end(panelHtml);
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(buildSimulatedHostHtml());
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;
    const browser = await chromium.launch({
      executablePath: findLocalChromiumExecutable(),
      headless: true,
    });

    try {
      const context = await browser.newContext({ viewport: { width: 375, height: 760 } });
      const page = await context.newPage();

      await page.exposeFunction(
        "__mcpCallTool",
        async (name: string, args: Record<string, unknown>) => {
          return await mcpClient.callTool({ name, arguments: args });
        },
      );

      const initialResult = await mcpClient.callTool({ name: "hub_open", arguments: {} });
      await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded" });
      await page.evaluate((payload) => {
        (window as unknown as { __hostBridge: { pendingInitialResult: unknown } }).__hostBridge.pendingInitialResult = payload;
      }, initialResult);

      const frame = page.frameLocator("#mcp-app-frame");
      await frame.locator("#panel-overview").waitFor({ state: "visible", timeout: 8000 });

      // 1. Audit all 4 daily views for ZERO engineering matrices / NOT_RUN walls
      for (const tab of ["overview", "colab", "flow", "aistudio"] as const) {
        if (tab !== "overview") {
          await frame.locator(`#tab-${tab}`).click();
          await frame.locator(`#panel-${tab}`).waitFor({ state: "visible", timeout: 5000 });
        }
        const text = await frame.locator(`#panel-${tab}`).innerText();
        assert.equal(text.includes("NOT_RUN"), false, `Tab ${tab} must NOT contain NOT_RUN`);
        assert.equal(text.includes("MIGRATION_LOCKDOWN"), false, `Tab ${tab} must NOT contain MIGRATION_LOCKDOWN`);
        assert.equal(text.includes("升级与卸载预检"), false, `Tab ${tab} must NOT contain upgrade/uninstall checklist`);
        assert.equal(text.includes("验收矩阵"), false, `Tab ${tab} must NOT contain acceptance matrix`);
      }

      // 2. Open Settings -> Diagnostics
      await frame.locator('[data-action="open-utility-view"][data-tab="settings"]').click();
      await frame.locator("#panel-settings").waitFor({ state: "visible", timeout: 5000 });
      await frame.locator('[data-action="settings-set-section"][data-section="diagnostics"]').click();
      await frame.locator('[data-testid="settings-diagnostics-section"]').waitFor({ state: "visible", timeout: 5000 });

      await frame.locator('[data-testid="dep-row-colab"]').waitFor({ state: "visible" });
      await frame.locator('[data-testid="dep-row-flow"]').waitFor({ state: "visible" });
      await frame.locator('[data-testid="dep-row-aistudio"]').waitFor({ state: "visible" });

      // Export redacted diagnostics in Global Toolbox mode
      await frame.locator("#btn-export-diagnostics").click();
      await frame.locator('[data-testid="diagnostics-export-result"]').waitFor({ state: "visible", timeout: 5000 });
      const diagResultText = await frame.locator('[data-testid="diagnostics-export-result"]').innerText();
      assert.ok(diagResultText.includes("0 凭据"));
      assert.ok(diagResultText.includes("0 提示词原文"));
      assert.ok(diagResultText.includes("0 敏感路径"));

      // Check zero horizontal overflow at 375x760 in Diagnostics
      const diagOverflow = await page.evaluate(() => {
        const f = document.getElementById("mcp-app-frame") as HTMLIFrameElement;
        const doc = f.contentDocument!;
        return doc.documentElement.scrollWidth > doc.documentElement.clientWidth + 1;
      });
      assert.equal(diagOverflow, false, "Settings Diagnostics must not overflow horizontally at 375px");

      // 3. Open Settings -> Maintenance
      await frame.locator('[data-action="settings-set-section"][data-section="maintenance"]').click();
      await frame.locator('[data-testid="settings-maintenance-section"]').waitFor({ state: "visible", timeout: 5000 });

      // Preview safe cleanup
      await frame.locator("#btn-budget-preview-cleanup").click();
      await frame.locator('[data-testid="cleanup-preview-panel"]').waitFor({ state: "visible", timeout: 5000 });
      assert.equal(
        await frame.locator('[data-testid="preview-protected-unreleased"]').innerText(),
        "1",
      );
      await frame.locator('[data-testid="preview-cleanable-events"]').waitFor({ state: "visible" });
      await frame.locator('[data-testid="preview-protected-active"]').waitFor({ state: "visible" });
      await frame.locator('[data-testid="cleanup-preview-preserved-files"]').waitFor({ state: "visible" });

      // Refresh lifecycle preflight & verify honest NOT_RUN vs isolated separation + RELEASE_PENDING banner
      await frame.locator("#btn-lifecycle-preflight").click();
      await frame.locator('[data-testid="lifecycle-preflight-card"]').waitFor({ state: "visible", timeout: 5000 });
      assert.ok(
        (await frame.locator('[data-testid="lifecycle-isolated-status"]').innerText()).includes("已验证"),
      );
      assert.equal(
        (await frame.locator('[data-testid="lifecycle-real-desktop-status"]').innerText()).trim(),
        "NOT_RUN",
      );
      assert.equal(
        (await frame.locator('[data-testid="lifecycle-real-spend-status"]').innerText()).trim(),
        "NOT_RUN",
      );
      await frame.locator('[data-testid="lifecycle-uninstall-blocked-banner"]').waitFor({ state: "visible" });
      await frame.locator('[data-testid="lifecycle-artifacts-guarantee"]').waitFor({ state: "visible" });
      await frame.locator('[data-testid="lifecycle-credentials-note"]').waitFor({ state: "visible" });

      // Check zero horizontal overflow at 375x760 in Maintenance
      const maintOverflow = await page.evaluate(() => {
        const f = document.getElementById("mcp-app-frame") as HTMLIFrameElement;
        const doc = f.contentDocument!;
        return doc.documentElement.scrollWidth > doc.documentElement.clientWidth + 1;
      });
      assert.equal(maintOverflow, false, "Settings Maintenance must not overflow horizontally at 375px");
    } finally {
      await browser.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await mcpClient.close();
      try {
        fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch {
        // Ignore transient Windows handle lock on temp dir after assertions pass
      }
    }
  });
});
