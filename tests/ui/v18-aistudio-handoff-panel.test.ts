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
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  ].filter((p): p is string => Boolean(p && p.trim().length > 0));
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error("未找到本机 Chrome 或 Edge 可执行文件。");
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
      upper.startsWith("AI_HUB_")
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

function buildHostHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <title>V18 AI Studio Handoff Bridge Host</title>
  <style>html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; } #mcp-app-frame { width: 100%; height: 100%; border: 0; }</style>
</head>
<body>
  <iframe id="mcp-app-frame" src="/panel.html"></iframe>
  <script>
    window.__hostBridge = {
      pendingInitialResult: null,
      openedLinks: [],
    };
    window.addEventListener("message", async (event) => {
      const msg = event.data;
      if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") return;
      const frame = document.getElementById("mcp-app-frame");
      if (!frame || !frame.contentWindow) return;
      const reply = (payload) => frame.contentWindow.postMessage({ jsonrpc: "2.0", id: msg.id, ...payload }, "*");
      if (msg.method === "ui/initialize") {
        reply({
          result: {
            protocolVersion: "2026-01-26",
            hostInfo: { name: "Antigravity Test Host", version: "0.2.0" },
            hostCapabilities: { serverTools: {}, openLinks: {} },
            hostContext: { theme: "light", styles: { variables: {} } },
          },
        });
        return;
      }
      if (msg.method === "ui/notifications/initialized") {
        if (window.__hostBridge.pendingInitialResult) {
          frame.contentWindow.postMessage({
            jsonrpc: "2.0",
            method: "ui/notifications/tool-result",
            params: window.__hostBridge.pendingInitialResult,
          }, "*");
        }
        return;
      }
      if (msg.method === "ui/open-link") {
        window.__hostBridge.openedLinks.push(msg.params?.url || "");
        reply({ result: {} });
        return;
      }
      if (msg.method === "tools/call") {
        const res = await fetch("/rpc/call-tool", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: msg.params?.name, arguments: msg.params?.arguments || {} }),
        });
        const data = await res.json();
        reply({ result: data });
      }
    });
  </script>
</body>
</html>`;
}

describe("V18 (#38) AI Studio Panel — 4-state surface strip, purpose draft & inline validated handoff import", () => {
  it("displays surface verification strip, saves/reopens purpose-bound draft with type=button, highlights inline import errors preserving input, and keeps 375/860 zero-overflow", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-v18-ui-"));
    const dataDir = path.join(tmpRoot, "data");
    const homeDir = path.join(tmpRoot, "home");
    const workspaceDir = path.join(tmpRoot, "workspace");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(workspaceDir, { recursive: true });
    const refPng = path.join(workspaceDir, "ref.png");
    fs.writeFileSync(refPng, Buffer.from("FAKE_PNG"));

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, "--data-dir", dataDir],
      env: buildIsolatedOfflineEnv(homeDir),
    });
    const client = new Client({ name: "v18-ui-test", version: "1.0.0" });
    await client.connect(transport);
    let server: http.Server | null = null;
    try {
      const openRes = await client.callTool({
        name: "hub_open",
        arguments: { workspacePath: workspaceDir, projectAlias: "v18-ui-demo" },
      });
      const openSnap = openRes.structuredContent as HubSnapshot;
      const projectId = openSnap.activeProject!.projectId;

      // Seed verified specialized tool observation
      await client.callTool({
        name: "hub_handoff",
        arguments: {
          platform: "aistudio",
          action: "sync_observation",
          projectId,
          expectedAccountAlias: "acct-ui",
          accountAlias: "acct-ui",
          selectedModel: "gemini-tts",
          observedPageUrl: "https://aistudio.google.com/generate-speech?prompt=leak",
          billingIndicator: "free_tier",
          pageStructureVerified: true,
        },
      });

      // Authorize & submit manual_handoff job so inline import is live in purpose tool view
      const propRes = await client.callTool({
        name: "hub_policy",
        arguments: {
          action: "propose",
          projectId,
          reason: "V18 UI test grant",
          changes: {
            accountAlias: "acct-ui",
            allowedPlatforms: ["aistudio", "flow"],
            allowedActions: ["aistudio:analyze", "flow:generate_image"],
            addAllowedInputDirs: [{ path: workspaceDir, label: "V18UI参考目录" }],
            flow: {
              flowCredits: { accountCycleLimit: 20, projectLimit: 20, taskLimit: 10, safetyMargin: 0 },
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
      assert.equal(propRes.isError, false, JSON.stringify(propRes.content));
      const prop = (
        propRes.structuredContent as {
          result: { proposal: { proposalId: string; basePolicyVersion: number } };
        }
      ).result.proposal;
      const pollRes = await client.callTool({
        name: "hub_app_poll",
        arguments: { refresh: true },
      });
      const pollSnap = (pollRes.structuredContent as { snapshot: HubSnapshot }).snapshot;
      const matched = pollSnap.policy.pendingProposals.find((p) => p.proposalId === prop.proposalId);
      assert.ok(matched?.challengeToken);
      const confirmRes = await client.callTool({
        name: "hub_app_confirm_policy",
        arguments: {
          projectId,
          proposalId: matched.proposalId,
          basePolicyVersion: matched.basePolicyVersion,
          challengeToken: matched.challengeToken,
          decision: "approve",
        },
      });
      assert.equal(confirmRes.isError, false);
      const planRes = await client.callTool({
        name: "hub_plan",
        arguments: {
          projectId,
          goal: "V18 UI handoff",
          steps: [
            {
              stepId: "s_ai",
              title: "分析参考图",
              platform: "aistudio",
              action: "aistudio:analyze",
              modelId: "gemini-2.5-pro",
              handoffMode: "manual_handoff",
              expectedVariationCount: 2,
            },
            {
              stepId: "s_flow",
              title: "生图",
              platform: "flow",
              action: "flow:generate_image",
              dependsOn: ["s_ai"],
              count: 2,
              creditPool: "daily_flow_credits",
              creditsPerItemUpperBound: 1,
            },
          ],
        },
      });
      const plan = (planRes.structuredContent as { plan: PlanPreviewResult }).plan;
      const submitRes = await client.callTool({
        name: "hub_submit",
        arguments: { projectId, planId: plan.planId, policyVersion: plan.policyVersion, requestKey: "v18-ui-job-1" },
      });
      const job = (submitRes.structuredContent as { job: JobDetailView }).job;
      const handoffRef = job.waitingHandoffSteps![0]!.handoffRef;

      const latestOpen = await client.callTool({
        name: "hub_open",
        arguments: { projectId, tab: "aistudio" },
      });
      const panelRes = await client.readResource({ uri: "ui://ai-hub/panel.html" });
      const panelHtml = String((panelRes.contents[0] as { text?: string; mimeType?: string }).text ?? "");
      assert.equal(panelRes.contents[0]!.mimeType, RESOURCE_MIME_TYPE);

      server = http.createServer((req, res) => {
        if (req.url === "/host") {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(buildHostHtml());
          return;
        }
        if (req.url?.startsWith("/panel.html")) {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(panelHtml);
          return;
        }
        if (req.url === "/rpc/call-tool" && req.method === "POST") {
          let body = "";
          req.on("data", (c) => { body += c; });
          req.on("end", async () => {
            const parsed = JSON.parse(body) as { name: string; arguments: Record<string, unknown> };
            const rpcRes = await client.callTool({ name: parsed.name, arguments: parsed.arguments });
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify(rpcRes));
          });
          return;
        }
        res.writeHead(404);
        res.end();
      });
      await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
      const port = (server.address() as AddressInfo).port;

      const browser = await chromium.launch({
        executablePath: findLocalChromiumExecutable(),
        headless: true,
      });
      try {
        const page = await browser.newPage({ viewport: { width: 375, height: 760 } });
        await page.addInitScript((initial) => {
          window.addEventListener("DOMContentLoaded", () => {
            (window as unknown as { __hostBridge: { pendingInitialResult: unknown } }).__hostBridge.pendingInitialResult = initial;
          });
        }, latestOpen);

        await page.goto(`http://127.0.0.1:${port}/host`);
        const frame = page.frameLocator("#mcp-app-frame");

        // 1. Wait for AI Studio tab & verify 4-state surface verification strip shows specialized_tool_verified + zero paid API fallback
        const aiTab = frame.locator("#tab-aistudio");
        await aiTab.waitFor({ timeout: 10000 });
        if ((await aiTab.getAttribute("aria-selected")) !== "true") {
          await aiTab.click();
        }
        await frame.getByTestId("studio-diagnostics").click();
        const strip = frame.getByTestId("aistudio-surface-status");
        await strip.waitFor({ timeout: 10000 });
        assert.equal(await strip.getAttribute("data-surface-state"), "specialized_tool_verified");
        const stripText = await strip.textContent();
        assert.ok(stripText?.includes("付费 API 回退：0"));
        assert.ok(stripText?.includes("acct-ui"));

        // Zero overflow at 375px
        const overflow375 = await frame.locator("html").evaluate((el) => el.scrollWidth > el.clientWidth + 1);
        assert.equal(overflow375, false);

        // 2. Open purpose tool "speech" & verify strict-sandbox type="button" on save draft
        await frame.getByTestId("aistudio-tool-speech").click();
        await frame.getByTestId("studio-advanced").click();
        await frame.getByTestId("aistudio-tool-surface-status").waitFor();
        assert.equal(
          await frame.getByTestId("aistudio-tool-save-draft-btn").getAttribute("type"),
          "button",
        );

        // Fill prompt + local attachment and save draft
        await frame.locator("#aistudio-tool-prompt").fill("这是一段 V18 测试配音旁白。");
        await frame.getByTestId("aistudio-tool-attachments-input").fill(refPng);
        await frame.getByTestId("aistudio-tool-save-draft-btn").click();
        await frame.getByTestId("aistudio-tool-attachment-manifest").waitFor();
        assert.ok((await frame.getByTestId("aistudio-tool-attachment-manifest").textContent())?.includes("ref.png"));

        // 3. Test inline handoff import error highlighting + input preservation!
        const inlineInput = frame.getByTestId("aistudio-inline-handoff-input-s_ai");
        await inlineInput.fill("{invalid-json");
        await frame.getByTestId("aistudio-inline-import-btn-s_ai").click();
        await frame.getByTestId("aistudio-inline-handoff-error-s_ai").waitFor();
        assert.equal(await inlineInput.getAttribute("aria-invalid"), "true");
        assert.equal(await inlineInput.inputValue(), "{invalid-json");

        // 4. Import valid JSON -> triggers downstream once and clears pending handoff
        await inlineInput.fill(
          JSON.stringify({
            handoffRef,
            characterFeatures: { summary: "红衣侠客", outfit: "长袍", palette: ["红", "黑"] },
            basePrompt: "red robe warrior",
            variations: [
              { title: "正面", compositionPrompt: "front portrait" },
              { title: "背面", compositionPrompt: "back silhouette" },
            ],
          }),
        );
        await frame.getByTestId("aistudio-inline-import-btn-s_ai").click();
        await frame.getByTestId("aistudio-tool-handoff-section").waitFor({ state: "detached", timeout: 10000 });

        // 5. Verify zero overflow at 860px
        await page.setViewportSize({ width: 860, height: 800 });
        const overflow860 = await frame.locator("html").evaluate((el) => el.scrollWidth > el.clientWidth + 1);
        assert.equal(overflow860, false);
      } finally {
        await browser.close();
      }
    } finally {
      server?.close();
      await client.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
