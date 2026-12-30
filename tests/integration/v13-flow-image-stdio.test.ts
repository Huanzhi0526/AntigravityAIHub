import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps";
import { encodeValidPng } from "../../src/adapters/index.js";
import type { JobDetailView, PlanPreviewResult } from "../../src/shared/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const serverEntryPath = path.join(repoRoot, "build", "plugin", "bin", "ai-hub-server.mjs");

function writeV13FakeGflowCli(scriptPath: string): void {
  const code = `import fs from "node:fs";
import zlib from "node:zlib";

const argv = process.argv.slice(2);
const state = JSON.parse(fs.readFileSync(process.env.V13_FAKE_STATE, "utf-8"));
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
      raw[o] = (x * 7 + y * 5 + seed * 31) & 0xff;
      raw[o + 1] = (x * 3 + y * 11 + seed * 53) & 0xff;
      raw[o + 2] = (x * 13 + y * 9 + seed * 71) & 0xff;
    }
  }
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([sig, chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

if (argv.includes("--help") || argv.includes("--version")) {
  process.stderr.write("Unsupported fake CLI probe");
  process.exit(1);
}

const cmd = argv[0] + " " + argv[1];
if (cmd === "image quote") {
  state.quoteCalls = (state.quoteCalls || 0) + 1;
  fs.writeFileSync(process.env.V13_FAKE_STATE, JSON.stringify(state));
  console.log(JSON.stringify({
    provider: "flow",
    credit_pool: "daily_flow_credits",
    credit_pool_verified: true,
    credits_per_item: 2,
    available_credits: 20
  }));
  process.exit(0);
}
if (cmd === "image t2i" || cmd === "image i2i") {
  const idx = Number(getFlag("--item-index") || "1");
  state.genCalls = (state.genCalls || 0) + 1;
  fs.writeFileSync(process.env.V13_FAKE_STATE, JSON.stringify(state));
  if (idx === state.failSwapOnItem) {
    console.log(JSON.stringify({
      provider: "flow",
      insufficient_credits: true,
      fallback_to_ai_credits: true,
      credit_pool: "ai_credits",
      fallback_platform: "aistudio"
    }));
    process.exit(1);
  }
  const outPath = getFlag("--output");
  fs.writeFileSync(outPath, makePng(128, 96, 200 + idx));
  console.log(JSON.stringify({
    provider: "flow",
    remote_id: "stdio_v13_img_" + idx,
    remote_artifact_ref: "stdio_v13_img_" + idx + "#png",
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

function isolatedEnv(root: string, extra: Record<string, string>): Record<string, string> {
  return {
    SystemRoot: process.env.SystemRoot ?? "C:\\Windows",
    WINDIR: process.env.WINDIR ?? "C:\\Windows",
    TEMP: os.tmpdir(),
    TMP: os.tmpdir(),
    HOME: root,
    USERPROFILE: root,
    PATH: path.dirname(process.execPath),
    AI_HUB_FLOW_DISABLE_PATH_LOOKUP: "1",
    AI_HUB_COLAB_DISABLE_PATH_LOOKUP: "1",
    ...extra,
  };
}

describe("V13 (#33) Bundled stdio MCP server: Flow image estimate, alias normalization & partial failure preservation", () => {
  it("runs zero-spend hub_plan -> blocks unknown/ai_credits -> executes 4 images with partial swap-refusal preserving images 1–2", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-v13-stdio-"));
    const dataDir = path.join(tmpDir, "data");
    const inputsDir = path.join(tmpDir, "refs");
    const fakeCli = path.join(tmpDir, "fake-gflow.mjs");
    const stateFile = path.join(tmpDir, "state.json");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(inputsDir, { recursive: true });
    const refImg = path.join(inputsDir, "ref-1.png");
    fs.writeFileSync(refImg, encodeValidPng(64, 64, 7));
    fs.writeFileSync(stateFile, JSON.stringify({ quoteCalls: 0, genCalls: 0, failSwapOnItem: 3 }));
    writeV13FakeGflowCli(fakeCli);

    const client = new Client(
      { name: "v13-stdio-test", version: "1.0.0" },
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
      cwd: tmpDir,
      env: isolatedEnv(tmpDir, {
        AI_HUB_FLOW_IMAGE_CLI_SCRIPT: fakeCli,
        AI_HUB_FLOW_LEGACY_COMPAT_MODE: "legacy_0_2",
        V13_FAKE_STATE: stateFile,
      }),
      stderr: "pipe",
    });

    try {
      await client.connect(transport);
      await client.callTool({
        name: "hub_open",
        arguments: { projectAlias: "v13-stdio-proj", workspacePath: tmpDir, tab: "flow" },
      });

      const prop = await client.callTool({
        name: "hub_policy",
        arguments: {
          action: "propose",
          reason: "V13 stdio 授权",
          changes: {
            accountAlias: "acct-v13-stdio",
            allowedPlatforms: ["flow"],
            allowedActions: ["flow:generate_image"],
            addAllowedInputDirs: [{ path: inputsDir, label: "参考图目录" }],
            flow: {
              flowCredits: { accountCycleLimit: 20, projectLimit: 20, taskLimit: 20, safetyMargin: 0 },
              imageCount: { accountCycleLimit: 10, projectLimit: 10, taskLimit: 8, safetyMargin: 0 },
              allowedCreditPools: ["daily_flow_credits", "monthly_flow_credits"],
            },
          },
        },
      });
      const propData = prop.structuredContent as {
        result: { proposal: { proposalId: string; basePolicyVersion: number } };
      };
      const pollRes = await client.callTool({
        name: "hub_app_poll",
        arguments: { refresh: true },
      });
      const pollSnap = (pollRes.structuredContent as {
        snapshot: { policy: { pendingProposals: Array<{ proposalId: string; challengeToken?: string }> } };
      }).snapshot;
      const challengeToken = pollSnap.policy.pendingProposals.find(
        (p) => p.proposalId === propData.result.proposal.proposalId,
      )!.challengeToken!;
      const confirmRes = await client.callTool({
        name: "hub_app_confirm_policy",
        arguments: {
          proposalId: propData.result.proposal.proposalId,
          basePolicyVersion: propData.result.proposal.basePolicyVersion,
          challengeToken,
          decision: "approve",
        },
      });
      assert.equal(confirmRes.isError, false, JSON.stringify(confirmRes.structuredContent));

      // 1. Unknown quote blocked with 0 CLI calls
      const unknownRes = await client.callTool({
        name: "hub_plan",
        arguments: {
          goal: "未知报价测试",
          expandPerImage: true,
          steps: [
            {
              stepId: "s_unknown",
              title: "未知报价",
              platform: "flow",
              action: "flow:generate_image",
              modelId: "Nano Banana Pro",
              aspectRatio: "4:3",
              count: 2,
              inputs: [refImg],
              creditPool: "daily_flow_credits",
            },
          ],
        },
      });
      const unknownPlan = (unknownRes.structuredContent as { plan: PlanPreviewResult }).plan;
      assert.equal(unknownPlan.canDispatch, false);
      assert.ok(unknownPlan.blockers.some((b) => b.code === "COST_UNKNOWN"));
      const afterUnknownState = JSON.parse(fs.readFileSync(stateFile, "utf-8"));
      assert.equal(afterUnknownState.quoteCalls, 0);
      assert.equal(afterUnknownState.genCalls, 0);

      // 2. Valid 4-image plan using model alias "Nano Banana Pro"
      const okPlanRes = await client.callTool({
        name: "hub_plan",
        arguments: {
          goal: "V13 四张逐张生图",
          expandPerImage: true,
          steps: [
            {
              stepId: "s_batch",
              title: "角色海报",
              platform: "flow",
              action: "flow:generate_image",
              modelId: "Nano Banana Pro",
              aspectRatio: "4:3",
              outputWidth: 128,
              outputHeight: 96,
              count: 4,
              inputs: [refImg],
              creditPool: "daily_flow_credits",
              creditsPerItemUpperBound: 2,
            },
          ],
        },
      });
      const okPlan = (okPlanRes.structuredContent as { plan: PlanPreviewResult }).plan;
      assert.equal(okPlan.canDispatch, true, JSON.stringify(okPlan.blockers));
      assert.equal(okPlan.topologicalOrder.length, 4);
      assert.equal(okPlan.zeroSpendAudit.externalUploadCalls, 0);
      assert.equal(okPlan.zeroSpendAudit.externalGenerateCalls, 0);

      // 3. Submit -> image 3 tries pool/platform swap -> refused, images 1–2 intact in hub_jobs & hub_artifacts!
      await client.callTool({
        name: "hub_submit",
        arguments: {
          planId: okPlan.planId,
          policyVersion: okPlan.policyVersion,
          requestKey: "v13-stdio-4-partial",
        },
      });

      const jobsRes = await client.callTool({ name: "hub_jobs", arguments: {} });
      const jobs = (jobsRes.structuredContent as { jobs: JobDetailView[] }).jobs;
      assert.equal(jobs.length, 1);
      const job = jobs[0]!;
      const items = job.flowImageItems ?? [];
      assert.equal(items.length, 4);
      assert.equal(items[0]!.status, "completed");
      assert.equal(items[0]!.decodable, true);
      assert.equal(items[0]!.dimensionsDisplay, "128×96");
      assert.ok(items[0]!.shortSha256);
      assert.ok(items[0]!.relativePath);

      assert.equal(items[1]!.status, "completed");
      assert.equal(items[1]!.decodable, true);

      assert.equal(items[2]!.status, "blocked");
      assert.equal(items[2]!.blockedCode, "BUDGET_BLOCKED");

      const finalState = JSON.parse(fs.readFileSync(stateFile, "utf-8"));
      assert.equal(finalState.genCalls, 3, "image 4 must NOT run after image 3 blocks");

      const artifactsRes = await client.callTool({
        name: "hub_artifacts",
        arguments: { jobId: job.jobId },
      });
      const verified = ((artifactsRes.structuredContent as { artifacts: Array<{ verificationStatus: string }> }).artifacts ?? [])
        .filter((a) => a.verificationStatus === "verified" || a.verificationStatus === "simulated_verified");
      assert.equal(verified.length, 2);
    } finally {
      await client.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
