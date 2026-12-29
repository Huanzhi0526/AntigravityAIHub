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
import { COLAB_OFFICIAL_MANAGE_URL } from "../../src/lifecycle/index.js";
import { type HubSnapshot } from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const serverEntryPath = path.join(repoRoot, "build", "plugin", "bin", "ai-hub-server.mjs");

function findLocalChromiumExecutable(): string {
  const candidates = [
    process.env.AI_HUB_BROWSER_PATH,
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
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
  <title>Simulated Antigravity Host (T18 Lifecycle)</title>
  <style>
    html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; }
    #mcp-app-frame { width: 100%; height: 100%; border: 0; display: block; }
  </style>
</head>
<body>
  <iframe id="mcp-app-frame" src="/panel.html"></iframe>
  <script>
    window.__hostBridge = {
      toolCalls: [],
      openedLinks: [],
      pendingInitialResult: null
    };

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
        window.__hostBridge.openedLinks.push(msg.params?.url || "");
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

describe("T18 Panel Lifecycle & Capability Matrix UI Bridge (SEP-1865 + strict CSP + responsive)", () => {
  it("renders package version, verified-vs-NOT_RUN capability matrix, RELEASE_PENDING uninstall blocker, keyboard refresh, and zero horizontal overflow at 320/375/860px", async () => {
    const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-t18-ui-"));
    const dataDir = path.join(sandbox, "data");
    const workspaceDir = path.join(sandbox, "workspace");
    const emptyHome = path.join(sandbox, "home");
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(emptyHome, { recursive: true });

    // Seed project + RELEASE_PENDING instance before starting server
    const seedDb = new HubDatabase(dataDir);
    const proj = seedDb.upsertWorkspaceProject({
      workspacePath: workspaceDir,
      projectAlias: "生命周期UI项目",
    });
    registerRemoteResourceOwnership(seedDb, {
      resourceId: "res_ui_colab_pending",
      projectId: proj.projectId,
      platform: "colab",
      resourceType: "colab_runtime",
      remoteRef: "colab-ui-t4-session",
      sessionName: "aihub-ui-t4",
      hardware: "t4",
      ownership: "hub_owned",
      releaseState: "release_pending",
      officialVerifyUrl: COLAB_OFFICIAL_MANAGE_URL,
      note: "UI 面板卸载阻塞测试实例",
    });
    seedDb.close();

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, `--data-dir=${dataDir}`],
      cwd: sandbox,
      env: {
        SystemRoot: process.env.SystemRoot ?? "C:\\Windows",
        WINDIR: process.env.WINDIR ?? "C:\\Windows",
        ComSpec: process.env.ComSpec ?? "C:\\Windows\\System32\\cmd.exe",
        PATH: path.dirname(process.execPath),
        TEMP: os.tmpdir(),
        TMP: os.tmpdir(),
        USERPROFILE: emptyHome,
        HOME: emptyHome,
        LOCALAPPDATA: path.join(emptyHome, "AppData", "Local"),
        APPDATA: path.join(emptyHome, "AppData", "Roaming"),
        AI_HUB_FLOW_DISABLED: "true",
      },
      stderr: "pipe",
    });

    const client = new Client(
      { name: "T18UiBridgeClient", version: "1.0.0" },
      {
        capabilities: {
          extensions: {
            "io.modelcontextprotocol/ui": { mimeTypes: [RESOURCE_MIME_TYPE] },
            "com.google.antigravity/ui": { entrypoints: ["aux_pane"] },
          },
        } as Record<string, unknown>,
      },
    );

    const browser = await chromium.launch({
      executablePath: findLocalChromiumExecutable(),
      headless: true,
      args: ["--no-sandbox", "--disable-gpu"],
    });

    let httpServer: http.Server | null = null;
    try {
      await client.connect(transport);
      const resource = await client.readResource({ uri: "ui://ai-hub/panel.html" });
      const panelHtml = (resource.contents[0] as { text: string }).text;

      httpServer = http.createServer((req, res) => {
        if (req.url === "/panel.html") {
          res.writeHead(200, {
            "Content-Type": "text/html; charset=utf-8",
            "Content-Security-Policy":
              "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:;",
          });
          res.end(panelHtml);
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(buildSimulatedHostHtml());
      });

      await new Promise<void>((resolve) => httpServer!.listen(0, "127.0.0.1", () => resolve()));
      const port = (httpServer.address() as AddressInfo).port;

      const page = await browser.newPage({ viewport: { width: 860, height: 760 } });
      const consoleErrors: string[] = [];
      page.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
      });
      page.on("pageerror", (err) => consoleErrors.push(err.message));

      await page.exposeFunction(
        "__mcpCallTool",
        async (name: string, args: Record<string, unknown>) => {
          return await client.callTool({ name, arguments: args });
        },
      );

      const initialResult = await client.callTool({
        name: "hub_open",
        arguments: { projectId: proj.projectId, tab: "budget" },
      });
      const initialSnap = initialResult.structuredContent as unknown as HubSnapshot;
      assert.equal(initialSnap.lifecycle?.packageInfo.version, "0.2.0");
      assert.equal(initialSnap.lifecycle?.uninstallReadiness.blockingCode, "RELEASE_PENDING");

      await page.addInitScript((initRes) => {
        const origInterval = setInterval(() => {
          const w = window as unknown as {
            __hostBridge?: { pendingInitialResult: unknown };
          };
          if (w.__hostBridge) {
            w.__hostBridge.pendingInitialResult = initRes;
            clearInterval(origInterval);
          }
        }, 5);
      }, initialResult);

      await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded" });
      const frame = page.frameLocator("#mcp-app-frame");

      // Navigate to 设置 -> 维护 (capability matrix & lifecycle preflight live cleanly in Settings, NOT daily views!)
      await frame.locator('[data-action="settings-set-section"][data-section="maintenance"]').click();
      await frame.getByTestId("lifecycle-preflight-card").waitFor({ state: "visible", timeout: 10000 });
      const versionBadge = await frame.getByTestId("lifecycle-package-version").innerText();
      assert.ok(versionBadge.includes("v0.2.0"));
      assert.ok(versionBadge.includes("Schema v5") || versionBadge.includes("DB v5"));

      const uninstallBadge = await frame.getByTestId("lifecycle-uninstall-status").innerText();
      assert.ok(uninstallBadge.includes("RELEASE_PENDING"));

      const blockedBanner = await frame.getByTestId("lifecycle-uninstall-blocked-banner").innerText();
      assert.ok(blockedBanner.includes("RELEASE_PENDING"));

      // Verify all 4 capability matrix rows render inside Settings -> Maintenance
      for (const target of ["desktop_host", "colab", "flow", "aistudio"]) {
        const rowText = await frame.getByTestId(`capability-matrix-${target}`).innerText();
        assert.ok(rowText.length > 0, `Capability row ${target} must render`);
      }

      // Keyboard-only trigger of "刷新维护预检" button -> calls hub_diagnostics(action="lifecycle_preflight")
      const refreshBtn = frame.getByTestId("btn-lifecycle-preflight");
      await refreshBtn.focus();
      await page.keyboard.press("Enter");

      await page.waitForFunction(() => {
        const calls = (
          window as unknown as {
            __hostBridge?: { toolCalls: Array<{ name: string; action: string | null }> };
          }
        ).__hostBridge?.toolCalls;
        return Boolean(
          calls?.some((c) => c.name === "hub_diagnostics" && c.action === "lifecycle_preflight"),
        );
      });

      // Responsive zero-overflow check across 320px / 375px / 860px (and daily views must stay free of NOT_RUN!)
      for (const width of [320, 375, 860]) {
        await page.setViewportSize({ width, height: 760 });
        for (const tabSel of ["#tab-overview", "#tab-colab", "#tab-flow", "#tab-aistudio", "#btn-nav-tasks", "#btn-nav-settings"]) {
          await frame.locator(tabSel).click();
          await page.waitForTimeout(60);
          const metrics = await frame.locator("body").evaluate(() => ({
            overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
            text: document.body.innerText,
          }));
          assert.ok(
            metrics.overflow <= 1,
            `Expected zero horizontal overflow at ${width}px on ${tabSel}, got ${metrics.overflow}px`,
          );
          if (tabSel.startsWith("#tab-")) {
            assert.ok(!metrics.text.includes("NOT_RUN"), `Daily view ${tabSel} must not contain NOT_RUN`);
          }
        }
      }

      assert.equal(
        consoleErrors.length,
        0,
        `Expected zero console/CSP errors, got: ${consoleErrors.join(" | ")}`,
      );
    } finally {
      await browser.close();
      if (httpServer) {
        await new Promise<void>((resolve) => httpServer!.close(() => resolve()));
      }
      await client.close();
      await transport.close();
      fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
