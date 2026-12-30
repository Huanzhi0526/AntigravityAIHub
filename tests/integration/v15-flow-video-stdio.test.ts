import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const BUNDLED_SERVER_PATH = path.resolve("build/plugin/bin/ai-hub-server.mjs");

function buildIsolatedEnv(
  dataDir: string,
  fakeBinDir: string,
  fakeCliScript: string,
  stateFile: string,
): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    const upper = k.toUpperCase();
    if (
      upper.startsWith("AI_HUB_") ||
      upper.startsWith("COLAB_") ||
      upper.startsWith("GFLOW_") ||
      upper.startsWith("GEMINI_") ||
      upper.startsWith("GOOGLE_")
    ) {
      continue;
    }
    clean[k] = v;
  }
  clean.AI_HUB_DATA_DIR = dataDir;
  clean.AI_HUB_FLOW_LEGACY_COMPAT_MODE = "legacy_0_2";
  clean.AI_HUB_FLOW_VIDEO_CLI_SCRIPT = fakeCliScript;
  clean.AI_HUB_FLOW_VIDEO_POLL_INTERVAL_MS = "15";
  clean.AI_HUB_FLOW_VIDEO_MAX_POLLS = "2";
  clean.AI_HUB_FLOW_DISABLE_PATH_LOOKUP = "1";
  clean.AI_HUB_COLAB_DISABLE_PATH_LOOKUP = "1";
  clean.FAKE_V15_STATE_FILE = stateFile;
  clean.USERPROFILE = dataDir;
  clean.HOME = dataDir;
  clean.PATH = fakeBinDir;
  return clean;
}

const FAKE_V15_CLI_SOURCE = `
import crypto from "node:crypto";
import fs from "node:fs";

const stateFile = process.env.FAKE_V15_STATE_FILE;
const args = process.argv.slice(2);

function getFlag(name) {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : null;
}
function loadState() {
  return JSON.parse(fs.readFileSync(stateFile, "utf-8"));
}
function saveState(st) {
  fs.writeFileSync(stateFile, JSON.stringify(st, null, 2), "utf-8");
}
function box(type, payload) {
  const h = Buffer.alloc(8);
  h.writeUInt32BE(8 + payload.length, 0);
  h.write(type, 4, 4, "ascii");
  return Buffer.concat([h, payload]);
}
function makeMp4(seed) {
  const ftyp = box("ftyp", Buffer.concat([
    Buffer.from("isom", "ascii"),
    Buffer.from([0, 0, 2, 0]),
    Buffer.from("isomiso2mp41", "ascii"),
  ]));
  const mvhd = Buffer.alloc(100);
  mvhd.writeUInt32BE(1000, 12);
  mvhd.writeUInt32BE(5000, 16);
  const moov = box("moov", box("mvhd", mvhd));
  const mdat = box("mdat", Buffer.alloc(256, seed & 0xff));
  return Buffer.concat([ftyp, moov, mdat]);
}

const st = loadState();
const head = args[0] + " " + args[1];
st.calls.push({ head, argv: args });

if (args.includes("--help") || args.includes("--version")) {
  saveState(st);
  process.stderr.write("Unsupported fake CLI command: " + head);
  process.exit(1);
}

const model = getFlag("--model") || "veo-3-fast";
const durNum = Number.parseInt(getFlag("--duration") || "5s", 10) || 5;
const res = getFlag("--resolution") || "720p";
const aspect = getFlag("--aspect") || "16:9";
const mode = getFlag("--input-mode") || "text_to_video";
const pool = getFlag("--pool") || "daily_flow_credits";
const specKey = model + "|" + durNum + "s|" + res + "|" + aspect + "|" + mode;

if (head === "video quote") {
  const credits = st.priceOverride != null ? st.priceOverride : (res === "1080p" ? 16 : durNum === 8 ? 14 : durNum === 4 ? 8 : 10);
  saveState(st);
  process.stdout.write(JSON.stringify({
    provider: "flow",
    media_type: "video",
    quote_scope: "video",
    video_quote_verified: true,
    model,
    duration_seconds: durNum,
    resolution: res,
    aspect_ratio: aspect,
    input_mode: mode,
    spec_key: specKey,
    credit_pool: pool,
    credits_per_item: credits,
    available_credits: 200,
  }));
  process.exit(0);
}

if (head === "video t2v" || head === "video i2v") {
  st.generateCount += 1;
  const remoteId = "fvid_stdio_" + st.generateCount;
  if (st.asyncQueueMode) {
    st.remoteTasks[remoteId] = { state: "queued", credits: 10, pool, specKey };
    saveState(st);
    process.stdout.write(JSON.stringify({
      provider: "flow",
      state: "queued",
      remote_id: remoteId,
      progress_percent: 15,
    }));
    process.exit(0);
  }
  const outPath = getFlag("--output");
  const mp4 = makeMp4(st.generateCount + 3);
  fs.writeFileSync(outPath, mp4);
  const sha = crypto.createHash("sha256").update(mp4).digest("hex");
  saveState(st);
  process.stdout.write(JSON.stringify({
    provider: "flow",
    state: "ready",
    remote_id: remoteId,
    remote_artifact_ref: remoteId + "#v1",
    actual_credits: res === "1080p" ? 16 : 10,
    credit_pool: pool,
    expected_size_bytes: mp4.byteLength,
    expected_sha256: sha,
  }));
  process.exit(0);
}

if (head === "video status") {
  const id = getFlag("--id");
  const t = st.remoteTasks[id];
  if (!t) {
    saveState(st);
    process.stdout.write(JSON.stringify({ provider: "flow", state: "unknown", remote_id: id }));
    process.exit(0);
  }
  if (st.completeRemoteOnStatus) {
    t.state = "ready";
    saveState(st);
    process.stdout.write(JSON.stringify({
      provider: "flow",
      state: "ready",
      remote_id: id,
      remote_artifact_ref: id + "#v1",
      actual_credits: t.credits,
      credit_pool: t.pool,
    }));
    process.exit(0);
  }
  saveState(st);
  process.stdout.write(JSON.stringify({
    provider: "flow",
    state: t.state,
    remote_id: id,
    progress_percent: 40,
  }));
  process.exit(0);
}

if (head === "media download") {
  const outPath = getFlag("--output");
  const mp4 = makeMp4(77);
  fs.writeFileSync(outPath, mp4);
  const sha = crypto.createHash("sha256").update(mp4).digest("hex");
  saveState(st);
  process.stdout.write(JSON.stringify({
    provider: "flow",
    expected_size_bytes: mp4.byteLength,
    expected_sha256: sha,
  }));
  process.exit(0);
}

saveState(st);
process.stderr.write("Unsupported fake CLI command: " + head);
process.exit(1);
`;

function makeMinimalPng(): Buffer {
  return Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
    0xde,
  ]);
}

async function connectClient(
  dataDir: string,
  fakeBinDir: string,
  fakeCliScript: string,
  stateFile: string,
) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [BUNDLED_SERVER_PATH],
    env: buildIsolatedEnv(dataDir, fakeBinDir, fakeCliScript, stateFile),
  });
  const client = new Client({ name: "v15-stdio-test", version: "0.2.0" });
  await client.connect(transport);
  return { client, transport };
}

describe("V15 (#35) Standalone Bundled MCP Server stdio integration", () => {
  it("validates 4 input modes, blocks mismatched spec/price drift with 0 generates, and persists long-task progress across server restart", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-v15-stdio-"));
    const dataDir = path.join(tempRoot, "data");
    const fakeBinDir = path.join(tempRoot, "bin");
    const authDir = path.join(tempRoot, "authorized");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(fakeBinDir, { recursive: true });
    fs.mkdirSync(authDir, { recursive: true });

    const startImg = path.join(authDir, "start.png");
    const endImg = path.join(authDir, "end.png");
    fs.writeFileSync(startImg, makeMinimalPng());
    fs.writeFileSync(endImg, makeMinimalPng());

    const fakeCliScript = path.join(tempRoot, "fake-flow-v15.mjs");
    fs.writeFileSync(fakeCliScript, FAKE_V15_CLI_SOURCE, "utf-8");

    const stateFile = path.join(tempRoot, "cli-state.json");
    const writeState = (st: Record<string, unknown>) =>
      fs.writeFileSync(stateFile, JSON.stringify(st, null, 2), "utf-8");
    const readState = () =>
      JSON.parse(fs.readFileSync(stateFile, "utf-8")) as {
        calls: Array<{ head: string; argv: string[] }>;
        generateCount: number;
        priceOverride: number | null;
        asyncQueueMode: boolean;
        completeRemoteOnStatus: boolean;
        remoteTasks: Record<string, unknown>;
      };

    writeState({
      calls: [],
      generateCount: 0,
      priceOverride: null,
      asyncQueueMode: false,
      completeRemoteOnStatus: false,
      remoteTasks: {},
    });

    let c1 = await connectClient(dataDir, fakeBinDir, fakeCliScript, stateFile);
    try {
      const openRes = await c1.client.callTool({
        name: "hub_open",
        arguments: { projectAlias: "V15 Stdio 项目", workspacePath: tempRoot, sessionId: "sess-v15" },
      });
      const openSc = openRes.structuredContent as { activeProject: { projectId: string } };
      const projectId = openSc.activeProject.projectId;

      // Propose & approve policy via panel tool
      const propRes = await c1.client.callTool({
        name: "hub_policy",
        arguments: {
          projectId,
          action: "propose",
          changes: {
            accountAlias: "v15_stdio_user",
            allowedPlatforms: ["flow"],
            allowedActions: ["flow:generate_video", "flow:generate_image"],
            addAllowedInputDirs: [{ path: authDir, label: "V15 授权素材" }],
            flow: {
              flowCredits: { accountCycleLimit: 200, projectLimit: 200, taskLimit: 100, safetyMargin: 0 },
              videoCount: { accountCycleLimit: 20, projectLimit: 20, taskLimit: 10 },
              allowedCreditPools: ["daily_flow_credits", "monthly_flow_credits"],
            },
          },
        },
      });
      const propSc = propRes.structuredContent as {
        result: {
          proposal: { proposalId: string; basePolicyVersion: number };
        };
      };
      const proposal = propSc.result.proposal;
      const pollRes = await c1.client.callTool({
        name: "hub_app_poll",
        arguments: { sessionId: "sess-v15", refresh: true },
      });
      const pollSnap = (pollRes.structuredContent as {
        snapshot: { policy: { pendingProposals: Array<{ proposalId: string; challengeToken: string }> } };
      }).snapshot;
      const token = pollSnap.policy.pendingProposals.find(
        (p) => p.proposalId === proposal.proposalId,
      )!.challengeToken;
      await c1.client.callTool({
        name: "hub_app_confirm_policy",
        arguments: {
          projectId,
          sessionId: "sess-v15",
          proposalId: proposal.proposalId,
          basePolicyVersion: proposal.basePolicyVersion,
          decision: "approve",
          challengeToken: token,
        },
      });

      // 1. Incompatible first_last_frame missing end frame -> blocked in hub_plan with INVALID_INPUT
      const badPlanRes = await c1.client.callTool({
        name: "hub_plan",
        arguments: {
          projectId,
          goal: "缺少尾帧",
          steps: [{
            stepId: "s_bad",
            title: "缺尾帧",
            platform: "flow",
            action: "flow:generate_video",
            modelId: "veo-3",
            durationSeconds: 5,
            resolution: "720p",
            aspectRatio: "16:9",
            videoInputMode: "first_last_frame",
            startFramePath: startImg,
          }],
        },
      });
      const badPlan = (badPlanRes.structuredContent as { plan: { canDispatch: boolean; blockers: Array<{ code: string }> } }).plan;
      assert.equal(badPlan.canDispatch, false);
      assert.ok(badPlan.blockers.some((b) => b.code === "INVALID_INPUT"));

      // 2. Incompatible veo-3-fast + reference_assets -> INVALID_INPUT
      const badRefRes = await c1.client.callTool({
        name: "hub_plan",
        arguments: {
          projectId,
          goal: "模型不支持参考素材",
          steps: [{
            stepId: "s_badref",
            title: "不支持",
            platform: "flow",
            action: "flow:generate_video",
            modelId: "veo-3-fast",
            durationSeconds: 5,
            resolution: "720p",
            aspectRatio: "16:9",
            videoInputMode: "reference_assets",
            referenceAssetPaths: [startImg],
          }],
        },
      });
      const badRef = (badRefRes.structuredContent as { plan: { canDispatch: boolean; blockers: Array<{ code: string }> } }).plan;
      assert.equal(badRef.canDispatch, false);
      assert.ok(badRef.blockers.some((b) => b.code === "INVALID_INPUT"));

      // 3. Reusing 4s 720p spec fingerprint for 8s 1080p -> COST_UNKNOWN, 0 generates
      const reusePlanRes = await c1.client.callTool({
        name: "hub_plan",
        arguments: {
          projectId,
          goal: "复用其他规格报价",
          steps: [{
            stepId: "s_reuse",
            title: "复用报价",
            platform: "flow",
            action: "flow:generate_video",
            modelId: "veo-3",
            durationSeconds: 8,
            resolution: "1080p",
            aspectRatio: "16:9",
            videoInputMode: "text_to_video",
            quoteSpecFingerprint: "veo-3-fast|4s|720p|16:9|text_to_video",
            creditsPerItemUpperBound: 8,
          }],
        },
      });
      const reusePlan = (reusePlanRes.structuredContent as { plan: { planId: string; canDispatch: boolean; blockers: Array<{ code: string }> } }).plan;
      assert.equal(reusePlan.canDispatch, false);
      assert.ok(reusePlan.blockers.some((b) => b.code === "COST_UNKNOWN"));
      const reuseSub = await c1.client.callTool({
        name: "hub_submit",
        arguments: {
          projectId,
          planId: reusePlan.planId,
          requestKey: "v15_stdio_reuse_bad",
        },
      });
      const reuseJob = (reuseSub.structuredContent as { job: { status: string; blockedCode: string } }).job;
      assert.equal(reuseJob.status, "blocked");
      assert.equal(reuseJob.blockedCode, "COST_UNKNOWN");
      assert.equal(readState().generateCount, 0);

      // 4. Price drift (10 -> 16) blocks submit with BUDGET_BLOCKED, 0 generates
      const driftPlanRes = await c1.client.callTool({
        name: "hub_plan",
        arguments: {
          projectId,
          goal: "变价拦截",
          steps: [{
            stepId: "s_drift",
            title: "变价",
            platform: "flow",
            action: "flow:generate_video",
            modelId: "veo-3-fast",
            durationSeconds: 5,
            resolution: "720p",
            aspectRatio: "16:9",
            videoInputMode: "text_to_video",
            quoteSpecFingerprint: "veo-3-fast|5s|720p|16:9|text_to_video",
            creditsPerItemUpperBound: 10,
          }],
        },
      });
      const driftPlan = (driftPlanRes.structuredContent as { plan: { planId: string; canDispatch: boolean } }).plan;
      assert.equal(driftPlan.canDispatch, true);

      const stBeforeDrift = readState();
      stBeforeDrift.priceOverride = 16;
      writeState(stBeforeDrift);
      const driftSub = await c1.client.callTool({
        name: "hub_submit",
        arguments: {
          projectId,
          planId: driftPlan.planId,
          requestKey: "v15_stdio_drift",
          dispatchMode: "async",
        },
      });
      const driftJobId = (driftSub.structuredContent as { job: { jobId: string } }).job.jobId;
      await new Promise((r) => setTimeout(r, 350));
      const driftJobsRes = await c1.client.callTool({
        name: "hub_jobs",
        arguments: { projectId, jobId: driftJobId },
      });
      const driftDetail = (driftJobsRes.structuredContent as { job: { status: string; blockedCode: string } }).job;
      assert.equal(driftDetail.status, "blocked");
      assert.equal(driftDetail.blockedCode, "BUDGET_BLOCKED");
      assert.equal(readState().generateCount, 0);

      // 5. Async queued long-task survives full server RESTART!
      const stAsync = readState();
      stAsync.priceOverride = null;
      stAsync.asyncQueueMode = true;
      writeState(stAsync);

      const asyncPlanRes = await c1.client.callTool({
        name: "hub_plan",
        arguments: {
          projectId,
          goal: "长任务跨重启跟踪",
          steps: [{
            stepId: "s_long",
            title: "首尾帧长任务",
            platform: "flow",
            action: "flow:generate_video",
            modelId: "veo-3",
            durationSeconds: 5,
            resolution: "720p",
            aspectRatio: "16:9",
            videoInputMode: "first_last_frame",
            startFramePath: startImg,
            endFramePath: endImg,
            quoteSpecFingerprint: "veo-3|5s|720p|16:9|first_last_frame",
            creditsPerItemUpperBound: 10,
          }],
        },
      });
      const asyncPlan = (asyncPlanRes.structuredContent as { plan: { planId: string; canDispatch: boolean } }).plan;
      assert.equal(asyncPlan.canDispatch, true);

      const asyncSub = await c1.client.callTool({
        name: "hub_submit",
        arguments: {
          projectId,
          planId: asyncPlan.planId,
          requestKey: "v15_stdio_restart_track",
          dispatchMode: "async",
        },
      });
      const longJobId = (asyncSub.structuredContent as { job: { jobId: string } }).job.jobId;
      await new Promise((r) => setTimeout(r, 350));

      // Close first server completely
      await c1.client.close();

      // Start fresh second server pointing at SAME SQLite DB
      const c2 = await connectClient(dataDir, fakeBinDir, fakeCliScript, stateFile);
      try {
        const afterRestartJobs = await c2.client.callTool({
          name: "hub_jobs",
          arguments: { projectId, jobId: longJobId },
        });
        const persisted = (afterRestartJobs.structuredContent as {
          job: {
            flowVideoItems: Array<{
              remoteId: string | null;
              specKey: string;
              videoInputMode: string;
              remoteRefPreserved: boolean;
            }>;
          };
        }).job;
        assert.equal(persisted.flowVideoItems.length, 1);
        assert.equal(persisted.flowVideoItems[0]!.remoteId, "fvid_stdio_1");
        assert.equal(persisted.flowVideoItems[0]!.videoInputMode, "first_last_frame");
        assert.equal(persisted.flowVideoItems[0]!.specKey, "veo-3|5s|720p|16:9|first_last_frame");
        assert.equal(persisted.flowVideoItems[0]!.remoteRefPreserved, true);

        // Complete remote task & reconcile -> 0 extra generate calls, valid MP4 verified!
        const stDone = readState();
        stDone.completeRemoteOnStatus = true;
        writeState(stDone);

        await c2.client.callTool({
          name: "hub_control",
          arguments: { projectId, jobId: longJobId, stepId: "s_long", action: "reconcile" },
        });

        const finalRes = await c2.client.callTool({
          name: "hub_jobs",
          arguments: { projectId, jobId: longJobId },
        });
        const finalJob = (finalRes.structuredContent as {
          job: {
            status: string;
            flowVideoItems: Array<{
              status: string;
              containerFormat: string;
              openable: boolean;
              sha256: string | null;
              relativePath: string | null;
            }>;
          };
        }).job;
        assert.equal(finalJob.status, "completed");
        assert.equal(finalJob.flowVideoItems[0]!.status, "completed");
        assert.equal(finalJob.flowVideoItems[0]!.containerFormat, "mp4");
        assert.equal(finalJob.flowVideoItems[0]!.openable, true);
        assert.ok(finalJob.flowVideoItems[0]!.sha256);
        assert.ok(finalJob.flowVideoItems[0]!.relativePath);
        assert.equal(readState().generateCount, 1, "Reconcile after restart MUST NOT regenerate!");
      } finally {
        await c2.client.close();
      }
    } finally {
      try {
        await c1.client.close();
      } catch {
        // already closed
      }
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
