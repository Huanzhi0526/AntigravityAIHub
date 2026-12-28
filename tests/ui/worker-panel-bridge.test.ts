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
import type { HubSnapshot, PlanPreviewResult } from "../../src/shared/index.js";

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
  <title>Simulated Antigravity Host (T06)</title>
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
      pendingInitialResult: null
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

describe("T06 Real Chromium UI Bridge: Tasks tab autonomous simulated run, budget linkage, blocked reason display, ledger expansion, and 320/375/860px zero overflow", () => {
  it("submits preflighted 3-platform plan from panel, displays job steps/artifacts/ledger and live Used/Reserved/Available, displays price-spike block reason, and stays zero-overflow at 320/375/860px", async () => {
    const browserExecutable = findLocalChromiumExecutable();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-t06-ui-data-"));
    const isolatedCwd = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-t06-ui-cwd-"));
    const workspace = path.join(isolatedCwd, "ws-ui-worker");
    const inputsDir = path.join(workspace, "inputs");
    const scriptsDir = path.join(workspace, "scripts");
    fs.mkdirSync(inputsDir, { recursive: true });
    fs.mkdirSync(scriptsDir, { recursive: true });
    const refImg = path.join(inputsDir, "character.png");
    const smokePy = path.join(scriptsDir, "smoke.py");
    fs.writeFileSync(refImg, "img", "utf-8");
    fs.writeFileSync(smokePy, "print('smoke ok')\n", "utf-8");

    const client = new Client(
      { name: "antigravity-t06-ui-test", version: "2.43.1" },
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

    // 1. Open workspace on default session directly into tasks tab & approve 3-platform policy
    const openRes = await client.callTool({
      name: "hub_open",
      arguments: { workspacePath: workspace, projectAlias: "任务面板验收项目", tab: "tasks" },
    });
    const projectId = (openRes.structuredContent as unknown as HubSnapshot).activeProject!.projectId;

    const propRes = await client.callTool({
      name: "hub_policy",
      arguments: {
        action: "propose",
        projectId,
        reason: "面板任务验收预算",
        changes: {
          accountAlias: "任务面板主号",
          outputDirScope: "AIHub/outputs",
          allowedPlatforms: ["colab", "flow", "aistudio"],
          allowedActions: ["colab:run_script", "flow:generate_image", "aistudio:analyze"],
          addAllowedInputDirs: [{ path: inputsDir, label: "角色参考目录" }],
          addApprovedScripts: [{ path: smokePy, label: "smoke.py", platform: "colab" }],
          colab: {
            cu: { accountCycleLimit: 10, projectLimit: 10, taskLimit: 5, safetyMargin: 0 },
            durationMinutes: { accountCycleLimit: 90, projectLimit: 90, taskLimit: 40, safetyMargin: 0 },
            maxConcurrentRuntimes: 1,
          },
          flow: {
            flowCredits: { accountCycleLimit: 8, projectLimit: 8, taskLimit: 8, safetyMargin: 0 },
            imageCount: { accountCycleLimit: 12, projectLimit: 12, taskLimit: 4, safetyMargin: 0 },
            allowedCreditPools: ["daily_flow_credits"],
          },
          aistudio: {
            modelLimits: {
              "gemini-2.5-pro": { accountCycleLimit: 10, projectLimit: 10, taskLimit: 5, safetyMargin: 0 },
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

    const pollRes = await client.callTool({
      name: "hub_app_poll",
      arguments: { refresh: true },
    });
    const pollSnap = (pollRes.structuredContent as { snapshot: HubSnapshot }).snapshot;
    const token = pollSnap.policy.pendingProposals.find(
      (p) => p.proposalId === proposal.proposalId,
    )!.challengeToken;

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

    // 2. Create a 3-platform preflighted plan (consumes 4 Flow credits out of 8, leaving 4)
    const planRes = await client.callTool({
      name: "hub_plan",
      arguments: {
        projectId,
        goal: "面板自主模拟三平台流程",
        steps: [
          {
            stepId: "s_ai",
            title: "特征分析",
            platform: "aistudio",
            action: "aistudio:analyze",
            modelId: "gemini-2.5-pro",
            submissionCount: 1,
            billingStatus: "free_playground_verified",
            inputs: [refImg],
          },
          {
            stepId: "s_flow",
            title: "生成 2 张图（4 积分）",
            platform: "flow",
            action: "flow:generate_image",
            dependsOn: ["s_ai"],
            count: 2,
            creditPool: "daily_flow_credits",
            creditsPerItemUpperBound: 2,
            inputs: [refImg],
          },
          {
            stepId: "s_colab",
            title: "Colab 试跑 20 分钟",
            platform: "colab",
            action: "colab:run_script",
            dependsOn: ["s_flow"],
            scriptId,
            maxDurationMinutes: 20,
            cuRateUpperBound: 2,
          },
        ],
      },
    });
    const plan = (planRes.structuredContent as { plan: PlanPreviewResult }).plan;
    assert.equal(plan.canDispatch, true);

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
      const page = await browser.newPage({ viewport: { width: 375, height: 800 } });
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

      // 3. Trigger simulated execution via keyboard (focus + Enter) on the preflighted plan button
      const submitBtn = frame.locator(`[data-action="submit-plan"][data-plan-id="${plan.planId}"]`).first();
      await submitBtn.waitFor({ state: "visible", timeout: 10000 });
      await submitBtn.focus();
      await page.keyboard.press("Enter");

      // Wait for completed job card & updated budget linkage (Flow: used 4, reserved 0, available 4)
      await frame.getByTestId("tasks-completed-count").filter({ hasText: "1" }).waitFor({
        timeout: 10000,
      });

      const jobListText = (await frame.getByTestId("job-list").textContent()) ?? "";
      assert.ok(jobListText.includes("已完成"));
      assert.ok(jobListText.includes("进度 3/3"));
      assert.ok(jobListText.includes("模拟产物清单（5）"));
      assert.ok(jobListText.includes("真实外部调用 0"));

      const flowUnitText =
        (await frame.getByTestId("tasks-unit-flow-flow_credits").textContent()) ?? "";
      assert.ok(flowUnitText.includes("已用 4 积分"));
      assert.ok(flowUnitText.includes("预留 0 积分"));
      assert.ok(flowUnitText.includes("可用 4 积分"));

      // Expand budget ledger entries via keyboard
      const ledgerBtn = frame.locator('[data-action="toggle-job-ledger"]').first();
      await ledgerBtn.focus();
      await page.keyboard.press("Enter");
      const expandedText = (await frame.getByTestId("job-list").textContent()) ?? "";
      assert.ok(expandedText.includes("预算账本流水"));
      assert.ok(expandedText.includes("结算扣用"));

      // 4. Trigger a price-spike blocked job (2 -> 5) & an in-flight unknown_submission (reserved 2) from Agent, then refresh panel!
      const spikePlanRes = await client.callTool({
        name: "hub_plan",
        arguments: {
          projectId,
          goal: "单图计划（模拟涨价至 5 拦截）",
          steps: [
            {
              stepId: "s_spike",
              title: "涨价检查生图",
              platform: "flow",
              action: "flow:generate_image",
              count: 1,
              creditPool: "daily_flow_credits",
              creditsPerItemUpperBound: 2,
            },
          ],
        },
      });
      const spikePlan = (spikePlanRes.structuredContent as { plan: PlanPreviewResult }).plan;

      // First hold 2 credits in-flight -> used 4, reserved 2, available 2
      const holdRes = await client.callTool({
        name: "hub_submit",
        arguments: {
          projectId,
          planId: spikePlan.planId,
          policyVersion: 1,
          requestKey: "ui-hold-reserved-2",
          simulation: { stepOverrides: { s_spike: { outcome: "unknown_submission" } } },
        },
      });
      const holdJobId = (holdRes.structuredContent as { job: { jobId: string } }).job.jobId;

      // Then trigger price spike 2 -> 5 -> blocked with BUDGET_BLOCKED!
      const spikeRes = await client.callTool({
        name: "hub_submit",
        arguments: {
          projectId,
          planId: spikePlan.planId,
          policyVersion: 1,
          requestKey: "ui-price-spike-5",
          simulation: { stepOverrides: { s_spike: { liveFlowCreditsPerItem: 5 } } },
        },
      });
      const spikeJobId = (spikeRes.structuredContent as { job: { jobId: string } }).job.jobId;

      await frame.locator("#btn-refresh").click();
      await frame.getByTestId("tasks-blocked-count").filter({ hasText: "1" }).waitFor({
        timeout: 10000,
      });

      const flowAfterSpike =
        (await frame.getByTestId("tasks-unit-flow-flow_credits").textContent()) ?? "";
      assert.ok(flowAfterSpike.includes("已用 4 积分"), `Expected 已用 4 积分, got ${flowAfterSpike}`);
      assert.ok(flowAfterSpike.includes("预留 2 积分"), `Expected 预留 2 积分, got ${flowAfterSpike}`);
      assert.ok(flowAfterSpike.includes("可用 2 积分"), `Expected 可用 2 积分, got ${flowAfterSpike}`);

      const blockedReasonText =
        (await frame
          .getByTestId(`job-card-${spikeJobId}`)
          .getByTestId("job-blocked-reason")
          .textContent()) ?? "";
      assert.ok(blockedReasonText.includes("BUDGET_BLOCKED"));
      assert.ok(blockedReasonText.includes("5 积分"));

      const holdReasonText =
        (await frame
          .getByTestId(`job-card-${holdJobId}`)
          .getByTestId("job-blocked-reason")
          .textContent()) ?? "";
      assert.ok(holdReasonText.includes("SUBMISSION_UNKNOWN"));
      assert.ok(holdReasonText.includes("待对账"));

      // 5. Switch to Overview tab and confirm emergency blocked alert + live budget linkage render
      await frame.locator("#tab-overview").click();
      await frame.getByTestId("overview-blocked-alert").waitFor({ state: "visible", timeout: 10000 });
      await frame.getByTestId("overview-budget-linkage").waitFor({ state: "visible", timeout: 10000 });

      // 6. Verify ZERO horizontal overflow across 320px / 375px / 860px for all 3 tabs!
      for (const width of [320, 375, 860]) {
        await page.setViewportSize({ width, height: 800 });
        for (const tabId of ["overview", "tasks", "budget"] as const) {
          await frame.locator(`#tab-${tabId}`).click();
          await frame.locator(`#panel-${tabId}`).waitFor({ state: "visible" });
          const handle = await page.locator("#mcp-app-frame").elementHandle();
          const cf = await handle?.contentFrame();
          assert.ok(cf);
          const m = await cf.evaluate(() => ({
            scrollWidth: document.documentElement.scrollWidth,
            innerWidth: window.innerWidth,
          }));
          assert.ok(
            m.scrollWidth <= m.innerWidth,
            `Horizontal overflow on T06 ${tabId} tab at width=${width}: ${m.scrollWidth} > ${m.innerWidth}`,
          );
        }
      }

      const calledTools = await page.evaluate(
        () => (window as unknown as { __hostBridge: { toolCalls: string[] } }).__hostBridge.toolCalls,
      );
      assert.ok(calledTools.includes("hub_submit"), "Panel must invoke public hub_submit tool");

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
