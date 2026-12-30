import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { recordControlledVerificationEvidenceForTest } from "../../src/adapters/colab/start-eligibility.js";
import { HubDatabase } from "../../src/storage/index.js";
import { HUB_ERROR_CODES, type HubSnapshot, type PlanPreviewResult } from "../../src/shared/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const serverEntryPath = path.join(repoRoot, "build", "plugin", "bin", "ai-hub-server.mjs");

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFakeColabCli(dir: string, logPath: string): string {
  const cliScript = path.join(dir, "fake-colab-cli.mjs");
  fs.writeFileSync(
    cliScript,
    [
      'import fs from "node:fs";',
      `const logPath = ${JSON.stringify(logPath)};`,
      'fs.appendFileSync(logPath, JSON.stringify({ argv: process.argv.slice(2), ts: new Date().toISOString() }) + "\\n", "utf-8");',
      'const args = process.argv.slice(2);',
      'if (args.includes("--version") || args[0] === "version") { console.log("Version: 0.9.0-test"); process.exit(0); }',
      'if (args[0] === "sessions" || args.includes("list")) { console.log(JSON.stringify({ sessions: [] })); process.exit(0); }',
      'if (args[0] === "usage") { console.log(JSON.stringify({ compute_units_remaining: 50, burn_rate_cu_per_hour: 0 })); process.exit(0); }',
      'console.log(JSON.stringify({ ok: true }));',
      "",
    ].join("\n"),
    "utf-8",
  );
  return cliScript;
}

async function connectServer(dataDir: string, extraEnv: Record<string, string>) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverEntryPath, `--data-dir=${dataDir}`],
    env: {
      PATH: process.env.PATH ?? "",
      USERPROFILE: dataDir,
      HOME: dataDir,
      AI_HUB_DATA_DIR: dataDir,
      ...extraEnv,
    },
    stderr: "pipe",
  });
  const client = new Client({ name: "v02-stdio-test", version: "1.0.0" });
  await client.connect(transport);
  return { client, transport };
}

function readColabMutationCalls(logPath: string): Array<{ argv: string[] }> {
  if (!fs.existsSync(logPath)) {
    return [];
  }
  const lines = fs
    .readFileSync(logPath, "utf-8")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const readOnlyCmds = new Set(["--version", "-V", "version", "sessions", "usage", "status", "auth", "whoami", "list", "--help"]);
  return lines
    .map((l) => JSON.parse(l) as { argv: string[] })
    .filter((entry) => {
      const first = entry.argv[0] ?? "";
      return !readOnlyCmds.has(first);
    });
}

function getStructured<T>(result: { structuredContent?: unknown }): T {
  assert.ok(result.structuredContent && typeof result.structuredContent === "object");
  return result.structuredContent as T;
}

function getText(result: { content?: unknown }): string {
  const items = Array.isArray(result.content) ? result.content : [];
  return items
    .filter((i): i is { type: "text"; text: string } => typeof i === "object" && i !== null && (i as { type?: string }).type === "text")
    .map((i) => i.text)
    .join("\n");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("V02 execution channel truth & anti-mock-mis-submit (stdio MCP)", () => {
  it("keeps simulated demo steps at zero real CLI calls even when real Colab CLI is configured, and detects mixed plans", async () => {
    const tmp = createTempDir("ai-hub-v02-stdio-");
    const dataDir = path.join(tmp, "data");
    const logPath = path.join(tmp, "colab-calls.jsonl");
    const scriptPath = path.join(tmp, "script.py");
    fs.writeFileSync(scriptPath, "print('hello')\n", "utf-8");
    const fakeCli = writeFakeColabCli(tmp, logPath);

    const { client } = await connectServer(dataDir, {
      AI_HUB_COLAB_CLI_PATH: fakeCli,
      AI_HUB_COLAB_VERIFY_MODE: "controlled_fake_cli",
      AI_HUB_COLAB_TARGET_PLATFORM: "linux",
    });

    try {
      const openRes = await client.callTool({
        name: "hub_open",
        arguments: { projectAlias: "v02-stdio-proj" },
      });
      const openSnap = getStructured<HubSnapshot>(openRes);
      const projectId = openSnap.activeProject!.projectId;
      {
        const seedDb = new HubDatabase(dataDir);
        recordControlledVerificationEvidenceForTest(seedDb, {
          projectId,
          accountAlias: "acct-v02",
          executablePath: fakeCli,
          cliVersion: "0.9.0-test",
          verificationMode: "controlled_fake_cli",
        });
        seedDb.close();
      }

      const proposeRes = await client.callTool({
        name: "hub_policy",
        arguments: {
          action: "propose",
          projectId,
          reason: "V02 stdio policy",
          changes: {
            accountAlias: "acct-v02",
            allowedPlatforms: ["colab", "flow", "aistudio"],
            allowedActions: [
              "colab:inspect",
              "colab:run_script",
              "flow:generate_image",
              "aistudio:analyze",
            ],
            addApprovedScripts: [{ path: scriptPath, label: "v02-py", platform: "colab" }],
            colab: {
              cu: { accountCycleLimit: 50, projectLimit: 50, taskLimit: 20, safetyMargin: 1 },
              durationMinutes: { accountCycleLimit: 120, projectLimit: 120, taskLimit: 60 },
              maxConcurrentRuntimes: 1,
              allowMixedBalancePool: true,
              allowedHardware: ["cpu"],
              windowsExecutionVerified: true,
            },
            flow: {
              flowCredits: { accountCycleLimit: 50, projectLimit: 50, taskLimit: 20 },
              imageCount: { accountCycleLimit: 10, projectLimit: 10, taskLimit: 5 },
              allowedCreditPools: ["daily_flow_credits"],
            },
            aistudio: {
              modelLimits: {
                "gemini-2.5-pro": { accountCycleLimit: 10, projectLimit: 10, taskLimit: 5 },
              },
            },
          },
        },
      });
      const proposeData = getStructured<{
        result: { proposal: { proposalId: string; basePolicyVersion: number } };
      }>(proposeRes);

      // Hydrate challengeToken via app-only poll (matching real panel flow)
      const pollRes = await client.callTool({ name: "hub_app_poll", arguments: { refresh: true } });
      const pollSnap = getStructured<{ snapshot: HubSnapshot }>(pollRes).snapshot;
      const pending = pollSnap.policy.pendingProposals[0]!;

      const confirmRes = await client.callTool({
        name: "hub_app_confirm_policy",
        arguments: {
          projectId,
          proposalId: proposeData.result.proposal.proposalId,
          basePolicyVersion: proposeData.result.proposal.basePolicyVersion,
          challengeToken: pending.challengeToken,
          decision: "approve",
        },
      });
      const policyVersion = getStructured<{ result: { policyVersion: number } }>(confirmRes).result.policyVersion;

      // Clear any read-only CLI probe calls from hub_open before testing simulated isolation
      if (fs.existsSync(logPath)) {
        fs.unlinkSync(logPath);
      }

      // 1. Simulated demo plan with REAL Colab CLI configured -> ZERO real CLI invocations!
      const simPlanRes = await client.callTool({
        name: "hub_plan",
        arguments: {
          projectId,
          goal: "纯模拟演示（已配置真实 Colab CLI 但必须零真实调用）",
          steps: [
            {
              stepId: "demo_colab",
              title: "Colab 演示步骤",
              platform: "colab",
              action: "colab:run_script",
              executionChannel: "simulated",
              scriptId: pollSnap.policy.approvedScripts[0]?.scriptId ??
                getStructured<{ result: { policy: { approvedScripts: Array<{ scriptId: string }> } } }>(confirmRes).result.policy.approvedScripts[0]!.scriptId,
              hardware: "cpu",
              maxDurationMinutes: 5,
              cuRateUpperBound: 1,
            },
          ],
        },
      });
      const simPlan = getStructured<{ plan: PlanPreviewResult }>(simPlanRes).plan;
      assert.equal(simPlan.canDispatch, true);
      assert.equal(simPlan.executionTruth?.overallMode, "simulated_only");
      assert.equal(simPlan.executionTruth?.mayIncurRealCharge, false);
      assert.equal(simPlan.zeroSpendAudit.uploads, 0);
      assert.equal(simPlan.zeroSpendAudit.reservations, 0);
      assert.equal(simPlan.zeroSpendAudit.realSubmissions, 0);
      assert.equal(simPlan.zeroSpendAudit.jobsCreated, 0);
      assert.equal(simPlan.zeroSpendAudit.externalCalls, 0);
      assert.deepEqual(
        readColabMutationCalls(logPath),
        [],
        "hub_plan must not invoke any mutating Colab CLI command",
      );

      const simSubmitRes = await client.callTool({
        name: "hub_submit",
        arguments: {
          projectId,
          planId: simPlan.planId,
          policyVersion,
          requestKey: "v02-stdio-sim-only",
        },
      });
      const simSubmit = getStructured<{ result: { job: { status: string; safetyAudit: { executionMode: string; externalRealCalls: number } } } }>(simSubmitRes).result;
      assert.equal(simSubmit.job.status, "completed");
      assert.equal(simSubmit.job.safetyAudit.executionMode, "simulated");
      assert.equal(simSubmit.job.safetyAudit.externalRealCalls, 0);
      assert.deepEqual(
        readColabMutationCalls(logPath),
        [],
        "Simulated demo step must NEVER invoke real Colab CLI",
      );

      // 2. Mixed plan (AI Studio web_handoff + Colab real colab_cli + Flow simulated)
      const approvedScriptId = getStructured<{
        result: { policy: { approvedScripts: Array<{ scriptId: string }> } };
      }>(confirmRes).result.policy.approvedScripts[0]!.scriptId;

      const mixedPlanRes = await client.callTool({
        name: "hub_plan",
        arguments: {
          projectId,
          goal: "混合三渠道预检（接手+真实+模拟）",
          steps: [
            {
              stepId: "s_ai_handoff",
              title: "AI Studio 人工接手",
              platform: "aistudio",
              action: "aistudio:analyze",
              handoffMode: "manual_handoff",
              modelId: "gemini-2.5-pro",
              billingStatus: "free_playground_verified",
            },
            {
              stepId: "s_colab_real",
              title: "Colab 真实 CLI",
              platform: "colab",
              action: "colab:run_script",
              executionChannel: "colab_cli",
              scriptId: approvedScriptId,
              hardware: "cpu",
              maxDurationMinutes: 5,
              cuRateUpperBound: 1,
            },
            {
              stepId: "s_flow_sim",
              title: "Flow 模拟演示",
              platform: "flow",
              action: "flow:generate_image",
              executionChannel: "simulated",
              count: 1,
              creditPool: "daily_flow_credits",
              creditsPerItemUpperBound: 2,
            },
          ],
        },
      });
      const mixedPlan = getStructured<{ plan: PlanPreviewResult }>(mixedPlanRes).plan;
      const mixedText = getText(mixedPlanRes);
      assert.equal(mixedPlan.executionTruth?.overallMode, "mixed");
      assert.equal(mixedPlan.executionTruth?.mayIncurRealCharge, true);
      assert.equal(mixedPlan.executionTruth?.handoffStepCount, 1);
      assert.equal(mixedPlan.executionTruth?.realExecStepCount, 1);
      assert.equal(mixedPlan.executionTruth?.simulatedStepCount, 1);
      assert.match(mixedText, /混合渠道/);
      assert.match(mixedText, /网页人工接手/);
      assert.match(mixedText, /真实执行/);
      assert.match(mixedText, /模拟演示/);
      assert.match(mixedText, /可能产生真实扣用：是/);
      assert.deepEqual(
        readColabMutationCalls(logPath),
        [],
        "Mixed hub_plan must remain strictly zero-spend",
      );

      // 3. Plan-to-submit channel disappearance -> restart server WITHOUT AI_HUB_COLAB_CLI_PATH and verify HARD BLOCK!
      await client.close();

      const degraded = await connectServer(dataDir, {
        AI_HUB_COLAB_TARGET_PLATFORM: "linux",
        // NOTE: AI_HUB_COLAB_CLI_PATH intentionally omitted to simulate real channel disappearing!
      });
      try {
        const blockedRes = await degraded.client.callTool({
          name: "hub_submit",
          arguments: {
            projectId,
            planId: mixedPlan.planId,
            policyVersion,
            requestKey: "v02-stdio-degraded-block",
          },
        });
        const blockedData = getStructured<{
          result: {
            blocked: boolean;
            job: { status: string; blockedCode: string; safetyAudit: { externalRealCalls: number; paidApiFallbacks: number } };
          };
        }>(blockedRes).result;
        assert.equal(blockedData.blocked, true);
        assert.equal(blockedData.job.status, "blocked");
        assert.equal(blockedData.job.blockedCode, HUB_ERROR_CODES.CHANNEL_UNAVAILABLE);
        assert.equal(blockedData.job.safetyAudit.externalRealCalls, 0);
        assert.equal(blockedData.job.safetyAudit.paidApiFallbacks, 0);
        assert.deepEqual(readColabMutationCalls(logPath), []);
      } finally {
        await degraded.client.close();
      }
    } finally {
      await client.close().catch(() => undefined);
    }
  });

  it("blocks submit when AI Studio identity mismatches or paid billing risk appears after planning", async () => {
    const tmp = createTempDir("ai-hub-v02-aistudio-");
    const dataDir = path.join(tmp, "data");

    const { client } = await connectServer(dataDir, {});
    try {
      const openRes = await client.callTool({
        name: "hub_open",
        arguments: { projectAlias: "v02-ai-proj" },
      });
      const projectId = getStructured<HubSnapshot>(openRes).activeProject!.projectId;

      const proposeRes = await client.callTool({
        name: "hub_policy",
        arguments: {
          action: "propose",
          projectId,
          reason: "V02 AI Studio policy",
          changes: {
            accountAlias: "acct-owner",
            allowedPlatforms: ["aistudio"],
            allowedActions: ["aistudio:analyze"],
            aistudio: {
              modelLimits: {
                "gemini-2.5-pro": { accountCycleLimit: 10, projectLimit: 10, taskLimit: 5 },
              },
            },
          },
        },
      });
      const prop = getStructured<{
        result: { proposal: { proposalId: string; basePolicyVersion: number } };
      }>(proposeRes).result.proposal;
      const pollSnap = getStructured<{ snapshot: HubSnapshot }>(
        await client.callTool({ name: "hub_app_poll", arguments: { refresh: true } }),
      ).snapshot;
      const confirmRes = await client.callTool({
        name: "hub_app_confirm_policy",
        arguments: {
          projectId,
          proposalId: prop.proposalId,
          basePolicyVersion: prop.basePolicyVersion,
          challengeToken: pollSnap.policy.pendingProposals[0]!.challengeToken,
          decision: "approve",
        },
      });
      const policyVersion = getStructured<{ result: { policyVersion: number } }>(confirmRes).result.policyVersion;

      // Sync clean free playground observation matching policy account
      await client.callTool({
        name: "hub_handoff",
        arguments: {
          action: "sync_observation",
          projectId,
          expectedAccountAlias: "acct-owner",
          accountAlias: "acct-owner",
          selectedModel: "gemini-2.5-pro",
          pageMode: "playground_normal",
          billingIndicator: "free_tier",
        },
      });

      const planRes = await client.callTool({
        name: "hub_plan",
        arguments: {
          projectId,
          goal: "AI Studio 网页人工接手计划",
          steps: [
            {
              stepId: "s_ai",
              title: "分析参考图",
              platform: "aistudio",
              action: "aistudio:analyze",
              handoffMode: "manual_handoff",
              modelId: "gemini-2.5-pro",
            },
          ],
        },
      });
      const plan = getStructured<{ plan: PlanPreviewResult }>(planRes).plan;
      assert.equal(plan.canDispatch, true);
      assert.equal(plan.executionTruth?.overallMode, "web_handoff");

      // Now mutate observation to a DIFFERENT account before submit!
      await client.callTool({
        name: "hub_handoff",
        arguments: {
          action: "sync_observation",
          projectId,
          expectedAccountAlias: "acct-owner",
          accountAlias: "acct-other",
          accountChanged: true,
          selectedModel: "gemini-2.5-pro",
          pageMode: "playground_normal",
          billingIndicator: "free_tier",
        },
      });

      const blockedRes = await client.callTool({
        name: "hub_submit",
        arguments: {
          projectId,
          planId: plan.planId,
          policyVersion,
          requestKey: "v02-ai-mismatch-submit",
        },
      });
      const blockedResult = getStructured<{
        result: {
          blocked: boolean;
          job: { status: string; blockedCode: string; safetyAudit: { externalRealCalls: number; paidApiFallbacks: number } };
        };
      }>(blockedRes).result;
      assert.equal(blockedResult.blocked, true);
      assert.equal(blockedResult.job.status, "blocked");
      assert.equal(blockedResult.job.blockedCode, HUB_ERROR_CODES.ACCOUNT_MISMATCH);
      assert.equal(blockedResult.job.safetyAudit.externalRealCalls, 0);
      assert.equal(blockedResult.job.safetyAudit.paidApiFallbacks, 0);
    } finally {
      await client.close();
    }
  });
});
