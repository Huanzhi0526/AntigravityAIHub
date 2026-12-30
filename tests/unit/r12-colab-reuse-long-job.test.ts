import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  ColabReuseLongJobService,
  ColabRuntimeLedger,
  assertNoNewRuntimeCommandR12,
  computeReclaimWarningLevelR12,
  type ColabCliExecResult,
  type ColabCliLocateResult,
  type ColabCliRunner,
} from "../../src/adapters/colab/index.js";
import {
  COLAB_REUSE_R12_ERROR_CODES,
  GLOBAL_TOOLBOX_PROJECT_ID,
  detectSensitivePatterns,
} from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";

interface FakeSession {
  name: string;
  endpoint: string;
  hardware: string;
}

class FakeColabRunnerR12 implements ColabCliRunner {
  email: string;
  sessions: FakeSession[];
  keepOnStop = false;
  failSessions = false;
  readonly commands: string[][] = [];
  newCalls = 0;
  stopCalls = 0;
  stoppedNames: string[] = [];

  constructor(options?: { email?: string; sessions?: FakeSession[]; keepOnStop?: boolean }) {
    this.email = options?.email ?? ["demo-user", "example.invalid"].join("@");
    this.sessions = options?.sessions ? [...options.sessions] : [];
    this.keepOnStop = Boolean(options?.keepOnStop);
  }

  async locate(): Promise<ColabCliLocateResult> {
    return {
      found: true,
      executablePath: "C:\\fake-bin\\colab.exe",
      locationLabel: "受控模拟 CLI",
      source: "injected",
    };
  }

  async exec(_executablePath: string, args: readonly string[]): Promise<ColabCliExecResult> {
    this.commands.push([...args]);
    const sub = (args[0] ?? "").toLowerCase();
    if (sub === "new" || args.some((a) => a === "--new" || a.startsWith("--new="))) {
      this.newCalls += 1;
      return { args: [...args], exitCode: 1, stdout: "", stderr: "NEW_FORBIDDEN", timedOut: false, durationMs: 1 };
    }
    if (sub === "whoami") {
      return {
        args: [...args],
        exitCode: 0,
        stdout: `Auth provider: oauth2\nEmail: ${this.email}\nExpires in: 3600s\n`,
        stderr: "",
        timedOut: false,
        durationMs: 2,
      };
    }
    if (sub === "sessions") {
      if (this.failSessions) {
        return { args: [...args], exitCode: 1, stdout: "", stderr: "network error", timedOut: false, durationMs: 2 };
      }
      if (this.sessions.length === 0) {
        return {
          args: [...args],
          exitCode: 0,
          stdout: "[colab] No active sessions found on server.\n",
          stderr: "",
          timedOut: false,
          durationMs: 2,
        };
      }
      const lines = this.sessions.map(
        (s) => `[${s.name}] ${s.endpoint} | Hardware: ${s.hardware} | Shape: Standard | Variant: DEFAULT`,
      );
      return { args: [...args], exitCode: 0, stdout: lines.join("\n") + "\n", stderr: "", timedOut: false, durationMs: 2 };
    }
    if (sub === "stop") {
      this.stopCalls += 1;
      const name = args[2] ?? "";
      this.stoppedNames.push(name);
      if (!this.keepOnStop) {
        this.sessions = this.sessions.filter((s) => s.name !== name);
      }
      return { args: [...args], exitCode: 0, stdout: `Stopped ${name}\n`, stderr: "", timedOut: false, durationMs: 2 };
    }
    return { args: [...args], exitCode: 2, stdout: "", stderr: `unexpected ${args.join(" ")}`, timedOut: false, durationMs: 1 };
  }
}

function createTempDbPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r12-unit-"));
  return path.join(dir, "hub.sqlite");
}

describe("R12 (#60) Colab selective runtime reuse & supervised long-job recovery", () => {
  it("keeps schemaVersion strictly at 5 and blocks any `new` CLI command", () => {
    const db = new HubDatabase(":memory:");
    try {
      const ledger = new ColabRuntimeLedger(db);
      new ColabReuseLongJobService({ db, runtimeLedger: ledger });
      assert.equal(db.schemaVersion, 5);
      assert.throws(() => assertNoNewRuntimeCommandR12(["new", "-s", "aihub-bad"]));
      assert.throws(() => assertNoNewRuntimeCommandR12(["exec", "--new", "-s", "aihub-bad"]));
    } finally {
      db.close();
    }
  });

  it("enforces selective handoff checks: account mismatch, unhealthy state, no permission escalation, zero new runtimes", async () => {
    const db = new HubDatabase(":memory:");
    const runner = new FakeColabRunnerR12({
      sessions: [{ name: "user-ext-vm1", endpoint: "m-s-ext1", hardware: "T4" }],
    });
    const service = new ColabReuseLongJobService({ db, runner });

    try {
      // 1. Account mismatch must block
      const mismatch = await service.handoffRuntime({
        projectId: GLOBAL_TOOLBOX_PROJECT_ID,
        runtimeId: "rt_ext_1",
        sessionName: "user-ext-vm1",
        ownership: "external_user_owned",
        expectedAccountAlias: ["other-user", "example.invalid"].join("@"),
        callerRole: "panel",
      });
      assert.equal(mismatch.ok, false);
      assert.equal(mismatch.errorCode, COLAB_REUSE_R12_ERROR_CODES.ACCOUNT_MISMATCH);

      // 2. Unhealthy states must be rejected
      for (const badState of ["released", "destroyed", "expired", "reclaimed", "unknown_zombie"] as const) {
        const bad = await service.handoffRuntime({
          projectId: GLOBAL_TOOLBOX_PROJECT_ID,
          runtimeId: "rt_ext_1",
          sessionName: "user-ext-vm1",
          ownership: "external_user_owned",
          healthState: badState,
          callerRole: "panel",
        });
        assert.equal(bad.ok, false);
        assert.equal(bad.errorCode, COLAB_REUSE_R12_ERROR_CODES.RUNTIME_NOT_REUSABLE);
      }

      // 3. External runtime cannot escalate to release_after_run
      const escalateExt = await service.handoffRuntime({
        projectId: GLOBAL_TOOLBOX_PROJECT_ID,
        runtimeId: "rt_ext_1",
        sessionName: "user-ext-vm1",
        ownership: "external_user_owned",
        releasePolicy: "release_after_run",
        explicitReleaseAuthorized: true,
        callerRole: "panel",
      });
      assert.equal(escalateExt.ok, false);
      assert.equal(escalateExt.errorCode, COLAB_REUSE_R12_ERROR_CODES.PERMISSION_ESCALATION_DENIED);

      // 4. Agent cannot escalate hub_owned runtime to release_after_run
      runner.sessions.push({ name: "aihub-owned-01", endpoint: "m-s-hub1", hardware: "T4" });
      const escalateAgent = await service.handoffRuntime({
        projectId: GLOBAL_TOOLBOX_PROJECT_ID,
        runtimeId: "rt_hub_1",
        sessionName: "aihub-owned-01",
        ownership: "hub_owned",
        releasePolicy: "release_after_run",
        explicitReleaseAuthorized: true,
        callerRole: "agent",
      });
      assert.equal(escalateAgent.ok, false);
      assert.equal(escalateAgent.errorCode, COLAB_REUSE_R12_ERROR_CODES.PERMISSION_ESCALATION_DENIED);

      // 5. Missing/disappeared session rejected without creating a new VM
      const missing = await service.handoffRuntime({
        projectId: GLOBAL_TOOLBOX_PROJECT_ID,
        runtimeId: "rt_missing",
        sessionName: "aihub-gone-01",
        ownership: "hub_owned",
        callerRole: "panel",
      });
      assert.equal(missing.ok, false);
      assert.equal(missing.errorCode, COLAB_REUSE_R12_ERROR_CODES.RUNTIME_UNAVAILABLE);

      // 6. Valid selective handoff succeeds with zero new calls and zero PII
      const ok = await service.handoffRuntime({
        projectId: GLOBAL_TOOLBOX_PROJECT_ID,
        runtimeId: "rt_ext_1",
        sessionName: "user-ext-vm1",
        ownership: "external_user_owned",
        releasePolicy: "keep_for_user",
        selectedPaths: ["dataset.csv", "train.py"],
        selectedContentSummary: "仅移交训练脚本与小型数据集",
        callerRole: "panel",
      });
      assert.equal(ok.ok, true);
      assert.equal(ok.liveVerificationStatus, "NOT_RUN");
      assert.equal(runner.newCalls, 0);
      assert.equal(service.stats.newRuntimeCalls, 0);
      assert.deepEqual(detectSensitivePatterns(JSON.stringify(ok)), []);
    } finally {
      db.close();
    }
  });

  it("tracks heartbeat, checkpoint, elapsed/remaining, reclaim margin, and resumes disconnected job with zero duplicate stages", async () => {
    let nowMs = Date.parse("2026-12-30T03:00:00.000Z");
    const db = new HubDatabase(":memory:");
    const runner = new FakeColabRunnerR12({
      sessions: [{ name: "user-long-vm1", endpoint: "m-s-long1", hardware: "L4" }],
    });
    const service = new ColabReuseLongJobService({
      db,
      runner,
      clock: () => new Date(nowMs),
    });

    try {
      const h = await service.handoffRuntime({
        projectId: GLOBAL_TOOLBOX_PROJECT_ID,
        runtimeId: "rt_long_1",
        sessionName: "user-long-vm1",
        ownership: "external_user_owned",
        releasePolicy: "keep_for_user",
        callerRole: "panel",
      });
      assert.equal(h.ok, true);

      const started = await service.startLongJob({
        projectId: GLOBAL_TOOLBOX_PROJECT_ID,
        handoffId: h.handoff!.handoffId,
        jobId: "lj_fixed_001",
        jobName: "长任务断点恢复测试",
        maxDurationSeconds: 600,
        reclaimMarginSeconds: 120,
        heartbeatLeaseSeconds: 60,
        stages: [
          { stageId: "prep", label: "预处理", estimatedSeconds: 100, producesCheckpoint: true },
          { stageId: "train", label: "训练", estimatedSeconds: 200, producesCheckpoint: true },
          { stageId: "eval", label: "评估", estimatedSeconds: 100, producesCheckpoint: true },
        ],
        callerRole: "panel",
      });
      assert.equal(started.ok, true);
      assert.equal(started.job!.newRuntimeCalls, 0);
      assert.equal(started.job!.reclaimWarningLevel, "safe");

      // Advance 30s, execute stage 1 -> writes checkpoint
      nowMs += 30_000;
      const s1 = await service.runStage({
        projectId: GLOBAL_TOOLBOX_PROJECT_ID,
        jobId: "lj_fixed_001",
        callerRole: "panel",
      });
      assert.equal(s1.ok, true);
      assert.deepEqual(s1.job!.completedStages, ["prep"]);
      assert.ok(s1.job!.latestCheckpoint?.checkpointId);
      assert.equal(s1.job!.latestCheckpoint?.artifactSha256.length, 64);

      // Heartbeat near reclaim margin -> caution / critical
      nowMs += 400_000; // elapsed = 430s, remaining = 170s (<= 2 * 120s -> caution)
      assert.equal(computeReclaimWarningLevelR12(170, 120), "caution");
      assert.equal(computeReclaimWarningLevelR12(100, 120), "critical");
      assert.equal(computeReclaimWarningLevelR12(0, 120), "expired");

      // Simulate disconnect before running stage 2
      const disc = service.recordDisconnect(GLOBAL_TOOLBOX_PROJECT_ID, "lj_fixed_001");
      assert.equal(disc.ok, true);
      assert.equal(disc.job!.status, "interrupted_disconnected");
      assert.equal(disc.job!.dispositionStatus, "kept_for_user");

      // Resume by original jobId + runtimeId & run remaining stages
      const resumed = await service.resumeLongJob({
        projectId: GLOBAL_TOOLBOX_PROJECT_ID,
        jobId: "lj_fixed_001",
        runtimeId: "rt_long_1",
        runRemainingStages: true,
        callerRole: "agent",
      });
      assert.equal(resumed.ok, true);
      assert.equal(resumed.job!.status, "completed");
      assert.deepEqual(resumed.job!.completedStages, ["prep", "train", "eval"]);
      // Completed stage must NEVER re-execute!
      assert.equal(resumed.job!.stageExecutionCounts.prep, 1);
      assert.equal(resumed.job!.stageExecutionCounts.train, 1);
      assert.equal(resumed.job!.stageExecutionCounts.eval, 1);
      assert.equal(resumed.job!.duplicateStageExecutions, 0);
      // External runtime MUST be kept, ZERO stop calls, ZERO new calls
      assert.equal(resumed.job!.dispositionStatus, "kept_for_user");
      assert.equal(runner.stopCalls, 0);
      assert.equal(runner.newCalls, 0);
      assert.equal(resumed.job!.externalReleaseCalls, 0);

      // Re-invoking an already-completed stage is a strict idempotent no-op
      const replay = await service.runStage({
        projectId: GLOBAL_TOOLBOX_PROJECT_ID,
        jobId: "lj_fixed_001",
        stageId: "prep",
        callerRole: "agent",
      });
      assert.equal(replay.ok, true);
      assert.equal(replay.job!.duplicateStageExecutions, 0);
    } finally {
      db.close();
    }
  });

  it("handles sleep wakeup (alive & lost), restart persistence, revocation, and no_checkpoint honestly", async () => {
    const dbPath = createTempDbPath();
    let nowMs = Date.parse("2026-12-30T04:00:00.000Z");
    const runner = new FakeColabRunnerR12({
      sessions: [
        { name: "user-sleep-ok", endpoint: "m-s-slp1", hardware: "T4" },
        { name: "user-no-ckpt", endpoint: "m-s-nock", hardware: "T4" },
      ],
    });

    // ---- Session 1: Create jobs & persist before simulated host restart ----
    const db1 = new HubDatabase(dbPath);
    let sleepJobId = "";
    let noCkptJobId = "";
    let revokeHandoffId = "";
    let revokeJobId = "";
    try {
      const svc1 = new ColabReuseLongJobService({ db: db1, runner, clock: () => new Date(nowMs) });

      // A) Sleep wakeup + restart persistence
      const h1 = await svc1.handoffRuntime({
        projectId: GLOBAL_TOOLBOX_PROJECT_ID,
        runtimeId: "rt_slp_1",
        sessionName: "user-sleep-ok",
        ownership: "external_user_owned",
        callerRole: "panel",
      });
      revokeHandoffId = h1.handoff!.handoffId;
      const j1 = await svc1.startLongJob({
        projectId: GLOBAL_TOOLBOX_PROJECT_ID,
        handoffId: h1.handoff!.handoffId,
        heartbeatLeaseSeconds: 30,
        maxDurationSeconds: 1800,
        callerRole: "panel",
      });
      sleepJobId = j1.job!.jobId;
      await svc1.runStage({
        projectId: GLOBAL_TOOLBOX_PROJECT_ID,
        jobId: sleepJobId,
        callerRole: "panel",
      });

      // Jump clock past sleep threshold (> 2 * 30s)
      nowMs += 300_000;
      const sleepRes = await svc1.recordHeartbeat(GLOBAL_TOOLBOX_PROJECT_ID, sleepJobId);
      assert.equal(sleepRes.ok, true);
      assert.equal(sleepRes.job!.status, "suspended_sleep");
      assert.equal(sleepRes.job!.sleepDetected, true);

      // B) No-checkpoint interruption
      const h2 = await svc1.handoffRuntime({
        projectId: GLOBAL_TOOLBOX_PROJECT_ID,
        runtimeId: "rt_nock_1",
        sessionName: "user-no-ckpt",
        ownership: "external_user_owned",
        callerRole: "panel",
      });
      const j2 = await svc1.startLongJob({
        projectId: GLOBAL_TOOLBOX_PROJECT_ID,
        handoffId: h2.handoff!.handoffId,
        callerRole: "panel",
      });
      noCkptJobId = j2.job!.jobId;
      const discNoCkpt = svc1.recordDisconnect(GLOBAL_TOOLBOX_PROJECT_ID, noCkptJobId);
      assert.equal(discNoCkpt.job!.status, "interrupted_no_checkpoint");
      assert.equal(discNoCkpt.job!.recoveryMode, "no_checkpoint_recoverable_only_from_start");

      // C) Separate job for revocation test
      const j3 = await svc1.startLongJob({
        projectId: GLOBAL_TOOLBOX_PROJECT_ID,
        handoffId: h1.handoff!.handoffId,
        callerRole: "panel",
      });
      revokeJobId = j3.job!.jobId;
      await svc1.runStage({
        projectId: GLOBAL_TOOLBOX_PROJECT_ID,
        jobId: revokeJobId,
        callerRole: "panel",
      });
    } finally {
      db1.close();
    }

    // ---- Session 2: Simulate host restart / panel reopen against same SQLite ----
    const db2 = new HubDatabase(dbPath);
    try {
      const svc2 = new ColabReuseLongJobService({ db: db2, runner, clock: () => new Date(nowMs) });

      // State, heartbeat & checkpoint survived restart!
      const restored = svc2.getJob(GLOBAL_TOOLBOX_PROJECT_ID, sleepJobId);
      assert.ok(restored);
      assert.equal(restored.status, "suspended_sleep");
      assert.equal(restored.sleepDetected, true);
      assert.equal(restored.checkpoints.length, 1);

      // No-checkpoint job refuses fake resume without explicit confirmation
      const blockedNoCkpt = await svc2.resumeLongJob({
        projectId: GLOBAL_TOOLBOX_PROJECT_ID,
        jobId: noCkptJobId,
        callerRole: "panel",
      });
      assert.equal(blockedNoCkpt.ok, false);
      assert.equal(blockedNoCkpt.errorCode, COLAB_REUSE_R12_ERROR_CODES.NO_CHECKPOINT_CONFIRM_REQUIRED);
      assert.equal(
        blockedNoCkpt.job!.recoveryMode,
        "no_checkpoint_recoverable_only_from_start",
      );

      // Confirmed restart from start succeeds with zero new runtimes
      const confirmedStart = await svc2.resumeLongJob({
        projectId: GLOBAL_TOOLBOX_PROJECT_ID,
        jobId: noCkptJobId,
        confirmRestartFromStart: true,
        callerRole: "panel",
      });
      assert.equal(confirmedStart.ok, true);
      assert.equal(confirmedStart.job!.status, "running");

      // Revocation immediately blocks further stages & release while preserving checkpoints
      const rev = svc2.revokeHandoff(GLOBAL_TOOLBOX_PROJECT_ID, revokeHandoffId);
      assert.equal(rev.ok, true);
      const blockedAfterRevoke = await svc2.runStage({
        projectId: GLOBAL_TOOLBOX_PROJECT_ID,
        jobId: revokeJobId,
        callerRole: "agent",
      });
      assert.equal(blockedAfterRevoke.ok, false);
      assert.equal(blockedAfterRevoke.errorCode, COLAB_REUSE_R12_ERROR_CODES.PERMISSION_REVOKED);
      assert.equal(blockedAfterRevoke.job!.status, "paused_revoked");
      assert.equal(blockedAfterRevoke.job!.checkpoints.length, 1);
      assert.equal(runner.stopCalls, 0);

      // If original runtime disappears during sleep wake, honestly report runtime_lost (never recreate)
      const hLost = await svc2.handoffRuntime({
        projectId: GLOBAL_TOOLBOX_PROJECT_ID,
        runtimeId: "rt_lost_1",
        sessionName: "user-no-ckpt",
        ownership: "external_user_owned",
        callerRole: "panel",
      });
      const jLost = await svc2.startLongJob({
        projectId: GLOBAL_TOOLBOX_PROJECT_ID,
        handoffId: hLost.handoff!.handoffId,
        callerRole: "panel",
      });
      runner.sessions = runner.sessions.filter((s) => s.name !== "user-no-ckpt");
      const lostRes = await svc2.handleSleepWake(GLOBAL_TOOLBOX_PROJECT_ID, jLost.job!.jobId, 900);
      assert.equal(lostRes.ok, false);
      assert.equal(lostRes.errorCode, COLAB_REUSE_R12_ERROR_CODES.RUNTIME_LOST_AFTER_DISCONNECT);
      assert.equal(lostRes.job!.status, "runtime_lost");
      assert.equal(runner.newCalls, 0);
    } finally {
      db2.close();
      fs.rmSync(path.dirname(dbPath), { recursive: true, force: true });
    }
  });

  it("releases authorized hub_owned runtime on stop and surfaces RELEASE_PENDING until verified absent", async () => {
    const db = new HubDatabase(":memory:");
    const runner = new FakeColabRunnerR12({
      sessions: [{ name: "aihub-owned-rel1", endpoint: "m-s-rel1", hardware: "T4" }],
      keepOnStop: true, // simulate unconfirmed stop first
    });
    const service = new ColabReuseLongJobService({ db, runner });

    try {
      const h = await service.handoffRuntime({
        projectId: GLOBAL_TOOLBOX_PROJECT_ID,
        runtimeId: "rt_hub_rel1",
        sessionName: "aihub-owned-rel1",
        ownership: "hub_owned",
        releasePolicy: "release_after_run",
        explicitReleaseAuthorized: true,
        callerRole: "panel",
      });
      assert.equal(h.ok, true);

      const started = await service.startLongJob({
        projectId: GLOBAL_TOOLBOX_PROJECT_ID,
        handoffId: h.handoff!.handoffId,
        callerRole: "panel",
      });
      const stopped = await service.stopLongJob(GLOBAL_TOOLBOX_PROJECT_ID, started.job!.jobId);
      assert.equal(stopped.ok, false);
      assert.equal(stopped.errorCode, COLAB_REUSE_R12_ERROR_CODES.RELEASE_PENDING);
      assert.equal(stopped.job!.dispositionStatus, "release_pending");
      assert.equal(service.listReleasePendingAlertsForProject(GLOBAL_TOOLBOX_PROJECT_ID).length, 1);

      // Now runtime actually disappears on backend; verify_release clears RELEASE_PENDING
      runner.sessions = [];
      const verified = await service.verifyRelease(GLOBAL_TOOLBOX_PROJECT_ID, started.job!.jobId);
      assert.equal(verified.ok, true);
      assert.equal(verified.job!.dispositionStatus, "released_verified");
      assert.equal(service.listReleasePendingAlertsForProject(GLOBAL_TOOLBOX_PROJECT_ID).length, 0);
      assert.equal(runner.newCalls, 0);
    } finally {
      db.close();
    }
  });
});
