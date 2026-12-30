import assert from "node:assert/strict";
import { createHash } from "node:crypto";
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
  COLAB_PINNED_RELEASE,
  ColabManagedInstaller,
  ColabReadOnlyAdapter,
  createAiStudioAdapter,
  createFlowAdapter,
  makeColabRecognitionSummary,
  type ColabCliRunner,
  type ColabInstallerTransport,
  type ColabNativeRecognitionReport,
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
  <title>R07 Colab Managed Installer Harness</title>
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

function makeReport(
  status: "not_found" | "not_logged_in" | "readonly_only",
  accountVerified: boolean,
): ColabNativeRecognitionReport {
  const checkedAt = "2026-12-30T02:00:00.000Z";
  return {
    recognition: makeColabRecognitionSummary({
      status,
      usageTriState: status === "readonly_only" ? "present" : status === "not_found" ? "no_record" : "query_failed",
      detectedVersion: status === "not_found" ? null : "0.8.1",
      versionCompatibility: status === "not_found" ? "unknown" : "exact_match",
      fingerprint: null,
      permissionScope: accountVerified
        ? {
            authProvider: "oauth2",
            maskedAccountAlias: "demo-account",
            accountVerified: true,
            expiresIn: "3600s",
            hasColaboratoryScope: true,
            hasEmailScope: true,
            readOnlyCheckOnly: true,
          }
        : null,
      platform: "win32",
      evidenceBasedAccepted: status === "readonly_only",
      diagnosticReason: `状态：${status}`,
      nextAction: "测试下一步",
      checkedAt,
      commandsExecuted: status === "not_found" ? [] : ["version"],
    }),
    located:
      status === "not_found"
        ? { found: false, locationLabel: "未检测到本机 colab 可执行文件", checkedHints: ["PATH"] }
        : { found: true, executablePath: "D:\\ManagedFake\\colab.exe", locationLabel: "受管目录", source: "injected" },
    usage: null,
    whoami: null,
    runtimes: [],
    runtimeListStatus: "unknown",
    sampledAt: status === "readonly_only" ? checkedAt : null,
    warnings: [],
  };
}

describe("R07 (#55) Colab managed installer panel UI (SEP-1865 bridge)", () => {
  it("renders disclosure, rollback preserving draft, retry commit, post-login recheck, and 375px zero overflow", async () => {
    assert.ok(fs.existsSync(builtPanelHtmlPath), "build/plugin/bin/panel.html must exist");
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r07-ui-"));
    const db = new HubDatabase(tmpDir);
    const wheelBytes = Buffer.from("r07-ui-synthetic-wheel-0.8.1");
    const wheelSha = createHash("sha256").update(wheelBytes).digest("hex");
    let failHashOnce = true;
    let loggedIn = false;

    const transport: ColabInstallerTransport = {
      async prepareStagingArtifacts(ctx) {
        const exe = path.join(ctx.stagingDir, "colab.exe");
        fs.writeFileSync(exe, "managed-exe", "utf-8");
        return {
          wheelBytes: failHashOnce ? Buffer.from("bad-bytes") : wheelBytes,
          dependencyLockVerified: true,
          resolvedPackageCount: 68,
          executablePath: exe,
        };
      },
      async verifyStagedExecutable() {
        return { ok: true, detectedVersion: "0.8.1", message: "ok" };
      },
    };

    const installer = new ColabManagedInstaller({
      db,
      dataDir: tmpDir,
      transport,
      pinnedRelease: { ...COLAB_PINNED_RELEASE, wheelSha256: wheelSha },
      recognizeFn: async (opts) => {
        if (opts?.explicitExecutablePath) {
          return loggedIn
            ? makeReport("readonly_only", true)
            : makeReport("not_logged_in", false);
        }
        return makeReport("not_found", false);
      },
    });

    const missingRunner: ColabCliRunner = {
      async locate() {
        return { found: false, locationLabel: "未检测到本机 colab 可执行文件", checkedHints: ["PATH"] };
      },
      async exec(_exe, args) {
        return { args, exitCode: 127, stdout: "", stderr: "not found", timedOut: false, durationMs: 1 };
      },
    };

    const service = new HubService({
      db,
      adapters: new AdapterRegistry([
        new ColabReadOnlyAdapter({ runner: missingRunner, platform: "win32" }),
        createFlowAdapter(),
        createAiStudioAdapter(),
      ]),
      colabManagedInstaller: installer,
      colabTargetPlatform: "win32",
    });

    const mcpServer = createHubMcpServer({
      service,
      panelLoader: { panelHtmlPath: builtPanelHtmlPath },
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "r07-ui-host", version: "0.3.0" });
    await Promise.all([mcpServer.connect(serverTransport), client.connect(clientTransport)]);

    const resource = await client.readResource({ uri: "ui://ai-hub/panel.html" });
    const htmlContent = resource.contents[0] as { text?: string; mimeType?: string };
    assert.equal(htmlContent.mimeType, RESOURCE_MIME_TYPE);

    const server = http.createServer((req, res) => {
      if (req.url === "/panel.html") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(htmlContent.text ?? "");
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(buildSimulatedHostHtml());
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;

    const browser = await chromium.launch({
      executablePath: findLocalChromiumExecutable(),
      headless: true,
      args: ["--no-sandbox"],
    });

    try {
      const page = await browser.newPage({ viewport: { width: 375, height: 820 } });
      await page.exposeFunction("__mcpCallTool", async (name: string, args: Record<string, unknown>) =>
        client.callTool({ name, arguments: args }),
      );

      await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded" });
      const initial = await client.callTool({ name: "hub_open", arguments: { tab: "colab" } });
      await page.evaluate((payload) => {
        const w = window as unknown as { __hostBridge: { pendingInitialResult: unknown } };
        w.__hostBridge.pendingInitialResult = payload;
      }, initial);

      const frame = page.frameLocator("#mcp-app-frame");
      await frame.locator('[data-testid="colab-install-connect-btn"]').waitFor();

      // Enter draft duration before clicking install
      await frame.locator("#colab-launch-duration").fill("35");
      await frame.locator('[data-testid="colab-install-connect-btn"]').click();

      // Verify full disclosure card appears with dry-run 68 vs NOT_RUN separation
      await frame.locator('[data-testid="colab-setup-disclosure"]').waitFor();
      const shaText = await frame.locator('[data-testid="colab-setup-sha256"]').innerText();
      assert.ok(shaText.includes(wheelSha));
      const evidenceText = await frame.locator('[data-testid="colab-setup-evidence-split"]').innerText();
      assert.ok(evidenceText.includes("68 个包"));
      assert.ok(evidenceText.includes("NOT_RUN"));

      // Confirm button disabled before explicit checkbox acknowledgment
      assert.equal(await frame.locator('[data-testid="btn-colab-setup-confirm"]').isDisabled(), true);
      await frame.locator("#ack-colab-setup-install").check();
      assert.equal(await frame.locator('[data-testid="btn-colab-setup-confirm"]').isDisabled(), false);

      // 375px zero horizontal overflow check with disclosure open!
      const overflowOpen = await frame.locator("html").evaluate((el) => el.scrollWidth > el.clientWidth + 1);
      assert.equal(overflowOpen, false, "Colab setup disclosure must not overflow horizontally at 375px");

      // First confirm fails SHA-256 -> rollback notice shown & draft preserved!
      await frame.locator('[data-testid="btn-colab-setup-confirm"]').click();
      await frame.locator('[data-testid="colab-setup-rollback-notice"]').waitFor();
      assert.equal(await frame.locator("#colab-launch-duration").inputValue(), "35");

      // Retry with valid wheel bytes -> awaiting login
      failHashOnce = false;
      await frame.locator('[data-testid="btn-colab-setup-retry"]').click();
      await frame.locator("#ack-colab-setup-install").check();
      await frame.locator('[data-testid="btn-colab-setup-confirm"]').click();
      await frame.locator('[data-testid="btn-colab-setup-recheck"]').waitFor();

      // Simulate user completing login -> click recheck -> returns to preserved draft with exec still locked!
      loggedIn = true;
      await frame.locator('[data-testid="btn-colab-setup-recheck"]').click();
      await frame.locator('[data-testid="colab-setup-receipt"]').waitFor();
      const badge = await frame.locator('[data-testid="colab-setup-status-badge"]').innerText();
      assert.ok(badge.includes("只读就绪"));
      assert.equal(await frame.locator("#colab-launch-duration").inputValue(), "35");
      assert.equal(await frame.locator('[data-testid="btn-colab-launch-runtime"]').count(), 0);

      const panelBodyText = await frame.locator("body").innerText();
      assert.equal(detectSensitivePatterns(panelBodyText).length, 0);

      // Check 375px zero horizontal overflow in final installed state
      const overflowFinal = await frame.locator("html").evaluate((el) => el.scrollWidth > el.clientWidth + 1);
      assert.equal(overflowFinal, false, "Colab setup installed state must not overflow horizontally at 375px");
    } finally {
      await browser.close();
      server.close();
      await client.close();
      await mcpServer.close();
      service.aiStudio.store.close?.();
      db.close();
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {
        // Ignore transient Windows WAL handle cleanup in temp dir
      }
    }
  });
});
