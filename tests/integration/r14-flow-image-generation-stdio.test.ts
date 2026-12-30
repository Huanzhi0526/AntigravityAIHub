import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  FlowImageStepDriver,
  assertFlowArgsMatchRealContract,
  encodeValidPng,
} from "../../src/adapters/index.js";
import { PolicyEngine } from "../../src/policy/index.js";
import { detectSensitivePatterns, type HubSnapshot } from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const serverEntryPath = path.join(repoRoot, "build", "plugin", "bin", "ai-hub-server.mjs");

function getTextContent(result: { content?: unknown }): string {
  const blocks = Array.isArray(result.content) ? result.content : [];
  const textBlock = blocks.find(
    (b): b is { type: "text"; text: string } =>
      typeof b === "object" && b !== null && (b as { type?: string }).type === "text",
  );
  return textBlock?.text ?? "";
}

function writeReal0124FakeGflowScript(scriptPath: string, logPath: string): void {
  const code = `import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const argv = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(argv) + "\\n");

// Reject any 0.2 fake flags or commands immediately!
for (const forbidden of ["--max-credits", "--pool", "--item-index", "--idempotency-key", "--prompt", "quote"]) {
  if (argv.includes(forbidden)) {
    console.error("FORBIDDEN_FAKE_FLAG: " + forbidden);
    process.exit(99);
  }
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
      raw[o + 1] = (x * 3 + y * 11 + seed * 47) & 0xff;
      raw[o + 2] = (x * 13 + y * 9 + seed * 61) & 0xff;
    }
  }
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([sig, chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

const sub = argv[0] + " " + argv[1];
const prompt = argv[2] || "";
const outIdx = argv.indexOf("--out");
const outDir = outIdx >= 0 ? argv[outIdx + 1] : "";

if (sub === "image t2i" || sub === "image i2i") {
  if (prompt.includes("EXHAUST")) {
    console.log(JSON.stringify({ status: "quota_exhausted", error: "daily_limit_reached" }));
    process.exit(1);
  }
  if (prompt.includes("DISCONNECT")) {
    console.log(JSON.stringify({ status: "disconnected", remote_id: "fake_0124_disc" }));
    process.exit(1);
  }
  const seed = sub === "image i2i" ? 888 : 111;
  const filePath = path.join(outDir, "generated.png");
  fs.writeFileSync(filePath, makePng(96, 96, seed));
  console.log(JSON.stringify({
    provider: "flow",
    remote_id: "fake_0124_" + seed,
    files: [filePath],
  }));
  process.exit(0);
}
process.exit(2);
`;
  fs.writeFileSync(scriptPath, code, "utf-8");
}

function seedJobRow(db: HubDatabase, projectId: string, jobId: string, nowIso: string): void {
  const conn = db.getConnection();
  const planId = `plan_${jobId}`;
  conn
    .prepare(
      `INSERT OR IGNORE INTO task_plans (
        plan_id, project_id, policy_version, goal, output_dir, can_dispatch, plan_json, created_at
      ) VALUES (?, ?, 2, 'r14 stdio test', 'AIHub/outputs', 1, '{}', ?)`,
    )
    .run(planId, projectId, nowIso);
  conn
    .prepare(
      `INSERT OR IGNORE INTO jobs (
        job_id, project_id, plan_id, request_key, payload_fingerprint, account_alias,
        submitted_policy_version, effective_policy_version, goal, output_dir, status, total_steps,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 'test-acct', 2, 2, 'r14 stdio test', 'AIHub/outputs', 'running', 3, ?, ?)`,
    )
    .run(jobId, projectId, planId, `rk_${jobId}`, `fp_${jobId}`, nowIso, nowIso);
}

const IMAGE_COUNT_COST = [
  { platform: "flow" as const, unitKey: "image_count", unitLabel: "张", scale: 1, minorUnits: 1, displayValue: "1 张" },
];

describe("R14 (#62) Flow 图片零积分契约双入口 stdio 集成验证", () => {
  it("打包产物 ai-hub-server.mjs 通过 stdio 暴露 flowImageQuota 与零积分 hub_plan 路径", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r14-stdio-data-"));
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r14-stdio-cwd-"));
    try {
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [serverEntryPath],
        cwd,
        env: {
          ...process.env,
          AI_HUB_DATA_DIR: dataDir,
          AI_HUB_FLOW_DISABLE_PATH_LOOKUP: "true",
        },
      });
      const client = new Client({ name: "r14-stdio-client", version: "1.0.0" }, {});
      await client.connect(transport);
      try {
        const statusRes = await client.callTool({ name: "hub_status", arguments: {} });
        const statusText = getTextContent(statusRes);
        const snap = statusRes.structuredContent as unknown as HubSnapshot;
        const flow = snap.platforms.find((p) => p.id === "flow");
        assert.ok(flow?.flowImageQuota, "hub_status 必须暴露 flowImageQuota");
        assert.equal(flow.flowImageQuota.officialZeroCreditActive, true);
        assert.equal(flow.flowImageQuota.creditPoolRequired, false);
        assert.equal(flow.flowImageQuota.videoQuoteRequired, false);
        assert.equal(flow.flowImageQuota.contractVersion, "0.124.0");
        assert.equal(flow.flowImageQuota.autoSwitchModelAllowed, false);
        assert.equal(flow.flowImageQuota.autoFallbackGeminiApiAllowed, false);
        assert.equal(flow.flowImageQuota.extraPurchasePathAvailable, false);
        assert.ok(statusText.includes("Flow 图片官方零积分限次规则"));
        assert.ok(statusText.includes("未知（未上报）"));

        const nb = flow.flowImageQuota.models.find((m) => m.modelId === "nano-banana")!;
        assert.equal(nb.poolMembership, "shared");
        assert.equal(nb.serverRemainingStatus, "unknown_unreported");
        assert.equal(nb.serverConfirmedRemaining, null);

        // Agent 调用 hub_plan（零积分已核实路径）：不要求视频报价或积分池字段
        const planRes = await client.callTool({
          name: "hub_plan",
          arguments: {
            goal: "R14 零积分文生图预检",
            steps: [
              {
                stepId: "r14_t2i",
                title: "零积分海报",
                platform: "flow",
                action: "flow:generate_image",
                modelId: "nano-banana",
                aspectRatio: "16:9",
                count: 2,
                zeroCreditVerified: true,
              },
            ],
          },
        });
        const planText = getTextContent(planRes);
        const planSc = planRes.structuredContent as {
          plan?: {
            blockers?: Array<{ code: string }>;
            unknownItems?: string[];
            costSummaryByUnit?: Array<{ unitKey: string; displayValue?: string }>;
          };
        };
        assert.ok(planSc.plan, "零积分已核实图片 hub_plan 应返回结构化计划");
        assert.equal(
          planSc.plan.blockers?.some((b) => b.code === "COST_UNKNOWN") ?? false,
          false,
          "零积分已核实图片不应触发 COST_UNKNOWN 阻塞",
        );
        assert.equal(
          planSc.plan.unknownItems?.some((u) => u.includes("COST_UNKNOWN")) ?? false,
          false,
          "零积分已核实图片不应产生未知积分报价项",
        );
        assert.equal(detectSensitivePatterns(statusText).length, 0);
        assert.equal(detectSensitivePatterns(planText).length, 0);
      } finally {
        await client.close();
      }
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("真实 0.124.0 契约假 CLI 子进程核验 t2i/i2i、断线保留与额度耗尽不私自换模型", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r14-fakecli-"));
    const scriptPath = path.join(tempRoot, "fake-gflow-0124.mjs");
    const logPath = path.join(tempRoot, "invocations.jsonl");
    const refsDir = path.join(tempRoot, "refs");
    fs.mkdirSync(refsDir, { recursive: true });
    const refImg = path.join(refsDir, "ref.png");
    fs.writeFileSync(refImg, encodeValidPng(64, 64, 42));
    writeReal0124FakeGflowScript(scriptPath, logPath);

    const wsDir = path.join(tempRoot, "ws");
    fs.mkdirSync(wsDir, { recursive: true });
    const db = new HubDatabase(":memory:");
    const project = db.upsertWorkspaceProject({ workspacePath: wsDir, projectAlias: "R14 假 CLI 测试" });
    const nowRef = { current: new Date("2026-12-30T12:00:00.000Z") };
    const policyEngine = new PolicyEngine({ db, clock: () => nowRef.current });

    try {
      const prop = policyEngine.handlePolicyRequest(
        {
          projectId: project.projectId,
          action: "propose",
          reason: "R14 stdio 测试配置",
          changes: {
            accountAlias: "test-acct",
            allowedPlatforms: ["flow"],
            allowedActions: ["flow:generate_image"],
            addAllowedInputDirs: [{ path: refsDir, label: "授权参考图" }],
            flow: {
              imageCount: { accountCycleLimit: 10, projectLimit: 10, taskLimit: 10 },
            },
          },
        },
        "agent",
      );
      policyEngine.confirmPolicyProposal({
        projectId: project.projectId,
        proposalId: prop.proposal!.proposalId,
        basePolicyVersion: prop.proposal!.basePolicyVersion,
        challengeToken: prop.proposal!.challengeToken,
        decision: "approve",
      });

      const driver = new FlowImageStepDriver({
        db,
        policyEngine,
        cliScriptPath: scriptPath,
        contractMode: "gflow_0_124_0",
        now: () => nowRef.current,
      });

      seedJobRow(db, project.projectId, "job_cli_1", nowRef.current.toISOString());
      seedJobRow(db, project.projectId, "job_cli_2", nowRef.current.toISOString());

      // 1) t2i success
      const t2iOut = await driver.executeStep({
        jobId: "job_cli_1",
        projectId: project.projectId,
        stepId: "s1",
        attemptId: "a1",
        attemptNo: 1,
        accountAlias: "test-acct",
        outputDir: "AIHub/outputs",
        idempotencyToken: "idem_1",
        reservedCosts: IMAGE_COUNT_COST,
        step: {
          stepId: "s1",
          title: "t2i",
          platform: "flow",
          action: "flow:generate_image",
          modelId: "nano-banana",
          aspectRatio: "1:1",
          prompt: "海边灯塔",
          flowImageIndex: 1,
          flowImageTotal: 3,
        },
      });
      assert.equal(t2iOut.outcome, "succeeded");

      // 2) i2i success
      const i2iOut = await driver.executeStep({
        jobId: "job_cli_1",
        projectId: project.projectId,
        stepId: "s2",
        attemptId: "a2",
        attemptNo: 1,
        accountAlias: "test-acct",
        outputDir: "AIHub/outputs",
        idempotencyToken: "idem_2",
        reservedCosts: IMAGE_COUNT_COST,
        step: {
          stepId: "s2",
          title: "i2i",
          platform: "flow",
          action: "flow:generate_image",
          modelId: "nano-banana",
          aspectRatio: "1:1",
          prompt: "夜景灯塔",
          inputs: [refImg],
          flowImageIndex: 2,
          flowImageTotal: 3,
        },
      });
      assert.equal(i2iOut.outcome, "succeeded");

      // 3) disconnect mid-batch
      const discOut = await driver.executeStep({
        jobId: "job_cli_1",
        projectId: project.projectId,
        stepId: "s3",
        attemptId: "a3",
        attemptNo: 1,
        accountAlias: "test-acct",
        outputDir: "AIHub/outputs",
        idempotencyToken: "idem_3",
        reservedCosts: IMAGE_COUNT_COST,
        step: {
          stepId: "s3",
          title: "disc",
          platform: "flow",
          action: "flow:generate_image",
          modelId: "nano-banana",
          aspectRatio: "1:1",
          prompt: "DISCONNECT test",
          flowImageIndex: 3,
          flowImageTotal: 3,
        },
      });
      assert.equal(discOut.outcome, "unknown_submission");

      // 4) quota exhausted retains queue without model/API swap
      const exhOut = await driver.executeStep({
        jobId: "job_cli_2",
        projectId: project.projectId,
        stepId: "s4",
        attemptId: "a4",
        attemptNo: 1,
        accountAlias: "test-acct",
        outputDir: "AIHub/outputs",
        idempotencyToken: "idem_4",
        reservedCosts: IMAGE_COUNT_COST,
        step: {
          stepId: "s4",
          title: "exh",
          platform: "flow",
          action: "flow:generate_image",
          modelId: "nano-banana",
          aspectRatio: "1:1",
          prompt: "EXHAUST test",
          flowImageIndex: 1,
          flowImageTotal: 1,
        },
      });
      assert.equal(exhOut.outcome, "failed_before_submit");
      assert.equal(driver.getQuotaSummary().exhaustedModelIds.includes("nano-banana"), true);

      // Verify EVERY invoked argv passed R03 real 0.124.0 contract!
      const lines = fs
        .readFileSync(logPath, "utf-8")
        .trim()
        .split(/\r?\n/)
        .map((l) => JSON.parse(l) as string[]);
      assert.equal(lines.length, 4);
      for (const argv of lines) {
        assert.doesNotThrow(() => assertFlowArgsMatchRealContract(argv));
      }
      assert.equal(lines[0]?.[1], "t2i");
      assert.equal(lines[1]?.[1], "i2i");
      assert.ok(lines[1]?.includes("--ref"));
    } finally {
      db.close();
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
