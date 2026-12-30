import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps";
import { chromium } from "playwright-core";
import {
  AdapterRegistry,
  ColabReadOnlyAdapter,
  ColabScriptNotebookRunner,
  createAiStudioAdapter,
  createFlowAdapter,
  type ColabCliExecOptions,
  type ColabCliExecResult,
  type ColabCliLocateResult,
  type ColabCliRunner,
} from "../../src/adapters/index.js";
import { createHubMcpServer } from "../../src/server/mcp-server.js";
import { HubService, PANEL_RESOURCE_URI } from "../../src/server/snapshot.js";
import { GLOBAL_TOOLBOX_PROJECT_ID, detectSensitivePatterns } from "../../src/shared/index.js";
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
  <title>R11 Colab Script Runner Harness</title>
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

class UiFakeColabRunner implements ColabCliRunner {
  async locate(): Promise<ColabCliLocateResult> {
    return {
      found: true,
      executablePath: "C:\\fake-bin\\colab.exe",
      locationLabel: "受控模拟 CLI",
      source: "injected",
    };
  }
  async exec(
    _executablePath: string,
    args: readonly string[],
    _options?: ColabCliExecOptions,
  ): Promise<ColabCliExecResult> {
    const sub = (args[0] ?? "").toLowerCase();
    if (sub === "sessions") {
      return {
        args: [...args],
        exitCode: 0,
        stdout: "[colab] No active sessions found on server.\n",
        stderr: "",
        timedOut: false,
        durationMs: 5,
      };
    }
    if (sub === "exec") {
      return {
        args: [...args],
        exitCode: 1,
        stdout: "",
        stderr: 'AIHUB_ERROR_JSON:{"cellIndex":1,"step":"预处理","message":"ValueError: bad input"}\n',
        timedOut: false,
        durationMs: 5,
      };
    }
    return { args: [...args], exitCode: 0, stdout: "ok\n", stderr: "", timedOut: false, durationMs: 5 };
  }
}

describe("R11 (#59) Colab script/notebook runner panel UI (SEP-1865 bridge)", () => {
  it("renders approved script/notebook card, sanitized logs, cell error locator, zero literal NOT_RUN, and 375px zero overflow", async () => {
    assert.ok(fs.existsSync(builtPanelHtmlPath), "build/plugin/bin/panel.html must exist");
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r11-ui-"));
    const db = new HubDatabase(path.join(tmp, "hub.sqlite"));
    const runner = new UiFakeColabRunner();
    const scriptRunner = new ColabScriptNotebookRunner({ db, runner });

    const nbPath = path.join(tmp, "ui_demo.ipynb");
    fs.writeFileSync(
      nbPath,
      JSON.stringify({
        nbformat: 4,
        nbformat_minor: 5,
        metadata: {},
        cells: [
          { cell_type: "code", source: ["a = 1\n"] },
          { cell_type: "code", source: ["raise ValueError('bad')\n"] },
        ],
      }),
      "utf-8",
    );
    const outDir = path.join(tmp, "outputs");
    const approved = scriptRunner.approveScript({
      projectId: GLOBAL_TOOLBOX_PROJECT_ID,
      label: "UI 演示 Notebook",
      filePath: nbPath,
    });
    assert.equal(approved.ok, true);

    await scriptRunner.runScriptOrNotebook({
      projectId: GLOBAL_TOOLBOX_PROJECT_ID,
      runId: "r11run_ui_err",
      scriptId: approved.entry!.scriptId,
      runtimeRef: {
        runtimeId: "rt_ui_1",
        sessionName: "aihub-daily-ui1",
        endpoint: "m-s-ui1",
        hardware: "t4",
        ownership: "hub_owned",
        status: "active",
        remainingSeconds: 1800,
      },
      outputDir: outDir,
      disposition: "release_after_run",
    });

    const adapters = new AdapterRegistry([
      new ColabReadOnlyAdapter({ runner }),
      createFlowAdapter(),
      createAiStudioAdapter(),
    ]);
    const service = new HubService({
      db,
      adapters,
      colabScriptNotebookRunner: scriptRunner,
    });
    const mcpServer = createHubMcpServer({
      service,
      panelLoader: { panelHtmlPath: builtPanelHtmlPath },
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await mcpServer.connect(serverTransport);
    const mcpClient = new Client({ name: "r11-ui-harness", version: "0.3.0" });
    await mcpClient.connect(clientTransport);

    const res = await mcpClient.readResource({ uri: PANEL_RESOURCE_URI });
    const panelHtml = (res.contents[0] as { text?: string; mimeType?: string }).text ?? "";
    assert.equal((res.contents[0] as { mimeType?: string }).mimeType, RESOURCE_MIME_TYPE);

    const httpServer = http.createServer((req, resp) => {
      if (req.url === "/panel.html") {
        resp.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        resp.end(panelHtml);
        return;
      }
      resp.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      resp.end(buildSimulatedHostHtml());
    });
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const port = (httpServer.address() as AddressInfo).port;

    const initialToolResult = await mcpClient.callTool({
      name: "hub_open",
      arguments: { tab: "colab" },
    });
    const browser = await chromium.launch({
      executablePath: findLocalChromiumExecutable(),
      headless: true,
      args: ["--no-sandbox", "--disable-gpu"],
    });

    try {
      const page = await browser.newPage({ viewport: { width: 375, height: 844 } });
      await page.exposeFunction("__hubCallTool", async (name: string, args: Record<string, unknown>) => {
        return mcpClient.callTool({ name, arguments: args });
      });
      await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded" });
      await page.evaluate((initial) => {
        (window as unknown as { __hostBridge: { pendingInitialResult: unknown } }).__hostBridge.pendingInitialResult = initial;
      }, initialToolResult);

      const frame = page.frameLocator("#mcp-app-frame");
      const card = frame.getByTestId("colab-r11-card");
      await card.waitFor({ state: "visible", timeout: 10000 });
      await frame.getByTestId("colab-r11-run-r11run_ui_err").waitFor({ state: "visible" });
      await frame.getByTestId("colab-r11-error-loc-r11run_ui_err").waitFor({ state: "visible" });

      const errLocText = await frame.getByTestId("colab-r11-error-loc-r11run_ui_err").innerText();
      assert.match(errLocText, /单元格 #1/);
      assert.match(errLocText, /预处理/);

      const visibleText = await frame.locator("body").innerText();
      assert.equal(visibleText.includes("NOT_RUN"), false, "Daily UI text must NOT contain literal NOT_RUN");
      assert.deepEqual(detectSensitivePatterns(visibleText), []);

      // 375px zero horizontal overflow check
      const overflow = await frame.locator("html").evaluate((el) => ({
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
      }));
      assert.ok(
        overflow.scrollWidth <= overflow.clientWidth + 1,
        `375px horizontal overflow detected: scrollWidth=${overflow.scrollWidth} > clientWidth=${overflow.clientWidth}`,
      );
    } finally {
      await browser.close();
      httpServer.close();
      await mcpClient.close();
      await mcpServer.close();
      db.close();
      try {
        fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch {
        // Ignore transient Windows handle release delay on temp dir
      }
    }
  });
});
