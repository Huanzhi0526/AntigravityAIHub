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
<head>
  <meta charset="utf-8">
  <title>V19 Gemini Chat Bridge Host</title>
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

describe("V19 (#39) AI Studio Chat Tool Panel UI", () => {
  it("renders pre-send disclosure, multi-turn web handoff import, reply copy/save/single-share, model-change fork warning, and zero horizontal overflow at 375px/860px", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-v19-ui-"));
    const dataDir = path.join(tmpRoot, "data");
    const homeDir = path.join(tmpRoot, "home");
    const workspaceDir = path.join(tmpRoot, "workspace");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(workspaceDir, { recursive: true });
    const noteFile = path.join(workspaceDir, "ui-notes.md");
    fs.writeFileSync(noteFile, "# UI Notes\nGemini multi-turn test\n", "utf8");

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, "--data-dir", dataDir],
      env: buildIsolatedOfflineEnv(homeDir),
    });
    const client = new Client({ name: "v19-ui-test", version: "1.0.0" });
    await client.connect(transport);
    let server: http.Server | null = null;
    try {
      const openRes = await client.callTool({
        name: "hub_open",
        arguments: { workspacePath: workspaceDir, projectAlias: "v19-ui-demo", tab: "aistudio" },
      });
      const openSnap = openRes.structuredContent as HubSnapshot;
      const projectId = openSnap.activeProject!.projectId;

      await client.callTool({
        name: "hub_handoff",
        arguments: {
          platform: "aistudio",
          action: "sync_observation",
          projectId,
          expectedAccountAlias: "acct-ui-chat",
          accountAlias: "acct-ui-chat",
          selectedModel: "gemini-2.5-pro",
          pageMode: "playground_normal",
          observedPageUrl: "https://aistudio.google.com/prompts/new_chat",
          billingIndicator: "free_tier",
          pageStructureVerified: true,
        },
      });

      const latestOpen = await client.callTool({
        name: "hub_open",
        arguments: { projectId, tab: "aistudio" },
      });
      const uiResource = await client.readResource({ uri: "ui://ai-hub/panel.html" });
      const uiContent = uiResource.contents[0]!;
      assert.ok("text" in uiContent, "Expected text resource content for panel.html");
      const panelHtml = uiContent.text;
      assert.equal(uiContent.mimeType, RESOURCE_MIME_TYPE);

      server = http.createServer(async (req, res) => {
        if (req.method === "GET" && req.url === "/") {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(buildHostHtml());
          return;
        }
        if (req.method === "GET" && req.url === "/panel.html") {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(panelHtml);
          return;
        }
        if (req.method === "POST" && req.url === "/rpc/call-tool") {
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
      await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
      const { port } = server.address() as AddressInfo;

      const browser = await chromium.launch({
        executablePath: findLocalChromiumExecutable(),
        headless: true,
        args: ["--no-sandbox", "--disable-gpu"],
      });
      try {
        const page = await browser.newPage({ viewport: { width: 375, height: 820 } });
        await page.addInitScript((initialResult) => {
          const orig = window.addEventListener.bind(window);
          orig("DOMContentLoaded", () => {
            (window as unknown as { __hostBridge: { pendingInitialResult: unknown } }).__hostBridge.pendingInitialResult = initialResult;
          });
        }, {
          content: latestOpen.content,
          structuredContent: latestOpen.structuredContent,
        });
        await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded" });
        const frame = page.frameLocator("#mcp-app-frame");

        // Open "对话与分析" tool view
        await frame.locator('[data-testid="aistudio-tool-chat"]').waitFor({ state: "visible", timeout: 10000 });
        await frame.locator('[data-testid="aistudio-tool-chat"]').click();
        await frame.getByTestId("studio-advanced").click();
        await frame.locator('[data-testid="aistudio-chat-view"]').waitFor({ state: "visible", timeout: 10000 });

        // Pre-send disclosure visible with account, model, channel, paid fallback 0
        const disclosureText = await frame.locator('[data-testid="aistudio-chat-presend-disclosure"]').textContent();
        assert.ok(disclosureText?.includes("acct-ui-chat"));
        assert.ok(disclosureText?.includes("gemini-2.5-pro"));
        assert.ok(disclosureText?.includes("付费 API 回退：0"));
        assert.ok(disclosureText?.includes("不包含未选文件与其他会话"));

        // Ensure all chat buttons are type="button"
        const badButtons = await frame.locator('[data-testid="aistudio-chat-view"] button:not([type="button"])').count();
        assert.equal(badButtons, 0);

        // Select web_handoff mode, attach ui-notes.md, preview, then send Turn 1
        await frame.locator('[data-testid="aistudio-chat-mode-select"]').selectOption("web_handoff");
        await frame.locator('[data-testid="aistudio-chat-attachments-input"]').fill(noteFile);
        await frame.locator('[data-testid="aistudio-chat-prompt-input"]').fill("首轮：总结 ui-notes.md 内容");
        await frame.locator('[data-testid="aistudio-chat-preview-btn"]').click();
        await frame.locator('[data-testid="aistudio-chat-presend-disclosure"]').getByText("ui-notes.md").waitFor({ state: "visible", timeout: 8000 });

        await frame.locator('[data-testid="aistudio-chat-send-btn"]').click();
        await frame.locator('[data-testid="aistudio-chat-thread"]').waitFor({ state: "visible", timeout: 8000 });
        const importInput = frame.locator('[data-testid^="aistudio-chat-import-input-"]').first();
        await importInput.waitFor({ state: "visible", timeout: 8000 });
        await importInput.fill("网页回答：已分析 ui-notes.md，主题为 Gemini 多轮测试。");
        await frame.locator('[data-testid^="aistudio-chat-import-btn-"]').first().click();

        // Assistant reply actions visible: 复制 / 保存回答 / 仅将此回答交给 Agent
        const saveBtn = frame.locator('[data-testid^="aistudio-chat-save-"]').first();
        const shareBtn = frame.locator('[data-testid^="aistudio-chat-share-"]').first();
        const copyBtn = frame.locator('[data-testid^="aistudio-chat-copy-"]').first();
        await copyBtn.waitFor({ state: "visible", timeout: 8000 });
        await saveBtn.click();
        await frame.locator('[data-testid^="aistudio-chat-saved-badge-"]').first().waitFor({ state: "visible", timeout: 8000 });
        await shareBtn.click();
        await frame.locator('[data-testid^="aistudio-chat-shared-badge-"]').first().waitFor({ state: "visible", timeout: 8000 });

        const sharedBadgeText = await frame.locator('[data-testid^="aistudio-chat-shared-badge-"]').first().textContent();
        assert.ok(sharedBadgeText?.includes("仅含此条回答"));

        // Verify origin badge says 网页接手导入
        const threadText = await frame.locator('[data-testid="aistudio-chat-thread"]').textContent();
        assert.ok(threadText?.includes("网页接手导入"));

        // Switch model on active session -> context-protection warning + fork button appear
        await frame.locator('[data-testid="aistudio-chat-model-select"]').selectOption("gemini-2.5-flash");
        await frame.locator('[data-testid="aistudio-chat-context-warning"]').waitFor({ state: "visible", timeout: 8000 });
        await frame.locator('[data-testid="aistudio-chat-fork-btn"]').click();
        await frame.locator('[data-testid="aistudio-chat-fork-lineage"]').waitFor({ state: "visible", timeout: 8000 });

        // Check zero horizontal overflow at 375px and 860px
        for (const width of [375, 860]) {
          await page.setViewportSize({ width, height: 820 });
          const overflow = await frame.locator("body").evaluate((el) => el.scrollWidth - el.clientWidth);
          assert.ok(overflow <= 2, `width=${width} overflow=${overflow}`);
        }
      } finally {
        await browser.close();
      }
    } finally {
      if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
      await client.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
