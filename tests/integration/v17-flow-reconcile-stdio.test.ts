// V17 (#37): End-to-end stdio MCP integration tests for Flow disconnected item reconcile & redownload-only recovery
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps";
import { inspectFlowImageBytes, inspectFlowVideoBytes } from "../../src/adapters/index.js";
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
 * Isolated fake Flow `gflow` CLI script supporting BOTH image & video commands
 * with zero network and zero real spend.
 */
function writeFakeV17GflowScript(scriptPath: string): void {
  const code = `import crypto from "node:crypto";
import fs from "node:fs";
import zlib from "node:zlib";

const stateFile = process.env.FAKE_V17_STATE_FILE;
const traceFile = process.env.FAKE_V17_TRACE_FILE;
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

function makeBox(type, payload) {
  const out = Buffer.alloc(8 + payload.length);
  out.writeUInt32BE(out.length, 0);
  out.write(type, 4, 4, "ascii");
  payload.copy(out, 8);
  return out;
}
function makeValidMp4(seed, durationSeconds) {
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
  const media = Buffer.alloc(2048);
  for (let i = 0; i < media.length; i += 1) media[i] = (i * 19 + seed * 37) & 0xff;
  return Buffer.concat([ftyp, moov, makeBox("mdat", media)]);
}

function loadState() {
  try { return JSON.parse(fs.readFileSync(stateFile, "utf-8")); } catch { return {}; }
}
function saveState(st) {
  fs.writeFileSync(stateFile, JSON.stringify(st, null, 2), "utf-8");
}

if (argv.includes("--help") || argv.includes("--version")) {
  process.stderr.write("Unsupported fake CLI probe");
  process.exit(1);
}

const state = loadState();
const head = argv[0] + " " + argv[1];
const maxCredits = getFlag("--max-credits");
if (traceFile) {
  fs.appendFileSync(traceFile, JSON.stringify({
    head,
    itemIndex: getFlag("--item-index"),
    id: getFlag("--id"),
    maxCredits: maxCredits !== null ? Number(maxCredits) : null,
  }) + "\\n", "utf-8");
}

const sizeFlag = getFlag("--size") || "64x64";
const [wStr, hStr] = sizeFlag.split("x");
const width = Number(wStr) || 64;
const height = Number(hStr) || 64;
const seedBase = Number(state.seedBase || 100);

if (head === "image quote") {
  const credits = Number(state.imageQuoteCredits ?? 15);
  console.log(JSON.stringify({
    provider: "flow",
    credit_pool: "daily_flow_credits",
    credit_pool_verified: true,
    credits_per_item: credits,
    available_credits: 100,
  }));
  process.exit(0);
}

if (head === "video quote") {
  const credits = Number(state.videoQuoteCredits ?? 20);
  console.log(JSON.stringify({
    provider: "flow",
    credit_pool: "daily_flow_credits",
    credit_pool_verified: true,
    credits_per_item: credits,
    available_credits: 100,
    model: getFlag("--model"),
    duration_seconds: 5,
    resolution: getFlag("--resolution") || "720p",
    aspect_ratio: getFlag("--aspect") || "16:9",
  }));
  process.exit(0);
}

if (head === "image t2i" || head === "image i2i") {
  const itemIdx = Number(getFlag("--item-index") || "1");
  const outPath = getFlag("--output");
  const credits = Number(state.imageQuoteCredits ?? 15);
  if (state.disconnectOnItem === itemIdx && !state.disconnectedOnce) {
    state.disconnectedOnce = true;
    saveState(state);
    console.error("ECONNRESET connection lost after submit");
    console.log(JSON.stringify({
      status: "disconnected",
      receipt_lost: true,
      remote_id: "v17_rem_img_" + itemIdx,
    }));
    process.exit(1);
  }
  const bytes = makePng(width, height, seedBase + itemIdx);
  fs.writeFileSync(outPath, bytes);
  console.log(JSON.stringify({
    provider: "flow",
    remote_id: "v17_rem_img_" + itemIdx,
    remote_artifact_ref: "v17_rem_img_" + itemIdx + "#png",
    credit_pool: "daily_flow_credits",
    actual_credits: credits,
    settlement_source: "platform_verified",
  }));
  process.exit(0);
}

if (head === "video t2v" || head === "video i2v") {
  const remoteId = "v17_rem_vid_1";
  const credits = Number(state.videoQuoteCredits ?? 20);
  console.log(JSON.stringify({
    provider: "flow",
    status: "queued",
    remote_id: remoteId,
    remote_artifact_ref: remoteId + "#mp4",
    credit_pool: "daily_flow_credits",
    quoted_credits: credits,
    progress_percent: 20,
  }));
  process.exit(0);
}

if (head === "video status") {
  const remoteId = getFlag("--id") || "v17_rem_vid_1";
  const credits = Number(state.videoQuoteCredits ?? 20);
  const bytes = makeValidMp4(77, 5);
  const sha = crypto.createHash("sha256").update(bytes).digest("hex");
  console.log(JSON.stringify({
    provider: "flow",
    state: state.videoStatusState || "ready",
    remote_id: remoteId,
    remote_artifact_ref: remoteId + "#mp4",
    credit_pool: "daily_flow_credits",
    actual_credits: credits,
    settlement_source: "platform_verified",
    container_format: "mp4",
    duration_seconds: 5,
    expected_size_bytes: bytes.length,
    expected_sha256: sha,
  }));
  process.exit(0);
}

if (head === "media status") {
  const remoteId = getFlag("--id") || "v17_rem_img_3";
  const credits = Number(state.imageQuoteCredits ?? 15);
  console.log(JSON.stringify({
    provider: "flow",
    state: state.mediaStatusState || "unknown",
    remote_id: remoteId,
    remote_artifact_ref: remoteId + "#png",
    credit_pool: "daily_flow_credits",
    actual_credits: credits,
    settlement_source: "platform_verified",
  }));
  process.exit(0);
}

if (head === "media download") {
  const ref = getFlag("--id") || "v17_rem_img_3#png";
  const outPath = getFlag("--output");
  if (ref.endsWith("#mp4")) {
    const bytes = makeValidMp4(77, 5);
    fs.writeFileSync(outPath, bytes);
    console.log(JSON.stringify({
      provider: "flow",
      remote_artifact_ref: ref,
      expected_size_bytes: bytes.length,
      expected_sha256: crypto.createHash("sha256").update(bytes).digest("hex"),
      container_format: "mp4",
      duration_seconds: 5,
    }));
    process.exit(0);
  }
  const m = /_(\\d+)#/.exec(ref);
  const idx = m ? Number(m[1]) : 3;
  const bytes = makePng(width, height, seedBase + idx);
  fs.writeFileSync(outPath, bytes);
  console.log(JSON.stringify({
    provider: "flow",
    remote_artifact_ref: ref,
    expected_sha256: crypto.createHash("sha256").update(bytes).digest("hex"),
  }));
  process.exit(0);
}

console.error("Unsupported fake command: " + head);
process.exit(2);
`;
  fs.writeFileSync(scriptPath, code, "utf-8");
}

function readTrace(traceFile: string): Array<{
  head: string;
  itemIndex: string | null;
  id: string | null;
  maxCredits: number | null;
}> {
  if (!fs.existsSync(traceFile)) return [];
  return fs
    .readFileSync(traceFile, "utf-8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

async function connectServer(
  dataDir: string,
  cwd: string,
  extraEnv: Record<string, string>,
) {
  const client = new Client(
    { name: "v17-test-client", version: "1.0.0" },
    {
      capabilities: {
        extensions: {
          "io.modelcontextprotocol/ui": { mimeTypes: [RESOURCE_MIME_TYPE] },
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
  return (confirmRes.structuredContent as { result: { policyVersion: number } }).result.policyVersion;
}

describe("V17 (#37) Flow disconnected item reconcile & redownload-only recovery (stdio MCP)", () => {
  it("handles 4-image #3 disconnect, unknown hold, corrupted redownload-only, restart + replay idempotency, and single settlement", async () => {
    const rootDir = createTempDir("ai-hub-v17-img-");
    const cwd = path.join(rootDir, "cwd");
    const ws = path.join(rootDir, "workspace");
    const dataDir = path.join(rootDir, "data");
    const cliScript = path.join(rootDir, "fake-gflow.mjs");
    const stateFile = path.join(rootDir, "fake-state.json");
    const traceFile = path.join(rootDir, "fake-trace.jsonl");
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    writeFakeV17GflowScript(cliScript);

    const writeState = (patch: Record<string, unknown>) => {
      const cur = fs.existsSync(stateFile)
        ? (JSON.parse(fs.readFileSync(stateFile, "utf-8")) as Record<string, unknown>)
        : {};
      fs.writeFileSync(stateFile, JSON.stringify({ ...cur, ...patch }, null, 2), "utf-8");
    };
    writeState({
      imageQuoteCredits: 15,
      disconnectOnItem: 3,
      disconnectedOnce: false,
      mediaStatusState: "unknown",
      seedBase: 100,
    });

    const extraEnv = {
      AI_HUB_FLOW_IMAGE_CLI_SCRIPT: cliScript,
      AI_HUB_FLOW_VIDEO_CLI_SCRIPT: cliScript,
      AI_HUB_FLOW_LEGACY_COMPAT_MODE: "legacy_0_2",
      FAKE_V17_STATE_FILE: stateFile,
      FAKE_V17_TRACE_FILE: traceFile,
    };

    let conn = await connectServer(dataDir, cwd, extraEnv);
    try {
      const openRes = await conn.client.callTool({
        name: "hub_open",
        arguments: { workspacePath: ws, projectAlias: "v17-img-test", sessionId: "sess-v17-img" },
      });
      const projectId = (openRes.structuredContent as HubSnapshot).activeProject!.projectId;

      const policyVersion = await proposeAndConfirmPolicy(conn.client, {
        projectId,
        sessionId: "sess-v17-img",
        reason: "V17 四张图失联测试授权",
        changes: {
          accountAlias: "flow-member-a",
          allowedPlatforms: ["flow"],
          allowedActions: ["flow:generate_image"],
          flow: {
            flowCredits: { accountCycleLimit: 100, projectLimit: 100, taskLimit: 80, safetyMargin: 0 },
            imageCount: { accountCycleLimit: 10, projectLimit: 10, taskLimit: 6, safetyMargin: 0 },
            allowedCreditPools: ["daily_flow_credits"],
          },
        },
      });

      const planRes = await conn.client.callTool({
        name: "hub_plan",
        arguments: {
          projectId,
          sessionId: "sess-v17-img",
          goal: "V17 四张图第 3 张失联测试",
          expandPerImage: true,
          steps: [
            {
              stepId: "batch_4",
              title: "参考图",
              platform: "flow",
              action: "flow:generate_image",
              modelId: "nano3",
              aspectRatio: "1:1",
              outputWidth: 64,
              outputHeight: 64,
              count: 4,
              creditPool: "daily_flow_credits",
              creditsPerItemUpperBound: 15,
            },
          ],
        },
      });
      assert.equal(planRes.isError, false, getTextContent(planRes));
      const plan = (planRes.structuredContent as { plan: PlanPreviewResult }).plan;
      assert.equal(plan.canDispatch, true);

      const submitRes = await conn.client.callTool({
        name: "hub_submit",
        arguments: {
          projectId,
          sessionId: "sess-v17-img",
          planId: plan.planId,
          policyVersion,
          requestKey: "v17_4img_disconnect_1",
        },
      });
      assert.equal(submitRes.isError, false, getTextContent(submitRes));
      const submittedJob = (submitRes.structuredContent as { job: JobDetailView }).job;
      assert.equal(submittedJob.status, "reconciling");
      assert.equal(submittedJob.flowImageItems?.length, 4);

      const [img1, img2, img3, img4] = submittedJob.flowImageItems!;
      // Invariant 1: #1 & #2 completed and openable on disk
      assert.equal(img1!.status, "completed");
      assert.equal(img2!.status, "completed");
      assert.equal(inspectFlowImageBytes(fs.readFileSync(path.join(ws, img1!.relativePath!))).decodable, true);
      assert.equal(inspectFlowImageBytes(fs.readFileSync(path.join(ws, img2!.relativePath!))).decodable, true);

      // Invariant 2: #3 reconciling (held), #4 paused/waiting (0 generateCalls!)
      assert.equal(img3!.status, "reconciling");
      assert.equal(img4!.status, "waiting_upstream");
      assert.equal(
        readTrace(traceFile).filter((t) => t.head === "image t2i" && t.itemIndex === "4").length,
        0,
        "image #4 must NOT be dispatched while #3 is reconciling",
      );

      // Invariant 3: flowRecoverySummary surfaces exact state & warning
      const frInitial = submittedJob.flowRecoverySummary!;
      assert.ok(frInitial);
      assert.equal(frInitial.preservedOpenableCount, 2);
      assert.equal(frInitial.reconcilingCount, 1);
      assert.equal(frInitial.pausedOrQueuedCount, 1);
      assert.equal(frInitial.heldReservationCreditsMinor, 15);
      assert.equal(frInitial.blindRetryBlocked, true);
      assert.equal(frInitial.regenerationCount, 0);
      assert.match(frInitial.possibleChargeWarning ?? "", /可能已扣积分/);

      // Branch A: remote_unknown -> keeps held & retry_unsubmitted blocked!
      const recUnknownRes = await conn.client.callTool({
        name: "hub_control",
        arguments: {
          action: "reconcile",
          projectId,
          sessionId: "sess-v17-img",
          jobId: submittedJob.jobId,
          stepId: img3!.stepId,
          continueDownstream: false,
        },
      });
      const recUnknown = (recUnknownRes.structuredContent as { result: HubControlResult }).result;
      assert.equal(recUnknown.possibleCharge, true);
      assert.equal(recUnknown.resubmitCount, 0);
      assert.equal(recUnknown.regenerateCount, 0);
      assert.equal(recUnknown.flowRecoverySummary?.reconcilingCount, 1);
      assert.equal(recUnknown.flowRecoverySummary?.heldReservationCreditsMinor, 15);
      assert.match(getTextContent(recUnknownRes), /可能已扣积分/);

      const blindRetryRes = await conn.client.callTool({
        name: "hub_control",
        arguments: {
          action: "retry_unsubmitted",
          projectId,
          sessionId: "sess-v17-img",
          jobId: submittedJob.jobId,
          stepId: img3!.stepId,
        },
      });
      assert.equal(blindRetryRes.isError, true);
      assert.match(getTextContent(blindRetryRes), new RegExp(HUB_ERROR_CODES.SUBMISSION_UNKNOWN));

      // Branch B: remote_succeeded -> reconcile recovers #3 ONCE (no regen!)
      writeState({ mediaStatusState: "succeeded" });
      const recOkRes = await conn.client.callTool({
        name: "hub_control",
        arguments: {
          action: "reconcile",
          projectId,
          sessionId: "sess-v17-img",
          jobId: submittedJob.jobId,
          stepId: img3!.stepId,
          commandId: "v17-rec-ok-1",
          continueDownstream: false,
        },
      });
      const recOk = (recOkRes.structuredContent as { result: HubControlResult }).result;
      const img3AfterOk = recOk.job!.flowImageItems!.find((i) => i.stepId === img3!.stepId)!;
      assert.equal(img3AfterOk.status, "completed");
      const img3Full = path.join(ws, img3AfterOk.relativePath!);
      const originalImg3Sha = img3AfterOk.sha256!;
      assert.equal(inspectFlowImageBytes(fs.readFileSync(img3Full)).decodable, true);

      const genCountBeforeRedl = readTrace(traceFile).filter((t) => t.head === "image t2i").length;

      // Corrupt local PNG #3 on disk -> redownload_artifact restores it with 0 regenerations!
      fs.writeFileSync(img3Full, Buffer.from("CORRUPTED_PNG_BYTES"));
      const redlRes = await conn.client.callTool({
        name: "hub_control",
        arguments: {
          action: "redownload_artifact",
          projectId,
          sessionId: "sess-v17-img",
          jobId: submittedJob.jobId,
          stepId: img3!.stepId,
          commandId: "v17-redl-ok-1",
          continueDownstream: false,
        },
      });
      const redl = (redlRes.structuredContent as { result: HubControlResult }).result;
      assert.equal(redl.applied, true);
      assert.equal(redl.regenerateCount, 0);
      assert.equal(
        readTrace(traceFile).filter((t) => t.head === "image t2i").length,
        genCountBeforeRedl,
        "redownload_artifact MUST NOT regenerate image #3",
      );
      const restoredCheck = inspectFlowImageBytes(fs.readFileSync(img3Full));
      assert.equal(restoredCheck.decodable, true);
      assert.equal(restoredCheck.sha256, originalImg3Sha);

      // Restart REAL child-process MCP server and replay commandId + duplicate reconcile!
      await conn.client.close();
      conn = await connectServer(dataDir, cwd, extraEnv);

      const replayRes = await conn.client.callTool({
        name: "hub_control",
        arguments: {
          action: "reconcile",
          projectId,
          sessionId: "sess-v17-img",
          jobId: submittedJob.jobId,
          stepId: img3!.stepId,
          commandId: "v17-rec-ok-1",
          continueDownstream: false,
        },
      });
      const replay = (replayRes.structuredContent as { result: HubControlResult }).result;
      assert.equal(replay.idempotent, true);
      assert.equal(replay.resubmitCount, 0);
      assert.equal(replay.regenerateCount, 0);

      // Late duplicate reconcile with brand-new commandId -> strictly 1 settlement!
      const lateRes = await conn.client.callTool({
        name: "hub_control",
        arguments: {
          action: "reconcile",
          projectId,
          sessionId: "sess-v17-img",
          jobId: submittedJob.jobId,
          stepId: img3!.stepId,
          commandId: "v17-rec-late-2",
          continueDownstream: false,
        },
      });
      const late = (lateRes.structuredContent as { result: HubControlResult }).result;
      assert.equal(late.flowRecoverySummary?.exactlyOnceSettled, true);
      assert.equal(late.flowRecoverySummary?.regenerationCount, 0);

      // Verify SQLite budget_ledger_entries directly: strictly 1 settle entry for img3!
      const rawDb = new DatabaseSync(path.join(dataDir, "ai-hub.sqlite"), { readOnly: true });
      try {
        const settleRows = rawDb
          .prepare(
            `SELECT COUNT(*) AS cnt FROM budget_ledger_entries
             WHERE job_id = ? AND step_id = ? AND entry_type = 'settle' AND unit_key = 'flow_credits'`,
          )
          .get(submittedJob.jobId, img3!.stepId) as { cnt: number };
        assert.equal(Number(settleRows.cnt), 1, "img3 MUST settle strictly ONCE across restart & replays");
      } finally {
        rawDb.close();
      }

      assert.deepEqual(detectSensitivePatterns(getTextContent(recUnknownRes)), []);
      assert.deepEqual(detectSensitivePatterns(getTextContent(redlRes)), []);
    } finally {
      await conn.client.close();
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it("supports confirmed_not_submitted safe retry ONLY for #3, and blocks #4 on manual pause or quote spike", async () => {
    const rootDir = createTempDir("ai-hub-v17-guard-");
    const cwd = path.join(rootDir, "cwd");
    const ws = path.join(rootDir, "workspace");
    const dataDir = path.join(rootDir, "data");
    const cliScript = path.join(rootDir, "fake-gflow.mjs");
    const stateFile = path.join(rootDir, "fake-state.json");
    const traceFile = path.join(rootDir, "fake-trace.jsonl");
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    writeFakeV17GflowScript(cliScript);

    const writeState = (patch: Record<string, unknown>) => {
      const cur = fs.existsSync(stateFile)
        ? (JSON.parse(fs.readFileSync(stateFile, "utf-8")) as Record<string, unknown>)
        : {};
      fs.writeFileSync(stateFile, JSON.stringify({ ...cur, ...patch }, null, 2), "utf-8");
    };
    writeState({
      imageQuoteCredits: 15,
      disconnectOnItem: 3,
      disconnectedOnce: false,
      mediaStatusState: "not_submitted",
      seedBase: 300,
    });

    const conn = await connectServer(dataDir, cwd, {
      AI_HUB_FLOW_IMAGE_CLI_SCRIPT: cliScript,
      AI_HUB_FLOW_VIDEO_CLI_SCRIPT: cliScript,
      AI_HUB_FLOW_LEGACY_COMPAT_MODE: "legacy_0_2",
      FAKE_V17_STATE_FILE: stateFile,
      FAKE_V17_TRACE_FILE: traceFile,
    });
    try {
      const openRes = await conn.client.callTool({
        name: "hub_open",
        arguments: { workspacePath: ws, projectAlias: "v17-guard-test", sessionId: "sess-v17-guard" },
      });
      const projectId = (openRes.structuredContent as HubSnapshot).activeProject!.projectId;

      const policyVersion = await proposeAndConfirmPolicy(conn.client, {
        projectId,
        sessionId: "sess-v17-guard",
        reason: "V17 未提交重试与续派门禁测试授权",
        changes: {
          accountAlias: "flow-member-b",
          allowedPlatforms: ["flow"],
          allowedActions: ["flow:generate_image"],
          flow: {
            flowCredits: { accountCycleLimit: 100, projectLimit: 100, taskLimit: 80, safetyMargin: 0 },
            imageCount: { accountCycleLimit: 10, projectLimit: 10, taskLimit: 6, safetyMargin: 0 },
            allowedCreditPools: ["daily_flow_credits"],
          },
        },
      });

      const planRes = await conn.client.callTool({
        name: "hub_plan",
        arguments: {
          projectId,
          sessionId: "sess-v17-guard",
          goal: "V17 未提交重试与续派门禁测试",
          expandPerImage: true,
          steps: [
            {
              stepId: "batch_guard",
              title: "门禁图",
              platform: "flow",
              action: "flow:generate_image",
              modelId: "nano3",
              aspectRatio: "1:1",
              outputWidth: 64,
              outputHeight: 64,
              count: 4,
              creditPool: "daily_flow_credits",
              creditsPerItemUpperBound: 15,
            },
          ],
        },
      });
      const plan = (planRes.structuredContent as { plan: PlanPreviewResult }).plan;
      const submitRes = await conn.client.callTool({
        name: "hub_submit",
        arguments: {
          projectId,
          sessionId: "sess-v17-guard",
          planId: plan.planId,
          policyVersion,
          requestKey: "v17_guard_1",
        },
      });
      const job = (submitRes.structuredContent as { job: JobDetailView }).job;
      const [img1, img2, img3, img4] = job.flowImageItems!;

      // First reconcile #3 -> remote confirms not_submitted -> releases reservation & enables safe retry ONLY for #3
      const recRes = await conn.client.callTool({
        name: "hub_control",
        arguments: {
          action: "reconcile",
          projectId,
          sessionId: "sess-v17-guard",
          jobId: job.jobId,
          stepId: img3!.stepId,
        },
      });
      const rec = (recRes.structuredContent as { result: HubControlResult }).result;
      assert.equal(rec.flowRecoverySummary?.confirmedUnsubmittedCount, 1);
      assert.equal(
        rec.job!.steps.find((s) => s.stepId === img3!.stepId)?.canSafeRetry,
        true,
      );

      // Verify ONLY #3 is retried when continueDownstream=false; #1 & #2 untouched; #4 stays queued!
      const gensBeforeRetry = readTrace(traceFile).filter((t) => t.head === "image t2i");
      const retryRes = await conn.client.callTool({
        name: "hub_control",
        arguments: {
          action: "retry_unsubmitted",
          projectId,
          sessionId: "sess-v17-guard",
          jobId: job.jobId,
          stepId: img3!.stepId,
          continueDownstream: false,
        },
      });
      const retried = (retryRes.structuredContent as { result: HubControlResult }).result;
      assert.equal(retried.applied, true);

      const gensAfterRetry = readTrace(traceFile).filter((t) => t.head === "image t2i");
      assert.equal(gensAfterRetry.length - gensBeforeRetry.length, 1);
      assert.equal(gensAfterRetry[gensAfterRetry.length - 1]!.itemIndex, "3");
      assert.equal(
        gensAfterRetry.filter((t) => t.itemIndex === "4").length,
        0,
        "image #4 MUST stay queued when continueDownstream=false",
      );
      assert.equal(retried.job!.flowImageItems!.find((i) => i.stepId === img1!.stepId)?.status, "completed");
      assert.equal(retried.job!.flowImageItems!.find((i) => i.stepId === img2!.stepId)?.status, "completed");
      assert.equal(retried.job!.flowImageItems!.find((i) => i.stepId === img3!.stepId)?.status, "completed");
      assert.equal(retried.job!.steps.find((s) => s.stepId === img4!.stepId)?.status, "queued");

      // Manually PAUSE job -> reconcile MUST NOT auto-dispatch #4 and reports pausedByUser=true!
      const pauseRes = await conn.client.callTool({
        name: "hub_control",
        arguments: {
          action: "pause_job",
          projectId,
          sessionId: "sess-v17-guard",
          jobId: job.jobId,
          expectedVersion: retried.currentVersion,
          reason: "手动暂停验证第 4 张不自动续派",
        },
      });
      assert.equal(pauseRes.isError, false, getTextContent(pauseRes));
      const pausedVersion = (pauseRes.structuredContent as { result: HubControlResult }).result.currentVersion;

      const recWhilePausedRes = await conn.client.callTool({
        name: "hub_control",
        arguments: {
          action: "reconcile",
          projectId,
          sessionId: "sess-v17-guard",
          jobId: job.jobId,
          continueDownstream: true,
        },
      });
      const recWhilePaused = (recWhilePausedRes.structuredContent as { result: HubControlResult }).result;
      assert.equal(recWhilePaused.flowRecoverySummary?.continuationGuard.pausedByUser, true);
      assert.equal(recWhilePaused.flowRecoverySummary?.continuationGuard.allowed, false);
      assert.equal(
        readTrace(traceFile).filter((t) => t.head === "image t2i" && t.itemIndex === "4").length,
        0,
        "image #4 MUST stay paused when job is manually paused",
      );

      // Spike live quote BEFORE resuming -> #4 MUST be blocked by budget/quote guard!
      writeState({ imageQuoteCredits: 90 });
      const resumeRes = await conn.client.callTool({
        name: "hub_control",
        arguments: {
          action: "resume_job",
          projectId,
          sessionId: "sess-v17-guard",
          jobId: job.jobId,
          expectedVersion: pausedVersion,
          reason: "恢复时报价已上涨测试拦截",
        },
      });
      assert.equal(resumeRes.isError, false, getTextContent(resumeRes));
      const resumed = (resumeRes.structuredContent as { result: HubControlResult }).result;
      assert.equal(resumed.job!.steps.find((s) => s.stepId === img4!.stepId)?.status, "blocked");
      assert.equal(
        readTrace(traceFile).filter((t) => t.head === "image t2i" && t.itemIndex === "4").length,
        0,
        "image #4 MUST NOT generate after live quote spiked above remaining budget",
      );
    } finally {
      await conn.client.close();
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it("recovers corrupted local Flow video MP4 via redownload_artifact ONLY with 0 regenerations", async () => {
    const rootDir = createTempDir("ai-hub-v17-vid-");
    const cwd = path.join(rootDir, "cwd");
    const ws = path.join(rootDir, "workspace");
    const dataDir = path.join(rootDir, "data");
    const cliScript = path.join(rootDir, "fake-gflow.mjs");
    const stateFile = path.join(rootDir, "fake-state.json");
    const traceFile = path.join(rootDir, "fake-trace.jsonl");
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    writeFakeV17GflowScript(cliScript);
    fs.writeFileSync(
      stateFile,
      JSON.stringify({ videoQuoteCredits: 20, videoStatusState: "ready" }, null, 2),
      "utf-8",
    );

    const conn = await connectServer(dataDir, cwd, {
      AI_HUB_FLOW_IMAGE_CLI_SCRIPT: cliScript,
      AI_HUB_FLOW_VIDEO_CLI_SCRIPT: cliScript,
      AI_HUB_FLOW_LEGACY_COMPAT_MODE: "legacy_0_2",
      FAKE_V17_STATE_FILE: stateFile,
      FAKE_V17_TRACE_FILE: traceFile,
    });
    try {
      const openRes = await conn.client.callTool({
        name: "hub_open",
        arguments: { workspacePath: ws, projectAlias: "v17-vid-test", sessionId: "sess-v17-vid" },
      });
      const projectId = (openRes.structuredContent as HubSnapshot).activeProject!.projectId;

      const policyVersion = await proposeAndConfirmPolicy(conn.client, {
        projectId,
        sessionId: "sess-v17-vid",
        reason: "V17 视频损坏仅补下载测试授权",
        changes: {
          accountAlias: "flow-member-vid",
          allowedPlatforms: ["flow"],
          allowedActions: ["flow:generate_video"],
          flow: {
            flowCredits: { accountCycleLimit: 100, projectLimit: 100, taskLimit: 60, safetyMargin: 0 },
            videoCount: { accountCycleLimit: 4, projectLimit: 4, taskLimit: 2, safetyMargin: 0 },
            allowedCreditPools: ["daily_flow_credits"],
          },
        },
      });

      const planRes = await conn.client.callTool({
        name: "hub_plan",
        arguments: {
          projectId,
          sessionId: "sess-v17-vid",
          goal: "V17 视频损坏仅补下载测试",
          steps: [
            {
              stepId: "vid_1",
              title: "生成短视频",
              platform: "flow",
              action: "flow:generate_video",
              modelId: "veo-3-fast",
              durationSeconds: 5,
              resolution: "720p",
              aspectRatio: "16:9",
              count: 1,
              creditPool: "daily_flow_credits",
              creditsPerItemUpperBound: 20,
            },
          ],
        },
      });
      assert.equal(planRes.isError, false, getTextContent(planRes));
      const plan = (planRes.structuredContent as { plan: PlanPreviewResult }).plan;

      const submitRes = await conn.client.callTool({
        name: "hub_submit",
        arguments: {
          projectId,
          sessionId: "sess-v17-vid",
          planId: plan.planId,
          policyVersion,
          requestKey: "v17_vid_redl_1",
        },
      });
      assert.equal(submitRes.isError, false, getTextContent(submitRes));
      const job = (submitRes.structuredContent as { job: JobDetailView }).job;
      const vid = job.flowVideoItems![0]!;
      const vidPath = path.join(ws, vid.relativePath!);
      const origSha = vid.sha256!;
      assert.equal(inspectFlowVideoBytes(fs.readFileSync(vidPath)).openable, true);

      // Corrupt MP4 file on disk -> redownload_artifact restores it with 0 regenerations!
      fs.writeFileSync(vidPath, Buffer.from("BAD_MP4_HEADER_BYTES"));
      assert.equal(readTrace(traceFile).filter((t) => t.head === "video t2v").length, 1);

      const redlRes = await conn.client.callTool({
        name: "hub_control",
        arguments: {
          action: "redownload_artifact",
          projectId,
          sessionId: "sess-v17-vid",
          jobId: job.jobId,
          stepId: vid.stepId,
          commandId: "v17-vid-redl-cmd-1",
        },
      });
      const redl = (redlRes.structuredContent as { result: HubControlResult }).result;
      assert.equal(redl.applied, true);
      assert.equal(redl.regenerateCount, 0);
      assert.equal(readTrace(traceFile).filter((t) => t.head === "video t2v").length, 1);

      const restoredVid = inspectFlowVideoBytes(fs.readFileSync(vidPath));
      assert.equal(restoredVid.openable, true);
      assert.equal(restoredVid.sha256, origSha);
      assert.equal(redl.flowRecoverySummary?.regenerationCount, 0);
      assert.equal(redl.flowRecoverySummary?.preservedOpenableCount, 1);
    } finally {
      await conn.client.close();
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });
});
