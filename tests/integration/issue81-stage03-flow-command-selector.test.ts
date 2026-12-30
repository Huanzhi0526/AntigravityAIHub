import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  FlowCommandSelector,
  assertFlowArgsMatchRealContract,
  encodeValidMp4,
  encodeValidPng,
} from "../../src/adapters/index.js";
import { HUB_ERROR_CODES, type HubSnapshot } from "../../src/shared/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const serverEntryPath = path.join(repoRoot, "build", "plugin", "bin", "ai-hub-server.mjs");
const helpFixturePath = path.join(repoRoot, "tests", "fixtures", "gflow-0.124.0-help-sample.json");

interface HelpFixtureCommand {
  path: string[];
  params?: Array<{ name?: string; opts?: string[] }>;
}

interface HelpFixture {
  version: string;
  commands: HelpFixtureCommand[];
}

const helpFixture = JSON.parse(fs.readFileSync(helpFixturePath, "utf-8")) as HelpFixture;

function buildCommandFlagMap(fixture: HelpFixture): Map<string, Set<string>> {
  const map = new Map<string, Set<string>>();
  for (const cmd of fixture.commands) {
    const key = cmd.path.join(" ");
    const flags = new Set<string>();
    for (const p of cmd.params ?? []) {
      for (const opt of p.opts ?? []) {
        flags.add(opt);
      }
      if (p.name && p.name.startsWith("-")) {
        flags.add(p.name);
      }
    }
    map.set(key, flags);
  }
  return map;
}

const fixtureFlagMap = buildCommandFlagMap(helpFixture);

function assertArgvMatchesFixture(argv: readonly string[]): void {
  // 1. Validate against authoritative contract guard
  assertFlowArgsMatchRealContract(argv);

  // 2. Cross-check against tests/fixtures/gflow-0.124.0-help-sample.json
  const head1 = argv[0] ?? "";
  const head2 = argv.length >= 2 && !argv[1]!.startsWith("-") ? `${argv[0]} ${argv[1]}` : "";
  const key = head2 && fixtureFlagMap.has(head2) ? head2 : head1;
  if (argv.length === 1 && argv[0] === "--version") return;
  if (argv.length === 2 && argv[0] === "--help" && argv[1] === "--json") return;
  const allowedFlags = fixtureFlagMap.get(key);
  assert.ok(allowedFlags, `Command "${key}" (from argv=${JSON.stringify(argv)}) must exist in gflow-0.124.0-help-sample.json`);
  for (const token of argv) {
    if (token.startsWith("-")) {
      const flag = token.includes("=") ? token.slice(0, token.indexOf("=")) : token;
      assert.ok(
        allowedFlags.has(flag),
        `Flag "${flag}" on "${key}" must exist in gflow-0.124.0-help-sample.json (argv=${JSON.stringify(argv)})`,
      );
    }
  }
}

function writeIsolated0124Recorder(dir: string, traceFile: string, options?: { drifted?: boolean }): string {
  const scriptPath = path.join(dir, "fake-gflow-0124-recorder.mjs");
  const png16x9B64 = Buffer.from(encodeValidPng(160, 90, 42)).toString("base64");
  const png1x1B64 = Buffer.from(encodeValidPng(64, 64, 84)).toString("base64");
  const mp4B64 = Buffer.from(encodeValidMp4({ width: 640, height: 360, durationSeconds: 5 })).toString("base64");
  const helpJson = fs.readFileSync(helpFixturePath, "utf-8");
  const modifiedHelp = options?.drifted
    ? JSON.stringify({
        ...JSON.parse(helpJson),
        commands: (JSON.parse(helpJson) as HelpFixture).commands.filter(
          (c) => !(c.path[0] === "image" && c.path[1] === "t2i"),
        ),
      })
    : helpJson;
  const helpFile = path.join(dir, "help-output.json");
  fs.writeFileSync(helpFile, modifiedHelp, "utf-8");

  const code = `
import fs from "node:fs";
import path from "node:path";

const traceFile = ${JSON.stringify(traceFile)};
const helpFile = ${JSON.stringify(helpFile)};
const png16x9Bytes = Buffer.from(${JSON.stringify(png16x9B64)}, "base64");
const png1x1Bytes = Buffer.from(${JSON.stringify(png1x1B64)}, "base64");
const mp4Bytes = Buffer.from(${JSON.stringify(mp4B64)}, "base64");
const args = process.argv.slice(2);

fs.appendFileSync(traceFile, JSON.stringify({ argv: args }) + "\\n", "utf-8");

if (args.length === 1 && args[0] === "--version") {
  console.log("gflow-cli 0.124.0");
  process.exit(0);
}
if (args[0] === "--help" && args[1] === "--json") {
  process.stdout.write(fs.readFileSync(helpFile, "utf-8"));
  process.exit(0);
}
if (args[0] === "auth" && args[1] === "status") {
  if (args.includes("--json")) {
    console.error("Error: No such option: --json");
    process.exit(2);
  }
  console.log("Status: authenticated\\nProfile: default");
  process.exit(0);
}
if (args[0] === "credits" && args[1] === "user") {
  console.log(JSON.stringify({ provider: "flow", credits: 120, profile: "default" }));
  process.exit(0);
}
if (args[0] === "image" && (args[1] === "t2i" || args[1] === "i2i")) {
  const outIdx = args.indexOf("--out");
  const outDir = outIdx >= 0 ? args[outIdx + 1] : process.cwd();
  fs.mkdirSync(outDir, { recursive: true });
  const fileName = args[1] === "t2i" ? "out_t2i.png" : "out_i2i.png";
  const aspectIdx = args.indexOf("--aspect");
  const aspect = aspectIdx >= 0 ? args[aspectIdx + 1] : "1:1";
  fs.writeFileSync(path.join(outDir, fileName), aspect === "16:9" ? png16x9Bytes : png1x1Bytes);
  console.log(JSON.stringify({ ok: true, media_id: "mid_img_" + args[1] }));
  process.exit(0);
}
if (args[0] === "data" && args[1] === "media") {
  const mid = args[2] || "unknown";
  console.log(JSON.stringify({ media_id: mid, exists: true, status: "ready", asset_kind: "video" }));
  process.exit(0);
}
if (args[0] === "data" && args[1] === "download") {
  const outIdx = args.indexOf("--out");
  const outDir = outIdx >= 0 ? args[outIdx + 1] : process.cwd();
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, "recovered.mp4"), mp4Bytes);
  console.log(JSON.stringify({ ok: true, media_id: args[2], file: "recovered.mp4" }));
  process.exit(0);
}
console.log(JSON.stringify({ ok: true }));
`;
  fs.writeFileSync(scriptPath, code, "utf-8");
  return scriptPath;
}

function readTrace(traceFile: string): string[][] {
  if (!fs.existsSync(traceFile)) return [];
  return fs
    .readFileSync(traceFile, "utf-8")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => (JSON.parse(l) as { argv: string[] }).argv);
}

describe("Issue #81 Stage 03: Unified Flow 0.124.0 command selector & packaged default wiring", () => {
  it("enforces .cmd rejection on AI_HUB_GFLOW_BIN, separates image quota vs video credits, and keeps recovery available", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-s03-sel-"));
    try {
      const cmdFile = path.join(tmp, "gflow.cmd");
      fs.writeFileSync(cmdFile, "@echo off\n", "utf-8");
      const selectorRejected = new FlowCommandSelector({
        env: { AI_HUB_GFLOW_BIN: cmdFile },
        platform: "win32",
        allowPathFallback: false,
      });
      const resRejected = selectorRejected.resolveExecutable();
      assert.equal(resRejected.found, false);
      assert.match(resRejected.warning ?? "", /\.cmd/);

      // Readiness separation: image quota exhausted does NOT block video or recovery
      const trace = path.join(tmp, "trace.jsonl");
      const rec = writeIsolated0124Recorder(tmp, trace);
      const selectorReady = new FlowCommandSelector({
        env: { AI_HUB_FLOW_CLI_SCRIPT: rec },
        allowPathFallback: false,
      });
      assert.equal(selectorReady.contractMode, "gflow_0_124_0");
      const imgExhausted = selectorReady.evaluateActionReadiness({
        imageQuotaExhausted: true,
        videoCreditCapExhausted: false,
      });
      assert.equal(imgExhausted.image_t2i.ready, false);
      assert.equal(imgExhausted.image_i2i.ready, false);
      assert.equal(imgExhausted.video_t2v.ready, true);
      assert.equal(imgExhausted.asset_recovery_r19.ready, true);

      const vidExhausted = selectorReady.evaluateActionReadiness({
        imageQuotaExhausted: false,
        videoCreditCapExhausted: true,
      });
      assert.equal(vidExhausted.video_t2v.ready, false);
      assert.equal(vidExhausted.image_t2i.ready, true);
      assert.equal(vidExhausted.asset_recovery_r19.ready, true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("runs bundled ai-hub-server.mjs in DEFAULT gflow_0_124_0 mode capturing image t2i, image i2i, auth status (no --json), and data media --check / download", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-s03-stdio-"));
    const dataDir = path.join(tmp, "data");
    const workspace = path.join(tmp, "ws");
    const refDir = path.join(workspace, "refs");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(refDir, { recursive: true });
    const refPng = path.join(refDir, "ref.png");
    fs.writeFileSync(refPng, encodeValidPng(64, 64, 77));

    const traceFile = path.join(tmp, "trace.jsonl");
    const recorderScript = writeIsolated0124Recorder(tmp, traceFile);

    // NO AI_HUB_FLOW_LEGACY_COMPAT_MODE set — strictly tests DEFAULT packaged server behavior!
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined && !k.toUpperCase().startsWith("AI_HUB_FLOW_")) {
        env[k] = v;
      }
    }
    env.AI_HUB_FLOW_CLI_SCRIPT = recorderScript;
    env.AI_HUB_FLOW_DISABLE_PATH_LOOKUP = "true";

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, `--data-dir=${dataDir}`],
      cwd: tmp,
      env,
      stderr: "pipe",
    });
    const client = new Client({ name: "issue81-s03-test", version: "1.0.0" });

    try {
      await client.connect(transport);
      const openRes = await client.callTool({
        name: "hub_open",
        arguments: {
          sessionId: "s03-sess",
          workspacePath: workspace,
          projectAlias: "Stage03-Flow-0124",
          refresh: true,
        },
      });
      assert.equal(openRes.isError, false);
      const openSnap = openRes.structuredContent as unknown as HubSnapshot;
      const projectId = openSnap.activeProject!.projectId;
      const flowCardOpen = openSnap.platforms.find((p) => p.id === "flow")!;
      assert.equal(
        flowCardOpen.flowCommandContract?.status,
        "verified",
        `Expected verified contract, got ${JSON.stringify(flowCardOpen.flowCommandContract)}`,
      );

      // Approve Flow image policy (0-credit allowed + ref dir)
      const propRes = await client.callTool({
        name: "hub_policy",
        arguments: {
          action: "propose",
          sessionId: "s03-sess",
          projectId,
          reason: "Stage 03 default 0.124.0 test",
          changes: {
            accountAlias: "Flow测试主号",
            allowedPlatforms: ["flow"],
            allowedActions: ["flow:generate_image"],
            addAllowedInputDirs: [{ path: refDir, label: "参考图目录" }],
            flow: {
              flowCredits: { accountCycleLimit: 20, projectLimit: 20, taskLimit: 10 },
              imageCount: { accountCycleLimit: 10, projectLimit: 10, taskLimit: 5 },
              allowedCreditPools: ["daily_flow_credits"],
            },
          },
        },
      });
      assert.equal(propRes.isError, false, `hub_policy propose failed: ${JSON.stringify(propRes.content)}`);
      const propData = propRes.structuredContent as {
        result: { proposal: { proposalId: string; basePolicyVersion: number } };
      };
      const pollRes = await client.callTool({
        name: "hub_app_poll",
        arguments: { sessionId: "s03-sess", refresh: false },
      });
      const pollSc = pollRes.structuredContent as { snapshot?: HubSnapshot };
      const pollSnap = pollSc.snapshot ?? (pollRes.structuredContent as unknown as HubSnapshot);
      const pendingProp = pollSnap.policy.pendingProposals.find(
        (p) => p.proposalId === propData.result.proposal.proposalId,
      );
      assert.ok(
        pendingProp?.challengeToken,
        `Expected pending proposal ${propData.result.proposal.proposalId} in pollSnap (found=${JSON.stringify(pollSnap.policy.pendingProposals.map((p) => p.proposalId))}, activeProj=${pollSnap.activeProject?.projectId}, targetProj=${projectId})`,
      );
      const tok = pendingProp.challengeToken;
      const confRes = await client.callTool({
        name: "hub_app_confirm_policy",
        arguments: {
          sessionId: "s03-sess",
          projectId,
          proposalId: propData.result.proposal.proposalId,
          basePolicyVersion: propData.result.proposal.basePolicyVersion,
          challengeToken: tok,
          decision: "approve",
        },
      });
      const policyVersion = (confRes.structuredContent as { result: { policyVersion: number } }).result.policyVersion;

      // Plan & submit BOTH image t2i AND image i2i with zeroCreditVerified: true
      const planRes = await client.callTool({
        name: "hub_plan",
        arguments: {
          projectId,
          goal: "验证默认 0.124.0 image t2i 与 image i2i",
          steps: [
            {
              stepId: "s_t2i",
              title: "文生图 t2i",
              platform: "flow",
              action: "flow:generate_image",
              modelId: "nano-banana",
              aspectRatio: "16:9",
              count: 1,
              zeroCreditVerified: true,
              promptText: "A calm coastal sunrise",
            },
            {
              stepId: "s_i2i",
              title: "图生图 i2i",
              platform: "flow",
              action: "flow:generate_image",
              modelId: "nano-banana-pro",
              aspectRatio: "1:1",
              count: 1,
              zeroCreditVerified: true,
              inputs: [refPng],
              promptText: "Keep subject, warm studio lighting",
            },
          ],
        },
      });
      const planSc = planRes.structuredContent as { plan: { planId: string; canDispatch: boolean } };
      assert.equal(planSc.plan.canDispatch, true);

      const submitRes = await client.callTool({
        name: "hub_submit",
        arguments: {
          projectId,
          planId: planSc.plan.planId,
          policyVersion,
          requestKey: "s03-default-0124-t2i-i2i",
        },
      });
      assert.equal(submitRes.isError, false, `hub_submit failed: ${JSON.stringify(submitRes.content)}`);
      const submitSc = submitRes.structuredContent as {
        result?: { job?: { status?: string; blockedCode?: string; blockedReason?: string; steps?: Array<{ stepId: string; status: string; blockedReason?: string }> } };
      };
      const job = submitSc.result?.job;
      assert.equal(
        job?.status,
        "completed",
        `Expected submitted job to complete, got status=${job?.status} blockedCode=${job?.blockedCode} reason=${job?.blockedReason} steps=${JSON.stringify(job?.steps?.map((s) => ({ id: s.stepId, st: s.status, br: s.blockedReason })))}`,
      );

      // Recover video asset via R19 `data media --check --json` + `data download`
      const r19Check = await client.callTool({
        name: "hub_flow_assets_r19",
        arguments: {
          action: "recover_media",
          accountId: "acct_s03",
          mediaId: "mid_vid_001",
          assetKind: "video",
        },
      });
      assert.equal(r19Check.isError, false, `R19 recover_media failed: ${JSON.stringify(r19Check.content)}`);

      // Inspect every captured CLI argv!
      const recorded = readTrace(traceFile);
      assert.ok(recorded.length >= 4, `Expected >=4 recorded commands, got ${recorded.length}`);

      const joined = recorded.map((a) => a.join(" "));
      assert.ok(joined.some((j) => j === "auth status"), "Must invoke real `auth status` without --json");
      assert.ok(!joined.some((j) => j.includes("auth status --json")), "Must NEVER invoke `auth status --json` in default mode");
      assert.ok(!joined.some((j) => j.startsWith("image quote")), "Must NEVER invoke forbidden `image quote`");
      assert.ok(!joined.some((j) => j.startsWith("video quote")), "Must NEVER invoke forbidden `video quote`");
      assert.ok(!joined.some((j) => j.startsWith("media status")), "Must NEVER invoke forbidden `media status`");
      assert.ok(!joined.some((j) => j.startsWith("media download")), "Must NEVER invoke forbidden `media download`");
      assert.ok(joined.some((j) => j.startsWith("image t2i ")), "Must capture real `image t2i` argv");
      assert.ok(joined.some((j) => j.startsWith("image i2i ")), "Must capture real `image i2i` argv");

      for (const argv of recorded) {
        assertArgvMatchesFixture(argv);
      }
    } finally {
      await client.close();
      await transport.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("detects drifted gflow-cli contract in default mode", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-s03-drifted-"));
    const dataDir = path.join(tmp, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    const traceFile = path.join(tmp, "trace.jsonl");
    const recorderScript = writeIsolated0124Recorder(tmp, traceFile, { drifted: true });
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined && !k.toUpperCase().startsWith("AI_HUB_FLOW_") && !k.toUpperCase().startsWith("AI_HUB_GFLOW_")) {
        env[k] = v;
      }
    }
    env.AI_HUB_FLOW_CLI_SCRIPT = recorderScript;
    env.AI_HUB_FLOW_DISABLE_PATH_LOOKUP = "true";

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, `--data-dir=${dataDir}`],
      cwd: tmp,
      env,
      stderr: "pipe",
    });
    const client = new Client({ name: "issue81-s03-drift", version: "1.0.0" });
    try {
      await client.connect(transport);
      const openRes = await client.callTool({ name: "hub_open", arguments: { refresh: true } });
      const snap = openRes.structuredContent as unknown as HubSnapshot;
      const flow = snap.platforms.find((p) => p.id === "flow")!;
      assert.equal(flow.flowCommandContract?.status, "drifted");
    } finally {
      await client.close();
      await transport.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("reports honest ADAPTER_UNAVAILABLE when CLI is missing (no silent mock fallback)", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-s03-missing-"));
    const dataDir = path.join(tmp, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined && !k.toUpperCase().startsWith("AI_HUB_FLOW_") && !k.toUpperCase().startsWith("AI_HUB_GFLOW_")) {
        env[k] = v;
      }
    }
    env.AI_HUB_FLOW_DISABLE_PATH_LOOKUP = "true";

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, `--data-dir=${dataDir}`],
      cwd: tmp,
      env,
      stderr: "pipe",
    });
    const client = new Client({ name: "issue81-s03-miss", version: "1.0.0" });
    try {
      await client.connect(transport);
      const openRes = await client.callTool({ name: "hub_open", arguments: { refresh: true } });
      const snap = openRes.structuredContent as unknown as HubSnapshot;
      const flow = snap.platforms.find((p) => p.id === "flow")!;
      assert.equal(flow.connectionStatus, "unconfigured");
      assert.equal(flow.flowCommandContract?.status, "missing");
      assert.equal(HUB_ERROR_CODES.ADAPTER_UNAVAILABLE, "ADAPTER_UNAVAILABLE");
    } finally {
      await client.close();
      await transport.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("Issue #81 Codex review 03: blocks generic flow:generate_video in default gflow_0_124_0 mode with zero video quote and zero spawn EFTYPE", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-s03-vidblock-"));
    const dataDir = path.join(tmp, "data");
    const workspace = path.join(tmp, "ws");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(workspace, { recursive: true });
    const traceFile = path.join(tmp, "trace.jsonl");
    const recorderScript = writeIsolated0124Recorder(tmp, traceFile);

    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined && !k.toUpperCase().startsWith("AI_HUB_FLOW_") && !k.toUpperCase().startsWith("AI_HUB_GFLOW_")) {
        env[k] = v;
      }
    }
    env.AI_HUB_FLOW_CLI_SCRIPT = recorderScript;
    env.AI_HUB_FLOW_DISABLE_PATH_LOOKUP = "true";

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, `--data-dir=${dataDir}`],
      cwd: tmp,
      env,
      stderr: "pipe",
    });
    const client = new Client({ name: "issue81-s03-vidblock", version: "1.0.0" });
    try {
      await client.connect(transport);
      const openRes = await client.callTool({
        name: "hub_open",
        arguments: {
          sessionId: "s03-vid-sess",
          workspacePath: workspace,
          projectAlias: "Stage03-Video-Block",
          refresh: true,
        },
      });
      assert.equal(openRes.isError, false);
      const openSnap = openRes.structuredContent as unknown as HubSnapshot;
      const projectId = openSnap.activeProject!.projectId;

      const propRes = await client.callTool({
        name: "hub_policy",
        arguments: {
          action: "propose",
          sessionId: "s03-vid-sess",
          projectId,
          reason: "Stage 03 generic video block check",
          changes: {
            accountAlias: "Flow测试主号",
            allowedPlatforms: ["flow"],
            allowedActions: ["flow:generate_video"],
            flow: {
              flowCredits: { accountCycleLimit: 50, projectLimit: 50, taskLimit: 30 },
              videoCount: { accountCycleLimit: 5, projectLimit: 5, taskLimit: 2 },
              allowedCreditPools: ["daily_flow_credits"],
            },
          },
        },
      });
      const propData = propRes.structuredContent as {
        result: { proposal: { proposalId: string; basePolicyVersion: number } };
      };
      const pollRes = await client.callTool({
        name: "hub_app_poll",
        arguments: { sessionId: "s03-vid-sess", refresh: false },
      });
      const pollSnap = ((pollRes.structuredContent as { snapshot?: HubSnapshot }).snapshot ??
        pollRes.structuredContent) as HubSnapshot;
      const tok = pollSnap.policy.pendingProposals.find(
        (p) => p.proposalId === propData.result.proposal.proposalId,
      )!.challengeToken!;
      const confRes = await client.callTool({
        name: "hub_app_confirm_policy",
        arguments: {
          sessionId: "s03-vid-sess",
          projectId,
          proposalId: propData.result.proposal.proposalId,
          basePolicyVersion: propData.result.proposal.basePolicyVersion,
          challengeToken: tok,
          decision: "approve",
        },
      });
      const policyVersion = (confRes.structuredContent as { result: { policyVersion: number } }).result.policyVersion;

      const planRes = await client.callTool({
        name: "hub_plan",
        arguments: {
          projectId,
          goal: "通用 video 阻塞验证",
          steps: [
            {
              stepId: "s_vid",
              title: "通用视频步骤",
              platform: "flow",
              action: "flow:generate_video",
              modelId: "omni-1.2-flash",
              durationSeconds: 5,
              resolution: "720p",
              aspectRatio: "16:9",
              count: 1,
              creditsPerItemUpperBound: 20,
              promptText: "calm ocean wave",
            },
          ],
        },
      });
      const planSc = planRes.structuredContent as { plan: { planId: string; canDispatch: boolean } };
      assert.equal(planSc.plan.canDispatch, false, "Generic flow:generate_video must NOT report canDispatch=true under gflow_0_124_0");

      const submitRes = await client.callTool({
        name: "hub_submit",
        arguments: {
          projectId,
          planId: planSc.plan.planId,
          policyVersion,
          requestKey: "s03-generic-video-blocked",
        },
      });
      const submitSc = submitRes.structuredContent as {
        result?: { job?: { status?: string; blockedCode?: string; steps?: Array<{ status?: string }> } };
        error?: { code?: string };
      };
      const jobStatus = submitSc.result?.job?.status;
      assert.ok(
        submitRes.isError === true ||
          jobStatus === "blocked" ||
          jobStatus === "failed" ||
          jobStatus === "failed_before_submit",
        `hub_submit must block undispatchable generic flow:generate_video plan; got isError=${submitRes.isError}, status=${jobStatus}, error=${JSON.stringify(submitSc.error)}`,
      );
      assert.notEqual(jobStatus, "completed");

      const recorded = readTrace(traceFile).map((a) => a.join(" "));
      assert.equal(
        recorded.some((j) => j.startsWith("video ")),
        false,
        `Must NEVER emit forbidden legacy video quote or unverified video command; got: ${JSON.stringify(recorded)}`,
      );

      // Server connection MUST remain healthy (no Windows spawn EFTYPE crash)
      const health = await client.callTool({ name: "hub_status", arguments: { sessionId: "s03-vid-sess" } });
      assert.equal(Boolean(health.isError), false);
    } finally {
      await client.close();
      await transport.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
