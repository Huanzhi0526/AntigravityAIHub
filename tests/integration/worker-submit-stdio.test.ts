import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps";
import {
  detectSensitivePatterns,
  type HubSnapshot,
  type JobArtifactView,
  type JobDetailView,
  type PlanPreviewResult,
} from "../../src/shared/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const serverEntryPath = path.join(repoRoot, "build", "plugin", "bin", "ai-hub-server.mjs");

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function buildIsolatedOfflineEnv(isolatedHome: string): Record<string, string> {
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
  return clean;
}

async function connectServer(dataDir: string, cwd: string, clientName: string) {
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
    env: buildIsolatedOfflineEnv(cwd),
    stderr: "pipe",
  });
  await client.connect(transport);
  return { client, transport };
}

function getTextContent(result: { content?: unknown }): string {
  const blocks = Array.isArray(result.content) ? result.content : [];
  const textBlock = blocks.find(
    (b): b is { type: "text"; text: string } =>
      typeof b === "object" && b !== null && (b as { type?: string }).type === "text",
  );
  return textBlock?.text ?? "";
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
  assert.equal(propRes.isError, false, `Policy propose failed: ${getTextContent(propRes)}`);
  const propStructured = propRes.structuredContent as {
    result: {
      applied: boolean;
      policyVersion: number;
      proposal?: { proposalId: string; basePolicyVersion: number };
    };
    snapshot: HubSnapshot;
  };
  if (propStructured.result.applied) {
    return { policyVersion: propStructured.result.policyVersion, snapshot: propStructured.snapshot };
  }
  const proposal = propStructured.result.proposal!;
  const pollRes = await client.callTool({
    name: "hub_app_poll",
    arguments: { sessionId: params.sessionId, refresh: true },
  });
  const pollSnap = (pollRes.structuredContent as { snapshot: HubSnapshot }).snapshot;
  const matched = pollSnap.policy.pendingProposals.find(
    (p) => p.proposalId === proposal.proposalId,
  );
  assert.ok(matched?.challengeToken, "App-only poll must provide challengeToken");

  const confirmRes = await client.callTool({
    name: "hub_app_confirm_policy",
    arguments: {
      projectId: params.projectId,
      sessionId: params.sessionId,
      proposalId: proposal.proposalId,
      basePolicyVersion: proposal.basePolicyVersion,
      challengeToken: matched.challengeToken,
      decision: "approve",
    },
  });
  assert.equal(confirmRes.isError, false, `Policy confirm failed: ${getTextContent(confirmRes)}`);
  const confirmStructured = confirmRes.structuredContent as {
    result: { policyVersion: number };
    snapshot: HubSnapshot;
  };
  return {
    policyVersion: confirmStructured.result.policyVersion,
    snapshot: confirmStructured.snapshot,
  };
}

describe("T06 Standalone MCP Server stdio integration: dual-process concurrent budget race, pre-dispatch blocking, idempotency, jobs/artifacts, and restart persistence", () => {
  it("serializes two independent MCP server processes racing for shared account budget (cap 8, used 4, reserved 2 -> two concurrent requests of 2 allow at most one)", async () => {
    const dataDir = createTempDir("ai-hub-t06-race-data-");
    const isolatedCwd = createTempDir("ai-hub-t06-race-cwd-");
    const wsA = path.join(isolatedCwd, "proj-alpha");
    const wsB = path.join(isolatedCwd, "proj-beta");
    fs.mkdirSync(wsA, { recursive: true });
    fs.mkdirSync(wsB, { recursive: true });

    const proc1 = await connectServer(dataDir, isolatedCwd, "mcp-client-alpha");
    const proc2 = await connectServer(dataDir, isolatedCwd, "mcp-client-beta");

    try {
      // Verify hub_submit, hub_jobs, hub_artifacts tools are registered & visible to both model and app
      const toolsRes = await proc1.client.listTools();
      for (const toolName of ["hub_submit", "hub_jobs", "hub_artifacts"]) {
        const tool = toolsRes.tools.find((t) => t.name === toolName);
        assert.ok(tool, `${toolName} must be registered`);
        assert.deepEqual(
          (tool._meta as { ui?: { visibility?: string[] } })?.ui?.visibility,
          ["model", "app"],
        );
      }

      // Open Project Alpha on Process 1 & Project Beta on Process 2
      const openA = await proc1.client.callTool({
        name: "hub_open",
        arguments: { workspacePath: wsA, projectAlias: "并发项目甲", sessionId: "sess-p1" },
      });
      const projectAId = (openA.structuredContent as unknown as HubSnapshot).activeProject!.projectId;

      const openB = await proc2.client.callTool({
        name: "hub_open",
        arguments: { workspacePath: wsB, projectAlias: "并发项目乙", sessionId: "sess-p2" },
      });
      const projectBId = (openB.structuredContent as unknown as HubSnapshot).activeProject!.projectId;

      // Authorize shared account "双进程共享主号" with Flow daily cap = 8, safetyMargin = 0
      const { policyVersion: verA } = await proposeAndConfirmPolicy(proc1.client, {
        projectId: projectAId,
        sessionId: "sess-p1",
        reason: "设定双进程并发共享账号上限 8 积分",
        changes: {
          accountAlias: "双进程共享主号",
          allowedPlatforms: ["flow"],
          allowedActions: ["flow:generate_image"],
          flow: {
            flowCredits: { accountCycleLimit: 8, projectLimit: 8, taskLimit: 8, safetyMargin: 0 },
            imageCount: { accountCycleLimit: 20, projectLimit: 10, taskLimit: 10, safetyMargin: 0 },
            allowedCreditPools: ["daily_flow_credits"],
          },
        },
      });

      const { policyVersion: verB } = await proposeAndConfirmPolicy(proc2.client, {
        projectId: projectBId,
        sessionId: "sess-p2",
        reason: "项目乙绑定同一共享账号",
        changes: {
          accountAlias: "双进程共享主号",
          allowedPlatforms: ["flow"],
          allowedActions: ["flow:generate_image"],
          flow: {
            flowCredits: { projectLimit: 8, taskLimit: 8, safetyMargin: 0 },
            imageCount: { projectLimit: 10, taskLimit: 10, safetyMargin: 0 },
            allowedCreditPools: ["daily_flow_credits"],
          },
        },
      });

      // Step 1: Settle 4 real Flow credits through hub_plan + hub_submit -> accountUsed = 4
      const seedUsedPlanRes = await proc1.client.callTool({
        name: "hub_plan",
        arguments: {
          projectId: projectAId,
          sessionId: "sess-p1",
          goal: "自然消费 4 积分达到已用 4",
          steps: [
            {
              stepId: "seed_used_4",
              title: "先期 2 张参考图（4 积分）",
              platform: "flow",
              action: "flow:generate_image",
              count: 2,
              creditPool: "daily_flow_credits",
              creditsPerItemUpperBound: 2,
            },
          ],
        },
      });
      const seedUsedPlan = (seedUsedPlanRes.structuredContent as { plan: PlanPreviewResult }).plan;
      const seedUsedSub = await proc1.client.callTool({
        name: "hub_submit",
        arguments: {
          projectId: projectAId,
          sessionId: "sess-p1",
          planId: seedUsedPlan.planId,
          policyVersion: verA,
          requestKey: "seed-used-4-credits",
        },
      });
      assert.equal(seedUsedSub.isError, false);
      assert.equal((seedUsedSub.structuredContent as { job: JobDetailView }).job.status, "completed");

      // Step 2: Hold 2 in-flight reserved credits via unknown_submission -> accountReserved = 2
      const seedResPlanRes = await proc1.client.callTool({
        name: "hub_plan",
        arguments: {
          projectId: projectAId,
          sessionId: "sess-p1",
          goal: "产生 2 积分在途未结算预留",
          steps: [
            {
              stepId: "seed_reserved_2",
              title: "在途待对账生图（2 积分）",
              platform: "flow",
              action: "flow:generate_image",
              count: 1,
              creditPool: "daily_flow_credits",
              creditsPerItemUpperBound: 2,
            },
          ],
        },
      });
      const seedResPlan = (seedResPlanRes.structuredContent as { plan: PlanPreviewResult }).plan;
      const seedResSub = await proc1.client.callTool({
        name: "hub_submit",
        arguments: {
          projectId: projectAId,
          sessionId: "sess-p1",
          planId: seedResPlan.planId,
          policyVersion: verA,
          requestKey: "seed-reserved-2-credits",
          simulation: {
            stepOverrides: {
              seed_reserved_2: { outcome: "unknown_submission" },
            },
          },
        },
      });
      assert.equal(seedResSub.isError, false);
      assert.equal((seedResSub.structuredContent as { job: JobDetailView }).job.status, "reconciling");

      // Verify exact pre-race state across BOTH independent processes: cap 8, used 4, reserved 2, allocatable 2
      const statusCheck = await proc2.client.callTool({
        name: "hub_status",
        arguments: { projectId: projectBId, sessionId: "sess-p2" },
      });
      const flowBeforeRace = (statusCheck.structuredContent as unknown as HubSnapshot).policy.budgets.find(
        (b) => b.platform === "flow" && b.unitKey === "flow_credits",
      );
      assert.equal(flowBeforeRace?.accountCycleLimitMinor, 8);
      assert.equal(flowBeforeRace?.accountUsedMinor, 4);
      assert.equal(flowBeforeRace?.accountReservedMinor, 2);
      assert.equal(flowBeforeRace?.allocatableMinor, 2);

      // Step 3: Prepare two 2-credit plans (one on Process 1 / Project A, one on Process 2 / Project B)
      const racePlanARes = await proc1.client.callTool({
        name: "hub_plan",
        arguments: {
          projectId: projectAId,
          sessionId: "sess-p1",
          goal: "进程 1 并发申请 2 积分",
          steps: [
            {
              stepId: "race_a",
              title: "甲并发 2 积分",
              platform: "flow",
              action: "flow:generate_image",
              count: 1,
              creditPool: "daily_flow_credits",
              creditsPerItemUpperBound: 2,
            },
          ],
        },
      });
      const racePlanA = (racePlanARes.structuredContent as { plan: PlanPreviewResult }).plan;

      const racePlanBRes = await proc2.client.callTool({
        name: "hub_plan",
        arguments: {
          projectId: projectBId,
          sessionId: "sess-p2",
          goal: "进程 2 并发申请 2 积分",
          steps: [
            {
              stepId: "race_b",
              title: "乙并发 2 积分",
              platform: "flow",
              action: "flow:generate_image",
              count: 1,
              creditPool: "daily_flow_credits",
              creditsPerItemUpperBound: 2,
            },
          ],
        },
      });
      const racePlanB = (racePlanBRes.structuredContent as { plan: PlanPreviewResult }).plan;
      assert.equal(racePlanA.canDispatch, true);
      assert.equal(racePlanB.canDispatch, true);

      // Step 4: Fire BOTH hub_submit calls simultaneously across TWO OS processes hitting the same SQLite DB!
      const [subA, subB] = await Promise.all([
        proc1.client.callTool({
          name: "hub_submit",
          arguments: {
            projectId: projectAId,
            sessionId: "sess-p1",
            planId: racePlanA.planId,
            policyVersion: verA,
            requestKey: "dual-proc-race-alpha",
            simulation: { stepOverrides: { race_a: { delayMs: 120 } } },
          },
        }),
        proc2.client.callTool({
          name: "hub_submit",
          arguments: {
            projectId: projectBId,
            sessionId: "sess-p2",
            planId: racePlanB.planId,
            policyVersion: verB,
            requestKey: "dual-proc-race-beta",
            simulation: { stepOverrides: { race_b: { delayMs: 120 } } },
          },
        }),
      ]);

      assert.equal(subA.isError, false);
      assert.equal(subB.isError, false);
      const jobA = (subA.structuredContent as { job: JobDetailView }).job;
      const jobB = (subB.structuredContent as { job: JobDetailView }).job;

      const winners = [jobA, jobB].filter((j) => j.status === "completed");
      const losers = [jobA, jobB].filter((j) => j.status === "blocked");
      assert.equal(winners.length, 1, "Dual-process SQLite race MUST allow strictly ONE request");
      assert.equal(losers.length, 1, "Dual-process SQLite race MUST block the competing request");
      assert.equal(losers[0]!.blockedCode, "BUDGET_BLOCKED");
      assert.equal(losers[0]!.ledgerEntries.length, 0);

      // Verify post-race shared account totals across both processes
      const finalStatus = await proc1.client.callTool({
        name: "hub_status",
        arguments: { projectId: projectAId, sessionId: "sess-p1" },
      });
      const flowAfterRace = (finalStatus.structuredContent as unknown as HubSnapshot).policy.budgets.find(
        (b) => b.platform === "flow" && b.unitKey === "flow_credits",
      );
      assert.equal(flowAfterRace?.accountUsedMinor, 6);
      assert.equal(flowAfterRace?.accountReservedMinor, 2);
      assert.equal(flowAfterRace?.allocatableMinor, 0);
    } finally {
      await proc1.client.close();
      await proc1.transport.close();
      await proc2.client.close();
      await proc2.transport.close();
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      fs.rmSync(isolatedCwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("verifies full 3-platform simulated autonomy, idempotency & conflict, price spike (2 -> 5), mid-run tighten & revoke, pre-submit release, jobs/artifacts pagination, isolation, and restart recovery", async () => {
    const dataDir = createTempDir("ai-hub-t06-e2e-data-");
    const isolatedCwd = createTempDir("ai-hub-t06-e2e-cwd-");
    const wsA = path.join(isolatedCwd, "ws-e2e-a");
    const wsB = path.join(isolatedCwd, "ws-e2e-b");
    const inputsA = path.join(wsA, "assets");
    const scriptsA = path.join(wsA, "scripts");
    fs.mkdirSync(inputsA, { recursive: true });
    fs.mkdirSync(scriptsA, { recursive: true });
    fs.mkdirSync(wsB, { recursive: true });

    const heroPng = path.join(inputsA, "hero.png");
    const trainScript = path.join(scriptsA, "train_smoke.py");
    fs.writeFileSync(heroPng, "png-bytes", "utf-8");
    fs.writeFileSync(trainScript, "print('smoke')\n", "utf-8");

    let projectAId = "";
    let projectBId = "";
    let fullJobId = "";

    try {
      const { client, transport } = await connectServer(dataDir, isolatedCwd, "mcp-client-e2e");
      try {
        const openA = await client.callTool({
          name: "hub_open",
          arguments: { workspacePath: wsA, projectAlias: "全流程项目甲", sessionId: "sess-a" },
        });
        projectAId = (openA.structuredContent as unknown as HubSnapshot).activeProject!.projectId;

        const openB = await client.callTool({
          name: "hub_open",
          arguments: { workspacePath: wsB, projectAlias: "全流程项目乙", sessionId: "sess-b" },
        });
        projectBId = (openB.structuredContent as unknown as HubSnapshot).activeProject!.projectId;

        const { policyVersion: v1, snapshot: snapV1 } = await proposeAndConfirmPolicy(client, {
          projectId: projectAId,
          sessionId: "sess-a",
          reason: "授权三平台模拟自主执行预算",
          changes: {
            accountAlias: "集成验收主号",
            allowedPlatforms: ["colab", "flow", "aistudio"],
            allowedActions: ["colab:run_script", "flow:generate_image", "aistudio:analyze"],
            addAllowedInputDirs: [{ path: inputsA, label: "角色素材" }],
            addApprovedScripts: [{ path: trainScript, label: "train_smoke.py", platform: "colab" }],
            colab: {
              cu: { accountCycleLimit: 20, projectLimit: 20, taskLimit: 5, safetyMargin: 0 },
              durationMinutes: { accountCycleLimit: 180, projectLimit: 180, taskLimit: 45, safetyMargin: 0 },
              maxConcurrentRuntimes: 1,
            },
            flow: {
              flowCredits: { accountCycleLimit: 30, projectLimit: 30, taskLimit: 10, safetyMargin: 0 },
              imageCount: { accountCycleLimit: 30, projectLimit: 30, taskLimit: 10, safetyMargin: 0 },
              allowedCreditPools: ["daily_flow_credits"],
            },
            aistudio: {
              modelLimits: {
                "gemini-2.5-pro": { accountCycleLimit: 20, projectLimit: 20, taskLimit: 5, safetyMargin: 0 },
              },
            },
          },
        });
        const scriptId = snapV1.policy.approvedScripts[0]!.scriptId;

        // 1. Plan & autonomously run 3-platform workflow without per-step prompts
        const planRes = await client.callTool({
          name: "hub_plan",
          arguments: {
            projectId: projectAId,
            sessionId: "sess-a",
            goal: "三平台自主执行：AI Studio -> Flow 2 张图 -> Colab 试跑",
            outputDir: "AIHub/outputs/e2e-run",
            steps: [
              {
                stepId: "s_ai",
                title: "AI Studio 特征提取",
                platform: "aistudio",
                action: "aistudio:analyze",
                modelId: "gemini-2.5-pro",
                submissionCount: 1,
                billingStatus: "free_playground_verified",
                inputs: [heroPng],
              },
              {
                stepId: "s_flow",
                title: "Flow 生成 2 张参考图",
                platform: "flow",
                action: "flow:generate_image",
                dependsOn: ["s_ai"],
                count: 2,
                creditPool: "daily_flow_credits",
                creditsPerItemUpperBound: 2,
                inputs: [heroPng],
              },
              {
                stepId: "s_colab",
                title: "Colab 试跑 30 分钟",
                platform: "colab",
                action: "colab:run_script",
                dependsOn: ["s_flow"],
                scriptId,
                hardware: "t4",
                maxDurationMinutes: 30,
                cuRateUpperBound: 2,
                concurrency: 1,
              },
            ],
          },
        });
        const plan = (planRes.structuredContent as { plan: PlanPreviewResult }).plan;
        assert.equal(plan.canDispatch, true);

        const subRes = await client.callTool({
          name: "hub_submit",
          arguments: {
            projectId: projectAId,
            sessionId: "sess-a",
            planId: plan.planId,
            policyVersion: v1,
            requestKey: "e2e-full-key-01",
          },
        });
        assert.equal(subRes.isError, false);
        const subData = subRes.structuredContent as {
          result: { idempotentReplay: boolean; job: JobDetailView };
          snapshot: HubSnapshot;
        };
        fullJobId = subData.result.job.jobId;
        assert.equal(subData.result.idempotentReplay, false);
        assert.equal(subData.result.job.status, "completed");
        assert.equal(subData.result.job.completedSteps, 3);
        assert.equal(subData.result.job.artifacts.length, 5);
        assert.equal(subData.result.job.safetyAudit.externalRealCalls, 0);
        assert.equal(subData.result.job.safetyAudit.paidApiFallbacks, 0);
        assert.equal(detectSensitivePatterns(getTextContent(subRes)).length, 0);
        assert.equal(detectSensitivePatterns(JSON.stringify(subData)).length, 0);

        // 2. Idempotent replay (same requestKey + same payload -> same jobId, idempotentReplay=true)
        const replayRes = await client.callTool({
          name: "hub_submit",
          arguments: {
            projectId: projectAId,
            sessionId: "sess-a",
            planId: plan.planId,
            policyVersion: v1,
            requestKey: "e2e-full-key-01",
          },
        });
        assert.equal(replayRes.isError, false);
        const replayData = replayRes.structuredContent as {
          result: { idempotentReplay: boolean; job: JobDetailView };
        };
        assert.equal(replayData.result.idempotentReplay, true);
        assert.equal(replayData.result.job.jobId, fullJobId);

        // 3. Conflicting payload on same requestKey -> IDEMPOTENCY_CONFLICT!
        const altPlanRes = await client.callTool({
          name: "hub_plan",
          arguments: {
            projectId: projectAId,
            sessionId: "sess-a",
            goal: "单步 Flow 2 积分计划",
            steps: [
              {
                stepId: "s_single_flow",
                title: "Flow 1 张图",
                platform: "flow",
                action: "flow:generate_image",
                count: 1,
                creditPool: "daily_flow_credits",
                creditsPerItemUpperBound: 2,
              },
            ],
          },
        });
        const altPlan = (altPlanRes.structuredContent as { plan: PlanPreviewResult }).plan;

        const conflictRes = await client.callTool({
          name: "hub_submit",
          arguments: {
            projectId: projectAId,
            sessionId: "sess-a",
            planId: altPlan.planId,
            policyVersion: v1,
            requestKey: "e2e-full-key-01",
          },
        });
        assert.equal(conflictRes.isError, true);
        assert.equal(
          (conflictRes.structuredContent as { error?: { code?: string } }).error?.code,
          "IDEMPOTENCY_CONFLICT",
        );

        // 4. Mid-workflow price spike (2 -> 5) right before s_flow -> blocks s_flow, preserves s_ai!
        const spikeRes = await client.callTool({
          name: "hub_submit",
          arguments: {
            projectId: projectAId,
            sessionId: "sess-a",
            planId: plan.planId,
            policyVersion: v1,
            requestKey: "e2e-price-spike-01",
            simulation: {
              stepOverrides: {
                s_flow: { liveFlowCreditsPerItem: 5 },
              },
            },
          },
        });
        assert.equal(spikeRes.isError, false);
        const spikeJob = (spikeRes.structuredContent as { job: JobDetailView }).job;
        assert.equal(spikeJob.status, "blocked");
        assert.equal(spikeJob.blockedCode, "BUDGET_BLOCKED");
        assert.equal(spikeJob.blockedStepId, "s_flow");
        assert.equal(spikeJob.completedSteps, 1);
        assert.equal(spikeJob.artifacts.length, 1);

        // 5. Confirmed pre-submit failure releases reservation cleanly
        const preFailRes = await client.callTool({
          name: "hub_submit",
          arguments: {
            projectId: projectAId,
            sessionId: "sess-a",
            planId: altPlan.planId,
            policyVersion: v1,
            requestKey: "e2e-presubmit-fail-01",
            simulation: {
              stepOverrides: {
                s_single_flow: { outcome: "fail_before_submit" },
              },
            },
          },
        });
        assert.equal(preFailRes.isError, false);
        const preFailSnap = (preFailRes.structuredContent as { snapshot: HubSnapshot }).snapshot;
        const flowAfterPreFail = preFailSnap.policy.budgets.find((b) => b.unitKey === "flow_credits");
        assert.equal(flowAfterPreFail?.accountReservedMinor, 0);

        // 6. Mid-run policy tighten via concurrent hub_policy call while step 1 sleeps!
        const tightenRacePromise = client.callTool({
          name: "hub_submit",
          arguments: {
            projectId: projectAId,
            sessionId: "sess-a",
            planId: plan.planId,
            policyVersion: v1,
            requestKey: "e2e-mid-tighten-01",
            simulation: {
              stepOverrides: {
                s_ai: { delayMs: 250 },
              },
            },
          },
        });
        await new Promise((r) => setTimeout(r, 80));
        const tightenRes = await client.callTool({
          name: "hub_policy",
          arguments: {
            action: "tighten",
            projectId: projectAId,
            sessionId: "sess-a",
            reason: "执行中途收紧 Flow 单任务上限至 1",
            changes: { flow: { flowCredits: { taskLimit: 1 } } },
          },
        });
        assert.equal(tightenRes.isError, false);

        const tightenJobRes = await tightenRacePromise;
        const tightenJob = (tightenJobRes.structuredContent as { job: JobDetailView }).job;
        assert.equal(tightenJob.status, "blocked");
        assert.equal(tightenJob.blockedStepId, "s_flow");
        assert.equal(tightenJob.blockedCode, "BUDGET_BLOCKED");
        assert.equal(tightenJob.completedSteps, 1);

        // 7. Query jobs & artifacts with cursor pagination + verify strict Project B isolation
        const jobsPage1 = await client.callTool({
          name: "hub_jobs",
          arguments: { projectId: projectAId, sessionId: "sess-a", limit: 2 },
        });
        assert.equal(jobsPage1.isError, false);
        const jp1 = jobsPage1.structuredContent as {
          jobs: JobDetailView[];
          nextCursor: string | null;
          totalCount: number;
        };
        assert.equal(jp1.jobs.length, 2);
        assert.ok(jp1.nextCursor);
        assert.equal(jp1.totalCount, 4);

        const artifactsRes = await client.callTool({
          name: "hub_artifacts",
          arguments: { projectId: projectAId, sessionId: "sess-a", jobId: fullJobId, limit: 3 },
        });
        assert.equal(artifactsRes.isError, false);
        const artData = artifactsRes.structuredContent as {
          artifacts: JobArtifactView[];
          nextCursor: string | null;
          totalCount: number;
        };
        assert.equal(artData.artifacts.length, 3);
        assert.equal(artData.totalCount, 5);
        assert.ok(artData.nextCursor);

        // Cross-project isolation on Project B
        const jobsB = await client.callTool({
          name: "hub_jobs",
          arguments: { projectId: projectBId, sessionId: "sess-b", jobId: fullJobId },
        });
        assert.equal(jobsB.isError, true);
        assert.equal(
          (jobsB.structuredContent as { error?: { code?: string } }).error?.code,
          "JOB_NOT_FOUND",
        );

        // 8. Mid-run revocation check: revoke policy, then attempt stale policyVersion submit -> rejected!
        await client.callTool({
          name: "hub_policy",
          arguments: { action: "revoke", projectId: projectAId, sessionId: "sess-a" },
        });
        const staleAfterRevoke = await client.callTool({
          name: "hub_submit",
          arguments: {
            projectId: projectAId,
            sessionId: "sess-a",
            planId: altPlan.planId,
            policyVersion: v1,
            requestKey: "e2e-after-revoke-01",
          },
        });
        assert.equal(staleAfterRevoke.isError, true);
        assert.equal(
          (staleAfterRevoke.structuredContent as { error?: { code?: string } }).error?.code,
          "POLICY_CONFLICT",
        );
      } finally {
        await client.close();
        await transport.close();
      }

      // 9. Restart standalone server with same --data-dir and verify SQLite v3 job/ledger/artifact persistence!
      const restarted = await connectServer(dataDir, isolatedCwd, "mcp-client-restart");
      try {
        const jobAfterRestart = await restarted.client.callTool({
          name: "hub_jobs",
          arguments: { projectId: projectAId, sessionId: "sess-a", jobId: fullJobId },
        });
        assert.equal(jobAfterRestart.isError, false);
        const restoredJob = (jobAfterRestart.structuredContent as { job: JobDetailView }).job;
        assert.equal(restoredJob.jobId, fullJobId);
        assert.equal(restoredJob.status, "completed");
        assert.equal(restoredJob.artifacts.length, 5);
        assert.ok(restoredJob.ledgerEntries.length >= 6);
        assert.equal(detectSensitivePatterns(JSON.stringify(restoredJob)).length, 0);
      } finally {
        await restarted.client.close();
        await restarted.transport.close();
      }
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      fs.rmSync(isolatedCwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});
