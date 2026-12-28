import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { PolicyEngine } from "../../src/policy/index.js";
import {
  HUB_ERROR_CODES,
  detectSensitivePatterns,
  isHubError,
  type HubControlResult,
} from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";
import {
  SimulatedStepDriver,
  WorkerEngine,
  isEarlyStopConfirmationRequiredError,
} from "../../src/worker/index.js";

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function approvePolicy(
  policyEngine: PolicyEngine,
  projectId: string,
  changes: Parameters<PolicyEngine["handlePolicyRequest"]>[0]["changes"],
  reason: string,
): number {
  const propRes = policyEngine.handlePolicyRequest(
    {
      action: "propose",
      projectId,
      reason,
      changes,
    },
    "agent",
  );
  if (propRes.applied) {
    return propRes.policyVersion;
  }
  assert.ok(propRes.proposal, "Expected pending proposal");
  const confirm = policyEngine.confirmPolicyProposal({
    projectId,
    proposalId: propRes.proposal.proposalId,
    basePolicyVersion: propRes.proposal.basePolicyVersion,
    decision: "approve",
    challengeToken: propRes.proposal.challengeToken,
  });
  return confirm.policyVersion;
}

function setupTestFixture(options: { reliableSupervisionAvailable?: boolean } = {}) {
  const dir = createTempDir("ai-hub-t07-unit-");
  const ws = path.join(dir, "workspace-t07");
  const inputsDir = path.join(ws, "inputs");
  const scriptsDir = path.join(ws, "scripts");
  fs.mkdirSync(inputsDir, { recursive: true });
  fs.mkdirSync(scriptsDir, { recursive: true });

  const refImg = path.join(inputsDir, "hero.png");
  const trainScript = path.join(scriptsDir, "train_smoke.py");
  fs.writeFileSync(refImg, "fake-png", "utf-8");
  fs.writeFileSync(trainScript, "print('smoke train')\n", "utf-8");

  const db = new HubDatabase(path.join(dir, "data"));
  const project = db.upsertWorkspaceProject({
    workspacePath: ws,
    projectAlias: "T07 控制与监管项目",
  });

  const policyEngine = new PolicyEngine({ db });
  const driver = new SimulatedStepDriver();
  const worker = new WorkerEngine({
    db,
    policyEngine,
    driver,
    supervisionConfig: {
      reliableSupervisionAvailable: options.reliableSupervisionAvailable ?? true,
      longTaskDurationThresholdMinutes: 60,
    },
  });

  const policyVersion = approvePolicy(
    policyEngine,
    project.projectId,
    {
      accountAlias: "T07共享测试号",
      outputDirScope: "AIHub/outputs",
      allowedPlatforms: ["colab", "flow", "aistudio"],
      allowedActions: [
        "colab:inspect",
        "colab:run_script",
        "flow:generate_image",
        "flow:generate_video",
        "aistudio:analyze",
      ],
      addAllowedInputDirs: [{ path: inputsDir, label: "角色参考目录" }],
      addApprovedScripts: [{ path: trainScript, label: "train_smoke.py", platform: "colab" }],
      colab: {
        cu: { accountCycleLimit: 50, projectLimit: 50, taskLimit: 25, safetyMargin: 0 },
        durationMinutes: { accountCycleLimit: 400, projectLimit: 400, taskLimit: 200, safetyMargin: 0 },
        maxConcurrentRuntimes: 2,
      },
      flow: {
        flowCredits: { accountCycleLimit: 30, projectLimit: 30, taskLimit: 20, safetyMargin: 0 },
        imageCount: { accountCycleLimit: 30, projectLimit: 30, taskLimit: 20, safetyMargin: 0 },
        allowedCreditPools: ["daily_flow_credits"],
      },
      aistudio: {
        modelLimits: {
          "gemini-2.5-pro": { accountCycleLimit: 20, projectLimit: 20, taskLimit: 10, safetyMargin: 0 },
        },
      },
    },
    "T07 测试预算与三平台授权",
  );

  const scriptId = policyEngine.getOverview(project.projectId).approvedScripts[0]!.scriptId;

  return {
    dir,
    ws,
    refImg,
    trainScript,
    scriptId,
    db,
    project,
    policyEngine,
    driver,
    worker,
    policyVersion,
    cleanup() {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
  };
}

describe("T07 Worker Control & Supervision: pause, resume recheck, cancel, early stop runtime, optimistic version, host exit, and supervision gate", () => {
  it("AC1 & AC2: pause stops new dispatch while allowing in-flight step to finish, settle, and scheduled auto-stop runtime; resume re-checks and completes", async () => {
    const fx = setupTestFixture();
    try {
      const plan = await fx.policyEngine.previewPlan({
        projectId: fx.project.projectId,
        goal: "三步长任务：AI Studio -> Flow -> Colab",
        steps: [
          {
            stepId: "s1_ai",
            title: "步骤1：特征分析",
            platform: "aistudio",
            action: "aistudio:analyze",
            modelId: "gemini-2.5-pro",
            submissionCount: 1,
            billingStatus: "free_playground_verified",
            inputs: [fx.refImg],
          },
          {
            stepId: "s2_flow",
            title: "步骤2：Flow 生图 2 积分",
            platform: "flow",
            action: "flow:generate_image",
            dependsOn: ["s1_ai"],
            count: 1,
            creditPool: "daily_flow_credits",
            creditsPerItemUpperBound: 2,
          },
          {
            stepId: "s3_colab",
            title: "步骤3：Colab 试跑",
            platform: "colab",
            action: "colab:run_script",
            dependsOn: ["s2_flow"],
            scriptId: fx.scriptId,
            hardware: "t4",
            maxDurationMinutes: 20,
            cuRateUpperBound: 2,
          },
        ],
      });
      assert.equal(plan.canDispatch, true);

      // Start asynchronously with Step 1 taking 220ms
      const submitRes = await fx.worker.submitPlan({
        projectId: fx.project.projectId,
        planId: plan.planId,
        policyVersion: fx.policyVersion,
        requestKey: "t07-ac1-pause-resume",
        dispatchMode: "async",
        simulation: {
          stepOverrides: {
            s1_ai: { delayMs: 350 },
          },
        },
      });
      const jobId = submitRes.job.jobId;
      assert.equal(submitRes.job.status, "running");
      assert.equal(submitRes.job.controlVersion, 1);

      // Pause from side panel while Step 1 is still in-flight!
      const pauseRes = await fx.worker.handleControl(
        {
          action: "pause_job",
          projectId: fx.project.projectId,
          jobId,
          expectedVersion: 1,
          reason: "侧栏点击暂停后续步骤",
        },
        "panel",
      );
      assert.equal(pauseRes.applied, true);
      assert.equal(pauseRes.currentVersion, 2);
      assert.equal(pauseRes.inFlightNotice?.hasInFlightSteps, true);
      assert.equal(pauseRes.inFlightNotice?.possibleCharge, true);
      assert.ok(pauseRes.inFlightNotice?.warningMessage.includes("已停止新派发"));

      // Wait for Step 1 to finish under supervision and job to settle into paused state
      await fx.worker.awaitJobIdle(jobId);

      const pausedQuery = fx.worker.queryJobs({ projectId: fx.project.projectId, jobId });
      const pausedJob = pausedQuery.job!;
      assert.equal(pausedJob.status, "paused");
      assert.equal(pausedJob.completedSteps, 1);
      assert.equal(pausedJob.steps[0]!.status, "completed");
      assert.equal(pausedJob.steps[1]!.status, "paused");
      assert.equal(pausedJob.steps[2]!.status, "paused");
      assert.equal(fx.driver.stats.executeCalls, 1, "Paused Step 2 & Step 3 MUST NOT be dispatched");
      assert.ok(pausedJob.logs.length >= 3, "Step and control logs must be persisted");

      // Resume from conversation (Agent) -> re-checks and executes Step 2 & Step 3 to completion
      const resumeRes = await fx.worker.handleControl(
        {
          action: "resume_job",
          projectId: fx.project.projectId,
          jobId,
          expectedVersion: pausedJob.controlVersion,
          dispatchMode: "sync",
          reason: "对话中恢复执行",
        },
        "agent",
      );
      assert.equal(resumeRes.applied, true);
      assert.equal(resumeRes.job?.status, "completed");
      assert.equal(resumeRes.job?.completedSteps, 3);
      assert.equal(fx.driver.stats.executeCalls, 3);

      // Verify Colab scheduled auto-stop succeeded automatically WITHOUT manual confirmation!
      const colabRt = resumeRes.job!.runtimes.find((r) => r.stepId === "s3_colab");
      assert.ok(colabRt, "Colab step should record simulated runtime");
      assert.equal(colabRt.status, "stopped_scheduled");
      assert.equal(colabRt.stopConfirmed, true);
      assert.equal(fx.driver.stats.externalRealCalls, 0);
      assert.equal(detectSensitivePatterns(JSON.stringify(resumeRes)).length, 0);
    } finally {
      fx.cleanup();
    }
  });

  it("AC2: resume re-checks live quote spike (2 -> 5), auth revocation, and project-level pause before dispatching next step", async () => {
    const fx = setupTestFixture();
    try {
      const plan = await fx.policyEngine.previewPlan({
        projectId: fx.project.projectId,
        goal: "两步任务：分析后生图（测试暂停后涨价与撤权拦截）",
        steps: [
          {
            stepId: "s1",
            title: "步骤1：分析",
            platform: "aistudio",
            action: "aistudio:analyze",
            modelId: "gemini-2.5-pro",
            submissionCount: 1,
            billingStatus: "free_playground_verified",
          },
          {
            stepId: "s2",
            title: "步骤2：生图（原价 2 积分）",
            platform: "flow",
            action: "flow:generate_image",
            dependsOn: ["s1"],
            count: 1,
            creditPool: "daily_flow_credits",
            creditsPerItemUpperBound: 2,
          },
        ],
      });
      assert.equal(plan.canDispatch, true);

      // Case A: Price spikes from 2 -> 5 during pause -> resume MUST block with BUDGET_BLOCKED!
      const subA = await fx.worker.submitPlan({
        projectId: fx.project.projectId,
        planId: plan.planId,
        policyVersion: fx.policyVersion,
        requestKey: "t07-ac2-spike",
        dispatchMode: "async",
        simulation: { stepOverrides: { s1: { delayMs: 300 } } },
      });
      await fx.worker.handleControl(
        { action: "pause_job", projectId: fx.project.projectId, jobId: subA.job.jobId, expectedVersion: 1 },
        "panel",
      );
      await fx.worker.awaitJobIdle(subA.job.jobId);
      const callsBeforeResumeA = fx.driver.stats.executeCalls;

      // Quote spikes during pause!
      fx.driver.setStepOverride("s2", { liveFlowCreditsPerItem: 5 });
      const resumedA = await fx.worker.handleControl(
        {
          action: "resume_job",
          projectId: fx.project.projectId,
          jobId: subA.job.jobId,
          expectedVersion: 2,
          dispatchMode: "sync",
        },
        "agent",
      );
      assert.equal(resumedA.job?.status, "blocked");
      assert.equal(resumedA.job?.blockedCode, HUB_ERROR_CODES.BUDGET_BLOCKED);
      assert.equal(resumedA.job?.blockedStepId, "s2");
      assert.equal(fx.driver.stats.executeCalls, callsBeforeResumeA, "Blocked Step 2 MUST NOT execute");
      fx.driver.clearStepOverride("s2");

      // Case B: Project pause blocks new dispatch & blocks single-job resume; resume_project resumes ONLY project-paused job
      const pauseProj = await fx.worker.handleControl(
        { action: "pause_project", projectId: fx.project.projectId, expectedVersion: 1 },
        "panel",
      );
      assert.equal(pauseProj.currentVersion, 2);
      assert.equal(pauseProj.projectControl.dispatchPaused, true);

      // Submit a new job while project is paused -> MUST stay paused with 0 executeCalls!
      const callsWhileProjPaused = fx.driver.stats.executeCalls;
      const subWhilePaused = await fx.worker.submitPlan({
        projectId: fx.project.projectId,
        planId: plan.planId,
        policyVersion: fx.policyVersion,
        requestKey: "t07-ac2-sub-during-proj-pause",
        dispatchMode: "sync",
      });
      assert.equal(subWhilePaused.job.status, "paused");
      assert.equal(subWhilePaused.job.pauseSource, "project");
      assert.equal(fx.driver.stats.executeCalls, callsWhileProjPaused, "No steps dispatched while project paused");

      // Attempting single-job resume while project is paused MUST be rejected!
      await assert.rejects(
        () =>
          fx.worker.handleControl(
            {
              action: "resume_job",
              projectId: fx.project.projectId,
              jobId: subWhilePaused.job.jobId,
              expectedVersion: subWhilePaused.job.controlVersion,
            },
            "agent",
          ),
        (err: unknown) => isHubError(err) && err.code === HUB_ERROR_CODES.POLICY_CONFLICT,
      );

      // Now revoke policy while paused, then call resume_project -> MUST re-check and block with AUTH_REQUIRED!
      fx.policyEngine.handlePolicyRequest(
        { action: "revoke", projectId: fx.project.projectId, reason: "暂停期间撤销授权" },
        "panel",
      );

      const resumeProj = await fx.worker.handleControl(
        {
          action: "resume_project",
          projectId: fx.project.projectId,
          expectedVersion: 2,
          dispatchMode: "sync",
        },
        "panel",
      );
      assert.equal(resumeProj.projectControl.dispatchPaused, false);
      assert.ok(resumeProj.blockedOnResumeJobIds?.includes(subWhilePaused.job.jobId));
      const blockedAfterRevoke = fx.worker.queryJobs({
        projectId: fx.project.projectId,
        jobId: subWhilePaused.job.jobId,
      }).job!;
      assert.equal(blockedAfterRevoke.status, "blocked");
      assert.equal(blockedAfterRevoke.blockedCode, HUB_ERROR_CODES.AUTH_REQUIRED);
      assert.equal(fx.driver.stats.executeCalls, callsWhileProjPaused, "Revoked policy MUST block execution after resume");
    } finally {
      fx.cleanup();
    }
  });

  it("AC3: cancel stops downstream steps, releases confirmed-unsubmitted reservations, attempts cancellable stop, warns on non-cancellable steps, and enforces early-stop ownership & unsaved-data confirmation", async () => {
    const fx = setupTestFixture();
    try {
      // Part 1: Non-cancellable submitted Flow step -> cancel blocks downstream & explicitly warns possibleCharge
      const flowPlan = await fx.policyEngine.previewPlan({
        projectId: fx.project.projectId,
        goal: "不可中断 Flow 步骤 + 下游 Colab 步骤",
        steps: [
          {
            stepId: "flow_noncancel",
            title: "Flow 已提交生图（不可中断）",
            platform: "flow",
            action: "flow:generate_image",
            count: 1,
            creditPool: "daily_flow_credits",
            creditsPerItemUpperBound: 2,
          },
          {
            stepId: "colab_downstream",
            title: "下游 Colab 试跑",
            platform: "colab",
            action: "colab:run_script",
            dependsOn: ["flow_noncancel"],
            scriptId: fx.scriptId,
            maxDurationMinutes: 15,
            cuRateUpperBound: 2,
          },
        ],
      });

      const nonCancelSub = await fx.worker.submitPlan({
        projectId: fx.project.projectId,
        planId: flowPlan.planId,
        policyVersion: fx.policyVersion,
        requestKey: "t07-ac3-noncancel",
        dispatchMode: "async",
        simulation: {
          stepOverrides: {
            flow_noncancel: { delayMs: 260, cancellable: false },
          },
        },
      });

      const cancelNonRes = await fx.worker.handleControl(
        {
          action: "cancel_job",
          projectId: fx.project.projectId,
          jobId: nonCancelSub.job.jobId,
          expectedVersion: 1,
          reason: "取消不可中断在途任务",
        },
        "panel",
      );
      assert.equal(cancelNonRes.applied, true);
      assert.equal(cancelNonRes.possibleCharge, true);
      assert.deepEqual(cancelNonRes.inFlightNotice?.nonCancellableStepIds, ["flow_noncancel"]);
      assert.ok(cancelNonRes.inFlightNotice?.warningMessage.includes("无法中途终止"));
      assert.ok(cancelNonRes.inFlightNotice?.warningMessage.includes("仍可能产生扣用"));

      // Downstream step must be immediately cancelled & NEVER executed
      await fx.worker.awaitJobIdle(nonCancelSub.job.jobId);
      const afterNonCancel = fx.worker.queryJobs({
        projectId: fx.project.projectId,
        jobId: nonCancelSub.job.jobId,
      }).job!;
      assert.equal(afterNonCancel.status, "cancelled");
      assert.equal(afterNonCancel.steps[0]!.status, "completed");
      assert.equal(afterNonCancel.steps[1]!.status, "cancelled");
      assert.ok(
        !fx.driver.stats.executedSteps.some((e) => e.stepId === "colab_downstream"),
        "Downstream step MUST NOT execute after cancel",
      );

      // Part 2: Confirmed-unsubmitted step (during beforeSubmitDelayMs) -> cancel releases reservation safely!
      const preSubFlowBefore = fx.policyEngine
        .getOverview(fx.project.projectId)
        .budgets.find((b) => b.unitKey === "flow_credits")!;
      const preSubJob = await fx.worker.submitPlan({
        projectId: fx.project.projectId,
        planId: flowPlan.planId,
        policyVersion: fx.policyVersion,
        requestKey: "t07-ac3-presubmit-cancel",
        dispatchMode: "async",
        simulation: {
          stepOverrides: {
            flow_noncancel: { beforeSubmitDelayMs: 1500, delayMs: 200 },
          },
        },
      });
      const cancelPreRes = await fx.worker.handleControl(
        {
          action: "cancel_job",
          projectId: fx.project.projectId,
          jobId: preSubJob.job.jobId,
          expectedVersion: 1,
        },
        "agent",
      );
      assert.equal(cancelPreRes.possibleCharge, false);
      await fx.worker.awaitJobIdle(preSubJob.job.jobId);
      const preSubFlowAfter = fx.policyEngine
        .getOverview(fx.project.projectId)
        .budgets.find((b) => b.unitKey === "flow_credits")!;
      assert.equal(
        preSubFlowAfter.accountReservedMinor,
        preSubFlowBefore.accountReservedMinor,
        "Unsubmitted cancelled step MUST release reservation cleanly",
      );
      assert.equal(
        preSubFlowAfter.accountUsedMinor,
        preSubFlowBefore.accountUsedMinor,
        "Unsubmitted cancelled step MUST NOT charge used budget",
      );

      // Part 3: Cancellable Colab step (confirmed remote cancel)
      const colabPlan = await fx.policyEngine.previewPlan({
        projectId: fx.project.projectId,
        goal: "Colab 长时试跑任务",
        steps: [
          {
            stepId: "colab_run",
            title: "Colab 可取消试跑",
            platform: "colab",
            action: "colab:run_script",
            scriptId: fx.scriptId,
            hardware: "t4",
            maxDurationMinutes: 30,
            cuRateUpperBound: 2,
          },
        ],
      });

      const cancelableSub = await fx.worker.submitPlan({
        projectId: fx.project.projectId,
        planId: colabPlan.planId,
        policyVersion: fx.policyVersion,
        requestKey: "t07-ac3-cancellable-colab",
        dispatchMode: "async",
        simulation: {
          stepOverrides: {
            colab_run: { delayMs: 5000, cancellable: true, cancelConfirmed: true },
          },
        },
      });
      const cancelCallsBefore = fx.driver.stats.cancelCalls;
      const cancelColabRes = await fx.worker.handleControl(
        {
          action: "cancel_job",
          projectId: fx.project.projectId,
          jobId: cancelableSub.job.jobId,
          expectedVersion: 1,
        },
        "agent",
      );
      assert.equal(cancelColabRes.applied, true);
      assert.equal(fx.driver.stats.cancelCalls, cancelCallsBefore + 1);
      await fx.worker.awaitJobIdle(cancelableSub.job.jobId);
      const cancelledColabJob = fx.worker.queryJobs({
        projectId: fx.project.projectId,
        jobId: cancelableSub.job.jobId,
      }).job!;
      assert.equal(cancelledColabJob.status, "cancelled");
      assert.equal(cancelledColabJob.steps[0]!.status, "cancelled");

      // Part 4: Manual early_stop_runtime — confirmation guard, unsaved files risk, & hub_owned execution
      const earlySub = await fx.worker.submitPlan({
        projectId: fx.project.projectId,
        planId: colabPlan.planId,
        policyVersion: fx.policyVersion,
        requestKey: "t07-ac3-early-stop-hub",
        dispatchMode: "async",
        simulation: {
          stepOverrides: {
            colab_run: {
              delayMs: 5000,
              spawnsRuntime: true,
              runtimeOwnership: "hub_owned",
              runtimeSessionName: "hub-train-t4",
              unsavedFiles: ["epoch-2-weights.pt", "eval-buffer.json"],
              checkpointNote: "第 2 轮检查点尚未同步到本地",
            },
          },
        },
      });
      const hubRuntime = earlySub.job.runtimes[0]!;
      assert.ok(hubRuntime, "Running Colab job must expose hub_owned runtime");
      assert.equal(hubRuntime.ownership, "hub_owned");
      assert.equal(hubRuntime.canManualEarlyStop, true);

      const stopCallsBeforeConfirm = fx.driver.stats.stopRuntimeCalls;

      // 4a. Without confirmation -> MUST throw EarlyStopConfirmationRequiredError (CONFIRMATION_REQUIRED)
      let caughtConfirmErr: unknown;
      try {
        await fx.worker.handleControl(
          {
            action: "early_stop_runtime",
            projectId: fx.project.projectId,
            jobId: earlySub.job.jobId,
            runtimeId: hubRuntime.runtimeId,
            expectedVersion: hubRuntime.controlVersion,
          },
          "agent",
        );
      } catch (err) {
        caughtConfirmErr = err;
      }
      assert.ok(
        isEarlyStopConfirmationRequiredError(caughtConfirmErr),
        "Manual early stop without confirmation MUST require explicit target & data-loss confirmation",
      );
      assert.equal(caughtConfirmErr.hubError.code, HUB_ERROR_CODES.CONFIRMATION_REQUIRED);
      assert.deepEqual(caughtConfirmErr.controlResult.earlyStopConfirmation?.unsavedFiles, [
        "epoch-2-weights.pt",
        "eval-buffer.json",
      ]);
      assert.equal(fx.driver.stats.stopRuntimeCalls, stopCallsBeforeConfirm);

      // 4b. With mismatched target runtime ID -> MUST still require confirmation!
      await assert.rejects(
        () =>
          fx.worker.handleControl(
            {
              action: "early_stop_runtime",
              projectId: fx.project.projectId,
              jobId: earlySub.job.jobId,
              runtimeId: hubRuntime.runtimeId,
              expectedVersion: hubRuntime.controlVersion,
              confirmedTargetRuntimeId: "rt_wrong_target",
              confirmUnsavedDataLoss: true,
            },
            "agent",
          ),
        (err: unknown) =>
          isEarlyStopConfirmationRequiredError(err) &&
          err.hubError.code === HUB_ERROR_CODES.CONFIRMATION_REQUIRED,
      );
      assert.equal(fx.driver.stats.stopRuntimeCalls, stopCallsBeforeConfirm);

      // 4c. With exact target runtime ID AND confirmUnsavedDataLoss=true -> STOPS cleanly!
      const earlyStopped = await fx.worker.handleControl(
        {
          action: "early_stop_runtime",
          projectId: fx.project.projectId,
          jobId: earlySub.job.jobId,
          runtimeId: hubRuntime.runtimeId,
          expectedVersion: hubRuntime.controlVersion,
          confirmedTargetRuntimeId: hubRuntime.runtimeId,
          confirmUnsavedDataLoss: true,
        },
        "panel",
      );
      assert.equal(earlyStopped.applied, true);
      assert.equal(earlyStopped.runtime?.status, "stopped_early");
      assert.equal(earlyStopped.runtime?.stopConfirmed, true);
      assert.equal(fx.driver.stats.stopRuntimeCalls, stopCallsBeforeConfirm + 1);
      await fx.worker.awaitJobIdle(earlySub.job.jobId);

      // Part 5: External-owned / ownership_unknown runtimes MUST be HARD-BLOCKED from early_stop_runtime!
      for (const badOwnership of ["external_owned", "ownership_unknown"] as const) {
        const extSub = await fx.worker.submitPlan({
          projectId: fx.project.projectId,
          planId: colabPlan.planId,
          policyVersion: fx.policyVersion,
          requestKey: `t07-ac3-forbid-${badOwnership}`,
          dispatchMode: "async",
          simulation: {
            stepOverrides: {
              colab_run: {
                delayMs: 250,
                spawnsRuntime: true,
                runtimeOwnership: badOwnership,
                runtimeSessionName: `ext-${badOwnership}`,
              },
            },
          },
        });
        const extRt = extSub.job.runtimes[0]!;
        assert.equal(extRt.canManualEarlyStop, false);
        const stopCountBefore = fx.driver.stats.stopRuntimeCalls;

        await assert.rejects(
          () =>
            fx.worker.handleControl(
              {
                action: "early_stop_runtime",
                projectId: fx.project.projectId,
                jobId: extSub.job.jobId,
                runtimeId: extRt.runtimeId,
                expectedVersion: extRt.controlVersion,
                confirmedTargetRuntimeId: extRt.runtimeId,
                confirmUnsavedDataLoss: true,
              },
              "agent",
            ),
          (err: unknown) =>
            isHubError(err) && err.code === HUB_ERROR_CODES.RUNTIME_OWNERSHIP_FORBIDDEN,
        );
        assert.equal(
          fx.driver.stats.stopRuntimeCalls,
          stopCountBefore,
          `Driver stopRuntime MUST NEVER be called for ${badOwnership} runtime`,
        );
        await fx.worker.awaitJobIdle(extSub.job.jobId);
      }
    } finally {
      fx.cleanup();
    }
  });

  it("AC4: rejects stale expectedVersion (STALE_COMMAND), deduplicates double-clicks idempotently, halts new dispatch on hostExiting, rejects unattended long tasks without reliable supervision, and exposes reserved T08 hook", async () => {
    const fx = setupTestFixture({ reliableSupervisionAvailable: false });
    try {
      // 1. Reliable supervision gate rejects explicit unattendedLongTask AND >60min step when unavailable!
      const longPlan = await fx.policyEngine.previewPlan({
        projectId: fx.project.projectId,
        goal: "超阈值 90 分钟 Colab 长任务",
        steps: [
          {
            stepId: "long_colab",
            title: "Colab 90 分钟长训",
            platform: "colab",
            action: "colab:run_script",
            scriptId: fx.scriptId,
            maxDurationMinutes: 90,
            cuRateUpperBound: 1,
          },
        ],
      });
      assert.equal(longPlan.canDispatch, true);

      await assert.rejects(
        () =>
          fx.worker.submitPlan({
            projectId: fx.project.projectId,
            planId: longPlan.planId,
            policyVersion: fx.policyVersion,
            requestKey: "t07-ac4-unattended-duration",
          }),
        (err: unknown) => isHubError(err) && err.code === HUB_ERROR_CODES.SUPERVISION_UNAVAILABLE,
      );

      const shortPlan = await fx.policyEngine.previewPlan({
        projectId: fx.project.projectId,
        goal: "短任务（可测试显式无人值守标记与乐观锁）",
        steps: [
          {
            stepId: "s1_short",
            title: "短分析",
            platform: "aistudio",
            action: "aistudio:analyze",
            modelId: "gemini-2.5-pro",
            submissionCount: 1,
            billingStatus: "free_playground_verified",
          },
          {
            stepId: "s2_short",
            title: "短生图",
            platform: "flow",
            action: "flow:generate_image",
            dependsOn: ["s1_short"],
            count: 1,
            creditPool: "daily_flow_credits",
            creditsPerItemUpperBound: 2,
          },
        ],
      });

      await assert.rejects(
        () =>
          fx.worker.submitPlan({
            projectId: fx.project.projectId,
            planId: shortPlan.planId,
            policyVersion: fx.policyVersion,
            requestKey: "t07-ac4-unattended-flag",
            unattendedLongTask: true,
          }),
        (err: unknown) => isHubError(err) && err.code === HUB_ERROR_CODES.SUPERVISION_UNAVAILABLE,
      );
      assert.equal(fx.driver.stats.executeCalls, 0, "Rejected unattended long tasks must never execute");

      // Re-enable reliable supervision, start an unattended long task, pause it, then disable reliable supervision -> resume MUST be rejected!
      fx.worker.setSupervisionConfig({ reliableSupervisionAvailable: true });
      const unattendedSub = await fx.worker.submitPlan({
        projectId: fx.project.projectId,
        planId: shortPlan.planId,
        policyVersion: fx.policyVersion,
        requestKey: "t07-ac4-unattended-resume-gate",
        dispatchMode: "async",
        unattendedLongTask: true,
        simulation: { stepOverrides: { s1_short: { delayMs: 350 } } },
      });

      // 2. Duplicate click idempotency (same commandId) & already-in-state idempotency & STALE_COMMAND!
      const pauseClick1 = await fx.worker.handleControl(
        {
          action: "pause_job",
          projectId: fx.project.projectId,
          jobId: unattendedSub.job.jobId,
          expectedVersion: 1,
          commandId: "cmd-dup-pause-01",
        },
        "panel",
      );
      assert.equal(pauseClick1.applied, true);
      assert.equal(pauseClick1.idempotent, false);
      assert.equal(pauseClick1.currentVersion, 2);

      // Exact duplicate click with same commandId (even with old expectedVersion=1) -> idempotent!
      const pauseClick2 = await fx.worker.handleControl(
        {
          action: "pause_job",
          projectId: fx.project.projectId,
          jobId: unattendedSub.job.jobId,
          expectedVersion: 1,
          commandId: "cmd-dup-pause-01",
        },
        "panel",
      );
      assert.equal(pauseClick2.idempotent, true);
      assert.equal(pauseClick2.applied, false);
      assert.equal(pauseClick2.currentVersion, 2);

      // Repeat pause with current version (v2) when already paused -> idempotent, zero error, version stays 2!
      const pauseAlready = await fx.worker.handleControl(
        {
          action: "pause_job",
          projectId: fx.project.projectId,
          jobId: unattendedSub.job.jobId,
          expectedVersion: 2,
        },
        "panel",
      );
      assert.equal(pauseAlready.idempotent, true);
      assert.equal(pauseAlready.applied, false);
      assert.equal(pauseAlready.currentVersion, 2);

      // Stale command (old expectedVersion=1 WITHOUT matching commandId) -> HARD REJECTED STALE_COMMAND!
      await assert.rejects(
        () =>
          fx.worker.handleControl(
            {
              action: "cancel_job",
              projectId: fx.project.projectId,
              jobId: unattendedSub.job.jobId,
              expectedVersion: 1,
            },
            "agent",
          ),
        (err: unknown) => isHubError(err) && err.code === HUB_ERROR_CODES.STALE_COMMAND,
      );

      await fx.worker.awaitJobIdle(unattendedSub.job.jobId);

      // Disable reliable supervision while paused -> resuming unattended task MUST be rejected!
      fx.worker.setSupervisionConfig({ reliableSupervisionAvailable: false });
      await assert.rejects(
        () =>
          fx.worker.handleControl(
            {
              action: "resume_job",
              projectId: fx.project.projectId,
              jobId: unattendedSub.job.jobId,
              expectedVersion: 2,
            },
            "agent",
          ),
        (err: unknown) => isHubError(err) && err.code === HUB_ERROR_CODES.SUPERVISION_UNAVAILABLE,
      );

      // 3. Integrated T08 reconcile action is wired by default AND supports custom handler override via registerReservedActionHandler
      const defaultReconcile = await fx.worker.handleControl(
        {
          action: "reconcile",
          projectId: fx.project.projectId,
          jobId: unattendedSub.job.jobId,
          expectedVersion: 2,
        },
        "agent",
      );
      assert.equal(defaultReconcile.action, "reconcile");
      assert.equal(defaultReconcile.applied, true);
      assert.equal(defaultReconcile.resubmitCount, 0);

      fx.worker.control.registerReservedActionHandler("reconcile", async (input) => {
        const res: HubControlResult = {
          action: "reconcile",
          targetType: "job",
          targetId: input.jobId ?? "",
          projectId: input.projectId,
          projectAlias: fx.project.alias,
          applied: true,
          idempotent: false,
          previousVersion: 2,
          currentVersion: 2,
          message: "T08 对账钩子已无缝触发",
          possibleCharge: false,
          projectControl: fx.worker.getProjectControl(input.projectId),
        };
        return res;
      });
      const hooked = await fx.worker.handleControl(
        {
          action: "reconcile",
          projectId: fx.project.projectId,
          jobId: unattendedSub.job.jobId,
          expectedVersion: 2,
        },
        "agent",
      );
      assert.equal(hooked.action, "reconcile");
      assert.equal(hooked.applied, true);

      // 4. Host exit signal: immediately halts new dispatch, completes in-flight supervision & runtime reclamation
      fx.worker.setSupervisionConfig({ reliableSupervisionAvailable: true });
      const hostExitPlan = await fx.policyEngine.previewPlan({
        projectId: fx.project.projectId,
        goal: "宿主退出回收测试：Colab -> Flow",
        steps: [
          {
            stepId: "he_colab",
            title: "在途 Colab 实例",
            platform: "colab",
            action: "colab:run_script",
            scriptId: fx.scriptId,
            maxDurationMinutes: 20,
            cuRateUpperBound: 2,
          },
          {
            stepId: "he_flow",
            title: "不应派发的后续 Flow",
            platform: "flow",
            action: "flow:generate_image",
            dependsOn: ["he_colab"],
            count: 1,
            creditPool: "daily_flow_credits",
            creditsPerItemUpperBound: 2,
          },
        ],
      });
      const hostExitSub = await fx.worker.submitPlan({
        projectId: fx.project.projectId,
        planId: hostExitPlan.planId,
        policyVersion: fx.policyVersion,
        requestKey: "t07-ac4-host-exit",
        dispatchMode: "async",
        simulation: {
          stepOverrides: {
            he_colab: { delayMs: 320, spawnsRuntime: true },
          },
        },
      });

      const exitSummary = await fx.worker.handleHostExiting("单元测试触发宿主退出", 3000);
      assert.equal(exitSummary.hostExiting, true);
      assert.equal(exitSummary.newDispatchBlocked, true);
      assert.ok(exitSummary.pausedJobIds.includes(hostExitSub.job.jobId));

      const afterExitJob = fx.worker.queryJobs({
        projectId: fx.project.projectId,
        jobId: hostExitSub.job.jobId,
      }).job!;
      assert.equal(afterExitJob.status, "paused");
      assert.equal(afterExitJob.steps[0]!.status, "completed");
      assert.equal(afterExitJob.steps[1]!.status, "paused");
      assert.equal(afterExitJob.runtimes[0]!.status, "stopped_scheduled");
      assert.equal(afterExitJob.runtimes[0]!.stopConfirmed, true);
      assert.ok(
        !fx.driver.stats.executedSteps.some((e) => e.stepId === "he_flow"),
        "Step 2 MUST NOT be dispatched after hostExiting signal",
      );

      // New submit MUST be rejected after hostExiting
      await assert.rejects(
        () =>
          fx.worker.submitPlan({
            projectId: fx.project.projectId,
            planId: shortPlan.planId,
            policyVersion: fx.policyVersion,
            requestKey: "t07-ac4-submit-after-exit",
          }),
        (err: unknown) => isHubError(err) && err.code === HUB_ERROR_CODES.POLICY_CONFLICT,
      );
    } finally {
      fx.cleanup();
    }
  });

  it("T07+T08 linkage: reconciling a disconnected step while project dispatch is paused settles it WITHOUT dispatching downstream steps until resumed", async () => {
    const fx = setupTestFixture();
    try {
      const plan = await fx.policyEngine.previewPlan({
        projectId: fx.project.projectId,
        goal: "暂停与对账联动测试：Flow 失联 -> 暂停项目 -> 对账核清 -> 不自动派发 Colab -> 恢复后推进",
        steps: [
          {
            stepId: "link_flow",
            title: "Flow 生图（失联）",
            platform: "flow",
            action: "flow:generate_image",
            count: 1,
            creditPool: "daily_flow_credits",
            creditsPerItemUpperBound: 2,
          },
          {
            stepId: "link_colab",
            title: "Colab 下游试跑（暂停期间严禁派发）",
            platform: "colab",
            action: "colab:run_script",
            dependsOn: ["link_flow"],
            scriptId: fx.scriptId,
            hardware: "t4",
            maxDurationMinutes: 10,
            cuRateUpperBound: 1,
          },
        ],
      });
      assert.equal(plan.canDispatch, true);

      const sub = await fx.worker.submitPlan({
        projectId: fx.project.projectId,
        planId: plan.planId,
        policyVersion: fx.policyVersion,
        requestKey: "t07-t08-linkage-req",
        simulation: {
          stepOverrides: {
            link_flow: {
              outcome: "unknown_submission",
              remoteStateAfterDisconnect: "succeeded_verified",
            },
          },
        },
      });
      assert.equal(sub.job.status, "reconciling");
      assert.equal(sub.job.steps[0]!.status, "reconciling");
      assert.equal(sub.job.steps[1]!.status, "queued");

      // User pauses project dispatch BEFORE reconciling
      const pauseRes = await fx.worker.handleControl(
        {
          action: "pause_project",
          projectId: fx.project.projectId,
          expectedVersion: 1,
          reason: "先暂停新派发，再核对原任务",
        },
        "panel",
      );
      assert.equal(pauseRes.applied, true);
      assert.equal(pauseRes.projectControl.dispatchPaused, true);

      // Reconcile recovers link_flow cleanly, MUST NOT auto-dispatch link_colab while project is paused!
      const recRes = await fx.worker.handleControl(
        {
          action: "reconcile",
          projectId: fx.project.projectId,
          jobId: sub.job.jobId,
        },
        "panel",
      );
      assert.equal(recRes.applied, true);
      assert.equal(recRes.resubmitCount, 0);
      assert.equal(recRes.job?.steps[0]!.status, "completed");
      assert.equal(recRes.job?.steps[1]!.status, "queued");
      assert.equal(recRes.job?.status, "paused");
      assert.ok(
        !fx.driver.stats.executedSteps.some((e) => e.stepId === "link_colab"),
        "Downstream Colab step MUST NOT be dispatched while project is paused",
      );

      // Resuming project now verifies preconditions and dispatches link_colab to completion
      const resumeRes = await fx.worker.handleControl(
        {
          action: "resume_project",
          projectId: fx.project.projectId,
          expectedVersion: pauseRes.currentVersion,
          dispatchMode: "sync",
        },
        "panel",
      );
      assert.equal(resumeRes.applied, true);
      const finalJob = fx.worker.queryJobs({
        projectId: fx.project.projectId,
        jobId: sub.job.jobId,
      }).job!;
      assert.equal(finalJob.status, "completed");
      assert.equal(finalJob.steps[0]!.status, "completed");
      assert.equal(finalJob.steps[1]!.status, "completed");
    } finally {
      fx.cleanup();
    }
  });
});
