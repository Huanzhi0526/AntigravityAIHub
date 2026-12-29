// V17 (#37): Unit tests for Flow disconnected item reconcile & redownload-only recovery
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildFlowRecoverySummary,
  evaluateFlowContinuationGuard,
  evaluateFlowReconcileDecision,
} from "../../src/adapters/index.js";
import { HUB_ERROR_CODES, type FlowRecoveryItemDecisionView } from "../../src/shared/index.js";

describe("V17 (#37) evaluateFlowReconcileDecision — 3-branch remote evidence evaluator", () => {
  it("keeps reservation held, warns 可能已扣积分, and blocks blind retry on remote_unknown (image & video)", () => {
    for (const itemKind of ["image", "video"] as const) {
      const decision = evaluateFlowReconcileDecision({
        itemKind,
        evidence: "remote_unknown",
        remoteId: "rem_unknown_1",
        heldReservationCreditsMinor: 25,
      });

      assert.equal(decision.decision, "waiting");
      assert.equal(decision.holdReservation, true);
      assert.equal(decision.allowRetryUnsubmitted, false);
      assert.equal(decision.allowRedownloadOnly, false);
      assert.equal(decision.blindRetryBlocked, true);
      assert.equal(decision.regenerations, 0);
      assert.equal(decision.errorCode, HUB_ERROR_CODES.SUBMISSION_UNKNOWN);
      assert.match(decision.possibleChargeWarning ?? "", /可能已扣积分/);
      assert.match(decision.officialVerifyUrl, /^https:\/\/labs\.google\//);
    }
  });

  it("keeps reservation held and blocks retry on remote_still_running", () => {
    const decision = evaluateFlowReconcileDecision({
      itemKind: "video",
      evidence: "remote_still_running",
      remoteId: "rem_vid_run_1",
      heldReservationCreditsMinor: 120,
    });

    assert.equal(decision.decision, "waiting");
    assert.equal(decision.holdReservation, true);
    assert.equal(decision.allowRetryUnsubmitted, false);
    assert.equal(decision.blindRetryBlocked, true);
    assert.equal(decision.regenerations, 0);
    assert.match(decision.possibleChargeWarning ?? "", /可能已扣积分/);
  });

  it("routes remote_succeeded to redownload_only with 0 regenerations even when local file is corrupted or missing", () => {
    for (const itemKind of ["image", "video"] as const) {
      const corrupted = evaluateFlowReconcileDecision({
        itemKind,
        evidence: "remote_succeeded",
        remoteId: "rem_ok_1",
        remoteArtifactRef: "rem_ok_1#art",
        localFileExists: true,
        localFileCorrupted: true,
        heldReservationCreditsMinor: 20,
      });
      assert.equal(corrupted.decision, "redownload_only");
      assert.equal(corrupted.holdReservation, false);
      assert.equal(corrupted.allowRetryUnsubmitted, false);
      assert.equal(corrupted.allowRedownloadOnly, true);
      assert.equal(corrupted.regenerations, 0);
      assert.match(corrupted.nextCheckHint, /重新生成次数 = 0/);

      const missing = evaluateFlowReconcileDecision({
        itemKind,
        evidence: "remote_succeeded",
        remoteId: "rem_ok_2",
        localFileExists: false,
        localFileCorrupted: false,
      });
      assert.equal(missing.decision, "redownload_only");
      assert.equal(missing.allowRedownloadOnly, true);
      assert.equal(missing.regenerations, 0);
    }
  });

  it("releases reservation and allows retry_unsubmitted ONLY when remote confirms not submitted", () => {
    const decision = evaluateFlowReconcileDecision({
      itemKind: "image",
      evidence: "remote_confirmed_not_submitted",
      heldReservationCreditsMinor: 20,
    });

    assert.equal(decision.decision, "retry_unsubmitted");
    assert.equal(decision.holdReservation, false);
    assert.equal(decision.allowRetryUnsubmitted, true);
    assert.equal(decision.allowRedownloadOnly, false);
    assert.equal(decision.blindRetryBlocked, false);
    assert.equal(decision.regenerations, 0);
    assert.equal(decision.errorCode, null);
  });
});

describe("V17 (#37) evaluateFlowContinuationGuard — pause / policy / quote checks before #4", () => {
  it("blocks continuation when manually paused at project or job level", () => {
    const projPaused = evaluateFlowContinuationGuard({
      projectPaused: true,
      jobPaused: false,
      policyValid: true,
      liveQuoteCreditsMinor: 20,
      plannedQuoteCreditsMinor: 20,
      availableBudgetCreditsMinor: 100,
    });
    assert.equal(projPaused.allowed, false);
    assert.equal(projPaused.pausedByUser, true);
    assert.match(projPaused.blockedReason ?? "", /项目级已暂停/);

    const jobPaused = evaluateFlowContinuationGuard({
      projectPaused: false,
      jobPaused: true,
      policyValid: true,
    });
    assert.equal(jobPaused.allowed, false);
    assert.equal(jobPaused.pausedByUser, true);
    assert.match(jobPaused.blockedReason ?? "", /任务级已手动暂停/);
  });

  it("blocks continuation when policy/authorization is revoked", () => {
    const guard = evaluateFlowContinuationGuard({
      projectPaused: false,
      jobPaused: false,
      policyValid: false,
      policyBlockedReason: "Flow 自动执行授权已被用户撤销。",
    });
    assert.equal(guard.allowed, false);
    assert.equal(guard.policyBlocked, true);
    assert.match(guard.blockedReason ?? "", /撤销/);
  });

  it("blocks continuation on live quote spike or insufficient remaining budget", () => {
    const spiked = evaluateFlowContinuationGuard({
      projectPaused: false,
      jobPaused: false,
      policyValid: true,
      liveQuoteCreditsMinor: 45,
      plannedQuoteCreditsMinor: 20,
      availableBudgetCreditsMinor: 100,
    });
    assert.equal(spiked.allowed, false);
    assert.equal(spiked.quoteBlocked, true);
    assert.equal(spiked.blockedCode, HUB_ERROR_CODES.BUDGET_BLOCKED);
    assert.match(spiked.blockedReason ?? "", /报价上涨/);

    const lowBudget = evaluateFlowContinuationGuard({
      projectPaused: false,
      jobPaused: false,
      policyValid: true,
      liveQuoteCreditsMinor: 20,
      plannedQuoteCreditsMinor: 20,
      availableBudgetCreditsMinor: 10,
    });
    assert.equal(lowBudget.allowed, false);
    assert.equal(lowBudget.quoteBlocked, true);
    assert.match(lowBudget.blockedReason ?? "", /预算不足/);
  });

  it("allows continuation only when unpaused, authorized, quote stable, and within budget", () => {
    const ok = evaluateFlowContinuationGuard({
      projectPaused: false,
      jobPaused: false,
      policyValid: true,
      liveQuoteCreditsMinor: 20,
      plannedQuoteCreditsMinor: 20,
      availableBudgetCreditsMinor: 60,
    });
    assert.equal(ok.allowed, true);
    assert.equal(ok.checkedPause, true);
    assert.equal(ok.checkedPolicy, true);
    assert.equal(ok.checkedQuote, true);
    assert.equal(ok.blockedReason, null);
  });
});

describe("V17 (#37) buildFlowRecoverySummary — 4-image #3 disconnect invariant & exactly-once audit", () => {
  it("summarizes 4-image #3 disconnect with #1/#2 openable, #3 held, #4 paused, and 0 regenerations", () => {
    const makeItem = (
      idx: number,
      overrides: Partial<FlowRecoveryItemDecisionView>,
    ): FlowRecoveryItemDecisionView => ({
      itemKind: "image",
      stepId: `img_${idx}`,
      itemIndex: idx,
      totalItems: 4,
      status: "completed",
      statusLabel: "已完成",
      remoteEvidence: "remote_succeeded",
      decision: "completed",
      decisionLabel: "已完成且可打开",
      remoteId: `rem_${idx}`,
      remoteArtifactRef: `rem_${idx}#png`,
      openable: true,
      holdReservation: false,
      heldReservationCreditsMinor: 0,
      possibleChargeWarning: null,
      canReconcile: false,
      canRedownloadOnly: false,
      canRetryUnsubmitted: false,
      blindRetryBlocked: false,
      regenerations: 0,
      settlementEntriesCount: 1,
      officialVerifyUrl: "https://labs.google/fx/tools/flow",
      nextCheckHint: null,
      ...overrides,
    });

    const summary = buildFlowRecoverySummary({
      jobId: "job_v17_unit",
      items: [
        makeItem(1, {}),
        makeItem(2, {}),
        makeItem(3, {
          status: "reconciling",
          statusLabel: "待对账",
          remoteEvidence: "remote_unknown",
          decision: "waiting",
          decisionLabel: "等待核对（保留预留，禁止盲重投）",
          openable: false,
          holdReservation: true,
          heldReservationCreditsMinor: 20,
          possibleChargeWarning: "提交结果未知，可能已扣积分",
          canReconcile: true,
          blindRetryBlocked: true,
          settlementEntriesCount: 0,
        }),
        makeItem(4, {
          status: "waiting_upstream",
          statusLabel: "等待前序",
          remoteEvidence: null,
          decision: "queued",
          decisionLabel: "已暂停/等待前序",
          remoteId: null,
          remoteArtifactRef: null,
          openable: false,
          settlementEntriesCount: 0,
        }),
      ],
      continuationGuard: evaluateFlowContinuationGuard({
        projectPaused: false,
        jobPaused: false,
        policyValid: true,
      }),
      settlementCountByAttempt: { att_1: 1, att_2: 1 },
      regenerationCount: 0,
    });

    assert.equal(summary.itemKind, "image");
    assert.equal(summary.totalItems, 4);
    assert.equal(summary.completedCount, 2);
    assert.equal(summary.preservedOpenableCount, 2);
    assert.equal(summary.reconcilingCount, 1);
    assert.equal(summary.pausedOrQueuedCount, 1);
    assert.equal(summary.heldReservationCount, 1);
    assert.equal(summary.heldReservationCreditsMinor, 20);
    assert.equal(summary.blindRetryBlocked, true);
    assert.equal(summary.regenerationCount, 0);
    assert.equal(summary.exactlyOnceSettled, true);
    assert.match(summary.possibleChargeWarning ?? "", /可能已扣积分/);
  });

  it("flags exactlyOnceSettled === false if any attempt has more than 1 settlement entry", () => {
    const summary = buildFlowRecoverySummary({
      jobId: "job_dup_settle",
      items: [],
      continuationGuard: evaluateFlowContinuationGuard({
        projectPaused: false,
        jobPaused: false,
        policyValid: true,
      }),
      settlementCountByAttempt: { att_dup: 2 },
    });
    assert.equal(summary.maxSettlementEntriesForAnyAttempt, 2);
    assert.equal(summary.exactlyOnceSettled, false);
  });
});
