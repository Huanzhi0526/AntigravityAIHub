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
import type { JobDetailView } from "../../src/shared/index.js";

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
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error("未在本机找到 Chrome 或 Edge 可执行文件。");
}

function writeFakeUiGflowCli(scriptPath: string): void {
  const code = `import fs from "node:fs";
import zlib from "node:zlib";
const argv = process.argv.slice(2);
function getFlag(flag) {
  const i = argv.indexOf(flag);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
}
const CRC = new Uint32Array(256);
for (let n = 0; n < 256; n += 1) {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  CRC[n] = c >>> 0;
}
function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) crc = CRC[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const t = Buffer.from(type, "ascii");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([t, data]);
  const c = Buffer.alloc(4);
  c.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, c]);
}
function makePng(w, h, seed) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const stride = 1 + w * 3;
  const raw = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y += 1) {
    raw[y * stride] = 0;
    for (let x = 0; x < w; x += 1) {
      const o = y * stride + 1 + x * 3;
      raw[o] = (x * 5 + y * 11 + seed * 37) & 0xff;
      raw[o + 1] = (x * 9 + y * 7 + seed * 59) & 0xff;
      raw[o + 2] = (x * 13 + y * 3 + seed * 83) & 0xff;
    }
  }
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([sig, chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
const cmd = argv[0] + " " + argv[1];
if (cmd === "image quote") {
  console.log(JSON.stringify({ provider: "flow", credit_pool: "daily_flow_credits", credit_pool_verified: true, credits_per_item: 2, available_credits: 30 }));
  process.exit(0);
}
if (cmd === "image t2i" || cmd === "image i2i") {
  const idx = Number(getFlag("--item-index") || "1");
  const outPath = getFlag("--output");
  fs.writeFileSync(outPath, makePng(128, 96, 500 + idx));
  console.log(JSON.stringify({
    provider: "flow",
    remote_id: "ui_v13_img_" + idx,
    remote_artifact_ref: "ui_v13_img_" + idx + "#png",
    credit_pool: "daily_flow_credits",
    actual_credits: 2,
    settlement_source: "platform_verified"
  }));
  process.exit(0);
}
process.exit(2);
`;
  fs.writeFileSync(scriptPath, code, "utf-8");
}

function buildSimulatedHostHtml(): string {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><style>
html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:#1e1e1e}
iframe{border:0;width:100%;height:100%;display:block}
</style></head>
<body><iframe id="panel" sandbox="allow-scripts allow-same-origin" src="/panel"></iframe>
<script>
const iframe = document.getElementById("panel");
async function rpc(method, params) {
  const res = await fetch("/rpc", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ method, params })
  });
  return res.json();
}
window.addEventListener("message", async (ev) => {
  if (ev.source !== iframe.contentWindow) return;
  const msg = ev.data;
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") return;
  if (msg.id === undefined) return;
  if (msg.method === "ui/initialize") {
    iframe.contentWindow.postMessage({
      jsonrpc: "2.0", id: msg.id,
      result: {
        protocolVersion: "2026-01-26",
        hostInfo: { name: "v13-sim-host", version: "1.0.0" },
        hostCapabilities: { openLinks: {}, serverTools: {} },
        hostContext: { theme: "dark", containerDimensions: { width: window.innerWidth, height: window.innerHeight } }
      }
    }, "*");
    return;
  }
  try {
    const out = await rpc(msg.method, msg.params || {});
    iframe.contentWindow.postMessage({ jsonrpc: "2.0", id: msg.id, result: out }, "*");
  } catch (err) {
    iframe.contentWindow.postMessage({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: String(err) } }, "*");
  }
});
</script></body></html>`;
}

describe("V13 (#33) Real Chromium Flow Image Mode UI: pool strip, zero-spend estimate, generate & gallery parity, zero overflow", () => {
  it("estimates zero-spend (blocks unknown quote) -> generates 2 images -> matches hub_jobs gallery & zero overflow at 320/375/860px", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-v13-ui-"));
    const dataDir = path.join(tmpDir, "data");
    const inputsDir = path.join(tmpDir, "refs");
    const fakeCli = path.join(tmpDir, "fake-gflow.mjs");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(inputsDir, { recursive: true });
    const refImg = path.join(inputsDir, "ref-ui.png");
    fs.writeFileSync(refImg, encodeValidPng(64, 64, 15));
    writeFakeUiGflowCli(fakeCli);

    const client = new Client(
      { name: "v13-ui-host", version: "1.0.0" },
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
      cwd: tmpDir,
      env: {
        SystemRoot: process.env.SystemRoot ?? "C:\\Windows",
        WINDIR: process.env.WINDIR ?? "C:\\Windows",
        TEMP: os.tmpdir(),
        TMP: os.tmpdir(),
        HOME: tmpDir,
        USERPROFILE: tmpDir,
        PATH: path.dirname(process.execPath),
        AI_HUB_FLOW_DISABLE_PATH_LOOKUP: "1",
        AI_HUB_COLAB_DISABLE_PATH_LOOKUP: "1",
        AI_HUB_FLOW_IMAGE_CLI_SCRIPT: fakeCli,
        AI_HUB_FLOW_LEGACY_COMPAT_MODE: "legacy_0_2",
      },
      stderr: "pipe",
    });

    let server: http.Server | null = null;
    let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;

    try {
      await client.connect(transport);
      await client.callTool({
        name: "hub_open",
        arguments: { projectAlias: "v13-ui-proj", workspacePath: tmpDir, tab: "flow" },
      });
      const prop = await client.callTool({
        name: "hub_policy",
        arguments: {
          action: "propose",
          reason: "V13 UI 测试预算",
          changes: {
            accountAlias: "acct-v13-ui",
            allowedPlatforms: ["flow"],
            allowedActions: ["flow:generate_image"],
            addAllowedInputDirs: [{ path: inputsDir, label: "UI 参考图" }],
            flow: {
              flowCredits: { accountCycleLimit: 20, projectLimit: 20, taskLimit: 20, safetyMargin: 0 },
              imageCount: { accountCycleLimit: 10, projectLimit: 10, taskLimit: 8, safetyMargin: 0 },
              allowedCreditPools: ["daily_flow_credits", "monthly_flow_credits"],
            },
          },
        },
      });
      const p = (prop.structuredContent as { result: { proposal: { proposalId: string; basePolicyVersion: number } } }).result.proposal;
      const pollRes = await client.callTool({
        name: "hub_app_poll",
        arguments: { refresh: true },
      });
      const pollSnap = (pollRes.structuredContent as {
        snapshot: { policy: { pendingProposals: Array<{ proposalId: string; challengeToken?: string }> } };
      }).snapshot;
      const challengeToken = pollSnap.policy.pendingProposals.find(
        (item) => item.proposalId === p.proposalId,
      )!.challengeToken!;
      const confirmRes = await client.callTool({
        name: "hub_app_confirm_policy",
        arguments: {
          proposalId: p.proposalId,
          basePolicyVersion: p.basePolicyVersion,
          challengeToken,
          decision: "approve",
        },
      });
      assert.equal(confirmRes.isError, false, JSON.stringify(confirmRes.structuredContent));

      const res = await client.readResource({ uri: "ui://ai-hub/panel.html" });
      const panelHtml = String((res.contents[0] as { text?: string }).text ?? "");
      const hostHtml = buildSimulatedHostHtml();

      server = http.createServer(async (req, resp) => {
        if (req.url === "/panel") {
          resp.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          resp.end(panelHtml);
          return;
        }
        if (req.url === "/rpc" && req.method === "POST") {
          const chunks: Buffer[] = [];
          for await (const c of req) chunks.push(c as Buffer);
          const body = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as {
            method: string;
            params: { name?: string; arguments?: Record<string, unknown> };
          };
          if (body.method === "tools/call" && body.params.name) {
            const out = await client.callTool({
              name: body.params.name,
              arguments: body.params.arguments ?? {},
            });
            resp.writeHead(200, { "content-type": "application/json" });
            resp.end(JSON.stringify(out));
            return;
          }
          resp.writeHead(200, { "content-type": "application/json" });
          resp.end(JSON.stringify({}));
          return;
        }
        resp.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        resp.end(hostHtml);
      });
      await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
      const addr = server.address() as AddressInfo;

      browser = await chromium.launch({
        executablePath: findLocalChromiumExecutable(),
        headless: true,
        args: ["--no-sandbox", "--disable-gpu"],
      });
      const page = await browser.newPage({ viewport: { width: 375, height: 760 } });
      await page.goto(`http://127.0.0.1:${addr.port}/`);
      const frame = page.frameLocator("#panel");

      // 1. Pool strip visible with all 4 slots
      await frame.getByTestId("flow-image-pool-strip").waitFor({ timeout: 20000 });
      const poolText = await frame.getByTestId("flow-image-pool-strip").innerText();
      assert.ok(poolText.includes("每日 Flow 积分"));
      assert.ok(poolText.includes("月度 Flow 积分"));
      assert.ok(poolText.includes("其他 AI 积分"));
      assert.ok(poolText.includes("不自动补扣"));
      assert.ok(poolText.includes("图片次数限制"));

      // 2. Unknown quote -> disabled generate button
      await frame.locator("#flow-prompt-input").fill("夕阳下的未来海港");
      await frame.getByTestId("flow-image-refs").fill(refImg);
      assert.deepEqual(await frame.locator("#flow-image-model option").evaluateAll(
        nodes => nodes.map(node => (node as HTMLOptionElement).value),
      ), ["Nano Banana", "Nano Banana Pro", "nano2-lite", "nano2.1"]);
      await frame.locator("#flow-image-model").selectOption("Nano Banana");
      await frame.locator("#flow-aspect-ratio").selectOption("4:3");
      await frame.locator("#flow-image-count").selectOption("2 张");
      await frame.getByTestId("btn-flow-image-estimate").click();
      await frame.getByTestId("flow-image-estimate-result").waitFor({ timeout: 8000 });
      const blockedText = await frame.getByTestId("flow-image-estimate-result").innerText();
      assert.ok(blockedText.includes("COST_UNKNOWN"), `Expected COST_UNKNOWN in: ${blockedText}`);
      assert.equal(await frame.getByTestId("btn-flow-image-generate").isDisabled(), true);

      // 3. Valid quote -> zero-spend readout passes & generate button enabled
      await frame.locator("#flow-credits-per-item").fill("2");
      await frame.getByTestId("btn-flow-image-estimate").click();
      await frame.locator('[data-testid="flow-image-estimate-result"].flow-estimate-ok').waitFor({ timeout: 8000 });
      const okText = await frame.getByTestId("flow-image-estimate-result").innerText();
      assert.ok(okText.includes("上传 0 · 预留 0 · 真实提交 0"));
      assert.ok(okText.includes("ref-ui.png"));
      assert.ok(okText.includes("已授权"));
      assert.equal(await frame.getByTestId("btn-flow-image-generate").isDisabled(), false);

      // 4. Generate 2 images via hub_app_submit_manual -> gallery parity with hub_jobs
      await frame.getByTestId("btn-flow-image-generate").click();
      await frame.locator('[data-testid^="overview-flow-image-"]').nth(1).waitFor({ timeout: 10000 });
      const galleryText = await frame.getByTestId("flow-image-gallery").innerText();
      assert.ok(galleryText.includes("可解码"));
      assert.ok(galleryText.includes("128×96"));
      assert.ok(galleryText.includes("SHA-256"));
      assert.ok(galleryText.includes("保存位置："));

      const jobsRes = await client.callTool({ name: "hub_jobs", arguments: {} });
      const jobs = (jobsRes.structuredContent as { jobs: JobDetailView[] }).jobs;
      assert.equal(jobs.length, 1);
      assert.equal(jobs[0]!.flowImageItems?.length, 2);
      assert.equal(jobs[0]!.flowImageItems?.[0]?.status, "completed");
      assert.equal(jobs[0]!.flowImageItems?.[1]?.status, "completed");

      // 5. Zero horizontal overflow at 320 / 375 / 860 px
      for (const width of [320, 375, 860]) {
        await page.setViewportSize({ width, height: 760 });
        await page.waitForTimeout(100);
        const overflow = await frame.locator("html").evaluate((el) => el.scrollWidth - el.clientWidth);
        assert.ok(overflow <= 1, `Horizontal overflow ${overflow}px at width ${width}`);
      }
    } finally {
      if (browser) await browser.close();
      if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
      await client.close();
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
