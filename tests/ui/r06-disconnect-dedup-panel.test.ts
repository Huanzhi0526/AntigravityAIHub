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
import { PolicyEngine, type PlanQuoteProvider } from "../../src/policy/index.js";
import { HubDatabase } from "../../src/storage/index.js";
import { SubmissionGuardLedger } from "../../src/worker/index.js";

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
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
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
  <title>R06 Host Bridge</title>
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
            protocolVersion: "2026-01-26",
            hostCapabilities: { serverTools: { listChanged: true } },
            hostInfo: { name: "antigravity-r06-test", version: "0.3.0" },
            hostContext: { theme: "dark" }
          }
        }, "*");
        return;
      }
      if (msg.method === "ui/notifications/initialized") {
        if (window.__hostBridge.pendingInitialResult) {
          window.__hostBridge.pushToolResult(window.__hostBridge.pendingInitialResult);
          window.__hostBridge.pendingInitialResult = null;
        }
        return;
      }
      if (msg.method === "tools/call" && typeof window.__callMcpTool === "function") {
        try {
          const result = await window.__callMcpTool(msg.params.name, msg.params.arguments || {});
          frame.contentWindow.postMessage({ jsonrpc: "2.0", id: msg.id, result }, "*");
        } catch (err) {
          frame.contentWindow.postMessage({
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32000, message: String(err) }
          }, "*");
        }
      }
    });
  </script>
</body>
</html>`;
}

describe("R06 (#54) Playwright UI：总览顶部高优风险提醒、任务六态徽章与 375px 零横向溢出", () => {
  it("展示未释放资源/待核对/待本人严格排序，任务页显示生命周期与不变量徽章且 375px 无溢出", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r06-ui-"));
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r06-ui-cwd-"));
    // 预置策略与待释放资源记录
    const db = new HubDatabase(dataDir);
    const project = db.ensureGlobalToolboxProject();
    const quoteProvider: PlanQuoteProvider = {
      async getStepQuote() {
        return {
          known: true,
          flowCreditsPerItem: 2,
          creditPool: "daily_flow_credits",
          platformVerifiedAvailableMinor: 100,
          note: "ui seed",
        };
      },
    };
    const policy = new PolicyEngine({ db, quoteProvider });
    const prop = policy.handlePolicyRequest(
      {
        action: "propose",
        projectId: project.projectId,
        reason: "R06 UI 测试授权",
        changes: {
          accountAlias: "acct-r06-ui",
          allowedPlatforms: ["flow"],
          allowedActions: ["flow:generate_image"],
          flow: {
            flowCredits: {
              accountCycleLimit: 40,
              projectLimit: 40,
              taskLimit: 20,
              safetyMargin: 0,
            },
            imageCount: {
              accountCycleLimit: 20,
              projectLimit: 20,
              taskLimit: 10,
              safetyMargin: 0,
            },
            allowedCreditPools: ["daily_flow_credits"],
          },
        },
      },
      "agent",
    );
    policy.confirmPolicyProposal({
      projectId: project.projectId,
      proposalId: prop.proposal!.proposalId,
      basePolicyVersion: prop.proposal!.basePolicyVersion,
      decision: "approve",
      challengeToken: prop.proposal!.challengeToken,
    });
    // 追加一条待释放 Colab 资源记录，确保 P1 > P2 排序同时可见
    const guard = new SubmissionGuardLedger(db);
    guard.recordPreSubmitCommitment({
      jobId: "job_ui_rt",
      stepId: "s_ui_rt",
      projectId: project.projectId,
      requestKey: "rk-ui-rt",
      platform: "colab",
      submissionPhase: "accepted",
      resourceState: "release_pending",
      evidenceSummary: "模拟自建实例停机尚未证实",
    });
    db.close();

    const client = new Client({ name: "r06-ui-client", version: "0.3.0" }, { capabilities: {} });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, `--data-dir=${dataDir}`],
      cwd,
      env: buildIsolatedOfflineEnv(cwd),
      stderr: "pipe",
    });

    const panelHtml = fs.readFileSync(path.join(repoRoot, "build", "plugin", "bin", "panel.html"), "utf-8");
    const httpServer = http.createServer((req, res) => {
      if (req.url === "/panel.html") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(panelHtml);
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(buildSimulatedHostHtml());
    });

    let browser: import("playwright-core").Browser | null = null;
    try {
      await client.connect(transport);

      // 提交一个断线未明任务（产生 P2 可能扣费提醒与任务步骤徽章）
      const planRes = await client.callTool({
        name: "hub_plan",
        arguments: {
          projectId: project.projectId,
          goal: "UI 风险提醒与徽章测试",
          steps: [
            {
              stepId: "ui_step_u1",
              title: "断线未明生图",
              platform: "flow",
              action: "flow:generate_image",
              count: 1,
              creditPool: "daily_flow_credits",
              creditsPerItemUpperBound: 2,
              executionChannel: "simulated",
            },
          ],
        },
      });
      const planId = (planRes.structuredContent as { plan: { planId: string } }).plan.planId;
      await client.callTool({
        name: "hub_submit",
        arguments: {
          projectId: project.projectId,
          planId,
          requestKey: "rk-ui-unknown",
          simulation: {
            stepOverrides: {
              ui_step_u1: { outcome: "unknown_submission", remoteStateAfterDisconnect: "unknown" },
            },
          },
        },
      });

      const openRes = await client.callTool({
        name: "hub_open",
        arguments: { projectId: project.projectId, tab: "overview" },
      });

      await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
      const { port } = httpServer.address() as AddressInfo;

      browser = await chromium.launch({
        executablePath: findLocalChromiumExecutable(),
        headless: true,
      });
      const context = await browser.newContext({ viewport: { width: 375, height: 760 } });
      const page = await context.newPage();

      await page.exposeFunction("__callMcpTool", async (name: string, args: Record<string, unknown>) => {
        return await client.callTool({ name, arguments: args });
      });
      await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded" });
      await page.evaluate((initialResult) => {
        const bridge = (window as unknown as { __hostBridge: { pushToolResult: (r: unknown) => void; pendingInitialResult: unknown } }).__hostBridge;
        bridge.pendingInitialResult = initialResult;
        bridge.pushToolResult(initialResult);
      }, { content: openRes.content, structuredContent: openRes.structuredContent });

      const frame = page.frameLocator("#mcp-app-frame");
      await frame.locator('[data-testid="overview-priority-alerts"]').waitFor({ timeout: 10_000 });

      // 验证总览顶部风险横幅、严格排序（P1 资源 > P2 待核对）与诚实边界徽章
      const ranks = await frame
        .locator('[data-testid="overview-priority-alerts"] [data-priority-rank]')
        .evaluateAll((els) => els.map((el) => Number(el.getAttribute("data-priority-rank"))));
      assert.ok(ranks.length >= 2, "总览应同时展示 P1 未释放资源与 P2 待核对项");
      assert.equal(ranks[0], 1);
      assert.ok(ranks.includes(2));
      for (let i = 1; i < ranks.length; i++) {
        assert.ok(ranks[i - 1]! <= ranks[i]!);
      }
      assert.ok(await frame.locator('[data-testid="badge-cancel-no-refund"]').isVisible());
      assert.ok(await frame.locator('[data-testid="badge-fetch-only-no-regen"]').isVisible());

      // 375px 总览零横向溢出
      const overviewOverflow = await frame.locator("body").evaluate(() => {
        return document.documentElement.scrollWidth <= window.innerWidth + 1;
      });
      assert.equal(overviewOverflow, true, "总览视图在 375px 宽度下不得出现横向溢出");

      // 切换到任务页，展开步骤明细并核验步骤生命周期六态与不变量徽章
      await frame.locator("#btn-nav-tasks").click();
      await frame.locator('details summary:has-text("步骤明细")').first().click();
      await frame.locator('[data-testid="step-phase-ui_step_u1"]').waitFor({ timeout: 10_000 });
      const phaseAttr = await frame
        .locator('[data-testid="step-phase-ui_step_u1"]')
        .getAttribute("data-submission-phase");
      assert.equal(phaseAttr, "outcome_unknown");
      assert.ok(await frame.locator('[data-testid="step-cancel-no-refund-ui_step_u1"]').isVisible());
      assert.ok(await frame.locator('[data-testid="step-fetch-only-ui_step_u1"]').isVisible());

      // 375px 任务视图零横向溢出
      const tasksOverflow = await frame.locator("body").evaluate(() => {
        return document.documentElement.scrollWidth <= window.innerWidth + 1;
      });
      assert.equal(tasksOverflow, true, "任务视图在 375px 宽度下不得出现横向溢出");
    } finally {
      await browser?.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      await transport.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });
});
