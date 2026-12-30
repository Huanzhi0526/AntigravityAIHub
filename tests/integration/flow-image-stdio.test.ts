import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps";
import { encodeValidPng, inspectFlowImageBytes } from "../../src/adapters/index.js";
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
 * Writes an isolated local fake `gflow` CLI Node ESM script for zero-network, zero-spend
 * end-to-end subprocess testing (records every argv + GFLOW_CLI_MAX_CREDITS env to traceFile).
 */
function writeFakeGflowCliScript(scriptPath: string): void {
  const code = `import crypto from "node:crypto";
import fs from "node:fs";
import zlib from "node:zlib";

const stateFile = process.env.FAKE_GFLOW_STATE_FILE;
const traceFile = process.env.FAKE_GFLOW_TRACE_FILE;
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

function loadState() {
  return JSON.parse(fs.readFileSync(stateFile, "utf-8"));
}

if (argv.includes("--help") || argv.includes("--version")) {
  process.stderr.write("Unsupported fake CLI probe");
  process.exit(1);
}

if (traceFile) {
  fs.appendFileSync(traceFile, JSON.stringify({
    argv,
    envMaxCredits: process.env.GFLOW_CLI_MAX_CREDITS ?? null,
    ts: new Date().toISOString()
  }) + "\\n", "utf-8");
}

const state = loadState();
const cmd = argv[0] + " " + argv[1];
const sizeFlag = getFlag("--size") || (state.defaultSize || "96x128");
const [wStr, hStr] = sizeFlag.split("x");
const width = Number(wStr) || 96;
const height = Number(hStr) || 128;

if (cmd === "image quote") {
  if (state.quoteMode === "unverified_pool") {
    console.log(JSON.stringify({ provider: "flow", credit_pool: "unknown", credit_pool_verified: false, credits_per_item: 2 }));
    process.exit(0);
  }
  if (state.quoteMode === "cost_unknown") {
    console.log(JSON.stringify({ provider: "flow", credit_pool: "daily_flow_credits", credit_pool_verified: true, cost_unknown: true }));
    process.exit(0);
  }
  if (state.quoteMode === "paid_api") {
    console.log(JSON.stringify({ provider: "gemini-api", requires_paid_api: true, credits_per_item: 2 }));
    process.exit(0);
  }
  if (state.quoteMode === "captcha") {
    console.error("CAPTCHA human verification required");
    console.log(JSON.stringify({ challenge_required: true, error: "CAPTCHA required" }));
    process.exit(1);
  }
  const credits = typeof state.creditsPerItem === "number" ? state.creditsPerItem : 2;
  console.log(JSON.stringify({
    provider: "flow",
    credit_pool: state.creditPool || "daily_flow_credits",
    credit_pool_verified: true,
    credits_per_item: credits,
    available_credits: 50
  }));
  process.exit(0);
}

if (cmd === "image t2i" || cmd === "image i2i") {
  const itemIdx = Number(getFlag("--item-index") || "1");
  const outPath = getFlag("--output");
  const credits = typeof state.creditsPerItem === "number" ? state.creditsPerItem : 2;

  if (state.disconnectOnItem === itemIdx) {
    console.error("ECONNRESET connection lost after submit");
    console.log(JSON.stringify({
      status: "disconnected",
      receipt_lost: true,
      remote_id: "fake_cli_remote_img_" + itemIdx
    }));
    process.exit(1);
  }

  let bytes;
  if (state.corruptOnItem === itemIdx) {
    const valid = makePng(width, height, 300 + itemIdx);
    bytes = valid.subarray(0, valid.length - 18); // truncated PNG
  } else if (state.duplicateItemAs && state.duplicateItemAs[String(itemIdx)]) {
    const dupTargetIdx = Number(state.duplicateItemAs[String(itemIdx)]);
    bytes = makePng(width, height, 300 + dupTargetIdx); // exact same pixels & SHA-256!
  } else {
    bytes = makePng(width, height, 300 + itemIdx);
  }

  fs.writeFileSync(outPath, bytes);
  console.log(JSON.stringify({
    provider: "flow",
    remote_id: "fake_cli_remote_img_" + itemIdx,
    remote_artifact_ref: "fake_cli_remote_img_" + itemIdx + "#png",
    credit_pool: state.creditPool || "daily_flow_credits",
    actual_credits: credits,
    settlement_source: "platform_verified"
  }));
  process.exit(0);
}

if (cmd === "media status") {
  const remoteId = getFlag("--id") || "fake_cli_remote_img_3";
  const credits = typeof state.creditsPerItem === "number" ? state.creditsPerItem : 2;
  console.log(JSON.stringify({
    provider: "flow",
    state: state.mediaStatusState || "succeeded",
    remote_id: remoteId,
    remote_artifact_ref: remoteId + "#png",
    credit_pool: state.creditPool || "daily_flow_credits",
    actual_credits: credits,
    settlement_source: "platform_verified"
  }));
  process.exit(0);
}

if (cmd === "media download") {
  const ref = getFlag("--id") || "fake_cli_remote_img_3#png";
  const outPath = getFlag("--output");
  const m = /_(\\d+)#/.exec(ref);
  const idx = m ? Number(m[1]) : 3;
  const bytes = makePng(width, height, 300 + idx);
  fs.writeFileSync(outPath, bytes);
  console.log(JSON.stringify({
    provider: "flow",
    remote_artifact_ref: ref,
    expected_sha256: crypto.createHash("sha256").update(bytes).digest("hex")
  }));
  process.exit(0);
}

console.error("Unsupported command: " + cmd);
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
    result: { applied: boolean; policyVersion: number; proposal?: { proposalId: string; basePolicyVersion: number } };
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

function readTraceEntries(tracePath: string): Array<{ argv: string[]; envMaxCredits: string | null }> {
  if (!fs.existsSync(tracePath)) return [];
  return fs
    .readFileSync(tracePath, "utf-8")
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as { argv: string[]; envMaxCredits: string | null });
}

describe("T11 Standalone Bundled MCP Server stdio integration with isolated fake gflow CLI subprocess", () => {
  it("runs real 4-image Flow task (3rd disconnects -> restart auto-reconciles & completes 4th), corrupted redownload (0 regenerations), duplicate alert, 0-credit counting, and risk blocks", async () => {
    const tmpRoot = createTempDir("ai-hub-t11-stdio-");
    const dataDir = path.join(tmpRoot, "hub-data");
    const isolatedCwd = path.join(tmpRoot, "cwd");
    const ws = path.join(tmpRoot, "workspace");
    const refDir = path.join(ws, "refs");
    fs.mkdirSync(isolatedCwd, { recursive: true });
    fs.mkdirSync(refDir, { recursive: true });

    const heroRefPath = path.join(refDir, "hero.png");
    fs.writeFileSync(heroRefPath, encodeValidPng(64, 64, 77));

    const fakeCliPath = path.join(tmpRoot, "fake-gflow-cli.mjs");
    const stateFile = path.join(tmpRoot, "fake-gflow-state.json");
    const traceFile = path.join(tmpRoot, "fake-gflow-trace.jsonl");
    writeFakeGflowCliScript(fakeCliPath);

    const writeFakeState = (obj: Record<string, unknown>) => {
      fs.writeFileSync(stateFile, JSON.stringify(obj, null, 2), "utf-8");
    };

    const cliEnv = {
      AI_HUB_FLOW_IMAGE_CLI_SCRIPT: fakeCliPath,
      AI_HUB_FLOW_LEGACY_COMPAT_MODE: "legacy_0_2",
      FAKE_GFLOW_STATE_FILE: stateFile,
      FAKE_GFLOW_TRACE_FILE: traceFile,
    };

    try {
      // === Scenario A (AC4): 4 images with ref image, #3 disconnects -> restart server -> startup auto-reconciles #3 & completes #4 ===
      writeFakeState({ creditsPerItem: 2, disconnectOnItem: 3, mediaStatusState: "succeeded" });

      const conn1 = await connectServer(dataDir, isolatedCwd, "t11-stdio-proc1", cliEnv);
      let projectId = "";
      let job4Id = "";
      let v1 = 0;

      try {
        const openRes = await conn1.client.callTool({
          name: "hub_open",
          arguments: { workspacePath: ws, projectAlias: "Flow逐张集成项目", sessionId: "sess-t11" },
        });
        projectId = (openRes.structuredContent as unknown as HubSnapshot).activeProject!.projectId;

        v1 = await proposeAndConfirmPolicy(conn1.client, {
          projectId,
          sessionId: "sess-t11",
          reason: "授权 Flow 按张生图预算与参考图目录",
          changes: {
            accountAlias: "Flow集成主号",
            allowedPlatforms: ["flow"],
            allowedActions: ["flow:generate_image"],
            addAllowedInputDirs: [{ path: refDir, label: "角色参考目录" }],
            flow: {
              flowCredits: { accountCycleLimit: 30, projectLimit: 30, taskLimit: 10, safetyMargin: 0 },
              imageCount: { accountCycleLimit: 20, projectLimit: 20, taskLimit: 10, safetyMargin: 0 },
              allowedCreditPools: ["daily_flow_credits"],
            },
          },
        });

        const plan4Res = await conn1.client.callTool({
          name: "hub_plan",
          arguments: {
            projectId,
            sessionId: "sess-t11",
            goal: "4 张角色参考图（第 3 张断线恢复）",
            expandPerImage: true,
            steps: [
              {
                stepId: "refs4",
                title: "角色参考图",
                platform: "flow",
                action: "flow:generate_image",
                modelId: "nano3",
                aspectRatio: "3:4",
                outputWidth: 96,
                outputHeight: 128,
                count: 4,
                inputs: [heroRefPath],
                creditPool: "daily_flow_credits",
                creditsPerItemUpperBound: 2,
              },
            ],
          },
        });
        assert.equal(plan4Res.isError, false, getTextContent(plan4Res));
        const plan4 = (plan4Res.structuredContent as { plan: PlanPreviewResult }).plan;
        assert.equal(plan4.canDispatch, true);
        assert.equal(plan4.topologicalOrder.length, 4);

        const sub4Res = await conn1.client.callTool({
          name: "hub_submit",
          arguments: {
            projectId,
            sessionId: "sess-t11",
            planId: plan4.planId,
            policyVersion: v1,
            requestKey: "stdio-4img-3rd-disconnect",
          },
        });
        assert.equal(sub4Res.isError, false, getTextContent(sub4Res));
        const sub4Job = (sub4Res.structuredContent as { result: { job: JobDetailView } }).result.job;
        job4Id = sub4Job.jobId;

        assert.equal(sub4Job.status, "reconciling");
        assert.equal(sub4Job.completedSteps, 2);
        assert.equal(sub4Job.flowImageItems?.length, 4);
        assert.equal(sub4Job.flowImageItems![0]!.status, "completed");
        assert.equal(sub4Job.flowImageItems![1]!.status, "completed");
        assert.equal(sub4Job.flowImageItems![2]!.status, "reconciling");
        assert.equal(sub4Job.flowImageItems![3]!.status, "waiting_upstream");

        // Verify real subprocess CLI invocations locked --provider flow, --count 1, --max-credits 2, GFLOW_CLI_MAX_CREDITS=2, and --ref
        const traceMid = readTraceEntries(traceFile);
        const genCallsMid = traceMid.filter((t) => t.argv[0] === "image" && t.argv[1] === "i2i");
        assert.equal(genCallsMid.length, 3, "Only images #1, #2, #3 generated; #4 MUST have 0 dispatches!");
        for (const entry of genCallsMid) {
          assert.equal(entry.argv[entry.argv.indexOf("--provider") + 1], "flow");
          assert.equal(entry.argv[entry.argv.indexOf("--count") + 1], "1");
          assert.equal(entry.argv[entry.argv.indexOf("--max-credits") + 1], "2");
          assert.equal(entry.envMaxCredits, "2");
          assert.ok(entry.argv.includes("--ref"));
        }
      } finally {
        await conn1.client.close();
        await conn1.transport.close();
      }

      // Restart bundled MCP Server -> startup auto-reconciliation finds #3 via media status + media download (0 resubmits!) & finishes #4!
      const conn2 = await connectServer(dataDir, isolatedCwd, "t11-stdio-proc2", cliEnv);
      try {
        const jobsRes = await conn2.client.callTool({
          name: "hub_jobs",
          arguments: { projectId, jobId: job4Id },
        });
        assert.equal(jobsRes.isError, false, getTextContent(jobsRes));
        const recoveredJob = (jobsRes.structuredContent as { job: JobDetailView }).job;
        assert.equal(recoveredJob.status, "completed");
        assert.equal(recoveredJob.completedSteps, 4);
        assert.equal(recoveredJob.flowImageItems?.length, 4);
        const recoveredHashes = new Set<string>();
        for (const item of recoveredJob.flowImageItems!) {
          assert.equal(item.status, "completed");
          assert.equal(item.width, 96);
          assert.equal(item.height, 128);
          assert.equal(item.decodable, true);
          assert.equal(item.duplicateDetected, false);
          const diskPath = path.join(ws, ...item.relativePath!.split("/"));
          assert.equal(fs.existsSync(diskPath), true);
          assert.equal(inspectFlowImageBytes(fs.readFileSync(diskPath)).ok, true);
          recoveredHashes.add(item.sha256!);
        }
        assert.equal(recoveredHashes.size, 4);

        const traceAfter = readTraceEntries(traceFile);
        const genCallsTotal = traceAfter.filter((t) => t.argv[0] === "image" && t.argv[1] === "i2i");
        const statusCalls = traceAfter.filter((t) => t.argv[0] === "media" && t.argv[1] === "status");
        const dlCalls = traceAfter.filter((t) => t.argv[0] === "media" && t.argv[1] === "download");
        assert.equal(genCallsTotal.length, 4, "Total generations across all 4 images MUST be exactly 4 (0 resubmits!)");
        assert.equal(statusCalls.length, 1);
        assert.equal(dlCalls.length, 1);

        // === Scenario B (AC3): Corrupted #2 + Duplicate #3 -> redownload_artifact recovers ONLY original with 0 regenerations ===
        writeFakeState({ creditsPerItem: 2, defaultSize: "64x64", corruptOnItem: 2, duplicateItemAs: { "3": 1 } });
        const plan3Res = await conn2.client.callTool({
          name: "hub_plan",
          arguments: {
            projectId,
            sessionId: "sess-t11",
            goal: "损坏补下载与重复文件拦截验证",
            expandPerImage: true,
            steps: [
              {
                stepId: "chk3",
                title: "核验图",
                platform: "flow",
                action: "flow:generate_image",
                modelId: "nano3",
                aspectRatio: "1:1",
                outputWidth: 64,
                outputHeight: 64,
                count: 3,
                creditPool: "daily_flow_credits",
                creditsPerItemUpperBound: 2,
              },
            ],
          },
        });
        const plan3 = (plan3Res.structuredContent as { plan: PlanPreviewResult }).plan;
        const sub3Res = await conn2.client.callTool({
          name: "hub_submit",
          arguments: {
            projectId,
            sessionId: "sess-t11",
            planId: plan3.planId,
            policyVersion: v1,
            requestKey: "stdio-corrupt-dup",
          },
        });
        const sub3Job = (sub3Res.structuredContent as { result: { job: JobDetailView } }).result.job;
        assert.equal(sub3Job.status, "reconciling");
        assert.equal(sub3Job.flowImageItems![1]!.status, "redownload_needed");

        const gensBeforeRedl = readTraceEntries(traceFile).filter(
          (t) => t.argv[0] === "image" && (t.argv[1] === "t2i" || t.argv[1] === "i2i"),
        ).length;

        const redl2Res = await conn2.client.callTool({
          name: "hub_control",
          arguments: {
            action: "redownload_artifact",
            projectId,
            jobId: sub3Job.jobId,
            stepId: sub3Job.flowImageItems![1]!.stepId,
          },
        });
        const redl2Ctrl = (redl2Res.structuredContent as { result: HubControlResult }).result;
        assert.equal(redl2Ctrl.regenerateCount, 0);
        // After #2 redownloaded, #3 ran and hit duplicate of #1!
        assert.equal(redl2Ctrl.job!.status, "reconciling");
        assert.equal(redl2Ctrl.job!.flowImageItems![2]!.status, "duplicate_alert");
        assert.equal(redl2Ctrl.job!.flowImageItems![2]!.duplicateDetected, true);

        const redl3Res = await conn2.client.callTool({
          name: "hub_control",
          arguments: {
            action: "redownload_artifact",
            projectId,
            jobId: sub3Job.jobId,
            stepId: sub3Job.flowImageItems![2]!.stepId,
          },
        });
        const redl3Ctrl = (redl3Res.structuredContent as { result: HubControlResult }).result;
        assert.equal(redl3Ctrl.regenerateCount, 0);
        assert.equal(redl3Ctrl.job!.status, "completed");

        const gensAfterRedl = readTraceEntries(traceFile).filter(
          (t) => t.argv[0] === "image" && (t.argv[1] === "t2i" || t.argv[1] === "i2i"),
        ).length;
        // Exactly +1 generation occurred (for step #3 advancing); #2 and #3 had ZERO regenerations during redownload!
        assert.equal(gensAfterRedl, gensBeforeRedl + 1);

        // === Scenario C (AC1 0-credit + AC2 risk blocks + redaction check) ===
        writeFakeState({ creditsPerItem: 0 });
        const planZeroRes = await conn2.client.callTool({
          name: "hub_plan",
          arguments: {
            projectId,
            sessionId: "sess-t11",
            goal: "0 积分模型计张数验证",
            steps: [
              {
                stepId: "z1",
                title: "0 积分单张",
                platform: "flow",
                action: "flow:generate_image",
                modelId: "nano2-lite",
                aspectRatio: "1:1",
                outputWidth: 64,
                outputHeight: 64,
                count: 1,
                creditPool: "daily_flow_credits",
                creditsPerItemUpperBound: 0,
              },
            ],
          },
        });
        const planZero = (planZeroRes.structuredContent as { plan: PlanPreviewResult }).plan;
        const subZeroRes = await conn2.client.callTool({
          name: "hub_submit",
          arguments: {
            projectId,
            sessionId: "sess-t11",
            planId: planZero.planId,
            policyVersion: v1,
            requestKey: "stdio-zero-credit",
          },
        });
        const zeroJob = (subZeroRes.structuredContent as { result: { job: JobDetailView } }).result.job;
        assert.equal(zeroJob.status, "completed");
        assert.equal(zeroJob.flowImageItems![0]!.chargeBasis, "zero_credit_counted");
        assert.equal(zeroJob.flowImageItems![0]!.imageCountCharged, 1);

        // Risk block: paid API response
        writeFakeState({ quoteMode: "paid_api" });
        const subPaidRes = await conn2.client.callTool({
          name: "hub_submit",
          arguments: {
            projectId,
            sessionId: "sess-t11",
            planId: planZero.planId,
            policyVersion: v1,
            requestKey: "stdio-paid-api-block",
          },
        });
        const paidJob = (subPaidRes.structuredContent as { result: { job: JobDetailView } }).result.job;
        assert.equal(paidJob.status, "blocked");
        assert.equal(paidJob.blockedCode, HUB_ERROR_CODES.BILLING_RISK_BLOCKED);

        // Risk block: CAPTCHA challenge
        writeFakeState({ quoteMode: "captcha" });
        const subCapRes = await conn2.client.callTool({
          name: "hub_submit",
          arguments: {
            projectId,
            sessionId: "sess-t11",
            planId: planZero.planId,
            policyVersion: v1,
            requestKey: "stdio-captcha-block",
          },
        });
        const capJob = (subCapRes.structuredContent as { result: { job: JobDetailView } }).result.job;
        assert.equal(capJob.status, "blocked");
        assert.equal(capJob.blockedCode, HUB_ERROR_CODES.VERIFICATION_REQUIRED);

        // Final status + artifacts + redaction checks
        const statusRes = await conn2.client.callTool({ name: "hub_status", arguments: { projectId } });
        const statusSnap = statusRes.structuredContent as unknown as HubSnapshot;
        const statusText = getTextContent(statusRes);
        const artRes = await conn2.client.callTool({
          name: "hub_artifacts",
          arguments: { projectId, jobId: job4Id },
        });
        assert.equal(detectSensitivePatterns(JSON.stringify(statusSnap)).length, 0);
        assert.equal(detectSensitivePatterns(statusText).length, 0);
        assert.equal(detectSensitivePatterns(getTextContent(artRes)).length, 0);
      } finally {
        await conn2.client.close();
        await conn2.transport.close();
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
