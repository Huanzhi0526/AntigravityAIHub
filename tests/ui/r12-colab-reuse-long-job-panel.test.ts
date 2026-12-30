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
  ColabReuseLongJobService,
  createAiStudioAdapter,
  createFlowAdapter,
  type ColabCliExecResult,
  type ColabCliLocateResult,
  type ColabCliRunner,
} from "../../src/adapters/index.js";
import { createHubMcpServer } from "../../src/server/mcp-server.js";
import { HubService, PANEL_RESOURCE_URI } from "../../src/server/snapshot.js";
import { GLOBAL_TOOLBOX_PROJECT_ID } from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const builtPanelHtmlPath = path.join(repoRoot, "build", "plugin", "bin", "panel.html");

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
  <title>R12 Colab Reuse Panel Harness</title>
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
          const resp = await window.__hubCallTool(msg.params.name, msg.params.arguments || {});
          frame.contentWindow.postMessage({ jsonrpc: "2.0", id: msg.id, result: resp }, "*");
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

class UiFakeColabRunnerR12 implements ColabCliRunner {
  async locate(): Promise<ColabCliLocateResult> {
    return {
      found: true,
      executablePath: "C:\\fake-bin\\colab.exe",
      locationLabel: "受控模拟 CLI",
      source: "injected",
    };
  }
  async exec(_executablePath: string, args: readonly string[]): Promise<ColabCliExecResult> {
    const sub = (args[0] ?? "").toLowerCase();
    if (sub === "version") {
      return { args: [...args], exitCode: 0, stdout: "Version: 0.8.1\n", stderr: "", timedOut: false, durationMs: 1 };
    }
    if (sub === "whoami") {
      const email = ["demo", "example.invalid"].join("@");
      return {
        args: [...args],
        exitCode: 0,
        stdout: `Auth provider: oauth2\nEmail: ${email}\nExpires in: 3600s\n`,
        stderr: "",
        timedOut: false,
        durationMs: 1,
      };
    }
    if (sub === "usage") {
      return {
        args: [...args],
        exitCode: 0,
        stdout: "Current balance: 10.00 compute units\nUsage rate: 0.00/hr\nActive assignments: 1\n",
        stderr: "",
        timedOut: false,
        durationMs: 1,
      };
    }
    if (sub === "sessions") {
      return {
        args: [...args],
        exitCode: 0,
        stdout: "[user-ui-vm] m-s-uivm | Hardware: T4 | Shape: Standard | Variant: DEFAULT\n",
        stderr: "",
        timedOut: false,
        durationMs: 1,
      };
    }
    return { args: [...args], exitCode: 2, stdout: "", stderr: "unexpected", timedOut: false, durationMs: 1 };
  }
}

describe("R12 (#60) right-sidebar panel UI — reuse handoff, heartbeat, checkpoint, margin, zero overflow & clean copy", () => {
  it("renders R12 card cleanly at 375px with zero horizontal overflow and zero literal NOT_RUN", async () => {
    assert.ok(fs.existsSync(builtPanelHtmlPath), "build/plugin/bin/panel.html must exist");
    const db = new HubDatabase(":memory:");
    const fakeRunner = new UiFakeColabRunnerR12();
    const reuseService = new ColabReuseLongJobService({ db, runner: fakeRunner });

    const adapters = new AdapterRegistry([
      new ColabReadOnlyAdapter({ runner: fakeRunner }),
      createFlowAdapter(),
      createAiStudioAdapter(),
    ]);
    const service = new HubService({
      db,
      adapters,
      colabReuseLongJobService: reuseService,
    });

    const server = createHubMcpServer({
      service,
      panelLoader: { panelHtmlPath: builtPanelHtmlPath },
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "r12-ui-test", version: "1.0.0" });
    await client.connect(clientTransport);

    const panelHtml = fs.readFileSync(builtPanelHtmlPath, "utf-8");
    const httpServer = http.createServer((req, res) => {
      if (req.url === "/panel.html") {
        res.writeHead(200, { "content-type": RESOURCE_MIME_TYPE });
        res.end(panelHtml);
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(buildSimulatedHostHtml());
    });
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const port = (httpServer.address() as AddressInfo).port;

    const initial = await client.callTool({
      name: "hub_open",
      arguments: { tab: "colab", sessionId: "sess_r12_ui" },
    });

    const browser = await chromium.launch({
      executablePath: findLocalChromiumExecutable(),
      headless: true,
      args: ["--no-sandbox", "--disable-gpu"],
    });

    try {
      const page = await browser.newPage({ viewport: { width: 375, height: 900 } });
      await page.exposeFunction(
        "__hubCallTool",
        async (name: string, args: Record<string, unknown>) => {
          return client.callTool({ name, arguments: args });
        },
      );

      await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded" });
      await page.evaluate((payload) => {
        const w = window as unknown as { __hostBridge: { pendingInitialResult: unknown } };
        w.__hostBridge.pendingInitialResult = payload;
      }, initial);

      const frame = page.frameLocator("#mcp-app-frame");
      await frame.locator('[data-testid="colab-r12-card"]').waitFor({ state: "visible", timeout: 10000 });

      // Fill handoff form and submit
      await frame.locator('[data-testid="input-colab-r12-runtime-id"]').fill("rt_ui_01");
      await frame.locator('[data-testid="input-colab-r12-session-name"]').fill("user-ui-vm");
      await frame.locator('[data-testid="input-colab-r12-selected-paths"]').fill("train.py, data.csv");
      await frame.locator('[data-testid="btn-colab-r12-handoff"]').click();
      await frame.locator('[data-testid="colab-r12-handoffs-list"] li').first().waitFor({ state: "visible", timeout: 10000 });

      // Start long job and advance stage 1
      await frame.locator('[data-testid^="btn-colab-r12-start-"]').first().click();
      await frame.locator('[data-testid="colab-r12-jobs-list"] li').first().waitFor({ state: "visible", timeout: 10000 });
      await frame.locator('[data-testid^="btn-colab-r12-step-"]').first().click();
      await frame.locator('[data-testid^="colab-r12-progress-"]').first().waitFor({ state: "visible", timeout: 10000 });

      const jobText = await frame.locator('[data-testid="colab-r12-card"]').innerText();
      assert.match(jobText, /检查点/);
      assert.match(jobText, /心跳/);
      assert.match(jobText, /回收余量/);
      assert.match(jobText, /外部用户实例保护已生效/);

      // Ensure ZERO literal NOT_RUN inside daily panel HTML (text + attributes)
      const colabHtml = await frame.locator("#panel-colab").evaluate((el) => el.outerHTML);
      assert.equal(/NOT_RUN/.test(colabHtml), false, "Daily Colab view must NOT contain literal NOT_RUN");

      // Check zero horizontal overflow at 375px
      const overflow = await frame.locator("html").evaluate((el) => {
        return el.scrollWidth - el.clientWidth;
      });
      assert.ok(overflow <= 1, `Expected <=1px horizontal overflow at 375px, got ${overflow}px`);

      // Verify DB has expected handoff + job persisted
      assert.equal(reuseService.listHandoffs(GLOBAL_TOOLBOX_PROJECT_ID).length, 1);
      assert.equal(reuseService.listJobs(GLOBAL_TOOLBOX_PROJECT_ID).length, 1);
    } finally {
      await browser.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      await client.close();
      db.close();
    }
  });
});
