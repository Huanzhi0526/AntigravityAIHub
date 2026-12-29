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
import { PURE_PLAYGROUND_URL } from "../../src/adapters/aistudio/sanitizer.js";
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
  <title>Simulated Antigravity MCP Apps Host (T04)</title>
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
      openedLinks: [],
      pendingInitialResult: null,
      mountNewFrame(initialToolResult) {
        this.pendingInitialResult = initialToolResult || null;
        const old = document.getElementById("mcp-app-frame");
        if (old) old.remove();
        const frame = document.createElement("iframe");
        frame.id = "mcp-app-frame";
        frame.src = "/panel.html?reload=" + Date.now();
        document.body.appendChild(frame);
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
            hostInfo: { name: "AntigravityHostSimT04", version: "2.43.1" },
            hostCapabilities: {
              serverTools: {},
              openLinks: {}
            },
            hostContext: {
              theme: "light",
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
            method: "ui/notifications/tool-result",
            params: initial
          }, "*");
        }
        return;
      }

      if (msg.method === "ui/open-link") {
        window.__hostBridge.openedLinks.push(msg.params?.url || "");
        frame.contentWindow.postMessage({
          jsonrpc: "2.0",
          id: msg.id,
          result: {}
        }, "*");
        return;
      }

      if (msg.method === "tools/call") {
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

describe("AI Studio T04 Side Panel UI (billing risks, pure Playground link, keyboard drafts, close/reopen, zero overflow)", () => {
  it("renders billing risk alerts, verifies pure Playground openLink, saves/closes/recovers drafts via keyboard, isolates projects, and passes 320/375/860 zero-overflow", async () => {
    const browserExecutable = findLocalChromiumExecutable();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-t04-ui-data-"));
    const isolatedCwd = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-t04-ui-cwd-"));
    const assetDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-t04-ui-assets-"));

    const safeAssetPath = path.join(assetDir, "role_reference.png");
    const envAssetPath = path.join(assetDir, ".env");
    fs.writeFileSync(safeAssetPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02, 0x03, 0x04]));
    fs.writeFileSync(envAssetPath, "SECRET=1", "utf-8");

    const client = new Client(
      { name: "antigravity-t04-ui-test", version: "2.43.1" },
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

    // Register Project A and Project B; bind primary session to Project A
    const openA = await client.callTool({
      name: "hub_open",
      arguments: {
        workspacePath: "D:\\UiTestProjects\\AlphaStory",
        projectAlias: "绘本项目甲",
      },
    });
    const projectAId = (openA.structuredContent as unknown as HubSnapshot).activeProject!.projectId;

    await client.callTool({
      name: "hub_open",
      arguments: {
        workspacePath: "D:\\UiTestProjects\\BetaStory",
        projectAlias: "绘本项目乙",
        sessionId: "seed-beta",
      },
    });

    // Sync paid_key_detected + account_mismatch + page_structure_changed on Project A first
    await client.callTool({
      name: "hub_handoff",
      arguments: {
        action: "sync_observation",
        projectId: projectAId,
        expectedAccountAlias: "会员主号",
        accountAlias: "误切测试号",
        selectedModel: "gemini-2.5-pro",
        pageMode: "api_key_page",
        hasPaidApiKey: true,
        billingIndicator: "paid_billing",
      },
    });

    const initialOpen = await client.callTool({
      name: "hub_open",
      arguments: { projectId: projectAId },
    });

    const resourceRes = await client.readResource({ uri: "ui://ai-hub/panel.html" });
    const panelContent = resourceRes.contents[0];
    assert.ok(panelContent && "text" in panelContent);
    const panelHtml = panelContent.text;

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
      const page = await browser.newPage({ viewport: { width: 375, height: 760 } });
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

      await page.exposeFunction(
        "__mcpCallTool",
        async (name: string, args: Record<string, unknown>) => {
          return await client.callTool({ name, arguments: args });
        },
      );

      await page.addInitScript((initResult) => {
        window.addEventListener("DOMContentLoaded", () => {
          const bridge = (window as unknown as { __hostBridge?: { pendingInitialResult: unknown } })
            .__hostBridge;
          if (bridge) {
            bridge.pendingInitialResult = initResult;
          }
        });
      }, initialOpen);

      await page.goto(hostUrl, { waitUntil: "domcontentloaded" });
      const frame = page.frameLocator("#mcp-app-frame");

      // 1. Navigate to AI Studio tab and verify billing risk badge, quota split, and hard-blocking alert banners render clearly
      await frame.locator("#tab-aistudio").click();
      await frame.getByTestId("platform-card-aistudio").waitFor({ state: "visible", timeout: 10000 });
      const billingBadge = (await frame.getByTestId("aistudio-billing-badge").textContent()) ?? "";
      assert.ok(billingBadge.includes("付费风险已拦截"));

      const riskAlertText = (await frame.getByTestId("aistudio-risk-blocks").textContent()) ?? "";
      assert.ok(riskAlertText.includes("付费 Key"));
      assert.ok(riskAlertText.includes("页面结构变化"));
      assert.ok(riskAlertText.includes("账号切换"));
      assert.ok(riskAlertText.includes("付费 API 回退：0"));

      const quotaSplitText = (await frame.getByTestId("aistudio-quota-split").textContent()) ?? "";
      assert.ok(quotaSplitText.includes("网页可见限额：未知"));
      assert.ok(quotaSplitText.includes("本机今日计数：0 次"));

      // 2. Click "打开普通 Playground" via keyboard and verify exact PURE URL sent over ui/open-link
      const openPlaygroundBtn = frame.getByTestId("aistudio-open-playground");
      await openPlaygroundBtn.focus();
      await page.keyboard.press("Enter");
      await page.waitForTimeout(100);
      const openedLinks = await page.evaluate(
        () => (window as unknown as { __hostBridge: { openedLinks: string[] } }).__hostBridge.openedLinks,
      );
      assert.deepEqual(openedLinks, [PURE_PLAYGROUND_URL]);

      // 3. Pure keyboard workflow: open new local draft, verify sensitive .env file is blocked cleanly
      const newDraftBtn = frame.getByTestId("aistudio-new-draft");
      await newDraftBtn.focus();
      await page.keyboard.press("Enter");
      await frame.getByTestId("aistudio-draft-editor").waitFor({ state: "visible" });

      await frame.locator("#aistudio-draft-title").focus();
      await page.keyboard.type("角色服装特征草稿");
      await frame.locator("#aistudio-draft-prompt").focus();
      await page.keyboard.type("请提取主服装材质、配色与 4 条构图差异");
      await frame.locator("#aistudio-draft-attachments").focus();
      await page.keyboard.type(envAssetPath);

      await frame.getByTestId("aistudio-save-draft-btn").focus();
      await page.keyboard.press("Enter");
      await frame.getByTestId("aistudio-draft-error").waitFor({ state: "visible", timeout: 10000 });
      const errBanner = (await frame.getByTestId("aistudio-draft-error").textContent()) ?? "";
      assert.ok(errBanner.includes("敏感"));

      // Replace attachment path with safe local PNG and save via keyboard
      await frame.locator("#aistudio-draft-attachments").fill(safeAssetPath);
      await frame.getByTestId("aistudio-save-draft-btn").focus();
      await page.keyboard.press("Enter");

      await frame.getByTestId("aistudio-attachment-manifest").waitFor({ state: "visible", timeout: 10000 });
      const manifestText = (await frame.getByTestId("aistudio-attachment-manifest").textContent()) ?? "";
      assert.ok(manifestText.includes("role_reference.png"));
      assert.ok(manifestText.includes("仅本地预检 · 未上传"));
      assert.ok(manifestText.includes("SHA-256"));

      // 4. Verify zero horizontal overflow at 320px, 375px, 860px WITH risk alerts + open draft editor + manifest!
      for (const width of [320, 375, 860]) {
        await page.setViewportSize({ width, height: 760 });
        const handle = await page.locator("#mcp-app-frame").elementHandle();
        const cf = await handle?.contentFrame();
        assert.ok(cf);
        const metrics = await cf.evaluate(() => ({
          scrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
        }));
        assert.ok(
          metrics.scrollWidth <= metrics.innerWidth,
          `Overflow at width=${width} with AI Studio risk alerts + draft editor open: ${metrics.scrollWidth} > ${metrics.innerWidth}`,
        );
      }

      // 5. Close draft view via keyboard -> editor closes, saved draft stays listed as "已关闭可找回"
      await page.setViewportSize({ width: 375, height: 760 });
      await frame.getByTestId("aistudio-close-draft-btn").focus();
      await page.keyboard.press("Enter");
      await frame.getByTestId("aistudio-draft-editor").waitFor({ state: "hidden", timeout: 10000 });
      const listAfterClose = (await frame.getByTestId("aistudio-draft-list").textContent()) ?? "";
      assert.ok(listAfterClose.includes("角色服装特征草稿"));
      assert.ok(listAfterClose.includes("已关闭可找回"));

      // 5b. Verify login_challenge & billing_unknown state renders cleanly in the UI card
      await client.callTool({
        name: "hub_handoff",
        arguments: {
          action: "sync_observation",
          projectId: projectAId,
          accountAlias: "会员主号",
          selectedModel: "gemini-2.5-pro",
          observedPageUrl: "https://accounts.google.com/v3/signin",
          loginChallengeDetected: true,
          billingIndicator: "unknown",
        },
      });
      await frame.locator("#btn-refresh:not([disabled])").waitFor({ state: "visible", timeout: 5000 });
      await frame.locator("#btn-refresh").click();
      await frame.getByTestId("aistudio-billing-badge").filter({ hasText: "未知" }).waitFor({
        timeout: 10000,
      });
      const loginRiskText = (await frame.getByTestId("aistudio-risk-blocks").textContent()) ?? "";
      assert.ok(loginRiskText.includes("登录或验证"));
      assert.ok(loginRiskText.includes("计费状态未知"));

      // 6. Destroy & remount side pane iframe (simulating closing & reopening side pane)
      // Also update observation to verified free tier before remount to confirm live status update!
      await client.callTool({
        name: "hub_handoff",
        arguments: {
          action: "sync_observation",
          projectId: projectAId,
          expectedAccountAlias: "会员主号",
          accountAlias: "会员主号",
          selectedModel: "gemini-2.5-pro",
          pageMode: "playground_normal",
          pageStructureVerified: true,
          billingIndicator: "free_tier",
          webVisibleDailyLimit: 50,
          webVisibleRemaining: 45,
        },
      });

      await page.evaluate(() => {
        (window as unknown as { __hostBridge: { mountNewFrame: (r: unknown) => void } })
          .__hostBridge.mountNewFrame(null);
      });

      const reopenedFrame = page.frameLocator("#mcp-app-frame");
      await reopenedFrame.getByTestId("aistudio-billing-badge").filter({ hasText: "普通非付费网页" }).waitFor({
        timeout: 10000,
      });
      const quotaAfterReopen = (await reopenedFrame.getByTestId("aistudio-quota-split").textContent()) ?? "";
      assert.ok(quotaAfterReopen.includes("45 / 50"));
      assert.ok(quotaAfterReopen.includes("本机今日计数：0 次"));

      // Recover the saved draft via keyboard ("找回草稿" + Enter)
      const reopenDraftBtn = reopenedFrame.getByTestId("aistudio-reopen-draft").first();
      await reopenDraftBtn.focus();
      await page.keyboard.press("Enter");
      await reopenedFrame.getByTestId("aistudio-draft-editor").waitFor({ state: "visible", timeout: 10000 });
      const recoveredTitle = await reopenedFrame.locator("#aistudio-draft-title").inputValue();
      const recoveredPrompt = await reopenedFrame.locator("#aistudio-draft-prompt").inputValue();
      assert.equal(recoveredTitle, "角色服装特征草稿");
      assert.ok(recoveredPrompt.includes("主服装材质、配色与 4 条构图差异"));
      const recoveredManifest = (await reopenedFrame.getByTestId("aistudio-attachment-manifest").textContent()) ?? "";
      assert.ok(recoveredManifest.includes("role_reference.png"));

      // 7. Switch to Project B via 设置 -> 项目 via keyboard and confirm ZERO leakage of Project A's draft or observation
      await reopenedFrame.locator("#btn-nav-settings").click();
      await reopenedFrame.locator('[data-action="settings-set-section"][data-section="project"]').click();
      await reopenedFrame.getByTestId("project-selector").waitFor({ state: "visible" });
      const projBBtn = reopenedFrame.locator('[data-action="select-project"]', { hasText: "绘本项目乙" });
      await projBBtn.focus();
      await page.keyboard.press("Enter");

      await reopenedFrame.getByTestId("active-project-name").filter({ hasText: "绘本项目乙" }).waitFor({
        timeout: 10000,
      });
      await reopenedFrame.locator("#tab-aistudio").click();
      const cardBText = (await reopenedFrame.getByTestId("platform-card-aistudio").textContent()) ?? "";
      assert.ok(!cardBText.includes("角色服装特征草稿"), "Project B must not see Project A's draft");
      assert.ok(!cardBText.includes("role_reference.png"), "Project B must not see Project A's attachment");
      assert.ok(!cardBText.includes("会员主号"), "Project B must not see Project A's account alias");

      assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join("; ")}`);
      assert.deepEqual(consoleErrors, [], `Unexpected console/CSP errors: ${consoleErrors.join("; ")}`);
    } finally {
      await browser.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await client.close();
      await transport.close();
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      fs.rmSync(isolatedCwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      fs.rmSync(assetDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
