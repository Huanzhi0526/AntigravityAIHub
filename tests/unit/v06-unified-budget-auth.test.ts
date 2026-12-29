import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  PolicyEngine,
  type PlanQuoteProvider,
  type StepQuoteRequest,
  type StepQuoteResult,
} from "../../src/policy/index.js";
import {
  GLOBAL_TOOLBOX_PROJECT_ID,
  HUB_ERROR_CODES,
  isHubError,
} from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";
import { SimulatedStepDriver, WorkerEngine } from "../../src/worker/index.js";

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function approvePolicy(
  engine: PolicyEngine,
  projectId: string,
  changes: Parameters<PolicyEngine["handlePolicyRequest"]>[0]["changes"],
  reason = "本人测试核准",
): number {
  const res = engine.handlePolicyRequest(
    { action: "propose", projectId, reason, changes },
    "agent",
  );
  if (res.status !== "pending_confirmation" || !res.proposal) {
    return res.policyVersion;
  }
  const confirmed = engine.confirmPolicyProposal({
    projectId,
    proposalId: res.proposal.proposalId,
    basePolicyVersion: res.proposal.basePolicyVersion,
    decision: "approve",
    challengeToken: res.proposal.challengeToken,
  });
  return confirmed.policyVersion;
}

class StaticMockQuoteProvider implements PlanQuoteProvider {
  flowCreditsPerItem = 2;
  colabCuPerHourMinor = 200;
  billingStatus: "free_playground_verified" | "paid_key" | "unknown" = "free_playground_verified";

  async getStepQuote(request: StepQuoteRequest): Promise<StepQuoteResult> {
    if (request.platform === "flow") {
      return {
        known: true,
        flowCreditsPerItem: this.flowCreditsPerItem,
        creditPool: "daily_flow_credits",
        note: "controlled quote",
      };
    }
    if (request.platform === "colab") {
      return {
        known: true,
        colabCuPerHourMinor: this.colabCuPerHourMinor,
        note: "controlled quote",
      };
    }
    return {
      known: true,
      billingStatus: this.billingStatus,
      note: "controlled quote",
    };
  }
}

describe("V06 (#26) Unified dual-entry budget, zero-spend preview, and user authorization", () => {
  it("supports global toolbox budget without project creation, unconfigured zero-spend preview, exact shortfall hints, and tightening-only workspace limits", async () => {
    const dir = createTempDir("ai-hub-v06-global-");
    let db: HubDatabase | null = null;
    try {
      const now = new Date("2026-12-29T10:00:00+08:00");
      db = new HubDatabase(dir);
      const globalProj = db.ensureGlobalToolboxProject();
      assert.equal(globalProj.projectId, GLOBAL_TOOLBOX_PROJECT_ID);

      const quoteProvider = new StaticMockQuoteProvider();
      const policyEngine = new PolicyEngine({ db, quoteProvider, clock: () => now });

      // 1. Unconfigured budget zero-spend preview MUST succeed cleanly with 0 uploads/reservations/submissions
      const uncfgPlan = await policyEngine.previewPlan({
        projectId: GLOBAL_TOOLBOX_PROJECT_ID,
        goal: "未设预算零消费预检",
        steps: [
          {
            stepId: "s_flow_1",
            title: "生成 2 张图",
            platform: "flow",
            action: "flow:generate_image",
            count: 2,
            creditPool: "daily_flow_credits",
            creditsPerItemUpperBound: 2,
          },
        ],
      });
      assert.equal(uncfgPlan.canDispatch, false);
      assert.equal(uncfgPlan.zeroSpendAudit.uploads, 0);
      assert.equal(uncfgPlan.zeroSpendAudit.reservations, 0);
      assert.equal(uncfgPlan.zeroSpendAudit.realSubmissions, 0);
      assert.equal(uncfgPlan.zeroSpendAudit.jobsCreated, 0);
      assert.equal(uncfgPlan.zeroSpendAudit.externalCalls, 0);
      const uncfgUnit = uncfgPlan.costSummaryByUnit.find((u) => u.unitKey === "flow_credits");
      assert.ok(uncfgUnit);
      assert.equal(uncfgUnit.effectiveBottleneck, "unconfigured");
      assert.equal(uncfgUnit.effectiveBottleneckLabel, "未设定上限");
      assert.ok(uncfgUnit.shortfallSuggestions?.includes("调整上限"));
      assert.ok(uncfgUnit.shortfallSuggestions?.includes("减少用量"));

      // 2. Configure global account budget on GLOBAL_TOOLBOX_PROJECT_ID (10 credits account, 2 margin -> 8 allocatable)
      const prop = policyEngine.handlePolicyRequest(
        {
          action: "propose",
          projectId: GLOBAL_TOOLBOX_PROJECT_ID,
          reason: "全局账号预算初始化",
          changes: {
            accountAlias: "v06_shared_acct",
            cycleType: "daily",
            timeZone: "Asia/Shanghai",
            allowedPlatforms: ["flow", "aistudio"],
            allowedActions: ["flow:generate_image", "aistudio:analyze"],
            flow: {
              allowedCreditPools: ["daily_flow_credits"],
              flowCredits: { accountCycleLimit: 10, safetyMargin: 2 },
              imageCount: { accountCycleLimit: 10 },
            },
            aistudio: {
              modelLimits: {
                "gemini-2.5-pro": { accountCycleLimit: 5, taskLimit: 3 },
              },
            },
          },
        },
        "panel",
      );
      assert.equal(prop.status, "pending_confirmation");
      assert.ok(prop.proposal);
      assert.equal(prop.proposal.scopeLabel, "全局工具箱");
      assert.equal(prop.proposal.cycleKey, "2026-12-29");
      assert.ok(prop.proposal.inFlightReservedSummary?.includes("0"));

      policyEngine.confirmPolicyProposal({
        projectId: GLOBAL_TOOLBOX_PROJECT_ID,
        proposalId: prop.proposal.proposalId,
        basePolicyVersion: prop.proposal.basePolicyVersion,
        decision: "approve",
        challengeToken: prop.proposal.challengeToken,
      });

      // 3. Plan needing 11 credits when account remaining is 10 and safety margin is 2 (allocatable 8) -> shortfall 3 ("还差 3 积分")
      const overPlan = await policyEngine.previewPlan({
        projectId: GLOBAL_TOOLBOX_PROJECT_ID,
        goal: "超额缺口测试",
        steps: [
          {
            stepId: "s_flow_over",
            title: "生成 5.5 等值 11 积分",
            platform: "flow",
            action: "flow:generate_image",
            count: 1,
            creditPool: "daily_flow_credits",
            creditsPerItemUpperBound: 11,
          },
        ],
      });
      assert.equal(overPlan.canDispatch, false);
      const overUnit = overPlan.costSummaryByUnit.find((u) => u.unitKey === "flow_credits");
      assert.ok(overUnit);
      assert.equal(overUnit.shortfallMinor, 3);
      assert.equal(overUnit.shortfallHintDisplay, "还差 3 积分");
      assert.equal(overUnit.effectiveBottleneck, "account_cycle");
      assert.deepEqual(overUnit.shortfallSuggestions, ["减少用量", "调整上限"]);

      // 4. Plan needing 9 credits: fits raw account remaining (10) but exceeds allocatable (8) -> bottleneck is safety_margin!
      const marginPlan = await policyEngine.previewPlan({
        projectId: GLOBAL_TOOLBOX_PROJECT_ID,
        goal: "安全余量限制测试",
        steps: [
          {
            stepId: "s_flow_margin",
            title: "9 积分测试",
            platform: "flow",
            action: "flow:generate_image",
            count: 1,
            creditPool: "daily_flow_credits",
            creditsPerItemUpperBound: 9,
          },
        ],
      });
      const marginUnit = marginPlan.costSummaryByUnit.find((u) => u.unitKey === "flow_credits");
      assert.equal(marginUnit?.effectiveBottleneck, "safety_margin");
      assert.equal(marginUnit?.effectiveBottleneckLabel, "安全余量");
      assert.equal(marginUnit?.shortfallHintDisplay, "还差 1 积分");

      // 5. Workspace project binding to the SAME accountAlias with tightening-only limits
      // MUST NOT wipe out Global Toolbox's shared AI Studio account limit (5) or exceed account cap (10)!
      const wsDir = path.join(dir, "ws-tight");
      fs.mkdirSync(wsDir, { recursive: true });
      const wsProj = db.upsertWorkspaceProject({ workspacePath: wsDir, projectAlias: "收紧工作区" });
      approvePolicy(policyEngine, wsProj.projectId, {
        accountAlias: "v06_shared_acct",
        allowedPlatforms: ["flow", "aistudio"],
        allowedActions: ["flow:generate_image", "aistudio:analyze"],
        flow: {
          allowedCreditPools: ["daily_flow_credits"],
          // Requesting projectLimit=50 > shared account 10 CANNOT widen allocatable beyond 8!
          flowCredits: { projectLimit: 50, taskLimit: 4 },
          imageCount: { projectLimit: 20, taskLimit: 10 },
        },
        aistudio: {
          // Setting only taskLimit=2 MUST NOT clear Global Toolbox's accountCycleLimit=5!
          modelLimits: {
            "gemini-2.5-pro": { taskLimit: 2 },
          },
        },
      });

      const wsOverview = policyEngine.getOverview(wsProj.projectId);
      const wsFlow = wsOverview.budgets.find((b) => b.platform === "flow" && b.unitKey === "flow_credits");
      assert.ok(wsFlow);
      assert.equal(wsFlow.allocatableMinor, 4, "Task limit 4 tightens below account allocatable 8");
      assert.equal(wsFlow.effectiveBottleneck, "single_task");

      const globalAfterWs = policyEngine.getOverview(GLOBAL_TOOLBOX_PROJECT_ID);
      const globalAi = globalAfterWs.budgets.find(
        (b) => b.platform === "aistudio" && b.unitKey === "model:gemini-2.5-pro",
      );
      assert.equal(
        globalAi?.accountCycleLimitMinor,
        5,
        "Workspace tightening MUST NOT wipe Global Toolbox shared AI Studio accountCycleLimit",
      );
    } finally {
      db?.close();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("enforces atomic dual-entry contention, requestKey idempotency, cross-day unsettled carry-forward, price/account/version drift protection, and immediate tighten/revoke", async () => {
    const dir = createTempDir("ai-hub-v06-race-");
    let db: HubDatabase | null = null;
    try {
      let currentNow = new Date("2026-12-29T23:50:00+08:00");
      db = new HubDatabase(dir);
      const globalProj = db.ensureGlobalToolboxProject();
      const wsDir = path.join(dir, "ws-agent");
      fs.mkdirSync(wsDir, { recursive: true });
      const wsProj = db.upsertWorkspaceProject({ workspacePath: wsDir, projectAlias: "Agent工作区" });

      const quoteProvider = new StaticMockQuoteProvider();
      const policyEngine = new PolicyEngine({ db, quoteProvider, clock: () => currentNow });
      const driver = new SimulatedStepDriver();
      const worker = new WorkerEngine({ db, policyEngine, driver, clock: () => currentNow });

      // Total shared account budget = 2 Flow credits (enough for strictly ONE 2-credit run!)
      const vGlobal = approvePolicy(policyEngine, globalProj.projectId, {
        accountAlias: "race_acct",
        allowedPlatforms: ["flow"],
        allowedActions: ["flow:generate_image"],
        flow: {
          allowedCreditPools: ["daily_flow_credits"],
          flowCredits: { accountCycleLimit: 2, safetyMargin: 0 },
          imageCount: { accountCycleLimit: 5 },
        },
      });
      const vWs = approvePolicy(policyEngine, wsProj.projectId, {
        accountAlias: "race_acct",
        allowedPlatforms: ["flow"],
        allowedActions: ["flow:generate_image"],
        flow: {
          allowedCreditPools: ["daily_flow_credits"],
          flowCredits: { projectLimit: 2, taskLimit: 2 },
          imageCount: { projectLimit: 5, taskLimit: 5 },
        },
      });

      const manualPlan = await policyEngine.previewPlan({
        projectId: globalProj.projectId,
        goal: "手动抢占最后2积分",
        steps: [
          {
            stepId: "s_m",
            title: "手动生图",
            platform: "flow",
            action: "flow:generate_image",
            count: 1,
            creditPool: "daily_flow_credits",
            creditsPerItemUpperBound: 2,
          },
        ],
      });
      const agentPlan = await policyEngine.previewPlan({
        projectId: wsProj.projectId,
        goal: "Agent抢占最后2积分",
        steps: [
          {
            stepId: "s_a",
            title: "Agent生图",
            platform: "flow",
            action: "flow:generate_image",
            count: 1,
            creditPool: "daily_flow_credits",
            creditsPerItemUpperBound: 2,
          },
        ],
      });

      const [resManual, resAgent] = await Promise.all([
        worker.submitPlan(
          {
            projectId: globalProj.projectId,
            planId: manualPlan.planId,
            policyVersion: vGlobal,
            requestKey: "race-manual-1",
            simulation: { stepOverrides: { s_m: { delayMs: 25 } } },
          },
          { trustedCallerRole: "panel" },
        ),
        worker.submitPlan(
          {
            projectId: wsProj.projectId,
            planId: agentPlan.planId,
            policyVersion: vWs,
            requestKey: "race-agent-1",
            simulation: { stepOverrides: { s_a: { delayMs: 25 } } },
          },
          { trustedCallerRole: "agent" },
        ),
      ]);

      const completed = [resManual, resAgent].filter((r) => r.job.status === "completed");
      const blocked = [resManual, resAgent].filter((r) => r.job.status === "blocked");
      assert.equal(completed.length, 1, "Strictly ONE concurrent entry wins the last unit");
      assert.equal(blocked.length, 1, "The other concurrent entry MUST be blocked");
      assert.equal(blocked[0]!.job.blockedCode, HUB_ERROR_CODES.BUDGET_BLOCKED);

      // Duplicate requestKey MUST replay idempotently without double-reserving
      const dupReplay = await worker.submitPlan(
        {
          projectId: globalProj.projectId,
          planId: manualPlan.planId,
          policyVersion: vGlobal,
          requestKey: "race-manual-1",
          simulation: { stepOverrides: { s_m: { delayMs: 25 } } },
        },
        { trustedCallerRole: "panel" },
      );
      assert.equal(dupReplay.idempotentReplay, true);
      assert.equal(dupReplay.job.jobId, resManual.job.jobId);

      // Simulate cross-day unsettled reservation (day 1 reserved 2, clock advances to day 2)
      policyEngine.recordUsageSnapshotForTesting({
        projectId: globalProj.projectId,
        platform: "flow",
        unitKey: "flow_credits",
        scale: 1,
        accountUsedMinor: 0,
        accountReservedMinor: 2,
        cycleKeyOverride: "2026-12-29",
      });
      currentNow = new Date("2026-12-30T00:15:00+08:00");
      const day2Overview = policyEngine.getOverview(globalProj.projectId);
      const day2Flow = day2Overview.budgets.find((b) => b.unitKey === "flow_credits");
      assert.equal(day2Flow?.crossDayUnsettledReservedMinor, 2);
      assert.ok(day2Flow?.crossDayUnsettledWarning?.includes("跨日未决"));
      assert.equal(day2Flow?.allocatableMinor, 0, "Cross-day unsettled reservation reduces day-2 allocatable to 0");

      const day2Plan = await policyEngine.previewPlan({
        projectId: globalProj.projectId,
        goal: "跨日未决预留重检",
        steps: [
          {
            stepId: "s_d2",
            title: "跨日测试图",
            platform: "flow",
            action: "flow:generate_image",
            count: 1,
            creditPool: "daily_flow_credits",
            creditsPerItemUpperBound: 2,
          },
        ],
      });
      assert.equal(day2Plan.canDispatch, false);
      assert.ok(day2Plan.unknownItems.some((m) => m.includes("跨周期")));

      // Clear unsettled reservation & raise limit to 10 for drift checks
      policyEngine.recordUsageSnapshotForTesting({
        projectId: globalProj.projectId,
        platform: "flow",
        unitKey: "flow_credits",
        scale: 1,
        accountUsedMinor: 0,
        accountReservedMinor: 0,
        cycleKeyOverride: "2026-12-30",
      });
      const vRaised = approvePolicy(policyEngine, globalProj.projectId, {
        flow: { flowCredits: { accountCycleLimit: 10 } },
      });

      // Price spike check between preview (2) and submit (5)
      const spikePlan = await policyEngine.previewPlan({
        projectId: globalProj.projectId,
        goal: "涨价阻断测试",
        steps: [
          {
            stepId: "s_spike",
            title: "涨价图",
            platform: "flow",
            action: "flow:generate_image",
            count: 1,
            creditPool: "daily_flow_credits",
            creditsPerItemUpperBound: 2,
          },
        ],
      });
      const spikeRes = await worker.submitPlan(
        {
          projectId: globalProj.projectId,
          planId: spikePlan.planId,
          policyVersion: vRaised,
          requestKey: "spike-check-1",
          simulation: { stepOverrides: { s_spike: { liveFlowCreditsPerItem: 5 } } },
        },
        { trustedCallerRole: "agent" },
      );
      assert.equal(spikeRes.job.status, "blocked");
      assert.equal(spikeRes.job.blockedCode, HUB_ERROR_CODES.BUDGET_BLOCKED);

      // policyVersion drift rejection
      await assert.rejects(
        () =>
          worker.submitPlan(
            {
              projectId: globalProj.projectId,
              planId: spikePlan.planId,
              policyVersion: vGlobal, // stale version!
              requestKey: "stale-ver-1",
            },
            { trustedCallerRole: "agent" },
          ),
        (err: unknown) => isHubError(err) && err.code === HUB_ERROR_CODES.POLICY_CONFLICT,
      );

      // Account switch between preview and submit -> ACCOUNT_MISMATCH!
      const vSwitched = approvePolicy(policyEngine, globalProj.projectId, {
        accountAlias: "switched_acct_2",
      });
      const switchRes = await worker.submitPlan(
        {
          projectId: globalProj.projectId,
          planId: spikePlan.planId,
          policyVersion: vSwitched,
          requestKey: "acct-switch-1",
        },
        { trustedCallerRole: "agent" },
      );
      assert.equal(switchRes.job.status, "blocked");
      assert.equal(switchRes.job.blockedCode, HUB_ERROR_CODES.ACCOUNT_MISMATCH);

      // Immediate tightening works right away (NO proposal confirmation needed)
      const tightenRes = policyEngine.handlePolicyRequest(
        {
          action: "tighten",
          projectId: globalProj.projectId,
          reason: "立即收紧上限",
          changes: { flow: { flowCredits: { accountCycleLimit: 4 } } },
        },
        "panel",
      );
      assert.equal(tightenRes.status, "applied_tightening");
      assert.equal(tightenRes.applied, true);

      // Immediate revoke preserves prior job records while blocking new dispatches
      const revokeRes = policyEngine.handlePolicyRequest(
        { action: "revoke", projectId: globalProj.projectId, reason: "紧急撤销" },
        "panel",
      );
      assert.equal(revokeRes.status, "revoked");
      const preservedJob = worker.loadJobDetail(globalProj.projectId, resManual.job.jobId);
      assert.ok(preservedJob, "Revoking policy MUST preserve in-flight/historical job records");
    } finally {
      db?.close();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("enforces manualSingleRun authorization boundary: panel can run once within budget, NEVER widens Agent permissions, Agent CANNOT self-grant", async () => {
    const dir = createTempDir("ai-hub-v06-manual-");
    let db: HubDatabase | null = null;
    try {
      const now = new Date("2026-12-29T12:00:00+08:00");
      db = new HubDatabase(dir);
      const globalProj = db.ensureGlobalToolboxProject();
      const policyEngine = new PolicyEngine({
        db,
        quoteProvider: new StaticMockQuoteProvider(),
        clock: () => now,
      });
      const worker = new WorkerEngine({
        db,
        policyEngine,
        driver: new SimulatedStepDriver(),
        clock: () => now,
      });

      // Configure budget for Flow, BUT DO NOT authorize Flow in allowedPlatforms/allowedActions for Agent!
      const v1 = approvePolicy(policyEngine, globalProj.projectId, {
        accountAlias: "manual_bound_acct",
        allowedPlatforms: ["aistudio"],
        allowedActions: ["aistudio:analyze"],
        flow: {
          allowedCreditPools: ["daily_flow_credits"],
          flowCredits: { accountCycleLimit: 10, taskLimit: 4 },
          imageCount: { accountCycleLimit: 10, taskLimit: 4 },
        },
        aistudio: {
          modelLimits: { "gemini-2.5-pro": { accountCycleLimit: 5 } },
        },
      });

      const flowPlan = await policyEngine.previewPlan({
        projectId: globalProj.projectId,
        goal: "未授权给Agent的Flow单次手动图",
        steps: [
          {
            stepId: "s_flow_manual",
            title: "手动单次生图",
            platform: "flow",
            action: "flow:generate_image",
            count: 1,
            creditPool: "daily_flow_credits",
            creditsPerItemUpperBound: 2,
          },
        ],
      });
      assert.equal(flowPlan.canDispatch, false);
      assert.ok(flowPlan.blockers.every((b) => b.code === HUB_ERROR_CODES.AUTH_REQUIRED));

      // 1. Agent trying to pass manualSingleRun=true MUST be rejected!
      await assert.rejects(
        () =>
          worker.submitPlan(
            {
              projectId: globalProj.projectId,
              planId: flowPlan.planId,
              policyVersion: v1,
              requestKey: "agent-spoof-manual",
              manualSingleRun: true,
            },
            { trustedCallerRole: "agent" },
          ),
        (err: unknown) => isHubError(err) && err.code === HUB_ERROR_CODES.CONFIRMATION_REQUIRED,
      );

      // 2. Trusted panel single manual run SUCCEEDS within configured budget limits!
      const manualRun = await worker.submitPlan(
        {
          projectId: globalProj.projectId,
          planId: flowPlan.planId,
          policyVersion: v1,
          requestKey: "panel-single-manual-1",
          manualSingleRun: true,
        },
        { trustedCallerRole: "panel" },
      );
      assert.equal(manualRun.job.status, "completed");
      assert.equal(manualRun.job.manualSingleRun, true);

      // 3. policyVersion & allowedPlatforms/allowedActions MUST remain completely untouched!
      const policyAfter = policyEngine.getOverview(globalProj.projectId);
      assert.equal(policyAfter.policyVersion, v1);
      assert.deepEqual(policyAfter.allowedPlatforms, ["aistudio"]);
      assert.deepEqual(policyAfter.allowedActions, ["aistudio:analyze"]);

      // 4. Subsequent Agent submission for the exact same plan MUST still be blocked with AUTH_REQUIRED!
      const agentAttempt = await worker.submitPlan(
        {
          projectId: globalProj.projectId,
          planId: flowPlan.planId,
          policyVersion: v1,
          requestKey: "agent-followup-after-manual",
        },
        { trustedCallerRole: "agent" },
      );
      assert.equal(agentAttempt.job.status, "blocked");
      assert.equal(agentAttempt.job.blockedCode, HUB_ERROR_CODES.AUTH_REQUIRED);
    } finally {
      db?.close();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});
