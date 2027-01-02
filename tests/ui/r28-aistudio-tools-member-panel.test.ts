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
<head><meta charset="utf-8"><title>R28 SEP-1865 Host</title></head>
<body style="margin:0;padding:0;">
  <iframe id="panel-frame" src="/panel.html" style="width:100vw;height:100vh;border:0;"></iframe>
  <script>
    const frame = document.getElementById("panel-frame");
    window.addEventListener("message", async (event) => {
      if (event.source !== frame.contentWindow) return;
      const msg = event.data;
      if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") return;
      if (msg.method === "ui/initialize") {
        frame.contentWindow.postMessage({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            protocolVersion: "2025-06-18",
            hostInfo: { name: "r28-host", version: "0.3.0" },
            hostCapabilities: { serverTools: {}, openLinks: {} },
            hostContext: { theme: "light" },
          },
        }, "*");
        return;
      }
      if (msg.method === "tools/call") {
        const res = await fetch("/rpc", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(msg.params),
        });
        const data = await res.json();
        frame.contentWindow.postMessage({ jsonrpc: "2.0", id: msg.id, result: data }, "*");
      }
    });
    window.__pushInitialSnapshot = (snapshot) => {
      frame.contentWindow.postMessage({
        jsonrpc: "2.0",
        method: "ui/notifications/tool-result",
        params: {
          content: [{ type: "text", text: "init" }],
          structuredContent: snapshot,
        },
      }, "*");
    };
  </script>
</body>
</html>`;
}

describe("R28 (#76) · 右栏 tools 视图四项工具卡片与零溢出 Playwright 验证", () => {
  it("渲染四项工具独立卡片、防注入扩权门禁横幅、零字面量 NOT_RUN 与 375px 零横向溢出", async () => {
    const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), "aihub-r28-ui-"));
    const workspaceDir = path.join(isolatedHome, "workspace");
    fs.mkdirSync(workspaceDir, { recursive: true });

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, "--data-dir", path.join(isolatedHome, "data")],
      env: buildIsolatedOfflineEnv(isolatedHome),
      stderr: "pipe",
    });
    const mcpClient = new Client({ name: "r28-ui-test", version: "0.3.0" });
    let httpServer: http.Server | null = null;
    let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;

    try {
      await mcpClient.connect(transport);
      const resource = await mcpClient.readResource({ uri: "ui://ai-hub/panel.html" });
      const panelHtml = resource.contents.find((c) => c.mimeType === RESOURCE_MIME_TYPE && "text" in c);
      assert.ok(panelHtml && "text" in panelHtml, "未读取到 panel.html 资源");

      const openRes = await mcpClient.callTool({
        name: "hub_open",
        arguments: { workspaceRoot: workspaceDir, projectName: "R28 右栏验证" },
      });
      const initialSnapshot = openRes.structuredContent as unknown as HubSnapshot;

      const calledTools: string[] = [];
      httpServer = http.createServer(async (req, res) => {
        if (req.url === "/panel.html") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(panelHtml.text);
          return;
        }
        if (req.url === "/rpc" && req.method === "POST") {
          const chunks: Buffer[] = [];
          for await (const chunk of req) chunks.push(chunk as Buffer);
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            name: string;
            arguments?: Record<string, unknown>;
          };
          calledTools.push(body.name);
          const callRes = await mcpClient.callTool({
            name: body.name,
            arguments: body.arguments ?? {},
          });
          res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(callRes));
          return;
        }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(buildHostHtml());
      });
      await new Promise<void>((resolve) => httpServer!.listen(0, "127.0.0.1", () => resolve()));
      const addr = httpServer.address() as AddressInfo;

      browser = await chromium.launch({
        executablePath: findLocalChromiumExecutable(),
        headless: true,
        args: ["--no-sandbox", "--disable-gpu"],
      });
      const page = await browser.newPage({ viewport: { width: 375, height: 820 } });
      await page.goto(`http://127.0.0.1:${addr.port}/`, { waitUntil: "domcontentloaded" });
      await page.waitForTimeout(300);

      await page.evaluate((snap) => {
        (window as unknown as { __pushInitialSnapshot: (s: unknown) => void }).__pushInitialSnapshot(snap);
      }, initialSnapshot);

      const frame = page.frameLocator("#panel-frame");
      await frame.locator('[data-testid="nav-aistudio"], button:has-text("AI Studio")').first().click();
      await frame.locator('[data-testid="aistudio-tool-tools"]').click();
      await frame.getByTestId("studio-advanced").click();

      // 核心 R28 区块与四项工具独立卡片
      const section = frame.locator('[data-testid="r28-tools-section"]');
      await section.waitFor({ state: "visible" });
      assert.equal(await section.getAttribute("data-overall-status"), "blocked");
      assert.equal(await section.getAttribute("data-production-unlocked"), "false");

      await frame.locator('[data-testid="r28-permission-guard-banner"]').waitFor({ state: "visible" });
      for (const toolId of ["search_grounding", "structured_json", "function_calling", "code_execution"]) {
        const card = frame.locator(`[data-testid="r28-tool-card-${toolId}"]`);
        await card.waitFor({ state: "visible" });
        assert.equal(await card.getAttribute("data-availability"), "blocked");
      }

      // 点击「核查四项工具资格」，验证右栏确实调用 hub_app_aistudio_tools_r28
      await frame.locator('[data-testid="r28-tools-refresh-btn"]').click();
      await frame.locator('[data-testid="r28-tools-feedback"]').waitFor({ state: "visible" });
      assert.ok(calledTools.includes("hub_app_aistudio_tools_r28"));

      // 日常面板可见文本严禁出现字面量 NOT_RUN
      const visibleText = await section.innerText();
      assert.equal(visibleText.includes("NOT_RUN"), false, "右栏可见文本不得泄露字面量 NOT_RUN");
      assert.ok(visibleText.includes("待真实在线核验"));

      // 375px 窄栏零横向溢出
      const iframeEl = await page.locator("#panel-frame").elementHandle();
      const childFrame = await iframeEl!.contentFrame();
      const overflow = await childFrame!.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
      }));
      assert.ok(
        overflow.scrollWidth <= overflow.clientWidth + 1,
        `375px 出现横向溢出: scrollWidth=${overflow.scrollWidth} > clientWidth=${overflow.clientWidth}`,
      );
    } finally {
      if (browser) await browser.close();
      if (httpServer) await new Promise<void>((resolve) => httpServer!.close(() => resolve()));
      await mcpClient.close();
      fs.rmSync(isolatedHome, { recursive: true, force: true });
    }
  });
});
