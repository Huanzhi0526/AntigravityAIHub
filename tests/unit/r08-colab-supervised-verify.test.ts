import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  ColabSupervisedVerifyService,
  assertNoStopAllFlag,
  buildSupervisedColabNewArgs,
  buildSupervisedColabStopArgs,
  doesActualHardwareMatch,
  type ColabCliExecOptions,
  type ColabCliExecResult,
  type ColabCliLocateResult,
  type ColabCliRunner,
} from "../../src/adapters/index.js";
import { detectSensitivePatterns } from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";

function makeTempDb(): { dir: string; db: HubDatabase; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r08-unit-"));
  const db = new HubDatabase(dir);
  return {
    dir,
    db,
    cleanup: () => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

interface FakeSession {
  sessionName: string;
  endpoint: string;
  hardware: string;
  shape?: string;
  variant?: string;
}

class ControlledFakeColabRunner implements ColabCliRunner {
  calls: string[][] = [];
  sessions: FakeSession[] = [];
  balanceCu = 42.5;
  burnRate = 0;
  version = "0.8.1";
  returnedHardwareOverride: string | null = null;
  returnedBurnRateAfterNew = 1.96;
  failVersion = false;
  failNewMode: "none" | "timeout_not_created" | "timeout_actually_created" = "none";
  failSessionsAfterNew = false;
  failStopLeaveAlive = false;
  source: "injected" | "path" | "user_local" = "path";
  executablePath = "C:\\fake-bin\\colab.exe";

  async locate(): Promise<ColabCliLocateResult> {
    return {
      found: true,
      executablePath: this.executablePath,
      locationLabel: "受控模拟 CLI",
      source: this.source,
    };
  }

  async exec(
    _executablePath: string,
    args: readonly string[],
    _options: ColabCliExecOptions,
  ): Promise<ColabCliExecResult> {
    this.calls.push([...args]);
    const sub = args[0]?.toLowerCase() ?? "";

    if (sub === "version") {
      if (this.failVersion) {
        return {
          args,
          exitCode: null,
          stdout: "",
          stderr: "version probe timed out",
          timedOut: true,
          durationMs: 5,
        };
      }
      return {
        args,
        exitCode: 0,
        stdout: `Version: ${this.version}\n`,
        stderr: "",
        timedOut: false,
        durationMs: 5,
      };
    }

    if (sub === "whoami") {
      return {
        args,
        exitCode: 0,
        stdout: [
          "Auth provider: oauth2",
          `Email: demo.user${"@"}example.invalid`,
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
      return {
        args,
        exitCode: 0,
        stdout: [
          `Current balance: ${this.balanceCu.toFixed(2)} compute units`,
          `Usage rate: ${this.burnRate.toFixed(2)}/hr`,
          `Active assignments: ${this.sessions.length}`,
        ].join("\n"),
        stderr: "",
        timedOut: false,
        durationMs: 5,
      };
    }

    if (sub === "sessions") {
      const newCount = this.calls.filter((c) => c[0] === "new").length;
      if (this.failSessionsAfterNew && newCount > 0) {
        return {
          args,
          exitCode: 1,
          stdout: "",
          stderr: "temporary backend unavailable",
          timedOut: true,
          durationMs: 5,
        };
      }
      if (this.sessions.length === 0) {
        return {
          args,
          exitCode: 0,
          stdout: "[colab] No active sessions found on server.\n",
          stderr: "",
          timedOut: false,
          durationMs: 5,
        };
      }
      const lines = this.sessions.map(
        (s) =>
          `[${s.sessionName}] ${s.endpoint} | Hardware: ${s.hardware} | Shape: ${s.shape ?? "Standard"} | Variant: ${s.variant ?? "GPU"}`,
      );
      return {
        args,
        exitCode: 0,
        stdout: lines.join("\n") + "\n",
        stderr: "",
        timedOut: false,
        durationMs: 5,
      };
    }

    if (sub === "new") {
      const sessionName = args[2] ?? "aihub-verify-unknown";
      const gpuIdx = args.indexOf("--gpu");
      const tpuIdx = args.indexOf("--tpu");
      const requestedHw =
        gpuIdx >= 0 ? args[gpuIdx + 1] ?? "T4" : tpuIdx >= 0 ? args[tpuIdx + 1] ?? "v6e1" : "CPU";
      const actualHw = this.returnedHardwareOverride ?? requestedHw;
      const endpoint = `m-s-ver-${sessionName.slice(-6)}`;

      if (this.failNewMode === "timeout_not_created") {
        return {
          args,
          exitCode: null,
          stdout: "",
          stderr: "ReadTimeout",
          timedOut: true,
          durationMs: 5,
        };
      }

      this.sessions.push({
        sessionName,
        endpoint,
        hardware: actualHw,
        variant: actualHw === "CPU" ? "DEFAULT" : "GPU",
      });
      this.burnRate = this.returnedBurnRateAfterNew;

      if (this.failNewMode === "timeout_actually_created") {
        return {
          args,
          exitCode: null,
          stdout: "",
          stderr: "ReadTimeout after backend assign",
          timedOut: true,
          durationMs: 5,
        };
      }

      return {
        args,
        exitCode: 0,
        stdout: `[colab] Creating session '${sessionName}'...\n[colab] Session READY.\n`,
        stderr: "",
        timedOut: false,
        durationMs: 5,
      };
    }

    if (sub === "stop") {
      const sessionName = args[2] ?? "";
      if (!this.failStopLeaveAlive) {
        this.sessions = this.sessions.filter((s) => s.sessionName !== sessionName);
        this.burnRate = 0;
      }
      return {
        args,
        exitCode: this.failStopLeaveAlive ? 1 : 0,
        stdout: this.failStopLeaveAlive ? "" : `[colab] Session '${sessionName}' terminated.\n`,
        stderr: this.failStopLeaveAlive ? "stop timed out" : "",
        timedOut: this.failStopLeaveAlive,
        durationMs: 5,
      };
    }

    return {
      args,
      exitCode: 2,
      stdout: "",
      stderr: `unsupported fake arg: ${args.join(" ")}`,
      timedOut: false,
      durationMs: 1,
    };
  }
}

describe("R08 (#56) Colab supervised first-launch verification", () => {
  it("aligns with google-colab-cli 0.8.1 session.py argv and hard-blocks stop --all", () => {
    assert.deepEqual(buildSupervisedColabNewArgs("aihub-verify-abcd1234", "t4"), [
      "new",
      "-s",
      "aihub-verify-abcd1234",
      "--gpu",
      "T4",
    ]);
    assert.deepEqual(buildSupervisedColabNewArgs("aihub-verify-abcd1234", "cpu"), [
      "new",
      "-s",
      "aihub-verify-abcd1234",
    ]);
    // 0.8.1 ignores --high-mem on L4 and TPU
    assert.deepEqual(buildSupervisedColabNewArgs("aihub-verify-abcd1234", "l4", true), [
      "new",
      "-s",
      "aihub-verify-abcd1234",
      "--gpu",
      "L4",
    ]);
    assert.deepEqual(buildSupervisedColabStopArgs("aihub-verify-abcd1234"), [
      "stop",
      "-s",
      "aihub-verify-abcd1234",
    ]);

    assert.throws(() => assertNoStopAllFlag(["stop", "--all"]), /stop --all/);
    assert.throws(() => assertNoStopAllFlag(["stop", "-a"]), /stop --all/);
    assert.throws(() => assertNoStopAllFlag(["stop", "--all=true"]), /stop --all/);

    assert.equal(doesActualHardwareMatch("t4", "T4"), true);
    assert.equal(doesActualHardwareMatch("cpu", "CPU"), true);
    assert.equal(doesActualHardwareMatch("cpu", "NONE"), true);
    assert.equal(doesActualHardwareMatch("t4", "A100"), false);
  });

  it("performs zero launch before approval and strictly rejects Agent self-approval", async () => {
    const { db, cleanup } = makeTempDb();
    try {
      const runner = new ControlledFakeColabRunner();
      const service = new ColabSupervisedVerifyService({
        db,
        runner,
        verificationMode: "controlled_fake_cli",
      });

      const proposed = await service.proposeFirstVerification({
        projectId: "proj_r08",
        hardware: "t4",
        maxDurationMinutes: 10,
        cuCap: 0.5,
      });
      assert.equal(proposed.ok, true);
      assert.ok(proposed.verification);
      assert.equal(proposed.verification.status, "proposed");
      assert.equal(proposed.verification.disclosure.zeroLaunchBeforeApproval, true);
      assert.equal(proposed.verification.disclosure.banStopAll, true);
      assert.equal(proposed.executionUnlocked, false);
      assert.equal(runner.calls.filter((c) => c[0] === "new" || c[0] === "stop").length, 0);

      // Agent attempting to self-approve MUST be rejected with 0 CLI calls!
      const agentAttempt = await service.approveAndRunFirstVerification({
        projectId: "proj_r08",
        verificationId: proposed.verification.verificationId,
        callerRole: "agent",
        userConfirmed: true,
        challengeToken: proposed.verification.challengeToken,
      });
      assert.equal(agentAttempt.ok, false);
      assert.equal(agentAttempt.errorCode, "AUTH_REQUIRED");
      assert.equal(runner.calls.filter((c) => c[0] === "new" || c[0] === "stop").length, 0);
      assert.equal(service.hasVerifiedExecutionEvidence("proj_r08"), false);
    } finally {
      cleanup();
    }
  });

  it("cancelling during preflight blocks the pending launch and stale approvals", async () => {
    const { db, cleanup } = makeTempDb();
    try {
      const runner = new ControlledFakeColabRunner();
      const service = new ColabSupervisedVerifyService({ db, runner, verificationMode: "controlled_fake_cli" });
      const projectId = "proj_cancel";
      const proposal = await service.proposeFirstVerification({ projectId, hardware: "t4" });
      const v = proposal.verification!;
      const target = { projectId, verificationId: v.verificationId, callerRole: "panel" as const };
      const approval = { ...target, userConfirmed: true, challengeToken: v.challengeToken };
      const pending = service.approveAndRunFirstVerification(approval);
      const result = service.cancelVerification(target);
      assert.equal(result.verification?.status, "cancelled");
      assert.equal((await pending).errorCode, "POLICY_CONFLICT");
      assert.equal((await service.approveAndRunFirstVerification(approval)).ok, false);
      assert.equal(service.getSummary(projectId).activeVerification?.status, "cancelled");
      assert.equal(runner.calls.some(args => ["new", "stop"].includes(args[0]!)), false);
    } finally {
      cleanup();
    }
  });

  it("runs happy-path launch -> hardware/rate/ownership check -> stop -> sessions confirm while preserving external sessions & storing separate evidence", async () => {
    const { db, cleanup } = makeTempDb();
    try {
      const runner = new ControlledFakeColabRunner();
      runner.sessions = [
        { sessionName: "user-notebook", endpoint: "m-s-ext-001", hardware: "T4" },
        { sessionName: "?", endpoint: "m-s-ext-002", hardware: "CPU", variant: "DEFAULT" },
      ];
      const service = new ColabSupervisedVerifyService({
        db,
        runner,
        verificationMode: "controlled_fake_cli",
      });

      const proposed = await service.proposeFirstVerification({
        projectId: "proj_r08_ok",
        hardware: "t4",
        maxDurationMinutes: 10,
        cuCap: 0.6,
      });
      const v = proposed.verification!;

      const approved = await service.approveAndRunFirstVerification({
        projectId: "proj_r08_ok",
        verificationId: v.verificationId,
        callerRole: "panel",
        userConfirmed: true,
        challengeToken: v.challengeToken,
      });
      assert.equal(approved.ok, true);
      assert.ok(approved.evidence);
      assert.equal(approved.evidence.verificationMode, "controlled_fake_cli");
      assert.equal(approved.evidence.hardwareMatched, true);
      assert.equal(approved.evidence.rateWithinCap, true);
      assert.equal(approved.evidence.ownershipVerified, true);
      assert.equal(approved.evidence.releaseConfirmed, true);
      assert.equal(approved.evidence.externalSessionsCountBefore, 2);
      assert.equal(approved.evidence.externalSessionsPreservedCount, 2);
      assert.equal(service.hasVerifiedExecutionEvidence("proj_r08_ok"), true);

      // Verify pre-existing external sessions untouched & zero `stop --all`
      assert.equal(runner.sessions.length, 2);
      assert.ok(runner.sessions.some((s) => s.endpoint === "m-s-ext-001"));
      assert.ok(runner.sessions.some((s) => s.endpoint === "m-s-ext-002"));
      assert.equal(
        runner.calls.some((c) => c.includes("--all") || c.includes("-a")),
        false,
      );
      assert.equal(runner.calls.filter((c) => c[0] === "new").length, 1);
      assert.equal(runner.calls.filter((c) => c[0] === "stop").length, 1);
      assert.deepEqual(runner.calls.find((c) => c[0] === "stop"), ["stop", "-s", v.sessionName]);

      // Verify authorization scope & evidence are persisted in SEPARATE tables!
      const scopeCount = db
        .getConnection()
        .prepare("SELECT COUNT(*) AS n FROM colab_supervised_verifications WHERE project_id = ?")
        .get("proj_r08_ok") as { n: number };
      const evidenceCount = db
        .getConnection()
        .prepare("SELECT COUNT(*) AS n FROM colab_verification_evidence WHERE project_id = ?")
        .get("proj_r08_ok") as { n: number };
      assert.equal(scopeCount.n, 1);
      assert.equal(evidenceCount.n, 1);

      // Replay of same one-time approval MUST fail with 0 extra `new`!
      const replay = await service.approveAndRunFirstVerification({
        projectId: "proj_r08_ok",
        verificationId: v.verificationId,
        callerRole: "panel",
        userConfirmed: true,
        challengeToken: v.challengeToken,
      });
      assert.equal(replay.ok, false);
      assert.equal(replay.errorCode, "POLICY_CONFLICT");
      assert.equal(runner.calls.filter((c) => c[0] === "new").length, 1);

      // Verify R06 submission guard lifecycle record created & transitioned to saved / released_verified
      const lifecycle = db
        .getConnection()
        .prepare("SELECT submission_phase, resource_state FROM submission_lifecycle_records WHERE job_id = ?")
        .get(`verify_${v.verificationId}`) as { submission_phase: string; resource_state: string };
      assert.equal(lifecycle.submission_phase, "saved");
      assert.equal(lifecycle.resource_state, "released_verified");
      assert.equal(detectSensitivePatterns(JSON.stringify(approved)).length, 0);
    } finally {
      cleanup();
    }
  });

  it("stops self-created instance on hardware mismatch without unlocking or producing evidence", async () => {
    const { db, cleanup } = makeTempDb();
    try {
      const runner = new ControlledFakeColabRunner();
      runner.returnedHardwareOverride = "A100";
      runner.returnedBurnRateAfterNew = 13.0;
      const service = new ColabSupervisedVerifyService({
        db,
        runner,
        verificationMode: "controlled_fake_cli",
      });

      const proposed = await service.proposeFirstVerification({
        projectId: "proj_r08_mismatch",
        hardware: "t4",
        maxDurationMinutes: 10,
        cuCap: 0.5,
      });
      const res = await service.approveAndRunFirstVerification({
        projectId: "proj_r08_mismatch",
        verificationId: proposed.verification!.verificationId,
        callerRole: "panel",
        userConfirmed: true,
        challengeToken: proposed.verification!.challengeToken,
      });
      assert.equal(res.ok, false);
      assert.equal(res.verification?.status, "failed_mismatch");
      assert.equal(res.verification?.hardwareMatched, false);
      assert.equal(res.verification?.releaseConfirmed, true);
      assert.equal(res.executionUnlocked, false);
      assert.equal(runner.sessions.length, 0);
      assert.equal(service.hasVerifiedExecutionEvidence("proj_r08_mismatch"), false);

      const evCount = db
        .getConnection()
        .prepare("SELECT COUNT(*) AS n FROM colab_verification_evidence WHERE project_id = ?")
        .get("proj_r08_mismatch") as { n: number };
      assert.equal(evCount.n, 0);
    } finally {
      cleanup();
    }
  });

  it("reconciles creation timeout against backend sessions with ZERO duplicate `new` calls", async () => {
    const { db, cleanup } = makeTempDb();
    try {
      // Case A: timeout, backend confirms instance was NOT created
      const runnerA = new ControlledFakeColabRunner();
      runnerA.failNewMode = "timeout_not_created";
      const svcA = new ColabSupervisedVerifyService({
        db,
        runner: runnerA,
        verificationMode: "controlled_fake_cli",
      });
      const propA = await svcA.proposeFirstVerification({ projectId: "proj_r08_to_a", hardware: "cpu" });
      const resA = await svcA.approveAndRunFirstVerification({
        projectId: "proj_r08_to_a",
        verificationId: propA.verification!.verificationId,
        callerRole: "panel",
        userConfirmed: true,
        challengeToken: propA.verification!.challengeToken,
      });
      assert.equal(resA.ok, false);
      assert.equal(resA.verification?.status, "failed_not_created");
      assert.equal(resA.verification?.reconciledAfterTimeout, true);
      assert.equal(runnerA.calls.filter((c) => c[0] === "new").length, 1);
      assert.equal(resA.executionUnlocked, false);

      // Case B: timeout, backend confirms instance WAS actually created -> verify, stop & confirm release (still only 1 `new`!)
      const runnerB = new ControlledFakeColabRunner();
      runnerB.failNewMode = "timeout_actually_created";
      runnerB.returnedBurnRateAfterNew = 0.07;
      const svcB = new ColabSupervisedVerifyService({
        db,
        runner: runnerB,
        verificationMode: "controlled_fake_cli",
      });
      const propB = await svcB.proposeFirstVerification({ projectId: "proj_r08_to_b", hardware: "cpu" });
      const resB = await svcB.approveAndRunFirstVerification({
        projectId: "proj_r08_to_b",
        verificationId: propB.verification!.verificationId,
        callerRole: "panel",
        userConfirmed: true,
        challengeToken: propB.verification!.challengeToken,
      });
      assert.equal(resB.ok, true);
      assert.equal(resB.verification?.reconciledAfterTimeout, true);
      assert.equal(resB.verification?.releaseConfirmed, true);
      assert.equal(runnerB.calls.filter((c) => c[0] === "new").length, 1);
      assert.equal(runnerB.sessions.length, 0);
    } finally {
      cleanup();
    }
  });

  it("keeps RELEASE_PENDING alert active and execution LOCKED when release is unconfirmed, then recovers via reconcileAndStop", async () => {
    const { db, cleanup } = makeTempDb();
    try {
      const runner = new ControlledFakeColabRunner();
      runner.failStopLeaveAlive = true;
      runner.sessions = [{ sessionName: "keep-me", endpoint: "m-s-ext-keep", hardware: "CPU", variant: "DEFAULT" }];
      const service = new ColabSupervisedVerifyService({
        db,
        runner,
        verificationMode: "controlled_fake_cli",
      });

      const prop = await service.proposeFirstVerification({
        projectId: "proj_r08_rp",
        hardware: "t4",
        maxDurationMinutes: 10,
        cuCap: 0.6,
      });
      const failed = await service.approveAndRunFirstVerification({
        projectId: "proj_r08_rp",
        verificationId: prop.verification!.verificationId,
        callerRole: "panel",
        userConfirmed: true,
        challengeToken: prop.verification!.challengeToken,
      });
      assert.equal(failed.ok, false);
      assert.equal(failed.errorCode, "RELEASE_PENDING");
      assert.equal(failed.summary.releasePendingLocked, true);
      assert.equal(failed.summary.normalExecutionUnlocked, false);
      assert.equal(service.hasVerifiedExecutionEvidence("proj_r08_rp"), false);
      assert.equal(service.listReleasePendingAlertsForProject("proj_r08_rp").length, 1);
      assert.throws(() => service.assertEvidenceForExecution("proj_r08_rp", true), /RELEASE_PENDING/);

      // Recover once backend allows stop
      runner.failStopLeaveAlive = false;
      const recovered = await service.reconcileAndStopVerification({
        projectId: "proj_r08_rp",
        verificationId: prop.verification!.verificationId,
        callerRole: "panel",
      });
      assert.equal(recovered.ok, true);
      assert.equal(recovered.summary.releasePendingLocked, false);
      assert.equal(recovered.summary.normalExecutionUnlocked, true);
      assert.equal(service.listReleasePendingAlertsForProject("proj_r08_rp").length, 0);
      assert.equal(runner.sessions.length, 1);
      assert.equal(runner.sessions[0]?.endpoint, "m-s-ext-keep");
    } finally {
      cleanup();
    }
  });

  it("rejects manual windowsExecutionVerified boolean bypass without verified evidence and downgrades script runners to controlled_fake_cli", async () => {
    const { db, cleanup } = makeTempDb();
    try {
      const runner = new ControlledFakeColabRunner();
      runner.source = "injected";
      runner.executablePath = "D:\\tmp\\fake-colab.mjs";
      runner.returnedBurnRateAfterNew = 0.07;
      // Even if caller does NOT pass verificationMode: "controlled_fake_cli", script/injected binary MUST downgrade!
      const service = new ColabSupervisedVerifyService({
        db,
        runner,
      });

      const summary = service.getSummary("proj_r08_bypass", { legacyWindowsBooleanFlag: true });
      assert.equal(summary.manualBooleanBypassRejected, true);
      assert.equal(summary.normalExecutionUnlocked, false);
      assert.equal(service.isManualBooleanBypassDetected("proj_r08_bypass", true), true);
      assert.throws(() => service.assertEvidenceForExecution("proj_r08_bypass", true), /windowsExecutionVerified/);

      const prop = await service.proposeFirstVerification({
        projectId: "proj_r08_bypass",
        hardware: "cpu",
        legacyWindowsBooleanFlag: true,
      });
      const okRes = await service.approveAndRunFirstVerification({
        projectId: "proj_r08_bypass",
        verificationId: prop.verification!.verificationId,
        callerRole: "panel",
        userConfirmed: true,
        challengeToken: prop.verification!.challengeToken,
      });
      assert.equal(okRes.ok, true);
      assert.equal(okRes.evidence?.verificationMode, "controlled_fake_cli");
      assert.equal(okRes.evidence?.cliVersion, "0.8.1");
    } finally {
      cleanup();
    }
  });

  it("Issue #81 Round-2 Finding C: aborts before colab new when version probe fails, persists non-NULL cli_version on normal/reconcile, and releases owned instances without writing NULL evidence", async () => {
    const { db, cleanup } = makeTempDb();
    try {
      // 1. Version probe failure MUST abort BEFORE any `colab new`
      const runnerFailVer = new ControlledFakeColabRunner();
      runnerFailVer.failVersion = true;
      const svcFail = new ColabSupervisedVerifyService({
        db,
        runner: runnerFailVer,
        verificationMode: "controlled_fake_cli",
      });
      const propFail = await svcFail.proposeFirstVerification({
        projectId: "proj_r08_verfail",
        hardware: "t4",
        maxDurationMinutes: 10,
        cuCap: 0.6,
      });
      const resFail = await svcFail.approveAndRunFirstVerification({
        projectId: "proj_r08_verfail",
        verificationId: propFail.verification!.verificationId,
        callerRole: "panel",
        userConfirmed: true,
        challengeToken: propFail.verification!.challengeToken,
      });
      assert.equal(resFail.ok, false);
      assert.equal(resFail.errorCode, "ADAPTER_UNAVAILABLE");
      assert.equal(runnerFailVer.calls.filter((c) => c[0] === "new").length, 0);

      // 2. Reconcile with working version probe writes non-NULL cli_version
      const runnerRecOk = new ControlledFakeColabRunner();
      runnerRecOk.failStopLeaveAlive = true;
      const svcRecOk = new ColabSupervisedVerifyService({
        db,
        runner: runnerRecOk,
        verificationMode: "controlled_fake_cli",
      });
      const propRecOk = await svcRecOk.proposeFirstVerification({
        projectId: "proj_r08_rec_ok",
        hardware: "t4",
        maxDurationMinutes: 10,
        cuCap: 0.6,
      });
      await svcRecOk.approveAndRunFirstVerification({
        projectId: "proj_r08_rec_ok",
        verificationId: propRecOk.verification!.verificationId,
        callerRole: "panel",
        userConfirmed: true,
        challengeToken: propRecOk.verification!.challengeToken,
      });
      runnerRecOk.failStopLeaveAlive = false;
      const recOk = await svcRecOk.reconcileAndStopVerification({
        projectId: "proj_r08_rec_ok",
        verificationId: propRecOk.verification!.verificationId,
        callerRole: "panel",
      });
      assert.equal(recOk.ok, true);
      assert.equal(recOk.evidence?.cliVersion, "0.8.1");

      // 3. Reconcile when live version probe fails STILL releases owned instance & clears RELEASE_PENDING without writing NULL evidence
      const runnerRecVerFail = new ControlledFakeColabRunner();
      runnerRecVerFail.failStopLeaveAlive = true;
      const svcRecFail = new ColabSupervisedVerifyService({
        db,
        runner: runnerRecVerFail,
        verificationMode: "controlled_fake_cli",
      });
      const propRecFail = await svcRecFail.proposeFirstVerification({
        projectId: "proj_r08_rec_vf",
        hardware: "t4",
        maxDurationMinutes: 10,
        cuCap: 0.6,
      });
      await svcRecFail.approveAndRunFirstVerification({
        projectId: "proj_r08_rec_vf",
        verificationId: propRecFail.verification!.verificationId,
        callerRole: "panel",
        userConfirmed: true,
        challengeToken: propRecFail.verification!.challengeToken,
      });
      runnerRecVerFail.failStopLeaveAlive = false;
      runnerRecVerFail.failVersion = true;
      const recFail = await svcRecFail.reconcileAndStopVerification({
        projectId: "proj_r08_rec_vf",
        verificationId: propRecFail.verification!.verificationId,
        callerRole: "panel",
      });
      assert.equal(recFail.ok, true);
      assert.equal(recFail.summary.releasePendingLocked, false);
      assert.equal(recFail.evidence, null);
      assert.equal(svcRecFail.listReleasePendingAlertsForProject("proj_r08_rec_vf").length, 0);
      assert.equal(runnerRecVerFail.sessions.length, 0);
      const badRow = db
        .getConnection()
        .prepare("SELECT cli_version FROM colab_verification_evidence WHERE project_id = 'proj_r08_rec_vf'")
        .get();
      assert.equal(badRow, undefined, "Must NOT insert a NULL cli_version evidence row");
    } finally {
      cleanup();
    }
  });
});
