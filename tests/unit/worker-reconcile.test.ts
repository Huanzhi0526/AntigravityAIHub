import assert from "node:assert/strict";
import crypto from "node:crypto";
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
import {
  PLATFORM_OFFICIAL_VERIFY_URLS,
  SimulatedStepDriver,
  WorkerEngine,
  ensureReconcileSchema,
  resolveArtifactTargetPath,
} from "../../src/worker/index.js";

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function approvePolicy(
  policyEngine: PolicyEngine,
  projectId: string,
  changes: PolicyChangesInput,
  reason = "T08 单元测试授权策略",
): number {
  const prop = policyEngine.handlePolicyRequest(
    { action: "propose", projectId, reason, changes },
    "agent",
  );
  if (prop.applied) {
    return prop.policyVersion;
  }
  assert.ok(prop.proposal, "Widening proposal must require confirmation");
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

describe("T08 ReconcileCoordinator & WorkerEngine: lost-receipt reconciliation, unknown hold & safe retry, cross-cycle single settlement, external spend isolation, and atomic artifact recovery", () => {
  it("AC1: persists pre-send attempt record, recovers lost receipt on step 3 after restart by looking up original remoteId first with 0 resubmits, settles once, advances downstream, and stays idempotent on repeat recovery", async () => {
    const dir = createTempDir("ai-hub-t08-ac1-");
    const remoteStorePath = path.join(dir, "simulated-remote-ledger.json");
    const ws = path.join(dir, "ws-ac1");
    const scriptsDir = path.join(ws, "scripts");
    fs.mkdirSync(scriptsDir, { recursive: true });
    const smokePy = path.join(scriptsDir, "smoke.py");
    fs.writeFileSync(smokePy, "print('colab smoke')\n", "utf-8");

    let db1: HubDatabase | null = null;
    let db2: HubDatabase | null = null;
    try {
      db1 = new HubDatabase(dir);
      // Verify T07 migration v4 and T08 ensureReconcileSchema coexist cleanly with zero migration conflict
      assert.equal(db1.schemaVersion, 5, "Schema version is now v5 (Global Toolbox + v4 control + T08 reconcile tables)");
      // Verify ensureReconcileSchema is strictly idempotent
      ensureReconcileSchema(db1);
      ensureReconcileSchema(db1);

      const policy1 = new PolicyEngine({ db: db1 });
      const driver1 = new SimulatedStepDriver({ remoteStorePath });
      const worker1 = new WorkerEngine({ db: db1, policyEngine: policy1, driver: driver1 });

      const proj = db1.upsertWorkspaceProject({ workspacePath: ws, projectAlias: "失联找回项目" });
      const v1 = approvePolicy(policy1, proj.projectId, {
        accountAlias: "对账测试主号",
        allowedPlatforms: ["colab", "flow", "aistudio"],
        allowedActions: ["colab:run_script", "flow:generate_image", "aistudio:analyze"],
        addApprovedScripts: [{ path: smokePy, label: "smoke.py", platform: "colab" }],
        colab: {
          cu: { accountCycleLimit: 10, projectLimit: 10, taskLimit: 5, safetyMargin: 0 },
          durationMinutes: { accountCycleLimit: 90, projectLimit: 90, taskLimit: 30, safetyMargin: 0 },
          maxConcurrentRuntimes: 1,
        },
        flow: {
          flowCredits: { accountCycleLimit: 20, projectLimit: 20, taskLimit: 12, safetyMargin: 0 },
          imageCount: { accountCycleLimit: 20, projectLimit: 20, taskLimit: 8, safetyMargin: 0 },
          allowedCreditPools: ["daily_flow_credits"],
        },
        aistudio: {
          modelLimits: {
            "gemini-2.5-pro": { accountCycleLimit: 10, projectLimit: 10, taskLimit: 5, safetyMargin: 0 },
          },
        },
      });
      const scriptId = policy1.getOverview(proj.projectId).approvedScripts[0]!.scriptId;

      // Build canonical 5-step workflow: AI Studio -> Flow #1 -> Flow #2 -> Flow #3 (lost receipt!) -> Flow #4 -> Colab
      const plan = await policy1.previewPlan({
        projectId: proj.projectId,
        goal: "主方案场景：第三张图提交后断线，恢复先查原任务再继续第四张和 Colab",
        steps: [
          {
            stepId: "s_ai",
            title: "AI Studio 特征分析",
            platform: "aistudio",
            action: "aistudio:analyze",
            modelId: "gemini-2.5-pro",
            submissionCount: 1,
            billingStatus: "free_playground_verified",
          },
          {
            stepId: "s_img1",
            title: "Flow 第 1 张图",
            platform: "flow",
            action: "flow:generate_image",
            dependsOn: ["s_ai"],
            count: 1,
            creditPool: "daily_flow_credits",
            creditsPerItemUpperBound: 2,
          },
          {
            stepId: "s_img2",
            title: "Flow 第 2 张图",
            platform: "flow",
            action: "flow:generate_image",
            dependsOn: ["s_img1"],
            count: 1,
            creditPool: "daily_flow_credits",
            creditsPerItemUpperBound: 2,
          },
          {
            stepId: "s_img3",
            title: "Flow 第 3 张图（提交后断线）",
            platform: "flow",
            action: "flow:generate_image",
            dependsOn: ["s_img2"],
            count: 1,
            creditPool: "daily_flow_credits",
            creditsPerItemUpperBound: 2,
          },
          {
            stepId: "s_img4",
            title: "Flow 第 4 张图",
            platform: "flow",
            action: "flow:generate_image",
            dependsOn: ["s_img3"],
            count: 1,
            creditPool: "daily_flow_credits",
            creditsPerItemUpperBound: 2,
          },
          {
            stepId: "s_colab",
            title: "Colab 训练试跑",
            platform: "colab",
            action: "colab:run_script",
            dependsOn: ["s_img4"],
            scriptId,
            maxDurationMinutes: 15,
            cuRateUpperBound: 2,
          },
        ],
      });
      assert.equal(plan.canDispatch, true);

      // Submit where step 3 (s_img3) succeeds remotely (first running, then succeeded) but receipt is lost!
      const sub = await worker1.submitPlan({
        projectId: proj.projectId,
        planId: plan.planId,
        policyVersion: v1,
        requestKey: "ac1-third-image-disconnect",
        simulation: {
          stepOverrides: {
            s_img3: {
              outcome: "unknown_submission",
              remoteStateAfterDisconnect: "running_then_succeeded",
              actualCostMultiplier: 1,
            },
          },
        },
      });

      assert.equal(sub.job.status, "reconciling");
      assert.equal(sub.job.completedSteps, 3, "AI Studio + Image #1 + Image #2 MUST be preserved");
      const step3Before = sub.job.steps.find((s) => s.stepId === "s_img3")!;
      assert.equal(step3Before.status, "reconciling");
      assert.ok(step3Before.remoteRef, "Expected remoteRef must be persisted before disconnect");
      const att3Before = step3Before.attempts[0]!;
      assert.ok(att3Before.idempotencyToken, "Pre-send idempotencyToken must be persisted");
      assert.ok(att3Before.requestFingerprint, "Pre-send requestFingerprint must be persisted");
      assert.ok(att3Before.submittedAt, "Pre-send submittedAt must be persisted");
      assert.equal(sub.job.steps.find((s) => s.stepId === "s_img4")?.status, "queued");
      assert.equal(sub.job.steps.find((s) => s.stepId === "s_colab")?.status, "queued");

      // Verify Flow credits: img1(2) + img2(2) = 4 used, img3(2) = 2 reserved, img4 & colab NOT dispatched!
      const flowBefore = policy1.getOverview(proj.projectId).budgets.find((b) => b.unitKey === "flow_credits");
      assert.equal(flowBefore?.accountUsedMinor, 4);
      assert.equal(flowBefore?.accountReservedMinor, 2);
      assert.deepEqual(
        driver1.stats.executedSteps.map((s) => s.stepId),
        ["s_ai", "s_img1", "s_img2", "s_img3"],
      );

      // Simulate process exit & clean restart with fresh DB + fresh WorkerEngine + fresh Driver reading remoteStorePath
      db1.close();
      db1 = null;

      db2 = new HubDatabase(dir);
      const policy2 = new PolicyEngine({ db: db2 });
      const driver2 = new SimulatedStepDriver({ remoteStorePath });
      const worker2 = new WorkerEngine({ db: db2, policyEngine: policy2, driver: driver2 });

      // First startup reconcile sees remote task is still running -> binds remoteId, keeps reconciling & reserved!
      const startup1 = await worker2.reconcileOnStartup();
      assert.equal(startup1.scannedJobs, 1);
      assert.equal(startup1.reconciledAttempts, 1);
      assert.equal(startup1.stillReconciling, 1);
      assert.equal(startup1.resubmitCount, 0);
      assert.equal(driver2.stats.lookupCalls, 1, "Startup recovery MUST query remote first");
      assert.equal(driver2.stats.executeCalls, 0, "While remote task is still running, MUST NOT resubmit or run downstream");

      const midJob = worker2.queryJobs({ projectId: proj.projectId, jobId: sub.job.jobId }).job!;
      assert.equal(midJob.status, "reconciling");
      assert.equal(midJob.steps.find((s) => s.stepId === "s_img3")?.attempts[0]?.reconcileOutcome, "found_running");
      assert.equal(
        policy2.getOverview(proj.projectId).budgets.find((b) => b.unitKey === "flow_credits")
          ?.accountReservedMinor,
        2,
      );

      // Second reconcile: remote task has now finished -> recovers original remoteTaskId, settles ONCE,
      // fetches original artifact (0 resubmits for s_img3!), and advances s_img4 & s_colab to completion!
      const rec2 = await worker2.controlJob({
        action: "reconcile",
        projectId: proj.projectId,
        jobId: sub.job.jobId,
      });
      assert.equal(rec2.resubmitCount, 0);
      assert.equal(rec2.regenerateCount, 0);
      assert.equal(rec2.job?.status, "completed");
      assert.equal(rec2.job?.completedSteps, 6);

      // CRITICAL AC1 ASSERTION: s_img3 was NEVER executed again! Only s_img4 and s_colab executed on driver2!
      assert.deepEqual(
        driver2.stats.executedSteps.map((s) => s.stepId),
        ["s_img4", "s_colab"],
        "s_img3 MUST NOT be resubmitted after recovery; only downstream s_img4 and s_colab execute",
      );
      assert.equal(driver2.stats.lookupCalls, 2);

      // Check s_img3 kept the EXACT original remoteTaskId and attemptCount === 1
      const step3After = rec2.job!.steps.find((s) => s.stepId === "s_img3")!;
      assert.equal(step3After.attemptCount, 1);
      assert.equal(step3After.remoteRef, step3Before.remoteRef);
      assert.equal(step3After.settlementSource, "platform_verified");

      // Check exact Flow credits: 4 images * 2 credits = 8 used, 0 reserved (NO double charge!)
      const flowAfter = policy2.getOverview(proj.projectId).budgets.find((b) => b.unitKey === "flow_credits");
      assert.equal(flowAfter?.accountUsedMinor, 8);
      assert.equal(flowAfter?.accountReservedMinor, 0);

      // Check ledger & artifacts count before repeated recovery
      const ledgerCountBeforeRepeat = rec2.job!.ledgerEntries.length;
      const artifactCountBeforeRepeat = rec2.job!.artifacts.length;
      assert.equal(artifactCountBeforeRepeat, 7, "1 AI Studio + 4 Flow images + 2 Colab outputs");

      // Repeat startup reconcile + manual reconcile multiple times -> strictly idempotent!
      const repeatStartup = await worker2.reconcileOnStartup();
      assert.equal(repeatStartup.scannedJobs, 0);
      const repeatManual = await worker2.controlJob({
        action: "reconcile",
        projectId: proj.projectId,
        jobId: sub.job.jobId,
      });
      assert.equal(repeatManual.resubmitCount, 0);
      assert.equal(repeatManual.job!.ledgerEntries.length, ledgerCountBeforeRepeat);
      assert.equal(repeatManual.job!.artifacts.length, artifactCountBeforeRepeat);
      assert.equal(
        policy2.getOverview(proj.projectId).budgets.find((b) => b.unitKey === "flow_credits")
          ?.accountUsedMinor,
        8,
      );
      assert.deepEqual(
        driver2.stats.executedSteps.map((s) => s.stepId),
        ["s_img4", "s_colab"],
      );
    } finally {
      db1?.close();
      db2?.close();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("AC2: holds reconciling & frozen reservation on unknown remote status, blocks downstream (Colab=0), exposes official URL, hard-refuses retry on unknown item, and allows safe retry ONLY after remote confirms not_submitted", async () => {
    const dir = createTempDir("ai-hub-t08-ac2-");
    const ws = path.join(dir, "ws-ac2");
    const scriptsDir = path.join(ws, "scripts");
    fs.mkdirSync(scriptsDir, { recursive: true });
    const smokePy = path.join(scriptsDir, "smoke.py");
    fs.writeFileSync(smokePy, "print('ok')\n", "utf-8");

    let db: HubDatabase | null = null;
    try {
      db = new HubDatabase(dir);
      const policy = new PolicyEngine({ db });
      const driver = new SimulatedStepDriver();
      const worker = new WorkerEngine({ db, policyEngine: policy, driver });

      const proj = db.upsertWorkspaceProject({ workspacePath: ws, projectAlias: "待对账守卫项目" });
      const v1 = approvePolicy(policy, proj.projectId, {
        accountAlias: "守卫测试主号",
        allowedPlatforms: ["colab", "flow"],
        allowedActions: ["colab:run_script", "flow:generate_image"],
        addApprovedScripts: [{ path: smokePy, label: "smoke.py", platform: "colab" }],
        colab: {
          cu: { accountCycleLimit: 10, projectLimit: 10, taskLimit: 5, safetyMargin: 0 },
          durationMinutes: { accountCycleLimit: 90, projectLimit: 90, taskLimit: 30, safetyMargin: 0 },
          maxConcurrentRuntimes: 1,
        },
        flow: {
          flowCredits: { accountCycleLimit: 10, projectLimit: 10, taskLimit: 10, safetyMargin: 0 },
          imageCount: { accountCycleLimit: 10, projectLimit: 10, taskLimit: 10, safetyMargin: 0 },
          allowedCreditPools: ["daily_flow_credits"],
        },
      });
      const scriptId = policy.getOverview(proj.projectId).approvedScripts[0]!.scriptId;

      const plan = await policy.previewPlan({
        projectId: proj.projectId,
        goal: "Flow 第 1 步未知失联 -> 下游第 2 步与 Colab 均禁止派发",
        steps: [
          {
            stepId: "s_flow_unknown",
            title: "Flow 生图（失联未知）",
            platform: "flow",
            action: "flow:generate_image",
            count: 1,
            creditPool: "daily_flow_credits",
            creditsPerItemUpperBound: 3,
          },
          {
            stepId: "s_flow_next",
            title: "Flow 下游图片",
            platform: "flow",
            action: "flow:generate_image",
            dependsOn: ["s_flow_unknown"],
            count: 1,
            creditPool: "daily_flow_credits",
            creditsPerItemUpperBound: 2,
          },
          {
            stepId: "s_colab_gpu",
            title: "Colab 申请算力",
            platform: "colab",
            action: "colab:run_script",
            dependsOn: ["s_flow_next"],
            scriptId,
            maxDurationMinutes: 20,
            cuRateUpperBound: 2,
          },
        ],
      });

      const sub = await worker.submitPlan({
        projectId: proj.projectId,
        planId: plan.planId,
        policyVersion: v1,
        requestKey: "ac2-unknown-hold",
        simulation: {
          stepOverrides: {
            s_flow_unknown: { outcome: "unknown_submission", remoteStateAfterDisconnect: "unknown" },
          },
        },
      });

      assert.equal(sub.job.status, "reconciling");
      assert.equal(sub.job.blockedCode, HUB_ERROR_CODES.SUBMISSION_UNKNOWN);
      assert.equal(
        policy.getOverview(proj.projectId).budgets.find((b) => b.unitKey === "flow_credits")
          ?.accountReservedMinor,
        3,
        "Unknown submission MUST freeze 3 reserved credits",
      );
      assert.deepEqual(
        driver.stats.executedSteps.map((s) => s.stepId),
        ["s_flow_unknown"],
        "Downstream Flow & Colab MUST have 0 dispatches",
      );

      // Reconcile while remote STILL returns unknown
      const recStillUnknown = await worker.controlJob({
        action: "reconcile",
        projectId: proj.projectId,
        jobId: sub.job.jobId,
      });
      assert.equal(recStillUnknown.job?.status, "reconciling");
      assert.ok(
        recStillUnknown.officialVerifyUrls.some(
          (u) => u.platform === "flow" && u.url === PLATFORM_OFFICIAL_VERIFY_URLS.flow,
        ),
        "Must expose official Flow web verification URL",
      );
      const stepUnknown = recStillUnknown.job!.steps.find((s) => s.stepId === "s_flow_unknown")!;
      assert.equal(stepUnknown.canSafeRetry, false, "Unknown step MUST NOT be marked safe-retryable");
      assert.equal(stepUnknown.officialVerifyUrl, PLATFORM_OFFICIAL_VERIFY_URLS.flow);
      assert.equal(
        policy.getOverview(proj.projectId).budgets.find((b) => b.unitKey === "flow_credits")
          ?.accountReservedMinor,
        3,
        "Reservation MUST remain frozen after unknown reconcile",
      );

      // HARD GUARD: Attempting retry_unsubmitted on unknown_submission step MUST throw SUBMISSION_UNKNOWN!
      await assert.rejects(
        () =>
          worker.controlJob({
            action: "retry_unsubmitted",
            projectId: proj.projectId,
            jobId: sub.job.jobId,
            stepId: "s_flow_unknown",
          }),
        (err: unknown) =>
          isHubError(err) &&
          err.code === HUB_ERROR_CODES.SUBMISSION_UNKNOWN &&
          err.possibleCharge === true,
      );
      assert.equal(driver.stats.executeCalls, 1, "Rejected retry MUST NOT invoke executeStep");

      // Now remote explicitly confirms NOT submitted -> reconcile safely releases old 3-credit reservation!
      driver.setRemoteRecordState("s_flow_unknown", { state: "not_submitted" });
      const recNotSub = await worker.controlJob({
        action: "reconcile",
        projectId: proj.projectId,
        jobId: sub.job.jobId,
      });
      assert.equal(
        policy.getOverview(proj.projectId).budgets.find((b) => b.unitKey === "flow_credits")
          ?.accountReservedMinor,
        0,
        "Confirmed not_submitted MUST safely release old 3-credit reservation",
      );
      assert.equal(
        policy.getOverview(proj.projectId).budgets.find((b) => b.unitKey === "flow_credits")
          ?.accountUsedMinor,
        0,
      );
      const stepAfterNotSub = recNotSub.job!.steps.find((s) => s.stepId === "s_flow_unknown")!;
      assert.equal(stepAfterNotSub.canSafeRetry, true, "Confirmed unsubmitted step MUST allow safe retry");

      // Now call retry_unsubmitted -> safely retries s_flow_unknown and advances s_flow_next & s_colab_gpu!
      const retried = await worker.controlJob({
        action: "retry_unsubmitted",
        projectId: proj.projectId,
        jobId: sub.job.jobId,
        stepId: "s_flow_unknown",
      });
      assert.equal(retried.resubmitCount, 1);
      assert.equal(retried.job?.status, "completed");
      assert.equal(retried.job?.completedSteps, 3);
      assert.equal(
        policy.getOverview(proj.projectId).budgets.find((b) => b.unitKey === "flow_credits")
          ?.accountUsedMinor,
        5,
        "Final Flow usage must be 3 + 2 = 5 credits (no double charge from original cancelled attempt)",
      );
      assert.equal(
        policy.getOverview(proj.projectId).budgets.find((b) => b.unitKey === "flow_credits")
          ?.accountReservedMinor,
        0,
      );
    } finally {
      db?.close();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("AC3: carries pending reservation across user-timezone day boundary, settles strictly once next day, isolates external device spend, and distinguishes platform_verified vs estimated settlement sources", async () => {
    const dir = createTempDir("ai-hub-t08-ac3-");
    const ws = path.join(dir, "ws-ac3");
    fs.mkdirSync(ws, { recursive: true });

    let db: HubDatabase | null = null;
    try {
      // Mutable clock in Asia/Shanghai (+08:00):
      // Day 1 23:50 +08:00 = 2026-12-28T15:50:00.000Z
      let currentNow = new Date("2026-12-28T15:50:00.000Z");
      const clock = () => new Date(currentNow.getTime());

      db = new HubDatabase(dir);
      const policy = new PolicyEngine({ db, clock });
      const driver = new SimulatedStepDriver();
      const worker = new WorkerEngine({ db, policyEngine: policy, driver, clock });

      const proj = db.upsertWorkspaceProject({ workspacePath: ws, projectAlias: "跨日对账项目" });
      const v1 = approvePolicy(policy, proj.projectId, {
        accountAlias: "跨日测试主号",
        timeZone: "Asia/Shanghai",
        cycleType: "daily",
        allowedPlatforms: ["flow"],
        allowedActions: ["flow:generate_image"],
        flow: {
          flowCredits: { accountCycleLimit: 8, projectLimit: 20, taskLimit: 8, safetyMargin: 0 },
          imageCount: { accountCycleLimit: 20, projectLimit: 40, taskLimit: 10, safetyMargin: 0 },
          allowedCreditPools: ["daily_flow_credits"],
        },
      });

      // Day 1 23:50: consume 4 credits cleanly -> accountUsed=4 on 2026-12-28
      const planDay1 = await policy.previewPlan({
        projectId: proj.projectId,
        goal: "Day 1 已结算 4 积分",
        steps: [
          {
            stepId: "day1_ok",
            title: "Day 1 两张图",
            platform: "flow",
            action: "flow:generate_image",
            count: 2,
            creditPool: "daily_flow_credits",
            creditsPerItemUpperBound: 2,
          },
        ],
      });
      const day1Done = await worker.submitPlan({
        projectId: proj.projectId,
        planId: planDay1.planId,
        policyVersion: v1,
        requestKey: "ac3-day1-settled-4",
      });
      assert.equal(day1Done.job.status, "completed");

      // Day 1 23:55 (+08:00): submit 2-credit step that disconnects into unknown_submission!
      currentNow = new Date("2026-12-28T15:55:00.000Z");
      const planCrossDay = await policy.previewPlan({
        projectId: proj.projectId,
        goal: "23:55 失联预留 2 积分（跨日核清）",
        steps: [
          {
            stepId: "cross_day_verified",
            title: "23:55 提交失联图（有精确凭证）",
            platform: "flow",
            action: "flow:generate_image",
            count: 1,
            creditPool: "daily_flow_credits",
            creditsPerItemUpperBound: 2,
          },
        ],
      });
      const crossSub = await worker.submitPlan({
        projectId: proj.projectId,
        planId: planCrossDay.planId,
        policyVersion: v1,
        requestKey: "ac3-cross-day-verified",
        simulation: {
          stepOverrides: {
            cross_day_verified: {
              outcome: "unknown_submission",
              remoteStateAfterDisconnect: "succeeded_verified",
              actualCostMultiplier: 0.5, // Reserved 2, exact platform-verified bill = 1!
              externalDeviceSpend: {
                unitKey: "flow_credits",
                deltaMinor: 3,
                observedBalanceMinor: 2,
                note: "另一台手机在网页手动消耗 3 积分",
              },
            },
          },
        },
      });
      assert.equal(crossSub.job.status, "reconciling");

      // Advance clock past midnight to Day 2 00:10 +08:00 = 2026-12-28T16:10:00.000Z (cycle_key = 2026-12-29)
      currentNow = new Date("2026-12-28T16:10:00.000Z");

      // BEFORE reconciliation on Day 2:
      // Day 1 used (4) resets for new cycle, BUT pending cross-day reservation (2) MUST STILL occupy available cap!
      const day2Before = policy.getOverview(proj.projectId);
      assert.equal(day2Before.cycleKey, "2026-12-29");
      const flowDay2Before = day2Before.budgets.find((b) => b.unitKey === "flow_credits")!;
      assert.equal(flowDay2Before.accountUsedMinor, 0, "New day settled usage starts at 0");
      assert.equal(
        flowDay2Before.accountReservedMinor,
        2,
        "Cross-day pending reservation MUST remain held after midnight",
      );
      assert.equal(
        flowDay2Before.allocatableMinor,
        6,
        "Effective available on Day 2 MUST deduct cross-day pending reserve (8 - 2 = 6)",
      );

      // Reconcile on Day 2 00:10: settles strictly ONCE (actual verified = 1, excess 1 released, external 3 NOT charged!)
      const recDay2 = await worker.controlJob({
        action: "reconcile",
        projectId: proj.projectId,
        jobId: crossSub.job.jobId,
      });
      assert.equal(recDay2.job?.status, "completed");
      assert.equal(recDay2.resubmitCount, 0);
      assert.deepEqual(recDay2.settlementSources, ["platform_verified"]);
      assert.equal(recDay2.externalBalanceNotes.length, 1);
      assert.ok(recDay2.externalBalanceNotes[0]!.includes("未归因计入本任务"));

      const flowDay2After = policy
        .getOverview(proj.projectId)
        .budgets.find((b) => b.unitKey === "flow_credits")!;
      assert.equal(
        flowDay2After.accountUsedMinor,
        1,
        "Cross-day verified settlement MUST charge 1 (NEVER +3 external spend, NEVER double count)",
      );
      assert.equal(flowDay2After.accountReservedMinor, 0, "Cross-day reservation MUST clear cleanly");
      assert.equal(flowDay2After.projectUsedMinor, 5, "Project total = Day1(4) + verified(1) = 5");
      assert.equal(flowDay2After.allocatableMinor, 7, "Day 2 available = 8 - 1 = 7");

      // Ledger MUST contain strictly 1 settle entry for flow_credits on this job and note cross-cycle reconciliation!
      const flowSettleEntries = recDay2.job!.ledgerEntries.filter(
        (e) => e.entryType === "settle" && e.unitKey === "flow_credits",
      );
      assert.equal(flowSettleEntries.length, 1);
      assert.equal(flowSettleEntries[0]!.basis, "actual_verified");
      assert.ok(flowSettleEntries[0]!.note.includes("跨周期核清"));
      assert.ok(flowSettleEntries[0]!.note.includes("2026-12-28"));
      assert.ok(flowSettleEntries[0]!.note.includes("2026-12-29"));

      // Repeat reconcile MUST NOT double settle!
      await worker.controlJob({
        action: "reconcile",
        projectId: proj.projectId,
        jobId: crossSub.job.jobId,
      });
      assert.equal(
        policy.getOverview(proj.projectId).budgets.find((b) => b.unitKey === "flow_credits")
          ?.accountUsedMinor,
        1,
      );

      // Now verify ESTIMATED settlement (remote succeeded but no exact per-item bill -> conservative upper bound marked "estimated")
      const planEst = await policy.previewPlan({
        projectId: proj.projectId,
        goal: "无精确账单的保守估计结算对比",
        steps: [
          {
            stepId: "s_estimated",
            title: "失联后无精确账单生图",
            platform: "flow",
            action: "flow:generate_image",
            count: 1,
            creditPool: "daily_flow_credits",
            creditsPerItemUpperBound: 2,
          },
        ],
      });
      const estSub = await worker.submitPlan({
        projectId: proj.projectId,
        planId: planEst.planId,
        policyVersion: v1,
        requestKey: "ac3-estimated-settle",
        simulation: {
          stepOverrides: {
            s_estimated: {
              outcome: "unknown_submission",
              remoteStateAfterDisconnect: "succeeded_estimated",
            },
          },
        },
      });
      const estRec = await worker.controlJob({
        action: "reconcile",
        projectId: proj.projectId,
        jobId: estSub.job.jobId,
      });
      assert.equal(estRec.job?.status, "completed");
      assert.deepEqual(estRec.settlementSources, ["estimated"]);
      const estStep = estRec.job!.steps[0]!;
      assert.equal(estStep.settlementSource, "estimated");
      assert.ok(estStep.settlementSourceLabel?.includes("保守估计"));
      const estLedger = estRec.job!.ledgerEntries.find(
        (e) => e.entryType === "settle" && e.unitKey === "flow_credits",
      )!;
      assert.equal(estLedger.basis, "estimated_conservative_settle");
      assert.equal(estLedger.amountMinor, 2, "Estimated settlement charges conservative upper bound 2");
      assert.ok(estLedger.note.includes("保守估计"));
      // Verify total Day 2 used = 1 (verified) + 2 (estimated) = 3, reserved = 0
      const finalFlow = policy
        .getOverview(proj.projectId)
        .budgets.find((b) => b.unitKey === "flow_credits")!;
      assert.equal(finalFlow.accountUsedMinor, 3);
      assert.equal(finalFlow.accountReservedMinor, 0);
    } finally {
      db?.close();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("AC4: preserves remoteArtifactRef on disk_full / corrupt_hash / local file truncation and atomically redownloads ONLY original artifact via .part + length/SHA-256 + rename with 0 regenerations", async () => {
    const dir = createTempDir("ai-hub-t08-ac4-");
    const ws = path.join(dir, "ws-ac4");
    const scriptsDir = path.join(ws, "scripts");
    fs.mkdirSync(scriptsDir, { recursive: true });
    const smokePy = path.join(scriptsDir, "smoke.py");
    fs.writeFileSync(smokePy, "print('ok')\n", "utf-8");

    let db: HubDatabase | null = null;
    try {
      db = new HubDatabase(dir);
      const policy = new PolicyEngine({ db });
      const driver = new SimulatedStepDriver();
      const worker = new WorkerEngine({ db, policyEngine: policy, driver });

      const proj = db.upsertWorkspaceProject({ workspacePath: ws, projectAlias: "产物补下载项目" });
      const v1 = approvePolicy(policy, proj.projectId, {
        accountAlias: "产物补取主号",
        allowedPlatforms: ["colab", "flow"],
        allowedActions: ["colab:run_script", "flow:generate_image"],
        addApprovedScripts: [{ path: smokePy, label: "smoke.py", platform: "colab" }],
        colab: {
          cu: { accountCycleLimit: 10, projectLimit: 10, taskLimit: 5, safetyMargin: 0 },
          durationMinutes: { accountCycleLimit: 90, projectLimit: 90, taskLimit: 30, safetyMargin: 0 },
          maxConcurrentRuntimes: 1,
        },
        flow: {
          flowCredits: { accountCycleLimit: 10, projectLimit: 10, taskLimit: 10, safetyMargin: 0 },
          imageCount: { accountCycleLimit: 10, projectLimit: 10, taskLimit: 10, safetyMargin: 0 },
          allowedCreditPools: ["daily_flow_credits"],
        },
      });
      const scriptId = policy.getOverview(proj.projectId).approvedScripts[0]!.scriptId;

      const plan = await policy.previewPlan({
        projectId: proj.projectId,
        goal: "Flow 2 张图（模拟磁盘不足落盘失败）-> 补下载后推进 Colab",
        steps: [
          {
            stepId: "s_flow_disk",
            title: "Flow 生成 2 张图",
            platform: "flow",
            action: "flow:generate_image",
            count: 2,
            creditPool: "daily_flow_credits",
            creditsPerItemUpperBound: 2,
          },
          {
            stepId: "s_colab_after",
            title: "Colab 下游试跑",
            platform: "colab",
            action: "colab:run_script",
            dependsOn: ["s_flow_disk"],
            scriptId,
            maxDurationMinutes: 10,
            cuRateUpperBound: 2,
          },
        ],
      });

      // Step 1: Flow succeeds remotely, settles 4 credits once, but local write fails with simulated disk_full!
      const sub = await worker.submitPlan({
        projectId: proj.projectId,
        planId: plan.planId,
        policyVersion: v1,
        requestKey: "ac4-disk-full",
        simulation: {
          stepOverrides: {
            s_flow_disk: {
              outcome: "succeed",
              artifactWriteFailure: "disk_full",
            },
          },
        },
      });

      assert.equal(sub.job.status, "reconciling");
      assert.equal(driver.stats.executeCalls, 1, "Only s_flow_disk ran; downstream Colab MUST wait");
      const flowStep = sub.job.steps.find((s) => s.stepId === "s_flow_disk")!;
      assert.equal(flowStep.needsArtifactRedownload, true);
      assert.equal(sub.job.artifacts.length, 2);
      for (const art of sub.job.artifacts) {
        assert.equal(art.verificationStatus, "failed");
        assert.equal(art.downloadStatus, "failed");
        assert.ok(art.remoteArtifactRef, "Original remoteArtifactRef MUST be preserved");
        const artTarget: { baseDir: string; targetPath: string } = resolveArtifactTargetPath(
          db,
          proj.projectId,
          art.relativePath,
        )!;
        assert.equal(fs.existsSync(artTarget.targetPath), false, "Failed write must leave no corrupted target");
      }

      // Step 2: Simulate corrupt_hash on first redownload attempt -> rejected cleanly, no .part leftover, 0 regenerations!
      const corruptAttempt = await worker.controlJob({
        action: "redownload_artifact",
        projectId: proj.projectId,
        jobId: sub.job.jobId,
        stepId: "s_flow_disk",
        simulation: { artifactWriteFailure: "corrupt_hash" },
      });
      assert.equal(corruptAttempt.regenerateCount, 0);
      assert.equal(corruptAttempt.job?.status, "reconciling");
      assert.equal(driver.stats.executeCalls, 1, "Corrupt redownload MUST NOT regenerate");
      assert.equal(driver.stats.downloadCalls, 2);

      // Step 3: Disk space recovered -> call redownload_artifact cleanly -> atomic .part -> verify -> rename succeeds!
      const recovered = await worker.controlJob({
        action: "redownload_artifact",
        projectId: proj.projectId,
        jobId: sub.job.jobId,
        stepId: "s_flow_disk",
      });
      assert.equal(recovered.regenerateCount, 0);
      assert.equal(recovered.resubmitCount, 0);
      assert.equal(recovered.job?.status, "completed", "Downstream Colab should advance once artifacts verify");
      assert.equal(recovered.job?.completedSteps, 2);
      // executeCalls incremented by 1 ONLY for downstream s_colab_after — s_flow_disk was NEVER regenerated!
      assert.deepEqual(
        driver.stats.executedSteps.map((s) => s.stepId),
        ["s_flow_disk", "s_colab_after"],
      );
      assert.equal(
        policy.getOverview(proj.projectId).budgets.find((b) => b.unitKey === "flow_credits")
          ?.accountUsedMinor,
        4,
        "Redownload MUST NOT charge extra Flow credits",
      );

      // Verify actual files on disk match exact size & SHA-256 and zero leftover .part files!
      const flowArts = worker.queryArtifacts({
        projectId: proj.projectId,
        jobId: sub.job.jobId,
      }).artifacts.filter((a) => a.stepId === "s_flow_disk");
      assert.equal(flowArts.length, 2);
      for (const art of flowArts) {
        assert.equal(art.downloadStatus, "verified");
        assert.equal(art.redownloadCount, 1);
        const artTarget: { baseDir: string; targetPath: string } = resolveArtifactTargetPath(
          db,
          proj.projectId,
          art.relativePath,
        )!;
        assert.ok(fs.existsSync(artTarget.targetPath), "Atomic rename target must exist on disk");
        const diskBytes: Buffer = fs.readFileSync(artTarget.targetPath);
        assert.equal(diskBytes.byteLength, art.sizeBytes);
        assert.equal(crypto.createHash("sha256").update(diskBytes).digest("hex"), art.sha256);
        const siblings = fs.readdirSync(path.dirname(artTarget.targetPath));
        assert.ok(!siblings.some((f) => f.endsWith(".part")), "No leftover .part files allowed");
      }

      // Step 4: Corrupt the first artifact directly on disk, then trigger single-artifact redownload -> repaired with 0 regenerations!
      const firstArt = flowArts[0]!;
      const firstTarget = resolveArtifactTargetPath(db, proj.projectId, firstArt.relativePath)!.targetPath;
      fs.writeFileSync(firstTarget, "CORRUPTED", "utf-8");

      const execBeforeRepair = driver.stats.executeCalls;
      const repaired = await worker.controlJob({
        action: "redownload_artifact",
        projectId: proj.projectId,
        jobId: sub.job.jobId,
        artifactId: firstArt.artifactId,
      });
      assert.equal(repaired.regenerateCount, 0);
      assert.equal(driver.stats.executeCalls, execBeforeRepair, "Repair redownload MUST have 0 regenerations");
      const repairedBytes = fs.readFileSync(firstTarget);
      assert.equal(repairedBytes.byteLength, firstArt.sizeBytes);
      assert.equal(crypto.createHash("sha256").update(repairedBytes).digest("hex"), firstArt.sha256);

      assert.equal(detectSensitivePatterns(JSON.stringify(repaired)).length, 0);
    } finally {
      db?.close();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("enforces strict cross-project isolation and stale expectedStateVersion rejection in hub_control", async () => {
    const dir = createTempDir("ai-hub-t08-iso-");
    const wsA = path.join(dir, "ws-a");
    const wsB = path.join(dir, "ws-b");
    fs.mkdirSync(wsA, { recursive: true });
    fs.mkdirSync(wsB, { recursive: true });

    let db: HubDatabase | null = null;
    try {
      db = new HubDatabase(dir);
      const policy = new PolicyEngine({ db });
      const worker = new WorkerEngine({ db, policyEngine: policy });

      const projA = db.upsertWorkspaceProject({ workspacePath: wsA, projectAlias: "隔离对账甲" });
      const projB = db.upsertWorkspaceProject({ workspacePath: wsB, projectAlias: "隔离对账乙" });

      const vA = approvePolicy(policy, projA.projectId, {
        accountAlias: "隔离账号",
        allowedPlatforms: ["flow"],
        allowedActions: ["flow:generate_image"],
        flow: {
          flowCredits: { accountCycleLimit: 10, projectLimit: 10, taskLimit: 10, safetyMargin: 0 },
          imageCount: { accountCycleLimit: 10, projectLimit: 10, taskLimit: 10, safetyMargin: 0 },
          allowedCreditPools: ["daily_flow_credits"],
        },
      });

      const plan = await policy.previewPlan({
        projectId: projA.projectId,
        goal: "隔离测试任务",
        steps: [
          {
            stepId: "s_iso",
            title: "隔离生图",
            platform: "flow",
            action: "flow:generate_image",
            count: 1,
            creditPool: "daily_flow_credits",
            creditsPerItemUpperBound: 2,
          },
        ],
      });

      const sub = await worker.submitPlan({
        projectId: projA.projectId,
        planId: plan.planId,
        policyVersion: vA,
        requestKey: "iso-job-a",
        simulation: { stepOverrides: { s_iso: { outcome: "unknown_submission" } } },
      });

      // Project B MUST NOT reconcile Project A's job
      await assert.rejects(
        () =>
          worker.controlJob({
            action: "reconcile",
            projectId: projB.projectId,
            jobId: sub.job.jobId,
          }),
        (err: unknown) => isHubError(err) && err.code === HUB_ERROR_CODES.JOB_NOT_FOUND,
      );

      // Stale expectedStateVersion MUST be rejected with POLICY_CONFLICT
      await assert.rejects(
        () =>
          worker.controlJob({
            action: "reconcile",
            projectId: projA.projectId,
            jobId: sub.job.jobId,
            expectedStateVersion: 1,
          }),
        (err: unknown) => isHubError(err) && err.code === HUB_ERROR_CODES.POLICY_CONFLICT,
      );
    } finally {
      db?.close();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});
