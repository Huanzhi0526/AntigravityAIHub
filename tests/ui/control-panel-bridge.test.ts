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
import type { HubSnapshot, JobDetailView, PlanPreviewResult } from "../../src/shared/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const serverEntryPath = path.join(repoRoot, "build", "plugin", "bin", "ai-hub-server.mjs");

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

function buildSimulatedHostHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Simulated Antigravity Host (T07)</title>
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
      pendingInitialResult: null,
      recreateFrame() {
        const oldFrame = document.getElementById("mcp-app-frame");
        if (oldFrame) oldFrame.remove();
        const nextFrame = document.createElement("iframe");
        nextFrame.id = "mcp-app-frame";
        nextFrame.src = "/panel.html?reopened=" + Date.now();
        document.body.appendChild(nextFrame);
      }
    };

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

      if (msg.method === "tools/call") {
        window.__hostBridge.toolCalls.push(msg.params?.name || "");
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

describe("T07 Real Chromium UI Bridge: conversation start -> panel pause -> iframe close & reopen recovery -> conversation resume, overview pause/resume, early-stop confirmation, non-cancellable cancel, and 320/375/860px zero overflow", () => {
  it("completes full AC1-AC4 UI bridge lifecycle with keyboard operation and zero overflow across 320/375/860px", async () => {
    const browserExecutable = findLocalChromiumExecutable();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-t07-ui-data-"));
    const isolatedCwd = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-t07-ui-cwd-"));
    const workspace = path.join(isolatedCwd, "ws-ui-control");
    const scriptsDir = path.join(workspace, "scripts");
    fs.mkdirSync(scriptsDir, { recursive: true });
    const smokePy = path.join(scriptsDir, "train_ui.py");
    fs.writeFileSync(smokePy, "print('ui smoke')\n", "utf-8");

    const client = new Client(
      { name: "antigravity-t07-ui-test", version: "2.43.1" },
      {
        capabilities: {
          extensions: {
            "io.modelcontextprotocol/ui": { mimeTypes: [RESOURCE_MIME_TYPE] },
            "com.google.antigravity/ui": { entrypoints: ["aux_pane"] },
          },
        } as Record<string, unknown>,
      },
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
        upper.startsWith("AI_HUB_GFLOW_") ||
        upper.startsWith("AI_HUB_FLOW_")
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

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, `--data-dir=${dataDir}`],
      cwd: isolatedCwd,
      env: isolatedEnv,
      stderr: "pipe",
    });

    await client.connect(transport);

    // 1. Open project & approve 3-platform policy
    const openRes = await client.callTool({
      name: "hub_open",
      arguments: { workspacePath: workspace, projectAlias: "双入口控制验收项目", tab: "tasks" },
    });
    const projectId = (openRes.structuredContent as unknown as HubSnapshot).activeProject!.projectId;

    const propRes = await client.callTool({
      name: "hub_policy",
      arguments: {
        action: "propose",
        projectId,
        reason: "T07 面板双入口测试预算",
        changes: {
          accountAlias: "双入口主号",
          outputDirScope: "AIHub/outputs",
          allowedPlatforms: ["colab", "flow", "aistudio"],
          allowedActions: ["colab:run_script", "flow:generate_image", "aistudio:analyze"],
          addApprovedScripts: [{ path: smokePy, label: "train_ui.py", platform: "colab" }],
          colab: {
            cu: { accountCycleLimit: 30, projectLimit: 30, taskLimit: 15, safetyMargin: 0 },
            durationMinutes: { accountCycleLimit: 240, projectLimit: 240, taskLimit: 120, safetyMargin: 0 },
            maxConcurrentRuntimes: 2,
          },
          flow: {
            flowCredits: { accountCycleLimit: 30, projectLimit: 30, taskLimit: 15, safetyMargin: 0 },
            imageCount: { accountCycleLimit: 30, projectLimit: 30, taskLimit: 15, safetyMargin: 0 },
            allowedCreditPools: ["daily_flow_credits"],
          },
          aistudio: {
            modelLimits: {
              "gemini-2.5-pro": { accountCycleLimit: 20, projectLimit: 20, taskLimit: 10, safetyMargin: 0 },
            },
          },
        },
      },
    });
    const proposal = (
      propRes.structuredContent as {
        result: { proposal: { proposalId: string; basePolicyVersion: number } };
      }
    ).result.proposal;

    const pollRes = await client.callTool({ name: "hub_app_poll", arguments: { refresh: true } });
    const token = (
      pollRes.structuredContent as { snapshot: HubSnapshot }
    ).snapshot.policy.pendingProposals.find((p) => p.proposalId === proposal.proposalId)!
      .challengeToken;

    const confirmRes = await client.callTool({
      name: "hub_app_confirm_policy",
      arguments: {
        projectId,
        proposalId: proposal.proposalId,
        basePolicyVersion: proposal.basePolicyVersion,
        challengeToken: token,
        decision: "approve",
      },
    });
    const scriptId = (confirmRes.structuredContent as { snapshot: HubSnapshot }).snapshot.policy
      .approvedScripts[0]!.scriptId;

    // 2. Plan 2-step workflow (AI Studio -> Flow)
    const twoStepPlanRes = await client.callTool({
      name: "hub_plan",
      arguments: {
        projectId,
        goal: "AC1 对话启动 -> 侧栏暂停 -> 销毁重开 -> 对话恢复",
        steps: [
          {
            stepId: "s1",
            title: "步骤1：AI Studio 特征提取",
            platform: "aistudio",
            action: "aistudio:analyze",
            modelId: "gemini-2.5-pro",
            submissionCount: 1,
            billingStatus: "free_playground_verified",
          },
          {
            stepId: "s2",
            title: "步骤2：Flow 参考图生成",
            platform: "flow",
            action: "flow:generate_image",
            dependsOn: ["s1"],
            count: 1,
            creditPool: "daily_flow_credits",
            creditsPerItemUpperBound: 2,
          },
        ],
      },
    });
    const twoStepPlan = (twoStepPlanRes.structuredContent as { plan: PlanPreviewResult }).plan;

    const initialOpen = await client.callTool({
      name: "hub_open",
      arguments: { projectId, tab: "tasks" },
    });

    const resourceRes = await client.readResource({ uri: "ui://ai-hub/panel.html" });
    const panelContent = resourceRes.contents[0];
    assert.ok(panelContent && "text" in panelContent);
    const panelHtml = panelContent.text;

    const server = http.createServer((req, res) => {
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

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const hostUrl = `http://127.0.0.1:${port}/`;

    const browser = await chromium.launch({
      executablePath: browserExecutable,
      headless: true,
    });

    try {
      const page = await browser.newPage({ viewport: { width: 375, height: 820 } });
      const consoleErrors: string[] = [];
      const pageErrors: string[] = [];
      page.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
      });
      page.on("pageerror", (err) => pageErrors.push(err.message));

      await page.exposeFunction(
        "__mcpCallTool",
        async (name: string, args: Record<string, unknown>) => {
          return await client.callTool({ name, arguments: args });
        },
      );

      await page.addInitScript((initResult) => {
        window.addEventListener("DOMContentLoaded", () => {
          const bridge = (window as unknown as { __hostBridge?: { pendingInitialResult: unknown } })
            .__hostBridge;
          if (bridge) bridge.pendingInitialResult = initResult;
        });
      }, initialOpen);

      await page.goto(hostUrl, { waitUntil: "domcontentloaded" });
      const frame = page.frameLocator("#mcp-app-frame");
      await frame.locator("#panel-tasks").waitFor({ state: "visible", timeout: 10000 });

      // AC1 Step 1: Conversation (Agent MCP client) starts async 2-step long task AFTER browser is ready!
      const startRes = await client.callTool({
        name: "hub_submit",
        arguments: {
          projectId,
          planId: twoStepPlan.planId,
          policyVersion: 1,
          requestKey: "ui-ac1-long-task",
          dispatchMode: "async",
          simulation: {
            stepOverrides: {
              s1: { delayMs: 1600 },
            },
          },
        },
      });
      const ac1JobId = (startRes.structuredContent as { job: JobDetailView }).job.jobId;

      // Refresh panel to pull the live running job started from conversation, then click "暂停后续步骤" via keyboard!
      await frame.locator("#btn-refresh").click();
      const pauseBtn = frame.getByTestId(`btn-pause-job-${ac1JobId}`);
      await pauseBtn.waitFor({ state: "visible", timeout: 10000 });
      await pauseBtn.focus();
      await page.keyboard.press("Enter");

      // Immediately shows in-flight warning ("已停止新派发；当前有 1 个已在途步骤...")
      await frame.getByTestId("job-inflight-warning").waitFor({ state: "visible", timeout: 5000 });
      const warnText = (await frame.getByTestId("job-inflight-warning").textContent()) ?? "";
      assert.ok(warnText.includes("已停止新派发"));
      assert.ok(warnText.includes("已在途步骤"));

      // Poll server deterministically until Step 1 settles and job reaches "paused"
      const pauseDeadline = Date.now() + 8000;
      while (Date.now() < pauseDeadline) {
        const checkJob = await client.callTool({
          name: "hub_jobs",
          arguments: { projectId, jobId: ac1JobId },
        });
        const j = (checkJob.structuredContent as { job?: JobDetailView }).job;
        if (j?.status === "paused") {
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }

      // AC1 Step 2: Destroy and recreate the side panel iframe (simulate closing & reopening panel!)
      await page.evaluate(() => {
        (window as unknown as { __hostBridge: { recreateFrame: () => void } }).__hostBridge.recreateFrame();
      });

      const reopenedFrame = page.frameLocator("#mcp-app-frame");
      // Reopened panel auto-hydrates from server via hub_app_poll and restores the EXACT same jobId!
      const reopenedCard = reopenedFrame.getByTestId(`job-card-${ac1JobId}`);
      await reopenedCard.waitFor({ state: "visible", timeout: 10000 });
      const reopenedStatus =
        (await reopenedFrame.getByTestId(`job-status-${ac1JobId}`).textContent()) ?? "";
      assert.equal(reopenedStatus.trim(), "已暂停");
      const cardText = (await reopenedCard.textContent()) ?? "";
      assert.ok(cardText.includes("进度 1/2"), `Expected 进度 1/2 after reopen, got: ${cardText}`);

      // Expand persisted step logs via keyboard on the reopened panel!
      const logsToggle = reopenedFrame.getByTestId(`btn-toggle-logs-${ac1JobId}`);
      await logsToggle.focus();
      await page.keyboard.press("Enter");
      const logsText =
        (await reopenedFrame.getByTestId(`job-logs-${ac1JobId}`).textContent()) ?? "";
      assert.ok(logsText.includes("暂停"), "Reopened panel must show persisted pause & step logs");

      // AC1 Step 3: Resume the exact same job from CONVERSATION (Agent MCP client calls hub_control)!
      const convResume = await client.callTool({
        name: "hub_control",
        arguments: {
          action: "resume_job",
          source: "agent",
          projectId,
          jobId: ac1JobId,
          expectedVersion: 2,
          dispatchMode: "sync",
          reason: "对话恢复任务直至完成",
        },
      });
      assert.equal(convResume.isError, false);
      assert.equal((convResume.structuredContent as { job: JobDetailView }).job.status, "completed");

      // Refresh panel and confirm completed state for exact same jobId!
      await reopenedFrame.locator("#btn-refresh").click();
      await reopenedFrame
        .getByTestId(`job-status-${ac1JobId}`)
        .filter({ hasText: "已完成" })
        .waitFor({ timeout: 10000 });

      // AC2 UI: Overview tab one-click Pause Project / Resume Project via keyboard!
      await reopenedFrame.locator("#tab-overview").click();
      const pauseProjBtn = reopenedFrame.getByTestId("btn-pause-project");
      await pauseProjBtn.waitFor({ state: "visible", timeout: 10000 });
      await pauseProjBtn.focus();
      await page.keyboard.press("Enter");

      await reopenedFrame.getByTestId("overview-pause-notice").waitFor({ state: "visible", timeout: 10000 });
      const pauseNoticeText =
        (await reopenedFrame.getByTestId("overview-pause-notice").textContent()) ?? "";
      assert.ok(pauseNoticeText.includes("已停止新派发"));
      assert.ok(pauseNoticeText.includes("已在途步骤"));

      const resumeProjBtn = reopenedFrame.getByTestId("btn-resume-project");
      await resumeProjBtn.focus();
      await page.keyboard.press("Enter");
      await reopenedFrame
        .getByTestId("overview-dispatch-status")
        .filter({ hasText: "正常派发" })
        .waitFor({ timeout: 10000 });

      // AC3 UI: Running hub_owned Colab runtime -> inline target & unsaved files confirmation -> early stop!
      // Also verify external_owned runtime has NO stop button and shows forbidden notice!
      const colabPlanRes = await client.callTool({
        name: "hub_plan",
        arguments: {
          projectId,
          goal: "Colab 自建实例提前停机面板验收",
          steps: [
            {
              stepId: "rt_step",
              title: "Colab 模拟试跑实例",
              platform: "colab",
              action: "colab:run_script",
              scriptId,
              hardware: "t4",
              maxDurationMinutes: 30,
              cuRateUpperBound: 2,
            },
          ],
        },
      });
      const colabPlan = (colabPlanRes.structuredContent as { plan: PlanPreviewResult }).plan;

      const hubRtSub = await client.callTool({
        name: "hub_submit",
        arguments: {
          projectId,
          planId: colabPlan.planId,
          policyVersion: 1,
          requestKey: "ui-ac3-hub-rt",
          dispatchMode: "async",
          simulation: {
            stepOverrides: {
              rt_step: {
                delayMs: 12000,
                spawnsRuntime: true,
                runtimeOwnership: "hub_owned",
                runtimeSessionName: "hub-ui-t4",
                unsavedFiles: ["epoch-3.ckpt", "loss-log.json"],
              },
            },
          },
        },
      });
      const hubRt = (hubRtSub.structuredContent as { job: JobDetailView }).job.runtimes[0]!;

      const extRtSub = await client.callTool({
        name: "hub_submit",
        arguments: {
          projectId,
          planId: colabPlan.planId,
          policyVersion: 1,
          requestKey: "ui-ac3-ext-rt",
          dispatchMode: "async",
          simulation: {
            stepOverrides: {
              rt_step: {
                delayMs: 1500,
                spawnsRuntime: true,
                runtimeOwnership: "external_owned",
                runtimeSessionName: "external-user-session",
              },
            },
          },
        },
      });
      const extRt = (extRtSub.structuredContent as { job: JobDetailView }).job.runtimes[0]!;

      await reopenedFrame.locator("#tab-tasks").click();
      await reopenedFrame.locator("#btn-refresh").click();

      // Verify external runtime is forbidden from stopping in UI
      await reopenedFrame
        .getByTestId(`runtime-stop-forbidden-${extRt.runtimeId}`)
        .waitFor({ state: "visible", timeout: 10000 });

      // Click "提前停止实例" for hub_owned runtime -> opens inline confirmation with unsaved files!
      const openEarlyStopBtn = reopenedFrame.getByTestId(`btn-early-stop-${hubRt.runtimeId}`);
      await openEarlyStopBtn.waitFor({ state: "visible", timeout: 10000 });
      await openEarlyStopBtn.click();

      const confirmBox = reopenedFrame.getByTestId(`early-stop-confirm-${hubRt.runtimeId}`);
      await confirmBox.waitFor({ state: "visible", timeout: 10000 });
      const confirmBoxText = (await confirmBox.textContent()) ?? "";
      assert.ok(confirmBoxText.includes(hubRt.runtimeId));
      assert.ok(confirmBoxText.includes("epoch-3.ckpt"));
      assert.ok(confirmBoxText.includes("loss-log.json"));

      const confirmStopBtn = reopenedFrame.getByTestId(`btn-confirm-early-stop-${hubRt.runtimeId}`);
      assert.equal(await confirmStopBtn.isDisabled(), true, "Confirm button must be disabled before checkbox acknowledgement");

      await reopenedFrame.locator(`#ack-early-stop-${hubRt.runtimeId}`).check();
      assert.equal(await confirmStopBtn.isDisabled(), false);
      await confirmStopBtn.click();

      await reopenedFrame
        .getByTestId(`job-runtime-${hubRt.runtimeId}`)
        .filter({ hasText: "已手动提前停止" })
        .waitFor({ timeout: 10000 });

      // AC3 UI: Non-cancellable Flow cancel displays possible-charge warning in panel
      const nonCancelSub = await client.callTool({
        name: "hub_submit",
        arguments: {
          projectId,
          planId: twoStepPlan.planId,
          policyVersion: 1,
          requestKey: "ui-ac3-noncancel",
          dispatchMode: "async",
          simulation: {
            stepOverrides: {
              s1: { delayMs: 2000, cancellable: false },
            },
          },
        },
      });
      const nonCancelJobId = (nonCancelSub.structuredContent as { job: JobDetailView }).job.jobId;
      await reopenedFrame.locator("#btn-refresh").click();
      const cancelBtn = reopenedFrame.getByTestId(`btn-cancel-job-${nonCancelJobId}`);
      await cancelBtn.waitFor({ state: "visible", timeout: 10000 });
      await cancelBtn.click();
      await reopenedFrame
        .getByTestId(`job-status-${nonCancelJobId}`)
        .filter({ hasText: "已取消" })
        .waitFor({ timeout: 10000 });
      const cancelCardText =
        (await reopenedFrame.getByTestId(`job-card-${nonCancelJobId}`).textContent()) ?? "";
      assert.ok(
        cancelCardText.includes("无法中断") || cancelCardText.includes("无法中途终止") || cancelCardText.includes("仍可能"),
        `Expected non-cancellable possible-charge warning in card, got: ${cancelCardText}`,
      );

      // Verify ZERO horizontal overflow at 320px / 375px / 860px across ALL 3 tabs!
      for (const width of [320, 375, 860]) {
        await page.setViewportSize({ width, height: 820 });
        for (const tabId of ["overview", "tasks", "budget"] as const) {
          await reopenedFrame.locator(`#tab-${tabId}`).click();
          await reopenedFrame.locator(`#panel-${tabId}`).waitFor({ state: "visible" });
          const handle = await page.locator("#mcp-app-frame").elementHandle();
          const cf = await handle?.contentFrame();
          assert.ok(cf);
          const m = await cf.evaluate(() => ({
            scrollWidth: document.documentElement.scrollWidth,
            innerWidth: window.innerWidth,
          }));
          assert.ok(
            m.scrollWidth <= m.innerWidth,
            `Horizontal overflow on T07 ${tabId} tab at width=${width}: ${m.scrollWidth} > ${m.innerWidth}`,
          );
        }
      }

      const calledTools = await page.evaluate(
        () => (window as unknown as { __hostBridge: { toolCalls: string[] } }).__hostBridge.toolCalls,
      );
      assert.ok(calledTools.includes("hub_control"), "Panel MUST call shared public hub_control tool");

      assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join("; ")}`);
      assert.deepEqual(consoleErrors, [], `Unexpected console/CSP errors: ${consoleErrors.join("; ")}`);
    } finally {
      await browser.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await client.close();
      await transport.close();
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      fs.rmSync(isolatedCwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});
