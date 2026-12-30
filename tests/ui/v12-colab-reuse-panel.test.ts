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
  AiStudioStore,
  ColabCombinedStepDriver,
  ColabLongJobDriver,
  ColabRuntimeHandoffLedger,
  ColabRuntimeLedger,
  ColabRuntimeReuseDriver,
  ColabShortJobDriver,
  ColabStandaloneRuntimeDriver,
  ColabStartEligibilityEvaluator,
  ProcessColabExecRunner,
  createAiStudioAdapter,
  createColabAdapter,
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
  <title>V12 Colab Reuse Harness</title>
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
      if (msg.method === "ui/open-link") {
        frame.contentWindow.postMessage({ jsonrpc: "2.0", id: msg.id, result: {} }, "*");
      }
    });
  </script>
</body>
</html>`;
}

describe("V12 (#32) Colab manual runtime reuse & 3-verb control panel UI", () => {
  it("renders reuse section, reports honest unsupported interrupt/restart feedback, hands off to Agent keeping deadline, and fits 375px cleanly", async () => {
    assert.ok(fs.existsSync(builtPanelHtmlPath), "built panel.html must exist");
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-v12-ui-"));
    const dataDir = path.join(tmpRoot, "data");
    const stateFile = path.join(tmpRoot, "fake-colab-state.json");
    const pyScript = path.join(tmpRoot, "ui_smoke.py");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(pyScript, "print('ui reuse')\n", "utf-8");
    fs.writeFileSync(
      stateFile,
      JSON.stringify(
        {
          version: "0.8.1",
          email: "v12.ui@example.test",
          authProvider: "oauth2",
          balanceCu: 60,
          burnRatePerActive: 1.96,
          sessions: [],
          invocations: [],
          behaviors: {},
        },
        null,
        2,
      ),
      "utf-8",
    );

    const db = new HubDatabase(dataDir);
    const clock = () => new Date("2026-12-29T08:00:00.000Z");
    const runtimeLedger = new ColabRuntimeLedger(db);
    const handoffLedger = new ColabRuntimeHandoffLedger(db);
    const policyEngine = new PolicyEngine({ db, clock });
    const runner = new ProcessColabExecRunner({
      locateOptions: { explicitExecutablePath: fakeCliPath },
      env: { ...process.env, FAKE_COLAB_STATE_FILE: stateFile },
    });
    const probe = await runner.exec(fakeCliPath, ["whoami"], { timeoutMs: 5000 });
    const parsed = parseColabWhoamiOutput(probe.stdout);
    assert.ok(parsed.ok);
    const tag = /#([0-9a-f]{4,6})/i.exec(parsed.data.maskedAccountAlias)?.[1] ?? "0000";
    const alias = `Colab主号 #${tag}`;

    const eligibilityEvaluator = new ColabStartEligibilityEvaluator({
      db,
      policyEngine,
      runner,
      allowControlledTestEvidence: true,
      clock,
    });
    const standaloneDriver = new ColabStandaloneRuntimeDriver({
      db,
      policyEngine,
      runtimeLedger,
      eligibilityEvaluator,
      runner,
      targetPlatform: "win32",
      clock,
    });
    const reuseDriver = new ColabRuntimeReuseDriver({
      db,
      policyEngine,
      runtimeLedger,
      standaloneDriver,
      handoffLedger,
      runner,
      targetPlatform: "win32",
      clock,
    });
    const colabCombined = new ColabCombinedStepDriver({
      shortDriver: new ColabShortJobDriver({ db, policyEngine, runtimeLedger, runner, targetPlatform: "win32", clock }),
      longDriver: new ColabLongJobDriver({ db, policyEngine, runtimeLedger, runner, targetPlatform: "win32", clock }),
      runtimeLedger,
      standaloneDriver,
      reuseDriver,
    });
    const stepDriver = new CompositeStepDriver({
      fallback: new SimulatedStepDriver(),
      drivers: { colab: colabCombined },
      shouldRoute: ({ platform, step }) =>
        platform === "colab" &&
        (step?.action === "colab:provision_runtime" || Boolean(step?.reuseRuntimeId)),
    });

    const aiStudioStore = new AiStudioStore(dataDir);
    const service = new HubService({
      db,
      adapters: new AdapterRegistry([
        createColabAdapter({ runner, ownedRuntimeLookup: runtimeLedger.asOwnedRuntimeLookup(), freshTtlMs: 0 }),
        createFlowAdapter(),
        createAiStudioAdapter(aiStudioStore),
      ]),
      policyEngine,
      stepDriver,
      colabRuntimeLedger: runtimeLedger,
      colabStandaloneDriver: standaloneDriver,
      colabReuseDriver: reuseDriver,
      colabEligibilityEvaluator: eligibilityEvaluator,
      colabTargetPlatform: "win32",
      clock,
    });

    const proj = db.ensureGlobalToolboxProject();
    const prop = policyEngine.handlePolicyRequest(
      {
        action: "propose",
        projectId: proj.projectId,
        reason: "V12 UI test approval",
        changes: {
          accountAlias: alias,
          allowedPlatforms: ["colab"],
          allowedActions: ["colab:inspect", "colab:provision_runtime", "colab:run_script"],
          addApprovedScripts: [{ path: pyScript, label: "ui_smoke.py", platform: "colab" }],
          colab: {
            cu: { accountCycleLimit: 50, projectLimit: 50, taskLimit: 20, safetyMargin: 0.5 },
            durationMinutes: { accountCycleLimit: 240, projectLimit: 240, taskLimit: 60, safetyMargin: 0 },
            maxConcurrentRuntimes: 2,
            allowedHardware: ["cpu", "t4"],
            windowsExecutionVerified: true,
            minReclaimMarginMinutes: 2,
          },
        },
      },
      "agent",
    );
    policyEngine.confirmPolicyProposal({
      projectId: proj.projectId,
      proposalId: prop.proposal!.proposalId,
      basePolicyVersion: prop.policyVersion,
      decision: "approve",
      challengeToken: prop.proposal!.challengeToken,
    });
    recordControlledVerificationEvidenceForTest(db, {
      projectId: proj.projectId,
      accountAlias: alias,
      executablePath: fakeCliPath,
      cliVersion: "0.8.1",
      verificationMode: "controlled_fake_cli",
      verifiedAt: clock().toISOString(),
    });

    // Seed an active manual T4 runtime
    await standaloneDriver.executeStep({
      jobId: "job_ui_launch",
      stepId: "s_ui_launch",
      attemptId: "att_ui_launch_01",
      attemptNo: 1,
      idempotencyToken: "idem_ui_launch_01",
      projectId: proj.projectId,
      accountAlias: alias,
      outputDir: "AIHub/outputs",
      step: {
        stepId: "s_ui_launch",
        title: "手动开机 T4",
        platform: "colab",
        action: "colab:provision_runtime",
        hardware: "t4",
        maxDurationMinutes: 20,
        reclaimMarginMinutes: 2,
        cuRateUpperBound: 1.96,
      },
      reservedCosts: [],
    });

    const server = createHubMcpServer({ service, panelLoader: { panelHtmlPath: builtPanelHtmlPath } });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "V12UiClient", version: "1.0.0" }, { capabilities: {} });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    const panelHtml = fs.readFileSync(builtPanelHtmlPath, "utf-8");
    const httpServer = http.createServer((req, res) => {
      if (req.url === "/panel.html") {
        res.writeHead(200, { "Content-Type": `${RESOURCE_MIME_TYPE}; charset=utf-8` });
        res.end(panelHtml);
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(buildHostHtml());
    });
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const port = (httpServer.address() as AddressInfo).port;

    const browser = await chromium.launch({
      executablePath: findLocalChromiumExecutable(),
      headless: true,
    });

    try {
      const page = await browser.newPage({ viewport: { width: 375, height: 820 } });
      await page.exposeFunction("__mcpCallTool", async (name: string, args: Record<string, unknown>) => {
        return client.callTool({ name, arguments: args });
      });
      await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded" });
      const initial = await client.callTool({ name: "hub_open", arguments: { tab: "colab" } });
      await page.evaluate((payload) => {
        (window as unknown as { __hostBridge: { pendingInitialResult: unknown } }).__hostBridge.pendingInitialResult =
          payload;
      }, initial);

      const frame = page.frameLocator("#mcp-app-frame");
      await frame.locator('[data-testid="colab-reuse-section"]').waitFor({ state: "visible", timeout: 10000 });

      // Assert distinct 3 impact explanations are visible
      const secText = await frame.locator('[data-testid="colab-reuse-section"]').innerText();
      assert.ok(secText.includes("运行脚本或 Notebook（复用当前实例）"));
      assert.ok(secText.includes("中断作业"));
      assert.ok(secText.includes("重启内核"));
      assert.ok(secText.includes("释放实例"));

      // Click unsupported interrupt_job -> honest feedback shown
      await frame.locator('[data-testid="btn-colab-interrupt-job"]').click();
      await frame.locator('[data-testid="colab-control-feedback"]').waitFor({ state: "visible", timeout: 5000 });
      const fbText = await frame.locator('[data-testid="colab-control-feedback"]').innerText();
      assert.ok(fbText.includes("未执行中断作业"));

      // Select keep_for_user & click handoff button
      await frame.locator('[data-testid="select-colab-reuse-policy"]').selectOption("keep_for_user");
      await frame.locator('[data-testid="btn-colab-reuse-handoff"]').click();
      await frame.locator('[data-testid="colab-reuse-feedback"]').waitFor({ state: "visible", timeout: 8000 });
      const reuseFb = await frame.locator('[data-testid="colab-reuse-feedback"]').innerText();
      assert.ok(reuseFb.includes("新建实例 0"));

      // Assert handoff list shows task result and release status independently
      await frame.locator('[data-testid="colab-runtime-handoffs-list"]').waitFor({ state: "visible", timeout: 5000 });
      const listText = await frame.locator('[data-testid="colab-runtime-handoffs-list"]').innerText();
      assert.ok(listText.includes("脚本已完成"));
      assert.ok(listText.includes("已保留运行"));
      assert.equal(reuseDriver.stats.newCalls, 0);

      // Assert zero horizontal overflow at 375px
      const overflow = await frame.locator("body").evaluate((el) => el.scrollWidth - el.clientWidth);
      assert.ok(overflow <= 2, `expected no horizontal overflow at 375px, got ${overflow}px`);
    } finally {
      await browser.close();
      httpServer.close();
      await client.close();
      service.close();
      aiStudioStore.close();
      db.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
