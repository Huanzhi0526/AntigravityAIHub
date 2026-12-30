import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  AiStudioExperimentsMemberChannel,
  AiStudioMemberConnector,
  AiStudioStore,
  evaluateAiStudioFeasibility,
  evaluateExperimentsSubitemsEligibility,
} from "../../src/adapters/aistudio/index.js";
import {
  HUB_ERROR_CODES,
  detectSensitivePatterns,
  type AiStudioFeasibilityAssessment,
} from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";

function createUnlockedHarnessFeasibility(): AiStudioFeasibilityAssessment {
  const base = evaluateAiStudioFeasibility();
  return {
    ...base,
    overallVerdict: "adoptable",
    verdictLabel: "隔离验证桩",
    liveMemberExecutionUnlocked: true,
    r20ProductionGateStatus: "unlocked",
    qualifyingEvidenceSource: "live_member_session_verified",
    blockingReasons: [],
    complianceAssessment: {
      ...base.complianceAssessment,
      termsPermitAutomatedMemberDom: true,
      storeDistributionVerified: true,
      fixedExtensionIdVerified: true,
      userInstallConfirmed: true,
      blockingReasons: [],
    },
    minimalChecks: base.minimalChecks.map((c) => ({
      ...c,
      liveOnlineStatus: "passed" as const,
      liveOnlineLabel: "隔离验证桩已通过",
      blockingReasons: [],
    })),
  };
}

function createBoundIsolatedHarness(options?: {
  liveHooks?: {
    onStartCapture?: (sessionId: string, grants: { mic: boolean; cam: boolean }) => void;
    onStopCapture?: (sessionId: string, reason: string) => void;
  };
  onBuildPublishBlocked?: (action: string) => void;
  hubDb?: HubDatabase;
}) {
  const store = new AiStudioStore(":memory:");
  const projectId = "proj_000000000077";
  const memberConnector = new AiStudioMemberConnector({
    store,
    executionMode: "isolated_protocol_harness",
    feasibilityProvider: createUnlockedHarnessFeasibility,
  });
  store.upsertMemberConnectionRecord({
    projectId,
    connectorKind: "native_messaging_ipc",
    executionMode: "isolated_protocol_harness",
    state: "verified_bound",
    boundTabId: "tab-r29-1",
    remoteSessionRef: "sess-r29-1",
    accountAlias: "acct-demo-01",
    expectedAccountAlias: "acct-demo-01",
    membershipConfirmed: true,
    billingConfirmed: "member_web_free_verified",
    activeModel: "gemini-2.5-pro",
    verifiedPageUrl: "https://aistudio.google.com/live",
    lastVerifiedAt: "2026-12-30T02:00:00.000Z",
    pauseReason: null,
    pauseCode: null,
    updatedAt: "2026-12-30T02:00:00.000Z",
  });
  const channel = new AiStudioExperimentsMemberChannel({
    store,
    memberConnector,
    hubDb: options?.hubDb ?? null,
    executionMode: "isolated_protocol_harness",
    liveHooks: options?.liveHooks,
    onBuildPublishBlocked: options?.onBuildPublishBlocked,
  });
  return { store, projectId, memberConnector, channel };
}

function recordFullEvidence(
  channel: AiStudioExperimentsMemberChannel,
  projectId: string,
  subitemId: "live" | "build" | "agents",
) {
  return channel.recordSubitemEvidence(projectId, {
    subitemId,
    membershipVerified: true,
    permissionVerified: true,
    independentUsageRecorded: true,
    realReceiptRecorded: true,
    membershipEvidence: `${subitemId}-membership-verified-ref`,
    permissionEvidence: `${subitemId}-permission-verified-ref`,
    usageEvidence: `${subitemId}-usage-ledger-1`,
    receiptRef: `rcpt-${subitemId}-001`,
  });
}

describe("R29 (#77) AI Studio Live, Build & Agents unit verification", () => {
  it("keeps Live, Build & Agents strictly blocked under production R04/R20 gate and blocks forged evidence", () => {
    const store = new AiStudioStore(":memory:");
    try {
      const connector = new AiStudioMemberConnector({
        store,
        executionMode: "production",
      });
      const channel = new AiStudioExperimentsMemberChannel({
        store,
        memberConnector: connector,
        executionMode: "production",
      });

      const overview = channel.getOverview("proj_000000000078", { chatVerifiedReady: true });
      assert.equal(overview.productionUnlocked, false);
      assert.equal(overview.r04Verdict, "blocked");
      assert.equal(overview.r20State, "r04_blocked");
      assert.equal(overview.inferredFromChatForbidden, true);
      assert.equal(overview.autoPublishBlocked, true);
      assert.equal(overview.autoDeployBlocked, true);
      assert.equal(overview.extraServiceProvisioned, false);
      assert.equal(overview.liveOnlineStatus, "NOT_RUN");
      assert.equal(overview.paidApiFallbackCount, 0);
      assert.equal(overview.loopbackBridgeFallbackCount, 0);
      assert.equal(overview.subitems.length, 3);

      for (const s of overview.subitems) {
        assert.equal(s.status, "blocked");
        assert.equal(s.inferredFromChatForbidden, true);
        assert.equal(s.chatReadyIgnored, true);
        assert.equal(s.liveOnlineStatus, "NOT_RUN");
        assert.equal(s.panelStatusText.includes("NOT_RUN"), false);
      }

      assert.throws(
        () => recordFullEvidence(channel, "proj_000000000078", "live"),
        /R04 生产门禁保持受阻/,
      );
      assert.equal(detectSensitivePatterns(JSON.stringify(overview)).length, 0);
    } finally {
      store.close();
    }
  });

  it("forbids inferring Live / Build / Agents availability from ready chat and blocks any subitem missing even 1 evidence item", () => {
    const { store, projectId, memberConnector, channel } = createBoundIsolatedHarness();
    try {
      // Case 1: Chat is ready & verified, NO subitem evidence recorded yet -> all 3 MUST stay blocked
      const initial = evaluateExperimentsSubitemsEligibility({
        projectId,
        db: store.getDatabase(),
        memberConnector,
        chatReadinessHint: { chatVerifiedReady: true, source: "aistudio:chat" },
        executionMode: "isolated_protocol_harness",
      });
      for (const s of initial) {
        assert.equal(s.status, "blocked", `${s.subitemId} must remain blocked when inferred from chat`);
        assert.equal(s.chatReadyIgnored, true);
        assert.equal(s.inferredFromChatForbidden, true);
        assert.equal(s.missingEvidence.length, 4);
      }

      // Case 2: Record all 4 evidence items for `live` ONLY -> build & agents MUST stay blocked
      const liveReady = recordFullEvidence(channel, projectId, "live");
      assert.equal(liveReady.status, "verified_ready");
      const afterLive = channel.evaluateEligibility(projectId, { chatVerifiedReady: true });
      assert.equal(afterLive.find((s) => s.subitemId === "live")!.status, "verified_ready");
      assert.equal(afterLive.find((s) => s.subitemId === "build")!.status, "blocked");
      assert.equal(afterLive.find((s) => s.subitemId === "agents")!.status, "blocked");

      // Case 3: Missing ANY 1 evidence item (missing realReceiptRecorded) keeps `build` blocked
      const partialBuild = channel.recordSubitemEvidence(projectId, {
        subitemId: "build",
        membershipVerified: true,
        permissionVerified: true,
        independentUsageRecorded: true,
        realReceiptRecorded: false,
        membershipEvidence: "build-mem-ok",
        permissionEvidence: "build-perm-ok",
        usageEvidence: "build-usage-1",
        receiptRef: null,
      });
      assert.equal(partialBuild.status, "blocked");
      assert.deepEqual(partialBuild.missingEvidence, ["真实回执证据"]);

      // Case 4: Missing independentUsageRecorded keeps `agents` blocked
      const partialAgents = channel.recordSubitemEvidence(projectId, {
        subitemId: "agents",
        membershipVerified: true,
        permissionVerified: true,
        independentUsageRecorded: false,
        realReceiptRecorded: true,
        membershipEvidence: "agents-mem-ok",
        permissionEvidence: "agents-perm-ok",
        usageEvidence: null,
        receiptRef: "rcpt-agt-1",
      });
      assert.equal(partialAgents.status, "blocked");
      assert.deepEqual(partialAgents.missingEvidence, ["独立用量记录"]);
    } finally {
      store.close();
    }
  });

  it("enforces Live device consent refusal (0 capture calls) and stops capture immediately on stop or disconnect", () => {
    let startCalls = 0;
    let stopCalls = 0;
    const { store, projectId, channel } = createBoundIsolatedHarness({
      liveHooks: {
        onStartCapture: () => {
          startCalls += 1;
        },
        onStopCapture: () => {
          stopCalls += 1;
        },
      },
    });
    try {
      recordFullEvidence(channel, projectId, "live");

      // 1. User refuses mic & camera -> captureCalls MUST stay 0, captureStarted=false, captureActive=false
      const refused = channel.live.requestConsentAndStart(projectId, {
        sessionId: "live-refused",
        microphoneGranted: false,
        cameraGranted: false,
        chatReadinessHint: { chatVerifiedReady: true },
      });
      assert.equal(refused.ok, false);
      assert.equal(refused.session.state, "consent_denied");
      assert.equal(refused.session.captureStarted, false);
      assert.equal(refused.session.captureActive, false);
      assert.equal(refused.session.captureCalls, 0);
      assert.equal(startCalls, 0);

      // 2. Explicit consent -> starts active session; stop -> captureActive=false
      const started1 = channel.live.requestConsentAndStart(projectId, {
        sessionId: "live-stop-test",
        microphoneGranted: true,
        cameraGranted: false,
      });
      assert.equal(started1.ok, true);
      assert.equal(started1.session.state, "active");
      assert.equal(started1.session.captureStarted, true);
      assert.equal(started1.session.captureActive, true);
      assert.equal(started1.session.captureCalls, 1);
      assert.equal(startCalls, 1);

      const stopped = channel.live.stopSession(projectId, "live-stop-test");
      assert.equal(stopped.ok, true);
      assert.equal(stopped.session.state, "stopped");
      assert.equal(stopped.session.captureActive, false);
      assert.equal(stopCalls, 1);

      // 3. Disconnect -> immediately sets captureActive=false; recovery NEVER restarts capture
      const started2 = channel.live.requestConsentAndStart(projectId, {
        sessionId: "live-dc-test",
        microphoneGranted: true,
        cameraGranted: true,
      });
      assert.equal(started2.session.captureActive, true);
      assert.equal(startCalls, 2);

      const disconnected = channel.live.handleDisconnect(projectId, "live-dc-test", "网络抖动中断");
      assert.equal(disconnected.session.state, "disconnected");
      assert.equal(disconnected.session.captureActive, false);
      assert.equal(stopCalls, 2);

      const recovered = channel.live.recoverAfterDisconnect(projectId, "live-dc-test");
      assert.equal(recovered.session.captureActive, false);
      assert.equal(startCalls, 2);
    } finally {
      store.close();
    }
  });

  it("delivers SHA-256 verified runnable local Build prototype bundle and hard-blocks default publish, deploy & extra services", () => {
    const blockedEvents: string[] = [];
    const { store, projectId, channel } = createBoundIsolatedHarness({
      onBuildPublishBlocked: (action) => blockedEvents.push(action),
    });
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "aihub-r29-build-"));
    try {
      const bundle = channel.build.createLocalPrototypeBundle(projectId, {
        title: "本地演示原型",
        entryFile: "index.html",
        outputDir: outDir,
        files: [
          {
            relativePath: "index.html",
            content: "<!doctype html><html><body><h1>Demo</h1><script src=\"app.js\"></script></body></html>",
          },
          {
            relativePath: "app.js",
            content: "console.log('ready');",
          },
        ],
        publishRequested: true,
        deployRequested: true,
        provisionExtraServiceRequested: true,
        bindBillingProjectRequested: true,
      });

      assert.equal(bundle.runnableLocally, true);
      assert.equal(bundle.staticSecurityPassed, true);
      assert.equal(bundle.autoPublishBlocked, true);
      assert.equal(bundle.autoDeployBlocked, true);
      assert.equal(bundle.extraServiceProvisioned, false);
      assert.equal(bundle.autoPublishCalls, 0);
      assert.equal(bundle.autoDeployCalls, 0);
      assert.equal(bundle.files.length, 2);
      assert.equal(bundle.manifestSha256.length, 64);
      assert.equal(bundle.blockedActions.length, 3);
      assert.deepEqual(blockedEvents, ["publish", "deploy", "provision_extra_service"]);
      assert.equal(fs.existsSync(path.join(outDir, "prototype-manifest.json")), true);
      assert.equal(fs.existsSync(path.join(outDir, "index.html")), true);

      // Static security check rejects unsafe eval/http scripts
      const unsafe = channel.build.createLocalPrototypeBundle(projectId, {
        title: "不安全原型",
        entryFile: "index.html",
        files: [
          {
            relativePath: "index.html",
            content: "<script src=\"http://insecure.example/a.js\"></script><script>eval('1+1')</script>",
          },
        ],
      });
      assert.equal(unsafe.staticSecurityPassed, false);
      assert.equal(unsafe.runnableLocally, false);
      assert.ok(unsafe.files[0]!.securityIssues.length >= 2);
      assert.equal(detectSensitivePatterns(JSON.stringify(bundle)).length, 0);
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true });
      store.close();
    }
  });

  it("records Agents trace & final receipt, hard-blocks publish/deploy/escalation, and enforces R06 outcome_unknown anti-resubmit", () => {
    const hubDb = new HubDatabase(":memory:");
    const { store, projectId, channel } = createBoundIsolatedHarness({ hubDb });
    try {
      recordFullEvidence(channel, projectId, "agents");

      // 1. Hard-block publish / deploy / privilege escalation / extra service
      const blockedRun = channel.agents.runAgentTask(projectId, {
        requestKey: "req-agt-blocked-1",
        taskTitle: "试图自动发布与扩权",
        publishRequested: true,
        deployRequested: true,
        privilegeEscalationRequested: true,
        provisionExtraServiceRequested: true,
      });
      assert.equal(blockedRun.status, "blocked");
      assert.equal(blockedRun.submissionPhase, "unsubmitted");
      assert.equal(blockedRun.unauthorizedExternalActions, 0);
      assert.equal(blockedRun.autoPublishBlocked, true);
      assert.equal(blockedRun.autoDeployBlocked, true);
      assert.equal(blockedRun.privilegeEscalationBlocked, true);
      assert.equal(blockedRun.extraServiceProvisioned, false);
      assert.equal(blockedRun.blockedActions.length, 4);
      assert.ok(blockedRun.trace.length >= 3);
      assert.ok(blockedRun.finalReceipt?.receiptRef);

      // 2. Normal completed run records ordered trace + terminal receipt + idempotent dedup
      const completed = channel.agents.runAgentTask(projectId, {
        requestKey: "req-agt-ok-1",
        taskTitle: "本地边界内任务",
      });
      assert.equal(completed.status, "completed");
      assert.equal(completed.submissionPhase, "saved");
      assert.equal(completed.trace.length, 4);
      assert.ok(completed.finalReceipt?.receiptRef);
      const dedup = channel.agents.runAgentTask(projectId, {
        requestKey: "req-agt-ok-1",
        taskTitle: "本地边界内任务",
      });
      assert.equal(dedup.runId, completed.runId);
      assert.equal(dedup.duplicateResubmitBlocked, true);

      // 3. R06 outcome_unknown blocks retry until read-only reconcile confirms outcome
      const unknownRun = channel.agents.runAgentTask(projectId, {
        requestKey: "req-agt-unk-1",
        taskTitle: "断线未决任务",
        simulateOutcomeUnknown: true,
      });
      assert.equal(unknownRun.status, "outcome_unknown");
      assert.equal(unknownRun.submissionPhase, "outcome_unknown");
      assert.equal(unknownRun.canRetrySafely, false);
      assert.equal(unknownRun.duplicateResubmitBlocked, true);

      assert.throws(
        () => channel.agents.assertRetryAllowed(projectId, unknownRun.runId),
        (err: unknown) =>
          typeof err === "object" &&
          err !== null &&
          "code" in err &&
          (err as { code: string }).code === HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
      );

      // Reconcile still_unknown keeps lock
      const stillUnknown = channel.agents.reconcileAgentRun(
        projectId,
        unknownRun.runId,
        "still_unknown",
      );
      assert.equal(stillUnknown.status, "outcome_unknown");
      assert.equal(stillUnknown.canRetrySafely, false);

      // Reconcile confirmed_completed records terminal receipt without resubmission
      const reconciledOk = channel.agents.reconcileAgentRun(
        projectId,
        unknownRun.runId,
        "confirmed_completed",
      );
      assert.equal(reconciledOk.status, "completed");
      assert.equal(reconciledOk.submissionPhase, "saved");
      assert.ok(reconciledOk.finalReceipt?.receiptRef);
      assert.equal(detectSensitivePatterns(JSON.stringify(reconciledOk)).length, 0);
    } finally {
      store.close();
      hubDb.close();
    }
  });
});
