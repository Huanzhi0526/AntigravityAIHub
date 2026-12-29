// V26 (#46): Unit tests for 4-tier honest cross-platform verification, anti-forgery,
// selective 2-of-4 handoff boundary, reuse-no-duplicate-VM counting & fault recovery reporting.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  HUB_ERROR_CODES,
  type JobDetailView,
  type WorkflowDeliveryManifest,
} from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";
import {
  buildCrossPlatformFaultRecoveryReport,
  buildHubLevelAutonomyVerdict,
  countColabInstancesCreatedForJob,
  evaluateAutonomyVerificationVerdict,
  evaluateCrossPlatformVerificationTier,
} from "../../src/workflow/index.js";

const NOW = "2026-12-29T08:30:00.000Z";

function cleanMockSignals() {
  return {
    usesLoopbackPlaygroundBridge: false,
    usesFakeFlowCli: false,
    usesFakeColabCli: false,
    hasAnySimulatedArtifact: false,
  };
}

describe("V26 (#46) 4-tier honest cross-platform verification & anti-forgery", () => {
  it("classifies offline controlled run as controlled_verification with both real tiers NOT_RUN", () => {
    const verdict = evaluateAutonomyVerificationVerdict({
      isThreePlatform: true,
      requestedZeroHandoff: true,
      jobStatus: "completed",
      manualHandoffStepCount: 0,
      automatedStepCount: 6,
      allThreePlatformsAutomatedAndCompleted: true,
      allOwnedRuntimesReleasedVerified: true,
      hasReleasePending: false,
      pendingVerificationItemsCount: 0,
      paidApiFallbacks: 0,
      mockSignals: {
        usesLoopbackPlaygroundBridge: true,
        usesFakeFlowCli: true,
        usesFakeColabCli: true,
        hasAnySimulatedArtifact: false,
      },
      nowIso: NOW,
    });

    assert.ok(verdict.crossPlatformVerification);
    assert.equal(verdict.crossPlatformVerification.activeTier, "controlled_verification");
    assert.equal(verdict.crossPlatformVerification.realSinglePlatformStatus, "not_run");
    assert.equal(verdict.crossPlatformVerification.realThreePlatformAutonomousStatus, "not_run");
    assert.equal(verdict.crossPlatformVerification.forgedRealClaimRejected, false);
    assert.match(verdict.crossPlatformVerification.summaryBanner, /NOT_RUN/);
  });

  it("classifies manual web handoff run strictly as web_handoff_verification", () => {
    const tier = evaluateCrossPlatformVerificationTier({
      hasWebHandoff: true,
      controlledPassed: false,
      realOnlineAutonomousVerified: false,
      mockSignals: {
        usesLoopbackPlaygroundBridge: false,
        usesFakeFlowCli: true,
        usesFakeColabCli: true,
        hasAnySimulatedArtifact: false,
      },
      nowIso: NOW,
    });

    assert.equal(tier.activeTier, "web_handoff_verification");
    assert.equal(tier.realSinglePlatformStatus, "not_run");
    assert.equal(tier.realThreePlatformAutonomousStatus, "not_run");
    assert.equal(tier.tiers.find((t) => t.tier === "web_handoff_verification")?.status, "passed");
    assert.equal(tier.tiers.find((t) => t.tier === "real_single_platform")?.status, "not_run");
    assert.equal(
      tier.tiers.find((t) => t.tier === "real_three_platform_autonomous")?.status,
      "not_run",
    );
  });

  it("rejects forged real_single_platform and real_three_platform_autonomous claims under mock/fake CLI or demo budget", () => {
    const forgedSingle = evaluateCrossPlatformVerificationTier({
      hasWebHandoff: false,
      controlledPassed: true,
      mockSignals: {
        usesLoopbackPlaygroundBridge: false,
        usesFakeFlowCli: true,
        usesFakeColabCli: false,
        hasAnySimulatedArtifact: false,
      },
      realOnlineClaim: {
        claimedRealSinglePlatform: true,
        claimedRealOnlineAutonomous: true,
        independentTestBudget: {
          authorized: true,
          confirmedByUser: true,
          budgetRecordId: "bud_demo_001",
          isDemoOrExampleValue: true,
        },
        realSinglePlatform: {
          platform: "flow",
          verified: true,
          usedFakeCli: false,
          officialActivityVerified: true,
        },
      },
      nowIso: NOW,
    });

    assert.equal(forgedSingle.forgedRealClaimRejected, true);
    assert.equal(forgedSingle.activeTier, "controlled_verification");
    assert.equal(forgedSingle.realSinglePlatformStatus, "not_run");
    assert.equal(forgedSingle.realThreePlatformAutonomousStatus, "not_run");
  });

  it("allows real_single_platform only with non-mock, non-demo evidence while keeping real_three_platform_autonomous NOT_RUN", () => {
    const singleOk = evaluateCrossPlatformVerificationTier({
      hasWebHandoff: false,
      controlledPassed: true,
      realOnlineAutonomousVerified: false,
      mockSignals: cleanMockSignals(),
      realOnlineClaim: {
        claimedRealSinglePlatform: true,
        independentTestBudget: {
          authorized: true,
          confirmedByUser: true,
          budgetRecordId: "bud_real_verified_01",
          isDemoOrExampleValue: false,
        },
        realSinglePlatform: {
          platform: "flow",
          verified: true,
          usedFakeCli: false,
          officialActivityVerified: true,
        },
      },
      nowIso: NOW,
    });

    assert.equal(singleOk.forgedRealClaimRejected, false);
    assert.equal(singleOk.activeTier, "real_single_platform");
    assert.equal(singleOk.realSinglePlatformStatus, "passed");
    assert.equal(singleOk.realThreePlatformAutonomousStatus, "not_run");
  });

  it("re-enforces hard anti-forgery gate on tampered persisted delivery manifests", () => {
    const tamperedManifest = {
      integrationLevel: "zero_handoff_autonomous_three_platform",
      jobStatus: "completed",
      stepExecutionBreakdown: { manualStepsCount: 0, automatedStepsCount: 6 },
      gateAudit: { paidApiFallbacks: 0 },
      resourceReleaseEvidence: {
        allOwnedRuntimesReleasedVerified: true,
        hasReleasePending: false,
      },
      pendingVerificationItems: [],
      autonomyVerdict: {
        integrationLevel: "zero_handoff_autonomous_three_platform",
        integrationLevelLabel: "全程零人工接手三平台工作流",
        zeroHandoffCompleted: true,
        downgradedToManagementEdition: false,
        downgradeLabel: null,
        downgradeReasons: [],
        manualHandoffStepCount: 0,
        automatedStepCount: 6,
        paidApiFallbacks: 0,
        controlledAutomatedSuitePassed: true,
        controlledAutomatedStatusLabel: "已通过",
        realOnlineAutonomousVerified: false,
        realOnlineAutonomousStatusLabel: "NOT_RUN",
        dualLayerSummaryBanner: "tampered",
        prerequisites: [],
        realAutonomyBlockers: [],
        forgedRealClaimRejected: false,
        evaluatedAt: NOW,
        crossPlatformVerification: {
          activeTier: "real_single_platform",
          activeTierLabel: "真实单平台实测",
          tiers: [],
          realSinglePlatformStatus: "passed",
          realThreePlatformAutonomousStatus: "passed",
          forgedRealClaimRejected: false,
          summaryBanner: "tampered",
          evaluatedAt: NOW,
        },
      },
    } as unknown as WorkflowDeliveryManifest;

    const enforced = buildHubLevelAutonomyVerdict({
      latestManifest: tamperedManifest,
      nowIso: NOW,
    });

    assert.equal(enforced.forgedRealClaimRejected, true);
    assert.equal(enforced.realOnlineAutonomousVerified, false);
    assert.equal(enforced.crossPlatformVerification?.realSinglePlatformStatus, "not_run");
    assert.equal(
      enforced.crossPlatformVerification?.realThreePlatformAutonomousStatus,
      "not_run",
    );
    assert.equal(enforced.crossPlatformVerification?.activeTier, "controlled_verification");
  });
});

describe("V26 (#46) reuse runtime creation counting & 4-fault recovery report", () => {
  it("excludes reused manually-launched runtime IDs from countColabInstancesCreatedForJob", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-v26-unit-"));
    const db = new HubDatabase(tmpDir);
    try {
      const conn = db.getConnection();
      const proj = db.ensureGlobalToolboxProject();
      conn.exec(`PRAGMA foreign_keys = OFF;`);
      conn.exec(`
        INSERT INTO jobs (job_id, project_id, plan_id, request_key, payload_fingerprint, account_alias, submitted_policy_version, effective_policy_version, goal, output_dir, status, total_steps, completed_steps, created_at, updated_at)
        VALUES ('job_reuse', '${proj.projectId}', 'plan_1', 'rk_1', 'fp1', 'acc', 1, 1, 'reuse test', 'AIHub/outputs', 'completed', 1, 1, '${NOW}', '${NOW}');
        INSERT INTO jobs (job_id, project_id, plan_id, request_key, payload_fingerprint, account_alias, submitted_policy_version, effective_policy_version, goal, output_dir, status, total_steps, completed_steps, created_at, updated_at)
        VALUES ('job_new', '${proj.projectId}', 'plan_2', 'rk_2', 'fp2', 'acc', 1, 1, 'new vm test', 'AIHub/outputs', 'completed', 1, 1, '${NOW}', '${NOW}');
      `);
      conn
        .prepare(
          `INSERT INTO job_steps (job_id, step_id, step_order, title, platform, action, depends_on_json, step_spec_json, status, updated_at)
           VALUES (?, ?, 1, 'reuse', 'colab', 'colab:run_script', '[]', ?, 'completed', ?)`,
        )
        .run(
          "job_reuse",
          "s1",
          JSON.stringify({ reuseRuntimeId: "rt_manual_01", postRunPolicy: "keep_for_user" }),
          NOW,
        );
      conn
        .prepare(
          `INSERT INTO job_runtimes (runtime_id, job_id, step_id, attempt_id, project_id, platform, session_name, hardware, ownership, ownership_reason, status, control_version, created_at, updated_at)
           VALUES (?, ?, ?, 'att_1', ?, 'colab', 'aihub-manual-01', 'T4', 'hub_owned', 'reused', 'running', 1, ?, ?)`,
        )
        .run("rt_manual_01", "job_reuse", "s1", proj.projectId, NOW, NOW);

      conn
        .prepare(
          `INSERT INTO job_steps (job_id, step_id, step_order, title, platform, action, depends_on_json, step_spec_json, status, updated_at)
           VALUES (?, ?, 1, 'new vm', 'colab', 'colab:run_script', '[]', ?, 'completed', ?)`,
        )
        .run("job_new", "s1", JSON.stringify({ scriptId: "scr_01" }), NOW);
      conn
        .prepare(
          `INSERT INTO job_runtimes (runtime_id, job_id, step_id, attempt_id, project_id, platform, session_name, hardware, ownership, ownership_reason, status, control_version, created_at, updated_at)
           VALUES (?, ?, ?, 'att_2', ?, 'colab', 'aihub-new-01', 'T4', 'hub_owned', 'created', 'stopped', 1, ?, ?)`,
        )
        .run("rt_new_01", "job_new", "s1", proj.projectId, NOW, NOW);

      assert.equal(countColabInstancesCreatedForJob({ conn, jobId: "job_reuse" }), 0);
      assert.equal(countColabInstancesCreatedForJob({ conn, jobId: "job_new" }), 1);
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("evaluates 4-fault recovery report strictly requiring same jobId, 0 regen, 0 resubmit, 0 extra approvals", () => {
    const baseJob = {
      jobId: "job_fault_1",
      reconcileSummary: { regenerateCount: 0, resubmitCount: 0 },
      flowRecoverySummary: { regenerationCount: 0, exactlyOnceSettled: true },
    } as unknown as JobDetailView;

    const ok = buildCrossPlatformFaultRecoveryReport({
      job: baseJob,
      observedJobIds: ["job_fault_1", "job_fault_1", "job_fault_1"],
      webHandoffRecovered: true,
      manualPauseResumed: true,
      coldRestartRecovered: true,
      extraApprovalPromptsCount: 0,
    });
    assert.equal(ok.allFourFaultsRecovered, true);
    assert.equal(ok.sameJobIdPreserved, true);
    assert.equal(ok.regenerationCount, 0);
    assert.equal(ok.unsettledBlindResubmits, 0);
    assert.equal(ok.extraApprovalPromptsCount, 0);

    const driftedJobId = buildCrossPlatformFaultRecoveryReport({
      job: baseJob,
      observedJobIds: ["job_fault_1", "job_fault_2"],
      webHandoffRecovered: true,
      manualPauseResumed: true,
      coldRestartRecovered: true,
    });
    assert.equal(driftedJobId.sameJobIdPreserved, false);
    assert.equal(driftedJobId.allFourFaultsRecovered, false);

    const regenerated = buildCrossPlatformFaultRecoveryReport({
      job: {
        ...baseJob,
        reconcileSummary: { regenerateCount: 1, resubmitCount: 0 },
        flowRecoverySummary: { regenerationCount: 1, exactlyOnceSettled: true },
      } as unknown as JobDetailView,
      observedJobIds: ["job_fault_1"],
      webHandoffRecovered: true,
      manualPauseResumed: true,
      coldRestartRecovered: true,
    });
    assert.equal(regenerated.flowDisconnectRedownloadOnly, false);
    assert.equal(regenerated.allFourFaultsRecovered, false);

    const extraApproval = buildCrossPlatformFaultRecoveryReport({
      job: baseJob,
      observedJobIds: ["job_fault_1"],
      webHandoffRecovered: true,
      manualPauseResumed: true,
      coldRestartRecovered: true,
      extraApprovalPromptsCount: 1,
    });
    assert.equal(extraApproval.allFourFaultsRecovered, false);
    assert.ok(HUB_ERROR_CODES.SUBMISSION_UNKNOWN);
  });
});
