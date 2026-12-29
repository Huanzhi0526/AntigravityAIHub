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

function buildSimulatedHostHtml(supportsMessage: boolean): string {
  const messageCap = supportsMessage ? ", message: { text: {} }" : "";
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <title>V08 Simulated Host</title>
  <style>
    html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; }
    #mcp-app-frame { width: 100%; height: 100%; border: 0; display: block; }
  </style>
</head>
<body>
  <iframe id="mcp-app-frame" src="/panel.html"></iframe>
  <script>
    window.__sentMessages = [];
    window.__hostBridge = {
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
            hostInfo: { name: "v08-sim-host", version: "1.0.0" },
            hostCapabilities: { serverTools: {}, openLinks: {}${messageCap} },
            hostContext: { theme: "light", platform: "desktop" }
          }
        });
        return;
      }

      if (msg.method === "ui/notifications/initialized") {
        return;
      }

      if (msg.method === "ui/message") {
        window.__sentMessages.push(msg.params);
        send({ id: msg.id, result: { isError: false } });
        return;
      }

      if (msg.method === "tools/call") {
        try {
          const resp = await fetch("/call-tool", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(msg.params)
          });
          const data = await resp.json();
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

describe("V08 (#28) Sidebar selective object handoff (headless Chromium UI)", () => {
  it("selects 2 of 4 artifacts, previews auth boundary, falls back to copyable ref, sends via host when capable, and reclaims", async () => {
    const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-v08-ui-"));
    const dataDir = path.join(isolatedHome, "hub-data");
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, "--data-dir", dataDir],
      env: buildIsolatedOfflineEnv(isolatedHome),
    });
    const client = new Client({ name: "v08-ui-host", version: "0.2.0" });
    let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;
    let httpServer: http.Server | null = null;

    try {
      await client.connect(transport);
      const htmlRes = await client.readResource({ uri: "ui://ai-hub/panel.html" });
      const panelHtml =
        htmlRes.contents[0] && "text" in htmlRes.contents[0]
          ? String(htmlRes.contents[0].text)
          : "";
      assert.ok(panelHtml.includes("<!doctype html>") || panelHtml.includes("<html"));

      // Prepare 4 simulated artifacts
      await client.callTool({ name: "hub_open", arguments: { tab: "tasks" } });
      await client.callTool({
        name: "hub_policy",
        arguments: {
          action: "propose",
          reason: "V08 UI test budget",
          changes: {
            accountAlias: "offline_v08_ui",
            allowedPlatforms: ["flow"],
            allowedActions: ["flow:generate_image"],
            flow: {
              flowCredits: {
                accountCycleLimit: 20,
                projectLimit: 20,
                taskLimit: 20,
                safetyMargin: 0,
              },
              imageCount: { taskLimit: 10 },
              allowedCreditPools: ["daily_flow_credits"],
            },
          },
        },
      });
      const pollRes = await client.callTool({
        name: "hub_app_poll",
        arguments: { refresh: true },
      });
      const pendingProp = (pollRes.structuredContent as unknown as { snapshot: HubSnapshot })
        .snapshot.policy.pendingProposals[0];
      assert.ok(pendingProp?.challengeToken);
      await client.callTool({
        name: "hub_app_confirm_policy",
        arguments: {
          proposalId: pendingProp.proposalId,
          basePolicyVersion: pendingProp.basePolicyVersion,
          challengeToken: pendingProp.challengeToken,
          decision: "approve",
        },
      });
      const planRes = await client.callTool({
        name: "hub_plan",
        arguments: {
          goal: "V08 四张参考图选择性共享",
          steps: [
            {
              stepId: "s_imgs",
              title: "生成 4 张图",
              platform: "flow",
              action: "flow:generate_image",
              count: 4,
              creditPool: "daily_flow_credits",
              creditsPerItemUpperBound: 1,
              expandPerImage: true,
            },
          ],
        },
      });
      const plan = (planRes.structuredContent as unknown as { plan: PlanPreviewResult }).plan;
      const submitRes = await client.callTool({
        name: "hub_submit",
        arguments: { planId: plan.planId, requestKey: "v08-ui-4-imgs" },
      });
      const job = (submitRes.structuredContent as unknown as { job: JobDetailView }).job;
      assert.equal(job.artifacts.length, 4);
      const [a1, a2, a3, a4] = job.artifacts;
      assert.ok(a1 && a2 && a3 && a4);

      httpServer = http.createServer(async (req, res) => {
        const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
        if (reqUrl.pathname === "/host-no-msg") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(buildSimulatedHostHtml(false));
          return;
        }
        if (reqUrl.pathname === "/host-with-msg") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(buildSimulatedHostHtml(true));
          return;
        }
        if (reqUrl.pathname === "/panel.html") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(panelHtml);
          return;
        }
        if (reqUrl.pathname === "/call-tool" && req.method === "POST") {
          const chunks: Buffer[] = [];
          for await (const ch of req) chunks.push(ch as Buffer);
          const payload = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            name: string;
            arguments?: Record<string, unknown>;
          };
          const out = await client.callTool({
            name: payload.name,
            arguments: payload.arguments ?? {},
          });
          res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(out));
          return;
        }
        res.writeHead(404);
        res.end("not found");
      });

      await new Promise<void>((resolve) => httpServer!.listen(0, "127.0.0.1", () => resolve()));
      const addr = httpServer.address() as AddressInfo;
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      browser = await chromium.launch({
        executablePath: findLocalChromiumExecutable(),
        headless: true,
        args: ["--no-sandbox", "--disable-gpu"],
      });

      // Mode A: Host WITHOUT ui/message -> copyable bounded shareRef fallback
      const pageA = await browser.newPage({ viewport: { width: 375, height: 800 } });
      await pageA.goto(`${baseUrl}/host-no-msg`);
      const frameA = pageA.frameLocator("#mcp-app-frame");
      await frameA.locator("#btn-nav-tasks").waitFor({ state: "visible", timeout: 10000 });
      await frameA.locator("#btn-nav-tasks").click();
      await frameA.locator(`[data-testid="btn-open-agent-share-${job.jobId}"]`).waitFor({ state: "visible" });

      // Check only 2 of 4 artifacts (a1 and a3)
      await frameA.locator(`[data-testid="chk-share-artifact-${a1.artifactId}"]`).check();
      await frameA.locator(`[data-testid="chk-share-artifact-${a3.artifactId}"]`).check();
      await frameA.locator(`[data-testid="btn-open-agent-share-${job.jobId}"]`).click();

      const preview = frameA.locator(`[data-testid="agent-share-preview-${job.jobId}"]`);
      await preview.waitFor({ state: "visible" });
      const previewText = await preview.innerText();
      assert.ok(previewText.includes("不隐含新消费授权"), "Must display auth boundary notice");
      assert.equal(await preview.locator(`[data-testid="agent-share-preview-item-${a1.artifactId}"]`).count(), 1);
      assert.equal(await preview.locator(`[data-testid="agent-share-preview-item-${a3.artifactId}"]`).count(), 1);
      assert.equal(await preview.locator(`[data-testid="agent-share-preview-item-${a2.artifactId}"]`).count(), 0);
      assert.equal(await preview.locator(`[data-testid="agent-share-preview-item-${a4.artifactId}"]`).count(), 0);

      await preview.locator(`[data-testid="agent-share-purpose-${job.jobId}"]`).fill("仅分析 1 与 3 号图");
      await preview.locator(`[data-testid="btn-confirm-agent-share-${job.jobId}"]`).click();

      const sharesContainer = frameA.locator(`[data-testid="job-agent-shares-${job.jobId}"]`);
      await sharesContainer.waitFor({ state: "visible", timeout: 10000 });
      const firstShareCard = sharesContainer.locator("[data-testid^='agent-share-bundle-']").first();
      const shareRef = (await firstShareCard.getAttribute("data-testid"))!.replace("agent-share-bundle-", "");
      assert.match(shareRef, /^share_[a-f0-9]{8}$/);

      // No send button in host-no-msg; fallback hint & copy button visible
      assert.equal(await frameA.locator(`[data-testid="btn-send-agent-share-${shareRef}"]`).count(), 0);
      await frameA.locator(`[data-testid="agent-share-fallback-hint-${shareRef}"]`).waitFor({ state: "visible" });
      await frameA.locator(`[data-testid="btn-copy-agent-share-${shareRef}"]`).click();
      await frameA.locator(`[data-testid="agent-share-feedback"]`).waitFor({ state: "visible" });

      // Mode B: Host WITH ui/message -> send to chat works!
      const pageB = await browser.newPage({ viewport: { width: 375, height: 800 } });
      await pageB.goto(`${baseUrl}/host-with-msg`);
      const frameB = pageB.frameLocator("#mcp-app-frame");
      await frameB.locator("#btn-nav-tasks").waitFor({ state: "visible", timeout: 10000 });
      await frameB.locator("#btn-nav-tasks").click();
      await frameB.locator(`[data-testid="btn-send-agent-share-${shareRef}"]`).waitFor({ state: "visible", timeout: 10000 });
      await frameB.locator(`[data-testid="btn-send-agent-share-${shareRef}"]`).click();
      await pageB.waitForFunction(() => (window as unknown as { __sentMessages: unknown[] }).__sentMessages.length > 0);
      const sentMessages = await pageB.evaluate(
        () => (window as unknown as { __sentMessages: Array<{ content: Array<{ text: string }> }> }).__sentMessages,
      );
      assert.ok(sentMessages[0]!.content[0]!.text.includes(shareRef));
      assert.ok(sentMessages[0]!.content[0]!.text.includes("不隐含任何新的消费"));

      // Reclaim from panel -> blocks Agent receive
      await frameA.locator(`[data-testid="btn-reclaim-agent-share-${shareRef}"]`).click();
      await frameA.locator(`[data-testid="agent-share-status-${shareRef}"]`).filter({ hasText: "已收回" }).waitFor({ timeout: 10000 });

      const recAfter = await client.callTool({
        name: "hub_handoff",
        arguments: { action: "receive_agent_share", shareRef },
      });
      assert.equal(recAfter.isError, true);
      assert.equal(
        (recAfter.structuredContent as { error?: { code?: string } }).error?.code,
        "AUTH_REQUIRED",
      );
    } finally {
      await browser?.close().catch(() => {});
      await new Promise<void>((resolve) => (httpServer ? httpServer.close(() => resolve()) : resolve()));
      await client.close().catch(() => {});
      await transport.close().catch(() => {});
      fs.rmSync(isolatedHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
