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
import { encodeValidWav } from "../../src/adapters/aistudio/speech-studio.js";
import type { HubSnapshot } from "../../src/shared/index.js";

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
  <title>V21 Speech Studio Bridge Host</title>
  <style>html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; } #mcp-app-frame { width: 100%; height: 100%; border: 0; }</style>
</head>
<body>
  <iframe id="mcp-app-frame" src="/panel.html"></iframe>
  <script>
    window.__hostBridge = { pendingInitialResult: null, openedLinks: [] };
    window.addEventListener("message", async (event) => {
      const msg = event.data;
      if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") return;
      const frame = document.getElementById("mcp-app-frame");
      if (!frame || !frame.contentWindow) return;
      const reply = (payload) => frame.contentWindow.postMessage({ jsonrpc: "2.0", id: msg.id, ...payload }, "*");
      if (msg.method === "ui/initialize") {
        reply({
          result: {
            protocolVersion: "2025-11-21",
            hostInfo: { name: "AntigravityHostTest", version: "1.0.0" },
            hostCapabilities: { serverTools: {}, openLinks: {} },
            hostContext: { theme: "light", displayMode: "inline" },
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
        const res = await fetch("/call-tool", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(msg.params),
        });
        const data = await res.json();
        reply({ result: data });
        return;
      }
    });
  </script>
</body>
</html>`;
}

describe("V21 (#41) AI Studio Speech Studio panel UI (SEP-1865 bridge)", () => {
  it("routes '配音' to speech workbench, previews single & multi-speaker roles, preserves script on error, imports playable WAV, and keeps 375px zero overflow", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-v21-ui-"));
    const dataDir = path.join(tmpRoot, "data");
    const homeDir = path.join(tmpRoot, "home");
    fs.mkdirSync(homeDir, { recursive: true });
    const wavPath = path.join(tmpRoot, "panel-import.wav");
    fs.writeFileSync(wavPath, encodeValidWav({ durationMs: 380 }));

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, "--data-dir", dataDir],
      env: buildIsolatedOfflineEnv(homeDir),
    });
    const client = new Client({ name: "v21-ui-test", version: "1.0.0" });
    let server: http.Server | null = null;
    let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;

    try {
      await client.connect(transport);
      const resourceRes = await client.readResource({ uri: "ui://ai-hub/panel.html" });
      const firstContent = resourceRes.contents[0] as { text?: string; mimeType?: string };
      assert.equal(firstContent.mimeType, RESOURCE_MIME_TYPE);
      const panelHtml = firstContent.text ?? "";

      const openRes = await client.callTool({ name: "hub_open", arguments: {} });
      const initialSnap = openRes.structuredContent as unknown as HubSnapshot;

      server = http.createServer(async (req, res) => {
        if (req.url === "/panel.html") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(panelHtml);
          return;
        }
        if (req.url === "/call-tool" && req.method === "POST") {
          const chunks: Buffer[] = [];
          for await (const ch of req) chunks.push(ch as Buffer);
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            name: string;
            arguments?: Record<string, unknown>;
          };
          const out = await client.callTool({
            name: body.name,
            arguments: body.arguments ?? {},
          });
          res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(out));
          return;
        }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(buildHostHtml());
      });
      await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
      const port = (server.address() as AddressInfo).port;

      browser = await chromium.launch({
        executablePath: findLocalChromiumExecutable(),
        headless: true,
        args: ["--no-sandbox", "--disable-setuid-sandbox"],
      });
      const context = await browser.newContext({ viewport: { width: 375, height: 800 } });
      const page = await context.newPage();
      await page.addInitScript((init) => {
        (window as unknown as { __hostBridge: { pendingInitialResult: unknown } }).__hostBridge = {
          pendingInitialResult: init,
        };
      }, { content: [], structuredContent: initialSnap });
      await page.goto(`http://127.0.0.1:${port}/`);

      const frame = page.frameLocator("#mcp-app-frame");
      // 1. Search "配音" -> enters AI Studio speech workbench
      await frame.getByTestId("overview-capability-search-input").fill("配音");
      await frame.getByTestId("overview-cap-result-aistudio:speech").waitFor({ state: "visible" });
      await frame.getByTestId("overview-cap-action-aistudio:speech").click();
      await frame.getByTestId("studio-advanced").click();
      await frame.getByTestId("aistudio-speech-workbench").waitFor({ state: "visible" });

      // Verify sandboxed iframe buttons use type="button"
      assert.equal(
        await frame.getByTestId("aistudio-speech-preview-btn").getAttribute("type"),
        "button",
      );
      assert.equal(
        await frame.getByTestId("aistudio-speech-synthesize-btn").getAttribute("type"),
        "button",
      );

      // 2. Single-speaker preview
      await frame.getByTestId("aistudio-speech-style-input").fill("沉稳温柔");
      await frame.getByTestId("aistudio-speech-script-input").fill("欢迎体验单人旁白预览。");
      await frame.getByTestId("aistudio-speech-preview-btn").click();
      await frame.getByTestId("aistudio-speech-preview-card").waitFor({ state: "visible" });
      const singleHash = (await frame.getByTestId("aistudio-speech-plan-hash").textContent()) ?? "";
      assert.ok(singleHash.trim().length >= 16);

      // 3. Multi-speaker preview matches Agent hub_handoff preview hash
      await frame.getByTestId("aistudio-speech-mode-select").selectOption("multi_speaker");
      const multiScript = "旁白：欢迎收听。\n小李：今天一起核对多人对白。";
      await frame.getByTestId("aistudio-speech-script-input").fill(multiScript);
      await frame.getByTestId("aistudio-speech-preview-btn").click();
      await frame.getByTestId("aistudio-speech-preview-speakers").waitFor({ state: "visible" });
      const uiHash = ((await frame.getByTestId("aistudio-speech-plan-hash").textContent()) ?? "").trim();

      const agentPrev = await client.callTool({
        name: "hub_handoff",
        arguments: {
          action: "speech_preview",
          targetModel: "gemini-2.5-flash-preview-tts",
          speechMode: "multi_speaker",
          speechStylePrompt: "沉稳温柔",
          speechScriptText: multiScript,
          speechSpeakers: [
            { roleName: "旁白", voiceId: "Kore" },
            { roleName: "小李", voiceId: "Puck" },
          ],
        },
      });
      const agentHash = (
        agentPrev.structuredContent as { speechPlan: { planHash: string } }
      ).speechPlan.planHash;
      assert.equal(uiHash, agentHash, "Manual UI and Agent preview planHash must match exactly!");

      // 4. Error preserves script & style settings
      await frame.getByTestId("aistudio-speech-synthesize-btn").click();
      await frame.getByTestId("aistudio-speech-error").waitFor({ state: "visible" });
      assert.equal(
        await frame.getByTestId("aistudio-speech-script-input").inputValue(),
        multiScript,
      );
      assert.equal(
        await frame.getByTestId("aistudio-speech-style-input").inputValue(),
        "沉稳温柔",
      );

      // 5. Create waiting handoff run & import real playable WAV -> badge shows 可播放已核验
      await frame.getByTestId("aistudio-speech-waiting-btn").click();
      await frame.getByTestId("aistudio-speech-feedback").waitFor({ state: "visible" });
      const createdRunId = await frame.getByTestId("aistudio-speech-import-run-id").inputValue();
      assert.ok(createdRunId.startsWith("sp_"));
      await frame.getByTestId("aistudio-speech-import-path").fill(wavPath);
      await frame.getByTestId("aistudio-speech-import-btn").click();
      await frame
        .getByTestId(`aistudio-speech-playable-${createdRunId}`)
        .filter({ hasText: "可播放已核验" })
        .waitFor({ state: "visible" });
      const badgeText =
        (await frame.getByTestId(`aistudio-speech-playable-${createdRunId}`).textContent()) ?? "";
      assert.ok(badgeText.includes("可播放已核验"));

      // 6. Verify 375px zero horizontal overflow
      const overflow375 = await frame
        .locator("html")
        .evaluate((el) => el.scrollWidth > el.clientWidth + 1);
      assert.equal(overflow375, false, "Speech Studio view must have zero horizontal overflow at 375px");
    } finally {
      await browser?.close().catch(() => undefined);
      server?.close();
      await client.close().catch(() => undefined);
      await transport.close().catch(() => undefined);
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
