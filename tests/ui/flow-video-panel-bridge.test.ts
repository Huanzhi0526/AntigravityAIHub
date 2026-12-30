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

function writeFakeUiFlowVideoCli(scriptPath: string): void {
  const code = `import crypto from "node:crypto";
import fs from "node:fs";

const stateFile = process.env.FAKE_UI_VIDEO_STATE;
const argv = process.argv.slice(2);
function getFlag(flag) {
  const idx = argv.indexOf(flag);
  return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : null;
}

function makeBox(type, payload) {
  const out = Buffer.alloc(8 + payload.length);
  out.writeUInt32BE(out.length, 0);
  out.write(type, 4, 4, "ascii");
  payload.copy(out, 8);
  return out;
}

function makeValidMp4(seed, durationSeconds, payloadBytes) {
  const ftypPayload = Buffer.alloc(16);
  ftypPayload.write("isom", 0, 4, "ascii");
  ftypPayload.writeUInt32BE(0x200, 4);
  ftypPayload.write("isom", 8, 4, "ascii");
  ftypPayload.write("mp42", 12, 4, "ascii");
  const ftyp = makeBox("ftyp", ftypPayload);

  const mvhdPayload = Buffer.alloc(100);
  mvhdPayload.writeUInt32BE(1000, 12);
  mvhdPayload.writeUInt32BE(Math.max(1, durationSeconds) * 1000, 16);
  const mvhd = makeBox("mvhd", mvhdPayload);

  const tkhdPayload = Buffer.alloc(84);
  tkhdPayload.writeUInt32BE(1, 12);
  const trak = makeBox("trak", makeBox("tkhd", tkhdPayload));
  const moov = makeBox("moov", Buffer.concat([mvhd, trak]));

  const media = Buffer.alloc(payloadBytes);
  for (let i = 0; i < payloadBytes; i += 1) {
    media[i] = (i * 23 + seed * 41) & 0xff;
  }
  const mdat = makeBox("mdat", media);
  return Buffer.concat([ftyp, moov, mdat]);
}

const state = JSON.parse(fs.readFileSync(stateFile, "utf-8"));
const cmd = argv[0] + " " + argv[1];
const model = getFlag("--model") || "veo-3-fast";
const durNum = Number.parseInt(getFlag("--duration") || "5s", 10) || 5;
const resolution = getFlag("--resolution") || "720p";
const aspect = getFlag("--aspect") || "16:9";

if (cmd === "video quote") {
  console.log(JSON.stringify({
    provider: "flow",
    credit_pool: "daily_flow_credits",
    credit_pool_verified: true,
    credits_per_item: state.creditsPerItem ?? 10,
    available_credits: 100,
    model,
    duration_seconds: durNum,
    resolution,
    aspect_ratio: aspect
  }));
  process.exit(0);
}

if (cmd === "video t2v" || cmd === "video i2v") {
  const remoteId = state.nextRemoteId || "ui_vid_remote_1";
  console.log(JSON.stringify({
    provider: "flow",
    status: "queued",
    remote_id: remoteId,
    remote_artifact_ref: remoteId + "#mp4",
    credit_pool: "daily_flow_credits",
    quoted_credits: state.creditsPerItem ?? 10,
    progress_percent: 12
  }));
  process.exit(0);
}

if (cmd === "video status") {
  const remoteId = getFlag("--id") || "ui_vid_remote_1";
  if (state.statusMode === "delayed_stay_rendering") {
    console.log(JSON.stringify({
      provider: "flow",
      state: "rendering",
      remote_id: remoteId,
      progress_percent: 58
    }));
    process.exit(0);
  }
  console.log(JSON.stringify({
    provider: "flow",
    state: "succeeded",
    remote_id: remoteId,
    remote_artifact_ref: remoteId + "#mp4",
    credit_pool: "daily_flow_credits",
    actual_credits: state.creditsPerItem ?? 10,
    settlement_source: "platform_verified",
    progress_percent: 100
  }));
  process.exit(0);
}

if (cmd === "media download") {
  const ref = getFlag("--id") || "ui_vid_remote_1#mp4";
  const outPath = getFlag("--output");
  const valid = makeValidMp4(707, 5, 320);
  if (state.downloadMode === "truncated_mp4") {
    fs.writeFileSync(outPath, valid.subarray(0, valid.length - 48));
    console.log(JSON.stringify({
      provider: "flow",
      remote_artifact_ref: ref,
      expected_size_bytes: valid.length,
      expected_sha256: crypto.createHash("sha256").update(valid).digest("hex")
    }));
    process.exit(0);
  }
  fs.writeFileSync(outPath, valid);
  console.log(JSON.stringify({
    provider: "flow",
    remote_artifact_ref: ref,
    expected_size_bytes: valid.length,
    expected_sha256: crypto.createHash("sha256").update(valid).digest("hex")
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
  <title>Simulated Antigravity Host (T12)</title>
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

describe("T12 Real Chromium UI Bridge: Flow video 4D spec, quote, remoteId, waiting stage, in-flight risk warning, keyboard reconcile/redownload, and 320/375/860px zero overflow", () => {
  it("renders Flow video items in Overview & Tasks tabs, executes keyboard redownload & reconcile, and maintains zero overflow at 320/375/860px", async () => {
    const browserExecutable = findLocalChromiumExecutable();
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-t12-ui-"));
    const dataDir = path.join(tmpRoot, "data");
    const isolatedCwd = path.join(tmpRoot, "cwd");
    const workspace = path.join(tmpRoot, "ws-ui-flow-video");
    const refDir = path.join(workspace, "refs");
    fs.mkdirSync(isolatedCwd, { recursive: true });
    fs.mkdirSync(refDir, { recursive: true });
    const startFrame = path.join(refDir, "frame0.png");
    fs.writeFileSync(startFrame, encodeValidPng(64, 64, 19));

    const fakeCli = path.join(tmpRoot, "fake-ui-flow-video.mjs");
    const fakeState = path.join(tmpRoot, "fake-ui-video-state.json");
    writeFakeUiFlowVideoCli(fakeCli);
    fs.writeFileSync(
      fakeState,
      JSON.stringify({
        creditsPerItem: 10,
        statusMode: "delayed_stay_rendering",
        nextRemoteId: "ui_vid_delay_01",
      }),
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
    isolatedEnv.AI_HUB_FLOW_VIDEO_CLI_SCRIPT = fakeCli;
    isolatedEnv.AI_HUB_FLOW_LEGACY_COMPAT_MODE = "legacy_0_2";
    isolatedEnv.AI_HUB_FLOW_VIDEO_POLL_INTERVAL_MS = "15";
    isolatedEnv.AI_HUB_FLOW_VIDEO_MAX_POLLS = "2";
    isolatedEnv.FAKE_UI_VIDEO_STATE = fakeState;

    const client = new Client(
      { name: "antigravity-t12-ui-test", version: "2.43.1" },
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
        arguments: { workspacePath: workspace, projectAlias: "Flow视频面板验收", tab: "overview" },
      });
      const projectId = (openRes.structuredContent as unknown as HubSnapshot).activeProject!.projectId;

      // Authorize Flow video budget + ref dir
      const propRes = await client.callTool({
        name: "hub_policy",
        arguments: {
          action: "propose",
          projectId,
          reason: "Flow 视频面板验收预算",
          changes: {
            accountAlias: "Flow视频面板号",
            allowedPlatforms: ["flow"],
            allowedActions: ["flow:generate_video"],
            addAllowedInputDirs: [{ path: refDir, label: "首帧素材" }],
            flow: {
              flowCredits: { accountCycleLimit: 60, projectLimit: 60, taskLimit: 25, safetyMargin: 0 },
              videoCount: { accountCycleLimit: 10, projectLimit: 10, taskLimit: 3, safetyMargin: 0 },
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

      // Job 1: Delayed receipt video -> reconciling with remoteId, rendering stage & in-flight risk warning
      const planDelay = (
        (
          await client.callTool({
            name: "hub_plan",
            arguments: {
              projectId,
              goal: "右侧栏延迟回执视频待核对",
              steps: [
                {
                  stepId: "ui_vid_delayed",
                  title: "延迟回执视频",
                  platform: "flow",
                  action: "flow:generate_video",
                  modelId: "veo-3-fast",
                  durationSeconds: 5,
                  resolution: "720p",
                  aspectRatio: "16:9",
                  count: 1,
                  inputs: [startFrame],
                  creditPool: "daily_flow_credits",
                  creditsPerItemUpperBound: 10,
                },
              ],
            },
          })
        ).structuredContent as { plan: PlanPreviewResult }
      ).plan;

      const subDelay = (
        (
          await client.callTool({
            name: "hub_submit",
            arguments: {
              projectId,
              planId: planDelay.planId,
              policyVersion: 1,
              requestKey: "ui-flow-video-delayed",
            },
          })
        ).structuredContent as { result: { job: JobDetailView } }
      ).result.job;
      assert.equal(subDelay.status, "reconciling");

      // Job 2: Corrupted/truncated MP4 download -> redownload_needed
      fs.writeFileSync(
        fakeState,
        JSON.stringify({
          creditsPerItem: 10,
          statusMode: "ready",
          downloadMode: "truncated_mp4",
          nextRemoteId: "ui_vid_corrupt_02",
        }),
        "utf-8",
      );
      const planCorrupt = (
        (
          await client.callTool({
            name: "hub_plan",
            arguments: {
              projectId,
              goal: "右侧栏损坏 MP4 补下载",
              steps: [
                {
                  stepId: "ui_vid_corrupt",
                  title: "损坏视频核验",
                  platform: "flow",
                  action: "flow:generate_video",
                  modelId: "veo-3-fast",
                  durationSeconds: 5,
                  resolution: "720p",
                  aspectRatio: "16:9",
                  count: 1,
                  prompt: "海面日出航拍",
                  creditPool: "daily_flow_credits",
                  creditsPerItemUpperBound: 10,
                },
              ],
            },
          })
        ).structuredContent as { plan: PlanPreviewResult }
      ).plan;

      const subCorrupt = (
        (
          await client.callTool({
            name: "hub_submit",
            arguments: {
              projectId,
              planId: planCorrupt.planId,
              policyVersion: 1,
              requestKey: "ui-flow-video-corrupt",
            },
          })
        ).structuredContent as { result: { job: JobDetailView } }
      ).result.job;
      assert.equal(subCorrupt.status, "reconciling");

      // Switch fake CLI to healthy ready + valid MP4 for keyboard recovery actions!
      fs.writeFileSync(
        fakeState,
        JSON.stringify({
          creditsPerItem: 10,
          statusMode: "ready",
          downloadMode: "valid",
        }),
        "utf-8",
      );

      // Serve real bundled panel.html under strict default CSP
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
        (
          window as unknown as { __hostBridge: { pendingInitialResult: unknown } }
        ).__hostBridge.pendingInitialResult = initialResult;
      }, latestOpen);

      const frame = page.frameLocator("#mcp-app-frame");

      // 1. Verify Job 1 (delayed receipt) shows 4D spec, quote, remoteId, rendering stage & in-flight risk warning
      await frame.getByTestId("job-flow-video-ui_vid_delayed").waitFor({ state: "visible", timeout: 10000 });
      const specText = await frame.getByTestId("job-flow-video-spec-ui_vid_delayed").innerText();
      assert.ok(specText.includes("veo-3-fast"));
      assert.ok(specText.includes("5s"));
      assert.ok(specText.includes("720p"));
      const quoteText = await frame.getByTestId("job-flow-video-quote-ui_vid_delayed").innerText();
      assert.ok(quoteText.includes("10 积分"));
      const remoteText = await frame.getByTestId("job-flow-video-remote-ui_vid_delayed").innerText();
      assert.ok(remoteText.includes("ui_vid_delay_01"));
      const riskText = await frame.getByTestId("job-flow-video-risk-ui_vid_delayed").innerText();
      assert.ok(riskText.includes("在途扣费风险"));

      // 2. Verify Job 2 (truncated MP4) shows 待补下载 & keyboard redownload recovers valid MP4!
      await frame.getByTestId("job-flow-video-ui_vid_corrupt").waitFor({ state: "visible", timeout: 10000 });
      assert.equal(await frame.getByTestId("job-flow-video-status-ui_vid_corrupt").innerText(), "待补下载");
      const redlBtn = frame.getByTestId("job-flow-video-redownload-ui_vid_corrupt");
      await redlBtn.focus();
      await page.keyboard.press("Enter");
      await frame
        .locator('[data-testid="job-flow-video-status-ui_vid_corrupt"]', { hasText: "已完成" })
        .waitFor({ state: "visible", timeout: 10000 });
      const checksText = await frame.getByTestId("job-flow-video-checks-ui_vid_corrupt").innerText();
      assert.ok(checksText.includes("MP4"));
      assert.ok(checksText.includes("SHA-256"));

      // 3. Keyboard reconcile on delayed Job 1 -> recovers valid MP4!
      const recBtn = frame.getByTestId("job-flow-video-reconcile-ui_vid_delayed");
      await recBtn.focus();
      await page.keyboard.press("Enter");
      await frame
        .locator('[data-testid="job-flow-video-status-ui_vid_delayed"]', { hasText: "已完成" })
        .waitFor({ state: "visible", timeout: 10000 });
      const delayedContainerSummary = await frame
        .getByTestId("job-flow-video-container-ui_vid_delayed")
        .innerText();
      assert.ok(delayedContainerSummary.includes("MP4"));

      // 4. Switch to Flow tab -> 视频 mode & verify Flow video items render!
      await frame.locator("#tab-flow").click();
      await frame.locator('[data-action="flow-set-mode"][data-flow-mode="video"]').click();
      await frame.locator('[data-testid^="overview-flow-video-"]').first().waitFor({ state: "visible", timeout: 10000 });

      // 5. Verify ZERO horizontal overflow across 320px, 375px, 860px across 0.2 views!
      for (const width of [320, 375, 860]) {
        await page.setViewportSize({ width, height: 700 });
        for (const tabSel of ["#tab-overview", "#tab-colab", "#tab-flow", "#tab-aistudio", "#btn-nav-tasks", "#btn-nav-settings"]) {
          await frame.locator(tabSel).click();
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
            `Horizontal overflow at ${width}px on ${tabSel}: scrollWidth=${metrics.scrollWidth} > clientWidth=${metrics.clientWidth}`,
          );
        }
      }

      // 6. Verify UI used public hub_control actions & zero console/CSP errors
      const bridgeCalls = await page.evaluate(
        () =>
          (
            window as unknown as {
              __hostBridge: { toolCalls: Array<{ name: string; action: string | null }> };
            }
          ).__hostBridge.toolCalls,
      );
      assert.ok(bridgeCalls.some((c) => c.name === "hub_control" && c.action === "redownload_artifact"));
      assert.ok(bridgeCalls.some((c) => c.name === "hub_control" && c.action === "reconcile"));
      assert.deepEqual(consoleErrors, [], `Unexpected console/CSP errors: ${consoleErrors.join("; ")}`);
    } finally {
      if (browser) await browser.close();
      if (httpServer) httpServer.close();
      await client.close();
      await transport.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
