import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  ColabDailyRuntimeManager,
  ColabRuntimeLedger,
  ColabStandaloneRuntimeDriver,
  ColabStartEligibilityEvaluator,
  ColabSupervisedVerifyService,
  assertNoStopAllFlag,
  computeColabCliPathFingerprint,
  recordControlledVerificationEvidenceForTest,
  type ColabCliExecResult,
  type ColabCliRunner,
} from "../../src/adapters/colab/index.js";
import { PolicyEngine } from "../../src/policy/index.js";
import { HUB_ERROR_CODES } from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";

function createFakeColabRunner(options: {
  executablePath: string;
  version?: string;
  accountAlias?: string;
  existingExternalSessions?: string[];
  onNew?: (args: readonly string[]) => ColabCliExecResult;
  onStop?: (sessionName: string) => ColabCliExecResult;
}) {
  const newCalls: string[][] = [];
  const stopCalls: string[] = [];
  const activeSessions = new Map<string, { hardware: string; endpoint: string }>();
  for (const ext of options.existingExternalSessions ?? []) {
    activeSessions.set(ext, { hardware: "T4", endpoint: `m-s-ext-${ext}` });
  }
  let currentVersion = options.version ?? "0.8.1";
  let versionMode: "ok" | "timeout" | "unparseable" = "ok";
  let currentAccount = options.accountAlias ?? "acct#a1b2";
  let currentPath = options.executablePath;
  let usageCu = 25.0;

  const runner: ColabCliRunner = {
    async locate() {
      return {
        found: true,
        executablePath: currentPath,
        source: "injected",
        locationLabel: "隔离测试假 CLI",
      };
    },
    async exec(_execPath, args) {
      assertNoStopAllFlag(args);
      const cmd = args[0];
      const base = { args: [...args], durationMs: 1 };
      if (cmd === "version") {
        if (versionMode === "timeout") {
          return { ...base, exitCode: null, stdout: "", stderr: "version probe timed out", timedOut: true };
        }
        if (versionMode === "unparseable") {
          return { ...base, exitCode: 0, stdout: "colab output unreadable\n", stderr: "", timedOut: false };
        }
        return { ...base, exitCode: 0, stdout: `google-colab-cli ${currentVersion}\n`, stderr: "", timedOut: false };
      }
      if (cmd === "whoami") {
        return { ...base, exitCode: 0, stdout: `Account: ${currentAccount}\n`, stderr: "", timedOut: false };
      }
      if (cmd === "usage") {
        const burnRate = activeSessions.size > 0 ? 1.5 : 0.0;
        return {
          ...base,
          exitCode: 0,
          stdout: `Current balance: ${usageCu.toFixed(2)} CU\nUsage rate: ${burnRate.toFixed(2)} CU/h\nActive assignments: ${activeSessions.size}\n`,
          stderr: "",
          timedOut: false,
        };
      }
      if (cmd === "sessions") {
        if (activeSessions.size === 0) {
          return { ...base, exitCode: 0, stdout: "No active sessions.\n", stderr: "", timedOut: false };
        }
        const entries = Array.from(activeSessions.entries()).map(([name, info]) => ({
          name,
          endpoint: info.endpoint,
          hardware: info.hardware,
          shape: "Standard",
        }));
        return { ...base, exitCode: 0, stdout: `${JSON.stringify(entries)}\n`, stderr: "", timedOut: false };
      }
      if (cmd === "new") {
        newCalls.push([...args]);
        if (options.onNew) {
          return options.onNew(args);
        }
        const sIdx = args.indexOf("-s");
        const name = sIdx >= 0 ? args[sIdx + 1]! : `aihub-fake-${newCalls.length}`;
        const hw = args.includes("--gpu") ? args[args.indexOf("--gpu") + 1] ?? "T4" : "CPU";
        const endpoint = `m-s-hub-${newCalls.length}`;
        activeSessions.set(name, { hardware: hw, endpoint });
        return { ...base, exitCode: 0, stdout: `Created session ${name} (${endpoint})\n`, stderr: "", timedOut: false };
      }
      if (cmd === "stop") {
        const sIdx = args.indexOf("-s");
        const name = sIdx >= 0 ? args[sIdx + 1]! : "";
        stopCalls.push(name);
        if (options.onStop) {
          return options.onStop(name);
        }
        activeSessions.delete(name);
        return { ...base, exitCode: 0, stdout: `Stopped ${name}\n`, stderr: "", timedOut: false };
      }
      return { ...base, exitCode: 0, stdout: "", stderr: "", timedOut: false };
    },
  };

  return {
    runner,
    newCalls,
    stopCalls,
    activeSessions,
    setVersion: (v: string) => { currentVersion = v; versionMode = "ok"; },
    setVersionMode: (m: "ok" | "timeout" | "unparseable") => { versionMode = m; },
    setAccount: (a: string) => { currentAccount = a; },
    setPath: (p: string) => { currentPath = p; },
    setUsageCu: (cu: number) => { usageCu = cu; },
  };
}

function makeStandaloneCtx(projectId: string, accountAlias: string, policyVersion: number) {
  return {
    projectId,
    jobId: "job_stage02_std",
    stepId: "step_launch",
    attemptId: "att_stage02_1",
    attemptNo: 1,
    idempotencyToken: "idem_stage02_std_1",
    policyVersion,
    outputDir: "AIHub/outputs",
    step: {
      stepId: "step_launch",
      title: "独立开机验证",
      platform: "colab" as const,
      action: "colab:provision_runtime" as const,
      hardware: "t4" as const,
      highMem: false,
      maxDurationMinutes: 15,
      cuRateUpperBound: 1.96,
      reclaimMarginMinutes: 2,
    },
    reservedCosts: [
      {
        platform: "colab" as const,
        unitKey: "cu",
        minorUnits: 50,
        scale: 100,
        unitLabel: "CU",
        displayValue: "0.50 CU",
      },
    ],
    liveQuote: {
      known: true,
      colabCuPerHourMinor: 196,
      platformVerifiedAvailableMinor: 2500,
      note: "test quote",
    },
    accountAlias,
    signal: new AbortController().signal,
  };
}

describe("Issue #81 Stage 02: Unified Colab runtime start eligibility (6-case matrix)", () => {
  it("enforces identical eligibility across standalone (V10) and daily (R09) against one ledger and fake CLI", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-stage02-matrix-"));
    const fakeBin = path.join(tmpDir, "fake-colab-081.mjs");
    fs.writeFileSync(fakeBin, "// fake colab marker\n", "utf-8");

    const db = new HubDatabase(path.join(tmpDir, "hub.sqlite"));
    const proj = db.ensureGlobalToolboxProject();
    const projectId = proj.projectId;
    const ledger = new ColabRuntimeLedger(db);
    const fake = createFakeColabRunner({
      executablePath: fakeBin,
      version: "0.8.1",
      accountAlias: "acct#a1b2",
      existingExternalSessions: ["user-external-nb"],
    });

    const policyEngine = new PolicyEngine({ db });
    // Approve policy with legacy windowsExecutionVerified=true ONLY (no R08 evidence!)
    const prop1 = policyEngine.handlePolicyRequest(
      {
        action: "propose",
        projectId,
        reason: "seed policy",
        changes: {
          accountAlias: "acct#a1b2",
          allowedPlatforms: ["colab"],
          allowedActions: ["colab:inspect", "colab:provision_runtime", "colab:run_script"],
          colab: {
            allowedHardware: ["cpu", "t4"],
            windowsExecutionVerified: true,
            cu: { accountCycleLimit: 50, projectLimit: 50, taskLimit: 10, safetyMargin: 0 },
            durationMinutes: { accountCycleLimit: 300, projectLimit: 300, taskLimit: 60, safetyMargin: 0 },
            maxConcurrentRuntimes: 2,
            minReclaimMarginMinutes: 2,
          },
        },
      },
      "panel",
    );
    const confirmed1 = policyEngine.confirmPolicyProposal({
      projectId,
      proposalId: prop1.proposal!.proposalId,
      decision: "approve",
      basePolicyVersion: prop1.policy.policyVersion,
      challengeToken: prop1.proposal!.challengeToken,
    });

    const realModeEvaluator = new ColabStartEligibilityEvaluator({
      db,
      policyEngine,
      runner: fake.runner,
      allowControlledTestEvidence: false,
    });
    const isolatedModeEvaluator = new ColabStartEligibilityEvaluator({
      db,
      policyEngine,
      runner: fake.runner,
      allowControlledTestEvidence: true,
    });
    const verifySvc = new ColabSupervisedVerifyService({
      db,
      runner: fake.runner,
      runtimeLedger: ledger,
      targetPlatform: "win32",
      verificationMode: "controlled_fake_cli",
    });
    const dailyReal = new ColabDailyRuntimeManager({
      db,
      runner: fake.runner,
      supervisedVerifyService: verifySvc,
      policyEngine,
      eligibilityEvaluator: realModeEvaluator,
      runtimeLedger: ledger,
    });
    const standaloneReal = new ColabStandaloneRuntimeDriver({
      db,
      policyEngine,
      runtimeLedger: ledger,
      eligibilityEvaluator: realModeEvaluator,
      runner: fake.runner,
      targetPlatform: "win32",
    });
    const dailyIso = new ColabDailyRuntimeManager({
      db,
      runner: fake.runner,
      supervisedVerifyService: verifySvc,
      policyEngine,
      eligibilityEvaluator: isolatedModeEvaluator,
      runtimeLedger: ledger,
    });
    const standaloneIso = new ColabStandaloneRuntimeDriver({
      db,
      policyEngine,
      runtimeLedger: ledger,
      eligibilityEvaluator: isolatedModeEvaluator,
      runner: fake.runner,
      targetPlatform: "win32",
    });

    try {
      // CASE 1: Only legacy windowsExecutionVerified=true flag -> BOTH create 0 times!
      const s1 = await standaloneReal.executeStep(makeStandaloneCtx(projectId, "acct#a1b2", confirmed1.policy.policyVersion));
      assert.equal(s1.outcome, "failed_before_submit");
      assert.equal(s1.code, HUB_ERROR_CODES.READ_ONLY_BLOCKED);
      const d1 = await dailyReal.launchDailyRuntime({
        projectId,
        hardware: "t4",
        memoryTier: "standard",
        durationMinutes: 15,
        accountAlias: "acct#a1b2",
        legacyWindowsBooleanFlag: true,
        callerRole: "panel",
      });
      assert.equal(d1.ok, false);
      assert.equal(d1.errorCode, HUB_ERROR_CODES.READ_ONLY_BLOCKED);
      assert.equal(fake.newCalls.length, 0, "Case 1 (legacy flag only) must create 0 VMs");

      // Seed controlled_fake_cli evidence (also with matching version & path fingerprint)
      recordControlledVerificationEvidenceForTest(db, {
        projectId,
        accountAlias: "acct#a1b2",
        executablePath: fakeBin,
        cliVersion: "0.8.1",
        hardware: "t4",
        verificationMode: "controlled_fake_cli",
      });

      // CASE 2: Only controlled_fake_cli test evidence under DEFAULT REAL-MODE evaluator -> BOTH create 0 times!
      const s2 = await standaloneReal.executeStep(makeStandaloneCtx(projectId, "acct#a1b2", confirmed1.policy.policyVersion));
      assert.equal(s2.outcome, "failed_before_submit");
      assert.equal(s2.code, HUB_ERROR_CODES.READ_ONLY_BLOCKED);
      const d2 = await dailyReal.launchDailyRuntime({
        projectId,
        hardware: "t4",
        memoryTier: "standard",
        durationMinutes: 15,
        accountAlias: "acct#a1b2",
        callerRole: "panel",
      });
      assert.equal(d2.ok, false);
      assert.equal(d2.errorCode, HUB_ERROR_CODES.READ_ONLY_BLOCKED);
      assert.equal(fake.newCalls.length, 0, "Case 2 (test evidence in real mode) must create 0 VMs");

      // CASE 3: Valid evidence in isolated mode, BUT CLI version drifted -> BOTH create 0 times!
      fake.setVersion("0.8.2");
      const s3 = await standaloneIso.executeStep(makeStandaloneCtx(projectId, "acct#a1b2", confirmed1.policy.policyVersion));
      assert.equal(s3.outcome, "failed_before_submit");
      assert.equal(s3.code, HUB_ERROR_CODES.READ_ONLY_BLOCKED);
      const d3 = await dailyIso.launchDailyRuntime({
        projectId,
        hardware: "t4",
        memoryTier: "standard",
        durationMinutes: 15,
        accountAlias: "acct#a1b2",
        callerRole: "panel",
      });
      assert.equal(d3.ok, false);
      assert.equal(d3.errorCode, HUB_ERROR_CODES.READ_ONLY_BLOCKED);
      assert.equal(fake.newCalls.length, 0, "Case 3 (env version drift) must create 0 VMs");
      fake.setVersion("0.8.1");

      // CASE 3b: Account switched -> BOTH create 0 times with ACCOUNT_MISMATCH!
      fake.setAccount("acct#dead");
      const s3b = await standaloneIso.executeStep(makeStandaloneCtx(projectId, "acct#dead", confirmed1.policy.policyVersion));
      assert.equal(s3b.outcome, "failed_before_submit");
      assert.equal(s3b.code, HUB_ERROR_CODES.ACCOUNT_MISMATCH);
      const d3b = await dailyIso.launchDailyRuntime({
        projectId,
        hardware: "t4",
        memoryTier: "standard",
        durationMinutes: 15,
        accountAlias: "acct#dead",
        callerRole: "panel",
      });
      assert.equal(d3b.ok, false);
      assert.equal(d3b.errorCode, HUB_ERROR_CODES.ACCOUNT_MISMATCH);
      assert.equal(fake.newCalls.length, 0, "Case 3b (account mismatch) must create 0 VMs");
      fake.setAccount("acct#a1b2");

      // CASE 4: Valid evidence BUT RELEASE_PENDING open in colab_owned_runtimes -> BOTH create 0 times!
      db.getConnection()
        .prepare(
          `INSERT INTO colab_owned_runtimes (
            runtime_id, project_id, job_id, step_id, attempt_id, session_name, endpoint,
            account_alias, hardware, phase, origin, status, created_at, updated_at, last_error
          ) VALUES ('rt_pend_1', ?, 'job_p', 'step_p', 'att_p', 'aihub-pend-1', 'm-s-pend', 'acct#a1b2', 't4', 'release_pending', 'hub_owned', 'release_pending', datetime('now'), datetime('now'), 'stop timeout')`,
        )
        .run(projectId);
      const s4 = await standaloneIso.executeStep(makeStandaloneCtx(projectId, "acct#a1b2", confirmed1.policy.policyVersion));
      assert.equal(s4.outcome, "failed_before_submit");
      assert.equal(s4.code, HUB_ERROR_CODES.RELEASE_PENDING);
      const d4 = await dailyIso.launchDailyRuntime({
        projectId,
        hardware: "t4",
        memoryTier: "standard",
        durationMinutes: 15,
        accountAlias: "acct#a1b2",
        callerRole: "panel",
      });
      assert.equal(d4.ok, false);
      assert.equal(d4.errorCode, HUB_ERROR_CODES.RELEASE_PENDING);
      assert.equal(fake.newCalls.length, 0, "Case 4 (RELEASE_PENDING) must create 0 VMs");

      // While RELEASE_PENDING is active, user can STILL reconcile/release their own instance!
      const eligPending = await isolatedModeEvaluator.evaluate({
        projectId,
        requiredAction: "colab:daily_runtime",
        liveAccountAlias: "acct#a1b2",
      });
      assert.equal(eligPending.canLaunchNormal, false);
      assert.equal(eligPending.canReconcileOrReleaseOwned, true);
      db.getConnection().prepare("DELETE FROM colab_owned_runtimes WHERE runtime_id = 'rt_pend_1'").run();

      // CASE 5: Valid evidence BUT policy revoked -> BOTH create 0 times!
      policyEngine.handlePolicyRequest(
        { action: "revoke", projectId, reason: "revoke test" },
        "panel",
      );
      const s5 = await standaloneIso.executeStep(makeStandaloneCtx(projectId, "acct#a1b2", confirmed1.policy.policyVersion));
      assert.equal(s5.outcome, "failed_before_submit");
      assert.equal(s5.code, HUB_ERROR_CODES.AUTH_REQUIRED);
      const d5 = await dailyIso.launchDailyRuntime({
        projectId,
        hardware: "t4",
        memoryTier: "standard",
        durationMinutes: 15,
        accountAlias: "acct#a1b2",
        callerRole: "panel",
      });
      assert.equal(d5.ok, false);
      assert.equal(d5.errorCode, HUB_ERROR_CODES.AUTH_REQUIRED);
      assert.equal(fake.newCalls.length, 0, "Case 5 (policy revoked) must create 0 VMs");

      // Re-approve policy WITH legacy windowsExecutionVerified=false (valid evidence stands on its own!)
      const prop2 = policyEngine.handlePolicyRequest(
        {
          action: "propose",
          projectId,
          reason: "re-approve without legacy flag",
          changes: {
            accountAlias: "acct#a1b2",
            allowedPlatforms: ["colab"],
            allowedActions: ["colab:inspect", "colab:provision_runtime", "colab:run_script"],
            colab: {
              allowedHardware: ["cpu", "t4"],
              windowsExecutionVerified: false,
              cu: { accountCycleLimit: 50, projectLimit: 50, taskLimit: 10, safetyMargin: 0 },
              durationMinutes: { accountCycleLimit: 300, projectLimit: 300, taskLimit: 60, safetyMargin: 0 },
              maxConcurrentRuntimes: 2,
              minReclaimMarginMinutes: 2,
            },
          },
        },
        "panel",
      );
      policyEngine.confirmPolicyProposal({
        projectId,
        proposalId: prop2.proposal!.proposalId,
        decision: "approve",
        basePolicyVersion: prop2.policy.policyVersion,
        challengeToken: prop2.proposal!.challengeToken,
      });

      // CASE 6: All conditions satisfied (even with legacy windowsExecutionVerified=false!) -> creates EXACTLY ONCE!
      const d6 = await dailyIso.launchDailyRuntime({
        projectId,
        hardware: "t4",
        memoryTier: "standard",
        durationMinutes: 15,
        accountAlias: "acct#a1b2",
        legacyWindowsBooleanFlag: false,
        callerRole: "panel",
        requestKey: "stage02_case6_once",
      });
      assert.equal(d6.ok, true, d6.message);
      assert.equal(fake.newCalls.length, 1, "Case 6 must create EXACTLY 1 VM");
      assert.ok(fake.activeSessions.has("user-external-nb"), "External session must remain untouched");

      // Re-invoking same requestKey deduplicates without creating a second VM
      const d6Dup = await dailyIso.launchDailyRuntime({
        projectId,
        hardware: "t4",
        memoryTier: "standard",
        durationMinutes: 15,
        accountAlias: "acct#a1b2",
        legacyWindowsBooleanFlag: false,
        callerRole: "panel",
        requestKey: "stage02_case6_once",
      });
      assert.equal(fake.newCalls.length, 1, "Duplicate requestKey must NEVER issue a second colab new");
      assert.equal(d6Dup.duplicateNewPrevented, true);

      // Clean release protects external session
      const rel = await dailyIso.requestEarlyOrDueRelease({
        projectId,
        runtimeId: d6.runtime!.runtimeId,
        trigger: "early",
        callerRole: "panel",
        acknowledgeUnsavedFiles: true,
      });
      assert.equal(rel.ok, true);
      assert.ok(fake.activeSessions.has("user-external-nb"), "External session must NEVER be stopped");
      assert.equal(fake.stopCalls.includes("user-external-nb"), false);
      assert.ok(computeColabCliPathFingerprint(fakeBin).length === 12);
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("Issue #81 Codex review 02: blocks launch on version timeout or unparseable output while keeping reconcile/release allowed", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-stage02-verfail-"));
    const fakeBin = path.join(tmpDir, "fake-colab-081.mjs");
    fs.writeFileSync(fakeBin, "// fake colab marker\n", "utf-8");

    const db = new HubDatabase(path.join(tmpDir, "hub.sqlite"));
    const projectId = db.ensureGlobalToolboxProject().projectId;
    const ledger = new ColabRuntimeLedger(db);
    const fake = createFakeColabRunner({
      executablePath: fakeBin,
      version: "0.8.1",
      accountAlias: "acct#a1b2",
      existingExternalSessions: ["user-external-nb"],
    });
    const policyEngine = new PolicyEngine({ db });
    const prop = policyEngine.handlePolicyRequest(
      {
        action: "propose",
        projectId,
        reason: "seed policy for version fail test",
        changes: {
          accountAlias: "acct#a1b2",
          allowedPlatforms: ["colab"],
          allowedActions: ["colab:inspect", "colab:provision_runtime", "colab:run_script"],
          colab: {
            allowedHardware: ["cpu", "t4"],
            windowsExecutionVerified: false,
            cu: { accountCycleLimit: 50, projectLimit: 50, taskLimit: 10, safetyMargin: 0 },
            durationMinutes: { accountCycleLimit: 300, projectLimit: 300, taskLimit: 60, safetyMargin: 0 },
            maxConcurrentRuntimes: 2,
            minReclaimMarginMinutes: 2,
          },
        },
      },
      "panel",
    );
    const confirmed = policyEngine.confirmPolicyProposal({
      projectId,
      proposalId: prop.proposal!.proposalId,
      decision: "approve",
      basePolicyVersion: prop.policy.policyVersion,
      challengeToken: prop.proposal!.challengeToken,
    });

    const evalIso = new ColabStartEligibilityEvaluator({
      db,
      policyEngine,
      runner: fake.runner,
      allowControlledTestEvidence: true,
    });
    const verifySvc = new ColabSupervisedVerifyService({
      db,
      runner: fake.runner,
      runtimeLedger: ledger,
      targetPlatform: "win32",
      verificationMode: "controlled_fake_cli",
    });
    const standaloneIso = new ColabStandaloneRuntimeDriver({
      db,
      policyEngine,
      runtimeLedger: ledger,
      eligibilityEvaluator: evalIso,
      runner: fake.runner,
      targetPlatform: "win32",
    });
    const dailyIso = new ColabDailyRuntimeManager({
      db,
      runner: fake.runner,
      supervisedVerifyService: verifySvc,
      policyEngine,
      eligibilityEvaluator: evalIso,
      runtimeLedger: ledger,
    });

    recordControlledVerificationEvidenceForTest(db, {
      projectId,
      accountAlias: "acct#a1b2",
      executablePath: fakeBin,
      cliVersion: "0.8.1",
      hardware: "t4",
      verificationMode: "controlled_fake_cli",
    });

    try {
      for (const mode of ["timeout", "unparseable"] as const) {
        fake.setVersionMode(mode);

        const elig = await evalIso.evaluate({
          projectId,
          requiredAction: "colab:provision_runtime",
          requestedHardware: "t4",
          liveAccountAlias: "acct#a1b2",
        });
        assert.equal(elig.canLaunchNormal, false, `mode=${mode}: job creation eligibility must be blocked`);
        assert.equal(elig.canReconcileOrReleaseOwned, true, `mode=${mode}: reconcile/release must remain allowed`);
        assert.equal(elig.verificationEvidence.applicability, "env_drifted");
        assert.match(elig.verificationEvidence.reason, /无法核实当前 Colab CLI 版本/);

        const s = await standaloneIso.executeStep(
          makeStandaloneCtx(projectId, "acct#a1b2", confirmed.policy.policyVersion),
        );
        assert.equal(s.outcome, "failed_before_submit", `mode=${mode}: standalone must fail before submit`);
        assert.equal(s.code, HUB_ERROR_CODES.READ_ONLY_BLOCKED);

        const d = await dailyIso.launchDailyRuntime({
          projectId,
          hardware: "t4",
          memoryTier: "standard",
          durationMinutes: 15,
          accountAlias: "acct#a1b2",
          callerRole: "panel",
          requestKey: `verfail-${mode}`,
        });
        assert.equal(d.ok, false, `mode=${mode}: daily launch must be blocked`);
        assert.equal(d.errorCode, HUB_ERROR_CODES.READ_ONLY_BLOCKED);
        assert.equal(fake.newCalls.length, 0, `mode=${mode}: must create 0 VMs`);
      }

      // Restore version probe -> release of owned session still works without mutating external session
      fake.setVersionMode("ok");
      const okLaunch = await dailyIso.launchDailyRuntime({
        projectId,
        hardware: "t4",
        memoryTier: "standard",
        durationMinutes: 15,
        accountAlias: "acct#a1b2",
        callerRole: "panel",
        requestKey: "verfail-restored",
      });
      assert.equal(okLaunch.ok, true);
      assert.equal(fake.newCalls.length, 1);

      fake.setVersionMode("timeout");
      const rel = await dailyIso.requestEarlyOrDueRelease({
        projectId,
        runtimeId: okLaunch.runtime!.runtimeId,
        trigger: "early",
        callerRole: "panel",
        acknowledgeUnsavedFiles: true,
      });
      assert.equal(rel.ok, true, "Owned-resource release must stay allowed even when version probe times out");
      assert.ok(fake.activeSessions.has("user-external-nb"));
      assert.equal(fake.stopCalls.includes("user-external-nb"), false);
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("Issue #81 Round-2 Finding C: blocks NULL cli_version historical evidence across standalone, daily, short-job, and long-job creation while keeping reconcile/release allowed", async () => {
    const { ColabShortJobDriver, ColabLongJobDriver } = await import("../../src/adapters/colab/index.js");
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r2-colab-nullver-"));
    const fakeBin = path.join(tmpDir, "fake-colab-081.mjs");
    fs.writeFileSync(fakeBin, "// fake colab marker\n", "utf-8");

    const db = new HubDatabase(path.join(tmpDir, "hub.sqlite"));
    const projectId = db.ensureGlobalToolboxProject().projectId;
    const ledger = new ColabRuntimeLedger(db);
    const fake = createFakeColabRunner({
      executablePath: fakeBin,
      version: "0.8.1",
      accountAlias: "acct#a1b2",
      existingExternalSessions: ["user-external-nb"],
    });
    const policyEngine = new PolicyEngine({ db });
    const prop = policyEngine.handlePolicyRequest(
      {
        action: "propose",
        projectId,
        reason: "round2 null cli_version test",
        changes: {
          accountAlias: "acct#a1b2",
          allowedPlatforms: ["colab"],
          allowedActions: ["colab:inspect", "colab:provision_runtime", "colab:run_script"],
          colab: {
            allowedHardware: ["cpu", "t4"],
            windowsExecutionVerified: true,
            cu: { accountCycleLimit: 50, projectLimit: 50, taskLimit: 10 },
            durationMinutes: { accountCycleLimit: 300, projectLimit: 300, taskLimit: 60 },
            maxConcurrentRuntimes: 2,
            minReclaimMarginMinutes: 2,
          },
        },
      },
      "panel",
    );
    const confirmed = policyEngine.confirmPolicyProposal({
      projectId,
      proposalId: prop.proposal!.proposalId,
      decision: "approve",
      basePolicyVersion: prop.policy.policyVersion,
      challengeToken: prop.proposal!.challengeToken,
    });

    const evalIso = new ColabStartEligibilityEvaluator({
      db,
      policyEngine,
      runner: fake.runner,
      allowControlledTestEvidence: true,
    });
    const verifySvc = new ColabSupervisedVerifyService({
      db,
      runner: fake.runner,
      runtimeLedger: ledger,
      targetPlatform: "win32",
      verificationMode: "controlled_fake_cli",
    });
    const standaloneIso = new ColabStandaloneRuntimeDriver({
      db,
      policyEngine,
      runtimeLedger: ledger,
      eligibilityEvaluator: evalIso,
      runner: fake.runner,
      targetPlatform: "win32",
    });
    const dailyIso = new ColabDailyRuntimeManager({
      db,
      runner: fake.runner,
      supervisedVerifyService: verifySvc,
      policyEngine,
      eligibilityEvaluator: evalIso,
      runtimeLedger: ledger,
    });
    const shortIso = new ColabShortJobDriver({
      db,
      policyEngine,
      runtimeLedger: ledger,
      eligibilityEvaluator: evalIso,
      runner: fake.runner,
      targetPlatform: "win32",
    });
    const longIso = new ColabLongJobDriver({
      db,
      policyEngine,
      runtimeLedger: ledger,
      eligibilityEvaluator: evalIso,
      runner: fake.runner,
      targetPlatform: "win32",
    });

    // Seed valid-looking historical evidence row via test helper, then NULL out cli_version
    recordControlledVerificationEvidenceForTest(db, {
      projectId,
      accountAlias: "acct#a1b2",
      executablePath: fakeBin,
      cliVersion: "0.8.1",
      hardware: "t4",
      verificationMode: "controlled_fake_cli",
    });
    db.getConnection()
      .prepare("UPDATE colab_verification_evidence SET cli_version = NULL WHERE project_id = ?")
      .run(projectId);

    try {
      for (const mode of ["timeout", "ok"] as const) {
        fake.setVersionMode(mode);
        const ctx = makeStandaloneCtx(projectId, "acct#a1b2", confirmed.policy.policyVersion);

        const elig = await evalIso.evaluate({
          projectId,
          requiredAction: "colab:provision_runtime",
          requestedHardware: "t4",
          liveAccountAlias: "acct#a1b2",
        });
        assert.equal(elig.canLaunchNormal, false, `null+version=${mode}: must block launch`);
        assert.equal(elig.canReconcileOrReleaseOwned, true, `null+version=${mode}: must allow reconcile/release`);
        assert.equal(elig.blockingCode, HUB_ERROR_CODES.READ_ONLY_BLOCKED);
        assert.equal(elig.verificationEvidence.applicability, "env_drifted");

        const precheck = await dailyIso.buildDailyLaunchPrecheck({
          projectId,
          hardware: "t4",
          memoryTier: "standard",
          durationMinutes: 15,
          accountAlias: "acct#a1b2",
        });
        assert.equal(precheck.allowed, false, `null+version=${mode}: daily precheck must block`);
        assert.equal(precheck.evidenceReady, false, `null+version=${mode}: daily precheck evidenceReady must be false`);

        const s = await standaloneIso.executeStep(ctx);
        assert.equal(s.outcome, "failed_before_submit");
        assert.equal(s.code, HUB_ERROR_CODES.READ_ONLY_BLOCKED);

        const d = await dailyIso.launchDailyRuntime({
          projectId,
          hardware: "t4",
          memoryTier: "standard",
          durationMinutes: 15,
          accountAlias: "acct#a1b2",
          callerRole: "panel",
          requestKey: `nullver-daily-${mode}`,
        });
        assert.equal(d.ok, false);
        assert.equal(d.errorCode, HUB_ERROR_CODES.READ_ONLY_BLOCKED);

        const sh = await shortIso.executeStep({
          ...ctx,
          step: { ...ctx.step, action: "colab:run_script" },
        });
        assert.equal(sh.outcome, "failed_before_submit");
        assert.equal(sh.code, HUB_ERROR_CODES.READ_ONLY_BLOCKED);

        const lg = await longIso.executeStep({
          ...ctx,
          step: { ...ctx.step, action: "colab:run_script", maxDurationMinutes: 60 },
        });
        assert.equal(lg.outcome, "failed_before_submit");
        assert.equal(lg.code, HUB_ERROR_CODES.READ_ONLY_BLOCKED);

        assert.equal(fake.newCalls.length, 0, `null+version=${mode}: creates must be 0 across all paths`);
      }

      // Now verify valid non-NULL cli_version + version timeout still fails closed
      db.getConnection()
        .prepare("UPDATE colab_verification_evidence SET cli_version = '0.8.1' WHERE project_id = ?")
        .run(projectId);
      fake.setVersionMode("timeout");
      const eligTimeout = await evalIso.evaluate({
        projectId,
        requiredAction: "colab:provision_runtime",
        requestedHardware: "t4",
        liveAccountAlias: "acct#a1b2",
      });
      assert.equal(eligTimeout.canLaunchNormal, false);
      assert.equal(eligTimeout.canReconcileOrReleaseOwned, true);
      assert.equal(eligTimeout.blockingCode, HUB_ERROR_CODES.READ_ONLY_BLOCKED);
      assert.equal(fake.newCalls.length, 0);
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
