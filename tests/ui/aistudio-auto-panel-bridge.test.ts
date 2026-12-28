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
import { PURE_PLAYGROUND_URL } from "../../src/adapters/aistudio/sanitizer.js";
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

function buildIsolatedOfflineEnv(isolatedHome: string): Record<string, string> {
  const clean: Record<string, string> = {};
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
    clean[key] = value;
  }
  clean.PATH = path.dirname(process.execPath);
  clean.USERPROFILE = isolatedHome;
  clean.HOME = isolatedHome;
  clean.LOCALAPPDATA = isolatedHome;
  clean.APPDATA = isolatedHome;
  return clean;
}

function buildSimulatedHostHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Simulated Antigravity MCP Apps Host (T14)</title>
  <style>
    html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; }
    #mcp-app-frame { width: 100%; height: 100%; border: 0; display: block; }
  </style>
</head>
<body>
  <iframe id="mcp-app-frame" src="/panel.html"></iframe>
  <script>
    window.__hostBridge = {
      pendingInitialResult: null,
      openedLinks: []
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
            hostInfo: { name: "AntigravityHostSimT14", version: "2.43.1" },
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
                  "--color-text-primary": "#1b2422",
                  "--color-border-primary": "#d7e0dc"
                }
              }
            }
          }
        }, "*");
        return;
      }

      if (msg.method === "ui/notifications/initialized") {
        if (window.__hostBridge.pendingInitialResult) {
          const init = window.__hostBridge.pendingInitialResult;
          window.__hostBridge.pendingInitialResult = null;
          frame.contentWindow.postMessage({
            jsonrpc: "2.0",
            method: "ui/notifications/tool-result",
            params: init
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

function buildValidJson(tag: string): string {
  return JSON.stringify({
    characterFeatures: {
      summary: `${tag} 角色视觉特征摘要`,
      outfit: `${tag} 立领外套与金属扣件`,
      palette: ["#1e3a5f 藏青", "#d4af37 暖金"],
    },
    basePrompt: `${tag} consistent character portrait in clean studio lighting`,
    variations: [
      { title: "正面", compositionPrompt: "front full-body view" },
      { title: "3/4", compositionPrompt: "three-quarter medium portrait" },
      { title: "背面", compositionPrompt: "back view showing outfit detail" },
      { title: "动态", compositionPrompt: "dynamic walking side profile" },
    ],
  });
}

describe("T14 Side Panel UI Bridge: Capability Level, One-Time Permit Status, Auto-Fallback & Reconciling Anti-Duplicate Warning, and Automated vs Manual Origin Badges", () => {
  it("renders honest capability badges, permit list, fallback-to-handoff reason, reconciling anti-duplicate warning, and distinct automated vs manual_handoff badges across 320/375/860px with zero overflow and keyboard navigation", async () => {
    const browserExecutable = findLocalChromiumExecutable();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-t14-ui-data-"));
    const isolatedCwd = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-t14-ui-cwd-"));
    const ws = path.join(isolatedCwd, "ws-t14-ui");
    fs.mkdirSync(ws, { recursive: true });

    const client = new Client(
      { name: "antigravity-t14-ui-test", version: "2.43.1" },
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
      env: buildIsolatedOfflineEnv(isolatedCwd),
      stderr: "pipe",
    });

    await client.connect(transport);

    // 1. Seed project & human-confirmed policy
    const openRes = await client.callTool({
      name: "hub_open",
      arguments: { workspacePath: ws, projectAlias: "右侧栏T14能力与来源验收" },
    });
    const projectId = (openRes.structuredContent as unknown as HubSnapshot).activeProject!.projectId;

    const propRes = await client.callTool({
      name: "hub_policy",
      arguments: {
        action: "propose",
        projectId,
        reason: "T14 面板验收策略",
        changes: {
          accountAlias: "面板主账号",
          allowedPlatforms: ["aistudio", "flow"],
          allowedActions: ["aistudio:analyze", "flow:generate_image"],
          aistudio: {
            modelLimits: {
              "gemini-2.5-pro": { accountCycleLimit: 10, projectLimit: 10, taskLimit: 3, safetyMargin: 0 },
            },
          },
          flow: {
            flowCredits: { accountCycleLimit: 60, projectLimit: 60, taskLimit: 10, safetyMargin: 0 },
            imageCount: { accountCycleLimit: 24, projectLimit: 24, taskLimit: 4, safetyMargin: 0 },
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
    const poll = await client.callTool({ name: "hub_app_poll", arguments: { refresh: true } });
    const token = (poll.structuredContent as { snapshot: HubSnapshot }).snapshot.policy
      .pendingProposals[0]!.challengeToken;
    const confirm = await client.callTool({
      name: "hub_app_confirm_policy",
      arguments: {
        projectId,
        proposalId: proposal.proposalId,
        basePolicyVersion: proposal.basePolicyVersion,
        challengeToken: token,
        decision: "approve",
      },
    });
    const policyVersion = (confirm.structuredContent as { result: { policyVersion: number } })
      .result.policyVersion;

    const makePlan = async (goal: string) => {
      const pRes = await client.callTool({
        name: "hub_plan",
        arguments: {
          projectId,
          goal,
          steps: [
            {
              stepId: "s_ai",
              title: "AI Studio 特征分析",
              platform: "aistudio",
              action: "aistudio:analyze",
              executionChannel: "playground_auto",
              handoffMode: "auto_or_handoff",
              modelId: "gemini-2.5-pro",
              submissionCount: 1,
              promptText: "请输出角色特征与 4 条构图差异 JSON。",
              expectedVariationCount: 4,
            },
            {
              stepId: "s_flow",
              title: "Flow 下游模拟生图",
              platform: "flow",
              action: "flow:generate_image",
              dependsOn: ["s_ai"],
              count: 2,
              creditPool: "daily_flow_credits",
              creditsPerItemUpperBound: 2,
            },
          ],
        },
      });
      return (pRes.structuredContent as { plan: PlanPreviewResult }).plan;
    };

    const healthyObsArgs = {
      autoRunEnabled: true,
      accountAlias: "面板主账号",
      selectedModel: "gemini-2.5-pro",
      pageMode: "playground_normal",
      observedPageUrl: PURE_PLAYGROUND_URL,
      pageStructureVerified: true,
      billingIndicator: "free_tier",
      hasPaidApiKey: false,
      permitBindingReliable: true,
      antiDuplicateGuardAvailable: true,
      domControlsPresent: {
        promptInput: true,
        modelSelector: true,
        runButton: true,
        billingIndicator: true,
      },
    };

    // Job 1: Automated verified readback completed!
    const plan1 = await makePlan("任务1：可核实会话自动回读完成");
    const sub1 = await client.callTool({
      name: "hub_submit",
      arguments: { projectId, planId: plan1.planId, policyVersion, requestKey: "ui-t14-auto-ok" },
    });
    const job1Id = (sub1.structuredContent as { job: JobDetailView }).job.jobId;
    const iss1 = await client.callTool({
      name: "hub_handoff",
      arguments: { action: "issue_step_permit", projectId, jobId: job1Id, stepId: "s_ai" },
    });
    const iss1Data = iss1.structuredContent as {
      permit: { permitId: string };
      permitNonce: string;
      antiDuplicateLockKey: string;
    };
    await client.callTool({
      name: "hub_handoff",
      arguments: {
        action: "verify_permit_gate",
        projectId,
        permitId: iss1Data.permit.permitId,
        permitNonce: iss1Data.permitNonce,
        gateStage: "pre_upload",
        ...healthyObsArgs,
      },
    });
    await client.callTool({
      name: "hub_handoff",
      arguments: {
        action: "verify_permit_gate",
        projectId,
        permitId: iss1Data.permit.permitId,
        permitNonce: iss1Data.permitNonce,
        gateStage: "pre_submit",
        boundPermitNonce: iss1Data.permitNonce,
        ...healthyObsArgs,
      },
    });
    await client.callTool({
      name: "hub_handoff",
      arguments: {
        action: "mark_permit_submitting",
        projectId,
        permitId: iss1Data.permit.permitId,
        permitNonce: iss1Data.permitNonce,
        antiDuplicateLockKey: iss1Data.antiDuplicateLockKey,
        remoteSessionRef: "pg_ui_auto_01",
      },
    });
    await client.callTool({
      name: "hub_handoff",
      arguments: {
        action: "complete_auto_readback",
        projectId,
        permitId: iss1Data.permit.permitId,
        rawResultText: buildValidJson("自动分析"),
        remoteSessionRef: "pg_ui_auto_01",
        completedAt: "2026-12-29T10:30:00.000Z",
      },
    });

    // Job 2: Pre-submit paid key blocked -> lossless fallback to waiting_handoff!
    const plan2 = await makePlan("任务2：遇付费Key降级转人工接手");
    const sub2 = await client.callTool({
      name: "hub_submit",
      arguments: { projectId, planId: plan2.planId, policyVersion, requestKey: "ui-t14-fallback" },
    });
    const job2Id = (sub2.structuredContent as { job: JobDetailView }).job.jobId;
    const iss2 = await client.callTool({
      name: "hub_handoff",
      arguments: { action: "issue_step_permit", projectId, jobId: job2Id, stepId: "s_ai" },
    });
    const iss2Data = iss2.structuredContent as { permit: { permitId: string }; permitNonce: string };
    await client.callTool({
      name: "hub_handoff",
      arguments: {
        action: "verify_permit_gate",
        projectId,
        permitId: iss2Data.permit.permitId,
        permitNonce: iss2Data.permitNonce,
        gateStage: "pre_upload",
        ...healthyObsArgs,
        billingIndicator: "paid_billing",
        hasPaidApiKey: true,
        billingBadgeText: "Paid API Key",
      },
    });

    // Job 3: Disconnect after submit -> reconciling anti-duplicate warning!
    const plan3 = await makePlan("任务3：提交后失联待对账防重交");
    const sub3 = await client.callTool({
      name: "hub_submit",
      arguments: { projectId, planId: plan3.planId, policyVersion, requestKey: "ui-t14-reconciling" },
    });
    const job3Id = (sub3.structuredContent as { job: JobDetailView }).job.jobId;
    const iss3 = await client.callTool({
      name: "hub_handoff",
      arguments: { action: "issue_step_permit", projectId, jobId: job3Id, stepId: "s_ai" },
    });
    const iss3Data = iss3.structuredContent as {
      permit: { permitId: string };
      permitNonce: string;
      antiDuplicateLockKey: string;
    };
    await client.callTool({
      name: "hub_handoff",
      arguments: {
        action: "verify_permit_gate",
        projectId,
        permitId: iss3Data.permit.permitId,
        permitNonce: iss3Data.permitNonce,
        gateStage: "pre_upload",
        ...healthyObsArgs,
      },
    });
    await client.callTool({
      name: "hub_handoff",
      arguments: {
        action: "verify_permit_gate",
        projectId,
        permitId: iss3Data.permit.permitId,
        permitNonce: iss3Data.permitNonce,
        gateStage: "pre_submit",
        boundPermitNonce: iss3Data.permitNonce,
        ...healthyObsArgs,
      },
    });
    await client.callTool({
      name: "hub_handoff",
      arguments: {
        action: "mark_permit_submitting",
        projectId,
        permitId: iss3Data.permit.permitId,
        permitNonce: iss3Data.permitNonce,
        antiDuplicateLockKey: iss3Data.antiDuplicateLockKey,
        remoteSessionRef: "pg_ui_disc_03",
      },
    });
    await client.callTool({
      name: "hub_handoff",
      arguments: {
        action: "report_auto_disconnect",
        projectId,
        permitId: iss3Data.permit.permitId,
        remoteSessionRef: "pg_ui_disc_03",
        reason: "点击提交后页面断线，请先在原页面核对历史",
      },
    });

    const initialOpen = await client.callTool({
      name: "hub_open",
      arguments: { projectId, tab: "overview" },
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

    const browser = await chromium.launch({ executablePath: browserExecutable, headless: true });

    try {
      const page = await browser.newPage({ viewport: { width: 375, height: 780 } });
      const consoleErrors: string[] = [];
      const pageErrors: string[] = [];
      page.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
      });
      page.on("pageerror", (err) => {
        pageErrors.push(err.message);
      });

      await page.exposeFunction(
        "__mcpCallTool",
        async (name: string, args: Record<string, unknown>) =>
          await client.callTool({ name, arguments: args }),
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

      // 1. Overview AI Studio Card: honest capability level, live-online=未实测, permit status, fallback notice & reconciling warning!
      await frame.getByTestId("aistudio-auto-capability").waitFor({ state: "visible", timeout: 10000 });
      assert.equal(
        (await frame.getByTestId("aistudio-auto-level-badge").textContent())?.trim(),
        "需网页接手",
      );
      assert.equal(
        (await frame.getByTestId("aistudio-live-online-badge").textContent())?.trim(),
        "真实在线：未实测",
      );

      const recWarn = (await frame.getByTestId("aistudio-reconciling-warning").textContent()) ?? "";
      assert.ok(recWarn.includes("切勿盲目重复提交"));
      assert.ok(recWarn.includes(iss3Data.permit.permitId));

      const fallbackNotice = (await frame.getByTestId("aistudio-auto-fallback-notice").textContent()) ?? "";
      assert.ok(fallbackNotice.includes("BILLING_RISK_BLOCKED"));
      assert.ok(fallbackNotice.includes("自动提交 0 次"));

      const permitListText = (await frame.getByTestId("aistudio-permit-list").textContent()) ?? "";
      assert.ok(permitListText.includes(iss1Data.permit.permitId));
      assert.ok(permitListText.includes("Playground 自动回读校验"));

      // 2. Keyboard switch from Overview -> Tasks tab!
      const overviewTab = frame.locator("#tab-overview");
      await overviewTab.focus();
      await page.keyboard.press("ArrowRight");
      await frame.getByTestId(`job-card-${job1Id}`).waitFor({ state: "visible", timeout: 10000 });

      // Verify Job 1 (Automated) shows `自动网页分析` & `Playground 自动回读校验` badges!
      const job1Card = frame.getByTestId(`job-card-${job1Id}`);
      assert.equal(
        (await job1Card.getByTestId("step-origin-s_ai").textContent())?.trim(),
        "自动网页分析",
      );
      assert.equal(
        (await job1Card.getByTestId("step-verification-source-s_ai").textContent())?.trim(),
        "Playground 自动回读校验",
      );
      assert.ok(((await job1Card.getByTestId("auto-permit-completed-s_ai").textContent()) ?? "").includes(iss1Data.permit.permitId));

      // Verify Job 2 (Fallback to manual handoff) shows fallback banner + manual_handoff badge!
      const job2Card = frame.getByTestId(`job-card-${job2Id}`);
      assert.equal(
        (await job2Card.getByTestId("step-origin-s_ai").textContent())?.trim(),
        "人工网页接手导入",
      );
      const fbBanner = (await job2Card.getByTestId("handoff-fallback-banner-s_ai").textContent()) ?? "";
      assert.ok(fbBanner.includes("自动运行已在提交前安全中止并无损降级为人工交接"));
      assert.ok(fbBanner.includes("BILLING_RISK_BLOCKED"));

      // Verify Job 3 (Reconciling) shows anti-duplicate strong warning!
      const job3Card = frame.getByTestId(`job-card-${job3Id}`);
      const stepRecWarn = (await job3Card.getByTestId("aistudio-step-reconciling-warn-s_ai").textContent()) ?? "";
      assert.ok(stepRecWarn.includes("请求可能已在 Playground 提交"));
      assert.ok(stepRecWarn.includes("切勿盲目重复提交"));

      // 3. Zero horizontal overflow across 320px / 375px / 860px on all 3 tabs!
      for (const width of [320, 375, 860]) {
        await page.setViewportSize({ width, height: 780 });
        for (const tabId of ["overview", "tasks", "budget"] as const) {
          await frame.locator(`#tab-${tabId}`).click();
          await frame.locator(`#panel-${tabId}`).waitFor({ state: "visible", timeout: 5000 });
          const overflow = await frame
            .locator("body")
            .evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
          assert.ok(
            overflow <= 0,
            `Expected zero horizontal overflow on tab=${tabId} at width=${width}px, got ${overflow}px`,
          );
        }
      }

      assert.deepEqual(consoleErrors, [], `Unexpected console errors: ${consoleErrors.join("; ")}`);
      assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join("; ")}`);
    } finally {
      await browser.close();
      server.close();
      await client.close();
      await transport.close();
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      fs.rmSync(isolatedCwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});
