import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps";
import { chromium } from "playwright-core";
import {
  AdapterRegistry,
  FLOW_LOGIN_COMMAND_ARGV,
  FlowReadOnlyAdapter,
  createAiStudioAdapter,
  createColabAdapter,
  type ColabCliRunner,
  type FlowSetupTransport,
} from "../../src/adapters/index.js";
import { createHubMcpServer } from "../../src/server/mcp-server.js";
import { HubService } from "../../src/server/snapshot.js";
import { detectSensitivePatterns } from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");

const NOT_INSTALLED_COLAB_RUNNER: ColabCliRunner = {
  async locate() {
    return {
      found: false,
      locationLabel: "未检测到本机 colab 可执行文件",
      checkedHints: ["PATH"],
    };
  },
  async exec() {
    throw new Error("Should not execute Colab CLI");
  },
};

function findBrowserExecutable(): string {
  const candidates = [
    process.env.AI_HUB_BROWSER_PATH,
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  ].filter((p): p is string => Boolean(p && p.trim()));
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error("Chrome or Edge executable is required for SEP-1865 panel bridge test");
}

function buildSimulatedHostHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Simulated Antigravity Host (R13)</title>
  <style>
    html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; }
    #mcp-app-frame { width: 100%; height: 100%; border: 0; display: block; }
  </style>
</head>
<body>
  <iframe id="mcp-app-frame" src="/panel.html"></iframe>
  <script>
    window.__hostBridge = { pendingInitialResult: null };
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
            hostContext: {
              theme: "light",
              platform: "web",
              displayMode: "inline",
              locale: "zh-CN",
              styles: { variables: {} }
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
        try {
          const result = await window.__mcpCallTool(msg.params.name, msg.params.arguments || {});
          frame.contentWindow.postMessage({ jsonrpc: "2.0", id: msg.id, result }, "*");
        } catch (err) {
          frame.contentWindow.postMessage({
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32000, message: err instanceof Error ? err.message : String(err) }
          }, "*");
        }
      }
    });
  </script>
</body>
</html>`;
}

describe("R13 (#61) Flow managed setup & login panel bridge (SEP-1865)", () => {
  it("renders disclosure, preserves draft across cancel/retry, logs in, rechecks honest balance, confirms account switch & keeps 375px zero overflow", async () => {
    const db = new HubDatabase(":memory:");
    let installAttempt = 0;
    let currentAccount = ["first", "example.invalid"].join("@");

    const mockTransport: FlowSetupTransport = {
      async detectCompatibleExisting() {
        return {
          detected: true,
          sourceLabel: "本机 PATH（gflow.exe）",
          detectedVersion: "0.124.0",
          executablePath: "C:\\ExistingMock\\gflow.exe",
        };
      },
      async installManaged(ctx) {
        installAttempt += 1;
        if (installAttempt === 1) {
          return {
            ok: false,
            executablePath: null,
            networkInterrupted: true,
            errorMessage: "下载中断（测试网络抖动）",
          };
        }
        return { ok: true, executablePath: path.join(ctx.managedRootDir, "gflow.exe") };
      },
      async inspectContract() {
        return {
          status: "verified",
          statusLabel: "已识别真实帮助契约",
          toolName: "gflow-cli",
          expectedVersion: "0.124.0",
          detectedVersion: "0.124.0",
          schemaVersion: 1,
          totalCommands: 105,
          helpDigest: "ui0123456789abcd",
          helpSource: "help_json",
          checkedAt: "2026-12-30T02:00:00.000Z",
          isolatedHomeUsed: true,
          helpVerifiedDoesNotImplyOnlineReady: true,
          onlineReadyClaimed: false,
          offlineOnlyDisclaimer: "帮助仅证明命令存在。",
          driftDetails: [],
          blockedFakeCommands: [],
          blockedFakeFlags: [],
          actions: [],
          unsupportedActions: [],
          summaryNote: "已匹配",
        };
      },
      async launchDedicatedLogin() {
        return { ok: true, commandArgv: FLOW_LOGIN_COMMAND_ARGV };
      },
      async checkAuthStatus() {
        return {
          commandResult: {
            exitCode: 0,
            stdout: `Profile: default\nAccount: ${currentAccount}\nStatus: Authenticated\n`,
            stderr: "",
            timedOut: false,
          },
          rawAccountIdentity: currentAccount,
        };
      },
      async queryCreditsUser() {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ credits: 450 }),
          stderr: "",
          timedOut: false,
        };
      },
      async removeManaged() {
        return { removed: true, detail: "已仅移除受管目录，未触碰本机 gflow。" };
      },
    };

    const service = new HubService({
      db,
      adapters: new AdapterRegistry([
        createColabAdapter({ runner: NOT_INSTALLED_COLAB_RUNNER }),
        new FlowReadOnlyAdapter({
          locator: {
            locate: () => ({
              found: false,
              disabled: false,
              executablePath: null,
              source: "none",
              locationLabel: "未安装",
            }),
          },
        }),
        createAiStudioAdapter(),
      ]),
      flowSetupTransport: mockTransport,
    });

    const panelHtml = fs.readFileSync(
      path.join(repoRoot, "build", "plugin", "bin", "panel.html"),
      "utf-8",
    );
    const server = createHubMcpServer({ service });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "r13-ui-client", version: "1.0.0" }, {});
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    const httpServer = http.createServer((req, res) => {
      if (req.url === "/panel.html") {
        res.writeHead(200, { "Content-Type": RESOURCE_MIME_TYPE });
        res.end(panelHtml);
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(buildSimulatedHostHtml());
    });
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const { port } = httpServer.address() as AddressInfo;

    const browser = await chromium.launch({
      executablePath: findBrowserExecutable(),
      headless: true,
    });

    try {
      const page = await browser.newPage({ viewport: { width: 375, height: 812 } });
      await page.exposeFunction("__mcpCallTool", async (name: string, args: Record<string, unknown>) => {
        return client.callTool({ name, arguments: args });
      });

      const initialResult = await client.callTool({ name: "hub_status", arguments: {} });
      await page.goto(`http://127.0.0.1:${port}/`);
      await page.evaluate((res) => {
        (window as unknown as { __hostBridge: { pendingInitialResult: unknown } }).__hostBridge.pendingInitialResult = res;
      }, initialResult);

      const frame = page.frameLocator("#mcp-app-frame");
      await frame.locator("#tab-flow").click();
      await frame.locator("#flow-prompt-input").fill("UI 测试原编辑草稿：海边灯塔黄昏");

      // 1. Click "安装并连接 Flow" -> opens disclosure card in-place
      await frame.getByTestId("flow-install-connect-btn").click();
      await frame.getByTestId("flow-managed-setup-card").waitFor({ state: "visible" });
      const disclosureText = (await frame.getByTestId("flow-setup-disclosure").textContent()) ?? "";
      assert.ok(disclosureText.includes("GOOGLE_FLOW_API.md"));
      assert.ok(disclosureText.includes("ACCOUNT_SAFETY.md"));
      assert.ok(disclosureText.includes("managed-tools/flow/"));
      assert.ok(disclosureText.includes("0.124.0"));
      assert.ok(await frame.getByTestId("flow-setup-compatible-env").isVisible());

      // Check 375px zero horizontal overflow on disclosure view
      const overflow1 = await frame.locator("html").evaluate((el) => ({
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
      }));
      assert.ok(overflow1.scrollWidth <= overflow1.clientWidth + 1);

      // 2. First install hits network interruption -> draft preserved -> cancel -> resume -> retry install
      await frame.getByTestId("flow-setup-install-btn").click();
      await frame.getByTestId("flow-setup-retry-btn").waitFor({ state: "visible" });
      assert.equal(await frame.locator("#flow-prompt-input").inputValue(), "UI 测试原编辑草稿：海边灯塔黄昏");

      await frame.getByTestId("flow-setup-cancel-btn").click();
      await frame.getByTestId("flow-setup-resume-btn").waitFor({ state: "visible" });
      await frame.getByTestId("flow-setup-resume-btn").click();
      await frame.getByTestId("flow-setup-retry-btn").waitFor({ state: "visible" });

      await frame.getByTestId("flow-setup-retry-btn").click();
      await frame.getByTestId("flow-setup-login-btn").waitFor({ state: "visible" });

      // 3. Dedicated login -> auto-recheck -> honest balance (unknown pool breakdown!) & restored draft
      await frame.getByTestId("flow-setup-login-btn").click();
      await frame.getByTestId("flow-setup-balance").waitFor({ state: "visible" });
      const balanceText = (await frame.getByTestId("flow-setup-balance").textContent()) ?? "";
      assert.ok(balanceText.includes("450"));
      assert.ok(balanceText.includes("分池余额未知"));
      assert.equal(await frame.locator("#flow-prompt-input").inputValue(), "UI 测试原编辑草稿：海边灯塔黄昏");

      // 4. Switch account -> recheck shows account-switch confirmation alert -> confirm -> back to draft
      currentAccount = ["switched", "example.invalid"].join("@");
      await frame.getByTestId("flow-setup-recheck-btn").click();
      await frame.getByTestId("flow-setup-account-switch-alert").waitFor({ state: "visible" });
      const switchText = (await frame.getByTestId("flow-setup-account-switch-alert").textContent()) ?? "";
      assert.ok(switchText.includes("旧会话与旧授权已冻结"));

      await frame.getByTestId("flow-setup-confirm-switch-btn").click();
      await frame.getByTestId("flow-setup-return-draft-btn").waitFor({ state: "visible" });
      const aliasText = (await frame.getByTestId("flow-setup-account-alias").textContent()) ?? "";
      assert.ok(aliasText.includes("swi***"));
      assert.equal(detectSensitivePatterns(aliasText).length, 0);

      // Final 375px zero overflow check
      const overflow2 = await frame.locator("html").evaluate((el) => ({
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
      }));
      assert.ok(overflow2.scrollWidth <= overflow2.clientWidth + 1);
    } finally {
      await browser.close();
      httpServer.close();
      await client.close();
      await server.close();
      db.close();
    }
  });
});
