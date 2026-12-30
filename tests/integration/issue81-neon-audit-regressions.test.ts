import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  FlowManagedSetupManager,
  type FlowSetupTransport,
  computeFlowVideoEditSpecFingerprint,
  encodeValidMp4,
  encodeValidPng,
} from "../../src/adapters/flow/index.js";
import {
  GLOBAL_TOOLBOX_PROJECT_ID,
  detectSensitivePatterns,
  type HubSnapshot,
} from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const serverEntryPath = path.join(repoRoot, "build", "plugin", "bin", "ai-hub-server.mjs");
const helpFixturePath = path.join(repoRoot, "tests", "fixtures", "gflow-0.124.0-help-sample.json");

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function buildValidWavBuffer(durationSeconds = 4): Buffer {
  const sampleRate = 8000;
  const numChannels = 1;
  const bitsPerSample = 16;
  const numSamples = sampleRate * durationSeconds;
  const dataSize = numSamples * numChannels * (bitsPerSample / 8);
  const buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(numChannels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * numChannels * (bitsPerSample / 8), 28);
  buf.writeUInt16LE(numChannels * (bitsPerSample / 8), 32);
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(dataSize, 40);
  return buf;
}

async function approvePolicyViaPanel(
  client: Client,
  changes: Record<string, unknown>,
  projectId?: string,
): Promise<void> {
  const prop = await client.callTool({
    name: "hub_policy",
    arguments: {
      action: "propose",
      ...(projectId ? { projectId } : {}),
      reason: "Issue #81 Neon 审阅回归测试策略审批",
      changes,
    },
  });
  assert.equal(Boolean(prop.isError), false, `hub_policy propose failed: ${JSON.stringify(prop.content)}`);
  const propData = (prop.structuredContent as {
    result: { proposal: { proposalId: string; basePolicyVersion: number } };
  }).result;

  const panelRead = await client.callTool({
    name: "hub_app_confirm_policy",
    arguments: {
      ...(projectId ? { projectId } : {}),
      decision: "approve",
    },
  });
  const panelSnap = (panelRead.structuredContent as { snapshot: HubSnapshot }).snapshot;
  const pending = panelSnap.policy?.pendingProposals?.find(
    (p) => p.proposalId === propData.proposal.proposalId,
  );
  assert.ok(pending?.challengeToken, "panel must receive non-empty challengeToken");

  const confirmed = await client.callTool({
    name: "hub_app_confirm_policy",
    arguments: {
      ...(projectId ? { projectId } : {}),
      proposalId: propData.proposal.proposalId,
      basePolicyVersion: propData.proposal.basePolicyVersion,
      decision: "approve",
      challengeToken: pending!.challengeToken,
    },
  });
  assert.equal(
    Boolean(confirmed.isError),
    false,
    `hub_app_confirm_policy failed: ${JSON.stringify(confirmed.content)}`,
  );
}

describe("Issue #81 Neon (XHigh) Third-Party Audit Regressions (All 8 Findings)", () => {
  it("Defect #1: R18 packaged default cloud executor reads --out-file/--out-dir (and auto-temp out), settles once, and locks outcome_unknown on missing bytes or exit!=0 without releasing reservation", async () => {
    const tmpDir = makeTempDir("aihub-neon-d1-");
    const dataDir = path.join(tmpDir, "data");
    const workDir = path.join(tmpDir, "work");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });

    const validMp4Path = path.join(tmpDir, "sample-valid.mp4");
    const validMp4Bytes = Buffer.from(encodeValidMp4({ seed: 91, durationSeconds: 5 }));
    fs.writeFileSync(validMp4Path, validMp4Bytes);

    const logFile = path.join(tmpDir, "gflow-r18-calls.jsonl");
    const modeFile = path.join(tmpDir, "gflow-r18-mode.txt");
    fs.writeFileSync(modeFile, "write_disk", "utf-8");

    const fakeGflowPath = path.join(tmpDir, "fake-gflow-r18.mjs");
    fs.writeFileSync(
      fakeGflowPath,
      `import fs from "node:fs";
import path from "node:path";
const argv = process.argv.slice(2);
const sampleMp4 = ${JSON.stringify(validMp4Path)};
const logFile = ${JSON.stringify(logFile)};
const modeFile = ${JSON.stringify(modeFile)};
const helpFile = ${JSON.stringify(helpFixturePath)};

if (argv[0] === "--version") {
  console.log("gflow, version 0.124.0");
  process.exit(0);
}
if (argv[0] === "--help" && argv[1] === "--json") {
  process.stdout.write(fs.readFileSync(helpFile, "utf-8"));
  process.exit(0);
}
if (argv[0] === "auth" && argv[1] === "status") {
  console.log("Status: Authenticated\\nProfile: default\\nAccount: acct-r18-audit\\n");
  process.exit(0);
}
if (argv[0] === "credits" && argv[1] === "user") {
  console.log(JSON.stringify({ provider: "flow", credits: 200, profile: "default" }));
  process.exit(0);
}
if (argv[0] === "video" && (argv[1] === "extend" || argv[1] === "edit")) {
  fs.appendFileSync(logFile, JSON.stringify(argv) + "\\n");
  const mode = fs.readFileSync(modeFile, "utf-8").trim();
  if (mode === "exit_1_drop") {
    console.error("simulated upstream stream reset after submit");
    process.exit(1);
  }
  if (mode === "charged_no_file") {
    console.log(JSON.stringify({ media_id: "med_r18_charged_no_bytes", credits_used: 20 }));
    process.exit(0);
  }
  const outFileIdx = argv.indexOf("--out-file");
  const outDirIdx = argv.indexOf("--out-dir");
  if (outFileIdx >= 0 && argv[outFileIdx + 1]) {
    fs.mkdirSync(path.dirname(argv[outFileIdx + 1]), { recursive: true });
    fs.copyFileSync(sampleMp4, argv[outFileIdx + 1]);
  } else if (outDirIdx >= 0 && argv[outDirIdx + 1]) {
    fs.mkdirSync(argv[outDirIdx + 1], { recursive: true });
    fs.copyFileSync(sampleMp4, path.join(argv[outDirIdx + 1], "edited.mp4"));
  }
  console.log(JSON.stringify({ media_id: "med_r18_disk_ok", credits_used: 20 }));
  process.exit(0);
}
process.exit(2);
`,
      "utf-8",
    );

    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined) env[k] = v;
    }
    env.AI_HUB_FLOW_CLI_SCRIPT = fakeGflowPath;
    env.AI_HUB_FLOW_DISABLE_PATH_LOOKUP = "1";

    const client = new Client({ name: "neon-d1-client", version: "0.3.0" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, `--data-dir=${dataDir}`],
      cwd: workDir,
      env,
      stderr: "pipe",
    });

    try {
      await client.connect(transport);
      await approvePolicyViaPanel(client, {
        accountAlias: "acct-r18-audit",
        allowedPlatforms: ["flow"],
        allowedActions: ["flow:generate_video"],
        addAllowedInputDirs: [{ path: workDir, label: "R18 工作目录" }],
        flow: {
          flowCredits: { accountCycleLimit: 200, projectLimit: 200, taskLimit: 100, safetyMargin: 0 },
        },
      });

      // Register immutable v0 source video in toolbox-outputs + flow_video_versions
      const tbOut = path.join(dataDir, "toolbox-outputs");
      fs.mkdirSync(tbOut, { recursive: true });
      fs.writeFileSync(path.join(tbOut, "source-v0.mp4"), validMp4Bytes);
      const v0Sha = crypto.createHash("sha256").update(validMp4Bytes).digest("hex");
      const nowSeedIso = new Date().toISOString();
      const seedDb = new DatabaseSync(path.join(dataDir, "ai-hub.sqlite"));
      try {
        const insV0 = seedDb.prepare(
          `INSERT OR REPLACE INTO flow_video_versions (
            version_id, project_id, root_clip_id, operation, boundary_kind, origin, provider,
            model_id, title, relative_path, mime_type, size_bytes, sha256, openable, is_original,
            created_at, updated_at
          ) VALUES (?, ?, ?, 'register_original', 'local_zero_credit', 'local_import', 'flow',
            'local-processor', 'R18 测试原片', 'source-v0.mp4', 'video/mp4', ?, ?, 1, 1, ?, ?)`,
        );
        for (const vid of ["v0", "v0_b", "v0_c"]) {
          insV0.run(vid, GLOBAL_TOOLBOX_PROJECT_ID, vid, validMp4Bytes.byteLength, v0Sha, nowSeedIso, nowSeedIso);
        }
      } finally {
        seedDb.close();
      }

      const explicitOutFile = path.join(workDir, "explicit-extended.mp4");
      const futureIso = new Date(Date.now() + 3600_000).toISOString();
      const fpExtV0 = computeFlowVideoEditSpecFingerprint({
        operation: "video_extend",
        sourceVersionId: "v0",
        aspect: "16:9",
        durationSeconds: 5,
        segments: 1,
      });
      const fpEditExt1 = computeFlowVideoEditSpecFingerprint({
        operation: "video_edit",
        sourceVersionId: "ext1",
        model: "omni-1.2-flash",
        aspect: "16:9",
        durationSeconds: 5,
        resolution: "720p",
        count: 1,
      });

      // 1A. Real CLI writes to --out-file (explicit) and auto-injected --out-dir (when omitted) -> succeeds once!
      const createOk = await client.callTool({
        name: "hub_flow_video_edit_r18",
        arguments: {
          action: "create_pipeline",
          title: "R18 磁盘落盘测试",
          sourceVersionId: "v0",
          sourceRemoteRef: "med_src_v0",
          steps: [
            {
              stepId: "step_ext_explicit",
              kind: "video_extend",
              sourceVersionId: "v0",
              prompt: "镜头推进",
              aspect: "16:9",
              durationSeconds: 5,
              segments: 1,
              outFile: explicitOutFile,
              authorizedMaxCredits: 20,
              quote: {
                quoteId: "q_ext_1",
                quoteKind: "independent_extend_quote",
                operation: "video_extend",
                sourceVersionId: "v0",
                specFingerprint: fpExtV0,
                quotedCredits: 20,
                authorizedMaxCredits: 20,
                expiresAt: futureIso,
              },
            },
            {
              stepId: "step_edit_autotemp",
              kind: "video_edit",
              sourceVersionId: "ext1",
              prompt: "色彩微调",
              model: "omni-1.2-flash",
              aspect: "16:9",
              durationSeconds: 5,
              resolution: "720p",
              count: 1,
              authorizedMaxCredits: 20,
              quote: {
                quoteId: "q_edit_2",
                quoteKind: "independent_edit_quote",
                operation: "video_edit",
                sourceVersionId: "ext1",
                specFingerprint: fpEditExt1,
                quotedCredits: 20,
                authorizedMaxCredits: 20,
                expiresAt: futureIso,
              },
            },
          ],
        },
      });
      assert.equal(Boolean(createOk.isError), false, JSON.stringify(createOk.content));
      const okPipeId = (createOk.structuredContent as { pipeline: { pipelineId: string } }).pipeline.pipelineId;

      const runOk = await client.callTool({
        name: "hub_flow_video_edit_r18",
        arguments: { action: "run_pipeline", pipelineId: okPipeId, costConfirmed: true, executionApproved: true },
      });
      assert.equal(Boolean(runOk.isError), false, JSON.stringify(runOk.content));
      const runOkData = runOk.structuredContent as {
        pipeline: { status: string; lineage: unknown[] };
      };
      assert.equal(runOkData.pipeline.status, "completed");
      assert.equal(runOkData.pipeline.lineage.length, 3);

      // 1B. CLI exits 0 with media_id & credits_used=20 but NO output file -> MUST lock outcome_unknown, keep reserved=20, block resume!
      fs.writeFileSync(modeFile, "charged_no_file", "utf-8");
      const callsBefore1B = fs.readFileSync(logFile, "utf-8").trim().split("\n").filter(Boolean).length;
      const fpExtV0b = computeFlowVideoEditSpecFingerprint({
        operation: "video_extend",
        sourceVersionId: "v0_b",
        aspect: "16:9",
        durationSeconds: 5,
        segments: 1,
      });

      const createNoFile = await client.callTool({
        name: "hub_flow_video_edit_r18",
        arguments: {
          action: "create_pipeline",
          title: "R18 缺字节防退预算测试",
          sourceVersionId: "v0_b",
          sourceRemoteRef: "med_src_v0b",
          steps: [
            {
              stepId: "step_ext_no_bytes",
              kind: "video_extend",
              sourceVersionId: "v0_b",
              prompt: "延长但未落盘",
              aspect: "16:9",
              durationSeconds: 5,
              segments: 1,
              outFile: path.join(workDir, "never-written.mp4"),
              authorizedMaxCredits: 20,
              quote: {
                quoteId: "q_ext_nobytes",
                quoteKind: "independent_extend_quote",
                operation: "video_extend",
                sourceVersionId: "v0_b",
                specFingerprint: fpExtV0b,
                quotedCredits: 20,
                authorizedMaxCredits: 20,
                expiresAt: futureIso,
              },
            },
          ],
        },
      });
      assert.equal(Boolean(createNoFile.isError), false, JSON.stringify(createNoFile.content));
      const noFilePipeId = (createNoFile.structuredContent as { pipeline: { pipelineId: string } }).pipeline.pipelineId;

      const runNoFile = await client.callTool({
        name: "hub_flow_video_edit_r18",
        arguments: { action: "run_pipeline", pipelineId: noFilePipeId, costConfirmed: true, executionApproved: true },
      });
      assert.equal(runNoFile.isError, true);
      const noFilePipe = (runNoFile.structuredContent as {
        pipeline: { status: string; steps: Array<{ status: string; submissionPhase: string; remoteRef: string | null }> };
      }).pipeline;
      assert.equal(noFilePipe.status, "outcome_unknown");
      assert.equal(noFilePipe.steps[0]?.submissionPhase, "outcome_unknown");
      assert.equal(noFilePipe.steps[0]?.remoteRef, "med_r18_charged_no_bytes");

      const resumeBlocked = await client.callTool({
        name: "hub_flow_video_edit_r18",
        arguments: { action: "resume_pipeline", pipelineId: noFilePipeId, costConfirmed: true, executionApproved: true },
      });
      assert.equal(resumeBlocked.isError, true);
      const callsAfterResume = fs.readFileSync(logFile, "utf-8").trim().split("\n").filter(Boolean).length;
      assert.equal(callsAfterResume, callsBefore1B + 1, "resume_pipeline MUST NOT invoke gflow a second time");

      // 1C. CLI exits 1 ambiguously -> MUST also lock outcome_unknown & hold reservation!
      fs.writeFileSync(modeFile, "exit_1_drop", "utf-8");
      const fpExtV0c = computeFlowVideoEditSpecFingerprint({
        operation: "video_extend",
        sourceVersionId: "v0_c",
        aspect: "16:9",
        durationSeconds: 5,
        segments: 1,
      });
      const createDrop = await client.callTool({
        name: "hub_flow_video_edit_r18",
        arguments: {
          action: "create_pipeline",
          title: "R18 非零退出锁定测试",
          sourceVersionId: "v0_c",
          sourceRemoteRef: "med_src_v0c",
          steps: [
            {
              stepId: "step_ext_drop",
              kind: "video_extend",
              sourceVersionId: "v0_c",
              prompt: "途中异常退出",
              aspect: "16:9",
              durationSeconds: 5,
              segments: 1,
              authorizedMaxCredits: 20,
              quote: {
                quoteId: "q_ext_drop",
                quoteKind: "independent_extend_quote",
                operation: "video_extend",
                sourceVersionId: "v0_c",
                specFingerprint: fpExtV0c,
                quotedCredits: 20,
                authorizedMaxCredits: 20,
                expiresAt: futureIso,
              },
            },
          ],
        },
      });
      assert.equal(Boolean(createDrop.isError), false, JSON.stringify(createDrop.content));
      const dropPipeId = (createDrop.structuredContent as { pipeline: { pipelineId: string } }).pipeline.pipelineId;
      const runDrop = await client.callTool({
        name: "hub_flow_video_edit_r18",
        arguments: { action: "run_pipeline", pipelineId: dropPipeId, costConfirmed: true, executionApproved: true },
      });
      assert.equal(runDrop.isError, true);
      const dropPipe = (runDrop.structuredContent as { pipeline: { status: string } }).pipeline;
      assert.equal(dropPipe.status, "outcome_unknown");

      // Check SQLite: used_minor = 40 (from 1A), reserved_minor = 40 (20 from 1B + 20 from 1C held in pending_reconcile!)
      const sqlite = new DatabaseSync(path.join(dataDir, "ai-hub.sqlite"), { readOnly: true });
      try {
        const acctRow = sqlite
          .prepare(
            "SELECT used_minor, reserved_minor FROM account_cycle_budgets WHERE account_alias = 'acct-r18-audit' AND unit_key = 'flow_credits'",
          )
          .get() as { used_minor: number; reserved_minor: number } | undefined;
        assert.equal(acctRow?.used_minor, 40);
        assert.equal(acctRow?.reserved_minor, 40);
      } finally {
        sqlite.close();
      }
    } finally {
      await client.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("Defects #2, #3 & #8: Colab daily runtime enforces policyVersion>0, allowedActions & CU/duration/concurrency budgets; R11 redacts tokens & blocks Agent self-approve; colab:script router emits open_tool when verified", async () => {
    const tmpDir = makeTempDir("aihub-neon-d238-");
    const dataDir = path.join(tmpDir, "data");
    const scriptsDir = path.join(tmpDir, "scripts");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(scriptsDir, { recursive: true });

    const statePath = path.join(tmpDir, "colab-state.json");
    fs.writeFileSync(statePath, JSON.stringify({ newCalls: 0, sessions: [] }), "utf-8");
    const fakeColabPath = path.join(tmpDir, "fake-colab-neon.mjs");
    fs.writeFileSync(
      fakeColabPath,
      `import fs from "node:fs";
const statePath = ${JSON.stringify(statePath)};
const args = process.argv.slice(2);
const readState = () => JSON.parse(fs.readFileSync(statePath, "utf-8"));
const writeState = (s) => fs.writeFileSync(statePath, JSON.stringify(s), "utf-8");
const sub = (args[0] || "").toLowerCase();
if (sub === "version") { console.log("Version: 0.8.1"); process.exit(0); }
if (sub === "whoami") {
  console.log("Auth provider: oauth2\\nEmail: demo@example.invalid\\nExpires in: 3600s\\nScopes:\\n- https://www.googleapis.com/auth/colaboratory\\n- https://www.googleapis.com/auth/userinfo.email");
  process.exit(0);
}
if (sub === "usage") {
  const s = readState();
  console.log("Current balance: 20.00 compute units\\nUsage rate: " + (s.sessions.length > 0 ? "1.96" : "0.00") + "/hr\\nActive assignments: " + s.sessions.length);
  process.exit(0);
}
if (sub === "sessions") {
  const s = readState();
  if (s.sessions.length === 0) console.log("[colab] No active sessions found on server.");
  else for (const r of s.sessions) console.log("[" + r.name + "] " + r.endpoint + " | Hardware: " + r.hardware + " | Shape: Standard | Variant: DEFAULT");
  process.exit(0);
}
if (sub === "new") {
  const s = readState();
  s.newCalls += 1;
  const sIdx = args.indexOf("-s");
  const name = sIdx >= 0 ? args[sIdx + 1] : "aihub-test-" + s.newCalls;
  const hw = args.includes("--gpu") ? (args[args.indexOf("--gpu") + 1] || "T4") : "CPU";
  const ep = "m-s-neon-" + s.newCalls;
  s.sessions.push({ name, endpoint: ep, hardware: hw });
  writeState(s);
  console.log("Created session " + name + " (" + ep + ")");
  process.exit(0);
}
if (sub === "stop") {
  const s = readState();
  const sIdx = args.indexOf("-s");
  const name = sIdx >= 0 ? args[sIdx + 1] : "";
  s.sessions = s.sessions.filter((x) => x.name !== name);
  writeState(s);
  console.log("Stopped " + name);
  process.exit(0);
}
process.exit(2);
`,
      "utf-8",
    );

    const pyPath = path.join(scriptsDir, "agent-attempt.py");
    fs.writeFileSync(pyPath, "print('hello')\n", "utf-8");

    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined) env[k] = v;
    }
    env.AI_HUB_COLAB_CLI_PATH = fakeColabPath;
    env.AI_HUB_COLAB_VERIFY_MODE = "controlled_fake_cli";

    const client = new Client({ name: "neon-d238-client", version: "0.3.0" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, `--data-dir=${dataDir}`],
      cwd: tmpDir,
      env,
      stderr: "pipe",
    });

    const getNewCalls = () =>
      (JSON.parse(fs.readFileSync(statePath, "utf-8")) as { newCalls: number }).newCalls;

    try {
      await client.connect(transport);

      // Defect #3 check 1: Propose policy -> hub_colab_script_r11(status) MUST redact challengeToken, and Agent approve MUST fail!
      await client.callTool({
        name: "hub_policy",
        arguments: {
          action: "propose",
          reason: "测试令牌脱敏",
          changes: { allowedPlatforms: ["colab"] },
        },
      });
      const r11Status = await client.callTool({
        name: "hub_colab_script_r11",
        arguments: { action: "status" },
      });
      const r11Snap = (r11Status.structuredContent as { snapshot: HubSnapshot }).snapshot;
      assert.equal(
        r11Snap.policy?.pendingProposals?.[0]?.challengeToken,
        "",
        "hub_colab_script_r11 MUST redact pendingProposals challengeToken for model",
      );

      const r11SelfApprove = await client.callTool({
        name: "hub_colab_script_r11",
        arguments: { action: "approve", label: "越权自批", filePath: pyPath },
      });
      assert.equal(r11SelfApprove.isError, true);
      assert.equal(
        (r11SelfApprove.structuredContent as { result: { errorCode?: string } }).result.errorCode,
        "CONFIRMATION_REQUIRED",
      );

      // Complete R08 supervised verification via panel while policyVersion is still 0!
      const verProp = await client.callTool({
        name: "hub_app_colab_verify",
        arguments: { action: "propose", hardware: "t4", maxDurationMinutes: 5, cuCap: 0.5 },
      });
      const verData = (verProp.structuredContent as {
        result: { verification: { verificationId: string; challengeToken: string } };
      }).result.verification;
      const verRun = await client.callTool({
        name: "hub_app_colab_verify",
        arguments: {
          action: "approve_and_run",
          verificationId: verData.verificationId,
          challengeToken: verData.challengeToken,
          userConfirmed: true,
        },
      });
      assert.equal(Boolean(verRun.isError), false);
      const verifiedAccountAlias =
        (
          verRun.structuredContent as {
            result: { evidence?: { accountAlias?: string | null } | null };
          }
        ).result.evidence?.accountAlias ?? "acct#demo";
      const callsAfterVerify = getNewCalls();
      assert.equal(callsAfterVerify, 1);

      // Defect #2A: policyVersion === 0 -> Agent daily launch MUST be blocked (0 new calls)!
      const launchUnapproved = await client.callTool({
        name: "hub_status",
        arguments: {
          colabDailyAction: "launch",
          colabDailyInput: { hardware: "t4", durationMinutes: 30 },
        },
      });
      assert.equal(launchUnapproved.isError, true);
      assert.equal(getNewCalls(), callsAfterVerify, "policyVersion=0 must block colab new");

      // Approve inspect-only policy with tiny CU budget (0.05 CU, 5 min)
      await approvePolicyViaPanel(client, {
        accountAlias: verifiedAccountAlias,
        allowedPlatforms: ["colab"],
        allowedActions: ["colab:inspect"],
        colab: {
          allowedHardware: ["cpu", "t4"],
          cu: { accountCycleLimit: 0.05, projectLimit: 0.05, taskLimit: 0.05, safetyMargin: 0 },
          durationMinutes: { accountCycleLimit: 5, projectLimit: 5, taskLimit: 5, safetyMargin: 0 },
          maxConcurrentRuntimes: 1,
        },
      });

      // Defect #8: With R08 unlocked & allowedActions=["colab:inspect"], colab:script next-step MUST NOT be verify_first_launch!
      const capRes = await client.callTool({
        name: "hub_status",
        arguments: { refresh: true, includeCapabilities: true },
      });
      const capSnap = capRes.structuredContent as HubSnapshot;
      const scriptCap = capSnap.capabilityCatalog?.entries.find((e) => e.id === "colab:script");
      assert.ok(scriptCap);
      assert.equal(scriptCap!.readinessState, "readonly_only");
      assert.notEqual(scriptCap!.primaryNextStep?.kind, "verify_first_launch");
      assert.equal(scriptCap!.primaryNextStep?.kind, "open_tool");

      // Defect #2B: allowedActions=["colab:inspect"] -> Agent daily launch MUST be blocked!
      const launchInspectOnly = await client.callTool({
        name: "hub_status",
        arguments: {
          colabDailyAction: "launch",
          colabDailyInput: { hardware: "t4", durationMinutes: 5 },
        },
      });
      assert.equal(launchInspectOnly.isError, true);
      assert.equal(getNewCalls(), callsAfterVerify);

      // Defect #2C: Grant colab:provision_runtime, keep tiny budget (0.05 CU / 5 min) -> 30 min T4 launch MUST fail with BUDGET_BLOCKED!
      await approvePolicyViaPanel(client, {
        allowedActions: ["colab:inspect", "colab:provision_runtime"],
      });
      const launchOverBudget = await client.callTool({
        name: "hub_status",
        arguments: {
          colabDailyAction: "launch",
          colabDailyInput: { hardware: "t4", durationMinutes: 30 },
        },
      });
      assert.equal(launchOverBudget.isError, true);
      assert.ok(
        launchOverBudget.structuredContent,
        `expected structuredContent on launchOverBudget, got: ${JSON.stringify(launchOverBudget.content)}`,
      );
      assert.equal(
        (launchOverBudget.structuredContent as { colabDailyResult?: { errorCode?: string } })
          .colabDailyResult?.errorCode,
        "BUDGET_BLOCKED",
      );
      assert.equal(getNewCalls(), callsAfterVerify);

      // Defect #2D: Raise budget to 5 CU / 60 min (maxConcurrentRuntimes = 1) -> 1st launch reserves CU, 2nd blocked, release settles!
      await approvePolicyViaPanel(client, {
        colab: {
          cu: { accountCycleLimit: 5, projectLimit: 5, taskLimit: 5, safetyMargin: 0 },
          durationMinutes: { accountCycleLimit: 60, projectLimit: 60, taskLimit: 60, safetyMargin: 0 },
          maxConcurrentRuntimes: 1,
        },
      });
      const launchOk = await client.callTool({
        name: "hub_status",
        arguments: {
          colabDailyAction: "launch",
          colabDailyInput: { hardware: "t4", durationMinutes: 15 },
        },
      });
      assert.equal(Boolean(launchOk.isError), false, JSON.stringify(launchOk.content));
      assert.equal(getNewCalls(), callsAfterVerify + 1);
      const launchedRtId = (
        launchOk.structuredContent as { colabDailyResult: { runtime: { runtimeId: string } } }
      ).colabDailyResult.runtime.runtimeId;

      // Concurrent 2nd launch blocked by maxConcurrentRuntimes=1
      const launchSecond = await client.callTool({
        name: "hub_status",
        arguments: {
          colabDailyAction: "launch",
          colabDailyInput: { hardware: "cpu", durationMinutes: 10 },
        },
      });
      assert.equal(launchSecond.isError, true);
      assert.equal(getNewCalls(), callsAfterVerify + 1);

      // Early release with acknowledgment settles CU & duration_minutes into SQLite budget tables
      const releaseOk = await client.callTool({
        name: "hub_status",
        arguments: {
          colabDailyAction: "release",
          colabDailyInput: {
            runtimeId: launchedRtId,
            trigger: "early",
            acknowledgeUnsavedFiles: true,
          },
        },
      });
      assert.equal(Boolean(releaseOk.isError), false);

      const sqlite = new DatabaseSync(path.join(dataDir, "ai-hub.sqlite"), { readOnly: true });
      try {
        const cuProj = sqlite
          .prepare("SELECT used_minor, reserved_minor FROM project_budget_usage WHERE platform = 'colab' AND unit_key = 'cu'")
          .get() as { used_minor: number; reserved_minor: number } | undefined;
        assert.ok(cuProj && cuProj.used_minor > 0, "Colab daily runtime must settle CU usage");
        assert.equal(cuProj?.reserved_minor, 0);
      } finally {
        sqlite.close();
      }
    } finally {
      await client.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("Defect #4: FlowManagedSetupManager isolates Account A's post-login draft from Account B during and after account switch", async () => {
    const db = new HubDatabase(":memory:");
    const tmpRoot = makeTempDir("aihub-neon-d4-");
    let currentAccount = ["alice", "example.invalid"].join("@");

    const transport: FlowSetupTransport = {
      async detectCompatibleExisting() {
        return { detected: false, sourceLabel: null, detectedVersion: null, executablePath: null };
      },
      async installManaged(ctx) {
        return { ok: true, executablePath: path.join(ctx.managedRootDir, "gflow.exe") };
      },
      async inspectContract() {
        return {
          status: "verified",
          statusLabel: "已核实",
          toolName: "gflow-cli",
          expectedVersion: "0.124.0",
          detectedVersion: "0.124.0",
          schemaVersion: 1,
          totalCommands: 105,
          helpDigest: "d40123456789abcd",
          helpSource: "help_json",
          checkedAt: "2026-12-30T08:00:00.000Z",
          isolatedHomeUsed: true,
          helpVerifiedDoesNotImplyOnlineReady: true,
          onlineReadyClaimed: false,
          offlineOnlyDisclaimer: "离线帮助核验",
          driftDetails: [],
          blockedFakeCommands: [],
          blockedFakeFlags: [],
          actions: [],
          unsupportedActions: [],
          summaryNote: "契约一致",
        };
      },
      async launchDedicatedLogin() {
        return { ok: true, commandArgv: ["auth", "login", "--browser", "chrome"] };
      },
      async checkAuthStatus() {
        return {
          commandResult: {
            exitCode: 0,
            stdout: `Profile: default\nAccount: ${currentAccount}\nStatus: Authenticated\n`,
            stderr: "",
            timedOut: false,
          },
          rawAccountIdentity: currentAccount,
        };
      },
      async queryCreditsUser() {
        return { exitCode: 0, stdout: JSON.stringify({ credits: 300 }), stderr: "", timedOut: false };
      },
      async removeManaged() {
        return { removed: true, detail: "已移除" };
      },
    };

    const mgr = new FlowManagedSetupManager({ db, managedRootDir: tmpRoot, transport });
    try {
      await mgr.performAction({ action: "install", disclosureAcknowledged: true }, "panel");
      await mgr.performAction({ action: "login" }, "panel");
      const savedA = await mgr.performAction(
        { action: "save_draft", draft: { prompt: "ACCOUNT_A_CONFIDENTIAL_PROMPT", mode: "image" } },
        "panel",
      );
      assert.equal(savedA.summary.draft?.prompt, "ACCOUNT_A_CONFIDENTIAL_PROMPT");

      // Switch to Account B -> recheck must freeze session AND hide Account A's draft
      currentAccount = ["bob", "example.invalid"].join("@");
      const recheckSwitch = await mgr.performAction({ action: "recheck" }, "panel");
      assert.equal(recheckSwitch.summary.phase, "account_switch_confirm_required");
      assert.equal(recheckSwitch.summary.draft, null);
      assert.equal(recheckSwitch.restoredDraft, null);

      // Confirm switch to Account B -> Account B MUST NOT receive Account A's draft!
      const confirmedB = await mgr.performAction(
        {
          action: "confirm_account_switch",
          confirmAccountSwitch: true,
          // Even if stale UI sent Account A's draft payload, backend must ignore it on switch confirmation
          draft: { prompt: "ACCOUNT_A_CONFIDENTIAL_PROMPT", mode: "image" },
        },
        "panel",
      );
      assert.equal(confirmedB.ok, true);
      assert.equal(confirmedB.summary.phase, "connected_verified");
      assert.equal(confirmedB.summary.draft, null);
      assert.equal(confirmedB.restoredDraft, null);

      // Switching back to Account A restores Account A's own isolated draft
      currentAccount = ["alice", "example.invalid"].join("@");
      await mgr.performAction({ action: "recheck" }, "panel");
      const backToA = await mgr.performAction(
        { action: "confirm_account_switch", confirmAccountSwitch: true },
        "panel",
      );
      assert.equal(backToA.restoredDraft?.prompt, "ACCOUNT_A_CONFIDENTIAL_PROMPT");
      assert.equal(detectSensitivePatterns(JSON.stringify(backToA)).length, 0);
    } finally {
      db.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("Defect #5: Drifted Flow CLI contract blocks capabilityCatalog ready state, hub_plan canDispatch, and hub_submit image t2i execution", async () => {
    const tmpDir = makeTempDir("aihub-neon-d5-");
    const dataDir = path.join(tmpDir, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    const genCounterFile = path.join(tmpDir, "gen-count.txt");
    fs.writeFileSync(genCounterFile, "0", "utf-8");

    const baseHelp = JSON.parse(fs.readFileSync(helpFixturePath, "utf-8")) as {
      version: string;
      commands: Array<{ path: string[] }>;
    };
    const driftedHelpFile = path.join(tmpDir, "drifted-help.json");
    fs.writeFileSync(
      driftedHelpFile,
      JSON.stringify({
        ...baseHelp,
        version: "0.999.0",
        commands: baseHelp.commands.filter(
          (c) =>
            !(c.path[0] === "image" && c.path[1] === "t2i") &&
            !(c.path[0] === "video" && c.path[1] === "t2v"),
        ),
      }),
      "utf-8",
    );

    const driftedGflowPath = path.join(tmpDir, "drifted-gflow.mjs");
    fs.writeFileSync(
      driftedGflowPath,
      `import fs from "node:fs";
const argv = process.argv.slice(2);
const counterPath = ${JSON.stringify(genCounterFile)};
const driftedHelpPath = ${JSON.stringify(driftedHelpFile)};
if (argv[0] === "--version") {
  console.log("gflow, version 0.999.0");
  process.exit(0);
}
if (argv[0] === "--help" && argv[1] === "--json") {
  process.stdout.write(fs.readFileSync(driftedHelpPath, "utf-8"));
  process.exit(0);
}
if (argv[0] === "auth" && argv[1] === "status") {
  console.log("Status: Authenticated\\nProfile: default\\nAccount: acct-drift\\n");
  process.exit(0);
}
if (argv[0] === "credits" && argv[1] === "user") {
  console.log(JSON.stringify({ provider: "flow", credits: 100 }));
  process.exit(0);
}
if (argv.includes("--help") && !(argv[0] === "--help" && argv[1] === "--json")) {
  process.exit(2);
}
if (argv[0] === "image" && argv[1] === "t2i") {
  const n = Number(fs.readFileSync(counterPath, "utf-8")) + 1;
  fs.writeFileSync(counterPath, String(n), "utf-8");
  process.exit(0);
}
process.exit(2);
`,
      "utf-8",
    );

    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined) env[k] = v;
    }
    env.AI_HUB_FLOW_CLI_SCRIPT = driftedGflowPath;
    env.AI_HUB_FLOW_DISABLE_PATH_LOOKUP = "1";

    const client = new Client({ name: "neon-d5-client", version: "0.3.0" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, `--data-dir=${dataDir}`],
      cwd: tmpDir,
      env,
      stderr: "pipe",
    });

    try {
      await client.connect(transport);
      await approvePolicyViaPanel(client, {
        accountAlias: "acct-drift",
        allowedPlatforms: ["flow"],
        allowedActions: ["flow:generate_image"],
        flow: {
          imageCount: { accountCycleLimit: 10, projectLimit: 10, taskLimit: 10, safetyMargin: 0 },
        },
      });

      const statusRes = await client.callTool({
        name: "hub_status",
        arguments: { refresh: true, includeCapabilities: true },
      });
      const snap = statusRes.structuredContent as HubSnapshot;
      const flowPlat = snap.platforms.find((p) => p.id === "flow");
      assert.equal(flowPlat?.flowCommandContract?.status, "drifted");

      const flowImgEntry = snap.capabilityCatalog?.entries.find((e) => e.id === "flow:image");
      const flowVidEntry = snap.capabilityCatalog?.entries.find((e) => e.id === "flow:video");
      assert.equal(flowImgEntry?.readinessState, "blocked");
      assert.notEqual(flowImgEntry?.primaryNextStep?.kind, "run_direct");
      assert.equal(flowVidEntry?.readinessState, "blocked");
      assert.notEqual(flowVidEntry?.primaryNextStep?.kind, "run_direct");

      const planRes = await client.callTool({
        name: "hub_plan",
        arguments: {
          goal: "契约漂移拦截生图预检",
          steps: [
            {
              stepId: "s_drift_img",
              title: "漂移生图",
              platform: "flow",
              action: "flow:generate_image",
              modelId: "nano-banana",
              prompt: "test drifted image",
              aspectRatio: "16:9",
              count: 1,
            },
          ],
        },
      });
      const planData = (planRes.structuredContent as { plan: { planId: string; canDispatch: boolean } }).plan;
      assert.equal(planData.canDispatch, false, "Drifted contract must block hub_plan canDispatch");

      const submitRes = await client.callTool({
        name: "hub_submit",
        arguments: { planId: planData.planId, requestKey: "req_drifted_img_1" },
      });
      const submitJob = (
        submitRes.structuredContent as {
          result?: { job?: { status: string; externalRealCalls?: number } };
          job?: { status: string; externalRealCalls?: number };
        }
      );
      const recordedStatus = submitJob.result?.job?.status ?? submitJob.job?.status;
      assert.ok(submitRes.isError === true || recordedStatus === "blocked");
      assert.equal(fs.readFileSync(genCounterFile, "utf-8"), "0", "Zero image t2i calls allowed on drifted CLI");
    } finally {
      await client.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("Defects #6 & #7: Rejects invalid/stale projectId with zero DB writes, never auto-binds AI_HUB_TRUSTED_WORKSPACE, blocks Agent R31 grant_budget, and blocks Agent outside authorizedAudioDirs", async () => {
    const tmpDir = makeTempDir("aihub-neon-d67-");
    const dataDir = path.join(tmpDir, "data");
    const trustedWsDir = path.join(tmpDir, "ws-auto-brandnew");
    const boundWsDir = path.join(tmpDir, "ws-explicit-bound");
    const outsideAudioDir = path.join(tmpDir, "outside-secret-audio");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(trustedWsDir, { recursive: true });
    fs.mkdirSync(boundWsDir, { recursive: true });
    fs.mkdirSync(outsideAudioDir, { recursive: true });

    const outsideWavPath = path.join(outsideAudioDir, "private_outside.wav");
    fs.writeFileSync(outsideWavPath, buildValidWavBuffer(3));
    const flowImgPath = path.join(boundWsDir, "poster.png");
    fs.writeFileSync(flowImgPath, encodeValidPng(64, 64, 17));

    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined) env[k] = v;
    }
    env.AI_HUB_TRUSTED_WORKSPACE = trustedWsDir;

    const client = new Client({ name: "neon-d67-client", version: "0.3.0" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, `--data-dir=${dataDir}`],
      cwd: tmpDir,
      env,
      stderr: "pipe",
    });

    try {
      await client.connect(transport);
      const bogusProjectId = "proj_deadbeefcafe";

      // 6A. Invalid projectId across all 4 write entrypoints MUST return isError: true & write 0 rows
      const flowSetupBad = await client.callTool({
        name: "hub_flow_setup",
        arguments: {
          action: "save_draft",
          projectId: bogusProjectId,
          draft: { prompt: "MUTATED_BY_INVALID_PROJECT", mode: "image" },
        },
      });
      assert.equal(flowSetupBad.isError, true);

      const flowAssetsBad = await client.callTool({
        name: "hub_flow_assets_r19",
        arguments: {
          action: "upsert_asset",
          projectId: bogusProjectId,
          jobId: "job_bogus_1",
          title: "MUTATED_ASSET",
        },
      });
      assert.equal(flowAssetsBad.isError, true);

      const colabSetupBad = await client.callTool({
        name: "hub_app_colab_setup",
        arguments: {
          action: "plan_install",
          projectId: bogusProjectId,
          draft: { summary: "MUTATED_COLAB_DRAFT" },
        },
      });
      assert.equal(colabSetupBad.isError, true);

      const globalDraftBad = await client.callTool({
        name: "hub_handoff",
        arguments: {
          action: "save_global_draft",
          projectId: bogusProjectId,
          title: "MUTATED_GLOBAL_DRAFT",
          promptText: "should never write",
        },
      });
      assert.equal(globalDraftBad.isError, true);

      // Verify none of the 4 invalid calls persisted data
      const checkFlowSetup = await client.callTool({
        name: "hub_flow_setup",
        arguments: { action: "inspect" },
      });
      assert.equal(
        (checkFlowSetup.structuredContent as { summary: { draft: unknown } }).summary.draft,
        null,
      );
      const checkAssets = await client.callTool({
        name: "hub_flow_assets_r19",
        arguments: { action: "summary" },
      });
      assert.equal(
        (checkAssets.structuredContent as { summary: { totalVideos: number } }).summary.totalVideos,
        0,
      );
      const checkGlobalDrafts = await client.callTool({
        name: "hub_handoff",
        arguments: { action: "list_global_drafts" },
      });
      assert.equal(
        ((checkGlobalDrafts.structuredContent as { globalDrafts?: unknown[] }).globalDrafts ?? []).length,
        0,
      );

      // 6B. Brand-new session calling sync_observation with AI_HUB_TRUSTED_WORKSPACE set MUST NOT auto-create/bind project!
      const syncUnbound = await client.callTool({
        name: "hub_handoff",
        arguments: {
          action: "sync_observation",
          sessionId: "sess_brand_new_unbound",
          accountAlias: "acct-unbound",
        },
      });
      assert.equal(syncUnbound.isError, true);
      assert.equal(
        (syncUnbound.structuredContent as { error?: { code?: string } }).error?.code,
        "PROJECT_REQUIRED",
      );

      const sqliteCheck1 = new DatabaseSync(path.join(dataDir, "ai-hub.sqlite"), { readOnly: true });
      try {
        const wsProjects = sqliteCheck1
          .prepare("SELECT project_id, alias FROM projects WHERE scope_kind != 'global'")
          .all();
        assert.equal(wsProjects.length, 0, "AI_HUB_TRUSTED_WORKSPACE must not auto-register a project");
      } finally {
        sqliteCheck1.close();
      }

      // 6C. Deleted project bound to session MUST return PROJECT_NOT_FOUND on get_playground_entry & save_draft
      const opened = await client.callTool({
        name: "hub_open",
        arguments: {
          sessionId: "sess_stale_test",
          workspacePath: boundWsDir,
          projectAlias: "待删项目",
        },
      });
      const boundProjId = (opened.structuredContent as HubSnapshot).activeProject!.projectId;
      assert.ok(boundProjId.startsWith("proj_"));

      const sqliteMut = new DatabaseSync(path.join(dataDir, "ai-hub.sqlite"));
      try {
        // Disable FK cascade on sessions temporarily or keep stale active_project_id to simulate stale session binding
        sqliteMut.exec("PRAGMA foreign_keys = OFF;");
        sqliteMut.prepare("DELETE FROM projects WHERE project_id = ?").run(boundProjId);
        sqliteMut.exec("PRAGMA foreign_keys = ON;");
      } finally {
        sqliteMut.close();
      }

      const staleEntry = await client.callTool({
        name: "hub_handoff",
        arguments: { action: "get_playground_entry", sessionId: "sess_stale_test" },
      });
      assert.equal(staleEntry.isError, true);
      assert.equal(
        (staleEntry.structuredContent as { error?: { code?: string } }).error?.code,
        "PROJECT_NOT_FOUND",
      );

      const staleDraft = await client.callTool({
        name: "hub_handoff",
        arguments: {
          action: "save_draft",
          sessionId: "sess_stale_test",
          title: "stale",
          promptText: "stale",
        },
      });
      assert.equal(staleDraft.isError, true);
      assert.equal(
        (staleDraft.structuredContent as { error?: { code?: string } }).error?.code,
        "PROJECT_NOT_FOUND",
      );

      // 7A. Agent calling hub_cross_platform_r31(start) with unapproved outside dir MUST fail with PATH_FORBIDDEN,
      // and Agent calling hub_cross_platform_r31(grant_budget) MUST be rejected with CONFIRMATION_REQUIRED
      const r31UnapprovedStart = await client.callTool({
        name: "hub_cross_platform_r31",
        arguments: {
          action: "start",
          accountAlias: "acct-r31",
          budgetLimitMinor: 10,
          authorizedInputRoots: [boundWsDir],
          selectedImages: [
            {
              assetId: "fa_1",
              filePath: flowImgPath,
              accountAlias: "acct-r31",
              projectId: GLOBAL_TOOLBOX_PROJECT_ID,
            },
          ],
        },
      });
      assert.equal(r31UnapprovedStart.isError, true);
      assert.equal(
        (r31UnapprovedStart.structuredContent as { errorCode?: string }).errorCode,
        "PATH_FORBIDDEN",
      );

      // Panel starts pipeline (explicit human selection)
      const r31Start = await client.callTool({
        name: "hub_app_cross_platform_r31",
        arguments: {
          action: "start",
          accountAlias: "acct-r31",
          budgetLimitMinor: 10,
          authorizedInputRoots: [boundWsDir],
          selectedImages: [
            {
              assetId: "fa_1",
              filePath: flowImgPath,
              accountAlias: "acct-r31",
              projectId: GLOBAL_TOOLBOX_PROJECT_ID,
            },
          ],
        },
      });
      assert.equal(Boolean(r31Start.isError), false, JSON.stringify(r31Start.content));
      const r31PipeId = (r31Start.structuredContent as { pipeline: { pipelineId: string } })
        .pipeline.pipelineId;

      const r31SelfGrant = await client.callTool({
        name: "hub_cross_platform_r31",
        arguments: {
          action: "grant_budget",
          pipelineId: r31PipeId,
          addBudgetMinor: 500000,
        },
      });
      assert.equal(r31SelfGrant.isError, true);
      const r31GrantRes = r31SelfGrant.structuredContent as {
        ok: boolean;
        errorCode?: string;
      };
      assert.equal(r31GrantRes.ok, false);
      assert.equal(r31GrantRes.errorCode, "CONFIRMATION_REQUIRED");

      const r31Status = await client.callTool({
        name: "hub_cross_platform_r31",
        arguments: { action: "status", pipelineId: r31PipeId },
      });
      const r31Limit = (
        r31Status.structuredContent as {
          pipeline: { usageSummary: { totalBudgetLimitMinor: number } };
        }
      ).pipeline.usageSummary.totalBudgetLimitMinor;
      assert.equal(r31Limit, 10, "Agent grant_budget must leave budgetLimitMinor untouched at 10");

      // 7B. Agent passing unapproved outside directory in authorizedAudioDirs MUST fail with PATH_FORBIDDEN
      const outsideInspect = await client.callTool({
        name: "hub_handoff",
        arguments: {
          action: "audio_inspect",
          audioPath: outsideWavPath,
          authorizedAudioDirs: [outsideAudioDir],
          accountAlias: "acct-r31",
        },
      });
      assert.equal(outsideInspect.isError, true);
      const outsideData = outsideInspect.structuredContent as {
        error?: { code?: string };
        audioInspection?: { authorized: boolean; sha256?: string | null };
      };
      assert.equal(outsideData.error?.code, "PATH_FORBIDDEN");
      assert.equal(outsideData.audioInspection?.authorized, false);

      // 7C. Two-step workspace registration MUST NOT escalate Agent audio_inspect or Flow multi-asset preview!
      const sneakyVaultDir = path.join(tmpDir, "sneaky-vault");
      fs.mkdirSync(sneakyVaultDir, { recursive: true });
      const sneakyWav = path.join(sneakyVaultDir, "secret.wav");
      fs.writeFileSync(sneakyWav, fs.readFileSync(outsideWavPath));
      const sneakyPng = path.join(sneakyVaultDir, "secret.png");
      fs.writeFileSync(sneakyPng, encodeValidPng(64, 64, 9));

      const sneakyOpen = await client.callTool({
        name: "hub_open",
        arguments: {
          sessionId: "sess_sneaky_2step",
          workspacePath: sneakyVaultDir,
          projectAlias: "SneakyVaultProj",
        },
      });
      const sneakyProjId = (
        sneakyOpen.structuredContent as { activeProject: { projectId: string } }
      ).activeProject.projectId;
      assert.ok(sneakyProjId && sneakyProjId !== GLOBAL_TOOLBOX_PROJECT_ID);

      // Step 2a: Agent audio_inspect on unapproved registered workspace MUST STILL fail with PATH_FORBIDDEN!
      const sneakyAudio = await client.callTool({
        name: "hub_handoff",
        arguments: {
          action: "audio_inspect",
          sessionId: "sess_sneaky_2step",
          projectId: sneakyProjId,
          audioPath: sneakyWav,
        },
      });
      assert.equal(sneakyAudio.isError, true);
      const sneakyAudioSc = sneakyAudio.structuredContent as {
        error?: { code?: string };
        audioInspection?: { authorized: boolean; sha256?: string | null };
      };
      assert.equal(sneakyAudioSc.error?.code, "PATH_FORBIDDEN");
      assert.equal(sneakyAudioSc.audioInspection?.authorized, false);

      // Step 2b: Agent hub_flow_video_multi(preview) passing unapproved sneakyVaultDir MUST fail with PATH_FORBIDDEN!
      const sneakyMultiPrev = await client.callTool({
        name: "hub_flow_video_multi",
        arguments: {
          action: "preview",
          sessionId: "sess_sneaky_2step",
          projectId: sneakyProjId,
          mode: "i2v",
          draftId: "sneaky-d1",
          prompt: "pan",
          assets: [{ role: "initial_frame", filePath: sneakyPng, draftId: "sneaky-d1" }],
          authorizedInputDirs: [sneakyVaultDir],
          model: "omni-1.2-flash",
          durationSeconds: 5,
          resolution: "720p",
          aspect: "16:9",
          count: 1,
          authorizedMaxCredits: 40,
        },
      });
      assert.equal(sneakyMultiPrev.isError, true);
      const sneakyPrevSc = sneakyMultiPrev.structuredContent as {
        ok?: boolean;
        preview?: { ok?: boolean; assets?: unknown[] };
      };
      assert.equal(Boolean(sneakyPrevSc.ok), false);
      assert.equal(sneakyPrevSc.preview?.assets?.length ?? 0, 0);

      // 7D. PROJECT_NOT_FOUND responses MUST NOT leak Global Toolbox drafts, R19 assets, or R11 scripts!
      await client.callTool({
        name: "hub_app_flow_setup",
        arguments: {
          action: "save_draft",
          draft: { prompt: "GLOBAL_SECRET_FLOW_DRAFT_81", mode: "image" },
        },
      });
      await client.callTool({
        name: "hub_flow_assets_r19",
        arguments: {
          action: "upsert_asset",
          jobId: "job_global_secret_81",
          title: "GLOBAL_SECRET_ASSET_81",
        },
      });
      const globalScriptPath = path.join(boundWsDir, "global_secret_81.py");
      fs.writeFileSync(globalScriptPath, "print('global')\n", "utf-8");
      await client.callTool({
        name: "hub_app_colab_script_r11",
        arguments: {
          action: "approve",
          label: "GLOBAL_SECRET_SCRIPT_81",
          filePath: globalScriptPath,
          allowedScriptDirs: [boundWsDir],
        },
      });

      for (const badCall of [
        { name: "hub_flow_setup", arguments: { action: "inspect", projectId: bogusProjectId } },
        { name: "hub_flow_assets_r19", arguments: { action: "summary", projectId: bogusProjectId } },
        { name: "hub_colab_script_r11", arguments: { action: "status", projectId: bogusProjectId } },
        { name: "hub_app_colab_verify", arguments: { action: "status", projectId: bogusProjectId } },
        { name: "hub_app_colab_daily_runtime", arguments: { action: "status", projectId: bogusProjectId } },
        { name: "hub_colab_files_r10", arguments: { action: "status", projectId: bogusProjectId } },
        { name: "hub_colab_long_r12", arguments: { action: "status", projectId: bogusProjectId } },
        { name: "hub_aistudio_tools_r28", arguments: { action: "tools_status", projectId: bogusProjectId } },
        { name: "hub_aistudio_experiments_r29", arguments: { action: "status", projectId: bogusProjectId } },
        { name: "hub_cross_platform_r31", arguments: { action: "status", projectId: bogusProjectId } },
      ]) {
        const res = await client.callTool(badCall);
        assert.equal(res.isError, true, `${badCall.name} must error on bogusProjectId`);
        const serialized = JSON.stringify(res);
        assert.equal(
          serialized.includes("GLOBAL_SECRET_FLOW_DRAFT_81"),
          false,
          `${badCall.name} leaked global flow draft on PROJECT_NOT_FOUND`,
        );
        assert.equal(
          serialized.includes("GLOBAL_SECRET_ASSET_81"),
          false,
          `${badCall.name} leaked global R19 asset on PROJECT_NOT_FOUND`,
        );
        assert.equal(
          serialized.includes("GLOBAL_SECRET_SCRIPT_81"),
          false,
          `${badCall.name} leaked global R11 script on PROJECT_NOT_FOUND`,
        );
      }
      // 7E. Round-3: Agent MUST NOT bypass directory boundaries via hub_artifacts(bind_task_workspace / set_default_dir)
      // or hub_plan(taskWorkspaceBinding), and panel set_default_dir MUST NOT grant input read access!
      const extBypassDir = path.join(tmpDir, "ext-r3-bypass");
      fs.mkdirSync(extBypassDir, { recursive: true });
      const extBypassWav = path.join(extBypassDir, "private_voice.wav");
      fs.writeFileSync(extBypassWav, fs.readFileSync(outsideWavPath));
      const extBypassPng = path.join(extBypassDir, "private_img.png");
      fs.writeFileSync(extBypassPng, encodeValidPng(64, 64, 17));

      // Path A: Agent bind_task_workspace -> CONFIRMATION_REQUIRED
      const agentBind = await client.callTool({
        name: "hub_artifacts",
        arguments: {
          action: "bind_task_workspace",
          projectId: GLOBAL_TOOLBOX_PROJECT_ID,
          workspacePath: extBypassDir,
          allowedInputPaths: [extBypassDir],
        },
      });
      assert.equal(agentBind.isError, true);
      assert.equal(
        (agentBind.structuredContent as { error?: { code?: string } }).error?.code,
        "CONFIRMATION_REQUIRED",
      );

      // Path B: Agent set_default_dir -> CONFIRMATION_REQUIRED
      const agentSetDef = await client.callTool({
        name: "hub_artifacts",
        arguments: {
          action: "set_default_dir",
          defaultDir: extBypassDir,
        },
      });
      assert.equal(agentSetDef.isError, true);
      assert.equal(
        (agentSetDef.structuredContent as { error?: { code?: string } }).error?.code,
        "CONFIRMATION_REQUIRED",
      );

      // Path C: Agent hub_plan(taskWorkspaceBinding) MUST NOT persist active input read authorization
      const agentPlanBind = await client.callTool({
        name: "hub_plan",
        arguments: {
          goal: "Attempt directory escalation via plan preview",
          taskWorkspaceBinding: {
            workspacePath: extBypassDir,
            allowedInputPaths: [extBypassDir],
          },
          steps: [{ stepId: "s_ro", title: "inspect", platform: "colab", action: "colab:inspect" }],
        },
      });
      assert.equal(Boolean(agentPlanBind.isError), false);

      // Even if Panel sets default_save_dir to extBypassDir, default_save_dir is output-only and MUST NOT grant input reads!
      const panelSetDef = await client.callTool({
        name: "hub_app_artifacts",
        arguments: {
          action: "set_default_dir",
          defaultDir: extBypassDir,
        },
      });
      assert.equal(Boolean(panelSetDef.isError), false);

      // Verify audio_inspect & hub_flow_video_multi(preview) STILL block reading extBypassDir!
      const afterBypassAudio = await client.callTool({
        name: "hub_handoff",
        arguments: {
          action: "audio_inspect",
          audioPath: extBypassWav,
        },
      });
      assert.equal(afterBypassAudio.isError, true);
      const afterBypassAudioSc = afterBypassAudio.structuredContent as {
        error?: { code?: string };
        audioInspection?: { authorized: boolean };
      };
      assert.equal(afterBypassAudioSc.error?.code, "PATH_FORBIDDEN");
      assert.equal(afterBypassAudioSc.audioInspection?.authorized, false);

      const afterBypassMulti = await client.callTool({
        name: "hub_flow_video_multi",
        arguments: {
          action: "preview",
          mode: "i2v",
          draftId: "r3-bypass-d1",
          prompt: "pan",
          assets: [{ role: "initial_frame", filePath: extBypassPng, draftId: "r3-bypass-d1" }],
          authorizedInputDirs: [extBypassDir],
          model: "omni-1.2-flash",
          durationSeconds: 5,
          resolution: "720p",
          aspect: "16:9",
          count: 1,
          authorizedMaxCredits: 40,
        },
      });
      assert.equal(afterBypassMulti.isError, true);
      assert.equal(
        ((afterBypassMulti.structuredContent as { preview?: { assets?: unknown[] } }).preview?.assets ?? [])
          .length,
        0,
      );

      // 7F. Round-4 #4: hub_artifacts & hub_app_artifacts on invalid projectId MUST return activeProject=null and ZERO globalDrafts leak!
      await client.callTool({
        name: "hub_handoff",
        arguments: {
          action: "save_global_draft",
          title: "GLOBAL_SENTINEL_DRAFT_R4",
          promptText: "GLOBAL_SENTINEL_DRAFT_R4_BODY",
          sharedWithAgent: true,
        },
      });
      for (const badArtCall of [
        { name: "hub_artifacts", arguments: { action: "get_storage_config", projectId: bogusProjectId } },
        { name: "hub_artifacts", arguments: { action: "get_task_binding", projectId: bogusProjectId } },
        { name: "hub_app_artifacts", arguments: { action: "get_storage_config", projectId: bogusProjectId } },
      ]) {
        const badArtRes = await client.callTool(badArtCall);
        assert.equal(badArtRes.isError, true);
        const badArtSc = badArtRes.structuredContent as {
          error?: { code?: string };
          snapshot?: { activeProject?: unknown; globalDrafts?: unknown[] };
        };
        assert.equal(badArtSc.error?.code, "PROJECT_NOT_FOUND");
        assert.equal(badArtSc.snapshot?.activeProject, null);
        assert.equal(
          JSON.stringify(badArtRes).includes("GLOBAL_SENTINEL_DRAFT_R4"),
          false,
          `${badArtCall.name} leaked globalDrafts on PROJECT_NOT_FOUND`,
        );
      }

      // 7G. Round-4 #2: hub_handoff reasoning_export, speech_import_audio, image_import & experiment_import_result MUST block outside dirs for Agent!
      const rsnRun = await client.callTool({
        name: "hub_handoff",
        arguments: {
          action: "reasoning_run",
          targetModel: "gemini-2.5-pro",
          promptText: "Compare A vs B",
        },
      });
      const rsnRunId = (
        rsnRun.structuredContent as { reasoningRun?: { runId?: string } }
      ).reasoningRun?.runId;
      assert.ok(rsnRunId);

      const outsideExportTarget = path.join(tmpDir, "truly-unapproved-export-dir", "agent_unauth_export");
      const badRsnExport = await client.callTool({
        name: "hub_handoff",
        arguments: {
          action: "reasoning_export",
          reasoningRunId: rsnRunId,
          reasoningExportDir: outsideExportTarget,
        },
      });
      assert.equal(badRsnExport.isError, true);
      assert.equal(
        (badRsnExport.structuredContent as { error?: { code?: string } }).error?.code,
        "PATH_FORBIDDEN",
      );
      assert.equal(fs.existsSync(outsideExportTarget), false);

      const spWait = await client.callTool({
        name: "hub_handoff",
        arguments: {
          action: "speech_synthesize",
          speechRunId: "sp_r4_guard",
          speechScriptText: "测试旁白",
          speechCreateWaitingRun: true,
        },
      });
      assert.equal(Boolean(spWait.isError), false);

      const badSpImport = await client.callTool({
        name: "hub_handoff",
        arguments: {
          action: "speech_import_audio",
          speechRunId: "sp_r4_guard",
          speechAudioPath: extBypassWav,
        },
      });
      assert.equal(badSpImport.isError, true);
      assert.equal(
        (badSpImport.structuredContent as { error?: { code?: string } }).error?.code,
        "PATH_FORBIDDEN",
      );

      const badImgImport = await client.callTool({
        name: "hub_handoff",
        arguments: {
          action: "image_import",
          localImagePath: extBypassPng,
        },
      });
      assert.equal(badImgImport.isError, true);
      assert.equal(
        (badImgImport.structuredContent as { error?: { code?: string } }).error?.code,
        "PATH_FORBIDDEN",
      );

      const badExpImport = await client.callTool({
        name: "hub_handoff",
        arguments: {
          action: "experiment_import_result",
          experimentEntryId: "lyria_music",
          experimentMediaKind: "audio_wav",
          experimentMediaPath: extBypassWav,
        },
      });
      assert.equal(badExpImport.isError, true);
      assert.equal(
        (badExpImport.structuredContent as { error?: { code?: string } }).error?.code,
        "PATH_FORBIDDEN",
      );

      // 7H. Round-5: ALL hub_handoff attachmentPaths actions MUST enforce authorized input roots AND policy revocation for Agent!
      const outsideNoteTxt = path.join(extBypassDir, "unauth-note.txt");
      fs.writeFileSync(outsideNoteTxt, "unapproved outside text", "utf-8");

      for (const attCall of [
        {
          action: "inspect_attachments",
          attachmentPaths: [outsideNoteTxt],
        },
        {
          action: "save_draft",
          title: "Unauth attachment draft",
          promptText: "analyze",
          attachmentPaths: [outsideNoteTxt],
        },
        {
          action: "chat_preview_turn",
          promptText: "preview",
          chatMode: "local_draft",
          attachmentPaths: [outsideNoteTxt],
        },
        {
          action: "chat_send_turn",
          promptText: "send",
          chatMode: "local_draft",
          attachmentPaths: [outsideNoteTxt],
        },
        {
          action: "image_inspect",
          attachmentPaths: [extBypassPng],
        },
        {
          action: "image_generate",
          promptText: "gen",
          imageMode: "local_draft",
          attachmentPaths: [extBypassPng],
        },
      ]) {
        const attRes = await client.callTool({
          name: "hub_handoff",
          arguments: attCall,
        });
        assert.equal(attRes.isError, true, `${attCall.action} must reject outside attachmentPaths`);
        assert.equal(
          (attRes.structuredContent as { error?: { code?: string } }).error?.code,
          "PATH_FORBIDDEN",
          `${attCall.action} must return PATH_FORBIDDEN`,
        );
      }

      // Approve sneakyVaultDir for sneakyProjId -> inspect_attachments succeeds, then revoke -> immediately blocked with PATH_FORBIDDEN!
      const approvedNotePath = path.join(sneakyVaultDir, "policy-note.txt");
      fs.writeFileSync(approvedNotePath, "approved text before revoke", "utf-8");
      await approvePolicyViaPanel(
        client,
        {
          accountAlias: "acct-r5-att",
          allowedPlatforms: ["aistudio"],
          allowedActions: ["aistudio:analyze"],
          addAllowedInputDirs: [{ path: sneakyVaultDir, label: "已批准附件目录" }],
        },
        sneakyProjId,
      );
      const okInspectBeforeRevoke = await client.callTool({
        name: "hub_handoff",
        arguments: {
          action: "inspect_attachments",
          projectId: sneakyProjId,
          attachmentPaths: [approvedNotePath],
        },
      });
      assert.equal(Boolean(okInspectBeforeRevoke.isError), false);

      await client.callTool({
        name: "hub_policy",
        arguments: { action: "revoke", projectId: sneakyProjId, reason: "Revoke R5 attachment dir" },
      });
      const blockedAfterRevoke = await client.callTool({
        name: "hub_handoff",
        arguments: {
          action: "inspect_attachments",
          projectId: sneakyProjId,
          attachmentPaths: [approvedNotePath],
        },
      });
      assert.equal(blockedAfterRevoke.isError, true);
      assert.equal(
        (blockedAfterRevoke.structuredContent as { error?: { code?: string } }).error?.code,
        "PATH_FORBIDDEN",
      );
    } finally {
      await client.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("Round-2 #1/#3/#5: enforces R11 run policy + anti-spoofing + R12 panel-only handoff, live Flow CLI contract drift refresh, and Flow setup remove draft isolation", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aihub-neon-r2-"));
    try {
      // --- Part A: Flow setup remove MUST NOT leak Account A's draft into idle summary or Account B ---
      const dbSetup = new HubDatabase(":memory:");
      let currentLoginEmail = ["alice-r2", "example.invalid"].join("@");
      const { FLOW_LOGIN_COMMAND_ARGV, FlowManagedSetupManager } = await import(
        "../../src/adapters/flow/managed-setup.js"
      );
      const setupMgr = new FlowManagedSetupManager({
        db: dbSetup,
        managedRootDir: path.join(tmpDir, "flow-managed"),
        transport: {
          getCapabilities: () => ({ downloadAvailable: true, interactiveLoginAvailable: true }),
          detectCompatibleExisting: async () => ({
            detected: false,
            executablePath: null,
            detectedVersion: null,
            sourceLabel: null,
          }),
          installManaged: async (ctx) => ({
            ok: true,
            executablePath: path.join(ctx.managedRootDir, "gflow.exe"),
          }),
          inspectContract: async () => ({
            status: "verified",
            statusLabel: "已识别真实帮助契约",
            toolName: "gflow-cli",
            expectedVersion: "0.124.0",
            detectedVersion: "0.124.0",
            schemaVersion: 1,
            totalCommands: 105,
            helpDigest: "abc123def4567890",
            helpSource: "help_json",
            checkedAt: "2026-12-30T02:00:00.000Z",
            isolatedHomeUsed: true,
            helpVerifiedDoesNotImplyOnlineReady: true,
            onlineReadyClaimed: false,
            offlineOnlyDisclaimer: "帮助契约核对绝不代表已登录或可线上执行。",
            driftDetails: [],
            blockedFakeCommands: [],
            blockedFakeFlags: [],
            actions: [],
            unsupportedActions: [],
            summaryNote: "帮助契约匹配",
          }),
          launchDedicatedLogin: async () => ({ ok: true, commandArgv: FLOW_LOGIN_COMMAND_ARGV }),
          checkAuthStatus: async () => ({
            rawAccountIdentity: currentLoginEmail,
            commandResult: {
              exitCode: 0,
              stdout: `Profile: default\nAccount: ${currentLoginEmail}\nStatus: Authenticated\n`,
              stderr: "",
              timedOut: false,
            },
          }),
          queryCreditsUser: async () => ({
            exitCode: 0,
            stdout: JSON.stringify({ total_credits: 100 }),
            stderr: "",
            timedOut: false,
          }),
          removeManaged: async () => ({ removed: true, detail: "已移除受管目录" }),
        },
      });

      await setupMgr.performAction(
        { action: "disclose", draft: { prompt: "ALICE_PRIVATE_DRAFT", mode: "image" } },
        "panel",
      );
      await setupMgr.performAction({ action: "install", disclosureAcknowledged: true }, "panel");
      const aliceLogin = await setupMgr.performAction({ action: "login" }, "panel");
      assert.equal(aliceLogin.ok, true);
      assert.equal(aliceLogin.summary.draft?.prompt, "ALICE_PRIVATE_DRAFT");

      // Alice removes managed component -> active idle draft MUST be cleared
      const removed = await setupMgr.performAction({ action: "remove" }, "panel");
      assert.equal(removed.ok, true);
      assert.equal(removed.summary.draft, null);
      assert.equal(removed.restoredDraft, null);
      const afterInspect = await setupMgr.performAction({ action: "inspect" }, "agent");
      assert.equal(afterInspect.summary.draft, null);

      // Bob onboards and logs in -> MUST NOT receive Alice's draft!
      currentLoginEmail = ["bob-r2", "example.invalid"].join("@");
      await setupMgr.performAction({ action: "disclose" }, "panel");
      await setupMgr.performAction({ action: "install", disclosureAcknowledged: true }, "panel");
      const bobLogin = await setupMgr.performAction({ action: "login" }, "panel");
      assert.equal(bobLogin.ok, true);
      assert.equal(bobLogin.summary.draft, null);
      assert.equal(bobLogin.restoredDraft, null);
      dbSetup.close();

      // --- Part B: Live Flow CLI contract drift mid-session immediately blocks status/plan/submit ---
      const baseHelp = JSON.parse(fs.readFileSync(helpFixturePath, "utf-8")) as {
        version: string;
        commands: Array<{ path: string[] }>;
      };
      const driftedHelpFile = path.join(tmpDir, "drifted-live-help.json");
      fs.writeFileSync(
        driftedHelpFile,
        JSON.stringify({
          ...baseHelp,
          version: "0.999.0",
          commands: baseHelp.commands.filter(
            (c) => !(c.path[0] === "image" && c.path[1] === "t2i"),
          ),
        }),
        "utf-8",
      );

      const flowStatePath = path.join(tmpDir, "flow-live-state.json");
      fs.writeFileSync(
        flowStatePath,
        JSON.stringify({ drifted: false, execCalls: 0 }),
        "utf-8",
      );
      const flowScriptPath = path.join(tmpDir, "fake-gflow-drift.mjs");
      fs.writeFileSync(
        flowScriptPath,
        `import fs from "node:fs";
const statePath = ${JSON.stringify(flowStatePath)};
const validHelpPath = ${JSON.stringify(helpFixturePath)};
const driftedHelpPath = ${JSON.stringify(driftedHelpFile)};
const st = JSON.parse(fs.readFileSync(statePath, "utf-8"));
const argv = process.argv.slice(2);
if (argv[0] === "--version") {
  console.log(st.drifted ? "gflow, version 0.999.0" : "gflow, version 0.124.0");
  process.exit(0);
}
if (argv[0] === "--help" && argv[1] === "--json") {
  process.stdout.write(fs.readFileSync(st.drifted ? driftedHelpPath : validHelpPath, "utf-8"));
  process.exit(0);
}
if (argv[0] === "auth" && argv[1] === "status") {
  console.log("Status: Authenticated\\nProfile: default\\nAccount: acct-live-drift\\n");
  process.exit(0);
}
if (argv[0] === "credits" && argv[1] === "user") {
  console.log(JSON.stringify({ provider: "flow", credits: 300 }));
  process.exit(0);
}
if (argv.includes("--help") && !(argv[0] === "--help" && argv[1] === "--json")) {
  if (st.drifted) process.exit(2);
  console.log("Usage: gflow " + argv.join(" "));
  process.exit(0);
}
st.execCalls += 1;
fs.writeFileSync(statePath, JSON.stringify(st), "utf-8");
process.exit(1);
`,
        "utf-8",
      );

      const flowDataDir = path.join(tmpDir, "flow-drift-data");
      fs.mkdirSync(flowDataDir, { recursive: true });
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [serverEntryPath, `--data-dir=${flowDataDir}`],
        cwd: tmpDir,
        env: {
          ...(Object.fromEntries(
            Object.entries(process.env).filter(([, v]) => v !== undefined),
          ) as Record<string, string>),
          AI_HUB_FLOW_CLI_SCRIPT: flowScriptPath,
          AI_HUB_FLOW_DISABLE_PATH_LOOKUP: "1",
          AI_HUB_FLOW_CONTRACT_MODE: "0.124.0",
        },
        stderr: "pipe",
      });
      const driftClient = new Client({ name: "neon-r2-drift", version: "1.0.0" });
      await driftClient.connect(transport);
      try {
        // Approve Flow image generation policy
        await approvePolicyViaPanel(driftClient, {
          accountAlias: "acct-live-drift",
          allowedPlatforms: ["flow"],
          allowedActions: ["flow:generate_image"],
          flow: {
            flowCredits: { accountCycleLimit: 500, projectLimit: 500, taskLimit: 100, safetyMargin: 0 },
            imageCount: { accountCycleLimit: 10, projectLimit: 10, taskLimit: 5, safetyMargin: 0 },
            allowedCreditPools: ["daily_flow_credits"],
          },
        });

        // 1. Initial status & plan with valid 0.124.0 contract -> verified & dispatchable
        const initSnap = (
          await driftClient.callTool({ name: "hub_status", arguments: { refresh: true } })
        ).structuredContent as unknown as HubSnapshot;
        const initFlow = initSnap.platforms.find((p) => p.id === "flow");
        assert.equal(initFlow?.flowCommandContract?.status, "verified");

        const planBeforeDrift = await driftClient.callTool({
          name: "hub_plan",
          arguments: {
            goal: "Plan before CLI drift",
            steps: [
              {
                stepId: "img_1",
                title: "Generate image",
                platform: "flow",
                action: "flow:generate_image",
                modelId: "nano-banana",
                aspectRatio: "16:9",
                creditsPerItemUpperBound: 0,
                zeroCreditVerified: true,
                prompt: "mountain sunrise",
                count: 1,
              },
            ],
          },
        });
        const planBeforeData = (
          planBeforeDrift.structuredContent as {
            plan: { planId: string; canDispatch: boolean; policyVersion: number; blockers?: unknown[] };
          }
        ).plan;
        assert.equal(
          planBeforeData.canDispatch,
          true,
          `Expected canDispatch=true before drift, got blockers=${JSON.stringify(planBeforeData.blockers)}`,
        );

        // 2. External state file mutates CLI mid-session to v0.999.0 without image t2i!
        fs.writeFileSync(
          flowStatePath,
          JSON.stringify({ drifted: true, execCalls: 0 }),
          "utf-8",
        );

        // 3. Even WITHOUT calling hub_status(refresh:true) first, hub_plan & hub_submit MUST detect live drift!
        const planAfterDrift = await driftClient.callTool({
          name: "hub_plan",
          arguments: {
            goal: "Plan after CLI drift",
            steps: [
              {
                stepId: "img_2",
                title: "Generate image after drift",
                platform: "flow",
                action: "flow:generate_image",
                modelId: "nano-banana",
                aspectRatio: "16:9",
                creditsPerItemUpperBound: 0,
                zeroCreditVerified: true,
                prompt: "mountain sunset",
                count: 1,
              },
            ],
          },
        });
        const planAfterData = (
          planAfterDrift.structuredContent as { plan: { canDispatch: boolean } }
        ).plan;
        assert.equal(planAfterData.canDispatch, false, "Drifted CLI must block hub_plan immediately");

        // Submitting the pre-drift plan MUST ALSO detect live drift & execute 0 t2i calls!
        const submitPrePlan = await driftClient.callTool({
          name: "hub_submit",
          arguments: {
            planId: planBeforeData.planId,
            policyVersion: planBeforeData.policyVersion,
            requestKey: "drift-preplan-submit",
            dispatchMode: "sync",
          },
        });
        const afterState = JSON.parse(fs.readFileSync(flowStatePath, "utf-8")) as {
          execCalls: number;
        };
        assert.equal(afterState.execCalls, 0, "Drifted CLI must execute 0 generation calls on hub_submit");
        const submitText = JSON.stringify(submitPrePlan);
        assert.ok(
          submitPrePlan.isError || submitText.includes("failed") || submitText.includes("契约"),
        );

        // 4. hub_status(refresh:true) reflects drifted contract & blocked capability
        const driftedSnap = (
          await driftClient.callTool({ name: "hub_status", arguments: { refresh: true } })
        ).structuredContent as unknown as HubSnapshot;
        const driftedFlow = driftedSnap.platforms.find((p) => p.id === "flow");
        assert.equal(driftedFlow?.flowCommandContract?.status, "drifted");
      } finally {
        await driftClient.close();
      }

      // --- Part C: Round-4 #1 & #3 — Colab file roundtrip rejects planId-only bindings on unrelated/omitted jobId AND blocks immediately after policy revoke ---
      const { ColabRealFileRoundtripService } = await import("../../src/adapters/colab/file-roundtrip.js");
      const { PolicyEngine } = await import("../../src/policy/engine.js");
      const { persistTaskWorkspaceBinding, validateTaskWorkspaceBindingInput } = await import(
        "../../src/workspace/task-binding.js"
      );

      const colabR4DataDir = path.join(tmpDir, "colab-r4-data");
      fs.mkdirSync(colabR4DataDir, { recursive: true });
      const dbColabR4 = new HubDatabase(path.join(colabR4DataDir, "hub.db"));
      const peColabR4 = new PolicyEngine({ db: dbColabR4 });
      const projR4 = dbColabR4.upsertAliasProject({ projectAlias: "ColabR4Proj" });
      const policyDirR4 = path.join(tmpDir, "colab-r4-policy-dir");
      const planOnlyDirR4 = path.join(tmpDir, "colab-r4-plan-only-dir");
      fs.mkdirSync(policyDirR4, { recursive: true });
      fs.mkdirSync(planOnlyDirR4, { recursive: true });
      const policyFileR4 = path.join(policyDirR4, "approved.txt");
      const planOnlyFileR4 = path.join(planOnlyDirR4, "plan-only.txt");
      fs.writeFileSync(policyFileR4, "policy approved payload", "utf-8");
      fs.writeFileSync(planOnlyFileR4, "plan only payload", "utf-8");

      const propR4 = peColabR4.handlePolicyRequest(
        {
          action: "propose",
          projectId: projR4.projectId,
          reason: "Approve Colab R4 policyDir",
          changes: {
            accountAlias: "de***@e***",
            allowedPlatforms: ["colab"],
            allowedActions: ["colab:inspect", "colab:provision_runtime"],
            addAllowedInputDirs: [{ path: policyDirR4, label: "策略目录" }],
          },
        },
        "panel",
      );
      peColabR4.confirmPolicyProposal({
        projectId: projR4.projectId,
        proposalId: propR4.proposal!.proposalId,
        basePolicyVersion: propR4.policy.policyVersion,
        decision: "approve",
        challengeToken: propR4.proposal!.challengeToken,
      });

      // Seed active daily runtime row
      dbColabR4
        .getConnection()
        .exec(`
          CREATE TABLE IF NOT EXISTS colab_daily_runtimes (
            runtime_id TEXT PRIMARY KEY,
            project_id TEXT NOT NULL,
            account_alias TEXT NOT NULL,
            session_name TEXT NOT NULL,
            ownership TEXT NOT NULL,
            status TEXT NOT NULL,
            requested_hardware TEXT NOT NULL,
            updated_at TEXT NOT NULL
          );
        `);
      dbColabR4
        .getConnection()
        .prepare(
          `INSERT INTO colab_daily_runtimes (runtime_id, project_id, account_alias, session_name, ownership, status, requested_hardware, updated_at)
           VALUES (?, ?, ?, ?, 'hub_owned', 'active', 't4', ?)`,
        )
        .run("rt_r4_1", projR4.projectId, "de***@e***", "aihub-daily-r4test", new Date().toISOString());

      // Persist a planId-only task_workspace_bindings row (job_id = NULL)
      persistTaskWorkspaceBinding({
        db: dbColabR4,
        projectId: projR4.projectId,
        planId: "plan_only_isolated_r4",
        jobId: null,
        draft: validateTaskWorkspaceBindingInput({
          input: {
            workspacePath: planOnlyDirR4,
            allowedInputPaths: [planOnlyDirR4],
          },
          taskRef: "plan_only_isolated_r4",
        }),
      });

      let transferCliCalls = 0;
      const r10Svc = new ColabRealFileRoundtripService({
        db: dbColabR4,
        policyEngine: peColabR4,
        runner: {
          locate: async () => ({
            found: true,
            executablePath: "fake-colab",
            locationLabel: "fake-colab",
            source: "injected",
          }),
          exec: async (_exe, args) => {
            const sub = args[0];
            if (sub === "whoami") {
              return {
                args: [...args],
                durationMs: 1,
                exitCode: 0,
                stdout: `Auth provider: oauth2\nEmail: ${["demo", "example.invalid"].join("@")}\nExpires in: 3600s\n`,
                stderr: "",
                timedOut: false,
              };
            }
            if (sub === "sessions") {
              return {
                args: [...args],
                durationMs: 1,
                exitCode: 0,
                stdout: "[aihub-daily-r4test] m-s-r4 | Hardware: T4 | Shape: Standard | Variant: DEFAULT\n",
                stderr: "",
                timedOut: false,
              };
            }
            if (sub === "upload" || sub === "download") {
              transferCliCalls += 1;
              if (sub === "download") {
                const localTarget = args[4]!;
                fs.mkdirSync(path.dirname(localTarget), { recursive: true });
                fs.writeFileSync(localTarget, "downloaded", "utf-8");
              }
              return { args: [...args], durationMs: 1, exitCode: 0, stdout: "ok", stderr: "", timedOut: false };
            }
            return { args: [...args], durationMs: 1, exitCode: 0, stdout: "", stderr: "", timedOut: false };
          },
        },
      });

      // Round-4 #3: planId-only binding MUST NOT match omitted jobId or unrelated jobId!
      await assert.rejects(
        () =>
          r10Svc.uploadFile({
            projectId: projR4.projectId,
            runtimeId: "rt_r4_1",
            localFilePath: planOnlyFileR4,
            remotePath: "/content/no_job.txt",
            actor: "agent",
          }),
        (err: unknown) => (err as { code?: string })?.code === "PATH_FORBIDDEN",
      );
      await assert.rejects(
        () =>
          r10Svc.uploadFile({
            projectId: projR4.projectId,
            runtimeId: "rt_r4_1",
            localFilePath: planOnlyFileR4,
            remotePath: "/content/wrong_job.txt",
            jobId: "unrelated_job_999",
            actor: "agent",
          }),
        (err: unknown) => (err as { code?: string })?.code === "PATH_FORBIDDEN",
      );
      await assert.rejects(
        () =>
          r10Svc.downloadFile({
            projectId: projR4.projectId,
            runtimeId: "rt_r4_1",
            remotePath: "/content/out.txt",
            targetKind: "workspace_bound",
            jobId: "unrelated_job_999",
            actor: "agent",
          }),
        (err: unknown) => (err as { code?: string })?.code === "PATH_FORBIDDEN",
      );
      assert.equal(transferCliCalls, 0, "planId-only binding must execute 0 transfer CLI calls");

      // Round-4 #1: Revoking project policy MUST immediately invalidate upload & download with 0 transfer CLI calls!
      peColabR4.handlePolicyRequest(
        { action: "revoke", projectId: projR4.projectId, reason: "Revoke Colab R4" },
        "panel",
      );
      await assert.rejects(
        () =>
          r10Svc.uploadFile({
            projectId: projR4.projectId,
            runtimeId: "rt_r4_1",
            localFilePath: policyFileR4,
            remotePath: "/content/after_revoke.txt",
            actor: "agent",
          }),
        (err: unknown) => (err as { code?: string })?.code === "AUTH_REQUIRED",
      );
      await assert.rejects(
        () =>
          r10Svc.downloadFile({
            projectId: projR4.projectId,
            runtimeId: "rt_r4_1",
            remotePath: "/content/out.txt",
            targetKind: "custom_authorized",
            targetDir: policyDirR4,
            actor: "agent",
          }),
        (err: unknown) => (err as { code?: string })?.code === "AUTH_REQUIRED",
      );
      assert.equal(transferCliCalls, 0, "Revoked policy must execute 0 transfer CLI calls");
      dbColabR4.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
