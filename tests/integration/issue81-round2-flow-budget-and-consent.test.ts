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
  FlowReadOnlyAdapter,
  createAiStudioAdapter,
  createColabAdapter,
  encodeValidMp4,
  encodeValidPng,
  type ColabCliRunner,
  type FlowRealCliExecutor,
} from "../../src/adapters/index.js";
import {
  evaluateFlowCommandContract,
  parseGflowHelpJson,
  type FlowCommandContractInspector,
} from "../../src/adapters/flow/index.js";
import { PolicyEngine } from "../../src/policy/index.js";
import { createHubMcpServer } from "../../src/server/mcp-server.js";
import { HubService } from "../../src/server/snapshot.js";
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

function approveFlowPolicy(
  db: HubDatabase,
  projectId: string,
  opts: {
    accountAlias?: string;
    authDir?: string;
    accountCycleLimit?: number;
    projectLimit?: number;
    taskLimit?: number;
    safetyMargin?: number;
    videoCountAccount?: number;
    videoCountProject?: number;
    videoCountTask?: number;
  } = {},
): void {
  const policy = new PolicyEngine({ db });
  const prop = policy.handlePolicyRequest(
    {
      action: "propose",
      projectId,
      reason: "Issue #81 Round-2 budget & consent test policy",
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
            accountCycleLimit: opts.videoCountAccount ?? 20,
            projectLimit: opts.videoCountProject ?? 20,
            taskLimit: opts.videoCountTask ?? 10,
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

function createMockFlowAdapter(credits = 500): FlowReadOnlyAdapter {
  const parsed = parseGflowHelpJson(helpFixtureRaw)!;
  const contractInspector: FlowCommandContractInspector = {
    async inspect() {
      return evaluateFlowCommandContract(parsed, {
        checkedAt: "2026-12-30T10:00:00.000Z",
        isolatedHomeUsed: true,
      });
    },
  };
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
          stdout: JSON.stringify({ provider: "flow", credits, profile: "default" }),
          stderr: "",
          timedOut: false,
        };
      },
    },
    contractInspector,
  });
}

function readUsage(db: HubDatabase, projectId: string, accountAlias: string, unitKey: string) {
  const conn = db.getConnection();
  const proj = conn
    .prepare(
      `SELECT used_minor, reserved_minor FROM project_budget_usage
       WHERE project_id = ? AND platform = 'flow' AND unit_key = ?`,
    )
    .get(projectId, unitKey) as { used_minor: number; reserved_minor: number } | undefined;
  const acct = conn
    .prepare(
      `SELECT used_minor, reserved_minor FROM account_cycle_budgets
       WHERE account_alias = ? AND platform = 'flow' AND unit_key = ?`,
    )
    .get(accountAlias, unitKey) as { used_minor: number; reserved_minor: number } | undefined;
  return {
    projectUsed: Number(proj?.used_minor ?? 0),
    projectReserved: Number(proj?.reserved_minor ?? 0),
    accountUsed: Number(acct?.used_minor ?? 0),
    accountReserved: Number(acct?.reserved_minor ?? 0),
  };
}

function countLocks(db: HubDatabase, projectId: string): number {
  const conn = db.getConnection();
  const row = conn
    .prepare(`SELECT COUNT(*) AS cnt FROM submission_idempotency_locks WHERE project_id = ?`)
    .get(projectId) as { cnt: number } | undefined;
  return Number(row?.cnt ?? 0);
}

describe("Issue #81 Round-2 Finding A & B: Flow video shared budget & explicit refusal", () => {
  it("enforces shared budget matrix (valid/task/project/cumulative) on bundled ai-hub-server.mjs across all 4 entries", async () => {
    const scenarios = [
      { name: "valid", projectLimit: 500, taskLimit: 100, expectedOk: 4, expectedUsedCredits: 96, expectedUsedCount: 4 },
      { name: "task", projectLimit: 500, taskLimit: 1, expectedOk: 0, expectedUsedCredits: 0, expectedUsedCount: 0 },
      { name: "project", projectLimit: 1, taskLimit: 100, expectedOk: 0, expectedUsedCredits: 0, expectedUsedCount: 0 },
      { name: "cumulative", projectLimit: 40, taskLimit: 100, expectedOk: 1, expectedUsedCredits: 24, expectedUsedCount: 1 },
    ] as const;

    const sourcePng = encodeValidPng(128, 96, 13);
    const sourceSha = createHash("sha256").update(sourcePng).digest("hex");
    const sampleMp4B64 = encodeValidMp4({ durationSeconds: 5, width: 1280, height: 720, seed: 11 }).toString("base64");

    for (const sc of scenarios) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ai-hub-r2-budget-${sc.name}-`));
      const client = new Client({ name: `r2-budget-${sc.name}`, version: "1.0.0" }, {});
      let inspectDb: HubDatabase | null = null;
      try {
        const authDir = path.join(dir, "in");
        fs.mkdirSync(authDir);
        const file = path.join(authDir, "demo.png");
        fs.writeFileSync(file, sourcePng);

        const seedDb = new HubDatabase(dir);
        const projectId = seedDb.ensureGlobalToolboxProject().projectId;
        approveFlowPolicy(seedDb, projectId, {
          accountAlias: "default",
          authDir,
          accountCycleLimit: 500,
          projectLimit: sc.projectLimit,
          taskLimit: sc.taskLimit,
          safetyMargin: 0,
        });
        seedDb.close();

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
else if (a[0] === 'credits') console.log(JSON.stringify({ provider: 'flow', credits: 120, profile: 'default' }));
else if (a[0] === 'video' && (a[1] === 't2v' || a[1] === 'i2v')) {
  const out = a[a.indexOf('--out-dir') + 1];
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, 'result.mp4'), Buffer.from('${sampleMp4B64}', 'base64'));
  console.log(JSON.stringify({
    media_id: 'offline_' + process.pid + '_' + Math.random().toString(16).slice(2, 6),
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

        const transport = new StdioClientTransport({
          command: process.execPath,
          args: [serverEntryPath, `--data-dir=${dir}`],
          cwd: dir,
          env: {
            SystemRoot: process.env.SystemRoot ?? "",
            TEMP: dir,
            TMP: dir,
            USERPROFILE: dir,
            HOME: dir,
            LOCALAPPDATA: dir,
            APPDATA: dir,
            PATH: dir,
            AI_HUB_COLAB_DISABLE_PATH_LOOKUP: "1",
            AI_HUB_COLAB_CLI_PATH: path.join(dir, "missing.exe"),
            AI_HUB_FLOW_DISABLE_PATH_LOOKUP: "true",
            AI_HUB_FLOW_CLI_SCRIPT: fake,
          },
          stderr: "pipe",
        });
        await client.connect(transport);
        try {
          await client.callTool({ name: "hub_open", arguments: { refresh: true } });
          const common = {
            mode: "i2v",
            draftId: "d",
            assets: [{ role: "initial_frame", filePath: file, draftId: "d" }],
            authorizedInputDirs: [authDir],
            model: "omni-1.2-flash",
            durationSeconds: 5,
            resolution: "720p",
            aspect: "16:9",
            count: 1,
            authorizedMaxCredits: 40,
          };

          let okCount = 0;
          let blockedCount = 0;
          for (const name of ["hub_flow_video_multi", "hub_app_flow_video_multi"] as const) {
            const pre = await client.callTool({
              name,
              arguments: { action: "preview", ...common, prompt: name },
            });
            const pr = (pre.structuredContent as { preview: { previewId: string; ok: boolean } }).preview;
            assert.equal(pr.ok, true);
            const res = await client.callTool({
              name,
              arguments: {
                action: "run",
                ...common,
                prompt: name,
                previewId: pr.previewId,
                costConfirmed: true,
                executionApproved: true,
                requestKey: `r2-${sc.name}-${name}`,
              },
            });
            const body = res.structuredContent as { ok?: boolean; errorCode?: string; runResult?: { generateCalls?: number } };
            if (body.ok) okCount += 1;
            else {
              blockedCount += 1;
              assert.equal(body.errorCode, "BUDGET_BLOCKED", `${sc.name}/${name} should return BUDGET_BLOCKED`);
              assert.equal(body.runResult?.generateCalls ?? 0, 0);
            }
          }

          for (const name of ["hub_flow_video_t2v", "hub_app_flow_video_t2v"] as const) {
            const res = await client.callTool({
              name,
              arguments: {
                action: "run_t2v",
                prompt: name,
                authorizedMaxCredits: 40,
                costConfirmed: true,
                executionApproved: true,
                requestKey: `r2-${sc.name}-${name}`,
              },
            });
            const body = res.structuredContent as { ok?: boolean; errorCode?: string };
            if (body.ok) okCount += 1;
            else {
              blockedCount += 1;
              assert.equal(body.errorCode, "BUDGET_BLOCKED", `${sc.name}/${name} should return BUDGET_BLOCKED`);
            }
          }

          assert.equal(okCount, sc.expectedOk, `${sc.name}: unexpected ok count`);
          assert.equal(blockedCount, 4 - sc.expectedOk, `${sc.name}: unexpected blocked count`);
          const videoLines = fs
            .readFileSync(trace, "utf-8")
            .split("\n")
            .filter((l) => l.includes('"video"'));
          assert.equal(videoLines.length, sc.expectedOk, `${sc.name}: video CLI calls must equal expectedOk`);
        } finally {
          await client.close();
        }

        // Verify shared SQLite ledger counters & lock hygiene
        inspectDb = new HubDatabase(dir);
        const creditsUsage = readUsage(inspectDb, projectId, "default", "flow_credits");
        const countUsage = readUsage(inspectDb, projectId, "default", "video_count");
        assert.equal(creditsUsage.projectUsed, sc.expectedUsedCredits, `${sc.name}: project flow_credits used`);
        assert.equal(creditsUsage.accountUsed, sc.expectedUsedCredits, `${sc.name}: account flow_credits used`);
        assert.equal(creditsUsage.projectReserved, 0, `${sc.name}: project reserved released/settled`);
        assert.equal(creditsUsage.accountReserved, 0, `${sc.name}: account reserved released/settled`);
        assert.equal(countUsage.projectUsed, sc.expectedUsedCount, `${sc.name}: project video_count used`);
        assert.equal(countUsage.accountUsed, sc.expectedUsedCount, `${sc.name}: account video_count used`);
        assert.equal(countLocks(inspectDb, projectId), sc.expectedOk, `${sc.name}: blocked calls must not poison locks`);
      } finally {
        try { inspectDb?.close(); } catch { /* ignore */ }
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    }
  });

  it("serializes concurrent dispatch, enforces account/count/safetyMargin tiers, holds timeout reservations, and releases pre-submit failures", async () => {
    const db = new HubDatabase(":memory:");
    const authDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r2-conc-"));
    try {
      const projA = db.ensureGlobalToolboxProject();
      const projB = db.upsertAliasProject({ projectAlias: "Proj-B-Shared-Acct" });
      let mode: "ok_delay" | "timeout" | "exit45" = "ok_delay";
      let execCalls = 0;

      const fakeExecutor: FlowRealCliExecutor = {
        async run(req) {
          execCalls += 1;
          if (mode === "ok_delay") {
            await new Promise((r) => setTimeout(r, 40));
            const outDir = req.argv[req.argv.indexOf("--out-dir") + 1]!;
            fs.mkdirSync(outDir, { recursive: true });
            fs.writeFileSync(
              path.join(outDir, "ok.mp4"),
              encodeValidMp4({ durationSeconds: 5, width: 1280, height: 720, seed: execCalls }),
            );
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                media_id: `media_conc_${execCalls}`,
                out_file: "ok.mp4",
                credits_used: 24,
                settlement_status: "settled",
              }),
              stderr: "",
              timedOut: false,
            };
          }
          if (mode === "timeout") {
            return { exitCode: null, stdout: "", stderr: "network timeout", timedOut: true };
          }
          return { exitCode: 45, stdout: "", stderr: "pre-submit rejected", timedOut: false };
        },
      };

      const service = new HubService({
        db,
        adapters: new AdapterRegistry([
          createColabAdapter({ runner: NOT_INSTALLED_COLAB_RUNNER }),
          createMockFlowAdapter(500),
          createAiStudioAdapter(),
        ]),
        flowVideoCliExecutablePath: "gflow-mock",
        flowVideoCliExecutor: fakeExecutor,
      });

      const server = createHubMcpServer({ service });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "r2-conc", version: "1.0.0" }, {});
      await server.connect(st);
      await client.connect(ct);
      try {
        // 1. Concurrency race: projectLimit=40, two simultaneous requests for 40 credits -> 1 wins, 1 BUDGET_BLOCKED
        approveFlowPolicy(db, projA.projectId, {
          accountAlias: "acct-shared",
          projectLimit: 40,
          accountCycleLimit: 500,
          taskLimit: 100,
          safetyMargin: 0,
        });
        const [r1, r2] = await Promise.all([
          client.callTool({
            name: "hub_flow_video_t2v",
            arguments: {
              action: "run_t2v",
              projectId: projA.projectId,
              prompt: "race 1",
              authorizedMaxCredits: 40,
              costConfirmed: true,
              executionApproved: true,
              requestKey: "race-key-1",
            },
          }),
          client.callTool({
            name: "hub_app_flow_video_t2v",
            arguments: {
              action: "run_t2v",
              projectId: projA.projectId,
              prompt: "race 2",
              authorizedMaxCredits: 40,
              costConfirmed: true,
              executionApproved: true,
              requestKey: "race-key-2",
            },
          }),
        ]);
        const b1 = r1.structuredContent as { ok?: boolean; errorCode?: string };
        const b2 = r2.structuredContent as { ok?: boolean; errorCode?: string };
        assert.equal(Number(Boolean(b1.ok)) + Number(Boolean(b2.ok)), 1, "Exactly one concurrent request may succeed");
        const loser = b1.ok ? b2 : b1;
        const loserKey = b1.ok ? "race-key-2" : "race-key-1";
        assert.equal(loser.errorCode, "BUDGET_BLOCKED");
        assert.equal(execCalls, 1);
        const loserLock = db
          .getConnection()
          .prepare("SELECT 1 FROM submission_idempotency_locks WHERE project_id = ? AND request_key = ?")
          .get(projA.projectId, loserKey);
        assert.equal(loserLock, undefined, "Loser requestKey must NOT be poisoned");

        // 2. Cross-project shared accountCycleLimit=30 (projA already used 24 -> projB has only 6 left!)
        approveFlowPolicy(db, projB.projectId, {
          accountAlias: "acct-shared",
          projectLimit: 500,
          accountCycleLimit: 30,
          taskLimit: 100,
          safetyMargin: 0,
        });
        const crossAcct = await client.callTool({
          name: "hub_flow_video_t2v",
          arguments: {
            action: "run_t2v",
            projectId: projB.projectId,
            prompt: "cross project acct cap",
            authorizedMaxCredits: 30,
            costConfirmed: true,
            executionApproved: true,
            requestKey: "cross-acct-1",
          },
        });
        assert.equal((crossAcct.structuredContent as { errorCode?: string }).errorCode, "BUDGET_BLOCKED");
        assert.equal(execCalls, 1);

        // 3. videoCount.projectLimit=1 (1st video in projC succeeds, 2nd blocked)
        const projC = db.upsertAliasProject({ projectAlias: "Proj-C-Count-Cap" });
        approveFlowPolicy(db, projC.projectId, {
          accountAlias: "acct-c",
          projectLimit: 500,
          accountCycleLimit: 500,
          taskLimit: 100,
          videoCountProject: 1,
          videoCountAccount: 10,
          videoCountTask: 10,
        });
        const c1 = await client.callTool({
          name: "hub_flow_video_t2v",
          arguments: {
            action: "run_t2v",
            projectId: projC.projectId,
            prompt: "count 1",
            authorizedMaxCredits: 30,
            requestKey: "cnt-1",
          },
        });
        assert.equal((c1.structuredContent as { ok?: boolean }).ok, true);
        const c2 = await client.callTool({
          name: "hub_flow_video_t2v",
          arguments: {
            action: "run_t2v",
            projectId: projC.projectId,
            prompt: "count 2",
            authorizedMaxCredits: 30,
            requestKey: "cnt-2",
          },
        });
        assert.equal((c2.structuredContent as { errorCode?: string }).errorCode, "BUDGET_BLOCKED");
        assert.equal(execCalls, 2);

        // 4. safetyMargin=20 with projectLimit=40 -> effective allocatable = 20 < 40 -> BUDGET_BLOCKED
        const projD = db.upsertAliasProject({ projectAlias: "Proj-D-Margin" });
        approveFlowPolicy(db, projD.projectId, {
          accountAlias: "acct-d",
          projectLimit: 40,
          accountCycleLimit: 500,
          taskLimit: 100,
          safetyMargin: 20,
        });
        const d1 = await client.callTool({
          name: "hub_flow_video_t2v",
          arguments: {
            action: "run_t2v",
            projectId: projD.projectId,
            prompt: "margin blocked",
            authorizedMaxCredits: 40,
            requestKey: "margin-1",
          },
        });
        assert.equal((d1.structuredContent as { errorCode?: string }).errorCode, "BUDGET_BLOCKED");
        assert.equal(execCalls, 2);

        // 5. Timeout (outcome_unknown) keeps reserved credits held -> next call BUDGET_BLOCKED
        const projE = db.upsertAliasProject({ projectAlias: "Proj-E-Lifecycle" });
        approveFlowPolicy(db, projE.projectId, {
          accountAlias: "acct-e",
          projectLimit: 40,
          accountCycleLimit: 500,
          taskLimit: 100,
          safetyMargin: 0,
        });
        mode = "timeout";
        const e1 = await client.callTool({
          name: "hub_flow_video_t2v",
          arguments: {
            action: "run_t2v",
            projectId: projE.projectId,
            prompt: "timeout hold",
            authorizedMaxCredits: 40,
            requestKey: "timeout-hold-1",
          },
        });
        assert.equal(e1.isError, true);
        // Effective CLI cap for omni-1.2-flash 5s 720p 16:9 count=1 is 24 (<= authorizedMaxCredits 40)
        assert.equal(readUsage(db, projE.projectId, "acct-e", "flow_credits").projectReserved, 24);
        const e2 = await client.callTool({
          name: "hub_flow_video_t2v",
          arguments: {
            action: "run_t2v",
            projectId: projE.projectId,
            prompt: "blocked by held reserve",
            authorizedMaxCredits: 24,
            requestKey: "timeout-hold-2",
          },
        });
        assert.equal((e2.structuredContent as { errorCode?: string }).errorCode, "BUDGET_BLOCKED");
        assert.equal(execCalls, 3);

        // 6. CLI exit 45 (pre-submit rejected) releases reserved credits -> next valid call succeeds!
        const projF = db.upsertAliasProject({ projectAlias: "Proj-F-Release" });
        approveFlowPolicy(db, projF.projectId, {
          accountAlias: "acct-f",
          projectLimit: 40,
          accountCycleLimit: 500,
          taskLimit: 100,
          safetyMargin: 0,
        });
        mode = "exit45";
        const f1 = await client.callTool({
          name: "hub_flow_video_t2v",
          arguments: {
            action: "run_t2v",
            projectId: projF.projectId,
            prompt: "exit 45 release",
            authorizedMaxCredits: 40,
            requestKey: "release-1",
          },
        });
        assert.equal(f1.isError, true);
        assert.equal(readUsage(db, projF.projectId, "acct-f", "flow_credits").projectReserved, 0);
        mode = "ok_delay";
        const f2 = await client.callTool({
          name: "hub_flow_video_t2v",
          arguments: {
            action: "run_t2v",
            projectId: projF.projectId,
            prompt: "after release succeeds",
            authorizedMaxCredits: 40,
            requestKey: "release-2",
          },
        });
        assert.equal((f2.structuredContent as { ok?: boolean }).ok, true);
        assert.equal(readUsage(db, projF.projectId, "acct-f", "flow_credits").projectUsed, 24);
        assert.equal(readUsage(db, projF.projectId, "acct-f", "flow_credits").projectReserved, 0);
      } finally {
        await client.close();
        await server.close();
      }
    } finally {
      db.close();
      fs.rmSync(authDir, { recursive: true, force: true });
    }
  });

  it("blocks explicit refusal across all 4 tools even with stored preview confirmation, keeps requestKey unpoisoned, and preserves standing-policy omitted flags", async () => {
    const db = new HubDatabase(":memory:");
    const authDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r2-consent-"));
    try {
      const sourcePng = encodeValidPng(128, 96, 21);
      const sourceSha = createHash("sha256").update(sourcePng).digest("hex");
      const startImg = path.join(authDir, "start.png");
      fs.writeFileSync(startImg, sourcePng);

      const projectId = db.ensureGlobalToolboxProject().projectId;
      approveFlowPolicy(db, projectId, {
        accountAlias: "default",
        authDir,
        accountCycleLimit: 500,
        projectLimit: 500,
        taskLimit: 100,
      });

      let execCalls = 0;
      const fakeExecutor: FlowRealCliExecutor = {
        async run(req) {
          execCalls += 1;
          const outDir = req.argv[req.argv.indexOf("--out-dir") + 1]!;
          fs.mkdirSync(outDir, { recursive: true });
          fs.writeFileSync(
            path.join(outDir, "ok.mp4"),
            encodeValidMp4({ durationSeconds: 5, width: 1280, height: 720, seed: execCalls }),
          );
          const isI2v = req.argv[1] === "i2v";
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              media_id: `media_consent_${execCalls}`,
              out_file: "ok.mp4",
              credits_used: 24,
              settlement_status: "settled",
              referenced_input_sha256s: isI2v ? [sourceSha] : [],
            }),
            stderr: "",
            timedOut: false,
          };
        },
      };

      const service = new HubService({
        db,
        adapters: new AdapterRegistry([
          createColabAdapter({ runner: NOT_INSTALLED_COLAB_RUNNER }),
          createMockFlowAdapter(500),
          createAiStudioAdapter(),
        ]),
        flowVideoCliExecutablePath: "gflow-mock",
        flowVideoCliExecutor: fakeExecutor,
      });

      const server = createHubMcpServer({ service });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "r2-consent", version: "1.0.0" }, {});
      await server.connect(st);
      await client.connect(ct);
      try {
        const refusals = [
          { label: "cost_only", costConfirmed: false, executionApproved: true },
          { label: "exec_only", costConfirmed: true, executionApproved: false },
          { label: "both", costConfirmed: false, executionApproved: false },
        ] as const;

        // Multi-asset: create preview, mark stored preview cost_confirmed=1 & execution_approved=1,
        // and verify explicit false STILL blocks with CONFIRMATION_REQUIRED & 0 CLI calls!
        const commonMulti = {
          mode: "i2v",
          draftId: "draft-consent",
          prompt: "explicit refusal multi",
          assets: [{ role: "initial_frame", filePath: startImg, draftId: "draft-consent" }],
          authorizedInputDirs: [authDir],
          model: "omni-1.2-flash",
          durationSeconds: 5,
          resolution: "720p",
          aspect: "16:9",
          count: 1,
          authorizedMaxCredits: 40,
        };
        for (const tool of ["hub_flow_video_multi", "hub_app_flow_video_multi"] as const) {
          const callsBeforeTool = execCalls;
          const pre = await client.callTool({ name: tool, arguments: { action: "preview", ...commonMulti } });
          const previewId = (pre.structuredContent as { preview: { previewId: string } }).preview.previewId;
          db.getConnection()
            .prepare(
              `UPDATE flow_video_draft_previews
               SET cost_confirmed = 1, execution_approved = 1
               WHERE preview_id = ?`,
            )
            .run(previewId);

          const sharedKey = `consent-multi-${tool}`;
          for (const rf of refusals) {
            const res = await client.callTool({
              name: tool,
              arguments: {
                action: "run",
                ...commonMulti,
                previewId,
                costConfirmed: rf.costConfirmed,
                executionApproved: rf.executionApproved,
                requestKey: sharedKey,
              },
            });
            assert.equal(res.isError, true);
            assert.equal(
              (res.structuredContent as { errorCode?: string }).errorCode,
              "CONFIRMATION_REQUIRED",
              `${tool}/${rf.label} must reject with CONFIRMATION_REQUIRED`,
            );
            assert.equal(execCalls, callsBeforeTool);
          }

          // Valid retry reusing EXACT SAME requestKey succeeds!
          const okRes = await client.callTool({
            name: tool,
            arguments: {
              action: "run",
              ...commonMulti,
              previewId,
              costConfirmed: true,
              executionApproved: true,
              requestKey: sharedKey,
            },
          });
          assert.equal((okRes.structuredContent as { ok?: boolean }).ok, true);
        }

        const callsAfterMulti = execCalls;
        assert.equal(callsAfterMulti, 2);

        // Text-to-video: both tools block all 3 explicit refusal combos without poisoning requestKey
        for (const tool of ["hub_flow_video_t2v", "hub_app_flow_video_t2v"] as const) {
          const callsBeforeTool = execCalls;
          const sharedKey = `consent-t2v-${tool}`;
          for (const rf of refusals) {
            const res = await client.callTool({
              name: tool,
              arguments: {
                action: "run_t2v",
                prompt: "explicit refusal t2v",
                authorizedMaxCredits: 40,
                costConfirmed: rf.costConfirmed,
                executionApproved: rf.executionApproved,
                requestKey: sharedKey,
              },
            });
            assert.equal(res.isError, true);
            assert.equal(
              (res.structuredContent as { errorCode?: string }).errorCode,
              "CONFIRMATION_REQUIRED",
              `${tool}/${rf.label} must reject with CONFIRMATION_REQUIRED`,
            );
            assert.equal(execCalls, callsBeforeTool);
          }

          const okRes = await client.callTool({
            name: tool,
            arguments: {
              action: "run_t2v",
              prompt: "explicit refusal t2v",
              authorizedMaxCredits: 40,
              costConfirmed: true,
              executionApproved: true,
              requestKey: sharedKey,
            },
          });
          assert.equal((okRes.structuredContent as { ok?: boolean }).ok, true);
        }
        assert.equal(execCalls, callsAfterMulti + 2);

        // Standing-policy Agent autonomous execution with omitted flags (undefined) STILL succeeds!
        const autoRes = await client.callTool({
          name: "hub_flow_video_t2v",
          arguments: {
            action: "run_t2v",
            prompt: "standing policy omitted flags",
            authorizedMaxCredits: 40,
            requestKey: "consent-t2v-omitted-standing-ok",
          },
        });
        assert.equal((autoRes.structuredContent as { ok?: boolean }).ok, true);
        assert.equal(execCalls, callsAfterMulti + 3);
      } finally {
        await client.close();
        await server.close();
      }
    } finally {
      db.close();
      fs.rmSync(authDir, { recursive: true, force: true });
    }
  });
});
