import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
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
import { detectSensitivePatterns } from "../../src/shared/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const serverEntryPath = path.join(repoRoot, "build", "plugin", "bin", "ai-hub-server.mjs");
const helpSamplePath = path.join(repoRoot, "tests", "fixtures", "gflow-0.124.0-help-sample.json");

const VALID_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAADklEQVR4nGP4z8DAwMAAAzAB/V7+6VAAAAAASUVORK5CYII=";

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

function buildSimulatedHostHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Stage 04 Flow Host</title>
  <style>
    html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; }
    #mcp-app-frame { width: 100%; height: 100%; border: 0; display: block; }
  </style>
</head>
<body>
  <iframe id="mcp-app-frame" src="/panel.html"></iframe>
  <script>
    window.__hostBridge = { pendingInitialResult: null };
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
            hostCapabilities: { serverTools: {}, openLinks: {}, message: {} },
            hostContext: { theme: "light", safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 0 } }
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

describe("0.4 Stage 04 (#82) Flow 右栏编辑器优先验收：四宽度 <=600px 首屏先写提示词、一键安装登录回原草稿不自动提交与全模式素材选择器", () => {
  it("320/375/420/860×600 首屏直接呈现编辑器（先于限额表与契约卡）、图片/视频首尾帧/改图挂载 Source Picker、一键安装登录后回到原草稿", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-s04-ui-"));
    const dataDir = path.join(tmpRoot, "data");
    const homeDir = path.join(tmpRoot, "home");
    const wsDir = path.join(tmpRoot, "workspace");
    const fakeUvPath = path.join(tmpRoot, "fake-uv.mjs");
    const gflowStatePath = path.join(tmpRoot, "gflow-ui-state.json");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(wsDir, { recursive: true });
    fs.writeFileSync(path.join(wsDir, "hero-start.png"), Buffer.from(VALID_PNG_BASE64, "base64"));
    fs.writeFileSync(path.join(wsDir, "hero-end.png"), Buffer.from(VALID_PNG_BASE64, "base64"));

    fs.writeFileSync(
      gflowStatePath,
      JSON.stringify({ loggedIn: false, genCalls: 0 }),
      "utf8",
    );

    const isWin = process.platform === "win32";
    const trampolineExe = path.join(tmpRoot, isWin ? "gflow-ui-tramp.exe" : "gflow-ui-tramp");
    if (isWin) {
      const cscCandidates = [
        path.join(process.env.WINDIR || "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
        path.join(process.env.WINDIR || "C:\\Windows", "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe"),
      ];
      const csc = cscCandidates.find((p) => fs.existsSync(p))!;
      const csFile = path.join(tmpRoot, "UiTramp.cs");
      fs.writeFileSync(
        csFile,
        `using System;
using System.Diagnostics;
using System.IO;
class Program {
  static int Main(string[] args) {
    string dir = AppDomain.CurrentDomain.BaseDirectory;
    string script = Path.Combine(dir, "gflow-impl.mjs");
    ProcessStartInfo psi = new ProcessStartInfo(${JSON.stringify(process.execPath)});
    psi.UseShellExecute = false;
    psi.RedirectStandardOutput = true;
    psi.RedirectStandardError = true;
    string q = "\\"" + script.Replace("\\"", "\\\\\\"") + "\\"";
    for (int i = 0; i < args.Length; i++) q += " \\"" + args[i].Replace("\\"", "\\\\\\"") + "\\"";
    psi.Arguments = q;
    using (Process p = Process.Start(psi)) {
      string so = p.StandardOutput.ReadToEnd();
      string se = p.StandardError.ReadToEnd();
      p.WaitForExit();
      Console.Out.Write(so);
      Console.Error.Write(se);
      return p.ExitCode;
    }
  }
}`,
        "utf8",
      );
      execFileSync(csc, ["/nologo", `/out:${trampolineExe}`, csFile], { windowsHide: true });
    } else {
      fs.writeFileSync(
        trampolineExe,
        `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/gflow-impl.mjs" "$@"\n`,
        { mode: 0o755 },
      );
    }

    const gflowImpl = [
      'import fs from "node:fs";',
      `const ST = ${JSON.stringify(gflowStatePath)};`,
      `const HELP = ${JSON.stringify(helpSamplePath)};`,
      "const args = process.argv.slice(2);",
      "const st = JSON.parse(fs.readFileSync(ST, 'utf8'));",
      "if (args.includes('--version')) { process.stdout.write('gflow 0.124.0\\n'); process.exit(0); }",
      "if (args[0] === '--help' && args[1] === '--json') {",
      "  const sample = JSON.parse(fs.readFileSync(HELP, 'utf8'));",
      "  process.stdout.write(JSON.stringify(sample.rootHelpJson || sample));",
      "  process.exit(0);",
      "}",
      "if (args.includes('--help')) { process.stdout.write('Usage: gflow\\n'); process.exit(0); }",
      "if (args[0] === 'auth' && args[1] === 'login') { st.loggedIn = true; fs.writeFileSync(ST, JSON.stringify(st)); process.stdout.write('ok\\n'); process.exit(0); }",
      "if (args[0] === 'auth' && args[1] === 'status') {",
      "  if (!st.loggedIn) { process.stderr.write('Not authenticated\\n'); process.exit(1); }",
      "  process.stdout.write('Authenticated as ui.flow04@example.invalid\\n'); process.exit(0);",
      "}",
      "if (args[0] === 'credits' && args[1] === 'user') { process.stdout.write(JSON.stringify({ credits: 380 })); process.exit(0); }",
      "if (args[0] === 'image' || args[0] === 'video') { st.genCalls += 1; fs.writeFileSync(ST, JSON.stringify(st)); }",
      "process.exit(0);",
    ].join("\n");

    fs.writeFileSync(
      fakeUvPath,
      `import fs from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
if (args[0] === "--version") { process.stdout.write("uv 0.12.23\\n"); process.exit(0); }
if (args[0] === "venv") {
  const binDir = path.join(args[1], ${isWin ? '"Scripts"' : '"bin"'});
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, ${isWin ? '"python.exe"' : '"python"'}), "stub");
  process.exit(0);
}
if (args[0] === "pip") {
  const binDir = path.dirname(args[args.indexOf("--python") + 1]);
  fs.writeFileSync(path.join(binDir, "gflow-impl.mjs"), ${JSON.stringify(gflowImpl)}, "utf8");
  const dest = path.join(binDir, ${isWin ? '"gflow.exe"' : '"gflow"'});
  fs.copyFileSync(${JSON.stringify(trampolineExe)}, dest);
  ${isWin ? "" : "fs.chmodSync(dest, 0o755);"}
  process.exit(0);
}
process.exit(1);
`,
      "utf8",
    );

    const wheelBytes = Buffer.from("flow-ui-wheel-0.124.0");
    const wheelSha = createHash("sha256").update(wheelBytes).digest("hex");
    const wheelServer = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/octet-stream" });
      res.end(wheelBytes);
    });
    await new Promise<void>((resolve) => wheelServer.listen(0, "127.0.0.1", resolve));
    const wheelPort = (wheelServer.address() as AddressInfo).port;

    const cleanEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (!v) continue;
      const up = k.toUpperCase();
      if (up === "PATH" || up === "USERPROFILE" || up === "HOME" || up === "APPDATA" || up === "LOCALAPPDATA" || up.startsWith("AI_HUB_FLOW_") || up.startsWith("AI_HUB_GFLOW_")) {
        continue;
      }
      cleanEnv[k] = v;
    }
    cleanEnv.PATH = path.dirname(process.execPath);
    cleanEnv.USERPROFILE = homeDir;
    cleanEnv.HOME = homeDir;
    cleanEnv.APPDATA = homeDir;
    cleanEnv.LOCALAPPDATA = homeDir;
    cleanEnv.AI_HUB_UV_EXECUTABLE_PATH = fakeUvPath;
    cleanEnv.AI_HUB_FLOW_INSTALLER_WHEEL_URL = `http://127.0.0.1:${wheelPort}/gflow.whl`;
    cleanEnv.AI_HUB_FLOW_INSTALLER_LOOPBACK_SHA256 = wheelSha;

    const client = new Client({ name: "s04-ui-host", version: "0.4.0" }, { capabilities: {} });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, `--data-dir=${dataDir}`],
      cwd: wsDir,
      env: cleanEnv,
      stderr: "pipe",
    });

    let httpServer: http.Server | null = null;
    let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;

    try {
      await client.connect(transport);
      const panelRes = await client.readResource({ uri: "ui://ai-hub/panel.html" });
      const panelHtml = String((panelRes.contents[0] as { text?: string }).text ?? "");
      const initialOpen = await client.callTool({
        name: "hub_open",
        arguments: { projectAlias: "Stage04UI空间", workspacePath: wsDir, tab: "flow", refresh: true },
      });

      const hostHtml = buildSimulatedHostHtml();
      httpServer = http.createServer(async (req, res) => {
        if (req.url === "/panel.html") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(panelHtml);
          return;
        }
        if (req.method === "POST" && req.url === "/api/call-tool") {
          const chunks: Buffer[] = [];
          for await (const c of req) chunks.push(Buffer.from(c));
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            name: string;
            arguments: Record<string, unknown>;
          };
          try {
            const out = await client.callTool({ name: body.name, arguments: body.arguments ?? {} });
            if (!res.writableEnded) {
              res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
              res.end(JSON.stringify(out));
            }
          } catch (err) {
            if (!res.writableEnded) {
              res.writeHead(503, { "content-type": "application/json; charset=utf-8" });
              res.end(JSON.stringify({ isError: true, content: [{ type: "text", text: String(err) }] }));
            }
          }
          return;
        }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(hostHtml);
      });
      await new Promise<void>((resolve) => httpServer!.listen(0, "127.0.0.1", resolve));
      const port = (httpServer.address() as AddressInfo).port;

      browser = await chromium.launch({
        executablePath: findLocalChromiumExecutable(),
        headless: true,
        args: ["--no-sandbox", "--disable-gpu"],
      });

      const context = await browser.newContext({ viewport: { width: 375, height: 600 } });
      const page = await context.newPage();
      await page.addInitScript((initPayload) => {
        window.addEventListener("DOMContentLoaded", () => {
          const w = window as unknown as { __hostBridge?: { pendingInitialResult: unknown } };
          if (w.__hostBridge) w.__hostBridge.pendingInitialResult = initPayload;
        });
      }, initialOpen);
      await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "load" });
      const frame = page.frameLocator("#mcp-app-frame");
      await frame.locator("#tab-flow").click();
      await frame.locator("#flow-prompt-input").waitFor({ state: "visible" });

      // 1. Verify Editor-First <= 600px first-screen budget & zero horizontal overflow across 320 / 375 / 420 / 860px
      for (const width of [320, 375, 420, 860]) {
        await page.setViewportSize({ width, height: 600 });
        const check = await frame.locator("html").evaluate((docEl) => {
          const viewEl = docEl.querySelector(".view") as HTMLElement | null;
          if (viewEl) viewEl.scrollTop = 0;
          const promptRect = docEl.querySelector("#flow-prompt-input")?.getBoundingClientRect();
          const modelRect = docEl.querySelector("#flow-image-model")?.getBoundingClientRect();
          const installBtnRect = docEl.querySelector('[data-testid="flow-install-connect-btn"]')?.getBoundingClientRect();
          const quotaRect = docEl.querySelector('[data-testid="flow-image-quota-card"]')?.getBoundingClientRect();
          const contractRect = docEl.querySelector('[data-testid="flow-command-contract-card"]')?.getBoundingClientRect();
          return {
            overflowX: docEl.scrollWidth - docEl.clientWidth,
            promptBottom: promptRect?.bottom ?? 999,
            modelBottom: modelRect?.bottom ?? 999,
            installBtnBottom: installBtnRect?.bottom ?? 999,
            composerAboveQuota: (promptRect?.top ?? 999) < (quotaRect?.top ?? 0),
            composerAboveContract: (promptRect?.top ?? 999) < (contractRect?.top ?? 0),
          };
        });
        assert.ok(check.overflowX <= 1, `Flow horizontal overflow at ${width}px: ${check.overflowX}`);
        assert.ok(
          check.promptBottom <= 600 && check.modelBottom <= 600 && check.installBtnBottom <= 600,
          `Flow composer & next-step exceeded 600px first screen at ${width}px: ${JSON.stringify(check)}`,
        );
        assert.equal(check.composerAboveQuota, true, "Editor must render ABOVE per-model quota long-table");
        assert.equal(check.composerAboveContract, true, "Editor must render ABOVE command contract card");
      }

      // 2. Write prompt & pick reference image BEFORE connecting Flow!
      await page.setViewportSize({ width: 375, height: 820 });
      await frame.locator("#flow-prompt-input").fill("未连接先写：雨后霓虹玻璃花房");
      await frame.locator("#btn-source-picker-flow_image_refs").click();
      await frame.getByTestId("source-picker-dialog").waitFor({ state: "visible" });
      await frame.locator("#source-picker-file-input").setInputFiles(path.join(wsDir, "hero-start.png"));
      await frame.getByTestId("source-chip-list-flow_image_refs").waitFor({ state: "visible" });
      await frame.locator("#btn-close-source-picker").click();

      // 3. Verify Video mode first-screen & Source Picker unique IDs on first_last_frame + Edit mode Source Picker
      await frame.locator('.segment-btn[data-flow-mode="video"]').click();
      await frame.getByTestId("flow-video-input-mode").selectOption("first_last_frame");
      assert.equal(await frame.locator("#btn-source-picker-flow_video_start").count(), 1);
      assert.equal(await frame.locator("#btn-source-picker-flow_video_end").count(), 1);
      assert.equal(await frame.locator("#btn-source-picker-flow_video_start-multi").count(), 1);

      await frame.locator('.segment-btn[data-flow-mode="edit"]').click();
      await frame.locator("#btn-source-picker-flow_edit_refs").waitFor({ state: "visible" });

      await frame.locator('.segment-btn[data-flow-mode="image"]').click();
      assert.equal(await frame.locator("#flow-prompt-input").inputValue(), "未连接先写：雨后霓虹玻璃花房");

      // 4. One-click install & dedicated login -> auto-returns to preserved prompt & reference chip with 0 auto-generation!
      await frame.getByTestId("flow-install-connect-btn").click();
      await frame.getByTestId("flow-setup-install-btn").waitFor({ state: "visible" });
      await frame.getByTestId("flow-setup-install-btn").click();
      await frame.getByTestId("flow-setup-login-btn").waitFor({ state: "visible" });
      await frame.getByTestId("flow-setup-login-btn").click();
      await frame.getByTestId("flow-setup-balance").waitFor({ state: "visible" });

      assert.equal(await frame.locator("#flow-prompt-input").inputValue(), "未连接先写：雨后霓虹玻璃花房");
      await frame.getByTestId("source-chip-list-flow_image_refs").waitFor({ state: "visible" });
      await frame.getByTestId("btn-flow-image-generate").waitFor({ state: "visible" });

      const finalSt = JSON.parse(fs.readFileSync(gflowStatePath, "utf8")) as { genCalls: number };
      assert.equal(finalSt.genCalls, 0, "Install & login MUST NOT auto-trigger generation");

      const visibleFlowText = await frame.locator("#panel-flow").innerText();
      assert.equal(visibleFlowText.includes("NOT_RUN"), false);
      assert.equal(detectSensitivePatterns(visibleFlowText).length, 0);

      await context.close();
    } finally {
      if (browser) await browser.close().catch(() => undefined);
      if (httpServer) {
        httpServer.closeAllConnections?.();
        await new Promise<void>((resolve) => httpServer!.close(() => resolve()));
      }
      await new Promise((r) => setTimeout(r, 80));
      await client.close().catch(() => undefined);
      await transport.close().catch(() => undefined);
      await new Promise<void>((resolve) => wheelServer.close(() => resolve()));
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 });
    }
  });
});
