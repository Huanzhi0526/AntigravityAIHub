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
import { maskEmailToSafeAlias } from "../../src/adapters/colab/parser.js";
import { detectSensitivePatterns, type HubSnapshot } from "../../src/shared/index.js";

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

function buildSimulatedHostHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Stage 03 Colab Host</title>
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

function unwrapSnapshot(res: { structuredContent?: unknown }): HubSnapshot {
  const sc = res.structuredContent as Record<string, unknown> | undefined;
  if (sc && typeof sc === "object" && "snapshot" in sc && sc.snapshot) {
    return sc.snapshot as HubSnapshot;
  }
  return sc as unknown as HubSnapshot;
}

describe("0.4 Stage 03 (#82) Colab 右栏首屏验收：单一合并开机表单 <=600px、四宽度零溢出、试开释放保留原规格不连开与素材选择器上传", () => {
  it("320/375/420/860×600 首屏直接呈现单一开机表单、试开释放保留 T4 规格不连开第二台、Source Picker 选文件往返校验", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-s03-ui-"));
    const dataDir = path.join(tmpRoot, "data");
    const homeDir = path.join(tmpRoot, "home");
    const wsDir = path.join(tmpRoot, "workspace");
    const cliStatePath = path.join(tmpRoot, "cli-state.json");
    const fakeColabPath = path.join(tmpRoot, "fake-colab.mjs");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(wsDir, { recursive: true });
    fs.writeFileSync(path.join(wsDir, "dataset-mini.csv"), "id,val\n1,42\n", "utf8");

    fs.writeFileSync(
      cliStatePath,
      JSON.stringify({
        newCalls: 0,
        sessions: [{ sessionName: "ext-keep", endpoint: "m-s-ext-1", hardware: "CPU" }],
        remoteFiles: {},
      }),
      "utf8",
    );

    const stateJson = JSON.stringify(cliStatePath);
    fs.writeFileSync(
      fakeColabPath,
      `import fs from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
const sub = (args[0] || "").toLowerCase();
const st = JSON.parse(fs.readFileSync(${stateJson}, "utf8"));
const save = () => fs.writeFileSync(${stateJson}, JSON.stringify(st, null, 2), "utf8");
const getFlag = (f) => { const i = args.indexOf(f); return i >= 0 ? (args[i + 1] || "") : ""; };
if (sub === "version") { process.stdout.write("Version: 0.8.1\\n"); process.exit(0); }
if (sub === "whoami") { process.stdout.write("Auth provider: oauth2\\nEmail: ui.s03@example.invalid\\nExpires in: 3600s\\nScopes:\\n- https://www.googleapis.com/auth/colaboratory\\n"); process.exit(0); }
if (sub === "usage") { process.stdout.write("Current balance: 50.00 compute units\\nUsage rate: 0.00/hr\\nActive assignments: " + st.sessions.length + "\\n"); process.exit(0); }
if (sub === "sessions") {
  process.stdout.write(st.sessions.map((s) => \`[\${s.sessionName}] \${s.endpoint} | Hardware: \${s.hardware} | Shape: Standard | Variant: DEFAULT\`).join("\\n") + "\\n");
  process.exit(0);
}
if (sub === "new") {
  st.newCalls += 1;
  const s = getFlag("-s") || ("s-" + st.newCalls);
  const g = getFlag("--gpu");
  const hw = g ? g.toUpperCase() : "CPU";
  st.sessions.push({ sessionName: s, endpoint: "m-s-ui-" + st.newCalls, hardware: hw });
  save();
  process.stdout.write(\`Created \${s} (m-s-ui-\${st.newCalls})\\n\`);
  process.exit(0);
}
if (sub === "stop") {
  const s = getFlag("-s");
  st.sessions = st.sessions.filter((x) => x.sessionName !== s);
  save();
  process.stdout.write(\`Stopped \${s}\\n\`);
  process.exit(0);
}
if (sub === "upload" || sub === "push") {
  const nonFlags = [];
  for (let i = 1; i < args.length; i += 1) {
    if (args[i] === "-s") { i += 1; continue; }
    if (args[i].startsWith("-")) continue;
    nonFlags.push(args[i]);
  }
  st.remoteFiles[nonFlags[1]] = fs.readFileSync(nonFlags[0]).toString("base64");
  save();
  process.stdout.write("Uploaded\\n");
  process.exit(0);
}
if (sub === "download" || sub === "pull") {
  const nonFlags = [];
  for (let i = 1; i < args.length; i += 1) {
    if (args[i] === "-s") { i += 1; continue; }
    if (args[i].startsWith("-")) continue;
    nonFlags.push(args[i]);
  }
  fs.mkdirSync(path.dirname(nonFlags[1]), { recursive: true });
  fs.writeFileSync(nonFlags[1], Buffer.from(st.remoteFiles[nonFlags[0]], "base64"));
  process.stdout.write("Downloaded\\n");
  process.exit(0);
}
process.exit(2);
`,
      "utf8",
    );

    const client = new Client({ name: "s03-ui-host", version: "0.4.0" }, { capabilities: {} });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, `--data-dir=${dataDir}`],
      cwd: wsDir,
      env: {
        ...process.env,
        USERPROFILE: homeDir,
        HOME: homeDir,
        AI_HUB_COLAB_CLI_PATH: fakeColabPath,
        AI_HUB_COLAB_VERIFY_MODE: "controlled_fake_cli",
      },
      stderr: "pipe",
    });

    let httpServer: http.Server | null = null;
    let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;

    try {
      await client.connect(transport);
      const panelRes = await client.readResource({ uri: "ui://ai-hub/panel.html" });
      const panelHtml = String((panelRes.contents[0] as { text?: string }).text ?? "");

      const opened = await client.callTool({
        name: "hub_open",
        arguments: { projectAlias: "Stage03面板工作区", workspacePath: wsDir, tab: "colab", refresh: true },
      });
      const projectId = unwrapSnapshot(opened).activeProject!.projectId;

      // Grant policy for CPU & T4 so after trial verification T4 is ready to launch
      const pol = await client.callTool({
        name: "hub_policy",
        arguments: {
          action: "propose",
          projectId,
          reason: "授权 Stage 03 面板测试",
          changes: {
            accountAlias: maskEmailToSafeAlias("ui.s03@example.invalid", "oauth2"),
            allowedPlatforms: ["colab"],
            allowedActions: ["colab:inspect", "colab:run_script", "colab:provision_runtime"],
            addAllowedInputDirs: [{ path: wsDir, label: "Stage03UiWorkspace" }],
            colab: {
              cu: { accountCycleLimit: 20, projectLimit: 10, taskLimit: 5 },
              durationMinutes: { taskLimit: 180 },
              maxConcurrentRuntimes: 2,
              allowedHardware: ["cpu", "t4"],
            },
          },
        },
      });
      assert.equal(pol.isError, false);
      const pollForProp = unwrapSnapshot(
        await client.callTool({ name: "hub_app_poll", arguments: { refresh: false } }),
      );
      const prop = pollForProp.policy.pendingProposals[0]!;
      assert.ok(prop?.challengeToken, "app poll must expose pending policy proposal challengeToken");
      const confirmed = await client.callTool({
        name: "hub_app_confirm_policy",
        arguments: {
          projectId,
          proposalId: prop.proposalId,
          basePolicyVersion: prop.basePolicyVersion,
          decision: "approve",
          challengeToken: prop.challengeToken,
        },
      });

      const cancellations: Record<string, unknown>[] = [];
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
          if (body.name === "hub_app_colab_verify" && body.arguments.action === "cancel") {
            cancellations.push(body.arguments);
          }
          const out = await client.callTool({ name: body.name, arguments: body.arguments ?? {} });
          res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(out));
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
      }, confirmed);
      await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "load" });
      const frame = page.frameLocator("#mcp-app-frame");
      await frame.locator("#tab-colab").click();
      await frame.getByTestId("colab-daily-runtime-card").waitFor({ state: "visible" });

      // 1. Single unified launch form (NO duplicate standalone launch form!)
      assert.equal(await frame.getByTestId("colab-daily-runtime-card").count(), 1);
      assert.equal(await frame.getByTestId("colab-standalone-launch-form").count(), 0);
      assert.equal(
        (await frame.getByTestId("colab-daily-readiness-badge").innerText()).trim(),
        "可查余额（只读）",
      );

      // 2. Verify <= 600px first-screen budget & zero horizontal overflow across 320 / 375 / 420 / 860px
      for (const width of [320, 375, 420, 860]) {
        await page.setViewportSize({ width, height: 600 });
        const metrics = await frame.locator("html").evaluate((docEl) => {
          const viewEl = docEl.querySelector(".view") as HTMLElement | null;
          if (viewEl) viewEl.scrollTop = 0;
          const hw = docEl.querySelector("#colab-daily-hardware")?.getBoundingClientRect();
          const dur = docEl.querySelector("#colab-daily-duration")?.getBoundingClientRect();
          const est = docEl.querySelector('[data-testid="colab-daily-est-cu"]')?.getBoundingClientRect();
          const verifyBtn = docEl.querySelector('[data-testid="colab-verify-first-launch-btn"]')?.getBoundingClientRect();
          return {
            overflowX: docEl.scrollWidth - docEl.clientWidth,
            hwBottom: hw?.bottom ?? 999,
            durBottom: dur?.bottom ?? 999,
            estBottom: est?.bottom ?? 999,
            verifyBtnBottom: verifyBtn?.bottom ?? 999,
          };
        });
        assert.ok(metrics.overflowX <= 1, `Colab horizontal overflow at ${width}px: ${metrics.overflowX}`);
        assert.ok(
          metrics.hwBottom <= 600 &&
            metrics.durBottom <= 600 &&
            metrics.estBottom <= 600 &&
            metrics.verifyBtnBottom <= 600,
          `Colab core launch controls exceeded 600px first screen at ${width}px: ${JSON.stringify(metrics)}`,
        );
      }

      await page.setViewportSize({ width: 375, height: 820 });

      // 3. User selects T4 + High-Mem + 60 min preset BEFORE running trial verification (User Story 17)
      await frame.getByTestId("select-colab-daily-hardware").selectOption("t4");
      await frame.getByTestId("select-colab-daily-memory").selectOption("high_mem");
      await frame.getByTestId("btn-colab-duration-preset-60").click();
      assert.equal(await frame.locator("#colab-daily-duration").inputValue(), "60");

      const hardware = frame.getByTestId("select-colab-daily-hardware");
      assert.ok(await hardware.locator('option[value="v100"]').isDisabled());
      await hardware.evaluate((select: HTMLSelectElement) => {
        select.value = "v100";
        select.dispatchEvent(new Event("change", { bubbles: true }));
      });
      assert.equal(await hardware.inputValue(), "t4");

      // Narrow desktop: cancel is visible without scrolling past the approval checkbox.
      await page.setViewportSize({ width: 320, height: 600 });
      await frame.getByTestId("colab-verify-first-launch-btn").click();
      const cancel = frame.getByTestId("btn-colab-verify-cancel");
      await cancel.waitFor({ state: "visible" });
      const rect = await cancel.boundingBox();
      assert.ok(rect && rect.y >= 0 && rect.y + rect.height <= 600, JSON.stringify(rect));
      assert.ok(await frame.getByTestId("btn-colab-verify-approve").isDisabled());
      await cancel.click();
      await frame.getByTestId("colab-verify-disclosure").waitFor({ state: "detached", timeout: 10000 });
      assert.match(await frame.getByTestId("colab-verify-feedback").innerText(), /已取消/);
      assert.equal(cancellations.length, 1);
      assert.equal(cancellations[0]?.projectId, projectId);
      assert.ok(cancellations[0]?.sessionId);
      assert.equal(JSON.parse(fs.readFileSync(cliStatePath, "utf8")).newCalls, 0);
      assert.equal(await frame.locator("#colab-daily-duration").inputValue(), "60");
      await page.setViewportSize({ width: 375, height: 820 });

      // Create a fresh proposal using only the controlled fake CLI.
      await frame.getByTestId("colab-verify-first-launch-btn").click();
      await frame.getByTestId("colab-verify-disclosure").waitFor({ state: "visible" });
      await frame.getByTestId("ack-colab-verify-once").check();
      await frame.getByTestId("btn-colab-verify-approve").click();
      await frame.getByTestId("colab-verify-evidence-card").waitFor({ state: "visible" });

      // User Story 17: Trial release MUST preserve user's selected T4 + high_mem + 60 min spec AND NOT auto-boot a 2nd VM!
      const stAfterTrial = JSON.parse(fs.readFileSync(cliStatePath, "utf8")) as { newCalls: number };
      assert.equal(stAfterTrial.newCalls, 1, "Must NOT auto-boot daily VM after trial release");
      assert.equal(await frame.locator("#colab-daily-hardware").inputValue(), "t4");
      assert.equal(await frame.locator("#colab-daily-memory").inputValue(), "high_mem");
      assert.equal(await frame.locator("#colab-daily-duration").inputValue(), "60");
      assert.equal((await frame.getByTestId("colab-daily-readiness-badge").innerText()).trim(), "可开机");
      assert.equal(await frame.getByTestId("btn-colab-daily-launch").isDisabled(), false);

      // 4. User explicitly clicks "启动日常实例" -> boots T4 VM -> picks file via Source Picker -> roundtrip SHA-256 verified!
      await frame.getByTestId("btn-colab-daily-launch").click();
      await frame.locator('[data-testid^="colab-daily-runtime-item-"][data-status="active"]').waitFor({ state: "visible" });

      await frame.locator("#btn-source-picker-colab_upload").click();
      await frame.getByTestId("source-picker-dialog").waitFor({ state: "visible" });
      await frame.locator('[data-testid^="source-picker-toggle-btn-"]').first().click();
      await frame.locator("#btn-close-source-picker").click();

      assert.ok((await frame.locator("#colab-r10-local-file").inputValue()).includes("dataset-mini.csv"));
      assert.equal(await frame.locator("#colab-r10-remote-path").inputValue(), "/content/dataset-mini.csv");

      await frame.getByTestId("btn-colab-r10-roundtrip").click();
      await frame
        .locator('[data-testid^="colab-r10-record-"][data-status="verified"]')
        .first()
        .waitFor({ state: "visible" });

      const visibleText = await frame.locator("#panel-colab").innerText();
      assert.equal(visibleText.includes("NOT_RUN"), false);
      assert.equal(visibleText.includes("windowsExecutionVerified"), false);
      assert.equal(detectSensitivePatterns(visibleText).length, 0);

      await context.close();
    } finally {
      if (browser) await browser.close().catch(() => undefined);
      if (httpServer) await new Promise<void>((resolve) => httpServer!.close(() => resolve()));
      await client.close().catch(() => undefined);
      await transport.close().catch(() => undefined);
      await fs.promises.rm(tmpRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 });
    }
  });
});
