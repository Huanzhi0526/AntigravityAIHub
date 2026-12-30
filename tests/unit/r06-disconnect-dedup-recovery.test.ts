import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  AuthorizationGrantManager,
  PolicyEngine,
  type PlanQuoteProvider,
} from "../../src/policy/index.js";
import {
  HUB_ERROR_CODES,
  HubError,
  detectSensitivePatterns,
} from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";
import {
  SubmissionGuardLedger,
  WorkerEngine,
  acquireOrDeduplicateSubmission,
  assertEligibleForUnsubmittedRetry,
  buildOverviewPriorityAlerts,
} from "../../src/worker/index.js";

const tempDirs: string[] = [];

function createTestEnv(initialClockIso = "2026-12-30T03:00:00.000Z") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r06-unit-"));
  tempDirs.push(dir);
  const dbPath = path.join(dir, "hub.sqlite");
  const db = new HubDatabase(dbPath);
  const project = db.ensureGlobalToolboxProject();
  const clock = () => new Date(initialClockIso);

  const quoteProvider: PlanQuoteProvider = {
    async getStepQuote(req) {
      if (req.platform === "flow" && req.action === "flow:generate_image") {
        return {
          known: true,
          flowCreditsPerItem: 2,
          creditPool: "daily_flow_credits",
          platformVerifiedAvailableMinor: 100,
          note: "controlled quote",
        };
      }
      if (req.platform === "colab") {
        return {
          known: true,
          colabCuPerHourMinor: 100,
          note: "controlled colab quote",
        };
      }
      return {
        known: true,
        billingStatus: "free_playground_verified",
        note: "controlled aistudio quote",
      };
    },
  };

  const policyEngine = new PolicyEngine({ db, quoteProvider, clock });
  const workerEngine = new WorkerEngine({ db, policyEngine, clock });
  const grantManager = new AuthorizationGrantManager({ db, clock });
  const guard = new SubmissionGuardLedger(db);

  const approveBasePolicy = (accountAlias = "acct-r06", creditLimit = 50) => {
    const prop = policyEngine.handlePolicyRequest(
      {
        action: "propose",
        projectId: project.projectId,
        reason: "R06 测试基线授权",
        changes: {
          accountAlias,
          allowedPlatforms: ["flow", "colab", "aistudio"],
          allowedActions: ["flow:generate_image", "colab:run_script", "aistudio:analyze"],
          flow: {
            flowCredits: {
              accountCycleLimit: creditLimit,
              projectLimit: creditLimit,
              taskLimit: 20,
              safetyMargin: 0,
            },
            imageCount: {
              accountCycleLimit: 50,
              projectLimit: 50,
              taskLimit: 10,
              safetyMargin: 0,
            },
            allowedCreditPools: ["daily_flow_credits"],
          },
          colab: {
            cu: {
              accountCycleLimit: 20,
              projectLimit: 20,
              taskLimit: 10,
              safetyMargin: 0,
            },
            durationMinutes: {
              accountCycleLimit: 240,
              projectLimit: 240,
              taskLimit: 60,
              safetyMargin: 0,
            },
          },
        },
      },
      "agent",
    );
    assert.equal(prop.status, "pending_confirmation");
    const confirmed = policyEngine.confirmPolicyProposal({
      projectId: project.projectId,
      proposalId: prop.proposal!.proposalId,
      basePolicyVersion: prop.proposal!.basePolicyVersion,
      decision: "approve",
      challengeToken: prop.proposal!.challengeToken,
    });
    assert.equal(confirmed.applied, true);
    return confirmed.policyVersion;
  };

  return {
    dir,
    dbPath,
    db,
    project,
    clock,
    quoteProvider,
    policyEngine,
    workerEngine,
    grantManager,
    guard,
    approveBasePolicy,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      // ignore Windows temp cleanup timing
    }
  }
});

describe("R06 (#54) 失联与防重复提交单元测试", () => {
  it("提交前持久化固化全部六态生命周期并严格执行重试门禁", () => {
    const env = createTestEnv();
    try {
      const base = {
        jobId: "job_r06_phases",
        projectId: env.project.projectId,
        requestKey: "rk-six-phases",
        platform: "flow" as const,
      };

      // 1. unsubmitted — 唯一允许重试的状态
      const u = env.guard.recordPreSubmitCommitment({
        ...base,
        stepId: "s_unsubmitted",
        submissionPhase: "unsubmitted",
        resourceState: "none",
      });
      assert.equal(u.submissionPhase, "unsubmitted");
      assert.equal(u.cancelDoesNotImplyRefund, true);
      assert.equal(u.fetchOnlyZeroRegeneration, true);
      const okRetry = assertEligibleForUnsubmittedRetry(env.db, base.jobId, "s_unsubmitted");
      assert.equal(okRetry.eligible, true);
      assert.equal(okRetry.phase, "unsubmitted");

      // 2. outcome_unknown — 硬性禁止盲目重投
      env.guard.recordPreSubmitCommitment({
        ...base,
        stepId: "s_unknown",
        submissionPhase: "outcome_unknown",
        resourceState: "none",
      });
      assert.throws(
        () => assertEligibleForUnsubmittedRetry(env.db, base.jobId, "s_unknown"),
        (err: unknown) => err instanceof HubError && err.code === HUB_ERROR_CODES.SUBMISSION_UNKNOWN && err.possibleCharge === true,
      );

      // 3. accepted — 硬性禁止盲目重投
      env.guard.recordPreSubmitCommitment({
        ...base,
        stepId: "s_accepted",
        submissionPhase: "accepted",
        resourceState: "none",
      });
      assert.throws(
        () => assertEligibleForUnsubmittedRetry(env.db, base.jobId, "s_accepted"),
        (err: unknown) => err instanceof HubError && err.code === HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
      );

      // 4. saved — 硬性禁止盲目重投（取回已有文件绝不重新生成）
      env.guard.recordPreSubmitCommitment({
        ...base,
        stepId: "s_saved",
        submissionPhase: "saved",
        resourceState: "released_verified",
      });
      assert.throws(
        () => assertEligibleForUnsubmittedRetry(env.db, base.jobId, "s_saved"),
        (err: unknown) => err instanceof HubError && err.code === HUB_ERROR_CODES.SUBMISSION_UNKNOWN && err.possibleCharge === false,
      );

      // 5. pending_settlement — 硬性禁止盲目重投
      env.guard.recordPreSubmitCommitment({
        ...base,
        stepId: "s_pending_settle",
        submissionPhase: "pending_settlement",
        resourceState: "none",
      });
      assert.throws(
        () => assertEligibleForUnsubmittedRetry(env.db, base.jobId, "s_pending_settle"),
        (err: unknown) => err instanceof HubError && err.code === HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
      );

      // 6. active / release_pending 资源状态 — 即使 phase 为 unsubmitted 也必须禁止重投
      env.guard.recordPreSubmitCommitment({
        ...base,
        stepId: "s_res_active",
        platform: "colab",
        submissionPhase: "unsubmitted",
        resourceState: "active",
      });
      assert.throws(
        () => assertEligibleForUnsubmittedRetry(env.db, base.jobId, "s_res_active"),
        (err: unknown) => err instanceof HubError && err.code === HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
      );

      env.guard.recordPreSubmitCommitment({
        ...base,
        stepId: "s_res_release_pending",
        platform: "colab",
        submissionPhase: "unsubmitted",
        resourceState: "release_pending",
      });
      assert.throws(
        () => assertEligibleForUnsubmittedRetry(env.db, base.jobId, "s_res_release_pending"),
        (err: unknown) => err instanceof HubError && err.code === HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
      );
    } finally {
      env.db.close();
    }
  });

  it("并发双击与 Agent 重发同一 requestKey 原子防重：零双扣、零重复执行、冲突载荷硬拒绝", async () => {
    const env = createTestEnv();
    try {
      const policyVersion = env.approveBasePolicy("acct-r06", 20);

      // 底层锁并发防重验证
      const first = acquireOrDeduplicateSubmission(env.db, {
        projectId: env.project.projectId,
        requestKey: "rk-lock-only",
        payloadFingerprint: "fp-same",
        jobId: "job_first",
      });
      const dup = acquireOrDeduplicateSubmission(env.db, {
        projectId: env.project.projectId,
        requestKey: "rk-lock-only",
        payloadFingerprint: "fp-same",
        jobId: "job_second",
      });
      assert.equal(first.deduplicated, false);
      assert.equal(dup.deduplicated, true);
      assert.equal(dup.existingJobId, "job_first");
      assert.throws(
        () =>
          acquireOrDeduplicateSubmission(env.db, {
            projectId: env.project.projectId,
            requestKey: "rk-lock-only",
            payloadFingerprint: "fp-different",
            jobId: "job_third",
          }),
        (err: unknown) => err instanceof HubError && err.code === HUB_ERROR_CODES.IDEMPOTENCY_CONFLICT,
      );

      // 准备一次授权与预检计划，模拟右栏双击 + Agent 同时并发重发同一 requestKey
      const plan = await env.policyEngine.previewPlan({
        projectId: env.project.projectId,
        goal: "防重复扣费生图",
        steps: [
          {
            stepId: "img1",
            title: "生成单张海报",
            platform: "flow",
            action: "flow:generate_image",
            count: 1,
            creditPool: "daily_flow_credits",
            creditsPerItemUpperBound: 2,
            executionChannel: "simulated",
          },
        ],
      });
      assert.equal(plan.canDispatch, true);

      const grantProp = env.grantManager.proposeGrant(
        {
          projectId: env.project.projectId,
          grantMode: "once",
          accountAlias: "acct-r06",
          platform: "flow",
          allowedActions: ["flow:generate_image"],
          allowedChannels: ["simulated"],
          maxUses: 1,
          maxSingleCostMinor: 2,
          maxCumulativeCostMinor: 2,
          costUnitKey: "flow_credits",
          costUnitLabel: "积分",
          expiresAt: "2027-01-05T00:00:00.000Z",
          boundPlanId: plan.planId,
        },
        "panel",
      );
      const confirmedGrant = env.grantManager.confirmGrant(
        {
          projectId: env.project.projectId,
          grantId: grantProp.grantId,
          decision: "approve",
          challengeToken: grantProp.challengeToken,
        },
        "panel",
      );
      assert.equal(confirmedGrant.status, "active");

      const [rPanel, rAgent, rPanelDup] = await Promise.all([
        env.workerEngine.submitPlan(
          {
            projectId: env.project.projectId,
            planId: plan.planId,
            policyVersion,
            requestKey: "rk-concurrent-001",
            grantId: confirmedGrant.grantId,
          },
          { trustedCallerRole: "panel" },
        ),
        env.workerEngine.submitPlan(
          {
            projectId: env.project.projectId,
            planId: plan.planId,
            policyVersion,
            requestKey: "rk-concurrent-001",
            grantId: confirmedGrant.grantId,
          },
          { trustedCallerRole: "agent" },
        ),
        env.workerEngine.submitPlan(
          {
            projectId: env.project.projectId,
            planId: plan.planId,
            policyVersion,
            requestKey: "rk-concurrent-001",
            grantId: confirmedGrant.grantId,
          },
          { trustedCallerRole: "panel" },
        ),
      ]);

      const jobIds = new Set([rPanel.job.jobId, rAgent.job.jobId, rPanelDup.job.jobId]);
      assert.equal(jobIds.size, 1, "并发双击与 Agent 重发必须归并为同一 jobId");
      const replayCount = [rPanel, rAgent, rPanelDup].filter((r) => r.idempotentReplay).length;
      assert.equal(replayCount, 2, "其余两次请求必须命中幂等回放");

      // 断言授权只扣用 1 次、预算只扣用 2 积分（绝不双扣）
      const grantAfter = env.grantManager.getGrant(env.project.projectId, confirmedGrant.grantId);
      assert.equal(grantAfter?.usedCount, 1);
      assert.equal(grantAfter?.usedCostMinor, 2);

      const flowBudget = env.policyEngine
        .getOverview(env.project.projectId)
        .budgets.find((b) => b.unitKey === "flow_credits");
      assert.equal(flowBudget?.projectUsedMinor, 2);

      // 断言生命周期已固化为 saved 且包含不变量标记
      const jobDetail = env.workerEngine.loadJobDetail(env.project.projectId, rPanel.job.jobId)!;
      assert.equal(jobDetail.submissionPhase, "saved");
      assert.equal(jobDetail.cancelDoesNotImplyRefund, true);
      assert.equal(jobDetail.fetchOnlyZeroRegeneration, true);
      assert.equal(jobDetail.steps[0]?.submissionPhase, "saved");
    } finally {
      env.db.close();
    }
  });

  it("断网与数据库重开恢复：优先找回已完成项、允许暂停后续、硬拦未知重试、仅允许重试明确未提交项", async () => {
    const env = createTestEnv();
    const policyVersion = env.approveBasePolicy("acct-r06", 40);

    const plan = await env.policyEngine.previewPlan({
      projectId: env.project.projectId,
      goal: "两步失联恢复流水线",
      steps: [
        {
          stepId: "s1_ok",
          title: "第一张已成功海报",
          platform: "flow",
          action: "flow:generate_image",
          count: 1,
          creditPool: "daily_flow_credits",
          creditsPerItemUpperBound: 2,
          executionChannel: "simulated",
        },
        {
          stepId: "s2_disconnect",
          title: "第二张断线未明海报",
          platform: "flow",
          action: "flow:generate_image",
          count: 1,
          dependsOn: ["s1_ok"],
          creditPool: "daily_flow_credits",
          creditsPerItemUpperBound: 2,
          executionChannel: "simulated",
        },
      ],
    });
    assert.equal(plan.canDispatch, true);

    const submitRes = await env.workerEngine.submitPlan({
      projectId: env.project.projectId,
      planId: plan.planId,
      policyVersion,
      requestKey: "rk-disconnect-restart",
      simulation: {
        stepOverrides: {
          s1_ok: { outcome: "succeed", settlementSource: "platform_verified" },
          s2_disconnect: { outcome: "unknown_submission", remoteStateAfterDisconnect: "unknown" },
        },
      },
    });
    assert.equal(submitRes.job.status, "reconciling");
    assert.equal(submitRes.job.completedSteps, 1);
    const jobId = submitRes.job.jobId;
    env.db.close();

    // 模拟面板关闭与服务彻底重开：新建 DB/Engine 实例连接同一 SQLite 文件
    const db2 = new HubDatabase(env.dbPath);
    try {
      const policy2 = new PolicyEngine({ db: db2, quoteProvider: env.quoteProvider, clock: env.clock });
      const worker2 = new WorkerEngine({ db: db2, policyEngine: policy2, clock: env.clock });

      const startupSummary = await worker2.reconcileOnStartup({ continueDownstream: false });
      assert.equal(startupSummary.scannedJobs >= 1, true);
      assert.equal(startupSummary.resubmitCount, 0);
      assert.equal(startupSummary.regenerateCount, 0);

      const loadedAfterRestart = worker2.loadJobDetail(env.project.projectId, jobId)!;
      const step1 = loadedAfterRestart.steps.find((s) => s.stepId === "s1_ok")!;
      const step2 = loadedAfterRestart.steps.find((s) => s.stepId === "s2_disconnect")!;
      assert.equal(step1.submissionPhase, "saved", "已完成项必须在重启后保持 saved 并优先找回展示");
      assert.equal(step2.submissionPhase, "outcome_unknown", "断线结果未明项必须保持 outcome_unknown");
      assert.equal(step2.canSafeRetry, false);

      // 硬性拦截对 outcome_unknown 项的盲目重试
      await assert.rejects(
        () =>
          worker2.handleControl(
            {
              action: "retry_unsubmitted",
              projectId: env.project.projectId,
              jobId,
              stepId: "s2_disconnect",
            },
            "agent",
          ),
        (err: unknown) => err instanceof HubError && err.code === HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
      );

      // 先对账并明确证实为 unsubmitted（not_submitted）
      const reconcileNotSub = await worker2.handleControl(
        {
          action: "reconcile",
          projectId: env.project.projectId,
          jobId,
          stepId: "s2_disconnect",
          simulation: { remoteState: "not_submitted" },
        },
        "panel",
      );
      assert.equal(reconcileNotSub.applied, true);
      const step2AfterVerify = reconcileNotSub.job?.steps.find((s) => s.stepId === "s2_disconnect")!;
      assert.equal(step2AfterVerify.submissionPhase, "unsubmitted");
      assert.equal(step2AfterVerify.canSafeRetry, true);

      // 现在才允许安全重试（且绝不重做已完成项 s1_ok）
      const retryRes = await worker2.handleControl(
        {
          action: "retry_unsubmitted",
          projectId: env.project.projectId,
          jobId,
          stepId: "s2_disconnect",
          simulation: { stepOverrides: { s2_disconnect: { outcome: "succeed", settlementSource: "platform_verified" } } },
        },
        "panel",
      );
      assert.equal(retryRes.applied, true);
      const step2Done = retryRes.job?.steps.find((s) => s.stepId === "s2_disconnect")!;
      assert.equal(step2Done.status, "completed");
      assert.equal(step2Done.submissionPhase, "saved");
      assert.equal(retryRes.job?.artifacts.length, 2);
      assert.equal(retryRes.job?.cancelDoesNotImplyRefund, true);
      assert.equal(retryRes.job?.fetchOnlyZeroRegeneration, true);
    } finally {
      db2.close();
    }
  });

  it("总览高优风险提醒严格排序（未释放资源 > 待核对可能扣费 > 等待本人处理）且脱敏 0 命中", () => {
    const env = createTestEnv();
    try {
      // 写入 P3 等待本人处理（策略提案 + 授权申请）
      env.policyEngine.handlePolicyRequest(
        {
          action: "propose",
          projectId: env.project.projectId,
          reason: "等待本人确认提案",
          changes: { accountAlias: "acct-r06" },
        },
        "agent",
      );
      // 写入 P2 结果未明
      env.guard.recordPreSubmitCommitment({
        jobId: "job_p2",
        stepId: "s_p2",
        projectId: env.project.projectId,
        requestKey: "rk-p2",
        platform: "flow",
        submissionPhase: "outcome_unknown",
        resourceState: "none",
        evidenceSummary: "远端超时未回执",
      });
      // 写入 P1 未释放资源
      env.guard.recordPreSubmitCommitment({
        jobId: "job_p1",
        stepId: "s_p1",
        projectId: env.project.projectId,
        requestKey: "rk-p1",
        platform: "colab",
        submissionPhase: "accepted",
        resourceState: "release_pending",
        evidenceSummary: "自建 Colab 实例停机未证实",
      });

      const alerts = buildOverviewPriorityAlerts(env.db, env.project.projectId, {
        clock: env.clock,
        pendingHandoffs: [
          {
            handoffRef: "hoff_demo_001",
            jobId: "job_p3",
            stepId: "s_p3",
            targetModel: "gemini-2.5-flash",
          },
        ],
        pendingGrantCount: 1,
      });

      assert.equal(alerts.hasCriticalRisk, true);
      assert.equal(alerts.highestSeverity, "danger");
      assert.equal(alerts.unreleasedResourceCount, 1);
      assert.equal(alerts.possibleChargeCount, 1);
      assert.equal(alerts.waitingHumanCount, 3);
      assert.equal(alerts.cancelDoesNotImplyRefund, true);
      assert.equal(alerts.fetchOnlyZeroRegeneration, true);
      assert.ok(alerts.invariantsSummary.includes("取消不代表退款"));
      assert.ok(alerts.invariantsSummary.includes("取回已有文件绝不重新生成"));

      // 严格校验排序：所有 P1 在 P2 之前，所有 P2 在 P3 之前
      for (let i = 1; i < alerts.items.length; i++) {
        assert.ok(
          alerts.items[i - 1]!.priorityRank <= alerts.items[i]!.priorityRank,
          "高优风险提醒必须严格按 P1 -> P2 -> P3 排序",
        );
      }
      assert.equal(alerts.items[0]?.category, "unreleased_resource");
      assert.equal(alerts.items[1]?.category, "possible_charge_pending");
      assert.equal(alerts.items[2]?.category, "waiting_human");

      // 脱敏校验
      assert.equal(detectSensitivePatterns(JSON.stringify(alerts)).length, 0);
    } finally {
      env.db.close();
    }
  });
});
