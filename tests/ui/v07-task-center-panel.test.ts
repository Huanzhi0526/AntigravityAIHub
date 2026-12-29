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
import { chromium } from "playwright-core";
import {
  GLOBAL_TOOLBOX_PROJECT_ID,
  type HubSnapshot,
  type JobDetailView,
  type PlanPreviewResult,
} from "../../src/shared/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const serverEntryPath = path.join(repoRoot, "build", "plugin", "bin", "ai-hub-server.mjs");

function findLocalChromiumExecutable(): string {
  const candidates = [
    process.env.AI_HUB_BROWSER_PATH,
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  ].filter((p): p is string => Boolean(p && p.trim().length > 0));
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error("未找到本机 Chrome / Edge 可执行文件。");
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
  <title>V07 Simulated Host</title>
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
      pushToolResult(result) {
        const frame = document.getElementById("mcp-app-frame");
        if (!frame || !frame.contentWindow) return;
        frame.contentWindow.postMessage({
          jsonrpc: "2.0",
          method: "ui/notifications/tool-result",
          params: result
        }, "*");
      },
      mountNewFrame(initialToolResult) {
        this.pendingInitialResult = initialToolResult || null;
        const old = document.getElementById("mcp-app-frame");
        if (old) old.remove();
        const frame = document.createElement("iframe");
        frame.id = "mcp-app-frame";
        frame.src = "/panel.html?reload=" + Date.now();
        document.body.appendChild(frame);
      },
      destroyFrame() {
        const old = document.getElementById("mcp-app-frame");
        if (old) old.remove();
      }
    };

    window.addEventListener("message", async (event) => {
      const msg = event.data;
      if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") return;
      const frame = document.getElementById("mcp-app-frame");
      if (!frame || !frame.contentWindow) return;
      const send = (payload) => frame.contentWindow.postMessage({ jsonrpc: "2.0", ...payload }, "*");

      if (msg.method === "ui/initialize") {
        send({
          id: msg.id,
          result: {
            protocolVersion: "2026-01-26",
            hostInfo: { name: "v07-sim-host", version: "1.0.0" },
            hostCapabilities: { serverTools: {}, openLinks: {} },
            hostContext: { theme: "light", platform: "desktop" }
          }
        });
        return;
      }
      if (msg.method === "ui/notifications/initialized") {
        if (window.__hostBridge.pendingInitialResult) {
          const initial = window.__hostBridge.pendingInitialResult;
          window.__hostBridge.pendingInitialResult = null;
          window.__hostBridge.pushToolResult(initial);
        }
        return;
      }
      if (msg.method === "tools/call") {
        try {
          const res = await fetch("/api/call-tool", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(msg.params)
          });
          const data = await res.json();
          send({ id: msg.id, result: data });
        } catch (err) {
          send({ id: msg.id, error: { code: -32000, message: String(err) } });
        }
      }
    });
  </script>
</body>
</html>`;
}

describe("V07 (#27) Global Task Center UI: empty vs 0-match vs error, 4-axis filters, dual-entry parity & sidebar close supervision", () => {
  it("renders all states, filters multi-axis, controls tasks from panel & survives iframe close/reopen", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-v07-ui-"));
    const dataDir = path.join(dir, "data");
    const ws = path.join(dir, "ws-ui");
    fs.mkdirSync(ws, { recursive: true });

    const client = new Client({ name: "v07-ui-host", version: "2.43.1" }, { capabilities: {} });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, `--data-dir=${dataDir}`],
      cwd: dir,
      env: buildIsolatedOfflineEnv(dir),
      stderr: "pipe",
    });
    await client.connect(transport);

    const resourceRes = await client.readResource({ uri: "ui://ai-hub/panel.html" });
    const panelHtml =
      "text" in resourceRes.contents[0]! ? String(resourceRes.contents[0].text) : "";
    assert.ok(panelHtml.length > 100);

    const server = http.createServer(async (req, res) => {
      const url = req.url ?? "/";
      if (url.startsWith("/panel.html")) {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(panelHtml);
        return;
      }
      if (url === "/api/call-tool" && req.method === "POST") {
        let body = "";
        req.on("data", (c) => (body += c));
        req.on("end", async () => {
          const parsed = JSON.parse(body) as { name: string; arguments?: Record<string, unknown> };
          const result = await client.callTool({
            name: parsed.name,
            arguments: parsed.arguments ?? {},
          });
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(result));
        });
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(buildSimulatedHostHtml());
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}/`;

    const browser = await chromium.launch({
      executablePath: findLocalChromiumExecutable(),
      headless: true,
    });
    try {
      const context = await browser.newContext({ viewport: { width: 390, height: 760 } });
      const page = await context.newPage();
      await page.goto(baseUrl);

      const getFrame = () => page.frameLocator("#mcp-app-frame");

      // 1. Open Global Toolbox -> Empty state renders 3 platform quick entries
      await getFrame().locator("#btn-nav-tasks").click();
      await getFrame().getByTestId("tasks-empty-state").waitFor({ state: "visible" });
      const emptyText = await getFrame().getByTestId("tasks-empty-state").textContent();
      assert.ok(emptyText?.includes("Colab"));
      assert.ok(emptyText?.includes("Flow"));
      assert.ok(emptyText?.includes("AI Studio"));

      // 2. Approve global policy and create 1 manual completed job + 1 agent async running job
      const prop = await client.callTool({
        name: "hub_policy",
        arguments: {
          action: "propose",
          projectId: GLOBAL_TOOLBOX_PROJECT_ID,
          sessionId: "session_primary",
          reason: "V07 UI 测试预算",
          changes: {
            accountAlias: "V07UI测试号",
            outputDirScope: "AIHub/outputs",
            allowedPlatforms: ["flow"],
            allowedActions: ["flow:generate_image"],
            flow: {
              flowCredits: { accountCycleLimit: 40, projectLimit: 40, taskLimit: 20, safetyMargin: 0 },
              imageCount: { accountCycleLimit: 40, projectLimit: 40, taskLimit: 20, safetyMargin: 0 },
              allowedCreditPools: ["daily_flow_credits"],
            },
          },
        },
      });
      const propData = prop.structuredContent as { result: { proposal: { proposalId: string; basePolicyVersion: number } } };
      const pollSnap = (
        (
          await client.callTool({
            name: "hub_app_poll",
            arguments: { sessionId: "session_primary", refresh: true },
          })
        ).structuredContent as { snapshot: HubSnapshot }
      ).snapshot;
      const pending = pollSnap.policy.pendingProposals.find(
        (p) => p.proposalId === propData.result.proposal.proposalId,
      )!;
      const confirm = await client.callTool({
        name: "hub_app_confirm_policy",
        arguments: {
          projectId: GLOBAL_TOOLBOX_PROJECT_ID,
          sessionId: "session_primary",
          proposalId: pending.proposalId,
          basePolicyVersion: pending.basePolicyVersion,
          decision: "approve",
          challengeToken: pending.challengeToken,
        },
      });
      const pv = (confirm.structuredContent as { result: { policyVersion: number } }).result.policyVersion;

      const plan1 = (
        (
          await client.callTool({
            name: "hub_plan",
            arguments: {
              projectId: GLOBAL_TOOLBOX_PROJECT_ID,
              goal: "手动已完成生图",
              steps: [
                {
                  stepId: "s1",
                  title: "图1",
                  platform: "flow",
                  action: "flow:generate_image",
                  count: 1,
                  creditPool: "daily_flow_credits",
                  creditsPerItemUpperBound: 1,
                },
              ],
            },
          })
        ).structuredContent as { plan: PlanPreviewResult }
      ).plan;
      const sub1 = (
        (
          await client.callTool({
            name: "hub_submit",
            arguments: {
              projectId: GLOBAL_TOOLBOX_PROJECT_ID,
              planId: plan1.planId,
              policyVersion: pv,
              requestKey: "v07-ui-manual-1",
              source: "panel",
              dispatchMode: "sync",
            },
          })
        ).structuredContent as { job: JobDetailView }
      ).job;

      const plan2 = (
        (
          await client.callTool({
            name: "hub_plan",
            arguments: {
              projectId: GLOBAL_TOOLBOX_PROJECT_ID,
              goal: "Agent 进行中两步任务",
              steps: [
                {
                  stepId: "a1",
                  title: "步1",
                  platform: "flow",
                  action: "flow:generate_image",
                  count: 1,
                  creditPool: "daily_flow_credits",
                  creditsPerItemUpperBound: 1,
                },
                {
                  stepId: "a2",
                  title: "步2",
                  platform: "flow",
                  action: "flow:generate_image",
                  dependsOn: ["a1"],
                  count: 1,
                  creditPool: "daily_flow_credits",
                  creditsPerItemUpperBound: 1,
                },
              ],
            },
          })
        ).structuredContent as { plan: PlanPreviewResult }
      ).plan;
      const sub2 = (
        (
          await client.callTool({
            name: "hub_submit",
            arguments: {
              projectId: GLOBAL_TOOLBOX_PROJECT_ID,
              planId: plan2.planId,
              policyVersion: pv,
              requestKey: "v07-ui-agent-2",
              dispatchMode: "async",
              simulation: { stepOverrides: { a1: { delayMs: 1200 } } },
            },
          })
        ).structuredContent as { job: JobDetailView }
      ).job;

      // Refresh panel -> see both jobs with source/scope/usage badges
      await getFrame().locator("#btn-refresh").click();
      await getFrame().getByTestId(`job-card-${sub1.jobId}`).waitFor({ state: "visible" });
      await getFrame().getByTestId(`job-card-${sub2.jobId}`).waitFor({ state: "visible" });
      assert.equal(await getFrame().getByTestId(`job-source-${sub1.jobId}`).textContent(), "手动");
      assert.equal(await getFrame().getByTestId(`job-source-${sub2.jobId}`).textContent(), "Agent");
      assert.equal(await getFrame().getByTestId(`job-scope-${sub1.jobId}`).textContent(), "全局");
      await getFrame().getByTestId(`job-usage-${sub1.jobId}`).waitFor({ state: "visible" });
      await getFrame().getByTestId(`job-next-action-${sub1.jobId}`).waitFor({ state: "visible" });

      // 3. Test multi-axis filters -> source = manual hides sub2
      await getFrame().getByTestId("task-filter-source").selectOption("manual");
      await getFrame().getByTestId(`job-card-${sub1.jobId}`).waitFor({ state: "visible" });
      assert.equal(await getFrame().getByTestId(`job-card-${sub2.jobId}`).count(), 0);

      // 4. Filter yielding 0 matches shows tasks-no-matches + reset button
      await getFrame().getByTestId("task-filter-platform").selectOption("colab");
      await getFrame().getByTestId("tasks-no-matches").waitFor({ state: "visible" });
      await getFrame().getByTestId("btn-reset-task-filters").click();
      await getFrame().getByTestId(`job-card-${sub2.jobId}`).waitFor({ state: "visible" });

      // 5. Simulate closing & reopening sidebar iframe while agent job is running -> job survives!
      await page.evaluate(() => (window as unknown as { __hostBridge: { destroyFrame(): void } }).__hostBridge.destroyFrame());
      await new Promise((r) => setTimeout(r, 150));
      const checkAlive = await client.callTool({
        name: "hub_jobs",
        arguments: { projectId: GLOBAL_TOOLBOX_PROJECT_ID, jobId: sub2.jobId },
      });
      const aliveJob = (checkAlive.structuredContent as { job: JobDetailView }).job;
      assert.notEqual(aliveJob.status, "cancelled");

      // Reopen iframe
      const reopenSnap = (
        await client.callTool({
          name: "hub_open",
          arguments: { sessionId: "session_primary", tab: "tasks" },
        })
      ).structuredContent as unknown as HubSnapshot;
      await page.evaluate((snap) => {
        (window as unknown as { __hostBridge: { mountNewFrame(v: unknown): void } }).__hostBridge.mountNewFrame({
          structuredContent: snap,
        });
      }, reopenSnap);
      await getFrame().getByTestId(`job-card-${sub2.jobId}`).waitFor({ state: "visible" });

      // 6. Pause from Panel -> Agent observes bumped controlVersion & pause state
      const pauseBtn = getFrame().getByTestId(`btn-pause-job-${sub2.jobId}`);
      if ((await pauseBtn.count()) > 0) {
        await pauseBtn.click();
        await new Promise((r) => setTimeout(r, 200));
        const afterPanelPause = (
          (
            await client.callTool({
              name: "hub_jobs",
              arguments: { projectId: GLOBAL_TOOLBOX_PROJECT_ID, jobId: sub2.jobId },
            })
          ).structuredContent as { job: JobDetailView }
        ).job;
        assert.ok(afterPanelPause.controlVersion > sub2.controlVersion);
      }

      // 7. Distinct error state rendering when snapshot reports listState: "error"
      const errSnap: HubSnapshot = {
        ...reopenSnap,
        stateVersion: reopenSnap.stateVersion + 100,
        tasks: {
          ...reopenSnap.tasks,
          listState: "error",
        },
        error: {
          code: "INTERNAL_ERROR",
          message: "模拟任务列表加载失败",
          retryable: true,
          possibleCharge: false,
          nextAction: "请点击重试刷新",
        },
      };
      await page.evaluate((snap) => {
        (window as unknown as { __hostBridge: { pushToolResult(v: unknown): void } }).__hostBridge.pushToolResult({
          structuredContent: snap,
        });
      }, errSnap);
      await getFrame().getByTestId("tasks-error-state").waitFor({ state: "visible" });
      assert.equal(await getFrame().getByTestId("tasks-empty-state").count(), 0);
      assert.equal(await getFrame().getByTestId("tasks-no-matches").count(), 0);
    } finally {
      await browser.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await transport.close();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
