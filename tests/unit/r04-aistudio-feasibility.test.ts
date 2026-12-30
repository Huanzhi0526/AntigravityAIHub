import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AI_STUDIO_MINIMAL_CHECK_ORDER,
  AiStudioAdapter,
  canUnlockR20ProductionGate,
  evaluateAiStudioFeasibility,
} from "../../src/adapters/aistudio/index.js";
import { detectSensitivePatterns } from "../../src/shared/redact.js";

describe("R04 (#52) AI Studio member web access feasibility & R20 production gate", () => {
  it("defaults strictly to blocked verdict with liveMemberExecutionUnlocked=false and all 7 live checks NOT_RUN", () => {
    const assessment = evaluateAiStudioFeasibility();
    assert.equal(assessment.ticketId, "R04-issue-52");
    assert.equal(assessment.overallVerdict, "blocked");
    assert.equal(assessment.liveMemberExecutionUnlocked, false);
    assert.equal(assessment.r20ProductionGateStatus, "blocked");
    assert.equal(assessment.qualifyingEvidenceSource, "none");
    assert.equal(assessment.recommendedRouteId, "chrome_native_messaging_ipc");
    assert.equal(assessment.evidenceTiers.offlineContract, "verified");
    assert.equal(assessment.evidenceTiers.liveOnlineExecution, "NOT_RUN");

    // 7 minimal checks all present and strictly NOT_RUN for live online
    assert.deepEqual(
      assessment.minimalChecks.map((c) => c.id),
      [...AI_STUDIO_MINIMAL_CHECK_ORDER],
    );
    assert.equal(assessment.minimalChecks.length, 7);
    for (const check of assessment.minimalChecks) {
      assert.equal(check.requiredForUnlock, true);
      assert.equal(check.liveStatus, "NOT_RUN");
      assert.equal(check.offlineContractStatus, "offline_contract_verified");
    }

    // Strict R20 gate stays blocked
    const gate = canUnlockR20ProductionGate(assessment);
    assert.equal(gate.unlocked, false);
    assert.ok(gate.blockingReasons.length >= 4);

    // Zero sensitive patterns in full serialized output
    assert.deepEqual(detectSensitivePatterns(JSON.stringify(assessment)), []);
  });

  it("evaluates all 5 routes accurately with primary-source URLs and zero viable substitute backends", () => {
    const assessment = evaluateAiStudioFeasibility();
    const byId = new Map(assessment.routeEvaluations.map((r) => [r.id, r]));

    assert.equal(assessment.routeEvaluations.length, 5);

    const routeA = byId.get("antigravity_builtin_browser");
    assert.ok(routeA);
    assert.equal(routeA.status, "rejected_extra_agent_cost_and_no_direct_api");
    assert.equal(routeA.viableAsProductionMemberBackend, false);
    assert.equal(routeA.extraAgentQuotaCost, true);

    const routeB = byId.get("chrome_native_messaging_ipc");
    assert.ok(routeB);
    assert.equal(
      routeB.status,
      "technically_designed_but_blocked_by_tos_distribution_and_live_verification",
    );
    assert.equal(routeB.viableAsProductionMemberBackend, false);
    assert.equal(routeB.extraAgentQuotaCost, false);
    assert.equal(routeB.requiresUserDeployServer, false);
    assert.equal(routeB.openTcpPort, false);

    const routeC = byId.get("playwright_persistent_context");
    assert.ok(routeC);
    assert.equal(routeC.status, "offline_test_only_google_login_rejection_risk");
    assert.equal(routeC.viableAsProductionMemberBackend, false);

    const routeD = byId.get("developer_api_substitute");
    assert.ok(routeD);
    assert.equal(routeD.status, "explicitly_prohibited_as_substitute");
    assert.equal(routeD.viableAsProductionMemberBackend, false);

    const routeE = byId.get("loopback_test_bridge");
    assert.ok(routeE);
    assert.equal(routeE.status, "isolated_test_only");
    assert.equal(routeE.viableAsProductionMemberBackend, false);
    assert.equal(routeE.openTcpPort, true);

    // Compliance facts
    const comp = assessment.complianceAssessment;
    assert.equal(comp.memberQuotaScope, "web_ui_only");
    assert.equal(comp.memberQuotaWebOnlyConfirmed, true);
    assert.equal(comp.termsPermitAutomatedMemberDom, false);
    assert.equal(comp.officialThirdPartyMemberApiExists, false);
    assert.equal(comp.chromeWebStoreDistributionRequired, true);
    assert.equal(comp.fixedExtensionIdRequired, true);
    assert.equal(comp.explicitUserInstallConfirmRequired, true);
    assert.equal(comp.hostPermissionScope, "https://aistudio.google.com/*");
    assert.equal(comp.activeTabSufficientForAutonomousRun, false);
    assert.equal(comp.nativeMessagingStdioIsolated, true);
    assert.equal(comp.developerApiBillingSeparate, true);
    assert.equal(comp.cloudCreditGuaranteesZeroCashSpend, false);
  });

  it("explicitly rejects loopback test bridge, manual handoff, and Developer API attempts to unlock production gate", () => {
    const allPassedClaims = Object.fromEntries(
      AI_STUDIO_MINIMAL_CHECK_ORDER.map((id) => [
        id,
        { liveStatus: "passed" as const, reason: "伪造声明" },
      ]),
    );

    const loopbackAttempt = evaluateAiStudioFeasibility({
      evidenceSource: "loopback_test_bridge",
      bridgeKind: "local_mock_chromium",
      liveOnlinePlaygroundVerified: false,
      termsCleared: true,
      storeDistributionVerified: true,
      fixedExtensionIdVerified: true,
      userInstallConfirmed: true,
      liveChecks: allPassedClaims,
    });
    assert.equal(loopbackAttempt.overallVerdict, "blocked");
    assert.equal(loopbackAttempt.liveMemberExecutionUnlocked, false);
    assert.equal(loopbackAttempt.qualifyingEvidenceSource, "none");
    assert.ok(loopbackAttempt.rejectedSubstituteSignals.some((s) => s.includes("回环测试桥")));
    assert.ok(loopbackAttempt.minimalChecks.every((c) => c.liveStatus === "NOT_RUN"));
    assert.equal(canUnlockR20ProductionGate(loopbackAttempt).unlocked, false);

    const manualAttempt = evaluateAiStudioFeasibility({
      evidenceSource: "manual_web_handoff",
      manualHandoffAvailable: true,
      termsCleared: true,
      storeDistributionVerified: true,
      fixedExtensionIdVerified: true,
      userInstallConfirmed: true,
      liveChecks: allPassedClaims,
    });
    assert.equal(manualAttempt.overallVerdict, "blocked");
    assert.equal(manualAttempt.liveMemberExecutionUnlocked, false);
    assert.ok(manualAttempt.rejectedSubstituteSignals.some((s) => s.includes("manual_web_handoff")));
    assert.equal(canUnlockR20ProductionGate(manualAttempt).unlocked, false);

    const devApiAttempt = evaluateAiStudioFeasibility({
      evidenceSource: "developer_api",
      suggestedApiKeyPresent: true,
      termsCleared: true,
      storeDistributionVerified: true,
      fixedExtensionIdVerified: true,
      userInstallConfirmed: true,
      liveChecks: allPassedClaims,
    });
    assert.equal(devApiAttempt.overallVerdict, "blocked");
    assert.equal(devApiAttempt.liveMemberExecutionUnlocked, false);
    assert.ok(devApiAttempt.rejectedSubstituteSignals.some((s) => s.includes("developer_api")));
    assert.equal(canUnlockR20ProductionGate(devApiAttempt).unlocked, false);
  });

  it("keeps gate blocked if even one requirement is missing, and attaches cleanly to AiStudioAdapter overview & diagnostics", () => {
    const adapter = new AiStudioAdapter();
    try {
      const overview = adapter.getOverviewDetail(null);
      assert.ok(overview.feasibility);
      assert.equal(overview.feasibility.overallVerdict, "blocked");
      assert.equal(overview.feasibility.liveMemberExecutionUnlocked, false);
      assert.equal(overview.feasibility.minimalChecks.length, 7);

      const diagnostics = adapter.exportDiagnostics(null);
      assert.ok(diagnostics.feasibility);
      assert.equal(diagnostics.feasibility.overallVerdict, "blocked");
      assert.deepEqual(detectSensitivePatterns(JSON.stringify(diagnostics)), []);
    } finally {
      adapter.close();
    }

    // Even with live_member_session_verified and 6/7 checks passed, missing account_switch stays blocked
    const partialLive = evaluateAiStudioFeasibility({
      evidenceSource: "live_member_session_verified",
      bridgeKind: "host_browser_adapter",
      liveOnlinePlaygroundVerified: true,
      externalRealCallsVerified: 1,
      termsCleared: true,
      storeDistributionVerified: true,
      fixedExtensionIdVerified: true,
      userInstallConfirmed: true,
      liveChecks: {
        identity: { liveStatus: "passed" },
        billing_detection: { liveStatus: "passed" },
        submit: { liveStatus: "passed" },
        current_turn_readback: { liveStatus: "passed" },
        stop: { liveStatus: "passed" },
        reopen: { liveStatus: "passed" },
        account_switch: { liveStatus: "NOT_RUN" },
      },
    });
    assert.equal(partialLive.overallVerdict, "blocked");
    assert.equal(partialLive.liveMemberExecutionUnlocked, false);
    assert.equal(canUnlockR20ProductionGate(partialLive).unlocked, false);
  });
});
