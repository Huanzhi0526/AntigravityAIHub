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
import { evaluateCapabilityCatalog } from "../../src/capabilities/index.js";
import type { HubSnapshot } from "../../src/shared/index.js";

interface R01HostBridge {
  pendingInitialResult: unknown;
  pushToolResult(result: unknown): void;
}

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

function buildSimulatedHostHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>R01 Simulated Host</title>
  <style>
    html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; }
    #mcp-app-frame { width: 100%; height: 100%; border: 0; display: block; }
  </style>
</head>
<body>
  <iframe id="mcp-app-frame" src="/panel.html"></iframe>
  <script>
    window.__hostBridge = {
      pendingInitialResult: null,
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
            hostInfo: { name: "AntigravitySim", version: "2.43.1" },
            hostCapabilities: { serverTools: {}, openLinks: {} },
            hostContext: { theme: "light", safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 0 } }
          }
        }, "*");
        return;
      }
      if (msg.method === "ui/notifications/initialized") {
        if (window.__hostBridge.pendingInitialResult) {
          const initial = window.__hostBridge.pendingInitialResult;
          window.__hostBridge.pendingInitialResult = null;
          window.__hostBridge.pushToolResult(initial);
        }
        return;
      }
      if (msg.method === "tools/call" && msg.id !== undefined) {
        try {
          const resp = await fetch("/api/call-tool", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ name: msg.params?.name, arguments: msg.params?.arguments || {} })
          });
          const payload = await resp.json();
          frame.contentWindow.postMessage({ jsonrpc: "2.0", id: msg.id, result: payload }, "*");
        } catch (err) {
          frame.contentWindow.postMessage({
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32000, message: String(err) }
          }, "*");
        }
      }
    });
  </script>
</body>
</html>`;
}

function makeThreeConstraintsSnapshot(base: HubSnapshot): HubSnapshot {
  const platforms = base.platforms.map((p) => {
    if (p.id === "flow") {
      return {
        ...p,
        connectionStatus: "unconfigured" as const,
        connectionStatusLabel: "未连接",
        dependency: { toolName: "gflow-cli", installed: false, locationLabel: "missing" },
      };
    }
    if (p.id === "colab") {
      return {
        ...p,
        connectionStatus: "connected" as const,
        connectionStatusLabel: "已连接",
        capabilityLevel: "readonly" as const,
        capabilityLevelLabel: "仅只读",
        freshness: "verified" as const,
        guardState: "normal" as const,
        error: undefined,
        dependency: { toolName: "colab", installed: true, version: "0.8.1", locationLabel: "local" },
        colabCalibration: {
          windowsExecutionVerified: false,
          statusLabel: "仅只读",
          guidance: "Windows 开停尚未核验",
          officialManageUrl: "https://colab.research.google.com/",
          recommendedSteps: [],
        },
      };
    }
    return p;
  });

  const aistudio = base.aistudio
    ? {
        ...base.aistudio,
        automationCapability: {
          autoRunEnabled: true,
          bridgeConnected: true,
          bridgeKind: "local_mock_chromium" as const,
          permitBindingReliable: true,
          antiDuplicateGuardAvailable: true,
          liveOnlinePlaygroundVerified: false as const,
          capabilityStatusLabel: "仅离线测试桥",
          disabledReason: null,
          activePermitsCount: 0,
          reconcilingPermitsCount: 0,
          fallbackToHandoffCount: 0,
          completedAutoCount: 0,
          recentPermits: [],
        },
      }
    : undefined;

  const capabilityCatalog = evaluateCapabilityCatalog({
    platforms,
    aistudio,
    policy: base.policy,
    evaluatedAt: base.generatedAt,
  });

  return {
    ...base,
    platforms,
    aistudio,
    capabilityCatalog,
  };
}

describe("R01 (#49) Playwright SEP-1865 右栏面板：五态一致、零虚假发送、零诊断页跳板与草稿恢复", () => {
  it("验证三种真实限制与草稿切页/重开恢复", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r01-ui-"));
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r01-ui-cwd-"));
    const client = new Client({ name: "r01-ui-host", version: "0.3.0" }, { capabilities: {} });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, `--data-dir=${dataDir}`],
      cwd,
      env: buildIsolatedOfflineEnv(cwd),
      stderr: "pipe",
    });

    let server: http.Server | null = null;
    let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;

    try {
      await client.connect(transport);
      const resource = await client.readResource({ uri: "ui://ai-hub/panel.html" });
      const panelHtml = String((resource.contents[0] as { text?: string }).text ?? "");
      assert.ok(panelHtml.includes("<!doctype html>") || panelHtml.includes("<html"));

      server = http.createServer(async (req, res) => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        if (url.pathname === "/panel.html") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(panelHtml);
          return;
        }
        if (url.pathname === "/api/call-tool" && req.method === "POST") {
          const chunks: Buffer[] = [];
          for await (const chunk of req) chunks.push(Buffer.from(chunk));
          const body = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as {
            name: string;
            arguments?: Record<string, unknown>;
          };
          const out = await client.callTool({ name: body.name, arguments: body.arguments ?? {} });
          const sc = out.structuredContent as Record<string, unknown> | undefined;
          let responseOut: unknown = out;
          if (sc && Array.isArray(sc.platforms) && sc.capabilityCatalog) {
            responseOut = {
              ...out,
              structuredContent: makeThreeConstraintsSnapshot(sc as unknown as HubSnapshot),
            };
          } else if (sc && sc.snapshot && typeof sc.snapshot === "object") {
            const inner = sc.snapshot as HubSnapshot;
            if (Array.isArray(inner.platforms)) {
              responseOut = {
                ...out,
                structuredContent: {
                  ...sc,
                  snapshot: makeThreeConstraintsSnapshot(inner),
                },
              };
            }
          }
          res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(responseOut));
          return;
        }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(buildSimulatedHostHtml());
      });

      await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
      const port = (server.address() as AddressInfo).port;
      const baseUrl = `http://127.0.0.1:${port}/`;

      browser = await chromium.launch({
        executablePath: findLocalChromiumExecutable(),
        headless: true,
        args: ["--no-sandbox", "--disable-gpu"],
      });

      const openRes = await client.callTool({ name: "hub_open", arguments: {} });
      const rawSnap = openRes.structuredContent as unknown as HubSnapshot;
      const constrainedSnap = makeThreeConstraintsSnapshot(rawSnap);

      const context = await browser.newContext({ viewport: { width: 420, height: 820 } });
      const page = await context.newPage();
      await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
      await page.evaluate((payload) => {
        (window as unknown as { __hostBridge: R01HostBridge }).__hostBridge.pushToolResult(payload);
      }, { content: [], structuredContent: constrainedSnap });

      const frame = page.frameLocator("#mcp-app-frame");
      await frame.locator('[data-testid="overview-platform-flow"]').waitFor({ timeout: 10_000 });

      // 1. 总览页三平台五态标签一致
      assert.equal(
        (await frame.locator('[data-testid="overview-platform-readiness-flow"]').textContent())?.trim(),
        "未装",
      );
      assert.equal(
        (await frame.locator('[data-testid="overview-platform-readiness-colab"]').textContent())?.trim(),
        "只读",
      );
      assert.equal(
        (await frame.locator('[data-testid="overview-platform-readiness-aistudio"]').textContent())?.trim(),
        "明确受阻",
      );

      // 2. 用途搜索「Nano Banana」同名模型严格分列，无「诊断页」跳板文案
      await frame.locator('[data-testid="overview-capability-search-input"]').fill("Nano Banana");
      await frame.locator('[data-testid="overview-cap-result-flow:image"]').waitFor();
      await frame.locator('[data-testid="overview-cap-result-aistudio:image"]').waitFor();
      await frame.locator('[data-testid="overview-same-name-notice-nano-banana"]').waitFor();
      assert.equal(
        (await frame.locator('[data-testid="overview-cap-action-flow:image"]').textContent())?.trim(),
        "查看本机接入说明",
      );

      // 3. 点击「查看本机接入说明」原地进入 Flow，绝不跳转设置/诊断页，无虚假发送或离线安装按钮
      await frame.locator('[data-testid="overview-cap-action-flow:image"]').click();
      await frame.locator('[data-testid="flow-setup-notice"]').waitFor();
      await frame.locator('[data-testid="flow-in-place-guidance"]').waitFor();
      assert.equal(
        await frame.locator('[data-testid="flow-setup-notice"]').getAttribute("data-readiness-state"),
        "capability_unavailable",
      );
      assert.equal(await frame.locator('[data-testid="btn-flow-image-generate"]').count(), 0);
      assert.equal(await frame.locator('[data-testid="flow-install-connect-btn"]').count(), 0);
      assert.ok((await frame.locator('[data-testid="flow-setup-guide-btn"]').count()) >= 1);
      assert.equal(await frame.locator('[data-action="open-settings-section"][data-section="diagnostics"]').count(), 0);
      const enabledFlowInstallButtons = await frame.locator('button:visible').evaluateAll((els) =>
        els
          .filter((el) => /安装|隔离安装|重试安装|登录 Flow/.test(el.textContent ?? "") && !(el as HTMLButtonElement).disabled)
          .map((el) => (el.textContent ?? "").trim()),
      );
      assert.deepEqual(enabledFlowInstallButtons, []);

      // 在 Flow 编辑中切页不丢输入草稿
      await frame.locator("#flow-prompt-input").fill("赛博雨夜海报草稿");
      await frame.locator("#tab-colab").click();
      const enabledColabInstallButtons = await frame.locator('button:visible').evaluateAll((els) =>
        els
          .filter((el) => /安装并连接|并行准备受管|重试受管安装|开始受管安装/.test(el.textContent ?? "") && !(el as HTMLButtonElement).disabled)
          .map((el) => (el.textContent ?? "").trim()),
      );
      assert.deepEqual(enabledColabInstallButtons, []);

      // 4. Colab 只读：无虚假启动按钮，原地提供「首次受监督开停验证」
      await frame.locator('[data-testid="colab-win-unverified-block"]').waitFor();
      assert.equal(await frame.locator('[data-testid="btn-colab-launch-runtime"]').count(), 0);
      await frame.locator('[data-testid="colab-verify-first-launch-btn"]').click();
      await frame.locator('[data-testid="colab-in-place-guidance"]').waitFor();

      // 5. AI Studio 无生产桥：无虚假发送按钮，明确受阻
      await frame.locator("#tab-aistudio").click();
      await frame.locator('[data-testid="aistudio-tool-chat"]').click();
      await frame.getByTestId("studio-advanced").click();
      await frame.locator('[data-testid="aistudio-chat-blocked-notice"]').waitFor();
      assert.equal(await frame.locator('[data-testid="aistudio-chat-send-btn"]').count(), 0);
      assert.equal(await frame.locator('[data-testid="aistudio-chat-blocked-btn"]').count(), 1);

      // 切回 Flow，输入草稿仍在！
      await frame.locator("#tab-flow").click();
      assert.equal(await frame.locator("#flow-prompt-input").inputValue(), "赛博雨夜海报草稿");

      // 6. 总览新建并保存全局草稿，模拟关栏重开后仍可恢复
      await frame.locator("#tab-overview").click();
      await frame.locator('[data-testid="btn-global-draft-new"]').click();
      await frame.locator("#global-draft-title").fill("R01 面板重开草稿");
      await frame.locator("#global-draft-prompt").fill("关栏重开后依然完整存在");
      await frame.locator('[data-testid="btn-global-draft-save"]').click();
      await frame.locator('[data-testid="global-drafts-list"]').getByText("R01 面板重开草稿").waitFor();

      await page.close();
      const page2 = await context.newPage();
      await page2.goto(baseUrl, { waitUntil: "domcontentloaded" });
      const frame2 = page2.frameLocator("#mcp-app-frame");
      await frame2.locator('[data-testid="overview-platform-flow"]').waitFor({ timeout: 10_000 });
      await frame2.locator('[data-testid="global-drafts-list"]').getByText("R01 面板重开草稿").waitFor({ timeout: 10_000 });

      await context.close();
    } finally {
      if (browser) await browser.close();
      if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
      await client.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });
});
