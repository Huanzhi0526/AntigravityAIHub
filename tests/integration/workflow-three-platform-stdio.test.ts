import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps";
import {
  derivePolicyBindableAccountAlias,
  encodeValidPng,
  inspectFlowImageBytes,
  recordControlledVerificationEvidenceForTest,
} from "../../src/adapters/index.js";
import { HubDatabase } from "../../src/storage/index.js";
import {
  HUB_ERROR_CODES,
  detectSensitivePatterns,
  type HubSnapshot,
  type JobArtifactView,
  type JobDetailView,
  type PlanPreviewResult,
  type WorkflowDeliveryManifest,
} from "../../src/shared/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const serverEntryPath = path.join(repoRoot, "build", "plugin", "bin", "ai-hub-server.mjs");
const fakeColabCliPath = path.join(repoRoot, "tests", "fixtures", "fake-colab-cli.mjs");

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sha256File(filePath: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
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
      upper.startsWith("AI_HUB_COLAB_")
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
function saveState(st) {
  fs.writeFileSync(stateFile, JSON.stringify(st, null, 2), "utf-8");
}

if (argv.includes("--help") || argv.includes("--version")) {
  process.stderr.write("Unsupported fake CLI probe");
  process.exit(1);
}

if (traceFile) {
  fs.appendFileSync(traceFile, JSON.stringify({
    argv,
    prompt: getFlag("--prompt"),
    itemIndex: getFlag("--item-index"),
    envMaxCredits: process.env.GFLOW_CLI_MAX_CREDITS ?? null,
    ts: new Date().toISOString()
  }) + "\\n", "utf-8");
}

const state = loadState();
const cmd = argv[0] + " " + argv[1];
const sizeFlag = getFlag("--size") || "96x128";
const [wStr, hStr] = sizeFlag.split("x");
const width = Number(wStr) || 96;
const height = Number(hStr) || 128;

if (cmd === "image quote") {
  state.quoteCallCount = (state.quoteCallCount || 0) + 1;
  saveState(state);
  const qIdx = state.quoteCallCount;
  const credits =
    state.creditsByQuoteCall && state.creditsByQuoteCall[String(qIdx)] !== undefined
      ? Number(state.creditsByQuoteCall[String(qIdx)])
      : (typeof state.creditsPerItem === "number" ? state.creditsPerItem : 2);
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
      remote_id: "t15_flow_remote_" + itemIdx
    }));
    process.exit(1);
  }

  let bytes;
  if (state.duplicateItemAs && state.duplicateItemAs[String(itemIdx)]) {
    const dupTargetIdx = Number(state.duplicateItemAs[String(itemIdx)]);
    bytes = makePng(width, height, 600 + dupTargetIdx);
  } else {
    bytes = makePng(width, height, 600 + itemIdx);
  }

  fs.writeFileSync(outPath, bytes);
  console.log(JSON.stringify({
    provider: "flow",
    remote_id: "t15_flow_remote_" + itemIdx,
    remote_artifact_ref: "t15_flow_remote_" + itemIdx + "#png",
    credit_pool: state.creditPool || "daily_flow_credits",
    actual_credits: credits,
    settlement_source: "platform_verified"
  }));
  process.exit(0);
}

if (cmd === "media status") {
  const remoteId = getFlag("--id") || "t15_flow_remote_3";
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
  const ref = getFlag("--id") || "t15_flow_remote_3#png";
  const outPath = getFlag("--output");
  const m = /_(\\d+)#/.exec(ref);
  const idx = m ? Number(m[1]) : 3;
  const bytes = makePng(width, height, 600 + idx);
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

function readTraceEntries(tracePath: string): Array<{
  argv: string[];
  prompt: string | null;
  itemIndex: string | null;
  envMaxCredits: string | null;
}> {
  if (!fs.existsSync(tracePath)) return [];
  return fs
    .readFileSync(tracePath, "utf-8")
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line));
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
): Promise<{ policyVersion: number; snapshot: HubSnapshot }> {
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
    snapshot: HubSnapshot;
  };
  if (propData.result.applied || !propData.result.proposal) {
    return { policyVersion: propData.result.policyVersion, snapshot: propData.snapshot };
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
  const confirmData = confirmRes.structuredContent as {
    result: { policyVersion: number };
    snapshot: HubSnapshot;
  };
  return { policyVersion: confirmData.result.policyVersion, snapshot: confirmData.snapshot };
}

function makeFourVariationsPayload(jobId: string, stepId: string): string {
  return JSON.stringify(
    {
      jobId,
      stepId,
      characterFeatures: {
        summary: "红蓝机能夹克少女角色，重点保留袖口反光条与发卡特征",
        outfit: "深海蓝短夹克、橘红内搭、白色工装裤与黑色短靴",
        palette: ["#16324F", "#E65C3C", "#F4F6F8", "#1E2229"],
        distinctiveTraits: ["左侧菱形金属发卡", "袖口双层荧光饰带"],
      },
      basePrompt: "Consistent character turnaround sheet, clean cel-shaded anime style",
      variations: [
        {
          index: 1,
          title: "正面标准立绘",
          compositionPrompt: "Front full-body neutral pose on plain light backdrop",
          cameraOrFraming: "full-body front",
          lightingOrMood: "even studio light",
        },
        {
          index: 2,
          title: "侧面特写半身",
          compositionPrompt: "Three-quarter side upper body focusing on hairpin and jacket collar",
          cameraOrFraming: "medium close-up",
          lightingOrMood: "soft rim light",
        },
        {
          index: 3,
          title: "背面服饰展示",
          compositionPrompt: "Back full-body view showing jacket back emblem and cargo pockets",
          cameraOrFraming: "full-body back",
          lightingOrMood: "flat daylight",
        },
        {
          index: 4,
          title: "低角度跳跃动态",
          compositionPrompt: "Dynamic low-angle jump pose with flowing jacket hem",
          cameraOrFraming: "low-angle dynamic",
          lightingOrMood: "bright outdoor",
        },
      ],
    },
    null,
    2,
  );
}

function createScenarioFixture(options: {
  flowCreditsLimit?: number;
  gflowState: Record<string, unknown>;
  colabBehaviors?: Record<string, unknown>;
}) {
  const tmpRoot = createTempDir("ai-hub-t15-stdio-");
  const dataDir = path.join(tmpRoot, "hub-data");
  const isolatedCwd = path.join(tmpRoot, "cwd");
  const wsDir = path.join(tmpRoot, "workspace");
  const refDir = path.join(wsDir, "refs");
  const scriptsDir = path.join(wsDir, "scripts");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(isolatedCwd, { recursive: true });
  fs.mkdirSync(refDir, { recursive: true });
  fs.mkdirSync(scriptsDir, { recursive: true });

  const heroRefPath = path.join(refDir, "hero-character.png");
  fs.writeFileSync(heroRefPath, encodeValidPng(64, 64, 88));

  const trialScriptPath = path.join(scriptsDir, "check_and_smoke_train.py");
  fs.writeFileSync(
    trialScriptPath,
    'print("verifying 4 ref PNGs and running smoke training trial")\n',
    "utf-8",
  );

  const fakeGflowCliPath = path.join(tmpRoot, "fake-gflow-cli.mjs");
  const gflowStateFile = path.join(tmpRoot, "fake-gflow-state.json");
  const gflowTraceFile = path.join(tmpRoot, "fake-gflow-trace.jsonl");
  writeFakeGflowCliScript(fakeGflowCliPath);
  fs.writeFileSync(gflowStateFile, JSON.stringify(options.gflowState, null, 2), "utf-8");

  const colabStateFile = path.join(tmpRoot, "fake-colab-state.json");
  const syntheticEmail = "synthetic.t15.stdio@example.com";
  const emailTag = crypto
    .createHash("sha256")
    .update(syntheticEmail.toLowerCase())
    .digest("hex")
    .slice(0, 4);
  const policyAccountAlias = derivePolicyBindableAccountAlias(
    `sy***@e***（#${emailTag} · oauth2）`,
    "三平台集成主号",
  );

  fs.writeFileSync(
    colabStateFile,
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
        sessions: [
          {
            sessionName: "unrelated-colab-gpu",
            endpoint: "m-s-ext-7001",
            hardware: "T4",
            machineShape: "Standard",
            variant: "GPU",
            hasLocalRecord: true,
            isUnrelated: true,
            statusText: "IDLE",
          },
          {
            sessionName: "unknown-web-colab",
            endpoint: "m-s-unk-7002",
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
        behaviors: options.colabBehaviors ?? {},
      },
      null,
      2,
    ),
    "utf-8",
  );

  const serverEnv: Record<string, string> = {
    AI_HUB_FLOW_IMAGE_CLI_SCRIPT: fakeGflowCliPath,
    AI_HUB_FLOW_LEGACY_COMPAT_MODE: "legacy_0_2",
    FAKE_GFLOW_STATE_FILE: gflowStateFile,
    FAKE_GFLOW_TRACE_FILE: gflowTraceFile,
    AI_HUB_COLAB_CLI_PATH: fakeColabCliPath,
    AI_HUB_COLAB_VERIFY_MODE: "controlled_fake_cli",
    AI_HUB_COLAB_EXEC_DRIVER: "cli",
    AI_HUB_COLAB_TARGET_PLATFORM: "win32",
    AI_HUB_COLAB_CONTROL_TIMEOUT_MS: "5000",
    AI_HUB_COLAB_PROVISION_TIMEOUT_MS: "5000",
    AI_HUB_COLAB_TRANSFER_TIMEOUT_MS: "5000",
    AI_HUB_COLAB_EXEC_TIMEOUT_MS: "6000",
    AI_HUB_COLAB_STOP_TIMEOUT_MS: "5000",
    FAKE_COLAB_STATE_FILE: colabStateFile,
  };

  const readColabState = () => JSON.parse(fs.readFileSync(colabStateFile, "utf-8"));
  const colabNewCount = () =>
    (readColabState().invocations as Array<{ sub: string }>).filter((i) => i.sub === "new").length;
  const colabStopCount = () =>
    (readColabState().invocations as Array<{ sub: string }>).filter((i) => i.sub === "stop").length;

  return {
    tmpRoot,
    dataDir,
    isolatedCwd,
    wsDir,
    refDir,
    heroRefPath,
    trialScriptPath,
    gflowStateFile,
    gflowTraceFile,
    colabStateFile,
    policyAccountAlias,
    flowCreditsLimit: options.flowCreditsLimit ?? 20,
    serverEnv,
    readColabState,
    colabNewCount,
    colabStopCount,
    cleanup: () => fs.rmSync(tmpRoot, { recursive: true, force: true }),
  };
}

async function setupProjectAndThreePlatformPlan(
  client: Client,
  fx: ReturnType<typeof createScenarioFixture>,
  goal: string,
) {
  const openRes = await client.callTool({
    name: "hub_open",
    arguments: {
      workspacePath: fx.wsDir,
      projectAlias: "三平台串联实测工作区",
      sessionId: "sess_t15",
    },
  });
  assert.equal(openRes.isError, false, getTextContent(openRes));
  const projectId = (openRes.structuredContent as unknown as HubSnapshot).activeProject!.projectId;

  const { policyVersion, snapshot } = await proposeAndConfirmPolicy(client, {
    projectId,
    sessionId: "sess_t15",
    reason: "为 T15 设定三平台独立单位预算、允许目录、核准脚本与 Windows 短任务核验",
    changes: {
      accountAlias: fx.policyAccountAlias,
      outputDirScope: "AIHub/outputs",
      allowedPlatforms: ["aistudio", "flow", "colab"],
      allowedActions: ["aistudio:analyze", "flow:generate_image", "colab:run_script"],
      addAllowedInputDirs: [{ path: fx.refDir, label: "参考素材目录" }],
      addApprovedScripts: [
        { path: fx.trialScriptPath, label: "训练检查与试跑脚本", platform: "colab" },
      ],
      aistudio: {
        modelLimits: {
          "gemini-2.5-pro": { accountCycleLimit: 10, projectLimit: 10, taskLimit: 5 },
        },
      },
      flow: {
        flowCredits: {
          accountCycleLimit: fx.flowCreditsLimit,
          projectLimit: fx.flowCreditsLimit,
          taskLimit: fx.flowCreditsLimit,
        },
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
  });
  {
    const seedDb = new HubDatabase(fx.dataDir);
    recordControlledVerificationEvidenceForTest(seedDb, {
      projectId,
      accountAlias: fx.policyAccountAlias,
      executablePath: fakeColabCliPath,
      cliVersion: "0.8.1",
      verificationMode: "controlled_fake_cli",
    });
    seedDb.close();
  }

  const approvedScriptId = snapshot.policy.approvedScripts[0]!.scriptId;

  const planRes = await client.callTool({
    name: "hub_plan",
    arguments: {
      projectId,
      sessionId: "sess_t15",
      goal,
      steps: [
        {
          stepId: "analyze_char",
          title: "AI Studio 角色特征与 4 条构图分析",
          platform: "aistudio",
          action: "aistudio:analyze",
          modelId: "gemini-2.5-pro",
          inputs: [fx.heroRefPath],
          submissionCount: 1,
          handoffMode: "manual_handoff",
          expectedVariationCount: 4,
        },
        {
          stepId: "gen_refs",
          title: "Flow 逐张生成 4 张参考图",
          platform: "flow",
          action: "flow:generate_image",
          dependsOn: ["analyze_char"],
          modelId: "imagen-4",
          aspectRatio: "3:4",
          outputWidth: 96,
          outputHeight: 128,
          count: 4,
          inputs: [fx.heroRefPath],
          creditPool: "daily_flow_credits",
          creditsPerItemUpperBound: 2,
          provider: "flow",
        },
        {
          stepId: "colab_trial",
          title: "Colab 检查训练集并试跑训练",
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
  assert.equal(planRes.isError, false, getTextContent(planRes));
  const plan = (planRes.structuredContent as { plan: PlanPreviewResult }).plan;
  const planText = getTextContent(planRes);
  return { projectId, policyVersion, approvedScriptId, plan, planText };
}

describe("T15 Standalone Bundled MCP Server stdio E2E (Fake gflow CLI + Fake colab CLI + Real AiStudioStore)", () => {
  it("AC1 + AC2 + AC4: runs full 3-platform flow across real process cold-restart recovery on image #3 (0 resubmits, 0 Colab starts before 4 unique PNGs), uploads all 4 PNGs + analysis to Colab, verifies release & disk delivery-manifest.json", async () => {
    const fx = createScenarioFixture({
      gflowState: {
        creditsPerItem: 2,
        disconnectOnItem: 3,
        mediaStatusState: "succeeded",
      },
    });

    try {
      // === PROCESS #1: Plan, submit, handoff import, disconnect on Flow image #3 ===
      const srv1 = await connectServer(fx.dataDir, fx.isolatedCwd, "antigravity-t15-p1", fx.serverEnv);
      let projectId: string;
      let jobId: string;
      try {
        const setup = await setupProjectAndThreePlatformPlan(
          srv1.client,
          fx,
          "提取角色服装配色，生成 4 张参考图，再用 Colab 检查训练集并试跑",
        );
        projectId = setup.projectId;

        // AC1: Verify preview DAG, per-platform units, stop conditions, and text parity
        assert.equal(setup.plan.canDispatch, true);
        assert.deepEqual(setup.plan.topologicalOrder, ["analyze_char", "gen_refs", "colab_trial"]);
        assert.equal(setup.plan.workflowSummary?.integrationLevel, "handoff_assisted_three_platform");
        assert.ok(setup.planText.includes("允许人工接手的三平台集成验收"));
        assert.ok(setup.planText.includes("4 图齐备硬门禁"));
        assert.equal(fx.colabNewCount(), 0);

        // Submit once -> enters waiting_handoff; both conversation (hub_jobs) & panel (hub_app_poll) see SAME jobId!
        const submitRes = await srv1.client.callTool({
          name: "hub_submit",
          arguments: {
            projectId,
            sessionId: "sess_t15",
            planId: setup.plan.planId,
            policyVersion: setup.policyVersion,
            requestKey: "t15-stdio-full-pipeline-01",
          },
        });
        assert.equal(submitRes.isError, false, getTextContent(submitRes));
        const submittedJob = (submitRes.structuredContent as { result: { job: JobDetailView } }).result.job;
        jobId = submittedJob.jobId;
        assert.equal(submittedJob.status, "waiting_handoff");
        assert.equal(fx.colabNewCount(), 0, "Colab new MUST be 0 during waiting_handoff!");

        // Verify panel snapshot tracks the exact same jobId
        const pollRes = await srv1.client.callTool({
          name: "hub_app_poll",
          arguments: { sessionId: "sess_t15", refresh: true },
        });
        const pollSnap = (pollRes.structuredContent as { snapshot: HubSnapshot }).snapshot;
        assert.equal(pollSnap.tasks.recentJobs[0]?.jobId, jobId);
        assert.equal(pollSnap.tasks.recentJobs[0]?.workflowContext?.colabInstanceCreateCount, 0);

        // Import AI Studio 4-variation analysis -> Flow #1,#2 succeed, #3 disconnects -> Colab new STILL 0!
        const importRes = await srv1.client.callTool({
          name: "hub_handoff",
          arguments: {
            platform: "aistudio",
            action: "import_result",
            projectId,
            sessionId: "sess_t15",
            jobId,
            stepId: "analyze_char",
            rawResultText: makeFourVariationsPayload(jobId, "analyze_char"),
          },
        });
        assert.equal(importRes.isError, false, getTextContent(importRes));
        const afterImportJob = (importRes.structuredContent as { job: JobDetailView }).job;
        assert.equal(afterImportJob.status, "reconciling");
        assert.equal(afterImportJob.steps.find((s) => s.stepId === "gen_refs#1")?.status, "completed");
        assert.equal(afterImportJob.steps.find((s) => s.stepId === "gen_refs#2")?.status, "completed");
        assert.equal(afterImportJob.steps.find((s) => s.stepId === "gen_refs#3")?.status, "reconciling");
        assert.equal(afterImportJob.steps.find((s) => s.stepId === "gen_refs#4")?.status, "queued");
        assert.equal(afterImportJob.steps.find((s) => s.stepId === "colab_trial")?.status, "queued");
        assert.equal(fx.colabNewCount(), 0, "Colab new MUST be 0 when Flow #3 disconnects!");
      } finally {
        await srv1.transport.close();
      }

      // === PROCESS #2: Cold restart MCP Server -> reconcileOnStartup recovers #3 (0 resubmit), runs #4, gates into Colab & verifies release! ===
      const srv2 = await connectServer(fx.dataDir, fx.isolatedCwd, "antigravity-t15-p2", fx.serverEnv);
      try {
        const jobsRes = await srv2.client.callTool({
          name: "hub_jobs",
          arguments: { projectId: projectId!, jobId: jobId! },
        });
        assert.equal(jobsRes.isError, false, getTextContent(jobsRes));
        const finalJob = (jobsRes.structuredContent as { job: JobDetailView }).job;
        const jobsText = getTextContent(jobsRes);

        assert.equal(finalJob.status, "completed");
        assert.equal(finalJob.completedSteps, 6);
        assert.ok(jobsText.includes("允许人工接手的三平台集成验收"));
        assert.ok(jobsText.includes("训练试跑通过"));

        // Verify gflow subprocess trace: ZERO resubmit of #3; #1..#4 each received distinct AI Studio prompts!
        const traces = readTraceEntries(fx.gflowTraceFile);
        const genTraces = traces.filter((t) => t.argv[0] === "image" && (t.argv[1] === "i2i" || t.argv[1] === "t2i"));
        assert.deepEqual(
          genTraces.map((t) => t.itemIndex),
          ["1", "2", "3", "4"],
          "Each of the 4 images must be generated exactly once (0 resubmits of #3!)",
        );
        assert.ok(genTraces[0]!.prompt?.includes("正面标准立绘"));
        assert.ok(genTraces[1]!.prompt?.includes("侧面特写半身"));
        assert.ok(genTraces[2]!.prompt?.includes("背面服饰展示"));
        assert.ok(genTraces[3]!.prompt?.includes("低角度跳跃动态"));
        assert.ok(traces.some((t) => t.argv[0] === "media" && t.argv[1] === "status"));
        assert.ok(traces.some((t) => t.argv[0] === "media" && t.argv[1] === "download"));

        // Verify Colab subprocess trace: exact 1 new, 1 stop, 0 unrelated stops, 4 PNGs + analysis + manifest uploaded!
        assert.equal(fx.colabNewCount(), 1);
        assert.equal(fx.colabStopCount(), 1);
        const colabState = fx.readColabState();
        assert.equal(colabState.unrelatedSessionsStopped, 0);
        assert.equal(colabState.sessions.length, 2);
        const uploadedPngs = (colabState.uploadedFiles as Array<{ fileName: string; sha256: string }>).filter(
          (u) => u.fileName.endsWith(".png"),
        );
        assert.equal(uploadedPngs.length, 4);
        assert.equal(new Set(uploadedPngs.map((u) => u.sha256)).size, 4);
        assert.ok(
          (colabState.uploadedFiles as Array<{ fileName: string }>).some(
            (u) => u.fileName === "analysis-handoff-result.json",
          ),
        );

        // Verify hub_artifacts includes delivery-manifest.json, analysis JSON, 4 PNGs, and Colab report
        const artRes = await srv2.client.callTool({
          name: "hub_artifacts",
          arguments: { projectId: projectId!, jobId: jobId! },
        });
        assert.equal(artRes.isError, false, getTextContent(artRes));
        const arts = (artRes.structuredContent as { artifacts: JobArtifactView[] }).artifacts;
        assert.ok(arts.some((a) => a.kind === "manifest" && a.relativePath.endsWith("delivery-manifest.json")));
        assert.ok(arts.some((a) => a.platform === "aistudio" && a.kind === "analysis_report"));
        assert.equal(arts.filter((a) => a.platform === "flow" && a.kind === "image").length, 4);
        assert.ok(arts.some((a) => a.platform === "colab" && a.kind === "training_report"));

        // AC4: Open & verify EVERY file on disk!
        const dm = finalJob.deliveryManifest!;
        assert.ok(dm);
        const diskManifestPath = path.join(fx.wsDir, ...dm.manifestRelativePath.split("/"));
        assert.ok(fs.existsSync(diskManifestPath));
        const rawManifest = fs.readFileSync(diskManifestPath, "utf-8");
        assert.equal(detectSensitivePatterns(rawManifest).length, 0, "delivery-manifest.json MUST have 0 sensitive leaks");
        assert.equal(detectSensitivePatterns(jobsText).length, 0, "MCP text summary MUST have 0 sensitive leaks");
        assert.equal(sha256File(diskManifestPath), dm.manifestSha256);

        const parsedManifest = JSON.parse(rawManifest) as WorkflowDeliveryManifest;
        assert.equal(parsedManifest.integrationLevel, "handoff_assisted_three_platform");
        assert.equal(parsedManifest.integrationLevelLabel, "允许人工接手的三平台集成验收");
        assert.equal(parsedManifest.trialConclusion.status, "smoke_trial_passed");
        assert.equal(parsedManifest.trialConclusion.label, "训练试跑通过");
        assert.equal(parsedManifest.stepExecutionBreakdown.manualStepsCount, 1);
        assert.equal(parsedManifest.stepExecutionBreakdown.automatedStepsCount, 5);
        assert.equal(parsedManifest.resourceReleaseEvidence.allOwnedRuntimesReleasedVerified, true);
        assert.ok(parsedManifest.resourceReleaseEvidence.entries[0]?.verifiedAt);
        assert.equal(parsedManifest.pendingVerificationItems.length, 0);

        // Open AI Studio analysis JSON on disk
        const analysisArt = parsedManifest.artifacts.find((a) => a.platform === "aistudio")!;
        const analysisDiskPath = path.join(fx.wsDir, ...analysisArt.relativePath.split("/"));
        const analysisJson = JSON.parse(fs.readFileSync(analysisDiskPath, "utf-8"));
        assert.equal(analysisJson.executionOrigin, "manual_handoff");
        assert.equal(analysisJson.result.variations.length, 4);

        // Open and binary-inspect all 4 Flow PNGs on disk
        const pngArts = parsedManifest.artifacts.filter((a) => a.platform === "flow" && a.kind === "image");
        assert.equal(pngArts.length, 4);
        const diskPngHashes = new Set<string>();
        for (const pArt of pngArts) {
          const absPng = path.join(fx.wsDir, ...pArt.relativePath.split("/"));
          const insp = inspectFlowImageBytes(fs.readFileSync(absPng), { expectedSha256: pArt.sha256 });
          assert.equal(insp.ok, true, insp.summary);
          assert.equal(insp.width, 96);
          assert.equal(insp.height, 128);
          diskPngHashes.add(insp.sha256);
        }
        assert.equal(diskPngHashes.size, 4);

        // Open Colab trial report JSON on disk & verify it saw the 4 uploaded PNGs + analysis JSON!
        const colabArt = parsedManifest.artifacts.find((a) => a.platform === "colab")!;
        const colabReportPath = path.join(fx.wsDir, ...colabArt.relativePath.split("/"));
        const colabReport = JSON.parse(fs.readFileSync(colabReportPath, "utf-8"));
        assert.equal(colabReport.ok, true);
        assert.equal(
          (colabReport.uploadedInputs as Array<{ fileName: string }>).filter((u) =>
            u.fileName.endsWith(".png"),
          ).length,
          4,
        );
      } finally {
        await srv2.transport.close();
      }
    } finally {
      fx.cleanup();
    }
  });

  it("AC2 duplicate gate: keeps Colab new === 0 when Flow image #4 duplicates image #1 SHA-256", async () => {
    const fx = createScenarioFixture({
      gflowState: {
        creditsPerItem: 2,
        duplicateItemAs: { "4": 1 },
      },
    });
    const srv = await connectServer(fx.dataDir, fx.isolatedCwd, "antigravity-t15-dup", fx.serverEnv);
    try {
      const setup = await setupProjectAndThreePlatformPlan(srv.client, fx, "验证重复第 4 张图拦截 Colab");
      const subRes = await srv.client.callTool({
        name: "hub_submit",
        arguments: {
          projectId: setup.projectId,
          sessionId: "sess_t15",
          planId: setup.plan.planId,
          policyVersion: setup.policyVersion,
          requestKey: "t15-stdio-dup-01",
        },
      });
      const jobId = (subRes.structuredContent as { result: { job: JobDetailView } }).result.job.jobId;

      const impRes = await srv.client.callTool({
        name: "hub_handoff",
        arguments: {
          platform: "aistudio",
          action: "import_result",
          projectId: setup.projectId,
          sessionId: "sess_t15",
          jobId,
          stepId: "analyze_char",
          rawResultText: makeFourVariationsPayload(jobId, "analyze_char"),
        },
      });
      assert.equal(impRes.isError, false, getTextContent(impRes));
      const job = (impRes.structuredContent as { job: JobDetailView }).job;
      assert.equal(job.status, "reconciling");
      assert.equal(job.flowImageItems?.find((i) => i.itemIndex === 4)?.duplicateDetected, true);
      assert.equal(fx.colabNewCount(), 0, "Colab new MUST remain 0 when image #4 is duplicate!");
    } finally {
      await srv.transport.close();
      fx.cleanup();
    }
  });

  it("AC3 budget spike: stops only affected Flow #4 + Colab when quote spikes (Colab new === 0) while preserving AI Studio analysis and 3 PNGs", async () => {
    const fx = createScenarioFixture({
      flowCreditsLimit: 8,
      gflowState: {
        creditsPerItem: 2,
        creditsByQuoteCall: { "4": 6 },
      },
    });
    const srv = await connectServer(fx.dataDir, fx.isolatedCwd, "antigravity-t15-budget", fx.serverEnv);
    try {
      const setup = await setupProjectAndThreePlatformPlan(srv.client, fx, "验证第 4 张涨价超预算止损");
      const subRes = await srv.client.callTool({
        name: "hub_submit",
        arguments: {
          projectId: setup.projectId,
          sessionId: "sess_t15",
          planId: setup.plan.planId,
          policyVersion: setup.policyVersion,
          requestKey: "t15-stdio-budget-01",
        },
      });
      const jobId = (subRes.structuredContent as { result: { job: JobDetailView } }).result.job.jobId;

      const impRes = await srv.client.callTool({
        name: "hub_handoff",
        arguments: {
          platform: "aistudio",
          action: "import_result",
          projectId: setup.projectId,
          sessionId: "sess_t15",
          jobId,
          stepId: "analyze_char",
          rawResultText: makeFourVariationsPayload(jobId, "analyze_char"),
        },
      });
      assert.equal(impRes.isError, false, getTextContent(impRes));
      const job = (impRes.structuredContent as { job: JobDetailView }).job;
      assert.equal(job.status, "blocked");
      assert.equal(job.blockedStepId, "gen_refs#4");
      assert.equal(job.blockedCode, HUB_ERROR_CODES.BUDGET_BLOCKED);
      assert.equal(fx.colabNewCount(), 0, "Colab new MUST be 0 when Flow #4 is budget-blocked!");

      const dm = job.deliveryManifest!;
      assert.ok(dm);
      assert.equal(dm.trialConclusion.status, "not_started_gated");
      assert.notEqual(dm.trialConclusion.label, "训练试跑通过");
      assert.equal(dm.artifacts.filter((a) => a.platform === "aistudio" && a.diskReadable).length, 1);
      assert.equal(dm.artifacts.filter((a) => a.platform === "flow" && a.kind === "image" && a.diskReadable).length, 3);
      assert.equal(dm.resourceReleaseEvidence.colabInstancesCreatedCount, 0);
    } finally {
      await srv.transport.close();
      fx.cleanup();
    }
  });

  it("AC3 mid-Colab cancel: preserves AI Studio analysis + 4 PNGs and strictly fulfills Colab stop + backend sessions release verification (unrelated sessions untouched)", async () => {
    const fx = createScenarioFixture({
      gflowState: { creditsPerItem: 2 },
      colabBehaviors: { execDelayMs: 1800 },
    });
    const srv = await connectServer(fx.dataDir, fx.isolatedCwd, "antigravity-t15-cancel", fx.serverEnv);
    try {
      const setup = await setupProjectAndThreePlatformPlan(srv.client, fx, "验证 Colab 运行中途取消与回收释放");
      const subRes = await srv.client.callTool({
        name: "hub_submit",
        arguments: {
          projectId: setup.projectId,
          sessionId: "sess_t15",
          planId: setup.plan.planId,
          policyVersion: setup.policyVersion,
          requestKey: "t15-stdio-cancel-01",
        },
      });
      const jobId = (subRes.structuredContent as { result: { job: JobDetailView } }).result.job.jobId;

      // Trigger async downstream continuation after AI Studio manual import
      const impRes = await srv.client.callTool({
        name: "hub_handoff",
        arguments: {
          platform: "aistudio",
          action: "import_result",
          projectId: setup.projectId,
          sessionId: "sess_t15",
          jobId,
          stepId: "analyze_char",
          dispatchMode: "async",
          rawResultText: makeFourVariationsPayload(jobId, "analyze_char"),
        },
      });
      assert.equal(impRes.isError, false, getTextContent(impRes));

      // Poll hub_jobs until Colab step enters running state with a Hub-owned runtime
      let runningJob: JobDetailView | null = null;
      const deadline = Date.now() + 12_000;
      while (Date.now() < deadline) {
        const jRes = await srv.client.callTool({
          name: "hub_jobs",
          arguments: { projectId: setup.projectId, jobId },
        });
        const j = (jRes.structuredContent as { job: JobDetailView }).job;
        if (
          j.steps.find((s) => s.stepId === "colab_trial")?.status === "running" &&
          j.runtimes.length > 0
        ) {
          runningJob = j;
          break;
        }
        await new Promise((r) => setTimeout(r, 80));
      }
      assert.ok(runningJob, "Colab step should enter active running state before mid-run cancel");

      // Cancel mid-Colab execution
      const cancelRes = await srv.client.callTool({
        name: "hub_control",
        arguments: {
          action: "cancel_job",
          projectId: setup.projectId,
          sessionId: "sess_t15",
          jobId,
          expectedVersion: runningJob.controlVersion,
          reason: "用户在 Colab 运行中途取消三平台工作流",
        },
      });
      assert.equal(cancelRes.isError, false, getTextContent(cancelRes));

      // Poll until job settles in cancelled state & backend stop verified
      let finalJob: JobDetailView | null = null;
      const settleDeadline = Date.now() + 8000;
      while (Date.now() < settleDeadline) {
        const jRes = await srv.client.callTool({
          name: "hub_jobs",
          arguments: { projectId: setup.projectId, jobId },
        });
        const j = (jRes.structuredContent as { job: JobDetailView }).job;
        if (j.status === "cancelled" && j.deliveryManifest?.resourceReleaseEvidence.allOwnedRuntimesReleasedVerified) {
          finalJob = j;
          break;
        }
        await new Promise((r) => setTimeout(r, 80));
      }
      assert.ok(finalJob, "Job must settle to cancelled with verified Colab release");
      assert.equal(fx.colabNewCount(), 1);
      assert.equal(fx.colabStopCount(), 1);

      const colabState = fx.readColabState();
      assert.equal(colabState.unrelatedSessionsStopped, 0);
      assert.equal(colabState.sessions.length, 2, "2 unrelated Colab sessions MUST remain untouched");

      const dm = finalJob.deliveryManifest!;
      assert.equal(dm.jobStatus, "cancelled");
      assert.equal(dm.trialConclusion.status, "stopped_budget_or_cancelled");
      assert.notEqual(dm.trialConclusion.label, "训练试跑通过");
      assert.equal(dm.resourceReleaseEvidence.colabInstancesCreatedCount, 1);
      assert.equal(dm.resourceReleaseEvidence.allOwnedRuntimesReleasedVerified, true);
      assert.equal(dm.artifacts.filter((a) => a.platform === "aistudio" && a.diskReadable).length, 1);
      assert.equal(dm.artifacts.filter((a) => a.platform === "flow" && a.kind === "image" && a.diskReadable).length, 4);
    } finally {
      await srv.transport.close();
      fx.cleanup();
    }
  });
});
