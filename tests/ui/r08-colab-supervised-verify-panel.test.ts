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
  ColabSupervisedVerifyService,
  createAiStudioAdapter,
  createFlowAdapter,
  type ColabCliExecOptions,
  type ColabCliExecResult,
  type ColabCliLocateResult,
  type ColabCliRunner,
} from "../../src/adapters/index.js";
import { createHubMcpServer } from "../../src/server/mcp-server.js";
import { HubService, PANEL_RESOURCE_URI } from "../../src/server/snapshot.js";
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
  <title>R08 Colab Supervised Verify Harness</title>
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

class UiFakeColabRunner implements ColabCliRunner {
  sessions: Array<{ sessionName: string; endpoint: string; hardware: string }> = [
    { sessionName: "existing-work", endpoint: "m-s-ext-ui1", hardware: "CPU" },
  ];
  failStopOnce = false;

  async locate(): Promise<ColabCliLocateResult> {
    return {
      found: true,
      executablePath: "C:\\fake-bin\\colab.exe",
      locationLabel: "受控模拟 CLI",
      source: "injected",
    };
  }

  async exec(_exe: string, args: readonly string[], _opt: ColabCliExecOptions): Promise<ColabCliExecResult> {
    const sub = args[0]?.toLowerCase() ?? "";
    if (sub === "version") {
      return { args, exitCode: 0, stdout: "Version: 0.8.1\n", stderr: "", timedOut: false, durationMs: 2 };
    }
    if (sub === "whoami") {
      return {
        args,
        exitCode: 0,
        stdout: `Auth provider: oauth2\nEmail: ui.demo${"@"}example.invalid\nExpires in: 3600s\nScopes:\n- https://www.googleapis.com/auth/colaboratory\n- https://www.googleapis.com/auth/userinfo.email\n`,
        stderr: "",
        timedOut: false,
        durationMs: 2,
      };
    }
    if (sub === "usage") {
      return {
        args,
        exitCode: 0,
        stdout: `Current balance: 15.00 compute units\nUsage rate: ${this.sessions.length > 1 ? "1.96" : "0.00"}/hr\nActive assignments: ${this.sessions.length}\n`,
        stderr: "",
        timedOut: false,
        durationMs: 2,
      };
    }
    if (sub === "sessions") {
      return {
        args,
        exitCode: 0,
        stdout:
          this.sessions
            .map((s) => `[${s.sessionName}] ${s.endpoint} | Hardware: ${s.hardware} | Shape: Standard | Variant: GPU`)
            .join("\n") + "\n",
        stderr: "",
        timedOut: false,
        durationMs: 2,
      };
    }
    if (sub === "new") {
      const name = args[2] ?? "aihub-verify-ui";
      const gpuIdx = args.indexOf("--gpu");
      const hw = gpuIdx >= 0 ? args[gpuIdx + 1] ?? "T4" : "CPU";
      this.sessions.push({ sessionName: name, endpoint: "m-s-ver-ui9", hardware: hw });
      return { args, exitCode: 0, stdout: "[colab] Session READY.\n", stderr: "", timedOut: false, durationMs: 2 };
    }
    if (sub === "stop") {
      const name = args[2] ?? "";
      if (!this.failStopOnce) {
        this.sessions = this.sessions.filter((s) => s.sessionName !== name);
      }
      return {
        args,
        exitCode: this.failStopOnce ? 1 : 0,
        stdout: this.failStopOnce ? "" : "[colab] Session terminated.\n",
        stderr: this.failStopOnce ? "stop failed" : "",
        timedOut: this.failStopOnce,
        durationMs: 2,
      };
    }
    return { args, exitCode: 0, stdout: "", stderr: "", timedOut: false, durationMs: 2 };
  }
}

describe("R08 (#56) Colab supervised first-launch verification panel UI (SEP-1865 bridge)", () => {
  it("flows colab-verify-first-launch-btn -> disclosure -> approve -> RELEASE_PENDING recovery -> separate evidence card at 375px zero overflow", async () => {
    assert.ok(fs.existsSync(builtPanelHtmlPath), "build/plugin/bin/panel.html must exist");
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r08-ui-"));
    const db = new HubDatabase(tmpDir);
    const runner = new UiFakeColabRunner();
    runner.failStopOnce = true;

    const verifyService = new ColabSupervisedVerifyService({
      db,
      runner,
      verificationMode: "controlled_fake_cli",
    });
    const service = new HubService({
      db,
      adapters: new AdapterRegistry([
        new ColabReadOnlyAdapter({ runner, platform: "win32" }),
        createFlowAdapter(),
        createAiStudioAdapter(),
      ]),
      colabSupervisedVerifyService: verifyService,
      colabTargetPlatform: "win32",
    });

    const server = createHubMcpServer({
      service,
      panelLoader: { panelHtmlPath: builtPanelHtmlPath },
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const mcpClient = new Client({ name: "r08-ui-host", version: "0.3.0" });
    await mcpClient.connect(clientTransport);

    const resData = await mcpClient.readResource({ uri: PANEL_RESOURCE_URI });
    const panelHtml = resData.contents[0] && "text" in resData.contents[0] ? resData.contents[0].text : "";
    assert.equal(resData.contents[0]?.mimeType, RESOURCE_MIME_TYPE);

    const httpServer = http.createServer((req, res) => {
      if (req.url === "/panel.html") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(panelHtml);
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(buildSimulatedHostHtml());
    });
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", () => resolve()));
    const { port } = httpServer.address() as AddressInfo;

    const browser = await chromium.launch({
      executablePath: findLocalChromiumExecutable(),
      headless: true,
      args: ["--no-sandbox", "--disable-gpu"],
    });

    try {
      const page = await browser.newPage({ viewport: { width: 375, height: 900 } });
      await page.exposeFunction("__mcpCallTool", async (name: string, args: Record<string, unknown>) =>
        mcpClient.callTool({ name, arguments: args }),
      );

      const initialResult = await mcpClient.callTool({
        name: "hub_open",
        arguments: { tab: "colab", refresh: true },
      });
      await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded" });
      await page.evaluate((payload) => {
        (window as unknown as { __hostBridge: { pendingInitialResult: unknown } }).__hostBridge.pendingInitialResult =
          payload;
      }, initialResult);

      const frame = page.frameLocator("#mcp-app-frame");
      await frame.getByTestId("colab-verify-first-launch-btn").waitFor({ timeout: 10_000 });

      // 1. Click colab-verify-first-launch-btn -> opens in-place disclosure card (NO redirect!)
      await frame.getByTestId("colab-verify-first-launch-btn").click();
      await frame.getByTestId("colab-verify-disclosure").waitFor({ timeout: 10_000 });
      assert.equal(await frame.getByTestId("btn-colab-verify-approve").isDisabled(), true);

      // 2. Check confirmation -> click approve once -> stop fails -> RELEASE_PENDING alert shown & locked!
      await frame.getByTestId("ack-colab-verify-once").check();
      assert.equal(await frame.getByTestId("btn-colab-verify-approve").isDisabled(), false);
      await frame.getByTestId("btn-colab-verify-approve").click();
      await frame.getByTestId("colab-verify-release-pending").waitFor({ timeout: 10_000 });
      assert.equal(
        await frame.getByTestId("colab-verify-card").getAttribute("data-execution-unlocked"),
        "false",
      );

      // 3. Reconcile & stop once backend releases -> separate evidence card appears!
      runner.failStopOnce = false;
      await frame.getByTestId("btn-colab-verify-reconcile").click();
      await frame.getByTestId("colab-verify-evidence-card").waitFor({ timeout: 10_000 });
      const modeText = (await frame.getByTestId("colab-verify-evidence-mode").textContent()) ?? "";
      assert.ok(modeText.includes("受控模拟 CLI"));
      assert.equal(
        await frame.getByTestId("colab-verify-card").getAttribute("data-execution-unlocked"),
        "true",
      );

      // 4. Verify 375px zero horizontal overflow & zero sensitive leaks
      const overflow = await frame.locator("body").evaluate((el) => el.scrollWidth > el.clientWidth + 1);
      assert.equal(overflow, false, "375px narrow sidebar must have zero horizontal overflow");
      const bodyText = (await frame.locator("body").textContent()) ?? "";
      assert.equal(detectSensitivePatterns(bodyText).length, 0);
    } finally {
      await browser.close();
      httpServer.close();
      await mcpClient.close().catch(() => undefined);
      await server.close().catch(() => undefined);
      service.close();
      db.close();
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      } catch {
        // Ignore transient Windows handle lock on temp dir
      }
    }
  });
});
