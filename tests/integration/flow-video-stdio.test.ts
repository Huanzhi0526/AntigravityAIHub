import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps";
import {
  encodeValidPng,
  inspectFlowImageBytes,
  inspectFlowVideoBytes,
} from "../../src/adapters/index.js";
import {
  HUB_ERROR_CODES,
  detectSensitivePatterns,
  type HubSnapshot,
  type JobDetailView,
  type PlanPreviewResult,
} from "../../src/shared/index.js";
import type { HubControlResult } from "../../src/worker/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const serverEntryPath = path.join(repoRoot, "build", "plugin", "bin", "ai-hub-server.mjs");

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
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
      upper.startsWith("AI_HUB_FLOW_")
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

function getTextContent(result: { content?: unknown }): string {
  const blocks = Array.isArray(result.content) ? result.content : [];
  const textBlock = blocks.find(
    (b): b is { type: "text"; text: string } =>
      typeof b === "object" && b !== null && (b as { type?: string }).type === "text",
  );
  return textBlock?.text ?? "";
}

/**
 * Isolated local fake Flow video `gflow` CLI ESM script (zero network, zero real spend).
 * Builds genuine ISO BMFF MP4 binaries (`ftyp` + `moov`(`mvhd` + `trak`) + `mdat`) and
 * logs every argv + `GFLOW_CLI_MAX_CREDITS` to `FAKE_VIDEO_TRACE_FILE`.
 */
function writeFakeVideoGflowCliScript(scriptPath: string): void {
  const code = `import crypto from "node:crypto";
import fs from "node:fs";

const stateFile = process.env.FAKE_VIDEO_STATE_FILE;
const traceFile = process.env.FAKE_VIDEO_TRACE_FILE;
const pollCountFile = process.env.FAKE_VIDEO_POLL_FILE;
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
    media[i] = (i * 19 + seed * 37 + durationSeconds * 7) & 0xff;
  }
  const mdat = makeBox("mdat", media);
  return Buffer.concat([ftyp, moov, mdat]);
}

if (traceFile) {
  fs.appendFileSync(traceFile, JSON.stringify({
    argv,
    envMaxCredits: process.env.GFLOW_CLI_MAX_CREDITS ?? null,
    ts: new Date().toISOString()
  }) + "\\n", "utf-8");
}

const state = JSON.parse(fs.readFileSync(stateFile, "utf-8"));
const cmd = argv[0] + " " + argv[1];
const model = getFlag("--model") || "veo-3-fast";
const durStr = getFlag("--duration") || "5s";
const durNum = Number.parseInt(durStr, 10) || 5;
const resolution = getFlag("--resolution") || "720p";
const aspect = getFlag("--aspect") || "16:9";

function nextPollCount(remoteId) {
  let counts = {};
  try {
    if (pollCountFile && fs.existsSync(pollCountFile)) {
      counts = JSON.parse(fs.readFileSync(pollCountFile, "utf-8"));
    }
  } catch {}
  counts[remoteId] = (counts[remoteId] || 0) + 1;
  if (pollCountFile) {
    fs.writeFileSync(pollCountFile, JSON.stringify(counts), "utf-8");
  }
  return counts[remoteId];
}

if (cmd === "video quote") {
  if (state.quoteMode === "reuse_image_quote") {
    console.log(JSON.stringify({
      provider: "flow",
      credit_pool: "daily_flow_credits",
      credit_pool_verified: true,
      reused_image_quote: true,
      quote_source: "image_quote_cache",
      credits_per_item: 2,
      model,
      duration_seconds: durNum,
      resolution,
      aspect_ratio: aspect
    }));
    process.exit(0);
  }
  if (state.quoteMode === "unverified_zero") {
    console.log(JSON.stringify({
      provider: "flow",
      credit_pool: "daily_flow_credits",
      credit_pool_verified: true,
      credits_per_item: 0,
      model,
      duration_seconds: durNum,
      resolution,
      aspect_ratio: aspect
    }));
    process.exit(0);
  }
  if (state.quoteMode === "cost_unknown") {
    console.log(JSON.stringify({
      provider: "flow",
      credit_pool: "daily_flow_credits",
      credit_pool_verified: true,
      cost_unknown: true
    }));
    process.exit(0);
  }
  const baseCredits =
    typeof state.creditsOverride === "number"
      ? state.creditsOverride
      : (resolution === "1080p" ? 16 : 10) + (durNum === 8 ? 8 : 0);
  console.log(JSON.stringify({
    provider: "flow",
    credit_pool: state.creditPool || "daily_flow_credits",
    credit_pool_verified: true,
    credits_per_item: baseCredits,
    available_credits: 100,
    model,
    duration_seconds: durNum,
    resolution,
    aspect_ratio: aspect
  }));
  process.exit(0);
}

if (cmd === "video t2v" || cmd === "video i2v") {
  const remoteId = state.nextRemoteId || ("fake_vid_" + Date.now() + "_" + Math.floor(Math.random() * 1000));
  const credits = typeof state.creditsOverride === "number"
    ? state.creditsOverride
    : (resolution === "1080p" ? 16 : 10) + (durNum === 8 ? 8 : 0);
  console.log(JSON.stringify({
    provider: "flow",
    status: "queued",
    remote_id: remoteId,
    remote_artifact_ref: remoteId + "#mp4",
    credit_pool: state.creditPool || "daily_flow_credits",
    quoted_credits: credits,
    progress_percent: 10
  }));
  process.exit(0);
}

if (cmd === "video status") {
  const remoteId = getFlag("--id") || "fake_vid_unknown";
  const pollNum = nextPollCount(remoteId);
  const credits = typeof state.creditsOverride === "number" ? state.creditsOverride : 10;

  if (state.statusMode === "delayed_until_ready") {
    if (!state.readyAfterRestart) {
      console.log(JSON.stringify({
        provider: "flow",
        state: pollNum === 1 ? "queued" : "rendering",
        remote_id: remoteId,
        progress_percent: pollNum === 1 ? 15 : 60
      }));
      process.exit(0);
    }
    console.log(JSON.stringify({
      provider: "flow",
      state: "succeeded",
      remote_id: remoteId,
      remote_artifact_ref: remoteId + "#mp4",
      credit_pool: "daily_flow_credits",
      actual_credits: credits,
      settlement_source: "platform_verified",
      progress_percent: 100
    }));
    process.exit(0);
  }

  if (state.statusMode === "always_rendering") {
    console.log(JSON.stringify({
      provider: "flow",
      state: "rendering",
      remote_id: remoteId,
      progress_percent: 45
    }));
    process.exit(0);
  }

  if (state.statusMode === "cancel_not_charged") {
    if (pollNum <= 2 && !state.confirmNotCharged) {
      console.log(JSON.stringify({
        provider: "flow",
        state: "queued",
        remote_id: remoteId,
        progress_percent: 5
      }));
      process.exit(0);
    }
    console.log(JSON.stringify({
      provider: "flow",
      state: "not_charged",
      charge_confirmed: false,
      refund_confirmed: true,
      remote_id: remoteId
    }));
    process.exit(0);
  }

  if (state.statusMode === "render_failed_charged") {
    console.log(JSON.stringify({
      provider: "flow",
      state: "failed",
      remote_id: remoteId,
      credit_pool: "daily_flow_credits",
      actual_credits: credits,
      charge_confirmed: true,
      settlement_source: "platform_verified",
      error: "远端渲染引擎帧间解码异常（已核实扣用）"
    }));
    process.exit(0);
  }

  // Default: queued -> ready on poll #2
  if (pollNum === 1 && !state.instantReady) {
    console.log(JSON.stringify({
      provider: "flow",
      state: "rendering",
      remote_id: remoteId,
      progress_percent: 55
    }));
    process.exit(0);
  }
  console.log(JSON.stringify({
    provider: "flow",
    state: "succeeded",
    remote_id: remoteId,
    remote_artifact_ref: remoteId + "#mp4",
    credit_pool: "daily_flow_credits",
    actual_credits: credits,
    settlement_source: "platform_verified",
    progress_percent: 100
  }));
  process.exit(0);
}

if (cmd === "media download") {
  const ref = getFlag("--id") || "fake_vid#mp4";
  const outPath = getFlag("--output");
  if (state.downloadMode === "truncated_mp4") {
    const valid = makeValidMp4(501, 5, 256);
    fs.writeFileSync(outPath, valid.subarray(0, valid.length - 40));
    console.log(JSON.stringify({
      provider: "flow",
      remote_artifact_ref: ref,
      expected_size_bytes: valid.length,
      expected_sha256: crypto.createHash("sha256").update(valid).digest("hex")
    }));
    process.exit(0);
  }
  if (state.downloadMode === "html_error") {
    const html = Buffer.from("<!doctype html><html><body>502 Bad Gateway</body></html>", "utf-8");
    fs.writeFileSync(outPath, html);
    console.log(JSON.stringify({
      provider: "flow",
      remote_artifact_ref: ref
    }));
    process.exit(0);
  }
  const bytes = makeValidMp4(501, state.videoDuration || 5, 320);
  fs.writeFileSync(outPath, bytes);
  console.log(JSON.stringify({
    provider: "flow",
    remote_artifact_ref: ref,
    expected_size_bytes: bytes.length,
    expected_sha256: crypto.createHash("sha256").update(bytes).digest("hex")
  }));
  process.exit(0);
}

console.error("Unsupported fake video command: " + cmd);
process.exit(2);
`;
  fs.writeFileSync(scriptPath, code, "utf-8");
}

function writeMinimalFakeImageCliScript(scriptPath: string): void {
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
function makePng(width, height) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const raw = Buffer.alloc((1 + width * 3) * height);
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
  const outPath = getFlag("--output");
  const png = makePng(64, 64);
  fs.writeFileSync(outPath, png);
  console.log(JSON.stringify({
    provider: "flow",
    remote_id: "img_iso_ok_1",
    remote_artifact_ref: "img_iso_ok_1#png",
    credit_pool: "daily_flow_credits",
    actual_credits: 2,
    settlement_source: "platform_verified",
    expected_sha256: crypto.createHash("sha256").update(png).digest("hex")
  }));
  process.exit(0);
}
process.exit(2);
`;
  fs.writeFileSync(scriptPath, code, "utf-8");
}

async function connectServer(
  dataDir: string,
  cwd: string,
  clientName: string,
  extraEnv: Record<string, string>,
) {
  const client = new Client(
    { name: clientName, version: "2.43.1" },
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
    env: buildIsolatedEnv(cwd, extraEnv),
    stderr: "pipe",
  });
  await client.connect(transport);
  return { client, transport };
}

async function proposeAndConfirmPolicy(
  client: Client,
  params: {
    projectId: string;
    sessionId: string;
    reason: string;
    changes: Record<string, unknown>;
  },
): Promise<number> {
  const propRes = await client.callTool({
    name: "hub_policy",
    arguments: {
      action: "propose",
      projectId: params.projectId,
      sessionId: params.sessionId,
      reason: params.reason,
      changes: params.changes,
    },
  });
  assert.equal(propRes.isError, false, getTextContent(propRes));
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
    arguments: { sessionId: params.sessionId, refresh: true },
  });
  const pollSnap = (pollRes.structuredContent as { snapshot: HubSnapshot }).snapshot;
  const token = pollSnap.policy.pendingProposals.find(
    (p) => p.proposalId === proposal.proposalId,
  )!.challengeToken;

  const confirmRes = await client.callTool({
    name: "hub_app_confirm_policy",
    arguments: {
      projectId: params.projectId,
      sessionId: params.sessionId,
      proposalId: proposal.proposalId,
      basePolicyVersion: proposal.basePolicyVersion,
      challengeToken: token,
      decision: "approve",
    },
  });
  assert.equal(confirmRes.isError, false, getTextContent(confirmRes));
  return (confirmRes.structuredContent as { result: { policyVersion: number } }).result
    .policyVersion;
}

function readTraceEntries(
  tracePath: string,
): Array<{ argv: string[]; envMaxCredits: string | null }> {
  if (!fs.existsSync(tracePath)) return [];
  return fs
    .readFileSync(tracePath, "utf-8")
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as { argv: string[]; envMaxCredits: string | null });
}

describe("T12 Standalone Bundled MCP Server stdio integration with isolated fake Flow video CLI subprocess", () => {
  it("verifies independent 4D video quote, delayed-receipt restart recovery (0 resubmits), non-refund-assuming cancel, corrupted MP4 redownload (0 regen), quote spike, render failure, and video-disable isolation from Flow images", async () => {
    const tmpRoot = createTempDir("ai-hub-t12-stdio-");
    const dataDir = path.join(tmpRoot, "hub-data");
    const isolatedCwd = path.join(tmpRoot, "cwd");
    const ws = path.join(tmpRoot, "workspace");
    const refDir = path.join(ws, "refs");
    fs.mkdirSync(isolatedCwd, { recursive: true });
    fs.mkdirSync(refDir, { recursive: true });

    const startFramePath = path.join(refDir, "start-frame.png");
    fs.writeFileSync(startFramePath, encodeValidPng(64, 64, 99));

    const fakeVideoCli = path.join(tmpRoot, "fake-video-gflow.mjs");
    const fakeImageCli = path.join(tmpRoot, "fake-image-gflow.mjs");
    const stateFile = path.join(tmpRoot, "fake-video-state.json");
    const traceFile = path.join(tmpRoot, "fake-video-trace.jsonl");
    const pollFile = path.join(tmpRoot, "fake-video-polls.json");
    writeFakeVideoGflowCliScript(fakeVideoCli);
    writeMinimalFakeImageCliScript(fakeImageCli);

    const writeState = (obj: Record<string, unknown>) => {
      fs.writeFileSync(stateFile, JSON.stringify(obj, null, 2), "utf-8");
    };

    const baseCliEnv = {
      AI_HUB_FLOW_VIDEO_CLI_SCRIPT: fakeVideoCli,
      AI_HUB_FLOW_IMAGE_CLI_SCRIPT: fakeImageCli,
      AI_HUB_FLOW_LEGACY_COMPAT_MODE: "legacy_0_2",
      AI_HUB_FLOW_VIDEO_POLL_INTERVAL_MS: "15",
      AI_HUB_FLOW_VIDEO_MAX_POLLS: "2",
      FAKE_VIDEO_STATE_FILE: stateFile,
      FAKE_VIDEO_TRACE_FILE: traceFile,
      FAKE_VIDEO_POLL_FILE: pollFile,
    };

    try {
      // === Process 1: AC1 (independent 4D quote & image-quote reuse blocks) + AC2 delayed receipt timeout ===
      writeState({ statusMode: "delayed_until_ready", readyAfterRestart: false, nextRemoteId: "vid_restart_01" });
      const conn1 = await connectServer(dataDir, isolatedCwd, "t12-stdio-proc1", baseCliEnv);
      let projectId = "";
      let policyVersion = 0;
      let delayedJobId = "";

      try {
        const openRes = await conn1.client.callTool({
          name: "hub_open",
          arguments: { workspacePath: ws, projectAlias: "Flow视频集成项目", sessionId: "sess-t12" },
        });
        projectId = (openRes.structuredContent as unknown as HubSnapshot).activeProject!.projectId;

        policyVersion = await proposeAndConfirmPolicy(conn1.client, {
          projectId,
          sessionId: "sess-t12",
          reason: "授权 Flow 视频与图片独立预算及参考图目录",
          changes: {
            accountAlias: "Flow视频主号",
            allowedPlatforms: ["flow"],
            allowedActions: ["flow:generate_video", "flow:generate_image"],
            addAllowedInputDirs: [{ path: refDir, label: "首帧参考目录" }],
            flow: {
              flowCredits: { accountCycleLimit: 120, projectLimit: 100, taskLimit: 25, safetyMargin: 0 },
              videoCount: { accountCycleLimit: 10, projectLimit: 10, taskLimit: 2, safetyMargin: 0 },
              imageCount: { accountCycleLimit: 10, projectLimit: 10, taskLimit: 5, safetyMargin: 0 },
              allowedCreditPools: ["daily_flow_credits"],
            },
          },
        });

        // AC1: Reject reusing image quote (0 generate calls!)
        writeState({ quoteMode: "reuse_image_quote" });
        const plan1 = (
          (
            await conn1.client.callTool({
              name: "hub_plan",
              arguments: {
                projectId,
                sessionId: "sess-t12",
                goal: "单条 5s 720p 参考图视频",
                steps: [
                  {
                    stepId: "vid_i2v_1",
                    title: "首帧图生视频",
                    platform: "flow",
                    action: "flow:generate_video",
                    modelId: "veo-3-fast",
                    durationSeconds: 5,
                    resolution: "720p",
                    aspectRatio: "16:9",
                    count: 1,
                    inputs: [startFramePath],
                    creditPool: "daily_flow_credits",
                    creditsPerItemUpperBound: 10,
                  },
                ],
              },
            })
          ).structuredContent as { plan: PlanPreviewResult }
        ).plan;
        assert.equal(plan1.canDispatch, true);

        const reuseSub = (
          (
            await conn1.client.callTool({
              name: "hub_submit",
              arguments: {
                projectId,
                sessionId: "sess-t12",
                planId: plan1.planId,
                policyVersion,
                requestKey: "stdio-t12-reuse-img-block",
              },
            })
          ).structuredContent as { result: { job: JobDetailView } }
        ).result.job;
        assert.equal(reuseSub.status, "blocked");
        assert.equal(reuseSub.blockedCode, HUB_ERROR_CODES.POLICY_CONFLICT);

        // AC1: Reject unverified 0-credit video quote (0 generate calls!)
        writeState({ quoteMode: "unverified_zero" });
        const zeroSub = (
          (
            await conn1.client.callTool({
              name: "hub_submit",
              arguments: {
                projectId,
                sessionId: "sess-t12",
                planId: plan1.planId,
                policyVersion,
                requestKey: "stdio-t12-unverified-zero-block",
              },
            })
          ).structuredContent as { result: { job: JobDetailView } }
        ).result.job;
        assert.equal(zeroSub.status, "blocked");
        assert.equal(zeroSub.blockedCode, HUB_ERROR_CODES.COST_UNKNOWN);

        // AC1: Verify 0 generate calls so far!
        const gensBeforeValid = readTraceEntries(traceFile).filter(
          (t) => t.argv[0] === "video" && (t.argv[1] === "t2v" || t.argv[1] === "i2v"),
        );
        assert.equal(gensBeforeValid.length, 0);

        // AC1: Dual limit (video_count > taskLimit=2 blocked at hub_plan with 0 generate calls)
        const overCountPlan = (
          (
            await conn1.client.callTool({
              name: "hub_plan",
              arguments: {
                projectId,
                sessionId: "sess-t12",
                goal: "超条数上限验证",
                steps: [
                  {
                    stepId: "vid_over_cnt",
                    title: "超条数",
                    platform: "flow",
                    action: "flow:generate_video",
                    modelId: "veo-3-fast",
                    durationSeconds: 5,
                    resolution: "720p",
                    aspectRatio: "16:9",
                    count: 3,
                    creditPool: "daily_flow_credits",
                    creditsPerItemUpperBound: 5,
                  },
                ],
              },
            })
          ).structuredContent as { plan: PlanPreviewResult }
        ).plan;
        assert.equal(overCountPlan.canDispatch, false);
        assert.ok(overCountPlan.blockers.some((b) => b.code === HUB_ERROR_CODES.BUDGET_BLOCKED));

        // AC2 + AC4: Submit valid i2v video that stays queued/rendering until poll timeout -> reconciling + frozen reserve!
        writeState({
          statusMode: "delayed_until_ready",
          readyAfterRestart: false,
          nextRemoteId: "vid_restart_01",
        });
        const delaySub = (
          (
            await conn1.client.callTool({
              name: "hub_submit",
              arguments: {
                projectId,
                sessionId: "sess-t12",
                planId: plan1.planId,
                policyVersion,
                requestKey: "stdio-t12-delayed-restart",
              },
            })
          ).structuredContent as { result: { job: JobDetailView } }
        ).result.job;
        delayedJobId = delaySub.jobId;
        assert.equal(delaySub.status, "reconciling");
        assert.equal(delaySub.flowVideoItems?.length, 1);
        assert.equal(delaySub.flowVideoItems![0]!.remoteId, "vid_restart_01");
        assert.ok(delaySub.flowVideoItems![0]!.inFlightRiskNote.includes("在途扣费风险"));
        assert.ok(delaySub.flowVideoItems![0]!.inFlightRiskNote.includes("绝不假定"));

        // Verify real subprocess CLI args enforced --provider flow, --duration 5s, --resolution 720p, --count 1, --max-credits 10, GFLOW_CLI_MAX_CREDITS=10, and --ref!
        const genCalls1 = readTraceEntries(traceFile).filter(
          (t) => t.argv[0] === "video" && t.argv[1] === "i2v",
        );
        assert.equal(genCalls1.length, 1);
        const call = genCalls1[0]!;
        assert.equal(call.argv[call.argv.indexOf("--provider") + 1], "flow");
        assert.equal(call.argv[call.argv.indexOf("--duration") + 1], "5s");
        assert.equal(call.argv[call.argv.indexOf("--resolution") + 1], "720p");
        assert.equal(call.argv[call.argv.indexOf("--count") + 1], "1");
        assert.equal(call.argv[call.argv.indexOf("--max-credits") + 1], "10");
        assert.equal(call.envMaxCredits, "10");
        assert.ok(call.argv.includes("--ref"));
      } finally {
        await conn1.client.close();
        await conn1.transport.close();
      }

      // === Process 2: Restart MCP Server -> startup auto-reconciles vid_restart_01 via video status + media download (0 resubmits!) ===
      writeState({
        statusMode: "delayed_until_ready",
        readyAfterRestart: true,
        nextRemoteId: "vid_restart_01",
      });
      const conn2 = await connectServer(dataDir, isolatedCwd, "t12-stdio-proc2", baseCliEnv);
      try {
        const recJobRes = await conn2.client.callTool({
          name: "hub_jobs",
          arguments: { projectId, jobId: delayedJobId },
        });
        assert.equal(recJobRes.isError, false, getTextContent(recJobRes));
        const recJob = (recJobRes.structuredContent as { job: JobDetailView }).job;
        assert.equal(recJob.status, "completed");
        assert.equal(recJob.flowVideoItems![0]!.status, "completed");
        assert.equal(recJob.flowVideoItems![0]!.openable, true);
        assert.equal(recJob.flowVideoItems![0]!.containerFormat, "mp4");

        // Verify genuine ISO BMFF MP4 file on disk
        const diskPath = path.join(ws, ...recJob.flowVideoItems![0]!.relativePath!.split("/"));
        assert.equal(fs.existsSync(diskPath), true);
        const inspected = inspectFlowVideoBytes(fs.readFileSync(diskPath));
        assert.equal(inspected.ok, true);
        assert.equal(inspected.format, "mp4");

        // Verify 0 resubmissions occurred during restart recovery!
        const gensAfterRestart = readTraceEntries(traceFile).filter(
          (t) => t.argv[0] === "video" && (t.argv[1] === "t2v" || t.argv[1] === "i2v"),
        );
        assert.equal(gensAfterRestart.length, 1, "Restart recovery MUST NOT resubmit video generation!");

        // === AC3: Truncated MP4 download -> redownload_artifact recovers valid MP4 with 0 regenerations! ===
        writeState({
          statusMode: "normal",
          instantReady: true,
          downloadMode: "truncated_mp4",
          nextRemoteId: "vid_corrupt_02",
        });
        const planT2v = (
          (
            await conn2.client.callTool({
              name: "hub_plan",
              arguments: {
                projectId,
                sessionId: "sess-t12",
                goal: "纯提示词 MP4 损坏补下载验证",
                steps: [
                  {
                    stepId: "vid_t2v_corrupt",
                    title: "文生视频损坏核验",
                    platform: "flow",
                    action: "flow:generate_video",
                    modelId: "veo-3-fast",
                    durationSeconds: 5,
                    resolution: "720p",
                    aspectRatio: "16:9",
                    count: 1,
                    prompt: "晨雾中的山间古亭镜头缓推",
                    creditPool: "daily_flow_credits",
                    creditsPerItemUpperBound: 10,
                  },
                ],
              },
            })
          ).structuredContent as { plan: PlanPreviewResult }
        ).plan;
        const corruptSub = (
          (
            await conn2.client.callTool({
              name: "hub_submit",
              arguments: {
                projectId,
                sessionId: "sess-t12",
                planId: planT2v.planId,
                policyVersion,
                requestKey: "stdio-t12-corrupt-mp4",
              },
            })
          ).structuredContent as { result: { job: JobDetailView } }
        ).result.job;
        assert.equal(corruptSub.status, "reconciling");
        assert.equal(corruptSub.flowVideoItems![0]!.status, "redownload_needed");

        // Switch download mode to healthy MP4 and trigger redownload_artifact -> regenerateCount MUST be 0!
        const gensBeforeRedl = readTraceEntries(traceFile).filter(
          (t) => t.argv[0] === "video" && (t.argv[1] === "t2v" || t.argv[1] === "i2v"),
        ).length;
        writeState({
          statusMode: "normal",
          instantReady: true,
          downloadMode: "valid",
          nextRemoteId: "vid_corrupt_02",
        });
        const redlRes = await conn2.client.callTool({
          name: "hub_control",
          arguments: {
            action: "redownload_artifact",
            projectId,
            jobId: corruptSub.jobId,
            stepId: "vid_t2v_corrupt",
          },
        });
        const redlCtrl = (redlRes.structuredContent as { result: HubControlResult }).result;
        assert.equal(redlCtrl.regenerateCount, 0);
        assert.equal(redlCtrl.job!.status, "completed");
        assert.equal(redlCtrl.job!.flowVideoItems![0]!.openable, true);
        const gensAfterRedl = readTraceEntries(traceFile).filter(
          (t) => t.argv[0] === "video" && (t.argv[1] === "t2v" || t.argv[1] === "i2v"),
        ).length;
        assert.equal(gensAfterRedl, gensBeforeRedl, "Redownload MUST emit ZERO extra video generate calls!");

        // === AC4: Pre-dispatch quote spike (10 -> 28 > taskLimit 25) -> BUDGET_BLOCKED, 0 generate calls! ===
        writeState({ creditsOverride: 28 });
        const spikeSub = (
          (
            await conn2.client.callTool({
              name: "hub_submit",
              arguments: {
                projectId,
                sessionId: "sess-t12",
                planId: planT2v.planId,
                policyVersion,
                requestKey: "stdio-t12-quote-spike",
              },
            })
          ).structuredContent as { result: { job: JobDetailView } }
        ).result.job;
        assert.equal(spikeSub.status, "blocked");
        assert.equal(spikeSub.blockedCode, HUB_ERROR_CODES.BUDGET_BLOCKED);
        const gensAfterSpike = readTraceEntries(traceFile).filter(
          (t) => t.argv[0] === "video" && (t.argv[1] === "t2v" || t.argv[1] === "i2v"),
        ).length;
        assert.equal(gensAfterSpike, gensAfterRedl, "Quote spike MUST stop before generating!");

        // === AC4: Remote render failure with confirmed charge -> failed & settled once ===
        writeState({
          creditsOverride: 10,
          statusMode: "render_failed_charged",
          nextRemoteId: "vid_fail_03",
        });
        const failSub = (
          (
            await conn2.client.callTool({
              name: "hub_submit",
              arguments: {
                projectId,
                sessionId: "sess-t12",
                planId: planT2v.planId,
                policyVersion,
                requestKey: "stdio-t12-render-fail",
              },
            })
          ).structuredContent as { result: { job: JobDetailView } }
        ).result.job;
        assert.equal(failSub.status, "failed");
        assert.equal(failSub.flowVideoItems![0]!.status, "failed");
        assert.equal(failSub.flowVideoItems![0]!.actualCredits, 10);

        // === AC2: Non-refund-assuming cancel when remote is STILL rendering -> stays reconciling + reserve frozen! ===
        writeState({
          creditsOverride: 10,
          statusMode: "always_rendering",
          nextRemoteId: "vid_cancel_freeze_04",
        });
        const freezeSub = (
          (
            await conn2.client.callTool({
              name: "hub_submit",
              arguments: {
                projectId,
                sessionId: "sess-t12",
                planId: planT2v.planId,
                policyVersion,
                requestKey: "stdio-t12-cancel-freeze",
              },
            })
          ).structuredContent as { result: { job: JobDetailView } }
        ).result.job;
        assert.equal(freezeSub.status, "reconciling");
        const cancelFreezeRes = await conn2.client.callTool({
          name: "hub_control",
          arguments: {
            action: "cancel_job",
            projectId,
            jobId: freezeSub.jobId,
            expectedVersion: freezeSub.controlVersion,
            reason: "测试取消正在渲染的远端视频绝不假定已退款",
          },
        });
        const cancelFreezeCtrl = (cancelFreezeRes.structuredContent as { result: HubControlResult }).result;
        assert.equal(cancelFreezeCtrl.possibleCharge, true);
        assert.equal(cancelFreezeCtrl.job!.status, "reconciling");

        // === Redaction & MCP 1 MiB trajectory cap check (NO raw video binary in MCP responses!) ===
        const statusRes = await conn2.client.callTool({ name: "hub_status", arguments: { projectId } });
        const artRes = await conn2.client.callTool({
          name: "hub_artifacts",
          arguments: { projectId, jobId: delayedJobId },
        });
        const statusJson = JSON.stringify(statusRes.structuredContent);
        const artJson = JSON.stringify(artRes.structuredContent);
        assert.equal(detectSensitivePatterns(statusJson).length, 0);
        assert.equal(detectSensitivePatterns(getTextContent(statusRes)).length, 0);
        assert.equal(detectSensitivePatterns(artJson).length, 0);
        assert.equal(detectSensitivePatterns(getTextContent(artRes)).length, 0);
        assert.ok(Buffer.byteLength(artJson, "utf-8") < 64 * 1024, "Artifact MCP response MUST stay lightweight (metadata only)!");
      } finally {
        await conn2.client.close();
        await conn2.transport.close();
      }

      // === Process 3 (AC3 Isolation): AI_HUB_FLOW_VIDEO_DISABLED=true blocks video ONLY; Flow images (T11) & read-only keep working 100%! ===
      const conn3 = await connectServer(dataDir, isolatedCwd, "t12-stdio-proc3-isolated", {
        ...baseCliEnv,
        AI_HUB_FLOW_VIDEO_DISABLED: "true",
      });
      try {
        const statusDisabledRes = await conn3.client.callTool({
          name: "hub_status",
          arguments: { projectId },
        });
        const snapDisabled = statusDisabledRes.structuredContent as unknown as HubSnapshot;
        const flowPlatform = snapDisabled.platforms.find((p) => p.id === "flow")!;
        assert.equal(flowPlatform.flowVideoDisabled, true);
        assert.ok(flowPlatform.flowVideoDisabledReason?.includes("AI_HUB_FLOW_VIDEO_DISABLED"));

        // Flow video MUST be blocked cleanly with ADAPTER_UNAVAILABLE
        const vidPlanDisabled = (
          (
            await conn3.client.callTool({
              name: "hub_plan",
              arguments: {
                projectId,
                sessionId: "sess-t12",
                goal: "视频禁用状态下拦截验证",
                steps: [
                  {
                    stepId: "vid_when_disabled",
                    title: "视频禁用测试",
                    platform: "flow",
                    action: "flow:generate_video",
                    modelId: "veo-3-fast",
                    durationSeconds: 5,
                    resolution: "720p",
                    aspectRatio: "16:9",
                    count: 1,
                    creditPool: "daily_flow_credits",
                    creditsPerItemUpperBound: 10,
                  },
                ],
              },
            })
          ).structuredContent as { plan: PlanPreviewResult }
        ).plan;
        const vidSubDisabled = (
          (
            await conn3.client.callTool({
              name: "hub_submit",
              arguments: {
                projectId,
                sessionId: "sess-t12",
                planId: vidPlanDisabled.planId,
                policyVersion,
                requestKey: "stdio-t12-video-disabled-block",
              },
            })
          ).structuredContent as { result: { job: JobDetailView } }
        ).result.job;
        assert.equal(vidSubDisabled.status, "blocked");
        assert.equal(vidSubDisabled.blockedCode, HUB_ERROR_CODES.ADAPTER_UNAVAILABLE);

        // Flow image (T11) MUST STILL WORK 100%!
        const imgPlan = (
          (
            await conn3.client.callTool({
              name: "hub_plan",
              arguments: {
                projectId,
                sessionId: "sess-t12",
                goal: "视频关闭时图片功能隔离验证",
                steps: [
                  {
                    stepId: "img_still_ok",
                    title: "隔离单张生图",
                    platform: "flow",
                    action: "flow:generate_image",
                    modelId: "nano3",
                    aspectRatio: "1:1",
                    outputWidth: 64,
                    outputHeight: 64,
                    count: 1,
                    creditPool: "daily_flow_credits",
                    creditsPerItemUpperBound: 2,
                  },
                ],
              },
            })
          ).structuredContent as { plan: PlanPreviewResult }
        ).plan;
        assert.equal(imgPlan.canDispatch, true);
        const imgSub = (
          (
            await conn3.client.callTool({
              name: "hub_submit",
              arguments: {
                projectId,
                sessionId: "sess-t12",
                planId: imgPlan.planId,
                policyVersion,
                requestKey: "stdio-t12-img-isolated-ok",
              },
            })
          ).structuredContent as { result: { job: JobDetailView } }
        ).result.job;
        assert.equal(imgSub.status, "completed");
        assert.equal(imgSub.flowImageItems?.length, 1);
        const imgDiskPath = path.join(ws, ...imgSub.flowImageItems![0]!.relativePath!.split("/"));
        assert.equal(inspectFlowImageBytes(fs.readFileSync(imgDiskPath)).ok, true);
      } finally {
        await conn3.client.close();
        await conn3.transport.close();
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
