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
import { encodeValidPng } from "../../src/adapters/index.js";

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
  throw new Error("未在本机找到 Chrome 或 Edge 可执行文件。");
}

const FAKE_UI_V15_CLI = `import crypto from "node:crypto";
import fs from "node:fs";
const argv = process.argv.slice(2);
const getFlag = (f) => { const i = argv.indexOf(f); return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null; };
const box = (t, p) => { const h = Buffer.alloc(8); h.writeUInt32BE(8 + p.length, 0); h.write(t, 4, 4, "ascii"); return Buffer.concat([h, p]); };
const makeMp4 = () => {
  const ftyp = box("ftyp", Buffer.concat([Buffer.from("isom", "ascii"), Buffer.from([0,0,2,0]), Buffer.from("isommp42", "ascii")]));
  const mvhd = Buffer.alloc(100); mvhd.writeUInt32BE(1000, 12); mvhd.writeUInt32BE(5000, 16);
  return Buffer.concat([ftyp, box("moov", box("mvhd", mvhd)), box("mdat", Buffer.alloc(256, 0x5a))]);
};
const cmd = argv[0] + " " + argv[1];
const model = getFlag("--model") || "omni-1.2-flash";
const durNum = Number.parseInt(getFlag("--duration") || "5s", 10) || 5;
const res = getFlag("--resolution") || "720p";
const aspect = getFlag("--aspect") || "16:9";
const mode = getFlag("--input-mode") || "text_to_video";
const pool = getFlag("--pool") || "daily_flow_credits";
const specKey = model + "|" + durNum + "s|" + res + "|" + aspect + "|" + mode;
if (cmd === "video quote") {
  process.stdout.write(JSON.stringify({
    provider: "flow",
    media_type: "video",
    quote_scope: "video",
    video_quote_verified: true,
    model, duration_seconds: durNum, resolution: res, aspect_ratio: aspect, input_mode: mode,
    spec_key: specKey, credit_pool: pool, credit_pool_verified: true,
    credits_per_item: res === "1080p" ? 16 : 10, available_credits: 200,
  }));
  process.exit(0);
}
if (cmd === "video t2v" || cmd === "video i2v") {
  const outPath = getFlag("--output");
  const mp4 = makeMp4();
  fs.writeFileSync(outPath, mp4);
  const sha = crypto.createHash("sha256").update(mp4).digest("hex");
  process.stdout.write(JSON.stringify({
    provider: "flow", state: "ready", remote_id: "ui_v15_rm_1", remote_artifact_ref: "ui_v15_rm_1#mp4",
    actual_credits: res === "1080p" ? 16 : 10, credit_pool: pool,
    expected_size_bytes: mp4.byteLength, expected_sha256: sha,
  }));
  process.exit(0);
}
process.stderr.write("unexpected: " + cmd);
process.exit(1);
`;

function buildHostHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8" /><style>html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;}iframe{border:0;width:100%;height:100%;display:block;}</style></head>
<body>
<iframe id="panel-frame" sandbox="allow-scripts"></iframe>
<script>
  window.__hostBridge = { toolCalls: [], pendingInitialResult: null };
  const frame = document.getElementById("panel-frame");
  window.__mountPanel = (html, initialResult) => {
    window.__hostBridge.pendingInitialResult = initialResult || null;
    frame.srcdoc = html;
  };
  window.addEventListener("message", async (event) => {
    const msg = event.data;
    if (!msg || msg.jsonrpc !== "2.0") return;
    if (msg.method === "ui/initialize") {
      frame.contentWindow.postMessage({
        jsonrpc: "2.0", id: msg.id,
        result: {
          protocolVersion: msg.params?.protocolVersion || "2026-01-26",
          hostInfo: { name: "AntigravityHostSim", version: "2.43.1" },
          hostCapabilities: { serverTools: {}, openLinks: {} },
          hostContext: { theme: "light", platform: "web", displayMode: "inline", locale: "zh-CN" }
        }
      }, "*");
      return;
    }
    if (msg.method === "ui/notifications/initialized") {
      if (window.__hostBridge.pendingInitialResult) {
        const init = window.__hostBridge.pendingInitialResult;
        window.__hostBridge.pendingInitialResult = null;
        frame.contentWindow.postMessage({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: init }, "*");
      }
      return;
    }
    if (msg.method === "tools/call") {
      window.__hostBridge.toolCalls.push({ name: msg.params?.name || "", args: msg.params?.arguments || {} });
      try {
        const result = await window.__mcpCallTool(msg.params.name, msg.params.arguments || {});
        if (frame.contentWindow) frame.contentWindow.postMessage({ jsonrpc: "2.0", id: msg.id, result }, "*");
      } catch (err) {
        if (frame.contentWindow) frame.contentWindow.postMessage({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: String(err) } }, "*");
      }
      return;
    }
    if (msg.method === "ping") {
      frame.contentWindow.postMessage({ jsonrpc: "2.0", id: msg.id, result: {} }, "*");
    }
  });
</script>
</body></html>`;
}

describe("V15 (#35) Real Chromium UI Bridge: Flow Video Spec-Bound Estimate, 4 Input Modes, Generate, Reopen & Responsive Zero Overflow", () => {
  it("supports 4 input modes, shows inline incompatibility hints, estimates via hub_plan, submits via hub_app_submit_manual, persists across reopen, and passes 320/375/860px", async () => {
    const browserExecutable = findLocalChromiumExecutable();
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-v15-ui-"));
    const dataDir = path.join(tempRoot, "data");
    const authDir = path.join(tempRoot, "authorized");
    const fakeBin = path.join(tempRoot, "bin");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(authDir, { recursive: true });
    fs.mkdirSync(fakeBin, { recursive: true });

    const startImg = path.join(authDir, "start.png");
    const endImg = path.join(authDir, "end.png");
    fs.writeFileSync(startImg, encodeValidPng(24, 24, 42));
    fs.writeFileSync(endImg, encodeValidPng(24, 24, 99));

    const cliScript = path.join(tempRoot, "fake-ui-v15-cli.mjs");
    fs.writeFileSync(cliScript, FAKE_UI_V15_CLI, "utf-8");

    const cleanEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v === undefined) continue;
      const u = k.toUpperCase();
      if (u.startsWith("AI_HUB_") || u.startsWith("COLAB_") || u.startsWith("GFLOW_") || u.startsWith("GEMINI_") || u.startsWith("GOOGLE_")) continue;
      cleanEnv[k] = v;
    }
    cleanEnv.AI_HUB_DATA_DIR = dataDir;
    cleanEnv.AI_HUB_FLOW_LEGACY_COMPAT_MODE = "legacy_0_2";
    cleanEnv.AI_HUB_FLOW_VIDEO_CLI_SCRIPT = cliScript;
    cleanEnv.AI_HUB_FLOW_VIDEO_POLL_INTERVAL_MS = "15";
    cleanEnv.AI_HUB_FLOW_VIDEO_MAX_POLLS = "2";
    cleanEnv.AI_HUB_FLOW_DISABLE_PATH_LOOKUP = "1";
    cleanEnv.AI_HUB_COLAB_DISABLE_PATH_LOOKUP = "1";
    cleanEnv.USERPROFILE = dataDir;
    cleanEnv.HOME = dataDir;
    cleanEnv.PATH = fakeBin;

    const transport = new StdioClientTransport({ command: process.execPath, args: [serverEntryPath], env: cleanEnv });
    const mcpClient = new Client({ name: "v15-ui-test", version: "0.2.0" });
    await mcpClient.connect(transport);

    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(buildHostHtml());
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    const browser = await chromium.launch({ executablePath: browserExecutable, headless: true });

    try {
      const resources = await mcpClient.listResources();
      const panelRes = resources.resources.find((r) => r.mimeType === RESOURCE_MIME_TYPE);
      assert.ok(panelRes);
      const resContent = await mcpClient.readResource({ uri: panelRes.uri });
      const panelHtml = (resContent.contents[0] as { text: string }).text;

      const openRes = await mcpClient.callTool({ name: "hub_open", arguments: { projectAlias: "V15 UI 项目", workspacePath: tempRoot, sessionId: "sess-v15-ui" } });
      const projectId = (openRes.structuredContent as { activeProject: { projectId: string } }).activeProject.projectId;

      const propRes = await mcpClient.callTool({
        name: "hub_policy",
        arguments: {
          projectId,
          action: "propose",
          changes: {
            accountAlias: "v15_ui_user",
            allowedPlatforms: ["flow"],
            allowedActions: ["flow:generate_video", "flow:generate_image"],
            addAllowedInputDirs: [{ path: authDir, label: "UI 授权素材" }],
            flow: {
              flowCredits: { accountCycleLimit: 200, projectLimit: 200, taskLimit: 100, safetyMargin: 0 },
              videoCount: { accountCycleLimit: 20, projectLimit: 20, taskLimit: 10 },
              allowedCreditPools: ["daily_flow_credits", "monthly_flow_credits"],
            },
          },
        },
      });
      const prop = (propRes.structuredContent as { result: { proposal: { proposalId: string; basePolicyVersion: number } } }).result.proposal;
      const pollRes = await mcpClient.callTool({ name: "hub_app_poll", arguments: { sessionId: "sess-v15-ui", refresh: true } });
      const token = (pollRes.structuredContent as { snapshot: { policy: { pendingProposals: Array<{ proposalId: string; challengeToken: string }> } } }).snapshot.policy.pendingProposals.find((p) => p.proposalId === prop.proposalId)!.challengeToken;
      await mcpClient.callTool({
        name: "hub_app_confirm_policy",
        arguments: { projectId, sessionId: "sess-v15-ui", proposalId: prop.proposalId, basePolicyVersion: prop.basePolicyVersion, decision: "approve", challengeToken: token },
      });

      const refreshedOpen = await mcpClient.callTool({ name: "hub_open", arguments: { projectId, tab: "flow" } });

      const page = await browser.newPage({ viewport: { width: 375, height: 800 } });
      await page.exposeFunction("__mcpCallTool", async (name: string, args: Record<string, unknown>) => {
        return mcpClient.callTool({ name, arguments: args });
      });
      await page.goto(`http://127.0.0.1:${port}/`);
      await page.evaluate(({ html, init }) => {
        (window as unknown as { __mountPanel: (h: string, i: unknown) => void }).__mountPanel(html, init);
      }, { html: panelHtml, init: refreshedOpen });

      const frame = page.frameLocator("#panel-frame");
      await frame.locator("#tab-flow").waitFor({ state: "visible", timeout: 10000 });
      await frame.locator("#tab-flow").click();
      await frame.locator('[data-action="flow-set-mode"][data-flow-mode="video"]').click();
      await frame.getByTestId("flow-video-list").waitFor({ state: "visible" });

      const values = (id: string) => frame.getByTestId(id).locator("option:enabled")
        .evaluateAll(nodes => nodes.map(node => (node as HTMLOptionElement).value));
      for (const prefix of ["flow-video", "flow-t2v"]) {
        assert.deepEqual(await values(prefix + "-model"), ["omni-1.2-flash", "omni-1.2", "veo-lite", "veo-lite-lp"]);
        assert.deepEqual(await values(prefix + "-resolution"), ["360p", "720p"]);
      }
      await frame.getByTestId("flow-video-model").selectOption("veo-lite");
      assert.equal(await frame.getByTestId("flow-t2v-model").inputValue(), "veo-lite");
      assert.deepEqual(await values("flow-video-duration"), ["5s", "8s"]);
      await frame.getByTestId("flow-t2v-resolution").selectOption("360p");
      assert.equal(await frame.getByTestId("flow-video-resolution").inputValue(), "360p");
      await frame.getByTestId("flow-video-input-mode").selectOption("reference_assets");
      assert.deepEqual(await values("flow-video-model"), ["omni-1.2-flash", "omni-1.2"]);
      assert.ok(await frame.getByTestId("btn-flow-video-estimate").isDisabled());
      await frame.getByTestId("flow-video-model").selectOption("omni-1.2");
      assert.equal((await values("flow-video-duration")).length, 13);
      await frame.getByTestId("flow-video-resolution").selectOption("720p");
      await frame.getByTestId("flow-video-input-mode").selectOption("first_last_frame");
      await frame.getByTestId("flow-video-start-frame").fill(startImg);
      const compatFlf = await frame.getByTestId("flow-video-compat-hint").textContent();
      assert.ok(compatFlf?.includes("尾帧"));

      // Complete both frames + credit upper bound -> hint disappears
      await frame.getByTestId("flow-video-end-frame").fill(endImg);
      await frame.getByTestId("flow-video-credit-cap").fill("10");
      await frame.locator("#flow-prompt-input").fill("平滑过渡测试镜头");

      // 2. Zero-spend "按规格核价" calls hub_plan & renders specKey estimate card
      await frame.getByTestId("btn-flow-video-estimate").click();
      await frame.getByTestId("flow-video-estimate-card").waitFor({ state: "visible", timeout: 10000 });
      const cardText = (await frame.getByTestId("flow-video-estimate-card").textContent()) ?? "";
      assert.ok(cardText.includes("omni-1.2|5s|720p|16:9|first_last_frame"));
      assert.ok(cardText.includes("每日 Flow 积分"));
      assert.ok(cardText.includes("10 积分"));

      await frame.getByTestId("flow-t2v-resolution").selectOption("360p");
      assert.equal(await frame.getByTestId("flow-video-estimate-card").count(), 0);
      await frame.getByTestId("flow-video-resolution").selectOption("720p");
      await frame.getByTestId("btn-flow-video-estimate").click();
      await frame.getByTestId("flow-video-estimate-card").waitFor({ state: "visible", timeout: 10000 });

      // 3. Submit via "生成视频" -> calls hub_app_submit_manual & wait for completed video item
      await frame.getByTestId("btn-flow-video-generate").click();
      await frame.getByTestId("flow-video-submit-status").waitFor({ state: "visible", timeout: 10000 });

      // Wait for simulated async subprocess completion & refresh snapshot until MP4 container verified
      let listText = "";
      for (let attempt = 0; attempt < 15; attempt += 1) {
        await new Promise((r) => setTimeout(r, 300));
        await frame.locator("#btn-refresh").click();
        await frame.locator('[data-testid^="overview-flow-video-"]').first().waitFor({ state: "visible", timeout: 10000 });
        listText = (await frame.getByTestId("flow-video-list").textContent()) ?? "";
        if (listText.includes("MP4 可打开")) break;
      }
      assert.ok(listText.includes("omni-1.2"), `Expected omni-1.2 in listText: ${listText}`);
      assert.ok(listText.includes("MP4 可打开"), `Expected MP4 可打开 in listText: ${listText}`);
      assert.ok(listText.includes("交付位置："), `Expected 交付位置： in listText: ${listText}`);

      // 4. Verify zero horizontal overflow across 320px / 375px / 860px
      for (const width of [320, 375, 860]) {
        await page.setViewportSize({ width, height: 800 });
        await new Promise((r) => setTimeout(r, 100));
        const overflow = await frame.locator("html").evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        assert.ok(overflow <= 1, `Expected zero overflow at width=${width}px on Flow Video tab, got ${overflow}px`);
      }

      // 5. Reopen sidebar (remount fresh panel HTML) -> persisted video item STILL visible!
      const reopenOpen = await mcpClient.callTool({ name: "hub_open", arguments: { projectId, tab: "flow" } });
      await page.evaluate(({ html, init }) => {
        (window as unknown as { __mountPanel: (h: string, i: unknown) => void }).__mountPanel(html, init);
      }, { html: panelHtml, init: reopenOpen });
      await frame.locator("#tab-flow").waitFor({ state: "visible", timeout: 10000 });
      await frame.locator("#tab-flow").click();
      await frame.locator('[data-action="flow-set-mode"][data-flow-mode="video"]').click();
      await frame.locator('[data-testid^="overview-flow-video-"]').first().waitFor({ state: "visible", timeout: 10000 });
      const afterReopenText = (await frame.getByTestId("flow-video-list").textContent()) ?? "";
      assert.ok(afterReopenText.includes("MP4 可打开"));

      // Confirm exact tool calls included hub_plan and hub_app_submit_manual
      const calls = await page.evaluate(() => (window as unknown as { __hostBridge: { toolCalls: Array<{ name: string }> } }).__hostBridge.toolCalls.map((c) => c.name));
      assert.ok(calls.includes("hub_plan"));
      assert.ok(calls.includes("hub_app_submit_manual"));

      await page.close();
    } finally {
      await browser.close();
      server.close();
      await mcpClient.close();
      try {
        fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch {
        // Ignore transient Windows handle lock on temp dir after assertions pass
      }
    }
  });
});
