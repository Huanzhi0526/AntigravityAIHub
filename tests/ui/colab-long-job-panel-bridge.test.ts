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
    email: "ui.longjob.owner@example.test",
    authProvider: "oauth2",
    balanceCu: 50.0,
    burnRatePerActive: 1.96,
    execCuDeduction: 0.15,
    nextEndpointSeq: 1,
    overrideBurnRate: null,
    sessions: [
      {
        sessionName: "external-ui-long-1",
        endpoint: "m-s-uilong-ext-1",
        hardware: "T4",
        machineShape: "Standard",
        variant: "GPU",
        hasLocalRecord: true,
        isUnrelated: true,
        statusText: "IDLE",
      },
      {
        sessionName: "external-ui-long-2",
        endpoint: "m-s-uilong-ext-2",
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

function writeValidIpynb(filePath: string): void {
  fs.writeFileSync(
    filePath,
    JSON.stringify(
      {
        nbformat: 4,
        nbformat_minor: 5,
        metadata: { kernelspec: { name: "python3", display_name: "Python 3" } },
        cells: [
          {
            cell_type: "code",
            execution_count: null,
            metadata: {},
            outputs: [],
            source: ['print("ui-long-smoke-trial")\n'],
          },
        ],
      },
      null,
      2,
    ),
    "utf-8",
  );
}

function buildSimulatedHostHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Simulated Antigravity Host (T10 Colab Long Job)</title>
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

async function waitForJobCondition(
  client: Client,
  projectId: string,
  jobId: string,
  predicate: (job: JobDetailView) => boolean,
  timeoutMs = 10_000,
): Promise<JobDetailView> {
  const deadline = Date.now() + timeoutMs;
  let last: JobDetailView | undefined;
  while (Date.now() < deadline) {
    const res = await client.callTool({
      name: "hub_jobs",
      arguments: { projectId, jobId },
    });
    last = (res.structuredContent as { job: JobDetailView }).job;
    if (last && predicate(last)) {
      return last;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(
    `Timed out waiting for job ${jobId} (status=${last?.status}, state=${last?.steps[0]?.colabLongJob?.supervisionState}, trigger=${last?.steps[0]?.colabLongJob?.stopTriggerReason}, log=${last?.steps[0]?.colabLongJob?.latestLogSummary})`,
  );
}

describe("T10 Real Chromium SEP-1865 UI Bridge: Live Long-Job Supervision, Pause Continuity, Keyboard Early-Stop Risk Confirm, Smoke Trial Report & 320/375/860px Zero Overflow", () => {
  it("renders live progress/logs/checkpoint/stopDeadline, preserves supervision during keyboard pause_project, enforces keyboard early-stop risk confirmation, renders smoke_trial_passed report, and maintains zero horizontal overflow across 320/375/860px", async () => {
    const browserExecutable = findLocalChromiumExecutable();
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-t10-ui-"));
    const dataDir = path.join(rootDir, "data");
    const isolatedCwd = path.join(rootDir, "home");
    const workspace = path.join(rootDir, "ws-ui-long");
    const inputsDir = path.join(workspace, "inputs");
    const scriptsDir = path.join(workspace, "scripts");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(isolatedCwd, { recursive: true });
    fs.mkdirSync(inputsDir, { recursive: true });
    fs.mkdirSync(scriptsDir, { recursive: true });

    const inputCsv = path.join(inputsDir, "dataset.csv");
    const longPy = path.join(scriptsDir, "train_ui.py");
    const smokeIpynb = path.join(scriptsDir, "smoke_ui.ipynb");
    fs.writeFileSync(inputCsv, "id,val\n1,ok\n", "utf-8");
    fs.writeFileSync(longPy, "print('ui-long-train')\n", "utf-8");
    writeValidIpynb(smokeIpynb);

    const stateFile = path.join(rootDir, "fake-colab-ui-long.json");
    fs.writeFileSync(
      stateFile,
      JSON.stringify(
        createFakeState({
          behaviors: {
            longJob: {
              enabled: true,
              totalEpochs: 3,
              stepsPerEpoch: 20,
              epochDelayMs: 120,
              checkpointEveryEpochs: 1,
              cuPerEpoch: 0.04,
              holdMsAfterEpochs: 15_000, // stays alive after epochs so UI tests pause + early_stop live!
            },
          },
        }),
        null,
        2,
      ),
      "utf-8",
    );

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
    isolatedEnv.AI_HUB_COLAB_HEARTBEAT_MS = "60";
    isolatedEnv.AI_HUB_COLAB_GRACEFUL_SAVE_MS = "600";
    isolatedEnv.FAKE_COLAB_STATE_FILE = stateFile;

    const client = new Client(
      { name: "antigravity-t10-ui-test", version: "2.43.1" },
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
      arguments: { workspacePath: workspace, projectAlias: "Colab长任务面板验收", tab: "overview" },
    });
    const openSnap = openRes.structuredContent as unknown as HubSnapshot;
    const projectId = openSnap.activeProject!.projectId;
    const bindableAlias = derivePolicyBindableAccountAlias(
      openSnap.platforms.find((p) => p.id === "colab")!.accountAlias,
      "Colab长任务面板主号",
    );

    const { policyVersion, snapshot: polSnap } = await approvePolicyViaServer(
      client,
      projectId,
      "面板验收核准 Colab 长任务 Python 与 Notebook 模板",
      {
        accountAlias: bindableAlias,
        allowedPlatforms: ["colab"],
        allowedActions: ["colab:inspect", "colab:run_script"],
        addAllowedInputDirs: [{ path: inputsDir, label: "面板数据集" }],
        addApprovedScripts: [
          { path: longPy, label: "train_ui.py", platform: "colab" },
          { path: smokeIpynb, label: "smoke_ui.ipynb", platform: "colab" },
        ],
        colab: {
          cu: { accountCycleLimit: 25, projectLimit: 25, taskLimit: 12, safetyMargin: 0 },
          durationMinutes: { accountCycleLimit: 180, projectLimit: 180, taskLimit: 30, safetyMargin: 0 },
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
    const pyScriptId = polSnap.policy.approvedScripts.find((s) => s.label === "train_ui.py")!.scriptId;
    const nbScriptId = polSnap.policy.approvedScripts.find((s) => s.label === "smoke_ui.ipynb")!.scriptId;

    const panelRes = await client.readResource({ uri: "ui://ai-hub/panel.html" });
    const panelHtml = (panelRes.contents[0] as { text?: string }).text ?? "";
    assert.ok(panelHtml.includes('id="app"'));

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
        window.addEventListener("DOMContentLoaded", () => {
          const bridge = (window as unknown as { __hostBridge?: { pendingInitialResult: unknown } }).__hostBridge;
          if (bridge) {
            bridge.pendingInitialResult = initialRes;
          }
        });
      }, openRes);

      await page.goto(hostUrl, { waitUntil: "domcontentloaded" });
      const frame = page.frameLocator("#mcp-app-frame");
      await frame.locator("#tab-colab").click();
      await frame.locator('[data-testid="platform-card-colab"]').waitFor({ timeout: 10_000 });

      // --- Phase 1: Start async running Colab long job and verify live supervision UI ---
      const planRun = (
        (
          await client.callTool({
            name: "hub_plan",
            arguments: {
              projectId,
              goal: "面板实时监管、暂停不中断与手动提前结束验收",
              steps: [
                {
                  stepId: "s_ui_long_early",
                  title: "Colab 长任务实时监管",
                  platform: "colab",
                  action: "colab:run_script",
                  executionChannel: "colab_cli",
                  colabJobMode: "long_full_training",
                  scriptId: pyScriptId,
                  hardware: "t4",
                  maxDurationMinutes: 15,
                  cuRateUpperBound: 2.0,
                  expectedTotalEpochs: 3,
                  heartbeatIntervalMs: 60,
                  inputs: [inputCsv],
                  requiredInputsCount: 1,
                },
              ],
            },
          })
        ).structuredContent as { plan: PlanPreviewResult }
      ).plan;
      assert.equal(planRun.canDispatch, true);

      const subRun = await client.callTool({
        name: "hub_submit",
        arguments: {
          projectId,
          planId: planRun.planId,
          policyVersion,
          requestKey: "t10-ui-live-long",
          dispatchMode: "async",
        },
      });
      const liveJobId = (subRun.structuredContent as { result: { job: JobDetailView } }).result.job.jobId;

      const liveJob = await waitForJobCondition(
        client,
        projectId,
        liveJobId,
        (j) =>
          j.steps[0]?.colabLongJob?.supervisionState === "running" &&
          Boolean(j.steps[0]?.colabLongJob?.latestCheckpoint) &&
          j.runtimes.some((rt) => rt.status === "running"),
      );
      const runningRuntime = liveJob.runtimes.find((rt) => rt.status === "running")!;

      // Refresh panel via keyboard Enter on #btn-refresh
      await frame.locator("#btn-refresh:not([disabled])").waitFor({ timeout: 8_000 });
      await frame.locator("#btn-refresh").press("Enter");
      await frame.locator('[data-testid="colab-card-long-job"]').waitFor({ timeout: 10_000 });

      const overviewBox = frame.locator('[data-testid="colab-card-long-job"]');
      assert.equal(await overviewBox.getAttribute("data-supervision-state"), "running");
      const overviewBoxText = await overviewBox.innerText();
      assert.ok(overviewBoxText.includes("硬停止时限 (stopDeadline)"));
      assert.ok(overviewBoxText.includes("最新日志摘要"));
      assert.ok(overviewBoxText.includes("最近已保存检查点"));
      assert.ok(overviewBoxText.includes("SHA-256"));
      assert.ok(overviewBoxText.includes("摘要一致"));

      // Trigger pause_project inside 任务中心 via keyboard Enter on #btn-pause-project!
      await frame.locator("#btn-nav-tasks").click();
      await frame.locator("#btn-pause-project:not([disabled])").waitFor({ timeout: 8_000 });
      await frame.locator("#btn-pause-project").press("Enter");
      await frame.locator('[data-testid="overview-pause-notice"]').waitFor({ timeout: 10_000 });

      // Wait one heartbeat tick for monitor to record pause-preserves-supervision note, then refresh on Colab tab!
      await waitForJobCondition(
        client,
        projectId,
        liveJobId,
        (j) => Boolean(j.steps[0]?.colabLongJob?.pausePreservesSupervisionNote),
      );
      await frame.locator("#tab-colab").click();
      await frame.locator("#btn-refresh:not([disabled])").waitFor({ timeout: 8_000 });
      await frame.locator("#btn-refresh").press("Enter");
      await frame.locator('[data-testid="colab-card-long-job-fault-notes"]').waitFor({ timeout: 8_000 });

      const pauseNoteText = await frame
        .locator('[data-testid="colab-card-long-job-fault-notes"]')
        .innerText();
      assert.ok(
        pauseNoteText.includes("继续保持心跳监控"),
        `Expected pause-preserves-supervision callout, got: ${pauseNoteText}`,
      );
      assert.equal(
        await frame.locator('[data-testid="colab-card-long-job"]').getAttribute("data-supervision-state"),
        "running",
        "Running Colab long job MUST stay supervised while project is paused!",
      );

      // --- Phase 2: Switch to 任务中心 & expand step details to verify early_stop_runtime risk confirm ---
      await frame.locator("#btn-nav-tasks").click();
      await frame.locator("#panel-tasks").waitFor({ timeout: 8_000 });
      await frame.locator('#panel-tasks details summary').first().click();

      const stepLongBox = frame.locator('[data-testid="colab-long-job-s_ui_long_early"]');
      await stepLongBox.waitFor({ timeout: 8_000 });
      const stepLongText = await stepLongBox.innerText();
      assert.ok(stepLongText.includes("最近已保存检查点"));
      assert.ok(stepLongText.includes("硬停止时限 (stopDeadline)"));

      // Open early-stop risk confirmation via keyboard Enter (wait for tab-switch busy state to finish first!)
      const openEarlyBtn = frame.locator(
        `[data-testid="btn-early-stop-${runningRuntime.runtimeId}"]:not([disabled])`,
      );
      await openEarlyBtn.waitFor({ timeout: 8_000 });
      await openEarlyBtn.press("Enter");

      const confirmBox = frame.locator(`[data-testid="early-stop-confirm-${runningRuntime.runtimeId}"]`);
      await confirmBox.waitFor({ timeout: 8_000 });
      const confirmText = await confirmBox.innerText();
      assert.ok(confirmText.includes(runningRuntime.sessionName), "Confirm prompt MUST show exact Hub sessionName");
      assert.ok(confirmText.includes(runningRuntime.runtimeId), "Confirm prompt MUST show exact runtimeId");
      assert.ok(confirmText.includes("未保存文件与检查点风险"), "Confirm prompt MUST warn about unsaved progress risk");

      // Confirm button MUST stay disabled until ack checkbox is toggled via Space!
      const confirmEarlyBtn = frame.locator(
        `[data-testid="btn-confirm-early-stop-${runningRuntime.runtimeId}"]`,
      );
      assert.equal(await confirmEarlyBtn.isDisabled(), true);

      const ackCheck = frame.locator(`#ack-early-stop-${runningRuntime.runtimeId}:not([disabled])`);
      await ackCheck.waitFor({ timeout: 5_000 });
      await ackCheck.press("Space");
      await frame
        .locator(`[data-testid="btn-confirm-early-stop-${runningRuntime.runtimeId}"]:not([disabled])`)
        .waitFor({ timeout: 5_000 });
      assert.equal(await confirmEarlyBtn.isDisabled(), false);

      // Submit confirmed early stop via keyboard Enter!
      await confirmEarlyBtn.focus();
      await confirmEarlyBtn.press("Enter");

      // Wait until job completes early stop & verified release!
      await waitForJobCondition(
        client,
        projectId,
        liveJobId,
        (j) =>
          j.steps[0]?.colabLongJob?.releaseEvidence?.verified === true &&
          (j.status === "cancelled" || j.status === "completed"),
      );
      await frame.locator("#btn-refresh:not([disabled])").waitFor({ timeout: 8_000 });
      await frame.locator("#btn-refresh").press("Enter");

      const reportKindEl = frame.locator(
        '[data-testid="colab-long-job-s_ui_long_early-report-kind"]',
      );
      await reportKindEl.waitFor({ timeout: 10_000 });
      assert.equal(
        await reportKindEl.getAttribute("data-report-kind"),
        "interrupted_checkpoint_recovered",
      );
      const earlyDoneText = await stepLongBox.innerText();
      assert.ok(earlyDoneText.includes("中断检查点恢复"));
      assert.ok(earlyDoneText.includes("后端 sessions 已于"));

      const stateAfterEarly = JSON.parse(fs.readFileSync(stateFile, "utf-8")) as {
        unrelatedSessionsStopped: number;
        sessions: unknown[];
      };
      assert.equal(stateAfterEarly.unrelatedSessionsStopped, 0);
      assert.equal(stateAfterEarly.sessions.length, 2);

      // --- Phase 3: Resume project & run clean `.ipynb` smoke trial -> verify `训练试跑通过` + disclaimer ---
      const snapBeforeResume = (
        await client.callTool({ name: "hub_status", arguments: { projectId } })
      ).structuredContent as unknown as HubSnapshot;
      await client.callTool({
        name: "hub_control",
        arguments: {
          action: "resume_project",
          projectId,
          expectedVersion: snapBeforeResume.tasks.projectControl.controlVersion,
          reason: "恢复派发进行 Notebook 训练试跑 UI 验证",
        },
      });

      fs.writeFileSync(
        stateFile,
        JSON.stringify(
          createFakeState({
            behaviors: {
              longJob: {
                enabled: true,
                totalEpochs: 2,
                stepsPerEpoch: 10,
                epochDelayMs: 80,
                checkpointEveryEpochs: 1,
                cuPerEpoch: 0.05,
              },
            },
          }),
          null,
          2,
        ),
        "utf-8",
      );

      const smokePlan = (
        (
          await client.callTool({
            name: "hub_plan",
            arguments: {
              projectId,
              goal: "面板验收 Notebook 训练试跑报告分类",
              steps: [
                {
                  stepId: "s_ui_nb_smoke",
                  title: "Notebook 试跑验收",
                  platform: "colab",
                  action: "colab:run_script",
                  executionChannel: "colab_cli",
                  colabJobMode: "long_smoke_trial",
                  templateKind: "notebook_ipynb",
                  scriptId: nbScriptId,
                  hardware: "t4",
                  maxDurationMinutes: 15,
                  cuRateUpperBound: 2.0,
                  expectedTotalEpochs: 2,
                  heartbeatIntervalMs: 60,
                  inputs: [inputCsv],
                },
              ],
            },
          })
        ).structuredContent as { plan: PlanPreviewResult }
      ).plan;
      const smokeSubmitRes = await client.callTool({
        name: "hub_submit",
        arguments: {
          projectId,
          planId: smokePlan.planId,
          policyVersion,
          requestKey: "t10-ui-smoke-nb",
        },
      });
      assert.equal(smokeSubmitRes.isError, false, "Notebook smoke submit MUST succeed");

      await frame.locator("#tab-colab").click();
      await frame.locator("#panel-colab").waitFor({ timeout: 6_000 });
      await frame.locator("#btn-refresh:not([disabled])").waitFor({ timeout: 8_000 });
      await frame.locator("#btn-refresh").press("Enter");

      const smokeBadge = frame.locator(
        '[data-testid="colab-card-long-job-report-kind"][data-report-kind="smoke_trial_passed"]',
      );
      await smokeBadge.waitFor({ timeout: 10_000 });
      assert.equal(await smokeBadge.getAttribute("data-report-kind"), "smoke_trial_passed");
      const smokeCardText = await smokeBadge.innerText();
      assert.ok(smokeCardText.includes("训练试跑通过"));
      assert.ok(smokeCardText.includes("绝不据此推断完整训练收敛效果或最终成品质量"));

      // --- Phase 4: Zero horizontal overflow across 320px, 375px, 860px across ALL 0.2 views! ---
      const navTargets = [
        { trigger: "#tab-overview", panel: "#panel-overview", label: "overview" },
        { trigger: "#tab-colab", panel: "#panel-colab", label: "colab" },
        { trigger: "#tab-flow", panel: "#panel-flow", label: "flow" },
        { trigger: "#tab-aistudio", panel: "#panel-aistudio", label: "aistudio" },
        { trigger: "#btn-nav-tasks", panel: "#panel-tasks", label: "tasks" },
        { trigger: "#btn-nav-settings", panel: "#panel-settings", label: "settings" },
      ] as const;
      for (const width of [320, 375, 860]) {
        await page.setViewportSize({ width, height: 820 });
        for (const target of navTargets) {
          await frame.locator(target.trigger).click();
          await frame.locator(target.panel).waitFor({ timeout: 6_000 });
          const overflow = await frame.locator("html").evaluate((el) => ({
            scrollWidth: el.scrollWidth,
            clientWidth: el.clientWidth,
          }));
          assert.ok(
            overflow.scrollWidth <= overflow.clientWidth,
            `Horizontal overflow at ${width}px on view ${target.label}: scrollWidth=${overflow.scrollWidth} > clientWidth=${overflow.clientWidth}`,
          );
        }
      }

      assert.equal(consoleErrors.length, 0, `Unexpected console errors: ${consoleErrors.join("; ")}`);
      assert.equal(pageErrors.length, 0, `Unexpected page errors: ${pageErrors.join("; ")}`);
    } finally {
      await browser.close();
      httpServer.close();
      await transport.close();
      fs.rmSync(rootDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
