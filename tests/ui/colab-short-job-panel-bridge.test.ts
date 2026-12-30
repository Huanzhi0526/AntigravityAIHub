import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps";
import { chromium } from "playwright-core";
import {
  derivePolicyBindableAccountAlias,
  recordControlledVerificationEvidenceForTest,
} from "../../src/adapters/colab/index.js";
import { HubDatabase } from "../../src/storage/index.js";
import type { HubSnapshot, JobDetailView, PlanPreviewResult } from "../../src/shared/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const serverEntryPath = path.join(repoRoot, "build", "plugin", "bin", "ai-hub-server.mjs");
const fakeCliScriptPath = path.join(repoRoot, "tests", "fixtures", "fake-colab-cli.mjs");

function findLocalChromiumExecutable(): string {
  const candidates = [
    process.env.AI_HUB_BROWSER_PATH,
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  ].filter((p): p is string => Boolean(p && p.trim().length > 0));

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error("未在本机找到 Chrome 或 Edge 可执行文件。");
}

function createFakeState(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: "0.8.1",
    email: "ui.colab.owner@example.test",
    authProvider: "oauth2",
    balanceCu: 45.0,
    burnRatePerActive: 1.96,
    execCuDeduction: 0.22,
    nextEndpointSeq: 1,
    overrideBurnRate: null,
    sessions: [
      {
        sessionName: "external-ui-nb-1",
        endpoint: "m-s-ui-ext-1",
        hardware: "T4",
        machineShape: "Standard",
        variant: "GPU",
        hasLocalRecord: true,
        isUnrelated: true,
        statusText: "IDLE",
      },
      {
        sessionName: "external-ui-nb-2",
        endpoint: "m-s-ui-ext-2",
        hardware: "CPU",
        machineShape: "Standard",
        variant: "DEFAULT",
        hasLocalRecord: false,
        isUnrelated: true,
        statusText: "IDLE",
      },
    ],
    remoteFiles: {},
    uploadedFiles: [],
    invocations: [],
    execCountBySession: {},
    stoppedSessions: [],
    unrelatedSessionsStopped: 0,
    downloadAttempts: 0,
    behaviors: {},
    ...overrides,
  };
}

function buildSimulatedHostHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Simulated Antigravity Host (T09 Colab Short Job)</title>
  <style>
    html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; }
    #mcp-app-frame { width: 100%; height: 100%; border: 0; display: block; }
  </style>
</head>
<body>
  <iframe id="mcp-app-frame" src="/panel.html"></iframe>
  <script>
    window.__hostBridge = {
      toolCalls: [],
      openedLinks: [],
      pendingInitialResult: null
    };

    window.addEventListener("message", async (event) => {
      const frame = document.getElementById("mcp-app-frame");
      if (!frame || !frame.contentWindow || event.source !== frame.contentWindow) return;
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
              styles: {
                variables: {
                  "--color-background-primary": "#f6f8f7",
                  "--color-background-secondary": "#ffffff",
                  "--color-text-primary": "#1b2422"
                }
              }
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

      if (msg.method === "ui/open-link") {
        window.__hostBridge.openedLinks.push(msg.params?.url || "");
        frame.contentWindow.postMessage({ jsonrpc: "2.0", id: msg.id, result: {} }, "*");
        return;
      }

      if (msg.method === "tools/call") {
        window.__hostBridge.toolCalls.push({
          name: msg.params?.name || "",
          action: msg.params?.arguments?.action || null
        });
        try {
          const result = await window.__mcpCallTool(msg.params.name, msg.params.arguments || {});
          if (frame.contentWindow) {
            frame.contentWindow.postMessage({ jsonrpc: "2.0", id: msg.id, result }, "*");
          }
        } catch (err) {
          if (frame.contentWindow) {
            frame.contentWindow.postMessage({
              jsonrpc: "2.0",
              id: msg.id,
              error: { code: -32603, message: String(err && err.message || err) }
            }, "*");
          }
        }
        return;
      }

      if (msg.method === "ping") {
        frame.contentWindow.postMessage({ jsonrpc: "2.0", id: msg.id, result: {} }, "*");
      }
    });
  </script>
</body>
</html>`;
}

async function approvePolicyViaServer(
  client: Client,
  projectId: string,
  reason: string,
  changes: Record<string, unknown>,
): Promise<{ policyVersion: number; snapshot: HubSnapshot }> {
  const propRes = await client.callTool({
    name: "hub_policy",
    arguments: { action: "propose", projectId, reason, changes },
  });
  assert.equal(propRes.isError, false, "Policy propose should succeed");
  const propPayload = propRes.structuredContent as {
    result: {
      applied: boolean;
      policyVersion: number;
      proposal?: { proposalId: string; basePolicyVersion: number };
    };
    snapshot: HubSnapshot;
  };
  if (propPayload.result.applied) {
    return { policyVersion: propPayload.result.policyVersion, snapshot: propPayload.snapshot };
  }
  const proposal = propPayload.result.proposal!;
  const pollRes = await client.callTool({ name: "hub_app_poll", arguments: { refresh: true } });
  const pollSnap = (pollRes.structuredContent as { snapshot: HubSnapshot }).snapshot;
  const token = pollSnap.policy.pendingProposals.find(
    (p) => p.proposalId === proposal.proposalId,
  )!.challengeToken;
  const confRes = await client.callTool({
    name: "hub_app_confirm_policy",
    arguments: {
      projectId,
      proposalId: proposal.proposalId,
      basePolicyVersion: proposal.basePolicyVersion,
      challengeToken: token,
      decision: "approve",
    },
  });
  assert.equal(confRes.isError, false, "Policy confirm should succeed");
  const confPayload = confRes.structuredContent as {
    result: { policyVersion: number };
    snapshot: HubSnapshot;
  };
  return { policyVersion: confPayload.result.policyVersion, snapshot: confPayload.snapshot };
}

describe("T09 Real Chromium SEP-1865 UI Bridge: Colab 6-Phase Progress, Verified Release Evidence, RELEASE_PENDING Alert, Keyboard Ops & 320/375/860px Zero Overflow", () => {
  it("renders calibration gate, 6-phase short job progress & release evidence, persistent RELEASE_PENDING alert with official manage link & keyboard reconcile, and zero horizontal overflow across 320/375/860px", async () => {
    const browserExecutable = findLocalChromiumExecutable();
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-t09-ui-"));
    const dataDir = path.join(rootDir, "data");
    const isolatedCwd = path.join(rootDir, "home");
    const workspace = path.join(rootDir, "ws-ui-colab");
    const inputsDir = path.join(workspace, "inputs");
    const scriptsDir = path.join(workspace, "scripts");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(isolatedCwd, { recursive: true });
    fs.mkdirSync(inputsDir, { recursive: true });
    fs.mkdirSync(scriptsDir, { recursive: true });

    const inputCsv = path.join(inputsDir, "ui_sample.csv");
    const shortScript = path.join(scriptsDir, "ui_short.py");
    fs.writeFileSync(inputCsv, "id,tag\n1,a\n", "utf-8");
    fs.writeFileSync(shortScript, "print('ui-short-job')\n", "utf-8");

    const stateFile = path.join(rootDir, "fake-colab-ui-state.json");
    fs.writeFileSync(stateFile, JSON.stringify(createFakeState(), null, 2), "utf-8");

    const isolatedEnv: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value === undefined) continue;
      const upper = key.toUpperCase();
      if (
        upper === "PATH" ||
        upper === "USERPROFILE" ||
        upper === "HOME" ||
        upper === "LOCALAPPDATA" ||
        upper === "APPDATA" ||
        upper.startsWith("AI_HUB_") ||
        upper.startsWith("FAKE_COLAB_")
      ) {
        continue;
      }
      isolatedEnv[key] = value;
    }
    isolatedEnv.PATH = path.dirname(process.execPath);
    isolatedEnv.USERPROFILE = isolatedCwd;
    isolatedEnv.HOME = isolatedCwd;
    isolatedEnv.LOCALAPPDATA = isolatedCwd;
    isolatedEnv.APPDATA = isolatedCwd;
    isolatedEnv.AI_HUB_COLAB_CLI_PATH = fakeCliScriptPath;
    isolatedEnv.AI_HUB_COLAB_VERIFY_MODE = "controlled_fake_cli";
    isolatedEnv.AI_HUB_COLAB_TARGET_PLATFORM = "win32";
    isolatedEnv.FAKE_COLAB_STATE_FILE = stateFile;

    const client = new Client(
      { name: "antigravity-t09-ui-test", version: "2.43.1" },
      {
        capabilities: {
          extensions: {
            "io.modelcontextprotocol/ui": { mimeTypes: [RESOURCE_MIME_TYPE] },
            "com.google.antigravity/ui": { entrypoints: ["aux_pane"] },
          },
        } as Record<string, unknown>,
      },
    );

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, `--data-dir=${dataDir}`],
      cwd: isolatedCwd,
      env: isolatedEnv,
      stderr: "pipe",
    });

    await client.connect(transport);

    const openRes = await client.callTool({
      name: "hub_open",
      arguments: { workspacePath: workspace, projectAlias: "Colab短任务面板验收", tab: "overview" },
    });
    const openSnap = openRes.structuredContent as unknown as HubSnapshot;
    const projectId = openSnap.activeProject!.projectId;
    const bindableAlias = derivePolicyBindableAccountAlias(
      openSnap.platforms.find((p) => p.id === "colab")!.accountAlias,
      "Colab面板主号",
    );

    // Fetch real bundled MCP App HTML resource
    const panelRes = await client.readResource({ uri: "ui://ai-hub/panel.html" });
    const panelHtml = (panelRes.contents[0] as { text?: string }).text ?? "";
    assert.ok(panelHtml.includes("id=\"app\""), "Expected real bundled panel.html");

    const httpServer = http.createServer((req, res) => {
      if (req.url === "/panel.html") {
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy":
            "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none';",
        });
        res.end(panelHtml);
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(buildSimulatedHostHtml());
    });

    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const port = (httpServer.address() as AddressInfo).port;
    const hostUrl = `http://127.0.0.1:${port}/`;

    const browser = await chromium.launch({
      executablePath: browserExecutable,
      headless: true,
      args: ["--no-sandbox", "--disable-gpu"],
    });

    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];

    try {
      const page = await browser.newPage({ viewport: { width: 375, height: 820 } });
      page.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
      });
      page.on("pageerror", (err) => {
        pageErrors.push(err.message);
      });

      await page.exposeFunction("__mcpCallTool", async (name: string, args: Record<string, unknown>) => {
        return await client.callTool({ name, arguments: args });
      });

      await page.addInitScript((initialRes) => {
        (window as unknown as { __initialInjected?: unknown }).__initialInjected = initialRes;
        window.addEventListener("DOMContentLoaded", () => {
          const bridge = (window as unknown as { __hostBridge?: { pendingInitialResult: unknown } }).__hostBridge;
          if (bridge) {
            bridge.pendingInitialResult = initialRes;
          }
        });
      }, openRes);

      await page.goto(hostUrl, { waitUntil: "domcontentloaded" });
      const frame = page.frameLocator("#mcp-app-frame");

      // Phase 1: Initial readonly Colab tab with Windows unverified calibration entry
      await frame.locator("#tab-colab").click();
      await frame.locator('[data-testid="platform-card-colab"]').waitFor({ timeout: 10_000 });
      await frame.locator('[data-testid="colab-calibration-entry"] summary').click();
      const winBadgeBefore = await frame.locator('[data-testid="colab-win-verify-badge"]').innerText();
      assert.ok(winBadgeBefore.includes("保留只读"), `Expected readonly calibration badge, got: ${winBadgeBefore}`);
      const calText = await frame.locator('[data-testid="colab-calibration-entry"]').innerText();
      assert.ok(calText.includes("受监督最小校准验证入口") || calText.includes("只读"));

      // Phase 2: Authorize policy with windowsExecutionVerified=true and execute a verified 5-step short job
      const { policyVersion: v1, snapshot: snapV1 } = await approvePolicyViaServer(
        client,
        projectId,
        "面板验收核准 Colab 受控短任务策略",
        {
          accountAlias: bindableAlias,
          allowedPlatforms: ["colab"],
          allowedActions: ["colab:inspect", "colab:run_script"],
          addAllowedInputDirs: [{ path: inputsDir, label: "面板输入目录" }],
          addApprovedScripts: [{ path: shortScript, label: "ui_short.py", platform: "colab" }],
          colab: {
            cu: { accountCycleLimit: 15, projectLimit: 15, taskLimit: 6, safetyMargin: 0 },
            durationMinutes: { accountCycleLimit: 90, projectLimit: 90, taskLimit: 20, safetyMargin: 0 },
            maxConcurrentRuntimes: 1,
            allowedHardware: ["cpu", "t4"],
            windowsExecutionVerified: true,
          },
        },
      );
      {
        const seedDb = new HubDatabase(dataDir);
        recordControlledVerificationEvidenceForTest(seedDb, {
          projectId,
          accountAlias: bindableAlias,
          executablePath: fakeCliScriptPath,
          cliVersion: "0.8.1",
          verificationMode: "controlled_fake_cli",
        });
        seedDb.close();
      }
      const scriptId = snapV1.policy.approvedScripts[0]!.scriptId;

      const plan1 = (
        (
          await client.callTool({
            name: "hub_plan",
            arguments: {
              projectId,
              goal: "面板验收受控 Colab T4 短任务",
              steps: [
                {
                  stepId: "s_ui_short_1",
                  title: "Colab 短任务验证",
                  platform: "colab",
                  action: "colab:run_script",
                  executionChannel: "colab_cli",
                  scriptId,
                  hardware: "t4",
                  maxDurationMinutes: 10,
                  reclaimMarginMinutes: 2,
                  cuRateUpperBound: 2.0,
                  inputs: [inputCsv],
                },
              ],
            },
          })
        ).structuredContent as { plan: PlanPreviewResult }
      ).plan;
      assert.equal(plan1.canDispatch, true);

      const sub1 = await client.callTool({
        name: "hub_submit",
        arguments: {
          projectId,
          planId: plan1.planId,
          policyVersion: v1,
          requestKey: "t09-ui-verified-run",
        },
      });
      const job1 = (sub1.structuredContent as { result: { job: JobDetailView } }).result.job;
      assert.equal(job1.status, "completed");

      // Refresh panel via keyboard on #btn-refresh
      await frame.locator("#btn-refresh").focus();
      await page.keyboard.press("Enter");
      await frame
        .locator('[data-testid="colab-card-short-job"]')
        .filter({ hasText: "已核实释放" })
        .waitFor({ timeout: 10_000 });

      const colabCardText = await frame.locator('[data-testid="platform-card-colab"]').innerText();
      assert.ok(colabCardText.includes("受监督执行"), "Colab card should display supervised_exec");
      assert.ok(colabCardText.includes("已核实释放"), "Colab card should display verified release");
      assert.ok(colabCardText.includes("aihub-"), "Colab card should display Hub-owned session name");
      assert.ok(colabCardText.includes("脚本执行 1 次"));

      // Switch to 任务中心 via keyboard!
      await frame.locator("#btn-nav-tasks").focus();
      await page.keyboard.press("Enter");
      await frame.locator("#panel-tasks").waitFor({ timeout: 8_000 });
      await frame.locator('#panel-tasks details summary').first().click();

      // Assert all 6 phases rendered and completed in 任务中心
      const phaseNames = ["prepare", "provision", "upload", "exec", "download", "release_verify"];
      for (const ph of phaseNames) {
        const chip = frame.locator(`#panel-tasks [data-phase="${ph}"]`).first();
        await chip.waitFor({ timeout: 5_000 });
        assert.equal(await chip.getAttribute("data-phase-status"), "completed");
      }
      const tasksText = await frame.locator("#panel-tasks").innerText();
      assert.ok(tasksText.includes("准备"));
      assert.ok(tasksText.includes("创建"));
      assert.ok(tasksText.includes("上传"));
      assert.ok(tasksText.includes("运行"));
      assert.ok(tasksText.includes("取回"));
      assert.ok(tasksText.includes("回收核验"));
      assert.ok(tasksText.includes("预留 CU"));
      assert.ok(tasksText.includes("结算 CU"));
      assert.ok(tasksText.includes("已核实释放") || tasksText.includes("后端 sessions"));

      // Phase 3: Trigger RELEASE_PENDING scenario (stopLeavesRuntimeAlive=true, overrideBurnRate=0)
      fs.writeFileSync(
        stateFile,
        JSON.stringify(
          createFakeState({
            sessions: [],
            overrideBurnRate: 0,
            behaviors: { stopLeavesRuntimeAlive: true },
          }),
          null,
          2,
        ),
        "utf-8",
      );

      const plan2 = (
        (
          await client.callTool({
            name: "hub_plan",
            arguments: {
              projectId,
              goal: "面板验收 RELEASE_PENDING 持续告警",
              steps: [
                {
                  stepId: "s_ui_sticky",
                  title: "停机未证实短任务",
                  platform: "colab",
                  action: "colab:run_script",
                  executionChannel: "colab_cli",
                  scriptId,
                  hardware: "t4",
                  maxDurationMinutes: 8,
                  cuRateUpperBound: 2.0,
                },
              ],
            },
          })
        ).structuredContent as { plan: PlanPreviewResult }
      ).plan;

      const sub2 = await client.callTool({
        name: "hub_submit",
        arguments: {
          projectId,
          planId: plan2.planId,
          policyVersion: v1,
          requestKey: "t09-ui-sticky-alert",
        },
      });
      const job2 = (sub2.structuredContent as { result: { job: JobDetailView } }).result.job;
      assert.equal(job2.status, "reconciling");

      // Navigate back to Overview and refresh
      await frame.locator("#tab-overview").click();
      await frame.locator("#panel-overview").waitFor({ timeout: 8_000 });
      await frame.locator("#btn-refresh").click();

      await frame.locator('[data-testid="overview-priority-release-pending"]').waitFor({ timeout: 10_000 });
      await frame.locator("#tab-colab").click();
      await frame.locator('[data-testid="colab-release-pending-alert"]').waitFor({ timeout: 10_000 });

      await frame.locator('[data-testid="btn-colab-card-release-manage"]').click();
      await page.waitForTimeout(100);
      const openedLinks = await page.evaluate(
        () => (window as unknown as { __hostBridge: { openedLinks: string[] } }).__hostBridge.openedLinks,
      );
      assert.ok(
        openedLinks.includes("https://colab.research.google.com/"),
        `Expected official Colab URL opened, got: ${JSON.stringify(openedLinks)}`,
      );

      // Phase 4: Zero horizontal overflow check across 320px, 375px, 860px across 0.2 views!
      for (const width of [320, 375, 860]) {
        await page.setViewportSize({ width, height: 820 });
        for (const tabSel of ["#tab-overview", "#tab-colab", "#tab-flow", "#tab-aistudio", "#btn-nav-tasks", "#btn-nav-settings"]) {
          await frame.locator(tabSel).click();
          const overflow = await frame.locator("html").evaluate((el) => ({
            scrollWidth: el.scrollWidth,
            clientWidth: el.clientWidth,
          }));
          assert.ok(
            overflow.scrollWidth <= overflow.clientWidth,
            `Horizontal overflow at ${width}px on ${tabSel}: scrollWidth=${overflow.scrollWidth} > clientWidth=${overflow.clientWidth}`,
          );
        }
      }

      // Phase 5: Clear backend session -> click Reconcile button in 任务中心 -> verify RELEASE_PENDING clears!
      const clearedState = JSON.parse(fs.readFileSync(stateFile, "utf-8")) as Record<string, unknown>;
      clearedState.sessions = [];
      clearedState.behaviors = { stopLeavesRuntimeAlive: false };
      fs.writeFileSync(stateFile, JSON.stringify(clearedState, null, 2), "utf-8");

      await page.setViewportSize({ width: 375, height: 820 });
      await frame.locator("#btn-nav-tasks").click();
      await frame.locator("#panel-tasks").waitFor({ timeout: 6_000 });

      // Assert Tasks tab renders RELEASE_PENDING evidence box + manual verify steps before reconcile
      const tasksPendingText = await frame.locator("#panel-tasks").innerText();
      assert.ok(tasksPendingText.includes("RELEASE_PENDING 待释放持续告警"));
      assert.ok(tasksPendingText.includes("停机未证实 · 禁止标为完成/速率归零"));
      assert.ok((await frame.locator("#panel-tasks ol.manual-verify-list li").count()) >= 3);

      const recSummary = frame.locator('details:has([data-testid="btn-reconcile-s_ui_sticky"]) > summary');
      await recSummary.waitFor({ timeout: 8_000 });
      await recSummary.click();
      const recBtn = frame.locator('[data-testid="btn-reconcile-s_ui_sticky"]');
      await recBtn.waitFor({ state: "visible", timeout: 8_000 });
      await recBtn.focus();
      await page.keyboard.press("Enter");

      // Wait until job2 card is no longer reconciling and overview alert is cleared
      await frame.locator("#tab-overview").click();
      await frame.locator("#panel-overview").waitFor({ timeout: 6_000 });
      await page.waitForFunction(
        () => {
          const iframe = document.getElementById("mcp-app-frame") as HTMLIFrameElement | null;
          const doc = iframe?.contentDocument;
          if (!doc) return false;
          return !doc.querySelector('[data-testid="overview-release-pending-alert"]');
        },
        undefined,
        { timeout: 10_000 },
      );

      assert.equal(consoleErrors.length, 0, `Unexpected console errors: ${consoleErrors.join("; ")}`);
      assert.equal(pageErrors.length, 0, `Unexpected page errors: ${pageErrors.join("; ")}`);
    } finally {
      await browser.close();
      httpServer.close();
      await transport.close();
      try {
        fs.rmSync(rootDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      } catch {
        // Ignore transient Windows temp handle lock after assertions pass
      }
    }
  });
});
