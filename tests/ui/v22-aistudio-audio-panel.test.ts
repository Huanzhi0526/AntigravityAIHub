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

function buildValidWavBuffer(durationSeconds = 6, sampleRate = 8000): Buffer {
  const byteRate = sampleRate * 2;
  const dataSize = Math.round(byteRate * durationSeconds);
  const buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(byteRate, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataSize, 40);
  return buf;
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
  <title>V22 AI Studio Audio Bridge Host</title>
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
        }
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

describe("V22 (#42) AI Studio Audio Panel UI (SEP-1865 headless Chromium)", () => {
  it("renders pre-check disclosure, verified vs unknown timestamps, jump-to-clip review highlight, honest import origin, and zero horizontal overflow at 375px", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "v22-ui-home-"));
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "v22-ui-data-"));
    const authDir = fs.mkdtempSync(path.join(os.tmpdir(), "v22-ui-audio-"));
    const wavPath = path.join(authDir, "review.wav");
    fs.writeFileSync(wavPath, buildValidWavBuffer(6));

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath],
      env: {
        ...buildIsolatedOfflineEnv(homeDir),
        AI_HUB_DATA_DIR: dataDir,
      },
    });
    const client = new Client({ name: "v22-ui-test-client", version: "1.0.0" });
    await client.connect(transport);

    let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;
    let httpServer: http.Server | null = null;

    try {
      const resource = await client.readResource({ uri: "ui://ai-hub/panel.html" });
      const firstContent = resource.contents[0] as { mimeType?: string; text?: string };
      assert.equal(firstContent.mimeType, RESOURCE_MIME_TYPE);
      const panelHtml = firstContent.text ?? "";

      const openRes = await client.callTool({
        name: "hub_open",
        arguments: { tab: "aistudio" },
      });

      httpServer = http.createServer(async (req, res) => {
        if (req.url === "/") {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(buildHostHtml());
          return;
        }
        if (req.url === "/panel.html") {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(panelHtml);
          return;
        }
        if (req.url === "/rpc/call-tool" && req.method === "POST") {
          const chunks: Buffer[] = [];
          for await (const chunk of req) chunks.push(chunk as Buffer);
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            name: string;
            arguments: Record<string, unknown>;
          };
          const out = await client.callTool({ name: body.name, arguments: body.arguments });
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(out));
          return;
        }
        res.writeHead(404);
        res.end();
      });

      await new Promise<void>((resolve) => httpServer!.listen(0, "127.0.0.1", () => resolve()));
      const port = (httpServer.address() as AddressInfo).port;

      browser = await chromium.launch({
        executablePath: findLocalChromiumExecutable(),
        headless: true,
        args: ["--no-sandbox", "--disable-gpu"],
      });
      const context = await browser.newContext({ viewport: { width: 375, height: 820 } });
      const page = await context.newPage();

      await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded" });
      await page.evaluate((initial) => {
        (window as unknown as { __hostBridge: { pendingInitialResult: unknown } }).__hostBridge.pendingInitialResult =
          initial;
      }, openRes);

      const frame = page.frameLocator("#mcp-app-frame");
      await frame.getByTestId("aistudio-tool-audio").waitFor({ state: "visible", timeout: 10000 });
      await frame.getByTestId("aistudio-tool-audio").click();
      await frame.getByTestId("studio-advanced").click();
      await frame.getByTestId("aistudio-audio-view").waitFor({ state: "visible", timeout: 10000 });

      // 1. Pre-check valid authorized WAV
      await frame.locator("#aistudio-audio-path").fill(wavPath);
      await frame.locator("#aistudio-audio-auth-dir").fill(authDir);
      await frame.getByTestId("aistudio-audio-inspect-btn").click();
      await frame.getByTestId("aistudio-audio-disclosure").waitFor({ state: "visible", timeout: 10000 });
      const disclosureText = await frame.getByTestId("aistudio-audio-disclosure").innerText();
      assert.ok(disclosureText.includes("预检通过（零上传）"));
      assert.ok(disclosureText.includes("00:06"));
      assert.ok(disclosureText.includes("https://aistudio.google.com/audio"));

      // 2. Import web handoff result with 1 verified + 1 out-of-range (coerced to unknown)
      await frame.locator("details[data-patch-key='aistudio-audio-import-box'] summary").click();
      await frame.locator("#aistudio-audio-import-transcript").fill("产品验收会录音转写正文。");
      await frame.locator("#aistudio-audio-import-summary").fill("完成两项核心结论。");
      await frame.locator("#aistudio-audio-import-segments").fill(
        JSON.stringify([
          { label: "结论A", startMs: 1000, endMs: 4000, text: "确认界面无横向溢出" },
          { label: "异常B", startMs: 5000, endMs: 12000, text: "越界时间应标为未知" },
        ]),
      );
      await frame.getByTestId("aistudio-audio-import-btn").click();

      await frame.getByTestId("aistudio-audio-detail").waitFor({ state: "visible", timeout: 10000 });
      const originText = await frame.getByTestId("aistudio-audio-origin-badge").innerText();
      assert.equal(originText.trim(), "网页接手导入");

      // Unknown timestamp displays explicit badge
      const segUnknown = frame.getByTestId("aistudio-audio-seg-1");
      assert.equal(await segUnknown.getAttribute("data-timestamp-status"), "unknown");
      assert.ok((await segUnknown.innerText()).includes("时间未知"));

      // 3. Click verified timestamp anchor -> highlights & populates clip review card
      await frame.getByTestId("aistudio-audio-seg-0").click();
      const reviewCard = frame.getByTestId("aistudio-audio-clip-review");
      assert.equal(await reviewCard.getAttribute("data-start-ms"), "1000");
      assert.equal(await reviewCard.getAttribute("data-end-ms"), "4000");
      assert.ok((await reviewCard.innerText()).includes("00:01 – 00:04"));

      // 4. Verify zero horizontal overflow at 375px width
      const frameHandle = await page.locator("#mcp-app-frame").elementHandle();
      const contentFrame = await frameHandle!.contentFrame();
      const overflow = await contentFrame!.evaluate(() => {
        return document.documentElement.scrollWidth - document.documentElement.clientWidth;
      });
      assert.ok(overflow <= 1, `Expected zero horizontal overflow at 375px, got ${overflow}px`);
    } finally {
      if (browser) await browser.close();
      if (httpServer) httpServer.close();
      await client.close();
      await transport.close();
      fs.rmSync(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      fs.rmSync(authDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
