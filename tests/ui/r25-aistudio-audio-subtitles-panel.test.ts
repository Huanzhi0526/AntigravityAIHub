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

function buildValidWavBuffer(durationSeconds = 8, sampleRate = 8000): Buffer {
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
  <title>R25 AI Studio Audio Subtitles Host</title>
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
            hostInfo: { name: "Antigravity Test Host", version: "0.3.0" },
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

describe("R25 (#73) AI Studio 录音转写与字幕面板 UI 测试（SEP-1865 headless Chromium）", () => {
  it("展示自然中文门禁状态（无 NOT_RUN 字面量）、上传范围披露、点击精准定位原音、不可辨识徽章、SRT/VTT 导出且 375px 零横向溢出", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "r25-ui-home-"));
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "r25-ui-data-"));
    const authDir = fs.mkdtempSync(path.join(os.tmpdir(), "r25-ui-audio-"));
    const wavPath = path.join(authDir, "caption-demo.wav");
    fs.writeFileSync(wavPath, buildValidWavBuffer(8));

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath],
      env: {
        ...buildIsolatedOfflineEnv(homeDir),
        AI_HUB_DATA_DIR: dataDir,
      },
    });
    const client = new Client({ name: "r25-ui-test-client", version: "1.0.0" });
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
      const context = await browser.newContext({ viewport: { width: 375, height: 840 } });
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

      // 1. 自然中文门禁提示且不包含字面量 NOT_RUN
      const viewText = await frame.getByTestId("aistudio-audio-view").innerText();
      assert.ok(viewText.includes("会员网页直连暂不可用"));
      assert.ok(!viewText.includes("NOT_RUN"), "日常录音转写面板可见文本不得出现 NOT_RUN 工程标识");

      // 2. 查看上传前范围与计费披露（零上传）
      await frame.locator("#aistudio-audio-path").fill(wavPath);
      await frame.locator("#aistudio-audio-auth-dir").fill(authDir);
      await frame.getByTestId("aistudio-audio-disclosure-btn").click();
      await frame.getByTestId("aistudio-audio-upload-disclosure").waitFor({ state: "visible", timeout: 10000 });
      const discCard = frame.getByTestId("aistudio-audio-upload-disclosure");
      assert.equal(await discCard.getAttribute("data-upload-allowed"), "false");
      assert.equal(await discCard.getAttribute("data-upload-calls"), "0");
      assert.ok((await discCard.innerText()).includes("caption-demo.wav"));

      // 3. 导入含不可辨识片段与越界时间点的转写结果
      await frame.locator("details[data-patch-key='aistudio-audio-import-box'] summary").click();
      await frame.locator("#aistudio-audio-import-transcript").fill("复盘会议：[不可辨识] 完成字幕核验。");
      await frame.locator("#aistudio-audio-import-summary").fill("完成两项检查并标记模糊片段。");
      await frame.locator("#aistudio-audio-import-segments").fill(
        JSON.stringify([
          { label: "主持", startMs: 1250, endMs: 4000, text: "确认字幕时间点格式。" },
          { label: "杂音", startMs: 4500, endMs: 6500, text: "此处语音模糊。", unintelligible: true },
          { label: "越界", startMs: 7000, endMs: 15000, text: "越界片段标为未知。" },
        ]),
      );
      await frame.getByTestId("aistudio-audio-import-btn").click();
      await frame.getByTestId("aistudio-audio-detail").waitFor({ state: "visible", timeout: 10000 });

      // 4. 不可辨识徽章渲染
      const unintBadge = frame.getByTestId("aistudio-audio-unintelligible-badge");
      assert.equal(await unintBadge.innerText(), "不可辨识");

      // 5. 点击字幕时间点按钮 -> 更新 <audio> 与定位读数到精确 1250 ms
      const seg0 = frame.getByTestId("aistudio-audio-seg-0");
      assert.equal(await seg0.getAttribute("data-action"), "aistudio-audio-seek");
      await seg0.click();
      const seekReadout = frame.getByTestId("aistudio-audio-seek-readout");
      assert.equal(await seekReadout.getAttribute("data-seek-ms"), "1250");
      assert.ok((await seekReadout.innerText()).includes("1250 ms"));
      const audioEl = frame.getByTestId("aistudio-audio-player");
      assert.equal(await audioEl.getAttribute("data-seek-ms"), "1250");

      // 6. 导出 SRT / VTT / 纪要按钮存在且点击 SRT 真实写入文件
      await frame.getByTestId("aistudio-audio-save-vtt-btn").waitFor({ state: "visible" });
      await frame.getByTestId("aistudio-audio-save-minutes-btn").waitFor({ state: "visible" });
      await frame.getByTestId("aistudio-audio-save-srt-btn").click();
      await frame.getByTestId("aistudio-audio-saved-info").waitFor({ state: "visible", timeout: 10000 });
      assert.ok((await frame.getByTestId("aistudio-audio-saved-info").innerText()).includes(".srt"));

      // 7. 375px 视口严格零横向溢出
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
