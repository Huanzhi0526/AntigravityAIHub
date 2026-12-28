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
  detectSensitivePatterns,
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
  <title>Simulated Antigravity Host (T16)</title>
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

describe("T16 Real Chromium UI Bridge: keyboard diagnostics export, two-step preview-before-cleanup, preserved local materials, and 320/375/860px zero horizontal overflow", () => {
  it("exports desensitized diagnostics on Budget tab, previews & executes safe cleanup on Tasks tab via keyboard, keeps reconciling job & preserved local files visible, and maintains 0 overflow at 320/375/860px", async () => {
    const browserExecutable = findLocalChromiumExecutable();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-t16-ui-data-"));
    const isolatedCwd = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-t16-ui-cwd-"));
    const workspace = path.join(isolatedCwd, "ws-ui-diag");
    fs.mkdirSync(workspace, { recursive: true });

    const client = new Client(
      { name: "antigravity-t16-ui-test", version: "2.43.1" },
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
      arguments: { workspacePath: workspace, projectAlias: "诊断清理面板项目", tab: "budget" },
    });
    const projectId = (openRes.structuredContent as unknown as HubSnapshot).activeProject!.projectId;

    // Authorize Flow budget
    const propRes = await client.callTool({
      name: "hub_policy",
      arguments: {
        action: "propose",
        projectId,
        reason: "面板诊断清理验收预算",
        changes: {
          accountAlias: "诊断清理主号",
          allowedPlatforms: ["flow"],
          allowedActions: ["flow:generate_image"],
          flow: {
            flowCredits: { accountCycleLimit: 12, projectLimit: 12, taskLimit: 10, safetyMargin: 0 },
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
    const token = (pollRes.structuredContent as { snapshot: HubSnapshot }).snapshot.policy.pendingProposals.find(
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

    // Save a secret prompt draft (closed) so cleanup & redaction are exercised in UI
    const rawSecretPrompt = "UI_BRIDGE_SECRET_PROMPT_DO_NOT_LEAK_774411";
    const draftRes = await client.callTool({
      name: "hub_handoff",
      arguments: {
        action: "save_draft",
        projectId,
        title: "已关闭旧草稿",
        targetModel: "gemini-2.5-pro",
        promptText: rawSecretPrompt,
      },
    });
    const draftId = (draftRes.structuredContent as { draft: { draftId: string } }).draft.draftId;
    await client.callTool({
      name: "hub_handoff",
      arguments: { action: "close_draft", projectId, draftId },
    });

    // Create 1 completed job (with local disk artifact) + 1 reconciling job (protected!)
    const planRes = await client.callTool({
      name: "hub_plan",
      arguments: {
        projectId,
        goal: "面板安全清理与诊断验证任务",
        steps: [
          {
            stepId: "s_ui_img",
            title: "Flow 图片生成",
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

    const doneSub = await client.callTool({
      name: "hub_submit",
      arguments: {
        projectId,
        planId: plan.planId,
        policyVersion: 1,
        requestKey: "ui-diag-done-job",
        simulation: {
          stepOverrides: { s_ui_img: { outcome: "succeed", settlementSource: "platform_verified" } },
        },
      },
    });
    const doneJob = (doneSub.structuredContent as { job: JobDetailView }).job;
    const diskArtifactPath = path.resolve(workspace, ...doneJob.artifacts[0]!.relativePath.split("/"));
    assert.ok(fs.existsSync(diskArtifactPath), "Disk artifact file must exist before UI cleanup");

    const recSub = await client.callTool({
      name: "hub_submit",
      arguments: {
        projectId,
        planId: plan.planId,
        policyVersion: 1,
        requestKey: "ui-diag-reconciling-job",
        simulation: {
          stepOverrides: {
            s_ui_img: { outcome: "unknown_submission", remoteStateAfterDisconnect: "unknown" },
          },
        },
      },
    });
    const recJob = (recSub.structuredContent as { job: JobDetailView }).job;

    const initialOpen = await client.callTool({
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

      // 1. On Budget tab, trigger "导出脱敏诊断" via keyboard
      const exportBtn = frame.getByTestId("btn-export-diagnostics");
      await exportBtn.waitFor({ state: "visible", timeout: 10000 });
      await exportBtn.focus();
      await page.keyboard.press("Enter");

      const exportCard = frame.getByTestId("diagnostics-export-result");
      await exportCard.waitFor({ state: "visible", timeout: 10000 });
      const exportCardText = (await exportCard.textContent()) ?? "";
      assert.ok(exportCardText.includes("0 凭据 / 0 提示词原文 / 0 跨项目"));
      assert.ok(exportCardText.includes("AIHub/outputs/diagnostics/hub-diagnostics-"));
      assert.equal(exportCardText.includes(rawSecretPrompt), false);
      assert.equal(exportCardText.includes(workspace), false);
      assert.deepEqual(detectSensitivePatterns(exportCardText), []);

      // 2. Switch to Tasks tab via keyboard, trigger "预览清理历史" -> verify preview scope -> confirm cleanup via keyboard!
      await frame.locator("#tab-tasks").click();
      await frame.locator("#panel-tasks").waitFor({ state: "visible" });

      const previewBtn = frame.getByTestId("btn-preview-cleanup");
      await previewBtn.waitFor({ state: "visible", timeout: 10000 });
      await previewBtn.focus();
      await page.keyboard.press("Enter");

      const previewPanel = frame.getByTestId("cleanup-preview-panel");
      await previewPanel.waitFor({ state: "visible", timeout: 10000 });
      assert.ok(((await previewPanel.getByTestId("preview-cleanable-jobs").textContent()) ?? "").includes("1"));
      assert.ok(((await previewPanel.getByTestId("preview-cleanable-drafts").textContent()) ?? "").includes("1"));
      assert.ok(((await previewPanel.getByTestId("preview-protected-reconciling").textContent()) ?? "").includes("1 / 1"));
      await previewPanel.getByTestId("cleanup-preview-preserved-files").waitFor({ state: "visible" });

      // Check 320px / 375px / 860px zero overflow while cleanup preview + diagnostics export are BOTH expanded!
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
            `Horizontal overflow on T16 ${tabId} tab (preview open) at width=${width}: ${m.scrollWidth} > ${m.innerWidth}`,
          );
        }
      }

      // Return to Tasks tab and confirm safe cleanup via keyboard!
      await page.setViewportSize({ width: 375, height: 820 });
      await frame.locator("#tab-tasks").click();
      const confirmBtn = frame.getByTestId("btn-confirm-cleanup");
      await confirmBtn.waitFor({ state: "visible", timeout: 10000 });
      await confirmBtn.focus();
      await page.keyboard.press("Enter");

      const executeBanner = frame.getByTestId("cleanup-execute-result");
      await executeBanner.waitFor({ state: "visible", timeout: 10000 });

      // Verify completed job count dropped to 0, reconciling job stays visible, preserved local material index stays visible, and disk file is untouched!
      assert.equal((await frame.getByTestId("tasks-completed-count").textContent())?.trim(), "0");
      assert.equal((await frame.getByTestId("tasks-reconciling-count").textContent())?.trim(), "1");
      await frame.getByTestId(`job-card-${recJob.jobId}`).waitFor({ state: "visible" });
      await frame.getByTestId("preserved-artifacts-list").waitFor({ state: "visible" });
      assert.ok(fs.existsSync(diskArtifactPath), "Disk material file MUST remain intact after UI cleanup");

      // Verify hub_diagnostics public tool was called for all 3 actions
      const calledTools = await page.evaluate(
        () =>
          (window as unknown as { __hostBridge: { toolCalls: Array<{ name: string; action: string | null }> } })
            .__hostBridge.toolCalls,
      );
      assert.ok(calledTools.some((c) => c.name === "hub_diagnostics" && c.action === "export_diagnostics"));
      assert.ok(calledTools.some((c) => c.name === "hub_diagnostics" && c.action === "preview_cleanup"));
      assert.ok(calledTools.some((c) => c.name === "hub_diagnostics" && c.action === "execute_cleanup"));

      // Re-verify 320px / 375px / 860px zero overflow post-cleanup (with preserved archive list & banner rendered!)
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
            `Horizontal overflow on T16 ${tabId} tab (post-cleanup) at width=${width}: ${m.scrollWidth} > ${m.innerWidth}`,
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
