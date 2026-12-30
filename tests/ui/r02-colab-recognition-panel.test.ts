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
  ColabReadOnlyAdapter,
  createAiStudioAdapter,
  createFlowAdapter,
  type ColabCliExecResult,
  type ColabCliRunner,
} from "../../src/adapters/index.js";
import { createHubMcpServer } from "../../src/server/mcp-server.js";
import { HubService } from "../../src/server/snapshot.js";
import { detectSensitivePatterns } from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const builtPanelHtmlPath = path.join(repoRoot, "build", "plugin", "bin", "panel.html");

function findLocalChromiumExecutable(): string {
  const candidates = [
    process.env.AI_HUB_BROWSER_PATH,
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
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
  <title>R02 Colab Recognition Panel Harness</title>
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
      }
    });
  </script>
</body>
</html>`;
}

describe("R02 (#50) Colab recognition panel UI (SEP-1865 bridge)", () => {
  it("renders all 5 diagnostic states, tri-state usage semantics, sanitized fingerprint, and keeps exec locked", async () => {
    assert.ok(fs.existsSync(builtPanelHtmlPath), "build/plugin/bin/panel.html must exist");

    type Scenario = "not_found" | "log_not_writable" | "not_logged_in" | "version_incompatible" | "zero" | "present";
    let scenario: Scenario = "not_found";

    const runner: ColabCliRunner = {
      async locate() {
        if (scenario === "not_found") {
          return { found: false, locationLabel: "未检测到本机 colab 可执行文件", checkedHints: ["PATH", "~/.local/bin/"] };
        }
        return {
          found: true,
          executablePath: "D:\\PrivateFakeDir\\colab.exe",
          locationLabel: "PATH 中的 colab.exe",
          source: "path",
        };
      },
      async exec(_exe, args): Promise<ColabCliExecResult> {
        if (scenario === "log_not_writable") {
          return {
            args,
            exitCode: 1,
            stdout: "",
            stderr: "PermissionError: [Errno 13] Permission denied: 'colab_cli/history.log'",
            timedOut: false,
            durationMs: 5,
          };
        }
        if (scenario === "version_incompatible") {
          return {
            args,
            exitCode: 2,
            stdout: "",
            stderr: "Error: No such command 'version'.",
            timedOut: false,
            durationMs: 5,
          };
        }
        if (args[0] === "version") {
          return { args, exitCode: 0, stdout: "Version: 0.8.1\n", stderr: "", timedOut: false, durationMs: 5 };
        }
        if (scenario === "not_logged_in") {
          return {
            args,
            exitCode: 1,
            stdout: "",
            stderr: "To authorize colab-cli, visit this URL\nEnter the authorization code: EOFError",
            timedOut: false,
            durationMs: 5,
          };
        }
        if (args[0] === "usage") {
          const cu = scenario === "zero" ? "0.00" : "18.25";
          return {
            args,
            exitCode: 0,
            stdout: `Current balance: ${cu} compute units\nUsage rate: 0.00/hr\nActive assignments: 0\n`,
            stderr: "",
            timedOut: false,
            durationMs: 5,
          };
        }
        if (args[0] === "sessions") {
          return { args, exitCode: 0, stdout: "[colab] No active sessions found on server.\n", stderr: "", timedOut: false, durationMs: 5 };
        }
        return {
          args,
          exitCode: 0,
          stdout: `Auth provider: oauth2\nEmail: ${["ui.r02", "example.test"].join("@")}\nExpires in: 50m\nScopes:\n  - https://www.googleapis.com/auth/colaboratory\n  - https://www.googleapis.com/auth/userinfo.email\n`,
          stderr: "",
          timedOut: false,
          durationMs: 5,
        };
      },
    };

    const db = new HubDatabase(":memory:");
    const service = new HubService({
      db,
      adapters: new AdapterRegistry([
        new ColabReadOnlyAdapter({ runner, freshTtlMs: 0, platform: "win32" }),
        createFlowAdapter({ env: {} }),
        createAiStudioAdapter(),
      ]),
    });

    const server = createHubMcpServer({ service, panelLoader: { panelHtmlPath: builtPanelHtmlPath } });
    const client = new Client({ name: "r02-ui-client", version: "0.3.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    const resource = await client.readResource({ uri: "ui://ai-hub/panel.html" });
    const htmlContent = resource.contents[0] && "text" in resource.contents[0] ? resource.contents[0].text : "";
    assert.equal(resource.contents[0]?.mimeType, RESOURCE_MIME_TYPE);

    const httpServer = http.createServer((req, res) => {
      if (req.url === "/panel.html") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(htmlContent);
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(buildSimulatedHostHtml());
    });
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", () => resolve()));
    const port = (httpServer.address() as AddressInfo).port;

    const browser = await chromium.launch({
      executablePath: findLocalChromiumExecutable(),
      headless: true,
      args: ["--no-sandbox", "--disable-gpu"],
    });

    try {
      const page = await browser.newPage({ viewport: { width: 420, height: 860 } });
      await page.exposeFunction("__mcpCallTool", async (name: string, args: Record<string, unknown>) => {
        return client.callTool({ name, arguments: args });
      });
      const initial = await client.callTool({ name: "hub_open", arguments: { refresh: true } });
      await page.addInitScript((initResult) => {
        window.addEventListener("DOMContentLoaded", () => {
          const bridge = (window as unknown as { __hostBridge?: { pendingInitialResult: unknown } }).__hostBridge;
          if (bridge) bridge.pendingInitialResult = initResult;
        });
      }, initial);
      await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded" });
      const frame = page.frameLocator("#mcp-app-frame");

      // Navigate to Colab tab
      await frame.locator("#tab-colab").click();
      await frame.getByTestId("colab-recognition-status-chip").waitFor({ state: "visible", timeout: 10000 });

      const checks: Array<{ scenario: Scenario; status: string; triState: string }> = [
        { scenario: "not_found", status: "not_found", triState: "no_record" },
        { scenario: "log_not_writable", status: "log_not_writable", triState: "query_failed" },
        { scenario: "not_logged_in", status: "not_logged_in", triState: "query_failed" },
        { scenario: "version_incompatible", status: "version_incompatible", triState: "query_failed" },
        { scenario: "zero", status: "readonly_only", triState: "zero" },
        { scenario: "present", status: "readonly_only", triState: "present" },
      ];

      for (const c of checks) {
        scenario = c.scenario;
        await frame.getByTestId("btn-colab-refresh").click();
        await page.waitForFunction(
          (expectedStatus) => {
            const iframe = document.getElementById("mcp-app-frame") as HTMLIFrameElement | null;
            const el = iframe?.contentDocument?.querySelector('[data-testid="colab-recognition-status-chip"]');
            return el?.getAttribute("data-recognition-status") === expectedStatus;
          },
          c.status,
          { timeout: 5000 },
        );

        const metricTriState = await frame.getByTestId("metric-colab-total_cu").getAttribute("data-tri-state");
        assert.equal(metricTriState, c.triState, `${c.scenario}: metric tri-state mismatch`);

        // R01+R02 contract: Execution launch button MUST NOT appear when readonly_only succeeds (replaced by in-place verify step)!
        assert.equal(
          await frame.getByTestId("btn-colab-launch-runtime").count(),
          0,
          `${c.scenario}: read-only recognition must NEVER render launch button or unlock execution`,
        );
        await frame.getByTestId("colab-verify-first-launch-btn").waitFor({ state: "visible", timeout: 5000 });

        // Expand details panel if collapsed to verify sanitized content
        const detailsEl = frame.getByTestId("colab-recognition-panel");
        const isOpen = await detailsEl.evaluate((node) => (node as HTMLDetailsElement).open);
        if (!isOpen) {
          await detailsEl.locator("summary").click();
        }
        const panelText = (await detailsEl.textContent()) ?? "";
        assert.ok(panelText.includes("执行已解锁：否"), `${c.scenario}: must state exec locked`);
        assert.ok(!panelText.includes("PrivateFakeDir"), `${c.scenario}: raw path leaked`);
        assert.ok(!panelText.includes(["ui.r02", "example.test"].join("@")), `${c.scenario}: raw email leaked`);
        assert.equal(detectSensitivePatterns(panelText).length, 0, `${c.scenario}: sensitive pattern hit`);
      }
    } finally {
      await browser.close();
      httpServer.close();
      await client.close();
      db.close();
    }
  });
});
