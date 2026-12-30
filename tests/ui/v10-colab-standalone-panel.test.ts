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
  ColabCombinedStepDriver,
  ColabLongJobDriver,
  ColabReadOnlyAdapter,
  ColabRuntimeLedger,
  ColabShortJobDriver,
  ColabStandaloneRuntimeDriver,
  ColabStartEligibilityEvaluator,
  ProcessColabExecRunner,
  createAiStudioAdapter,
  createFlowAdapter,
  recordControlledVerificationEvidenceForTest,
} from "../../src/adapters/index.js";
import { parseColabWhoamiOutput } from "../../src/adapters/colab/parser.js";
import { PolicyEngine } from "../../src/policy/index.js";
import { createHubMcpServer } from "../../src/server/mcp-server.js";
import { HubService } from "../../src/server/snapshot.js";
import { HubDatabase } from "../../src/storage/index.js";
import { CompositeStepDriver, SimulatedStepDriver } from "../../src/worker/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const builtPanelHtmlPath = path.join(repoRoot, "build", "plugin", "bin", "panel.html");
const fakeCliPath = path.join(repoRoot, "tests", "fixtures", "fake-colab-cli.mjs");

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
  throw new Error("未在本机找到 Chrome/Edge 可执行文件");
}

function buildHostHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>V10 Colab Standalone Harness</title>
  <style>html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden}#mcp-app-frame{width:100%;height:100%;border:0;display:block}</style>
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
          frame.contentWindow.postMessage({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: initial }, "*");
        }
        return;
      }
      if (msg.method === "tools/call") {
        try {
          const result = await window.__mcpCallTool(msg.params.name, msg.params.arguments || {});
          frame.contentWindow.postMessage({ jsonrpc: "2.0", id: msg.id, result }, "*");
        } catch (err) {
          frame.contentWindow.postMessage({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: String(err && err.message || err) } }, "*");
        }
        return;
      }
    });
  </script>
</body>
</html>`;
}

describe("V10 (#30) Standalone Colab panel UI (MCP Apps headless Chromium)", () => {
  it("supports hardware/highMem selection, unverified block, zero-spend estimate, launch, countdown, inline early-stop risk confirmation & verify_release", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-v10-ui-"));
    const stateFile = path.join(tmpDir, "fake-colab-state.json");
    fs.writeFileSync(
      stateFile,
      JSON.stringify(
        {
          version: "0.8.1",
          email: "v10.ui@example.test",
          authProvider: "oauth2",
          balanceCu: 60,
          burnRatePerActive: 2.0,
          sessions: [],
          invocations: [],
          behaviors: {},
        },
        null,
        2,
      ),
      "utf-8",
    );

    const runner = new ProcessColabExecRunner({
      locateOptions: { explicitExecutablePath: fakeCliPath },
      env: { ...process.env, FAKE_COLAB_STATE_FILE: stateFile },
    });
    const whoRes = await runner.exec(fakeCliPath, ["whoami"], { timeoutMs: 5000 });
    const parsedWho = parseColabWhoamiOutput(whoRes.stdout);
    assert.equal(parsedWho.ok, true);
    const tagMatch = /#([0-9a-f]{4,6})\b/i.exec(parsedWho.data.maskedAccountAlias);
    const policyAlias = tagMatch ? `Colab主号 #${tagMatch[1]}` : "Colab主号";

    const db = new HubDatabase(tmpDir);
    const runtimeLedger = new ColabRuntimeLedger(db);
    const policyEngine = new PolicyEngine({ db });
    const shortDriver = new ColabShortJobDriver({
      db,
      policyEngine,
      runtimeLedger,
      runner,
      targetPlatform: "win32",
    });
    const eligibilityEvaluator = new ColabStartEligibilityEvaluator({
      db,
      policyEngine,
      runner,
      allowControlledTestEvidence: true,
    });
    const longDriver = new ColabLongJobDriver({
      db,
      policyEngine,
      runtimeLedger,
      eligibilityEvaluator,
      runner,
      targetPlatform: "win32",
    });
    const standaloneDriver = new ColabStandaloneRuntimeDriver({
      db,
      policyEngine,
      runtimeLedger,
      eligibilityEvaluator,
      runner,
      targetPlatform: "win32",
    });
    const colabCombined = new ColabCombinedStepDriver({
      shortDriver,
      longDriver,
      runtimeLedger,
      standaloneDriver,
    });
    const stepDriver = new CompositeStepDriver({
      fallback: new SimulatedStepDriver(),
      drivers: { colab: colabCombined },
      shouldRoute: ({ platform, step }) =>
        platform === "colab" && step?.action === "colab:provision_runtime",
    });

    const adapters = new AdapterRegistry([
      new ColabReadOnlyAdapter({
        runner,
        ownedRuntimeLookup: runtimeLedger.asOwnedRuntimeLookup(),
        freshTtlMs: 0,
      }),
      createFlowAdapter(),
      createAiStudioAdapter(),
    ]);
    const service = new HubService({
      db,
      adapters,
      policyEngine,
      stepDriver,
      colabRuntimeLedger: runtimeLedger,
      colabStandaloneDriver: standaloneDriver,
      colabEligibilityEvaluator: eligibilityEvaluator,
      colabTargetPlatform: "win32",
    });
    const server = createHubMcpServer({
      service,
      panelLoader: { panelHtmlPath: builtPanelHtmlPath },
    });

    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "V10UiHost", version: "1.0.0" }, { capabilities: {} });
    await server.connect(st);
    await client.connect(ct);

    const panelRes = await client.readResource({ uri: "ui://ai-hub/panel.html" });
    const htmlContent = (panelRes.contents[0] as { text: string; mimeType?: string }).text;
    assert.equal((panelRes.contents[0] as { mimeType?: string }).mimeType, RESOURCE_MIME_TYPE);

    const httpServer = http.createServer((req, res) => {
      if (req.url === "/panel.html") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(htmlContent);
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(buildHostHtml());
    });
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const port = (httpServer.address() as AddressInfo).port;

    const browser = await chromium.launch({
      executablePath: findLocalChromiumExecutable(),
      headless: true,
    });
    const pageErrors: string[] = [];

    try {
      const page = await browser.newPage({ viewport: { width: 375, height: 820 } });
      page.on("pageerror", (err) => pageErrors.push(err.message));

      const calledTools: string[] = [];
      await page.exposeFunction("__mcpCallTool", async (name: string, args: Record<string, unknown>) => {
        calledTools.push(name);
        return await client.callTool({ name, arguments: args });
      });

      const initialOpen = await client.callTool({
        name: "hub_open",
        arguments: { refresh: true },
      });

      await page.addInitScript((initResult) => {
        window.addEventListener("DOMContentLoaded", () => {
          const bridge = (window as unknown as { __hostBridge?: { pendingInitialResult: unknown } })
            .__hostBridge;
          if (bridge) bridge.pendingInitialResult = initResult;
        });
      }, initialOpen);
      await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded" });

      const frame = page.frameLocator("#mcp-app-frame");
      await frame.locator("#tab-colab").click();
      await frame.locator('[data-testid="colab-standalone-launch-form"]').waitFor({ state: "visible", timeout: 10000 });

      // 1. Unverified Windows state (0.3 R01 contract): launch button MUST NOT appear; in-place verify step & warning visible!
      assert.equal(await frame.locator('[data-testid="btn-colab-launch-runtime"]').count(), 0);
      await frame.locator('[data-testid="colab-verify-first-launch-btn"]').waitFor({ state: "visible" });
      await frame.locator('[data-testid="colab-win-unverified-block"]').waitFor({ state: "visible" });

      // TPU disables high-memory toggle
      await frame.locator('[data-testid="select-colab-launch-hardware"]').selectOption("tpu");
      assert.equal(await frame.locator('[data-testid="toggle-colab-launch-highmem"]').isDisabled(), true);

      // Select T4 + highMem & click zero-spend estimate!
      await frame.locator('[data-testid="select-colab-launch-hardware"]').selectOption("t4");
      await frame.locator('[data-testid="toggle-colab-launch-highmem"]').check();
      assert.equal(await frame.locator('[data-testid="colab-launch-rate"]').textContent(), "2.60 CU/h");

      await frame.locator('[data-testid="btn-colab-preview-runtime"]').click();
      await frame.locator('[data-testid="colab-standalone-preview-result"]').waitFor({ state: "visible" });
      assert.ok(calledTools.includes("hub_plan"));

      // 2. Now authorize policy in backend and refresh panel
      const globalProjId = (
        initialOpen.structuredContent as unknown as {
          activeProject?: { projectId: string };
          snapshot?: { activeProject?: { projectId: string } };
        }
      ).activeProject?.projectId ?? "proj_000000000000";
      const prop = policyEngine.handlePolicyRequest(
        {
          action: "propose",
          projectId: globalProjId,
          reason: "V10 UI test auth",
          changes: {
            accountAlias: policyAlias,
            allowedPlatforms: ["colab"],
            allowedActions: ["colab:inspect", "colab:provision_runtime"],
            colab: {
              cu: { accountCycleLimit: 30, projectLimit: 30, taskLimit: 10, safetyMargin: 0.5 },
              durationMinutes: { accountCycleLimit: 120, projectLimit: 120, taskLimit: 60 },
              maxConcurrentRuntimes: 2,
              allowedHardware: ["cpu", "t4"],
              windowsExecutionVerified: true,
              minReclaimMarginMinutes: 2,
            },
          },
        },
        "agent",
      );
      if (prop.proposal) {
        policyEngine.confirmPolicyProposal({
          projectId: globalProjId,
          proposalId: prop.proposal.proposalId,
          basePolicyVersion: prop.policyVersion,
          decision: "approve",
          challengeToken: prop.proposal.challengeToken,
        });
      }
      recordControlledVerificationEvidenceForTest(db, {
        projectId: globalProjId,
        accountAlias: policyAlias,
        executablePath: fakeCliPath,
        cliVersion: "0.8.1",
        verificationMode: "controlled_fake_cli",
      });

      await frame.locator('[data-testid="btn-colab-refresh"]').click();
      await page.waitForFunction(
        () => {
          const ifr = document.getElementById("mcp-app-frame") as HTMLIFrameElement | null;
          const btn = ifr?.contentDocument?.querySelector('[data-testid="btn-colab-launch-runtime"]') as
            | HTMLButtonElement
            | null;
          return btn !== null && !btn.disabled;
        },
        null,
        { timeout: 5000 },
      );

      // 3. Launch standalone runtime!
      await frame.locator('[data-testid="btn-colab-launch-runtime"]').click();
      await frame.locator('[data-testid="colab-standalone-runtimes"]').waitFor({ state: "visible" });
      assert.ok(calledTools.includes("hub_app_submit_manual"));

      const runtimeCard = frame.locator('li[data-testid^="colab-standalone-runtime-"]').first();
      const cardTestId = await runtimeCard.getAttribute("data-testid");
      assert.ok(cardTestId);
      const rtId = cardTestId.replace("colab-standalone-runtime-", "");
      const cardStatus = await runtimeCard.getAttribute("data-status");
      assert.equal(cardStatus, "active", `expected active card, got ${cardStatus}: ${await runtimeCard.textContent()}`);

      const countdownText = await frame
        .locator(`[data-testid="colab-runtime-countdown-${rtId}"]`)
        .textContent();
      assert.ok(countdownText && countdownText.includes("自动释放倒计时"));

      // 4. Open inline early-stop risk confirmation & check confirm button disabled until ack checked!
      await frame.locator(`[data-testid="btn-colab-early-stop-${rtId}"]`).click();
      await frame.locator(`[data-testid="colab-early-stop-confirm-${rtId}"]`).waitFor({ state: "visible" });
      assert.equal(
        await frame.locator(`[data-testid="btn-confirm-colab-early-stop-${rtId}"]`).isDisabled(),
        true,
      );

      // Simulate stop leaving runtime alive -> RELEASE_PENDING shows "核实释放结果"!
      const fakeSt = JSON.parse(fs.readFileSync(stateFile, "utf-8")) as Record<string, unknown>;
      fakeSt.behaviors = { stopLeavesRuntimeAlive: true };
      fs.writeFileSync(stateFile, JSON.stringify(fakeSt, null, 2), "utf-8");

      await frame.locator(`[data-testid="ack-colab-early-stop-${rtId}"]`).check();
      await frame.locator(`[data-testid="btn-confirm-colab-early-stop-${rtId}"]`).click();
      await frame.locator(`[data-testid="btn-colab-verify-release-${rtId}"]`).waitFor({ state: "visible" });

      // Clear fault & click verify_release -> status becomes released_verified!
      fakeSt.behaviors = {};
      fs.writeFileSync(stateFile, JSON.stringify(fakeSt, null, 2), "utf-8");
      await frame.locator(`[data-testid="btn-colab-verify-release-${rtId}"]`).click();
      await page.waitForFunction(
        (id) => {
          const ifr = document.getElementById("mcp-app-frame") as HTMLIFrameElement | null;
          const badge = ifr?.contentDocument?.querySelector(
            `[data-testid="colab-standalone-status-${id}"]`,
          );
          return badge?.textContent?.includes("已核实释放");
        },
        rtId,
        { timeout: 5000 },
      );

      // Verify zero horizontal overflow at 375px width
      const hasOverflow = await page.evaluate(() => {
        const ifr = document.getElementById("mcp-app-frame") as HTMLIFrameElement | null;
        const doc = ifr?.contentDocument?.documentElement;
        return doc ? doc.scrollWidth > doc.clientWidth + 1 : false;
      });
      assert.equal(hasOverflow, false);
      assert.deepEqual(pageErrors, []);
    } finally {
      await browser.close();
      httpServer.close();
      await client.close();
      await server.close();
      db.close();
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      } catch {
        // Ignore transient Windows lock on temp dir cleanup
      }
    }
  });
});
