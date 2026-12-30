// V17 (#37): Real headless Chrome/Edge MCP Apps bridge UI test for Flow disconnected item reconcile & redownload-only recovery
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
import { inspectFlowImageBytes } from "../../src/adapters/index.js";
import type { HubSnapshot, JobDetailView, PlanPreviewResult } from "../../src/shared/index.js";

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
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error("未在本机找到 Chrome 或 Edge 可执行文件。");
}

function writeFakeV17UiGflowScript(scriptPath: string): void {
  const code = `import crypto from "node:crypto";
import fs from "node:fs";
import zlib from "node:zlib";

const stateFile = process.env.FAKE_V17_UI_STATE;
const traceFile = process.env.FAKE_V17_UI_TRACE;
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
      raw[o] = (x * 7 + y * 13 + seed * 53) & 0xff;
      raw[o + 1] = (x * 11 + y * 5 + seed * 97) & 0xff;
      raw[o + 2] = (x * 3 + y * 17 + seed * 131) & 0xff;
    }
  }
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([sig, pngChunk("IHDR", ihdr), pngChunk("IDAT", zlib.deflateSync(raw)), pngChunk("IEND", Buffer.alloc(0))]);
}

const state = JSON.parse(fs.readFileSync(stateFile, "utf-8"));
const head = argv[0] + " " + argv[1];
fs.appendFileSync(traceFile, JSON.stringify({ head, itemIndex: getFlag("--item-index") }) + "\\n", "utf-8");

const sizeFlag = getFlag("--size") || "64x64";
const [wStr, hStr] = sizeFlag.split("x");
const width = Number(wStr) || 64;
const height = Number(hStr) || 64;

if (head === "image quote") {
  console.log(JSON.stringify({
    provider: "flow",
    credit_pool: "daily_flow_credits",
    credit_pool_verified: true,
    credits_per_item: 15,
    available_credits: 100,
  }));
  process.exit(0);
}
if (head === "image t2i" || head === "image i2i") {
  const itemIdx = Number(getFlag("--item-index") || "1");
  const outPath = getFlag("--output");
  if (itemIdx === 3 && !state.disconnectedOnce) {
    state.disconnectedOnce = true;
    fs.writeFileSync(stateFile, JSON.stringify(state, null, 2), "utf-8");
    console.error("ECONNRESET receipt lost");
    console.log(JSON.stringify({ status: "disconnected", receipt_lost: true, remote_id: "v17_ui_rem_3" }));
    process.exit(1);
  }
  const bytes = makePng(width, height, 200 + itemIdx);
  fs.writeFileSync(outPath, bytes);
  console.log(JSON.stringify({
    provider: "flow",
    remote_id: "v17_ui_rem_" + itemIdx,
    remote_artifact_ref: "v17_ui_rem_" + itemIdx + "#png",
    credit_pool: "daily_flow_credits",
    actual_credits: 15,
    settlement_source: "platform_verified",
  }));
  process.exit(0);
}
if (head === "media status") {
  const remoteId = getFlag("--id") || "v17_ui_rem_3";
  console.log(JSON.stringify({
    provider: "flow",
    state: state.mediaStatusState || "unknown",
    remote_id: remoteId,
    remote_artifact_ref: remoteId + "#png",
    credit_pool: "daily_flow_credits",
    actual_credits: 15,
    settlement_source: "platform_verified",
  }));
  process.exit(0);
}
if (head === "media download") {
  const ref = getFlag("--id") || "v17_ui_rem_3#png";
  const m = /_(\\d+)#/.exec(ref);
  const idx = m ? Number(m[1]) : 3;
  const bytes = makePng(width, height, 200 + idx);
  fs.writeFileSync(getFlag("--output"), bytes);
  console.log(JSON.stringify({
    provider: "flow",
    remote_artifact_ref: ref,
    expected_sha256: crypto.createHash("sha256").update(bytes).digest("hex"),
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
  <title>Simulated Antigravity Host (V17)</title>
  <style>
    html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; }
    #mcp-app-frame { width: 100%; height: 100%; border: 0; display: block; }
  </style>
</head>
<body>
  <iframe id="mcp-app-frame" src="/panel.html"></iframe>
  <script>
    window.__hostBridge = { toolCalls: [], pendingInitialResult: null };
    window.addEventListener("message", async (event) => {
      const frame = document.getElementById("mcp-app-frame");
      if (!frame || !frame.contentWindow || event.source !== frame.contentWindow) return;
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
        window.__hostBridge.initialized = true;
        const initial = window.__hostBridge.pendingInitialResult || window.__initialToolResult || null;
        if (initial) {
          window.__hostBridge.pendingInitialResult = null;
          window.__initialToolResult = null;
          frame.contentWindow.postMessage({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: initial }, "*");
        }
        return;
      }
      if (msg.method === "ui/open-link") {
        frame.contentWindow.postMessage({ jsonrpc: "2.0", id: msg.id, result: {} }, "*");
        return;
      }
      if (msg.method === "tools/call") {
        window.__hostBridge.toolCalls.push({
          name: msg.params?.name || "",
          action: msg.params?.arguments?.action || null,
          commandId: msg.params?.arguments?.commandId || null
        });
        const result = await window.__mcpCallTool(msg.params.name, msg.params.arguments || {});
        frame.contentWindow?.postMessage({ jsonrpc: "2.0", id: msg.id, result }, "*");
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

async function proposeAndConfirmPolicy(
  client: Client,
  projectId: string,
  sessionId: string,
): Promise<number> {
  const propRes = await client.callTool({
    name: "hub_policy",
    arguments: {
      action: "propose",
      projectId,
      sessionId,
      reason: "V17 UI 测试授权",
      changes: {
        accountAlias: "flow-ui-a",
        allowedPlatforms: ["flow"],
        allowedActions: ["flow:generate_image"],
        flow: {
          flowCredits: { accountCycleLimit: 100, projectLimit: 100, taskLimit: 80, safetyMargin: 0 },
          imageCount: { accountCycleLimit: 10, projectLimit: 10, taskLimit: 6, safetyMargin: 0 },
          allowedCreditPools: ["daily_flow_credits"],
        },
      },
    },
  });
  const propData = propRes.structuredContent as {
    result: { applied: boolean; policyVersion: number; proposal?: { proposalId: string; basePolicyVersion: number } };
  };
  if (propData.result.applied || !propData.result.proposal) {
    return propData.result.policyVersion;
  }
  const proposal = propData.result.proposal;
  const pollRes = await client.callTool({ name: "hub_app_poll", arguments: { sessionId, refresh: true } });
  const token = (pollRes.structuredContent as { snapshot: HubSnapshot }).snapshot.policy.pendingProposals.find(
    (p) => p.proposalId === proposal.proposalId,
  )!.challengeToken;
  const confirmRes = await client.callTool({
    name: "hub_app_confirm_policy",
    arguments: {
      projectId,
      sessionId,
      proposalId: proposal.proposalId,
      basePolicyVersion: proposal.basePolicyVersion,
      challengeToken: token,
      decision: "approve",
    },
  });
  return (confirmRes.structuredContent as { result: { policyVersion: number } }).result.policyVersion;
}

describe("V17 (#37) Headless Chromium Task Center UI: Flow #3 disconnect, 可能已扣积分 warning, double-click idempotency & redownload-only", () => {
  it("renders Flow recovery banner, blocks blind retry, handles double-click reconcile & redownload-only at 375px zero overflow", async () => {
    const browserExecutable = findLocalChromiumExecutable();
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-v17-ui-"));
    const dataDir = path.join(tmpRoot, "data");
    const homeDir = path.join(tmpRoot, "home");
    const workspace = path.join(tmpRoot, "ws-v17-ui");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(workspace, { recursive: true });

    const fakeCli = path.join(tmpRoot, "fake-v17-ui.mjs");
    const fakeState = path.join(tmpRoot, "fake-v17-ui-state.json");
    const fakeTrace = path.join(tmpRoot, "fake-v17-ui-trace.jsonl");
    writeFakeV17UiGflowScript(fakeCli);
    fs.writeFileSync(fakeState, JSON.stringify({ mediaStatusState: "unknown", disconnectedOnce: false }), "utf-8");

    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v === undefined) continue;
      const u = k.toUpperCase();
      if (u === "PATH" || u === "USERPROFILE" || u === "HOME" || u === "LOCALAPPDATA" || u === "APPDATA" || u.startsWith("AI_HUB_GFLOW_") || u.startsWith("AI_HUB_FLOW_")) continue;
      env[k] = v;
    }
    env.PATH = path.dirname(process.execPath);
    env.USERPROFILE = homeDir;
    env.HOME = homeDir;
    env.LOCALAPPDATA = homeDir;
    env.APPDATA = homeDir;
    env.AI_HUB_FLOW_IMAGE_CLI_SCRIPT = fakeCli;
    env.AI_HUB_FLOW_LEGACY_COMPAT_MODE = "legacy_0_2";
    env.FAKE_V17_UI_STATE = fakeState;
    env.FAKE_V17_UI_TRACE = fakeTrace;

    const client = new Client(
      { name: "v17-ui-test", version: "2.43.1" },
      { capabilities: { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: [RESOURCE_MIME_TYPE] } } } },
    );
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, `--data-dir=${dataDir}`],
      cwd: homeDir,
      env,
    });
    let httpServer: http.Server | null = null;
    let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;
    try {
    await client.connect(transport);

    const sessionId = "sess-v17-ui";
    const openRes = await client.callTool({ name: "hub_open", arguments: { workspacePath: workspace, projectAlias: "v17-ui", sessionId } });
    const projectId = (openRes.structuredContent as HubSnapshot).activeProject!.projectId;
    const policyVersion = await proposeAndConfirmPolicy(client, projectId, sessionId);

    const planRes = await client.callTool({
      name: "hub_plan",
      arguments: {
        projectId,
        sessionId,
        goal: "V17 UI 四张图失联测试",
        expandPerImage: true,
        steps: [{ stepId: "uib4", title: "四张图", platform: "flow", action: "flow:generate_image", modelId: "nano3", aspectRatio: "1:1", outputWidth: 64, outputHeight: 64, count: 4, creditPool: "daily_flow_credits", creditsPerItemUpperBound: 15 }],
      },
    });
    const plan = (planRes.structuredContent as { plan: PlanPreviewResult }).plan;
    const submitRes = await client.callTool({
      name: "hub_submit",
      arguments: { projectId, sessionId, planId: plan.planId, policyVersion, requestKey: "v17_ui_req_1" },
    });
    const job = (submitRes.structuredContent as { job: JobDetailView }).job;
    const img3 = job.flowImageItems![2]!;
    assert.equal(img3.status, "reconciling");

    const panelHtml = fs.readFileSync(path.join(repoRoot, "build", "plugin", "bin", "panel.html"), "utf-8");
    httpServer = http.createServer((req, res) => {
      if (req.url === "/panel.html") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(panelHtml);
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(buildSimulatedHostHtml());
    });
    await new Promise<void>((resolve) => httpServer!.listen(0, "127.0.0.1", () => resolve()));
    const port = (httpServer.address() as AddressInfo).port;

    browser = await chromium.launch({ executablePath: browserExecutable, headless: true });
      const page = await browser.newPage({ viewport: { width: 375, height: 760 } });
      await page.exposeFunction("__mcpCallTool", async (name: string, args: Record<string, unknown>) => {
        const res = await client.callTool({ name, arguments: { ...args, sessionId } });
        return { content: res.content, structuredContent: res.structuredContent, isError: res.isError };
      });
      const latestSnap = await client.callTool({ name: "hub_open", arguments: { workspacePath: workspace, projectAlias: "v17-ui", sessionId } });
      await page.addInitScript((payload) => {
        (window as unknown as { __initialToolResult?: unknown }).__initialToolResult = payload;
      }, { content: latestSnap.content, structuredContent: latestSnap.structuredContent });

      await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => {
        const w = window as unknown as { __hostBridge?: { initialized?: boolean } };
        return Boolean(w.__hostBridge?.initialized);
      }, undefined, { timeout: 10000 });

      const frame = page.frameLocator("#mcp-app-frame");
      await frame.locator("#btn-nav-tasks").click({ timeout: 10000 });
      const banner = frame.locator(`[data-testid="flow-recovery-summary-${job.jobId}"]`);
      await banner.waitFor({ state: "visible", timeout: 8000 });

      assert.match(await frame.locator(`[data-testid="flow-recovery-counts-${job.jobId}"]`).innerText(), /可打开保留 2\/4/);
      assert.match(await frame.locator(`[data-testid="flow-recovery-counts-${job.jobId}"]`).innerText(), /待核对 1/);
      assert.match(await frame.locator(`[data-testid="flow-recovery-counts-${job.jobId}"]`).innerText(), /暂停\/等待 1/);
      assert.match(await frame.locator(`[data-testid="flow-recovery-regen-${job.jobId}"]`).innerText(), /重新生成 0 次/);
      assert.match(await frame.locator(`[data-testid="flow-recovery-warning-${job.jobId}"]`).innerText(), /可能已扣积分/);
      assert.match(await frame.locator(`[data-testid="job-flow-charge-warning-${img3.stepId}"]`).innerText(), /可能已扣积分/);
      assert.equal(await frame.locator(`[data-testid="flow-recovery-btn-retry-${job.jobId}"]`).count(), 0);
      assert.equal(await frame.locator(`[data-testid="btn-retry-unsubmitted-${img3.stepId}"]`).count(), 0);

      // Zero horizontal overflow at 375px!
      const overflow375 = await frame.locator("body").evaluate((el) => el.scrollWidth - el.clientWidth);
      assert.ok(overflow375 <= 1, `expected zero horizontal overflow at 375px, got ${overflow375}`);

      // Double-click "核对原任务" -> guarded by busy lock + round-scoped commandId!
      const reconcileBtn = frame.locator(`[data-testid="flow-recovery-btn-reconcile-${job.jobId}"]`);
      await reconcileBtn.dblclick();
      await page.waitForTimeout(400);

      const callsAfterDbl = await page.evaluate(() => {
        const w = window as unknown as { __hostBridge: { toolCalls: Array<{ name: string; action: string | null; commandId: string | null }> } };
        return w.__hostBridge.toolCalls.filter((c) => c.name === "hub_control" && c.action === "reconcile");
      });
      assert.equal(callsAfterDbl.length, 1, "double-click on 核对原任务 must send at most 1 command while busy");
      assert.ok(callsAfterDbl[0]!.commandId, "reconcile click must carry a deterministic commandId");

      // Flip remote to succeeded & click reconcile -> completes #3 & #4
      fs.writeFileSync(fakeState, JSON.stringify({ ...JSON.parse(fs.readFileSync(fakeState, "utf-8")), mediaStatusState: "succeeded" }, null, 2), "utf-8");
      await reconcileBtn.click();

      let jobsAfter: JobDetailView[] = [];
      const pollDeadline = Date.now() + 8_000;
      while (Date.now() < pollDeadline) {
        await page.waitForTimeout(250);
        const afterRecRes = await client.callTool({ name: "hub_jobs", arguments: { projectId, sessionId, jobId: job.jobId } });
        jobsAfter = (afterRecRes.structuredContent as { jobs: JobDetailView[] }).jobs;
        if (jobsAfter[0]?.status === "completed") {
          break;
        }
      }
      assert.equal(jobsAfter[0]?.status, "completed");
      const img3Done = jobsAfter[0]!.flowImageItems!.find((i) => i.stepId === img3.stepId)!;
      assert.equal(img3Done.status, "completed");
      const img3Path = path.join(workspace, img3Done.relativePath!);
      const origSha = img3Done.sha256!;
      const genCountBeforeCorrupt = fs.readFileSync(fakeTrace, "utf-8").split(/\r?\n/).filter((l) => l.includes('"image t2i"')).length;

      // Push refreshed snapshot so the corrupted-file redownload button appears
      await page.waitForTimeout(300);
      fs.writeFileSync(img3Path, Buffer.from("CORRUPT_FROM_UI_TEST"));
      const refreshSnap = await client.callTool({ name: "hub_open", arguments: { workspacePath: workspace, projectAlias: "v17-ui", sessionId } });
      await page.evaluate((payload) => {
        const f = document.getElementById("mcp-app-frame") as HTMLIFrameElement;
        f.contentWindow?.postMessage({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: payload }, "*");
      }, { content: refreshSnap.content, structuredContent: refreshSnap.structuredContent });

      const redlBtn = frame.locator(`[data-testid="flow-recovery-btn-redownload-${job.jobId}"]`);
      await redlBtn.waitFor({ state: "visible", timeout: 8000 });
      await redlBtn.dblclick();
      await page.waitForTimeout(700);

      const genCountAfterRedl = fs.readFileSync(fakeTrace, "utf-8").split(/\r?\n/).filter((l) => l.includes('"image t2i"')).length;
      assert.equal(genCountAfterRedl, genCountBeforeCorrupt, "UI redownload-only MUST NOT regenerate image #3");
      const restored = inspectFlowImageBytes(fs.readFileSync(img3Path));
      assert.equal(restored.decodable, true);
      assert.equal(restored.sha256, origSha);
    } finally {
      if (browser) await browser.close();
      if (httpServer) httpServer.close();
      await client.close();
      await transport.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
