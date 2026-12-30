// V26 (#46): Headless Chromium SEP-1865 bridge UI test verifying:
// 1. Flow 4-choose-2 selective handoff UI (ONLY 2 selected items exposed & bundled)
// 2. Task Center cross-platform delivery manifest card with 4-tier honest verification badge,
//    NOT_RUN markers for real_single_platform & real_three_platform_autonomous, execution origins,
//    runtime reuse/release evidence, and collapsible human interventions
// 3. Zero horizontal overflow at 375px viewport inside sandboxed iframe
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
import type { HubSnapshot, JobDetailView, PlanPreviewResult } from "../../src/shared/index.js";
import { evaluateAutonomyVerificationVerdict } from "../../src/workflow/index.js";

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

function writeFakeV26UiGflowScript(scriptPath: string): void {
  const code = `import fs from "node:fs";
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
      raw[o] = (x * 7 + y * 13 + seed * 53) & 0xff;
      raw[o + 1] = (x * 11 + y * 5 + seed * 97) & 0xff;
      raw[o + 2] = (x * 3 + y * 17 + seed * 131) & 0xff;
    }
  }
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([sig, pngChunk("IHDR", ihdr), pngChunk("IDAT", zlib.deflateSync(raw)), pngChunk("IEND", Buffer.alloc(0))]);
}
const head = argv[0] + " " + argv[1];
if (head === "image quote") {
  console.log(JSON.stringify({
    provider: "flow",
    credit_pool: "daily_flow_credits",
    credit_pool_verified: true,
    credits_per_item: 5,
    available_credits: 100,
  }));
  process.exit(0);
}
if (head === "image t2i" || head === "image i2i") {
  const itemIdx = Number(getFlag("--item-index") || "1");
  const outPath = getFlag("--output");
  fs.writeFileSync(outPath, makePng(64, 64, 400 + itemIdx));
  console.log(JSON.stringify({
    provider: "flow",
    remote_id: "v26_ui_rem_" + itemIdx,
    remote_artifact_ref: "v26_ui_rem_" + itemIdx + "#png",
    credit_pool: "daily_flow_credits",
    actual_credits: 5,
    settlement_source: "platform_verified",
  }));
  process.exit(0);
}
process.exit(2);
`;
  fs.writeFileSync(scriptPath, code, "utf-8");
}

function buildSandboxedHostHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Simulated Antigravity Host (V26)</title>
  <style>
    html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; }
    #mcp-app-frame { width: 100%; height: 100%; border: 0; display: block; }
  </style>
</head>
<body>
  <iframe id="mcp-app-frame" sandbox="allow-scripts allow-same-origin" src="/panel.html"></iframe>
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
          action: msg.params?.arguments?.action || null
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
      reason: "V26 UI 授权",
      changes: {
        accountAlias: "flow-v26-ui",
        allowedPlatforms: ["flow"],
        allowedActions: ["flow:generate_image"],
        flow: {
          flowCredits: { accountCycleLimit: 100, projectLimit: 100, taskLimit: 60, safetyMargin: 0 },
          imageCount: { accountCycleLimit: 10, projectLimit: 10, taskLimit: 6, safetyMargin: 0 },
          allowedCreditPools: ["daily_flow_credits"],
        },
      },
    },
  });
  const propData = propRes.structuredContent as {
    result: {
      applied: boolean;
      policyVersion: number;
      proposal?: { proposalId: string; basePolicyVersion: number };
    };
  };
  if (propData.result.applied || !propData.result.proposal) {
    return propData.result.policyVersion;
  }
  const proposal = propData.result.proposal;
  const pollRes = await client.callTool({
    name: "hub_app_poll",
    arguments: { sessionId, refresh: true },
  });
  const token = (
    pollRes.structuredContent as { snapshot: HubSnapshot }
  ).snapshot.policy.pendingProposals.find((p) => p.proposalId === proposal.proposalId)!
    .challengeToken;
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
  return (confirmRes.structuredContent as { result: { policyVersion: number } }).result
    .policyVersion;
}

describe("V26 (#46) Headless Chromium UI: 4-choose-2 selective handoff & 4-tier honest delivery manifest at 375px", () => {
  it("selects only 2 of 4 Flow images for Agent handoff and displays 4-tier NOT_RUN verification summary with zero overflow", async () => {
    const browserExecutable = findLocalChromiumExecutable();
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-v26-ui-"));
    const dataDir = path.join(tmpRoot, "data");
    const homeDir = path.join(tmpRoot, "home");
    const workspace = path.join(tmpRoot, "ws-v26-ui");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(workspace, { recursive: true });

    const fakeCli = path.join(tmpRoot, "fake-v26-ui.mjs");
    writeFakeV26UiGflowScript(fakeCli);

    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v === undefined) continue;
      const u = k.toUpperCase();
      if (
        u === "PATH" ||
        u === "USERPROFILE" ||
        u === "HOME" ||
        u === "LOCALAPPDATA" ||
        u === "APPDATA" ||
        u.startsWith("AI_HUB_GFLOW_") ||
        u.startsWith("AI_HUB_FLOW_")
      ) {
        continue;
      }
      env[k] = v;
    }
    env.PATH = path.dirname(process.execPath);
    env.USERPROFILE = homeDir;
    env.HOME = homeDir;
    env.LOCALAPPDATA = homeDir;
    env.APPDATA = homeDir;
    env.AI_HUB_FLOW_IMAGE_CLI_SCRIPT = fakeCli;
    env.AI_HUB_FLOW_LEGACY_COMPAT_MODE = "legacy_0_2";

    const client = new Client(
      { name: "v26-ui-test", version: "2.43.1" },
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
      const sessionId = "sess-v26-ui";
      const openRes = await client.callTool({
        name: "hub_open",
        arguments: { workspacePath: workspace, projectAlias: "v26-ui", sessionId },
      });
      const projectId = (openRes.structuredContent as HubSnapshot).activeProject!.projectId;
      const policyVersion = await proposeAndConfirmPolicy(client, projectId, sessionId);

      // Produce 4 real Flow PNG images
      const planRes = await client.callTool({
        name: "hub_plan",
        arguments: {
          projectId,
          sessionId,
          goal: "V26 四张图反向交接 UI 测试",
          expandPerImage: true,
          steps: [
            {
              stepId: "v26b4",
              title: "四张图",
              platform: "flow",
              action: "flow:generate_image",
              modelId: "nano3",
              aspectRatio: "1:1",
              outputWidth: 64,
              outputHeight: 64,
              count: 4,
              creditPool: "daily_flow_credits",
              creditsPerItemUpperBound: 5,
            },
          ],
        },
      });
      const plan = (planRes.structuredContent as { plan: PlanPreviewResult }).plan;
      const submitRes = await client.callTool({
        name: "hub_submit",
        arguments: {
          projectId,
          sessionId,
          planId: plan.planId,
          policyVersion,
          requestKey: "v26_ui_req_1",
        },
      });
      const job = (submitRes.structuredContent as { job: JobDetailView }).job;
      assert.equal(job.status, "completed");
      assert.equal(job.artifacts.length, 4);

      const sel0 = job.artifacts[0]!;
      const sel2 = job.artifacts[2]!;
      const exc1 = job.artifacts[1]!;
      const exc3 = job.artifacts[3]!;

      const panelHtml = fs.readFileSync(
        path.join(repoRoot, "build", "plugin", "bin", "panel.html"),
        "utf-8",
      );
      httpServer = http.createServer((req, res) => {
        if (req.url === "/panel.html") {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(panelHtml);
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(buildSandboxedHostHtml());
      });
      await new Promise<void>((resolve) => httpServer!.listen(0, "127.0.0.1", () => resolve()));
      const port = (httpServer.address() as AddressInfo).port;

      browser = await chromium.launch({ executablePath: browserExecutable, headless: true });
      const page = await browser.newPage({ viewport: { width: 375, height: 820 } });
      await page.exposeFunction("__mcpCallTool", async (name: string, args: Record<string, unknown>) => {
        const res = await client.callTool({ name, arguments: { ...args, sessionId } });
        return { content: res.content, structuredContent: res.structuredContent, isError: res.isError };
      });

      const initialSnapRes = await client.callTool({
        name: "hub_open",
        arguments: { workspacePath: workspace, projectAlias: "v26-ui", sessionId },
      });
      const initialSnap = initialSnapRes.structuredContent as HubSnapshot;

      await page.addInitScript((payload) => {
        (window as unknown as { __initialToolResult?: unknown }).__initialToolResult = payload;
      }, { content: initialSnapRes.content, structuredContent: initialSnap });

      await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => {
        const w = window as unknown as { __hostBridge?: { initialized?: boolean } };
        return Boolean(w.__hostBridge?.initialized);
      }, undefined, { timeout: 10000 });

      const frame = page.frameLocator("#mcp-app-frame");
      await frame.locator("#btn-nav-tasks").click({ timeout: 10000 });

      // 1) Select ONLY 2 of 4 Flow PNG images in the UI
      await frame.locator(`[data-testid="chk-share-artifact-${sel0.artifactId}"]`).check();
      await frame.locator(`[data-testid="chk-share-artifact-${sel2.artifactId}"]`).check();
      await frame.locator(`[data-testid="btn-open-agent-share-${job.jobId}"]`).click();

      const preview = frame.locator(`[data-testid="agent-share-preview-${job.jobId}"]`);
      await preview.waitFor({ state: "visible", timeout: 8000 });
      assert.equal(await frame.locator(`[data-testid="agent-share-preview-item-${sel0.artifactId}"]`).count(), 1);
      assert.equal(await frame.locator(`[data-testid="agent-share-preview-item-${sel2.artifactId}"]`).count(), 1);
      assert.equal(await frame.locator(`[data-testid="agent-share-preview-item-${exc1.artifactId}"]`).count(), 0);
      assert.equal(await frame.locator(`[data-testid="agent-share-preview-item-${exc3.artifactId}"]`).count(), 0);
      assert.match(
        await frame.locator(`[data-testid="agent-share-boundary-${job.jobId}"]`).innerText(),
        /不隐含新消费授权/,
      );

      // Confirm creating the selective share bundle
      await frame.locator(`[data-testid="btn-confirm-agent-share-${job.jobId}"]`).click();
      await frame.locator(`[data-testid="job-agent-shares-${job.jobId}"]`).waitFor({ state: "visible", timeout: 8000 });
      const createdSharesText = await frame.locator(`[data-testid="job-agent-shares-${job.jobId}"]`).innerText();
      assert.match(createdSharesText, /共 2 项/);
      assert.equal(createdSharesText.includes(exc1.sha256.slice(0, 12)), false);
      assert.equal(createdSharesText.includes(exc3.sha256.slice(0, 12)), false);

      // 2) Push snapshot carrying an honest V26 4-tier delivery manifest & verify rendering at 375px
      const nowIso = "2026-12-29T09:15:00.000Z";
      const verdict = evaluateAutonomyVerificationVerdict({
        isThreePlatform: true,
        requestedZeroHandoff: false,
        jobStatus: "completed",
        manualHandoffStepCount: 0,
        automatedStepCount: 6,
        allThreePlatformsAutomatedAndCompleted: true,
        allOwnedRuntimesReleasedVerified: true,
        hasReleasePending: false,
        pendingVerificationItemsCount: 0,
        paidApiFallbacks: 0,
        mockSignals: {
          usesLoopbackPlaygroundBridge: true,
          usesFakeFlowCli: true,
          usesFakeColabCli: true,
          hasAnySimulatedArtifact: false,
        },
        nowIso,
      });

      const refreshedRes = await client.callTool({
        name: "hub_open",
        arguments: { workspacePath: workspace, projectAlias: "v26-ui", sessionId },
      });
      const enrichedSnap = structuredClone(refreshedRes.structuredContent as HubSnapshot);
      const targetJob = enrichedSnap.tasks.recentJobs.find((j) => j.jobId === job.jobId)!;
      targetJob.deliveryManifest = {
        manifestSchemaVersion: 1,
        jobId: job.jobId,
        projectId,
        projectAlias: "v26-ui",
        planId: job.planId,
        requestKey: job.requestKey,
        accountAlias: "flow-v26-ui",
        goal: job.goal,
        outputDir: job.outputDir,
        manifestRelativePath: `AIHub/outputs/${job.jobId}/delivery-manifest.json`,
        manifestSha256: "a".repeat(64),
        jobStatus: "completed",
        jobStatusLabel: "已完成",
        generatedAt: nowIso,
        integrationLevel: verdict.integrationLevel,
        integrationLevelLabel: verdict.integrationLevelLabel,
        integrationLevelNote: "V26 UI 受控验证展示",
        autonomyVerdict: verdict,
        gateAudit: {
          requiredReferenceImages: 4,
          verifiedUniqueReferenceImages: 4,
          referenceImageSha256s: job.artifacts.map((a) => a.sha256),
          colabGatePassed: true,
          colabGateReason: "4 图齐备硬门禁通过",
          colabInstanceCreateCount: 0,
          flowResubmitCount: 0,
          flowRegenerateCount: 0,
          paidApiFallbacks: 0,
          autoTopups: 0,
          unauthorizedPoolCharges: 0,
        },
        inputs: [],
        artifacts: [],
        usageByPlatformUnit: [],
        pendingVerificationItems: [],
        stepExecutionBreakdown: {
          totalSteps: 6,
          completedSteps: 6,
          manualStepsCount: 0,
          automatedStepsCount: 6,
          steps: [],
        },
        trialConclusion: {
          status: "smoke_trial_passed",
          label: "训练试跑通过",
          honestBoundaryDisclaimer: "受控验证边界声明",
          basisSummary: "已复用运行中 Colab 实例完成核验。",
        },
        resourceReleaseEvidence: {
          colabInstancesCreatedCount: 0,
          allOwnedRuntimesReleasedVerified: true,
          hasReleasePending: false,
          summary: "复用已有手动实例 [aihub-manual-01]（新建实例 0 次），用后已核实释放。",
          entries: [],
        },
        anomaliesAndInterventions: [],
        redactionAudit: { sensitiveLeakCount: 0, verifiedAt: nowIso },
        crossPlatformVerification: verdict.crossPlatformVerification,
        executionOriginsPresent: ["manual", "agent", "automated"],
        selectiveHandoffEvidence: {
          shareRef: "share_v26_ui",
          shareId: "ash_v26_ui",
          totalAvailableArtifacts: 4,
          selectedArtifactIds: [sel0.artifactId, sel2.artifactId],
          transferredArtifactIds: [sel0.artifactId, sel2.artifactId],
          excludedArtifactIds: [exc1.artifactId, exc3.artifactId],
          unselectedExposedCount: 0,
          unselectedTransferredCount: 0,
          grantsNewSpendAuth: false,
        },
        runtimeReuseEvidence: {
          reusedExistingRuntime: true,
          reusedRuntimeId: "rt_manual_01",
          sessionName: "aihub-manual-01",
          colabNewRuntimeCalls: 0,
          postRunPolicy: "release_after_run",
          originalScheduledStopAt: "2026-12-29T10:00:00.000Z",
          scheduledStopUnextended: true,
          releaseVerified: true,
          summary: "复用已有手动实例 [aihub-manual-01]（新建实例 0 次），用后已按 release_after_run 经后端 sessions 核实释放。",
        },
        humanInterventions: [
          {
            at: nowIso,
            category: "selective_handoff",
            origin: "manual",
            summary: "用户从 4 张 Flow 图片中仅勾选 2 张创建受限交接，其余 2 张零暴露。",
          },
        ],
      };

      await page.evaluate((payload) => {
        const f = document.getElementById("mcp-app-frame") as HTMLIFrameElement;
        f.contentWindow?.postMessage(
          { jsonrpc: "2.0", method: "ui/notifications/tool-result", params: payload },
          "*",
        );
      }, { content: refreshedRes.content, structuredContent: enrichedSnap });

      const manifestCard = frame.locator(`[data-testid="delivery-manifest-card-${job.jobId}"]`);
      await manifestCard.waitFor({ state: "visible", timeout: 8000 });
      assert.match(
        await frame.locator(`[data-testid="delivery-active-tier-${job.jobId}"]`).innerText(),
        /受控验证/,
      );
      assert.match(
        await frame.locator(`[data-testid="delivery-tier-${job.jobId}-real_single_platform"]`).innerText(),
        /NOT_RUN/,
      );
      assert.match(
        await frame.locator(`[data-testid="delivery-tier-${job.jobId}-real_three_platform_autonomous"]`).innerText(),
        /NOT_RUN/,
      );
      assert.match(
        await frame.locator(`[data-testid="delivery-origins-${job.jobId}"]`).innerText(),
        /手动/,
      );
      assert.match(
        await frame.locator(`[data-testid="delivery-selective-handoff-${job.jobId}"]`).innerText(),
        /仅交接 2\/4 项 · 未选暴露 0/,
      );
      assert.match(
        await frame.locator(`[data-testid="delivery-runtime-reuse-${job.jobId}"]`).innerText(),
        /新建实例 0 次/,
      );

      // Expand human interventions log
      const interventionsDetails = frame.locator(`[data-testid="delivery-interventions-${job.jobId}"]`);
      await interventionsDetails.locator("summary").click();
      assert.match(await interventionsDetails.innerText(), /仅勾选 2 张/);

      // Assert zero horizontal overflow at 375px!
      const overflow375 = await frame.locator("body").evaluate((el) => el.scrollWidth - el.clientWidth);
      assert.ok(overflow375 <= 1, `expected zero horizontal overflow at 375px, got ${overflow375}`);
    } finally {
      if (browser) await browser.close();
      if (httpServer) httpServer.close();
      await client.close();
      await transport.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
