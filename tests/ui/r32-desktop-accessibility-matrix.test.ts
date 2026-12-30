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
import { GLOBAL_TOOLBOX_PROJECT_ID, type HubSnapshot } from "../../src/shared/index.js";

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
  <title>R32 Desktop Matrix Host</title>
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
            hostInfo: { name: "AntigravityR32Sim", version: "0.3.0" },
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

describe("R32 (#80) AC2 — Desktop accessibility, lifecycle, isolation & responsive matrix (headless Chromium SEP-1865)", () => {
  it("verifies cold start, repeated hub_open, close/reopen draft restoration, account/workspace switch isolation, IME & keyboard nav, 320-1000px overflow, light/dark themes, 125%/150% zoom, and zero NOT_RUN walls on daily 4 tabs", async () => {
    const browserExecutable = findLocalChromiumExecutable();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r32-ui-"));
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r32-uicwd-"));

    const client = new Client({ name: "r32-desktop-sim", version: "0.3.0" }, { capabilities: {} });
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

    // 1. Cold start (empty args hub_open({}) enters global toolbox cleanly) & repeated open stability
    const coldStartRes = await client.callTool({ name: "hub_open", arguments: {} });
    assert.equal(coldStartRes.isError ?? false, false);
    const coldSnap = coldStartRes.structuredContent as unknown as HubSnapshot;
    assert.equal(coldSnap.activeProject?.projectId, GLOBAL_TOOLBOX_PROJECT_ID);
    const initialJobCount = coldSnap.tasks.recentJobs.length;

    const repeatOpen1 = await client.callTool({ name: "hub_open", arguments: {} });
    const repeatOpen2 = await client.callTool({ name: "hub_open", arguments: {} });
    const repeatSnap = repeatOpen2.structuredContent as unknown as HubSnapshot;
    assert.equal(repeatOpen1.isError ?? false, false);
    assert.equal(repeatOpen2.isError ?? false, false);
    assert.equal(repeatSnap.activeProject?.projectId, GLOBAL_TOOLBOX_PROJECT_ID);
    assert.equal(
      repeatSnap.tasks.recentJobs.length,
      initialJobCount,
      "Repeated hub_open must not create duplicate jobs",
    );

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
      const context = await browser.newContext({
        viewport: { width: 375, height: 760 },
        deviceScaleFactor: 1.5,
      });
      const page = await context.newPage();
      const consoleErrors: string[] = [];
      const pageErrors: string[] = [];
      page.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
      });
      page.on("pageerror", (err) => pageErrors.push(err.message));

      await page.exposeFunction(
        "__mcpCallTool",
        async (name: string, args: Record<string, unknown>) =>
          client.callTool({ name, arguments: args }),
      );

      await page.addInitScript((initResult) => {
        window.addEventListener("DOMContentLoaded", () => {
          if (window.__hostBridge) {
            window.__hostBridge.pendingInitialResult = initResult;
          }
        });
      }, repeatOpen2);

      await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded" });
      let frame = page.frameLocator("#mcp-app-frame");
      await frame.getByTestId("overview-platform-colab").waitFor({ state: "visible", timeout: 10000 });
      await page.waitForTimeout(200);

      const getContentFrame = async () => {
        const handle = await page.locator("#mcp-app-frame").elementHandle();
        const cf = await handle?.contentFrame();
        assert.ok(cf);
        return cf;
      };

      // 2. Save a global draft from Overview UI, switch to Flow tab, unmount & reopen iframe -> verify recovery
      await frame.getByTestId("btn-global-draft-new").click();
      await frame.locator("#global-draft-title").fill("R32 跨重开恢复草稿");
      await frame.locator("#global-draft-prompt").fill("这是一段用于验证关栏重开恢复的中文草稿。");
      await frame.getByTestId("btn-global-draft-save").click();
      await frame.getByTestId("global-drafts-list").waitFor({ state: "visible" });
      await page.waitForTimeout(200);
      const listAfterSave = (await frame.getByTestId("global-drafts-list").textContent()) ?? "";
      assert.ok(listAfterSave.includes("R32 跨重开恢复草稿"), "Saved draft should appear in overview list");

      await frame.locator("#tab-flow").click();
      await frame.locator("#panel-flow").waitFor({ state: "visible" });
      await page.waitForTimeout(150);

      // Reopen iframe (close & reopen right sidebar)
      await page.evaluate(() => window.__hostBridge!.mountNewFrame(null));
      frame = page.frameLocator("#mcp-app-frame");
      await frame.locator("#panel-flow").waitFor({ state: "visible", timeout: 10000 });
      assert.equal(
        await frame.locator("#tab-flow").getAttribute("aria-selected"),
        "true",
        "Reopened panel must restore persisted active tab",
      );

      // Verify saved global draft persisted across reopen
      await frame.locator("#tab-overview").click();
      await frame.getByTestId("global-drafts-list").waitFor({ state: "visible" });
      const listAfterReopen = (await frame.getByTestId("global-drafts-list").textContent()) ?? "";
      assert.ok(
        listAfterReopen.includes("R32 跨重开恢复草稿"),
        "Saved draft must persist across sidebar close and reopen",
      );

      // 3. Account switch & cross-workspace switch isolation (no draft bleed, stable UI)
      const saveAlpha = await client.callTool({
        name: "hub_app_global_draft",
        arguments: {
          action: "save_global_draft",
          accountAlias: "acct_r32_alpha",
          title: "Alpha 账号私有草稿",
          promptText: "仅账号 Alpha 可见",
        },
      });
      assert.equal(saveAlpha.isError ?? false, false);

      const listBeta = await client.callTool({
        name: "hub_app_global_draft",
        arguments: {
          action: "list_global_drafts",
          accountAlias: "acct_r32_beta",
        },
      });
      assert.equal(listBeta.isError ?? false, false);
      const betaDrafts = (
        listBeta.structuredContent as { globalDrafts?: Array<{ title: string }> }
      ).globalDrafts ?? [];
      assert.equal(
        betaDrafts.some((d) => d.title === "Alpha 账号私有草稿"),
        false,
        "Account beta must not see account alpha's draft",
      );

      const listAlpha = await client.callTool({
        name: "hub_app_global_draft",
        arguments: {
          action: "list_global_drafts",
          accountAlias: "acct_r32_alpha",
        },
      });
      const alphaDrafts = (
        listAlpha.structuredContent as { globalDrafts?: Array<{ title: string }> }
      ).globalDrafts ?? [];
      assert.equal(
        alphaDrafts.some((d) => d.title === "Alpha 账号私有草稿"),
        true,
        "Account alpha must still see its own draft",
      );

      // Switch workspace via Settings -> 项目 -> register-project-form, then return to global toolbox
      await frame.locator("#btn-nav-settings").click();
      await frame.getByTestId("panel-settings").waitFor({ state: "visible" });
      await frame.locator('[data-action="settings-set-section"][data-section="project"]').click();
      await frame.getByTestId("project-selector").waitFor({ state: "visible" });
      await frame.locator("#project-alias-input").fill("R32WorkspaceB");
      await frame.locator("#register-project-form button[type='submit']").click();
      await page.waitForTimeout(200);
      const switchedName = (await frame.getByTestId("settings-active-project-name").textContent()) ?? "";
      assert.ok(switchedName.includes("R32WorkspaceB"), "Active workspace should switch to R32WorkspaceB");

      // Push account-alias switch snapshot while in Workspace B and verify UI remains stable
      const currentStatus = await client.callTool({ name: "hub_status", arguments: {} });
      const currentSnap = currentStatus.structuredContent as unknown as HubSnapshot;
      const acctSwitchedSnap: HubSnapshot = {
        ...currentSnap,
        stateVersion: currentSnap.stateVersion + 2,
        policy: { ...currentSnap.policy, accountAlias: "acct_r32_beta" },
        globalDrafts: betaDrafts.map((d, i) => ({
          draftId: `draft_beta_${i}`,
          scopeId: currentSnap.activeProject?.projectId ?? GLOBAL_TOOLBOX_PROJECT_ID,
          sessionId: "session_primary",
          accountAlias: "acct_r32_beta",
          platform: "general",
          toolId: "general",
          title: d.title,
          promptPreview: "",
          attachmentCount: 0,
          sharedWithAgent: false,
          status: "open",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        })),
      };
      await page.evaluate(
        (snap) => window.__hostBridge!.pushToolResult({ content: [], structuredContent: snap }),
        acctSwitchedSnap,
      );
      await page.waitForTimeout(100);

      // Return to Global Toolbox cleanly
      await frame.getByTestId("btn-return-global-toolbox").click();
      await page.waitForTimeout(200);
      const returnedName = (await frame.getByTestId("settings-active-project-name").textContent()) ?? "";
      assert.ok(returnedName.includes("全局工具箱"), "Must return cleanly to 全局工具箱");
      await page.keyboard.press("Escape");
      await frame.locator("#panel-overview").waitFor({ state: "visible" });

      // 4. Full keyboard navigation (Tab / Enter / ArrowRight / Home / End / Escape)
      await frame.locator("#tab-overview").focus();
      await page.keyboard.press("ArrowRight");
      assert.equal(await frame.locator("#tab-colab").getAttribute("aria-selected"), "true");
      await page.keyboard.press("ArrowRight");
      assert.equal(await frame.locator("#tab-flow").getAttribute("aria-selected"), "true");
      await page.keyboard.press("End");
      assert.equal(await frame.locator("#tab-aistudio").getAttribute("aria-selected"), "true");
      await page.keyboard.press("Home");
      assert.equal(await frame.locator("#tab-overview").getAttribute("aria-selected"), "true");

      // Tab forward to header actions and open/close Tasks via Enter & Escape
      await page.keyboard.press("Tab");
      await frame.locator("#btn-nav-tasks").focus();
      await page.keyboard.press("Enter");
      await frame.getByTestId("panel-tasks").waitFor({ state: "visible" });
      await page.keyboard.press("Escape");
      await frame.locator("#panel-overview").waitFor({ state: "visible" });

      // 5. Typing + Chinese IME composition + background snapshot refresh survival
      await frame.locator("#tab-flow").click();
      await frame.locator("#panel-flow").waitFor({ state: "visible" });
      const cf = await getContentFrame();
      await cf.evaluate(() => {
        const view = document.querySelector(".view");
        if (view) view.scrollTop = 60;
        const ta = document.querySelector("#flow-prompt-input") as HTMLTextAreaElement;
        ta.focus();
        ta.value = "晨雾山谷中的木屋";
        ta.dispatchEvent(new Event("input", { bubbles: true }));
        ta.setSelectionRange(2, 6);
        ta.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "shan" }));
      });
      const scrollBefore = await cf.evaluate(() => document.querySelector(".view")?.scrollTop ?? 0);

      const latestBeforePush = (
        (await client.callTool({ name: "hub_status", arguments: {} })).structuredContent as unknown as HubSnapshot
      );
      const nextVersion = Math.max(latestBeforePush.stateVersion, acctSwitchedSnap.stateVersion) + 10;
      const pushDuringIme: HubSnapshot = {
        ...latestBeforePush,
        session: { ...latestBeforePush.session, activeTab: "flow" },
        stateVersion: nextVersion,
        warnings: [],
      };
      await page.evaluate(
        (snap) => window.__hostBridge!.pushToolResult({ content: [], structuredContent: snap }),
        pushDuringIme,
      );
      await page.waitForTimeout(100);

      const afterIme = await cf.evaluate(() => {
        const ta = document.querySelector("#flow-prompt-input") as HTMLTextAreaElement;
        ta.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "山谷" }));
        return {
          value: ta.value,
          selStart: ta.selectionStart,
          selEnd: ta.selectionEnd,
          isFocused: document.activeElement === ta,
          scrollTop: document.querySelector(".view")?.scrollTop ?? 0,
        };
      });
      assert.equal(afterIme.value, "晨雾山谷中的木屋");
      assert.equal(afterIme.selStart, 2);
      assert.equal(afterIme.selEnd, 6);
      assert.equal(afterIme.isFocused, true);
      assert.equal(afterIme.scrollTop, scrollBefore);

      // 6. Responsive widths (320 / 375 / 420 / 860 / 1000 px), light/dark themes, and zero NOT_RUN walls on daily 4 tabs
      const widths = [320, 375, 420, 860, 1000] as const;
      const dailyTabs = ["overview", "colab", "flow", "aistudio"] as const;

      for (const theme of ["light", "dark"] as const) {
        await page.evaluate((t) => window.__hostBridge!.sendThemeChange(t), theme);
        await page.waitForTimeout(80);
        const appliedTheme = await cf.evaluate(() =>
          document.documentElement.getAttribute("data-theme"),
        );
        assert.equal(appliedTheme, theme);

        for (const width of widths) {
          await page.setViewportSize({ width, height: 760 });
          for (const tab of dailyTabs) {
            await frame.locator(`#tab-${tab}`).click();
            await frame.locator(`#panel-${tab}`).waitFor({ state: "visible" });
            const metrics = await cf.evaluate(() => ({
              scrollWidth: document.documentElement.scrollWidth,
              clientWidth: document.documentElement.clientWidth,
              navVisible: Boolean(document.querySelector("nav.hub-nav")?.getBoundingClientRect().height),
              text: document.body.innerText,
            }));
            assert.equal(metrics.navVisible, true, `Main nav must be visible at ${theme}/${width}/${tab}`);
            assert.ok(
              metrics.scrollWidth <= metrics.clientWidth + 1,
              `Horizontal overflow at theme=${theme} width=${width} tab=${tab}: ${metrics.scrollWidth} > ${metrics.clientWidth}`,
            );
            assert.equal(
              /NOT_RUN/.test(metrics.text),
              false,
              `Daily tab "${tab}" must NOT contain literal NOT_RUN at ${theme}/${width}`,
            );
            assert.equal(
              metrics.text.includes("aux_pane_capable"),
              false,
              `Daily tab "${tab}" must NOT leak aux_pane_capable`,
            );
          }
        }
      }

      // 7. 125% & 150% zoom readability at 375px narrow sidebar width
      await page.setViewportSize({ width: 375, height: 760 });
      for (const zoomFactor of [1.25, 1.5] as const) {
        await cf.evaluate((z) => {
          document.body.style.zoom = String(z);
        }, zoomFactor);
        for (const tab of dailyTabs) {
          await frame.locator(`#tab-${tab}`).click();
          await frame.locator(`#panel-${tab}`).waitFor({ state: "visible" });
          const metrics = await cf.evaluate(() => ({
            scrollWidth: document.documentElement.scrollWidth,
            clientWidth: document.documentElement.clientWidth,
            navHeight: document.querySelector("nav.hub-nav")?.getBoundingClientRect().height ?? 0,
            text: document.body.innerText,
          }));
          assert.ok(metrics.navHeight > 0, `Main nav must stay visible at zoom=${zoomFactor} tab=${tab}`);
          assert.ok(
            metrics.scrollWidth <= metrics.clientWidth + 1,
            `Horizontal overflow at zoom=${zoomFactor} tab=${tab}: ${metrics.scrollWidth} > ${metrics.clientWidth}`,
          );
          assert.equal(/NOT_RUN/.test(metrics.text), false);
        }
      }
      await cf.evaluate(() => {
        document.body.style.zoom = "";
      });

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
