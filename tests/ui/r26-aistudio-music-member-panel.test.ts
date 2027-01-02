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
import { renderAiStudioMusicMemberSection } from "../../src/panel/views/aistudio-music-member.js";
import type { HubSnapshot } from "../../src/shared/types.js";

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
  <title>R26 AI Studio Music Member Bridge Host</title>
  <style>html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; } #mcp-app-frame { width: 100%; height: 100%; border: 0; }</style>
</head>
<body>
  <iframe id="mcp-app-frame" src="/panel.html"></iframe>
  <script>
    window.__hostBridge = { pendingInitialResult: null };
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
          window.__hostBridge.pendingInitialResult = null;
        }
        return;
      }
      if (msg.method === "tools/call") {
        const res = await fetch("/__mcp/call", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(msg.params),
        });
        const payload = await res.json();
        reply({ result: payload });
      }
    });
  </script>
</body>
</html>`;
}

describe("R26 (#74) AI Studio original music member panel UI", () => {
  it("renders honest r04_blocked music card without literal NOT_RUN, shows policy badges & 375px zero overflow", async () => {
    const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), "aihub-r26-ui-"));
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, "--data-dir", path.join(isolatedHome, "data")],
      env: buildIsolatedOfflineEnv(isolatedHome),
    });
    const client = new Client({ name: "r26-ui-client", version: "0.2.0" });

    let httpServer: http.Server | null = null;
    let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;

    try {
      await client.connect(transport);
      const resourceRes = await client.readResource({ uri: "ui://ai-hub/panel.html" });
      const firstContent = resourceRes.contents[0] as { text?: string; mimeType?: string };
      assert.equal(firstContent.mimeType, RESOURCE_MIME_TYPE);
      const panelHtml = firstContent.text ?? "";

      const openRes = await client.callTool({ name: "hub_open", arguments: {} });
      assert.notEqual(openRes.isError, true);

      httpServer = http.createServer((req, res) => {
        if (req.url === "/panel.html") {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(panelHtml);
          return;
        }
        if (req.url === "/__mcp/call" && req.method === "POST") {
          const chunks: Buffer[] = [];
          req.on("data", (c: Buffer) => chunks.push(c));
          req.on("end", async () => {
            try {
              const body = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as {
                name: string;
                arguments?: Record<string, unknown>;
              };
              const result = await client.callTool({
                name: body.name,
                arguments: body.arguments ?? {},
              });
              res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
              res.end(JSON.stringify(result));
            } catch (err) {
              res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
              res.end(JSON.stringify({ isError: true, error: String(err) }));
            }
          });
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(buildHostHtml());
      });

      await new Promise<void>((resolve) => httpServer!.listen(0, "127.0.0.1", resolve));
      const port = (httpServer.address() as AddressInfo).port;
      const baseUrl = `http://127.0.0.1:${port}/`;

      browser = await chromium.launch({
        executablePath: findLocalChromiumExecutable(),
        headless: true,
        args: ["--no-sandbox", "--disable-gpu"],
      });

      const page = await browser.newPage({ viewport: { width: 375, height: 820 } });
      await page.addInitScript((initialResult) => {
        const w = window as unknown as { __hostBridge?: { pendingInitialResult: unknown } };
        w.__hostBridge = { pendingInitialResult: initialResult };
      }, { content: openRes.content, structuredContent: openRes.structuredContent });

      await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
      const frame = page.frameLocator("#mcp-app-frame");
      await frame.locator("#tab-aistudio").waitFor({ state: "visible", timeout: 10000 });
      await frame.locator("#tab-aistudio").click();
      await frame.locator('[data-testid="aistudio-tool-music"]').click();
      await frame.getByTestId("studio-advanced").click();
      await frame.locator('[data-testid="aistudio-exp-view-music"]').waitFor({ state: "visible" });
      await frame.locator('[data-testid="music-member-gate-card"]').waitFor({ state: "visible" });

      const gateCard = frame.locator('[data-testid="music-member-gate-card"]');
      assert.equal(await gateCard.getAttribute("data-production-unlocked"), "false");
      assert.equal(await gateCard.getAttribute("data-eligibility-status"), "r04_blocked");

      const visibleText = await frame.locator('[data-testid="aistudio-exp-view-music"]').innerText();
      assert.match(visibleText, /原创生成/);
      assert.match(visibleText, /变体创作/);
      assert.match(visibleText, /拒绝空白占位音频/);
      assert.match(visibleText, /不切换付费接口/);
      assert.match(visibleText, /在线实测：暂未实测/);
      assert.match(visibleText, /人工试听：尚未试听/);
      // Crucial UX copy contract: NO literal NOT_RUN leaked into daily visible UI text!
      assert.equal(visibleText.includes("NOT_RUN"), false, "Daily music UI must NOT render literal NOT_RUN");

      const overflow = await page
        .frame({ url: /panel\.html/ })!
        .evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      assert.ok(overflow <= 1, `R26 music view overflow at 375px: ${overflow}px`);
    } finally {
      await browser?.close().catch(() => {});
      await new Promise<void>((resolve) => (httpServer ? httpServer.close(() => resolve()) : resolve()));
      await client.close().catch(() => {});
      await transport.close().catch(() => {});
      fs.rmSync(isolatedHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  it("renders v0 -> var1 lineage, model usage and <audio controls> preview cleanly without literal NOT_RUN", () => {
    const mockSnapshot = {
      aistudioMusicMemberStatus: {
        ticketId: "R26-issue-74",
        projectId: "proj-demo",
        platformOrigin: "aistudio_web",
        defaultModelId: "lyria-realtime-exp",
        supportedOperations: ["generate", "variation"],
        supportedFormats: ["wav", "mp3", "ogg"],
        memberGateState: "verified_bound",
        memberGateStateLabel: "已核验并绑定专用会话",
        eligibilityStatus: "eligible",
        eligibilityLabel: "当前可用（已核验会员资格）",
        productionUnlocked: true,
        r04Verdict: "adoptable",
        blockingReasons: [],
        blankPlaceholderAudioAllowed: false,
        nonDestructiveVersionedSaving: true,
        reconcileOnlyOnUnknownOutcome: true,
        channelSwitched: false,
        paidApiFallback: false,
        paidApiFallbackCount: 0,
        flowCreditsUsed: 0,
        loopbackBridgeFallbackCount: 0,
        liveOnlineVerificationStatus: "NOT_RUN",
        humanListeningStatus: "NOT_RUN",
        latestDraft: null,
        recentDrafts: [],
        recentVersions: [
          {
            versionId: "mus-ver-v0",
            projectId: "proj-demo",
            jobId: "job-mus-demo",
            stepId: "step-v0",
            requestKey: "rk-v0",
            operation: "generate",
            versionLabel: "v0",
            variationIndex: 0,
            parentVersionId: null,
            rootVersionId: "mus-ver-v0",
            modelId: "lyria-realtime-exp",
            accountAlias: "member-demo",
            regionCode: "US",
            platformOrigin: "aistudio_web",
            style: { genre: "Lo-Fi", mood: "轻柔", description: "原件" },
            audioPath: "/tmp/aihub-demo/v0.wav",
            fileName: "v0.wav",
            format: "wav",
            mimeType: "audio/wav",
            durationMs: 500,
            sizeBytes: 16044,
            sha256: "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
            nonSilentVerified: true,
            blankPlaceholderRejected: false,
            remoteArtifactRef: "ref-v0",
            submissionPhase: "saved",
            resourceState: "none",
            humanListeningStatus: "NOT_RUN",
            channelSwitched: false,
            paidApiFallback: false,
            paidApiFallbackCount: 0,
            flowCreditsUsed: 0,
            loopbackBridgeFallbackCount: 0,
            createdAt: "2026-12-30T03:00:00.000Z",
          },
          {
            versionId: "mus-ver-var1",
            projectId: "proj-demo",
            jobId: "job-mus-demo",
            stepId: "step-var1",
            requestKey: "rk-var1",
            operation: "variation",
            versionLabel: "var1",
            variationIndex: 1,
            parentVersionId: "mus-ver-v0",
            rootVersionId: "mus-ver-v0",
            modelId: "lyria-realtime-exp",
            accountAlias: "member-demo",
            regionCode: "US",
            platformOrigin: "aistudio_web",
            style: { genre: "Lo-Fi", mood: "明亮", description: "变体" },
            audioPath: "/tmp/aihub-demo/var1.wav",
            fileName: "var1.wav",
            format: "wav",
            mimeType: "audio/wav",
            durationMs: 650,
            sizeBytes: 20844,
            sha256: "1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef",
            nonSilentVerified: true,
            blankPlaceholderRejected: false,
            remoteArtifactRef: "ref-var1",
            submissionPhase: "saved",
            resourceState: "none",
            humanListeningStatus: "NOT_RUN",
            channelSwitched: false,
            paidApiFallback: false,
            paidApiFallbackCount: 0,
            flowCreditsUsed: 0,
            loopbackBridgeFallbackCount: 0,
            createdAt: "2026-12-30T03:01:00.000Z",
          },
        ],
        modelUsage: [
          {
            projectId: "proj-demo",
            accountAlias: "member-demo",
            modelId: "lyria-realtime-exp",
            dateKey: "2026-12-30",
            generateCount: 1,
            variationCount: 1,
            totalDurationMs: 1150,
            totalRuns: 2,
            lastRunAt: "2026-12-30T03:01:00.000Z",
          },
        ],
        updatedAt: "2026-12-30T03:01:00.000Z",
      },
    } as unknown as HubSnapshot;

    const html = renderAiStudioMusicMemberSection(mockSnapshot);
    assert.match(html, /原件 v0/);
    assert.match(html, /变体 var1（源自 mus-ver-v0）/);
    assert.match(html, /原创 1 次 · 变体 1 次/);
    assert.match(html, /<audio class="music-audio-player" controls/);
    assert.match(html, /非静音真实音频/);
    assert.equal(html.includes("NOT_RUN"), false);
  });
});
