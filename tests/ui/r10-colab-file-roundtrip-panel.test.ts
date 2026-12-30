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
  ColabRealFileRoundtripService,
  createAiStudioAdapter,
  createFlowAdapter,
  ensureColabDailyRuntimeSchema,
  parseColabWhoamiOutput,
  type ColabCliExecOptions,
  type ColabCliExecResult,
  type ColabCliLocateResult,
  type ColabCliRunner,
} from "../../src/adapters/index.js";
import { PolicyEngine } from "../../src/policy/index.js";
import { createHubMcpServer } from "../../src/server/mcp-server.js";
import { HubService, PANEL_RESOURCE_URI } from "../../src/server/snapshot.js";
import { GLOBAL_TOOLBOX_PROJECT_ID, detectSensitivePatterns } from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";
import { setDefaultSaveDir } from "../../src/workspace/index.js";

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
  <title>R10 Colab File Roundtrip Harness</title>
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

class UiR10FakeRunner implements ColabCliRunner {
  email = ["ui-r10", "example.invalid"].join("@");

  async locate(): Promise<ColabCliLocateResult> {
    return {
      found: true,
      executablePath: "C:\\fake-bin\\colab.exe",
      locationLabel: "受控模拟 google-colab-cli 0.8.1",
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
      return { args: [...args], exitCode: 0, stdout: "Version: 0.8.1\n", stderr: "", timedOut: false, durationMs: 4 };
    }
    if (sub === "whoami") {
      return {
        args: [...args],
        exitCode: 0,
        stdout: `Auth provider: oauth2\nEmail: ${this.email}\nExpires in: 3600s\nScopes:\n- https://www.googleapis.com/auth/colaboratory\n`,
        stderr: "",
        timedOut: false,
        durationMs: 4,
      };
    }
    if (sub === "usage") {
      return {
        args: [...args],
        exitCode: 0,
        stdout: "Current balance: 25.00 compute units\nUsage rate: 1.96/hr\nActive assignments: 1\n",
        stderr: "",
        timedOut: false,
        durationMs: 4,
      };
    }
    if (sub === "sessions") {
      return {
        args: [...args],
        exitCode: 0,
        stdout: "[aihub-daily-uir10] m-s-hub-ui10 | Hardware: T4 | Shape: Standard | Variant: GPU\n",
        stderr: "",
        timedOut: false,
        durationMs: 4,
      };
    }
    if (sub === "ls") {
      return {
        args: [...args],
        exitCode: 0,
        stdout: "outputs/\nmetrics.csv\n",
        stderr: "",
        timedOut: false,
        durationMs: 4,
      };
    }
    return { args: [...args], exitCode: 2, stdout: "", stderr: "unsupported", timedOut: false, durationMs: 4 };
  }
}

describe("R10 (#58) Colab file roundtrip panel UI via SEP-1865 bridge", () => {
  it("renders plain-text ls unknown metadata badges, independent Drive toggle, zero literal NOT_RUN, and 375px zero overflow", async () => {
    assert.ok(fs.existsSync(builtPanelHtmlPath), "build/plugin/bin/panel.html must exist");
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r10-ui-"));
    const dataDir = path.join(tmpRoot, "data");
    const toolboxDir = path.join(tmpRoot, "toolbox");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(toolboxDir, { recursive: true });

    const db = new HubDatabase(dataDir);
    db.ensureGlobalToolboxProject();
    setDefaultSaveDir(db, toolboxDir);
    ensureColabDailyRuntimeSchema(db);

    const runner = new UiR10FakeRunner();
    const who = await runner.exec("fake", ["whoami"]);
    const parsedWho = parseColabWhoamiOutput(who.stdout);
    assert.equal(parsedWho.ok, true);
    const tag = /#([0-9a-f]{4,6})\b/i.exec(parsedWho.data.maskedAccountAlias);
    const alias = tag ? `Colab主号 #${tag[1]}` : "Colab主号";

    const policyEngine = new PolicyEngine({ db });
    const proposed = policyEngine.handlePolicyRequest(
      {
        action: "propose",
        projectId: GLOBAL_TOOLBOX_PROJECT_ID,
        reason: "R10 UI 测试授权",
        changes: {
          accountAlias: alias,
          allowedPlatforms: ["colab"],
          addAllowedInputDirs: [{ path: toolboxDir, label: "已授权输入" }],
        },
      },
      "agent",
    );
    assert.ok(proposed.proposal);
    policyEngine.confirmPolicyProposal({
      projectId: GLOBAL_TOOLBOX_PROJECT_ID,
      proposalId: proposed.proposal.proposalId,
      basePolicyVersion: proposed.policyVersion,
      challengeToken: proposed.proposal.challengeToken,
      decision: "approve",
    });
    const nowIso = "2026-12-30T03:00:00.000Z";
    db.getConnection()
      .prepare(
        `INSERT INTO colab_daily_runtimes (
          runtime_id, project_id, request_key, session_name, server_endpoint, account_alias,
          requested_hardware, actual_hardware, requested_memory_tier, effective_memory_tier,
          ownership, status, duration_minutes, reclaim_margin_minutes, cu_rate_upper_bound,
          estimated_cu_upper_bound, pre_launch_baseline_json, started_at, scheduled_stop_at,
          next_action, updated_at
        ) VALUES ('rt_ui_r10', ?, 'req_ui10', 'aihub-daily-uir10', 'm-s-hub-ui10', ?, 't4', 'T4',
          'standard', 'standard', 'hub_owned', 'active', 30, 2, 1.96, 0.98, '[]', ?, '2026-12-30T03:30:00.000Z', '', ?)`,
      )
      .run(GLOBAL_TOOLBOX_PROJECT_ID, alias, nowIso, nowIso);

    const colabFileRoundtripService = new ColabRealFileRoundtripService({
      db,
      policyEngine,
      runner,
      clock: () => new Date(nowIso),
    });

    const service = new HubService({
      db,
      policyEngine,
      colabFileRoundtripService,
      adapters: new AdapterRegistry([
        new ColabReadOnlyAdapter({ runner }),
        createFlowAdapter(),
        createAiStudioAdapter(undefined),
      ]),
    });

    const mcpServer = createHubMcpServer({
      service,
      panelLoader: { panelHtmlPath: builtPanelHtmlPath },
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await mcpServer.connect(serverTransport);
    const mcpClient = new Client({ name: "r10-ui-host", version: "0.3.0" });
    await mcpClient.connect(clientTransport);

    const res = await mcpClient.readResource({ uri: PANEL_RESOURCE_URI });
    const panelContent = res.contents[0] as { text?: string; mimeType?: string };
    assert.equal(panelContent.mimeType, RESOURCE_MIME_TYPE);
    const panelHtml = panelContent.text ?? "";

    const httpServer = http.createServer((req, resp) => {
      if (req.url === "/panel.html") {
        resp.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        resp.end(panelHtml);
        return;
      }
      resp.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      resp.end(buildSimulatedHostHtml());
    });
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const port = (httpServer.address() as AddressInfo).port;

    const browser = await chromium.launch({
      executablePath: findLocalChromiumExecutable(),
      headless: true,
    });

    try {
      const context = await browser.newContext({ viewport: { width: 375, height: 820 } });
      const page = await context.newPage();

      await page.exposeFunction(
        "__mcpCallTool",
        async (name: string, args: Record<string, unknown>) => {
          return mcpClient.callTool({ name, arguments: args });
        },
      );

      await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded" });
      const initialTool = await mcpClient.callTool({ name: "hub_status", arguments: {} });
      await page.evaluate((payload) => {
        const w = window as unknown as { __hostBridge?: { pendingInitialResult?: unknown } };
        if (w.__hostBridge) w.__hostBridge.pendingInitialResult = payload;
      }, initialTool);

      const frame = page.frameLocator("#mcp-app-frame");
      await frame.locator("#tab-colab").waitFor({ state: "visible", timeout: 10000 });
      await frame.locator("#tab-colab").click();

      const card = frame.locator('[data-testid="colab-r10-card"]');
      await card.waitFor({ state: "visible", timeout: 10000 });

      // Click plain-text ls button
      await frame.locator('[data-testid="btn-colab-r10-ls"]').click();
      await frame.locator('[data-testid="colab-r10-entry-metrics.csv"]').waitFor({ state: "visible", timeout: 10000 });

      // Assert honest unknown badges are rendered
      const metaText = await frame.locator('[data-testid="colab-r10-meta-metrics.csv"]').innerText();
      assert.match(metaText, /未知（不伪造）/);
      assert.match(metaText, /大小/);
      assert.match(metaText, /哈希/);
      assert.match(metaText, /软链接/);

      // Drive toggle defaults unchecked and local button remains enabled
      const driveToggle = frame.locator('[data-testid="colab-r10-drive-auth-toggle"]');
      assert.equal(await driveToggle.isChecked(), false);
      assert.equal(await frame.locator('[data-testid="btn-colab-r10-dl-metrics.csv"]').isEnabled(), true);

      // Toggle Drive auth independently on -> click triggers server call, badge updates only after server confirms
      await driveToggle.click();
      await frame
        .locator('[data-testid="colab-r10-drive-badge"]')
        .filter({ hasText: "已独立授权" })
        .waitFor({ state: "visible", timeout: 10000 });
      assert.equal(await driveToggle.isChecked(), true);
      const badgeAfter = await frame.locator('[data-testid="colab-r10-drive-badge"]').innerText();
      assert.match(badgeAfter, /已独立授权/);

      // No literal NOT_RUN anywhere in visible UI text
      const visibleText = await frame.locator("body").innerText();
      assert.equal(visibleText.includes("NOT_RUN"), false, "Visible panel text must NOT contain literal NOT_RUN");
      assert.equal(detectSensitivePatterns(visibleText).length, 0);

      // 375px zero horizontal overflow
      const overflow = await frame.locator("html").evaluate((el) => ({
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
      }));
      assert.ok(
        overflow.scrollWidth <= overflow.clientWidth + 1,
        `Expected zero horizontal overflow at 375px, got scrollWidth=${overflow.scrollWidth} clientWidth=${overflow.clientWidth}`,
      );
    } finally {
      await browser.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      await mcpClient.close();
      await mcpServer.close();
      db.close();
      try {
        fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 });
      } catch {
        // Ignore transient Windows file lock during temp cleanup
      }
    }
  });
});
