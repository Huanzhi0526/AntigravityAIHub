import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { PolicyEngine, type PolicyChangesInput } from "../../src/policy/index.js";
import {
  HUB_ERROR_CODES,
  detectSensitivePatterns,
  isHubError,
} from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";
import { SimulatedStepDriver, WorkerEngine } from "../../src/worker/index.js";

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function approvePolicy(
  policyEngine: PolicyEngine,
  projectId: string,
  changes: PolicyChangesInput,
  reason = "测试本人核准策略",
): number {
  const prop = policyEngine.handlePolicyRequest(
    { action: "propose", projectId, reason, changes },
    "agent",
  );
  if (prop.applied) {
    return prop.policyVersion;
  }
  assert.ok(prop.proposal, "Expected widening proposal to require confirmation");
  const confirmed = policyEngine.confirmPolicyProposal({
    projectId,
    proposalId: prop.proposal.proposalId,
    basePolicyVersion: prop.proposal.basePolicyVersion,
    decision: "approve",
    challengeToken: prop.proposal.challengeToken,
  });
  assert.equal(confirmed.applied, true);
  return confirmed.policyVersion;
}

describe("T06 WorkerEngine: atomic budget reservation, pre-dispatch recheck, idempotency, settlement, and 3-platform simulated autonomy", () => {
  it("AC1: enforces shared account cycle cap across two concurrent projects and independent per-platform units (cap 8, used 4, reserved 2 -> two concurrent requests of 2 allow at most one)", async () => {
    const dir = createTempDir("ai-hub-t06-ac1-");
    let db: HubDatabase | null = null;
    try {
      db = new HubDatabase(dir);
      const policyEngine = new PolicyEngine({ db });
      const driver = new SimulatedStepDriver({
        stepOverrides: {
          s_flow_a: { delayMs: 80 },
          s_flow_b: { delayMs: 80 },
        },
      });
      const worker = new WorkerEngine({ db, policyEngine, driver });

      const wsA = path.join(dir, "ws-project-a");
      const wsB = path.join(dir, "ws-project-b");
      fs.mkdirSync(wsA, { recursive: true });
      fs.mkdirSync(wsB, { recursive: true });

      const projA = db.upsertWorkspaceProject({ workspacePath: wsA, projectAlias: "项目甲-共享额度" });
      const projB = db.upsertWorkspaceProject({ workspacePath: wsB, projectAlias: "项目乙-共享额度" });

      // Both projects bind the SAME accountAlias ("共享会员主号"), Flow daily cap = 8, safetyMargin = 0
      const verA = approvePolicy(policyEngine, projA.projectId, {
        accountAlias: "共享会员主号",
        allowedPlatforms: ["colab", "flow", "aistudio"],
        allowedActions: ["colab:inspect", "flow:generate_image", "aistudio:analyze"],
        colab: {
          cu: { accountCycleLimit: 10, projectLimit: 10, taskLimit: 5, safetyMargin: 0 },
          durationMinutes: { accountCycleLimit: 60, projectLimit: 60, taskLimit: 30, safetyMargin: 0 },
          maxConcurrentRuntimes: 1,
        },
        flow: {
          flowCredits: { accountCycleLimit: 8, projectLimit: 8, taskLimit: 8, safetyMargin: 0 },
          imageCount: { accountCycleLimit: 20, projectLimit: 10, taskLimit: 10, safetyMargin: 0 },
          allowedCreditPools: ["daily_flow_credits"],
        },
        aistudio: {
          modelLimits: {
            "gemini-2.5-pro": { accountCycleLimit: 10, projectLimit: 10, taskLimit: 5, safetyMargin: 0 },
          },
        },
      });

      const verB = approvePolicy(policyEngine, projB.projectId, {
        accountAlias: "共享会员主号",
        allowedPlatforms: ["flow"],
        allowedActions: ["flow:generate_image"],
        flow: {
          flowCredits: { projectLimit: 8, taskLimit: 8, safetyMargin: 0 },
          imageCount: { projectLimit: 10, taskLimit: 10, safetyMargin: 0 },
          allowedCreditPools: ["daily_flow_credits"],
        },
      });

      // Seed exact spec state: cap = 8, settled used = 4, in-flight reserved = 2 (remaining allocatable = 2)
      policyEngine.recordUsageSnapshotForTesting({
        projectId: projA.projectId,
        platform: "flow",
        unitKey: "flow_credits",
        scale: 1,
        accountUsedMinor: 4,
        accountReservedMinor: 2,
        projectUsedMinor: 4,
        projectReservedMinor: 2,
      });

      const planA = await policyEngine.previewPlan({
        projectId: projA.projectId,
        goal: "项目甲申请 2 积分生图",
        steps: [
          {
            stepId: "s_flow_a",
            title: "项目甲 Flow 生图",
            platform: "flow",
            action: "flow:generate_image",
            count: 1,
            creditPool: "daily_flow_credits",
            creditsPerItemUpperBound: 2,
          },
        ],
      });
      const planB = await policyEngine.previewPlan({
        projectId: projB.projectId,
        goal: "项目乙申请 2 积分生图",
        steps: [
          {
            stepId: "s_flow_b",
            title: "项目乙 Flow 生图",
            platform: "flow",
            action: "flow:generate_image",
            count: 1,
            creditPool: "daily_flow_credits",
            creditsPerItemUpperBound: 2,
          },
        ],
      });

      assert.equal(planA.canDispatch, true);
      assert.equal(planB.canDispatch, true);

      // Fire BOTH submissions concurrently!
      const [resA, resB] = await Promise.all([
        worker.submitPlan({
          projectId: projA.projectId,
          planId: planA.planId,
          policyVersion: verA,
          requestKey: "race-req-alpha",
        }),
        worker.submitPlan({
          projectId: projB.projectId,
          planId: planB.planId,
          policyVersion: verB,
          requestKey: "race-req-beta",
        }),
      ]);

      const completed = [resA, resB].filter((r) => r.job.status === "completed");
      const blocked = [resA, resB].filter((r) => r.job.status === "blocked");

      assert.equal(completed.length, 1, "At most ONE of the two concurrent 2-credit requests may succeed");
      assert.equal(blocked.length, 1, "The second concurrent request MUST be blocked");
      assert.equal(blocked[0]!.job.blockedCode, HUB_ERROR_CODES.BUDGET_BLOCKED);
      assert.equal(blocked[0]!.job.ledgerEntries.length, 0, "Blocked request must create zero reservations");
      assert.equal(driver.stats.executeCalls, 1, "Driver must execute strictly ONCE across both concurrent requests");
      assert.equal(driver.stats.externalRealCalls, 0);

      // Verify post-race shared account accounting: used=6, reserved=2, allocatable=0
      const flowAfterA = policyEngine
        .getOverview(projA.projectId)
        .budgets.find((b) => b.platform === "flow" && b.unitKey === "flow_credits");
      const flowAfterB = policyEngine
        .getOverview(projB.projectId)
        .budgets.find((b) => b.platform === "flow" && b.unitKey === "flow_credits");
      assert.equal(flowAfterA?.accountUsedMinor, 6);
      assert.equal(flowAfterA?.accountReservedMinor, 2);
      assert.equal(flowAfterA?.allocatableMinor, 0);
      assert.equal(flowAfterB?.accountUsedMinor, 6);
      assert.equal(flowAfterB?.accountReservedMinor, 2);
      assert.equal(flowAfterB?.allocatableMinor, 0);

      // Verify platform & unit independence: Flow credits exhausted (0) MUST NOT block AI Studio independent model counter!
      const aiPlan = await policyEngine.previewPlan({
        projectId: projA.projectId,
        goal: "Flow 满额后仍可运行独立单位的 AI Studio 分析",
        steps: [
          {
            stepId: "s_ai_independent",
            title: "AI Studio 独立单位分析",
            platform: "aistudio",
            action: "aistudio:analyze",
            modelId: "gemini-2.5-pro",
            submissionCount: 1,
            billingStatus: "free_playground_verified",
          },
        ],
      });
      assert.equal(aiPlan.canDispatch, true);
      const aiRes = await worker.submitPlan({
        projectId: projA.projectId,
        planId: aiPlan.planId,
        policyVersion: verA,
        requestKey: "independent-ai-req",
      });
      assert.equal(aiRes.job.status, "completed");
      const aiUnitAfter = policyEngine
        .getOverview(projA.projectId)
        .budgets.find((b) => b.platform === "aistudio" && b.unitKey === "model:gemini-2.5-pro");
      assert.equal(aiUnitAfter?.accountUsedMinor, 1);
      assert.equal(aiUnitAfter?.allocatableMinor, 5);
    } finally {
      db?.close();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("AC2: enforces pre-dispatch recheck and blocks on price spike (2 -> 5), mid-run revocation, mid-run tightened cap, paid API key, and unauthorized AI credits while keeping prior outputs", async () => {
    const dir = createTempDir("ai-hub-t06-ac2-");
    let db: HubDatabase | null = null;
    try {
      db = new HubDatabase(dir);
      const policyEngine = new PolicyEngine({ db });
      const ws = path.join(dir, "ws-recheck");
      const scriptsDir = path.join(ws, "scripts");
      fs.mkdirSync(scriptsDir, { recursive: true });
      const smokePy = path.join(scriptsDir, "smoke.py");
      fs.writeFileSync(smokePy, "print('ok')\n", "utf-8");

      const proj = db.upsertWorkspaceProject({ workspacePath: ws, projectAlias: "二次复核验收项目" });

      const v1 = approvePolicy(policyEngine, proj.projectId, {
        accountAlias: "复核主号",
        allowedPlatforms: ["colab", "flow", "aistudio"],
        allowedActions: ["colab:run_script", "flow:generate_image", "aistudio:analyze"],
        addApprovedScripts: [{ path: smokePy, label: "smoke.py", platform: "colab" }],
        colab: {
          cu: { accountCycleLimit: 10, projectLimit: 10, taskLimit: 5, safetyMargin: 0 },
          durationMinutes: { accountCycleLimit: 90, projectLimit: 90, taskLimit: 30, safetyMargin: 0 },
          maxConcurrentRuntimes: 1,
        },
        flow: {
          flowCredits: { accountCycleLimit: 8, projectLimit: 8, taskLimit: 8, safetyMargin: 0 },
          imageCount: { accountCycleLimit: 10, projectLimit: 10, taskLimit: 10, safetyMargin: 0 },
          allowedCreditPools: ["daily_flow_credits"],
        },
        aistudio: {
          modelLimits: {
            "gemini-2.5-pro": { accountCycleLimit: 20, projectLimit: 20, taskLimit: 10, safetyMargin: 0 },
          },
        },
      });
      const scriptId = policyEngine.getOverview(proj.projectId).approvedScripts[0]!.scriptId;

      const buildThreeStepPlan = () =>
        policyEngine.previewPlan({
          projectId: proj.projectId,
          goal: "三步任务：AI Studio -> Flow (2 积分) -> Colab",
          steps: [
            {
              stepId: "step_1_ai",
              title: "特征分析",
              platform: "aistudio",
              action: "aistudio:analyze",
              modelId: "gemini-2.5-pro",
              submissionCount: 1,
              billingStatus: "free_playground_verified",
            },
            {
              stepId: "step_2_flow",
              title: "Flow 生图（预估 2 积分）",
              platform: "flow",
              action: "flow:generate_image",
              dependsOn: ["step_1_ai"],
              count: 1,
              creditPool: "daily_flow_credits",
              creditsPerItemUpperBound: 2,
            },
            {
              stepId: "step_3_colab",
              title: "Colab 试跑",
              platform: "colab",
              action: "colab:run_script",
              dependsOn: ["step_2_flow"],
              scriptId,
              maxDurationMinutes: 15,
              cuRateUpperBound: 2,
            },
          ],
        });

      // Scenario 2a: Price spike from 2 -> 5 right before step_2_flow dispatch!
      {
        const spikeDriver = new SimulatedStepDriver({
          stepOverrides: {
            step_2_flow: { liveFlowCreditsPerItem: 5 },
          },
        });
        const worker = new WorkerEngine({ db, policyEngine, driver: spikeDriver });
        const plan = await buildThreeStepPlan();
        assert.equal(plan.canDispatch, true);

        const res = await worker.submitPlan({
          projectId: proj.projectId,
          planId: plan.planId,
          policyVersion: v1,
          requestKey: "recheck-price-spike",
        });

        assert.equal(res.job.status, "blocked");
        assert.equal(res.job.blockedCode, HUB_ERROR_CODES.BUDGET_BLOCKED);
        assert.equal(res.job.blockedStepId, "step_2_flow");
        assert.ok(res.job.blockedReason?.includes("5 积分"));
        assert.equal(res.job.completedSteps, 1, "Prior completed step_1_ai MUST be preserved");
        assert.equal(res.job.artifacts.length, 1, "Prior AI Studio artifact MUST be preserved");
        assert.equal(res.job.steps[0]?.status, "completed");
        assert.equal(res.job.steps[1]?.status, "blocked");
        assert.equal(res.job.steps[2]?.status, "skipped_upstream");
        assert.deepEqual(
          spikeDriver.stats.executedSteps.map((s) => s.stepId),
          ["step_1_ai"],
          "step_2_flow and step_3_colab MUST NOT be dispatched after price spike",
        );
      }

      // Scenario 2b: Mid-run budget tightening right after step_1_ai completes -> step_2_flow blocked!
      {
        const tightenDriver = new SimulatedStepDriver({
          onAfterExecute: (ctx) => {
            if (ctx.stepId === "step_1_ai") {
              policyEngine.handlePolicyRequest(
                {
                  action: "tighten",
                  projectId: proj.projectId,
                  reason: "用户中途把 Flow 单任务积分上限调低至 1",
                  changes: {
                    flow: { flowCredits: { taskLimit: 1 } },
                  },
                },
                "panel",
              );
            }
          },
        });
        const worker = new WorkerEngine({ db, policyEngine, driver: tightenDriver });
        const plan = await buildThreeStepPlan();
        assert.equal(plan.canDispatch, true);

        const res = await worker.submitPlan({
          projectId: proj.projectId,
          planId: plan.planId,
          policyVersion: v1,
          requestKey: "recheck-mid-tighten",
        });

        assert.equal(res.job.status, "blocked");
        assert.equal(res.job.blockedCode, HUB_ERROR_CODES.BUDGET_BLOCKED);
        assert.equal(res.job.blockedStepId, "step_2_flow");
        assert.equal(res.job.effectivePolicyVersion, 2);
        assert.equal(res.job.completedSteps, 1);
        assert.deepEqual(
          tightenDriver.stats.executedSteps.map((s) => s.stepId),
          ["step_1_ai"],
        );
      }

      // Restore Flow taskLimit back to 8 via human confirmation -> v3
      const v3 = approvePolicy(policyEngine, proj.projectId, {
        flow: { flowCredits: { taskLimit: 8 } },
      });

      // Scenario 2c: Mid-run authorization revocation right after step_1_ai completes -> step_2_flow blocked with AUTH_REQUIRED!
      {
        const revokeDriver = new SimulatedStepDriver({
          onAfterExecute: (ctx) => {
            if (ctx.stepId === "step_1_ai") {
              policyEngine.handlePolicyRequest(
                {
                  action: "revoke",
                  projectId: proj.projectId,
                  reason: "用户中途一键撤销项目授权",
                },
                "panel",
              );
            }
          },
        });
        const worker = new WorkerEngine({ db, policyEngine, driver: revokeDriver });
        const plan = await buildThreeStepPlan();
        assert.equal(plan.canDispatch, true);

        const res = await worker.submitPlan({
          projectId: proj.projectId,
          planId: plan.planId,
          policyVersion: v3,
          requestKey: "recheck-mid-revoke",
        });

        assert.equal(res.job.status, "blocked");
        assert.equal(res.job.blockedCode, HUB_ERROR_CODES.AUTH_REQUIRED);
        assert.equal(res.job.blockedStepId, "step_2_flow");
        assert.equal(res.job.completedSteps, 1);
        assert.deepEqual(
          revokeDriver.stats.executedSteps.map((s) => s.stepId),
          ["step_1_ai"],
        );
      }

      // Scenario 2c-2: Mid-run accountAlias switch right after step_1_ai completes -> step_2_flow blocked with AUTH_REQUIRED!
      const v3b = approvePolicy(policyEngine, proj.projectId, {
        accountAlias: "复核主号",
        allowedPlatforms: ["colab", "flow", "aistudio"],
        allowedActions: ["colab:run_script", "flow:generate_image", "aistudio:analyze"],
        colab: {
          cu: { accountCycleLimit: 10, projectLimit: 10, taskLimit: 5 },
          durationMinutes: { accountCycleLimit: 90, projectLimit: 90, taskLimit: 30 },
          maxConcurrentRuntimes: 1,
        },
        flow: {
          flowCredits: { accountCycleLimit: 8, projectLimit: 8, taskLimit: 8 },
          imageCount: { accountCycleLimit: 10, projectLimit: 10, taskLimit: 10 },
          allowedCreditPools: ["daily_flow_credits"],
        },
        aistudio: {
          modelLimits: {
            "gemini-2.5-pro": { accountCycleLimit: 20, projectLimit: 20, taskLimit: 10 },
          },
        },
      });
      {
        const switchAcctDriver = new SimulatedStepDriver({
          onAfterExecute: (ctx) => {
            if (ctx.stepId === "step_1_ai") {
              approvePolicy(
                policyEngine,
                proj.projectId,
                { accountAlias: "切换后的其他账号" },
                "执行中途切换绑定账号",
              );
            }
          },
        });
        const worker = new WorkerEngine({ db, policyEngine, driver: switchAcctDriver });
        const plan = await buildThreeStepPlan();
        assert.equal(plan.canDispatch, true);

        const res = await worker.submitPlan({
          projectId: proj.projectId,
          planId: plan.planId,
          policyVersion: v3b,
          requestKey: "recheck-mid-account-switch",
        });

        assert.equal(res.job.status, "blocked");
        assert.equal(res.job.blockedCode, HUB_ERROR_CODES.AUTH_REQUIRED);
        assert.equal(res.job.blockedStepId, "step_2_flow");
        assert.ok(res.job.blockedReason?.includes("绑定账号已变化"));
        assert.equal(res.job.completedSteps, 1);
        assert.deepEqual(
          switchAcctDriver.stats.executedSteps.map((s) => s.stepId),
          ["step_1_ai"],
        );
      }

      // Restore authorization & accountAlias -> next version, then verify live paid_key & unauthorized ai_credits pre-dispatch blocks
      const v5 = approvePolicy(policyEngine, proj.projectId, {
        accountAlias: "复核主号",
        allowedPlatforms: ["colab", "flow", "aistudio"],
        allowedActions: ["colab:run_script", "flow:generate_image", "aistudio:analyze"],
        colab: {
          cu: { projectLimit: 10, taskLimit: 5 },
          durationMinutes: { projectLimit: 90, taskLimit: 30 },
          maxConcurrentRuntimes: 1,
        },
        flow: {
          flowCredits: { projectLimit: 8, taskLimit: 8 },
          imageCount: { projectLimit: 10, taskLimit: 10 },
          allowedCreditPools: ["daily_flow_credits"],
        },
        aistudio: {
          modelLimits: {
            "gemini-2.5-pro": { projectLimit: 20, taskLimit: 10 },
          },
        },
      });

      const guardDriver = new SimulatedStepDriver();
      const guardWorker = new WorkerEngine({ db, policyEngine, driver: guardDriver });
      const planForGuards = await buildThreeStepPlan();
      assert.equal(planForGuards.canDispatch, true);

      const paidKeyBlock = await guardWorker.submitPlan({
        projectId: proj.projectId,
        planId: planForGuards.planId,
        policyVersion: v5,
        requestKey: "recheck-paid-key",
        simulation: {
          stepOverrides: {
            step_1_ai: { liveBillingStatus: "paid_key" },
          },
        },
      });
      assert.equal(paidKeyBlock.job.status, "blocked");
      assert.equal(paidKeyBlock.job.blockedCode, HUB_ERROR_CODES.BUDGET_BLOCKED);
      assert.equal(paidKeyBlock.job.safetyAudit.paidApiFallbacks, 0);
      assert.equal(guardDriver.stats.executeCalls, 0);

      const aiCreditsBlock = await guardWorker.submitPlan({
        projectId: proj.projectId,
        planId: planForGuards.planId,
        policyVersion: v5,
        requestKey: "recheck-unauthorized-pool",
        simulation: {
          stepOverrides: {
            step_2_flow: { liveCreditPool: "ai_credits" },
          },
        },
      });
      assert.equal(aiCreditsBlock.job.status, "blocked");
      assert.equal(aiCreditsBlock.job.blockedStepId, "step_2_flow");
      assert.equal(aiCreditsBlock.job.blockedCode, HUB_ERROR_CODES.BUDGET_BLOCKED);
      assert.equal(aiCreditsBlock.job.safetyAudit.unauthorizedPoolCharges, 0);
      assert.equal(aiCreditsBlock.job.safetyAudit.autoTopups, 0);
    } finally {
      db?.close();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("AC3: guarantees idempotent replay for same requestKey+payload, rejects payload conflict, releases ONLY confirmed-unsubmitted reservations, and settles completed attempts strictly once", async () => {
    const dir = createTempDir("ai-hub-t06-ac3-");
    let db: HubDatabase | null = null;
    try {
      db = new HubDatabase(dir);
      const policyEngine = new PolicyEngine({ db });
      const driver = new SimulatedStepDriver();
      const worker = new WorkerEngine({ db, policyEngine, driver });

      const ws = path.join(dir, "ws-idem");
      fs.mkdirSync(ws, { recursive: true });
      const proj = db.upsertWorkspaceProject({ workspacePath: ws, projectAlias: "幂等与结算项目" });

      const v1 = approvePolicy(policyEngine, proj.projectId, {
        accountAlias: "幂等测试主号",
        allowedPlatforms: ["flow"],
        allowedActions: ["flow:generate_image"],
        flow: {
          flowCredits: { accountCycleLimit: 20, projectLimit: 20, taskLimit: 10, safetyMargin: 0 },
          imageCount: { accountCycleLimit: 20, projectLimit: 20, taskLimit: 10, safetyMargin: 0 },
          allowedCreditPools: ["daily_flow_credits"],
        },
      });

      const plan1 = await policyEngine.previewPlan({
        projectId: proj.projectId,
        goal: "计划 1：生成 2 张图（保守预留 4 积分）",
        steps: [
          {
            stepId: "s_flow_1",
            title: "Flow 2 张图",
            platform: "flow",
            action: "flow:generate_image",
            count: 2,
            creditPool: "daily_flow_credits",
            creditsPerItemUpperBound: 2,
          },
        ],
      });
      const plan2 = await policyEngine.previewPlan({
        projectId: proj.projectId,
        goal: "计划 2：生成 1 张图（不同载荷）",
        steps: [
          {
            stepId: "s_flow_2",
            title: "Flow 1 张图",
            platform: "flow",
            action: "flow:generate_image",
            count: 1,
            creditPool: "daily_flow_credits",
            creditsPerItemUpperBound: 2,
          },
        ],
      });

      // 1. Submit with actualCostMultiplier=0.5 (reserved 4, actual 2 -> excess 2 safely returned!)
      const first = await worker.submitPlan({
        projectId: proj.projectId,
        planId: plan1.planId,
        policyVersion: v1,
        requestKey: "idem-key-001",
        simulation: {
          stepOverrides: {
            s_flow_1: { actualCostMultiplier: 0.5 },
          },
        },
      });
      assert.equal(first.idempotentReplay, false);
      assert.equal(first.job.status, "completed");
      assert.equal(driver.stats.executeCalls, 1);

      const flowBudgetAfterFirst = policyEngine
        .getOverview(proj.projectId)
        .budgets.find((b) => b.unitKey === "flow_credits");
      assert.equal(flowBudgetAfterFirst?.accountUsedMinor, 2, "Actual settled cost must be 2");
      assert.equal(flowBudgetAfterFirst?.accountReservedMinor, 0, "Excess 2 credits must be released cleanly");
      assert.ok(
        first.job.ledgerEntries.some(
          (e) => e.entryType === "release" && e.basis === "excess_release_on_settle" && e.amountMinor === 2,
        ),
      );

      // 2. Replay SAME requestKey + SAME payload -> identical jobId, idempotentReplay=true, ZERO duplicate charge or execution!
      const replay = await worker.submitPlan({
        projectId: proj.projectId,
        planId: plan1.planId,
        policyVersion: v1,
        requestKey: "idem-key-001",
        simulation: {
          stepOverrides: {
            s_flow_1: { actualCostMultiplier: 0.5 },
          },
        },
      });
      assert.equal(replay.idempotentReplay, true);
      assert.equal(replay.job.jobId, first.job.jobId);
      assert.equal(driver.stats.executeCalls, 1, "Idempotent replay must NOT re-execute step");
      assert.equal(
        policyEngine.getOverview(proj.projectId).budgets.find((b) => b.unitKey === "flow_credits")
          ?.accountUsedMinor,
        2,
      );

      // 3. SAME requestKey + DIFFERENT planId -> MUST reject with IDEMPOTENCY_CONFLICT!
      await assert.rejects(
        () =>
          worker.submitPlan({
            projectId: proj.projectId,
            planId: plan2.planId,
            policyVersion: v1,
            requestKey: "idem-key-001",
          }),
        (err: unknown) => isHubError(err) && err.code === HUB_ERROR_CODES.IDEMPOTENCY_CONFLICT,
      );

      // 4. Repeat settlement on completed attempt -> strictly settles ONCE (alreadySettled=true, used unchanged)
      const completedAttemptId = first.job.steps[0]!.attempts[0]!.attemptId;
      const doubleSettle = worker.settleAttemptOnce({
        attemptId: completedAttemptId,
        actualCosts: [
          { platform: "flow", unitKey: "flow_credits", actualMinor: 2 },
          { platform: "flow", unitKey: "image_count", actualMinor: 2 },
        ],
      });
      assert.equal(doubleSettle.alreadySettled, true);
      assert.equal(doubleSettle.settledEntries.length, 0);
      assert.equal(
        policyEngine.getOverview(proj.projectId).budgets.find((b) => b.unitKey === "flow_credits")
          ?.accountUsedMinor,
        2,
      );

      // Attempting to release reservation of an ALREADY-SUBMITTED attempt MUST be refused!
      assert.throws(
        () =>
          worker.releaseAttemptReservation({
            attemptId: completedAttemptId,
            reason: "尝试误退已提交步骤的预留",
          }),
        (err: unknown) => isHubError(err) && err.code === HUB_ERROR_CODES.POLICY_CONFLICT,
      );

      // 5. Confirmed pre-submission failure -> MUST release 100% of reservation back to available!
      const preFail = await worker.submitPlan({
        projectId: proj.projectId,
        planId: plan2.planId,
        policyVersion: v1,
        requestKey: "pre-submit-fail-001",
        simulation: {
          stepOverrides: {
            s_flow_2: { outcome: "fail_before_submit", failureReason: "本地素材校验前中止" },
          },
        },
      });
      assert.equal(preFail.job.status, "blocked");
      assert.ok(
        preFail.job.ledgerEntries.some(
          (e) => e.entryType === "release" && e.basis === "pre_submission_release" && e.amountMinor === 2,
        ),
      );
      const afterPreFail = policyEngine
        .getOverview(proj.projectId)
        .budgets.find((b) => b.unitKey === "flow_credits");
      assert.equal(afterPreFail?.accountUsedMinor, 2);
      assert.equal(afterPreFail?.accountReservedMinor, 0, "Confirmed unsubmitted step must fully release reservation");

      // Releasing the same attempt a second time is strictly idempotent (no negative drift)
      const preFailAttemptId = preFail.job.steps[0]!.attempts[0]!.attemptId;
      const doubleRelease = worker.releaseAttemptReservation({
        attemptId: preFailAttemptId,
        reason: "重复调用退回检查",
      });
      assert.equal(doubleRelease.alreadyReleased, true);
      assert.equal(doubleRelease.releasedEntries.length, 0);

      // 6. Unknown submission -> MUST hold reservation frozen & refuse releaseAttemptReservation!
      const unknownSub = await worker.submitPlan({
        projectId: proj.projectId,
        planId: plan2.planId,
        policyVersion: v1,
        requestKey: "unknown-sub-001",
        simulation: {
          stepOverrides: {
            s_flow_2: { outcome: "unknown_submission" },
          },
        },
      });
      assert.equal(unknownSub.job.status, "reconciling");
      assert.equal(
        policyEngine.getOverview(proj.projectId).budgets.find((b) => b.unitKey === "flow_credits")
          ?.accountReservedMinor,
        2,
        "Unknown submission MUST keep reservation frozen",
      );
      assert.throws(
        () =>
          worker.releaseAttemptReservation({
            attemptId: unknownSub.job.steps[0]!.attempts[0]!.attemptId,
            reason: "试图违规释放待对账预留",
          }),
        (err: unknown) => isHubError(err) && err.code === HUB_ERROR_CODES.POLICY_CONFLICT,
      );

      // 7. Verify budget_ledger_entries is DB-level immutable (UPDATE must abort!)
      const activeDb = db;
      assert.throws(() => {
        activeDb
          .getConnection()
          .prepare("UPDATE budget_ledger_entries SET amount_minor = 0 WHERE job_id = ?")
          .run(first.job.jobId);
      }, /immutable/i);
    } finally {
      db?.close();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("AC4: autonomously executes 3-platform workflow (AI Studio -> Flow 4 images -> Colab smoke run) without per-step prompts, paginates jobs/artifacts, isolates projects, and produces zero real calls or sensitive leaks", async () => {
    const dir = createTempDir("ai-hub-t06-ac4-");
    let db: HubDatabase | null = null;
    try {
      db = new HubDatabase(dir);
      const policyEngine = new PolicyEngine({ db });
      const driver = new SimulatedStepDriver();
      const worker = new WorkerEngine({ db, policyEngine, driver });

      const wsA = path.join(dir, "ws-full-a");
      const wsB = path.join(dir, "ws-full-b");
      const inputsA = path.join(wsA, "assets");
      const scriptsA = path.join(wsA, "scripts");
      fs.mkdirSync(inputsA, { recursive: true });
      fs.mkdirSync(scriptsA, { recursive: true });
      fs.mkdirSync(wsB, { recursive: true });

      const refPng = path.join(inputsA, "character-ref.png");
      const trainPy = path.join(scriptsA, "train_smoke.py");
      fs.writeFileSync(refPng, "mock-png-bytes", "utf-8");
      fs.writeFileSync(trainPy, "print('smoke training ok')\n", "utf-8");

      const projA = db.upsertWorkspaceProject({ workspacePath: wsA, projectAlias: "三平台全流程甲" });
      const projB = db.upsertWorkspaceProject({ workspacePath: wsB, projectAlias: "隔离项目乙" });

      const v1 = approvePolicy(policyEngine, projA.projectId, {
        accountAlias: "三平台测试主号",
        outputDirScope: "AIHub/outputs",
        allowedPlatforms: ["colab", "flow", "aistudio"],
        allowedActions: ["colab:run_script", "flow:generate_image", "aistudio:analyze"],
        addAllowedInputDirs: [{ path: inputsA, label: "角色原图目录" }],
        addApprovedScripts: [{ path: trainPy, label: "train_smoke.py", platform: "colab" }],
        colab: {
          cu: { accountCycleLimit: 10, projectLimit: 8, taskLimit: 5, safetyMargin: 0.5 },
          durationMinutes: { accountCycleLimit: 120, projectLimit: 90, taskLimit: 45, safetyMargin: 5 },
          maxConcurrentRuntimes: 1,
        },
        flow: {
          flowCredits: { accountCycleLimit: 20, projectLimit: 16, taskLimit: 10, safetyMargin: 2 },
          imageCount: { accountCycleLimit: 20, projectLimit: 12, taskLimit: 4, safetyMargin: 0 },
          allowedCreditPools: ["daily_flow_credits"],
        },
        aistudio: {
          modelLimits: {
            "gemini-2.5-pro": { accountCycleLimit: 10, projectLimit: 8, taskLimit: 3, safetyMargin: 0 },
          },
        },
      });
      const scriptId = policyEngine.getOverview(projA.projectId).approvedScripts[0]!.scriptId;

      const plan = await policyEngine.previewPlan({
        projectId: projA.projectId,
        goal: "AI Studio 分析 -> Flow 4 张参考图 -> Colab 30 分钟试跑",
        outputDir: "AIHub/outputs/batch-demo",
        steps: [
          {
            stepId: "s1_aistudio",
            title: "AI Studio 提取服装配色特征",
            platform: "aistudio",
            action: "aistudio:analyze",
            modelId: "gemini-2.5-pro",
            submissionCount: 1,
            billingStatus: "free_playground_verified",
            inputs: [refPng],
          },
          {
            stepId: "s2_flow_4imgs",
            title: "Flow 连续生成 4 张参考图",
            platform: "flow",
            action: "flow:generate_image",
            dependsOn: ["s1_aistudio"],
            count: 4,
            creditPool: "daily_flow_credits",
            creditsPerItemUpperBound: 2,
            inputs: [refPng],
          },
          {
            stepId: "s3_colab_smoke",
            title: "Colab 检查训练集并试跑 30 分钟",
            platform: "colab",
            action: "colab:run_script",
            dependsOn: ["s2_flow_4imgs"],
            scriptId,
            hardware: "t4",
            maxDurationMinutes: 30,
            cuRateUpperBound: 2,
            concurrency: 1,
          },
        ],
      });
      assert.equal(plan.canDispatch, true);

      const submitRes = await worker.submitPlan({
        projectId: projA.projectId,
        planId: plan.planId,
        policyVersion: v1,
        requestKey: "full-3-platform-run-01",
      });

      assert.equal(submitRes.job.status, "completed");
      assert.equal(submitRes.job.completedSteps, 3);
      assert.equal(submitRes.job.totalSteps, 3);
      assert.deepEqual(
        driver.stats.executedSteps.map((s) => s.stepId),
        ["s1_aistudio", "s2_flow_4imgs", "s3_colab_smoke"],
      );
      assert.equal(submitRes.job.artifacts.length, 7, "1 AI Studio report + 4 Flow images + 2 Colab outputs");
      assert.equal(submitRes.job.safetyAudit.executionMode, "simulated");
      assert.equal(submitRes.job.safetyAudit.externalRealCalls, 0);
      assert.equal(submitRes.job.safetyAudit.paidApiFallbacks, 0);
      assert.equal(submitRes.job.safetyAudit.autoTopups, 0);
      assert.equal(submitRes.job.safetyAudit.unauthorizedPoolCharges, 0);

      // Verify independent per-unit settlements:
      // AI Studio gemini-2.5-pro = 1; Flow credits = 8, images = 4; Colab duration = 30, CU = 1.00 (100 minor)
      const budgets = policyEngine.getOverview(projA.projectId).budgets;
      assert.equal(budgets.find((b) => b.unitKey === "model:gemini-2.5-pro")?.accountUsedMinor, 1);
      assert.equal(budgets.find((b) => b.unitKey === "flow_credits")?.accountUsedMinor, 8);
      assert.equal(budgets.find((b) => b.unitKey === "image_count")?.accountUsedMinor, 4);
      assert.equal(budgets.find((b) => b.unitKey === "duration_minutes")?.accountUsedMinor, 30);
      assert.equal(budgets.find((b) => b.unitKey === "cu")?.accountUsedMinor, 100);
      assert.ok(budgets.every((b) => b.accountReservedMinor === 0), "All completed reservations must settle to 0");

      // Paginate artifacts (page size 3 -> 3 + 3 + 1 = 7)
      const page1 = worker.queryArtifacts({ projectId: projA.projectId, jobId: submitRes.job.jobId, limit: 3 });
      assert.equal(page1.artifacts.length, 3);
      assert.ok(page1.nextCursor);
      const page2 = worker.queryArtifacts({
        projectId: projA.projectId,
        jobId: submitRes.job.jobId,
        cursor: page1.nextCursor,
        limit: 3,
      });
      assert.equal(page2.artifacts.length, 3);
      assert.ok(page2.nextCursor);
      const page3 = worker.queryArtifacts({
        projectId: projA.projectId,
        jobId: submitRes.job.jobId,
        cursor: page2.nextCursor,
        limit: 3,
      });
      assert.equal(page3.artifacts.length, 1);
      assert.equal(page3.nextCursor, null);

      // Strict cross-project isolation: Project B cannot query Project A's job or artifacts!
      assert.throws(
        () => worker.queryJobs({ projectId: projB.projectId, jobId: submitRes.job.jobId }),
        (err: unknown) => isHubError(err) && err.code === HUB_ERROR_CODES.JOB_NOT_FOUND,
      );
      assert.throws(
        () => worker.queryArtifacts({ projectId: projB.projectId, jobId: submitRes.job.jobId }),
        (err: unknown) => isHubError(err) && err.code === HUB_ERROR_CODES.JOB_NOT_FOUND,
      );
      assert.equal(worker.queryJobs({ projectId: projB.projectId }).totalCount, 0);
      assert.equal(worker.queryArtifacts({ projectId: projB.projectId }).totalCount, 0);

      // Zero sensitive path/secret leaks in entire job & artifact views
      assert.equal(detectSensitivePatterns(JSON.stringify(submitRes)).length, 0);
      assert.equal(detectSensitivePatterns(JSON.stringify(page1)).length, 0);
    } finally {
      db?.close();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});
