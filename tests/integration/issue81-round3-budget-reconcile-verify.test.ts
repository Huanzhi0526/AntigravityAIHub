import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  AdapterRegistry,
  ColabStartEligibilityEvaluator,
  ColabSupervisedVerifyService,
  FlowReadOnlyAdapter,
  computeFlowVideoEditSpecFingerprint,
  createAiStudioAdapter,
  createColabAdapter,
  encodeValidMp4,
  encodeValidPng,
  type ColabCliExecOptions,
  type ColabCliExecResult,
  type ColabCliLocateResult,
  type ColabCliRunner,
} from "../../src/adapters/index.js";
import {
  evaluateFlowCommandContract,
  parseGflowHelpJson,
} from "../../src/adapters/flow/index.js";
import { DirectBudgetCoordinator, PolicyEngine } from "../../src/policy/index.js";
import { createHubMcpServer } from "../../src/server/mcp-server.js";
import { HubService } from "../../src/server/snapshot.js";
import { HUB_ERROR_CODES, detectSensitivePatterns } from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const serverEntryPath = path.join(repoRoot, "build", "plugin", "bin", "ai-hub-server.mjs");
const helpFixtureRaw = fs.readFileSync(
  path.join(repoRoot, "tests", "fixtures", "gflow-0.124.0-help-sample.json"),
  "utf-8",
);

const NOT_INSTALLED_COLAB_RUNNER: ColabCliRunner = {
  async locate() {
    return {
      found: false,
      locationLabel: "未检测到本机 colab 可执行文件",
      checkedHints: ["PATH"],
    };
  },
  async exec() {
    throw new Error("Should not execute Colab CLI");
  },
};

function approveFlowVideoPolicy(
  db: HubDatabase,
  projectId: string,
  opts: {
    accountAlias?: string;
    authDir?: string;
    accountCycleLimit?: number;
    projectLimit?: number;
    taskLimit?: number;
    safetyMargin?: number;
  } = {},
): void {
  const policy = new PolicyEngine({ db });
  const prop = policy.handlePolicyRequest(
    {
      action: "propose",
      projectId,
      reason: "Issue #81 Round-3 isolated verification policy",
      changes: {
        accountAlias: opts.accountAlias ?? "default",
        allowedPlatforms: ["flow"],
        allowedActions: ["flow:generate_video"],
        ...(opts.authDir
          ? { addAllowedInputDirs: [{ path: opts.authDir, label: "input" }] }
          : {}),
        flow: {
          flowCredits: {
            accountCycleLimit: opts.accountCycleLimit ?? 500,
            projectLimit: opts.projectLimit ?? 500,
            taskLimit: opts.taskLimit ?? 100,
            safetyMargin: opts.safetyMargin ?? 0,
          },
          videoCount: {
            accountCycleLimit: 20,
            projectLimit: 20,
            taskLimit: 10,
          },
          allowedCreditPools: ["daily_flow_credits"],
        },
      },
    },
    "panel",
  );
  assert.ok(prop.proposal, `Failed to propose policy: ${JSON.stringify(prop)}`);
  policy.confirmPolicyProposal({
    projectId,
    proposalId: prop.proposal.proposalId,
    decision: "approve",
    basePolicyVersion: prop.policy.policyVersion,
    challengeToken: prop.proposal.challengeToken,
  });
}

function createMockFlowAdapter(getCredits: () => number): FlowReadOnlyAdapter {
  const parsed = parseGflowHelpJson(helpFixtureRaw)!;
  return new FlowReadOnlyAdapter({
    allowPathFallback: false,
    locator: {
      locate: () => ({
        found: true,
        disabled: false,
        executablePath: "gflow-mock",
        source: "option_bin",
        locationLabel: "隔离测试 mock",
      }),
    },
    executor: {
      async run(req) {
        if (req.action === "version") {
          return { exitCode: 0, stdout: "gflow, version 0.124.0\n", stderr: "", timedOut: false };
        }
        if (req.action === "auth_status") {
          return {
            exitCode: 0,
            stdout: "Status: authenticated\nProfile: default\n",
            stderr: "",
            timedOut: false,
          };
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            provider: "flow",
            credits: getCredits(),
            profile: "default",
          }),
          stderr: "",
          timedOut: false,
        };
      },
    },
    contractInspector: {
      async inspect() {
        return evaluateFlowCommandContract(parsed, {
          checkedAt: "2026-12-30T10:00:00.000Z",
          isolatedHomeUsed: true,
        });
      },
    },
  });
}

interface FakeColabSession {
  sessionName: string;
  endpoint: string;
  hardware: string;
}

class Round3FakeColabRunner implements ColabCliRunner {
  calls: string[][] = [];
  sessions: FakeColabSession[] = [];
  version = "0.8.1";
  emailLocal = "demo.user";
  executablePath = "C:\\fake-bin\\colab.exe";
  source: "injected" | "path" | "user_local" = "path";
  failStopLeaveAlive = false;

  async locate(): Promise<ColabCliLocateResult> {
    return {
      found: true,
      executablePath: this.executablePath,
      locationLabel: "受控模拟 CLI",
      source: this.source,
    };
  }

  async exec(
    _executablePath: string,
    args: readonly string[],
    _options: ColabCliExecOptions,
  ): Promise<ColabCliExecResult> {
    this.calls.push([...args]);
    const sub = (args[0] ?? "").toLowerCase();

    if (sub === "version") {
      return {
        args,
        exitCode: 0,
        stdout: `Version: ${this.version}\n`,
        stderr: "",
        timedOut: false,
        durationMs: 5,
      };
    }

    if (sub === "whoami") {
      const email = [this.emailLocal, "example.invalid"].join("@");
      return {
        args,
        exitCode: 0,
        stdout: [
          "Auth provider: oauth2",
          `Email: ${email}`,
          "Expires in: 3600s",
          "Scopes:",
          "- https://www.googleapis.com/auth/colaboratory",
          "- https://www.googleapis.com/auth/userinfo.email",
        ].join("\n"),
        stderr: "",
        timedOut: false,
        durationMs: 5,
      };
    }

    if (sub === "usage") {
      return {
        args,
        exitCode: 0,
        stdout: [
          "Current balance: 42.50 compute units",
          `Usage rate: ${this.sessions.length > 0 ? "1.96" : "0.00"}/hr`,
          `Active assignments: ${this.sessions.length}`,
        ].join("\n"),
        stderr: "",
        timedOut: false,
        durationMs: 5,
      };
    }

    if (sub === "sessions") {
      if (this.sessions.length === 0) {
        return {
          args,
          exitCode: 0,
          stdout: "[colab] No active sessions found on server.\n",
          stderr: "",
          timedOut: false,
          durationMs: 5,
        };
      }
      return {
        args,
        exitCode: 0,
        stdout:
          this.sessions
            .map(
              (s) =>
                `[${s.sessionName}] ${s.endpoint} | Hardware: ${s.hardware} | Shape: Standard | Variant: GPU`,
            )
            .join("\n") + "\n",
        stderr: "",
        timedOut: false,
        durationMs: 5,
      };
    }

    if (sub === "new") {
      const sessionName = args[2] ?? "aihub-verify-unknown";
      const gpuIdx = args.indexOf("--gpu");
      const hw = gpuIdx >= 0 ? (args[gpuIdx + 1] ?? "T4") : "CPU";
      this.sessions.push({
        sessionName,
        endpoint: `m-s-ver-${sessionName.slice(-6)}`,
        hardware: hw,
      });
      return {
        args,
        exitCode: 0,
        stdout: `[colab] Session '${sessionName}' READY.\n`,
        stderr: "",
        timedOut: false,
        durationMs: 5,
      };
    }

    if (sub === "stop") {
      const sessionName = args[2] ?? "";
      if (!this.failStopLeaveAlive) {
        this.sessions = this.sessions.filter((s) => s.sessionName !== sessionName);
      }
      return {
        args,
        exitCode: this.failStopLeaveAlive ? 1 : 0,
        stdout: this.failStopLeaveAlive ? "" : `[colab] Terminated '${sessionName}'.\n`,
        stderr: this.failStopLeaveAlive ? "stop timed out" : "",
        timedOut: this.failStopLeaveAlive,
        durationMs: 5,
      };
    }

    return {
      args,
      exitCode: 2,
      stdout: "",
      stderr: "unsupported",
      timedOut: false,
      durationMs: 1,
    };
  }
}

describe("Issue #81 Round-3 Independent Review Regressions (Findings 1, 2, 3)", () => {
  it("Finding 1A: enforces platform balance across two concurrent packaged server processes (7-row matrix + stateful non-double-deduct)", async () => {
    const sampleMp4B64 = encodeValidMp4({
      durationSeconds: 5,
      width: 1280,
      height: 720,
      seed: 11,
    }).toString("base64");
    const sourcePng = encodeValidPng(128, 96, 13);
    const sourceSha = createHash("sha256").update(sourcePng).digest("hex");

    const scenarios = [
      { name: "project", credits: 120, accountCap: 500, projectCap: 40, replay: false, expected: 1 },
      { name: "account", credits: 120, accountCap: 40, projectCap: 500, replay: false, expected: 1 },
      { name: "replay", credits: 120, accountCap: 500, projectCap: 500, replay: true, expected: 1 },
      { name: "low", credits: 1, accountCap: 500, projectCap: 500, replay: false, expected: 0 },
      { name: "platform", credits: 30, accountCap: 500, projectCap: 500, replay: false, expected: 1 },
      { name: "short", credits: 47, accountCap: 500, projectCap: 500, replay: false, expected: 1 },
      { name: "exact", credits: 48, accountCap: 500, projectCap: 500, replay: false, expected: 2 },
    ] as const;

    for (const sc of scenarios) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ai-hub-r3-race-${sc.name}-`));
      const client = new Client({ name: `r3-agent-${sc.name}`, version: "1.0.0" }, {});
      const peer = new Client({ name: `r3-panel-${sc.name}`, version: "1.0.0" }, {});
      try {
        const authDir = path.join(dir, "in");
        fs.mkdirSync(authDir);
        const seedDb = new HubDatabase(dir);
        const projectId = seedDb.ensureGlobalToolboxProject().projectId;
        approveFlowVideoPolicy(seedDb, projectId, {
          accountAlias: "default",
          authDir,
          accountCycleLimit: sc.accountCap,
          projectLimit: sc.projectCap,
          taskLimit: 100,
          safetyMargin: 0,
        });
        seedDb.close();

        const latch = path.join(dir, "release.latch");
        const fake = path.join(dir, "record.mjs");
        const trace = path.join(dir, "trace.txt");
        fs.writeFileSync(
          fake,
          `import fs from 'node:fs';
import path from 'node:path';
const a = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(trace)}, JSON.stringify([...a.slice(0, 2), a.includes('--max-credits') ? a[a.indexOf('--max-credits') + 1] : null]) + '\\n');
if (a[0] === '--version') console.log('gflow-cli 0.124.0');
else if (a[0] === '--help') console.log(${JSON.stringify(helpFixtureRaw)});
else if (a.join(' ') === 'auth status') console.log('Status: authenticated\\nProfile: default');
else if (a[0] === 'credits') console.log(JSON.stringify({ provider: 'flow', credits: ${sc.credits}, profile: 'default' }));
else if (a[0] === 'video' && (a[1] === 't2v' || a[1] === 'i2v')) {
  const latch = ${JSON.stringify(latch)};
  const start = Date.now();
  while (!fs.existsSync(latch) && Date.now() - start < 20000) {
    await new Promise((r) => setTimeout(r, 25));
  }
  if (!fs.existsSync(latch)) process.exit(2);
  const out = a[a.indexOf('--out-dir') + 1];
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, 'result.mp4'), Buffer.from('${sampleMp4B64}', 'base64'));
  console.log(JSON.stringify({
    media_id: 'offline_' + process.pid,
    out_file: 'result.mp4',
    mode: a[1],
    credits_used: 24,
    settlement_status: 'settled',
    referenced_input_sha256s: a[1] === 'i2v' ? ['${sourceSha}'] : []
  }));
} else {
  process.exit(2);
}`,
        );

        const env = {
          SystemRoot: process.env.SystemRoot ?? "",
          TEMP: dir,
          TMP: dir,
          USERPROFILE: dir,
          HOME: dir,
          LOCALAPPDATA: dir,
          APPDATA: dir,
          Path: dir,
          PATH: dir,
          AI_HUB_COLAB_DISABLE_PATH_LOOKUP: "1",
          AI_HUB_COLAB_CLI_PATH: path.join(dir, "missing.exe"),
          AI_HUB_FLOW_DISABLE_PATH_LOOKUP: "true",
          AI_HUB_FLOW_CLI_SCRIPT: fake,
        };

        await client.connect(
          new StdioClientTransport({
            command: process.execPath,
            args: [serverEntryPath, `--data-dir=${dir}`],
            cwd: dir,
            env,
            stderr: "pipe",
          }),
        );
        await peer.connect(
          new StdioClientTransport({
            command: process.execPath,
            args: [serverEntryPath, `--data-dir=${dir}`],
            cwd: dir,
            env,
            stderr: "pipe",
          }),
        );

        await client.callTool({ name: "hub_open", arguments: { refresh: true } });
        await peer.callTool({ name: "hub_open", arguments: { refresh: true } });

        const countVideoCalls = (): number =>
          fs.existsSync(trace)
            ? fs
                .readFileSync(trace, "utf-8")
                .split("\n")
                .filter((l) => l.includes('"video"')).length
            : 0;

        const firstInput = {
          action: "run_t2v",
          prompt: "take-a",
          authorizedMaxCredits: 40,
          executionApproved: true,
          costConfirmed: true,
          requestKey: "r3-key-a",
        };
        const secondInput = sc.replay
          ? firstInput
          : { ...firstInput, prompt: "take-b", requestKey: "r3-key-b" };

        let firstDone = false;
        let secondDone = false;
        const firstPromise = client
          .callTool({ name: "hub_flow_video_t2v", arguments: firstInput })
          .finally(() => {
            firstDone = true;
          });

        const waitUntil = async (pred: () => boolean): Promise<void> => {
          const started = Date.now();
          while (!pred()) {
            if (Date.now() - started > 18000) {
              throw new Error(`Timeout waiting in scenario ${sc.name}`);
            }
            await new Promise((r) => setTimeout(r, 30));
          }
        };

        await waitUntil(() => countVideoCalls() >= 1 || firstDone);
        const secondPromise = peer
          .callTool({ name: "hub_app_flow_video_t2v", arguments: secondInput })
          .finally(() => {
            secondDone = true;
          });
        await waitUntil(() => countVideoCalls() >= 2 || secondDone);

        fs.writeFileSync(latch, "ok");
        await Promise.all([firstPromise, secondPromise]);

        const finalCalls = countVideoCalls();
        const reader = new HubDatabase(dir);
        let usedMinor = 0;
        let reservedMinor = 0;
        try {
          const row = reader
            .getConnection()
            .prepare(
              "SELECT used_minor, reserved_minor FROM project_budget_usage WHERE unit_key = 'flow_credits' AND project_id = ?",
            )
            .get(projectId) as { used_minor: number; reserved_minor: number } | undefined;
          usedMinor = Number(row?.used_minor ?? 0);
          reservedMinor = Number(row?.reserved_minor ?? 0);
        } finally {
          reader.close();
        }

        assert.equal(finalCalls, sc.expected, `Scenario ${sc.name} video CLI calls mismatch`);
        assert.equal(usedMinor, sc.expected * 24, `Scenario ${sc.name} used_minor mismatch`);
        assert.equal(reservedMinor, 0, `Scenario ${sc.name} reserved_minor must return to 0`);
      } finally {
        await peer.close().catch(() => {});
        await client.close().catch(() => {});
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    }

    // Verify cross-project account-scope reservation & stateful post-settlement non-double-deduction
    const unitDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r3-acct-scope-"));
    const db = new HubDatabase(unitDir);
    try {
      let nowMs = Date.parse("2026-12-30T12:00:00.000Z");
      const clock = () => new Date(nowMs);
      const projA = db.upsertAliasProject({ projectAlias: "Proj-A" }).projectId;
      const projB = db.upsertAliasProject({ projectAlias: "Proj-B" }).projectId;
      approveFlowVideoPolicy(db, projA, { accountAlias: "shared_acct" });
      approveFlowVideoPolicy(db, projB, { accountAlias: "shared_acct" });

      const policyEngine = new PolicyEngine({ db, clock });
      const coord = new DirectBudgetCoordinator({ db, policyEngine, clock });

      // 1. Cross-project in-flight reservation on shared_acct blocks Proj-B when balance=47
      const r1 = coord.reserveOrReject({
        projectId: projA,
        actionSource: "flow_video_t2v",
        requestKey: "projA-1",
        units: [
          {
            platform: "flow",
            unitKey: "flow_credits",
            unitLabel: "积分",
            scale: 1,
            requiredMinor: 24,
            platformVerifiedAvailableMinor: 47,
            platformSampledAt: clock().toISOString(),
          },
        ],
      });
      assert.equal(r1.ok, true);

      const r2BlockedCrossProj = coord.reserveOrReject({
        projectId: projB,
        actionSource: "flow_video_t2v",
        requestKey: "projB-1",
        units: [
          {
            platform: "flow",
            unitKey: "flow_credits",
            unitLabel: "积分",
            scale: 1,
            requiredMinor: 24,
            platformVerifiedAvailableMinor: 47,
            platformSampledAt: clock().toISOString(),
          },
        ],
      });
      assert.equal(r2BlockedCrossProj.ok, false);
      if (!r2BlockedCrossProj.ok) {
        assert.equal(r2BlockedCrossProj.code, HUB_ERROR_CODES.BUDGET_BLOCKED);
      }

      // 2. Concurrent pre-settlement stale reading (sampled BEFORE r1 settled) is ALSO blocked
      const staleSampledAt = clock().toISOString();
      nowMs += 50;
      if (r1.ok) {
        coord.settleReservation(r1.reservationId, { flow_credits: 24 }, "r1 settled");
      }
      nowMs += 50;
      const staleReadingBlocked = coord.reserveOrReject({
        projectId: projB,
        actionSource: "flow_video_t2v",
        requestKey: "projB-stale",
        units: [
          {
            platform: "flow",
            unitKey: "flow_credits",
            unitLabel: "积分",
            scale: 1,
            requiredMinor: 24,
            platformVerifiedAvailableMinor: 30,
            platformSampledAt: staleSampledAt,
          },
        ],
      });
      assert.equal(staleReadingBlocked.ok, false, "Pre-settlement balance reading of 30 must deduct 24 settled after sample");

      // 3. Fresh post-settlement reading from stateful platform (started at 48, now reports 24 after r1 settled 24)
      //    MUST NOT double-deduct r1's already-reflected settled 24!
      const freshSampledAt = clock().toISOString();
      const freshPostSettleAllowed = coord.reserveOrReject({
        projectId: projB,
        actionSource: "flow_video_t2v",
        requestKey: "projB-fresh",
        units: [
          {
            platform: "flow",
            unitKey: "flow_credits",
            unitLabel: "积分",
            scale: 1,
            requiredMinor: 24,
            platformVerifiedAvailableMinor: 24,
            platformSampledAt: freshSampledAt,
          },
        ],
      });
      assert.equal(
        freshPostSettleAllowed.ok,
        true,
        "Fresh balance reading taken after settlement must not double-deduct settled usage",
      );
      if (freshPostSettleAllowed.ok) {
        coord.settleReservation(freshPostSettleAllowed.reservationId, { flow_credits: 24 });
      }
    } finally {
      db.close();
      fs.rmSync(unitDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("Finding 1B: propagates verified platform balance to R18 video_extend and video_edit on bundled server while ignoring caller balance inflation and preserving 0-credit local steps", async () => {
    const sampleMp4B64 = encodeValidMp4({
      durationSeconds: 5,
      width: 1280,
      height: 720,
      seed: 19,
    }).toString("base64");

    for (const scenario of ["low", "normal"] as const) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ai-hub-r3-editbal-${scenario}-`));
      const client = new Client({ name: `r3-editbal-${scenario}`, version: "1.0.0" }, {});
      try {
        const seedDb = new HubDatabase(dir);
        const projectId = seedDb.ensureGlobalToolboxProject().projectId;
        approveFlowVideoPolicy(seedDb, projectId, {
          accountAlias: "default",
          accountCycleLimit: 500,
          projectLimit: 500,
          taskLimit: 100,
        });
        const seedSvc = new HubService({
          db: seedDb,
          adapters: new AdapterRegistry([
            createColabAdapter({ runner: NOT_INSTALLED_COLAB_RUNNER }),
            new FlowReadOnlyAdapter({ disabled: true }),
            createAiStudioAdapter(),
          ]),
        });

        const future = new Date(Date.now() + 3600_000).toISOString();
        // Pipeline 1: video_extend (even with caller-supplied availableTotalCredits: 999!)
        const extFp = computeFlowVideoEditSpecFingerprint({
          operation: "video_extend",
          sourceVersionId: "orig_ext",
          aspect: "16:9",
          durationSeconds: 5,
          segments: 1,
        });
        seedSvc.flowVideoEditPipeline.createPipeline({
          pipelineId: "pipe_r3_ext",
          projectId,
          title: "R3 extend balance check",
          originalBytes: encodeValidMp4({ seed: 1, durationSeconds: 5 }),
          originalVersionId: "orig_ext",
          originalDurationSeconds: 5,
          steps: [
            {
              stepId: "s_ext",
              kind: "video_extend",
              sourceVersionId: "orig_ext",
              prompt: "extend",
              aspect: "16:9",
              durationSeconds: 5,
              segments: 1,
              availableTotalCredits: 999,
              quote: {
                quoteId: "q_r3_ext",
                quoteKind: "independent_extend_quote",
                operation: "video_extend",
                sourceVersionId: "orig_ext",
                specFingerprint: extFp,
                quotedCredits: 24,
                authorizedMaxCredits: 30,
                expiresAt: future,
              },
            },
          ],
        });

        // Pipeline 2: local extract_frame (0 credits) + cloud video_edit (24 credits)
        const editFp = computeFlowVideoEditSpecFingerprint({
          operation: "video_edit",
          sourceVersionId: "orig_edit",
          aspect: "16:9",
          model: "omni-1.2-flash",
          resolution: "720p",
          count: 1,
        });
        seedSvc.flowVideoEditPipeline.createPipeline({
          pipelineId: "pipe_r3_edit",
          projectId,
          title: "R3 local+edit balance check",
          originalBytes: encodeValidMp4({ seed: 2, durationSeconds: 5 }),
          originalVersionId: "orig_edit",
          originalDurationSeconds: 5,
          steps: [
            {
              stepId: "s_local_frame",
              kind: "extract_frame",
              sourceVersionId: "orig_edit",
              framePosition: "first",
            },
            {
              stepId: "s_edit",
              kind: "video_edit",
              sourceVersionId: "orig_edit",
              prompt: "warm lighting",
              model: "omni-1.2-flash",
              aspect: "16:9",
              resolution: "720p",
              count: 1,
              availableTotalCredits: 999,
              quote: {
                quoteId: "q_r3_edit",
                quoteKind: "independent_edit_quote",
                operation: "video_edit",
                sourceVersionId: "orig_edit",
                specFingerprint: editFp,
                quotedCredits: 24,
                authorizedMaxCredits: 30,
                expiresAt: future,
              },
            },
          ],
        });

        // Pipeline 3: pure local 0-credit pipeline
        seedSvc.flowVideoEditPipeline.createPipeline({
          pipelineId: "pipe_r3_local_only",
          projectId,
          title: "R3 pure local",
          originalBytes: encodeValidMp4({ seed: 3, durationSeconds: 5 }),
          originalVersionId: "orig_local",
          originalDurationSeconds: 5,
          steps: [
            { stepId: "s_frame", kind: "extract_frame", sourceVersionId: "orig_local", framePosition: "first" },
            { stepId: "s_export", kind: "export_playable_scene" },
          ],
        });

        seedSvc.close();
        seedDb.close();

        const fake = path.join(dir, "record.mjs");
        const trace = path.join(dir, "trace.txt");
        fs.writeFileSync(
          fake,
          `import fs from 'node:fs';
const a = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(trace)}, JSON.stringify([...a.slice(0, 2), a.includes('--max-credits') ? a[a.indexOf('--max-credits') + 1] : null]) + '\\n');
if (a[0] === '--version') console.log('gflow-cli 0.124.0');
else if (a[0] === '--help') console.log(${JSON.stringify(helpFixtureRaw)});
else if (a.join(' ') === 'auth status') console.log('Status: authenticated\\nProfile: default');
else if (a[0] === 'credits') console.log(JSON.stringify({ provider: 'flow', credits: ${scenario === "low" ? 1 : 120}, profile: 'default' }));
else if (a[0] === 'video' && (a[1] === 'extend' || a[1] === 'edit')) {
  console.log(JSON.stringify({
    output_base64: '${sampleMp4B64}',
    media_id: 'offline_' + a[1] + '_' + process.pid,
    credits_used: 24,
    settlement_status: 'settled',
    duration_seconds: 5
  }));
} else {
  process.exit(2);
}`,
        );

        const env = {
          SystemRoot: process.env.SystemRoot ?? "",
          TEMP: dir,
          TMP: dir,
          USERPROFILE: dir,
          HOME: dir,
          LOCALAPPDATA: dir,
          APPDATA: dir,
          Path: dir,
          PATH: dir,
          AI_HUB_COLAB_DISABLE_PATH_LOOKUP: "1",
          AI_HUB_COLAB_CLI_PATH: path.join(dir, "missing.exe"),
          AI_HUB_FLOW_DISABLE_PATH_LOOKUP: "true",
          AI_HUB_FLOW_CLI_SCRIPT: fake,
        };

        await client.connect(
          new StdioClientTransport({
            command: process.execPath,
            args: [serverEntryPath, `--data-dir=${dir}`],
            cwd: dir,
            env,
            stderr: "pipe",
          }),
        );

        await client.callTool({ name: "hub_open", arguments: { refresh: true } });

        const extRes = (
          await client.callTool({
            name: "hub_flow_video_edit_r18",
            arguments: {
              action: "run_pipeline",
              pipelineId: "pipe_r3_ext",
              costConfirmed: true,
              executionApproved: true,
            },
          })
        ).structuredContent as { ok?: boolean; errorCode?: string };

        const editRes = (
          await client.callTool({
            name: "hub_app_flow_video_edit_r18",
            arguments: {
              action: "run_pipeline",
              pipelineId: "pipe_r3_edit",
              costConfirmed: true,
              executionApproved: true,
            },
          })
        ).structuredContent as {
          ok?: boolean;
          errorCode?: string;
          pipeline?: { steps: Array<{ stepId: string; status: string }> };
        };

        const localRes = (
          await client.callTool({
            name: "hub_flow_video_edit_r18",
            arguments: { action: "run_pipeline", pipelineId: "pipe_r3_local_only" },
          })
        ).structuredContent as { ok?: boolean };
        assert.equal(localRes.ok, true, "Free local 0-credit steps must remain available");

        const videoCommands = fs
          .readFileSync(trace, "utf-8")
          .split("\n")
          .filter((l) => l.includes('"video"'));

        if (scenario === "low") {
          assert.equal(extRes.ok, false);
          assert.equal(extRes.errorCode, HUB_ERROR_CODES.BUDGET_BLOCKED);
          assert.equal(editRes.ok, false);
          assert.equal(editRes.errorCode, HUB_ERROR_CODES.BUDGET_BLOCKED);
          assert.equal(
            editRes.pipeline?.steps.find((s) => s.stepId === "s_local_frame")?.status,
            "completed",
            "Preceding free local frame step may complete at 0 credits before cloud step blocks",
          );
          assert.equal(videoCommands.length, 0, "Zero cloud video extend/edit dispatches on low balance");
        } else {
          assert.equal(extRes.ok, true);
          assert.equal(editRes.ok, true);
          assert.equal(videoCommands.length, 2);
        }
      } finally {
        await client.close().catch(() => {});
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    }
  });

  it("Finding 2: reconciles R18 outcome_unknown reservations (confirm_unsubmitted & attach_verified_download) across restart, blocks untrusted evidence, and prevents duplicate deductions", async () => {
    // Branch A: confirm_unsubmitted -> releases reservation (used=0, reserved=0) -> resume succeeds once (used=24, reserved=0)
    {
      const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r3-rec-unsub-"));
      try {
        let cloudCalls = 0;
        let db = new HubDatabase(path.join(dataDir, "hub.sqlite"));
        const projectId = db.ensureGlobalToolboxProject().projectId;
        approveFlowVideoPolicy(db, projectId, {
          accountAlias: "default",
          accountCycleLimit: 500,
          projectLimit: 40,
          taskLimit: 100,
        });

        const makeService = (activeDb: HubDatabase): HubService =>
          new HubService({
            db: activeDb,
            adapters: new AdapterRegistry([
              createColabAdapter({ runner: NOT_INSTALLED_COLAB_RUNNER }),
              createMockFlowAdapter(() => 200),
              createAiStudioAdapter(),
            ]),
            flowVideoEditCloudExecutor: async () => {
              cloudCalls += 1;
              if (cloudCalls === 1) {
                throw new Error("simulated transport disconnect");
              }
              return {
                ok: true,
                outputBytes: encodeValidMp4({ seed: 77, durationSeconds: 5 }),
                durationSeconds: 5,
                remoteRef: `ext_media_${cloudCalls}`,
                creditsUsed: 24,
              };
            },
          });

        let service = makeService(db);
        const future = new Date(Date.now() + 3600_000).toISOString();
        const fp = computeFlowVideoEditSpecFingerprint({
          operation: "video_extend",
          sourceVersionId: "v0_rec_1",
          aspect: "16:9",
          durationSeconds: 5,
          segments: 1,
        });
        service.flowVideoEditPipeline.createPipeline({
          pipelineId: "pipe_r18_rec_1",
          projectId,
          title: "R18 reconcile unsubmitted",
          originalBytes: encodeValidMp4({ seed: 11, durationSeconds: 5 }),
          originalVersionId: "v0_rec_1",
          originalDurationSeconds: 5,
          steps: [
            {
              stepId: "s_ext",
              kind: "video_extend",
              sourceVersionId: "v0_rec_1",
              prompt: "continue",
              aspect: "16:9",
              durationSeconds: 5,
              segments: 1,
              quote: {
                quoteId: "q_rec_1",
                quoteKind: "independent_extend_quote",
                operation: "video_extend",
                sourceVersionId: "v0_rec_1",
                specFingerprint: fp,
                quotedCredits: 24,
                authorizedMaxCredits: 24,
                expiresAt: future,
              },
            },
          ],
        });

        // 1. Run 1 enters OUTCOME_UNKNOWN and holds reserved=24
        const [c1T, s1T] = InMemoryTransport.createLinkedPair();
        const srv1 = createHubMcpServer({ service });
        const cli1 = new Client({ name: "r3-rec-1", version: "1.0.0" }, {});
        await srv1.connect(s1T);
        await cli1.connect(c1T);

        const failedRun = await cli1.callTool({
          name: "hub_flow_video_edit_r18",
          arguments: {
            action: "run_pipeline",
            pipelineId: "pipe_r18_rec_1",
            costConfirmed: true,
            executionApproved: true,
          },
        });
        assert.equal(failedRun.isError, true);
        assert.equal(cloudCalls, 1);

        // Unverified attach_verified_download (missing remote media) MUST keep reservation held!
        const unverifiedReconcile = await cli1.callTool({
          name: "hub_app_flow_video_edit_r18",
          arguments: {
            action: "reconcile_step",
            pipelineId: "pipe_r18_rec_1",
            stepId: "s_ext",
            reconcileOutcome: "attach_verified_download",
          },
        });
        assert.equal(unverifiedReconcile.isError, true);
        const heldUsage = db
          .getConnection()
          .prepare(
            "SELECT used_minor, reserved_minor FROM project_budget_usage WHERE project_id = ? AND unit_key = 'flow_credits'",
          )
          .get(projectId) as { used_minor: number; reserved_minor: number };
        assert.equal(Number(heldUsage.used_minor), 0);
        assert.equal(Number(heldUsage.reserved_minor), 24);

        // Simulate process restart before confirming unsubmitted
        await cli1.close();
        await srv1.close();
        service.close();
        db.close();

        db = new HubDatabase(path.join(dataDir, "hub.sqlite"));
        service = makeService(db);
        const [c2T, s2T] = InMemoryTransport.createLinkedPair();
        const srv2 = createHubMcpServer({ service });
        const cli2 = new Client({ name: "r3-rec-2", version: "1.0.0" }, {});
        await srv2.connect(s2T);
        await cli2.connect(c2T);

        try {
          const reconciled = await cli2.callTool({
            name: "hub_app_flow_video_edit_r18",
            arguments: {
              action: "reconcile_step",
              pipelineId: "pipe_r18_rec_1",
              stepId: "s_ext",
              reconcileOutcome: "confirm_unsubmitted",
              reconcileNote: "verified absent on remote",
            },
          });
          assert.equal(Boolean(reconciled.isError), false);
          const afterUnsub = db
            .getConnection()
            .prepare(
              "SELECT used_minor, reserved_minor FROM project_budget_usage WHERE project_id = ? AND unit_key = 'flow_credits'",
            )
            .get(projectId) as { used_minor: number; reserved_minor: number };
          assert.equal(Number(afterUnsub.used_minor), 0);
          assert.equal(Number(afterUnsub.reserved_minor), 0);

          // Duplicate reconcile MUST NOT double-release or corrupt counters
          const dupReconcile = await cli2.callTool({
            name: "hub_app_flow_video_edit_r18",
            arguments: {
              action: "reconcile_step",
              pipelineId: "pipe_r18_rec_1",
              stepId: "s_ext",
              reconcileOutcome: "confirm_unsubmitted",
            },
          });
          assert.equal(dupReconcile.isError, true);

          // Resume succeeds once under projectLimit=40
          const resumed = await cli2.callTool({
            name: "hub_app_flow_video_edit_r18",
            arguments: {
              action: "resume_pipeline",
              pipelineId: "pipe_r18_rec_1",
              costConfirmed: true,
              executionApproved: true,
            },
          });
          assert.equal(Boolean(resumed.isError), false);
          assert.equal(cloudCalls, 2);
          const afterResume = db
            .getConnection()
            .prepare(
              "SELECT used_minor, reserved_minor FROM project_budget_usage WHERE project_id = ? AND unit_key = 'flow_credits'",
            )
            .get(projectId) as { used_minor: number; reserved_minor: number };
          assert.equal(Number(afterResume.used_minor), 24);
          assert.equal(Number(afterResume.reserved_minor), 0);
        } finally {
          await cli2.close();
          await srv2.close();
          service.close();
          db.close();
        }
      } finally {
        fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    }

    // Branch B: attach_verified_download settles reservation (used=24, reserved=0) across restart with 0 regeneration
    {
      const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r3-rec-dl-"));
      try {
        let cloudCalls = 0;
        let db = new HubDatabase(path.join(dataDir, "hub.sqlite"));
        const projectId = db.ensureGlobalToolboxProject().projectId;
        approveFlowVideoPolicy(db, projectId, {
          accountAlias: "default",
          accountCycleLimit: 500,
          projectLimit: 40,
          taskLimit: 100,
        });

        const makeService = (activeDb: HubDatabase): HubService =>
          new HubService({
            db: activeDb,
            adapters: new AdapterRegistry([
              createColabAdapter({ runner: NOT_INSTALLED_COLAB_RUNNER }),
              createMockFlowAdapter(() => 200),
              createAiStudioAdapter(),
            ]),
            flowVideoEditCloudExecutor: async () => {
              cloudCalls += 1;
              throw new Error("simulated transport disconnect after remote charge");
            },
          });

        let service = makeService(db);
        const future = new Date(Date.now() + 3600_000).toISOString();
        const fp = computeFlowVideoEditSpecFingerprint({
          operation: "video_extend",
          sourceVersionId: "v0_rec_dl",
          aspect: "16:9",
          durationSeconds: 5,
          segments: 1,
        });
        service.flowVideoEditPipeline.createPipeline({
          pipelineId: "pipe_r18_rec_dl",
          projectId,
          title: "R18 reconcile download",
          originalBytes: encodeValidMp4({ seed: 21, durationSeconds: 5 }),
          originalVersionId: "v0_rec_dl",
          originalDurationSeconds: 5,
          steps: [
            {
              stepId: "s_ext",
              kind: "video_extend",
              sourceVersionId: "v0_rec_dl",
              prompt: "continue",
              aspect: "16:9",
              durationSeconds: 5,
              segments: 1,
              quote: {
                quoteId: "q_rec_dl",
                quoteKind: "independent_extend_quote",
                operation: "video_extend",
                sourceVersionId: "v0_rec_dl",
                specFingerprint: fp,
                quotedCredits: 24,
                authorizedMaxCredits: 24,
                expiresAt: future,
              },
            },
          ],
        });

        await service.flowVideoEditPipeline.runPipeline("pipe_r18_rec_dl", {
          platformVerifiedAvailableCredits: 200,
        });
        assert.equal(cloudCalls, 1);

        // Corrupted bytes MUST be rejected and MUST NOT release or settle reservation!
        assert.throws(() => {
          service.flowVideoEditPipeline.reconcileUnknownStep(
            "pipe_r18_rec_dl",
            "s_ext",
            {
              outcome: "attach_verified_download",
              outputBytes: Buffer.from("not-a-valid-mp4"),
              creditsUsed: 24,
            },
            projectId,
          );
        });
        const stillHeld = db
          .getConnection()
          .prepare(
            "SELECT used_minor, reserved_minor FROM project_budget_usage WHERE project_id = ? AND unit_key = 'flow_credits'",
          )
          .get(projectId) as { used_minor: number; reserved_minor: number };
        assert.equal(Number(stillHeld.used_minor), 0);
        assert.equal(Number(stillHeld.reserved_minor), 24);

        // Simulate process restart, then attach verified MP4 with actual usage 24
        service.close();
        db.close();
        db = new HubDatabase(path.join(dataDir, "hub.sqlite"));
        service = makeService(db);

        const completedPipe = service.flowVideoEditPipeline.reconcileUnknownStep(
          "pipe_r18_rec_dl",
          "s_ext",
          {
            outcome: "attach_verified_download",
            outputBytes: encodeValidMp4({ seed: 101, durationSeconds: 5 }),
            creditsUsed: 24,
            remoteRef: "offline-r18-dl",
            durationSeconds: 5,
          },
          projectId,
        );
        assert.equal(completedPipe.steps[0]?.status, "completed");
        assert.equal(completedPipe.status, "completed");
        assert.equal(cloudCalls, 1);

        const settledUsage = db
          .getConnection()
          .prepare(
            "SELECT used_minor, reserved_minor FROM project_budget_usage WHERE project_id = ? AND unit_key = 'flow_credits'",
          )
          .get(projectId) as { used_minor: number; reserved_minor: number };
        assert.equal(Number(settledUsage.used_minor), 24);
        assert.equal(Number(settledUsage.reserved_minor), 0);

        // Duplicate attach_verified_download MUST throw POLICY_CONFLICT and MUST NOT double-charge!
        assert.throws(() => {
          service.flowVideoEditPipeline.reconcileUnknownStep(
            "pipe_r18_rec_dl",
            "s_ext",
            {
              outcome: "attach_verified_download",
              outputBytes: encodeValidMp4({ seed: 102, durationSeconds: 5 }),
              creditsUsed: 24,
            },
            projectId,
          );
        });
        const afterDup = db
          .getConnection()
          .prepare(
            "SELECT used_minor, reserved_minor FROM project_budget_usage WHERE project_id = ? AND unit_key = 'flow_credits'",
          )
          .get(projectId) as { used_minor: number; reserved_minor: number };
        assert.equal(Number(afterDup.used_minor), 24);
        assert.equal(Number(afterDup.reserved_minor), 0);

        service.close();
        db.close();
      } finally {
        fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    }
  });

  it("Finding 3: persists pre-launch Colab environment/account/mode, releases owned instances across drift & restart, and unlocks ONLY when current environment matches launch", async () => {
    const cases = ["none", "version", "path", "account", "mode", "missing_launch_record"] as const;

    for (const change of cases) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ai-hub-r3-colab-${change}-`));
      let db = new HubDatabase(dir);
      try {
        const projectId = db.ensureGlobalToolboxProject().projectId;
        const runner = new Round3FakeColabRunner();
        runner.failStopLeaveAlive = true;

        let svc = new ColabSupervisedVerifyService({
          db,
          runner,
          verificationMode: "controlled_fake_cli",
        });

        const proposal = await svc.proposeFirstVerification({
          projectId,
          hardware: "t4",
          maxDurationMinutes: 10,
          cuCap: 0.6,
        });
        const verificationId = proposal.verification!.verificationId;

        const launched = await svc.approveAndRunFirstVerification({
          projectId,
          verificationId,
          callerRole: "panel",
          userConfirmed: true,
          challengeToken: proposal.verification!.challengeToken,
        });
        assert.equal(launched.ok, false);
        assert.equal(launched.errorCode, HUB_ERROR_CODES.RELEASE_PENDING);
        assert.equal(launched.verification?.status, "release_pending");

        // Verify pre-launch environment/account/mode were persisted BEFORE colab new
        const persistedBeforeRestart = db
          .getConnection()
          .prepare(
            `SELECT launch_cli_version, launch_cli_path_fingerprint, launch_account_alias, launch_verification_mode
             FROM colab_supervised_verifications WHERE verification_id = ?`,
          )
          .get(verificationId) as {
          launch_cli_version: string | null;
          launch_cli_path_fingerprint: string | null;
          launch_account_alias: string | null;
          launch_verification_mode: string | null;
        };
        assert.equal(persistedBeforeRestart.launch_cli_version, "0.8.1");
        assert.ok(persistedBeforeRestart.launch_cli_path_fingerprint);
        assert.ok(persistedBeforeRestart.launch_account_alias);
        assert.equal(persistedBeforeRestart.launch_verification_mode, "controlled_fake_cli");

        if (change === "missing_launch_record") {
          db.getConnection()
            .prepare(
              `UPDATE colab_supervised_verifications
               SET launch_cli_version = NULL, launch_cli_path_fingerprint = NULL
               WHERE verification_id = ?`,
            )
            .run(verificationId);
        }

        // Simulate full server process restart while verification is in release_pending!
        db.close();
        db = new HubDatabase(dir);

        if (change === "version") {
          runner.version = "0.8.2";
        } else if (change === "path") {
          runner.executablePath = "C:\\fake-elsewhere\\colab.exe";
        } else if (change === "account") {
          runner.emailLocal = "switched.account";
        }

        runner.failStopLeaveAlive = false;
        svc = new ColabSupervisedVerifyService({
          db,
          runner,
          verificationMode: change === "mode" ? "real_live_verified" : "controlled_fake_cli",
        });

        const reconciled = await svc.reconcileAndStopVerification({
          projectId,
          verificationId,
          callerRole: "panel",
        });

        // Owned runtime reconciliation & release MUST NEVER be blocked by environment drift!
        assert.equal(
          reconciled.verification?.releaseConfirmed,
          true,
          `Case ${change}: owned instance must always be released`,
        );
        assert.equal(runner.sessions.length, 0, `Case ${change}: backend session must be gone`);
        assert.equal(
          runner.calls.filter((c) => c[0] === "new").length,
          1,
          `Case ${change}: must only ever execute 1 colab new`,
        );
        assert.equal(
          svc.listReleasePendingAlertsForProject(projectId).length,
          0,
          `Case ${change}: RELEASE_PENDING must clear after confirmed backend stop`,
        );
        assert.equal(detectSensitivePatterns(JSON.stringify(reconciled)).length, 0);

        const shouldUnlock = change === "none";
        assert.equal(
          reconciled.executionUnlocked,
          shouldUnlock,
          `Case ${change}: executionUnlocked expected ${String(shouldUnlock)}`,
        );

        const evidenceRows = db
          .getConnection()
          .prepare("SELECT cli_version, verification_mode FROM colab_verification_evidence WHERE project_id = ?")
          .all(projectId) as Array<{ cli_version: string | null; verification_mode: string }>;

        if (shouldUnlock) {
          assert.equal(evidenceRows.length, 1);
          assert.equal(evidenceRows[0]?.cli_version, "0.8.1");
          assert.equal(evidenceRows[0]?.verification_mode, "controlled_fake_cli");

          // Preserve isolation between test evidence and live execution:
          // 1) Controlled fake CLI mode with fake script/injected binary -> eligible
          runner.source = "injected";
          const evalControlled = new ColabStartEligibilityEvaluator({
            db,
            runner,
            allowControlledTestEvidence: true,
          });
          // Re-align path fingerprint check: runner.executablePath hasn't changed, source=injected
          const okControlled = await evalControlled.evaluate({ projectId });
          assert.equal(okControlled.canLaunchNormal, true);

          // 2) Production mode (allowControlledTestEvidence=false) or real .exe binary -> strictly blocked!
          runner.source = "path";
          const evalProd = new ColabStartEligibilityEvaluator({
            db,
            runner,
            allowControlledTestEvidence: false,
          });
          const blockedProd = await evalProd.evaluate({ projectId });
          assert.equal(blockedProd.canLaunchNormal, false);
          assert.equal(
            blockedProd.verificationEvidence.applicability,
            "test_evidence_rejected",
          );
        } else {
          assert.equal(
            evidenceRows.length,
            0,
            `Case ${change}: must NOT write old launch evidence under new/drifted environment`,
          );
          assert.equal(reconciled.evidence, null);
          assert.ok(
            reconciled.message.includes("重新") || reconciled.summary.nextAction.includes("重新"),
            `Case ${change}: must prompt user to re-verify (${reconciled.message})`,
          );

          const evalAfterDrift = new ColabStartEligibilityEvaluator({
            db,
            runner,
            allowControlledTestEvidence: true,
          });
          const blockedDrift = await evalAfterDrift.evaluate({ projectId });
          assert.equal(blockedDrift.canLaunchNormal, false);
        }
      } finally {
        db.close();
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    }
  });
});
