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
  derivePolicyBindableAccountAlias,
  encodeValidPng,
  recordControlledVerificationEvidenceForTest,
} from "../../src/adapters/index.js";
import { HubDatabase } from "../../src/storage/index.js";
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
    credits_per_item: 2,
    available_credits: 50
  }));
  process.exit(0);
}

if (cmd === "image t2i" || cmd === "image i2i") {
  const itemIdx = Number(getFlag("--item-index") || "1");
  const outPath = getFlag("--output");
  if (state.disconnectOnItem === itemIdx) {
    console.error("ECONNRESET after submit");
    console.log(JSON.stringify({ status: "disconnected", receipt_lost: true, remote_id: "t15_ui_flow_" + itemIdx }));
    process.exit(1);
  }
  const bytes = makePng(96, 128, 700 + itemIdx);
  fs.writeFileSync(outPath, bytes);
  console.log(JSON.stringify({
    provider: "flow",
    remote_id: "t15_ui_flow_" + itemIdx,
    remote_artifact_ref: "t15_ui_flow_" + itemIdx + "#png",
    credit_pool: "daily_flow_credits",
    actual_credits: 2,
    settlement_source: "platform_verified"
  }));
  process.exit(0);
}

if (cmd === "media status") {
  const remoteId = getFlag("--id") || "t15_ui_flow_3";
  console.log(JSON.stringify({
    provider: "flow",
    state: "succeeded",
    remote_id: remoteId,
    remote_artifact_ref: remoteId + "#png",
    credit_pool: "daily_flow_credits",
    actual_credits: 2,
    settlement_source: "platform_verified"
  }));
  process.exit(0);
}

if (cmd === "media download") {
  const ref = getFlag("--id") || "t15_ui_flow_3#png";
  const outPath = getFlag("--output");
  const m = /_(\\d+)#/.exec(ref);
  const idx = m ? Number(m[1]) : 3;
  const bytes = makePng(96, 128, 700 + idx);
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
  <title>Simulated Antigravity Host (T15)</title>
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

describe("T15 Real Chromium UI Bridge: Three-platform tracking, panel handoff import, keyboard reconcile on image #3, delivery manifest card, and 320/375/860px zero overflow", () => {
  it("tracks the same 3-platform jobId across conversation & side panel, imports 4 variations in panel, reconciles #3 via keyboard into Colab trial, displays honest delivery manifest card, and passes 320/375/860px zero-overflow & CSP checks", async () => {
    const browserExecutable = findLocalChromiumExecutable();
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-t15-ui-"));
    const dataDir = path.join(tmpRoot, "data");
    const isolatedCwd = path.join(tmpRoot, "cwd");
    const workspace = path.join(tmpRoot, "ws-ui-t15");
    const refDir = path.join(workspace, "refs");
    const scriptsDir = path.join(workspace, "scripts");
    fs.mkdirSync(isolatedCwd, { recursive: true });
    fs.mkdirSync(refDir, { recursive: true });
    fs.mkdirSync(scriptsDir, { recursive: true });

    const heroRefPath = path.join(refDir, "hero.png");
    fs.writeFileSync(heroRefPath, encodeValidPng(64, 64, 42));
    const trialScriptPath = path.join(scriptsDir, "smoke_trial.py");
    fs.writeFileSync(trialScriptPath, 'print("ui t15 smoke trial")\n', "utf-8");

    const fakeGflowCli = path.join(tmpRoot, "fake-ui-gflow.mjs");
    const fakeGflowState = path.join(tmpRoot, "fake-ui-gflow-state.json");
    writeFakeUiGflowCli(fakeGflowCli);
    fs.writeFileSync(fakeGflowState, JSON.stringify({ disconnectOnItem: 3 }), "utf-8");

    const fakeColabState = path.join(tmpRoot, "fake-ui-colab-state.json");
    const syntheticEmail = "synthetic.t15.ui@example.com";
    const emailTag = crypto
      .createHash("sha256")
      .update(syntheticEmail.toLowerCase())
      .digest("hex")
      .slice(0, 4);
    const policyAccountAlias = derivePolicyBindableAccountAlias(
      `sy***@e***（#${emailTag} · oauth2）`,
      "侧栏三平台主号",
    );
    fs.writeFileSync(
      fakeColabState,
      JSON.stringify(
        {
          version: "0.8.1",
          email: syntheticEmail,
          authProvider: "oauth2",
          authError: null,
          balanceCu: 40.0,
          burnRatePerActive: 0.4,
          execCuDeduction: 0.12,
          nextEndpointSeq: 1,
          sessions: [
            {
              sessionName: "other-ui-notebook",
              endpoint: "m-s-ext-9001",
              hardware: "T4",
              machineShape: "Standard",
              variant: "GPU",
              hasLocalRecord: true,
              isUnrelated: true,
              statusText: "IDLE",
            },
            {
              sessionName: "unknown-ui-session",
              endpoint: "m-s-unk-9002",
              hardware: "CPU",
              machineShape: "Standard",
              variant: "DEFAULT",
              hasLocalRecord: false,
              isUnrelated: true,
              statusText: "IDLE",
            },
          ],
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
        upper.startsWith("AI_HUB_FLOW_") ||
        upper.startsWith("AI_HUB_COLAB_")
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
    isolatedEnv.AI_HUB_FLOW_IMAGE_CLI_SCRIPT = fakeGflowCli;
    isolatedEnv.AI_HUB_FLOW_LEGACY_COMPAT_MODE = "legacy_0_2";
    isolatedEnv.FAKE_UI_GFLOW_STATE = fakeGflowState;
    isolatedEnv.AI_HUB_COLAB_CLI_PATH = fakeColabCliPath;
    isolatedEnv.AI_HUB_COLAB_VERIFY_MODE = "controlled_fake_cli";
    isolatedEnv.AI_HUB_COLAB_EXEC_DRIVER = "cli";
    isolatedEnv.AI_HUB_COLAB_TARGET_PLATFORM = "win32";
    isolatedEnv.AI_HUB_COLAB_CONTROL_TIMEOUT_MS = "5000";
    isolatedEnv.AI_HUB_COLAB_PROVISION_TIMEOUT_MS = "5000";
    isolatedEnv.AI_HUB_COLAB_TRANSFER_TIMEOUT_MS = "5000";
    isolatedEnv.AI_HUB_COLAB_EXEC_TIMEOUT_MS = "6000";
    isolatedEnv.AI_HUB_COLAB_STOP_TIMEOUT_MS = "5000";
    isolatedEnv.FAKE_COLAB_STATE_FILE = fakeColabState;

    const client = new Client(
      { name: "antigravity-t15-ui-test", version: "2.43.1" },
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

    const panelRes = await client.readResource({ uri: "ui://ai-hub/panel.html" });
    const panelHtml =
      "text" in panelRes.contents[0]! && typeof panelRes.contents[0]!.text === "string"
        ? panelRes.contents[0]!.text
        : "";
    assert.ok(panelHtml.length > 1000);

    // Prepare project, 3-platform policy, plan, and submit from conversation side
    const openRes = await client.callTool({
      name: "hub_open",
      arguments: { workspacePath: workspace, projectAlias: "右侧栏三平台项目", tab: "tasks" },
    });
    const projectId = (openRes.structuredContent as unknown as HubSnapshot).activeProject!.projectId;

    const propRes = await client.callTool({
      name: "hub_policy",
      arguments: {
        action: "propose",
        projectId,
        reason: "UI 测试授权三平台串联预算",
        changes: {
          accountAlias: policyAccountAlias,
          outputDirScope: "AIHub/outputs",
          allowedPlatforms: ["aistudio", "flow", "colab"],
          allowedActions: ["aistudio:analyze", "flow:generate_image", "colab:run_script"],
          addAllowedInputDirs: [{ path: refDir, label: "参考素材" }],
          addApprovedScripts: [{ path: trialScriptPath, label: "试跑脚本", platform: "colab" }],
          aistudio: {
            modelLimits: {
              "gemini-2.5-pro": { accountCycleLimit: 10, projectLimit: 10, taskLimit: 5 },
            },
          },
          flow: {
            flowCredits: { accountCycleLimit: 20, projectLimit: 20, taskLimit: 20 },
            imageCount: { accountCycleLimit: 10, projectLimit: 10, taskLimit: 6 },
            allowedCreditPools: ["daily_flow_credits"],
          },
          colab: {
            cu: { accountCycleLimit: 5, projectLimit: 5, taskLimit: 2, safetyMargin: 0.2 },
            durationMinutes: { accountCycleLimit: 60, projectLimit: 60, taskLimit: 15 },
            maxConcurrentRuntimes: 1,
            allowMixedBalancePool: true,
            allowedHardware: ["cpu"],
            windowsExecutionVerified: true,
            minReclaimMarginMinutes: 2,
          },
        },
      },
    });
    {
      const seedDb = new HubDatabase(dataDir);
      recordControlledVerificationEvidenceForTest(seedDb, {
        projectId,
        accountAlias: policyAccountAlias,
        executablePath: fakeColabCliPath,
        cliVersion: "0.8.1",
        verificationMode: "controlled_fake_cli",
      });
      seedDb.close();
    }
    const proposal = (propRes.structuredContent as {
      result: { proposal: { proposalId: string; basePolicyVersion: number } };
    }).result.proposal;
    const pollForTok = await client.callTool({ name: "hub_app_poll", arguments: { refresh: true } });
    const tok = (pollForTok.structuredContent as { snapshot: HubSnapshot }).snapshot.policy.pendingProposals.find(
      (p) => p.proposalId === proposal.proposalId,
    )!.challengeToken;
    const confirmRes = await client.callTool({
      name: "hub_app_confirm_policy",
      arguments: {
        projectId,
        proposalId: proposal.proposalId,
        basePolicyVersion: proposal.basePolicyVersion,
        challengeToken: tok,
        decision: "approve",
      },
    });
    const confirmData = confirmRes.structuredContent as {
      result: { policyVersion: number };
      snapshot: HubSnapshot;
    };
    const approvedScriptId = confirmData.snapshot.policy.approvedScripts[0]!.scriptId;

    const planRes = await client.callTool({
      name: "hub_plan",
      arguments: {
        projectId,
        goal: "三平台角色特征分析、四张参考图与 Colab 训练试跑",
        steps: [
          {
            stepId: "analyze_char",
            title: "AI Studio 特征分析",
            platform: "aistudio",
            action: "aistudio:analyze",
            modelId: "gemini-2.5-pro",
            inputs: [heroRefPath],
            submissionCount: 1,
            handoffMode: "manual_handoff",
            expectedVariationCount: 4,
          },
          {
            stepId: "gen_refs",
            title: "Flow 生成 4 张参考图",
            platform: "flow",
            action: "flow:generate_image",
            dependsOn: ["analyze_char"],
            modelId: "imagen-4",
            aspectRatio: "3:4",
            outputWidth: 96,
            outputHeight: 128,
            count: 4,
            inputs: [heroRefPath],
            creditPool: "daily_flow_credits",
            creditsPerItemUpperBound: 2,
            provider: "flow",
          },
          {
            stepId: "colab_trial",
            title: "Colab 检查训练集并试跑",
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
    const plan = (planRes.structuredContent as { plan: PlanPreviewResult }).plan;
    assert.equal(plan.canDispatch, true);

    const submitRes = await client.callTool({
      name: "hub_submit",
      arguments: {
        projectId,
        planId: plan.planId,
        policyVersion: confirmData.result.policyVersion,
        requestKey: "t15-ui-e2e-req-1",
      },
    });
    const submittedJob = (submitRes.structuredContent as { result: { job: JobDetailView } }).result.job;
    const jobId = submittedJob.jobId;
    assert.equal(submittedJob.status, "waiting_handoff");

    const openFinal = await client.callTool({
      name: "hub_open",
      arguments: { projectId, tab: "tasks" },
    });

    // Spin up strict-CSP local HTTP server for the SEP-1865 host bridge
    const hostHtml = buildSimulatedHostHtml();
    const httpServer = http.createServer((req, res) => {
      if (req.url === "/panel.html") {
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy":
            "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none';",
        });
        res.end(panelHtml);
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(hostHtml);
    });

    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", () => resolve()));
    const port = (httpServer.address() as AddressInfo).port;
    const browser = await chromium.launch({ executablePath: browserExecutable, headless: true });

    try {
      const context = await browser.newContext({ viewport: { width: 860, height: 700 } });
      const page = await context.newPage();
      const consoleErrors: string[] = [];
      const pageErrors: string[] = [];
      page.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
      });
      page.on("pageerror", (err) => pageErrors.push(String(err)));

      await page.exposeFunction(
        "__mcpCallTool",
        async (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args }),
      );
      await page.addInitScript((initialToolResult: unknown) => {
        (window as unknown as { __initialResult?: unknown }).__initialResult = initialToolResult;
      }, openFinal);

      await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded" });
      await page.evaluate(() => {
        const win = window as unknown as {
          __hostBridge: { pendingInitialResult: unknown };
          __initialResult: unknown;
        };
        win.__hostBridge.pendingInitialResult = win.__initialResult;
      });

      const frame = page.frameLocator("#mcp-app-frame");
      await frame.locator(`[data-testid="job-card-${jobId}"]`).waitFor({ timeout: 10_000 });

      // 1. Verify same jobId tracked in side panel with 0/4 unique images
      const pipelineBar = frame.locator(`[data-testid="workflow-pipeline-bar-${jobId}"]`);
      await pipelineBar.waitFor({ timeout: 10_000 });
      const barText1 = await pipelineBar.innerText();
      assert.ok(barText1.includes("0/4"));

      // 2. Paste valid 4-variation AI Studio JSON into panel handoff textarea and click import!
      const validJson = JSON.stringify(
        {
          jobId,
          stepId: "analyze_char",
          characterFeatures: {
            summary: "银发风衣角色",
            outfit: "深蓝长风衣与金扣腰带",
            palette: ["#1E3A5F", "#D9A441", "#ECEFF4"],
          },
          basePrompt: "Consistent character reference sheet",
          variations: [
            { index: 1, title: "正面立绘", compositionPrompt: "Front neutral full body" },
            { index: 2, title: "侧面半身", compositionPrompt: "Side three-quarter medium shot" },
            { index: 3, title: "背面细节", compositionPrompt: "Back view outfit details" },
            { index: 4, title: "动态姿势", compositionPrompt: "Dynamic action stride pose" },
          ],
        },
        null,
        2,
      );
      await frame.locator('[data-testid="handoff-import-textarea-analyze_char"]').fill(validJson);
      await frame.locator('[data-testid="btn-import-handoff-analyze_char"]').click();

      // 3. Flow #1, #2 succeed -> #3 disconnects -> panel shows reconciling AND 2/4 unique images!
      await frame.locator(`[data-testid="btn-reconcile-job-${jobId}"]`).waitFor({ timeout: 30_000 });
      const barText2 = await pipelineBar.innerText();
      assert.ok(barText2.includes("2/4"));

      // 4. Trigger keyboard reconcile (focus + Enter) -> recovers #3, completes #4, passes gate into Colab trial & release!
      const reconcileBtn = frame.locator(`[data-testid="btn-reconcile-job-${jobId}"]`);
      // The import snapshot can render while its controls are still disabled.
      // Target the enabled button so Enter cannot land on the previous input.
      const ready = reconcileBtn.and(frame.locator("button:enabled"));
      await ready.waitFor({ timeout: 10_000 });
      await ready.press("Enter");

      // Wait for delivery manifest card to render with "训练试跑通过"!
      const deliveryCard = frame.locator(`[data-testid="delivery-manifest-card-${jobId}"]`);
      await deliveryCard.waitFor({ timeout: 45_000 });
      const deliveryText = await deliveryCard.innerText();
      assert.ok(deliveryText.includes("训练试跑通过"));
      assert.ok(deliveryText.includes("后端已核实释放"));
      assert.ok(deliveryText.includes("人工 1 步"));

      // Verify fake Colab state: exact 1 new, 1 stop, 0 unrelated stops
      const colabState = JSON.parse(fs.readFileSync(fakeColabState, "utf-8"));
      assert.equal(
        (colabState.invocations as Array<{ sub: string }>).filter((i) => i.sub === "new").length,
        1,
      );
      assert.equal(colabState.unrelatedSessionsStopped, 0);
      assert.equal(colabState.sessions.length, 2);

      // 5. Verify zero horizontal overflow across 320px, 375px, 860px across 0.2 views!
      for (const width of [320, 375, 860]) {
        await page.setViewportSize({ width, height: 700 });
        for (const tabSel of ["#tab-overview", "#tab-colab", "#tab-flow", "#tab-aistudio", "#btn-nav-tasks", "#btn-nav-settings"]) {
          await frame.locator(tabSel).click();
          await page.waitForTimeout(60);

          const overflow = await frame.locator("html").evaluate((el) => ({
            scrollWidth: el.scrollWidth,
            clientWidth: el.clientWidth,
          }));
          assert.ok(
            overflow.scrollWidth <= overflow.clientWidth + 1,
            `Viewport ${width}px ${tabSel} horizontal overflow: scrollWidth=${overflow.scrollWidth} > clientWidth=${overflow.clientWidth}`,
          );
        }
      }

      assert.equal(consoleErrors.length, 0, `Console errors: ${consoleErrors.join(" | ")}`);
      assert.equal(pageErrors.length, 0, `Page errors: ${pageErrors.join(" | ")}`);
      await context.close();
    } finally {
      await browser.close();
      await new Promise<void>(resolve => httpServer.close(() => resolve()));
      await client.close();
      await transport.close();
      await fs.promises.rm(tmpRoot, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 });
    }
  });
});
