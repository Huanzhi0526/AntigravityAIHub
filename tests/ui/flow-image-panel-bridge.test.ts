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
import type { HubSnapshot, JobDetailView, PlanPreviewResult } from "../../src/shared/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const serverEntryPath = path.join(repoRoot, "build", "plugin", "bin", "ai-hub-server.mjs");

function findLocalChromiumExecutable(): string {
  const candidates = [
    process.env.AI_HUB_BROWSER_PATH,
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  ].filter((p): p is string => Boolean(p && p.trim().length > 0));

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error("未在本机找到 Chrome 或 Edge 可执行文件。");
}

function writeFakeUiGflowCli(scriptPath: string): void {
  const code = `import crypto from "node:crypto";
import fs from "node:fs";
import zlib from "node:zlib";

const stateFile = process.env.FAKE_UI_GFLOW_STATE;
const argv = process.argv.slice(2);
function getFlag(flag) {
  const idx = argv.indexOf(flag);
  return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : null;
}

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n += 1) {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  CRC_TABLE[n] = c >>> 0;
}
function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([lenBuf, body, crcBuf]);
}
function makePng(width, height, seed) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const stride = 1 + width * 3;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * stride] = 0;
    for (let x = 0; x < width; x += 1) {
      const o = y * stride + 1 + x * 3;
      raw[o] = (x * 5 + y * 11 + seed * 41) & 0xff;
      raw[o + 1] = (x * 9 + y * 7 + seed * 73) & 0xff;
      raw[o + 2] = (x * 13 + y * 3 + seed * 107) & 0xff;
    }
  }
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([sig, pngChunk("IHDR", ihdr), pngChunk("IDAT", zlib.deflateSync(raw)), pngChunk("IEND", Buffer.alloc(0))]);
}

const state = JSON.parse(fs.readFileSync(stateFile, "utf-8"));
const cmd = argv[0] + " " + argv[1];

if (cmd === "image quote") {
  console.log(JSON.stringify({
    provider: "flow",
    credit_pool: "daily_flow_credits",
    credit_pool_verified: true,
    credits_per_item: state.creditsPerItem ?? 2,
    available_credits: 50
  }));
  process.exit(0);
}

if (cmd === "image t2i" || cmd === "image i2i") {
  const itemIdx = Number(getFlag("--item-index") || "1");
  const outPath = getFlag("--output");
  if (state.disconnectOnItem === itemIdx) {
    console.error("ECONNRESET after submit");
    console.log(JSON.stringify({ status: "disconnected", receipt_lost: true, remote_id: "ui_flow_remote_" + itemIdx }));
    process.exit(1);
  }
  let bytes = makePng(96, 128, 400 + itemIdx + (state.seedOffset || 0));
  if (state.corruptOnItem === itemIdx) {
    bytes = bytes.subarray(0, bytes.length - 20);
  }
  fs.writeFileSync(outPath, bytes);
  console.log(JSON.stringify({
    provider: "flow",
    remote_id: "ui_flow_remote_" + itemIdx,
    remote_artifact_ref: "ui_flow_remote_" + itemIdx + "#png",
    credit_pool: "daily_flow_credits",
    actual_credits: state.creditsPerItem ?? 2,
    settlement_source: "platform_verified"
  }));
  process.exit(0);
}

if (cmd === "media status") {
  const remoteId = getFlag("--id") || "ui_flow_remote_3";
  console.log(JSON.stringify({
    provider: "flow",
    state: "succeeded",
    remote_id: remoteId,
    remote_artifact_ref: remoteId + "#png",
    credit_pool: "daily_flow_credits",
    actual_credits: state.creditsPerItem ?? 2,
    settlement_source: "platform_verified"
  }));
  process.exit(0);
}

if (cmd === "media download") {
  const ref = getFlag("--id") || "ui_flow_remote_3#png";
  const outPath = getFlag("--output");
  const m = /_(\\d+)#/.exec(ref);
  const idx = m ? Number(m[1]) : 3;
  const bytes = makePng(96, 128, 400 + idx + (state.seedOffset || 0));
  fs.writeFileSync(outPath, bytes);
  console.log(JSON.stringify({
    provider: "flow",
    remote_artifact_ref: ref,
    expected_sha256: crypto.createHash("sha256").update(bytes).digest("hex")
  }));
  process.exit(0);
}
process.exit(2);
`;
  fs.writeFileSync(scriptPath, code, "utf-8");
}

function buildSimulatedHostHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Simulated Antigravity Host (T11)</title>
  <style>
    html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; }
    #mcp-app-frame { width: 100%; height: 100%; border: 0; display: block; }
  </style>
</head>
<body>
  <iframe id="mcp-app-frame" src="/panel.html"></iframe>
  <script>
    window.__hostBridge = { toolCalls: [], openedLinks: [], pendingInitialResult: null };
    window.addEventListener("message", async (event) => {
      const frame = document.getElementById("mcp-app-frame");
      if (!frame || !frame.contentWindow || event.source !== frame.contentWindow) return;
      const msg = event.data;
      if (!msg || msg.jsonrpc !== "2.0") return;

      if (msg.method === "ui/initialize") {
        frame.contentWindow.postMessage({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            protocolVersion: msg.params?.protocolVersion || "2026-01-26",
            hostInfo: { name: "AntigravityHostSim", version: "2.43.1" },
            hostCapabilities: { serverTools: {}, openLinks: {} },
            hostContext: {
              theme: "light",
              platform: "web",
              displayMode: "inline",
              locale: "zh-CN",
              styles: {
                variables: {
                  "--color-background-primary": "#f6f8f7",
                  "--color-background-secondary": "#ffffff",
                  "--color-text-primary": "#1b2422"
                }
              }
            }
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

      if (msg.method === "ui/open-link") {
        window.__hostBridge.openedLinks.push(msg.params?.url || "");
        frame.contentWindow.postMessage({ jsonrpc: "2.0", id: msg.id, result: {} }, "*");
        return;
      }

      if (msg.method === "tools/call") {
        window.__hostBridge.toolCalls.push({
          name: msg.params?.name || "",
          action: msg.params?.arguments?.action || null
        });
        try {
          const result = await window.__mcpCallTool(msg.params.name, msg.params.arguments || {});
          if (frame.contentWindow) {
            frame.contentWindow.postMessage({ jsonrpc: "2.0", id: msg.id, result }, "*");
          }
        } catch (err) {
          if (frame.contentWindow) {
            frame.contentWindow.postMessage({
              jsonrpc: "2.0",
              id: msg.id,
              error: { code: -32603, message: String(err && err.message || err) }
            }, "*");
          }
        }
        return;
      }

      if (msg.method === "ping") {
        frame.contentWindow.postMessage({ jsonrpc: "2.0", id: msg.id, result: {} }, "*");
      }
    });
  </script>
</body>
</html>`;
}

describe("T11 Real Chromium UI Bridge: Flow per-image status, dimensions, short hash, charge evidence, keyboard reconcile & redownload, and 320/375/860px zero overflow", () => {
  it("renders per-image Flow states in Flow card & Tasks tab, executes keyboard reconcile on #3 & redownload on corrupted image, and maintains zero horizontal overflow at 320/375/860px", async () => {
    const browserExecutable = findLocalChromiumExecutable();
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-t11-ui-"));
    const dataDir = path.join(tmpRoot, "data");
    const isolatedCwd = path.join(tmpRoot, "cwd");
    const workspace = path.join(tmpRoot, "ws-ui-flow");
    const refDir = path.join(workspace, "refs");
    fs.mkdirSync(isolatedCwd, { recursive: true });
    fs.mkdirSync(refDir, { recursive: true });
    const refPng = path.join(refDir, "hero.png");
    fs.writeFileSync(refPng, encodeValidPng(64, 64, 55));

    const fakeCli = path.join(tmpRoot, "fake-ui-gflow.mjs");
    const fakeState = path.join(tmpRoot, "fake-ui-state.json");
    writeFakeUiGflowCli(fakeCli);
    fs.writeFileSync(
      fakeState,
      JSON.stringify({ creditsPerItem: 2, disconnectOnItem: 3, seedOffset: 0 }),
      "utf-8",
    );

    const isolatedEnv: Record<string, string> = {};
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
      isolatedEnv[key] = value;
    }
    isolatedEnv.PATH = path.dirname(process.execPath);
    isolatedEnv.USERPROFILE = isolatedCwd;
    isolatedEnv.HOME = isolatedCwd;
    isolatedEnv.LOCALAPPDATA = isolatedCwd;
    isolatedEnv.APPDATA = isolatedCwd;
    isolatedEnv.AI_HUB_FLOW_IMAGE_CLI_SCRIPT = fakeCli;
    isolatedEnv.FAKE_UI_GFLOW_STATE = fakeState;

    const client = new Client(
      { name: "antigravity-t11-ui-test", version: "2.43.1" },
      {
        capabilities: {
          extensions: {
            "io.modelcontextprotocol/ui": { mimeTypes: [RESOURCE_MIME_TYPE] },
            "com.google.antigravity/ui": { entrypoints: ["aux_pane"] },
          },
        } as Record<string, unknown>,
      },
    );
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, `--data-dir=${dataDir}`],
      cwd: isolatedCwd,
      env: isolatedEnv,
      stderr: "pipe",
    });

    await client.connect(transport);

    let httpServer: http.Server | null = null;
    let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;

    try {
      const openRes = await client.callTool({
        name: "hub_open",
        arguments: { workspacePath: workspace, projectAlias: "Flow面板逐张项目", tab: "overview" },
      });
      const projectId = (openRes.structuredContent as unknown as HubSnapshot).activeProject!.projectId;

      // Authorize Flow budget + ref dir
      const propRes = await client.callTool({
        name: "hub_policy",
        arguments: {
          action: "propose",
          projectId,
          reason: "Flow 逐张生图面板验收预算",
          changes: {
            accountAlias: "Flow面板主号",
            allowedPlatforms: ["flow"],
            allowedActions: ["flow:generate_image"],
            addAllowedInputDirs: [{ path: refDir, label: "角色素材" }],
            flow: {
              flowCredits: { accountCycleLimit: 20, projectLimit: 20, taskLimit: 10, safetyMargin: 0 },
              imageCount: { accountCycleLimit: 20, projectLimit: 20, taskLimit: 10, safetyMargin: 0 },
              allowedCreditPools: ["daily_flow_credits"],
            },
          },
        },
      });
      const proposal = (
        propRes.structuredContent as {
          result: { proposal: { proposalId: string; basePolicyVersion: number } };
        }
      ).result.proposal;
      const pollSnap = (
        (await client.callTool({ name: "hub_app_poll", arguments: { refresh: true } }))
          .structuredContent as { snapshot: HubSnapshot }
      ).snapshot;
      const token = pollSnap.policy.pendingProposals.find(
        (p) => p.proposalId === proposal.proposalId,
      )!.challengeToken;
      await client.callTool({
        name: "hub_app_confirm_policy",
        arguments: {
          projectId,
          proposalId: proposal.proposalId,
          basePolicyVersion: proposal.basePolicyVersion,
          challengeToken: token,
          decision: "approve",
        },
      });

      // Job 1: 4 images where #3 disconnects
      const plan4 = (
        (
          await client.callTool({
            name: "hub_plan",
            arguments: {
              projectId,
              goal: "右侧栏 4 张参考图第 3 张失联恢复",
              expandPerImage: true,
              steps: [
                {
                  stepId: "ui4",
                  title: "参考图",
                  platform: "flow",
                  action: "flow:generate_image",
                  modelId: "nano3",
                  aspectRatio: "3:4",
                  outputWidth: 96,
                  outputHeight: 128,
                  count: 4,
                  inputs: [refPng],
                  creditPool: "daily_flow_credits",
                  creditsPerItemUpperBound: 2,
                },
              ],
            },
          })
        ).structuredContent as { plan: PlanPreviewResult }
      ).plan;

      const sub4 = (
        (
          await client.callTool({
            name: "hub_submit",
            arguments: {
              projectId,
              planId: plan4.planId,
              policyVersion: 1,
              requestKey: "ui-flow-4img-3rd-disconnect",
            },
          })
        ).structuredContent as { result: { job: JobDetailView } }
      ).result.job;
      assert.equal(sub4.status, "reconciling");

      // Job 2: 0-credit single image with corrupted initial download -> redownload via Tasks tab!
      fs.writeFileSync(
        fakeState,
        JSON.stringify({ creditsPerItem: 0, corruptOnItem: 1, seedOffset: 50 }),
        "utf-8",
      );
      const planCorrupt = (
        (
          await client.callTool({
            name: "hub_plan",
            arguments: {
              projectId,
              goal: "0 积分单张损坏仅补下载",
              steps: [
                {
                  stepId: "ui_corrupt_zero",
                  title: "0 积分损坏单张",
                  platform: "flow",
                  action: "flow:generate_image",
                  modelId: "nano2-lite",
                  aspectRatio: "3:4",
                  outputWidth: 96,
                  outputHeight: 128,
                  count: 1,
                  creditPool: "daily_flow_credits",
                  creditsPerItemUpperBound: 0,
                },
              ],
            },
          })
        ).structuredContent as { plan: PlanPreviewResult }
      ).plan;

      await client.callTool({
        name: "hub_submit",
        arguments: {
          projectId,
          planId: planCorrupt.planId,
          policyVersion: 1,
          requestKey: "ui-flow-zero-corrupt",
        },
      });

      // Reset fake state to clean mode for recovery downloads!
      fs.writeFileSync(
        fakeState,
        JSON.stringify({ creditsPerItem: 2, seedOffset: 0 }),
        "utf-8",
      );

      // Serve real bundled panel.html with strict default CSP
      const resourceRes = await client.readResource({ uri: "ui://ai-hub/panel.html" });
      const panelHtml = (resourceRes.contents[0] as { text: string }).text;

      httpServer = http.createServer((req, res) => {
        if (req.url === "/panel.html") {
          res.writeHead(200, {
            "Content-Type": "text/html; charset=utf-8",
            "Content-Security-Policy":
              "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data: blob:;",
          });
          res.end(panelHtml);
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(buildSimulatedHostHtml());
      });
      await new Promise<void>((resolve) => httpServer!.listen(0, "127.0.0.1", () => resolve()));
      const port = (httpServer.address() as AddressInfo).port;

      const latestOpen = await client.callTool({
        name: "hub_open",
        arguments: { projectId, tab: "tasks" },
      });

      browser = await chromium.launch({
        executablePath: browserExecutable,
        headless: true,
      });
      const context = await browser.newContext({ viewport: { width: 375, height: 700 } });
      const page = await context.newPage();

      const consoleErrors: string[] = [];
      page.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
      });
      page.on("pageerror", (err) => consoleErrors.push(err.message));

      await page.exposeFunction(
        "__mcpCallTool",
        async (name: string, args: Record<string, unknown>) => {
          return await client.callTool({ name, arguments: args });
        },
      );

      await page.goto(`http://127.0.0.1:${port}/`);
      await page.evaluate((initialResult) => {
        (window as unknown as { __hostBridge: { pendingInitialResult: unknown } }).__hostBridge.pendingInitialResult =
          initialResult;
      }, latestOpen);

      const frame = page.frameLocator("#mcp-app-frame");

      // 1. Tasks tab: verify Job 1 (4 images: #1 & #2 completed with 96x128 & short hash, #3 reconciling, #4 waiting_upstream)
      await frame.getByTestId("job-flow-image-ui4__img_1").waitFor({ state: "visible", timeout: 10000 });
      assert.equal(await frame.getByTestId("job-flow-status-ui4__img_1").innerText(), "已完成");
      assert.equal(await frame.getByTestId("job-flow-dim-ui4__img_1").innerText(), "96×128");
      assert.equal((await frame.getByTestId("job-flow-hash-ui4__img_1").innerText()).trim().length, 12);
      assert.equal(await frame.getByTestId("job-flow-status-ui4__img_2").innerText(), "已完成");
      assert.equal(await frame.getByTestId("job-flow-status-ui4__img_3").innerText(), "待对账");
      assert.equal(await frame.getByTestId("job-flow-status-ui4__img_4").innerText(), "等待前序");

      // Also verify Job 2 (0-credit corrupted item shows 待补下载 & 0 积分 evidence)
      await frame.getByTestId("job-flow-image-ui_corrupt_zero").waitFor({ state: "visible", timeout: 10000 });
      assert.equal(await frame.getByTestId("job-flow-status-ui_corrupt_zero").innerText(), "待补下载");
      const chargeZeroText = await frame.getByTestId("job-flow-charge-ui_corrupt_zero").innerText();
      assert.ok(chargeZeroText.includes("0 积分"));

      // 2. Keyboard trigger: redownload ONLY the corrupted 0-credit image!
      const redlBtn = frame.getByTestId("job-flow-redownload-ui_corrupt_zero");
      await redlBtn.focus();
      await page.keyboard.press("Enter");
      await frame
        .locator('[data-testid="job-flow-status-ui_corrupt_zero"]', { hasText: "已完成" })
        .waitFor({ state: "visible", timeout: 10000 });
      assert.equal(await frame.getByTestId("job-flow-dim-ui_corrupt_zero").innerText(), "96×128");

      // 3. Keyboard trigger: reconcile disconnected #3 -> recovers #3 & completes #4!
      const recBtn = frame.getByTestId("job-flow-reconcile-ui4__img_3");
      await recBtn.focus();
      await page.keyboard.press("Enter");
      await frame
        .locator('[data-testid="job-flow-status-ui4__img_4"]', { hasText: "已完成" })
        .waitFor({ state: "visible", timeout: 10000 });
      assert.equal(await frame.getByTestId("job-flow-status-ui4__img_3").innerText(), "已完成");
      assert.equal(await frame.getByTestId("job-flow-dim-ui4__img_4").innerText(), "96×128");

      // 4. Switch to Overview tab via keyboard & verify Flow card renders per-image items too!
      const overviewTab = frame.locator("#tab-overview");
      await overviewTab.focus();
      await page.keyboard.press("Enter");
      await frame.getByTestId("overview-flow-images").waitFor({ state: "visible", timeout: 10000 });

      // 5. Verify ZERO horizontal overflow across 320px, 375px, 860px on all 3 tabs!
      for (const width of [320, 375, 860]) {
        await page.setViewportSize({ width, height: 700 });
        for (const tabId of ["overview", "tasks", "budget"] as const) {
          const tabBtn = frame.locator(`#tab-${tabId}`);
          await tabBtn.click();
          await frame.locator(`#panel-${tabId}`).waitFor({ state: "visible", timeout: 5000 });
          const metrics = await page.evaluate(() => {
            const iframe = document.getElementById("mcp-app-frame") as HTMLIFrameElement;
            const doc = iframe.contentDocument!;
            return {
              scrollWidth: doc.documentElement.scrollWidth,
              clientWidth: doc.documentElement.clientWidth,
            };
          });
          assert.ok(
            metrics.scrollWidth <= metrics.clientWidth + 1,
            `Horizontal overflow at ${width}px on tab ${tabId}: scrollWidth=${metrics.scrollWidth} > clientWidth=${metrics.clientWidth}`,
          );
        }
      }

      // Confirm public hub_control calls were used by the UI
      const bridgeCalls = await page.evaluate(
        () =>
          (window as unknown as { __hostBridge: { toolCalls: Array<{ name: string; action: string | null }> } })
            .__hostBridge.toolCalls,
      );
      assert.ok(bridgeCalls.some((c) => c.name === "hub_control" && c.action === "redownload_artifact"));
      assert.ok(bridgeCalls.some((c) => c.name === "hub_control" && c.action === "reconcile"));
      assert.deepEqual(consoleErrors, [], `Unexpected console/CSP errors: ${consoleErrors.join("; ")}`);
    } finally {
      if (browser) await browser.close();
      if (httpServer) httpServer.close();
      await client.close();
      await transport.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
