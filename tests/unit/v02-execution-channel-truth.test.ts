import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { PolicyEngine } from "../../src/policy/index.js";
import {
  formatJobsResultAsText,
  formatPlanPreviewAsText,
  formatSnapshotAsText,
  formatSubmitResultAsText,
} from "../../src/server/snapshot.js";
import {
  EXECUTION_CHANNEL_KIND_LABELS,
  HUB_ERROR_CODES,
  type HostDiagnostics,
  type HubSnapshot,
  type StepExecutionChannelInfo,
} from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";
import {
  CompositeStepDriver,
  SimulatedStepDriver,
  WorkerEngine,
  buildDefaultStepExecutionChannel,
  comparePlannedAndLiveChannel,
  deriveJobExecutionMode,
  summarizePlanExecutionTruth,
  type StepExecutionDriver,
} from "../../src/worker/index.js";

const tempDirs: string[] = [];

function createTempEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-v02-unit-"));
  tempDirs.push(dir);
  const scriptPath = path.join(dir, "approved-train.py");
  fs.writeFileSync(scriptPath, "print('ok')\n", "utf-8");
  const db = new HubDatabase(path.join(dir, "data"));
  const project = db.upsertAliasProject({ projectAlias: "v02-unit-proj" });
  const policyEngine = new PolicyEngine({ db });
  return { dir, scriptPath, db, project, policyEngine };
}

function approveBasePolicy(
  policyEngine: PolicyEngine,
  projectId: string,
  scriptPath: string,
  overrides: { windowsExecutionVerified?: boolean; accountAlias?: string } = {},
) {
  const proposed = policyEngine.handlePolicyRequest(
    {
      action: "propose",
      projectId,
      reason: "V02 unit test policy",
      changes: {
        accountAlias: overrides.accountAlias ?? "test-member-a",
        allowedPlatforms: ["colab", "flow", "aistudio"],
        allowedActions: [
          "colab:inspect",
          "colab:run_script",
          "flow:generate_image",
          "flow:generate_video",
          "aistudio:analyze",
        ],
        addApprovedScripts: [{ path: scriptPath, label: "train-py", platform: "colab" }],
        colab: {
          cu: { accountCycleLimit: 50, projectLimit: 50, taskLimit: 20, safetyMargin: 1 },
          durationMinutes: { accountCycleLimit: 120, projectLimit: 120, taskLimit: 60 },
          maxConcurrentRuntimes: 1,
          allowMixedBalancePool: true,
          allowedHardware: ["cpu", "t4"],
          windowsExecutionVerified: overrides.windowsExecutionVerified ?? true,
        },
        flow: {
          flowCredits: { accountCycleLimit: 100, projectLimit: 100, taskLimit: 40, safetyMargin: 2 },
          imageCount: { accountCycleLimit: 20, projectLimit: 20, taskLimit: 10 },
          videoCount: { accountCycleLimit: 5, projectLimit: 5, taskLimit: 2 },
          allowedCreditPools: ["daily_flow_credits"],
        },
        aistudio: {
          modelLimits: {
            "gemini-2.5-pro": { accountCycleLimit: 20, projectLimit: 20, taskLimit: 10 },
          },
        },
      },
    },
    "agent",
  );
  assert.ok(proposed.proposal);
  const approved = policyEngine.confirmPolicyProposal({
    projectId,
    proposalId: proposed.proposal.proposalId,
    basePolicyVersion: proposed.proposal.basePolicyVersion,
    challengeToken: proposed.proposal.challengeToken,
    decision: "approve",
  });
  return {
    policyVersion: approved.policyVersion,
    scriptId: approved.policy.approvedScripts[0]!.scriptId,
  };
}

function createFakeRealDriver(
  id: string,
  calls: string[],
  options: { fail?: boolean } = {},
): StepExecutionDriver {
  return {
    mode: "real",
    resolveStepMode: () => "real",
    async quoteStep(ctx) {
      calls.push(`${id}:quote:${ctx.stepId}`);
      if (ctx.step.platform === "colab") {
        return {
          known: true,
          colabCuPerHourMinor: 100,
          note: "fake real colab quote",
        };
      }
      if (ctx.step.platform === "flow") {
        return {
          known: true,
          flowCreditsPerItem: 2,
          creditPool: "daily_flow_credits",
          note: "fake real flow quote",
        };
      }
      return {
        known: true,
        billingStatus: "free_playground_verified",
        note: "fake real aistudio quote",
      };
    },
    async executeStep(ctx) {
      calls.push(`${id}:exec:${ctx.stepId}`);
      if (options.fail) {
        return {
          outcome: "failed_before_submit",
          code: HUB_ERROR_CODES.CHANNEL_UNAVAILABLE,
          reason: "fake real driver failed",
          nextAction: "check driver",
        };
      }
      return {
        outcome: "succeeded",
        remoteRef: `real_${id}_${ctx.stepId}`,
        actualCosts: ctx.reservedCosts.map((c) => ({
          platform: c.platform,
          unitKey: c.unitKey,
          actualMinor: c.minorUnits,
          basis: "actual_verified" as const,
        })),
        artifacts: [],
        summary: `real driver ${id} executed ${ctx.stepId}`,
        externalRealCallsDelta: 1,
      };
    },
    async lookupRemoteAttempt(ctx) {
      calls.push(`${id}:lookup:${ctx.stepId}`);
      return { state: "unknown", note: "fake lookup" };
    },
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("V02 execution channel truth & anti-mock-mis-submit (unit)", () => {
  it("classifies all 5 channel kinds and summarizes mixed multi-step plan truthfully with zero spend", async () => {
    const { scriptPath, db, project, policyEngine } = createTempEnv();
    try {
      const { scriptId } = approveBasePolicy(policyEngine, project.projectId, scriptPath, {
        windowsExecutionVerified: true,
      });

      const realCalls: string[] = [];
      const composite = new CompositeStepDriver({
        fallback: new SimulatedStepDriver(),
        drivers: {
          colab: createFakeRealDriver("colab", realCalls),
          flow: createFakeRealDriver("flow", realCalls),
          aistudio: createFakeRealDriver("aistudio", realCalls),
        },
        shouldRoute: ({ platform, step }) => {
          if (
            step?.executionChannel === "simulated" ||
            step?.executionChannel === "draft_only" ||
            step?.executionChannel === "readonly"
          ) {
            return false;
          }
          return platform === "colab" && step?.action === "colab:run_script";
        },
        resolveChannelInfo: ({ ctx, routedToPlatformDriver }) => {
          if (ctx.step.platform === "colab" && ctx.step.action === "colab:run_script" && routedToPlatformDriver) {
            return {
              stepId: ctx.step.stepId,
              platform: ctx.step.platform,
              action: ctx.step.action,
              channelKind: "real_exec",
              channelLabel: EXECUTION_CHANNEL_KIND_LABELS.real_exec,
              driverId: "colab_cli",
              possibleCharge: true,
              chargeSummary: "真实 Colab CLI 执行，可能扣用 CU。",
              channelVerified: true,
              identityVerified: true,
              billingVerified: true,
              checkedAt: ctx.checkedAt ?? new Date().toISOString(),
            };
          }
          return buildDefaultStepExecutionChannel(ctx);
        },
      });
      policyEngine.setChannelInspector(composite);

      const plan = await policyEngine.previewPlan({
        projectId: project.projectId,
        goal: "覆盖 5 种执行渠道的混合预检计划",
        steps: [
          {
            stepId: "s_readonly",
            title: "只读检查 Colab",
            platform: "colab",
            action: "colab:inspect",
          },
          {
            stepId: "s_draft",
            title: "AI Studio 本地草稿",
            platform: "aistudio",
            action: "aistudio:analyze",
            executionChannel: "draft_only",
            modelId: "gemini-2.5-pro",
            billingStatus: "free_playground_verified",
          },
          {
            stepId: "s_handoff",
            title: "AI Studio 网页人工接手",
            platform: "aistudio",
            action: "aistudio:analyze",
            handoffMode: "manual_handoff",
            modelId: "gemini-2.5-pro",
            billingStatus: "free_playground_verified",
          },
          {
            stepId: "s_sim",
            title: "Flow 模拟演示生图",
            platform: "flow",
            action: "flow:generate_image",
            executionChannel: "simulated",
            count: 2,
            creditPool: "daily_flow_credits",
            creditsPerItemUpperBound: 2,
          },
          {
            stepId: "s_real",
            title: "Colab 真实 CLI 脚本",
            platform: "colab",
            action: "colab:run_script",
            executionChannel: "colab_cli",
            scriptId,
            hardware: "cpu",
            maxDurationMinutes: 10,
            cuRateUpperBound: 1,
          },
        ],
      });

      // Zero-spend guarantee on hub_plan
      assert.equal(plan.zeroSpendAudit.jobCreated, false);
      assert.equal(plan.zeroSpendAudit.reservedDelta, 0);
      assert.equal(plan.zeroSpendAudit.externalGenerateCalls, 0);
      assert.equal(plan.zeroSpendAudit.externalUploadCalls, 0);
      assert.equal(plan.zeroSpendAudit.externalRuntimeCreateCalls, 0);
      assert.equal(plan.zeroSpendAudit.uploads, 0);
      assert.equal(plan.zeroSpendAudit.reservations, 0);
      assert.equal(plan.zeroSpendAudit.realSubmissions, 0);
      assert.equal(plan.zeroSpendAudit.jobsCreated, 0);
      assert.equal(plan.zeroSpendAudit.externalCalls, 0);
      assert.equal(realCalls.length, 0);
      assert.equal(policyEngine.getTotalReservedAcrossAllUnits(project.projectId), 0);

      // Execution truth summary checks
      assert.ok(plan.executionTruth);
      assert.equal(plan.executionTruth.overallMode, "mixed");
      assert.equal(plan.executionTruth.mayIncurRealCharge, true);
      assert.equal(plan.executionTruth.readonlyStepCount, 1);
      assert.equal(plan.executionTruth.draftOnlyStepCount, 1);
      assert.equal(plan.executionTruth.handoffStepCount, 1);
      assert.equal(plan.executionTruth.simulatedStepCount, 1);
      assert.equal(plan.executionTruth.realExecStepCount, 1);
      assert.equal(plan.executionTruth.blockedStepCount, 0);
      assert.equal(deriveJobExecutionMode(plan.executionTruth), "mixed");

      assert.equal(plan.steps.find((s) => s.stepId === "s_readonly")?.executionChannelInfo?.channelKind, "readonly");
      assert.equal(plan.steps.find((s) => s.stepId === "s_draft")?.executionChannelInfo?.channelKind, "draft_only");
      assert.equal(plan.steps.find((s) => s.stepId === "s_handoff")?.executionChannelInfo?.channelKind, "web_handoff");
      assert.equal(plan.steps.find((s) => s.stepId === "s_sim")?.executionChannelInfo?.channelKind, "simulated");
      assert.equal(plan.steps.find((s) => s.stepId === "s_real")?.executionChannelInfo?.channelKind, "real_exec");
      assert.equal(plan.steps.find((s) => s.stepId === "s_real")?.executionChannelInfo?.possibleCharge, true);
      assert.equal(plan.steps.find((s) => s.stepId === "s_sim")?.executionChannelInfo?.possibleCharge, false);

      // Text formatter reflects per-step channel truthfulness
      const host: HostDiagnostics = {
        clientName: "unit-test",
        clientVersion: "1.0.0",
        protocolVersion: "2026-01-26",
        supportsMcpUi: false,
        supportsAntigravityAuxPane: false,
        uiRenderMode: "text_only",
        uiRenderNote: "unit test",
      };
      const planText = formatPlanPreviewAsText({
        isError: false,
        plan,
        snapshot: {
          schemaVersion: 1,
          hubVersion: "0.1.0",
          generatedAt: new Date().toISOString(),
          stateVersion: 1,
          session: { sessionId: "s1", openCount: 1, reusedExistingSession: false, activeTab: "overview" },
          projectResolution: "resolved",
          projectResolutionReason: "ok",
          activeProject: project,
          availableProjects: [],
          platforms: [],
          tasks: {
            activeCount: 0,
            pausedCount: 0,
            cancelledCount: 0,
            completedCount: 0,
            blockedCount: 0,
            waitingHandoffCount: 0,
            reconcilingCount: 0,
            inFlightStepCount: 0,
            externalSubmissionCount: 0,
            simulatedStepExecutionCount: 0,
            projectControl: {
              projectId: project.projectId,
              controlVersion: 1,
              dispatchPaused: false,
              pauseReason: null,
              pausedBy: null,
              pausedAt: null,
              resumedAt: null,
              updatedAt: null,
            },
            supervision: {
              reliableSupervisionAvailable: true,
              supervisionReason: "ok",
              hostExiting: false,
              longTaskDurationThresholdMinutes: 60,
            },
            notice: "ok",
            recentJobs: [],
            recentEvents: [],
          },
          policy: policyEngine.getOverview(project.projectId),
          host,
          warnings: [],
        } as HubSnapshot,
      });
      assert.match(planText, /混合渠道/);
      assert.match(planText, /可能产生真实扣用：是/);
      assert.match(planText, /只读检查/);
      assert.match(planText, /仅本地草稿/);
      assert.match(planText, /网页人工接手/);
      assert.match(planText, /模拟演示/);
      assert.match(planText, /真实执行/);
    } finally {
      db.close();
    }
  });

  it("strictly isolates simulated demo steps even when real drivers are registered and configured", async () => {
    const { scriptPath, db, project, policyEngine } = createTempEnv();
    try {
      const { policyVersion, scriptId } = approveBasePolicy(policyEngine, project.projectId, scriptPath, {
        windowsExecutionVerified: true,
      });

      const realCalls: string[] = [];
      const simDriver = new SimulatedStepDriver();
      const composite = new CompositeStepDriver({
        fallback: simDriver,
        drivers: {
          colab: createFakeRealDriver("colab", realCalls),
          flow: createFakeRealDriver("flow", realCalls),
          aistudio: createFakeRealDriver("aistudio", realCalls),
        },
        // Even if shouldRoute returns true unconditionally, simulated step MUST stay isolated!
        shouldRoute: () => true,
      });
      policyEngine.setChannelInspector(composite);
      const worker = new WorkerEngine({ db, policyEngine, driver: composite });

      const plan = await policyEngine.previewPlan({
        projectId: project.projectId,
        goal: "演示隔离测试（真实驱动已配置但必须零真实调用）",
        steps: [
          {
            stepId: "sim_colab",
            title: "Colab 演示",
            platform: "colab",
            action: "colab:run_script",
            executionChannel: "simulated",
            scriptId,
            hardware: "cpu",
            maxDurationMinutes: 5,
            cuRateUpperBound: 1,
          },
          {
            stepId: "sim_flow",
            title: "Flow 演示",
            platform: "flow",
            action: "flow:generate_image",
            executionChannel: "simulated",
            count: 1,
            creditPool: "daily_flow_credits",
            creditsPerItemUpperBound: 2,
          },
          {
            stepId: "sim_ai",
            title: "AI Studio 演示",
            platform: "aistudio",
            action: "aistudio:analyze",
            executionChannel: "simulated",
            modelId: "gemini-2.5-pro",
            billingStatus: "free_playground_verified",
          },
        ],
      });

      assert.equal(plan.canDispatch, true);
      assert.equal(plan.executionTruth?.overallMode, "simulated_only");
      assert.equal(plan.executionTruth?.mayIncurRealCharge, false);

      const submitted = await worker.submitPlan({
        projectId: project.projectId,
        planId: plan.planId,
        policyVersion,
        requestKey: "v02-sim-isolation-001",
      });

      assert.equal(submitted.blocked, false);
      assert.equal(submitted.job.status, "completed");
      assert.equal(submitted.job.safetyAudit.executionMode, "simulated");
      assert.equal(submitted.job.safetyAudit.externalRealCalls, 0);
      assert.equal(submitted.job.safetyAudit.paidApiFallbacks, 0);
      assert.equal(realCalls.length, 0, "Real drivers must NEVER be invoked for simulated steps");
      assert.equal(simDriver.stats.executeCalls, 3);

      // lookupRemoteAttempt must also stay isolated
      const lookupRes = await composite.lookupRemoteAttempt({
        jobId: submitted.job.jobId,
        projectId: project.projectId,
        stepId: "sim_colab",
        attemptId: "att_sim",
        attemptNo: 1,
        accountAlias: "test-member-a",
        platform: "colab",
        idempotencyToken: "idem_sim",
        requestFingerprint: "fp_sim",
        remoteRef: "aihub-should-not-route",
        expectedRemoteRef: "aihub-should-not-route",
        submittedAt: new Date().toISOString(),
        windowStartAt: new Date().toISOString(),
        windowEndAt: new Date().toISOString(),
        step: {
          stepId: "sim_colab",
          title: "Colab 演示",
          platform: "colab",
          action: "colab:run_script",
          executionChannel: "simulated",
        },
        outputDir: "AIHub/outputs",
        reservedCosts: [],
      });
      assert.equal(lookupRes.state, "unknown");
      assert.equal(realCalls.length, 0);
    } finally {
      db.close();
    }
  });

  it("hard-blocks submit on channel drift, unavailability, driver swap, identity mismatch, or billing change", async () => {
    const { scriptPath, db, project, policyEngine } = createTempEnv();
    try {
      const { policyVersion, scriptId } = approveBasePolicy(policyEngine, project.projectId, scriptPath, {
        windowsExecutionVerified: true,
      });

      const realCalls: string[] = [];
      type LiveMode = "ok" | "downgrade_sim" | "unavailable" | "identity_mismatch" | "paid_risk" | "cost_unknown";
      let liveMode: LiveMode = "ok";

      const composite = new CompositeStepDriver({
        fallback: new SimulatedStepDriver(),
        drivers: {
          colab: createFakeRealDriver("colab", realCalls),
        },
        shouldRoute: ({ platform, step }) =>
          platform === "colab" && step?.action === "colab:run_script" && step.executionChannel !== "simulated",
        resolveChannelInfo: ({ ctx }): StepExecutionChannelInfo => {
          const checkedAt = ctx.checkedAt ?? new Date().toISOString();
          if (liveMode === "downgrade_sim") {
            return {
              stepId: ctx.step.stepId,
              platform: ctx.step.platform,
              action: ctx.step.action,
              channelKind: "simulated",
              channelLabel: EXECUTION_CHANNEL_KIND_LABELS.simulated,
              driverId: "simulated_driver",
              possibleCharge: false,
              chargeSummary: "模拟演示",
              channelVerified: true,
              identityVerified: true,
              billingVerified: true,
              checkedAt,
            };
          }
          if (liveMode === "unavailable") {
            return {
              stepId: ctx.step.stepId,
              platform: ctx.step.platform,
              action: ctx.step.action,
              channelKind: "real_exec",
              channelLabel: EXECUTION_CHANNEL_KIND_LABELS.real_exec,
              driverId: "colab_cli",
              possibleCharge: true,
              chargeSummary: "不可用",
              channelVerified: false,
              identityVerified: true,
              billingVerified: true,
              blockingCode: HUB_ERROR_CODES.CHANNEL_UNAVAILABLE,
              blockingReason: "Colab CLI 已离线或被移除",
              checkedAt,
            };
          }
          if (liveMode === "identity_mismatch") {
            return {
              stepId: ctx.step.stepId,
              platform: ctx.step.platform,
              action: ctx.step.action,
              channelKind: "real_exec",
              channelLabel: EXECUTION_CHANNEL_KIND_LABELS.real_exec,
              driverId: "colab_cli",
              possibleCharge: true,
              chargeSummary: "身份不符",
              channelVerified: true,
              identityVerified: false,
              billingVerified: true,
              blockingCode: HUB_ERROR_CODES.ACCOUNT_MISMATCH,
              blockingReason: "登录账号与绑定账号不一致",
              checkedAt,
            };
          }
          if (liveMode === "paid_risk") {
            return {
              stepId: ctx.step.stepId,
              platform: ctx.step.platform,
              action: ctx.step.action,
              channelKind: "real_exec",
              channelLabel: EXECUTION_CHANNEL_KIND_LABELS.real_exec,
              driverId: "colab_cli",
              possibleCharge: true,
              chargeSummary: "付费风险",
              channelVerified: true,
              identityVerified: true,
              billingVerified: false,
              blockingCode: HUB_ERROR_CODES.BILLING_RISK_BLOCKED,
              blockingReason: "检测到付费 API 结算风险",
              checkedAt,
            };
          }
          if (liveMode === "cost_unknown") {
            return {
              stepId: ctx.step.stepId,
              platform: ctx.step.platform,
              action: ctx.step.action,
              channelKind: "real_exec",
              channelLabel: EXECUTION_CHANNEL_KIND_LABELS.real_exec,
              driverId: "colab_cli",
              possibleCharge: true,
              chargeSummary: "计费未知",
              channelVerified: true,
              identityVerified: true,
              billingVerified: false,
              checkedAt,
            };
          }
          return {
            stepId: ctx.step.stepId,
            platform: ctx.step.platform,
            action: ctx.step.action,
            channelKind: "real_exec",
            channelLabel: EXECUTION_CHANNEL_KIND_LABELS.real_exec,
            driverId: "colab_cli",
            possibleCharge: true,
            chargeSummary: "真实 Colab CLI 执行，可能扣用 CU。",
            channelVerified: true,
            identityVerified: true,
            billingVerified: true,
            checkedAt,
          };
        },
      });
      policyEngine.setChannelInspector(composite);
      const worker = new WorkerEngine({ db, policyEngine, driver: composite });

      const plan = await policyEngine.previewPlan({
        projectId: project.projectId,
        goal: "渠道漂移硬拦截测试",
        steps: [
          {
            stepId: "s_real_colab",
            title: "Colab 真实任务",
            platform: "colab",
            action: "colab:run_script",
            executionChannel: "colab_cli",
            scriptId,
            hardware: "cpu",
            maxDurationMinutes: 10,
            cuRateUpperBound: 1,
          },
        ],
      });
      assert.equal(plan.canDispatch, true);
      assert.equal(plan.executionTruth?.overallMode, "real_exec");

      const cases: Array<{
        mode: LiveMode;
        expectedCode: string;
      }> = [
        { mode: "downgrade_sim", expectedCode: HUB_ERROR_CODES.CHANNEL_CHANGED },
        { mode: "unavailable", expectedCode: HUB_ERROR_CODES.CHANNEL_UNAVAILABLE },
        { mode: "identity_mismatch", expectedCode: HUB_ERROR_CODES.ACCOUNT_MISMATCH },
        { mode: "paid_risk", expectedCode: HUB_ERROR_CODES.BILLING_RISK_BLOCKED },
        { mode: "cost_unknown", expectedCode: HUB_ERROR_CODES.COST_UNKNOWN },
      ];

      for (const tc of cases) {
        liveMode = tc.mode;
        const sub = await worker.submitPlan({
          projectId: project.projectId,
          planId: plan.planId,
          policyVersion,
          requestKey: `v02-drift-${tc.mode}`,
        });
        assert.equal(sub.blocked, true, `case ${tc.mode} must block`);
        assert.equal(sub.job.status, "blocked");
        assert.equal(sub.job.blockedCode, tc.expectedCode, `case ${tc.mode} code mismatch`);
        assert.equal(sub.job.safetyAudit.paidApiFallbacks, 0);
        assert.equal(sub.job.safetyAudit.externalRealCalls, 0);
        assert.equal(sub.job.ledgerEntries.length, 0);
      }

      assert.equal(realCalls.length, 0);
      assert.equal(policyEngine.getTotalReservedAcrossAllUnits(project.projectId), 0);
    } finally {
      db.close();
    }
  });

  it("compares planned vs live channels strictly against all silent fallbacks and escalations", () => {
    const base: StepExecutionChannelInfo = {
      stepId: "s1",
      platform: "flow",
      action: "flow:generate_image",
      channelKind: "real_exec",
      channelLabel: "真实执行",
      driverId: "flow_gflow_cli",
      possibleCharge: true,
      chargeSummary: "真实扣用",
      channelVerified: true,
      identityVerified: true,
      billingVerified: true,
      checkedAt: "2026-12-29T00:00:00.000Z",
    };

    assert.equal(comparePlannedAndLiveChannel(base, { ...base }).ok, true);

    const swappedPlatform = comparePlannedAndLiveChannel(base, { ...base, platform: "aistudio" });
    assert.equal(swappedPlatform.ok, false);
    assert.equal(swappedPlatform.code, HUB_ERROR_CODES.CHANNEL_CHANGED);

    const swappedDriver = comparePlannedAndLiveChannel(base, { ...base, driverId: "other_driver" });
    assert.equal(swappedDriver.ok, false);
    assert.equal(swappedDriver.code, HUB_ERROR_CODES.CHANNEL_CHANGED);

    const simEscalated = comparePlannedAndLiveChannel(
      { ...base, channelKind: "simulated", driverId: "simulated_driver", possibleCharge: false },
      base,
    );
    assert.equal(simEscalated.ok, false);
    assert.equal(simEscalated.code, HUB_ERROR_CODES.CHANNEL_CHANGED);

    const handoffToSim = comparePlannedAndLiveChannel(
      { ...base, channelKind: "web_handoff", driverId: "aistudio_handoff", possibleCharge: false },
      { ...base, channelKind: "simulated", driverId: "simulated_driver", possibleCharge: false },
    );
    assert.equal(handoffToSim.ok, false);
    assert.equal(handoffToSim.code, HUB_ERROR_CODES.CHANNEL_CHANGED);

    const draftToReal = comparePlannedAndLiveChannel(
      { ...base, channelKind: "draft_only", driverId: "local_draft_only", possibleCharge: false },
      base,
    );
    assert.equal(draftToReal.ok, false);
    assert.equal(draftToReal.code, HUB_ERROR_CODES.CHANNEL_CHANGED);
  });

  it("formats submit, jobs, and snapshot text with truthful mixed execution mode and per-step channel labels", async () => {
    const { scriptPath, db, project, policyEngine } = createTempEnv();
    try {
      const { policyVersion, scriptId } = approveBasePolicy(policyEngine, project.projectId, scriptPath, {
        windowsExecutionVerified: true,
      });

      const realCalls: string[] = [];
      const composite = new CompositeStepDriver({
        fallback: new SimulatedStepDriver(),
        drivers: { colab: createFakeRealDriver("colab", realCalls) },
        shouldRoute: ({ platform, step }) =>
          platform === "colab" && step?.action === "colab:run_script" && step.executionChannel !== "simulated",
        resolveChannelInfo: ({ ctx, routedToPlatformDriver }) =>
          routedToPlatformDriver
            ? {
                stepId: ctx.step.stepId,
                platform: ctx.step.platform,
                action: ctx.step.action,
                channelKind: "real_exec",
                channelLabel: "真实执行",
                driverId: "colab_cli",
                possibleCharge: true,
                chargeSummary: "真实 Colab 执行，可能消耗 CU。",
                channelVerified: true,
                identityVerified: true,
                billingVerified: true,
                checkedAt: ctx.checkedAt ?? new Date().toISOString(),
              }
            : buildDefaultStepExecutionChannel(ctx),
      });
      policyEngine.setChannelInspector(composite);
      const worker = new WorkerEngine({ db, policyEngine, driver: composite });

      const plan = await policyEngine.previewPlan({
        projectId: project.projectId,
        goal: "混合任务回执验证",
        steps: [
          {
            stepId: "s_sim_flow",
            title: "模拟生图",
            platform: "flow",
            action: "flow:generate_image",
            executionChannel: "simulated",
            count: 1,
            creditPool: "daily_flow_credits",
            creditsPerItemUpperBound: 1,
          },
          {
            stepId: "s_real_colab",
            title: "真实 Colab 脚本",
            platform: "colab",
            action: "colab:run_script",
            dependsOn: ["s_sim_flow"],
            executionChannel: "colab_cli",
            scriptId,
            hardware: "cpu",
            maxDurationMinutes: 5,
            cuRateUpperBound: 1,
          },
        ],
      });

      const submitted = await worker.submitPlan({
        projectId: project.projectId,
        planId: plan.planId,
        policyVersion,
        requestKey: "v02-mixed-receipt-001",
      });

      assert.equal(submitted.job.status, "completed");
      assert.equal(submitted.job.safetyAudit.executionMode, "mixed");
      assert.equal(submitted.job.safetyAudit.externalRealCalls, 1);
      assert.equal(submitted.job.executionTruth?.overallMode, "mixed");
      assert.equal(submitted.job.executionTruth?.mayIncurRealCharge, true);

      const reloaded = worker.loadJobDetail(project.projectId, submitted.job.jobId)!;
      assert.equal(reloaded.safetyAudit.executionMode, "mixed");
      assert.equal(reloaded.executionTruth?.overallMode, "mixed");
      assert.equal(reloaded.steps[0]?.executionChannelInfo?.channelKind, "simulated");
      assert.equal(reloaded.steps[1]?.executionChannelInfo?.channelKind, "real_exec");

      const submitText = formatSubmitResultAsText({
        isError: false,
        result: submitted,
        snapshot: {} as HubSnapshot,
      });
      assert.match(submitText, /混合渠道/);
      assert.match(submitText, /可能产生真实扣用/);
      assert.match(submitText, /渠道:模拟演示/);
      assert.match(submitText, /渠道:真实执行/);
      assert.doesNotMatch(submitText, /^模拟任务 /);

      const jobsText = formatJobsResultAsText({
        isError: false,
        result: worker.queryJobs({ projectId: project.projectId }),
      });
      assert.match(jobsText, /混合渠道/);
      assert.match(jobsText, /可能真实扣用/);

      const snapText = formatSnapshotAsText({
        schemaVersion: 1,
        hubVersion: "0.1.0",
        generatedAt: new Date().toISOString(),
        stateVersion: 1,
        session: { sessionId: "s1", openCount: 1, reusedExistingSession: false, activeTab: "overview" },
        projectResolution: "resolved",
        projectResolutionReason: "ok",
        activeProject: project,
        availableProjects: [],
        platforms: [],
        tasks: worker.getOverview(project.projectId, []),
        policy: policyEngine.getOverview(project.projectId),
        host: {
          clientName: "test",
          clientVersion: "1.0.0",
          protocolVersion: "2026-01-26",
          supportsMcpUi: false,
          supportsAntigravityAuxPane: false,
          uiRenderMode: "text_only",
          uiRenderNote: "test",
        },
        warnings: [],
      });
      assert.match(snapText, /混合渠道/);
      assert.match(snapText, /可能真实扣用/);
    } finally {
      db.close();
    }
  });
});
