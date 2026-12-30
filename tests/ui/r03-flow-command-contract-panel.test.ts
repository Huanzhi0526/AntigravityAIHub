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
  FlowReadOnlyAdapter,
  createAiStudioAdapter,
  createColabAdapter,
  flowAdapter,
  type ColabCliRunner,
} from "../../src/adapters/index.js";
import { createHubMcpServer } from "../../src/server/mcp-server.js";
import { HubService } from "../../src/server/snapshot.js";
import { detectSensitivePatterns } from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const realHelpFixtureRaw = fs.readFileSync(
  path.join(repoRoot, "tests", "fixtures", "gflow-0.124.0-help-sample.json"),
  "utf-8",
);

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
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  ].filter((p): p is string => Boolean(p && p.trim()));
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      return p;
    }
  }
  throw new Error("Chrome or Edge executable is required for SEP-1865 panel bridge test");
}

function buildSimulatedHostHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Simulated Antigravity Host (R03)</title>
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
            error: { code: -32603, message: String(err && err.message || err) }
          }, "*");
        }
      }
    });
  </script>
</body>
</html>`;
}

describe("R03 (#51) Flow panel command contract UI over headless Chrome/Edge SEP-1865 bridge", () => {
  it("renders missing, drifted, and verified contract cards with unsupported reasons and zero horizontal overflow at 375px", async () => {
    const executablePath = findBrowserExecutable();
    const browser = await chromium.launch({ executablePath, headless: true });

    try {
      for (const state of ["missing", "drifted", "verified"] as const) {
        const db = new HubDatabase(":memory:");
        const parsed = flowAdapter.parseGflowHelpJson(
          state === "verified"
            ? realHelpFixtureRaw
            : JSON.stringify({
                ...JSON.parse(realHelpFixtureRaw),
                version: "0.125.0",
              }),
        )!;
        const adapter = new FlowReadOnlyAdapter({
          locator: {
            locate: () => ({
              found: state !== "missing",
              disabled: false,
              executablePath: state === "missing" ? null : "mock-isolated-gflow",
              source: state === "missing" ? "none" : "option_bin",
              locationLabel: state === "missing" ? "未检测到 gflow-cli" : "隔离测试目录",
            }),
          },
          executor: {
            async run(req) {
              if (req.action === "version") {
                return {
                  exitCode: 0,
                  stdout: "gflow, version 0.124.0\n",
                  stderr: "",
                  timedOut: false,
                };
              }
              return {
                exitCode: 1,
                stdout: "",
                stderr: "not logged in: session missing",
                timedOut: false,
              };
            },
          },
          contractInspector: {
            async inspect() {
              return flowAdapter.evaluateFlowCommandContract(parsed, {
                checkedAt: "2026-12-30T02:20:00.000Z",
                isolatedHomeUsed: true,
              });
            },
          },
        });
        if (state !== "missing") {
          await adapter.inspectCommandContract();
        }

        const service = new HubService({
          db,
          adapters: new AdapterRegistry([
            createColabAdapter({ runner: NOT_INSTALLED_COLAB_RUNNER }),
            adapter,
            createAiStudioAdapter(),
          ]),
        });
        const mcpServer = createHubMcpServer({ service });
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        const client = new Client(
          { name: `r03-ui-${state}`, version: "1.0.0" },
          {
            capabilities: {
              extensions: {
                "io.modelcontextprotocol/ui": { mimeTypes: [RESOURCE_MIME_TYPE] },
                "com.google.antigravity/ui": { entrypoints: ["aux_pane"] },
              },
            } as Record<string, unknown>,
          },
        );

        await mcpServer.connect(serverTransport);
        await client.connect(clientTransport);

        const resourceRes = await client.readResource({ uri: "ui://ai-hub/panel.html" });
        const panelContent = resourceRes.contents[0];
        assert.ok(panelContent && "text" in panelContent);
        const panelHtml = panelContent.text;

        const initialResult = await client.callTool({
          name: "hub_open",
          arguments: { projectAlias: `R03-${state}`, refresh: true },
        });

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

        const page = await browser.newPage({ viewport: { width: 375, height: 900 } });
        try {
          await page.exposeFunction(
            "__mcpCallTool",
            async (name: string, args: Record<string, unknown>) => {
              return await client.callTool({ name, arguments: args });
            },
          );
          await page.addInitScript((initResult) => {
            window.addEventListener("DOMContentLoaded", () => {
              const bridge = (
                window as unknown as { __hostBridge?: { pendingInitialResult: unknown } }
              ).__hostBridge;
              if (bridge) bridge.pendingInitialResult = initResult;
            });
          }, initialResult);

          await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded" });
          const frame = page.frameLocator("#mcp-app-frame");
          await frame.locator("#tab-flow").click();
          const card = frame.getByTestId("flow-command-contract-card");
          await card.waitFor({ state: "visible", timeout: 10000 });

          assert.equal(await card.getAttribute("data-contract-status"), state);
          const cardText = (await card.textContent()) ?? "";
          assert.ok(cardText.includes("绝不代表已登录"));
          assert.ok(cardText.includes("image quote"));
          assert.ok(cardText.includes("video quote"));
          assert.ok(cardText.includes("--max-credits(image)"));
          assert.ok(cardText.includes("未核实"));
          assert.equal(detectSensitivePatterns(cardText).length, 0);

          if (state === "drifted") {
            const driftText =
              (await frame.getByTestId("flow-contract-drift-details").textContent()) ?? "";
            assert.ok(driftText.includes("0.125.0"));
          }

          const handle = await page.locator("#mcp-app-frame").elementHandle();
          const cf = await handle?.contentFrame();
          assert.ok(cf);
          const dims = await cf.evaluate(() => ({
            scrollWidth: document.documentElement.scrollWidth,
            innerWidth: window.innerWidth,
          }));
          assert.ok(
            dims.scrollWidth <= dims.innerWidth + 1,
            `Expected no horizontal overflow at 375px for ${state}, got ${dims.scrollWidth} > ${dims.innerWidth}`,
          );
        } finally {
          await page.close();
          await new Promise<void>((resolve) => httpServer.close(() => resolve()));
          await client.close();
          await mcpServer.close();
          db.close();
        }
      }
    } finally {
      await browser.close();
    }
  });
});
