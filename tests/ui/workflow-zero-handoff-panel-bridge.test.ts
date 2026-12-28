import assert from "node:assert/strict";
import crypto from "node:crypto";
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
import {
  LOOPBACK_PLAYGROUND_BRIDGE_ENV_KEY,
  derivePolicyBindableAccountAlias,
  encodeValidPng,
} from "../../src/adapters/index.js";
import type { HubSnapshot, JobDetailView, PlanPreviewResult } from "../../src/shared/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const serverEntryPath = path.join(repoRoot, "build", "plugin", "bin", "ai-hub-server.mjs");
const fakeColabCliPath = path.join(repoRoot, "tests", "fixtures", "fake-colab-cli.mjs");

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

function buildIsolatedEnv(
  isolatedHome: string,
  extraEnv: Record<string, string> = {},
): Record<string, string> {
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
      upper.startsWith("AI_HUB_FLOW_") ||
      upper.startsWith("AI_HUB_COLAB_") ||
      upper === LOOPBACK_PLAYGROUND_BRIDGE_ENV_KEY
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
  return { ...clean, ...extraEnv };
}

function writeFakeUiGflowCli(scriptPath: string): void {
  const code = `import crypto from "node:crypto";
import fs from "node:fs";
import zlib from "node:zlib";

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

const cmd = argv[0] + " " + argv[1];
if (cmd === "image quote") {
  console.log(JSON.stringify({
    provider: "flow",
    credit_pool: "daily_flow_credits",
    credit_pool_verified: true,
    credits_per_item: 2,
    available_credits: 50
  }));
  process.exit(0);
}
if (cmd === "image t2i" || cmd === "image i2i") {
  const itemIdx = Number(getFlag("--item-index") || "1");
  const outPath = getFlag("--output");
  const bytes = makePng(96, 128, 750 + itemIdx);
  fs.writeFileSync(outPath, bytes);
  console.log(JSON.stringify({
    provider: "flow",
    remote_id: "t17_ui_flow_" + itemIdx,
    remote_artifact_ref: "t17_ui_flow_" + itemIdx + "#png",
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
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Simulated Antigravity Host (T17)</title>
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

describe("T17 Real Chromium SEP-1865 UI Bridge: Dual-Layer Autonomy Badges, Delivery Manifest Verdict, 4 Real Prerequisites, Downgrade Banner, Keyboard Navigation & 320/375/860px Zero Overflow", () => {
  it("renders zero-handoff controlled pass vs real online NOT_RUN across Overview, Tasks, and Budget tabs, surfaces downgrade banner on paid-key fallback, and has 0 horizontal overflow & 0 CSP/console errors at 320/375/860px", async () => {
    const browserExecutable = findLocalChromiumExecutable();
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-t17-ui-"));
    const dataDir = path.join(tmpRoot, "data");
    const cwd = path.join(tmpRoot, "cwd");
    const workspace = path.join(tmpRoot, "workspace");
    const refDir = path.join(workspace, "refs");
    const scriptsDir = path.join(workspace, "scripts");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(refDir, { recursive: true });
    fs.mkdirSync(scriptsDir, { recursive: true });

    const heroRefPath = path.join(refDir, "hero.png");
    fs.writeFileSync(heroRefPath, encodeValidPng(64, 64, 51));
    const trialScriptPath = path.join(scriptsDir, "smoke_trial.py");
    fs.writeFileSync(trialScriptPath, 'print("t17 ui smoke trial")\n', "utf-8");

    const fakeGflowCli = path.join(tmpRoot, "fake-ui-gflow.mjs");
    writeFakeUiGflowCli(fakeGflowCli);

    const syntheticEmail = "synthetic.t17.ui@example.com";
    const emailTag = crypto
      .createHash("sha256")
      .update(syntheticEmail.toLowerCase())
      .digest("hex")
      .slice(0, 4);
    const policyAccountAlias = derivePolicyBindableAccountAlias(
      `sy***@e***（#${emailTag} · oauth2）`,
      "侧栏零人工验收主号",
    );
    const fakeColabState = path.join(tmpRoot, "fake-ui-colab-state.json");
    fs.writeFileSync(
      fakeColabState,
      JSON.stringify(
        {
          version: "0.8.1",
          email: syntheticEmail,
          authProvider: "oauth2",
          authError: null,
          balanceCu: 45.0,
          burnRatePerActive: 0.4,
          execCuDeduction: 0.14,
          nextEndpointSeq: 1,
          sessions: [],
          remoteFiles: {},
          uploadedFiles: [],
          invocations: [],
          execCountBySession: {},
          stoppedSessions: [],
          unrelatedSessionsStopped: 0,
          downloadAttempts: 0,
          behaviors: {},
        },
        null,
        2,
      ),
      "utf-8",
    );

    // Local 127.0.0.1 bridge endpoint (drives controlled mock responses & supports paid-key mutation)
    let injectPaidKeyMutation = false;
    const readBody = (req: http.IncomingMessage): Promise<Record<string, unknown>> =>
      new Promise((resolve, reject) => {
        let body = "";
        req.on("data", (c) => (body += String(c)));
        req.on("end", () => {
          try {
            resolve(body.trim() ? (JSON.parse(body) as Record<string, unknown>) : {});
          } catch (e) {
            reject(e);
          }
        });
        req.on("error", reject);
      });

    let panelHtml = "";
    const hostServer = http.createServer(async (req, res) => {
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && reqUrl.pathname === "/favicon.ico") {
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.method === "GET" && reqUrl.pathname === "/host.html") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(buildSimulatedHostHtml());
        return;
      }
      if (req.method === "GET" && reqUrl.pathname === "/panel.html") {
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy":
            "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:;",
        });
        res.end(panelHtml);
        return;
      }
      if (req.method === "POST" && reqUrl.pathname === "/__bridge__/observe") {
        const body = await readBody(req);
        const stage = String(body.stage ?? "pre_upload");
        const isPaid = stage === "pre_submit" && injectPaidKeyMutation;
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(
          JSON.stringify({
            accountAlias: policyAccountAlias,
            expectedAccountAlias: policyAccountAlias,
            accountChanged: false,
            selectedModel: "gemini-2.5-pro",
            pageMode: "playground_normal",
            observedPageUrl: "https://aistudio.google.com/prompts/new_chat",
            pageStructureVerified: true,
            loginChallengeDetected: false,
            sessionExpired: false,
            verificationChallengeDetected: false,
            billingIndicator: isPaid ? "paid_billing" : "free_tier",
            hasPaidApiKey: isPaid,
            hasLinkedBillingProject: isPaid,
            billingBadgeText: isPaid ? "Paid API Key · Billing Enabled" : "Free Tier",
            permitBindingReliable: true,
            antiDuplicateGuardAvailable: true,
            boundPermitNonce: stage === "pre_submit" ? String(body.permitNonce ?? "") : null,
            domControlsPresent: {
              promptInput: true,
              modelSelector: true,
              runButton: true,
              billingIndicator: true,
              attachmentInput: true,
            },
            sessionRef: "pg_ui_t17_sess_001",
          }),
        );
        return;
      }
      if (req.method === "POST" && reqUrl.pathname === "/__bridge__/fill") {
        const body = await readBody(req);
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(
          JSON.stringify({
            filled: true,
            attachedCount: Array.isArray(body.attachmentRealPaths)
              ? body.attachmentRealPaths.length
              : 0,
            boundPermitNonce: String(body.permitNonce ?? ""),
            sessionRef: "pg_ui_t17_sess_001",
          }),
        );
        return;
      }
      if (req.method === "POST" && reqUrl.pathname === "/__bridge__/submit") {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(
          JSON.stringify({
            status: "completed",
            remoteSessionRef: "pg_ui_t17_sess_001",
            completedAt: "2026-12-29T13:20:00.000Z",
            submitClickCount: 1,
            rawOutputText: JSON.stringify({
              characterFeatures: {
                summary: "翡翠斗篷配金扣",
                outfit: "翡翠斗篷与深蓝百褶裙",
                palette: ["#1e7a5c", "#d4af37"],
              },
              basePrompt: "consistent explorer character emerald cloak gold button",
              variations: [
                { title: "正面", compositionPrompt: "front pose" },
                { title: "侧面", compositionPrompt: "side pose" },
                { title: "背面", compositionPrompt: "back pose" },
                { title: "动态", compositionPrompt: "action pose" },
              ],
            }),
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end("Not Found");
    });

    await new Promise<void>((resolve) => hostServer.listen(0, "127.0.0.1", resolve));
    const port = (hostServer.address() as AddressInfo).port;
    const bridgeUrl = `http://127.0.0.1:${port}/__bridge__`;
    const hostUrl = `http://127.0.0.1:${port}/host.html`;

    const client = new Client(
      { name: "t17-ui-client", version: "2.43.1" },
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
      cwd,
      env: buildIsolatedEnv(cwd, {
        [LOOPBACK_PLAYGROUND_BRIDGE_ENV_KEY]: bridgeUrl,
        AI_HUB_FLOW_IMAGE_CLI_SCRIPT: fakeGflowCli,
        AI_HUB_COLAB_CLI_PATH: fakeColabCliPath,
        AI_HUB_COLAB_EXEC_DRIVER: "cli",
        AI_HUB_COLAB_TARGET_PLATFORM: "win32",
        FAKE_COLAB_STATE_FILE: fakeColabState,
      }),
      stderr: "pipe",
    });

    await client.connect(transport);
    const browser = await chromium.launch({
      executablePath: browserExecutable,
      headless: true,
      args: ["--no-sandbox", "--disable-gpu"],
    });

    try {
      const resource = await client.readResource({ uri: "ui://ai-hub/panel.html" });
      const htmlItem = resource.contents[0] as { text?: string };
      panelHtml = htmlItem.text ?? "";
      assert.ok(panelHtml.length > 1000);

      // 1. Open project, authorize 3-platform policy, sync observation, run zero-handoff 3-platform job
      const openRes = await client.callTool({
        name: "hub_open",
        arguments: { sessionId: "session_primary", workspacePath: workspace, projectAlias: "侧栏T17项目" },
      });
      assert.equal(openRes.isError, false);
      const projectId = (openRes.structuredContent as unknown as HubSnapshot).activeProject!.projectId;

      const propRes = await client.callTool({
        name: "hub_policy",
        arguments: {
          action: "propose",
          projectId,
          sessionId: "session_primary",
          reason: "T17 面板测试授权",
          changes: {
            accountAlias: policyAccountAlias,
            outputDirScope: "AIHub/outputs",
            allowedPlatforms: ["aistudio", "flow", "colab"],
            allowedActions: ["aistudio:analyze", "flow:generate_image", "colab:run_script"],
            addAllowedInputDirs: [{ path: refDir, label: "参考图" }],
            addApprovedScripts: [{ path: trialScriptPath, label: "试跑脚本", platform: "colab" }],
            aistudio: { modelLimits: { "gemini-2.5-pro": { accountCycleLimit: 10, projectLimit: 10, taskLimit: 5 } } },
            flow: {
              allowedCreditPools: ["daily_flow_credits"],
              flowCredits: { accountCycleLimit: 30, projectLimit: 30, taskLimit: 20 },
              imageCount: { accountCycleLimit: 12, projectLimit: 12, taskLimit: 6 },
            },
            colab: {
              windowsExecutionVerified: true,
              allowMixedBalancePool: true,
              allowedHardware: ["cpu"],
              cu: { accountCycleLimit: 10, projectLimit: 10, taskLimit: 5 },
              durationMinutes: { accountCycleLimit: 60, projectLimit: 60, taskLimit: 30 },
              maxConcurrentRuntimes: 1,
              minReclaimMarginMinutes: 2,
            },
          },
        },
      });
      const propData = propRes.structuredContent as {
        result: { proposal: { proposalId: string; basePolicyVersion: number } };
      };
      const pollForToken = await client.callTool({
        name: "hub_app_poll",
        arguments: { sessionId: "session_primary", refresh: true },
      });
      const token = (pollForToken.structuredContent as { snapshot: HubSnapshot }).snapshot.policy.pendingProposals.find(
        (p) => p.proposalId === propData.result.proposal.proposalId,
      )!.challengeToken;
      const confRes = await client.callTool({
        name: "hub_app_confirm_policy",
        arguments: {
          projectId,
          sessionId: "session_primary",
          proposalId: propData.result.proposal.proposalId,
          basePolicyVersion: propData.result.proposal.basePolicyVersion,
          challengeToken: token,
          decision: "approve",
        },
      });
      const confData = confRes.structuredContent as {
        result: { policyVersion: number };
        snapshot: HubSnapshot;
      };
      const approvedScriptId = confData.snapshot.policy.approvedScripts[0]!.scriptId;

      await client.callTool({
        name: "hub_handoff",
        arguments: {
          action: "sync_observation",
          projectId,
          sessionId: "session_primary",
          expectedAccountAlias: policyAccountAlias,
          accountAlias: policyAccountAlias,
          selectedModel: "gemini-2.5-pro",
          pageMode: "playground_normal",
          observedPageUrl: "https://aistudio.google.com/prompts/new_chat",
          pageStructureVerified: true,
          billingIndicator: "free_tier",
          hasPaidApiKey: false,
        },
      });

      const planRes = await client.callTool({
        name: "hub_plan",
        arguments: {
          projectId,
          sessionId: "session_primary",
          goal: "侧栏展示零人工接手三平台闭环与双层诚实裁决",
          outputDir: "AIHub/outputs",
          expandPerImage: true,
          steps: [
            {
              stepId: "analyze_char",
              title: "AI Studio 自动分析",
              platform: "aistudio",
              action: "aistudio:analyze",
              modelId: "gemini-2.5-pro",
              inputs: [heroRefPath],
              submissionCount: 1,
              handoffMode: "auto_or_handoff",
              executionChannel: "playground_auto",
              expectedVariationCount: 4,
            },
            {
              stepId: "gen_refs",
              title: "Flow 生成 4 图",
              platform: "flow",
              action: "flow:generate_image",
              dependsOn: ["analyze_char"],
              modelId: "imagen-4",
              aspectRatio: "3:4",
              outputWidth: 96,
              outputHeight: 128,
              count: 4,
              creditPool: "daily_flow_credits",
              creditsPerItemUpperBound: 2,
              provider: "flow",
              inputs: [heroRefPath],
              prompt: "placeholder",
            },
            {
              stepId: "colab_trial",
              title: "Colab 试跑与释放",
              platform: "colab",
              action: "colab:run_script",
              dependsOn: ["gen_refs"],
              scriptId: approvedScriptId,
              hardware: "cpu",
              maxDurationMinutes: 6,
              reclaimMarginMinutes: 2,
              scriptTimeoutMinutes: 3,
              cuRateUpperBound: 1.0,
              executionChannel: "colab_cli",
            },
          ],
        },
      });
      const planId = (planRes.structuredContent as { plan: PlanPreviewResult }).plan.planId;

      const subRes = await client.callTool({
        name: "hub_submit",
        arguments: {
          projectId,
          sessionId: "session_primary",
          planId,
          policyVersion: confData.result.policyVersion,
          requestKey: "t17-ui-zero-handoff-job",
        },
      });
      assert.equal(subRes.isError, false);
      const job = (subRes.structuredContent as { result: { job: JobDetailView } }).result.job;
      assert.equal(job.status, "completed");

      // Also submit a 2nd job with paid-key mutation so Tasks tab renders BOTH zero-handoff AND downgraded cards!
      injectPaidKeyMutation = true;
      const sub2Res = await client.callTool({
        name: "hub_submit",
        arguments: {
          projectId,
          sessionId: "session_primary",
          planId,
          policyVersion: confData.result.policyVersion,
          requestKey: "t17-ui-downgraded-job",
        },
      });
      assert.equal(sub2Res.isError, false);
      const downgradedJob = (sub2Res.structuredContent as { result: { job: JobDetailView } }).result.job;
      assert.equal(downgradedJob.status, "waiting_handoff");

      // 2. Load bundled panel.html in real headless Chromium under strict default CSP
      const context = await browser.newContext({ viewport: { width: 860, height: 700 } });
      const page = await context.newPage();
      const consoleErrors: string[] = [];
      const pageErrors: string[] = [];
      page.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
      });
      page.on("pageerror", (err) => pageErrors.push(err.message));

      await page.exposeFunction(
        "__mcpCallTool",
        async (name: string, args: Record<string, unknown>) => {
          return client.callTool({ name, arguments: args });
        },
      );

      const initialResult = await client.callTool({
        name: "hub_open",
        arguments: { sessionId: "session_primary", projectId },
      });
      await page.goto(hostUrl, { waitUntil: "domcontentloaded" });
      await page.evaluate((res) => {
        (window as unknown as { __hostBridge: { pendingInitialResult: unknown } }).__hostBridge.pendingInitialResult =
          res;
      }, initialResult);

      const frame = page.frameLocator("#mcp-app-frame");
      await frame.locator('[data-testid="overview-autonomy-status-card"]').waitFor({ timeout: 8000 });

      // Overview tab assertions: dual-layer badges & NEVER claiming real online pass!
      const overviewControlledText = await frame
        .locator('[data-testid="overview-controlled-autonomy-badge"]')
        .innerText();
      const overviewRealText = await frame
        .locator('[data-testid="overview-real-autonomy-badge"]')
        .innerText();
      assert.ok(overviewControlledText.includes("受控本地多进程零人工接手闭环：已验证通过"));
      assert.ok(overviewRealText.includes("未通过 / NOT_RUN"));

      // Switch to Tasks tab via keyboard ArrowRight!
      await frame.locator("#tab-overview").focus();
      await page.keyboard.press("ArrowRight");
      await frame.locator(`[data-testid="delivery-autonomy-verdict-${job.jobId}"]`).waitFor({ timeout: 5000 });

      const pipelineText = await frame.locator(`[data-testid="workflow-pipeline-bar-${job.jobId}"]`).innerText();
      assert.ok(pipelineText.includes("自动网页分析完成"));
      assert.ok(pipelineText.includes("4/4 张互异合格"));
      assert.ok(pipelineText.includes("Colab 开机次数：1"));

      const verdictText = await frame.locator(`[data-testid="delivery-autonomy-verdict-${job.jobId}"]`).innerText();
      assert.ok(verdictText.includes("受控零人工接手闭环：已验证通过"));
      assert.ok(verdictText.includes("真实在线三平台自主：未通过 / NOT_RUN"));
      assert.ok(verdictText.includes("independent_test_budget"));
      assert.ok(verdictText.includes("aistudio_real_online_loop"));
      assert.ok(verdictText.includes("flow_real_online_loop"));
      assert.ok(verdictText.includes("colab_real_online_loop"));

      const breakdownText = await frame
        .locator(`[data-testid="delivery-step-breakdown-${job.jobId}"]`)
        .innerText();
      assert.ok(breakdownText.includes("人工网页接手导入 0 步"));
      assert.ok(breakdownText.includes("自动执行 6 步"));

      // Verify downgraded management-edition job card renders explicit downgrade notice!
      const downgradeNotice = await frame
        .locator(`[data-testid="workflow-downgrade-notice-${downgradedJob.jobId}"]`)
        .innerText();
      assert.ok(downgradeNotice.includes("已降级为管理版三平台工作流"));

      // Switch to Budget tab via keyboard ArrowRight!
      await frame.locator("#tab-tasks").focus();
      await page.keyboard.press("ArrowRight");
      await frame.locator('[data-testid="budget-real-autonomy-verdict"]').waitFor({ timeout: 5000 });

      const budgetBadgeText = await frame.locator('[data-testid="budget-real-autonomy-badge"]').innerText();
      assert.ok(budgetBadgeText.includes("未通过 / NOT_RUN"));
      for (const prereqId of [
        "independent_test_budget",
        "aistudio_real_online_loop",
        "flow_real_online_loop",
        "colab_real_online_loop",
      ]) {
        const text = await frame.locator(`[data-testid="budget-prereq-${prereqId}"]`).innerText();
        assert.ok(text.includes("[未勾选 / NOT_RUN]"), `Expected unchecked NOT_RUN for ${prereqId}`);
      }

      // 3. Responsive 320 / 375 / 860 px zero horizontal overflow across ALL 3 tabs!
      const iframeHandle = await page.locator("#mcp-app-frame").elementHandle();
      const contentFrame = await iframeHandle!.contentFrame();
      assert.ok(contentFrame);

      for (const width of [320, 375, 860]) {
        await page.setViewportSize({ width, height: 700 });
        for (const tabId of ["tab-overview", "tab-tasks", "tab-budget"]) {
          await frame.locator(`#${tabId}`).click();
          await page.waitForTimeout(80);
          const metrics = await contentFrame.evaluate(() => ({
            scrollWidth: document.documentElement.scrollWidth,
            clientWidth: document.documentElement.clientWidth,
          }));
          assert.ok(
            metrics.scrollWidth <= metrics.clientWidth + 1,
            `Horizontal overflow at ${width}px on ${tabId}: scrollWidth=${metrics.scrollWidth} > clientWidth=${metrics.clientWidth}`,
          );
        }
      }

      assert.deepEqual(consoleErrors, [], `Unexpected console errors: ${consoleErrors.join("; ")}`);
      assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join("; ")}`);
      await context.close();
    } finally {
      await browser.close().catch(() => undefined);
      await transport.close().catch(() => undefined);
      await new Promise<void>((resolve) => hostServer.close(() => resolve()));
      try {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      } catch {
        // ignore transient lock
      }
    }
  });
});
