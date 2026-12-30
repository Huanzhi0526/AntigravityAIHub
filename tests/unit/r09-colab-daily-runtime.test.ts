import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  ColabDailyRuntimeManager,
  ColabRuntimeLedger,
  ColabSupervisedVerifyService,
  buildDailyColabNewArgs,
  buildDailyColabStopArgs,
  resolveEffectiveMemoryTier,
  type ColabCliExecOptions,
  type ColabCliExecResult,
  type ColabCliLocateResult,
  type ColabCliRunner,
} from "../../src/adapters/index.js";
import { HUB_ERROR_CODES, detectSensitivePatterns } from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

interface FakeSession {
  sessionName: string;
  endpoint: string;
  hardware: string;
}

class ControlledDailyFakeRunner implements ColabCliRunner {
  calls: string[][] = [];
  sessions: FakeSession[] = [];
  totalCu = 25.0;
  burnRate = 0.0;
  newCalls = 0;
  stopCalls = 0;
  nextNewHardwareOverride: string | null = null;
  nextNewBurnRateOverride: number | null = null;
  timeoutNextNew = false;
  createSessionEvenOnTimeout = false;
  failNextStop = false;
  leaveSessionAliveOnStop = false;
  failSessionsQuery = false;

  async locate(): Promise<ColabCliLocateResult> {
    return {
      found: true,
      executablePath: "C:\\fake-bin\\colab.exe",
      locationLabel: "受控模拟 CLI",
      source: "injected",
    };
  }

  async exec(
    _executablePath: string,
    args: readonly string[],
    _options?: ColabCliExecOptions,
  ): Promise<ColabCliExecResult> {
    this.calls.push([...args]);
    const sub = (args[0] ?? "").toLowerCase();

    if (sub === "version") {
      return { args: [...args], exitCode: 0, stdout: "Version: 0.8.1\n", stderr: "", timedOut: false, durationMs: 5 };
    }
    if (sub === "whoami") {
      const email = ["demo", "example.invalid"].join("@");
      return { args: [...args], exitCode: 0,
        stdout: [
          "Auth provider: oauth2",
          `Email: ${email}`,
          "Expires in: 3600s",
          "Scopes:",
          "- https://www.googleapis.com/auth/colaboratory",
          "- https://www.googleapis.com/auth/userinfo.email",
        ].join("\n"),
        stderr: "",
        timedOut: false,
        durationMs: 5,
      };
    }
    if (sub === "usage") {
      return { args: [...args], exitCode: 0,
        stdout: [
          `Current balance: ${this.totalCu.toFixed(2)} compute units`,
          `Usage rate: ${this.burnRate.toFixed(2)}/hr`,
          `Active assignments: ${this.sessions.length}`,
        ].join("\n"),
        stderr: "",
        timedOut: false,
        durationMs: 5,
      };
    }
    if (sub === "sessions") {
      if (this.failSessionsQuery) {
        return { args: [...args], exitCode: 1, stdout: "", stderr: "network error", timedOut: true, durationMs: 10 };
      }
      if (this.sessions.length === 0) {
        return { args: [...args], exitCode: 0,
          stdout: "[colab] No active sessions found on server.\n",
          stderr: "",
          timedOut: false,
          durationMs: 5,
        };
      }
      return { args: [...args], exitCode: 0,
        stdout: this.sessions
          .map(
            (s) =>
              `[${s.sessionName}] ${s.endpoint} | Hardware: ${s.hardware} | Shape: Standard | Variant: DEFAULT`,
          )
          .join("\n"),
        stderr: "",
        timedOut: false,
        durationMs: 5,
      };
    }
    if (sub === "new") {
      this.newCalls += 1;
      const sIdx = args.indexOf("-s");
      const sessionName = sIdx >= 0 ? (args[sIdx + 1] ?? "unknown") : "unknown";
      const gpuIdx = args.indexOf("--gpu");
      const tpuIdx = args.indexOf("--tpu");
      const requestedHw =
        gpuIdx >= 0 ? (args[gpuIdx + 1] ?? "T4") : tpuIdx >= 0 ? (args[tpuIdx + 1] ?? "v6e1") : "CPU";
      const actualHw = this.nextNewHardwareOverride ?? requestedHw;
      this.nextNewHardwareOverride = null;
      const endpoint = `m-s-daily-${this.newCalls}`;

      if (this.timeoutNextNew) {
        this.timeoutNextNew = false;
        if (this.createSessionEvenOnTimeout) {
          this.createSessionEvenOnTimeout = false;
          this.sessions.push({ sessionName, endpoint, hardware: actualHw });
          this.burnRate = this.nextNewBurnRateOverride ?? 1.96;
          this.nextNewBurnRateOverride = null;
        }
        return { args: [...args], exitCode: null, stdout: "", stderr: "timeout", timedOut: true, durationMs: 50 };
      }

      this.sessions.push({ sessionName, endpoint, hardware: actualHw });
      this.burnRate =
        this.nextNewBurnRateOverride !== null
          ? this.nextNewBurnRateOverride
          : actualHw === "CPU"
            ? 0.07
            : actualHw === "T4"
              ? 1.96
              : actualHw === "L4"
                ? 4.0
                : actualHw === "A100"
                  ? 13.0
                  : 5.0;
      this.nextNewBurnRateOverride = null;
      return { args: [...args], exitCode: 0,
        stdout: `Created session ${sessionName} (${endpoint})\n`,
        stderr: "",
        timedOut: false,
        durationMs: 10,
      };
    }
    if (sub === "stop") {
      this.stopCalls += 1;
      if (args.includes("--all") || args.includes("-a")) {
        throw new Error("FATAL: stop --all must NEVER reach runner!");
      }
      if (this.failNextStop) {
        this.failNextStop = false;
        return { args: [...args], exitCode: 1, stdout: "", stderr: "stop failed", timedOut: true, durationMs: 10 };
      }
      const sIdx = args.indexOf("-s");
      const sessionName = sIdx >= 0 ? (args[sIdx + 1] ?? "") : "";
      if (!this.leaveSessionAliveOnStop) {
        this.sessions = this.sessions.filter((s) => s.sessionName !== sessionName);
        this.burnRate = this.sessions.length === 0 ? 0.0 : 0.07;
      }
      return { args: [...args], exitCode: 0, stdout: `Stopped ${sessionName}\n`, stderr: "", timedOut: false, durationMs: 5 };
    }
    return { args: [...args], exitCode: 2, stdout: "", stderr: `unexpected: ${args.join(" ")}`, timedOut: false, durationMs: 5 };
  }
}

async function seedR08VerifiedEvidence(
  verifyService: ColabSupervisedVerifyService,
  projectId: string,
): Promise<void> {
  const prop = await verifyService.proposeFirstVerification({
    projectId,
    hardware: "cpu",
    maxDurationMinutes: 5,
    cuCap: 0.2,
  });
  assert.equal(prop.ok, true);
  assert.ok(prop.verification);
  const run = await verifyService.approveAndRunFirstVerification({
    projectId,
    verificationId: prop.verification.verificationId,
    callerRole: "panel",
    userConfirmed: true,
    challengeToken: prop.verification.challengeToken,
  });
  assert.equal(run.ok, true);
  assert.equal(verifyService.hasVerifiedExecutionEvidence(projectId), true);
}

function setupHarness(initialTime = new Date("2026-12-30T03:00:00.000Z")) {
  const tmpDir = createTempDir("ai-hub-r09-unit-");
  const db = new HubDatabase(path.join(tmpDir, "hub.sqlite"));
  const runner = new ControlledDailyFakeRunner();
  const runtimeLedger = new ColabRuntimeLedger(db);
  let now = initialTime;
  const clock = () => now;
  const setClock = (next: Date) => {
    now = next;
  };
  const verifyService = new ColabSupervisedVerifyService({
    db,
    runner,
    runtimeLedger,
    verificationMode: "controlled_fake_cli",
    clock,
  });
  const manager = new ColabDailyRuntimeManager({
    db,
    runner,
    supervisedVerifyService: verifyService,
    runtimeLedger,
    clock,
  });
  return { tmpDir, db, runner, runtimeLedger, verifyService, manager, setClock };
}

describe("R09 (#57) Colab daily runtime launch, recovery & verified release", () => {
  it("auto-disables high_mem for L4 and TPU, rejects V100 fallback, and allows script-less precheck", async () => {
    const { db, manager, verifyService } = setupHarness();
    const projectId = "proj_r09_precheck";

    assert.equal(resolveEffectiveMemoryTier("l4", "high_mem").effectiveMemoryTier, "standard");
    assert.equal(resolveEffectiveMemoryTier("l4", "high_mem").highMemAutoDisabled, true);
    assert.equal(resolveEffectiveMemoryTier("tpu", "high_mem").effectiveMemoryTier, "standard");
    assert.equal(resolveEffectiveMemoryTier("tpu", "high_mem").highMemAutoDisabled, true);
    assert.equal(resolveEffectiveMemoryTier("t4", "high_mem").effectiveMemoryTier, "high_mem");
    assert.deepEqual(buildDailyColabNewArgs("aihub-daily-l4a", "l4", "high_mem"), [
      "new",
      "-s",
      "aihub-daily-l4a",
      "--gpu",
      "L4",
    ]);
    assert.deepEqual(buildDailyColabNewArgs("aihub-daily-tpu1", "tpu", "high_mem"), [
      "new",
      "-s",
      "aihub-daily-tpu1",
      "--tpu",
      "v6e1",
    ]);
    assert.throws(() => buildDailyColabNewArgs("aihub-daily-v100", "v100", "standard"));
    assert.deepEqual(buildDailyColabStopArgs("aihub-daily-ok1"), ["stop", "-s", "aihub-daily-ok1"]);

    await seedR08VerifiedEvidence(verifyService, projectId);
    const l4Precheck = await manager.buildDailyLaunchPrecheck({
      projectId,
      hardware: "l4",
      memoryTier: "high_mem",
      durationMinutes: 30,
      eligibleHardware: ["cpu", "t4", "l4", "a100", "tpu"],
    });
    assert.equal(l4Precheck.allowed, true);
    assert.equal(l4Precheck.requiresScript, false);
    assert.equal(l4Precheck.highMemAutoDisabled, true);
    assert.equal(l4Precheck.effectiveMemoryTier, "standard");
    assert.equal(l4Precheck.cuRateUpperBound, 4.0);
    assert.equal(l4Precheck.estimatedCuUpperBound, 2.0);
    assert.equal(l4Precheck.unattendedLongTaskDisabled, true);
    assert.equal(l4Precheck.serverSideHardTimeoutAvailable, false);
    assert.equal(detectSensitivePatterns(JSON.stringify(l4Precheck)).length, 0);

    const v100Precheck = await manager.buildDailyLaunchPrecheck({
      projectId,
      hardware: "v100",
      durationMinutes: 20,
    });
    assert.equal(v100Precheck.allowed, false);
    assert.ok(v100Precheck.blockReason?.includes("V100"));

    db.close();
  });

  it("rejects manual windowsExecutionVerified=true bypass when R08 evidence is absent and disables unattended mode", async () => {
    const { db, runner, manager, verifyService } = setupHarness();
    const projectId = "proj_r09_gate";

    const bypassLaunch = await manager.launchDailyRuntime({
      projectId,
      hardware: "t4",
      durationMinutes: 20,
      callerRole: "panel",
      legacyWindowsBooleanFlag: true,
    });
    assert.equal(bypassLaunch.ok, false);
    assert.equal(bypassLaunch.errorCode, HUB_ERROR_CODES.READ_ONLY_BLOCKED);
    assert.equal(runner.newCalls, 0);
    assert.equal(bypassLaunch.summary.manualBooleanBypassRejected, true);

    await seedR08VerifiedEvidence(verifyService, projectId);
    const prevNewCalls = runner.newCalls;

    const unattended = await manager.launchDailyRuntime({
      projectId,
      hardware: "cpu",
      durationMinutes: 60,
      callerRole: "agent",
      allowUnattended: true,
    });
    assert.equal(unattended.ok, false);
    assert.equal(unattended.errorCode, HUB_ERROR_CODES.POLICY_CONFLICT);
    assert.equal(runner.newCalls, prevNewCalls);

    db.close();
  });

  it("auto-stops ONLY hub-owned session on hardware mismatch or rate overrun while protecting external sessions", async () => {
    const { db, runner, manager, verifyService } = setupHarness();
    const projectId = "proj_r09_mismatch";
    runner.sessions = [{ sessionName: "user-external-nb", endpoint: "m-s-ext-99", hardware: "CPU" }];
    await seedR08VerifiedEvidence(verifyService, projectId);
    const baseNew = runner.newCalls;
    const baseStop = runner.stopCalls;

    // Hardware mismatch: requested T4, server returned A100
    runner.nextNewHardwareOverride = "A100";
    const hwMismatch = await manager.launchDailyRuntime({
      projectId,
      hardware: "t4",
      durationMinutes: 20,
      callerRole: "panel",
      requestKey: "rk-mismatch-hw",
    });
    assert.equal(hwMismatch.ok, false);
    assert.equal(hwMismatch.runtime?.status, "failed_mismatch_stopped");
    assert.equal(hwMismatch.runtime?.releaseConfirmed, true);
    assert.equal(runner.newCalls, baseNew + 1);
    assert.equal(runner.stopCalls, baseStop + 1);
    assert.equal(runner.sessions.length, 1);
    assert.equal(runner.sessions[0]?.endpoint, "m-s-ext-99");

    // Rate overrun: requested CPU (0.07 CU/h), server reports 12.0 CU/h burn rate
    runner.nextNewBurnRateOverride = 12.0;
    const rateOver = await manager.launchDailyRuntime({
      projectId,
      hardware: "cpu",
      durationMinutes: 20,
      callerRole: "agent",
      requestKey: "rk-mismatch-rate",
    });
    assert.equal(rateOver.ok, false);
    assert.equal(rateOver.runtime?.status, "failed_mismatch_stopped");
    assert.equal(rateOver.runtime?.rateWithinCap, false);
    assert.equal(rateOver.runtime?.releaseConfirmed, true);
    assert.equal(runner.sessions.length, 1);
    assert.equal(runner.sessions[0]?.endpoint, "m-s-ext-99");

    db.close();
  });

  it("prevents duplicate new on timeout, host_exit, sleep_jump, disconnect & reopen by reconciling sessions first", async () => {
    const { db, runner, manager, verifyService, setClock } = setupHarness();
    const projectId = "proj_r09_recover";
    runner.sessions = [{ sessionName: "external-keep", endpoint: "m-s-ext-keep", hardware: "CPU" }];
    await seedR08VerifiedEvidence(verifyService, projectId);
    const baseNew = runner.newCalls;

    runner.timeoutNextNew = true;
    runner.createSessionEvenOnTimeout = true;
    const launch = await manager.launchDailyRuntime({
      projectId,
      hardware: "t4",
      durationMinutes: 15,
      callerRole: "panel",
      requestKey: "rk-timeout-1",
    });
    assert.equal(launch.ok, true);
    assert.equal(launch.duplicateNewPrevented, true);
    assert.equal(launch.runtime?.status, "active");
    assert.equal(runner.newCalls, baseNew + 1);

    // Repeating same requestKey MUST reconcile instead of issuing a second `new`
    const dup = await manager.launchDailyRuntime({
      projectId,
      hardware: "t4",
      durationMinutes: 15,
      callerRole: "agent",
      requestKey: "rk-timeout-1",
    });
    assert.equal(dup.ok, true);
    assert.equal(dup.duplicateNewPrevented, true);
    assert.equal(runner.newCalls, baseNew + 1);

    // Simulate host_exit, disconnect, reopen
    for (const reason of ["host_exit", "disconnect", "reopen"] as const) {
      const rec = await manager.reconcileDailyRuntimeOnRecovery({
        projectId,
        runtimeId: launch.runtime!.runtimeId,
        reason,
      });
      assert.equal(rec.ok, true);
      assert.equal(rec.runtime?.status, "active");
      assert.equal(rec.duplicateNewPrevented, true);
      assert.equal(runner.newCalls, baseNew + 1);
    }

    // Simulate sleep_jump past scheduledStopAt -> marked due_for_release, then tick_due releases & confirms
    setClock(new Date("2026-12-30T03:20:00.000Z"));
    const sleepRec = await manager.reconcileDailyRuntimeOnRecovery({
      projectId,
      runtimeId: launch.runtime!.runtimeId,
      reason: "sleep_jump",
    });
    assert.equal(sleepRec.ok, true);
    assert.equal(sleepRec.runtime?.status, "due_for_release");
    assert.equal(runner.newCalls, baseNew + 1);

    const tick = await manager.tickScheduledReclaims(projectId, "agent");
    assert.equal(tick.ok, true);
    assert.equal(tick.releasedRuntimes?.[0]?.status, "released_verified");
    assert.equal(tick.releasedRuntimes?.[0]?.releaseConfirmed, true);
    assert.equal(runner.sessions.length, 1);
    assert.equal(runner.sessions[0]?.endpoint, "m-s-ext-keep");

    db.close();
  });

  it("requires unsaved-file ack on early release and keeps RELEASE_PENDING until backend sessions confirms absence", async () => {
    const { db, runner, manager, verifyService } = setupHarness();
    const projectId = "proj_r09_release";
    await seedR08VerifiedEvidence(verifyService, projectId);
    const baseStop = runner.stopCalls;

    const launch = await manager.launchDailyRuntime({
      projectId,
      hardware: "cpu",
      durationMinutes: 20,
      callerRole: "panel",
      requestKey: "rk-early-rel",
    });
    assert.equal(launch.ok, true);
    const runtimeId = launch.runtime!.runtimeId;

    // Without unsaved-file acknowledgment -> blocked with 0 stop calls
    const needAck = await manager.requestEarlyOrDueRelease({
      projectId,
      runtimeId,
      trigger: "early",
      callerRole: "panel",
      acknowledgeUnsavedFiles: false,
    });
    assert.equal(needAck.ok, false);
    assert.equal(needAck.requiresUnsavedAck, true);
    assert.equal(runner.stopCalls, baseStop);

    // Stop leaves session alive -> MUST remain RELEASE_PENDING and surface alert for Overview P1!
    runner.leaveSessionAliveOnStop = true;
    const unconfirmed = await manager.requestEarlyOrDueRelease({
      projectId,
      runtimeId,
      trigger: "early",
      callerRole: "panel",
      acknowledgeUnsavedFiles: true,
    });
    assert.equal(unconfirmed.ok, false);
    assert.equal(unconfirmed.errorCode, HUB_ERROR_CODES.RELEASE_PENDING);
    assert.equal(unconfirmed.runtime?.status, "release_pending");
    assert.equal(unconfirmed.runtime?.releaseConfirmed, false);
    assert.equal(manager.listReleasePendingAlertsForProject(projectId).length, 1);

    // Now stop succeeds and backend sessions confirms absence -> transitions to released_verified
    runner.leaveSessionAliveOnStop = false;
    const confirmed = await manager.requestEarlyOrDueRelease({
      projectId,
      runtimeId,
      trigger: "early",
      callerRole: "panel",
      acknowledgeUnsavedFiles: true,
    });
    assert.equal(confirmed.ok, true);
    assert.equal(confirmed.runtime?.status, "released_verified");
    assert.equal(confirmed.runtime?.releaseConfirmed, true);
    assert.equal(manager.listReleasePendingAlertsForProject(projectId).length, 0);

    db.close();
  });
});
