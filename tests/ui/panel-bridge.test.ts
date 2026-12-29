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
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  ].filter((p): p is string => Boolean(p && p.trim().length > 0));

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    "未在本机找到 Chrome 或 Edge 可执行文件；可通过环境变量 AI_HUB_BROWSER_PATH 指定浏览器路径。",
  );
}

function buildSimulatedHostHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Simulated Antigravity MCP Apps Host</title>
  <style>
    html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; }
    #mcp-app-frame { width: 100%; height: 100%; border: 0; display: block; }
  </style>
</head>
<body>
  <iframe id="mcp-app-frame" src="/panel.html"></iframe>
  <script>
    window.__hostBridge = {
      initializedCount: 0,
      toolCalls: [],
      pendingInitialResult: null,
      hostTheme: "light",
      mountNewFrame(initialToolResult) {
        this.pendingInitialResult = initialToolResult || null;
        const old = document.getElementById("mcp-app-frame");
        if (old) old.remove();
        const frame = document.createElement("iframe");
        frame.id = "mcp-app-frame";
        frame.src = "/panel.html?reload=" + Date.now();
        document.body.appendChild(frame);
      },
      sendThemeChange(theme) {
        this.hostTheme = theme;
        const frame = document.getElementById("mcp-app-frame");
        if (!frame || !frame.contentWindow) return;
        frame.contentWindow.postMessage({
          jsonrpc: "2.0",
          method: "ui/notifications/host-context-changed",
          params: {
            theme,
            styles: {
              variables: theme === "dark"
                ? {
                    "--color-background-primary": "#121716",
                    "--color-background-secondary": "#1a2220",
                    "--color-text-primary": "#edf3f1"
                  }
                : {
                    "--color-background-primary": "#f6f8f7",
                    "--color-background-secondary": "#ffffff",
                    "--color-text-primary": "#1b2422"
                  }
            }
          }
        }, "*");
      }
    };

    window.addEventListener("message", async (event) => {
      const frame = document.getElementById("mcp-app-frame");
      if (!frame || event.source !== frame.contentWindow) return;
      const msg = event.data;
      if (!msg || msg.jsonrpc !== "2.0") return;

      if (msg.method === "ui/initialize") {
        const protocolVersion = msg.params?.protocolVersion || "2026-01-26";
        frame.contentWindow.postMessage({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            protocolVersion,
            hostInfo: { name: "AntigravityHostSim", version: "2.43.1" },
            hostCapabilities: {
              serverTools: {},
              openLinks: {}
            },
            hostContext: {
              theme: window.__hostBridge.hostTheme,
              platform: "web",
              displayMode: "inline",
              locale: "zh-CN",
              styles: {
                variables: {
                  "--color-background-primary": "#f6f8f7",
                  "--color-background-secondary": "#ffffff",
                  "--color-text-primary": "#1b2422",
                  "--color-border-primary": "#d7e0dc"
                }
              }
            }
          }
        }, "*");
        return;
      }

      if (msg.method === "ui/notifications/initialized") {
        window.__hostBridge.initializedCount += 1;
        if (window.__hostBridge.pendingInitialResult) {
          const initial = window.__hostBridge.pendingInitialResult;
          window.__hostBridge.pendingInitialResult = null;
          frame.contentWindow.postMessage({
            jsonrpc: "2.0",
            method: "ui/notifications/tool-input",
            params: { arguments: {} }
          }, "*");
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
          frame.contentWindow.postMessage({
            jsonrpc: "2.0",
            id: msg.id,
            result
          }, "*");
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

describe("Real Chromium + SEP-1865 MCP Apps postMessage bridge + live MCP Server", () => {
  it("verifies handshake, empty-args selection, keyboard navigation, close/reopen recovery, project switch isolation, and responsive zero-overflow", async () => {
    const browserExecutable = findLocalChromiumExecutable();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-ui-data-"));
    const isolatedCwd = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-ui-cwd-"));

    const client = new Client(
      { name: "antigravity-host-bridge-test", version: "2.43.1" },
      {
        capabilities: {
          extensions: {
            "io.modelcontextprotocol/ui": { mimeTypes: [RESOURCE_MIME_TYPE] },
            "com.google.antigravity/ui": { entrypoints: ["aux_pane"] },
          },
        } as Record<string, unknown>,
      },
    );

    const isolatedEnv: Record<string, string> = {};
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
      isolatedEnv[key] = value;
    }
    isolatedEnv.PATH = path.dirname(process.execPath);
    isolatedEnv.USERPROFILE = isolatedCwd;
    isolatedEnv.HOME = isolatedCwd;
    isolatedEnv.LOCALAPPDATA = isolatedCwd;
    isolatedEnv.APPDATA = isolatedCwd;

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, `--data-dir=${dataDir}`],
      cwd: isolatedCwd,
      env: isolatedEnv,
      stderr: "pipe",
    });

    await client.connect(transport);

    // Pre-register two projects on distinct agent sessions so manual {} launch requires explicit choice
    await client.callTool({
      name: "hub_open",
      arguments: {
        workspacePath: "D:\\MockProjects\\ProjectOne",
        projectAlias: "项目甲",
        sessionId: "seed-one",
      },
    });
    await client.callTool({
      name: "hub_open",
      arguments: {
        workspacePath: "D:\\MockProjects\\ProjectTwo",
        projectAlias: "项目乙",
        sessionId: "seed-two",
      },
    });

    // Fetch real panel HTML via MCP resources/read
    const resourceRes = await client.readResource({ uri: "ui://ai-hub/panel.html" });
    const panelContent = resourceRes.contents[0];
    assert.ok(panelContent && "text" in panelContent);
    const panelHtml = panelContent.text;

    // Call hub_open({}) exactly as the Antigravity "+" sidebar entrypoint does
    const initialOpenResult = await client.callTool({
      name: "hub_open",
      arguments: {},
    });
    const initialSnap = initialOpenResult.structuredContent as unknown as HubSnapshot;
    assert.equal(initialSnap.projectResolution, "resolved");
    assert.equal(initialSnap.scopeMode, "global");
    assert.equal(initialSnap.activeProject?.projectId, "proj_000000000000");

    // Local test server enforcing strict MCP Apps default CSP on /panel.html
    const server = http.createServer((req, res) => {
      const reqPath = (req.url ?? "/").split("?")[0];
      if (reqPath === "/panel.html") {
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy":
            "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:;",
        });
        res.end(panelHtml);
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(buildSimulatedHostHtml());
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const hostUrl = `http://127.0.0.1:${port}/`;

    const browser = await chromium.launch({
      executablePath: browserExecutable,
      headless: true,
    });

    try {
      const page = await browser.newPage({ viewport: { width: 375, height: 700 } });
      const consoleErrors: string[] = [];
      const pageErrors: string[] = [];
      page.on("console", (msg) => {
        if (msg.type() === "error") {
          consoleErrors.push(msg.text());
        }
      });
      page.on("pageerror", (err) => {
        pageErrors.push(err.message);
      });

      // Expose real MCP server tool call bridge into host window
      await page.exposeFunction(
        "__mcpCallTool",
        async (name: string, args: Record<string, unknown>) => {
          return await client.callTool({ name, arguments: args });
        },
      );

      // Inject initial tool result before iframe finishes handshake
      await page.addInitScript((initResult) => {
        window.addEventListener("DOMContentLoaded", () => {
          const bridge = (window as unknown as { __hostBridge?: { pendingInitialResult: unknown } })
            .__hostBridge;
          if (bridge) {
            bridge.pendingInitialResult = initResult;
          }
        });
      }, initialOpenResult);

      await page.goto(hostUrl, { waitUntil: "domcontentloaded" });

      const frame = page.frameLocator("#mcp-app-frame");

      // 1. Verify handshake completed and empty-args launch enters Global Toolbox without forced selector
      await frame.getByTestId("active-project-name").filter({ hasText: "全局工具箱" }).waitFor({
        state: "visible",
        timeout: 10000,
      });
      await frame.getByTestId("project-selector").waitFor({ state: "hidden", timeout: 10000 });

      const initCount = await page.evaluate(
        () => (window as unknown as { __hostBridge: { initializedCount: number } }).__hostBridge.initializedCount,
      );
      assert.equal(initCount, 1, "App must complete ui/initialize + ui/notifications/initialized handshake");

      // Open collapsible legacy project selector
      await frame.locator("#btn-switch-project").click();
      await frame.getByTestId("project-selector").waitFor({ state: "visible", timeout: 10000 });

      // 2. Select "项目甲" using keyboard (focus + Enter)
      const projectOneButton = frame.locator("button.project-option", { hasText: "项目甲" });
      await projectOneButton.focus();
      await page.keyboard.press("Enter");

      await frame.getByTestId("active-project-name").filter({ hasText: "项目甲" }).waitFor({
        timeout: 10000,
      });
      await frame.getByTestId("project-selector").waitFor({ state: "hidden", timeout: 10000 });

      // 3. Verify all three platform cards render with explicit unconfigured labels & "未知" metrics
      for (const platformId of ["colab", "flow", "aistudio"]) {
        const card = frame.getByTestId(`platform-card-${platformId}`);
        await card.waitFor({ state: "visible" });
        const cardText = (await card.textContent()) ?? "";
        assert.ok(cardText.includes("未连接"), `${platformId} card must display 未连接 text label`);
        assert.ok(cardText.includes("未知"), `${platformId} card must display 未知 metric`);
      }

      // 4. Keyboard ArrowRight tab switching: 总览 -> 任务 -> 预算
      const tabOverview = frame.locator("#tab-overview");
      await tabOverview.focus();
      await page.keyboard.press("ArrowRight");

      const tabTasks = frame.locator("#tab-tasks");
      assert.equal(await tabTasks.getAttribute("aria-selected"), "true");
      await frame.locator("#panel-tasks").waitFor({ state: "visible" });
      const eventsTextOne = (await frame.getByTestId("project-events").textContent()) ?? "";
      assert.ok(eventsTextOne.includes("项目甲"));
      assert.ok(!eventsTextOne.includes("项目乙"), "项目甲 events must never leak 项目乙");

      await page.keyboard.press("ArrowRight");
      const tabBudget = frame.locator("#tab-budget");
      assert.equal(await tabBudget.getAttribute("aria-selected"), "true");
      const budgetText = (await frame.locator("#panel-budget").textContent()) ?? "";
      assert.ok(budgetText.includes("额外付费已关闭"));
      assert.ok(budgetText.includes("未设定"));

      // 5. Verify dark theme switch via host-context-changed notification
      await page.evaluate(() => {
        (window as unknown as { __hostBridge: { sendThemeChange: (t: string) => void } })
          .__hostBridge.sendThemeChange("dark");
      });
      await page.waitForTimeout(100);
      const iframeHandle = await page.locator("#mcp-app-frame").elementHandle();
      const contentFrame = await iframeHandle?.contentFrame();
      assert.ok(contentFrame);
      assert.equal(
        await contentFrame.evaluate(() => document.documentElement.getAttribute("data-theme")),
        "dark",
      );

      // 6. Close and reopen side pane (destroy iframe & mount fresh iframe WITHOUT initial tool-result)
      // Verifies panel hydrates persisted project ("项目甲") and active tab ("预算") from server SQLite!
      await page.evaluate(() => {
        (window as unknown as { __hostBridge: { mountNewFrame: (r: unknown) => void } })
          .__hostBridge.mountNewFrame(null);
      });

      const reopenedFrame = page.frameLocator("#mcp-app-frame");
      await reopenedFrame.getByTestId("active-project-name").filter({ hasText: "项目甲" }).waitFor({
        timeout: 10000,
      });
      assert.equal(
        await reopenedFrame.locator("#tab-budget").getAttribute("aria-selected"),
        "true",
        "Reopened panel must recover persisted active tab from server",
      );

      // 7. Verify zero horizontal overflow across 320px, 375px, and 860px for all three tabs + project switcher
      for (const width of [320, 375, 860]) {
        await page.setViewportSize({ width, height: 700 });
        for (const tabId of ["overview", "tasks", "budget"] as const) {
          await reopenedFrame.locator(`#tab-${tabId}`).click();
          await reopenedFrame.locator(`#panel-${tabId}`).waitFor({ state: "visible" });
          const handle = await page.locator("#mcp-app-frame").elementHandle();
          const cf = await handle?.contentFrame();
          assert.ok(cf);
          const metrics = await cf.evaluate(() => ({
            scrollWidth: document.documentElement.scrollWidth,
            innerWidth: window.innerWidth,
          }));
          assert.ok(
            metrics.scrollWidth <= metrics.innerWidth,
            `Horizontal overflow detected at width=${width} tab=${tabId}: scrollWidth=${metrics.scrollWidth} > innerWidth=${metrics.innerWidth}`,
          );
        }
      }

      // 8. Switch project in UI to "项目乙" via keyboard and verify zero "项目甲" event leakage,
      // plus check narrow-screen (320px) zero overflow while project selector is open and verify new alias registration.
      await page.setViewportSize({ width: 320, height: 700 });
      await reopenedFrame.locator("#btn-switch-project").focus();
      await page.keyboard.press("Enter");
      await reopenedFrame.getByTestId("project-selector").waitFor({ state: "visible" });

      const selectorHandle = await page.locator("#mcp-app-frame").elementHandle();
      const selectorCf = await selectorHandle?.contentFrame();
      assert.ok(selectorCf);
      const selectorMetrics = await selectorCf.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      }));
      assert.ok(
        selectorMetrics.scrollWidth <= selectorMetrics.innerWidth,
        `Horizontal overflow detected at width=320 with project selector open: ${selectorMetrics.scrollWidth} > ${selectorMetrics.innerWidth}`,
      );

      const projectTwoBtn = reopenedFrame.locator("button.project-option", { hasText: "项目乙" });
      await projectTwoBtn.focus();
      await page.keyboard.press("Enter");

      await reopenedFrame.getByTestId("active-project-name").filter({ hasText: "项目乙" }).waitFor({
        timeout: 10000,
      });
      await reopenedFrame.locator("#tab-tasks").click();
      const eventsTextTwo = (await reopenedFrame.getByTestId("project-events").textContent()) ?? "";
      assert.ok(eventsTextTwo.includes("项目乙"));
      assert.ok(!eventsTextTwo.includes("项目甲"), "Switching to 项目乙 must not display 项目甲 events");

      // 9. Verify registering a new project alias via keyboard form submission & manual refresh
      await reopenedFrame.locator("#btn-switch-project").focus();
      await page.keyboard.press("Enter");
      const aliasInput = reopenedFrame.locator("#project-alias-input");
      await aliasInput.focus();
      await page.keyboard.type("项目丙");
      await page.keyboard.press("Enter");
      await reopenedFrame.getByTestId("active-project-name").filter({ hasText: "项目丙" }).waitFor({
        timeout: 10000,
      });

      await reopenedFrame.locator("#btn-refresh").focus();
      await page.keyboard.press("Enter");
      await reopenedFrame.locator("#live-region").filter({ hasText: "刷新" }).waitFor({
        timeout: 5000,
      });

      // Verify Tab key reaches primary header/tablist controls cleanly
      const focusableCount = await selectorCf.evaluate(() => {
        const els = Array.from(
          document.querySelectorAll<HTMLElement>(
            'button:not([disabled]):not([tabindex="-1"]), input:not([disabled])',
          ),
        );
        return els.length;
      });
      assert.ok(focusableCount >= 3, "Primary controls must be keyboard-reachable via Tab");

      assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join("; ")}`);
      assert.deepEqual(consoleErrors, [], `Unexpected console/CSP errors: ${consoleErrors.join("; ")}`);
    } finally {
      await browser.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await client.close();
      await transport.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.rmSync(isolatedCwd, { recursive: true, force: true });
    }
  });
});
