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
import type { HubSnapshot } from "../../src/shared/index.js";

interface SimulatedHostBridge {
  pendingInitialResult: unknown;
  sendThemeChange(theme: "light" | "dark"): void;
  mountNewFrame(initialToolResult: unknown): void;
  pushToolResult(result: unknown): void;
}

declare global {
  interface Window {
    __hostBridge?: SimulatedHostBridge;
  }
}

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
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>V03 Simulated Host</title>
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
      hostTheme: "light",
      pendingInitialResult: null,
      interceptPoll: null,
      pushToolResult(result) {
        const frame = document.getElementById("mcp-app-frame");
        if (!frame || !frame.contentWindow) return;
        frame.contentWindow.postMessage({
          jsonrpc: "2.0",
          method: "ui/notifications/tool-result",
          params: result
        }, "*");
      },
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
            safeAreaInsets: { top: 4, right: 0, bottom: 6, left: 0 },
            styles: {
              variables: theme === "dark"
                ? {
                    "--color-background-primary": "#181818",
                    "--color-background-secondary": "#232323",
                    "--color-text-primary": "#efefef",
                    "--color-text-secondary": "#b8b8b8"
                  }
                : {
                    "--color-background-primary": "#ffffff",
                    "--color-background-secondary": "#ffffff",
                    "--color-text-primary": "#212121",
                    "--color-text-secondary": "#595959"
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
        frame.contentWindow.postMessage({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            protocolVersion: msg.params?.protocolVersion || "2026-01-26",
            hostInfo: { name: "AntigravitySim", version: "2.43.1" },
            hostCapabilities: { serverTools: {}, openLinks: {} },
            hostContext: {
              theme: window.__hostBridge.hostTheme,
              safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 0 },
              styles: {
                variables: {
                  "--color-background-primary": "#ffffff",
                  "--color-background-secondary": "#ffffff",
                  "--color-text-primary": "#212121",
                  "--color-text-secondary": "#595959",
                  "--color-border-primary": "#e7e7e6"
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
            method: "ui/notifications/tool-result",
            params: initial
          }, "*");
        }
        return;
      }

      if (msg.method === "tools/call") {
        try {
          if (msg.params?.name === "hub_app_poll" && typeof window.__hostBridge.interceptPoll === "function") {
            const custom = await window.__hostBridge.interceptPoll(msg.params.arguments || {});
            if (custom) {
              frame.contentWindow.postMessage({ jsonrpc: "2.0", id: msg.id, result: custom }, "*");
              return;
            }
          }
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

describe("V03 (#23) native 4-tab sidebar UI, geometry, IME/focus/scroll stability & fault isolation", () => {
  it("verifies zero text_only false-positive, nav<=125px & 3 platforms above fold at 375x760, 320-1000px & 125%/150% zoom, light/dark themes, keyboard nav, IME/selection/scroll polling stability, and single-platform fault isolation", async () => {
    const browserExecutable = findLocalChromiumExecutable();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-v03-ui-"));
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-v03-uicwd-"));

    // Intentionally connect WITHOUT UI extensions in handshake to reproduce the 0.1.0 bug condition!
    const client = new Client({ name: "no-ext-host", version: "0.2.0" }, { capabilities: {} });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, `--data-dir=${dataDir}`],
      cwd,
      env: buildIsolatedOfflineEnv(cwd),
      stderr: "pipe",
    });
    await client.connect(transport);

    const resourceRes = await client.readResource({ uri: "ui://ai-hub/panel.html" });
    const panelContent = resourceRes.contents[0];
    assert.ok(panelContent && "text" in panelContent);
    const panelHtml = panelContent.text;

    const initialOpen = await client.callTool({ name: "hub_open", arguments: {} });
    const initialSnap = initialOpen.structuredContent as unknown as HubSnapshot;
    assert.equal(initialSnap.host.uiRenderMode, "text_only");

    const httpServer = http.createServer((req, res) => {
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
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const port = (httpServer.address() as AddressInfo).port;

    const browser = await chromium.launch({
      executablePath: browserExecutable,
      headless: true,
    });

    try {
      const page = await browser.newPage({ viewport: { width: 375, height: 760 } });
      const consoleErrors: string[] = [];
      const pageErrors: string[] = [];
      page.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
      });
      page.on("pageerror", (err) => pageErrors.push(err.message));

      await page.exposeFunction(
        "__mcpCallTool",
        async (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args }),
      );

      await page.addInitScript((initResult) => {
        window.addEventListener("DOMContentLoaded", () => {
          if (window.__hostBridge) {
            window.__hostBridge.pendingInitialResult = initResult;
          }
        });
      }, initialOpen);

      await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded" });
      const frame = page.frameLocator("#mcp-app-frame");

      // 1. Wait for Overview & verify NO false-positive text_only banner, nav bottom <= 125px, 3 platforms visible above fold
      await frame.getByTestId("overview-platform-colab").waitFor({ state: "visible", timeout: 10000 });
      await page.waitForTimeout(250);

      const getContentFrame = async () => {
        const handle = await page.locator("#mcp-app-frame").elementHandle();
        const cf = await handle?.contentFrame();
        assert.ok(cf);
        return cf;
      };

      const cf = await getContentFrame();
      const overviewChecks = await cf.evaluate(() => {
        const bodyText = document.body.innerText;
        const navRect = document.querySelector("nav.hub-nav")!.getBoundingClientRect();
        const colabRect = document.querySelector('[data-testid="overview-platform-colab"]')!.getBoundingClientRect();
        const flowRect = document.querySelector('[data-testid="overview-platform-flow"]')!.getBoundingClientRect();
        const aiRect = document.querySelector('[data-testid="overview-platform-aistudio"]')!.getBoundingClientRect();
        return {
          bodyText,
          navBottom: navRect.bottom,
          colabBottom: colabRect.bottom,
          flowBottom: flowRect.bottom,
          aiBottom: aiRect.bottom,
          viewportHeight: window.innerHeight,
        };
      });

      assert.ok(!overviewChecks.bodyText.includes("text_only"), "Live panel must NOT show text_only");
      assert.ok(!overviewChecks.bodyText.includes("仅返回文字"), "Live panel must NOT warn 仅返回文字");
      assert.ok(!overviewChecks.bodyText.includes("NOT_RUN"), "Daily overview must NOT contain NOT_RUN");
      assert.ok(
        overviewChecks.navBottom <= 125,
        `Nav bottom must be <= 125px at 375x760, got ${overviewChecks.navBottom}`,
      );
      assert.ok(overviewChecks.colabBottom <= overviewChecks.viewportHeight, "Colab must be above the fold");
      assert.ok(overviewChecks.flowBottom <= overviewChecks.viewportHeight, "Flow must be above the fold");
      assert.ok(overviewChecks.aiBottom <= overviewChecks.viewportHeight, "AI Studio must be above the fold");

      // Server now sees panelBridge.liveConnected === true even though handshake had no UI extensions
      const statusRes = await client.callTool({ name: "hub_status", arguments: {} });
      const serverSnap = statusRes.structuredContent as unknown as HubSnapshot;
      assert.equal(serverSnap.panelBridge?.liveConnected, true);
      assert.equal(serverSnap.panelBridge?.effectiveMode, "interactive_panel");

      // 2. Layout & zero horizontal overflow across 320, 375, 420, 860, 1000 px, light/dark, and 125% & 150% zoom
      for (const theme of ["light", "dark"] as const) {
        await page.evaluate((t) => window.__hostBridge!.sendThemeChange(t), theme);
        await page.waitForTimeout(80);
        const appliedTheme = await cf.evaluate(() => document.documentElement.getAttribute("data-theme"));
        assert.equal(appliedTheme, theme);

        // Verify safe-area inset applied when theme change carried insets
        if (theme === "dark") {
          const safeTop = await cf.evaluate(() =>
            getComputedStyle(document.documentElement).getPropertyValue("--safe-top").trim(),
          );
          assert.equal(safeTop, "4px");
        }

        for (const width of [320, 375, 420, 860, 1000]) {
          await page.setViewportSize({ width, height: 760 });
          for (const tab of ["overview", "colab", "flow", "aistudio"] as const) {
            await frame.locator(`#tab-${tab}`).click();
            await frame.locator(`#panel-${tab}`).waitFor({ state: "visible" });
            const metrics = await cf.evaluate(() => ({
              scrollWidth: document.documentElement.scrollWidth,
              clientWidth: document.documentElement.clientWidth,
              text: document.body.innerText,
            }));
            assert.ok(
              metrics.scrollWidth <= metrics.clientWidth + 1,
              `Overflow at theme=${theme} width=${width} tab=${tab}: ${metrics.scrollWidth} > ${metrics.clientWidth}`,
            );
            assert.ok(!metrics.text.includes("NOT_RUN"), `Daily tab ${tab} must not contain NOT_RUN`);
            assert.ok(!metrics.text.includes("aux_pane_capable"), `Daily tab ${tab} must not leak aux_pane_capable`);
          }
        }
      }

      // Check 125% and 150% zoom at 375px width
      await page.setViewportSize({ width: 375, height: 760 });
      for (const zoomFactor of [1.25, 1.5]) {
        await cf.evaluate((z) => {
          document.body.style.zoom = String(z);
        }, zoomFactor);
        for (const tab of ["overview", "colab", "flow", "aistudio"] as const) {
          await frame.locator(`#tab-${tab}`).click();
          const metrics = await cf.evaluate(() => ({
            scrollWidth: document.documentElement.scrollWidth,
            clientWidth: document.documentElement.clientWidth,
          }));
          assert.ok(
            metrics.scrollWidth <= metrics.clientWidth + 1,
            `Overflow at zoom=${zoomFactor} tab=${tab}: ${metrics.scrollWidth} > ${metrics.clientWidth}`,
          );
        }
      }
      await cf.evaluate(() => {
        document.body.style.zoom = "";
      });

      // 3. Keyboard navigation: ArrowRight/ArrowLeft/Home/End across 4 main tabs + Escape from secondary views
      await frame.locator("#tab-overview").click();
      await frame.locator("#tab-overview").focus();
      await page.keyboard.press("ArrowRight");
      assert.equal(await frame.locator("#tab-colab").getAttribute("aria-selected"), "true");
      await page.keyboard.press("ArrowRight");
      assert.equal(await frame.locator("#tab-flow").getAttribute("aria-selected"), "true");
      await page.keyboard.press("End");
      assert.equal(await frame.locator("#tab-aistudio").getAttribute("aria-selected"), "true");
      await page.keyboard.press("Home");
      assert.equal(await frame.locator("#tab-overview").getAttribute("aria-selected"), "true");

      // Open 任务中心 via keyboard, Escape back to overview
      await frame.locator("#btn-nav-tasks").focus();
      await page.keyboard.press("Enter");
      await frame.getByTestId("panel-tasks").waitFor({ state: "visible" });
      await page.keyboard.press("Escape");
      await frame.locator("#panel-overview").waitFor({ state: "visible" });
      assert.equal(await frame.locator("#tab-overview").getAttribute("aria-selected"), "true");

      // Open 设置 via keyboard, verify host bridge diagnostics live cleanly inside 设置 -> 诊断
      await frame.locator("#btn-nav-settings").focus();
      await page.keyboard.press("Enter");
      await frame.getByTestId("panel-settings").waitFor({ state: "visible" });
      await frame.locator('[data-action="settings-set-section"][data-section="diagnostics"]').click();
      const diagText = (await frame.getByTestId("settings-diagnostics-section").textContent()) ?? "";
      assert.ok(diagText.includes("interactive_panel"));
      await page.keyboard.press("Escape");
      await frame.locator("#panel-overview").waitFor({ state: "visible" });

      // 4. Close & reopen iframe -> restores persisted active tab from server ("flow")
      await frame.locator("#tab-flow").click();
      await frame.locator("#panel-flow").waitFor({ state: "visible" });
      await page.waitForTimeout(150);
      await page.evaluate(() => window.__hostBridge!.mountNewFrame(null));
      const reopened = page.frameLocator("#mcp-app-frame");
      await reopened.locator("#panel-flow").waitFor({ state: "visible", timeout: 10000 });
      assert.equal(await reopened.locator("#tab-flow").getAttribute("aria-selected"), "true");

      // 5. IME composition, typing, selection, scrollTop, and focus stability during background polling
      const rcf = await getContentFrame();
      await rcf.evaluate(() => {
        const view = document.querySelector(".view");
        if (view) view.scrollTop = 80;
        const ta = document.querySelector("#flow-prompt-input") as HTMLTextAreaElement;
        ta.focus();
        ta.value = "日落湖畔露营";
        ta.dispatchEvent(new Event("input", { bubbles: true }));
        ta.setSelectionRange(2, 5);
        ta.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "sh" }));
      });

      const scrollBefore = await rcf.evaluate(() => document.querySelector(".view")?.scrollTop ?? 0);

      // Fetch latest live server snapshot so synthetic version offsets (+10 / +5 / +20) are strictly above current stateVersion!
      const latestStatusRes = await client.callTool({ name: "hub_status", arguments: {} });
      const latestSnap = latestStatusRes.structuredContent as unknown as HubSnapshot;

      // Push a newer snapshot (latest + 10) while IME composition is active
      const newerSnap: HubSnapshot = {
        ...latestSnap,
        stateVersion: latestSnap.stateVersion + 10,
        warnings: [],
      };
      await page.evaluate(
        (snap) => window.__hostBridge!.pushToolResult({ content: [], structuredContent: snap }),
        newerSnap,
      );
      await page.waitForTimeout(100);

      // End IME composition and verify text, selection, focus, scroll all survive intact!
      const afterIme = await rcf.evaluate(() => {
        const ta = document.querySelector("#flow-prompt-input") as HTMLTextAreaElement;
        ta.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "山水" }));
        return {
          value: ta.value,
          selStart: ta.selectionStart,
          selEnd: ta.selectionEnd,
          isFocused: document.activeElement === ta,
          scrollTop: document.querySelector(".view")?.scrollTop ?? 0,
        };
      });
      assert.equal(afterIme.value, "日落湖畔露营");
      assert.equal(afterIme.selStart, 2);
      assert.equal(afterIme.selEnd, 5);
      assert.equal(afterIme.isFocused, true);
      assert.equal(afterIme.scrollTop, scrollBefore);

      // Push a stale out-of-order snapshot (latest + 5 < latest + 10) and verify UI does NOT regress
      const staleSnap: HubSnapshot = {
        ...latestSnap,
        stateVersion: latestSnap.stateVersion + 5,
        platforms: serverSnap.platforms.map((p) =>
          p.id === "flow"
            ? {
                ...p,
                connectionStatus: "disconnected",
                connectionStatusLabel: "已断开",
                error: {
                  code: "ADAPTER_UNAVAILABLE",
                  message: "STALE_SHOULD_BE_DROPPED",
                  retryable: true,
                  possibleCharge: false,
                  nextAction: "忽略",
                },
              }
            : p,
        ),
      };
      await page.evaluate(
        (snap) => window.__hostBridge!.pushToolResult({ content: [], structuredContent: snap }),
        staleSnap,
      );
      await page.waitForTimeout(100);
      const afterStaleText = await rcf.evaluate(() => document.body.innerText);
      assert.ok(!afterStaleText.includes("STALE_SHOULD_BE_DROPPED"), "Stale snapshot must be dropped");

      // 6. Single platform fault isolation in live browser
      const faultSnap: HubSnapshot = {
        ...latestSnap,
        session: { ...latestSnap.session, activeTab: "flow" },
        stateVersion: latestSnap.stateVersion + 20,
        platforms: serverSnap.platforms.map((p) =>
          p.id === "flow"
            ? {
                ...p,
                connectionStatus: "disconnected",
                connectionStatusLabel: "已断开",
                error: {
                  code: "ADAPTER_UNAVAILABLE",
                  message: "Flow 暂时离线",
                  retryable: true,
                  possibleCharge: false,
                  nextAction: "请检查隔离依赖。",
                },
              }
            : p,
        ),
      };
      await page.evaluate(
        (snap) => window.__hostBridge!.pushToolResult({ content: [], structuredContent: snap }),
        faultSnap,
      );
      await reopened.getByTestId("flow-error-banner").waitFor({ state: "visible", timeout: 5000 });
      await reopened.locator("#tab-colab").click();
      await reopened.locator("#panel-colab").waitFor({ state: "visible" });
      assert.ok(((await reopened.locator("#panel-colab").textContent()) ?? "").includes("算力用量"));
      await reopened.locator("#tab-aistudio").click();
      await reopened.locator("#panel-aistudio").waitFor({ state: "visible" });
      await reopened.locator("#aistudio-tool-search").fill("配音");
      await reopened.getByTestId("aistudio-tool-speech").waitFor({ state: "visible" });

      assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join("; ")}`);
      assert.deepEqual(consoleErrors, [], `Unexpected console/CSP errors: ${consoleErrors.join("; ")}`);
    } finally {
      await browser.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      await client.close();
      await transport.close();
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
