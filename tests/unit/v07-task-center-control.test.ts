import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { PolicyEngine } from "../../src/policy/index.js";
import {
  GLOBAL_TOOLBOX_PROJECT_ID,
  HUB_ERROR_CODES,
  detectSensitivePatterns,
  isHubError,
  type HubControlResult,
} from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";
import { SimulatedStepDriver, WorkerEngine } from "../../src/worker/index.js";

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
    { action: "propose", projectId, reason, changes },
    "agent",
  );
  if (propRes.applied) return propRes.policyVersion;
  assert.ok(propRes.proposal);
  const confirm = policyEngine.confirmPolicyProposal({
    projectId,
    proposalId: propRes.proposal.proposalId,
    basePolicyVersion: propRes.proposal.basePolicyVersion,
    decision: "approve",
    challengeToken: propRes.proposal.challengeToken,
  });
  return confirm.policyVersion;
}

function setupMultiScopeFixture() {
  const dir = createTempDir("ai-hub-v07-unit-");
  const ws = path.join(dir, "workspace-secret-alpha");
  const inputsDir = path.join(ws, "inputs");
  const scriptsDir = path.join(ws, "scripts");
  fs.mkdirSync(inputsDir, { recursive: true });
  fs.mkdirSync(scriptsDir, { recursive: true });
  fs.writeFileSync(path.join(inputsDir, "ref.png"), "fake-png", "utf-8");
  const scriptPath = path.join(scriptsDir, "smoke.py");
  fs.writeFileSync(scriptPath, "print('ok')\n", "utf-8");

  const dataDir = path.join(dir, "data");
  const db = new HubDatabase(dataDir);
  const globalProj = db.ensureGlobalToolboxProject();
  const wsProj = db.upsertWorkspaceProject({
    workspacePath: ws,
    projectAlias: "工作区 Alpha",
  });
  const legacyProj = db.upsertAliasProject({ projectAlias: "旧项目 Beta" });

  const policyEngine = new PolicyEngine({ db });
  const driver = new SimulatedStepDriver();
  const worker = new WorkerEngine({
    db,
    policyEngine,
    driver,
    supervisionConfig: {
      reliableSupervisionAvailable: true,
      longTaskDurationThresholdMinutes: 60,
    },
  });

  const baseChanges = {
    accountAlias: "V07共享测试号",
    outputDirScope: "AIHub/outputs",
    allowedPlatforms: ["colab", "flow", "aistudio"] as Array<"colab" | "flow" | "aistudio">,
    allowedActions: [
      "colab:inspect",
      "colab:run_script",
      "flow:generate_image",
      "flow:generate_video",
      "aistudio:analyze",
    ] as Array<
      | "colab:inspect"
      | "colab:run_script"
      | "flow:generate_image"
      | "flow:generate_video"
      | "aistudio:analyze"
    >,
    colab: {
      cu: { accountCycleLimit: 50, projectLimit: 50, taskLimit: 25, safetyMargin: 0 },
      durationMinutes: { accountCycleLimit: 400, projectLimit: 400, taskLimit: 200, safetyMargin: 0 },
      maxConcurrentRuntimes: 2,
    },
    flow: {
      flowCredits: { accountCycleLimit: 60, projectLimit: 60, taskLimit: 30, safetyMargin: 0 },
      imageCount: { accountCycleLimit: 60, projectLimit: 60, taskLimit: 30, safetyMargin: 0 },
      allowedCreditPools: ["daily_flow_credits"] as Array<"daily_flow_credits">,
    },
    aistudio: {
      modelLimits: {
        "gemini-2.5-pro": { accountCycleLimit: 20, projectLimit: 20, taskLimit: 10, safetyMargin: 0 },
      },
    },
  };

  const globalPv = approvePolicy(policyEngine, globalProj.projectId, baseChanges, "V07 全局策略");
  const wsPv = approvePolicy(
    policyEngine,
    wsProj.projectId,
    {
      ...baseChanges,
      addAllowedInputDirs: [{ path: inputsDir, label: "参考图目录" }],
      addApprovedScripts: [{ path: scriptPath, label: "smoke.py", platform: "colab" }],
    },
    "V07 工作区策略",
  );
  const legacyPv = approvePolicy(policyEngine, legacyProj.projectId, baseChanges, "V07 旧项目策略");
  const scriptId = policyEngine.getOverview(wsProj.projectId).approvedScripts[0]!.scriptId;

  return {
    dir,
    dataDir,
    ws,
    db,
    policyEngine,
    driver,
    worker,
    globalProj,
    wsProj,
    legacyProj,
    globalPv,
    wsPv,
    legacyPv,
    scriptId,
    cleanup: () => {
      worker.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe("V07 (#27) Global Task Center filtering, origin metadata & dual-entry control semantics", () => {
  it("distinguishes empty, no_matches and loaded, filters across 4 axes, and redacts cross-workspace paths", async () => {
    const fx = setupMultiScopeFixture();
    try {
      // 1. Truly empty across all scopes
      const emptyRes = fx.worker.queryJobs({
        projectId: fx.globalProj.projectId,
        includeAllScopes: true,
      });
      assert.equal(emptyRes.listState, "empty");
      assert.equal(emptyRes.totalCount, 0);
      assert.equal(emptyRes.unfilteredTotalCount, 0);

      // 2. Submit manual global Flow task, agent workspace Colab task, agent legacy AI Studio task
      const flowPlan = await fx.policyEngine.previewPlan({
        projectId: fx.globalProj.projectId,
        goal: "全局手动生图",
        steps: [
          {
            stepId: "s-flow",
            title: "生成主图",
            platform: "flow",
            action: "flow:generate_image",
            count: 2,
            creditPool: "daily_flow_credits",
            creditsPerItemUpperBound: 1,
          },
        ],
      });
      const flowSub = await fx.worker.submitPlan({
        projectId: fx.globalProj.projectId,
        planId: flowPlan.planId,
        policyVersion: fx.globalPv,
        requestKey: "v07-flow-manual-1",
        triggerSource: "manual",
        dispatchMode: "sync",
      });
      assert.equal(flowSub.job.triggerSource, "manual");
      assert.equal(flowSub.job.triggerSourceLabel, "手动");
      assert.equal(flowSub.job.scopeMode, "global");
      assert.equal(flowSub.job.scopeModeLabel, "全局");
      assert.deepEqual(flowSub.job.platforms, ["flow"]);
      assert.ok((flowSub.job.usageSummary?.length ?? 0) > 0);
      assert.ok(flowSub.job.nextAction && flowSub.job.nextAction.length > 0);

      const colabPlan = await fx.policyEngine.previewPlan({
        projectId: fx.wsProj.projectId,
        goal: "工作区 Agent Colab 脚本",
        steps: [
          {
            stepId: "s-colab",
            title: "试跑脚本",
            platform: "colab",
            action: "colab:run_script",
            scriptId: fx.scriptId,
            hardware: "t4",
            maxDurationMinutes: 15,
            cuRateUpperBound: 2,
          },
        ],
      });
      const colabSub = await fx.worker.submitPlan({
        projectId: fx.wsProj.projectId,
        planId: colabPlan.planId,
        policyVersion: fx.wsPv,
        requestKey: "v07-colab-agent-1",
        // omit triggerSource -> defaults cleanly to "agent"
        dispatchMode: "sync",
      });
      assert.equal(colabSub.job.triggerSource, "agent");
      assert.equal(colabSub.job.triggerSourceLabel, "Agent");
      assert.equal(colabSub.job.scopeMode, "workspace_bound");
      assert.equal(colabSub.job.scopeModeLabel, "工作区");

      const aiPlan = await fx.policyEngine.previewPlan({
        projectId: fx.legacyProj.projectId,
        goal: "旧项目分析",
        steps: [
          {
            stepId: "s-ai",
            title: "文本分析",
            platform: "aistudio",
            action: "aistudio:analyze",
            modelId: "gemini-2.5-pro",
            billingStatus: "free_playground_verified",
          },
        ],
      });
      const aiSub = await fx.worker.submitPlan({
        projectId: fx.legacyProj.projectId,
        planId: aiPlan.planId,
        policyVersion: fx.legacyPv,
        requestKey: "v07-ai-legacy-1",
        triggerSource: "agent",
        dispatchMode: "sync",
      });
      assert.equal(aiSub.job.scopeMode, "legacy_project");

      // 3. Global Task Center query returns all 3 with redacted workspace outputDir
      const allRes = fx.worker.queryJobs({
        projectId: GLOBAL_TOOLBOX_PROJECT_ID,
        includeAllScopes: true,
      });
      assert.equal(allRes.listState, "loaded");
      assert.equal(allRes.totalCount, 3);
      assert.equal(allRes.unfilteredTotalCount, 3);
      const wsJobInGlobal = allRes.jobs.find((j) => j.jobId === colabSub.job.jobId)!;
      assert.equal(wsJobInGlobal.outputDir, "（其他工作区目录，已隔离）");
      assert.equal(detectSensitivePatterns(JSON.stringify(allRes)).length, 0);

      // 4. Filter by source / platform / scope / status
      const manualOnly = fx.worker.queryJobs({
        projectId: GLOBAL_TOOLBOX_PROJECT_ID,
        includeAllScopes: true,
        triggerSource: "manual",
      });
      assert.equal(manualOnly.totalCount, 1);
      assert.equal(manualOnly.jobs[0]!.jobId, flowSub.job.jobId);

      const colabOnly = fx.worker.queryJobs({
        projectId: GLOBAL_TOOLBOX_PROJECT_ID,
        includeAllScopes: true,
        platform: "colab",
      });
      assert.equal(colabOnly.totalCount, 1);
      assert.equal(colabOnly.jobs[0]!.jobId, colabSub.job.jobId);

      const legacyOnly = fx.worker.queryJobs({
        projectId: GLOBAL_TOOLBOX_PROJECT_ID,
        includeAllScopes: true,
        scopeMode: "legacy_project",
      });
      assert.equal(legacyOnly.totalCount, 1);
      assert.equal(legacyOnly.jobs[0]!.jobId, aiSub.job.jobId);

      // 5. Real zero filter matches -> listState === "no_matches"
      const noMatch = fx.worker.queryJobs({
        projectId: GLOBAL_TOOLBOX_PROJECT_ID,
        includeAllScopes: true,
        triggerSource: "manual",
        platform: "colab",
      });
      assert.equal(noMatch.listState, "no_matches");
      assert.equal(noMatch.totalCount, 0);
      assert.equal(noMatch.unfilteredTotalCount, 3);

      // 6. Strict project isolation remains intact when includeAllScopes is omitted
      const scopedGlobal = fx.worker.queryJobs({ projectId: GLOBAL_TOOLBOX_PROJECT_ID });
      assert.equal(scopedGlobal.totalCount, 1);
      assert.equal(scopedGlobal.jobs[0]!.jobId, flowSub.job.jobId);
      assert.throws(
        () =>
          fx.worker.queryJobs({
            projectId: GLOBAL_TOOLBOX_PROJECT_ID,
            jobId: colabSub.job.jobId,
          }),
        (err) => isHubError(err) && err.code === HUB_ERROR_CODES.JOB_NOT_FOUND,
      );

      // 7. Verify overview in Global Toolbox exposes allScopesCount and listState
      const ov = fx.worker.getOverview(GLOBAL_TOOLBOX_PROJECT_ID, []);
      assert.equal(ov.listState, "loaded");
      assert.equal(ov.allScopesCount, 3);
      assert.equal(ov.recentJobs.length, 3);
    } finally {
      fx.cleanup();
    }
  });

  it("enforces honest pause warning (running step & runtime not stopped), resume blocker re-check, cancel unsettled usage & preserved results, idempotency & stale version", async () => {
    const fx = setupMultiScopeFixture();
    try {
      const plan = await fx.policyEngine.previewPlan({
        projectId: fx.wsProj.projectId,
        goal: "两步暂停取消验证",
        steps: [
          {
            stepId: "step-1-colab",
            title: "Colab 短运行",
            platform: "colab",
            action: "colab:run_script",
            scriptId: fx.scriptId,
            hardware: "t4",
            maxDurationMinutes: 10,
            cuRateUpperBound: 1,
          },
          {
            stepId: "step-2-flow",
            title: "Flow 下游生图",
            platform: "flow",
            action: "flow:generate_image",
            dependsOn: ["step-1-colab"],
            count: 2,
            creditPool: "daily_flow_credits",
            creditsPerItemUpperBound: 1,
          },
        ],
      });

      const sub = await fx.worker.submitPlan({
        projectId: fx.wsProj.projectId,
        planId: plan.planId,
        policyVersion: fx.wsPv,
        requestKey: "v07-ctrl-job-1",
        triggerSource: "agent",
        dispatchMode: "async",
        simulation: {
          stepOverrides: {
            "step-1-colab": {
              delayMs: 1200,
              spawnsRuntime: true,
              runtimeOwnership: "hub_owned",
              runtimeSessionName: "v07-rt-alpha",
              cancellable: false,
            },
          },
        },
      });
      const jobId = sub.job.jobId;
      assert.equal(sub.job.status, "running");

      // Wait briefly until step-1-colab enters running state & spawns runtime
      const waitStart = Date.now();
      while (Date.now() - waitStart < 1000) {
        const cur = fx.worker.loadJobDetail(fx.wsProj.projectId, jobId)!;
        if (cur.runtimes.some((r) => r.status === "running")) break;
        await new Promise((r) => setTimeout(r, 25));
      }

      const mid = fx.worker.loadJobDetail(fx.wsProj.projectId, jobId)!;
      assert.ok(mid.inFlightStepCount >= 1, "step-1-colab should be running in-flight");

      // 1. Agent pauses job while step-1-colab is running -> honest warning that running step & runtime did NOT stop
      const pauseRes = (await fx.worker.handleControl(
        {
          action: "pause_job",
          projectId: fx.wsProj.projectId,
          jobId,
          expectedVersion: mid.controlVersion,
          commandId: "cmd-v07-pause-1",
          reason: "Agent 暂停后续派发",
        },
        "agent",
      )) as HubControlResult;
      assert.equal(pauseRes.applied, true);
      assert.equal(pauseRes.possibleCharge, true);
      assert.ok(
        pauseRes.inFlightNotice?.warningMessage.includes("不会中断运行中步骤") ||
          pauseRes.inFlightNotice?.warningMessage.includes("仍在途"),
        pauseRes.inFlightNotice?.warningMessage,
      );
      assert.ok(pauseRes.job?.ongoingChargeWarning);

      // 2. Duplicate commandId (double-click) is idempotent
      const dupPause = (await fx.worker.handleControl(
        {
          action: "pause_job",
          projectId: fx.wsProj.projectId,
          jobId,
          expectedVersion: mid.controlVersion,
          commandId: "cmd-v07-pause-1",
          reason: "重复点击",
        },
        "panel",
      )) as HubControlResult;
      assert.equal(dupPause.idempotent, true);
      assert.equal(dupPause.applied, false);
      assert.equal(dupPause.currentVersion, pauseRes.currentVersion);

      // 3. Stale expectedVersion rejects cleanly with STALE_COMMAND
      await assert.rejects(
        () =>
          fx.worker.handleControl(
            {
              action: "resume_job",
              projectId: fx.wsProj.projectId,
              jobId,
              expectedVersion: mid.controlVersion, // stale!
              commandId: "cmd-v07-stale-resume",
            },
            "panel",
          ),
        (err) => isHubError(err) && err.code === HUB_ERROR_CODES.STALE_COMMAND,
      );

      // Wait for step-1-colab to finish; job should settle into paused with step-2 NOT dispatched & step-1 artifact preserved!
      await fx.worker.awaitJobIdle(jobId, 4000);
      const afterPause = fx.worker.loadJobDetail(fx.wsProj.projectId, jobId)!;
      assert.equal(afterPause.status, "paused");
      assert.equal(afterPause.completedSteps, 1);
      assert.ok(afterPause.artifacts.length >= 1, "step-1 artifact must be preserved");

      // 4. Revoke flow platform BEFORE resume -> resume MUST re-verify blockers and block step-2!
      fx.policyEngine.handlePolicyRequest(
        {
          action: "tighten",
          projectId: fx.wsProj.projectId,
          reason: "暂停期间撤销 flow 权限",
          changes: { allowedPlatforms: ["colab", "aistudio"] },
        },
        "panel",
      );

      const resumeBlocked = (await fx.worker.handleControl(
        {
          action: "resume_job",
          projectId: fx.wsProj.projectId,
          jobId,
          expectedVersion: afterPause.controlVersion,
          commandId: "cmd-v07-resume-blocked",
          dispatchMode: "sync",
        },
        "panel",
      )) as HubControlResult;
      assert.equal(resumeBlocked.job?.status, "blocked");
      assert.ok(resumeBlocked.blockedOnResumeJobIds?.includes(jobId));

      // 5. Restore flow? Instead cancel the job -> verify preserved artifacts & clear cancel outcome
      const cancelTarget = fx.worker.loadJobDetail(fx.wsProj.projectId, jobId)!;
      // Re-pause via a fresh job to test cancel_job with running non-cancellable step & unsettled hold
      const plan2 = await fx.policyEngine.previewPlan({
        projectId: fx.wsProj.projectId,
        goal: "取消保留产物与未结算提醒测试",
        steps: [
          {
            stepId: "s1-done",
            title: "先完成一步",
            platform: "colab",
            action: "colab:run_script",
            scriptId: fx.scriptId,
            hardware: "t4",
            maxDurationMinutes: 5,
            cuRateUpperBound: 1,
          },
          {
            stepId: "s2-inflight",
            title: "不可中断在途步骤",
            platform: "colab",
            action: "colab:run_script",
            dependsOn: ["s1-done"],
            scriptId: fx.scriptId,
            hardware: "t4",
            maxDurationMinutes: 10,
            cuRateUpperBound: 1,
          },
          {
            stepId: "s3-blocked",
            title: "后续应阻止步骤",
            platform: "colab",
            action: "colab:run_script",
            dependsOn: ["s2-inflight"],
            scriptId: fx.scriptId,
            hardware: "t4",
            maxDurationMinutes: 5,
            cuRateUpperBound: 1,
          },
        ],
      });
      const sub2 = await fx.worker.submitPlan({
        projectId: fx.wsProj.projectId,
        planId: plan2.planId,
        policyVersion: fx.policyEngine.getOverview(fx.wsProj.projectId).policyVersion,
        requestKey: "v07-cancel-job-2",
        dispatchMode: "async",
        simulation: {
          stepOverrides: {
            "s1-done": { delayMs: 20 },
            "s2-inflight": { delayMs: 800, cancellable: false },
          },
        },
      });
      const job2Id = sub2.job.jobId;
      const wait2Start = Date.now();
      while (Date.now() - wait2Start < 2000) {
        const cur2 = fx.worker.loadJobDetail(fx.wsProj.projectId, job2Id)!;
        if (cur2.steps.find((s) => s.stepId === "s2-inflight")?.status === "running") break;
        await new Promise((r) => setTimeout(r, 20));
      }
      const beforeCancel2 = fx.worker.loadJobDetail(fx.wsProj.projectId, job2Id)!;
      const cancelRes = (await fx.worker.handleControl(
        {
          action: "cancel_job",
          projectId: fx.wsProj.projectId,
          jobId: job2Id,
          expectedVersion: beforeCancel2.controlVersion,
          commandId: "cmd-v07-cancel-2",
          reason: "取消并保留 s1 产物",
        },
        "panel",
      )) as HubControlResult;
      assert.equal(cancelRes.possibleCharge, true);
      assert.ok(cancelRes.inFlightNotice?.warningMessage.includes("产物"));
      assert.ok(cancelRes.inFlightNotice?.warningMessage.includes("s2-inflight"));
      assert.ok(cancelRes.job!.artifacts.length >= 1, "completed s1 artifact must remain preserved");
      assert.ok(cancelTarget.artifacts.length >= 1);

      await fx.worker.awaitJobIdle(job2Id, 3000);
      const afterCancel2 = fx.worker.loadJobDetail(fx.wsProj.projectId, job2Id)!;
      assert.equal(
        afterCancel2.steps.find((s) => s.stepId === "s3-blocked")?.status,
        "cancelled",
      );
      assert.ok(afterCancel2.preservedArtifactsCount! >= 1);

      // 6. Restart recovery: reopen HubDatabase + WorkerEngine on same dataDir -> zero re-submissions
      fx.worker.close();
      fx.db.close();
      const db2 = new HubDatabase(fx.dataDir);
      const pe2 = new PolicyEngine({ db: db2 });
      const worker2 = new WorkerEngine({ db: db2, policyEngine: pe2 });
      try {
        const recovered = worker2.queryJobs({
          projectId: GLOBAL_TOOLBOX_PROJECT_ID,
          includeAllScopes: true,
        });
        assert.equal(recovered.totalCount, 2);
        const recJob2 = recovered.jobs.find((j) => j.jobId === job2Id)!;
        assert.equal(recJob2.controlVersion, afterCancel2.controlVersion);
        assert.equal(recJob2.triggerSource, "agent");
        assert.equal(recJob2.steps.find((s) => s.stepId === "s1-done")?.attemptCount, 1);
      } finally {
        worker2.close();
        db2.close();
      }
    } finally {
      if (fs.existsSync(fx.dir)) {
        fs.rmSync(fx.dir, { recursive: true, force: true });
      }
    }
  });
});
