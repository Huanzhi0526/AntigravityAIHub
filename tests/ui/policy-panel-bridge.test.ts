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
import type { HubSnapshot } from "../../src/shared/index.js";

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
  <title>Simulated Antigravity Host (T05)</title>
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

describe("T05 Real Chromium UI Bridge: Budget tab, human confirmation, plan preview, revoke, and responsive zero-overflow", () => {
  it("confirms agent proposal in panel, renders 4-tier budgets & zero-spend plan preview, rejects panel proposal, revokes policy, and maintains zero overflow at 320/375/860px", async () => {
    const browserExecutable = findLocalChromiumExecutable();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-t05-ui-data-"));
    const isolatedCwd = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-t05-ui-cwd-"));
    const workspace = path.join(isolatedCwd, "ws-ui");
    const inputsDir = path.join(workspace, "inputs");
    const scriptsDir = path.join(workspace, "scripts");
    fs.mkdirSync(inputsDir, { recursive: true });
    fs.mkdirSync(scriptsDir, { recursive: true });
    const refImg = path.join(inputsDir, "character.png");
    const smokePy = path.join(scriptsDir, "smoke.py");
    fs.writeFileSync(refImg, "img", "utf-8");
    fs.writeFileSync(smokePy, "print('ok')\n", "utf-8");

    const client = new Client(
      { name: "antigravity-t05-ui-test", version: "2.43.1" },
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

    // 1. Agent opens workspace on default session directly into the budget tab
    const openRes = await client.callTool({
      name: "hub_open",
      arguments: {
        workspacePath: workspace,
        projectAlias: "预算界面验收项目",
        tab: "budget",
      },
    });
    const openSnap = openRes.structuredContent as unknown as HubSnapshot;
    const projectId = openSnap.activeProject!.projectId;

    // 2. Agent proposes multi-unit budgets & boundaries via hub_policy (does NOT apply directly!)
    const propRes = await client.callTool({
      name: "hub_policy",
      arguments: {
        action: "propose",
        projectId,
        reason: "Agent 申请三平台初始预算与素材授权",
        changes: {
          accountAlias: "面板验收主号",
          outputDirScope: "AIHub/outputs",
          allowedPlatforms: ["colab", "flow", "aistudio"],
          allowedActions: ["colab:run_script", "flow:generate_image", "aistudio:analyze"],
          addAllowedInputDirs: [{ path: inputsDir, label: "角色素材输入" }],
          addApprovedScripts: [{ path: smokePy, label: "smoke.py", platform: "colab" }],
          colab: {
            cu: { accountCycleLimit: 12, projectLimit: 8, taskLimit: 4, safetyMargin: 1 },
            durationMinutes: { accountCycleLimit: 90, projectLimit: 60, taskLimit: 30, safetyMargin: 5 },
            maxConcurrentRuntimes: 1,
          },
          flow: {
            flowCredits: { accountCycleLimit: 20, projectLimit: 15, taskLimit: 8, safetyMargin: 2 },
            imageCount: { accountCycleLimit: 16, projectLimit: 12, taskLimit: 4, safetyMargin: 0 },
            allowedCreditPools: ["daily_flow_credits"],
          },
          aistudio: {
            modelLimits: {
              "gemini-2.5-pro": { accountCycleLimit: 20, projectLimit: 10, taskLimit: 2, safetyMargin: 0 },
            },
          },
        },
      },
    });
    assert.equal(propRes.isError, false);

    // Re-call hub_open so initial tool result reflects the pending proposal (with challengeToken redacted!)
    const initialOpenWithProposal = await client.callTool({
      name: "hub_open",
      arguments: { projectId, tab: "budget" },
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
      }, initialOpenWithProposal);

      await page.goto(hostUrl, { waitUntil: "domcontentloaded" });
      const frame = page.frameLocator("#mcp-app-frame");

      // 3. Verify pending proposal renders with diff table and hydrates challengeToken via hub_app_poll
      await frame.getByTestId("pending-proposals").waitFor({ state: "visible", timeout: 10000 });
      const diffsText = (await frame.getByTestId("proposal-diffs").textContent()) ?? "";
      assert.ok(diffsText.includes("面板验收主号"));
      assert.ok(diffsText.includes("放宽/提额"));

      const confirmBtn = frame.locator('[data-action="confirm-proposal"]').first();
      await confirmBtn.filter({ hasText: "本人核对并确认生效" }).waitFor({ timeout: 10000 });

      // Check zero horizontal overflow at 320px while pending proposal is visible!
      await page.setViewportSize({ width: 320, height: 800 });
      const handleBefore = await page.locator("#mcp-app-frame").elementHandle();
      const cfBefore = await handleBefore?.contentFrame();
      assert.ok(cfBefore);
      const ovBefore = await cfBefore.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      }));
      assert.ok(
        ovBefore.scrollWidth <= ovBefore.innerWidth,
        `Overflow at 320px with pending proposal: ${ovBefore.scrollWidth} > ${ovBefore.innerWidth}`,
      );

      // 4. Confirm proposal via keyboard (focus + Enter) -> calls hub_app_confirm_policy!
      await confirmBtn.focus();
      await page.keyboard.press("Enter");

      await frame.getByTestId("policy-account-alias").filter({ hasText: "面板验收主号" }).waitFor({
        timeout: 10000,
      });
      await frame.getByTestId("pending-proposals").waitFor({ state: "hidden", timeout: 10000 });

      const summaryText = (await frame.getByTestId("policy-summary-card").textContent()) ?? "";
      assert.ok(summaryText.includes("策略 v1"));
      const dirsText = (await frame.getByTestId("allowed-dirs-list").textContent()) ?? "";
      assert.ok(dirsText.includes("角色素材输入"));
      const scriptsText = (await frame.getByTestId("approved-scripts-list").textContent()) ?? "";
      assert.ok(scriptsText.includes("smoke.py"));
      assert.ok(scriptsText.includes("SHA-256 一致"));

      // 5. Agent runs zero-spend hub_plan -> user refreshes panel -> plan preview renders in budget tab!
      const statusAfterConfirm = await client.callTool({ name: "hub_status", arguments: { projectId } });
      const scriptId = (statusAfterConfirm.structuredContent as unknown as HubSnapshot).policy
        .approvedScripts[0]!.scriptId;

      const planRes = await client.callTool({
        name: "hub_plan",
        arguments: {
          projectId,
          goal: "侧栏展示三平台零消费预检",
          steps: [
            {
              stepId: "s_ai",
              title: "特征提取",
              platform: "aistudio",
              action: "aistudio:analyze",
              modelId: "gemini-2.5-pro",
              submissionCount: 1,
              billingStatus: "free_playground_verified",
              inputs: [refImg],
            },
            {
              stepId: "s_flow",
              title: "生成 2 张参考图",
              platform: "flow",
              action: "flow:generate_image",
              dependsOn: ["s_ai"],
              count: 2,
              creditPool: "daily_flow_credits",
              creditsPerItemUpperBound: 2,
            },
            {
              stepId: "s_colab",
              title: "Colab 试跑",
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
      assert.equal(planRes.isError, false);

      await frame.locator("#btn-refresh").click();
      await frame.getByTestId("plan-preview-section").filter({ hasText: "侧栏展示三平台零消费预检" }).waitFor({
        timeout: 10000,
      });
      const planSecText = (await frame.getByTestId("plan-preview-section").textContent()) ?? "";
      assert.ok(planSecText.includes("可派发"));
      assert.ok(planSecText.includes("s_ai → s_flow → s_colab"));
      assert.ok(planSecText.includes("预留 0"));

      // 6. Open policy form in panel, propose raising Flow task limit to 12, then REJECT the proposal!
      await frame.locator("#btn-toggle-policy-form").click();
      await frame.getByTestId("policy-proposal-form").waitFor({ state: "visible" });

      // Check 320px / 375px / 860px zero overflow with policy form + full budgets + plans + history ALL open!
      for (const width of [320, 375, 860]) {
        await page.setViewportSize({ width, height: 800 });
        const handle = await page.locator("#mcp-app-frame").elementHandle();
        const cf = await handle?.contentFrame();
        assert.ok(cf);
        const m = await cf.evaluate(() => ({
          scrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
        }));
        assert.ok(
          m.scrollWidth <= m.innerWidth,
          `Horizontal overflow on T05 budget tab at width=${width}: ${m.scrollWidth} > ${m.innerWidth}`,
        );
      }

      const flowTaskInput = frame.locator('[data-policy-field="flowCreditsTask"]');
      await flowTaskInput.fill("12");
      await frame.locator('[data-policy-field="reason"]').fill("测试面板提案后拒绝");
      await frame.locator("#btn-submit-proposal").click();

      await frame.getByTestId("pending-proposals").waitFor({ state: "visible", timeout: 10000 });
      await frame.locator('[data-action="reject-proposal"]').first().click();
      await frame.getByTestId("pending-proposals").waitFor({ state: "hidden", timeout: 10000 });

      const historyAfterReject = (await frame.getByTestId("policy-history-list").textContent()) ?? "";
      assert.ok(historyAfterReject.includes("本人拒绝提案"));

      // 7. One-click revoke authorization -> immediately advances policy to v2 & shows 已撤销授权
      await frame.locator("#btn-revoke-policy").click();
      await frame.getByTestId("policy-summary-card").filter({ hasText: "已撤销授权" }).waitFor({
        timeout: 10000,
      });
      const summaryAfterRevoke = (await frame.getByTestId("policy-summary-card").textContent()) ?? "";
      assert.ok(summaryAfterRevoke.includes("策略 v2"));

      // Confirm hub_app_confirm_policy was actually invoked by the panel
      const calledTools = await page.evaluate(
        () => (window as unknown as { __hostBridge: { toolCalls: string[] } }).__hostBridge.toolCalls,
      );
      assert.ok(calledTools.includes("hub_app_confirm_policy"));
      assert.ok(calledTools.includes("hub_policy"));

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
