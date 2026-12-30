import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  ColabRuntimeLedger,
  ColabStandaloneRuntimeDriver,
  ColabStandaloneRuntimeLedger,
  ColabStartEligibilityEvaluator,
  ProcessColabExecRunner,
  assertControlledColabExecArgs,
  listColabHardwareOptions,
  mapStandaloneColabHardwareToCliFlags,
  recordControlledVerificationEvidenceForTest,
} from "../../src/adapters/index.js";
import { PolicyEngine } from "../../src/policy/index.js";
import { HUB_ERROR_CODES } from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const fakeCliPath = path.join(repoRoot, "tests", "fixtures", "fake-colab-cli.mjs");

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFakeState(stateFile: string, state: Record<string, unknown>): void {
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2), "utf-8");
}

function readFakeState(stateFile: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(stateFile, "utf-8")) as Record<string, unknown>;
}

function approveColabPolicy(
  policyEngine: PolicyEngine,
  projectId: string,
  alias: string,
  options: {
    windowsExecutionVerified: boolean;
    allowedHardware: Array<"cpu" | "t4" | "l4" | "a100" | "tpu">;
    cuLimit?: number;
    durationLimit?: number;
  },
): void {
  const res = policyEngine.handlePolicyRequest(
    {
      action: "propose",
      projectId,
      reason: "V10 unit test authorization",
      changes: {
        accountAlias: alias,
        allowedPlatforms: ["colab"],
        allowedActions: ["colab:inspect", "colab:provision_runtime"],
        colab: {
          cu: {
            accountCycleLimit: options.cuLimit ?? 20,
            projectLimit: options.cuLimit ?? 20,
            taskLimit: options.cuLimit ?? 10,
            safetyMargin: 0.5,
          },
          durationMinutes: {
            accountCycleLimit: options.durationLimit ?? 120,
            projectLimit: options.durationLimit ?? 120,
            taskLimit: options.durationLimit ?? 60,
            safetyMargin: 0,
          },
          maxConcurrentRuntimes: 2,
          allowedHardware: options.allowedHardware,
          windowsExecutionVerified: options.windowsExecutionVerified,
          minReclaimMarginMinutes: 2,
        },
      },
    },
    "agent",
  );
  if (res.proposal) {
    policyEngine.confirmPolicyProposal({
      projectId,
      proposalId: res.proposal.proposalId,
      basePolicyVersion: res.policyVersion,
      decision: "approve",
      challengeToken: res.proposal.challengeToken,
    });
  }
}

describe("V10 (#30) Standalone Colab runtime driver & release verification", () => {
  it("validates hardware allowlist, highMem flags, and refuses V100 silent fallback to A100", () => {
    assert.deepEqual(mapStandaloneColabHardwareToCliFlags("cpu", false), []);
    assert.deepEqual(mapStandaloneColabHardwareToCliFlags("cpu", true), ["--high-mem"]);
    assert.deepEqual(mapStandaloneColabHardwareToCliFlags("t4", true), ["--gpu", "T4", "--high-mem"]);
    assert.deepEqual(mapStandaloneColabHardwareToCliFlags("l4", false), ["--gpu", "L4"]);
    assert.deepEqual(mapStandaloneColabHardwareToCliFlags("tpu", false), ["--tpu", "v6e1"]);

    assert.throws(() => mapStandaloneColabHardwareToCliFlags("v100", false));
    assert.throws(() => mapStandaloneColabHardwareToCliFlags("tpu", true));

    assert.deepEqual(
      assertControlledColabExecArgs(["new", "-s", "aihub-std-test1", "--gpu", "T4", "--high-mem"]),
      ["new", "-s", "aihub-std-test1", "--gpu", "T4", "--high-mem"],
    );
    assert.throws(() =>
      assertControlledColabExecArgs(["new", "-s", "aihub-std-test1", "--tpu", "v6e1", "--high-mem"]),
    );

    const unverifiedOpts = listColabHardwareOptions({
      windowsExecutionVerified: false,
      targetPlatform: "win32",
    });
    assert.equal(unverifiedOpts.every((o) => !o.available), true);

    const verifiedOpts = listColabHardwareOptions({
      allowedHardware: ["cpu", "t4", "l4", "a100", "tpu"],
      windowsExecutionVerified: true,
      targetPlatform: "win32",
    });
    assert.equal(verifiedOpts.find((o) => o.hardware === "v100")?.available, false);
    assert.equal(verifiedOpts.find((o) => o.hardware === "v100")?.cliSupported, false);
    assert.equal(verifiedOpts.find((o) => o.hardware === "t4")?.available, true);
    assert.equal(verifiedOpts.find((o) => o.hardware === "tpu")?.highMemSupported, false);
  });

  it("blocks unverified Windows real launch with READ_ONLY_BLOCKED (0 colab new calls) while allowing hub_plan estimate", async () => {
    const tmpDir = createTempDir("ai-hub-v10-winblock-");
    const stateFile = path.join(tmpDir, "state.json");
    writeFakeState(stateFile, {
      email: "owner.v10@example.test",
      authProvider: "oauth2",
      balanceCu: 50,
      sessions: [],
      invocations: [],
    });
    const db = new HubDatabase(tmpDir);
    const runtimeLedger = new ColabRuntimeLedger(db);
    const standaloneLedger = new ColabStandaloneRuntimeLedger(db);
    const policyEngine = new PolicyEngine({ db });
    const proj = db.ensureGlobalToolboxProject();
    approveColabPolicy(policyEngine, proj.projectId, "Colab测试账号", {
      windowsExecutionVerified: false,
      allowedHardware: ["cpu", "t4"],
    });

    const runner = new ProcessColabExecRunner({
      locateOptions: { explicitExecutablePath: fakeCliPath },
      env: { ...process.env, FAKE_COLAB_STATE_FILE: stateFile },
    });
    const driver = new ColabStandaloneRuntimeDriver({
      db,
      policyEngine,
      runtimeLedger,
      standaloneLedger,
      runner,
      targetPlatform: "win32",
    });

    const plan = await policyEngine.previewPlan({
      projectId: proj.projectId,
      goal: "预估独立开机 T4 高内存",
      steps: [
        {
          stepId: "s1",
          title: "独立开机 T4 高内存",
          platform: "colab",
          action: "colab:provision_runtime",
          hardware: "t4",
          highMem: true,
          maxDurationMinutes: 15,
          reclaimMarginMinutes: 2,
          cuRateUpperBound: 2.6,
        },
      ],
    });
    assert.equal(plan.canDispatch, false);
    assert.ok(plan.blockers.some((b) => b.code === HUB_ERROR_CODES.READ_ONLY_BLOCKED));
    assert.ok(plan.costSummaryByUnit.some((u) => u.unitKey === "cu"));

    const execOut = await driver.executeStep({
      jobId: "job_winblock",
      projectId: proj.projectId,
      stepId: "s1",
      attemptId: "att_winblock_1",
      attemptNo: 1,
      idempotencyToken: "idem_winblock_1",
      step: {
        stepId: "s1",
        title: "独立开机 T4",
        platform: "colab",
        action: "colab:provision_runtime",
        hardware: "t4",
        highMem: true,
        maxDurationMinutes: 15,
        reclaimMarginMinutes: 2,
        cuRateUpperBound: 2.6,
      },
      accountAlias: "Colab测试账号",
      outputDir: "AIHub/outputs",
      reservedCosts: [
        {
          platform: "colab",
          unitKey: "cu",
          unitLabel: "CU",
          scale: 100,
          minorUnits: 65,
          displayValue: "0.65 CU",
        },
      ],
    });
    assert.equal(execOut.outcome, "failed_before_submit");
    assert.equal(execOut.code, HUB_ERROR_CODES.READ_ONLY_BLOCKED);
    assert.equal(driver.stats.newCalls, 0);

    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("deduplicates creation timeout via backend sessions (0 duplicates), protects external sessions, and verifies release across cancel/expiry/pending", async () => {
    const tmpDir = createTempDir("ai-hub-v10-lifecycle-");
    const stateFile = path.join(tmpDir, "state.json");
    writeFakeState(stateFile, {
      email: "owner.v10@example.test",
      authProvider: "oauth2",
      balanceCu: 50,
      sessions: [
        {
          sessionName: "ext-manual-job",
          endpoint: "m-s-ext-9999",
          hardware: "CPU",
          machineShape: "Standard",
          variant: "DEFAULT",
          hasLocalRecord: true,
          isUnrelated: true,
          statusText: "IDLE",
        },
      ],
      invocations: [],
      behaviors: {
        newTimeoutAfterCreate: true,
      },
    });

    let clockMs = Date.parse("2026-12-29T08:00:00.000Z");
    const clock = () => new Date(clockMs);

    const db = new HubDatabase(tmpDir);
    const runtimeLedger = new ColabRuntimeLedger(db);
    const standaloneLedger = new ColabStandaloneRuntimeLedger(db);
    const policyEngine = new PolicyEngine({ db, clock });
    const proj = db.ensureGlobalToolboxProject();

    // Extract actual masked alias format produced by parser via a quick probe run first
    const runner = new ProcessColabExecRunner({
      locateOptions: { explicitExecutablePath: fakeCliPath },
      env: { ...process.env, FAKE_COLAB_STATE_FILE: stateFile },
    });
    const probeWhoami = await runner.exec(fakeCliPath, ["whoami"], { timeoutMs: 5000 });
    assert.equal(probeWhoami.exitCode, 0);
    const { parseColabWhoamiOutput } = await import("../../src/adapters/colab/parser.js");
    const parsedWho = parseColabWhoamiOutput(probeWhoami.stdout);
    assert.equal(parsedWho.ok, true);
    const tagMatch = /#([0-9a-f]{4,6})\b/i.exec(parsedWho.data.maskedAccountAlias);
    const policyAlias = tagMatch ? `Colab主号 #${tagMatch[1]}` : "Colab主号";

    approveColabPolicy(policyEngine, proj.projectId, policyAlias, {
      windowsExecutionVerified: true,
      allowedHardware: ["cpu", "t4", "l4"],
    });
    recordControlledVerificationEvidenceForTest(db, {
      projectId: proj.projectId,
      accountAlias: policyAlias,
      executablePath: fakeCliPath,
      cliVersion: "0.8.1",
      verificationMode: "controlled_fake_cli",
      verifiedAt: clock().toISOString(),
    });
    const eligibilityEvaluator = new ColabStartEligibilityEvaluator({
      db,
      policyEngine,
      runner,
      allowControlledTestEvidence: true,
      clock,
    });

    const driver = new ColabStandaloneRuntimeDriver({
      db,
      policyEngine,
      runtimeLedger,
      standaloneLedger,
      eligibilityEvaluator,
      runner,
      targetPlatform: "win32",
      provisionTimeoutMs: 400,
      controlTimeoutMs: 4000,
      stopTimeoutMs: 4000,
      clock,
    });

    // 1. Timeout after create -> backend `sessions` dedup -> REUSE existing runtime (0 duplicates!)
    let submittedRuntimeId = "";
    const out1 = await driver.executeStep({
      jobId: "job_std_1",
      projectId: proj.projectId,
      stepId: "s1",
      attemptId: "att_std_00001",
      attemptNo: 1,
      idempotencyToken: "idem_std_00001",
      step: {
        stepId: "s1",
        title: "独立开机 T4 高内存",
        platform: "colab",
        action: "colab:provision_runtime",
        hardware: "t4",
        highMem: true,
        maxDurationMinutes: 10,
        reclaimMarginMinutes: 2,
        cuRateUpperBound: 2.6,
      },
      accountAlias: policyAlias,
      outputDir: "AIHub/outputs",
      reservedCosts: [
        {
          platform: "colab",
          unitKey: "cu",
          unitLabel: "CU",
          scale: 100,
          minorUnits: 44,
          displayValue: "0.44 CU",
        },
      ],
      onSubmitted: (info) => {
        submittedRuntimeId = info.runtime?.runtimeId ?? "";
      },
    });
    assert.equal(out1.outcome, "succeeded");
    assert.equal(driver.stats.newCalls, 1);
    assert.equal(driver.stats.timeoutDedupReuses, 1);
    assert.ok(submittedRuntimeId.startsWith("rt_colab_std_"));

    const afterCreateState = readFakeState(stateFile);
    const sessionsAfterCreate = afterCreateState.sessions as Array<{ sessionName: string; highMem?: boolean }>;
    assert.equal(sessionsAfterCreate.length, 2, "must have 1 external + 1 hub runtime (no duplicates)");
    assert.equal(sessionsAfterCreate.find((s) => s.sessionName.startsWith("aihub-std-"))?.highMem, true);

    // 2. Hard-block stopping external_owned runtime
    const extStop = await driver.releaseOwnedRuntimeAndVerify({
      runtimeId: "rt_external_fake",
      projectId: proj.projectId,
      sessionName: "ext-manual-job",
      reason: "should be blocked",
    });
    assert.equal(extStop.verified, false);
    assert.equal(driver.stats.unrelatedStopAttempts, 1);

    // 3. Stop leaves runtime alive -> RELEASE_PENDING persists!
    const st = readFakeState(stateFile);
    st.behaviors = { stopLeavesRuntimeAlive: true };
    writeFakeState(stateFile, st);

    const pendingEv = await driver.verifyRelease({
      projectId: proj.projectId,
      runtimeId: submittedRuntimeId,
      stopIfAlive: true,
      reason: "simulate stop leaving runtime alive",
    });
    assert.equal(pendingEv.verified, false);
    assert.equal(pendingEv.status, "release_pending");
    assert.equal(standaloneLedger.getByRuntimeId(submittedRuntimeId)?.status, "release_pending");
    assert.equal(runtimeLedger.listReleasePendingForProject(proj.projectId).length, 1);

    // 4. Advance clock past scheduledStopAt & allow stop to succeed -> startup reconcile verifies release!
    const st2 = readFakeState(stateFile);
    st2.behaviors = {};
    writeFakeState(stateFile, st2);
    clockMs += 15 * 60_000;

    const recon = await driver.reconcileStandaloneRuntimesOnStartup();
    assert.equal(recon.verifiedReleased, 1);
    assert.equal(recon.stillPending, 0);
    assert.equal(standaloneLedger.getByRuntimeId(submittedRuntimeId)?.status, "released_verified");
    assert.equal(runtimeLedger.listReleasePendingForProject(proj.projectId).length, 0);

    // External session MUST remain untouched!
    const finalState = readFakeState(stateFile);
    const finalSessions = finalState.sessions as Array<{ sessionName: string }>;
    assert.equal(finalSessions.length, 1);
    assert.equal(finalSessions[0]?.sessionName, "ext-manual-job");
    assert.equal(finalState.unrelatedSessionsStopped ?? 0, 0);

    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});
