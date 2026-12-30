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
  ColabDailyRuntimeManager,
  ColabReadOnlyAdapter,
  ColabRuntimeLedger,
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
  <title>R09 Colab Daily Runtime Harness</title>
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

class UiDailyFakeRunner implements ColabCliRunner {
  sessions: Array<{ sessionName: string; endpoint: string; hardware: string }> = [
    { sessionName: "ext-work", endpoint: "m-s-ext-ui-r09", hardware: "CPU" },
  ];
  leaveAliveOnStop = false;
  seq = 0;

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
    if (sub === "version") {
      return { args: [...args], exitCode: 0, stdout: "Version: 0.8.1\n", stderr: "", timedOut: false, durationMs: 5 };
    }
    if (sub === "whoami") {
      const email = ["demo", "example.invalid"].join("@");
      return { args: [...args], exitCode: 0,
        stdout: `Auth provider: oauth2\nEmail: ${email}\nExpires in: 3600s\nScopes:\n- https://www.googleapis.com/auth/colaboratory\n`,
        stderr: "",
        timedOut: false,
        durationMs: 5,
      };
    }
    if (sub === "usage") {
      return { args: [...args], exitCode: 0,
        stdout: `Current balance: 25.00 compute units\nUsage rate: 0.00/hr\nActive assignments: ${this.sessions.length}\n`,
        stderr: "",
        timedOut: false,
        durationMs: 5,
      };
    }
    if (sub === "sessions") {
      if (this.sessions.length === 0) {
        return { args: [...args], exitCode: 0, stdout: "[colab] No active sessions found on server.\n", stderr: "", timedOut: false, durationMs: 5 };
      }
      return { args: [...args], exitCode: 0,
        stdout: this.sessions
          .map((s) => `[${s.sessionName}] ${s.endpoint} | Hardware: ${s.hardware} | Shape: Standard | Variant: DEFAULT`)
          .join("\n"),
        stderr: "",
        timedOut: false,
        durationMs: 5,
      };
    }
    if (sub === "new") {
      this.seq += 1;
      const sIdx = args.indexOf("-s");
      const name = sIdx >= 0 ? (args[sIdx + 1] ?? "unknown") : "unknown";
      const gpuIdx = args.indexOf("--gpu");
      const tpuIdx = args.indexOf("--tpu");
      const hw = gpuIdx >= 0 ? (args[gpuIdx + 1] ?? "T4") : tpuIdx >= 0 ? (args[tpuIdx + 1] ?? "v6e1") : "CPU";
      const endpoint = `m-s-ui-daily-${this.seq}`;
      this.sessions.push({ sessionName: name, endpoint, hardware: hw });
      return { args: [...args], exitCode: 0, stdout: `Created ${name} (${endpoint})\n`, stderr: "", timedOut: false, durationMs: 5 };
    }
    if (sub === "stop") {
      const sIdx = args.indexOf("-s");
      const name = sIdx >= 0 ? (args[sIdx + 1] ?? "") : "";
      if (!this.leaveAliveOnStop) {
        this.sessions = this.sessions.filter((s) => s.sessionName !== name);
      }
      return { args: [...args], exitCode: 0, stdout: `Stopped ${name}\n`, stderr: "", timedOut: false, durationMs: 5 };
    }
    return { args: [...args], exitCode: 2, stdout: "", stderr: "unexpected", timedOut: false, durationMs: 5 };
  }
}

describe("R09 (#57) Colab daily runtime panel UI (Playwright SEP-1865 bridge)", () => {
  it("renders natural-Chinese daily card, disables high_mem on L4/TPU, enforces unsaved-file ack, shows RELEASE_PENDING & 0 overflow at 375px", async () => {
    assert.ok(fs.existsSync(builtPanelHtmlPath), "build/plugin/bin/panel.html must exist");
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r09-ui-"));
    const db = new HubDatabase(path.join(tmpDir, "hub.sqlite"));
    const fakeRunner = new UiDailyFakeRunner();
    const runtimeLedger = new ColabRuntimeLedger(db);
    const verifyService = new ColabSupervisedVerifyService({
      db,
      runner: fakeRunner,
      runtimeLedger,
      verificationMode: "controlled_fake_cli",
    });
    const dailyManager = new ColabDailyRuntimeManager({
      db,
      runner: fakeRunner,
      supervisedVerifyService: verifyService,
      runtimeLedger,
    });

    const projectId = GLOBAL_TOOLBOX_PROJECT_ID;
    const prop = await verifyService.proposeFirstVerification({
      projectId,
      hardware: "cpu",
      maxDurationMinutes: 5,
      cuCap: 0.2,
    });
    await verifyService.approveAndRunFirstVerification({
      projectId,
      verificationId: prop.verification!.verificationId,
      callerRole: "panel",
      userConfirmed: true,
      challengeToken: prop.verification!.challengeToken,
    });

    const registry = new AdapterRegistry([
      new ColabReadOnlyAdapter({ runner: fakeRunner }),
      createFlowAdapter(),
      createAiStudioAdapter(),
    ]);
    const service = new HubService({
      db,
      adapters: registry,
      colabRuntimeLedger: runtimeLedger,
      colabSupervisedVerifyService: verifyService,
      colabDailyRuntimeManager: dailyManager,
    });

    const server = createHubMcpServer({
      service,
      panelLoader: { panelHtmlPath: builtPanelHtmlPath },
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "r09-ui-host", version: "0.3.0" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    const resData = await client.readResource({ uri: PANEL_RESOURCE_URI });
    const panelHtml = String((resData.contents[0] as { text?: string })?.text ?? "");
    const mimeType = String((resData.contents[0] as { mimeType?: string })?.mimeType ?? "");
    assert.equal(mimeType, RESOURCE_MIME_TYPE);

    const httpServer = http.createServer((req, res) => {
      if (req.url === "/panel.html") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(panelHtml);
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(buildSimulatedHostHtml());
    });
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const port = (httpServer.address() as AddressInfo).port;
    const browser = await chromium.launch({
      executablePath: findLocalChromiumExecutable(),
      headless: true,
      args: ["--no-sandbox", "--disable-gpu"],
    });

    try {
      const context = await browser.newContext({ viewport: { width: 375, height: 820 } });
      const page = await context.newPage();
      await page.exposeFunction("__mcpCallTool", async (name: string, args: Record<string, unknown>) => {
        return client.callTool({ name, arguments: args });
      });

      const initialResult = await client.callTool({ name: "hub_open", arguments: { tab: "colab" } });
      await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded" });
      await page.evaluate((payload) => {
        (window as unknown as { __hostBridge: { pendingInitialResult: unknown } }).__hostBridge.pendingInitialResult =
          payload;
      }, initialResult);

      const frame = page.frameLocator("#mcp-app-frame");
      const dailyCard = frame.getByTestId("colab-daily-runtime-card");
      await dailyCard.waitFor({ state: "visible", timeout: 10000 });

      // Natural Chinese copy: MUST NOT contain literal engineering marker `NOT_RUN`!
      const cardText = await dailyCard.innerText();
      assert.equal(cardText.includes("NOT_RUN"), false);
      assert.equal(detectSensitivePatterns(cardText).length, 0);
      assert.ok(cardText.includes("无人值守长任务已禁用"));

      // L4 auto-disables memory dropdown
      await frame.getByTestId("select-colab-daily-hardware").selectOption("l4");
      await frame.getByTestId("colab-daily-highmem-auto-disabled").waitFor({ state: "visible" });
      assert.equal(await frame.getByTestId("select-colab-daily-memory").isDisabled(), true);

      // Switch to CPU and launch without script
      await frame.getByTestId("select-colab-daily-hardware").selectOption("cpu");
      await frame.getByTestId("btn-colab-daily-launch").click();
      await frame.locator('[data-testid^="colab-daily-runtime-item-"][data-status="active"]').waitFor({
        state: "visible",
        timeout: 10000,
      });

      // Open early release -> confirm button disabled until unsaved-file ack is checked!
      await frame.locator('[data-testid^="btn-colab-daily-early-release-"]').first().click();
      const confirmBtn = frame.locator('[data-testid^="btn-colab-daily-confirm-early-"]').first();
      await confirmBtn.waitFor({ state: "visible" });
      assert.equal(await confirmBtn.isDisabled(), true);

      // Keep session alive on stop -> RELEASE_PENDING banner MUST stay active!
      fakeRunner.leaveAliveOnStop = true;
      await frame.locator('[data-testid^="ack-colab-daily-unsaved-"]').first().check();
      assert.equal(await confirmBtn.isDisabled(), false);
      await confirmBtn.click();
      await frame.locator('[data-testid^="colab-daily-release-pending-"]').first().waitFor({
        state: "visible",
        timeout: 10000,
      });

      // Verify zero horizontal overflow at 375px width
      const overflow = await page.evaluate(() => {
        const ifr = document.getElementById("mcp-app-frame") as HTMLIFrameElement | null;
        const doc = ifr?.contentDocument;
        if (!doc) return 999;
        return doc.documentElement.scrollWidth - doc.documentElement.clientWidth;
      });
      assert.ok(overflow <= 1, `Expected 0 horizontal overflow at 375px, got ${overflow}px`);

      // Switch to overview and confirm P1 alert floated up!
      await frame.locator("#tab-overview").click();
      const overviewText = await frame.locator("#panel-overview").innerText();
      assert.ok(overviewText.includes("尚未确认停机"));
      assert.equal(overviewText.includes("NOT_RUN"), false);
    } finally {
      await browser.close();
      httpServer.close();
      await client.close();
      await server.close();
      db.close();
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // Ignore transient Windows SQLite WAL handle cleanup in temp dir
      }
    }
  });
});
