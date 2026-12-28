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
  <title>Simulated Antigravity Host (T08)</title>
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

describe("T08 Real Chromium UI Bridge: reconciling alerts, official verify URL, verified vs estimated badges, keyboard reconcile/retry/redownload controls, and 320/375/860px zero overflow", () => {
  it("renders reconciling status & official verify link, triggers reconcile, retry_unsubmitted, and redownload_artifact via keyboard through public hub_control, and maintains zero horizontal overflow at 320/375/860px", async () => {
    const browserExecutable = findLocalChromiumExecutable();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-t08-ui-data-"));
    const isolatedCwd = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-t08-ui-cwd-"));
    const workspace = path.join(isolatedCwd, "ws-ui-reconcile");
    fs.mkdirSync(workspace, { recursive: true });

    const client = new Client(
      { name: "antigravity-t08-ui-test", version: "2.43.1" },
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

    const openRes = await client.callTool({
      name: "hub_open",
      arguments: { workspacePath: workspace, projectAlias: "对账面板验收项目", tab: "tasks" },
    });
    const projectId = (openRes.structuredContent as unknown as HubSnapshot).activeProject!.projectId;

    // Authorize Flow budget
    const propRes = await client.callTool({
      name: "hub_policy",
      arguments: {
        action: "propose",
        projectId,
        reason: "对账面板验收预算",
        changes: {
          accountAlias: "对账面板主号",
          allowedPlatforms: ["flow"],
          allowedActions: ["flow:generate_image"],
          flow: {
            flowCredits: { accountCycleLimit: 20, projectLimit: 20, taskLimit: 10, safetyMargin: 0 },
            imageCount: { accountCycleLimit: 20, projectLimit: 20, taskLimit: 10, safetyMargin: 0 },
            allowedCreditPools: ["daily_flow_credits"],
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
    const pollSnap = (pollRes.structuredContent as { snapshot: HubSnapshot }).snapshot;
    const token = pollSnap.policy.pendingProposals.find(
      (p) => p.proposalId === proposal.proposalId,
    )!.challengeToken;
    await client.callTool({
      name: "hub_app_confirm_policy",
      arguments: {
        projectId,
        proposalId: proposal.proposalId,
        basePolicyVersion: proposal.basePolicyVersion,
        challengeToken: token,
        decision: "approve",
      },
    });

    // Create plan for 3 test jobs in the panel:
    // Job 1: lost receipt -> remote succeeded_verified + external device spend note (panel clicks "核对原任务")
    // Job 2: lost receipt -> remote confirmed not_submitted -> panel clicks "重试已证实未提交项"
    // Job 3: estimated settlement + disk_full write failure -> panel clicks "补下载原产物"
    const planRes = await client.callTool({
      name: "hub_plan",
      arguments: {
        projectId,
        goal: "面板对账恢复、安全重试与补下载验证",
        steps: [
          {
            stepId: "s_flow_ui",
            title: "Flow 参考图生成",
            platform: "flow",
            action: "flow:generate_image",
            count: 1,
            creditPool: "daily_flow_credits",
            creditsPerItemUpperBound: 2,
          },
        ],
      },
    });
    const plan = (planRes.structuredContent as { plan: PlanPreviewResult }).plan;

    // Job 1: lost receipt (remote succeeded_verified + external spend)
    const sub1 = await client.callTool({
      name: "hub_submit",
      arguments: {
        projectId,
        planId: plan.planId,
        policyVersion: 1,
        requestKey: "ui-reconcile-verified",
        simulation: {
          stepOverrides: {
            s_flow_ui: {
              outcome: "unknown_submission",
              remoteStateAfterDisconnect: "succeeded_verified",
              externalDeviceSpend: {
                unitKey: "flow_credits",
                deltaMinor: 3,
                observedBalanceMinor: 5,
                note: "另一设备网页消费",
              },
            },
          },
        },
      },
    });
    const job1Id = (sub1.structuredContent as { job: JobDetailView }).job.jobId;

    // Job 2: lost receipt -> remote confirms not_submitted -> ready for panel safe retry button!
    const sub2 = await client.callTool({
      name: "hub_submit",
      arguments: {
        projectId,
        planId: plan.planId,
        policyVersion: 1,
        requestKey: "ui-retry-unsubmitted",
        simulation: {
          stepOverrides: {
            s_flow_ui: {
              outcome: "unknown_submission",
              remoteStateAfterDisconnect: "not_submitted",
            },
          },
        },
      },
    });
    const job2Id = (sub2.structuredContent as { job: JobDetailView }).job.jobId;
    await client.callTool({
      name: "hub_control",
      arguments: { action: "reconcile", projectId, jobId: job2Id },
    });

    // Job 3: remote succeeded_estimated + local disk_full -> ready for panel redownload button!
    const sub3 = await client.callTool({
      name: "hub_submit",
      arguments: {
        projectId,
        planId: plan.planId,
        policyVersion: 1,
        requestKey: "ui-redownload-estimated",
        simulation: {
          stepOverrides: {
            s_flow_ui: {
              outcome: "succeed",
              settlementSource: "estimated",
              artifactWriteFailure: "disk_full",
            },
          },
        },
      },
    });
    const job3Id = (sub3.structuredContent as { job: JobDetailView }).job.jobId;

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

      // 1. Verify Job 1 (reconciling): shows SUBMISSION_UNKNOWN, official verify URL, reconcile button, and NO retry button!
      const card1 = frame.getByTestId(`job-card-${job1Id}`);
      await card1.waitFor({ state: "visible", timeout: 10000 });
      const card1TextBefore = (await card1.textContent()) ?? "";
      assert.ok(card1TextBefore.includes("SUBMISSION_UNKNOWN"));
      assert.ok(card1TextBefore.includes("https://labs.google/fx/tools/flow"));
      assert.equal(
        await card1.locator('[data-action="control-retry-unsubmitted"]').count(),
        0,
        "Unknown reconciling job MUST NOT expose safe-retry button",
      );

      // Verify opening official verify URL via keyboard works
      const officialBtn = card1.getByTestId("btn-official-verify-s_flow_ui");
      await officialBtn.focus();
      await page.keyboard.press("Enter");
      await page.waitForFunction(
        () =>
          ((window as unknown as { __hostBridge?: { openedLinks?: string[] } }).__hostBridge
            ?.openedLinks?.length ?? 0) > 0,
        { timeout: 5000 },
      );
      const openedLinks = await page.evaluate(
        () => (window as unknown as { __hostBridge: { openedLinks: string[] } }).__hostBridge.openedLinks,
      );
      assert.ok(openedLinks.includes("https://labs.google/fx/tools/flow"));

      // 2. Trigger "核对原任务" on Job 1 via keyboard -> settles as platform_verified with external spend note & 0 resubmits!
      const recBtn1 = card1.getByTestId("btn-reconcile-s_flow_ui");
      await recBtn1.focus();
      await page.keyboard.press("Enter");
      await card1.getByTestId("job-settlement-source-platform_verified").waitFor({ timeout: 10000 });
      const card1TextAfter = (await card1.textContent()) ?? "";
      assert.ok(card1TextAfter.includes("平台实测凭证"));
      assert.ok(card1TextAfter.includes("重投 0 次"));
      assert.ok(card1TextAfter.includes("外部设备消费隔离"));

      // 3. Verify Job 2 exposes "重试已证实未提交项", trigger via keyboard -> completes!
      const card2 = frame.getByTestId(`job-card-${job2Id}`);
      const retryBtn2 = card2.getByTestId("btn-retry-unsubmitted-s_flow_ui");
      await retryBtn2.waitFor({ state: "visible", timeout: 10000 });
      await retryBtn2.focus();
      await page.keyboard.press("Enter");
      await card2.filter({ hasText: "已完成" }).waitFor({ timeout: 10000 });

      // 4. Verify Job 3 shows "保守估计（无精确账单）" + "落盘失败待补下载" + remoteArtifactRef, trigger "补下载原产物" via keyboard!
      const card3 = frame.getByTestId(`job-card-${job3Id}`);
      const card3TextBefore = (await card3.textContent()) ?? "";
      assert.ok(card3TextBefore.includes("保守估计（无精确账单）"), "Estimated settlement MUST be clearly labeled");
      assert.ok(card3TextBefore.includes("落盘失败待补下载"));
      assert.ok(card3TextBefore.includes("原远端引用"));

      const redlBtn3 = card3.getByTestId("btn-redownload-step-s_flow_ui");
      await redlBtn3.focus();
      await page.keyboard.press("Enter");
      await card3.filter({ hasText: "已完成" }).waitFor({ timeout: 10000 });
      const card3TextAfter = (await card3.textContent()) ?? "";
      assert.ok(card3TextAfter.includes("重新生成 0 次"));
      assert.ok(card3TextAfter.includes("已补取 1 次"));

      // 5. Verify public hub_control was invoked for all 3 control actions
      const calledTools = await page.evaluate(
        () =>
          (window as unknown as { __hostBridge: { toolCalls: Array<{ name: string; action: string | null }> } })
            .__hostBridge.toolCalls,
      );
      assert.ok(calledTools.some((c) => c.name === "hub_control" && c.action === "reconcile"));
      assert.ok(calledTools.some((c) => c.name === "hub_control" && c.action === "retry_unsubmitted"));
      assert.ok(calledTools.some((c) => c.name === "hub_control" && c.action === "redownload_artifact"));

      // 6. Verify ZERO horizontal overflow across 320px / 375px / 860px on ALL 3 tabs!
      for (const width of [320, 375, 860]) {
        await page.setViewportSize({ width, height: 820 });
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
            `Horizontal overflow on T08 ${tabId} tab at width=${width}: ${m.scrollWidth} > ${m.innerWidth}`,
          );
        }
      }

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
